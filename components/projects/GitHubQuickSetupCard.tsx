import {
  Check,
  Copy,
  ExternalLink,
  FolderGit2,
  Github,
  KeyRound,
  Loader2,
  LogOut,
  Plus,
  ShieldCheck,
  UserCheck,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { useApplicationBackend } from '../../application/state/useApplicationBackend';
import {
  addClowderGitHubProject,
  clowderProjectLocalStoragePrefix,
  generateClowderProjectId,
  listClowderGitHubProjects,
  readClowderProjectsRegistry,
  writeClowderProjectsRegistry,
  type ClowderProjectId,
  type ClowderProjectsStoragePort,
  type GitHubProjectRecord,
  type GitHubProjectRecordInput,
} from '../../domain/clowderProjects';
import {
  decodeGitHubInviteCode,
  GITHUB_REPO_DEFAULT_BRANCH,
  GITHUB_REPO_PERSONAL_DEFAULT_NAME,
  githubRoleToClowderRole,
  isValidGitHubRepoName,
  normalizeGitHubLogin,
  type GitHubRole,
} from '../../domain/githubRepoContract';
import { DEFAULT_NEW_PROJECT_SYNC_CATEGORIES } from '../../domain/projectSyncScope';
import type {
  GitHubRepoAccount,
  GitHubRepoDeviceAuthStart,
  NetcattyGitHubRepoBridge,
} from '../../types/global/netcatty-bridge-github-repo';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Textarea } from '../ui/textarea';
import { toast } from '../ui/toast';

type TranslateValues = Record<string, string | number | boolean | null | undefined>;
type TranslateFn = (key: string, values?: TranslateValues) => string;

function tr(t: TranslateFn, key: string, fallback: string, values?: TranslateValues): string {
  const resolved = t(key, values);
  if (resolved !== key) return resolved;
  if (!values) return fallback;
  return fallback.replace(/\{\{(\w+)\}\}|\{(\w+)\}/g, (_match, k1, k2) => {
    const val = values[k1 ?? k2];
    return val === null || val === undefined ? '' : String(val);
  });
}

function roleLabel(t: TranslateFn, role: GitHubRole): string {
  const clowderRole = githubRoleToClowderRole(role);
  if (clowderRole === 'owner') return tr(t, 'syncWizard.role.owner', 'Lead');
  if (clowderRole === 'editor') return tr(t, 'syncWizard.role.editor', 'Editor');
  return tr(t, 'syncWizard.role.viewer', 'View Only');
}

export function slugifyGitHubRepoName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 100);
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  return cleaned;
}

const GROUP_NONE_VALUE = '__clowder_gh_no_group__';
const WRAP_BUTTON = 'h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-center [overflow-wrap:anywhere]';

export interface GitHubQuickSetupCardProps {
  /** Free top-level groups available for binding a new GitHub project. */
  groupPaths?: readonly string[];
  /** Callback when a GitHub project is created or joined. */
  onProjectCreated?: (projectId: ClowderProjectId, record: GitHubProjectRecord) => void;
  /** Optional callback when personal GitHub sync is enabled. */
  onPersonalSyncEnabled?: (projectId: ClowderProjectId, record: GitHubProjectRecord) => void;
  /** Optional GitHub bridge override (for testing/DI); defaults to window.netcatty?.githubRepo. */
  bridge?: NetcattyGitHubRepoBridge | null;
  /** Optional external URL opener (for testing/DI); defaults to window.netcatty?.openExternal ?? window.open. */
  onOpenExternal?: (url: string) => void | Promise<void>;
  /** Optional polling delay override in ms for deterministic tests. */
  pollIntervalOverrideMs?: number;
}

type ActivePanel = 'none' | 'create' | 'invite';

const LOCAL_STORAGE_CHANGED_EVENT = 'netcatty:local-storage-adapter-changed';

function notifyLocalStorageChanged(key: string): void {
  try {
    window.dispatchEvent(new CustomEvent<{ key: string }>(LOCAL_STORAGE_CHANGED_EVENT, { detail: { key } }));
  } catch {
    // ignore in non-browser contexts
  }
}

const browserRegistryStorage: ClowderProjectsStoragePort = {
  readString(key: string): string | null {
    try {
      return globalThis.localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  },
  writeString(key: string, value: string): boolean {
    try {
      if (!globalThis.localStorage) return false;
      if (globalThis.localStorage.getItem(key) === value) return true;
      globalThis.localStorage.setItem(key, value);
      notifyLocalStorageChanged(key);
      return true;
    } catch {
      return false;
    }
  },
};

function resolveDefaultBridge(): NetcattyGitHubRepoBridge | null {
  const host = globalThis as unknown as { netcatty?: NetcattyBridge };
  return host.netcatty?.githubRepo ?? null;
}

function registerGitHubProjectInLocalRegistry(
  input: GitHubProjectRecordInput,
  groupPath?: string | null,
): { ok: true; record: GitHubProjectRecord } | { ok: false; reason: 'unreadable' | 'duplicate' | 'writeFailed'; message?: string } {
  const read = readClowderProjectsRegistry(browserRegistryStorage);
  if (read.status === 'unreadable') {
    return { ok: false, reason: 'unreadable' };
  }
  const existing = read.status === 'ok' ? read.registry : null;
  try {
    const normalizedInput: GitHubProjectRecordInput = {
      ...input,
      type: 'github_repo',
      kind: 'github_repo',
      syncCategories: input.syncCategories ?? { ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES },
    };
    const nextRegistry = addClowderGitHubProject(existing, normalizedInput);
    const written = writeClowderProjectsRegistry(browserRegistryStorage, nextRegistry);
    if (!written) return { ok: false, reason: 'writeFailed' };
    if (groupPath && groupPath.trim()) {
      browserRegistryStorage.writeString(
        `${clowderProjectLocalStoragePrefix(input.id)}team_sync_config_v1`,
        JSON.stringify({ groupPath: groupPath.trim(), joinDisabled: false }),
      );
    }
    const stored = listClowderGitHubProjects(nextRegistry).find((entry) => entry.id === input.id);
    if (!stored) return { ok: false, reason: 'writeFailed' };
    return { ok: true, record: stored };
  } catch (err) {
    return {
      ok: false,
      reason: 'duplicate',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export const GitHubQuickSetupCard: React.FC<GitHubQuickSetupCardProps> = ({
  groupPaths = [],
  onProjectCreated,
  onPersonalSyncEnabled,
  bridge,
  onOpenExternal,
  pollIntervalOverrideMs,
}) => {
  const { t } = useI18n();
  const { openExternal: openExternalDefault } = useApplicationBackend();
  const activeBridge = bridge !== undefined ? bridge : resolveDefaultBridge();

  const [checkingAuth, setCheckingAuth] = useState(Boolean(activeBridge));
  const [account, setAccount] = useState<GitHubRepoAccount | null>(null);
  const [deviceFlow, setDeviceFlow] = useState<GitHubRepoDeviceAuthStart | null>(null);
  const [startingAuth, setStartingAuth] = useState(false);
  const [isPolling, setIsPolling] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [activePanel, setActivePanel] = useState<ActivePanel>('none');
  const [projectName, setProjectName] = useState('');
  const [repoName, setRepoName] = useState('');
  const [repoNameEdited, setRepoNameEdited] = useState(false);
  const [selectedGroup, setSelectedGroup] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [busyAction, setBusyAction] = useState<'create' | 'personal' | 'invite' | 'signOut' | null>(null);

  const unmountedRef = useRef(false);
  const pollSessionRef = useRef(0);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      pollSessionRef.current += 1;
      clearPollTimer();
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, [clearPollTimer]);

  useEffect(() => {
    if (!activeBridge) {
      setCheckingAuth(false);
      setAccount(null);
      return;
    }
    let cancelled = false;
    setCheckingAuth(true);
    void activeBridge
      .getAuthStatus()
      .then((res) => {
        if (cancelled || unmountedRef.current) return;
        if (res.ok && res.authenticated && res.account) {
          setAccount(res.account);
        } else {
          setAccount(null);
        }
      })
      .catch(() => {
        if (!cancelled && !unmountedRef.current) setAccount(null);
      })
      .finally(() => {
        if (!cancelled && !unmountedRef.current) setCheckingAuth(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeBridge]);

  const cancelDeviceFlow = useCallback(() => {
    pollSessionRef.current += 1;
    clearPollTimer();
    setIsPolling(false);
    setDeviceFlow(null);
    setCopiedCode(false);
  }, [clearPollTimer]);

  const schedulePoll = useCallback(
    (flow: GitHubRepoDeviceAuthStart, session: number, delayMs: number) => {
      clearPollTimer();
      if (!activeBridge || unmountedRef.current || pollSessionRef.current !== session) return;
      const effectiveDelay = pollIntervalOverrideMs !== undefined ? pollIntervalOverrideMs : Math.max(1000, delayMs);
      pollTimerRef.current = setTimeout(() => {
        pollTimerRef.current = null;
        if (unmountedRef.current || pollSessionRef.current !== session) return;
        if (flow.expiresAt > 0 && Date.now() >= flow.expiresAt) {
          setIsPolling(false);
          setDeviceFlow(null);
          setError(tr(t, 'syncWizard.github.authExpired', 'The GitHub sign-in code expired. Please try again.'));
          return;
        }
        void activeBridge
          .pollDeviceAuth({ deviceCode: flow.deviceCode, pollId: flow.pollId })
          .then(async (res) => {
            if (unmountedRef.current || pollSessionRef.current !== session) return;
            if (res.ok === false) {
              const code = res.error.code;
              if (code === 'auth_pending') {
                schedulePoll(flow, session, delayMs);
                return;
              }
              if (code === 'auth_slow_down') {
                const nextDelay = res.error.retryAfter ? res.error.retryAfter * 1000 : delayMs + 5000;
                schedulePoll(flow, session, nextDelay);
                return;
              }
              setIsPolling(false);
              setDeviceFlow(null);
              if (code === 'auth_expired') {
                setError(tr(t, 'syncWizard.github.authExpired', 'The GitHub sign-in code expired. Please try again.'));
              } else if (code === 'auth_denied') {
                setError(tr(t, 'syncWizard.github.authDenied', 'GitHub authorization was denied.'));
              } else if (code === 'auth_cancelled') {
                setError(tr(t, 'syncWizard.github.authCancelled', 'GitHub sign-in was cancelled.'));
              } else {
                setError(res.error.message || code);
              }
              return;
            }
            if (res.status === 'authorized') {
              let resolvedAccount = res.account ?? null;
              if (!resolvedAccount) {
                const statusRes = await activeBridge.getAuthStatus();
                if (statusRes.ok && statusRes.account) resolvedAccount = statusRes.account;
              }
              if (unmountedRef.current || pollSessionRef.current !== session) return;
              clearPollTimer();
              setIsPolling(false);
              setDeviceFlow(null);
              setError(null);
              if (resolvedAccount) {
                setAccount(resolvedAccount);
                toast.success(
                  tr(t, 'syncWizard.github.signedInAs', 'Signed in as @{login}', { login: resolvedAccount.login }),
                );
              }
              return;
            }
            if (res.status === 'pending') {
              schedulePoll(flow, session, delayMs);
              return;
            }
            if (res.status === 'slow_down') {
              const nextDelay = res.interval ? res.interval * 1000 : delayMs + 5000;
              schedulePoll(flow, session, nextDelay);
              return;
            }
            setIsPolling(false);
            setDeviceFlow(null);
            if (res.status === 'expired') {
              setError(tr(t, 'syncWizard.github.authExpired', 'The GitHub sign-in code expired. Please try again.'));
            } else if (res.status === 'denied') {
              setError(tr(t, 'syncWizard.github.authDenied', 'GitHub authorization was denied.'));
            } else {
              setError(tr(t, 'syncWizard.github.authCancelled', 'GitHub sign-in was cancelled.'));
            }
          })
          .catch((err) => {
            if (unmountedRef.current || pollSessionRef.current !== session) return;
            setIsPolling(false);
            setDeviceFlow(null);
            setError(err instanceof Error ? err.message : String(err));
          });
      }, effectiveDelay);
    },
    [activeBridge, clearPollTimer, pollIntervalOverrideMs, t],
  );

  const handleStartSignIn = useCallback(async () => {
    if (!activeBridge || startingAuth) return;
    setError(null);
    setStartingAuth(true);
    try {
      const res = await activeBridge.startDeviceAuth();
      if (unmountedRef.current) return;
      if (res.ok === false) {
        setError(res.error.message || res.error.code);
        return;
      }
      const nextSession = pollSessionRef.current + 1;
      pollSessionRef.current = nextSession;
      setDeviceFlow(res);
      setIsPolling(true);
      setCopiedCode(false);
      schedulePoll(res, nextSession, Math.max(1, res.interval) * 1000);
    } catch (err) {
      if (!unmountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!unmountedRef.current) setStartingAuth(false);
    }
  }, [activeBridge, schedulePoll, startingAuth]);

  const handleCopyUserCode = useCallback(async () => {
    if (!deviceFlow) return;
    try {
      await navigator.clipboard?.writeText(deviceFlow.userCode);
      setCopiedCode(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (!unmountedRef.current) setCopiedCode(false);
      }, 2000);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }, [deviceFlow]);

  const handleOpenVerificationUri = useCallback(async () => {
    if (!deviceFlow) return;
    const url = deviceFlow.verificationUriComplete || deviceFlow.verificationUri;
    try {
      if (onOpenExternal) {
        await onOpenExternal(url);
        return;
      }
      await openExternalDefault(url);
    } catch {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }, [deviceFlow, onOpenExternal, openExternalDefault]);

  const handleSignOut = useCallback(async () => {
    if (!activeBridge || busyAction) return;
    setBusyAction('signOut');
    setError(null);
    cancelDeviceFlow();
    try {
      const res = await activeBridge.signOut();
      if (unmountedRef.current) return;
      if (res.ok === false) {
        setError(res.error.message || res.error.code);
        return;
      }
      setAccount(null);
      setActivePanel('none');
    } catch (err) {
      if (!unmountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!unmountedRef.current) setBusyAction(null);
    }
  }, [activeBridge, busyAction, cancelDeviceFlow]);

  const derivedRepoName = useMemo(
    () => (repoNameEdited ? repoName.trim() : slugifyGitHubRepoName(projectName) || repoName.trim()),
    [projectName, repoName, repoNameEdited],
  );
  const repoNameInvalid = Boolean(derivedRepoName) && !isValidGitHubRepoName(derivedRepoName);

  const handleCreatePrivateProject = useCallback(async () => {
    if (!activeBridge || !account || busyAction) return;
    const trimmedProjectName = projectName.trim() || derivedRepoName;
    if (!trimmedProjectName || !derivedRepoName || !isValidGitHubRepoName(derivedRepoName)) {
      setError(
        tr(
          t,
          'syncWizard.github.repoNameInvalid',
          "Repository name may only contain letters, digits, '.', '_' and '-'.",
        ),
      );
      return;
    }
    setBusyAction('create');
    setError(null);
    try {
      const created = await activeBridge.createPrivateRepo({
        name: derivedRepoName,
        description: `Clowder encrypted project: ${trimmedProjectName}`,
        autoInit: true,
      });
      if (unmountedRef.current) return;
      if (created.ok === false) {
        setError(created.error.message || created.error.code);
        return;
      }
      const repoInfo = created.repo;
      const localId = generateClowderProjectId();
      let keyVersion = 1;
      if (typeof activeBridge.initProjectKey === 'function') {
        const initRes = await activeBridge.initProjectKey({
          projectId: localId,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          githubLogin: account.login,
          displayName: account.name,
        });
        if (unmountedRef.current) return;
        if (initRes.ok === false) {
          setError(initRes.error.message || initRes.error.code);
          return;
        }
        keyVersion = initRes.keyVersion;
      }
      const registered = registerGitHubProjectInLocalRegistry(
        {
          id: localId,
          uid: localId,
          projectId: localId,
          name: trimmedProjectName,
          createdAt: Date.now(),
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          branch: repoInfo.defaultBranch || GITHUB_REPO_DEFAULT_BRANCH,
          githubLogin: normalizeGitHubLogin(account.login),
          role: repoInfo.role || 'admin',
          keyVersion,
          isPersonal: false,
          syncCategories: { ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES },
        },
        selectedGroup || null,
      );
      if (registered.ok === false) {
        setError(
          registered.reason === 'unreadable'
            ? tr(t, 'syncWizard.github.registryUnreadable', 'Could not save the project because the local projects registry is unreadable.')
            : registered.message || 'Failed to save GitHub project',
        );
        return;
      }
      setProjectName('');
      setRepoName('');
      setRepoNameEdited(false);
      setSelectedGroup('');
      setActivePanel('none');
      toast.success(
        tr(t, 'syncWizard.github.createdToast', 'GitHub project "{name}" is ready', { name: trimmedProjectName }),
      );
      onProjectCreated?.(localId, registered.record);
    } catch (err) {
      if (!unmountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!unmountedRef.current) setBusyAction(null);
    }
  }, [account, activeBridge, busyAction, derivedRepoName, onProjectCreated, projectName, selectedGroup, t]);

  const handleEnablePersonalSync = useCallback(async () => {
    if (!activeBridge || !account || busyAction) return;
    setBusyAction('personal');
    setError(null);
    try {
      const ensured = await activeBridge.ensurePersonalRepo({
        repoName: GITHUB_REPO_PERSONAL_DEFAULT_NAME,
        description: 'Clowder encrypted personal vault',
      });
      if (unmountedRef.current) return;
      if (ensured.ok === false) {
        setError(ensured.error.message || ensured.error.code);
        return;
      }
      const repoInfo = ensured.repo;
      const branch = repoInfo.defaultBranch || GITHUB_REPO_DEFAULT_BRANCH;
      const existingRead = readClowderProjectsRegistry(browserRegistryStorage);
      if (existingRead.status === 'ok') {
        const existingRecord = listClowderGitHubProjects(existingRead.registry).find(
          (entry) =>
            entry.owner.toLowerCase() === repoInfo.owner.toLowerCase()
            && entry.repo.toLowerCase() === repoInfo.repo.toLowerCase()
            && entry.branch === branch,
        );
        if (existingRecord) {
          toast.success(tr(t, 'syncWizard.github.personalReadyToast', 'Personal GitHub sync is ready'));
          onPersonalSyncEnabled?.(existingRecord.id, existingRecord);
          if (!onPersonalSyncEnabled) onProjectCreated?.(existingRecord.id, existingRecord);
          return;
        }
      }
      const localId = generateClowderProjectId();
      let keyVersion = 1;
      if (typeof activeBridge.initProjectKey === 'function') {
        const initRes = await activeBridge.initProjectKey({
          projectId: localId,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          githubLogin: account.login,
          displayName: account.name,
        });
        if (unmountedRef.current) return;
        if (initRes.ok === false) {
          setError(initRes.error.message || initRes.error.code);
          return;
        }
        keyVersion = initRes.keyVersion;
      }
      const registered = registerGitHubProjectInLocalRegistry({
        id: localId,
        uid: localId,
        projectId: localId,
        name: tr(t, 'syncWizard.github.personalProjectName', 'Personal GitHub Sync'),
        createdAt: Date.now(),
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        branch,
        githubLogin: normalizeGitHubLogin(account.login),
        role: repoInfo.role || 'admin',
        keyVersion,
        isPersonal: true,
        syncCategories: { ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES },
      });
      if (registered.ok === false) {
        setError(
          registered.reason === 'unreadable'
            ? tr(t, 'syncWizard.github.registryUnreadable', 'Could not save the project because the local projects registry is unreadable.')
            : registered.message || 'Failed to save personal GitHub sync',
        );
        return;
      }
      toast.success(tr(t, 'syncWizard.github.personalReadyToast', 'Personal GitHub sync is ready'));
      onPersonalSyncEnabled?.(localId, registered.record);
      if (!onPersonalSyncEnabled) onProjectCreated?.(localId, registered.record);
    } catch (err) {
      if (!unmountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!unmountedRef.current) setBusyAction(null);
    }
  }, [account, activeBridge, busyAction, onPersonalSyncEnabled, onProjectCreated, t]);

  const decodedInvite = useMemo(() => {
    const trimmed = inviteCode.trim();
    if (!trimmed) return null;
    return decodeGitHubInviteCode(trimmed);
  }, [inviteCode]);

  const handleJoinWithInvite = useCallback(async () => {
    if (!activeBridge || !account || busyAction) return;
    const trimmed = inviteCode.trim();
    const decoded = decodeGitHubInviteCode(trimmed);
    if (decoded.ok === false) {
      setError(
        tr(
          t,
          'syncWizard.github.inviteInvalid',
          'Paste a valid clowder:gh:1:... invite code from your project Lead.',
        ),
      );
      return;
    }
    setBusyAction('invite');
    setError(null);
    try {
      const accepted = await activeBridge.acceptInvite({
        inviteCode: trimmed,
        githubLogin: account.login,
        expectedOwner: decoded.payload.owner,
        expectedRepo: decoded.payload.repo,
      });
      if (unmountedRef.current) return;
      if (accepted.ok === false) {
        setError(accepted.error.message || accepted.error.code);
        return;
      }
      let branch: string = GITHUB_REPO_DEFAULT_BRANCH;
      try {
        const info = await activeBridge.getRepoInfo({ owner: accepted.owner, repo: accepted.repo });
        if (info.ok && info.repo.defaultBranch) branch = info.repo.defaultBranch;
      } catch {
        // Default branch fallback is fine if repo info lookup fails temporarily.
      }
      if (unmountedRef.current) return;
      const localId = generateClowderProjectId();
      const registered = registerGitHubProjectInLocalRegistry({
        id: localId,
        uid: localId,
        projectId: accepted.projectId,
        name: accepted.repo,
        createdAt: Date.now(),
        owner: accepted.owner,
        repo: accepted.repo,
        branch,
        githubLogin: normalizeGitHubLogin(account.login),
        role: accepted.role,
        keyVersion: accepted.keyVersion,
        isPersonal: false,
        syncCategories: { ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES },
      });
      if (registered.ok === false) {
        setError(
          registered.reason === 'unreadable'
            ? tr(t, 'syncWizard.github.registryUnreadable', 'Could not save the project because the local projects registry is unreadable.')
            : registered.message || 'Failed to save joined GitHub project',
        );
        return;
      }
      setInviteCode('');
      setActivePanel('none');
      toast.success(
        tr(t, 'syncWizard.github.joinedToast', 'Joined GitHub project {owner}/{repo}', {
          owner: accepted.owner,
          repo: accepted.repo,
        }),
      );
      onProjectCreated?.(localId, registered.record);
    } catch (err) {
      if (!unmountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!unmountedRef.current) setBusyAction(null);
    }
  }, [account, activeBridge, busyAction, inviteCode, onProjectCreated, t]);

  return (
    <div
      data-github-quick-setup="true"
      className="flex flex-col gap-4 rounded-lg border border-primary/40 bg-card p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#24292e] text-white">
            <Github size={20} aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="min-w-0 text-sm font-semibold [overflow-wrap:anywhere]">
                {tr(t, 'syncWizard.github.title', 'GitHub Private Repo')}
              </h4>
              <Badge variant="default" className="shrink-0" data-recommended-badge="true">
                {tr(t, 'syncWizard.badge.recommended', 'Recommended')}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {tr(
                t,
                'syncWizard.github.desc',
                'Free, zero-maintenance end-to-end encrypted sync stored in your own private GitHub repository.',
              )}
            </p>
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-xs text-emerald-700 dark:text-emerald-400">
              <ShieldCheck size={13} className="shrink-0" aria-hidden="true" />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {tr(
                  t,
                  'syncWizard.github.securityBadge',
                  'End-to-end encrypted · Free · GitHub never sees your keys',
                )}
              </span>
            </div>
          </div>
        </div>
        {account ? (
          <div className="flex flex-wrap items-center gap-2">
            <span
              data-github-account={account.login}
              className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-border bg-muted/50 px-2.5 py-1 text-xs font-medium [overflow-wrap:anywhere]"
            >
              <UserCheck size={13} className="shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              <span>@{account.login}</span>
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={`gap-1.5 ${WRAP_BUTTON}`}
              disabled={busyAction !== null}
              onClick={() => void handleSignOut()}
            >
              <LogOut size={13} aria-hidden="true" />
              {tr(t, 'syncWizard.github.signOut', 'Sign out')}
            </Button>
          </div>
        ) : null}
      </div>

      {!activeBridge ? (
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]" data-github-unavailable="true">
          {tr(t, 'syncWizard.github.bridgeUnavailable', 'GitHub sync is unavailable in this environment.')}
        </p>
      ) : checkingAuth ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />
          <span>{tr(t, 'syncWizard.github.checkingAuth', 'Checking GitHub connection…')}</span>
        </div>
      ) : !account && !deviceFlow ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className={`gap-2 ${WRAP_BUTTON}`}
              data-github-signin-btn="true"
              disabled={startingAuth}
              onClick={() => void handleStartSignIn()}
            >
              {startingAuth ? (
                <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />
              ) : (
                <Github size={14} className="shrink-0" aria-hidden="true" />
              )}
              {startingAuth
                ? tr(t, 'syncWizard.github.startingAuth', 'Starting GitHub sign-in…')
                : tr(t, 'syncWizard.github.signIn', 'Sign in with GitHub')}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {tr(
              t,
              'syncWizard.github.inviteSignInHint',
              'Have a clowder:gh:1:... invite code? Sign in with GitHub first to join the project.',
            )}
          </p>
        </div>
      ) : !account && deviceFlow ? (
        <div
          data-github-device-flow="true"
          className="space-y-3 rounded-md border border-border bg-muted/40 p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 text-xs font-medium [overflow-wrap:anywhere]">
              {tr(t, 'syncWizard.github.deviceTitle', 'Enter this one-time code on GitHub')}
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={`gap-1 ${WRAP_BUTTON}`}
              data-github-cancel-auth="true"
              onClick={cancelDeviceFlow}
            >
              <X size={13} aria-hidden="true" />
              {t('common.cancel')}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-3 rounded-md border border-border bg-background px-3 py-2.5">
            <code
              data-github-user-code="true"
              className="min-w-0 flex-1 select-all font-mono text-xl font-bold tracking-widest [overflow-wrap:anywhere]"
            >
              {deviceFlow.userCode}
            </code>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={`gap-1.5 ${WRAP_BUTTON}`}
              data-github-copy-code="true"
              onClick={() => void handleCopyUserCode()}
            >
              {copiedCode ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              {copiedCode
                ? tr(t, 'syncWizard.github.copied', 'Copied')
                : tr(t, 'syncWizard.github.copyCode', 'Copy code')}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className={`gap-1.5 ${WRAP_BUTTON}`}
              data-github-open-url="true"
              onClick={() => void handleOpenVerificationUri()}
            >
              <ExternalLink size={14} className="shrink-0" aria-hidden="true" />
              {tr(t, 'syncWizard.github.openGitHub', 'Open GitHub')}
            </Button>
            <span className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {deviceFlow.verificationUri}
            </span>
          </div>
          {isPolling ? (
            <div
              data-github-polling="true"
              role="status"
              className="flex items-center gap-2 text-xs text-muted-foreground"
            >
              <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {tr(t, 'syncWizard.github.waitingAuth', 'Waiting for GitHub authorization…')}
              </span>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="space-y-3" data-github-signed-in-actions="true">
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="default"
              className={`gap-1.5 ${WRAP_BUTTON}`}
              data-github-action="create-project"
              disabled={busyAction !== null}
              onClick={() => {
                setError(null);
                setActivePanel((current) => (current === 'create' ? 'none' : 'create'));
              }}
            >
              <Plus size={14} className="shrink-0" aria-hidden="true" />
              {tr(t, 'syncWizard.github.createProjectAction', 'Create Private Project Repo')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={`gap-1.5 ${WRAP_BUTTON}`}
              data-github-action="enable-personal"
              disabled={busyAction !== null}
              onClick={() => void handleEnablePersonalSync()}
            >
              {busyAction === 'personal' ? (
                <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />
              ) : (
                <FolderGit2 size={14} className="shrink-0" aria-hidden="true" />
              )}
              {busyAction === 'personal'
                ? tr(t, 'syncWizard.github.enablingPersonal', 'Setting up personal repo…')
                : tr(t, 'syncWizard.github.enablePersonalAction', 'Enable Personal GitHub Sync')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={activePanel === 'invite' ? 'secondary' : 'outline'}
              className={`gap-1.5 ${WRAP_BUTTON}`}
              data-github-action="join-invite"
              disabled={busyAction !== null}
              onClick={() => {
                setError(null);
                setActivePanel((current) => (current === 'invite' ? 'none' : 'invite'));
              }}
            >
              <KeyRound size={14} className="shrink-0" aria-hidden="true" />
              {tr(t, 'syncWizard.github.joinInviteAction', 'Join with invite code')}
            </Button>
          </div>

          {activePanel === 'create' ? (
            <div
              data-github-create-panel="true"
              className="space-y-3 rounded-md border border-border bg-muted/30 p-3"
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="min-w-0 space-y-1.5">
                  <Label htmlFor="clowder-gh-project-name">
                    {tr(t, 'syncWizard.github.projectNameLabel', 'Project name')}
                  </Label>
                  <Input
                    id="clowder-gh-project-name"
                    value={projectName}
                    maxLength={100}
                    disabled={busyAction !== null}
                    placeholder={tr(t, 'syncWizard.github.projectNamePlaceholder', 'e.g. Infra Production')}
                    onChange={(event) => {
                      const next = event.target.value;
                      setProjectName(next);
                      if (!repoNameEdited) setRepoName(slugifyGitHubRepoName(next));
                    }}
                  />
                </div>
                <div className="min-w-0 space-y-1.5">
                  <Label htmlFor="clowder-gh-repo-name">
                    {tr(t, 'syncWizard.github.repoNameLabel', 'Private repository name')}
                  </Label>
                  <Input
                    id="clowder-gh-repo-name"
                    value={repoName}
                    maxLength={100}
                    disabled={busyAction !== null}
                    placeholder={tr(t, 'syncWizard.github.repoNamePlaceholder', 'clowder-infra-prod')}
                    onChange={(event) => {
                      setRepoNameEdited(true);
                      setRepoName(event.target.value);
                    }}
                  />
                </div>
              </div>
              {derivedRepoName && !repoNameInvalid && account ? (
                <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {tr(t, 'syncWizard.github.repoPreview', 'Will create private repository: {owner}/{repo}', {
                    owner: account.login,
                    repo: derivedRepoName,
                  })}
                </p>
              ) : null}
              {repoNameInvalid ? (
                <p role="alert" className="text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere]">
                  {tr(
                    t,
                    'syncWizard.github.repoNameInvalid',
                    "Repository name may only contain letters, digits, '.', '_' and '-'.",
                  )}
                </p>
              ) : null}
              {groupPaths.length > 0 ? (
                <div className="min-w-0 space-y-1.5">
                  <Label>{tr(t, 'syncWizard.github.groupLabel', 'Host group (optional)')}</Label>
                  <Select
                    value={selectedGroup || GROUP_NONE_VALUE}
                    disabled={busyAction !== null}
                    onValueChange={(value) => setSelectedGroup(value === GROUP_NONE_VALUE ? '' : value)}
                  >
                    <SelectTrigger className="min-w-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="max-w-[min(var(--radix-select-content-available-width),calc(100vw-2rem))]">
                      <SelectItem value={GROUP_NONE_VALUE}>
                        {tr(t, 'syncWizard.github.groupNone', 'Choose later')}
                      </SelectItem>
                      {groupPaths.map((group) => (
                        <SelectItem key={group} value={group} className="whitespace-normal [overflow-wrap:anywhere]">
                          {group}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : null}
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={WRAP_BUTTON}
                  disabled={busyAction !== null}
                  onClick={() => setActivePanel('none')}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className={`gap-1.5 ${WRAP_BUTTON}`}
                  data-github-create-submit="true"
                  disabled={busyAction !== null || !derivedRepoName || repoNameInvalid}
                  onClick={() => void handleCreatePrivateProject()}
                >
                  {busyAction === 'create' ? (
                    <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />
                  ) : (
                    <Plus size={14} className="shrink-0" aria-hidden="true" />
                  )}
                  {busyAction === 'create'
                    ? tr(t, 'syncWizard.github.creating', 'Creating repository…')
                    : tr(t, 'syncWizard.github.createSubmit', 'Create Private Repo')}
                </Button>
              </div>
            </div>
          ) : null}

          {activePanel === 'invite' ? (
            <div
              data-github-invite-panel="true"
              className="space-y-3 rounded-md border border-border bg-muted/30 p-3"
            >
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="clowder-gh-invite-code">
                  {tr(t, 'syncWizard.github.inviteLabel', 'GitHub project invite code')}
                </Label>
                <Textarea
                  id="clowder-gh-invite-code"
                  rows={2}
                  value={inviteCode}
                  disabled={busyAction !== null}
                  spellCheck={false}
                  className="font-mono text-xs [overflow-wrap:anywhere]"
                  placeholder={tr(t, 'syncWizard.github.invitePlaceholder', 'clowder:gh:1:...')}
                  onChange={(event) => {
                    setError(null);
                    setInviteCode(event.target.value);
                  }}
                />
              </div>
              {decodedInvite ? (
                decodedInvite.ok ? (
                  <p
                    data-github-invite-preview="true"
                    className="text-xs text-emerald-700 dark:text-emerald-400 [overflow-wrap:anywhere]"
                  >
                    {tr(t, 'syncWizard.github.invitePreview', 'Repository: {owner}/{repo} · Role: {role}', {
                      owner: decodedInvite.payload.owner,
                      repo: decodedInvite.payload.repo,
                      role: roleLabel(t, decodedInvite.payload.role),
                    })}
                  </p>
                ) : (
                  <p role="alert" className="text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere]">
                    {tr(
                      t,
                      'syncWizard.github.inviteInvalid',
                      'Paste a valid clowder:gh:1:... invite code from your project Lead.',
                    )}
                  </p>
                )
              ) : null}
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={WRAP_BUTTON}
                  disabled={busyAction !== null}
                  onClick={() => setActivePanel('none')}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className={`gap-1.5 ${WRAP_BUTTON}`}
                  data-github-invite-submit="true"
                  disabled={busyAction !== null || !decodedInvite || !decodedInvite.ok}
                  onClick={() => void handleJoinWithInvite()}
                >
                  {busyAction === 'invite' ? (
                    <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />
                  ) : (
                    <KeyRound size={14} className="shrink-0" aria-hidden="true" />
                  )}
                  {busyAction === 'invite'
                    ? tr(t, 'syncWizard.github.joining', 'Joining project…')
                    : tr(t, 'syncWizard.github.joinSubmit', 'Join Project')}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      )}

      {error ? (
        <p role="alert" data-github-error="true" className="text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere]">
          {error}
        </p>
      ) : null}
    </div>
  );
};

export default GitHubQuickSetupCard;

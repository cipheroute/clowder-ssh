/**
 * GitHub Private Repo E2E sync — collaborators, pending invitations,
 * Lead invite creation, 1-click role updates, member removal with
 * project key rotation, and post-removal "Secrets to rotate" checklist.
 */
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  KeyRound,
  Loader2,
  RefreshCw,
  Shield,
  ShieldAlert,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { dismissSecretsToChange } from '../../application/state/clowderServer/serverMembers';
import { localClowderProjectsStorage } from '../../application/state/projects/clowderProjectsStartup';
import {
  getGitHubRepoManager,
  GitHubRepoManager,
  isGitHubRepoClientError,
} from '../../application/state/projects/githubRepoManager';
import { resolveLocalSyncVaultChannel } from '../../application/state/projects/projectSyncChannels';
import { projectTeamSyncStateFor } from '../../application/state/projects/projectTeamSyncState';
import { teamSliceRulesForChannel } from '../../application/state/projects/teamSliceRules';
import type { SyncableVaultData } from '../../application/syncPayload';
import {
  clowderProjectLocalStorageKey,
  type ClowderProjectId,
} from '../../domain/clowderProjects';
import { secretItemsOf, type SecretItem } from '../../domain/clowderServer/members';
import {
  canGitHubRoleManageMembers,
  GITHUB_REPO_MEMBERS_PATH,
  githubRoleToClowderRole,
  isValidGitHubLogin,
  normalizeGitHubLogin,
  validateGitHubMembersFile,
  type GitHubCompromisedSecretHint,
  type GitHubProjectRecord,
  type GitHubRepoMemberRecord,
  type GitHubRole,
} from '../../domain/githubRepoContract';
import { buildTeamPayload, type TeamSyncLocalData } from '../../domain/teamSync';
import type {
  GitHubRepoCollaborator,
  GitHubRepoError,
  GitHubRepoPendingInvitation,
  NetcattyGitHubRepoBridge,
} from '../../types/global/netcatty-bridge-github-repo';
import { cn } from '../../lib/utils';
import type { Translate } from '../cloud-sync/TeamSyncSections';
import { SettingCard, SettingsSection } from '../settings/settings-ui';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/confirm-dialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Textarea } from '../ui/textarea';
import { toast } from '../ui/toast';

const WRAP_SM_BUTTON = 'h-auto min-h-8 max-w-full whitespace-normal py-1 text-center [overflow-wrap:anywhere]';
const WRAP_BUTTON = 'h-auto min-h-9 max-w-full whitespace-normal py-1.5 text-center [overflow-wrap:anywhere]';
const GITHUB_ROLE_ORDER: readonly GitHubRole[] = ['write', 'read', 'admin'];

function getDefaultGitHubRepoBridge(): NetcattyGitHubRepoBridge | undefined {
  const scope = (typeof window !== 'undefined' ? window : globalThis) as {
    netcatty?: NetcattyBridge;
  };
  return scope.netcatty?.githubRepo;
}

function interpolate(template: string, values?: Record<string, string | number>): string {
  if (!values) return template;
  return template
    .replace(/\{\{(\w+)\}\}/g, (match, key) => (values[key] === undefined ? match : String(values[key])))
    .replace(/\{(\w+)\}/g, (_match, key) => (values[key] === undefined ? '' : String(values[key])));
}

function tx(
  t: Translate,
  key: string,
  fallback: string,
  values?: Record<string, string | number>,
): string {
  const translated = t(key, values);
  return translated !== key ? translated : interpolate(fallback, values);
}

export function formatGitHubRoleLabel(t: Translate, role: GitHubRole): string {
  if (role === 'admin') return tx(t, 'githubProject.role.admin', 'Lead / Admin');
  if (role === 'write') return tx(t, 'githubProject.role.write', 'Editor');
  return tx(t, 'githubProject.role.read', 'View Only');
}

function roleBadgeTone(role: GitHubRole): string {
  if (role === 'admin') return 'border-primary/30 bg-primary/10 text-primary';
  if (role === 'write') return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
  return 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300';
}

export const GitHubRoleBadge: React.FC<{
  role: GitHubRole;
  label: string;
  className?: string;
  'data-github-role-badge'?: string;
  'data-github-member-role'?: string;
}> = ({ role, label, className, ...rest }) => (
  <Badge
    variant="outline"
    className={cn('shrink-0 whitespace-nowrap', roleBadgeTone(role), className)}
    {...rest}
  >
    {label}
  </Badge>
);

function describeBridgeError(t: Translate, error?: GitHubRepoError | null): string {
  if (!error) return tx(t, 'githubProject.error.unknown', 'Something went wrong while contacting GitHub.');
  switch (error.code) {
    case 'bridge_unavailable':
      return tx(t, 'githubProject.error.bridgeUnavailable', 'GitHub sync bridge is unavailable in this window.');
    case 'not_authenticated':
    case 'auth_expired':
      return tx(t, 'githubProject.error.notAuthenticated', 'Your GitHub session expired. Sign in again to continue.');
    case 'forbidden':
    case 'read_only_forbidden':
      return tx(t, 'githubProject.error.forbidden', 'You do not have permission for this action on GitHub.');
    case 'not_found':
      return tx(t, 'githubProject.error.notFound', 'That GitHub user or repository could not be found.');
    case 'rate_limited':
      return tx(t, 'githubProject.error.rateLimited', 'GitHub API rate limit reached. Try again in a moment.');
    case 'network':
    case 'timeout':
      return tx(t, 'githubProject.error.network', 'Could not reach GitHub. Check your connection and try again.');
    case 'bad_input':
      return error.message?.trim() || tx(t, 'githubProject.error.badInput', 'Check the GitHub username and try again.');
    default:
      return error.message?.trim()
        || tx(t, 'githubProject.error.unknown', 'Something went wrong while contacting GitHub.');
  }
}

function secretHintToItemKind(kind: GitHubCompromisedSecretHint['kind']): SecretItem['kind'] | null {
  switch (kind) {
    case 'host':
      return 'hosts';
    case 'key':
      return 'keys';
    case 'identity':
      return 'identities';
    case 'proxy_profile':
      return 'proxyProfiles';
    default:
      return null;
  }
}

function mergeRepoSecretHints(
  localItems: readonly SecretItem[],
  hints: readonly GitHubCompromisedSecretHint[],
): SecretItem[] {
  const byKey = new Map<string, SecretItem>();
  for (const item of localItems) {
    byKey.set(`${item.kind}:${item.id}`, item);
  }
  for (const hint of hints) {
    const mappedKind = secretHintToItemKind(hint.kind);
    if (!mappedKind) continue;
    const key = `${mappedKind}:${hint.id}`;
    if (!byKey.has(key)) {
      byKey.set(key, { kind: mappedKind, id: hint.id, label: hint.label });
    }
  }
  return [...byKey.values()];
}

function secretItemKindLabel(t: Translate, kind: SecretItem['kind']): string {
  switch (kind) {
    case 'hosts':
      return tx(t, 'githubProject.secrets.kind.hosts', 'Host');
    case 'keys':
      return tx(t, 'githubProject.secrets.kind.keys', 'SSH Key');
    case 'identities':
      return tx(t, 'githubProject.secrets.kind.identities', 'Identity');
    case 'proxyProfiles':
      return tx(t, 'githubProject.secrets.kind.proxyProfiles', 'Proxy');
    case 'groupConfigs':
      return tx(t, 'githubProject.secrets.kind.groupConfigs', 'Group');
  }
}

export interface GitHubSecretChecklistState {
  removed: string[];
  items: SecretItem[];
  checkedKeys: string[];
  at: number;
  rotateFailed?: boolean;
  rotateErrorMessage?: string;
}

export interface GitHubKeyRotationResult {
  keyVersion: number;
  previousKeyVersion: number;
  keyPin: string;
}

function secretsStorageKey(localProjectId: ClowderProjectId): string {
  return clowderProjectLocalStorageKey(localProjectId, 'secrets_to_change_v1');
}

function readGitHubSecretsChecklist(localProjectId: ClowderProjectId): GitHubSecretChecklistState | null {
  try {
    const rawStr = localClowderProjectsStorage.readString(secretsStorageKey(localProjectId));
    if (!rawStr) return null;
    const raw = JSON.parse(rawStr) as Partial<GitHubSecretChecklistState> & { v?: unknown };
    if (!raw || raw.v !== 1 || !Array.isArray(raw.removed) || !Array.isArray(raw.items)) return null;
    return {
      removed: raw.removed.filter((entry): entry is string => typeof entry === 'string'),
      items: raw.items as SecretItem[],
      checkedKeys: Array.isArray(raw.checkedKeys)
        ? raw.checkedKeys.filter((entry): entry is string => typeof entry === 'string')
        : [],
      at: Number(raw.at) || 0,
      ...(raw.rotateFailed ? { rotateFailed: true } : {}),
      ...(typeof raw.rotateErrorMessage === 'string' && raw.rotateErrorMessage
        ? { rotateErrorMessage: raw.rotateErrorMessage }
        : {}),
    };
  } catch {
    return null;
  }
}

function writeGitHubSecretsChecklist(
  localProjectId: ClowderProjectId,
  state: GitHubSecretChecklistState | null,
): void {
  try {
    if (!state) {
      dismissSecretsToChange(localProjectId);
      return;
    }
    localClowderProjectsStorage.writeString(
      secretsStorageKey(localProjectId),
      JSON.stringify({ v: 1, ...state }),
    );
  } catch {
    // Best-effort local persistence; state stays visible in memory.
  }
}

function collectProjectSecretItems(
  localProjectId: ClowderProjectId,
  vault: SyncableVaultData | undefined,
  groupPath: string | null | undefined,
  explicitItems?: readonly SecretItem[],
): SecretItem[] {
  if (explicitItems) return [...explicitItems];
  if (!vault) return [];

  let effectiveGroup = groupPath ?? null;
  if (!effectiveGroup) {
    try {
      const channel = resolveLocalSyncVaultChannel(localProjectId);
      effectiveGroup = projectTeamSyncStateFor(channel).readConfig().groupPath;
    } catch {
      effectiveGroup = null;
    }
  }

  if (effectiveGroup) {
    try {
      const channel = resolveLocalSyncVaultChannel(localProjectId);
      return secretItemsOf(
        teamSliceRulesForChannel(channel).slice(vault as unknown as TeamSyncLocalData, effectiveGroup),
      );
    } catch {
      try {
        return secretItemsOf(buildTeamPayload(vault as unknown as TeamSyncLocalData, effectiveGroup));
      } catch {
        return secretItemsOf(vault);
      }
    }
  }

  return secretItemsOf(vault);
}

function mergeSecretChecklist(
  prev: GitHubSecretChecklistState | null,
  removedLogin: string,
  items: readonly SecretItem[],
  rotateFailed: boolean,
  rotateErrorMessage?: string,
): GitHubSecretChecklistState {
  const normalizedTag = `@${removedLogin}`;
  const removed = prev?.removed.includes(normalizedTag)
    ? [...prev.removed]
    : [...(prev?.removed ?? []), normalizedTag];
  const byKey = new Map<string, SecretItem>();
  for (const item of [...(prev?.items ?? []), ...items]) {
    byKey.set(`${item.kind}:${item.id}`, item);
  }
  return {
    removed,
    items: [...byKey.values()],
    checkedKeys: prev?.checkedKeys ?? [],
    at: Date.now(),
    ...(rotateFailed ? { rotateFailed: true, rotateErrorMessage } : {}),
  };
}

/** Post-removal checklist of server secrets a removed collaborator could previously access. */
export const GitHubSecretsRotationChecklist: React.FC<{
  t: Translate;
  checklist: GitHubSecretChecklistState;
  busy?: boolean;
  onToggleItem: (itemKey: string) => void;
  onRetryRotate?: () => void;
  onDone: () => void;
}> = ({ t, checklist, busy = false, onToggleItem, onRetryRotate, onDone }) => {
  const checkedSet = useMemo(() => new Set(checklist.checkedKeys), [checklist.checkedKeys]);
  const checkedCount = checklist.items.filter((item) => checkedSet.has(`${item.kind}:${item.id}`)).length;

  return (
    <div
      role="status"
      data-github-secrets-checklist
      className="min-w-0 space-y-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
    >
      <div className="flex min-w-0 items-start gap-2">
        <ShieldAlert size={16} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="font-medium [overflow-wrap:anywhere]">
            {tx(t, 'githubProject.secrets.title', 'Secrets to rotate on your servers')}
          </div>
          <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {tx(
              t,
              'githubProject.secrets.desc',
              '{members} previously had access to this project. Rotating the project key blocks future syncs, but you should rotate these passwords and SSH keys on your servers.',
              { members: checklist.removed.join(', ') },
            )}
          </p>
        </div>
      </div>

      {checklist.rotateFailed ? (
        <div
          data-github-secrets-rotate-failed
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-red-500/40 bg-red-500/10 p-2.5 text-xs text-red-700 dark:text-red-300"
        >
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {tx(
              t,
              'githubProject.secrets.rotateFailed',
              'The collaborator was removed on GitHub, but rotating the project encryption key failed: {reason}',
              { reason: checklist.rotateErrorMessage || tx(t, 'githubProject.error.unknown', 'unknown error') },
            )}
          </span>
          {onRetryRotate ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={`gap-1.5 ${WRAP_SM_BUTTON}`}
              disabled={busy}
              data-github-retry-rotate
              onClick={onRetryRotate}
            >
              <KeyRound size={14} className="shrink-0" />
              {tx(t, 'githubProject.secrets.retryRotate', 'Retry key rotation')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {checklist.items.length > 0 ? (
        <div className="min-w-0 space-y-1.5">
          <ul className="min-w-0 space-y-1">
            {checklist.items.map((item) => {
              const key = `${item.kind}:${item.id}`;
              const checked = checkedSet.has(key);
              return (
                <li key={key} data-github-secret-item={key} className="min-w-0">
                  <label className="flex min-w-0 cursor-pointer items-start gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5 text-xs">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleItem(key)}
                      className="mt-0.5 shrink-0 accent-primary"
                    />
                    <span className={cn('min-w-0 flex-1 [overflow-wrap:anywhere]', checked && 'line-through text-muted-foreground')}>
                      {item.label}
                    </span>
                    <span className="shrink-0 text-muted-foreground">
                      {secretItemKindLabel(t, item.kind)}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          <p className="text-xs text-muted-foreground">
            {tx(t, 'githubProject.secrets.progress', '{done} of {total} marked rotated', {
              done: checkedCount,
              total: checklist.items.length,
            })}
          </p>
        </div>
      ) : (
        <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]" data-github-secrets-none>
          {tx(
            t,
            'githubProject.secrets.none',
            'No stored passwords or private keys were found in this project\'s local vault.',
          )}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={WRAP_SM_BUTTON}
          disabled={busy}
          data-github-secrets-done
          onClick={onDone}
        >
          {tx(t, 'githubProject.secrets.done', 'Done — dismiss checklist')}
        </Button>
      </div>
    </div>
  );
};

interface GeneratedInviteState {
  inviteCode: string;
  invitedLogin: string;
  role: GitHubRole;
  keyVersion: number;
}

const GitHubInviteCodeDialog: React.FC<{
  t: Translate;
  invite: GeneratedInviteState | null;
  onClose: () => void;
}> = ({ t, invite, onClose }) => {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [invite?.inviteCode]);

  const handleCopy = async () => {
    if (!invite) return;
    try {
      await navigator.clipboard.writeText(invite.inviteCode);
      setCopied(true);
      toast.success(tx(t, 'githubProject.invite.copiedToast', 'Invite code copied to clipboard.'));
    } catch {
      toast.error(tx(t, 'githubProject.invite.copyFailed', 'Could not copy invite code. Select and copy it manually.'));
    }
  };

  return (
    <Dialog open={invite !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="max-w-[calc(100vw-2rem)] grid-cols-[minmax(0,1fr)] overflow-hidden sm:max-w-[540px] z-[70]"
        data-github-invite-dialog
      >
        <DialogHeader className="min-w-0 pr-6">
          <DialogTitle className="min-w-0 whitespace-normal break-words [overflow-wrap:anywhere]">
            {tx(t, 'githubProject.invite.dialogTitle', 'One-time invite code for @{username}', {
              username: invite?.invitedLogin ?? '',
            })}
          </DialogTitle>
          <DialogDescription className="min-w-0 whitespace-normal break-words [overflow-wrap:anywhere]">
            {tx(
              t,
              'githubProject.invite.dialogInstruction',
              'Send this code to your teammate; GitHub never sees the encryption key.',
            )}
          </DialogDescription>
        </DialogHeader>

        {invite ? (
          <div className="min-w-0 space-y-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <GitHubRoleBadge role={invite.role} label={formatGitHubRoleLabel(t, invite.role)} />
              <span>
                {tx(t, 'githubProject.invite.keyVersionNote', 'Encrypted with Key v{version} · shown once', {
                  version: invite.keyVersion,
                })}
              </span>
            </div>
            <Textarea
              readOnly
              rows={4}
              value={invite.inviteCode}
              spellCheck={false}
              className="font-mono text-xs [overflow-wrap:anywhere]"
              data-github-invite-code
            />
          </div>
        ) : null}

        <DialogFooter className="flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className={`gap-1.5 ${WRAP_BUTTON}`}
            data-github-copy-invite
            onClick={() => void handleCopy()}
          >
            {copied ? <Check size={14} className="shrink-0" /> : <Copy size={14} className="shrink-0" />}
            {copied
              ? tx(t, 'githubProject.invite.copied', 'Copied')
              : tx(t, 'githubProject.invite.copy', 'Copy invite code')}
          </Button>
          <Button type="button" className={WRAP_BUTTON} onClick={onClose}>
            {tx(t, 'githubProject.invite.close', 'Done')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export interface GitHubProjectMembersProps {
  localProjectId: ClowderProjectId;
  remoteProjectId: string;
  projectName: string;
  owner: string;
  repo: string;
  branch: string;
  currentUserLogin: string;
  role: GitHubRole;
  keyVersion: number;
  vault?: SyncableVaultData;
  groupPath?: string | null;
  secretItems?: readonly SecretItem[];
  disabled?: boolean;
  onKeyRotated?: (result: GitHubKeyRotationResult) => void;
  onMemberChanged?: () => void;
  bridge?: NetcattyGitHubRepoBridge;
}

export const GitHubProjectMembers: React.FC<GitHubProjectMembersProps> = ({
  localProjectId,
  remoteProjectId,
  projectName,
  owner,
  repo,
  branch,
  currentUserLogin,
  role,
  keyVersion,
  vault,
  groupPath,
  secretItems,
  disabled = false,
  onKeyRotated,
  onMemberChanged,
  bridge: bridgeProp,
}) => {
  const { t: rawT, resolvedLocale } = useI18n();
  const t = rawT as Translate;
  const bridge = bridgeProp ?? getDefaultGitHubRepoBridge();
  const isLead = canGitHubRoleManageMembers(role);
  const myLogin = normalizeGitHubLogin(currentUserLogin);

  const [collaborators, setCollaborators] = useState<GitHubRepoCollaborator[]>([]);
  const [pendingInvitations, setPendingInvitations] = useState<GitHubRepoPendingInvitation[]>([]);
  const [memberRecords, setMemberRecords] = useState<GitHubRepoMemberRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Add member form state (Lead only)
  const [newUsername, setNewUsername] = useState('');
  const [newRole, setNewRole] = useState<GitHubRole>('write');
  const [addFormError, setAddFormError] = useState<string | null>(null);
  const [generatedInvite, setGeneratedInvite] = useState<GeneratedInviteState | null>(null);

  // Remove member + rotation + secrets checklist state
  const [removing, setRemoving] = useState<GitHubRepoCollaborator | null>(null);
  const [lastRemovedLogin, setLastRemovedLogin] = useState<string | undefined>(undefined);
  const [localKeyVersion, setLocalKeyVersion] = useState<number>(keyVersion);
  const [checklist, setChecklist] = useState<GitHubSecretChecklistState | null>(() =>
    readGitHubSecretsChecklist(localProjectId),
  );

  useEffect(() => {
    setLocalKeyVersion((prev) => Math.max(prev, keyVersion));
  }, [keyVersion]);

  useEffect(() => {
    setChecklist(readGitHubSecretsChecklist(localProjectId));
  }, [localProjectId]);

  const effectiveKeyVersion = Math.max(keyVersion, localKeyVersion);

  const projectRecord = useMemo<GitHubProjectRecord>(() => ({
    id: localProjectId,
    uid: localProjectId,
    type: 'github_repo',
    kind: 'github_repo',
    name: projectName,
    createdAt: 0,
    owner,
    repo,
    branch,
    githubLogin: currentUserLogin,
    role,
    keyVersion: effectiveKeyVersion,
    projectId: remoteProjectId,
    isPersonal: false,
  }), [branch, currentUserLogin, effectiveKeyVersion, localProjectId, owner, projectName, remoteProjectId, repo, role]);

  const manager = useMemo(
    () => (bridgeProp ? new GitHubRepoManager({ bridge: bridgeProp }) : getGitHubRepoManager()),
    [bridgeProp],
  );

  const loadMemberDirectory = useCallback(async (): Promise<GitHubRepoMemberRecord[]> => {
    if (!bridge || typeof bridge.getFile !== 'function') return [];
    try {
      const fileRes = await bridge.getFile({
        owner,
        repo,
        path: GITHUB_REPO_MEMBERS_PATH,
        ref: branch,
      });
      if (!fileRes.ok || !fileRes.exists) return [];
      const parsed = JSON.parse(fileRes.content) as unknown;
      if (validateGitHubMembersFile(parsed)) {
        return parsed.members;
      }
      if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { members?: unknown }).members)) {
        return ((parsed as { members: GitHubRepoMemberRecord[] }).members).filter(
          (entry) => Boolean(entry && typeof entry.githubLogin === 'string' && entry.boxPub && entry.signPub),
        );
      }
      return [];
    } catch {
      return [];
    }
  }, [branch, bridge, owner, repo]);

  const loadMembers = useCallback(async () => {
    if (!bridge) {
      setError(tx(t, 'githubProject.error.bridgeUnavailable', 'GitHub sync bridge is unavailable in this window.'));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [collabRes, records] = await Promise.all([
        bridge.listCollaborators({ owner, repo }),
        loadMemberDirectory(),
      ]);
      if (collabRes.ok === false) {
        if (collabRes.error.code === 'forbidden' || collabRes.error.status === 403) {
          setMemberRecords(records);
          setPendingInvitations([]);
          setCollaborators(
            records.map((rec, index) => ({
              id: rec.githubUserId ?? index + 1,
              login: rec.githubLogin,
              role: rec.role,
              clowderRole: githubRoleToClowderRole(rec.role),
            })),
          );
          return;
        }
        setError(describeBridgeError(t, collabRes.error));
        return;
      }
      setCollaborators(collabRes.collaborators);
      setPendingInvitations(collabRes.pendingInvitations ?? []);
      setMemberRecords(records);
    } catch (err) {
      setError(err instanceof Error ? err.message : tx(t, 'githubProject.error.unknown', 'Something went wrong while contacting GitHub.'));
    } finally {
      setLoading(false);
    }
  }, [bridge, loadMemberDirectory, owner, repo, t]);

  useEffect(() => {
    void loadMembers();
  }, [loadMembers]);

  const memberRecordByLogin = useMemo(() => {
    const map = new Map<string, GitHubRepoMemberRecord>();
    for (const record of memberRecords) {
      map.set(normalizeGitHubLogin(record.githubLogin), record);
    }
    return map;
  }, [memberRecords]);

  const leads = useMemo(
    () => collaborators.filter((collab) => collab.role === 'admin'),
    [collaborators],
  );

  const handleAddMember = useCallback(async (event: React.FormEvent) => {
    event.preventDefault();
    if (!isLead || disabled || busy) return;
    if (!bridge) {
      setAddFormError(tx(t, 'githubProject.error.bridgeUnavailable', 'GitHub sync bridge is unavailable in this window.'));
      return;
    }
    const cleaned = newUsername.trim().replace(/^@+/, '');
    if (!isValidGitHubLogin(cleaned)) {
      setAddFormError(tx(t, 'githubProject.members.invalidUsername', 'Enter a valid GitHub username (letters, numbers, and single hyphens).'));
      return;
    }

    setAddFormError(null);
    setBusy(true);
    try {
      const roleRes = await bridge.setCollaboratorRole({
        owner,
        repo,
        username: cleaned,
        role: newRole,
      });
      if (roleRes.ok === false) {
        const msg = describeBridgeError(t, roleRes.error);
        setAddFormError(msg);
        toast.error(msg, tx(t, 'githubProject.members.addFailedTitle', 'Could not add member'));
        return;
      }

      const inviteRes = await bridge.createInvite({
        owner,
        repo,
        projectId: remoteProjectId,
        role: newRole,
        invitedLogin: cleaned,
      });
      if (inviteRes.ok === false) {
        const msg = describeBridgeError(t, inviteRes.error);
        setAddFormError(
          tx(
            t,
            'githubProject.members.inviteAfterRoleFailed',
            'Granted GitHub access to @{username}, but creating the encryption invite code failed: {reason}',
            { username: cleaned, reason: msg },
          ),
        );
        toast.warning(msg);
        await loadMembers();
        return;
      }

      setNewUsername('');
      setGeneratedInvite({
        inviteCode: inviteRes.inviteCode,
        invitedLogin: cleaned,
        role: newRole,
        keyVersion: inviteRes.keyVersion,
      });
      toast.success(
        tx(t, 'githubProject.members.addedToast', 'Invited @{username} as {role}.', {
          username: cleaned,
          role: formatGitHubRoleLabel(t, newRole),
        }),
      );
      onMemberChanged?.();
      await loadMembers();
    } catch (err) {
      const msg = err instanceof Error ? err.message : tx(t, 'githubProject.error.unknown', 'Something went wrong while contacting GitHub.');
      setAddFormError(msg);
      toast.error(msg, tx(t, 'githubProject.members.addFailedTitle', 'Could not add member'));
    } finally {
      setBusy(false);
    }
  }, [bridge, busy, disabled, isLead, loadMembers, newRole, newUsername, onMemberChanged, owner, remoteProjectId, repo, t]);

  const handleReissueInvite = useCallback(async (invite: GitHubRepoPendingInvitation) => {
    if (!isLead || disabled || busy || !bridge) return;
    setBusy(true);
    try {
      const inviteRes = await bridge.createInvite({
        owner,
        repo,
        projectId: remoteProjectId,
        role: invite.role,
        invitedLogin: invite.inviteeLogin,
      });
      if (inviteRes.ok === false) {
        toast.error(describeBridgeError(t, inviteRes.error), tx(t, 'githubProject.members.addFailedTitle', 'Could not create invite code'));
        return;
      }
      setGeneratedInvite({
        inviteCode: inviteRes.inviteCode,
        invitedLogin: invite.inviteeLogin,
        role: invite.role,
        keyVersion: inviteRes.keyVersion,
      });
    } finally {
      setBusy(false);
    }
  }, [bridge, busy, disabled, isLead, owner, remoteProjectId, repo, t]);

  const handleRoleChange = useCallback(async (member: GitHubRepoCollaborator, nextRole: GitHubRole) => {
    if (!isLead || disabled || busy || !bridge || member.role === nextRole) return;
    const previousKeyVersion = effectiveKeyVersion;
    setBusy(true);
    try {
      const res = await manager.manageMembers(projectRecord, {
        type: 'changeRole',
        username: member.login,
        role: nextRole,
      });
      setCollaborators((prev) =>
        prev.map((entry) =>
          normalizeGitHubLogin(entry.login) === normalizeGitHubLogin(member.login)
            ? { ...entry, role: nextRole }
            : entry,
        ),
      );
      if (res.action === 'changeRole' && typeof res.newKeyVersion === 'number') {
        setLocalKeyVersion(res.newKeyVersion);
        onKeyRotated?.({
          keyVersion: res.newKeyVersion,
          previousKeyVersion,
          keyPin: res.keyPin ?? '',
        });
      }
      toast.success(
        tx(t, 'githubProject.members.roleUpdatedToast', 'Updated @{username} to {role}.', {
          username: member.login,
          role: formatGitHubRoleLabel(t, nextRole),
        }),
      );
      onMemberChanged?.();
      await loadMembers();
    } catch (err) {
      const msg = isGitHubRepoClientError(err)
        ? describeBridgeError(t, { code: err.code, message: err.message, status: err.status })
        : (err instanceof Error ? err.message : tx(t, 'githubProject.error.unknown', 'Something went wrong while contacting GitHub.'));
      toast.error(msg, tx(t, 'githubProject.members.roleFailedTitle', 'Could not update role'));
    } finally {
      setBusy(false);
    }
  }, [bridge, busy, disabled, effectiveKeyVersion, isLead, loadMembers, manager, onKeyRotated, onMemberChanged, projectRecord, t]);

  const handleConfirmRemove = useCallback(async () => {
    if (!removing || !isLead || !bridge) return;
    const target = removing;
    const previousKeyVersion = effectiveKeyVersion;
    setBusy(true);
    try {
      const res = await manager.manageMembers(projectRecord, {
        type: 'remove',
        username: target.login,
      });
      if (res.action !== 'remove') {
        setRemoving(null);
        return;
      }

      const localItems = collectProjectSecretItems(localProjectId, vault, groupPath, secretItems);
      const items = mergeRepoSecretHints(localItems, res.secretsToChange);

      setLocalKeyVersion(res.newKeyVersion);
      onKeyRotated?.({
        keyVersion: res.newKeyVersion,
        previousKeyVersion,
        keyPin: res.keyPin,
      });
      toast.success(
        tx(
          t,
          'githubProject.members.removedRotatedToast',
          'Removed @{username} and rotated project key to v{version}.',
          { username: target.login, version: res.newKeyVersion },
        ),
      );
      const nextChecklist = mergeSecretChecklist(checklist, target.login, items, false);
      setLastRemovedLogin(target.login);
      setChecklist(nextChecklist);
      writeGitHubSecretsChecklist(localProjectId, nextChecklist);
      setRemoving(null);
      onMemberChanged?.();
      await loadMembers();
    } catch (err) {
      const reason = isGitHubRepoClientError(err)
        ? describeBridgeError(t, { code: err.code, message: err.message, status: err.status })
        : (err instanceof Error ? err.message : tx(t, 'githubProject.error.unknown', 'Something went wrong while contacting GitHub.'));
      if (err && typeof err === 'object' && (err as { collaboratorRemoved?: boolean }).collaboratorRemoved === true) {
        const items = collectProjectSecretItems(localProjectId, vault, groupPath, secretItems);
        toast.warning(
          tx(
            t,
            'githubProject.members.removedRotateFailedToast',
            'Removed @{username} on GitHub, but key rotation failed: {reason}',
            { username: target.login, reason },
          ),
        );
        const nextChecklist = mergeSecretChecklist(checklist, target.login, items, true, reason);
        setLastRemovedLogin(target.login);
        setChecklist(nextChecklist);
        writeGitHubSecretsChecklist(localProjectId, nextChecklist);
        setRemoving(null);
        onMemberChanged?.();
        await loadMembers();
        return;
      }
      toast.error(reason, tx(t, 'githubProject.members.removeFailedTitle', 'Could not remove member'));
      setRemoving(null);
    } finally {
      setBusy(false);
    }
  }, [
    bridge,
    checklist,
    effectiveKeyVersion,
    groupPath,
    isLead,
    loadMembers,
    localProjectId,
    manager,
    onKeyRotated,
    onMemberChanged,
    projectRecord,
    removing,
    secretItems,
    t,
    vault,
  ]);

  const handleRetryRotate = useCallback(async () => {
    if (!isLead || disabled || busy || !bridge) return;
    const previousKeyVersion = effectiveKeyVersion;
    setBusy(true);
    try {
      const rotated = await manager.rotateProjectKey(projectRecord, {
        ...(lastRemovedLogin ? { removedUsername: lastRemovedLogin } : {}),
      });
      setLocalKeyVersion(rotated.newKeyVersion);
      onKeyRotated?.({
        keyVersion: rotated.newKeyVersion,
        previousKeyVersion,
        keyPin: rotated.keyPin,
      });
      if (checklist) {
        const cleared: GitHubSecretChecklistState = {
          removed: checklist.removed,
          items: checklist.items,
          checkedKeys: checklist.checkedKeys,
          at: checklist.at,
        };
        setChecklist(cleared);
        writeGitHubSecretsChecklist(localProjectId, cleared);
      }
      toast.success(
        tx(t, 'githubProject.members.rotatedToast', 'Project key rotated to v{version}.', {
          version: rotated.newKeyVersion,
        }),
      );
      onMemberChanged?.();
      await loadMembers();
    } catch (err) {
      const msg = isGitHubRepoClientError(err)
        ? describeBridgeError(t, { code: err.code, message: err.message, status: err.status })
        : (err instanceof Error ? err.message : tx(t, 'githubProject.error.unknown', 'Something went wrong while contacting GitHub.'));
      toast.error(msg, tx(t, 'githubProject.members.rotateFailedTitle', 'Key rotation failed'));
    } finally {
      setBusy(false);
    }
  }, [
    bridge,
    busy,
    checklist,
    disabled,
    effectiveKeyVersion,
    isLead,
    lastRemovedLogin,
    loadMembers,
    localProjectId,
    manager,
    onKeyRotated,
    onMemberChanged,
    projectRecord,
    t,
  ]);

  const handleToggleSecretItem = useCallback((itemKey: string) => {
    setChecklist((prev) => {
      if (!prev) return prev;
      const exists = prev.checkedKeys.includes(itemKey);
      const next: GitHubSecretChecklistState = {
        ...prev,
        checkedKeys: exists
          ? prev.checkedKeys.filter((k) => k !== itemKey)
          : [...prev.checkedKeys, itemKey],
      };
      writeGitHubSecretsChecklist(localProjectId, next);
      return next;
    });
  }, [localProjectId]);

  const handleDismissChecklist = useCallback(() => {
    setChecklist(null);
    writeGitHubSecretsChecklist(localProjectId, null);
  }, [localProjectId]);

  const locked = disabled || busy;

  return (
    <SettingsSection
      title={tx(t, 'githubProject.members.title', 'Members & access')}
      leading={<Users size={16} className="shrink-0 text-muted-foreground" />}
      actions={(
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={`gap-1.5 ${WRAP_SM_BUTTON}`}
          disabled={locked || loading}
          data-github-members-refresh
          onClick={() => void loadMembers()}
        >
          {loading ? <Loader2 size={14} className="shrink-0 animate-spin" /> : <RefreshCw size={14} className="shrink-0" />}
          {tx(t, 'githubProject.members.refresh', 'Refresh')}
        </Button>
      )}
    >
      <SettingCard padded className="min-w-0 space-y-4" data-github-members-card>
        {checklist ? (
          <GitHubSecretsRotationChecklist
            t={t}
            checklist={checklist}
            busy={locked}
            onToggleItem={handleToggleSecretItem}
            onRetryRotate={isLead && checklist.rotateFailed ? () => void handleRetryRotate() : undefined}
            onDone={handleDismissChecklist}
          />
        ) : null}

        {!isLead ? (
          <div
            role="status"
            data-github-lead-explanation
            className="flex min-w-0 items-start gap-2 rounded-md border border-border bg-muted/40 p-2.5 text-xs text-muted-foreground"
          >
            <Shield size={14} className="mt-0.5 shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {leads.length > 0
                ? tx(
                    t,
                    'githubProject.members.nonLeadNamed',
                    'Only a project Lead can add or remove members or change roles. Project Lead: {leads}.',
                    { leads: leads.map((lead) => `@${lead.login}`).join(', ') },
                  )
                : tx(
                    t,
                    'githubProject.members.nonLeadGeneric',
                    'Only a project Lead (Admin) can add or remove members or change roles.',
                  )}
            </span>
          </div>
        ) : null}

        {error ? (
          <div
            role="alert"
            data-github-members-error
            className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-700 dark:text-red-300"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{error}</span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={WRAP_SM_BUTTON}
              disabled={loading}
              onClick={() => void loadMembers()}
            >
              {tx(t, 'githubProject.members.retry', 'Retry')}
            </Button>
          </div>
        ) : null}

        {loading && collaborators.length === 0 ? (
          <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground" data-github-members-loading>
            <Loader2 size={14} className="shrink-0 animate-spin" />
            <span>{tx(t, 'githubProject.members.loading', 'Loading repository collaborators...')}</span>
          </div>
        ) : collaborators.length > 0 ? (
          <ul className="min-w-0 space-y-2" data-github-members>
            {collaborators.map((member) => {
              const normalized = normalizeGitHubLogin(member.login);
              const isSelf = normalized === myLogin;
              const record = memberRecordByLogin.get(normalized);
              return (
                <li
                  key={member.id || normalized}
                  data-github-member={normalized}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5 text-sm"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    {member.avatarUrl ? (
                      <img
                        src={member.avatarUrl}
                        alt=""
                        className="h-7 w-7 shrink-0 rounded-full border border-border"
                        referrerPolicy="no-referrer"
                        crossOrigin="anonymous"
                      />
                    ) : null}
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="min-w-0 font-medium [overflow-wrap:anywhere]">@{member.login}</span>
                        {isSelf ? (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            ({tx(t, 'githubProject.members.you', 'You')})
                          </span>
                        ) : null}
                        <GitHubRoleBadge
                          role={member.role}
                          label={formatGitHubRoleLabel(t, member.role)}
                          data-github-member-role={member.role}
                        />
                      </div>
                      {record?.fingerprint ? (
                        <div className="min-w-0 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                          {record.fingerprint}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {isLead && !isSelf ? (
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Select
                        value={member.role}
                        disabled={locked}
                        onValueChange={(value) => void handleRoleChange(member, value as GitHubRole)}
                      >
                        <SelectTrigger
                          className="h-8 w-[150px] max-w-full"
                          aria-label={tx(t, 'githubProject.members.roleSelectAria', 'Role for @{username}', {
                            username: member.login,
                          })}
                          data-github-role-select={normalized}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {GITHUB_ROLE_ORDER.map((roleOption) => (
                            <SelectItem key={roleOption} value={roleOption}>
                              {formatGitHubRoleLabel(t, roleOption)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={`${WRAP_SM_BUTTON} gap-1 text-red-600 dark:text-red-400`}
                        disabled={locked}
                        data-github-remove-member={normalized}
                        onClick={() => setRemoving(member)}
                      >
                        <Trash2 size={14} className="shrink-0" />
                        {tx(t, 'githubProject.members.remove', 'Remove')}
                      </Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : !error ? (
          <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]" data-github-members-empty>
            {tx(t, 'githubProject.members.empty', 'No collaborators found for this repository.')}
          </p>
        ) : null}

        {pendingInvitations.length > 0 ? (
          <div className="min-w-0 space-y-2" data-github-pending-invitations>
            <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Clock size={13} className="shrink-0" />
              <span>{tx(t, 'githubProject.members.pendingTitle', 'Pending GitHub invitations')}</span>
            </div>
            <ul className="min-w-0 space-y-1.5">
              {pendingInvitations.map((invite) => {
                const normalized = normalizeGitHubLogin(invite.inviteeLogin);
                const createdLabel = (() => {
                  const date = new Date(invite.createdAt);
                  return Number.isNaN(date.getTime())
                    ? invite.createdAt
                    : date.toLocaleDateString(resolvedLocale || undefined);
                })();
                return (
                  <li
                    key={invite.id}
                    data-github-pending-invite={invite.id}
                    className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-border bg-muted/20 p-2.5 text-xs"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="min-w-0 font-medium [overflow-wrap:anywhere]">@{invite.inviteeLogin}</span>
                        <GitHubRoleBadge
                          role={invite.role}
                          label={formatGitHubRoleLabel(t, invite.role)}
                          data-github-member-role={invite.role}
                        />
                        <Badge variant="outline" className="shrink-0">
                          {invite.expired
                            ? tx(t, 'githubProject.members.pendingExpired', 'Expired')
                            : tx(t, 'githubProject.members.pendingBadge', 'Pending invitation')}
                        </Badge>
                      </div>
                      <div className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
                        {tx(t, 'githubProject.members.invitedOn', 'Invited {date}', { date: createdLabel })}
                      </div>
                    </div>
                    {isLead ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={`gap-1.5 ${WRAP_SM_BUTTON}`}
                        disabled={locked}
                        data-github-reissue-invite={normalized}
                        onClick={() => void handleReissueInvite(invite)}
                      >
                        <KeyRound size={13} className="shrink-0" />
                        {tx(t, 'githubProject.members.newInviteCode', 'New invite code')}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}

        {isLead ? (
          <form
            data-github-add-member-form
            onSubmit={(event) => void handleAddMember(event)}
            className="min-w-0 space-y-2.5 rounded-lg border border-border bg-muted/20 p-3"
          >
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs font-medium">
                {tx(t, 'githubProject.members.addTitle', 'Add Member')}
              </div>
              <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {tx(
                  t,
                  'githubProject.members.addDesc',
                  'Grant GitHub collaborator access and generate a one-time encrypted invite code to share out of band.',
                )}
              </p>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Input
                type="text"
                value={newUsername}
                onChange={(event) => {
                  setNewUsername(event.target.value);
                  if (addFormError) setAddFormError(null);
                }}
                placeholder={tx(t, 'githubProject.members.usernamePlaceholder', 'GitHub username (e.g. octocat)')}
                aria-label={tx(t, 'githubProject.members.usernameAria', 'GitHub username')}
                disabled={locked}
                className="h-9 min-w-[180px] flex-1"
                data-github-add-username
              />
              <Select
                value={newRole}
                disabled={locked}
                onValueChange={(value) => setNewRole(value as GitHubRole)}
              >
                <SelectTrigger
                  className="h-9 w-[160px] max-w-full"
                  aria-label={tx(t, 'githubProject.members.newRoleAria', 'New member role')}
                  data-github-add-role
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {GITHUB_ROLE_ORDER.map((roleOption) => (
                    <SelectItem key={roleOption} value={roleOption}>
                      {formatGitHubRoleLabel(t, roleOption)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                type="submit"
                size="sm"
                className={`gap-1.5 ${WRAP_SM_BUTTON}`}
                disabled={locked || newUsername.trim().length === 0}
                data-github-add-submit
              >
                {busy ? <Loader2 size={14} className="shrink-0 animate-spin" /> : <UserPlus size={14} className="shrink-0" />}
                {tx(t, 'githubProject.members.addSubmit', 'Add Member')}
              </Button>
            </div>
            {addFormError ? (
              <p className="min-w-0 text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere]" role="alert" data-github-add-error>
                {addFormError}
              </p>
            ) : null}
          </form>
        ) : null}
      </SettingCard>

      <ConfirmDialog
        open={removing !== null}
        title={removing ? tx(t, 'githubProject.members.removeTitle', 'Remove @{username} from {project}?', {
          username: removing.login,
          project: projectName,
        }) : ''}
        message={removing ? tx(
          t,
          'githubProject.members.removeDesc',
          'This removes @{username} from {owner}/{repo} on GitHub and rotates the project encryption key to v{nextVersion} for the remaining members.\n\nAfter removal, you will see a checklist of server passwords and SSH keys @{username} had access to so you can rotate them on your servers.',
          {
            username: removing.login,
            owner,
            repo,
            nextVersion: effectiveKeyVersion + 1,
          },
        ) : undefined}
        confirmLabel={tx(t, 'githubProject.members.removeConfirm', 'Remove & rotate key')}
        destructive
        busy={busy}
        onOpenChange={(open) => {
          if (!open && !busy) setRemoving(null);
        }}
        onConfirm={() => void handleConfirmRemove()}
      />

      <GitHubInviteCodeDialog
        t={t}
        invite={generatedInvite}
        onClose={() => setGeneratedInvite(null)}
      />
    </SettingsSection>
  );
};

export default GitHubProjectMembers;

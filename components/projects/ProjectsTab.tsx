/**
 * Settings → Sync & Cloud → «Проекты» (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.4, 10.2 A4; Clowder v2 unified 3-tier sync):
 * - Tier 1 (Primary): GitHub Private Repo E2E sync via Device Flow;
 * - Tier 2 (Secondary): Self-hosted Clowder Server (1-click VPS SSH deploy + connect/invite);
 * - Tier 3 (Collapsed): Other Clouds (S3 / Backblaze B2 / WebDAV / Google Drive / OneDrive)
 *   preserving bucket creation/join and legacy Freedom bucket compatibility.
 */
import { ChevronLeft, ChevronRight, Github, RefreshCw } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { formatProtectiveBackupFailureMessage } from '../../application/localVaultBackups';
import {
  getGitHubRepoManager,
  GitHubRepoManager,
  readGitHubLastSyncAt,
  readGitHubProjectProblem,
  runWindowGitHubProjectRestore,
  runWindowGitHubProjectSync,
  type GitHubProjectRuntimeState,
} from '../../application/state/projects/githubRepoManager';
import { useOtherDeviceSummary } from '../../application/state/projects/projectOtherDevice';
import { listGroupsForNewProject, listSnippetPackagePaths } from '../../application/state/projects/projectGroupChecks';
import { useProjectRoundQuestion } from '../../application/state/projects/projectRoundQuestion';
import { readLocalClowderProjectsRegistry } from '../../application/state/projects/projectSyncChannels';
import { findProjectForTab, useProjectConfig, useProjectsList, type ProjectListEntry } from '../../application/state/projects/useProjectsList';
import { useServerProjectState } from '../../application/state/projects/useServerProjectState';
import { createWindowVaultLag, subscribeWindowVaultLag, withWindowVaultLagCheck } from '../../application/state/projects/vaultReplace';
import { applyTeamSyncResult, buildTeamSyncLocalData } from '../../application/state/teamSyncApply';
import { TEAM_PROVIDER_ORDER, type TeamSyncApplyContext } from '../../application/state/teamSyncRound';
import { listTeamGroupPaths } from '../../application/state/teamSyncView';
import { useCloudSync } from '../../application/state/useCloudSync';
import {
  FREEDOM_PROJECT_ID,
  clowderProjectLocalStorageKey,
  clowderProjectLocalStoragePrefix,
  findClowderProjectEntry,
  getClowderProjectProviderKind,
  listClowderGitHubProjects,
  readClowderProjectsRegistry,
  withClowderGitHubProjectKeyVersion,
  withClowderProjectSyncCategories,
  writeClowderProjectsRegistry,
  type ClowderProjectId,
  type ClowderProjectsStoragePort,
  type ClowderSyncProject,
  type GitHubProjectRecord,
} from '../../domain/clowderProjects';
import { serverHost } from '../../domain/clowderServer/accounts';
import { githubRoleToClowderRole, type GitHubRole } from '../../domain/githubRepoContract';
import type { PortForwardingRule } from '../../domain/models';
import type { ProjectAIRules, ProjectSftpBookmark } from '../../domain/projectCategories';
import type { ProjectSyncCategories } from '../../domain/projectSyncScope';
import { isProviderReadyForSync, type SyncPayload } from '../../domain/sync';
import type { TeamSyncApplyResult } from '../../domain/teamSync';
import { STORAGE_KEY_TEAM_SYNC_CONFIG } from '../../infrastructure/config/storageKeys';
import type { NetcattyGitHubRepoBridge } from '../../types/global/netcatty-bridge-github-repo';
import type { NetcattyVpsDeployBridge } from '../../types/global/netcatty-bridge-vps-deploy';
import { ConnectServerDialog } from '../clowderServer/ConnectServerDialog';
import { ServerAccountsSection } from '../clowderServer/ServerAccountsSection';
import { StatusDot } from '../cloud-sync/CloudSyncControls';
import { TeamSyncSettings, type TeamSyncSettingsProps } from '../cloud-sync/TeamSyncSettings';
import { formatLastSyncLabel, type Translate } from '../cloud-sync/TeamSyncSections';
import { SettingsAnchor, SettingsSection } from '../settings/settings-ui';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { GitHubProjectSettings, type GitHubProjectSyncStatus } from './GitHubProjectSettings';
import type { GitHubCommitSnapshotData } from './GitHubProjectHistory';
import { CreateProjectDialog, JoinProjectDialog } from './ProjectCloudDialogs';
import { ProjectMembershipSection } from './ProjectMembershipSection';
import { FreedomProjectNotices } from './ProjectNotices';
import { useServerProjectRemovedToasts } from './ProjectSpaceDialogs';
import { ProjectSyncCategoriesPanel } from './ProjectSyncCategoriesPanel';
import { ProjectSyncSettings } from './ProjectSyncSettings';
import { ServerProjectSettings } from './ServerProjectSettings';
import { SyncSetupWizard } from './SyncSetupWizard';
import { VpsDeployWizard } from './VpsDeployWizard';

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

function githubRoleLabel(t: TranslateFn, role: GitHubRole): string {
  const mapped = githubRoleToClowderRole(role);
  if (mapped === 'owner') return tr(t, 'syncWizard.role.owner', 'Lead');
  if (mapped === 'editor') return tr(t, 'syncWizard.role.editor', 'Editor');
  return tr(t, 'syncWizard.role.viewer', 'View Only');
}

const WRAP_BUTTON = 'h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-center [overflow-wrap:anywhere]';
const LOCAL_STORAGE_CHANGED_EVENT = 'netcatty:local-storage-adapter-changed';

function readJsonStorage<T>(key: string): T | null {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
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
      window.dispatchEvent(new CustomEvent<{ key: string }>(LOCAL_STORAGE_CHANGED_EVENT, { detail: { key } }));
      return true;
    } catch {
      return false;
    }
  },
};

const subscribeStorage = (listener: () => void) => {
  window.addEventListener('storage', listener);
  window.addEventListener(LOCAL_STORAGE_CHANGED_EVENT, listener);
  return () => {
    window.removeEventListener('storage', listener);
    window.removeEventListener(LOCAL_STORAGE_CHANGED_EVENT, listener);
  };
};

function readGitHubProjectsSnapshot(): string {
  try {
    return JSON.stringify(listClowderGitHubProjects(readLocalClowderProjectsRegistry()));
  } catch {
    return '[]';
  }
}

function useRegistryGitHubProjects(): GitHubProjectRecord[] {
  const raw = useSyncExternalStore(subscribeStorage, readGitHubProjectsSnapshot, readGitHubProjectsSnapshot);
  return useMemo(() => JSON.parse(raw) as GitHubProjectRecord[], [raw]);
}

function findLocalGitHubProject(projectId: string): GitHubProjectRecord | null {
  try {
    return listClowderGitHubProjects(readLocalClowderProjectsRegistry()).find((entry) => entry.id === projectId) ?? null;
  } catch {
    return null;
  }
}

function readSyncProjectSnapshot(projectId: ClowderProjectId | null): string {
  if (!projectId) return 'null';
  try {
    const entry = findClowderProjectEntry(readLocalClowderProjectsRegistry(), projectId);
    if (!entry || (entry.status !== 'bucket' && entry.status !== 'server' && entry.status !== 'github_repo')) {
      return 'null';
    }
    return JSON.stringify(entry.project);
  } catch {
    return 'null';
  }
}

function useRegistrySyncProject(projectId: ClowderProjectId | null): ClowderSyncProject | null {
  const read = useCallback(() => readSyncProjectSnapshot(projectId), [projectId]);
  const raw = useSyncExternalStore(subscribeStorage, read, read);
  return useMemo(() => JSON.parse(raw) as ClowderSyncProject | null, [raw]);
}

interface GitHubCardLocalState {
  groupPath: string | null;
  lastSyncAt: number | null;
  hasProblem: boolean;
  conflictCount: number;
}

function readGitHubCardStateSnapshot(projectId: ClowderProjectId): string {
  try {
    const cfg = readJsonStorage<{ groupPath?: unknown }>(`${clowderProjectLocalStoragePrefix(projectId)}team_sync_config_v1`);
    const groupPath = typeof cfg?.groupPath === 'string' && cfg.groupPath.trim() ? cfg.groupPath.trim() : null;
    const mirror = readJsonStorage<{ syncedAt?: unknown; lastSyncAt?: unknown; updatedAt?: unknown }>(
      clowderProjectLocalStorageKey(projectId, 'github_mirror_v1'),
    );
    const mirrorCandidate = mirror?.syncedAt ?? mirror?.lastSyncAt ?? mirror?.updatedAt;
    const mirrorLastSyncAt = typeof mirrorCandidate === 'number' && Number.isFinite(mirrorCandidate) ? mirrorCandidate : null;
    const storedLastSyncAt = readGitHubLastSyncAt(projectId);
    const lastSyncAt = storedLastSyncAt !== null && mirrorLastSyncAt !== null
      ? Math.max(storedLastSyncAt, mirrorLastSyncAt)
      : storedLastSyncAt ?? mirrorLastSyncAt;
    const problem = readJsonStorage<unknown>(clowderProjectLocalStorageKey(projectId, 'github_problem_v1'));
    const conflicts = readJsonStorage<{ items?: unknown[] } | unknown[]>(
      clowderProjectLocalStorageKey(projectId, 'github_conflicts_v1'),
    );
    const conflictCount = Array.isArray(conflicts)
      ? conflicts.length
      : Array.isArray(conflicts?.items)
        ? conflicts.items.length
        : 0;
    return JSON.stringify({
      groupPath,
      lastSyncAt,
      hasProblem: Boolean(problem),
      conflictCount,
    } satisfies GitHubCardLocalState);
  } catch {
    return JSON.stringify({ groupPath: null, lastSyncAt: null, hasProblem: false, conflictCount: 0 } satisfies GitHubCardLocalState);
  }
}

function useGitHubCardLocalState(projectId: ClowderProjectId): GitHubCardLocalState {
  const read = useCallback(() => readGitHubCardStateSnapshot(projectId), [projectId]);
  const raw = useSyncExternalStore(subscribeStorage, read, read);
  return useMemo(() => JSON.parse(raw) as GitHubCardLocalState, [raw]);
}

function readFreedomConfiguredSnapshot(): boolean {
  try {
    const cfg = readJsonStorage<{ groupPath?: unknown }>(STORAGE_KEY_TEAM_SYNC_CONFIG);
    return typeof cfg?.groupPath === 'string' && cfg.groupPath.trim().length > 0;
  } catch {
    return false;
  }
}

function useFreedomConfigured(): boolean {
  return useSyncExternalStore(subscribeStorage, readFreedomConfiguredSnapshot, readFreedomConfiguredSnapshot);
}

/** Props passed to worker #10 GitHubProjectSettings when mounted inside ProjectsTab. */
export interface GitHubProjectSettingsSlotProps {
  project: GitHubProjectRecord;
  projectId: ClowderProjectId;
  projectName: string;
  vault: TeamSyncSettingsProps['vault'];
  importDataFromString: TeamSyncSettingsProps['importDataFromString'];
  onBuildLocalPayload: TeamSyncSettingsProps['onBuildLocalPayload'];
  vaultReady: boolean;
  syncOnOpen: boolean;
  onLeft: () => void;
  categoriesSection?: React.ReactNode;
}

/** Props passed to worker #11 VpsDeployWizard when mounted inside ProjectsTab. */
export interface VpsDeployWizardSlotProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  vault: TeamSyncSettingsProps['vault'];
  groupPaths: readonly string[];
  onDeployed?: (projectId?: ClowderProjectId) => void;
}

export type ProjectsTabProps = Omit<TeamSyncSettingsProps, 'footer' | 'syncOnOpen'> & {
  /** Fork (clowder v2): optional extended sync categories forwarded to all sync providers. */
  portForwardingRules?: PortForwardingRule[];
  sftpBookmarks?: ProjectSftpBookmark[];
  aiRules?: ProjectAIRules;
  settings?: SyncPayload['settings'];
  importPortForwardingRules?: (rules: PortForwardingRule[]) => void;
  onSettingsApplied?: () => void;
  /** 1.2 «Новая группа…»: adds a top-level group to this window's vault (once a project is created on it). */
  onCreateGroup?: (groupPath: string) => void;
  /** Worker #10 slot: renders GitHubProjectSettings when a GitHub project card is opened. */
  renderGitHubProjectSettings?: (slotProps: GitHubProjectSettingsSlotProps) => React.ReactNode;
  /** Worker #11 callback: opens an external VPS deploy wizard flow. */
  onOpenVpsDeploy?: () => void;
  /** Worker #11 slot: renders VpsDeployWizard controlled by ProjectsTab when Tier 2 deploy is clicked. */
  renderVpsDeployWizard?: (slotProps: VpsDeployWizardSlotProps) => React.ReactNode;
  /** Worker #12 slot: renders ProjectSyncCategoriesPanel for a given project. */
  renderProjectCategories?: (project: ClowderSyncProject) => React.ReactNode;
  /** Optional GitHub bridge override (DI for tests). */
  githubBridge?: NetcattyGitHubRepoBridge | null;
  /** Optional VPS deploy bridge override (DI for tests). */
  vpsDeployBridge?: NetcattyVpsDeployBridge;
  /** Optional external URL opener (DI for tests). */
  onOpenExternal?: (url: string) => void | Promise<void>;
  /** Optional polling delay override in ms (for deterministic tests). */
  pollIntervalOverrideMs?: number;
};

/** The cloud of a card: provider, then the bucket and prefix (S3) or the host (WebDAV). */
function describeCardCloud(t: Translate, provider: string | undefined, config: unknown): string {
  if (!provider) return t('cloudSync.provider.notConnected');
  const settings = (config && typeof config === 'object' ? config : {}) as { bucket?: unknown; prefix?: unknown; endpoint?: unknown };
  const name = provider === 's3' ? t('cloudSync.provider.s3') : provider === 'webdav' ? t('cloudSync.provider.webdav') : provider;
  if (provider === 's3' && typeof settings.bucket === 'string') {
    return `${name} · ${settings.bucket}${typeof settings.prefix === 'string' && settings.prefix ? `/${settings.prefix}` : ''}`;
  }
  if (provider === 'webdav' && typeof settings.endpoint === 'string') {
    try {
      return `${name} · ${new URL(settings.endpoint).host}`;
    } catch {
      return name;
    }
  }
  return name;
}

const ProjectCard: React.FC<{
  t: Translate;
  entry: ProjectListEntry;
  onOpen: (syncNow: boolean) => void;
}> = ({ t, entry, onOpen }) => {
  const sync = useCloudSync(entry.id);
  const config = useProjectConfig(entry.id);
  const question = useProjectRoundQuestion(entry.id);
  const waiting = useOtherDeviceSummary().some((summary) => summary.projectId === entry.id && summary.needsAnswer);
  const needsAnswer = Boolean(question) || waiting;
  const provider = TEAM_PROVIDER_ORDER.find((id) => isProviderReadyForSync(sync.providers[id] as never));
  const connection = provider ? sync.providers[provider] : undefined;
  const status = sync.isSyncing
    ? 'syncing'
    : needsAnswer
      ? 'error'
      : provider && config.groupPath && sync.isUnlocked
        ? 'connected'
        : 'disconnected';
  const ready = Boolean(provider) && sync.securityState !== 'NO_KEY';
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4" data-project-id={entry.id} data-project-type="bucket">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 font-medium [overflow-wrap:anywhere]" title={entry.name}>{entry.name}</span>
            <StatusDot status={status} className="shrink-0" />
            {needsAnswer ? (
              <span className="shrink-0 whitespace-nowrap rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-300">
                {t('projects.roundQuestion.needsAnswer')}
              </span>
            ) : null}
          </div>
          <span className="block text-xs text-muted-foreground">{t('projects.list.type.bucket')}</span>
        </div>
        <div className="flex flex-wrap shrink-0 gap-2">
          <Button size="sm" variant="outline" className={`gap-1.5 ${WRAP_BUTTON}`} disabled={!ready || sync.isSyncing} onClick={() => onOpen(true)}>
            <RefreshCw size={14} className="shrink-0" />
            {t('projects.list.sync')}
          </Button>
          <Button size="sm" variant="ghost" className={`gap-1 ${WRAP_BUTTON}`} onClick={() => onOpen(false)}>
            {t('projects.list.open')}
            <ChevronRight size={14} className="shrink-0" />
          </Button>
        </div>
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
        <dt className="text-muted-foreground">{t('teamSync.status.group')}</dt>
        <dd className="min-w-0 [overflow-wrap:anywhere]">{config.groupPath ?? t('teamSync.group.none')}</dd>
        <dt className="text-muted-foreground">{t('teamSync.status.cloud')}</dt>
        <dd className="min-w-0 [overflow-wrap:anywhere]">{describeCardCloud(t, provider, connection?.config)}</dd>
        <dt className="text-muted-foreground">{t('teamSync.status.lastSync')}</dt>
        <dd className="min-w-0">{formatLastSyncLabel(t, connection?.lastSync)}</dd>
      </dl>
    </div>
  );
};

/** Fork (clowder server, B4): the card of a server project — its server instead of a cloud. */
const ServerProjectCard: React.FC<{
  t: Translate;
  entry: ProjectListEntry;
  onOpen: (syncNow: boolean) => void;
}> = ({ t, entry, onOpen }) => {
  const server = useServerProjectState(entry.id);
  const config = useProjectConfig(entry.id);
  const question = useProjectRoundQuestion(entry.id);
  const waiting = useOtherDeviceSummary().some((summary) => summary.projectId === entry.id && summary.needsAnswer);
  const needsAnswer = Boolean(question) || waiting || server.conflicts.length > 0;
  const ready = Boolean(server.account) && !server.account?.needsLogin;
  // B4 review CRY-4: a pull stuck before a change that did not open (or a key this device cannot trust) is no green dot.
  const status = server.syncing ? 'syncing' : needsAnswer || server.problem ? 'error' : ready && config.groupPath ? 'connected' : 'disconnected';
  const role = entry.server ? t(`clowderServer.role.${entry.server.role}`) : '';
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4" data-project-id={entry.id} data-project-type="server">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 font-medium [overflow-wrap:anywhere]" title={entry.name}>{entry.name}</span>
            <StatusDot status={status} className="shrink-0" />
            {needsAnswer ? (
              <span className="shrink-0 whitespace-nowrap rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-300">
                {t('projects.roundQuestion.needsAnswer')}
              </span>
            ) : null}
          </div>
          <span className="block text-xs text-muted-foreground">{t('clowderServer.projects.type')}</span>
        </div>
        <div className="flex flex-wrap shrink-0 gap-2">
          <Button size="sm" variant="outline" className={`gap-1.5 ${WRAP_BUTTON}`} disabled={!ready || server.syncing} onClick={() => onOpen(true)}>
            <RefreshCw size={14} className="shrink-0" />
            {t('projects.list.sync')}
          </Button>
          <Button size="sm" variant="ghost" className={`gap-1 ${WRAP_BUTTON}`} onClick={() => onOpen(false)}>
            {t('projects.list.open')}
            <ChevronRight size={14} className="shrink-0" />
          </Button>
        </div>
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
        <dt className="text-muted-foreground">{t('teamSync.status.group')}</dt>
        <dd className="min-w-0 [overflow-wrap:anywhere]">{config.groupPath ?? t('teamSync.group.none')}</dd>
        <dt className="text-muted-foreground">{t('clowderServer.projects.server')}</dt>
        <dd className="min-w-0 [overflow-wrap:anywhere]">
          {server.account ? `${serverHost(server.account.url)} · ${server.account.username} · ${role}` : t('clowderServer.projectPage.noAccount')}
        </dd>
        <dt className="text-muted-foreground">{t('teamSync.status.lastSync')}</dt>
        <dd className="min-w-0">{formatLastSyncLabel(t, server.lastSyncAt ?? undefined)}</dd>
      </dl>
      {server.problem ? (
        <p className="text-xs text-amber-700 dark:text-amber-300 [overflow-wrap:anywhere]" data-server-problem>{t('clowderServer.problem.card')}</p>
      ) : null}
    </div>
  );
};

/** Clowder v2: card for a GitHub Private Repo E2E sync project. */
const GitHubProjectCard: React.FC<{
  t: TranslateFn;
  project: GitHubProjectRecord;
  onOpen: (syncNow: boolean) => void;
}> = ({ t, project, onOpen }) => {
  const local = useGitHubCardLocalState(project.id);
  const question = useProjectRoundQuestion(project.id);
  const waiting = useOtherDeviceSummary().some((summary) => summary.projectId === project.id && summary.needsAnswer);
  const needsAnswer = Boolean(question) || waiting || local.conflictCount > 0;
  const status = needsAnswer || local.hasProblem
    ? 'error'
    : local.lastSyncAt !== null
      ? 'connected'
      : 'disconnected';
  const roleText = githubRoleLabel(t, project.role);
  const repoSlug = `${project.owner}/${project.repo}`;

  return (
    <div
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
      data-project-id={project.id}
      data-project-type="github_repo"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Github size={15} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 font-medium [overflow-wrap:anywhere]" title={project.name}>{project.name}</span>
            <StatusDot status={status} className="shrink-0" />
            {project.isPersonal ? (
              <Badge variant="secondary" className="shrink-0">
                {tr(t, 'syncWizard.github.personalBadge', 'Personal')}
              </Badge>
            ) : null}
            <Badge variant="outline" className="shrink-0" data-github-role={project.role}>
              {roleText}
            </Badge>
            {needsAnswer ? (
              <span className="shrink-0 whitespace-nowrap rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-300">
                {t('projects.roundQuestion.needsAnswer')}
              </span>
            ) : null}
          </div>
          <span className="block text-xs text-muted-foreground">
            {tr(t, 'syncWizard.github.projectType', 'GitHub Private Repo')}
          </span>
        </div>
        <div className="flex flex-wrap shrink-0 gap-2">
          <Button size="sm" variant="outline" className={`gap-1.5 ${WRAP_BUTTON}`} onClick={() => onOpen(true)}>
            <RefreshCw size={14} className="shrink-0" />
            {t('projects.list.sync')}
          </Button>
          <Button size="sm" variant="ghost" className={`gap-1 ${WRAP_BUTTON}`} onClick={() => onOpen(false)}>
            {t('projects.list.open')}
            <ChevronRight size={14} className="shrink-0" />
          </Button>
        </div>
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
        <dt className="text-muted-foreground">{tr(t, 'syncWizard.github.repoLabel', 'Repository')}</dt>
        <dd className="min-w-0 font-mono [overflow-wrap:anywhere]">{repoSlug}</dd>
        <dt className="text-muted-foreground">{tr(t, 'syncWizard.github.accountLabel', 'GitHub')}</dt>
        <dd className="min-w-0 [overflow-wrap:anywhere]">@{project.githubLogin} · {roleText}</dd>
        {local.groupPath ? (
          <>
            <dt className="text-muted-foreground">{t('teamSync.status.group')}</dt>
            <dd className="min-w-0 [overflow-wrap:anywhere]">{local.groupPath}</dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">{t('teamSync.status.lastSync')}</dt>
        <dd className="min-w-0">{formatLastSyncLabel(t as Translate, local.lastSyncAt ?? undefined)}</dd>
      </dl>
      {local.hasProblem ? (
        <p className="text-xs text-amber-700 dark:text-amber-300 [overflow-wrap:anywhere]" data-github-problem>
          {tr(t, 'syncWizard.github.problemCard', 'Last GitHub sync needs attention. Open the project for details.')}
        </p>
      ) : null}
    </div>
  );
};

/** Default GitHub Private Repo project settings page wired live to GitHubRepoManager. */
const DefaultGitHubProjectView: React.FC<{
  project: GitHubProjectRecord;
  vault: TeamSyncSettingsProps['vault'];
  importDataFromString: TeamSyncSettingsProps['importDataFromString'];
  importPortForwardingRules?: (rules: PortForwardingRule[]) => void;
  onSettingsApplied?: () => void;
  onBuildLocalPayload: TeamSyncSettingsProps['onBuildLocalPayload'];
  vaultReady: boolean;
  syncOnOpen: boolean;
  categoriesSection?: React.ReactNode;
  onLeft: () => void;
  bridge?: NetcattyGitHubRepoBridge | null;
  onOpenExternal?: (url: string) => void | Promise<void>;
}> = ({
  project,
  vault,
  importDataFromString,
  importPortForwardingRules,
  onSettingsApplied,
  onBuildLocalPayload,
  vaultReady,
  syncOnOpen,
  categoriesSection,
  onLeft,
  bridge,
  onOpenExternal,
}) => {
  const { t } = useI18n();
  const local = useGitHubCardLocalState(project.id);
  const manager = useMemo(
    () => (bridge ? new GitHubRepoManager({ bridge }) : getGitHubRepoManager()),
    [bridge],
  );

  const localDataRef = useRef(vault);
  const [windowLag] = useState(() => createWindowVaultLag());
  useEffect(() => {
    localDataRef.current = vault;
    windowLag.note(vault);
  }, [vault, windowLag]);
  useEffect(() => subscribeWindowVaultLag(windowLag), [windowLag]);

  const [runtimeState, setRuntimeState] = useState<GitHubProjectRuntimeState>(() =>
    manager.getProjectState(project),
  );
  useEffect(() => {
    setRuntimeState(manager.getProjectState(project));
    const targetKey = project.projectId || project.uid;
    return manager.subscribeToStateChanges((next) => {
      if (next.projectId === targetKey || next.projectId === project.id) {
        setRuntimeState(next);
      }
    });
  }, [manager, project]);

  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const runningRef = useRef(false);

  useEffect(() => {
    setSyncError(null);
  }, [project.id]);

  const applyResult = useCallback(
    (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) =>
      applyTeamSyncResult(result, {
        buildPreApplyPayload: onBuildLocalPayload,
        importVaultData: importDataFromString,
        importPortForwardingRules,
        onSettingsApplied,
        currentHosts: localDataRef.current.hosts,
        translateProtectiveBackupFailure: (message) =>
          formatProtectiveBackupFailureMessage(t as Translate, message),
        context: withWindowVaultLagCheck(context, windowLag),
      }),
    [importDataFromString, importPortForwardingRules, onBuildLocalPayload, onSettingsApplied, t, windowLag],
  );

  const runSync = useCallback(
    async (rethrow: boolean) => {
      if (runningRef.current || !vaultReady) return;
      runningRef.current = true;
      setSyncing(true);
      setSyncError(null);
      try {
        const { runResult, syncResult } = await runWindowGitHubProjectSync(project.id, {
          trigger: 'manual',
          project,
          manager,
          getLocalData: () => localDataRef.current,
          isLocalDataBehind: () => windowLag.isBehind(),
          applyResult,
        });
        if (runResult.status === 'skipped') {
          const msg = syncResult?.shrinkBlocked
            ? tr(
                t,
                'githubProject.error.shrinkBlocked',
                'Sync paused to protect against an unexpectedly large deletion.',
              )
            : syncResult && syncResult.conflicts.length > 0
              ? tr(
                  t,
                  'githubProject.error.conflicts',
                  '{count} sync conflict(s) require attention.',
                  { count: syncResult.conflicts.length },
                )
              : tr(t, 'githubProject.error.unknown', 'GitHub sync could not finish right now.');
          setSyncError(msg);
          if (rethrow) throw new Error(msg);
        }
      } catch (err) {
        const msg = err instanceof Error
          ? err.message
          : tr(t, 'githubProject.error.unknown', 'Something went wrong while syncing with GitHub.');
        setSyncError(msg);
        if (rethrow) throw err;
      } finally {
        runningRef.current = false;
        setSyncing(false);
      }
    },
    [applyResult, manager, project, t, vaultReady, windowLag],
  );

  const handleSyncNow = useCallback(() => runSync(true), [runSync]);

  const openedSyncRef = useRef(!syncOnOpen);
  useEffect(() => {
    if (openedSyncRef.current || !vaultReady) return;
    openedSyncRef.current = true;
    void runSync(false);
  }, [runSync, vaultReady]);

  const handleRestoreSnapshot = useCallback(
    async (snapshot: GitHubCommitSnapshotData) => {
      await runWindowGitHubProjectRestore(project.id, {
        commitSha: snapshot.sha,
        project,
        manager,
        getLocalData: () => localDataRef.current,
        applyResult,
      });
      setSyncError(null);
    },
    [applyResult, manager, project],
  );

  const handleKeyRotated = useCallback((rotation: { keyVersion: number }) => {
    const read = readClowderProjectsRegistry(browserRegistryStorage);
    if (read.status !== 'ok') return;
    const updated = withClowderGitHubProjectKeyVersion(read.registry, project.id, rotation.keyVersion);
    if (updated) writeClowderProjectsRegistry(browserRegistryStorage, updated);
  }, [project.id]);

  const storedProblem = local.hasProblem ? readGitHubProjectProblem(project.id) : null;
  const effectiveSyncing = syncing || runtimeState.syncState === 'SYNCING';
  const effectiveLastSyncAt = runtimeState.lastSyncedAt ?? local.lastSyncAt;
  const effectiveSyncError = syncError ?? runtimeState.lastError?.message ?? storedProblem?.message ?? null;
  const effectiveSyncStatus: GitHubProjectSyncStatus = effectiveSyncing
    ? 'syncing'
    : effectiveSyncError || local.hasProblem || local.conflictCount > 0 || runtimeState.pendingConflictsCount > 0 || runtimeState.syncState === 'ERROR'
      ? 'error'
      : effectiveLastSyncAt
        ? 'connected'
        : 'disconnected';

  return (
    <div className="min-w-0" data-github-project-page={project.id}>
      <GitHubProjectSettings
        key={project.id}
        project={project}
        role={runtimeState.role}
        keyVersion={Math.max(project.keyVersion, runtimeState.keyVersion)}
        vault={vault}
        groupPath={local.groupPath}
        syncStatus={effectiveSyncStatus}
        syncing={effectiveSyncing}
        lastSyncAt={effectiveLastSyncAt}
        syncError={effectiveSyncError}
        vaultReady={vaultReady}
        onSyncNow={handleSyncNow}
        onRestoreSnapshot={handleRestoreSnapshot}
        onKeyRotated={handleKeyRotated}
        categoriesSection={categoriesSection}
        hideMembers={Boolean(project.isPersonal)}
        onLeft={onLeft}
        bridge={bridge ?? undefined}
        onOpenExternal={onOpenExternal}
      />
    </div>
  );
};

/**
 * 6.1, 6.2 (and 3.24, 3.21) on the list too: «Переход на проекты прерван»
 * with its restore, «Ответьте на вопрос…» — not only on Freedom's page.
 * The list and a page are never shown together: no notice twice.
 */
const FreedomListNotices: React.FC<{
  t: Translate;
  entry: ProjectListEntry;
  onRestoreBackupPayload: ProjectsTabProps['onRestoreBackupPayload'];
  disabled: boolean;
}> = ({ t, entry, onRestoreBackupPayload, disabled }) => {
  const sync = useCloudSync(entry.id);
  const config = useProjectConfig(entry.id);
  return (
    <FreedomProjectNotices
      t={t}
      projectName={entry.name}
      groupPath={config.groupPath}
      providers={sync.providers}
      onRestoreBackupPayload={onRestoreBackupPayload}
      disabled={disabled || sync.isSyncing}
    />
  );
};

export const ProjectsTab: React.FC<ProjectsTabProps> = (props) => {
  const { t } = useI18n();
  // Fork (clowder server, B5 review U4): a removal met by a round of this (Settings) window is told here too.
  useServerProjectRemovedToasts();
  const projects = useProjectsList();
  const githubProjects = useRegistryGitHubProjects();
  const freedomConfigured = useFreedomConfigured();
  const githubById = useMemo(
    () => new Map<string, GitHubProjectRecord>(githubProjects.map((record) => [record.id, record])),
    [githubProjects],
  );

  const [open, setOpen] = useState<{ id: ClowderProjectId; syncOnOpen: boolean } | null>(null);
  const [creating, setCreating] = useState(false);
  const [joining, setJoining] = useState(false);
  const [connectingServer, setConnectingServer] = useState(false);
  const [vpsDeployOpen, setVpsDeployOpen] = useState(false);

  // A project just created or joined is in the registry before the list's change event comes.
  const openedGitHub = open ? githubById.get(open.id) ?? findLocalGitHubProject(open.id) : null;
  const opened = open ? projects.find((entry) => entry.id === open.id) ?? findProjectForTab(open.id) : null;
  const openedSyncProject = useRegistrySyncProject(open?.id ?? null);

  // A project left (also in another window) or gone from the registry: back to the list.
  useEffect(() => {
    if (open && !opened && !openedGitHub) setOpen(null);
  }, [open, opened, openedGitHub]);

  // Enrich vault with extended v2 categories so bucket, server, and GitHub sync
  // all read notes, portForwardingRules, knownHosts, sftpBookmarks, and sanitized AI rules.
  const enrichedVault = useMemo(
    () => buildTeamSyncLocalData(props.vault, {
      portForwardingRules: props.portForwardingRules,
      sftpBookmarks: props.sftpBookmarks,
      aiRules: props.aiRules,
      settings: props.settings,
    }),
    [props.aiRules, props.portForwardingRules, props.settings, props.sftpBookmarks, props.vault],
  );

  // 3.2, № 10: a new project takes a top-level group no project takes.
  const allGroupPaths = useMemo(() => listTeamGroupPaths(enrichedVault), [enrichedVault]);
  // 1.2 «Новая группа…»: a new group never takes a personal snippet package (3.1).
  const scriptPaths = useMemo(() => listSnippetPackagePaths(enrichedVault), [enrichedVault]);
  const freeGroups = useMemo(
    () => listGroupsForNewProject(allGroupPaths),
    // The projects' groups change with the list too.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allGroupPaths, projects, githubProjects],
  );

  const configuredEntries = useMemo(
    () => projects.filter((entry) => entry.inRegistry || (entry.isFreedom && freedomConfigured) || githubById.has(entry.id)),
    [freedomConfigured, githubById, projects],
  );
  const unconfiguredFreedom = useMemo(
    () => projects.find((entry) => entry.isFreedom && !entry.inRegistry && !freedomConfigured) ?? null,
    [freedomConfigured, projects],
  );
  const freedomEntry = projects.find((entry) => entry.isFreedom && (entry.inRegistry || freedomConfigured)) ?? null;

  const back = useCallback(() => setOpen(null), []);
  const openCreated = useCallback((projectId: ClowderProjectId) => {
    setCreating(false);
    setJoining(false);
    setConnectingServer(false);
    setVpsDeployOpen(false);
    setOpen({ id: projectId, syncOnOpen: true });
  }, []);

  const handleOpenVpsDeploy = useCallback(() => {
    if (props.onOpenVpsDeploy) {
      props.onOpenVpsDeploy();
      return;
    }
    setVpsDeployOpen(true);
  }, [props]);

  const updateProjectSyncCategories = useCallback((projectId: ClowderProjectId, next: ProjectSyncCategories) => {
    const read = readClowderProjectsRegistry(browserRegistryStorage);
    if (read.status !== 'ok') return;
    const updated = withClowderProjectSyncCategories(read.registry, projectId, next);
    if (updated) writeClowderProjectsRegistry(browserRegistryStorage, updated);
  }, []);

  const renderCategoriesForProject = useCallback((project: ClowderSyncProject | null): React.ReactNode => {
    if (!project) return null;
    if (props.renderProjectCategories) return props.renderProjectCategories(project);
    const readOnly = (project.type === 'github_repo' && project.role === 'read')
      || (project.type === 'server' && project.server.role === 'viewer');
    return (
      <ProjectSyncCategoriesPanel
        categories={project.syncCategories}
        projectId={project.id}
        providerKind={getClowderProjectProviderKind(project)}
        readOnly={readOnly}
        disabled={!props.vaultReady}
        projectWording={project.id !== FREEDOM_PROJECT_ID}
        onChange={(next) => updateProjectSyncCategories(project.id, next)}
      />
    );
  }, [props, updateProjectSyncCategories]);

  if (open && openedGitHub) {
    const categoriesSection = renderCategoriesForProject(openedGitHub);
    return (
      <div className="space-y-4">
        <Button size="sm" variant="ghost" className={`-ml-2 gap-1 ${WRAP_BUTTON}`} onClick={back}>
          <ChevronLeft size={14} className="shrink-0" />
          {t('projects.page.back')}
        </Button>
        {props.renderGitHubProjectSettings ? (
          props.renderGitHubProjectSettings({
            project: openedGitHub,
            projectId: openedGitHub.id,
            projectName: openedGitHub.name,
            vault: enrichedVault,
            importDataFromString: props.importDataFromString,
            onBuildLocalPayload: props.onBuildLocalPayload,
            vaultReady: props.vaultReady,
            syncOnOpen: open.syncOnOpen,
            onLeft: back,
            categoriesSection,
          })
        ) : (
          <DefaultGitHubProjectView
            project={openedGitHub}
            vault={enrichedVault}
            importDataFromString={props.importDataFromString}
            importPortForwardingRules={props.importPortForwardingRules}
            onSettingsApplied={props.onSettingsApplied}
            onBuildLocalPayload={props.onBuildLocalPayload}
            vaultReady={props.vaultReady}
            syncOnOpen={open.syncOnOpen}
            categoriesSection={categoriesSection}
            onLeft={back}
            bridge={props.githubBridge}
            onOpenExternal={props.onOpenExternal}
          />
        )}
      </div>
    );
  }

  if (open && opened) {
    const categoriesSection = opened.inRegistry ? renderCategoriesForProject(openedSyncProject) : null;
    return (
      <div className="space-y-4">
        <Button size="sm" variant="ghost" className={`-ml-2 gap-1 ${WRAP_BUTTON}`} onClick={back}>
          <ChevronLeft size={14} className="shrink-0" />
          {t('projects.page.back')}
        </Button>
        {opened.type === 'server' ? (
          <ServerProjectSettings
            key={opened.id}
            projectId={opened.id}
            projectName={opened.name}
            vault={enrichedVault}
            importDataFromString={props.importDataFromString}
            onBuildLocalPayload={props.onBuildLocalPayload}
            vaultReady={props.vaultReady}
            syncOnOpen={open.syncOnOpen}
            onLeft={back}
            categoriesSection={categoriesSection}
          />
        ) : opened.isFreedom ? (
          <TeamSyncSettings
            {...props}
            vault={enrichedVault}
            syncOnOpen={open.syncOnOpen}
            footer={opened.inRegistry ? (
              <div className="space-y-6">
                {categoriesSection}
                <ProjectMembershipSection projectId={opened.id} projectName={opened.name} disabled={!props.vaultReady} onLeft={back} />
              </div>
            ) : null}
          />
        ) : (
          <ProjectSyncSettings
            key={opened.id}
            projectId={opened.id}
            projectName={opened.name}
            vault={enrichedVault}
            importDataFromString={props.importDataFromString}
            onBuildLocalPayload={props.onBuildLocalPayload}
            vaultReady={props.vaultReady}
            syncOnOpen={open.syncOnOpen}
            onLeft={back}
            categoriesSection={categoriesSection}
          />
        )}
      </div>
    );
  }

  const hasConfiguredProjects = configuredEntries.length > 0;

  const legacyFreedomExtra = unconfiguredFreedom ? (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/60 p-3">
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium [overflow-wrap:anywhere]">
          {tr(t, 'syncWizard.otherClouds.legacyFreedom', 'Legacy Team Sync (1.x bucket)')}
        </div>
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {tr(
            t,
            'syncWizard.otherClouds.legacyFreedomDesc',
            'Configure or migrate an existing Clowder 1.0/1.1 team bucket.',
          )}
        </p>
      </div>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className={`gap-1 shrink-0 ${WRAP_BUTTON}`}
        onClick={() => setOpen({ id: unconfiguredFreedom.id, syncOnOpen: false })}
      >
        {t('projects.list.open')}
        <ChevronRight size={14} className="shrink-0" />
      </Button>
    </div>
  ) : null;

  const wizardElement = (
    <SyncSetupWizard
      groupPaths={freeGroups}
      hasExistingProjects={hasConfiguredProjects}
      onGitHubProjectReady={(projectId) => openCreated(projectId)}
      onGitHubPersonalSyncEnabled={(projectId) => openCreated(projectId)}
      onOpenVpsDeploy={handleOpenVpsDeploy}
      onConnectServer={() => setConnectingServer(true)}
      onCreateBucketProject={() => setCreating(true)}
      onJoinBucketProject={() => setJoining(true)}
      otherCloudsExtra={legacyFreedomExtra}
      githubBridge={props.githubBridge}
      onOpenExternal={props.onOpenExternal}
      pollIntervalOverrideMs={props.pollIntervalOverrideMs}
    />
  );

  return (
    <div className="space-y-6">
      <SettingsAnchor anchorId="sync-team" className="rounded-md">
        <div className="font-medium [overflow-wrap:anywhere]">{t('projects.list.title')}</div>
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{t('projects.list.desc')}</p>
      </SettingsAnchor>
      {freedomEntry ? (
        <FreedomListNotices
          t={t}
          entry={freedomEntry}
          onRestoreBackupPayload={props.onRestoreBackupPayload}
          disabled={!props.vaultReady}
        />
      ) : null}

      {hasConfiguredProjects ? (
        <>
          <SettingsSection>
            <div className="space-y-3">
              {configuredEntries.map((entry) => {
                const ghRecord = githubById.get(entry.id);
                if (ghRecord) {
                  return (
                    <GitHubProjectCard
                      key={entry.id}
                      t={t}
                      project={ghRecord}
                      onOpen={(syncNow) => setOpen({ id: entry.id, syncOnOpen: syncNow })}
                    />
                  );
                }
                if (entry.type === 'server') {
                  return (
                    <ServerProjectCard
                      key={entry.id}
                      t={t}
                      entry={entry}
                      onOpen={(syncNow) => setOpen({ id: entry.id, syncOnOpen: syncNow })}
                    />
                  );
                }
                return (
                  <ProjectCard
                    key={entry.id}
                    t={t}
                    entry={entry}
                    onOpen={(syncNow) => setOpen({ id: entry.id, syncOnOpen: syncNow })}
                  />
                );
              })}
            </div>
          </SettingsSection>
          {wizardElement}
        </>
      ) : (
        wizardElement
      )}

      <ServerAccountsSection groupPaths={freeGroups} onOpenProject={openCreated} />

      <CreateProjectDialog
        open={creating}
        onOpenChange={setCreating}
        groupPaths={freeGroups}
        onCreated={openCreated}
        // 1.2: not before this window's vault has loaded — an empty vault would offer any name (and its groups be written over).
        onCreateGroup={props.vaultReady ? props.onCreateGroup : undefined}
        existingGroupPaths={allGroupPaths}
        existingScriptPaths={scriptPaths}
      />
      <JoinProjectDialog open={joining} onOpenChange={setJoining} onJoined={openCreated} />
      <ConnectServerDialog
        open={connectingServer}
        onOpenChange={setConnectingServer}
        onJoinedProject={(projectId) => openCreated(projectId as ClowderProjectId)}
      />

      {props.renderVpsDeployWizard ? (
        props.renderVpsDeployWizard({
          open: vpsDeployOpen,
          onOpenChange: setVpsDeployOpen,
          vault: props.vault,
          groupPaths: freeGroups,
          onDeployed: (projectId) => {
            setVpsDeployOpen(false);
            if (projectId) openCreated(projectId);
          },
        })
      ) : (
        <VpsDeployWizard
          open={vpsDeployOpen}
          onOpenChange={setVpsDeployOpen}
          vault={props.vault}
          groupPaths={freeGroups}
          vpsDeployBridge={props.vpsDeployBridge}
          onComplete={(result) => {
            setVpsDeployOpen(false);
            if (result.projectId) openCreated(result.projectId);
          }}
          onOpenProject={openCreated}
          onConnectExistingServer={() => {
            setVpsDeployOpen(false);
            setConnectingServer(true);
          }}
        />
      )}
    </div>
  );
};

export default ProjectsTab;

/**
 * Sync vault identity (fork: Clowder team sync).
 *
 * Netcatty upstream has exactly one cloud-sync pipeline. The fork adds a
 * second, independent "team" pipeline that syncs one shared host group to a
 * separate cloud target with a separate master key. Everything here is pure:
 * the personal vault keeps every upstream storage key and the upstream remote
 * file name so it stays byte-compatible with un-forked Netcatty.
 */

import { SYNC_CONSTANTS, SYNC_STORAGE_KEYS } from './sync';
// Fork (clowder projects): the registry and project ids behind resolveSyncVault.
import { BUILTIN_CLOUD_PROVIDERS, type BuiltinCloudProvider } from './cloudProviderIds';
import {
  clowderProjectLocalStoragePrefix,
  findClowderProjectEntry,
  FREEDOM_PROJECT_ID,
  type ClowderProject,
  type ClowderProjectId,
  type ClowderProjectsRegistry,
  type ClowderServerProject,
  type GitHubProjectRecord,
} from './clowderProjects';

export type SyncVaultId = 'personal' | 'team';

export const PERSONAL_SYNC_VAULT_ID: SyncVaultId = 'personal';
export const TEAM_SYNC_VAULT_ID: SyncVaultId = 'team';

export const isSyncVaultId = (value: unknown): value is SyncVaultId =>
  value === 'personal' || value === 'team';

/** Name of the remote object/file (and GitHub gist description) for a vault. */
export interface SyncRemoteTarget {
  fileName: string;
  gistDescription: string;
}

export const PERSONAL_SYNC_REMOTE_TARGET: SyncRemoteTarget = Object.freeze({
  fileName: SYNC_CONSTANTS.SYNC_FILE_NAME,
  gistDescription: SYNC_CONSTANTS.GIST_DESCRIPTION,
});

/**
 * The team file name differs from the personal one so a team pipeline can
 * never read or overwrite the personal vault, even when both point at the
 * same bucket/prefix, WebDAV folder, Drive or GitHub account.
 */
export const TEAM_SYNC_REMOTE_TARGET: SyncRemoteTarget = Object.freeze({
  fileName: 'netcatty-team-vault.json',
  gistDescription: 'Netcatty Team Vault (DO NOT EDIT MANUALLY)',
});

export const getSyncRemoteTarget = (vaultId: SyncVaultId): SyncRemoteTarget =>
  vaultId === 'team' ? TEAM_SYNC_REMOTE_TARGET : PERSONAL_SYNC_REMOTE_TARGET;

/** Prefix applied to every persisted key of the team sync manager. */
export const TEAM_SYNC_STORAGE_PREFIX = 'netcatty_team_v1::';

/** Device identity is shared by both pipelines (it identifies this machine). */
const GLOBAL_SYNC_STORAGE_KEYS: ReadonlySet<string> = new Set([
  SYNC_STORAGE_KEYS.DEVICE_ID,
  SYNC_STORAGE_KEYS.DEVICE_NAME,
]);

/** Map a logical sync storage key to the physical key for a vault. */
export function syncVaultStorageKey(vaultId: SyncVaultId, key: string): string {
  if (vaultId === 'personal') return key;
  if (GLOBAL_SYNC_STORAGE_KEYS.has(key)) return key;
  return `${TEAM_SYNC_STORAGE_PREFIX}${key}`;
}

/**
 * Map a physical storage key (e.g. from a `storage` event) back to the
 * logical key owned by `vaultId`, or null when the key belongs to another
 * vault.
 */
export function logicalSyncVaultStorageKey(
  vaultId: SyncVaultId,
  storageKey: string,
): string | null {
  if (vaultId === 'personal') {
    return storageKey.startsWith(TEAM_SYNC_STORAGE_PREFIX) ? null : storageKey;
  }
  if (GLOBAL_SYNC_STORAGE_KEYS.has(storageKey)) return storageKey;
  if (!storageKey.startsWith(TEAM_SYNC_STORAGE_PREFIX)) return null;
  return storageKey.slice(TEAM_SYNC_STORAGE_PREFIX.length);
}

/** Cross-window Web Lock name for the convergent (v2) runtime of a vault. */
export function convergentSyncLockNameForVault(vaultId: SyncVaultId): string {
  return vaultId === 'team'
    ? 'netcatty-team-v1-convergent-sync-v2'
    : 'netcatty-convergent-sync-v2';
}

// ---------------------------------------------------------------------------
// Fork (clowder projects): channel identity of N project channels
// (docs/clowder/projects-design.md 5.1). One pure function describes a
// channel; an unknown id is rejected, never treated as the personal channel.
// The personal channel and Freedom (`team`) keep every 1.0.0 string byte for
// byte (golden test G1 in domain/clowderProjects.test.ts). A1c: the sync
// managers run on these descriptions (`CloudSyncManager.channel`); the
// 1.0.0 helpers above stay for their callers and agree with them.
// ---------------------------------------------------------------------------

/** Vault ids accepted at the IPC boundary (preload and main use the same pattern). */
export const SYNC_VAULT_ID_PATTERN = /^(personal|team|p[a-z2-7]{15})$/;

/** Manager key prefix of a new project: `clowder_project_v1:<id>::`. */
export const PROJECT_SYNC_STORAGE_PREFIX = 'clowder_project_v1:';

/** The local id of a channel: the personal vault or a project. */
export type SyncVaultChannelId = 'personal' | ClowderProjectId;

/** Everything that tells one sync channel apart from the others. */
export interface SyncVaultChannel {
  readonly id: SyncVaultChannelId;
  readonly kind: 'personal' | 'project';
  /** The project id in the file and the invite; null for the personal vault. */
  readonly uid: ClowderProjectId | null;
  /** Freedom: local id `team`, every string the 1.0.0 one. */
  readonly isFreedom: boolean;
  /** Prefix of every persisted manager key ('' = the upstream keys). */
  readonly managerStoragePrefix: string;
  /** Remote object/file name (and gist description). */
  readonly remoteTarget: SyncRemoteTarget;
  /** safeStorage file (in userData) holding the channel's master password. */
  readonly passwordFileName: string;
  /** Second argument of the session password IPC calls; null = none (upstream). */
  readonly passwordIpcVaultArg: string | null;
  /** IPC event sent when the master password becomes available. */
  readonly passwordAvailableChannel: string;
  /** Built-in providers the channel may connect. */
  readonly builtinProviders: readonly BuiltinCloudProvider[];
  /** Plugin sync providers allowed (personal only). */
  readonly pluginProviders: boolean;
  /** The convergent (v2) engine may run (personal only). */
  readonly convergentSync: boolean;
  /** Web Lock name of the convergent (v2) runtime. */
  readonly convergentLockName: string;
  /**
   * Protective backups before a project apply: reason `before_team_sync`,
   * `scope` written into the backup (null: none, Freedom; read as `team`).
   * Null for the personal vault.
   */
  readonly teamBackup: { readonly reason: 'before_team_sync'; readonly scope: ClowderProjectId | null } | null;
  /** Sync snapshots kept in localStorage. */
  readonly snapshotLimit: number;
  /** Device-local `{ groupPath, joinDisabled }` of the project. */
  readonly teamSyncConfigStorageKey: string | null;
  /** Device-local agreement record of the project. */
  readonly teamSyncAgreementStorageKey: string | null;
  /** Prefix of the other device-local project state (4.2). */
  readonly projectLocalStoragePrefix: string | null;
  /**
   * Fork (clowder server, B4): a server project — its server account and
   * the server's project id. Absent on every other channel (no cloud
   * manager, no file: the round goes through the server, 5.4).
   */
  readonly server?: { readonly serverId: string; readonly projectId: string };
  /**
   * Fork (clowder v2): a GitHub Private Repo E2E project — its repository
   * coordinates and mode. Absent on every other channel (no cloud manager;
   * rounds go through `GitHubRepoManager`).
   */
  readonly githubRepo?: {
    readonly owner: string;
    readonly repo: string;
    readonly branch: string;
    readonly projectId: string;
    readonly isPersonal: boolean;
  };
}

export type SyncVaultResolveFailure =
  /** Not `personal`, `team` or `p` + 15 base32 characters. */
  | 'invalidId'
  /** A well-formed project id that has no entry in the registry. */
  | 'unknownProject'
  /** Two registry entries share the id. */
  | 'duplicateProject'
  /** The registry entry is malformed. */
  | 'invalidProject'
  /** The registry entry is no bucket project ("Нужна новая версия Clowder"). */
  | 'unsupportedProjectType'
  /** Fork (clowder server, B4): a server project has no cloud sync manager. */
  | 'serverProject'
  /** Fork (clowder v2): a GitHub repo project has no cloud sync manager. */
  | 'githubRepoProject';

export class SyncVaultResolveError extends Error {
  readonly reason: SyncVaultResolveFailure;

  constructor(reason: SyncVaultResolveFailure, vaultId: unknown) {
    super(`Unknown sync vault (${reason}): ${JSON.stringify(typeof vaultId === 'string' ? vaultId.slice(0, 64) : String(vaultId))}`);
    this.name = 'SyncVaultResolveError';
    this.reason = reason;
  }
}

const freezeChannel = (channel: SyncVaultChannel): SyncVaultChannel =>
  Object.freeze({
    ...channel,
    remoteTarget: Object.freeze({ ...channel.remoteTarget }),
    builtinProviders: Object.freeze([...channel.builtinProviders]),
    teamBackup: channel.teamBackup ? Object.freeze({ ...channel.teamBackup }) : null,
    ...(channel.server ? { server: Object.freeze({ ...channel.server }) } : {}),
    ...(channel.githubRepo ? { githubRepo: Object.freeze({ ...channel.githubRepo }) } : {}),
  });

/** The upstream channel; every string is upstream Netcatty's. */
const PERSONAL_SYNC_CHANNEL: SyncVaultChannel = freezeChannel({
  id: PERSONAL_SYNC_VAULT_ID,
  kind: 'personal',
  uid: null,
  isFreedom: false,
  managerStoragePrefix: '',
  remoteTarget: PERSONAL_SYNC_REMOTE_TARGET,
  passwordFileName: 'netcatty_cloud_sync_master_password_v1',
  passwordIpcVaultArg: null,
  passwordAvailableChannel: 'netcatty:cloudSync:session:passwordAvailable',
  builtinProviders: BUILTIN_CLOUD_PROVIDERS,
  pluginProviders: true,
  convergentSync: true,
  convergentLockName: convergentSyncLockNameForVault('personal'),
  teamBackup: null,
  snapshotLimit: 5,
  teamSyncConfigStorageKey: null,
  teamSyncAgreementStorageKey: null,
  projectLocalStoragePrefix: null,
});

/** Freedom: the 1.0.0 team channel, byte for byte (5.3). */
const FREEDOM_SYNC_CHANNEL: SyncVaultChannel = freezeChannel({
  id: FREEDOM_PROJECT_ID,
  kind: 'project',
  uid: FREEDOM_PROJECT_ID,
  isFreedom: true,
  managerStoragePrefix: TEAM_SYNC_STORAGE_PREFIX,
  remoteTarget: TEAM_SYNC_REMOTE_TARGET,
  passwordFileName: 'netcatty_team_cloud_sync_master_password_v1',
  passwordIpcVaultArg: 'team',
  passwordAvailableChannel: 'netcatty:cloudSync:session:passwordAvailable:team',
  builtinProviders: BUILTIN_CLOUD_PROVIDERS,
  pluginProviders: false,
  convergentSync: false,
  convergentLockName: convergentSyncLockNameForVault('team'),
  teamBackup: { reason: 'before_team_sync', scope: null },
  snapshotLimit: 5,
  teamSyncConfigStorageKey: 'netcatty_team_sync_config_v1',
  teamSyncAgreementStorageKey: 'netcatty_team_sync_agreement_v1',
  projectLocalStoragePrefix: clowderProjectLocalStoragePrefix(FREEDOM_PROJECT_ID),
});

/** Providers of a new project: S3/B2 and WebDAV only (5.1, No. 12). */
const PROJECT_BUILTIN_PROVIDERS: readonly BuiltinCloudProvider[] = Object.freeze(['s3', 'webdav']);

function projectSyncChannel(project: ClowderProject): SyncVaultChannel {
  const { id, uid } = project;
  const local = clowderProjectLocalStoragePrefix(id);
  return freezeChannel({
    id,
    kind: 'project',
    uid,
    isFreedom: false,
    managerStoragePrefix: `${PROJECT_SYNC_STORAGE_PREFIX}${id}::`,
    remoteTarget: {
      fileName: project.fileName,
      // Projects never use Gist; a distinct description all the same.
      gistDescription: `Clowder Project ${uid} (DO NOT EDIT MANUALLY)`,
    },
    passwordFileName: `clowder_project_${id}_master_password_v1`,
    passwordIpcVaultArg: id,
    passwordAvailableChannel: 'netcatty:cloudSync:session:passwordAvailable:project',
    builtinProviders: PROJECT_BUILTIN_PROVIDERS,
    pluginProviders: false,
    convergentSync: false,
    convergentLockName: `clowder-project-${id}-convergent-sync-v2`,
    teamBackup: { reason: 'before_team_sync', scope: id },
    snapshotLimit: 2,
    teamSyncConfigStorageKey: `${local}team_sync_config_v1`,
    teamSyncAgreementStorageKey: `${local}team_sync_agreement_v1`,
    projectLocalStoragePrefix: local,
  });
}

/**
 * Fork (clowder server, B4): a server project's channel — the device-local
 * strings of a project with this local id (config, agreement, journal,
 * marks, backups by scope), the space of its uid, no cloud and no file.
 */
function serverProjectSyncChannel(project: ClowderServerProject): SyncVaultChannel {
  const bucketLike = projectSyncChannel({
    id: project.id,
    uid: project.uid,
    type: 'bucket',
    name: project.name,
    fileName: `clowder-project-${project.uid}.json`,
    createdAt: project.createdAt,
  });
  return freezeChannel({
    ...bucketLike,
    remoteTarget: { fileName: '', gistDescription: '' },
    builtinProviders: [],
    server: { serverId: project.server.serverId, projectId: project.server.projectId },
  });
}

/**
 * Fork (clowder v2): a GitHub Private Repo project's channel — the device-local
 * strings of a project with this local id (config, agreement, backups by scope),
 * the space of its uid, no legacy cloud sync manager.
 */
function githubRepoProjectSyncChannel(project: GitHubProjectRecord): SyncVaultChannel {
  const isPersonal = Boolean(project.isPersonal);
  const bucketLike = projectSyncChannel({
    id: project.id,
    uid: project.uid,
    type: 'bucket',
    name: project.name,
    fileName: `clowder-project-${project.uid}.json`,
    createdAt: project.createdAt,
  });
  return freezeChannel({
    ...bucketLike,
    // Personal 1-click GitHub sync mirrors the user's personal vault rather
    // than creating a team project space (`uid: null` excludes it from Vault
    // space splitters while keeping local GitHub sync config keys intact).
    uid: isPersonal ? null : project.uid,
    remoteTarget: { fileName: '', gistDescription: '' },
    builtinProviders: [],
    githubRepo: {
      owner: project.owner,
      repo: project.repo,
      branch: project.branch,
      projectId: project.projectId || project.uid,
      isPersonal,
    },
  });
}

/**
 * Describe the sync channel `id`, or throw `SyncVaultResolveError`.
 *
 * - `personal`: the upstream channel.
 * - `team`: Freedom, always the 1.0.0 channel — also without a registry or
 *   a `team` entry (the 1.0.0 team tab works before M0 and after leaving).
 *   Refused only when the registry holds a `team` entry of a type that is
 *   no bucket project (stage B).
 * - `p…`: strings from the local id, the file name from the registry entry
 *   (`clowder-project-<uid>.json`, or the team file for another team's uid
 *   `team`). Refused without exactly one well-formed bucket entry.
 * - anything else: refused, never treated as the personal channel.
 */
export function resolveSyncVault(
  id: unknown,
  registry: ClowderProjectsRegistry | null | undefined,
): SyncVaultChannel {
  if (typeof id !== 'string' || !SYNC_VAULT_ID_PATTERN.test(id)) {
    throw new SyncVaultResolveError('invalidId', id);
  }
  if (id === PERSONAL_SYNC_VAULT_ID) return PERSONAL_SYNC_CHANNEL;
  if (id === FREEDOM_PROJECT_ID) {
    const nonBucket = registry?.projects.some((entry) =>
      Boolean(entry) && typeof entry === 'object'
      && (entry as { id?: unknown }).id === FREEDOM_PROJECT_ID
      && typeof (entry as { type?: unknown }).type === 'string'
      && (entry as { type?: unknown }).type !== 'bucket');
    if (nonBucket) throw new SyncVaultResolveError('unsupportedProjectType', id);
    return FREEDOM_SYNC_CHANNEL;
  }
  const entry = findClowderProjectEntry(registry, id);
  if (!entry) throw new SyncVaultResolveError('unknownProject', id);
  switch (entry.status) {
    case 'bucket':
      return projectSyncChannel(entry.project);
    case 'server':
      return serverProjectSyncChannel(entry.project); // Fork (clowder server, B4)
    case 'github_repo':
      return githubRepoProjectSyncChannel(entry.project); // Fork (clowder v2)
    case 'duplicate':
      throw new SyncVaultResolveError('duplicateProject', id);
    case 'unknownType':
      throw new SyncVaultResolveError('unsupportedProjectType', id);
    default:
      throw new SyncVaultResolveError('invalidProject', id);
  }
}

/** The physical storage key of a channel's logical manager key (device id/name are shared). */
export function syncVaultChannelStorageKey(channel: SyncVaultChannel, key: string): string {
  if (!channel.managerStoragePrefix || GLOBAL_SYNC_STORAGE_KEYS.has(key)) return key;
  return `${channel.managerStoragePrefix}${key}`;
}

/** A project channel (Freedom or `p…`): the team engine, not the upstream one. */
export const isProjectSyncChannel = (channel: SyncVaultChannel): boolean => channel.kind === 'project';

/** True for team project spaces (excludes personal vault and 1-click Personal GitHub Sync). */
export const isTeamProjectSyncChannel = (channel: SyncVaultChannel): boolean =>
  channel.kind === 'project' && !channel.githubRepo?.isPersonal && Boolean(channel.uid);

/**
 * Map a physical storage key (e.g. from a `storage` event) back to the
 * logical manager key of `channel`, or null when it belongs to another
 * channel (A1c). The personal channel owns every key outside the manager
 * prefixes of Freedom and of the `p…` projects; a project channel owns
 * only the keys under its own prefix, plus the shared device id/name.
 * For `personal` and `team` it agrees with `logicalSyncVaultStorageKey`
 * on every key that is not a `p…` project's.
 */
export function logicalSyncVaultChannelStorageKey(
  channel: SyncVaultChannel,
  storageKey: string,
): string | null {
  if (!channel.managerStoragePrefix) {
    return storageKey.startsWith(TEAM_SYNC_STORAGE_PREFIX) || storageKey.startsWith(PROJECT_SYNC_STORAGE_PREFIX)
      ? null
      : storageKey;
  }
  if (GLOBAL_SYNC_STORAGE_KEYS.has(storageKey)) return storageKey;
  if (!storageKey.startsWith(channel.managerStoragePrefix)) return null;
  return storageKey.slice(channel.managerStoragePrefix.length);
}

/** Two descriptions of the same channel (same local id, uid, prefix and remote file). */
export function isSameSyncVaultChannel(a: SyncVaultChannel, b: SyncVaultChannel): boolean {
  return a.id === b.id
    && a.uid === b.uid
    && a.managerStoragePrefix === b.managerStoragePrefix
    && a.remoteTarget.fileName === b.remoteTarget.fileName
    && a.remoteTarget.gistDescription === b.remoteTarget.gistDescription
    // Fork (clowder server, B4): a bucket and a server project, or two server projects, are not the same channel.
    && a.server?.serverId === b.server?.serverId
    && a.server?.projectId === b.server?.projectId
    // Fork (clowder v2): a GitHub repo project differs from bucket/server projects and from another repo/branch/mode.
    && a.githubRepo?.owner === b.githubRepo?.owner
    && a.githubRepo?.repo === b.githubRepo?.repo
    && a.githubRepo?.branch === b.githubRepo?.branch
    && a.githubRepo?.projectId === b.githubRepo?.projectId
    && a.githubRepo?.isPersonal === b.githubRepo?.isPersonal;
}

/**
 * Create, join and leave a project on this device (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.2, 3.17, 3.24, 4.1, 7.4, 7.5, 10.2 A4).
 *
 * - `checkProjectCloud` — 3.24 on a cloud of a project: the refusals and
 *   warnings of `checkProjectCloudIsolation` against the personal cloud and
 *   the other projects here, then the probe of the main process (the
 *   project's key lists the personal bucket at the personal file: 200 —
 *   refused; denied — fine; a network error — «повторите»).
 * - `createProject` — «Создать проект» (7.5): name, a top-level group not
 *   taken by another project (3.2), S3/B2 or WebDAV (3.24), the master key,
 *   your name. Every check runs before anything is stored; the first upload
 *   is the project's first round (the caller runs it).
 * - `joinProject` — «Войти вручную» (7.5, without an invite; invites are
 *   stage 1.2): the project id, its file name, the cloud, the master key.
 *   The project file is read and decrypted BEFORE anything is stored: its
 *   `clowderMeta` (3.21) and its group (3.2) are checked, the same cloud
 *   connected twice is refused («Это облако уже подключено как «X»»). The
 *   group is then taken from the file by the first round (the join flow,
 *   N5 when the group holds items of yours).
 * - `leaveProject` — «Покинуть проект» (3.17): everything stays here as
 *   personal; the project's cloud, manager keys, master key file, config,
 *   agreement and device-local state go; the registry records `left` (M0
 *   never brings Freedom back). Nothing is removed in the cloud or for the
 *   other members.
 *
 * Nothing here reads or writes the vault (1.2 «Новая группа…»: the caller's
 * `checkNewGroup` reads it).
 */

import {
  addClowderProject,
  checkClowderMetaFile,
  checkProjectCloudIsolation,
  clowderProjectFileNameForUid,
  CLOWDER_PROJECT_LOCAL_STORAGE_PREFIX,
  findClowderProjectEntry,
  FREEDOM_PROJECT_FILE_NAME,
  FREEDOM_PROJECT_ID,
  generateClowderProjectId,
  hasClowderProjectEntry,
  isClowderProjectId,
  isClowderProjectLeft,
  isUsableClowderProjectName,
  listClowderBucketProjects,
  markClowderProjectLeft,
  readClowderMetaField,
  readClowderProjectsRegistry,
  writeClowderProjectsRegistry,
  type ClowderCloudIsolationRefusal,
  type ClowderCloudIsolationWarning,
  type ClowderCloudTarget,
  type ClowderProject,
  type ClowderProjectId,
  type ClowderProjectsRegistry,
  type ClowderProjectsStoragePort,
} from '../../../domain/clowderProjects';
import { BUILTIN_CLOUD_PROVIDERS } from '../../../domain/cloudProviderIds';
import { SYNC_CONSTANTS, SYNC_STORAGE_KEYS, type ProviderConnection, type S3Config, type SyncedFile, type SyncPayload, type WebDAVConfig } from '../../../domain/sync';
import { PROJECT_SYNC_STORAGE_PREFIX, TEAM_SYNC_STORAGE_PREFIX } from '../../../domain/syncVault';
import { readTeamGroupPathFromPayload } from '../../../domain/teamSync';
import {
  getTeamSyncRoundLockManager,
  TEAM_SYNC_ROUND_LOCK_NAME,
  type TeamSyncRoundLockManager,
} from '../teamSyncRoundLock';
import { STORAGE_KEY_TEAM_SYNC_CONFIG } from '../../../infrastructure/config/storageKeys';
import { deleteSyncBlobsFromIdb } from '../../../infrastructure/services/cloudSync/syncBlobIdbStorage';
import type { NewProjectGroupNameCheck, ProjectGroupRefusal } from './projectGroupChecks';

// ---------------------------------------------------------------------------
// 3.24: the cloud of a project
// ---------------------------------------------------------------------------

/** The cloud a project is connected to (stage A: S3/B2 or WebDAV only, № 12). */
export type ProjectCloudInput =
  | { provider: 's3'; config: S3Config }
  | { provider: 'webdav'; config: WebDAVConfig };

/** What the main process answers when the project's key lists the personal bucket (3.24). */
export type PersonalBucketProbeResult =
  /** 200: the project's key reads the personal bucket at the personal file. */
  | { status: 'readable' }
  /** Denied, not found, an invalid key: the key does not reach the personal file. */
  | { status: 'denied' }
  /** Not checked (network, timeout): «Не удалось проверить ключ, повторите». */
  | { status: 'error'; message?: string };

/**
 * The probe of 3.24: list `personal` (bucket, prefix, file) with the
 * credentials of `project`, on the personal server (its endpoint, region,
 * path style and TLS setting — never the project's).
 */
export type PersonalBucketProbe = (input: {
  project: S3Config;
  personal: Pick<S3Config, 'endpoint' | 'region' | 'bucket' | 'prefix' | 'forcePathStyle' | 'allowInsecure'>;
  fileName: string;
}) => Promise<PersonalBucketProbeResult>;

export type ProjectCloudCheck =
  | { status: 'ok'; warnings: ClowderCloudIsolationWarning[] }
  | {
      status: 'refused';
      refusals: Array<ClowderCloudIsolationRefusal | 's3ProbeReadable'>;
      /** `sameCloudAsProject`: the name of the project that cloud is connected to here. */
      sameAs?: string;
    }
  /** The probe could not run: nothing is created, «повторите». */
  | { status: 'probeFailed'; message?: string };

/** A cloud this device knows (the personal one, or one of a project), with what the probe needs. */
export interface KnownCloud {
  target: ClowderCloudTarget;
  /** The S3 settings without secrets (personal S3: the probe lists this bucket). */
  s3?: Pick<S3Config, 'endpoint' | 'region' | 'bucket' | 'prefix' | 'forcePathStyle' | 'allowInsecure'>;
  /** The project this cloud belongs to (other projects). */
  projectId?: string;
  projectName?: string;
}

/** The target of a project cloud for `checkProjectCloudIsolation`. */
export function projectCloudTarget(cloud: ProjectCloudInput, fileName: string): ClowderCloudTarget {
  if (cloud.provider === 's3') {
    return {
      provider: 's3',
      endpoint: cloud.config.endpoint,
      bucket: cloud.config.bucket,
      prefix: cloud.config.prefix,
      accessKeyId: cloud.config.accessKeyId,
      fileName,
    };
  }
  return { provider: 'webdav', endpoint: cloud.config.endpoint, username: cloud.config.username, fileName };
}

/**
 * A provider connection that holds a cloud config as a known cloud, or null.
 * 3.24: any status — a personal S3 whose last sync failed ('error'), one
 * still 'connecting', or one kept offline with its config ('disconnected')
 * still holds the personal file. An explicit disconnect drops the config.
 */
export function knownCloudOf(connection: ProviderConnection | null | undefined, fileName: string): KnownCloud | null {
  if (!connection?.config) return null;
  const config = connection.config as Partial<S3Config & WebDAVConfig>;
  if (connection.provider === 's3') {
    return {
      target: { provider: 's3', endpoint: config.endpoint, bucket: config.bucket, prefix: config.prefix, accessKeyId: config.accessKeyId, fileName },
      s3: {
        endpoint: config.endpoint ?? '',
        region: config.region ?? '',
        bucket: config.bucket ?? '',
        prefix: config.prefix,
        forcePathStyle: config.forcePathStyle,
        allowInsecure: config.allowInsecure,
      },
    };
  }
  if (connection.provider === 'webdav') {
    return { target: { provider: 'webdav', endpoint: config.endpoint, username: config.username, fileName } };
  }
  return { target: { provider: 'other', fileName } };
}

/**
 * 3.24 (MP-8, MP-11): a project cloud against the personal clouds and the
 * other projects' clouds here, then — when both are S3 — the probe. A
 * refusal or a failed probe: nothing may be created or joined.
 */
export async function checkProjectCloud(input: {
  cloud: ProjectCloudInput;
  fileName: string;
  personal: readonly KnownCloud[];
  others: readonly KnownCloud[];
  probe?: PersonalBucketProbe;
}): Promise<ProjectCloudCheck> {
  const target = projectCloudTarget(input.cloud, input.fileName);
  const refusals = new Set<ClowderCloudIsolationRefusal | 's3ProbeReadable'>();
  const warnings = new Set<ClowderCloudIsolationWarning>();
  const personal = input.personal.length > 0 ? input.personal : [null];
  for (const own of personal) {
    const result = checkProjectCloudIsolation(target, own?.target ?? null, input.others.map((other) => other.target));
    result.refusals.forEach((refusal) => refusals.add(refusal));
    result.warnings.forEach((warning) => warnings.add(warning));
  }
  if (refusals.size > 0) {
    const sameAs = refusals.has('sameCloudAsProject')
      ? input.others.find((other) => checkProjectCloudIsolation(target, null, [other.target]).refusals.includes('sameCloudAsProject'))
      : undefined;
    return { status: 'refused', refusals: [...refusals], ...(sameAs ? { sameAs: sameAs.projectName ?? sameAs.projectId ?? '' } : {}) };
  }
  if (input.cloud.provider === 's3') {
    for (const own of input.personal) {
      if (own.target.provider !== 's3' || !own.s3?.bucket) continue;
      if (!input.probe) return { status: 'probeFailed' };
      let result: PersonalBucketProbeResult;
      try {
        result = await input.probe({ project: input.cloud.config, personal: own.s3, fileName: own.target.fileName });
      } catch (error) {
        return { status: 'probeFailed', message: error instanceof Error ? error.message : String(error) };
      }
      if (result.status === 'readable') return { status: 'refused', refusals: ['s3ProbeReadable'] };
      if (result.status !== 'denied') return { status: 'probeFailed', ...(result.message ? { message: result.message } : {}) };
    }
  }
  return { status: 'ok', warnings: [...warnings] };
}

// ---------------------------------------------------------------------------
// The environment
// ---------------------------------------------------------------------------

/** What the project manager of a new or joined project must do (the real one: CloudSyncManager). */
export interface ProjectManagerPort {
  setupMasterKey(password: string): Promise<void>;
  connectConfigProvider(provider: 's3' | 'webdav', config: S3Config | WebDAVConfig): Promise<void>;
}

/** Where the lifecycle reads and writes (the application binds it to this window). */
export interface ProjectLifecycleEnvironment {
  /** localStorage of this window. */
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;
  /** The registry through the same storage. */
  registry: ClowderProjectsStoragePort;
  /** The personal clouds here (ready connections, the personal file name). */
  personalClouds(): KnownCloud[];
  /** The clouds of the projects here (each with its project). */
  projectClouds(): KnownCloud[];
  /** The groups of the projects here (3.2) — `checkGroupForProject` bound to this device. */
  checkGroup(groupPath: string, options: { projectId?: string; requireTopLevel?: boolean }): ProjectGroupRefusal | null;
  probe?: PersonalBucketProbe;
  /** Read a project file from a cloud that is not connected here yet (null: none). */
  fetchProjectFile(cloud: ProjectCloudInput, fileName: string): Promise<SyncedFile | null>;
  decryptProjectFile(file: SyncedFile, masterKey: string): Promise<SyncPayload>;
  /** The manager of a project in the registry (created on first use). */
  manager(projectId: ClowderProjectId): ProjectManagerPort;
  /** Forget the manager instance of a project (it is rebuilt from storage when used again). */
  resetManager(projectId: ClowderProjectId): void;
  /** Delete all channel-prefixed IndexedDB `netcatty_sync_blobs` entries for a project. */
  clearProjectIdbBlobs?(projectId: ClowderProjectId): Promise<void>;
  /**
   * The project's config: `groupPath` shared now (a new project), or null —
   * none yet, the first round takes it from the file (a join; not «Не
   * выбрана»). Freedom: the 1.0.0 functions.
   */
  writeConfig(projectId: ClowderProjectId, groupPath: string | null): void;
  /** After leaving: Freedom's config «Не выбрана» and an empty agreement record (the 1.0.0 functions); nothing for `p…`. */
  resetFreedomAfterLeave(): void;
  /** Runs Freedom's writes of a leave so the mark of 6.4 follows them (this version's own writes). */
  followLastRun?<T>(task: () => T): T;
  /**
   * Runs `task` holding the one round lock (`netcatty-team-sync-round`): a
   * round of any project, in any window, finishes first and none starts
   * meanwhile. `onBusy` instead when the lock is not granted in time
   * (nothing done). Absent: unguarded (tests).
   */
  withRoundLock?<T>(task: () => Promise<T>, onBusy: () => T): Promise<T>;
  /** The master key of the channel to main (safeStorage; the session password). */
  setSessionPassword(projectId: ClowderProjectId, password: string): Promise<void>;
  /** Remove it (the safeStorage file too). */
  clearSessionPassword(projectId: ClowderProjectId): Promise<void>;
  /**
   * A8 (live4-3): a leave wrote the registry without the project — called
   * before its manager is reset and its data erased, so this window's page of
   * the project goes away first (its hooks would resolve a project that is
   * gone). Absent: nothing (tests, other callers).
   */
  onRegistryLeft?(projectId: ClowderProjectId): void;
  now(): number;
  randomBytes?(length: number): Uint8Array;
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export interface CreateProjectInput {
  name: string;
  groupPath: string;
  cloud: ProjectCloudInput;
  masterKey: string;
  memberName?: string;
  /**
   * 1.2 «Новая группа…»: the new group's name against the vault as it is
   * now (`checkNewProjectGroupName`). Run with the other checks and again
   * after the network ones, right before storing: another window or a
   * personal pull may bring a group or a snippet package of that name
   * meanwhile. Not ok: refused, nothing stored.
   */
  checkNewGroup?: () => NewProjectGroupNameCheck;
}

export type ProjectLifecycleRefusal =
  | { reason: 'invalidName' }
  | { reason: 'invalidMasterKey' }
  /** `joining`: the group of the project file on «Войти вручную» (3.2: the members rename it). */
  | { reason: 'group'; group: ProjectGroupRefusal; joining?: true }
  /** 1.2 «Новая группа…»: the new group's name is taken (or not usable). */
  | { reason: 'newGroup'; check: Extract<NewProjectGroupNameCheck, { ok: false }> }
  | { reason: 'cloud'; check: Exclude<ProjectCloudCheck, { status: 'ok' }> }
  | { reason: 'registryUnreadable' }
  | { reason: 'invalidId' }
  | { reason: 'invalidFileName' }
  | { reason: 'noProjectFile' }
  | { reason: 'wrongMasterKey' }
  | { reason: 'projectFileNewerFormat' | 'projectFileOtherProject' }
  | { reason: 'fileNotReadable'; message?: string }
  | { reason: 'storageFailed'; message?: string };

export type ProjectLifecycleResult =
  | { status: 'ok'; projectId: ClowderProjectId; warnings: ClowderCloudIsolationWarning[] }
  | { status: 'refused'; refusal: ProjectLifecycleRefusal };

const refused = (refusal: ProjectLifecycleRefusal): ProjectLifecycleResult => ({ status: 'refused', refusal });

/** «Ваше имя в проекте» (4.2 `member_name_v1`): device-local, erased on leave. */
export const projectMemberNameKey = (projectId: ClowderProjectId): string => `${CLOWDER_PROJECT_LOCAL_STORAGE_PREFIX}${projectId}::member_name_v1`;
const memberNameKey = projectMemberNameKey;

/** The longest member name kept. */
export const PROJECT_MEMBER_NAME_MAX = 100;

function readRegistry(env: ProjectLifecycleEnvironment): ClowderProjectsRegistry | 'unreadable' {
  const read = readClowderProjectsRegistry(env.registry);
  if (read.status === 'unreadable') return 'unreadable';
  return read.status === 'ok' ? read.registry : { v: 1, projects: [] };
}

/**
 * Undo a half-made project: its registry entry and every key it wrote
 * (nothing else is touched). The entry is taken out of the registry as it
 * is now — a registry write made meanwhile (M0 in the main window, a name
 * from a pull) is kept; `wasLeft`: the id was in `left` before (a failed
 * rejoin of a left Freedom stays left, 3.17).
 */
async function forgetProject(env: ProjectLifecycleEnvironment, projectId: ClowderProjectId, wasLeft: boolean): Promise<void> {
  try {
    const current = readRegistry(env);
    if (current !== 'unreadable' && hasClowderProjectEntry(current, projectId)) {
      writeClowderProjectsRegistry(env.registry, wasLeft
        ? markClowderProjectLeft(current, projectId)
        : { ...current, projects: current.projects.filter((entry) => (entry as { id?: unknown } | null)?.id !== projectId) });
    }
  } catch {
    // Best effort.
  }
  removeKeysWithPrefix(env.storage, projectId === FREEDOM_PROJECT_ID ? TEAM_SYNC_STORAGE_PREFIX : `${PROJECT_SYNC_STORAGE_PREFIX}${projectId}::`);
  removeKeysWithPrefix(env.storage, `${CLOWDER_PROJECT_LOCAL_STORAGE_PREFIX}${projectId}::`);
  env.resetManager(projectId);
  await (env.clearProjectIdbBlobs ? env.clearProjectIdbBlobs(projectId) : clearProjectIdbBlobs(projectId)).catch(() => undefined);
  await env.clearSessionPassword(projectId).catch(() => undefined);
}

/**
 * Store a project: registry entry, master key, cloud, config, your name.
 * Undone on a failure. The registry is read again here, with no wait before
 * the write: the checks before waited on the network, and a registry write
 * made meanwhile (M0 in the main window, a name from a pull) is kept; an id
 * taken meanwhile is refused (`storageFailed`).
 */
async function storeProject(
  env: ProjectLifecycleEnvironment,
  project: ClowderProject,
  input: { cloud: ProjectCloudInput; masterKey: string; groupPath: string | null; memberName?: string },
): Promise<ProjectLifecycleRefusal | null> {
  const registry = readRegistry(env);
  if (registry === 'unreadable') return { reason: 'registryUnreadable' };
  const wasLeft = isClowderProjectLeft(registry, project.id);
  let next: ClowderProjectsRegistry;
  try {
    next = addClowderProject(registry, project);
  } catch (error) {
    return { reason: 'storageFailed', message: error instanceof Error ? error.message : String(error) };
  }
  if (!writeClowderProjectsRegistry(env.registry, next)) return { reason: 'storageFailed' };
  try {
    const manager = env.manager(project.id);
    await manager.setupMasterKey(input.masterKey);
    await env.setSessionPassword(project.id, input.masterKey);
    await manager.connectConfigProvider(input.cloud.provider, input.cloud.config);
    // The group: chosen (a new project), or none yet — the first round takes it from the file (a join).
    env.writeConfig(project.id, input.groupPath);
    if (input.memberName?.trim()) env.storage.setItem(memberNameKey(project.id), JSON.stringify(input.memberName.trim().slice(0, PROJECT_MEMBER_NAME_MAX)));
    return null;
  } catch (error) {
    await forgetProject(env, project.id, wasLeft);
    return { reason: 'storageFailed', message: error instanceof Error ? error.message : String(error) };
  }
}

/** 1.2 «Новая группа…»: the refusal of `checkNewGroup`, or null (none given, or the name is free). */
function checkNewGroupName(input: CreateProjectInput): ProjectLifecycleRefusal | null {
  const check = input.checkNewGroup?.();
  return check && check.ok === false ? { reason: 'newGroup', check } : null;
}

/**
 * «Создать проект» (7.5, MP-8, MP-11): checked first — the name, the group
 * (top level, not another project's, 3.2), the master key, the cloud (3.24
 * with the probe) — then stored. Nothing is stored on a refusal.
 */
export async function createProject(env: ProjectLifecycleEnvironment, input: CreateProjectInput): Promise<ProjectLifecycleResult> {
  const name = input.name.trim();
  if (!isUsableClowderProjectName(name)) return refused({ reason: 'invalidName' });
  if (input.masterKey.length < 8) return refused({ reason: 'invalidMasterKey' });
  const group = env.checkGroup(input.groupPath, { requireTopLevel: true });
  if (group) return refused({ reason: 'group', group });
  const newGroup = checkNewGroupName(input);
  if (newGroup) return refused(newGroup);
  const registry = readRegistry(env);
  if (registry === 'unreadable') return refused({ reason: 'registryUnreadable' });
  let id: ClowderProjectId;
  do {
    id = generateClowderProjectId(env.randomBytes);
  } while (hasClowderProjectEntry(registry, id));
  const fileName = clowderProjectFileNameForUid(id) as string;
  const cloud = await checkProjectCloud({
    cloud: input.cloud, fileName, personal: env.personalClouds(), others: env.projectClouds(), probe: env.probe,
  });
  if (cloud.status !== 'ok') return refused({ reason: 'cloud', check: cloud });
  // 1.2: the vault may have changed while the cloud was checked; no wait from here to the registry write.
  const newGroupNow = checkNewGroupName(input);
  if (newGroupNow) return refused(newGroupNow);
  const project: ClowderProject = { id, uid: id, type: 'bucket', name, fileName, createdAt: env.now() };
  const stored = await storeProject(env, project, {
    cloud: input.cloud, masterKey: input.masterKey, groupPath: input.groupPath.trim(), memberName: input.memberName,
  });
  return stored ? refused(stored) : { status: 'ok', projectId: id, warnings: cloud.warnings };
}

// ---------------------------------------------------------------------------
// Join (manually)
// ---------------------------------------------------------------------------

export interface JoinProjectInput {
  /** The project id in its file (`team` or `p…`). */
  uid: string;
  /** Its file name (`netcatty-team-vault.json` for `team`, else `clowder-project-<uid>.json`). */
  fileName: string;
  cloud: ProjectCloudInput;
  masterKey: string;
  /** The name shown here until the file names it. */
  name?: string;
  memberName?: string;
}

/**
 * «Войти вручную» (7.5; MP-4, MP-8, MP-11): the id and the file name are
 * checked first, then the cloud (the same cloud twice, 3.24), then the
 * project file is read and decrypted with the master key — its `clowderMeta`
 * (3.21) and its group (3.2) — and only then anything is stored. The local
 * id is the uid, unless it is taken here (another team with `team` while
 * Freedom is here): then a new `p…` (4.1).
 */
export async function joinProject(env: ProjectLifecycleEnvironment, input: JoinProjectInput): Promise<ProjectLifecycleResult> {
  const uid = input.uid.trim();
  if (!isClowderProjectId(uid)) return refused({ reason: 'invalidId' });
  const fileName = input.fileName.trim();
  if (fileName !== clowderProjectFileNameForUid(uid)) return refused({ reason: 'invalidFileName' });
  if (!input.masterKey) return refused({ reason: 'invalidMasterKey' });
  if (readRegistry(env) === 'unreadable') return refused({ reason: 'registryUnreadable' });
  const cloud = await checkProjectCloud({
    cloud: input.cloud, fileName, personal: env.personalClouds(), others: env.projectClouds(), probe: env.probe,
  });
  if (cloud.status !== 'ok') return refused({ reason: 'cloud', check: cloud });
  // The project file, read and checked before anything is stored.
  let file: SyncedFile | null;
  try {
    file = await env.fetchProjectFile(input.cloud, fileName);
  } catch (error) {
    return refused({ reason: 'fileNotReadable', message: error instanceof Error ? error.message : String(error) });
  }
  if (!file) return refused({ reason: 'noProjectFile' });
  let payload: SyncPayload;
  try {
    payload = await env.decryptProjectFile(file, input.masterKey);
  } catch {
    return refused({ reason: 'wrongMasterKey' });
  }
  const meta = checkClowderMetaFile(payload, uid);
  if (meta.status === 'newerFormat') return refused({ reason: 'projectFileNewerFormat' });
  if (meta.status === 'otherProject') return refused({ reason: 'projectFileOtherProject' });
  const fileGroup = readTeamGroupPathFromPayload(payload);
  // The local id from the registry as it is now (the reads above waited on the network).
  const current = readRegistry(env);
  if (current === 'unreadable') return refused({ reason: 'registryUnreadable' });
  // Freedom keeps its local id when it is free here (left, or never set up); any other uid
  // takes its own id unless that is taken (another team's `team` next to Freedom: a new `p…`).
  const freedomFree = uid === FREEDOM_PROJECT_ID && !hasClowderProjectEntry(current, FREEDOM_PROJECT_ID) && !freedomSetUp(env);
  let id: ClowderProjectId;
  if (freedomFree || (uid !== FREEDOM_PROJECT_ID && !hasClowderProjectEntry(current, uid))) {
    id = uid as ClowderProjectId;
  } else {
    do {
      id = generateClowderProjectId(env.randomBytes);
    } while (hasClowderProjectEntry(current, id));
  }
  if (fileGroup) {
    const group = env.checkGroup(fileGroup, { projectId: id });
    if (group) return refused({ reason: 'group', group, joining: true });
  }
  const rawMeta = readClowderMetaField(payload) as { projectName?: unknown } | undefined;
  const fileName_ = typeof rawMeta?.projectName === 'string' ? rawMeta.projectName.trim() : '';
  const name = [fileName_, input.name?.trim() ?? '', fileGroup ?? '', uid].find((candidate) => candidate && isUsableClowderProjectName(candidate)) ?? uid;
  const project: ClowderProject = { id, uid: uid as ClowderProjectId, type: 'bucket', name, fileName, createdAt: env.now() };
  const stored = await storeProject(env, project, {
    cloud: input.cloud, masterKey: input.masterKey, groupPath: null, memberName: input.memberName,
  });
  return stored ? refused(stored) : { status: 'ok', projectId: id, warnings: cloud.warnings };
}

/**
 * Freedom is set up here without a registry entry (M0 has not run): a group
 * is chosen, or its manager holds keys — its local id `team` is taken.
 */
function freedomSetUp(env: ProjectLifecycleEnvironment): boolean {
  const config = env.storage.getItem(STORAGE_KEY_TEAM_SYNC_CONFIG);
  if (config) {
    try {
      const parsed = JSON.parse(config) as { groupPath?: unknown };
      if (typeof parsed?.groupPath === 'string' && parsed.groupPath) return true;
    } catch {
      // Not a config.
    }
  }
  return keysWithPrefix(env.storage, TEAM_SYNC_STORAGE_PREFIX).length > 0;
}

// ---------------------------------------------------------------------------
// Leave (3.17)
// ---------------------------------------------------------------------------

function keysWithPrefix(storage: ProjectLifecycleEnvironment['storage'], prefix: string): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key && key.startsWith(prefix)) keys.push(key);
  }
  return keys;
}

function removeKeysWithPrefix(storage: ProjectLifecycleEnvironment['storage'], prefix: string): void {
  for (const key of keysWithPrefix(storage, prefix)) storage.removeItem(key);
}

/** Per-project GitHub storage prefixes cleaned on leave/disconnect. */
const GITHUB_PROJECT_STORAGE_PREFIXES = [
  'clowder_github_last_sync_v1:',
  'clowder_github_personal_mirror_v1:',
  'clowder_github_personal_conflicts_v1:',
  'clowder_github_mirror_v1:',
  'clowder_github_conflicts_v1:',
] as const;

/** Logical key family for encrypted sync snapshots stored in IndexedDB `netcatty_sync_blobs`. */
const SYNC_SNAPSHOTS_STORAGE_KEY = 'netcatty_sync_snapshots_v1';

/**
 * Channel-prefixed IndexedDB `netcatty_sync_blobs` keys owned by a project
 * (matching `clearSyncBaseImpl`'s key set plus the convergent replica key).
 */
export function projectSyncBlobIdbKeysToErase(projectId: ClowderProjectId): string[] {
  const prefix = projectId === FREEDOM_PROJECT_ID
    ? TEAM_SYNC_STORAGE_PREFIX
    : `${PROJECT_SYNC_STORAGE_PREFIX}${projectId}::`;
  const logicalKeys: string[] = [
    SYNC_STORAGE_KEYS.SYNC_BASE_PAYLOAD,
    SYNC_SNAPSHOTS_STORAGE_KEY,
    SYNC_STORAGE_KEYS.CONVERGENT_REPLICA,
  ];
  for (const provider of BUILTIN_CLOUD_PROVIDERS) {
    logicalKeys.push(
      `${SYNC_STORAGE_KEYS.SYNC_BASE_PAYLOAD}_${provider}`,
      `${SYNC_STORAGE_KEYS.CONVERGENT_PROVIDER_BASELINE}_${provider}`,
      `${SYNC_STORAGE_KEYS.CONVERGENT_PROVIDER_BASELINE}_${provider}:identity`,
      `${SYNC_SNAPSHOTS_STORAGE_KEY}_${provider}`,
    );
  }
  return logicalKeys.map((key) => `${prefix}${key}`);
}

/** Delete all channel-prefixed IndexedDB `netcatty_sync_blobs` entries of a project. */
export function clearProjectIdbBlobs(projectId: ClowderProjectId): Promise<void> {
  return deleteSyncBlobsFromIdb(projectSyncBlobIdbKeysToErase(projectId));
}

/** The keys «Покинуть проект» erases here (3.17), exactly. */
export function projectKeysToErase(
  storage: ProjectLifecycleEnvironment['storage'],
  projectId: ClowderProjectId,
  extraProjectIds: readonly string[] = [],
): string[] {
  const manager = projectId === FREEDOM_PROJECT_ID ? TEAM_SYNC_STORAGE_PREFIX : `${PROJECT_SYNC_STORAGE_PREFIX}${projectId}::`;
  const ids = [...new Set([projectId, ...extraProjectIds.filter((id) => typeof id === 'string' && id.length > 0)])];
  const githubKeys: string[] = [];
  for (const id of ids) {
    for (const prefix of GITHUB_PROJECT_STORAGE_PREFIXES) {
      const exactKey = `${prefix}${id}`;
      if (storage.getItem(exactKey) !== null) githubKeys.push(exactKey);
    }
  }
  return [...new Set([
    ...keysWithPrefix(storage, manager),
    ...keysWithPrefix(storage, `${CLOWDER_PROJECT_LOCAL_STORAGE_PREFIX}${projectId}::`),
    ...githubKeys,
  ])];
}

export type LeaveProjectResult =
  | { status: 'ok' }
  /** `busy`: a round ran (in some window) all the time leaving waited for it; nothing was changed. */
  | { status: 'refused'; reason: 'registryUnreadable' | 'storageFailed' | 'invalidId' | 'busy' };

/** How long «Покинуть проект» waits for a round that runs (in any window) before it gives up. */
export const PROJECT_LEAVE_ROUND_WAIT_MS = 60_000;

/**
 * Run `task` holding the one round lock (`netcatty-team-sync-round`),
 * waiting up to `waitMs` for a round that holds it; `onBusy` when it is not
 * granted in time (the task never runs). Without the Web Locks API (node
 * tests): unguarded.
 */
export async function withProjectRoundLock<T>(
  task: () => Promise<T>,
  onBusy: () => T,
  lockManager: TeamSyncRoundLockManager | null | undefined = getTeamSyncRoundLockManager(),
  waitMs: number = PROJECT_LEAVE_ROUND_WAIT_MS,
): Promise<T> {
  if (!lockManager || typeof lockManager.request !== 'function') return task();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), waitMs) : null;
  let acquired = false;
  try {
    return await lockManager.request(
      TEAM_SYNC_ROUND_LOCK_NAME,
      controller ? { mode: 'exclusive', signal: controller.signal } : { mode: 'exclusive' },
      async () => {
        acquired = true;
        if (timer) clearTimeout(timer);
        return task();
      },
    );
  } catch (error) {
    if (acquired) throw error;
    return onBusy();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * «Покинуть проект» (3.17, MP-7): nothing is removed from the vault, the
 * cloud or the other members. Erased here: the project manager's keys
 * (cloud, master key config, base, snapshots, anchors), the master key file
 * (safeStorage), the config and agreement record, the list, the journal,
 * the marks, the copies map, the metadata cache, the mode and your name.
 * Freedom: every `netcatty_team_v1::*`, its master key file, its config =
 * «Не выбрана» (`joinDisabled: true`), an empty agreement record, every
 * `clowder_project_local_v1:team::*`. The registry records `left`.
 * It runs under the round lock (`withRoundLock`): a round that runs finishes
 * first, and a round that starts later finds the project gone (5.2) — no
 * round writes a key of the project after the erase. A round that keeps
 * the lock longer than `PROJECT_LEAVE_ROUND_WAIT_MS`: refused (`busy`),
 * nothing changed.
 */
export async function leaveProject(env: ProjectLifecycleEnvironment, projectId: string): Promise<LeaveProjectResult> {
  if (!isClowderProjectId(projectId)) return { status: 'refused', reason: 'invalidId' };
  // Under the round lock: a round of the project that runs (in this or another
  // window) would write its base, anchors, list or cache after the erase.
  if (env.withRoundLock) {
    return env.withRoundLock(() => leaveProjectNow(env, projectId), () => ({ status: 'refused', reason: 'busy' }));
  }
  return leaveProjectNow(env, projectId);
}

async function leaveProjectNow(env: ProjectLifecycleEnvironment, projectId: ClowderProjectId): Promise<LeaveProjectResult> {
  const registry = readRegistry(env);
  if (registry === 'unreadable') return { status: 'refused', reason: 'registryUnreadable' };
  const existingEntry = findClowderProjectEntry(registry, projectId);
  const extraGithubIds: string[] = [];
  if (existingEntry?.status === 'github_repo') {
    if (existingEntry.project.projectId && existingEntry.project.projectId !== projectId) {
      extraGithubIds.push(existingEntry.project.projectId);
    }
    if (existingEntry.project.uid && existingEntry.project.uid !== projectId) {
      extraGithubIds.push(existingEntry.project.uid);
    }
  }
  // The registry first: from now on no round, runner or window takes the project.
  if (!writeClowderProjectsRegistry(env.registry, markClowderProjectLeft(registry, projectId))) {
    return { status: 'refused', reason: 'storageFailed' };
  }
  try {
    env.onRegistryLeft?.(projectId);
  } catch {
    // The page could not go first: the leave goes on all the same.
  }
  env.resetManager(projectId);
  await env.clearSessionPassword(projectId).catch(() => undefined);
  const erase = () => {
    for (const key of projectKeysToErase(env.storage, projectId, extraGithubIds)) env.storage.removeItem(key);
    if (projectId === FREEDOM_PROJECT_ID) env.resetFreedomAfterLeave();
  };
  if (projectId === FREEDOM_PROJECT_ID && env.followLastRun) env.followLastRun(erase);
  else erase();
  await (env.clearProjectIdbBlobs ? env.clearProjectIdbBlobs(projectId) : clearProjectIdbBlobs(projectId)).catch(() => undefined);
  env.resetManager(projectId);
  return { status: 'ok' };
}

// ---------------------------------------------------------------------------
// The projects here, for the list (7.4)
// ---------------------------------------------------------------------------

/** The bucket projects of the registry, in order (Freedom as M0 named it). */
export function listProjectsHere(registry: ClowderProjectsRegistry | null): ClowderProject[] {
  return listClowderBucketProjects(registry);
}

/** The project `id` of the registry, or null. */
export function projectEntryHere(registry: ClowderProjectsRegistry | null, id: string): ClowderProject | null {
  const entry = findClowderProjectEntry(registry, id);
  return entry?.status === 'bucket' ? entry.project : null;
}

/** The personal file name (the personal S3 probe lists it, 3.24). */
export const PERSONAL_SYNC_FILE_NAME = SYNC_CONSTANTS.SYNC_FILE_NAME;
/** Freedom's file name (a manual join of uid `team`). */
export { FREEDOM_PROJECT_FILE_NAME };

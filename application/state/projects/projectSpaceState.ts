/**
 * Device-local space state of each project (fork: Clowder projects,
 * docs/clowder/projects-design.md 4.2, 4.3, 6, 10.2 A2b).
 *
 * - `space_members_v1`: what is listed in the project here (keys,
 *   identities, proxy profiles).
 * - `copies_v1` (A2d): the explicit copies made into the project here (3.5).
 * - `migration_v1` (Freedom only): written by the Freedom migration (A2c).
 *   Until it is there Freedom works exactly as in 1.0.0 — its slice is made
 *   by references (3.19 P5-K, «До отметки migration_v1 у Freedom всё как в
 *   1.0.0») — and its list is not in force. A `p…` project is always by its
 *   list.
 *
 * Every project here, in registry order (Freedom always, as the runner
 * does), is also what the space functions need about the OTHER projects:
 * their groups (never part of this project, 3.2) and their lists (3.4).
 */

import {
  CLOWDER_PROJECT_LOCAL_STORAGE_PREFIX,
  CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY,
  clowderProjectLocalStorageKey,
  findClowderProjectEntry,
  FREEDOM_PROJECT_ID,
  listClowderSyncProjects,
  type ClowderProjectId,
  type ClowderProjectsRegistry,
} from '../../../domain/clowderProjects';
import {
  LEGACY_PROJECT_SYNC_CATEGORIES,
  resolveProjectSyncCategories,
  type ProjectSyncCategories,
} from '../../../domain/projectSyncScope';
import {
  emptySpaceMembers,
  normalizeSpaceMembers,
  PROJECT_CREDENTIAL_KINDS,
  projectGroupScope,
  type CopiesMap,
  type CredentialIdLists,
  type ProjectGroupScope,
  type ProjectSpace,
  type SpaceMembers,
} from '../../../domain/projectSpaces';
import { normalizeTeamGroupPath } from '../../../domain/teamSync';
import { isTeamProjectSyncChannel, type SyncVaultChannel } from '../../../domain/syncVault';
import { STORAGE_KEY_TEAM_SYNC_CONFIG } from '../../../infrastructure/config/storageKeys';
import { LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';
import { normalizeTeamSyncConfig } from '../../../infrastructure/services/teamSyncConfig';
import { readLocalClowderProjectsRegistry, resolveLocalSyncVaultChannel } from './projectSyncChannels';

const hasLocalStorage = (): boolean => typeof globalThis.localStorage !== 'undefined';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// ---------------------------------------------------------------------------
// migration_v1
// ---------------------------------------------------------------------------

/** `migration_v1` (6.1 M3): `{ v: 1, at, copies, skipped }`; unknown fields are kept. */
export interface ProjectMigrationMark {
  v: 1;
  at: number;
  copies: number;
  skipped: number;
  /**
   * Fork (clowder projects, 3.4 / 3.4a): the file ids M1 left out (a
   * personal item here with other content, or listed in another project);
   * absent when none. Only the list makes them the project's (an answer).
   */
  notListed?: SpaceMembers;
  [unknown: string]: unknown;
}

/** A stored `migration_v1`, or null when it is missing or not one this version reads. */
export function normalizeProjectMigrationMark(value: unknown): ProjectMigrationMark | null {
  if (!isRecord(value) || value.v !== 1 || typeof value.at !== 'number' || !Number.isFinite(value.at)) return null;
  const count = (field: unknown) => (typeof field === 'number' && Number.isFinite(field) && field >= 0 ? field : 0);
  return { ...value, v: 1, at: value.at, copies: count(value.copies), skipped: count(value.skipped) };
}

export function readProjectMigrationMark(projectId: ClowderProjectId): ProjectMigrationMark | null {
  if (!hasLocalStorage()) return null;
  return normalizeProjectMigrationMark(
    localStorageAdapter.read<unknown>(clowderProjectLocalStorageKey(projectId, 'migration_v1')),
  );
}

/** Something is stored as `migration_v1`, readable here or not (a newer version's mark is never written over). */
export function hasStoredProjectMigrationMark(projectId: ClowderProjectId): boolean {
  if (!hasLocalStorage()) return false;
  return localStorageAdapter.readString(clowderProjectLocalStorageKey(projectId, 'migration_v1')) !== null;
}

/** Write `migration_v1` (6.1 M3); false: not written (e.g. the storage is full). */
export function writeProjectMigrationMark(projectId: ClowderProjectId, mark: ProjectMigrationMark): boolean {
  if (!hasLocalStorage()) return false;
  return localStorageAdapter.write(clowderProjectLocalStorageKey(projectId, 'migration_v1'), mark);
}

/**
 * 6.1 (№ 50): «Не выбрана» and «Не подключаться» of Freedom erase its list
 * and `migration_v1`; with a confirmed group again, M1 runs anew from that
 * group's file. A2e: the marks «с другого устройства» of the previous group
 * go too (they describe its slice; without an agreed base for the next one
 * nothing can be deleted anyway). A3b: and its removal journal (a removal
 * made for the previous group is never sent for a group chosen later).
 * True when none is stored afterwards.
 */
export function clearFreedomProjectSpace(): boolean {
  if (!hasLocalStorage()) return false;
  const keys = [
    clowderProjectLocalStorageKey(FREEDOM_PROJECT_ID, 'migration_v1'),
    clowderProjectLocalStorageKey(FREEDOM_PROJECT_ID, 'space_members_v1'),
    clowderProjectLocalStorageKey(FREEDOM_PROJECT_ID, 'from_other_device_v1'),
    clowderProjectLocalStorageKey(FREEDOM_PROJECT_ID, 'removals_v1'),
  ];
  for (const key of keys) {
    try {
      localStorageAdapter.remove(key);
    } catch {
      // Checked below.
    }
  }
  return keys.every((key) => localStorageAdapter.readString(key) === null);
}

/**
 * True when the project's slice is made by its list (3.19 P5-K): always for
 * a `p…` project; for Freedom only once `migration_v1` is written (A2c).
 */
export function isProjectSpaceListInForce(projectId: ClowderProjectId): boolean {
  return projectId !== FREEDOM_PROJECT_ID || readProjectMigrationMark(projectId) !== null;
}

// ---------------------------------------------------------------------------
// space_members_v1
// ---------------------------------------------------------------------------

export interface StoredSpaceMembers {
  members: SpaceMembers;
  /**
   * False when a list is stored that this version cannot read (another
   * `v`): it is used as empty and never written over (4.2).
   */
  writable: boolean;
}

/** The stored list of a project: missing → empty; unreadable → empty, not writable. */
export function readProjectSpaceMembers(projectId: ClowderProjectId): StoredSpaceMembers {
  if (!hasLocalStorage()) return { members: emptySpaceMembers(), writable: false };
  const raw = localStorageAdapter.readString(clowderProjectLocalStorageKey(projectId, 'space_members_v1'));
  if (raw === null) return { members: emptySpaceMembers(), writable: true };
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const members = normalizeSpaceMembers(parsed);
  return members ? { members, writable: true } : { members: emptySpaceMembers(), writable: false };
}

/** Write the list (false: not written, e.g. the storage is full). */
export function writeProjectSpaceMembers(projectId: ClowderProjectId, members: SpaceMembers): boolean {
  if (!hasLocalStorage()) return false;
  const next: SpaceMembers = {
    v: 1,
    keys: [...members.keys],
    identities: [...members.identities],
    proxyProfiles: [...members.proxyProfiles],
  };
  return localStorageAdapter.write(clowderProjectLocalStorageKey(projectId, 'space_members_v1'), next);
}

// ---------------------------------------------------------------------------
// copies_v1 (A2d: 3.5, No. 52)
// ---------------------------------------------------------------------------

/** A stored `copies_v1` value: source id → explicit copy ids (anything else dropped). */
export function normalizeProjectCopies(value: unknown): CopiesMap {
  const out: CopiesMap = {};
  if (!isRecord(value)) return out;
  for (const [source, ids] of Object.entries(value)) {
    if (!source || !Array.isArray(ids)) continue;
    const list = [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))];
    if (list.length > 0) out[source] = list;
  }
  return out;
}

/** The explicit copies made into a project here (for the question «В проекте уже есть копия…»). */
export function readProjectCopies(projectId: ClowderProjectId): CopiesMap {
  if (!hasLocalStorage()) return {};
  return normalizeProjectCopies(localStorageAdapter.read<unknown>(clowderProjectLocalStorageKey(projectId, 'copies_v1')));
}

/** Add entries to `copies_v1`; false: not written (e.g. the storage is full). */
export function addProjectCopies(projectId: ClowderProjectId, added: CopiesMap): boolean {
  if (!hasLocalStorage()) return false;
  const entries = Object.entries(added).filter(([, ids]) => ids.length > 0);
  if (entries.length === 0) return true;
  const next = readProjectCopies(projectId);
  for (const [source, ids] of entries) next[source] = [...new Set([...(next[source] ?? []), ...ids])];
  return localStorageAdapter.write(clowderProjectLocalStorageKey(projectId, 'copies_v1'), next);
}

/**
 * A2d (P4-K: «Добавить в проект», creation in the project and the answers
 * to 3.4 / 3.4a list at once): add ids to a project's stored list. False:
 * not written (a list this version cannot read is never written over, or
 * the storage is full).
 */
export function addProjectSpaceMembers(projectId: ClowderProjectId, added: Partial<CredentialIdLists>): boolean {
  const stored = readProjectSpaceMembers(projectId);
  if (!stored.writable) return false;
  const next = emptySpaceMembers();
  let changed = false;
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    const ids = [...stored.members[kind]];
    for (const id of added[kind] ?? []) {
      if (typeof id === 'string' && id && !ids.includes(id)) {
        ids.push(id);
        changed = true;
      }
    }
    next[kind] = ids;
  }
  return changed ? writeProjectSpaceMembers(projectId, next) : true;
}

// ---------------------------------------------------------------------------
// Every project here
// ---------------------------------------------------------------------------

/**
 * The group of a project channel, read fresh from its own config key
 * (Freedom: `netcatty_team_sync_config_v1`) without touching the 1.0.0
 * config cache or its listeners: this is also read while React renders.
 */
function readProjectGroupPath(channel: SyncVaultChannel): string {
  if (!hasLocalStorage() || !channel.teamSyncConfigStorageKey) return '';
  return normalizeTeamGroupPath(
    normalizeTeamSyncConfig(localStorageAdapter.read<unknown>(channel.teamSyncConfigStorageKey)).groupPath,
  );
}

/** Team projects (bucket, server, non-personal GitHub) in registry order, Freedom always. */
function listProjectIdsHere(registry: ClowderProjectsRegistry | null): ClowderProjectId[] {
  const ids = listClowderSyncProjects(registry)
    .filter((project) => !(project.type === 'github_repo' && project.isPersonal))
    .map((project) => project.id);
  if (!ids.includes(FREEDOM_PROJECT_ID)) ids.unshift(FREEDOM_PROJECT_ID);
  return ids;
}

/**
 * Read effective sync categories for `projectId` from `clowder_projects_v1`.
 * Preserves Legacy Freedom 1.x G1 defaults when absent on bucket/server entries.
 */
export function readProjectSyncCategories(
  projectId: string,
  registry: ClowderProjectsRegistry | null = readLocalClowderProjectsRegistry(),
): ProjectSyncCategories {
  if (!registry) return { ...LEGACY_PROJECT_SYNC_CATEGORIES };
  const entry = findClowderProjectEntry(registry, projectId);
  if (!entry || (entry.status !== 'bucket' && entry.status !== 'server' && entry.status !== 'github_repo')) {
    return { ...LEGACY_PROJECT_SYNC_CATEGORIES };
  }
  return resolveProjectSyncCategories(entry.project);
}

/**
 * Every project on this device as the space functions see it: its local id,
 * its uid, its group ('' when none is chosen) and its list — empty while
 * the list is not in force (Freedom before `migration_v1`): its group still
 * is no personal group. A project this window cannot resolve is left out.
 * Personal 1-click GitHub Sync records are excluded to preserve zero-project parity.
 */
export function readProjectSpaces(
  registry: ClowderProjectsRegistry | null = readLocalClowderProjectsRegistry(),
): ProjectSpace[] {
  const out: ProjectSpace[] = [];
  for (const id of listProjectIdsHere(registry)) {
    try {
      const channel = resolveLocalSyncVaultChannel(id);
      if (!isTeamProjectSyncChannel(channel) || !channel.uid) continue;
      const groupPath = readProjectGroupPath(channel);
      const inForce = isProjectSpaceListInForce(id);
      const members = inForce ? readProjectSpaceMembers(id).members : emptySpaceMembers();
      // A2d: a project whose list is not in force yet keeps the 1.0.0 behaviour of 3.6 / 3.8 / 3.9.
      out.push({ id, uid: channel.uid, groupPath, members, ...(inForce ? {} : { listInForce: false }) });
    } catch {
      // Not a usable project here (registry changed, unknown type).
    }
  }
  return out;
}

/**
 * A2d: the names of the projects here for the windows of the spaces (the
 * registry's `name`; Freedom before M0: its group, else «team»).
 */
export function readProjectNames(
  registry: ClowderProjectsRegistry | null = readLocalClowderProjectsRegistry(),
): Record<string, string> {
  const names: Record<string, string> = {};
  for (const project of listClowderSyncProjects(registry)) { // Fork (clowder server, B4): server projects too
    if (typeof project.name === 'string' && project.name.trim()) names[project.id] = project.name.trim();
  }
  if (!names[FREEDOM_PROJECT_ID]) {
    try {
      const group = readProjectGroupPath(resolveLocalSyncVaultChannel(FREEDOM_PROJECT_ID));
      names[FREEDOM_PROJECT_ID] = group || FREEDOM_PROJECT_ID;
    } catch {
      names[FREEDOM_PROJECT_ID] = FREEDOM_PROJECT_ID;
    }
  }
  return names;
}

/** What a project round and the project manager need about the project's space. */
export interface ProjectSpaceSnapshot {
  /** The project (its list as stored). */
  project: ProjectSpace;
  /** Every project here, this one included. */
  projects: ProjectSpace[];
  /** The stored list can be rewritten (P4-K). */
  membersWritable: boolean;
  /** Freedom: the ids M1 left out (`migration_v1.notListed`): the project's only once listed. */
  notListed?: CredentialIdLists;
}

/**
 * The space of a project channel while its list is in force, read now; null
 * for Freedom before `migration_v1` (the 1.0.0 slice by references) and for
 * the personal channel.
 */
export function readProjectSpaceSnapshot(channel: SyncVaultChannel): ProjectSpaceSnapshot | null {
  if (!isTeamProjectSyncChannel(channel) || !channel.uid) return null;
  const id = channel.id as ClowderProjectId;
  if (!isProjectSpaceListInForce(id)) return null;
  const stored = readProjectSpaceMembers(id);
  const groupPath = readProjectGroupPath(channel);
  const project: ProjectSpace = { id, uid: channel.uid, groupPath, members: stored.members };
  const others = readProjectSpaces().filter((entry) => entry.id !== id);
  const notListed = normalizeSpaceMembers(readProjectMigrationMark(id)?.notListed);
  return {
    project,
    projects: [project, ...others],
    membersWritable: stored.writable,
    ...(notListed ? { notListed } : {}),
  };
}

// ---------------------------------------------------------------------------
// 1.1.1 (k1): this window's writes of the space state
// ---------------------------------------------------------------------------

/** The names under `clowder_project_local_v1:<id>::` that `readProjectSpaces` / `readProjectNames` read (and the copies). */
const PROJECT_SPACE_STATE_SUFFIXES = ['::space_members_v1', '::migration_v1', '::copies_v1', '::team_sync_config_v1'];

/** A stored key the spaces are read from: the registry, Freedom's config, and each project's list, `migration_v1`, copies and config. */
export function isProjectSpacesStorageKey(key: unknown): boolean {
  if (typeof key !== 'string') return false;
  if (key === CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY || key === STORAGE_KEY_TEAM_SYNC_CONFIG) return true;
  return key.startsWith(CLOWDER_PROJECT_LOCAL_STORAGE_PREFIX)
    && PROJECT_SPACE_STATE_SUFFIXES.some((suffix) => key.endsWith(suffix));
}

/**
 * Calls `listener` after this window wrote one of those keys through the
 * storage adapter: a round's list (`commitMembers`, after its vault apply),
 * the migration, a project created, joined or left. A `storage` event only
 * tells about other windows, so without this a key a round received stayed
 * under «Личные» until restart. The adapter announces the writes on the
 * global object (the window in the renderer).
 */
export function subscribeProjectSpaceWrites(listener: () => void): () => void {
  const target = globalThis as typeof globalThis & {
    addEventListener?: (type: string, handler: (event: Event) => void) => void;
    removeEventListener?: (type: string, handler: (event: Event) => void) => void;
  };
  if (typeof target.addEventListener !== 'function' || typeof target.removeEventListener !== 'function') return () => {};
  const onWrite = (event: Event) => {
    if (isProjectSpacesStorageKey((event as CustomEvent<{ key?: unknown }>).detail?.key)) listener();
  };
  target.addEventListener(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, onWrite);
  return () => target.removeEventListener?.(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, onWrite);
}

/** The group scope of `groupPath` for the project of `snapshot`: the other projects' groups are cut out (3.2). */
export function projectScopeFor(snapshot: Pick<ProjectSpaceSnapshot, 'project' | 'projects'>, groupPath: string): ProjectGroupScope {
  return projectGroupScope({ id: snapshot.project.id, groupPath }, snapshot.projects);
}

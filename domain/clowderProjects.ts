/**
 * Clowder projects registry (fork: Clowder projects,
 * docs/clowder/projects-design.md 4.1, 4.2, 6.1 M0).
 *
 * The device-local list of projects (`clowder_projects_v1`): which projects
 * this device takes part in, in UI order, and which ones it left. It is
 * never part of a SyncPayload (it is not in the settings whitelist of the
 * personal sync) and never part of a project file.
 *
 * Pure: storage is reached through an injected port (the application layer
 * binds it to `localStorageAdapter`). Rules kept here:
 * - project ids (local `id` and shared `uid`) match `^(team|p[a-z2-7]{15})$`,
 *   checked before anything is written;
 * - every stored field this version does not know (top level, entry level,
 *   whole entries of an unknown `type`, malformed entries) is kept as is
 *   when the registry is rewritten;
 * - a registry this version cannot read (not JSON, wrong shape, another
 *   `v`) is never overwritten;
 * - a duplicate local id is never accepted.
 *
 * M0 writes it (A1a); the sync managers of `p…` projects read it (A1c,
 * `getCloudSyncManager`). Personal sync and Freedom never depend on it.
 */

import {
  areProjectSyncCategoriesEqual,
  isValidProjectSyncCategoriesRecord,
  normalizeProjectSyncCategories,
  type ProjectSyncCategories,
  type ProjectSyncCategoriesInput,
  type ProjectSyncProviderKind,
} from './projectSyncScope';
import {
  isGitHubRole,
  isValidGitHubBranchName,
  isValidGitHubLogin,
  isValidGitHubOwner,
  isValidGitHubProjectId,
  isValidGitHubRepoName,
  normalizeGitHubLogin,
  type GitHubProjectRecord,
  type GitHubRole,
} from './githubRepoContract';

export type {
  GitHubProjectRecord,
  GitHubRole,
  ProjectSyncCategories,
  ProjectSyncCategoriesInput,
  ProjectSyncProviderKind,
};

// ---------------------------------------------------------------------------
// Ids, file names, storage keys
// ---------------------------------------------------------------------------

/** Local id (storage keys, lists, password file) or uid (file, invite) of a project. */
export type ClowderProjectId = 'team' | `p${string}`;

/** Project ids: `team` (Freedom, or another team's uid) or `p` + 15 base32 chars. */
export const CLOWDER_PROJECT_ID_PATTERN = /^(team|p[a-z2-7]{15})$/;

export const isClowderProjectId = (value: unknown): value is ClowderProjectId =>
  typeof value === 'string' && CLOWDER_PROJECT_ID_PATTERN.test(value);

/** Freedom: the 1.0.0 team channel, local id and uid `team`. */
export const FREEDOM_PROJECT_ID = 'team' as const;

/** The 1.0.0 team file name, kept byte for byte (projects-design.md 5.3). */
export const FREEDOM_PROJECT_FILE_NAME = 'netcatty-team-vault.json';

/** M0 names Freedom after its group; without a group it is "Команда" (6.1). */
export const FREEDOM_DEFAULT_PROJECT_NAME = 'Команда';

/** File of a new project: `clowder-project-<uid>.json`. */
export const CLOWDER_PROJECT_FILE_NAME_PATTERN = /^clowder-project-p[a-z2-7]{15}\.json$/;

/**
 * The remote file name of a project with this uid: the 1.0.0 team file for
 * uid `team` (Freedom, or another team joined by invite), else
 * `clowder-project-<uid>.json`. Null for anything that is not a project uid.
 */
export function clowderProjectFileNameForUid(uid: unknown): string | null {
  if (!isClowderProjectId(uid)) return null;
  return uid === FREEDOM_PROJECT_ID ? FREEDOM_PROJECT_FILE_NAME : `clowder-project-${uid}.json`;
}

/** The device-local registry (4.1). */
export const CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY = 'clowder_projects_v1';

/** Prefix of the device-local state of a project (4.2). */
export const CLOWDER_PROJECT_LOCAL_STORAGE_PREFIX = 'clowder_project_local_v1:';

/** Device-local project state stored under `clowder_project_local_v1:<id>::` (4.2). */
export type ClowderProjectLocalStateName =
  | 'space_members_v1'
  | 'removals_v1'
  | 'from_other_device_v1'
  // Fork fix (loss-2, 3.22): what this device's project rounds wrote lately.
  | 'project_writes_v1'
  | 'copies_v1'
  | 'member_name_v1'
  | 'meta_cache_v1'
  | 'mode_v1'
  | 'migration_v1'
  // Fork fix (live-2, 3.6 п. 6, 7.4): the question the project's last round stopped at.
  | 'round_question_v1'
  // Fork (clowder server, B4): this device's versions waiting for an answer (rule K), the last pull's problem.
  | 'server_conflicts_v1'
  | 'server_problem_v1'
  // Fork fix (clowder server, F1): when a round last let go of each held item (3.22).
  | 'held_released_v1'
  // Fork (clowder server, B5): «Смените секреты» after a member left (names only).
  | 'secrets_to_change_v1'
  // Fork (clowder v2, GitHub repo): local mirror, rule K conflicts, last pull problem.
  | 'github_mirror_v1'
  | 'github_conflicts_v1'
  | 'github_problem_v1';

/** `clowder_project_local_v1:<id>::` — the id is checked first. */
export function clowderProjectLocalStoragePrefix(id: unknown): string {
  if (!isClowderProjectId(id)) {
    throw new TypeError(`Invalid Clowder project id: ${JSON.stringify(id)}`);
  }
  return `${CLOWDER_PROJECT_LOCAL_STORAGE_PREFIX}${id}::`;
}

/** `clowder_project_local_v1:<id>::<name>` (Freedom included: `…:team::…`). */
export function clowderProjectLocalStorageKey(id: unknown, name: ClowderProjectLocalStateName): string {
  return `${clowderProjectLocalStoragePrefix(id)}${name}`;
}

// ---------------------------------------------------------------------------
// Registry model
// ---------------------------------------------------------------------------

/** Project storage backend kind (`github_repo` v2, `server` stage B, `bucket` stage A). */
export type ClowderProjectType = ProjectSyncProviderKind;

/** Fork (clowder server, B4): the role the server gave this account in a project. */
export type ClowderServerProjectRole = 'owner' | 'editor' | 'viewer';

export interface ClowderProject {
  id: ClowderProjectId;
  uid: ClowderProjectId;
  type: ClowderProjectType;
  /** Optional provider kind mirror (matches `type`). */
  kind?: ProjectSyncProviderKind;
  /** Shown name; a pull takes it from `clowderMeta.projectName`. */
  name: string;
  /** `netcatty-team-vault.json` | `clowder-project-<uid>.json`. */
  fileName: string;
  createdAt: number;
  /** Optional user-selectable sync categories (absent on Freedom / legacy 1.0–1.1.x entries). */
  syncCategories?: ProjectSyncCategories;
  /** Unknown fields are kept when the registry is rewritten. */
  [unknown: string]: unknown;
}

/** Fork (clowder server, B4): where a server project lives (server-design.md 9). */
export interface ClowderServerProjectLink {
  /** The server account of this device (`s` + 15 base32, `clowder_server_accounts_v1`). */
  serverId: string;
  /** The server's id of the project (32 hex). */
  projectId: string;
  /** Shown and used to hold writes back; the server checks it itself. */
  role: ClowderServerProjectRole;
  [unknown: string]: unknown;
}

/**
 * Fork (clowder server, B4): a server project (projects-design.md 5.4).
 * `id` is local, `uid` is the space id the server keeps in `meta.spaceId`
 * (the same on every device); no file, no cloud.
 */
export interface ClowderServerProject {
  id: ClowderProjectId;
  uid: ClowderProjectId;
  type: 'server';
  /** Optional provider kind mirror (`'server'`). */
  kind?: 'server';
  name: string;
  createdAt: number;
  server: ClowderServerProjectLink;
  /** Optional user-selectable sync categories (absent on legacy entries -> legacy defaults). */
  syncCategories?: ProjectSyncCategories;
  [unknown: string]: unknown;
}

/** Alias matching ClowderProject / ClowderServerProject naming. */
export type ClowderGitHubProject = GitHubProjectRecord;

/** A project this version syncs: GitHub Private Repo, Clowder server, or cloud bucket. */
export type ClowderSyncProject = ClowderProject | ClowderServerProject | GitHubProjectRecord;

/** Resolve the provider kind of any synced project record. */
export function getClowderProjectProviderKind(project: ClowderSyncProject): ProjectSyncProviderKind {
  if (project.type === 'github_repo' || project.kind === 'github_repo') return 'github_repo';
  if (project.type === 'server' || project.kind === 'server') return 'server';
  return 'bucket';
}

/**
 * The registry as stored. `projects` keeps every stored entry, including
 * ones this version cannot use (unknown `type`, malformed, duplicate id):
 * they are listed with a status by `listClowderProjectEntries` and written
 * back unchanged.
 */
export interface ClowderProjectsRegistry {
  v: 1;
  /** Order = order of the sections in the UI. */
  projects: unknown[];
  /** Local ids of projects this device left (M0 does not bring them back). */
  left?: unknown[];
  [unknown: string]: unknown;
}

export const emptyClowderProjectsRegistry = (): ClowderProjectsRegistry => ({ v: 1, projects: [] });

export type ClowderProjectsRegistryUnreadableReason = 'invalidJson' | 'invalidShape' | 'unsupportedVersion';

export type ClowderProjectsRegistryRead =
  | { status: 'missing' }
  | { status: 'ok'; registry: ClowderProjectsRegistry }
  | { status: 'unreadable'; reason: ClowderProjectsRegistryUnreadableReason };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Parse the stored registry string. Anything but a `{ v: 1, projects: [] }`
 * object (with `left` absent or an array) is unreadable: this version never
 * writes over it.
 */
export function parseClowderProjectsRegistry(raw: string | null): ClowderProjectsRegistryRead {
  if (raw === null) return { status: 'missing' };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { status: 'unreadable', reason: 'invalidJson' };
  }
  if (!isRecord(value)) return { status: 'unreadable', reason: 'invalidShape' };
  if (value.v !== 1) return { status: 'unreadable', reason: 'unsupportedVersion' };
  if (!Array.isArray(value.projects)) return { status: 'unreadable', reason: 'invalidShape' };
  if (value.left !== undefined && !Array.isArray(value.left)) {
    return { status: 'unreadable', reason: 'invalidShape' };
  }
  return { status: 'ok', registry: value as ClowderProjectsRegistry };
}

const rawEntryId = (entry: unknown): unknown => (isRecord(entry) ? entry.id : undefined);

/** True when any stored entry, usable or not, has this local id. */
export function hasClowderProjectEntry(registry: ClowderProjectsRegistry | null | undefined, id: string): boolean {
  return Boolean(registry?.projects.some((entry) => rawEntryId(entry) === id));
}

/** True when this device left the project with this local id. */
export function isClowderProjectLeft(registry: ClowderProjectsRegistry | null | undefined, id: string): boolean {
  return Boolean(registry?.left?.includes(id));
}

export type ClowderProjectEntryInvalidReason =
  | 'notAnObject'
  | 'invalidId'
  | 'invalidUid'
  | 'invalidType'
  | 'invalidFileName'
  | 'invalidName'
  | 'invalidCreatedAt'
  /** Fork (clowder server, B4): no usable `server` link. */
  | 'invalidServer'
  /** Fork (clowder v2): malformed GitHub repository fields. */
  | 'invalidGitHubRepo'
  /** Fork (clowder v2): malformed `syncCategories` object. */
  | 'invalidSyncCategories';

const SERVER_ID_PATTERN = /^s[a-z2-7]{15}$/;
const SERVER_PROJECT_ID_PATTERN = /^[0-9a-f]{32}$/;
const SERVER_PROJECT_ROLES: readonly ClowderServerProjectRole[] = ['owner', 'editor', 'viewer'];

export const isClowderServerProjectRole = (value: unknown): value is ClowderServerProjectRole =>
  SERVER_PROJECT_ROLES.includes(value as ClowderServerProjectRole);

/** Fork (clowder server, B4): a server entry (a `p…` local id; never Freedom's `team`). */
function classifyServerEntry(entry: Record<string, unknown>, index: number): ClowderProjectEntry {
  const { id, uid, name, createdAt, server, syncCategories } = entry;
  if (!isClowderProjectId(id) || id === FREEDOM_PROJECT_ID) return { status: 'invalid', index, reason: 'invalidId' };
  if (!isClowderProjectId(uid) || uid === FREEDOM_PROJECT_ID) return { status: 'invalid', index, reason: 'invalidUid' };
  if (typeof name !== 'string') return { status: 'invalid', index, reason: 'invalidName' };
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return { status: 'invalid', index, reason: 'invalidCreatedAt' };
  if (
    !isRecord(server)
    || typeof server.serverId !== 'string' || !SERVER_ID_PATTERN.test(server.serverId)
    || typeof server.projectId !== 'string' || !SERVER_PROJECT_ID_PATTERN.test(server.projectId)
    || !isClowderServerProjectRole(server.role)
  ) {
    return { status: 'invalid', index, reason: 'invalidServer' };
  }
  if (syncCategories !== undefined && !isValidProjectSyncCategoriesRecord(syncCategories)) {
    return { status: 'invalid', index, reason: 'invalidSyncCategories' };
  }
  return { status: 'server', index, project: entry as ClowderServerProject };
}

/** Fork (clowder v2): a GitHub Private Repo entry (a `p…` local id; never Freedom's `team`). */
function classifyGitHubRepoEntry(entry: Record<string, unknown>, index: number): ClowderProjectEntry {
  const {
    id, uid, kind, name, createdAt, owner, repo, branch, githubLogin, role, keyVersion,
    projectId, isPersonal, syncCategories,
  } = entry;
  if (!isClowderProjectId(id) || id === FREEDOM_PROJECT_ID) return { status: 'invalid', index, reason: 'invalidId' };
  if (!isClowderProjectId(uid) || uid === FREEDOM_PROJECT_ID) return { status: 'invalid', index, reason: 'invalidUid' };
  if (kind !== undefined && kind !== 'github_repo') return { status: 'invalid', index, reason: 'invalidType' };
  if (typeof name !== 'string') return { status: 'invalid', index, reason: 'invalidName' };
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return { status: 'invalid', index, reason: 'invalidCreatedAt' };
  if (
    !isValidGitHubOwner(owner)
    || !isValidGitHubRepoName(repo)
    || !isValidGitHubBranchName(branch)
    || !isValidGitHubLogin(githubLogin)
    || !isGitHubRole(role)
    || typeof keyVersion !== 'number' || !Number.isSafeInteger(keyVersion) || keyVersion < 1
    || (projectId !== undefined && !isValidGitHubProjectId(projectId))
    || (isPersonal !== undefined && typeof isPersonal !== 'boolean')
  ) {
    return { status: 'invalid', index, reason: 'invalidGitHubRepo' };
  }
  if (syncCategories !== undefined && !isValidProjectSyncCategoriesRecord(syncCategories)) {
    return { status: 'invalid', index, reason: 'invalidSyncCategories' };
  }
  const normalized = entry.type === 'github_repo' && entry.kind === 'github_repo'
    ? (entry as GitHubProjectRecord)
    : ({ ...entry, type: 'github_repo', kind: 'github_repo' } as GitHubProjectRecord);
  return { status: 'github_repo', index, project: normalized };
}

/** One stored entry as this version sees it. */
export type ClowderProjectEntry =
  /** A bucket project this version syncs. */
  | { status: 'bucket'; index: number; project: ClowderProject }
  /** Fork (clowder server, B4): a server project this version syncs. */
  | { status: 'server'; index: number; project: ClowderServerProject }
  /** Fork (clowder v2): a GitHub Private Repo project this version syncs. */
  | { status: 'github_repo'; index: number; project: GitHubProjectRecord }
  /** A type this version does not sync ("Нужна новая версия Clowder"); kept on rewrite. */
  | { status: 'unknownType'; index: number; id: ClowderProjectId; type: string; name: string | null }
  /** Two or more entries share this local id: none of them is used. */
  | { status: 'duplicate'; index: number; id: ClowderProjectId }
  /** Malformed: never used, kept on rewrite. */
  | { status: 'invalid'; index: number; reason: ClowderProjectEntryInvalidReason };

function classifyEntry(entry: unknown, index: number): ClowderProjectEntry {
  if (!isRecord(entry)) return { status: 'invalid', index, reason: 'notAnObject' };
  const { id, uid, type, kind, name, fileName, createdAt, syncCategories } = entry;
  if (!isClowderProjectId(id)) return { status: 'invalid', index, reason: 'invalidId' };
  const resolvedType = type === undefined && kind === 'github_repo' ? 'github_repo' : type;
  if (typeof resolvedType !== 'string' || !resolvedType) return { status: 'invalid', index, reason: 'invalidType' };
  if (resolvedType === 'server') return classifyServerEntry(entry, index); // Fork (clowder server, B4)
  if (resolvedType === 'github_repo') return classifyGitHubRepoEntry(entry, index); // Fork (clowder v2)
  if (resolvedType !== 'bucket') {
    return { status: 'unknownType', index, id, type: resolvedType, name: typeof name === 'string' ? name : null };
  }
  if (!isClowderProjectId(uid)) return { status: 'invalid', index, reason: 'invalidUid' };
  // Freedom is local id `team` with uid `team`; another team joined by
  // invite gets a new local `p…` id (4.1).
  if (id === FREEDOM_PROJECT_ID && uid !== FREEDOM_PROJECT_ID) {
    return { status: 'invalid', index, reason: 'invalidUid' };
  }
  if (fileName !== clowderProjectFileNameForUid(uid)) {
    return { status: 'invalid', index, reason: 'invalidFileName' };
  }
  if (typeof name !== 'string') return { status: 'invalid', index, reason: 'invalidName' };
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
    return { status: 'invalid', index, reason: 'invalidCreatedAt' };
  }
  if (syncCategories !== undefined && !isValidProjectSyncCategoriesRecord(syncCategories)) {
    return { status: 'invalid', index, reason: 'invalidSyncCategories' };
  }
  return { status: 'bucket', index, project: entry as ClowderProject };
}

/** Every stored entry in registry order, with its status. */
export function listClowderProjectEntries(registry: ClowderProjectsRegistry | null | undefined): ClowderProjectEntry[] {
  if (!registry) return [];
  const entries = registry.projects.map(classifyEntry);
  const seen = new Map<string, number>();
  for (const entry of entries) {
    const id = rawEntryId(registry.projects[entry.index]);
    if (isClowderProjectId(id)) seen.set(id, (seen.get(id) ?? 0) + 1);
  }
  return entries.map((entry) => {
    const id = rawEntryId(registry.projects[entry.index]);
    return isClowderProjectId(id) && (seen.get(id) ?? 0) > 1
      ? { status: 'duplicate', index: entry.index, id }
      : entry;
  });
}

/** The bucket projects this version syncs, in registry order. */
export function listClowderBucketProjects(registry: ClowderProjectsRegistry | null | undefined): ClowderProject[] {
  return listClowderProjectEntries(registry).flatMap((entry) => (entry.status === 'bucket' ? [entry.project] : []));
}

/** Fork (clowder v2): the GitHub Private Repo projects this version syncs, in registry order. */
export function listClowderGitHubProjects(registry: ClowderProjectsRegistry | null | undefined): GitHubProjectRecord[] {
  return listClowderProjectEntries(registry).flatMap((entry) => (entry.status === 'github_repo' ? [entry.project] : []));
}

/** Fork (clowder v2): the projects this version syncs (bucket, server, and GitHub repo), in registry order. */
export function listClowderSyncProjects(registry: ClowderProjectsRegistry | null | undefined): ClowderSyncProject[] {
  return listClowderProjectEntries(registry).flatMap((entry) =>
    (entry.status === 'bucket' || entry.status === 'server' || entry.status === 'github_repo' ? [entry.project] : []));
}

/** The entry with this local id, or null when there is none. */
export function findClowderProjectEntry(
  registry: ClowderProjectsRegistry | null | undefined,
  id: string,
): ClowderProjectEntry | null {
  const entries = listClowderProjectEntries(registry);
  return entries.find((entry) => rawEntryId(registry?.projects[entry.index]) === id) ?? null;
}

/**
 * Add a project at the end of the list. The entry is checked first (ids by
 * the pattern, `type: 'bucket'`, the file name of its uid, name, time); a
 * local id already in the list (in any entry) is refused. Adding a project
 * explicitly takes it off `left`. Unknown fields of the entry and of the
 * registry are kept. Throws instead of returning a registry with a bad entry.
 */
export function addClowderProject(
  registry: ClowderProjectsRegistry | null | undefined,
  project: ClowderProject,
): ClowderProjectsRegistry {
  const check = classifyEntry(project, 0);
  if (check.status !== 'bucket') {
    const reason = check.status === 'invalid' ? check.reason : 'invalidType';
    throw new TypeError(`Invalid Clowder project entry (${reason})`);
  }
  const base = registry ?? emptyClowderProjectsRegistry();
  if (hasClowderProjectEntry(base, project.id)) {
    throw new Error(`Clowder project id already in the registry: ${project.id}`);
  }
  const next: ClowderProjectsRegistry = { ...base, projects: [...base.projects, { ...project }] };
  if (base.left) {
    const left = base.left.filter((id) => id !== project.id);
    if (left.length) next.left = left;
    else delete next.left;
  }
  return next;
}

/**
 * Fork (clowder server, B4): add a server project at the end of the list
 * (as `addClowderProject`). Refused besides a used local id: the same server
 * project or the same space already here (two local projects would share
 * one space's items).
 */
export function addClowderServerProject(
  registry: ClowderProjectsRegistry | null | undefined,
  project: ClowderServerProject,
): ClowderProjectsRegistry {
  const check = classifyEntry(project, 0);
  if (check.status !== 'server') {
    const reason = check.status === 'invalid' ? check.reason : 'invalidType';
    throw new TypeError(`Invalid Clowder server project entry (${reason})`);
  }
  const base = registry ?? emptyClowderProjectsRegistry();
  if (hasClowderProjectEntry(base, project.id)) {
    throw new Error(`Clowder project id already in the registry: ${project.id}`);
  }
  for (const entry of listClowderSyncProjects(base)) {
    if (entry.type === 'server' && (entry as ClowderServerProject).server.serverId === project.server.serverId
      && (entry as ClowderServerProject).server.projectId === project.server.projectId) {
      throw new Error('This server project is already here');
    }
    if (entry.uid === project.uid) throw new Error('A project of this space is already here');
  }
  const next: ClowderProjectsRegistry = {
    ...base,
    projects: [...base.projects, { ...project, server: { ...project.server } }],
  };
  if (base.left) {
    const left = base.left.filter((id) => id !== project.id);
    if (left.length) next.left = left;
    else delete next.left;
  }
  return next;
}

/**
 * Fork (clowder server, B4): the registry with the role the server gave this
 * account in the server project `id`; null when nothing changes.
 */
export function withClowderServerProjectRole(
  registry: ClowderProjectsRegistry | null | undefined,
  id: string,
  role: unknown,
): ClowderProjectsRegistry | null {
  if (!registry || !isClowderServerProjectRole(role)) return null;
  const entry = findClowderProjectEntry(registry, id);
  if (!entry || entry.status !== 'server' || entry.project.server.role === role) return null;
  const projects = registry.projects.slice();
  projects[entry.index] = { ...entry.project, server: { ...entry.project.server, role } };
  return { ...registry, projects };
}

/**
 * MB-1: rebind server project entries left without an account in older builds
 * when this login's pins slot holds a pin for that project id.
 */
export function withReboundOrphanServerProjects(
  registry: ClowderProjectsRegistry | null | undefined,
  {
    serverId,
    knownServerIds,
    pinnedProjectIds,
  }: { serverId: string; knownServerIds: ReadonlySet<string>; pinnedProjectIds: ReadonlySet<string> },
): ClowderProjectsRegistry | null {
  if (!registry || !SERVER_ID_PATTERN.test(serverId) || pinnedProjectIds.size === 0) return null;
  let changed = false;
  const projects = registry.projects.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    const entry = raw as Partial<ClowderServerProject>;
    if (entry.type !== 'server' || !entry.server || typeof entry.server !== 'object') return raw;
    if (entry.server.serverId === serverId) return raw;
    if (knownServerIds.has(entry.server.serverId)) return raw;
    if (!pinnedProjectIds.has(entry.server.projectId)) return raw;
    changed = true;
    return { ...entry, server: { ...entry.server, serverId } };
  });
  return changed ? { ...registry, projects } : null;
}

export interface GitHubProjectRecordInput {
  id: ClowderProjectId;
  uid: ClowderProjectId;
  type?: 'github_repo';
  kind?: 'github_repo';
  name: string;
  createdAt: number;
  owner: string;
  repo: string;
  branch: string;
  githubLogin: string;
  role: GitHubRole;
  keyVersion: number;
  projectId?: string;
  isPersonal?: boolean;
  syncCategories?: ProjectSyncCategoriesInput;
  [unknown: string]: unknown;
}

/**
 * Fork (clowder v2): add a GitHub Private Repo project at the end of the list.
 * Refuses duplicate local id, duplicate space uid, or the same `owner/repo@branch`.
 */
export function addClowderGitHubProject(
  registry: ClowderProjectsRegistry | null | undefined,
  project: GitHubProjectRecordInput,
): ClowderProjectsRegistry {
  const { syncCategories, ...rest } = project;
  const normalizedInput: GitHubProjectRecord = {
    ...rest,
    type: 'github_repo',
    kind: 'github_repo',
    githubLogin: typeof project.githubLogin === 'string' ? normalizeGitHubLogin(project.githubLogin) : project.githubLogin,
    ...(syncCategories !== undefined
      ? { syncCategories: normalizeProjectSyncCategories(syncCategories, 'new') }
      : {}),
  };
  const check = classifyEntry(normalizedInput, 0);
  if (check.status !== 'github_repo') {
    const reason = check.status === 'invalid' ? check.reason : 'invalidType';
    throw new TypeError(`Invalid Clowder GitHub project entry (${reason})`);
  }
  const base = registry ?? emptyClowderProjectsRegistry();
  if (hasClowderProjectEntry(base, normalizedInput.id)) {
    throw new Error(`Clowder project id already in the registry: ${normalizedInput.id}`);
  }
  const targetOwner = normalizedInput.owner.toLowerCase();
  const targetRepo = normalizedInput.repo.toLowerCase();
  for (const entry of listClowderSyncProjects(base)) {
    if (
      entry.type === 'github_repo'
      && (entry as GitHubProjectRecord).owner.toLowerCase() === targetOwner
      && (entry as GitHubProjectRecord).repo.toLowerCase() === targetRepo
      && (entry as GitHubProjectRecord).branch === normalizedInput.branch
    ) {
      throw new Error('This GitHub repository project is already here');
    }
    if (entry.uid === normalizedInput.uid) throw new Error('A project of this space is already here');
  }
  const next: ClowderProjectsRegistry = {
    ...base,
    projects: [...base.projects, normalizedInput],
  };
  if (base.left) {
    const left = base.left.filter((id) => id !== normalizedInput.id);
    if (left.length) next.left = left;
    else delete next.left;
  }
  return next;
}

/** Fork (clowder v2): update the role of a GitHub project in the registry; null when unchanged. */
export function withClowderGitHubProjectRole(
  registry: ClowderProjectsRegistry | null | undefined,
  id: string,
  role: unknown,
): ClowderProjectsRegistry | null {
  if (!registry || !isGitHubRole(role)) return null;
  const entry = findClowderProjectEntry(registry, id);
  if (!entry || entry.status !== 'github_repo' || entry.project.role === role) return null;
  const projects = registry.projects.slice();
  projects[entry.index] = { ...(registry.projects[entry.index] as Record<string, unknown>), role };
  return { ...registry, projects };
}

/** Fork (clowder v2): advance a GitHub project's keyVersion monotonically; refuses downgrades. */
export function withClowderGitHubProjectKeyVersion(
  registry: ClowderProjectsRegistry | null | undefined,
  id: string,
  keyVersion: unknown,
): ClowderProjectsRegistry | null {
  if (!registry || typeof keyVersion !== 'number' || !Number.isSafeInteger(keyVersion) || keyVersion < 1) return null;
  const entry = findClowderProjectEntry(registry, id);
  if (!entry || entry.status !== 'github_repo' || keyVersion <= entry.project.keyVersion) return null;
  const projects = registry.projects.slice();
  projects[entry.index] = { ...(registry.projects[entry.index] as Record<string, unknown>), keyVersion };
  return { ...registry, projects };
}

/** Fork (clowder v2): update user-selectable sync categories on any synced project; null when unchanged. */
export function withClowderProjectSyncCategories(
  registry: ClowderProjectsRegistry | null | undefined,
  id: string,
  categories: ProjectSyncCategoriesInput,
): ClowderProjectsRegistry | null {
  if (!registry || !isValidProjectSyncCategoriesRecord(categories)) return null;
  const entry = findClowderProjectEntry(registry, id);
  if (!entry || (entry.status !== 'bucket' && entry.status !== 'server' && entry.status !== 'github_repo')) {
    return null;
  }
  const fallback = entry.status === 'github_repo' ? 'new' : 'legacy';
  const current = normalizeProjectSyncCategories(entry.project.syncCategories, fallback);
  const nextCategories = normalizeProjectSyncCategories(categories, current);
  if (entry.project.syncCategories !== undefined && areProjectSyncCategoriesEqual(current, nextCategories)) {
    return null;
  }
  const projects = registry.projects.slice();
  projects[entry.index] = {
    ...(registry.projects[entry.index] as Record<string, unknown>),
    syncCategories: nextCategories,
  };
  return { ...registry, projects };
}

/**
 * Leave a project (3.17): every entry with this local id goes and the id is
 * recorded in `left`, so M0 does not bring Freedom back. Only the registry
 * changes here; the device-local data of the project is not touched.
 */
export function markClowderProjectLeft(
  registry: ClowderProjectsRegistry | null | undefined,
  id: string,
): ClowderProjectsRegistry {
  if (!isClowderProjectId(id)) {
    throw new TypeError(`Invalid Clowder project id: ${JSON.stringify(id)}`);
  }
  const base = registry ?? emptyClowderProjectsRegistry();
  const left = base.left ?? [];
  return {
    ...base,
    projects: base.projects.filter((entry) => rawEntryId(entry) !== id),
    left: left.includes(id) ? [...left] : [...left, id],
  };
}

/** A project name as the registry takes it from a project file (4.1): 1–100 characters, no control characters. */
export const isUsableClowderProjectName = (name: string): boolean =>
  name.length >= 1 && name.length <= 100 && ![...name].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });

/**
 * The registry with the name of the bucket (fork B4: or server) project
 * `id` set to `name` (a pull takes it from `clowderMeta.projectName`, 4.1). Unknown fields of
 * the entry and of the registry are kept. Null when nothing changes: no
 * usable bucket entry with this id, an unusable name, or the same name.
 */
export function withClowderProjectName(
  registry: ClowderProjectsRegistry | null | undefined,
  id: string,
  name: unknown,
): ClowderProjectsRegistry | null {
  if (!registry || typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (!isUsableClowderProjectName(trimmed)) return null;
  const entry = findClowderProjectEntry(registry, id);
  if (!entry || (entry.status !== 'bucket' && entry.status !== 'server' && entry.status !== 'github_repo') || entry.project.name === trimmed) return null;
  const projects = registry.projects.slice();
  projects[entry.index] = { ...(registry.projects[entry.index] as Record<string, unknown>), name: trimmed };
  return { ...registry, projects };
}

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** `p` + 15 random base32 characters (75 random bits, 4.1). */
export function generateClowderProjectId(
  randomBytes: (length: number) => Uint8Array = (length) => globalThis.crypto.getRandomValues(new Uint8Array(length)),
): ClowderProjectId {
  const bytes = randomBytes(15);
  if (!(bytes instanceof Uint8Array) || bytes.length < 15) {
    throw new RangeError('generateClowderProjectId needs 15 random bytes');
  }
  let id = 'p';
  // 256 is a multiple of 32: the low five bits of a uniform byte are uniform.
  for (let i = 0; i < 15; i += 1) id += BASE32_ALPHABET[bytes[i] & 31];
  return id as ClowderProjectId;
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/** The storage the registry is read from and written to (`localStorageAdapter`). */
export interface ClowderProjectsStoragePort {
  readString(key: string): string | null;
  /** False when the value could not be stored (quota). */
  writeString(key: string, value: string): boolean;
}

export function readClowderProjectsRegistry(storage: ClowderProjectsStoragePort): ClowderProjectsRegistryRead {
  return parseClowderProjectsRegistry(storage.readString(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY));
}

/**
 * Store the registry. Refuses (throws) a value this version would itself
 * read as unreadable; false when storage refused the write.
 */
export function writeClowderProjectsRegistry(
  storage: ClowderProjectsStoragePort,
  registry: ClowderProjectsRegistry,
): boolean {
  const serialized = JSON.stringify(registry);
  if (parseClowderProjectsRegistry(serialized).status !== 'ok') {
    throw new TypeError('Refusing to store a malformed Clowder projects registry');
  }
  return storage.writeString(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, serialized);
}

// ---------------------------------------------------------------------------
// M0: Freedom joins the registry (6.1)
// ---------------------------------------------------------------------------

/** What M0 needs to know about the 1.0.0 team channel on this device. */
export interface FreedomSetupProbe {
  /**
   * Freedom is set up: a group is chosen, or the team sync manager has a
   * provider connection or a master key.
   */
  configured: boolean;
  /** The chosen team group, if any (the name of the new entry). */
  groupPath: string | null;
}

export type ClowderProjectsM0Outcome =
  /** Freedom was added to the registry (created if needed). */
  | 'addedFreedom'
  /** No registry and Freedom not set up: an empty registry was written. */
  | 'createdEmpty'
  /** Nothing to do; nothing written. */
  | 'unchanged'
  /** The stored registry is not readable by this version; left untouched. */
  | 'registryUnreadable'
  /** Storage refused the write; the next start tries again. */
  | 'writeFailed';

export interface ClowderProjectsM0Plan {
  outcome: Exclude<ClowderProjectsM0Outcome, 'writeFailed'>;
  /** The registry to store, or null when nothing is written. */
  next: ClowderProjectsRegistry | null;
}

/** The registry entry M0 writes for Freedom. */
export function freedomRegistryEntry(groupPath: string | null, now: number): ClowderProject {
  return {
    id: FREEDOM_PROJECT_ID,
    uid: FREEDOM_PROJECT_ID,
    type: 'bucket',
    name: groupPath || FREEDOM_DEFAULT_PROJECT_NAME,
    fileName: FREEDOM_PROJECT_FILE_NAME,
    createdAt: now,
  };
}

/**
 * M0 at start, without a password. Freedom is added when it is set up, the
 * registry has no `team` entry (in any state) and `team` is not in `left`.
 * Without a registry and without Freedom an empty registry is written; a
 * later start adds Freedom once it is set up. Vault data is never touched.
 */
export function planClowderProjectsM0(
  read: ClowderProjectsRegistryRead,
  freedom: FreedomSetupProbe,
  now: number,
): ClowderProjectsM0Plan {
  if (read.status === 'unreadable') return { outcome: 'registryUnreadable', next: null };
  const registry = read.status === 'ok' ? read.registry : null;
  if (
    freedom.configured
    && !hasClowderProjectEntry(registry, FREEDOM_PROJECT_ID)
    && !isClowderProjectLeft(registry, FREEDOM_PROJECT_ID)
  ) {
    return {
      outcome: 'addedFreedom',
      next: addClowderProject(registry, freedomRegistryEntry(freedom.groupPath, now)),
    };
  }
  if (!registry) return { outcome: 'createdEmpty', next: emptyClowderProjectsRegistry() };
  return { outcome: 'unchanged', next: null };
}

// ---------------------------------------------------------------------------
// clowderMeta: the metadata inside a project file (4.5, 3.21; A3a)
// ---------------------------------------------------------------------------

/** The top-level field of a project file that carries the metadata (inside the encrypted content). */
export const CLOWDER_META_FIELD = 'clowderMeta' as const;

/** The file format this version writes and reads; a file without `clowderMeta` was written by 1.0.0. */
export const CLOWDER_META_FORMAT = 2 as const;

/** `changes`: the last 200 (8). */
export const CLOWDER_META_CHANGES_LIMIT = 200;
/** `removed`: at most 1000 (4.5). */
export const CLOWDER_META_REMOVED_LIMIT = 1000;
/** Members kept in a file or a cache (devices; far more than any team has). */
export const CLOWDER_META_MEMBERS_LIMIT = 1000;
/** Author records kept in the device cache (items that left the file included). */
export const CLOWDER_META_CACHE_AUTHORS_LIMIT = 2000;

/** The kinds a `removed` record names (R4: keys, identities, proxy profiles). */
export type ClowderMetaRemovedKind = 'keys' | 'identities' | 'proxyProfiles';
export const CLOWDER_META_REMOVED_KINDS: readonly ClowderMetaRemovedKind[] = Object.freeze([
  'keys', 'identities', 'proxyProfiles',
]);

export interface ClowderMetaMember {
  name: string;
  deviceLabel?: string;
  seenAt: number;
  [unknown: string]: unknown;
}

export interface ClowderMetaAuthor {
  addedBy?: string;
  addedAt?: number;
  changedBy?: string;
  changedAt?: number;
  /** The item hash the record belongs to (projectItemHash). */
  hash: string;
  [unknown: string]: unknown;
}

export interface ClowderMetaChange {
  at: number;
  by: string;
  kind: string;
  id: string;
  label: string;
  action: 'added' | 'changed' | 'removed';
  [unknown: string]: unknown;
}

export interface ClowderMetaRemoved {
  kind: ClowderMetaRemovedKind;
  id: string;
  at: number;
  by: string;
  hash: string;
  [unknown: string]: unknown;
}

/** `clowderMeta` (4.5). Unknown keys are carried as they are (stage B: `movedTo`). */
export interface ClowderProjectMeta {
  format: typeof CLOWDER_META_FORMAT;
  /** The project's uid; may be absent only in a Freedom file (then it is `team`). */
  projectId: string;
  projectName?: string;
  /** deviceId → member. */
  members: Record<string, ClowderMetaMember>;
  /** `"<kind>:<id>"` (`"groupConfigs:<path>"`) → who added and changed the item. */
  authors: Record<string, ClowderMetaAuthor>;
  changes: ClowderMetaChange[];
  removed: ClowderMetaRemoved[];
  [future: string]: unknown;
}

const CLOWDER_META_KNOWN_KEYS = new Set(['format', 'projectId', 'projectName', 'members', 'authors', 'changes', 'removed']);
const CLOWDER_META_CHANGE_ACTIONS = new Set(['added', 'changed', 'removed']);

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
/** A key a file may name (a file is written by any member: never one that would set a prototype). */
const isSafeMetaKey = (key: string): boolean => key.length > 0 && key !== '__proto__';
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** The key of an item in `authors` (and of a `removed` record): `"<kind>:<id>"`. */
export const clowderMetaItemKey = (kind: string, id: string): string => `${kind}:${id}`;

function normalizeMembers(value: unknown): Record<string, ClowderMetaMember> {
  const out: Record<string, ClowderMetaMember> = {};
  if (!isRecord(value)) return out;
  for (const [deviceId, member] of Object.entries(value)) {
    if (!isSafeMetaKey(deviceId) || !isRecord(member) || typeof member.name !== 'string' || !isFiniteNumber(member.seenAt)) continue;
    const next: ClowderMetaMember = { ...member, name: member.name, seenAt: member.seenAt };
    if (member.deviceLabel !== undefined && typeof member.deviceLabel !== 'string') delete next.deviceLabel;
    out[deviceId] = next;
  }
  return out;
}

function normalizeAuthors(value: unknown): Record<string, ClowderMetaAuthor> {
  const out: Record<string, ClowderMetaAuthor> = {};
  if (!isRecord(value)) return out;
  for (const [key, author] of Object.entries(value)) {
    if (!isSafeMetaKey(key) || !isRecord(author) || !isNonEmptyString(author.hash)) continue;
    out[key] = { ...author, hash: author.hash };
  }
  return out;
}

const isChange = (value: unknown): value is ClowderMetaChange =>
  isRecord(value) && isFiniteNumber(value.at) && typeof value.by === 'string' && typeof value.kind === 'string'
  && typeof value.id === 'string' && typeof value.label === 'string'
  && typeof value.action === 'string' && CLOWDER_META_CHANGE_ACTIONS.has(value.action);

const isRemoved = (value: unknown): value is ClowderMetaRemoved =>
  isRecord(value) && typeof value.kind === 'string'
  && (CLOWDER_META_REMOVED_KINDS as readonly string[]).includes(value.kind)
  && isNonEmptyString(value.id) && isFiniteNumber(value.at) && typeof value.by === 'string'
  && isNonEmptyString(value.hash);

/** The raw `clowderMeta` of a payload (anything; undefined when absent). */
export function readClowderMetaField(payload: unknown): unknown {
  return isRecord(payload) ? payload[CLOWDER_META_FIELD] : undefined;
}

/** The payload without `clowderMeta` (the same object when it has none). */
export function withoutClowderMeta<T>(payload: T): T {
  if (!isRecord(payload) || !Object.prototype.hasOwnProperty.call(payload, CLOWDER_META_FIELD)) return payload;
  const { [CLOWDER_META_FIELD]: _meta, ...rest } = payload as Record<string, unknown>;
  return rest as T;
}

/**
 * What a project file's `clowderMeta` says about this project (3.21, 5.2).
 * - `none`: no `clowderMeta` (written by Clowder 1.0.0, or not an object —
 *   such a value is no metadata and is dropped by the next upload);
 * - `newerFormat`: `format` is not one this version reads (above 2, or not
 *   a positive integer — fail closed): «Нужна новая версия Clowder»;
 * - `otherProject`: `projectId` is not this project's uid (absent counts as
 *   `team`, so only a Freedom-like file may omit it): «Файл другого проекта»;
 * - `ok`: the metadata, its parts normalized (malformed records dropped,
 *   unknown keys kept).
 */
export type ClowderMetaFileCheck =
  | { status: 'none' }
  | { status: 'ok'; meta: ClowderProjectMeta }
  | { status: 'newerFormat'; format: unknown }
  | { status: 'otherProject'; projectId: unknown };

export function checkClowderMetaFile(payload: unknown, uid: string): ClowderMetaFileCheck {
  const raw = readClowderMetaField(payload);
  if (!isRecord(raw)) return { status: 'none' };
  const { format } = raw;
  if (typeof format !== 'number' || !Number.isInteger(format) || format < 1 || format > CLOWDER_META_FORMAT) {
    return { status: 'newerFormat', format };
  }
  const projectId = raw.projectId === undefined ? FREEDOM_PROJECT_ID : raw.projectId;
  if (projectId !== uid) return { status: 'otherProject', projectId: raw.projectId };
  const meta: ClowderProjectMeta = {
    ...raw,
    format: CLOWDER_META_FORMAT,
    projectId: uid,
    members: normalizeMembers(raw.members),
    authors: normalizeAuthors(raw.authors),
    changes: Array.isArray(raw.changes) ? raw.changes.filter(isChange) : [],
    removed: Array.isArray(raw.removed) ? raw.removed.filter(isRemoved) : [],
  };
  if (typeof raw.projectName === 'string') meta.projectName = raw.projectName;
  else delete meta.projectName;
  return { status: 'ok', meta };
}

/** The metadata of a file for this project, or null (none, or refused by `checkClowderMetaFile`). */
export function readClowderMetaFor(payload: unknown, uid: string): ClowderProjectMeta | null {
  const check = checkClowderMetaFile(payload, uid);
  return check.status === 'ok' ? check.meta : null;
}

/** Thrown when a project file's `clowderMeta` must not be merged here (3.21). */
export class ProjectFileMetaError extends Error {
  readonly reason: 'newerFormat' | 'otherProject';

  constructor(reason: 'newerFormat' | 'otherProject') {
    super(reason === 'newerFormat'
      ? 'The project file needs a newer version of Clowder'
      : 'The project file belongs to another project');
    this.name = 'ProjectFileMetaError';
    this.reason = reason;
  }
}

export const isProjectFileMetaError = (error: unknown): error is ProjectFileMetaError =>
  Boolean(error) && typeof error === 'object' && (error as { name?: unknown }).name === 'ProjectFileMetaError';

/** The items of a payload as the metadata sees them: presence and the current hash (computed on demand). */
export interface ClowderMetaItems {
  has(key: string): boolean;
  /** The current item hash, or null when the item is not in the payload. */
  hash(key: string): string | null;
}

const authorTime = (author: ClowderMetaAuthor): number => {
  const changed = isFiniteNumber(author.changedAt) ? author.changedAt : 0;
  const added = isFiniteNumber(author.addedAt) ? author.addedAt : 0;
  return Math.max(changed, added);
};

const sortedDeep = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortedDeep);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) out[key] = sortedDeep(value[key]);
  return out;
};

/**
 * Fork (clowder projects, 1.2 A6, WHO-1): a stable text of a record (object
 * keys sorted) — the tie-break of the merge, so the same versions in any
 * order give the same metadata.
 */
const stableText = (value: unknown): string => JSON.stringify(sortedDeep(value)) ?? '';

/** `a` wins over `b`: a larger `time`, on a tie the larger stable text (never the input order). */
const wins = (a: unknown, aTime: number, b: unknown, bTime: number): boolean =>
  aTime > bTime || (aTime === bTime && stableText(a) > stableText(b));

/** The newest of the records (ties: by their stable text, never by the order of the list). */
const newestAuthor = (records: readonly ClowderMetaAuthor[]): ClowderMetaAuthor | null =>
  records.reduce<ClowderMetaAuthor | null>(
    (best, record) => (!best || wins(record, authorTime(record), best, authorTime(best)) ? record : best),
    null,
  );

function mergeMembers(sources: ReadonlyArray<Record<string, ClowderMetaMember>>): Record<string, ClowderMetaMember> {
  const byDevice = new Map<string, ClowderMetaMember>();
  for (const members of sources) {
    for (const [deviceId, member] of Object.entries(members)) {
      const current = byDevice.get(deviceId);
      if (!current || wins(member, member.seenAt, current, current.seenAt)) byDevice.set(deviceId, member);
    }
  }
  // A6 (WHO-1): devices in one order, whatever order the versions came in.
  const entries = [...byDevice.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (entries.length <= CLOWDER_META_MEMBERS_LIMIT) return Object.fromEntries(entries);
  const kept = new Set(entries
    .slice()
    .sort((a, b) => b[1].seenAt - a[1].seenAt || (a[0] < b[0] ? -1 : 1))
    .slice(0, CLOWDER_META_MEMBERS_LIMIT)
    .map(([deviceId]) => deviceId));
  return Object.fromEntries(entries.filter(([deviceId]) => kept.has(deviceId)));
}

function mergeRemoved(
  sources: ReadonlyArray<readonly ClowderMetaRemoved[]>,
  present: (key: string) => boolean,
): ClowderMetaRemoved[] {
  const byKey = new Map<string, ClowderMetaRemoved>();
  for (const records of sources) {
    for (const record of records) {
      const key = clowderMetaItemKey(record.kind, record.id);
      if (present(key)) continue; // the item is in the file again (4.5)
      const current = byKey.get(key);
      if (!current || wins(record, record.at, current, current.at)) byKey.set(key, record);
    }
  }
  return [...byKey.entries()]
    .sort((a, b) => a[1].at - b[1].at || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, record]) => record)
    .slice(-CLOWDER_META_REMOVED_LIMIT);
}

const changeKey = (change: ClowderMetaChange): string =>
  JSON.stringify([change.at, change.by, change.kind, change.id, change.action]);

/**
 * `changes` of several versions: without repeats (the same time, member,
 * item and action), oldest first, the last 200. A6 (WHO-1): a repeat keeps
 * the record with the larger stable text and equal times sort by the key,
 * so the order of the versions never matters.
 */
export function mergeClowderMetaChanges(sources: ReadonlyArray<readonly ClowderMetaChange[]>): ClowderMetaChange[] {
  const byKey = new Map<string, ClowderMetaChange>();
  for (const changes of sources) {
    for (const change of changes) {
      const key = changeKey(change);
      const current = byKey.get(key);
      if (!current || stableText(change) > stableText(current)) byKey.set(key, change);
    }
  }
  return [...byKey.entries()]
    .sort((a, b) => a[1].at - b[1].at || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, change]) => change)
    .slice(-CLOWDER_META_CHANGES_LIMIT);
}

const mergeChanges = mergeClowderMetaChanges;

/** This device as a member of the project (section 8): the name it entered, a device label only when entered. */
export interface ClowderMetaSelf {
  deviceId: string;
  /** «Ваше имя в проекте»; empty: the one the file has for this device stays (unless `nameCleared`). */
  name: string;
  /**
   * Fork (clowder projects, 1.2 A6, WHO-4): the name was cleared here (an
   * empty name is stored on this device) — an empty `name` then empties the
   * file's name for this device instead of keeping it. Absent: nothing was
   * ever stored here (joined again): the file's name stays.
   */
  nameCleared?: boolean;
  /** «Подпись этого устройства», only when entered (never the computer name, 3.18). */
  deviceLabel?: string | null;
  now: number;
}

export interface ClowderMetaMergeInput {
  /** The project's uid (`projectId` of the result). */
  uid: string;
  /** The project's name here (the registry); absent: the newest file's. */
  projectName?: string | null;
  /** This device, written as a member (`seenAt` = now). */
  self?: ClowderMetaSelf | null;
  /**
   * The metadata of the project files this upload carries forward — the file
   * the round inspected, then every newer file the manager merged in — oldest
   * first. Each one already checked for this project (`readClowderMetaFor`).
   */
  files: ReadonlyArray<ClowderProjectMeta | null | undefined>;
  /**
   * The device cache (`meta_cache_v1`). After an upload by Clowder 1.0.0 the
   * file has no metadata; from the cache come back the members, the author
   * records whose hash still matches the content, and the `removed` records
   * for ids the file does not hold (4.5).
   */
  cache?: ClowderProjectMeta | null;
  /** The items of the outgoing payload. */
  items: ClowderMetaItems;
}

/**
 * The metadata an upload carries (4.5, section 8):
 * - members: the union, per device the record with the largest `seenAt`;
 *   then this device;
 * - authors: per item of the payload the record whose hash matches the
 *   content (of the files, or the cache), else the newest record of the
 *   files; items not in the payload have none;
 * - changes: the union of the files' (and, A6, the cache's: what an upload
 *   by Clowder 1.0.0 dropped comes back) without repeats, the last 200;
 * - removed: the files' and the cache's, per id the newest, none for an id
 *   the payload holds again, at most 1000;
 * - unknown keys: from the files that have them (a newer file wins).
 * Pure: the same input gives the same result; members, authors, changes and
 * removed do not depend on the order of the files (A6, WHO-1: ties are
 * broken by content, never by position).
 */
export function mergeClowderMeta(input: ClowderMetaMergeInput): ClowderProjectMeta {
  const files = input.files.filter((meta): meta is ClowderProjectMeta => Boolean(meta));
  const cache = input.cache ?? null;
  const out: ClowderProjectMeta = {
    format: CLOWDER_META_FORMAT,
    projectId: input.uid,
    members: {},
    authors: {},
    changes: [],
    removed: [],
  };
  for (const meta of files) {
    for (const [key, value] of Object.entries(meta)) {
      if (!CLOWDER_META_KNOWN_KEYS.has(key) && isSafeMetaKey(key)) out[key] = value;
    }
  }
  const projectName = isNonEmptyString(input.projectName)
    ? input.projectName
    : [...files].reverse().find((meta) => isNonEmptyString(meta.projectName))?.projectName;
  if (projectName) out.projectName = projectName;

  const members = mergeMembers([...(cache ? [cache.members] : []), ...files.map((meta) => meta.members)]);
  if (input.self && input.self.deviceId) {
    const existing = members[input.self.deviceId];
    const self: ClowderMetaMember = {
      ...(existing ?? {}),
      name: input.self.name || (input.self.nameCleared ? '' : existing?.name) || '',
      seenAt: input.self.now,
    };
    if (isNonEmptyString(input.self.deviceLabel)) self.deviceLabel = input.self.deviceLabel;
    else delete self.deviceLabel;
    members[input.self.deviceId] = self;
  }
  out.members = members;

  const authorKeys = new Set<string>();
  for (const meta of files) for (const key of Object.keys(meta.authors)) authorKeys.add(key);
  if (cache) for (const key of Object.keys(cache.authors)) authorKeys.add(key);
  for (const key of [...authorKeys].sort()) {
    if (!input.items.has(key)) continue;
    const hash = input.items.hash(key);
    const fromFiles = files.flatMap((meta) => (meta.authors[key] ? [meta.authors[key]] : []));
    const cached = cache?.authors[key];
    const matching = [...fromFiles, ...(cached ? [cached] : [])].filter((record) => record.hash === hash);
    const chosen = newestAuthor(matching) ?? newestAuthor(fromFiles);
    if (chosen) out.authors[key] = chosen;
  }

  // Fork (clowder projects, 1.2 A6, WHO-3): the cache's changes come back too.
  out.changes = mergeChanges([...(cache ? [cache.changes] : []), ...files.map((meta) => meta.changes)]);
  out.removed = mergeRemoved([...(cache ? [cache.removed] : []), ...files.map((meta) => meta.removed)], (key) => input.items.has(key));
  return out;
}

/**
 * A3b (3.13 п. 3): the metadata of an upload with the removals this device
 * made in the project and the upload carries (its journal): a `removed`
 * record each, `by` this device — per item the newest record, none for an
 * item the upload holds again, at most 1000. The metadata itself when
 * nothing is added.
 */
export function withClowderMetaRemovals(
  meta: ClowderProjectMeta,
  records: ReadonlyArray<Pick<ClowderMetaRemoved, 'kind' | 'id' | 'at' | 'hash'>> | null | undefined,
  by: string,
  present: (key: string) => boolean,
): ClowderProjectMeta {
  const own = (records ?? [])
    .map((record) => ({ kind: record.kind, id: record.id, at: record.at, by, hash: record.hash }))
    .filter(isRemoved);
  if (own.length === 0) return meta;
  const removed = mergeRemoved([meta.removed, own], present);
  return JSON.stringify(removed) === JSON.stringify(meta.removed) ? meta : { ...meta, removed };
}

/**
 * The device cache after a project file was read or uploaded (4.5):
 * members merged (largest `seenAt`), author records of the file over the
 * cached ones (kept also for items the file lacks — a 1.0.0 upload drops
 * keys no host uses), `removed` merged without ids the file holds.
 * Fork (clowder projects, 1.2 A6): `changes` merged too (the last 200) —
 * «Последние изменения» reads them here, and an upload after one by
 * Clowder 1.0.0 brings them back (WHO-3).
 */
export function mergeClowderMetaCache(
  cache: ClowderProjectMeta | null,
  meta: ClowderProjectMeta,
  present: (key: string) => boolean,
): ClowderProjectMeta {
  const authors: Record<string, ClowderMetaAuthor> = { ...(cache?.authors ?? {}), ...meta.authors };
  const authorEntries = Object.entries(authors);
  return {
    format: CLOWDER_META_FORMAT,
    projectId: meta.projectId,
    ...(meta.projectName ? { projectName: meta.projectName } : {}),
    members: mergeMembers([...(cache ? [cache.members] : []), meta.members]),
    authors: authorEntries.length <= CLOWDER_META_CACHE_AUTHORS_LIMIT
      ? authors
      : Object.fromEntries(authorEntries
        .sort((a, b) => authorTime(b[1]) - authorTime(a[1]))
        .slice(0, CLOWDER_META_CACHE_AUTHORS_LIMIT)),
    changes: mergeChanges([...(cache ? [cache.changes] : []), meta.changes]),
    removed: mergeRemoved([...(cache ? [cache.removed] : []), meta.removed], present),
  };
}

// ---------------------------------------------------------------------------
// 3.24: the cloud of a project does not open the personal file
// ---------------------------------------------------------------------------

/** A cloud as `checkProjectCloudIsolation` compares it (what a provider connection stores, no secrets needed). */
export type ClowderCloudTarget =
  | {
      provider: 's3';
      endpoint?: string;
      bucket?: string;
      prefix?: string;
      accessKeyId?: string;
      /** The remote file name (personal: `netcatty-vault.json`). */
      fileName: string;
    }
  | {
      provider: 'webdav';
      endpoint?: string;
      username?: string;
      fileName: string;
    }
  /** Any other provider (Gist, Drive, OneDrive, a plugin): nothing to compare. */
  | { provider: 'other'; fileName: string };

export type ClowderCloudIsolationRefusal =
  /** S3: the same endpoint and bucket, prefixes overlap (an empty prefix overlaps everything). */
  | 's3OverlappingPrefix'
  /** S3: the same access key as personal sync (any bucket). */
  | 's3SameAccessKey'
  /** WebDAV: the same host (with port) and login as personal WebDAV. */
  | 'webdavSameLogin'
  /** The same cloud as another project here: endpoint, bucket, prefix and file name. */
  | 'sameCloudAsProject';

export type ClowderCloudIsolationWarning =
  /** S3: the personal bucket with a prefix that does not overlap. */
  | 's3SameBucket'
  /** S3: the bucket of another project here. */
  | 's3SameBucketAsProject';

export interface ClowderCloudIsolationResult {
  refusals: ClowderCloudIsolationRefusal[];
  warnings: ClowderCloudIsolationWarning[];
}

/** An endpoint as compared: scheme, host and port lowercased, no trailing slash, `https://` when none. */
export function normalizeCloudEndpoint(endpoint: unknown): string {
  const raw = typeof endpoint === 'string' ? endpoint.trim() : '';
  if (!raw) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const url = new URL(withScheme);
    const defaultPort = url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '';
    const port = url.port && url.port !== defaultPort ? `:${url.port}` : '';
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.hostname.toLowerCase()}${port}${path}`;
  } catch {
    return withScheme.toLowerCase().replace(/\/+$/, '');
  }
}

/** The host with its port (WebDAV, 3.24), lowercased; '' when none. */
function endpointHostWithPort(endpoint: unknown): string {
  const normalized = normalizeCloudEndpoint(endpoint);
  if (!normalized) return '';
  try {
    const url = new URL(normalized);
    const port = url.port || (url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '');
    return `${url.hostname.toLowerCase()}:${port}`;
  } catch {
    return normalized;
  }
}

const normalizePrefix = (prefix: unknown): string =>
  (typeof prefix === 'string' ? prefix.trim().replace(/^\/+/, '') : '');

/** Two S3 prefixes overlap when one starts the other (an empty one overlaps every prefix). */
export const cloudPrefixesOverlap = (a: unknown, b: unknown): boolean => {
  const left = normalizePrefix(a);
  const right = normalizePrefix(b);
  return left.startsWith(right) || right.startsWith(left);
};

const sameS3Bucket = (a: ClowderCloudTarget, b: ClowderCloudTarget): boolean =>
  a.provider === 's3' && b.provider === 's3'
  && normalizeCloudEndpoint(a.endpoint) === normalizeCloudEndpoint(b.endpoint)
  && (a.bucket ?? '').trim().toLowerCase() === (b.bucket ?? '').trim().toLowerCase()
  && Boolean((a.bucket ?? '').trim());

const sameCloud = (a: ClowderCloudTarget, b: ClowderCloudTarget): boolean => {
  if (a.provider !== b.provider || a.fileName !== b.fileName) return false;
  if (a.provider === 's3' && b.provider === 's3') {
    return sameS3Bucket(a, b) && normalizePrefix(a.prefix) === normalizePrefix(b.prefix);
  }
  if (a.provider === 'webdav' && b.provider === 'webdav') {
    return Boolean(normalizeCloudEndpoint(a.endpoint)) && normalizeCloudEndpoint(a.endpoint) === normalizeCloudEndpoint(b.endpoint);
  }
  return false;
};

/**
 * 3.24 `checkProjectCloudIsolation(project cloud, personal cloud, other
 * projects)`: what the project's cloud key could reach of the personal file
 * or of another project's file, from the connection settings alone. The
 * probe of 3.24 (a list request on the personal bucket with the project's
 * key) is a separate step of the main process (A4). Freedom shows a refusal
 * only as a banner (its cloud was set up in 1.0.0).
 */
export function checkProjectCloudIsolation(
  project: ClowderCloudTarget,
  personal: ClowderCloudTarget | null,
  others: readonly ClowderCloudTarget[] = [],
): ClowderCloudIsolationResult {
  const refusals = new Set<ClowderCloudIsolationRefusal>();
  const warnings = new Set<ClowderCloudIsolationWarning>();
  if (personal && project.provider === 's3' && personal.provider === 's3') {
    if (sameS3Bucket(project, personal)) {
      if (cloudPrefixesOverlap(project.prefix, personal.prefix)) refusals.add('s3OverlappingPrefix');
      else warnings.add('s3SameBucket');
    }
    const key = (project.accessKeyId ?? '').trim();
    if (key && key === (personal.accessKeyId ?? '').trim()) refusals.add('s3SameAccessKey');
  }
  if (personal && project.provider === 'webdav' && personal.provider === 'webdav') {
    const host = endpointHostWithPort(project.endpoint);
    if (host && host === endpointHostWithPort(personal.endpoint)
      && (project.username ?? '').trim() === (personal.username ?? '').trim()) {
      refusals.add('webdavSameLogin');
    }
  }
  for (const other of others) {
    if (sameCloud(project, other)) refusals.add('sameCloudAsProject');
    else if (sameS3Bucket(project, other)) warnings.add('s3SameBucketAsProject');
  }
  return { refusals: [...refusals], warnings: [...warnings] };
}

// ---------------------------------------------------------------------------
// 6.4: did an older version run between two starts of this one?
// ---------------------------------------------------------------------------

/** Device-wide, never synced (4.2): what this version saw when it last ran. */
export const CLOWDER_LAST_RUN_STORAGE_KEY = 'clowder_last_run_v1';

/**
 * `clowder_last_run_v1` (6.4). Written at every start (after the
 * version-change backup) and after every Freedom round, and each sign
 * follows this version's own write of it outside a round (the agreement
 * record, Freedom's anchors); compared only at the start of the main
 * window, before the version-change backup.
 * - `upstreamVersionStamp`: `netcatty_local_vault_backup_last_app_version_v1`
 *   as it was (Clowder 1.0.0 writes its version there when it backs up);
 * - `teamAgreementHash`: SHA-256 of the stored Freedom agreement record
 *   (`netcatty_team_sync_agreement_v1`; 1.0.0 rewrites it in its rounds);
 * - `teamBaseStamp`: SHA-256 of what Freedom's manager remembers about the
 *   team file it last synced (the remote anchor of each provider:
 *   signature, version, time). The design names the `syncedAt` of the team
 *   base; the base is encrypted with the team key and cannot be read at
 *   start before an unlock, while the anchor is saved together with every
 *   base (an upload, a recorded download) and changes exactly when 1.0.0
 *   synced Freedom.
 */
export interface ClowderLastRun {
  v: 1;
  version: string;
  upstreamVersionStamp: string | null;
  teamAgreementHash: string;
  teamBaseStamp: string;
  at: number;
  /**
   * The signs the start check found while it could not handle them yet
   * (the void of every agreement failed). Any window handles them before
   * its next round; until then nothing rewrites the mark.
   */
  olderRunPending?: ClowderOlderRunSign[];
  [unknown: string]: unknown;
}

export type ClowderLastRunSigns = Pick<ClowderLastRun, 'upstreamVersionStamp' | 'teamAgreementHash' | 'teamBaseStamp'>;

/** Which sign of 6.4 tells that an older version ran. */
export type ClowderOlderRunSign = 'upstreamVersion' | 'teamAgreement' | 'teamBase';

export function parseClowderLastRun(raw: string | null): ClowderLastRun | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.v !== 1) return null;
  if (typeof value.teamAgreementHash !== 'string' || typeof value.teamBaseStamp !== 'string') return null;
  if (value.upstreamVersionStamp !== null && typeof value.upstreamVersionStamp !== 'string') return null;
  return value as ClowderLastRun;
}

/**
 * 6.4: an older version ran since this one last wrote its mark when any
 * sign differs. No mark (the first start of this version): nothing to
 * compare — never a rollback. A normal update (1.1.0 → 1.1.1) does not
 * trigger it: every value was written by this version.
 */
export function detectOlderVersionRun(stored: ClowderLastRun | null, current: ClowderLastRunSigns): ClowderOlderRunSign[] {
  if (!stored) return [];
  const signs: ClowderOlderRunSign[] = [];
  if ((stored.upstreamVersionStamp ?? null) !== (current.upstreamVersionStamp ?? null)) signs.push('upstreamVersion');
  if (stored.teamAgreementHash !== current.teamAgreementHash) signs.push('teamAgreement');
  if (stored.teamBaseStamp !== current.teamBaseStamp) signs.push('teamBase');
  return signs;
}

const OLDER_RUN_SIGNS: readonly ClowderOlderRunSign[] = Object.freeze(['upstreamVersion', 'teamAgreement', 'teamBase']);

/**
 * 6.4: the run of an older version the start check found and did not
 * handle yet (`olderRunPending`; empty: none). A value this version cannot
 * read is still pending (every sign): it is never taken as handled.
 */
export function clowderOlderRunPending(stored: ClowderLastRun | null): ClowderOlderRunSign[] {
  const raw: unknown = stored?.olderRunPending;
  if (raw === undefined || raw === null || raw === false) return [];
  if (!Array.isArray(raw)) return [...OLDER_RUN_SIGNS];
  if (raw.length === 0) return [];
  const signs = OLDER_RUN_SIGNS.filter((sign) => raw.includes(sign));
  return signs.length > 0 ? signs : [...OLDER_RUN_SIGNS];
}

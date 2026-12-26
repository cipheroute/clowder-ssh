/**
 * Project spaces (fork: Clowder projects, docs/clowder/projects-design.md).
 *
 * Pure policy of the project spaces: which space an item belongs to, how it
 * is copied between spaces, and how two versions of an item are compared.
 * Personal sync and the Freedom team pipeline in `teamSync.ts` do not use
 * this module yet; nothing here changes their behaviour.
 *
 * - A0: `projectItemHash`, the item hash of section 2 ("Хеш предмета").
 * - A2a (10.2): the pure functions of the spaces — the project slice and the
 *   project file view (3.19 P5-K), "listed for the round" (4.3), copy ids
 *   and explicit copies (3.5, 4.4), the personal split (3.7), the cross-space
 *   reference check (3.6), file credentials against this device (3.4,
 *   3.4a), the group checks (3.2), inherited scripts (3.12) and the device
 *   fields of project items (3.8, 3.12). Nothing calls them yet (A2b on).
 * - A2c: the list M1 of the Freedom migration takes from the file (6.1).
 * - A2d: switching and removing references of project items, the answers
 *   to `foreignCredentials` («Добавить в проект», «Снять ссылку»), 3.4a
 *   («Взять версию проекта, мой — личной копией»), the cross-space check of
 *   one edited item (editors, the AI agent), the space of a passphrase
 *   (3.8) and of key reuse (3.9).
 * - A3b: the removal in the project (R4, 3.13) — the journal entries, the
 *   active removal records of a project file, the marked duplicates in
 *   `syncMeta.deletions` for members on 1.0.0, the removal with its cascade
 *   (`removeProjectItems`) and the exclusion of every push path
 *   (`withoutRemovedItems`).
 *
 * Every function is pure: no storage, no clock, no randomness. Inputs are
 * never modified; a function that changes nothing returns its input object.
 */

import { isClowderProjectId, type ClowderMetaRemoved, type ClowderProjectId } from './clowderProjects';
import {
  findSyncPayloadEncryptedCredentialPaths,
  healPoisonedSecretsForMerge,
  stripSyncPayloadEncryptedCredentials,
} from './credentials';
import type {
  GroupConfig,
  Host,
  Identity,
  ProxyProfile,
  Snippet,
  SSHKey,
} from './models';
import { sha256Bytes, sha256Hex, uuid8 } from './sha256';
import { applyHostAuthMethodSelection } from './sshAuth';
import type { SyncDeletionRecord, SyncPayload } from './sync';
import { mergeSyncPayloads } from './syncMerge';
// Fork (clowder server, B4): rule K for the credentials of a server project's pull.
import { changedOnBothSides } from './clowderServer/ruleK';
import {
  isPathInTeamScope,
  normalizeTeamGroupPath,
  readTeamGroupPathFromPayload,
  stripTeamDeviceLocalHostFields,
  TEAM_DEVICE_LOCAL_HOST_FIELDS,
  teamGroupConfigHasSettings,
  type TeamScopeSelection,
  type TeamSyncLocalData,
  type TeamSyncPayload,
} from './teamSync';

// ---------------------------------------------------------------------------
// Item kinds
// ---------------------------------------------------------------------------

/** The kinds of project items a hash, a removal entry or a mark refers to (4.2). */
export type ProjectItemKind = 'keys' | 'identities' | 'proxyProfiles' | 'hosts' | 'snippets' | 'groupConfigs';

/** The item type of each kind. */
export interface ProjectItemKinds {
  keys: SSHKey;
  identities: Identity;
  proxyProfiles: ProxyProfile;
  hosts: Host;
  snippets: Snippet;
  groupConfigs: GroupConfig;
}

export const PROJECT_ITEM_KINDS: readonly ProjectItemKind[] = Object.freeze([
  'keys', 'identities', 'proxyProfiles', 'hosts', 'snippets', 'groupConfigs',
]);

/** Where a project's group sits on this device (3.1, 3.2). */
export interface ProjectGroupScope {
  /** The project's group path. */
  groupPath: string;
  /**
   * Group paths of the other projects on this device. Their subtrees are
   * never inside this project, even if the paths were nested by mistake (3.2).
   */
  otherGroupPaths?: readonly string[];
}

/**
 * Where a project sits on this device, as far as an item's own fields go.
 * Needed for snippets: their `targets` (host ids) and `targetGroups` (group
 * paths) outside the project are device fields (3.12, No. 45).
 */
export interface ProjectItemHashScope extends ProjectGroupScope {
  /** Ids of the project's hosts: snippet `targets` inside the project. */
  hostIds: Iterable<string>;
}

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** An empty field: no value, an empty string, an empty array or an empty object. */
const isEmptyContent = (value: unknown): boolean =>
  value === undefined || value === ''
  || (Array.isArray(value) && value.length === 0)
  || (Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.keys(value as object).length === 0);

/**
 * Deep copy for content comparisons, the same rule as the team pipeline's
 * own-item check (teamSync.ts, fix6/fix7 R1-FP): object keys sorted; empty
 * fields (`undefined`, `''`, `[]`, `{}`) dropped, also once their own fields
 * were dropped. An editor that saves an unchanged item with `tags: []` did
 * not change it.
 */
const canonicalizeContent = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeContent);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareText)) {
      const item = isEmptyContent(record[key]) ? undefined : canonicalizeContent(record[key]);
      if (isEmptyContent(item)) continue;
      out[key] = item;
    }
    return out;
  }
  return value;
};

const withoutFields = (item: object, fields: readonly string[]): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...(item as Record<string, unknown>) };
  for (const field of fields) delete out[field];
  return out;
};

/**
 * True when `path` is the project group or under it, but not in the subtree
 * of another project's group nested under it (3.2). Only nested groups are
 * cut out: an equal path is a group conflict (checked elsewhere, 3.2) and an
 * enclosing one does not own this project's subtree.
 */
const inProjectGroup = (path: unknown, scope: ProjectGroupScope): boolean => {
  const own = normalizeTeamGroupPath(scope.groupPath);
  if (!isPathInTeamScope(path, own)) return false;
  return !(scope.otherGroupPaths ?? []).some((other) => {
    const otherPath = normalizeTeamGroupPath(other);
    return Boolean(otherPath) && otherPath !== own && isPathInTeamScope(otherPath, own) && isPathInTeamScope(path, otherPath);
  });
};

/**
 * The fields of an item that the project shares, before canonicalization:
 * never its id (the path for a group config) and `order`, never device
 * fields — host device fields (`lastConnectedAt`, local shell, serial path…),
 * `passphrase`/`savePassphrase` of a key by path (3.8), snippet targets
 * outside the project (3.12).
 */
function sharedFieldsOf(kind: ProjectItemKind, item: object, scope: ProjectItemHashScope | undefined): Record<string, unknown> {
  switch (kind) {
    case 'hosts':
      return withoutFields(stripTeamDeviceLocalHostFields(item as Host), ['id', 'order']);
    case 'keys': {
      const key = item as SSHKey;
      return withoutFields(key, key.source === 'reference'
        ? ['id', 'order', 'passphrase', 'savePassphrase']
        : ['id', 'order']);
    }
    case 'identities':
    case 'proxyProfiles':
      return withoutFields(item, ['id', 'order']);
    case 'groupConfigs':
      return withoutFields(item, ['path', 'order']);
    case 'snippets': {
      if (!scope) throw new TypeError('projectItemHash: a snippet hash needs the project scope');
      const snippet = item as Snippet;
      const hostIds = new Set(scope.hostIds);
      const fields = withoutFields(snippet, ['id', 'order']);
      if (Array.isArray(snippet.targets)) {
        fields.targets = snippet.targets.filter((id) => typeof id === 'string' && hostIds.has(id));
      }
      if (Array.isArray(snippet.targetGroups)) {
        fields.targetGroups = snippet.targetGroups.filter((path) => inProjectGroup(path, scope));
      }
      return fields;
    }
    default:
      throw new TypeError(`projectItemHash: unknown item kind ${String(kind)}`);
  }
}

/**
 * The item hash (section 2): SHA-256 (hex) of the item's content as the
 * project sees it — the shared fields only (see `sharedFieldsOf`), object
 * keys sorted, empty fields equal to absent ones. Two devices holding the
 * same project version of an item get the same hash, whatever their own
 * order, device fields and snippet targets outside the project are.
 *
 * - The id is not part of the hash: every comparison pairs it with the
 *   item's (kind, id), and a copy (all fields but id and order, 3.5) hashes
 *   like its source.
 * - The kind is: a key and an identity never share a hash.
 * - The hash is over the fields as given: callers hash readable secrets (the
 *   project file view heals cloud ciphertext first, 3.19 P5-K).
 *
 * A snippet needs the project `scope` (its targets inside the project);
 * without it the call throws rather than hash a form no other device would.
 */
export function projectItemHash<K extends ProjectItemKind>(
  kind: K,
  item: ProjectItemKinds[K],
  ...[scope]: [K] extends [Exclude<ProjectItemKind, 'snippets'>]
    ? [scope?: ProjectItemHashScope]
    : [scope: ProjectItemHashScope]
): string {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new TypeError('projectItemHash: the item must be an object');
  }
  const content = canonicalizeContent(sharedFieldsOf(kind, item, scope));
  return sha256Hex(`clowder-item-hash:v1:${kind}:${JSON.stringify(content)}`);
}

/** projectItemHash for a kind known only at run time (a snippet needs `scope`). */
const itemHash = (kind: ProjectItemKind, item: object, scope?: ProjectItemHashScope): string =>
  (projectItemHash as (kind: ProjectItemKind, item: object, scope?: ProjectItemHashScope) => string)(kind, item, scope);

// ---------------------------------------------------------------------------
// Shared helpers (A2a)
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const hasOwn = (item: object, field: string): boolean => Object.prototype.hasOwnProperty.call(item, field);

const nonEmptyId = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

const uniqueIds = (ids: Iterable<unknown>): string[] => [...new Set([...ids].filter(nonEmptyId))];

/** The first item of each id, in input order (later duplicates are ignored, as in the team code). */
function firstById<T extends { id: string }>(items: readonly T[] | null | undefined): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items ?? []) {
    if (isRecord(item) && nonEmptyId(item.id) && !map.has(item.id)) map.set(item.id, item);
  }
  return map;
}

/** The item without `order` (the item itself when it has none). */
const withoutOrder = <T extends object>(item: T): T => {
  if (!hasOwn(item, 'order')) return item;
  const { order: _order, ...rest } = item as T & { order?: unknown };
  return rest as T;
};

/** A label for texts and lists: the label, an identity's user name, or the id. */
function labelOf(kind: ProjectCredentialKind | 'snippets', item: unknown): string {
  if (!isRecord(item)) return '?';
  const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
  return text(item.label) ?? (kind === 'identities' ? text(item.username) : null) ?? text(item.id) ?? '?';
}

const arrayOf = <T>(value: readonly T[] | null | undefined): T[] =>
  (Array.isArray(value) ? value.filter((item) => item !== null && item !== undefined) : []);

// ---------------------------------------------------------------------------
// Spaces and the list of a project (2, 4.2, 4.3)
// ---------------------------------------------------------------------------

/** The personal space: everything no project lists or holds in its group (2). */
export const PERSONAL_SPACE_ID = 'personal' as const;

/** A space: `'personal'` or the local id of a project (2). */
export type SpaceId = typeof PERSONAL_SPACE_ID | ClowderProjectId;

/** Keys, identities and proxy profiles: their space is a device-local list (4.3). */
export type ProjectCredentialKind = 'keys' | 'identities' | 'proxyProfiles';

export const PROJECT_CREDENTIAL_KINDS: readonly ProjectCredentialKind[] = Object.freeze([
  'keys', 'identities', 'proxyProfiles',
]);

/** Ids per credential kind. */
export type CredentialIdLists = Record<ProjectCredentialKind, string[]>;

const emptyCredentialIdLists = (): CredentialIdLists => ({ keys: [], identities: [], proxyProfiles: [] });

/** `space_members_v1` of one project (4.2): the keys, identities and proxies listed in it here. */
export interface SpaceMembers extends CredentialIdLists {
  v: 1;
}

export const emptySpaceMembers = (): SpaceMembers => ({ v: 1, ...emptyCredentialIdLists() });

/**
 * A stored `space_members_v1` value, or null when this version cannot read
 * it (not an object, another `v`, a list that is not an array): the caller
 * then never writes over it blindly. A missing list is empty; ids are
 * deduplicated and anything but a non-empty string is dropped.
 */
export function normalizeSpaceMembers(value: unknown): SpaceMembers | null {
  if (!isRecord(value) || value.v !== 1) return null;
  const out = emptySpaceMembers();
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    const list = value[kind];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return null;
    out[kind] = uniqueIds(list);
  }
  return out;
}

/** One project on this device as the space functions see it. */
export interface ProjectSpace {
  /** Local id: the space id and the storage keys (4.1). */
  id: ClowderProjectId;
  /** Shared id: the file, invites, explicit copy ids (4.1, 4.4). */
  uid: ClowderProjectId;
  /** The project group; '' while none is chosen. */
  groupPath: string;
  /**
   * The list of the project here (`space_members_v1`). Pass an empty list
   * for a project whose list is not in force yet (Freedom before
   * `migration_v1`): its group still is no personal group.
   */
  members: Partial<CredentialIdLists>;
  /**
   * A2d: false while the project's list is not in force yet (Freedom before
   * `migration_v1`): the checks of 3.6 / 3.8 / 3.9 for it are the 1.0.0
   * behaviour (none). Absent: in force.
   */
  listInForce?: boolean;
}

/** The project and group part of a ProjectSpace (the group checks need no more). */
export interface ProjectGroupEntry {
  id: ClowderProjectId;
  groupPath: string;
}

const memberSet = (members: Partial<CredentialIdLists> | null | undefined, kind: ProjectCredentialKind): Set<string> =>
  new Set(members?.[kind] ?? []);

const isListedIn = (members: Partial<CredentialIdLists> | null | undefined, kind: ProjectCredentialKind, id: string): boolean =>
  Boolean(members?.[kind]?.includes(id));

/**
 * The space of a key, identity or proxy profile on this device: the first
 * project (registry order) whose list has the id, else personal (3.4, 4.3).
 */
export function spaceOfCredential(
  kind: ProjectCredentialKind,
  id: string,
  projects: readonly Pick<ProjectSpace, 'id' | 'members'>[],
): SpaceId {
  for (const project of projects) {
    if (isListedIn(project.members, kind, id)) return project.id;
  }
  return PERSONAL_SPACE_ID;
}

const credentialIdsIn = (payload: Partial<SyncPayload> | null | undefined, kind: ProjectCredentialKind): string[] =>
  uniqueIds(arrayOf(payload?.[kind] as Array<{ id?: unknown }> | undefined).map((item) => item?.id));

/**
 * "Listed for the round" (2, 4.3): the list ∪ the ids of the keys,
 * identities and proxy profiles of the current project file; without a
 * file (null: it is gone, or it is another group's) ∪ the ids of the stored
 * base of this group. The list comes first, in its order. Pure: a lost list
 * (empty) is no dead end, the file restores it.
 *
 * It does not check other projects: the round classifies the file first
 * (`classifyFileCredentials`) and is skipped on `idInOtherProject`.
 */
export function effectiveMembers(
  members: Partial<CredentialIdLists> | null | undefined,
  file: Partial<SyncPayload> | null | undefined,
  base?: Partial<SyncPayload> | null,
): SpaceMembers {
  const source = file ?? base ?? null;
  const out = emptySpaceMembers();
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    out[kind] = uniqueIds([...(members?.[kind] ?? []), ...credentialIdsIn(source, kind)]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Group scope (3.1, 3.2, 3.14)
// ---------------------------------------------------------------------------

const requireProjectGroupPath = (scope: ProjectGroupScope, caller: string): string => {
  const groupPath = normalizeTeamGroupPath(scope?.groupPath);
  if (!groupPath) throw new TypeError(`${caller}: the project has no group`);
  return groupPath;
};

/** True when `path` is at or under the group of this project or of any other project here. */
const inAnyProjectGroup = (path: unknown, scope: ProjectGroupScope): boolean =>
  [scope.groupPath, ...(scope.otherGroupPaths ?? [])].some((group) => isPathInTeamScope(path, group));

/** The group scope of `project` among `projects`: its group and the groups of the others. */
export function projectGroupScope(
  project: ProjectGroupEntry,
  projects: readonly ProjectGroupEntry[],
): ProjectGroupScope {
  return {
    groupPath: normalizeTeamGroupPath(project.groupPath),
    otherGroupPaths: projects
      .filter((other) => other.id !== project.id)
      .map((other) => normalizeTeamGroupPath(other.groupPath))
      .filter(Boolean),
  };
}

/**
 * The space of a group path (a host's group, a group config, a snippet's
 * package, 3.14): the project whose group holds it — the deepest one when
 * groups were nested by mistake (3.2) — else personal.
 */
export function spaceOfPath(path: unknown, projects: readonly ProjectGroupEntry[]): SpaceId {
  for (const project of projects) {
    if (inProjectGroup(path, projectGroupScope(project, projects))) return project.id;
  }
  return PERSONAL_SPACE_ID;
}

/**
 * 3.15 / P4a: a group renamed or moved from `fromPath` to `toPath` (its
 * subtree along) lands in another space. A project's group, or a group that
 * holds one, does not unless it lands in a project's group: the project
 * follows its rename or move (P4a; when it does not follow, M5 gives the
 * project's hosts personal copies, 3.7). Any other group lies wholly in the
 * space of its path.
 */
export function groupMoveCrossesSpace(fromPath: unknown, toPath: unknown, projects: readonly ProjectGroupEntry[]): boolean {
  const from = normalizeTeamGroupPath(fromPath);
  const to = normalizeTeamGroupPath(toPath);
  if (!from || from === to) return false;
  const target = spaceOfPath(to, projects);
  if (projects.some((project) => isPathInTeamScope(project.groupPath, from))) return target !== PERSONAL_SPACE_ID;
  return spaceOfPath(from, projects) !== target;
}

// ---------------------------------------------------------------------------
// Scripts by reference (3.12)
// ---------------------------------------------------------------------------

/** Script references of a host or a group config. */
type ScriptReferenceSource = {
  loginScriptId?: string;
  connectScriptIds?: readonly string[];
  outputTriggers?: ReadonlyArray<{ scriptId?: string } | null | undefined>;
};

const scriptIdsOf = (source: ScriptReferenceSource): string[] => uniqueIds([
  source.loginScriptId,
  ...(Array.isArray(source.connectScriptIds) ? source.connectScriptIds : []),
  ...(Array.isArray(source.outputTriggers) ? source.outputTriggers.map((trigger) => trigger?.scriptId) : []),
]);

/** Where an inherited script must be shared already (3.12). */
export interface ProjectScriptSources {
  /** The current project file (or its view), or null. */
  file?: Partial<SyncPayload> | null;
  /** The stored base of this group, or null. */
  base?: Partial<SyncPayload> | null;
}

/**
 * 3.12: a script by reference inherited from 1.0.0 — a snippet outside the
 * project packages that a project host runs — stays allowed only when both
 * hold:
 * - it lies in no package of any project on this device (a script moved
 *   into the package of "Проект 2" is no longer Freedom's to send);
 * - the current project file or the stored base of this group has it as a
 *   script, i.e. outside the project packages there. A snippet the file has
 *   as a project package snippet, which this device moved out of the
 *   packages, was never shared by reference: it is not inherited (the
 *   strictest reading of 3.12; the user gets «Скопировать скрипт в проект»
 *   or «Снять ссылку»).
 * The agreed state is not needed, so a restore does not stop the round.
 * A package snippet of the project is not a script by reference: false.
 */
export function isAllowedLegacyScript(
  snippet: Pick<Snippet, 'id' | 'package'>,
  project: ProjectGroupScope,
  sources: ProjectScriptSources,
): boolean {
  const groupPath = normalizeTeamGroupPath(project?.groupPath);
  if (!groupPath || !isRecord(snippet) || !nonEmptyId(snippet.id)) return false;
  if (inAnyProjectGroup(snippet.package, project)) return false;
  const sharedAsScript = (payload: Partial<SyncPayload> | null | undefined): boolean =>
    arrayOf(payload?.snippets).some((shared) =>
      isRecord(shared) && shared.id === snippet.id && !isPathInTeamScope(shared.package, groupPath));
  return sharedAsScript(sources?.file) || sharedAsScript(sources?.base);
}

// ---------------------------------------------------------------------------
// The project slice and the project file view (3.19 P5-K)
// ---------------------------------------------------------------------------

/**
 * The slice of a project taken from this device's vault (3.19 P5-K): the
 * hosts, group configs, empty subgroups, snippet packages and package
 * snippets of the project group — never the subtrees of other projects'
 * groups, even when the paths are nested by mistake (3.2) — plus the
 * scripts by reference allowed by 3.12 (`sources`) and the keys,
 * identities and proxy profiles of `members`.
 *
 * A reference never pulls an item in: a key a project host uses that is not
 * listed is a foreign reference (3.6, `findCrossSpaceReferences`). Items are
 * the vault's own objects (nothing stripped), in vault order. Pass the
 * round's members (`effectiveMembers`) in the round, the list elsewhere.
 * Throws when the project has no group.
 */
export function selectProjectSlice(
  data: TeamSyncLocalData,
  project: ProjectGroupScope,
  members: Partial<CredentialIdLists> | null | undefined,
  sources: ProjectScriptSources = {},
): TeamScopeSelection {
  const groupPath = requireProjectGroupPath(project, 'selectProjectSlice');
  const inGroup = (path: unknown) => inProjectGroup(path, project);
  const hosts = arrayOf(data.hosts).filter((host) => inGroup(host.group));
  const groupConfigs = arrayOf(data.groupConfigs).filter((config) => inGroup(config.path));
  const customGroups = arrayOf(data.customGroups).filter((path) => inGroup(path));
  const snippetPackages = arrayOf(data.snippetPackages).filter((path) => inGroup(path));
  const referencedScripts = new Set([...hosts, ...groupConfigs].flatMap(scriptIdsOf));
  const snippets = arrayOf(data.snippets).filter((snippet) =>
    inGroup(snippet.package)
    || (referencedScripts.has(snippet.id) && isAllowedLegacyScript(snippet, project, sources)));
  const listed = (kind: ProjectCredentialKind) => memberSet(members, kind);
  const keyIds = listed('keys');
  const identityIds = listed('identities');
  const proxyIds = listed('proxyProfiles');
  return {
    teamGroupPath: groupPath,
    hosts,
    keys: arrayOf(data.keys).filter((key) => keyIds.has(key.id)),
    identities: arrayOf(data.identities).filter((identity) => identityIds.has(identity.id)),
    proxyProfiles: arrayOf(data.proxyProfiles).filter((profile) => proxyIds.has(profile.id)),
    snippets,
    customGroups,
    snippetPackages,
    groupConfigs,
  };
}

/** How `projectFileView` heals cloud ciphertext (as the team round does). */
export interface ProjectFileViewOptions {
  /**
   * Heal device-bound `enc:v1` secrets of the payload from `preferred`, then
   * `fallback` (`healPoisonedSecretsForMerge`), and drop the rest
   * (`stripSyncPayloadEncryptedCredentials`) — the team round's
   * normalization of a file (`normalizeTeamFile`). Without it the payload's
   * secrets are kept as they are (an outgoing payload: the round's
   * unreadable check must still see them).
   */
  heal?: { preferred: SyncPayload; fallback?: SyncPayload | null };
  /**
   * Fork (clowder projects, compat-1, 3.12 next to Clowder 1.0.0): a snippet
   * target or target group outside the project stays in the view when the
   * same snippet already has it in one of these payloads (the project file
   * an upload was checked against or merged with: a teammate on 1.0.0 put
   * it there). Nothing is added.
   */
  keepTargetsFrom?: ReadonlyArray<Partial<SyncPayload> | null | undefined>;
}

type SnippetTargetSets = Map<string, { targets: Set<string>; targetGroups: Set<string> }>;

/** Every snippet's targets and target groups in `payloads`, by snippet id. */
function snippetTargetSetsOf(payloads: ReadonlyArray<Partial<SyncPayload> | null | undefined>): SnippetTargetSets {
  const out: SnippetTargetSets = new Map();
  for (const payload of payloads) {
    for (const snippet of arrayOf(payload?.snippets)) {
      if (!isRecord(snippet) || !nonEmptyId(snippet.id)) continue;
      let entry = out.get(snippet.id);
      if (!entry) out.set(snippet.id, (entry = { targets: new Set(), targetGroups: new Set() }));
      for (const id of arrayOf(snippet.targets)) if (typeof id === 'string') entry.targets.add(id);
      for (const path of arrayOf(snippet.targetGroups)) if (typeof path === 'string') entry.targetGroups.add(path);
    }
  }
  return out;
}

/** `stripped` with the outside targets of `original` that `kept` has for the same snippet (compat-1). */
function withKeptTargets(stripped: Snippet, original: Snippet, kept: SnippetTargetSets | null): Snippet {
  const known = kept?.get(original.id);
  if (!known || stripped === original) return stripped;
  let next = stripped;
  for (const field of ['targets', 'targetGroups'] as const) {
    const all = original[field];
    const inside = stripped[field];
    if (!Array.isArray(all) || !Array.isArray(inside) || all.length === inside.length) continue;
    const insideSet = new Set(inside);
    const values = all.filter((value) => insideSet.has(value) || known[field].has(value));
    if (values.length !== inside.length) next = { ...next, [field]: values };
  }
  return next;
}

/**
 * The project view of a payload — the project file, the stored base, a
 * merge result or an outgoing payload (3.19 P5-K): the hosts, group configs
 * with settings, empty subgroups, snippet packages and package snippets of
 * the project group (without other projects' subtrees), the scripts its
 * hosts and group configs reference (not from another project's package),
 * and ALL keys, identities and proxy profiles of the payload — in a project
 * file they are listed by being there (3.3.3).
 *
 * Every item comes without `order` and without device fields
 * (`stripProjectDeviceFields`): host device fields, the passphrase of a key
 * by path (3.8), snippet targets outside the project (3.12). Settings,
 * notes, known hosts, port forwarding and unknown top-level fields are never
 * part of it; `syncedAt` and `syncMeta` are kept, `teamGroupPath` is the
 * project group. Throws when the project has no group.
 */
export function projectFileView(
  payload: Partial<SyncPayload>,
  project: ProjectGroupScope,
  options: ProjectFileViewOptions = {},
): TeamSyncPayload {
  const groupPath = requireProjectGroupPath(project, 'projectFileView');
  let source: SyncPayload = {
    ...payload,
    hosts: arrayOf(payload?.hosts),
    keys: arrayOf(payload?.keys),
    identities: arrayOf(payload?.identities),
    proxyProfiles: arrayOf(payload?.proxyProfiles),
    snippets: arrayOf(payload?.snippets),
    customGroups: arrayOf(payload?.customGroups),
    snippetPackages: arrayOf(payload?.snippetPackages),
    groupConfigs: arrayOf(payload?.groupConfigs),
    syncedAt: typeof payload?.syncedAt === 'number' ? payload.syncedAt : 0,
  };
  if (options.heal) {
    source = stripSyncPayloadEncryptedCredentials(
      healPoisonedSecretsForMerge(source, options.heal.preferred, options.heal.fallback),
    );
  }
  const inGroup = (path: unknown) => inProjectGroup(path, project);
  const hosts = source.hosts.filter((host) => isRecord(host) && inGroup(host.group));
  const groupConfigs = arrayOf(source.groupConfigs)
    .filter((config) => isRecord(config) && inGroup(config.path) && teamGroupConfigHasSettings(config));
  const referencedScripts = new Set([...hosts, ...groupConfigs].flatMap(scriptIdsOf));
  const snippets = source.snippets.filter((snippet) => isRecord(snippet) && (
    inGroup(snippet.package)
    || (referencedScripts.has(snippet.id) && !inAnyProjectGroup(snippet.package, project))));
  const scope: ProjectItemHashScope = { ...project, hostIds: new Set(hosts.map((host) => host.id)) };
  const kept = options.keepTargetsFrom ? snippetTargetSetsOf(options.keepTargetsFrom) : null; // Fork (compat-1)
  return {
    hosts: hosts.map((host) => stripProjectDeviceFields('hosts', host)),
    keys: source.keys.filter(isRecord).map((key) => stripProjectDeviceFields('keys', key)),
    identities: arrayOf(source.identities).filter(isRecord).map((identity) => stripProjectDeviceFields('identities', identity)),
    proxyProfiles: arrayOf(source.proxyProfiles).filter(isRecord)
      .map((profile) => stripProjectDeviceFields('proxyProfiles', profile)),
    snippets: snippets.map((snippet) => withKeptTargets(stripProjectDeviceFields('snippets', snippet, scope), snippet, kept)),
    customGroups: source.customGroups.filter((path) => inGroup(path)),
    snippetPackages: arrayOf(source.snippetPackages).filter((path) => inGroup(path)),
    groupConfigs: groupConfigs.map((config) => stripProjectDeviceFields('groupConfigs', config)),
    syncedAt: source.syncedAt,
    ...(source.syncMeta ? { syncMeta: source.syncMeta } : {}),
    teamGroupPath: groupPath,
  };
}

// ---------------------------------------------------------------------------
// Device fields of project items (3.8, 3.12, 3.18)
// ---------------------------------------------------------------------------

type ScopeArgument<K extends ProjectItemKind> = [K] extends [Exclude<ProjectItemKind, 'snippets'>]
  ? [scope?: ProjectItemHashScope]
  : [scope: ProjectItemHashScope];

const requireSnippetScope = (scope: ProjectItemHashScope | undefined, caller: string): ProjectItemHashScope => {
  if (!scope) throw new TypeError(`${caller}: a snippet needs the project scope`);
  return scope;
};

const insideTargets = (targets: readonly string[], scope: ProjectItemHashScope): string[] => {
  const hostIds = new Set(scope.hostIds);
  return targets.filter((id) => typeof id === 'string' && hostIds.has(id));
};

const insideTargetGroups = (paths: readonly string[], scope: ProjectItemHashScope): string[] =>
  paths.filter((path) => inProjectGroup(path, scope));

function stripDeviceFields(kind: ProjectItemKind, item: object, scope: ProjectItemHashScope | undefined): object {
  switch (kind) {
    case 'hosts':
      return stripTeamDeviceLocalHostFields(item as Host);
    case 'keys': {
      const key = withoutOrder(item as SSHKey);
      if (key.source !== 'reference' || (!hasOwn(key, 'passphrase') && !hasOwn(key, 'savePassphrase'))) return key;
      const { passphrase: _passphrase, savePassphrase: _savePassphrase, ...shared } = key;
      return shared;
    }
    case 'identities':
    case 'proxyProfiles':
    case 'groupConfigs':
      return withoutOrder(item);
    case 'snippets': {
      const snippetScope = requireSnippetScope(scope, 'stripProjectDeviceFields');
      const snippet = item as Snippet;
      let next = withoutOrder(snippet);
      if (Array.isArray(snippet.targets)) {
        const targets = insideTargets(snippet.targets, snippetScope);
        if (targets.length !== snippet.targets.length) next = { ...next, targets };
      }
      if (Array.isArray(snippet.targetGroups)) {
        const targetGroups = insideTargetGroups(snippet.targetGroups, snippetScope);
        if (targetGroups.length !== snippet.targetGroups.length) next = { ...next, targetGroups };
      }
      return next;
    }
    default:
      throw new TypeError(`stripProjectDeviceFields: unknown item kind ${String(kind)}`);
  }
}

/**
 * The item as the project file carries it (3.18): without `order`, without
 * host device fields (`lastConnectedAt`, local shell, serial path…), without
 * `passphrase`/`savePassphrase` of a key by path (3.8, No. 41), without
 * snippet `targets`/`targetGroups` outside the project (3.12, No. 45; a
 * snippet needs the project `scope`). `projectItemHash` of the result equals
 * that of the item. Returns the item itself when there is nothing to strip.
 */
export function stripProjectDeviceFields<K extends ProjectItemKind>(
  kind: K,
  item: ProjectItemKinds[K],
  ...[scope]: ScopeArgument<K>
): ProjectItemKinds[K] {
  if (!isRecord(item)) throw new TypeError('stripProjectDeviceFields: the item must be an object');
  return stripDeviceFields(kind, item, scope) as ProjectItemKinds[K];
}

const unionTexts = (first: readonly string[], second: readonly string[]): string[] => [...new Set([...first, ...second])];

function mergeDeviceFields(
  kind: ProjectItemKind,
  incoming: object,
  local: object | null | undefined,
  scope: ProjectItemHashScope | undefined,
): object {
  const shared = stripDeviceFields(kind, incoming, scope) as Record<string, unknown>;
  const mine = isRecord(local) ? local : null;
  if (kind === 'snippets') {
    const snippetScope = requireSnippetScope(scope, 'mergeProjectDeviceFields');
    if (!mine) return shared;
    const next: Record<string, unknown> = { ...shared };
    const hostIds = new Set(snippetScope.hostIds);
    const localTargets = Array.isArray(mine.targets) ? (mine.targets as string[]) : [];
    const outsideTargets = localTargets.filter((id) => typeof id === 'string' && !hostIds.has(id));
    if (Array.isArray(shared.targets) || outsideTargets.length > 0) {
      next.targets = unionTexts(Array.isArray(shared.targets) ? (shared.targets as string[]) : [], outsideTargets);
    }
    const localGroups = Array.isArray(mine.targetGroups) ? (mine.targetGroups as string[]) : [];
    const outsideGroups = localGroups.filter((path) => !inProjectGroup(path, snippetScope));
    if (Array.isArray(shared.targetGroups) || outsideGroups.length > 0) {
      next.targetGroups = unionTexts(
        Array.isArray(shared.targetGroups) ? (shared.targetGroups as string[]) : [], outsideGroups,
      );
    }
    if (mine.order !== undefined) next.order = mine.order;
    return next;
  }
  if (!mine) return shared;
  const restored: Record<string, unknown> = {};
  if (kind === 'hosts') {
    for (const field of TEAM_DEVICE_LOCAL_HOST_FIELDS) {
      if (mine[field] !== undefined) restored[field] = mine[field];
    }
    const serial = shared.serialConfig as Host['serialConfig'];
    const localSerial = mine.serialConfig as Host['serialConfig'];
    if (serial && localSerial?.path) restored.serialConfig = { ...serial, path: localSerial.path };
  } else {
    if (mine.order !== undefined) restored.order = mine.order;
    if (kind === 'keys' && shared.source === 'reference' && mine.source === 'reference') {
      if (mine.passphrase !== undefined) restored.passphrase = mine.passphrase;
      if (mine.savePassphrase !== undefined) restored.savePassphrase = mine.savePassphrase;
    }
  }
  return Object.keys(restored).length > 0 ? { ...shared, ...restored } : shared;
}

/**
 * The project's version of an item (`incoming`) with this device's own
 * device fields (3.8, 3.12, 3.18): the item's `order`, host device fields,
 * the passphrase of a key by path (when this device's copy is a key by path
 * too), snippet targets outside the project (`scope.hostIds` = the
 * project's hosts after the apply). Device fields of `incoming` itself are
 * never taken: a file written by 1.0.0 may still carry them.
 */
export function mergeProjectDeviceFields<K extends ProjectItemKind>(
  kind: K,
  incoming: ProjectItemKinds[K],
  local: ProjectItemKinds[K] | null | undefined,
  ...[scope]: ScopeArgument<K>
): ProjectItemKinds[K] {
  if (!isRecord(incoming)) throw new TypeError('mergeProjectDeviceFields: the item must be an object');
  return mergeDeviceFields(kind, incoming, local, scope) as ProjectItemKinds[K];
}

// ---------------------------------------------------------------------------
// Copy ids (3.5, 4.4)
// ---------------------------------------------------------------------------

const UTF8 = new TextEncoder();

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/**
 * The id of the automatic personal copy of `sourceId` (3.5, 3.7, M2):
 * `uuid8(SHA-256("clowder-space-copy:v1:personal:" + src))`. The same on
 * every device of the user, whatever the source's content there.
 */
export function copyId(space: typeof PERSONAL_SPACE_ID, sourceId: string): string {
  if (space !== PERSONAL_SPACE_ID) throw new TypeError(`copyId: only personal copies have this id (${String(space)})`);
  if (!nonEmptyId(sourceId)) throw new TypeError('copyId: the source id must be a non-empty string');
  return uuid8(sha256Bytes(UTF8.encode(`clowder-space-copy:v1:personal:${sourceId}`)));
}

/**
 * The id of an explicit copy into a project (3.5, 4.4):
 * `uuid8(SHA-256("clowder-space-copy:v2:" + uid + ":" + src + ":" + hash))`,
 * `hash` = `projectItemHash` of the source. Two people with different
 * sources never share it; two devices of one person with the same source do.
 */
export function projectCopyId(targetUid: string, sourceId: string, sourceHash: string): string {
  if (!isClowderProjectId(targetUid)) throw new TypeError(`projectCopyId: invalid project uid ${JSON.stringify(targetUid)}`);
  if (!nonEmptyId(sourceId)) throw new TypeError('projectCopyId: the source id must be a non-empty string');
  if (typeof sourceHash !== 'string' || !SHA256_HEX_PATTERN.test(sourceHash)) {
    throw new TypeError('projectCopyId: the source hash must be a projectItemHash');
  }
  return uuid8(sha256Bytes(UTF8.encode(`clowder-space-copy:v2:${targetUid}:${sourceId}:${sourceHash}`)));
}

/** The kinds an explicit copy can be made of: credentials, and scripts (3.12). */
export type SpaceCopyKind = ProjectCredentialKind | 'snippets';

interface SpaceCopyItems {
  keys: SSHKey;
  identities: Identity;
  proxyProfiles: ProxyProfile;
  snippets: Snippet;
}

/** What a copy changes besides its id: the references to its own dependencies' copies. */
interface CopyRetarget {
  keyId?: string;
  identityId?: string;
  package?: string;
}

/**
 * A copy of `source` (3.5, 4.4): every field but `id` and `order`, the
 * label and the creation times (`created`; `createdAt`/`updatedAt`) of the
 * source — never the current time, so two devices make the same copy. A
 * copy INTO a project of a key by path carries no `passphrase` and no
 * `savePassphrase` (3.8); a personal copy keeps them (they stay here).
 */
function buildSpaceCopy<K extends SpaceCopyKind>(
  kind: K,
  source: SpaceCopyItems[K],
  id: string,
  target: 'personal' | 'project',
  retarget: CopyRetarget = {},
): SpaceCopyItems[K] {
  const copy: Record<string, unknown> = { ...withoutOrder(source as object) };
  copy.id = id;
  if (kind === 'keys' && target === 'project' && copy.source === 'reference') {
    delete copy.passphrase;
    delete copy.savePassphrase;
  }
  if (kind === 'identities' && retarget.keyId !== undefined) copy.keyId = retarget.keyId;
  if (kind === 'proxyProfiles' && retarget.identityId !== undefined && isRecord(copy.config)) {
    copy.config = { ...copy.config, identityId: retarget.identityId };
  }
  if (kind === 'snippets' && retarget.package !== undefined) copy.package = retarget.package;
  return copy as unknown as SpaceCopyItems[K];
}

/** True when the item carries a secret this device cannot read (`enc:v1` of another device). */
function hasUnreadableSecret(kind: SpaceCopyKind, item: object): boolean {
  if (kind === 'snippets') return false;
  const payload: SyncPayload = {
    hosts: [],
    keys: kind === 'keys' ? [item as SSHKey] : [],
    identities: kind === 'identities' ? [item as Identity] : [],
    proxyProfiles: kind === 'proxyProfiles' ? [item as ProxyProfile] : [],
    snippets: [],
    customGroups: [],
    groupConfigs: [],
    syncedAt: 0,
  };
  return findSyncPayloadEncryptedCredentialPaths(payload).length > 0;
}

type VaultIndex = { [K in SpaceCopyKind]: Map<string, SpaceCopyItems[K]> };

const indexVault = (data: TeamSyncLocalData): VaultIndex => ({
  keys: firstById(data.keys),
  identities: firstById(data.identities),
  proxyProfiles: firstById(data.proxyProfiles),
  snippets: firstById(data.snippets),
});

/**
 * Copies this device may already hold for `projectUid`: the id
 * `projectCopyId(uid, X, hash X)` of every item X of the kind here, mapped
 * to X (3.6 п. 6: a copy another device of yours made). Built lazily.
 */
function recognizedCopySources(
  index: VaultIndex,
  projectUid: ClowderProjectId,
  hashScope: ProjectItemHashScope,
): (kind: SpaceCopyKind, id: string) => string | null {
  const cache = new Map<SpaceCopyKind, Map<string, string>>();
  return (kind, id) => {
    let byCopy = cache.get(kind);
    if (!byCopy) {
      byCopy = new Map();
      for (const [sourceId, item] of index[kind] as Map<string, object>) {
        const copy = projectCopyId(projectUid, sourceId, itemHash(kind, item, hashScope));
        if (!byCopy.has(copy)) byCopy.set(copy, sourceId);
      }
      cache.set(kind, byCopy);
    }
    const source = byCopy.get(id);
    return source !== undefined && source !== id ? source : null;
  };
}

// ---------------------------------------------------------------------------
// "Добавить в проект" (3.5)
// ---------------------------------------------------------------------------

/** `copies_v1` (4.2): source id → ids of its explicit copies in this project (for the 3.5 question). */
export type CopiesMap = Record<string, string[]>;

export interface AddToProjectRequest {
  kind: SpaceCopyKind;
  id: string;
}

export interface AddToProjectOptions {
  /** Every project on this device, the target among them (the spaces of the sources, 3.4). */
  projects: readonly ProjectSpace[];
  /** `copies_v1` of the target project (3.5, No. 52). */
  copies?: CopiesMap | null;
  /** The answer to «В проекте уже есть копия…»: use that copy, or make a new one. */
  olderCopy?: 'use' | 'new';
  /** The second confirmation for a copy from another project (3.5, No. 53). */
  confirmOtherProjects?: boolean;
}

/** How one item (the request or a dependency of a copy) ends up in the project. */
export type AddToProjectStep =
  /** The source is the project's already: nothing to copy. */
  | { kind: SpaceCopyKind; sourceId: string; id: string; action: 'inProject' }
  /** The source is `copyId('personal', Y)` and Y is the project's: Y itself. */
  | { kind: ProjectCredentialKind; sourceId: string; id: string; action: 'original' }
  /**
   * The copy with the computed id is here already (made by another device of
   * yours), or the older copy the user chose: used. `adopt`: not listed in
   * the project yet — it is listed now.
   */
  | { kind: SpaceCopyKind; sourceId: string; id: string; action: 'existingCopy' | 'olderCopy'; adopt: boolean }
  /** A new copy (`projectCopyId`); `sourceSpace`: where the source lives. */
  | { kind: SpaceCopyKind; sourceId: string; id: string; action: 'newCopy'; sourceSpace: SpaceId };

export interface AddToProjectCreated {
  keys: SSHKey[];
  identities: Identity[];
  proxyProfiles: ProxyProfile[];
  snippets: Snippet[];
}

export type AddToProjectPlan =
  | {
      status: 'ok';
      /** The id the request resolves to in the project. */
      id: string;
      steps: AddToProjectStep[];
      /** New items to add to the vault (in this order). */
      created: AddToProjectCreated;
      /** Ids to add to the project's list now (P4-K: «Добавить в проект» lists at once). */
      addMembers: CredentialIdLists;
      /** Source id → its id in the project, per kind: what the project's references switch to. */
      idMap: Record<SpaceCopyKind, Record<string, string>>;
      /** `copies_v1` entries to add: source id → new copy ids. */
      copiesAdded: CopiesMap;
      /** The projects the copies (new or existing) come from (confirmed). */
      fromOtherProjects: ClowderProjectId[];
      /** Dependencies that do not exist here: the copy keeps the id (a dangling reference, 3.6). */
      dangling: Array<{ kind: ProjectCredentialKind; id: string }>;
    }
  /** The requested item does not exist here. */
  | { status: 'notFound'; kind: SpaceCopyKind; id: string }
  /** «Секрет ключа на этом устройстве не читается»: no copy (3.5). */
  | { status: 'unreadableSecret'; kind: ProjectCredentialKind; id: string; label: string }
  /** «В проекте уже есть копия…»: ask, then call again with `olderCopy` (3.5, No. 52). */
  | { status: 'olderCopy'; kind: SpaceCopyKind; sourceId: string; label: string; copies: Array<{ id: string; label: string }> }
  /** A copy from another project needs the second confirmation (3.5, No. 53). */
  | { status: 'confirmOtherProjects'; projects: ClowderProjectId[] }
  /** The computed id is taken by an item this plan cannot use (another project's, outside the package). */
  | { status: 'copyIdTaken'; kind: SpaceCopyKind; id: string }
  /** A script copy needs the project group (its package). */
  | { status: 'noGroup' };

/** Thrown inside planAddToProject to stop with a non-ok plan. */
class AddToProjectStop {
  constructor(readonly plan: AddToProjectPlan) {}
}

/**
 * «Добавить в проект» (3.5): how `request` — a key, identity, proxy
 * profile, or a script («Скопировать скрипт в проект», 3.12) — ends up in
 * the project `target`, checked in this order:
 * 1. the source is the project's already (listed; a script in the project
 *    package) — nothing to copy;
 * 2. the source is `copyId('personal', Y)` and Y is listed (and here) — Y;
 * 3. the copy with the computed id `projectCopyId(uid, src, hash src)` is
 *    here — it is used (and listed); a dependency of it that is a copy for
 *    this project too (3.6 п. 6) is listed with it;
 * 4. an older copy of the source in the project (`copies_v1`) — the
 *    question «Использовать её / Сделать новую» (`olderCopy`);
 * 5. a new copy: all fields but `id` and `order`; an identity's key and a
 *    proxy profile's identity go the same way (and the copy points at
 *    theirs); a key by path loses its passphrase (3.8); a script lands in
 *    the package of the project group. A secret this device cannot read
 *    stops the plan (no copy).
 * A copy of another project's item — a new one, or one that is here
 * already (step 3, a recognized dependency, an older copy) — needs
 * `confirmOtherProjects` (3.5, No. 53).
 * Pure: the caller adds `created`, lists `addMembers`, records
 * `copiesAdded` and switches the project's references by `idMap`.
 */
export function planAddToProject(
  data: TeamSyncLocalData,
  target: ProjectSpace,
  request: AddToProjectRequest,
  options: AddToProjectOptions,
): AddToProjectPlan {
  const projects = options.projects.some((project) => project.id === target.id)
    ? options.projects.map((project) => (project.id === target.id ? target : project))
    : [target, ...options.projects];
  const index = indexVault(data);
  const groupScope = projectGroupScope(target, projects);
  const groupPath = groupScope.groupPath;
  const inGroup = (path: unknown) => Boolean(groupPath) && inProjectGroup(path, groupScope);
  const hashScope: ProjectItemHashScope = {
    ...groupScope,
    hostIds: arrayOf(data.hosts).filter((host) => inGroup(host.group)).map((host) => host.id),
  };
  const listed: Record<ProjectCredentialKind, Set<string>> = {
    keys: memberSet(target.members, 'keys'),
    identities: memberSet(target.members, 'identities'),
    proxyProfiles: memberSet(target.members, 'proxyProfiles'),
  };
  const listedElsewhere = (kind: ProjectCredentialKind, id: string) =>
    projects.some((project) => project.id !== target.id && isListedIn(project.members, kind, id));
  const isRecognizedCopy = recognizedCopySources(index, target.uid, hashScope);

  const steps: AddToProjectStep[] = [];
  const created: AddToProjectCreated = { keys: [], identities: [], proxyProfiles: [], snippets: [] };
  const addMembers = emptyCredentialIdLists();
  const idMap: Record<SpaceCopyKind, Record<string, string>> = { keys: {}, identities: {}, proxyProfiles: {}, snippets: {} };
  const copiesAdded: CopiesMap = {};
  const fromOtherProjects = new Set<ClowderProjectId>();
  const dangling: Array<{ kind: ProjectCredentialKind; id: string }> = [];
  const stop = (plan: AddToProjectPlan): never => {
    throw new AddToProjectStop(plan);
  };
  const list = (kind: SpaceCopyKind, id: string) => {
    if (kind === 'snippets' || listed[kind].has(id)) return;
    listed[kind].add(id);
    addMembers[kind].push(id);
  };
  const isInProject = (kind: SpaceCopyKind, item: object, id: string): boolean =>
    (kind === 'snippets' ? inGroup((item as Snippet).package) : listed[kind].has(id));
  /** Where the source of a copy lives (personal, this project, another project). */
  const spaceOfSource = (kind: SpaceCopyKind, sourceId: string): SpaceId => (kind === 'snippets'
    ? spaceOfPath((index.snippets.get(sourceId) as Snippet | undefined)?.package, projects)
    : spaceOfCredential(kind, sourceId, projects));
  /**
   * A copy of another project's item ends up in the project — new, or one
   * that is here already (made by another device of yours, an older copy):
   * the second confirmation is needed either way (3.5, No. 53; A2b
   * carry-over: an existing copy never skips it).
   */
  const noteSourceSpace = (sourceSpace: SpaceId) => {
    if (sourceSpace !== PERSONAL_SPACE_ID && sourceSpace !== target.id) fromOtherProjects.add(sourceSpace);
  };

  /** A dependency of an existing copy that is a copy for this project too: listed with it. */
  const adoptRecognizedDependency = (kind: ProjectCredentialKind, id: string | undefined) => {
    if (!nonEmptyId(id) || listed[kind].has(id) || listedElsewhere(kind, id) || !index[kind].has(id)) return;
    const copySource = isRecognizedCopy(kind, id);
    if (copySource === null) return;
    noteSourceSpace(spaceOfSource(kind, copySource));
    list(kind, id);
    steps.push({ kind, sourceId: id, id, action: 'existingCopy', adopt: true });
    adoptDependenciesOf(kind, index[kind].get(id) as object);
  };
  const adoptDependenciesOf = (kind: SpaceCopyKind, item: object) => {
    if (kind === 'identities') adoptRecognizedDependency('keys', (item as Identity).keyId);
    if (kind === 'proxyProfiles') adoptRecognizedDependency('identities', (item as ProxyProfile).config?.identityId);
  };

  const resolveDependency = (kind: ProjectCredentialKind, id: string): string => {
    if (!index[kind].has(id)) {
      if (!dangling.some((entry) => entry.kind === kind && entry.id === id)) dangling.push({ kind, id });
      return id;
    }
    return resolve(kind, id);
  };

  const resolve = (kind: SpaceCopyKind, sourceId: string): string => {
    const known = idMap[kind][sourceId];
    if (known !== undefined) return known;
    const source = index[kind].get(sourceId) as object | undefined;
    if (!source) return stop({ status: 'notFound', kind, id: sourceId });
    const settle = (id: string, step: AddToProjectStep): string => {
      idMap[kind][sourceId] = id;
      steps.push(step);
      return id;
    };
    // 1. The project's already.
    if (isInProject(kind, source, sourceId)) return settle(sourceId, { kind, sourceId, id: sourceId, action: 'inProject' });
    // 2. A personal copy of an item the project lists: that item.
    if (kind !== 'snippets') {
      const original = [...listed[kind]].find((id) => id !== sourceId && index[kind].has(id) && copyId(PERSONAL_SPACE_ID, id) === sourceId);
      if (original !== undefined) return settle(original, { kind, sourceId, id: original, action: 'original' });
    }
    // 3. The computed copy is here already.
    const computed = projectCopyId(target.uid, sourceId, itemHash(kind, source, hashScope));
    const existing = index[kind].get(computed) as object | undefined;
    if (existing) {
      if (kind === 'snippets' ? !inGroup((existing as Snippet).package) : listedElsewhere(kind, computed)) {
        return stop({ status: 'copyIdTaken', kind, id: computed });
      }
      const adopt = kind !== 'snippets' && !listed[kind].has(computed);
      noteSourceSpace(spaceOfSource(kind, sourceId));
      list(kind, computed);
      const id = settle(computed, { kind, sourceId, id: computed, action: 'existingCopy', adopt });
      adoptDependenciesOf(kind, existing);
      return id;
    }
    // 4. An older copy of this source in the project.
    const older = uniqueIds(options.copies?.[sourceId] ?? []).filter((id) => {
      const copy = index[kind].get(id) as object | undefined;
      return id !== computed && copy !== undefined && isInProject(kind, copy, id);
    });
    if (older.length > 0 && options.olderCopy !== 'new') {
      if (options.olderCopy !== 'use') {
        return stop({
          status: 'olderCopy',
          kind,
          sourceId,
          label: labelOf(kind, source),
          copies: older.map((id) => ({ id, label: labelOf(kind, index[kind].get(id)) })),
        });
      }
      const chosen = older[older.length - 1];
      noteSourceSpace(spaceOfSource(kind, sourceId));
      return settle(chosen, { kind, sourceId, id: chosen, action: 'olderCopy', adopt: false });
    }
    // 5. A new copy, its dependencies first.
    if (kind === 'snippets' && !groupPath) return stop({ status: 'noGroup' });
    const retarget: CopyRetarget = {};
    if (kind === 'identities' && nonEmptyId((source as Identity).keyId)) {
      retarget.keyId = resolveDependency('keys', (source as Identity).keyId as string);
    }
    if (kind === 'proxyProfiles' && nonEmptyId((source as ProxyProfile).config?.identityId)) {
      retarget.identityId = resolveDependency('identities', (source as ProxyProfile).config.identityId as string);
    }
    if (kind === 'snippets') retarget.package = groupPath;
    const copy = buildSpaceCopy(kind, source as SpaceCopyItems[typeof kind], computed, 'project', retarget);
    if (kind !== 'snippets' && hasUnreadableSecret(kind, copy)) {
      return stop({ status: 'unreadableSecret', kind, id: sourceId, label: labelOf(kind, source) });
    }
    const sourceSpace = spaceOfSource(kind, sourceId);
    noteSourceSpace(sourceSpace);
    (created[kind] as object[]).push(copy);
    (index[kind] as Map<string, object>).set(computed, copy);
    list(kind, computed);
    copiesAdded[sourceId] = uniqueIds([...(copiesAdded[sourceId] ?? []), computed]);
    return settle(computed, { kind, sourceId, id: computed, action: 'newCopy', sourceSpace });
  };

  try {
    if (!isRecord(request) || !nonEmptyId(request.id) || !index[request.kind]) {
      return { status: 'notFound', kind: request?.kind, id: request?.id };
    }
    const id = resolve(request.kind, request.id);
    if (fromOtherProjects.size > 0 && options.confirmOtherProjects !== true) {
      return { status: 'confirmOtherProjects', projects: [...fromOtherProjects] };
    }
    return {
      status: 'ok',
      id,
      steps,
      created,
      addMembers,
      idMap,
      copiesAdded,
      fromOtherProjects: [...fromOtherProjects],
      dangling,
    };
  } catch (error) {
    if (error instanceof AddToProjectStop) return error.plan;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Reference fields (3.6, 3.12)
// ---------------------------------------------------------------------------

/** The item kinds whose references rule 3.6 checks. */
export type ReferenceSourceKind = 'hosts' | 'groupConfigs' | 'identities' | 'proxyProfiles';

/** A reference field (dotted: one level of nesting). */
export type ReferenceField =
  | 'identityId'
  | 'identityFileId'
  | 'telnetIdentityId'
  | 'rdpConfig.identityId'
  | 'vncConfig.identityId'
  | 'proxyProfileId'
  | 'proxyConfig.identityId'
  | 'pluginConnection.credentialId'
  | 'keyId'
  | 'config.identityId'
  | 'loginScriptId'
  | 'connectScriptIds'
  | 'outputTriggers.scriptId';

/**
 * What a reference field points at: a credential kind, a script, or
 * `credential` — a plugin credential, an identity or a key (as the team
 * pipeline resolves `pluginConnection.credentialId`).
 */
export type ReferenceTargetKind = ProjectCredentialKind | 'snippets' | 'credential';

/** Every reference field of rule 3.6 (credentials) and 3.12 (scripts), per source kind. */
export const PROJECT_REFERENCE_FIELDS: Readonly<Record<ReferenceSourceKind, ReadonlyArray<{
  field: ReferenceField;
  target: ReferenceTargetKind;
}>>> = Object.freeze({
  hosts: Object.freeze([
    { field: 'identityId', target: 'identities' },
    { field: 'identityFileId', target: 'keys' },
    { field: 'telnetIdentityId', target: 'identities' },
    { field: 'rdpConfig.identityId', target: 'identities' },
    { field: 'vncConfig.identityId', target: 'identities' },
    { field: 'proxyProfileId', target: 'proxyProfiles' },
    { field: 'proxyConfig.identityId', target: 'identities' },
    { field: 'pluginConnection.credentialId', target: 'credential' },
    { field: 'loginScriptId', target: 'snippets' },
    { field: 'connectScriptIds', target: 'snippets' },
    { field: 'outputTriggers.scriptId', target: 'snippets' },
  ] as const),
  groupConfigs: Object.freeze([
    { field: 'identityId', target: 'identities' },
    { field: 'identityFileId', target: 'keys' },
    { field: 'telnetIdentityId', target: 'identities' },
    { field: 'rdpConfig.identityId', target: 'identities' },
    { field: 'vncConfig.identityId', target: 'identities' },
    { field: 'proxyProfileId', target: 'proxyProfiles' },
    { field: 'proxyConfig.identityId', target: 'identities' },
    { field: 'loginScriptId', target: 'snippets' },
  ] as const),
  identities: Object.freeze([{ field: 'keyId', target: 'keys' }] as const),
  proxyProfiles: Object.freeze([{ field: 'config.identityId', target: 'identities' }] as const),
});

/** The credential fields of a source kind (the personal split switches only these). */
const credentialFieldsOf = (kind: ReferenceSourceKind) =>
  PROJECT_REFERENCE_FIELDS[kind].filter((entry) => entry.target !== 'snippets');

/** The ids one field of an item points at (several for script lists). */
function readReferenceIds(item: Record<string, unknown>, field: ReferenceField): string[] {
  if (field === 'connectScriptIds') return uniqueIds(Array.isArray(item.connectScriptIds) ? item.connectScriptIds : []);
  if (field === 'outputTriggers.scriptId') {
    return uniqueIds(Array.isArray(item.outputTriggers)
      ? item.outputTriggers.map((trigger: unknown) => (isRecord(trigger) ? trigger.scriptId : undefined))
      : []);
  }
  const dot = field.indexOf('.');
  if (dot < 0) return uniqueIds([item[field]]);
  const parent = item[field.slice(0, dot)];
  return uniqueIds([isRecord(parent) ? parent[field.slice(dot + 1)] : undefined]);
}

/** A copy of `item` with the single-valued credential `field` set to `value`. */
function writeCredentialField<T extends object>(item: T, field: ReferenceField, value: string): T {
  const dot = field.indexOf('.');
  if (dot < 0) return { ...item, [field]: value };
  const parentKey = field.slice(0, dot);
  const parent = (item as Record<string, unknown>)[parentKey];
  return { ...item, [parentKey]: { ...(isRecord(parent) ? parent : {}), [field.slice(dot + 1)]: value } };
}

// ---------------------------------------------------------------------------
// Personal uses of project items (3.7, M2, M5)
// ---------------------------------------------------------------------------

/** Why a personal copy could not be made (3.7). */
export interface SplitPersonalUsesWarning {
  kind: ProjectCredentialKind;
  /** The project item personal items keep using. */
  id: string;
  label: string;
  /** Its own secret is not readable here, or that of the key / identity its copy needs. */
  reason: 'unreadableSecret' | 'dependencyUnreadable';
  /** The item whose secret is not readable (itself, or its dependency). */
  unreadable: { kind: ProjectCredentialKind; id: string };
  /** Personal hosts that use it («Личные хосты (2) используют ключ проекта…»). */
  personalHosts: number;
  /** Every personal item that uses it: hosts, group configs, identities, proxy profiles. */
  personalUses: number;
}

export interface SplitPersonalUsesResult<T extends TeamSyncLocalData> {
  /** The vault after the split; `data` itself when nothing changed. */
  data: T;
  changed: boolean;
  /** Personal copies made (`copyId('personal', sourceId)`), in the order they were added. */
  created: Array<{ kind: ProjectCredentialKind; id: string; sourceId: string }>;
  /** References of personal items switched to a personal copy. */
  switched: number;
  warnings: SplitPersonalUsesWarning[];
}

type SplitFailure = { item: { kind: ProjectCredentialKind; id: string }; cause: { kind: ProjectCredentialKind; id: string } };
/** The id to use, why there is none, or null: keep the reference as it is. */
type SplitResolution = { id: string } | { failure: SplitFailure } | null;

/**
 * 3.7, M2, M5: personal items use only personal items. Every reference of a
 * personal item — a host outside all project groups, a personal group
 * config, an identity or proxy profile no project lists — to a key,
 * identity or proxy profile a project lists switches to its personal copy
 * `copyId('personal', id)`, made here when it is missing (all fields but id
 * and order; an identity's key and a proxy profile's identity go the same
 * way, and the copy points at theirs). Project items are never touched;
 * nothing leaves the device.
 *
 * It also repairs dangling personal references after a failure, both ways:
 * a reference to a missing `copyId('personal', X)` while the listed X is
 * here makes the copy again; a reference to a missing X while its personal
 * copy is here switches to the copy.
 *
 * A secret this device cannot read: no copy, a warning, the reference stays
 * and everything else goes on. `projects`: every project on this device; a
 * project whose list is not in force (no `migration_v1`) is passed with
 * empty members — its group still is not personal. Deterministic: two
 * devices with the same input give the same output. Returns `data` itself
 * when nothing changes (a second run).
 */
export function splitPersonalUses<T extends TeamSyncLocalData>(
  data: T,
  projects: readonly ProjectSpace[],
): SplitPersonalUsesResult<T> {
  const index = indexVault(data);
  const isListed = (kind: ProjectCredentialKind, id: string) => spaceOfCredential(kind, id, projects) !== PERSONAL_SPACE_ID;
  const isPersonalHere = (kind: ProjectCredentialKind, id: string) => index[kind].has(id) && !isListed(kind, id);
  const isPersonalPath = (path: unknown) => !projects.some((project) => isPathInTeamScope(path, project.groupPath));

  // copyId('personal', X) → X for every listed X (to make a missing copy again).
  const listedByCopy: Record<ProjectCredentialKind, Map<string, string>> = {
    keys: new Map(), identities: new Map(), proxyProfiles: new Map(),
  };
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    for (const project of projects) {
      for (const id of project.members?.[kind] ?? []) {
        if (nonEmptyId(id)) listedByCopy[kind].set(copyId(PERSONAL_SPACE_ID, id), id);
      }
    }
  }

  const created: SplitPersonalUsesResult<T>['created'] = [];
  const createdItems: { keys: SSHKey[]; identities: Identity[]; proxyProfiles: ProxyProfile[] } = {
    keys: [], identities: [], proxyProfiles: [],
  };
  const memo = new Map<string, SplitResolution>();

  /** The personal copy of the listed `id`, made here when missing. */
  const personalCopyOf = (kind: ProjectCredentialKind, id: string): SplitResolution => {
    const copy = copyId(PERSONAL_SPACE_ID, id);
    if (index[kind].has(copy)) return isPersonalHere(kind, copy) ? { id: copy } : null;
    const source = index[kind].get(id) as SSHKey | Identity | ProxyProfile;
    const retarget: CopyRetarget = {};
    const dependency = kind === 'identities'
      ? { kind: 'keys' as const, id: (source as Identity).keyId }
      : kind === 'proxyProfiles'
        ? { kind: 'identities' as const, id: (source as ProxyProfile).config?.identityId }
        : null;
    if (dependency && nonEmptyId(dependency.id)) {
      const resolved = resolve(dependency.kind, dependency.id);
      if (resolved) {
        if ('failure' in resolved) return { failure: { item: { kind, id }, cause: resolved.failure.cause } };
        if (kind === 'identities') retarget.keyId = resolved.id;
        else retarget.identityId = resolved.id;
      }
    }
    const item = buildSpaceCopy(kind, source, copy, 'personal', retarget);
    if (hasUnreadableSecret(kind, item)) return { failure: { item: { kind, id }, cause: { kind, id } } };
    (createdItems[kind] as object[]).push(item);
    (index[kind] as Map<string, object>).set(copy, item);
    created.push({ kind, id: copy, sourceId: id });
    return { id: copy };
  };

  function resolve(kind: ProjectCredentialKind, id: string): SplitResolution {
    const key = `${kind}:${id}`;
    if (memo.has(key)) return memo.get(key) as SplitResolution;
    memo.set(key, null);
    let result: SplitResolution = null;
    if (index[kind].has(id)) {
      // Here: a personal item stays; a listed one gives way to its personal copy.
      if (isListed(kind, id)) result = personalCopyOf(kind, id);
    } else {
      // Dangling: the personal copy of the missing item, or the missing copy of a listed item.
      const copy = copyId(PERSONAL_SPACE_ID, id);
      const original = listedByCopy[kind].get(id);
      if (isPersonalHere(kind, copy)) result = { id: copy };
      else if (original !== undefined && index[kind].has(original)) result = personalCopyOf(kind, original);
    }
    memo.set(key, result);
    return result;
  }

  const resolveKind = (target: ReferenceTargetKind, id: string): ProjectCredentialKind | null => {
    if (target === 'snippets') return null;
    if (target !== 'credential') return target;
    for (const kind of ['identities', 'keys'] as const) {
      if (index[kind].has(id) || index[kind].has(copyId(PERSONAL_SPACE_ID, id)) || listedByCopy[kind].has(id)) return kind;
    }
    return null;
  };

  let switched = 0;
  const failures = new Map<string, { failure: SplitFailure; hosts: number; all: number }>();
  const splitItem = <I extends object>(item: I, sourceKind: ReferenceSourceKind): I => {
    let next = item;
    for (const { field, target } of credentialFieldsOf(sourceKind)) {
      const [value] = readReferenceIds(item as Record<string, unknown>, field);
      if (value === undefined) continue;
      const kind = resolveKind(target, value);
      const resolved = kind ? resolve(kind, value) : null;
      if (!resolved) continue;
      if ('failure' in resolved) {
        const key = `${resolved.failure.item.kind}:${resolved.failure.item.id}`;
        const entry = failures.get(key) ?? { failure: resolved.failure, hosts: 0, all: 0 };
        entry.all += 1;
        if (sourceKind === 'hosts') entry.hosts += 1;
        failures.set(key, entry);
        continue;
      }
      if (resolved.id === value) continue;
      next = writeCredentialField(next, field, resolved.id);
      switched += 1;
    }
    return next;
  };

  /** `items` with `map` applied; `items` itself when no item changes. */
  const mapItems = <I extends object>(items: I[] | undefined, map: (item: I) => I): I[] | undefined => {
    if (!Array.isArray(items)) return items;
    let any = false;
    const out = items.map((item) => {
      const next = isRecord(item) ? map(item) : item;
      if (next !== item) any = true;
      return next;
    });
    return any ? out : items;
  };

  const hosts = mapItems(data.hosts, (host) => (isPersonalPath(host.group) ? splitItem(host, 'hosts') : host));
  const groupConfigs = mapItems(data.groupConfigs, (config) =>
    (isPersonalPath(config.path) ? splitItem(config, 'groupConfigs') : config));
  const identities = mapItems(data.identities, (identity) =>
    (isListed('identities', identity.id) ? identity : splitItem(identity, 'identities')));
  const proxyProfiles = mapItems(data.proxyProfiles, (profile) =>
    (isListed('proxyProfiles', profile.id) ? profile : splitItem(profile, 'proxyProfiles')));

  const warnings: SplitPersonalUsesWarning[] = [...failures.values()].map(({ failure, hosts: personalHosts, all }) => ({
    kind: failure.item.kind,
    id: failure.item.id,
    label: labelOf(failure.item.kind, index[failure.item.kind].get(failure.item.id)),
    reason: failure.cause.kind === failure.item.kind && failure.cause.id === failure.item.id
      ? 'unreadableSecret'
      : 'dependencyUnreadable',
    unreadable: failure.cause,
    personalHosts,
    personalUses: all,
  }));
  const unchanged = hosts === data.hosts && groupConfigs === data.groupConfigs
    && identities === data.identities && proxyProfiles === data.proxyProfiles && created.length === 0;
  if (unchanged) return { data, changed: false, created: [], switched: 0, warnings };

  const appended = <I>(items: I[] | undefined, extra: I[]): I[] | undefined =>
    (extra.length > 0 ? [...(items ?? []), ...extra] : items);
  const nextIdentities = appended(identities, createdItems.identities);
  const nextProxyProfiles = appended(proxyProfiles, createdItems.proxyProfiles);
  const next: T = {
    ...data,
    hosts: hosts as Host[],
    keys: appended(data.keys, createdItems.keys) as SSHKey[],
    ...(groupConfigs !== undefined ? { groupConfigs } : {}),
    ...(nextIdentities !== undefined ? { identities: nextIdentities } : {}),
    ...(nextProxyProfiles !== undefined ? { proxyProfiles: nextProxyProfiles } : {}),
  };
  return { data: next, changed: true, created, switched, warnings };
}

// ---------------------------------------------------------------------------
// Cross-space references (3.6 п. 6, 3.12)
// ---------------------------------------------------------------------------

/** What the user can do about a foreign reference (3.6, 3.12). */
export type ForeignReferenceAction = 'addToProject' | 'unlink' | 'copyScriptToProject';

export type CrossSpaceVerdict =
  /** The item is in the outgoing slice: fine. */
  | 'inSlice'
  /** The item is nowhere here: a warning, the round goes on; a listed id is a reason to pull. */
  | 'dangling'
  /** The item is here but not the project's (personal, another project's): the round is skipped (`foreignCredentials`). */
  | 'foreign'
  /** A copy another device of yours made for this project (3.6 п. 6): it is simply listed, no new copy. */
  | 'recognizedCopy';

export interface CrossSpaceReference {
  sourceKind: ReferenceSourceKind;
  /** Host, identity or proxy id; the path of a group config. */
  sourceId: string;
  sourceLabel: string;
  field: ReferenceField;
  /** The kind the target was found as (`credential`: a plugin credential found nowhere). */
  targetKind: ReferenceTargetKind;
  targetId: string;
  verdict: CrossSpaceVerdict;
  /** dangling: the id is listed for the round (a reason to pull, 3.13 п. 11). */
  listed?: boolean;
  /** foreign / recognizedCopy: where the target lives. */
  targetSpace?: SpaceId;
  targetLabel?: string;
  /**
   * foreign: the project has an active removal record for the target, or
   * for what adding it would share (its copy, the key or identity it brings
   * along, the item it is a copy of; 3.13): only «Снять ссылку».
   */
  removed?: boolean;
  /** foreign, removed: the removed item the target would bring along, when it is not the target itself (A3b fix r3). */
  removedVia?: string;
  /** foreign: what the user can do. */
  actions?: ForeignReferenceAction[];
  /** recognizedCopy: the item here it is the copy of. */
  copyOf?: string;
}

export interface CrossSpaceReferences {
  inSlice: CrossSpaceReference[];
  dangling: CrossSpaceReference[];
  foreign: CrossSpaceReference[];
  recognizedCopies: CrossSpaceReference[];
}

export interface CrossSpaceReferenceOptions {
  /** Every project on this device (the space of a foreign item); default: the project alone. */
  projects?: readonly ProjectSpace[];
  /** Listed for the round (`effectiveMembers`); default: the project's list. */
  members?: Partial<CredentialIdLists> | null;
  /** Ids with an active removal record of this project (journal, file, cache; 3.13). */
  removedIds?: Partial<Record<ProjectCredentialKind, Iterable<string>>>;
}

const sourceLabelOf = (kind: ReferenceSourceKind, item: Record<string, unknown>): string => {
  const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
  if (kind === 'groupConfigs') return text(item.path) ?? '?';
  if (kind === 'hosts') return text(item.label) ?? text(item.hostname) ?? text(item.id) ?? '?';
  return labelOf(kind, item);
};

/**
 * 3.6 п. 6, the round's last line before every upload: every reference of
 * the OUTGOING slice — its hosts, group configs, identities and proxy
 * profiles (`PROJECT_REFERENCE_FIELDS`) — sorted into:
 * - `inSlice`: the target is in the outgoing slice;
 * - `dangling`: the target is nowhere here (warning; `listed` = a reason to
 *   pull);
 * - `foreign`: the target is here but not in the slice — personal, another
 *   project's, a personal script or one in another project's package. The
 *   actions: «Добавить в проект» / «Скопировать скрипт в проект» and
 *   «Снять ссылку»; only «Снять ссылку» for an id with an active removal
 *   record of this project (a removed key is never shared again);
 * - `recognizedCopies`: the target is `projectCopyId(uid, X, hash X)` of an
 *   item X here, made by another device of yours, and no project lists it:
 *   it is listed, no new copy (edge case 71).
 * Jump hosts are not part of it (3.10: allowed, `listTeamOutOfScopeReferences`).
 * Each (source, field, target) is reported once, in slice order.
 */
export function findCrossSpaceReferences(
  outgoing: Partial<SyncPayload>,
  data: TeamSyncLocalData,
  project: ProjectSpace,
  options: CrossSpaceReferenceOptions = {},
): CrossSpaceReferences {
  const projects = options.projects?.some((entry) => entry.id === project.id)
    ? options.projects
    : [project, ...(options.projects ?? [])];
  const others = projects.filter((entry) => entry.id !== project.id);
  const roundMembers = options.members ?? project.members;
  // A3b (3.13): the removed ids, and the personal copies that stand for them (A3b fix r3).
  const removedOrigin = removedIdResolver(options.removedIds);
  const isRemoved = (kind: ProjectCredentialKind, id: string) => removedOrigin(kind, id) !== null;
  const anyRemoved = PROJECT_CREDENTIAL_KINDS.some((kind) => [...(options.removedIds?.[kind] ?? [])].length > 0);
  const sliceIds: Record<SpaceCopyKind, Set<string>> = {
    keys: new Set(arrayOf(outgoing?.keys).map((item) => item.id)),
    identities: new Set(arrayOf(outgoing?.identities).map((item) => item.id)),
    proxyProfiles: new Set(arrayOf(outgoing?.proxyProfiles).map((item) => item.id)),
    snippets: new Set(arrayOf(outgoing?.snippets).map((item) => item.id)),
  };
  const index = indexVault(data);
  const groupScope = projectGroupScope(project, projects);
  const hashScope: ProjectItemHashScope = {
    ...groupScope,
    hostIds: arrayOf(data.hosts).filter((host) => inProjectGroup(host.group, groupScope)).map((host) => host.id),
  };
  const copySourceOf = recognizedCopySources(index, project.uid, hashScope);

  const result: CrossSpaceReferences = { inSlice: [], dangling: [], foreign: [], recognizedCopies: [] };
  const seen = new Set<string>();
  const resolveTarget = (target: ReferenceTargetKind, id: string): ReferenceTargetKind => {
    if (target !== 'credential') return target;
    if (sliceIds.identities.has(id)) return 'identities';
    if (sliceIds.keys.has(id)) return 'keys';
    if (index.identities.has(id)) return 'identities';
    if (index.keys.has(id)) return 'keys';
    return 'credential';
  };

  const check = (sourceKind: ReferenceSourceKind, item: Record<string, unknown>) => {
    const sourceId = sourceKind === 'groupConfigs' ? normalizeTeamGroupPath(item.path) : item.id;
    if (!nonEmptyId(sourceId)) return;
    const sourceLabel = sourceLabelOf(sourceKind, item);
    for (const { field, target } of PROJECT_REFERENCE_FIELDS[sourceKind]) {
      for (const targetId of readReferenceIds(item, field)) {
        const key = `${sourceKind}:${sourceId}:${field}:${targetId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const targetKind = resolveTarget(target, targetId);
        const base = { sourceKind, sourceId, sourceLabel, field, targetKind, targetId };
        if (targetKind !== 'credential' && sliceIds[targetKind].has(targetId)) {
          result.inSlice.push({ ...base, verdict: 'inSlice' });
          continue;
        }
        const here = targetKind === 'credential' ? undefined : (index[targetKind].get(targetId) as object | undefined);
        if (!here) {
          const listed = targetKind === 'snippets'
            ? false
            : targetKind === 'credential'
              ? isListedIn(roundMembers, 'identities', targetId) || isListedIn(roundMembers, 'keys', targetId)
              : isListedIn(roundMembers, targetKind, targetId);
          result.dangling.push({ ...base, verdict: 'dangling', listed });
          continue;
        }
        const targetLabel = labelOf(targetKind as SpaceCopyKind, here);
        if (targetKind === 'snippets') {
          result.foreign.push({
            ...base,
            verdict: 'foreign',
            targetSpace: spaceOfPath((here as Snippet).package, projects),
            targetLabel,
            removed: false,
            actions: ['copyScriptToProject', 'unlink'],
          });
          continue;
        }
        const kind = targetKind as ProjectCredentialKind;
        const targetSpace = isListedIn(roundMembers, kind, targetId) ? project.id : spaceOfCredential(kind, targetId, others);
        const removedRef = (removedVia?: string): CrossSpaceReference => ({
          ...base, verdict: 'foreign', targetSpace, targetLabel, removed: true, actions: ['unlink'], ...(removedVia ? { removedVia } : {}),
        });
        if (isRemoved(kind, targetId)) {
          result.foreign.push(removedRef());
          continue;
        }
        /**
         * A3b (3.13, 7.2; fix r3): what «Добавить в проект» (or listing a
         * copy) of the target would share that stands for a removed item —
         * its copy, the key or identity it brings along, the item it is a
         * copy of (`removedCopiesOfAdd`); null: nothing. The label names the
         * removed item when it is not the target itself.
         */
        const removedShare = (request: string): { via?: string } | null => {
          if (!anyRemoved || targetSpace === project.id) return null;
          const [hit] = removedCopiesOfAdd(data, { ...project, members: roundMembers }, { kind, id: request }, projects, isRemoved);
          if (!hit) return null;
          if (hit.kind === kind && (hit.sourceId === targetId || hit.id === targetId)) return {};
          const source = index[hit.kind].get(hit.removedId ?? hit.sourceId) ?? index[hit.kind].get(hit.sourceId);
          return { via: source ? labelOf(hit.kind, source) : hit.removedId ?? hit.sourceId };
        };
        const copyOf = targetSpace === PERSONAL_SPACE_ID ? copySourceOf(kind, targetId) : null;
        if (copyOf !== null) {
          // A copy another device of yours made — of a removed item, or bringing one along: never simply listed.
          const share = anyRemoved ? (isRemoved(kind, copyOf) ? {} : removedShare(copyOf)) : null;
          if (share) {
            result.foreign.push(removedRef(share.via));
            continue;
          }
          result.recognizedCopies.push({ ...base, verdict: 'recognizedCopy', targetSpace, targetLabel, copyOf });
          continue;
        }
        const share = removedShare(targetId);
        if (share) {
          result.foreign.push(removedRef(share.via));
          continue;
        }
        result.foreign.push({
          ...base, verdict: 'foreign', targetSpace, targetLabel, removed: false, actions: ['addToProject', 'unlink'],
        });
      }
    }
  };

  for (const host of arrayOf(outgoing?.hosts)) if (isRecord(host)) check('hosts', host);
  for (const config of arrayOf(outgoing?.groupConfigs)) if (isRecord(config)) check('groupConfigs', config);
  for (const identity of arrayOf(outgoing?.identities)) if (isRecord(identity)) check('identities', identity);
  for (const profile of arrayOf(outgoing?.proxyProfiles)) if (isRecord(profile)) check('proxyProfiles', profile);
  return result;
}

// ---------------------------------------------------------------------------
// The credentials of a project file against this device (3.4, 3.4a)
// ---------------------------------------------------------------------------

export interface FileCredentialEntry {
  kind: ProjectCredentialKind;
  id: string;
  label: string;
}

export interface FileCredentialClassification {
  /** Already listed in this project here. */
  listed: CredentialIdLists;
  /** Not here at all: listed from now on (3.3.3, PS-COLL-1). */
  newMembers: CredentialIdLists;
  /** Personal here with the same content: listed from now on; personal uses split by 3.7 (3.4a). */
  adopted: CredentialIdLists;
  /** Personal here with other content: `idCollision`, yours is never overwritten (3.4a). */
  collisions: FileCredentialEntry[];
  /** Listed in another project here: `idInOtherProject` (3.4). */
  inOtherProject: Array<FileCredentialEntry & { projectId: ClowderProjectId }>;
  /** Why the round is skipped (nothing applied, nothing sent), or null. */
  skip: 'idInOtherProject' | 'idCollision' | null;
}

/**
 * 3.4 / 3.4a: every key, identity and proxy profile id the project file
 * brings, against this device:
 * - listed in ANOTHER project here → `idInOtherProject` (the round of this
 *   project is skipped; the way out is «Отделить копию», A4);
 * - listed in this project → `listed`;
 * - not here → `newMembers`;
 * - personal here with the same `projectItemHash` → `adopted`;
 * - personal here with another hash → `idCollision` (the round is skipped;
 *   your item is never overwritten).
 * `idInOtherProject` wins over `idCollision`. Pass the file's view
 * (`projectFileView`): the hashes compare readable secrets.
 */
export function classifyFileCredentials(
  file: Partial<SyncPayload> | null | undefined,
  data: TeamSyncLocalData,
  project: Pick<ProjectSpace, 'id' | 'members'>,
  projects: readonly Pick<ProjectSpace, 'id' | 'members'>[],
): FileCredentialClassification {
  const index = indexVault(data);
  const result: FileCredentialClassification = {
    listed: emptyCredentialIdLists(),
    newMembers: emptyCredentialIdLists(),
    adopted: emptyCredentialIdLists(),
    collisions: [],
    inOtherProject: [],
    skip: null,
  };
  const others = projects.filter((entry) => entry.id !== project.id);
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    for (const [id, item] of firstById(arrayOf(file?.[kind] as Array<{ id: string }> | undefined))) {
      const label = labelOf(kind, item);
      const elsewhere = spaceOfCredential(kind, id, others);
      if (elsewhere !== PERSONAL_SPACE_ID) {
        result.inOtherProject.push({ kind, id, label, projectId: elsewhere });
        continue;
      }
      if (isListedIn(project.members, kind, id)) {
        result.listed[kind].push(id);
        continue;
      }
      const local = index[kind].get(id) as object | undefined;
      if (!local) {
        result.newMembers[kind].push(id);
        continue;
      }
      if (itemHash(kind, local) === itemHash(kind, item)) result.adopted[kind].push(id);
      else result.collisions.push({ kind, id, label });
    }
  }
  result.skip = result.inOtherProject.length > 0 ? 'idInOtherProject' : result.collisions.length > 0 ? 'idCollision' : null;
  return result;
}

// ---------------------------------------------------------------------------
// Group checks (3.2, 3.15)
// ---------------------------------------------------------------------------

export type ProjectGroupConflictReason =
  /** The same group as another project. */
  | 'sameGroup'
  /** Under another project's group. */
  | 'insideOtherProject'
  /** Holds another project's group. */
  | 'containsOtherProject';

/** A conflict with another project's group (3.2). */
export interface ProjectGroupConflict {
  ok: false;
  reason: ProjectGroupConflictReason;
  groupPath: string;
  otherProjectId: ClowderProjectId;
  otherGroupPath: string;
}

export type ProjectGroupCheck =
  | { ok: true; groupPath: string }
  | { ok: false; reason: 'noGroup' | 'notTopLevel'; groupPath: string }
  | ProjectGroupConflict;

/** True when the check failed on another project's group (not on a missing or nested path). */
export const isProjectGroupConflict = (check: ProjectGroupCheck): check is ProjectGroupConflict =>
  check.ok === false && check.reason !== 'noGroup' && check.reason !== 'notTopLevel';

/**
 * 3.2, `checkProjectGroups`: a project group must not be the group of
 * another project on this device, lie under it, or hold it ("Infra" and
 * "Infra2" are neighbours: fine). `projectId` is the project the group is
 * for (its own entry is skipped); `requireTopLevel` for the group of a new
 * project (a path without `/`; Freedom keeps its path).
 */
export function checkProjectGroups(
  groupPath: unknown,
  projects: readonly ProjectGroupEntry[],
  options: { projectId?: string; requireTopLevel?: boolean } = {},
): ProjectGroupCheck {
  const path = normalizeTeamGroupPath(groupPath);
  if (!path) return { ok: false, reason: 'noGroup', groupPath: '' };
  if (options.requireTopLevel && path.includes('/')) return { ok: false, reason: 'notTopLevel', groupPath: path };
  for (const other of projects) {
    if (options.projectId !== undefined && other.id === options.projectId) continue;
    const otherPath = normalizeTeamGroupPath(other.groupPath);
    if (!otherPath) continue;
    const conflict = (reason: ProjectGroupConflictReason): ProjectGroupCheck =>
      ({ ok: false, reason, groupPath: path, otherProjectId: other.id, otherGroupPath: otherPath });
    if (otherPath === path) return conflict('sameGroup');
    if (isPathInTeamScope(path, otherPath)) return conflict('insideOtherProject');
    if (isPathInTeamScope(otherPath, path)) return conflict('containsOtherProject');
  }
  return { ok: true, groupPath: path };
}

const parentPathOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

const remapUnder = (path: string, from: string, to: string): string =>
  (path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : path);

export type ProjectGroupMoveCheck =
  /** Allowed; `follows`: project groups that follow the rename (P4a). */
  | { ok: true; follows: Array<{ projectId: ClowderProjectId; from: string; to: string }> }
  /** A project group would end up under another group: refused (3.15, «Группа целиком»). */
  | { ok: false; reason: 'projectGroupMoved'; projectId: ClowderProjectId; groupPath: string; newGroupPath: string }
  /** A project group would conflict with another project's (3.2). */
  | {
      ok: false;
      reason: ProjectGroupConflictReason;
      projectId: ClowderProjectId;
      groupPath: string;
      newGroupPath: string;
      otherProjectId: ClowderProjectId;
      otherGroupPath: string;
    };

/**
 * 3.2 / 3.15 for a rename or move of any group `from` → `to`: every project
 * group at or under `from` (its root itself, or a group whose subtree holds
 * it) moves with it.
 * - the new path of each must pass `checkProjectGroups` against the other
 *   projects (also moved) — e.g. a personal group holding Freedom's group
 *   moved into "Проект 2": refused;
 * - and the move must keep the parent: a rename in place follows (P4a); a
 *   group holding a project group moved under another group, or out of its
 *   parent, is refused («перенос в другой проект или под другую группу
 *   запрещён», read strictly).
 * Groups that hold no project group are not checked here (their hosts:
 * 3.15 dialogs).
 */
export function checkProjectGroupMove(
  from: unknown,
  to: unknown,
  projects: readonly ProjectGroupEntry[],
): ProjectGroupMoveCheck {
  const source = normalizeTeamGroupPath(from);
  const target = normalizeTeamGroupPath(to);
  if (!source || !target || source === target) return { ok: true, follows: [] };
  const follows = projects.flatMap((project) => {
    const root = normalizeTeamGroupPath(project.groupPath);
    return root && isPathInTeamScope(root, source)
      ? [{ projectId: project.id, from: root, to: remapUnder(root, source, target) }]
      : [];
  });
  if (follows.length === 0) return { ok: true, follows };
  const after = projects.map((project) => ({
    id: project.id,
    groupPath: follows.find((entry) => entry.projectId === project.id)?.to ?? project.groupPath,
  }));
  for (const entry of follows) {
    const check = checkProjectGroups(entry.to, after, { projectId: entry.projectId });
    if (isProjectGroupConflict(check)) {
      return {
        ok: false,
        reason: check.reason,
        projectId: entry.projectId,
        groupPath: entry.from,
        newGroupPath: entry.to,
        otherProjectId: check.otherProjectId,
        otherGroupPath: check.otherGroupPath,
      };
    }
  }
  if (parentPathOf(source) !== parentPathOf(target)) {
    const [first] = follows;
    return { ok: false, reason: 'projectGroupMoved', projectId: first.projectId, groupPath: first.from, newGroupPath: first.to };
  }
  return { ok: true, follows };
}

export type ProjectFileGroupCheck =
  | { ok: true; groupPath: string }
  | {
      ok: false;
      code: 'projectGroupConflict';
      reason: ProjectGroupConflictReason;
      groupPath: string;
      otherProjectId: ClowderProjectId;
      otherGroupPath: string;
    };

/**
 * 3.2, in every round: the group of the project file (after `renamedFrom`:
 * a file still named after the group this device renamed is this group)
 * against the other projects here. A conflict is `projectGroupConflict`:
 * the round is skipped — no N5 or R6 question, no «Переключиться» (any
 * answer would mix two projects). An untagged file is this project's group.
 */
export function checkProjectFileGroup(
  file: unknown,
  project: ProjectGroupEntry,
  projects: readonly ProjectGroupEntry[],
  renamedFrom?: string | null,
): ProjectFileGroupCheck {
  const own = normalizeTeamGroupPath(project.groupPath);
  const tag = readTeamGroupPathFromPayload(file);
  const renamed = normalizeTeamGroupPath(renamedFrom);
  const groupPath = !tag || (renamed && tag === renamed) ? own : tag;
  if (!groupPath) return { ok: true, groupPath: '' };
  const check = checkProjectGroups(groupPath, projects, { projectId: project.id });
  if (!isProjectGroupConflict(check)) return { ok: true, groupPath };
  return {
    ok: false,
    code: 'projectGroupConflict',
    reason: check.reason,
    groupPath,
    otherProjectId: check.otherProjectId,
    otherGroupPath: check.otherGroupPath,
  };
}

// ---------------------------------------------------------------------------
// The project slice in the sync pipeline (A2b: 3.19 P5-K, P1-K…P4-K, 3.19a)
// ---------------------------------------------------------------------------

/** The ids of the keys, identities and proxy profiles of a payload, per kind. */
export function credentialIdsOf(payload: Partial<SyncPayload> | null | undefined): CredentialIdLists {
  return {
    keys: credentialIdsIn(payload, 'keys'),
    identities: credentialIdsIn(payload, 'identities'),
    proxyProfiles: credentialIdsIn(payload, 'proxyProfiles'),
  };
}

/** Ids per credential kind, as sets (anything iterable per kind). */
export type CredentialIdSources = Partial<Record<ProjectCredentialKind, Iterable<string>>>;

/** The union of several id lists, per kind, in order. */
export function unionCredentialIds(...sources: ReadonlyArray<CredentialIdSources | null | undefined>): CredentialIdLists {
  const out = emptyCredentialIdLists();
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    out[kind] = uniqueIds(sources.flatMap((source) => [...(source?.[kind] ?? [])]));
  }
  return out;
}

/** True when both lists hold the same ids per kind (order ignored). */
export function sameCredentialIds(a: Partial<CredentialIdLists> | null | undefined, b: Partial<CredentialIdLists> | null | undefined): boolean {
  return PROJECT_CREDENTIAL_KINDS.every((kind) => {
    const left = new Set(a?.[kind] ?? []);
    const right = new Set(b?.[kind] ?? []);
    return left.size === right.size && [...left].every((id) => right.has(id));
  });
}

/**
 * The outgoing slice of a project as the project file carries it (3.19
 * P5-K): `selectProjectSlice` with the round's members and the scripts 3.12
 * allows (`sources`), seen by `projectFileView` — no `order`, no device
 * fields (host device fields, the passphrase of a key by path, snippet
 * targets outside the project). `syncedAt` stamps the new file version.
 */
export function projectOutgoingSlice(
  data: TeamSyncLocalData,
  scope: ProjectGroupScope,
  members: Partial<CredentialIdLists> | null | undefined,
  sources: ProjectScriptSources,
  syncedAt: number,
): TeamSyncPayload {
  const { teamGroupPath: _tag, ...collections } = selectProjectSlice(data, scope, members, sources);
  return projectFileView({ ...collections, syncedAt }, scope);
}

/**
 * Fork (clowder projects, compat-1, 3.12 next to Clowder 1.0.0): the upload
 * (a project view: its snippets carry only targets inside the project) plus
 * the outside targets and target groups that the project file's version of
 * the same snippet carries and that are not this device's — a teammate's on
 * 1.0.0, on his own hosts and groups, which his 1.0.0 merge would otherwise
 * delete after every upload from here. Never this device's own (a host it,
 * or the file, holds; a group path it has, or one inside the project), so
 * its own outside targets still leave (5.3); nothing the file lacks is
 * added. Only for the upload: the round compares the views without them.
 */
export function withFileSnippetTargets<T extends Partial<SyncPayload>>(
  payload: T,
  data: TeamSyncLocalData,
  scope: ProjectGroupScope,
  file: Partial<SyncPayload> | null | undefined,
): T {
  const versions = firstById(arrayOf(file?.snippets));
  if (versions.size === 0) return payload;
  const knownHosts = new Set([...arrayOf(data.hosts), ...arrayOf(file?.hosts)]
    .filter((host) => isRecord(host)).map((host) => host.id));
  const ownGroups = new Set<string>();
  const addGroup = (path: unknown) => {
    let current = normalizeTeamGroupPath(path);
    while (current) {
      ownGroups.add(current);
      current = current.includes('/') ? current.slice(0, current.lastIndexOf('/')) : '';
    }
  };
  arrayOf(data.customGroups).forEach(addGroup);
  arrayOf(data.hosts).forEach((host) => addGroup(host?.group));
  arrayOf(data.groupConfigs).forEach((config) => addGroup(config?.path));
  let changed = false;
  const snippets = arrayOf(payload.snippets).map((snippet) => {
    const version = isRecord(snippet) ? versions.get(snippet.id) : undefined;
    if (!version) return snippet;
    const targets = arrayOf(snippet.targets);
    const groups = arrayOf(snippet.targetGroups);
    const foreignTargets = arrayOf(version.targets).filter((id) => typeof id === 'string'
      && !knownHosts.has(id) && !targets.includes(id));
    const foreignGroups = arrayOf(version.targetGroups).filter((path) => typeof path === 'string'
      && !inProjectGroup(path, scope) && !ownGroups.has(normalizeTeamGroupPath(path)) && !groups.includes(path));
    if (foreignTargets.length === 0 && foreignGroups.length === 0) return snippet;
    changed = true;
    return {
      ...snippet,
      ...(foreignTargets.length > 0 ? { targets: [...targets, ...new Set(foreignTargets)] } : {}),
      ...(foreignGroups.length > 0 ? { targetGroups: [...groups, ...new Set(foreignGroups)] } : {}),
    };
  });
  return changed ? { ...payload, snippets } as T : payload;
}

/** `ids` without `drop`, per kind. */
export function minusCredentialIds(
  ids: Partial<CredentialIdLists> | null | undefined,
  drop: Partial<CredentialIdLists> | null | undefined,
): CredentialIdLists {
  const out = emptyCredentialIdLists();
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    const dropped = new Set(drop?.[kind] ?? []);
    out[kind] = uniqueIds(ids?.[kind] ?? []).filter((id) => !dropped.has(id));
  }
  return out;
}

/**
 * The project manager's last line refused an upload (3.19 P5-K): a key,
 * identity or proxy profile in it is outside the allowed set (the list ∪
 * the file merged into this upload ∪ the stored base). Nothing is uploaded.
 */
export class ProjectForeignItemError extends Error {
  readonly items: ReadonlyArray<{ kind: ProjectCredentialKind; id: string }>;

  constructor(items: ReadonlyArray<{ kind: ProjectCredentialKind; id: string }>) {
    super(`Project upload refused: ${items.length} item(s) are not listed in the project (${
      items.slice(0, 5).map((item) => `${item.kind}:${item.id}`).join(', ')})`);
    this.name = 'ProjectForeignItemError';
    this.items = items;
  }
}

export const isProjectForeignItemError = (error: unknown): error is ProjectForeignItemError =>
  error instanceof ProjectForeignItemError
  || (Boolean(error) && typeof error === 'object' && (error as { name?: unknown }).name === 'ProjectForeignItemError');

/**
 * The project manager's last line, right before encryption (3.19 P5-K):
 * the upload is `projectFileView(payload)`, and every key, identity and
 * proxy profile in it must be in one of `allowed` — the project's list, the
 * ids of the file this upload merged with (`prepareMergePayloads`) and the
 * ids of the stored base. Anything else throws `ProjectForeignItemError`:
 * nothing leaves, even when the round made a mistake. An item without an id
 * is never allowed. Fork (compat-1): an outside snippet target stays only
 * when the same snippet already has it in one of `keepTargetsFrom` (the
 * file this upload was checked against or merged with).
 */
export function projectOutgoingPayload(
  payload: Partial<SyncPayload>,
  scope: ProjectGroupScope,
  allowed: ReadonlyArray<CredentialIdSources | null | undefined>,
  keepTargetsFrom: ReadonlyArray<Partial<SyncPayload> | null | undefined> = [],
): TeamSyncPayload {
  const view = projectFileView(payload, scope, keepTargetsFrom.length > 0 ? { keepTargetsFrom } : {});
  const ids = unionCredentialIds(...allowed);
  const foreign: Array<{ kind: ProjectCredentialKind; id: string }> = [];
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    const set = new Set(ids[kind]);
    for (const item of arrayOf(view[kind] as Array<{ id?: unknown }>)) {
      if (!nonEmptyId(item?.id) || !set.has(item.id)) foreign.push({ kind, id: String(item?.id ?? '') });
    }
  }
  if (foreign.length > 0) throw new ProjectForeignItemError(foreign);
  return view;
}

type CredentialCollections = Pick<SyncPayload, 'keys' | 'identities' | 'proxyProfiles'> & {
  identities: Identity[];
  proxyProfiles: ProxyProfile[];
};

const credentialPayload = (payload: Partial<SyncPayload> | null | undefined): SyncPayload => ({
  hosts: [],
  keys: arrayOf(payload?.keys),
  identities: arrayOf(payload?.identities),
  proxyProfiles: arrayOf(payload?.proxyProfiles),
  snippets: [],
  customGroups: [],
  syncedAt: typeof payload?.syncedAt === 'number' ? payload.syncedAt : 0,
  ...(payload?.syncMeta ? { syncMeta: payload.syncMeta } : {}),
});

/**
 * P1-K / P3-K: the keys, identities and proxy profiles of a project after a
 * pull. Content is three-way against `contentBase` (the agreed base, else
 * the stored one) — changed only here: yours; only in the file: the file's;
 * both: yours — and an item neither base knows takes the file's version, as
 * for hosts. Presence: a pull never removes one (P1-K: absence in the file
 * is no deletion; 1.0.0 drops keys no host uses). Every item of both sides
 * is kept, in merge order.
 * Fork (clowder server, B4): `itemMerge` (a server project): an item changed
 * on both sides goes through rule K instead of «yours».
 */
export function resolveProjectPullCredentials(
  local: Partial<SyncPayload>,
  remote: Partial<SyncPayload>,
  contentBase: Partial<SyncPayload> | null | undefined,
  itemMerge?: (collection: ProjectCredentialKind, key: string, base: unknown, local: unknown, remote: unknown) => unknown,
): CredentialCollections {
  const merged = mergeSyncPayloads(
    contentBase ? credentialPayload(contentBase) : null,
    credentialPayload(local),
    credentialPayload(remote),
  ).payload;
  const resolve = <T extends { id: string }>(kind: ProjectCredentialKind): T[] => {
    const mine = firstById(arrayOf(local?.[kind] as unknown as T[] | undefined));
    const theirs = firstById(arrayOf(remote?.[kind] as unknown as T[] | undefined));
    const mergedItems = firstById(arrayOf(merged[kind] as unknown as T[] | undefined));
    const based = firstById(arrayOf(contentBase?.[kind] as unknown as T[] | undefined));
    const known = new Set(based.keys());
    const out: T[] = [];
    const seen = new Set<string>();
    for (const id of [...mergedItems.keys(), ...mine.keys(), ...theirs.keys()]) {
      if (seen.has(id)) continue;
      seen.add(id);
      const own = mine.get(id);
      const file = theirs.get(id);
      const result = mergedItems.get(id);
      const before = based.get(id);
      if (own !== undefined && file !== undefined && itemMerge && before !== undefined && changedOnBothSides(before, own, file)) {
        out.push(itemMerge(kind, id, before, own, file) as T);
      } else if (own !== undefined && file !== undefined) out.push(known.has(id) ? (result ?? file) : file);
      else if (own !== undefined) out.push(result ?? own);
      else if (file !== undefined) out.push(result ?? file);
    }
    return out;
  };
  return {
    keys: resolve<SSHKey>('keys'),
    identities: resolve<Identity>('identities'),
    proxyProfiles: resolve<ProxyProfile>('proxyProfiles'),
  };
}

/**
 * P2-K: the credentials of an upload — the outgoing ones, plus every key,
 * identity and proxy profile of the project file (`file`, its view) that the
 * upload lacks, unchanged. Only a removal (3.13, `removed`; A3b) keeps a file
 * item out. Without a file of this group: the outgoing ones.
 */
export function carryProjectFileCredentials(
  outgoing: Partial<SyncPayload>,
  file: Partial<SyncPayload> | null | undefined,
  removed?: CredentialIdSources | null,
): CredentialCollections {
  const carry = <T extends { id: string }>(kind: ProjectCredentialKind): T[] => {
    const own = arrayOf(outgoing?.[kind] as unknown as T[] | undefined);
    const present = new Set(own.map((item) => item?.id));
    const skip = new Set(removed?.[kind] ?? []);
    const extra = [...firstById(arrayOf(file?.[kind] as unknown as T[] | undefined)).values()]
      .filter((item) => !present.has(item.id) && !skip.has(item.id));
    return extra.length > 0 ? [...own, ...extra] : own;
  };
  return {
    keys: carry<SSHKey>('keys'),
    identities: carry<Identity>('identities'),
    proxyProfiles: carry<ProxyProfile>('proxyProfiles'),
  };
}

/**
 * Apply (3.19 P5-K, 3.8): every key, identity and proxy profile of the
 * project's payload (`incoming`, a view) upserted by id into this device's
 * vault — never one removed (P1-K). An incoming item keeps this device's
 * own fields (`mergeProjectDeviceFields`: its `order`, the passphrase of a
 * key by path); the vault order is kept, new items come last.
 */
export function upsertProjectCredentials(
  local: Pick<TeamSyncLocalData, 'keys' | 'identities' | 'proxyProfiles'>,
  incoming: Partial<SyncPayload>,
): CredentialCollections {
  const upsert = <T extends { id: string }>(kind: ProjectCredentialKind, items: readonly T[] | undefined): T[] => {
    const incomingById = firstById(arrayOf(incoming?.[kind] as unknown as T[] | undefined));
    const emitted = new Set<string>();
    const out: T[] = [];
    for (const item of arrayOf(items)) {
      const id = isRecord(item) ? item.id : undefined;
      const next = nonEmptyId(id) ? incomingById.get(id) : undefined;
      if (next === undefined) {
        out.push(item);
        continue;
      }
      if (emitted.has(id as string)) continue;
      emitted.add(id as string);
      out.push(mergeDeviceFields(kind, next, item, undefined) as T);
    }
    for (const [id, item] of incomingById) {
      if (!emitted.has(id)) out.push(mergeDeviceFields(kind, item, null, undefined) as T);
    }
    return out;
  };
  return {
    keys: upsert<SSHKey>('keys', local.keys),
    identities: upsert<Identity>('identities', local.identities),
    proxyProfiles: upsert<ProxyProfile>('proxyProfiles', local.proxyProfiles),
  };
}

/**
 * The project's version of the snippets of `incoming` with this device's
 * snippet targets outside the project (3.12, No. 45): `scope.hostIds` are
 * the project's hosts after the apply. Returns `incoming` itself when no
 * snippet of it is here.
 */
export function withLocalProjectSnippetFields<P extends Partial<SyncPayload>>(
  incoming: P,
  local: Pick<TeamSyncLocalData, 'snippets'>,
  scope: ProjectItemHashScope,
): P {
  const localById = firstById(arrayOf(local.snippets));
  const snippets = arrayOf(incoming?.snippets);
  if (!snippets.some((snippet) => isRecord(snippet) && localById.has(snippet.id))) return incoming;
  return {
    ...incoming,
    snippets: snippets.map((snippet) => (isRecord(snippet) && localById.has(snippet.id)
      ? mergeDeviceFields('snippets', snippet, localById.get(snippet.id), scope) as Snippet
      : snippet)),
  };
}

/**
 * 3.13 п. 11: listed members this device does not hold although the project
 * file has them — a reason to pull even when the cloud did not change.
 */
export function findMissingProjectMembers(
  data: Pick<TeamSyncLocalData, 'keys' | 'identities' | 'proxyProfiles'>,
  members: Partial<CredentialIdLists> | null | undefined,
  file: Partial<SyncPayload> | null | undefined,
): CredentialIdLists {
  const out = emptyCredentialIdLists();
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    const here = new Set(arrayOf((data as Partial<SyncPayload>)[kind] as Array<{ id: string }> | undefined).map((item) => item?.id));
    const inFile = new Set(credentialIdsIn(file, kind));
    out[kind] = uniqueIds(members?.[kind] ?? []).filter((id) => !here.has(id) && inFile.has(id));
  }
  return out;
}

export const hasCredentialIds = (lists: Partial<CredentialIdLists> | null | undefined): boolean =>
  PROJECT_CREDENTIAL_KINDS.some((kind) => (lists?.[kind]?.length ?? 0) > 0);

/**
 * N5-K: keys, identities and proxy profiles of the project slice (a view)
 * changed here — their content (`projectItemHash`) differs from the file's
 * and the base's versions, and at least one of them has the item. A new
 * listed item (in neither) is not counted: like a new key of a new host it
 * is this device's own new item and never asks «переименуйте» (3.19 N5-K).
 * `notInBase`: how many of them the base never had.
 */
export function findProjectChangedCredentials(
  slice: Partial<SyncPayload>,
  file: Partial<SyncPayload> | null | undefined,
  base: Partial<SyncPayload> | null | undefined,
): { changed: CredentialIdLists; notInBase: number } {
  const changed = emptyCredentialIdLists();
  let notInBase = 0;
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    const theirs = firstById(arrayOf(file?.[kind] as Array<{ id: string }> | undefined));
    const known = firstById(arrayOf(base?.[kind] as Array<{ id: string }> | undefined));
    for (const [id, item] of firstById(arrayOf(slice?.[kind] as Array<{ id: string }> | undefined))) {
      const fileItem = theirs.get(id);
      const baseItem = known.get(id);
      if (fileItem === undefined && baseItem === undefined) continue;
      const hash = itemHash(kind, item);
      if ((fileItem !== undefined && itemHash(kind, fileItem) === hash)
        || (baseItem !== undefined && itemHash(kind, baseItem) === hash)) continue;
      changed[kind].push(id);
      if (baseItem === undefined) notInBase += 1;
    }
  }
  return { changed, notInBase };
}

/**
 * Restores this device's own fields (3.8, 3.12) on items `next` took from
 * the project (a «Взять версию проекта»): the passphrase of a key by path and
 * snippet targets outside the project come from `before`. Returns `next`
 * itself when nothing is restored.
 */
export function restoreProjectDeviceFields<T extends TeamSyncLocalData>(
  next: T,
  before: TeamSyncLocalData,
  scope: ProjectItemHashScope,
): T {
  const keysBefore = firstById(arrayOf(before.keys));
  const snippetsBefore = firstById(arrayOf(before.snippets));
  let changed = false;
  const keys = arrayOf(next.keys).map((key) => {
    const mine = isRecord(key) ? keysBefore.get(key.id) : undefined;
    if (!mine || mine === key) return key;
    const restored = mergeDeviceFields('keys', key, mine, undefined) as SSHKey;
    if (JSON.stringify(canonicalizeContent(restored)) === JSON.stringify(canonicalizeContent(key))) return key;
    changed = true;
    return restored;
  });
  const snippets = arrayOf(next.snippets).map((snippet) => {
    const mine = isRecord(snippet) ? snippetsBefore.get(snippet.id) : undefined;
    if (!mine || mine === snippet) return snippet;
    const restored = mergeDeviceFields('snippets', snippet, mine, scope) as Snippet;
    if (JSON.stringify(canonicalizeContent(restored)) === JSON.stringify(canonicalizeContent(snippet))) return snippet;
    changed = true;
    return restored;
  });
  return changed ? { ...next, keys, snippets } : next;
}

/** The collections a 3.19a action works on. */
export type ProjectUnreadableCollection = 'hosts' | 'keys' | 'identities' | 'proxyProfiles' | 'groupConfigs';

/** A project item whose secret this session cannot decrypt (`enc:v1`), with its way out (3.19a). */
export interface ProjectUnreadableItem {
  /** As `listTeamUnreadableCredentials` names it (the texts of the Team tab). */
  kind: 'host' | 'key' | 'identity' | 'proxyProfile' | 'groupSettings';
  label: string;
  collection: ProjectUnreadableCollection;
  /** The item id; the path of a group config. */
  id: string;
  /**
   * «Взять версию проекта» when the project file has the item (there it is
   * read with the project's key), else «Удалить у себя» (no journal: nobody
   * else loses anything).
   */
  action: 'takeProjectVersion' | 'deleteHere';
}

const UNREADABLE_PATH = /^(hosts|keys|identities|proxyProfiles|groupConfigs)\[(\d+)\]/;

const UNREADABLE_KIND: Record<ProjectUnreadableCollection, ProjectUnreadableItem['kind']> = {
  hosts: 'host',
  keys: 'key',
  identities: 'identity',
  proxyProfiles: 'proxyProfile',
  groupConfigs: 'groupSettings',
};

const itemKeyOf = (collection: ProjectUnreadableCollection, item: unknown): string => {
  if (!isRecord(item)) return '';
  const value = collection === 'groupConfigs' ? normalizeTeamGroupPath(item.path) : item.id;
  return typeof value === 'string' ? value : '';
};

const unreadableLabelOf = (collection: ProjectUnreadableCollection, item: Record<string, unknown> | undefined): string => {
  const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
  if (!item) return '?';
  switch (collection) {
    case 'hosts':
      return text(item.label) ?? text(item.hostname) ?? text(item.id) ?? '?';
    case 'identities':
      return text(item.label) ?? text(item.username) ?? text(item.id) ?? '?';
    case 'groupConfigs':
      return text(item.path) ?? '?';
    default:
      return text(item.label) ?? text(item.id) ?? '?';
  }
};

/**
 * 3.19a: every item of the project slice (a view: what would be uploaded)
 * whose secret this session cannot decrypt, one entry per item, in payload
 * order — with its action: «Взять версию проекта» when `file` (this group's
 * project file, as decrypted) has the item, else «Удалить у себя».
 */
export function listProjectUnreadableItems(
  slice: SyncPayload,
  file: Partial<SyncPayload> | null | undefined,
): ProjectUnreadableItem[] {
  const out: ProjectUnreadableItem[] = [];
  const seen = new Set<string>();
  for (const path of findSyncPayloadEncryptedCredentialPaths(slice)) {
    const match = UNREADABLE_PATH.exec(path);
    if (!match) continue;
    const collection = match[1] as ProjectUnreadableCollection;
    const item = (slice[collection] as unknown[] | undefined)?.[Number(match[2])] as Record<string, unknown> | undefined;
    const id = itemKeyOf(collection, item);
    const key = `${collection}:${id}`;
    if (!id || seen.has(key)) continue;
    seen.add(key);
    const inFile = arrayOf(file?.[collection] as unknown[] | undefined).some((other) => itemKeyOf(collection, other) === id);
    out.push({
      kind: UNREADABLE_KIND[collection],
      label: unreadableLabelOf(collection, item),
      collection,
      id,
      action: inFile ? 'takeProjectVersion' : 'deleteHere',
    });
  }
  return out;
}

/** The answers to 3.19a. */
export interface ProjectUnreadableAnswer {
  /** «Взять версию проекта» for every listed item the project file has. */
  take?: boolean;
  /** «Удалить у себя» for these items (only ones the file does not have). */
  deleteHere?: ReadonlyArray<{ collection: ProjectUnreadableCollection; id: string }>;
}

/**
 * 3.19a applied to the vault: the file's version replaces each unreadable
 * item the answer takes (this device keeps its own fields: order, host
 * device fields, the passphrase of a key by path); an item the answer
 * deletes here — and that the file does not have — is removed from this
 * device only. Anything else is untouched; returns `data` itself when
 * nothing changes.
 */
export function resolveProjectUnreadable<T extends TeamSyncLocalData>(
  data: T,
  items: readonly ProjectUnreadableItem[],
  answer: ProjectUnreadableAnswer,
  file: Partial<SyncPayload> | null | undefined,
): T {
  const take = new Set(answer.take ? items.filter((item) => item.action === 'takeProjectVersion').map((item) => `${item.collection}:${item.id}`) : []);
  const remove = new Set((answer.deleteHere ?? [])
    .filter((entry) => items.some((item) => item.action === 'deleteHere' && item.collection === entry.collection && item.id === entry.id))
    .map((entry) => `${entry.collection}:${entry.id}`));
  if (take.size === 0 && remove.size === 0) return data;
  let changed = false;
  const next: Record<string, unknown> = { ...(data as object) };
  for (const collection of ['hosts', 'keys', 'identities', 'proxyProfiles', 'groupConfigs'] as const) {
    const items = (data as Partial<Record<ProjectUnreadableCollection, unknown[]>>)[collection];
    if (!Array.isArray(items)) continue;
    const fileItems = new Map<string, Record<string, unknown>>();
    for (const item of arrayOf(file?.[collection] as unknown[] | undefined)) {
      const id = itemKeyOf(collection, item);
      if (id && !fileItems.has(id)) fileItems.set(id, item as Record<string, unknown>);
    }
    let any = false;
    const out: unknown[] = [];
    for (const item of items) {
      const key = `${collection}:${itemKeyOf(collection, item)}`;
      if (remove.has(key) && !fileItems.has(itemKeyOf(collection, item))) {
        any = true;
        continue;
      }
      const version = take.has(key) ? fileItems.get(itemKeyOf(collection, item)) : undefined;
      if (!version) {
        out.push(item);
        continue;
      }
      any = true;
      if (collection === 'groupConfigs') {
        const local = item as GroupConfig;
        const { order: _order, ...settings } = version as unknown as GroupConfig;
        out.push(local.order !== undefined ? { ...settings, path: local.path, order: local.order } : { ...settings, path: local.path });
      } else {
        out.push(mergeDeviceFields(collection, version, item as object, undefined));
      }
    }
    if (any) {
      changed = true;
      next[collection] = out;
    }
  }
  return changed ? (next as unknown as T) : data;
}

/**
 * P4-K: the project's list after a successful round — the ids in the final
 * slice (the round's members this device holds), the ids of what the
 * project now has (`shared`: the upload, or the file taken), and, compare-
 * and-set, every id added to the stored list while the round ran (`listNow`
 * minus `listAtStart`: «Добавить в проект» lists at once). A listed id that
 * is neither here nor in the project any more is dropped.
 */
export function nextProjectSpaceMembers(input: {
  finalData: Pick<TeamSyncLocalData, 'keys' | 'identities' | 'proxyProfiles'>;
  roundMembers: Partial<CredentialIdLists>;
  shared: Partial<SyncPayload> | null | undefined;
  listAtStart: Partial<CredentialIdLists> | null | undefined;
  listNow: Partial<CredentialIdLists> | null | undefined;
}): SpaceMembers {
  const out = emptySpaceMembers();
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    const here = new Set(arrayOf((input.finalData as Partial<SyncPayload>)[kind] as Array<{ id: string }> | undefined)
      .map((item) => item?.id));
    const atStart = new Set(input.listAtStart?.[kind] ?? []);
    out[kind] = uniqueIds([
      ...(input.roundMembers[kind] ?? []).filter((id) => here.has(id)),
      ...credentialIdsIn(input.shared, kind),
      ...(input.listNow?.[kind] ?? []).filter((id) => !atStart.has(id)),
    ]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The Freedom migration (A2c: 6.1 M1)
// ---------------------------------------------------------------------------

/** What M1 lists in Freedom, and what of the file it leaves to the rounds by the list. */
export interface MigrationMembersResult {
  /** `space_members_v1` of Freedom: the file's ids, in file order, without the two below. */
  members: SpaceMembers;
  /**
   * A personal item here with the same id and other content (3.4a): never
   * listed, so never overwritten; the round by the list then skips with
   * `idCollision`.
   */
  collisions: FileCredentialEntry[];
  /** Listed in another project here (3.4): never listed; the round by the list skips with `idInOtherProject`. */
  inOtherProject: Array<FileCredentialEntry & { projectId: ClowderProjectId }>;
}

/**
 * 6.1 M1: the list «что числится во Freedom» — the keys, identities and
 * proxy profiles of the Freedom project file as read after the pull (pass
 * its view, `projectFileView`), or of the agreed base when the file is gone.
 * The base is never merged in (№ 48): a key only the base has stays
 * personal, so a key a teammate stopped sharing is not shared again, and the
 * list does not depend on who upgraded first. A key a Freedom host
 * references here but the file lacks (an edit not sent yet) is not listed
 * either: the round by the list asks about it (3.6).
 *
 * Fork safety (A2c, the safest reading of M1 next to 3.4 / 3.4a): an id of
 * the file is left out when another project lists it here, or when it is a
 * personal item here with other content (its hash compared with the file's
 * secrets healing an unreadable one here). What the 1.0.0 slice already
 * shares from this device (`shared`: by references, `buildTeamPayload`) is
 * Freedom's as it is — an unsent edit of a Freedom key stays listed.
 * Two devices with the same file and the same Freedom items get the same
 * list (MIG-1).
 */
export function migrationMembersFromFile(
  file: Partial<SyncPayload> | null | undefined,
  data: TeamSyncLocalData,
  shared: Partial<CredentialIdLists> | null | undefined,
  project: Pick<ProjectSpace, 'id'>,
  projects: readonly Pick<ProjectSpace, 'id' | 'members'>[],
): MigrationMembersResult {
  // The local copies with their unreadable secrets healed from the file:
  // the same key saved by another computer's keychain is the same key.
  const healed = healPoisonedSecretsForMerge(credentialPayload(data), credentialPayload(file), null);
  const classification = classifyFileCredentials(
    file,
    { ...data, keys: healed.keys, identities: arrayOf(healed.identities), proxyProfiles: arrayOf(healed.proxyProfiles) },
    { id: project.id, members: shared ?? {} },
    projects,
  );
  const left = new Set([
    ...classification.collisions.map((entry) => `${entry.kind}:${entry.id}`),
    ...classification.inOtherProject.map((entry) => `${entry.kind}:${entry.id}`),
  ]);
  const members = emptySpaceMembers();
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    members[kind] = credentialIdsIn(file, kind).filter((id) => !left.has(`${kind}:${id}`));
  }
  return { members, collisions: classification.collisions, inOtherProject: classification.inOtherProject };
}

// ---------------------------------------------------------------------------
// A2d: references across spaces — switch, remove, the round's answers, the
// editors and the AI agent (3.4a, 3.5, 3.6, 3.7, 3.8, 3.9, 3.12)
// ---------------------------------------------------------------------------

/** Source id → its id in the project, per copy kind: what references switch to. */
export type SpaceIdMap = Partial<Record<SpaceCopyKind, Record<string, string>>>;

/** One reference target: its kind and id (`credential`: a plugin credential, an identity or a key). */
export interface ReferenceTarget {
  kind: ReferenceTargetKind;
  id: string;
}

const targetKeyOf = (kind: ReferenceTargetKind, id: string): string => `${kind}:${id}`;

/** True when the value of a `target` field is one of `targets` (a plugin credential matches either kind). */
const isTargeted = (target: ReferenceTargetKind, value: string, targets: ReadonlySet<string>): boolean =>
  (target === 'credential'
    ? targets.has(targetKeyOf('credential', value)) || targets.has(targetKeyOf('identities', value))
      || targets.has(targetKeyOf('keys', value))
    : targets.has(targetKeyOf(target, value)));

/** The id a `target` field's `value` switches to by `idMap`, or undefined. */
const mappedReference = (target: ReferenceTargetKind, value: string, idMap: SpaceIdMap): string | undefined =>
  (target === 'credential' ? idMap.identities?.[value] ?? idMap.keys?.[value] : idMap[target]?.[value]);

const hasMappedIds = (idMap: SpaceIdMap): boolean =>
  Object.values(idMap).some((map) => Boolean(map) && Object.keys(map as object).length > 0);

/**
 * `item` with every reference of rule 3.6 / 3.12 (`PROJECT_REFERENCE_FIELDS`)
 * that `rewrite` maps: a new id, `null` to remove the reference (a script
 * list drops the id, an output trigger of that script is dropped), or
 * undefined to keep it. The item itself when nothing changes.
 */
function rewriteReferences<I extends object>(
  item: I,
  sourceKind: ReferenceSourceKind,
  rewrite: (target: ReferenceTargetKind, value: string) => string | null | undefined,
): I {
  const source = item as Record<string, unknown>;
  let next: Record<string, unknown> = source;
  const edit = () => {
    if (next === source) next = { ...source };
    return next;
  };
  for (const { field, target } of PROJECT_REFERENCE_FIELDS[sourceKind]) {
    if (field === 'connectScriptIds' || field === 'outputTriggers.scriptId') {
      const listField = field === 'connectScriptIds' ? 'connectScriptIds' : 'outputTriggers';
      const list = next[listField];
      if (!Array.isArray(list)) continue;
      let changed = false;
      const out: unknown[] = [];
      for (const entry of list) {
        const value = field === 'connectScriptIds' ? entry : (isRecord(entry) ? entry.scriptId : undefined);
        const rewritten = nonEmptyId(value) ? rewrite(target, value) : undefined;
        if (rewritten === undefined || rewritten === value) {
          out.push(entry);
          continue;
        }
        changed = true;
        if (rewritten === null) continue;
        out.push(field === 'connectScriptIds' ? rewritten : { ...(entry as object), scriptId: rewritten });
      }
      if (changed) edit()[listField] = field === 'connectScriptIds' ? uniqueIds(out) : out;
      continue;
    }
    const dot = field.indexOf('.');
    if (dot < 0) {
      const value = next[field];
      if (!nonEmptyId(value)) continue;
      const rewritten = rewrite(target, value);
      if (rewritten === undefined || rewritten === value) continue;
      if (rewritten === null) delete edit()[field];
      else edit()[field] = rewritten;
      continue;
    }
    const parentKey = field.slice(0, dot);
    const childKey = field.slice(dot + 1);
    const parent = next[parentKey];
    if (!isRecord(parent) || !nonEmptyId(parent[childKey])) continue;
    const rewritten = rewrite(target, parent[childKey] as string);
    if (rewritten === undefined || rewritten === parent[childKey]) continue;
    const nextParent: Record<string, unknown> = { ...parent };
    if (rewritten === null) delete nextParent[childKey];
    else nextParent[childKey] = rewritten;
    edit()[parentKey] = nextParent;
  }
  return next as I;
}

/**
 * After «Снять ссылку» (3.6, 3.12): an item whose key reference went keeps
 * no key login the editors would refuse to save — as the editors do when
 * the key is removed: a host goes to its password or the automatic login, a
 * group's settings drop the method, an identity goes to password. Items
 * that still have a key, a key file path or an identity stay as they are.
 */
function withoutDanglingKeyLogin<I extends object>(item: I, sourceKind: ReferenceSourceKind): I {
  const record = item as Record<string, unknown>;
  const method = record.authMethod;
  if (method !== 'key' && method !== 'certificate') return item;
  if (sourceKind === 'identities') return nonEmptyId(record.keyId) ? item : { ...record, authMethod: 'password' } as I;
  if (sourceKind !== 'hosts' && sourceKind !== 'groupConfigs') return item;
  if (nonEmptyId(record.identityId) || nonEmptyId(record.identityFileId)) return item;
  const hasKeyPath = Array.isArray(record.identityFilePaths)
    && record.identityFilePaths.some((path) => typeof path === 'string' && path.trim().length > 0);
  if (method === 'key' && hasKeyPath) return item;
  if (sourceKind === 'groupConfigs') {
    const { authMethod: _authMethod, ...rest } = record;
    return rest as I;
  }
  return applyHostAuthMethodSelection(record as unknown as Host, record.password ? 'password' : 'auto', method) as unknown as I;
}

/** `rewriteReferences` dropping `targets`, then `withoutDanglingKeyLogin` on a changed item. */
function unlinkReferences<I extends object>(item: I, sourceKind: ReferenceSourceKind, targets: ReadonlySet<string>): I {
  const next = rewriteReferences(item, sourceKind, (target, value) => (isTargeted(target, value, targets) ? null : undefined));
  return next === item ? item : withoutDanglingKeyLogin(next, sourceKind);
}

/** `items` with `map` applied to each record; `items` itself when none changes. */
function mapRecords<I>(items: I[] | undefined, map: (item: I) => I): I[] | undefined {
  if (!Array.isArray(items)) return items;
  let any = false;
  const out = items.map((item) => {
    const next = isRecord(item) ? map(item) : item;
    if (next !== item) any = true;
    return next;
  });
  return any ? out : items;
}

type ItemRewrite = <I extends object>(item: I, sourceKind: ReferenceSourceKind) => I;

/** `data` with the four reference sources mapped; `data` itself when nothing changes. */
function mapReferenceSources<T extends TeamSyncLocalData>(
  data: T,
  pick: { host(host: Host): boolean; config(config: GroupConfig): boolean; identity(id: string): boolean; proxy(id: string): boolean },
  rewrite: ItemRewrite,
): T {
  const hosts = mapRecords(data.hosts, (host) => (pick.host(host) ? rewrite(host, 'hosts') : host));
  const groupConfigs = mapRecords(data.groupConfigs, (config) => (pick.config(config) ? rewrite(config, 'groupConfigs') : config));
  const identities = mapRecords(data.identities, (identity) =>
    (pick.identity(identity.id) ? rewrite(identity, 'identities') : identity));
  const proxyProfiles = mapRecords(data.proxyProfiles, (profile) =>
    (pick.proxy(profile.id) ? rewrite(profile, 'proxyProfiles') : profile));
  if (hosts === data.hosts && groupConfigs === data.groupConfigs
    && identities === data.identities && proxyProfiles === data.proxyProfiles) return data;
  return {
    ...data,
    hosts: hosts as Host[],
    ...(groupConfigs !== undefined ? { groupConfigs } : {}),
    ...(identities !== undefined ? { identities } : {}),
    ...(proxyProfiles !== undefined ? { proxyProfiles } : {}),
  };
}

/**
 * The project's items (3.6): its hosts and group configs (the project
 * group, without other projects' subtrees) and the identities and proxy
 * profiles `members` lists.
 */
const projectItemsPick = (scope: ProjectGroupScope, members: Partial<CredentialIdLists> | null | undefined) => {
  const identities = memberSet(members, 'identities');
  const proxies = memberSet(members, 'proxyProfiles');
  return {
    host: (host: Host) => inProjectGroup(host.group, scope),
    config: (config: GroupConfig) => inProjectGroup(config.path, scope),
    identity: (id: string) => identities.has(id),
    proxy: (id: string) => proxies.has(id),
  };
};

/**
 * Every reference of the project's items (3.6: hosts and group configs of
 * the project group, the listed identities and proxy profiles) that `idMap`
 * names switches to the id in the project («Добавить в проект»: the copy, or
 * the item the project has already). Nothing else is touched. Returns
 * `data` itself when nothing changes.
 */
export function retargetProjectReferences<T extends TeamSyncLocalData>(
  data: T,
  scope: ProjectGroupScope,
  members: Partial<CredentialIdLists> | null | undefined,
  idMap: SpaceIdMap,
): T {
  if (!hasMappedIds(idMap) || !normalizeTeamGroupPath(scope?.groupPath)) return data;
  return mapReferenceSources(data, projectItemsPick(scope, members), (item, sourceKind) =>
    rewriteReferences(item, sourceKind, (target, value) => mappedReference(target, value, idMap)));
}

/**
 * «Снять ссылку» (3.6, 3.12): the references of the project's items to
 * `targets` are removed — a single field is dropped, a script leaves the
 * connect list, an output trigger of the script is dropped. Personal items
 * and other projects' items are never touched. Returns `data` itself when
 * nothing changes.
 */
export function unlinkProjectReferences<T extends TeamSyncLocalData>(
  data: T,
  scope: ProjectGroupScope,
  members: Partial<CredentialIdLists> | null | undefined,
  targets: readonly ReferenceTarget[],
): T {
  const set = new Set(targets.filter((target) => nonEmptyId(target?.id)).map((target) => targetKeyOf(target.kind, target.id)));
  if (set.size === 0 || !normalizeTeamGroupPath(scope?.groupPath)) return data;
  return mapReferenceSources(data, projectItemsPick(scope, members), (item, sourceKind) => unlinkReferences(item, sourceKind, set));
}

/** `data` with the items of a plan added (in order); a script's package is listed when missing. */
function withCreatedItems<T extends TeamSyncLocalData>(data: T, created: AddToProjectCreated): T {
  const total = created.keys.length + created.identities.length + created.proxyProfiles.length + created.snippets.length;
  if (total === 0) return data;
  const add = <I>(items: I[] | undefined, extra: I[]): I[] | undefined => (extra.length > 0 ? [...(items ?? []), ...extra] : items);
  const packages = uniqueIds(created.snippets.map((snippet) => snippet.package))
    .filter((path) => !arrayOf(data.snippetPackages).includes(path));
  const identities = add(data.identities, created.identities);
  const proxyProfiles = add(data.proxyProfiles, created.proxyProfiles);
  return {
    ...data,
    keys: add(data.keys, created.keys) as SSHKey[],
    snippets: add(data.snippets, created.snippets) as Snippet[],
    ...(identities !== undefined ? { identities } : {}),
    ...(proxyProfiles !== undefined ? { proxyProfiles } : {}),
    ...(packages.length > 0 ? { snippetPackages: [...arrayOf(data.snippetPackages), ...packages] } : {}),
  };
}

/** The answer to `foreignCredentials` (3.6 п. 6, 3.12). */
export interface ForeignReferenceAnswer {
  /**
   * «Добавить в проект» (a copy by 3.5 — a script: «Скопировать скрипт в
   * проект» — and the references switch to it; a copy another device of
   * yours made for this project is simply listed), or «Снять ссылку».
   */
  action: 'addToProject' | 'unlink';
  /** Only these targets; absent: every foreign reference the action applies to. */
  targets?: readonly ReferenceTarget[];
  /** The second confirmation for a copy from another project (3.5, No. 53). */
  confirmOtherProjects?: boolean;
  /** The answer to «В проекте уже есть копия…» (3.5, No. 52). */
  olderCopy?: 'use' | 'new';
  /**
   * A3b (3.13, 3.6 п. 6, 7.2): «Добавить в проект» of a question that also
   * names items removed in the project (only «Снять ссылку»), confirmed with
   * their names: their references are removed in the same answer. Without
   * it they are left as they are (the next check asks about them again).
   */
  unlinkRemoved?: boolean;
}

export type ForeignReferenceResolution<T extends TeamSyncLocalData> =
  | {
      status: 'ok';
      /** The vault after the answer; `data` itself when nothing changed. */
      data: T;
      /** Ids to list in the project now (P4-K: «Добавить в проект» lists at once). */
      addMembers: CredentialIdLists;
      /** `copies_v1` entries to add. */
      copiesAdded: CopiesMap;
      /** New copies made. */
      created: number;
    }
  /** A plan that needs another answer (or cannot go on), and the target it is about. */
  | (Exclude<AddToProjectPlan, { status: 'ok' }> & { target: ReferenceTarget });

const uniqueTargets = (references: readonly CrossSpaceReference[]): CrossSpaceReference[] => {
  const seen = new Set<string>();
  return references.filter((reference) => {
    const key = targetKeyOf(reference.targetKind, reference.targetId);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const emptyIdMap = (): Record<SpaceCopyKind, Record<string, string>> => ({ keys: {}, identities: {}, proxyProfiles: {}, snippets: {} });

/**
 * The answer to the round's `foreignCredentials` (3.6 п. 6), applied to the
 * vault (`references`: `findCrossSpaceReferences` of the outgoing slice):
 * - «Добавить в проект»: every addable foreign target goes into the project
 *   by `planAddToProject` (3.5: the project's own item, the original of a
 *   personal copy, a copy made already, an older copy, or a new copy; a
 *   script lands in the project package), and the project's references
 *   switch to it (`retargetProjectReferences`). A copy another device of
 *   yours made for this project (`recognizedCopies`) is simply listed — no
 *   new copy (edge case 71, REF-2). A target with an active removal record
 *   (or whose copy has one) is never added: its references stay as they are,
 *   or, with `unlinkRemoved`, are removed in the same answer. With
 *   `removedIds` (the round's), no plan that would list an item standing for
 *   a removed one (`removedItemsOfPlan`: the key of an identity, a copy, the
 *   item a copy is of) is taken either, whatever `references` say: that
 *   reference stays as it is, and the next check asks again (A3b fix r3).
 * - «Снять ссылку»: the project's references to the targets are removed.
 * A plan that needs the second confirmation, the older-copy answer, or
 * that cannot copy (an unreadable secret) stops with that plan: nothing is
 * changed. `project.members`: the round's members. Pure.
 */
export function resolveForeignReferences<T extends TeamSyncLocalData>(
  data: T,
  project: ProjectSpace,
  references: CrossSpaceReferences,
  answer: ForeignReferenceAnswer,
  options: {
    projects?: readonly ProjectSpace[];
    copies?: CopiesMap | null;
    /** A3b (3.13): the ids with an active removal record of this project (the round's). */
    removedIds?: Partial<Record<ProjectCredentialKind, Iterable<string>>> | null;
  } = {},
): ForeignReferenceResolution<T> {
  const wanted = (reference: CrossSpaceReference): boolean => !answer.targets || answer.targets.some((target) =>
    target.id === reference.targetId && (target.kind === reference.targetKind || target.kind === 'credential'));
  // A3b fix r3 (3.13, 3.6 п. 6): never take a plan that would share a removed item, whatever `references` say.
  const removedOrigin = removedIdResolver(options.removedIds);
  const isRemoved = (kind: ProjectCredentialKind, id: string) => removedOrigin(kind, id) !== null;
  const anyRemoved = PROJECT_CREDENTIAL_KINDS.some((kind) => [...(options.removedIds?.[kind] ?? [])].length > 0);
  const ok = (next: T, addMembers = emptyCredentialIdLists(), copiesAdded: CopiesMap = {}, created = 0): ForeignReferenceResolution<T> =>
    ({ status: 'ok', data: next, addMembers, copiesAdded, created });
  const others = (options.projects ?? []).filter((entry) => entry.id !== project.id);
  let target: ProjectSpace = {
    ...project,
    members: {
      keys: [...(project.members?.keys ?? [])],
      identities: [...(project.members?.identities ?? [])],
      proxyProfiles: [...(project.members?.proxyProfiles ?? [])],
    },
  };
  const scopeOf = (space: ProjectSpace) => projectGroupScope(space, [space, ...others]);

  if (answer.action === 'unlink') {
    const targets = uniqueTargets([...references.foreign, ...references.recognizedCopies].filter(wanted))
      .map((reference) => ({ kind: reference.targetKind, id: reference.targetId }));
    return ok(unlinkProjectReferences(data, scopeOf(target), target.members, targets));
  }

  let current = data;
  const addMembers = emptyCredentialIdLists();
  const copiesAdded: CopiesMap = {};
  const idMap = emptyIdMap();
  let created = 0;
  const list = (kind: ProjectCredentialKind, id: string) => {
    if (target.members[kind]?.includes(id)) return;
    target = { ...target, members: { ...target.members, [kind]: [...(target.members[kind] ?? []), id] } };
    if (!addMembers[kind].includes(id)) addMembers[kind].push(id);
  };
  const take = (plan: Extract<AddToProjectPlan, { status: 'ok' }>) => {
    current = withCreatedItems(current, plan.created);
    created += plan.created.keys.length + plan.created.identities.length
      + plan.created.proxyProfiles.length + plan.created.snippets.length;
    for (const kind of PROJECT_CREDENTIAL_KINDS) for (const id of plan.addMembers[kind]) list(kind, id);
    for (const kind of Object.keys(plan.idMap) as SpaceCopyKind[]) {
      for (const [source, id] of Object.entries(plan.idMap[kind])) if (source !== id) idMap[kind][source] = id;
    }
    for (const [source, ids] of Object.entries(plan.copiesAdded)) {
      copiesAdded[source] = uniqueIds([...(copiesAdded[source] ?? []), ...ids]);
    }
  };
  const planOptions = (): AddToProjectOptions => {
    const copies: CopiesMap = { ...(options.copies ?? {}) };
    for (const [source, ids] of Object.entries(copiesAdded)) copies[source] = uniqueIds([...(copies[source] ?? []), ...ids]);
    return {
      projects: [target, ...others],
      copies,
      ...(answer.olderCopy ? { olderCopy: answer.olderCopy } : {}),
      ...(answer.confirmOtherProjects ? { confirmOtherProjects: true } : {}),
    };
  };

  // A copy another device of yours made for this project: listed, with the
  // copies it uses that were made for this project too; never a new copy.
  const sharesRemoved = (plan: Extract<AddToProjectPlan, { status: 'ok' }>): boolean =>
    anyRemoved && removedItemsOfPlan(current, target, [target, ...others], plan, isRemoved).length > 0;
  for (const reference of uniqueTargets(references.recognizedCopies.filter(wanted))) {
    const kind = reference.targetKind as ProjectCredentialKind;
    if (anyRemoved && (isRemoved(kind, reference.targetId) || (reference.copyOf && isRemoved(kind, reference.copyOf)))) continue;
    const plan = reference.copyOf
      ? planAddToProject(current, target, { kind, id: reference.copyOf }, planOptions())
      : null;
    if (plan?.status === 'ok' && sharesRemoved(plan)) continue;
    const createsNothing = plan?.status === 'ok' && plan.created.keys.length + plan.created.identities.length
      + plan.created.proxyProfiles.length + plan.created.snippets.length === 0;
    if (plan?.status === 'ok' && plan.id === reference.targetId && createsNothing) take(plan);
    else list(kind, reference.targetId);
  }
  // A personal item, another project's, a personal script: «Добавить в проект».
  const addable = references.foreign.filter((reference) => wanted(reference)
    && reference.targetKind !== 'credential'
    && (reference.actions ?? []).some((action) => action === 'addToProject' || action === 'copyScriptToProject'));
  for (const reference of uniqueTargets(addable)) {
    const kind = reference.targetKind as SpaceCopyKind;
    if (anyRemoved && kind !== 'snippets' && isRemoved(kind, reference.targetId)) continue;
    const plan = planAddToProject(current, target, { kind, id: reference.targetId }, planOptions());
    if (plan.status !== 'ok') return { ...plan, target: { kind, id: reference.targetId } };
    if (sharesRemoved(plan)) continue;
    take(plan);
  }
  current = retargetProjectReferences(current, scopeOf(target), target.members, idMap);
  // A3b (3.13, 7.2): the references to removed items, when the answer names them («Снять ссылку» is their only action).
  if (answer.unlinkRemoved) {
    const removed = uniqueTargets(references.foreign.filter((reference) => wanted(reference) && reference.removed === true))
      .map((reference) => ({ kind: reference.targetKind, id: reference.targetId }));
    if (removed.length > 0) current = unlinkProjectReferences(current, scopeOf(target), target.members, removed);
  }
  return ok(current, addMembers, copiesAdded, created);
}

// ---------------------------------------------------------------------------
// 3.4a: «Взять версию проекта, мой — личной копией»
// ---------------------------------------------------------------------------

export type CollisionResolution<T extends TeamSyncLocalData> =
  | {
      status: 'ok';
      data: T;
      /** The colliding ids: listed in the project from now on (P4-K: answers to 3.4a list at once). */
      addMembers: CredentialIdLists;
      /** Personal copies made (`copyId('personal', id)`). */
      copies: Array<{ kind: ProjectCredentialKind; id: string; sourceId: string }>;
    }
  /** «Секрет ключа на этом устройстве не читается»: no copy; the collision stays (3.5). */
  | { status: 'unreadableSecret'; kind: ProjectCredentialKind; id: string; label: string }
  /** `copyId('personal', id)` is here with other content, or listed in a project: nothing is changed. */
  | { status: 'copyIdTaken'; kind: ProjectCredentialKind; id: string };

/** True when `path` lies in no project group here. */
const isPersonalPathAmong = (path: unknown, projects: readonly ProjectGroupEntry[]): boolean =>
  !projects.some((project) => isPathInTeamScope(path, project.groupPath));

/**
 * 3.4a, the answer «Взять версию проекта, мой — личной копией» to
 * `idCollision`: for each id X the project file brings that is a personal
 * item here with other content —
 * - this device's X is kept as its personal copy `copyId('personal', X)`
 *   (every field but id and order, its passphrase too: it stays here; a
 *   copy with that id that is already here with the same content is used);
 * - the personal references to X (hosts outside every project group,
 *   personal group configs, identities and proxy profiles no project lists)
 *   switch to the copy;
 * - X takes the project file's version (this device's order and the
 *   passphrase of a key by path are kept) and is listed in the project.
 * All on the device: nothing leaves (the round then finds X listed with the
 * file's content). A secret this device cannot read: no copy, nothing is
 * changed. `file`: the project file's view; `projects`: every project here.
 */
export function keepLocalAsPersonalCopy<T extends TeamSyncLocalData>(
  data: T,
  collisions: ReadonlyArray<{ kind: ProjectCredentialKind; id: string }>,
  file: Partial<SyncPayload> | null | undefined,
  projects: readonly ProjectSpace[],
): CollisionResolution<T> {
  const index = indexVault(data);
  const fileIndex: Record<ProjectCredentialKind, Map<string, { id: string }>> = {
    keys: firstById(arrayOf(file?.keys)),
    identities: firstById(arrayOf(file?.identities)),
    proxyProfiles: firstById(arrayOf(file?.proxyProfiles)),
  };
  const addMembers = emptyCredentialIdLists();
  const copies: Array<{ kind: ProjectCredentialKind; id: string; sourceId: string }> = [];
  const created: Record<ProjectCredentialKind, object[]> = { keys: [], identities: [], proxyProfiles: [] };
  const takeVersions: Record<ProjectCredentialKind, Map<string, object>> = { keys: new Map(), identities: new Map(), proxyProfiles: new Map() };
  const idMap = emptyIdMap();
  for (const { kind, id } of collisions) {
    const local = index[kind].get(id) as object | undefined;
    const version = fileIndex[kind].get(id);
    if (!local || !version || spaceOfCredential(kind, id, projects) !== PERSONAL_SPACE_ID) continue;
    if (takeVersions[kind].has(id)) continue;
    const copy = copyId(PERSONAL_SPACE_ID, id);
    const existing = index[kind].get(copy) as object | undefined;
    if (existing) {
      if (spaceOfCredential(kind, copy, projects) !== PERSONAL_SPACE_ID || itemHash(kind, existing) !== itemHash(kind, local)) {
        return { status: 'copyIdTaken', kind, id: copy };
      }
    } else {
      const item = buildSpaceCopy(kind, local as SpaceCopyItems[typeof kind], copy, 'personal');
      if (hasUnreadableSecret(kind, item)) return { status: 'unreadableSecret', kind, id, label: labelOf(kind, local) };
      created[kind].push(item);
      copies.push({ kind, id: copy, sourceId: id });
    }
    idMap[kind][id] = copy;
    takeVersions[kind].set(id, mergeDeviceFields(kind, version, local, undefined));
    addMembers[kind].push(id);
  }
  if (!PROJECT_CREDENTIAL_KINDS.some((kind) => addMembers[kind].length > 0)) {
    return { status: 'ok', data, addMembers, copies };
  }
  const replaced = <I extends { id: string }>(kind: ProjectCredentialKind, items: I[] | undefined): I[] | undefined => {
    if (!Array.isArray(items)) return created[kind].length > 0 ? (created[kind] as I[]) : items;
    const out = items.map((item) => (isRecord(item) && takeVersions[kind].has(item.id) ? takeVersions[kind].get(item.id) as I : item));
    return [...out, ...(created[kind] as I[])];
  };
  let next: T = {
    ...data,
    keys: replaced('keys', data.keys) as SSHKey[],
    ...(data.identities !== undefined || created.identities.length > 0 ? { identities: replaced('identities', data.identities) } : {}),
    ...(data.proxyProfiles !== undefined || created.proxyProfiles.length > 0
      ? { proxyProfiles: replaced('proxyProfiles', data.proxyProfiles) }
      : {}),
  };
  // Personal references switch to the copies (the copies themselves are personal items too).
  const listed = (kind: ProjectCredentialKind, itemId: string) => addMembers[kind].includes(itemId)
    || spaceOfCredential(kind, itemId, projects) !== PERSONAL_SPACE_ID;
  next = mapReferenceSources(next, {
    host: (host) => isPersonalPathAmong(host.group, projects),
    config: (config) => isPersonalPathAmong(config.path, projects),
    identity: (itemId) => !listed('identities', itemId),
    proxy: (itemId) => !listed('proxyProfiles', itemId),
  }, (item, sourceKind) => rewriteReferences(item, sourceKind, (target, value) => mappedReference(target, value, idMap)));
  return { status: 'ok', data: next, addMembers, copies };
}

// ---------------------------------------------------------------------------
// One edited item: the editors and the AI agent (3.6 п. 1–2, 5; 3.7; 3.12)
// ---------------------------------------------------------------------------

/** A reference of one edited item to an item of another space here. */
export interface AssignedForeignReference {
  field: ReferenceField;
  targetKind: ProjectCredentialKind | 'snippets';
  targetId: string;
  targetLabel: string;
  /** Where the target lives. */
  targetSpace: SpaceId;
}

/** The space of a host, a group config or a package snippet: by its path (3.14). */
export function spaceOfGroupPath(path: unknown, projects: readonly ProjectSpace[]): SpaceId {
  return spaceOfPath(path, projects);
}

/** The projects whose list is in force here (3.6 does not apply to the others: 1.0.0). */
const projectsInForce = (projects: readonly ProjectSpace[]): ProjectSpace[] =>
  projects.filter((project) => project.listInForce !== false);

/** The space of a key, identity or proxy profile, by the lists in force. */
export function spaceOfCredentialHere(kind: ProjectCredentialKind, id: string, projects: readonly ProjectSpace[]): SpaceId {
  return spaceOfCredential(kind, id, projectsInForce(projects));
}

/**
 * 3.6 / 3.7 / 3.12 for ONE item an editor or the AI agent saves — a host, a
 * group config, an identity or a proxy profile — that lives in `space`:
 * its references to items here of another space.
 * - A project item: a key, identity or proxy profile the project does not
 *   list (personal, another project's), a script outside the project
 *   packages. A script reference `before` (the item as it was) already had
 *   is not counted: inherited scripts stay allowed (3.12; the round checks
 *   them against the file and the base).
 * - A personal item: a key, identity or proxy profile a project lists (3.7:
 *   the editor binds a personal copy instead).
 * A project whose list is not in force yet (Freedom before `migration_v1`)
 * checks nothing: 1.0.0. A reference to an item that is not here is not
 * foreign (dangling, 3.6 п. 6). Each (field, target) once, in field order.
 */
export function findAssignedForeignReferences(
  item: object,
  sourceKind: ReferenceSourceKind,
  space: SpaceId,
  data: TeamSyncLocalData,
  projects: readonly ProjectSpace[],
  before?: object | null,
): AssignedForeignReference[] {
  if (!isRecord(item)) return [];
  const project = space === PERSONAL_SPACE_ID ? null : projects.find((entry) => entry.id === space);
  if (space !== PERSONAL_SPACE_ID && (!project || project.listInForce === false)) return [];
  const inForce = projectsInForce(projects);
  const index = indexVault(data);
  const previous = isRecord(before) ? before : null;
  const out: AssignedForeignReference[] = [];
  const seen = new Set<string>();
  for (const { field, target } of PROJECT_REFERENCE_FIELDS[sourceKind]) {
    for (const value of readReferenceIds(item, field)) {
      let kind: ProjectCredentialKind | 'snippets' | null = null;
      if (target === 'credential') kind = index.identities.has(value) ? 'identities' : index.keys.has(value) ? 'keys' : null;
      else kind = index[target].has(value) ? target : null;
      if (!kind) continue;
      const key = `${field}:${kind}:${value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const here = index[kind].get(value) as object;
      if (kind === 'snippets') {
        if (!project) continue;
        const targetSpace = spaceOfPath((here as Snippet).package, projects);
        if (targetSpace === project.id) continue;
        if (previous && readReferenceIds(previous, field).includes(value)) continue;
        out.push({ field, targetKind: kind, targetId: value, targetLabel: labelOf(kind, here), targetSpace });
        continue;
      }
      const targetSpace = spaceOfCredential(kind, value, inForce);
      if (targetSpace === space) continue;
      out.push({ field, targetKind: kind, targetId: value, targetLabel: labelOf(kind, here), targetSpace });
    }
  }
  return out;
}

/** The refusal of the AI agent for a reference across spaces (3.6 п. 5). */
export const CROSS_SPACE_AGENT_REFUSAL =
  'ключ из другого пространства — добавьте его в проект в интерфейсе '
  + '(a key, identity, proxy profile or script from another space: add it to the project in the Netcatty interface)';

/**
 * 3.6 п. 5, the AI agent (`host.update`, `group.update` and the creates):
 * a project host or group config that would use a key, identity, proxy
 * profile or script of another space is refused, with the text of 3.6 —
 * the item is not saved. A personal item is not refused here (3.7: its
 * personal copy is made on the device; nothing leaves). Pure.
 */
export function checkAgentCrossSpaceReferences(
  item: object,
  sourceKind: ReferenceSourceKind,
  data: TeamSyncLocalData,
  projects: readonly ProjectSpace[],
  before?: object | null,
): { ok: true } | { ok: false; error: string; references: AssignedForeignReference[] } {
  if (!isRecord(item)) return { ok: true };
  const spaceOf = (value: Record<string, unknown>): SpaceId => (sourceKind === 'hosts' || sourceKind === 'groupConfigs'
    ? spaceOfPath(sourceKind === 'groupConfigs' ? value.path : value.group, projects)
    : spaceOfCredentialHere(sourceKind, String(value.id ?? ''), projects));
  const space = spaceOf(item);
  if (space === PERSONAL_SPACE_ID) return { ok: true };
  // 3.12 / 3.15: a script is inherited only from the item as it was in this
  // space — an item moved in from another space brings no inherited scripts.
  const previous = isRecord(before) && spaceOf(before) === space ? before : null;
  const references = findAssignedForeignReferences(item, sourceKind, space, data, projects, previous);
  if (references.length === 0) return { ok: true };
  const named = references.slice(0, 5).map((reference) => `«${reference.targetLabel}»`).join(', ');
  return { ok: false, error: `${CROSS_SPACE_AGENT_REFUSAL}: ${named}`, references };
}

/**
 * 3.6 п. 5 for the agent's `group.update`: a moved group takes its hosts and
 * the settings of its subgroups along. Each re-pathed one is checked as
 * `host.update` checks a host (`check`, with its old self as `before`). The
 * first refusal, or null.
 */
export function checkAgentGroupMove(
  before: { hosts: readonly Host[]; configs: readonly GroupConfig[] },
  after: { hosts: readonly Host[]; configs: readonly GroupConfig[] },
  move: { from: unknown; to: string; saved?: GroupConfig },
  check: (item: Host | GroupConfig, sourceKind: 'hosts' | 'groupConfigs', before: Host | GroupConfig | null)
    => { ok: true } | { ok: false; error: string } | null | undefined,
): string | null {
  const previousHosts = new Map(before.hosts.map((host) => [host.id, host]));
  for (const host of after.hosts) {
    const previous = previousHosts.get(host.id);
    if (!previous || previous.group === host.group) continue;
    const result = check(host, 'hosts', previous);
    if (result && 'error' in result) return result.error;
  }
  const from = normalizeTeamGroupPath(move.from);
  if (!from || from === move.to) return null;
  const previousConfigs = new Map(before.configs.map((config) => [config.path, config]));
  for (const config of after.configs) {
    if (config === move.saved || previousConfigs.has(config.path)) continue;
    const oldPath = config.path === move.to ? from
      : config.path.startsWith(`${move.to}/`) ? `${from}${config.path.slice(move.to.length)}` : null;
    if (!oldPath) continue;
    const result = check(config, 'groupConfigs', previousConfigs.get(oldPath) ?? { ...config, path: oldPath });
    if (result && 'error' in result) return result.error;
  }
  return null;
}

/**
 * 3.12 / 3.6 п. 5 for the agent's snippet saves: the hosts whose connect
 * scripts a script's new targets changed, each checked as
 * `host.connectScripts.set` checks a host (`check`, with its old self as
 * `before`). Hosts that only lost a script are not asked. The first refusal,
 * or null.
 */
export function checkAgentScriptTargets(
  beforeHosts: readonly Host[],
  afterHosts: readonly Host[],
  check: (host: Host, before: Host | null) => { ok: true } | { ok: false; error: string } | null | undefined,
): string | null {
  const previousHosts = new Map(beforeHosts.map((host) => [host.id, host]));
  for (const host of afterHosts) {
    const previous = previousHosts.get(host.id) ?? null;
    if (previous === host) continue;
    const had = new Set(previous?.connectScriptIds ?? []);
    if (!(host.connectScriptIds ?? []).some((id) => !had.has(id))) continue;
    const result = check(host, previous);
    if (result && 'error' in result) return result.error;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Passphrases (3.8) and key reuse (3.9) by space
// ---------------------------------------------------------------------------

/**
 * 3.8 / 3.9: which keys a host in `space` may use for «Запомнить пароль»,
 * the auto-answer of a passphrase request, the agent's passphrase and key
 * reuse — the keys of that space here: the keys a project lists, or the keys
 * no project lists for a personal host. `null`: no filter (every key, the
 * 1.0.0 behaviour) — for a project whose list is not in force yet
 * (Freedom before `migration_v1`), and on a device where no project list is
 * in force.
 */
export function keySpaceFilter(
  space: SpaceId,
  projects: readonly ProjectSpace[],
): ((key: Pick<SSHKey, 'id'>) => boolean) | null {
  const inForce = projectsInForce(projects);
  if (inForce.length === 0) return null;
  if (space === PERSONAL_SPACE_ID) {
    return (key) => spaceOfCredential('keys', key?.id, inForce) === PERSONAL_SPACE_ID;
  }
  const project = projects.find((entry) => entry.id === space);
  if (!project || project.listInForce === false) return null;
  const listed = memberSet(project.members, 'keys');
  return (key) => listed.has(key?.id);
}

/** One item's references (3.6 fields) switched by `idMap` (an edited item before it is saved). */
export function retargetItemReferences<I extends object>(item: I, sourceKind: ReferenceSourceKind, idMap: SpaceIdMap): I {
  if (!isRecord(item) || !hasMappedIds(idMap)) return item;
  return rewriteReferences(item, sourceKind, (target, value) => mappedReference(target, value, idMap));
}

/** One item's references to `targets` removed (an edited item before it is saved). */
export function unlinkItemReferences<I extends object>(
  item: I,
  sourceKind: ReferenceSourceKind,
  targets: readonly ReferenceTarget[],
): I {
  const set = new Set(targets.filter((target) => nonEmptyId(target?.id)).map((target) => targetKeyOf(target.kind, target.id)));
  if (!isRecord(item) || set.size === 0) return item;
  return unlinkReferences(item, sourceKind, set);
}

/**
 * 3.7 with 3.5 (No. 52: no duplicates, no silently changed copy): the
 * personal item here that the project's `id` is the explicit copy of — `id`
 * equals `projectCopyId(project, X, hash X)` for a personal X and still has
 * X's content — or null. A personal item that picks the project's copy uses
 * X itself, not a personal copy of the copy.
 */
export function personalSourceOfProjectCopy(
  data: TeamSyncLocalData,
  projects: readonly ProjectSpace[],
  kind: ProjectCredentialKind,
  id: string,
): string | null {
  const inForce = projectsInForce(projects);
  const project = inForce.find((entry) => isListedIn(entry.members, kind, id));
  if (!project) return null;
  const index = indexVault(data);
  const copy = index[kind].get(id);
  if (!copy) return null;
  const copyHash = itemHash(kind, copy);
  for (const [sourceId, item] of index[kind] as Map<string, object>) {
    if (sourceId === id || spaceOfCredential(kind, sourceId, inForce) !== PERSONAL_SPACE_ID) continue;
    const hash = itemHash(kind, item);
    if (hash === copyHash && projectCopyId(project.uid, sourceId, hash) === id) return sourceId;
  }
  return null;
}

export type PersonalCopyPlan =
  /** The id to use: the item itself (personal already), or its personal copy (`created`: what to add). */
  | { status: 'ok'; id: string; created: { keys: SSHKey[]; identities: Identity[]; proxyProfiles: ProxyProfile[] } }
  /** The secret of the item (or of the key / identity its copy needs) is not readable here: no copy (3.7). */
  | { status: 'unreadableSecret'; warning: SplitPersonalUsesWarning };

/**
 * 3.7 / 7.2 «Личный хост и ключ проекта»: the id a personal item uses for
 * the key, identity or proxy profile `id` — itself when it is personal, else
 * its personal copy `copyId('personal', id)` (made when missing, with the
 * copies its copy needs), exactly as `splitPersonalUses` makes them. Pure.
 *
 * Only the chain of `id` counts: a pending split elsewhere in the vault
 * (another personal host on another project key, one whose secret is not
 * readable here) neither makes this plan fail nor adds its copies — those
 * are `splitPersonalUses`'s own job (M5), which also switches their
 * references.
 */
export function planPersonalCopy(
  data: TeamSyncLocalData,
  projects: readonly ProjectSpace[],
  kind: ProjectCredentialKind,
  id: string,
): PersonalCopyPlan {
  const empty = { keys: [], identities: [], proxyProfiles: [] };
  const field = kind === 'keys' ? 'identityFileId' : kind === 'identities' ? 'identityId' : 'proxyProfileId';
  const probe = { id: '\u0000clowder-personal-copy-probe', label: '', hostname: '', username: '', tags: [], os: 'linux', [field]: id } as Host;
  // The probe is the only host and there are no group configs; the keys,
  // identities and proxy profiles stay whole (the copies and their sources).
  const split = splitPersonalUses({ ...data, hosts: [probe], groupConfigs: [] }, projectsInForce(projects));
  // The probe's own failure: `id`, or the listed X of a dangling `copyId('personal', X)`.
  const failed = split.warnings.find((warning) =>
    warning.kind === kind && (warning.id === id || copyId(PERSONAL_SPACE_ID, warning.id) === id));
  if (failed) return { status: 'unreadableSecret', warning: failed };
  const switched = split.data.hosts[0] as unknown as Record<string, unknown>;
  const resolved = typeof switched?.[field] === 'string' ? switched[field] as string : id;
  const createdIds = new Set(split.created.map((entry) => `${entry.kind}:${entry.id}`));
  // The copies the probe's id needs: it, and the copies it points at (an identity's key, a proxy's identity).
  const chain = new Set<string>();
  const walk = (itemKind: ProjectCredentialKind, itemId: unknown): void => {
    const entry = `${itemKind}:${itemId}`;
    if (!nonEmptyId(itemId) || !createdIds.has(entry) || chain.has(entry)) return;
    chain.add(entry);
    if (itemKind === 'identities') {
      walk('keys', arrayOf(split.data.identities).find((item) => item.id === itemId)?.keyId);
    } else if (itemKind === 'proxyProfiles') {
      walk('identities', arrayOf(split.data.proxyProfiles).find((item) => item.id === itemId)?.config?.identityId);
    }
  };
  walk(kind, resolved);
  const pick = <T extends { id: string }>(itemKind: ProjectCredentialKind, items: T[] | undefined): T[] =>
    arrayOf(items).filter((item) => chain.has(`${itemKind}:${item.id}`));
  if (chain.size === 0) return { status: 'ok', id: resolved, created: empty };
  return {
    status: 'ok',
    id: resolved,
    created: {
      keys: pick('keys', split.data.keys),
      identities: pick('identities', split.data.identities),
      proxyProfiles: pick('proxyProfiles', split.data.proxyProfiles),
    },
  };
}

// ---------------------------------------------------------------------------
// A3b: the removal in the project (R4, 3.13)
// ---------------------------------------------------------------------------

/**
 * One entry of `removals_v1` (4.2, 3.13): written on this device only.
 * - A key, identity or proxy profile the user removed from the project here
 *   (after the vault write, with the hash of the removed version, п. 1);
 *   `pushed` once an upload carried its `removed` record.
 * - A host, package snippet or group settings an upload of this device
 *   removed from the project file by P2 (`pushed: true` from the start,
 *   п. 16): back with the same hash while the file lacks it — removed again.
 */
export interface RemovalEntry {
  kind: ProjectItemKind;
  /** The item id; the path of a group config. */
  id: string;
  at: number;
  /** `projectItemHash` of the removed version. */
  hash: string;
  pushed: boolean;
  /** The item's name when it was removed (notices). */
  label?: string;
  [unknown: string]: unknown;
}

/** At most this many journal entries (3.13 п. 10). */
export const REMOVAL_JOURNAL_LIMIT = 1000;
/** Pushed entries older than this go (3.13 п. 10). */
export const REMOVAL_PUSHED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** `deviceId` prefix of the marked duplicate in `syncMeta.deletions` (3.13 п. 3, № 18). */
export const CLOWDER_R4_DELETION_MARK = 'clowder-r4:';

const removalKeyOf = (kind: string, id: string): string => `${kind}:${id}`;
/**
 * A8 (gate4-1): one removal record — the item, the removed version and the
 * time of the removal. The same removal sent again (from a cache) has all
 * four; a new removal of the same item has another time.
 */
export const removalRecordIdentity = (record: { kind?: unknown; id?: unknown; hash?: unknown; at?: unknown }): string =>
  JSON.stringify([record.kind, record.id, record.hash, record.at]);

/** One stored journal entry, or null when it is not one (dropped). Unknown fields are kept. */
export function normalizeRemovalEntry(value: unknown): RemovalEntry | null {
  if (!isRecord(value)) return null;
  const { kind, id, at, hash } = value;
  if (typeof kind !== 'string' || !(PROJECT_ITEM_KINDS as readonly string[]).includes(kind)) return null;
  if (!nonEmptyId(id)) return null;
  if (typeof at !== 'number' || !Number.isFinite(at)) return null;
  if (typeof hash !== 'string' || !SHA256_HEX_PATTERN.test(hash)) return null;
  const entry: RemovalEntry = { ...value, kind: kind as ProjectItemKind, id, at, hash, pushed: value.pushed === true };
  if (entry.label !== undefined && typeof entry.label !== 'string') delete entry.label;
  return entry;
}

/** One entry per item (the last one wins), in order; anything that is not an entry is dropped. */
function uniqueRemovalEntries(entries: readonly unknown[]): RemovalEntry[] {
  const byItem = new Map<string, RemovalEntry>();
  for (const value of entries) {
    const entry = normalizeRemovalEntry(value);
    if (!entry) continue;
    const key = removalKeyOf(entry.kind, entry.id);
    byItem.delete(key);
    byItem.set(key, entry);
  }
  return [...byItem.values()];
}

/**
 * A stored `removals_v1` (`{ v: 1, entries }`): its entries, or null when
 * this version cannot read it (then it is never written over, 4.2).
 */
export function normalizeRemovalJournal(value: unknown): RemovalEntry[] | null {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.entries)) return null;
  return uniqueRemovalEntries(value.entries);
}

/**
 * 3.13 п. 10: the journal kept — pushed entries older than 30 days go, at
 * most 1000 (the newest), one per item. Pure (`now` is passed).
 */
export function pruneRemovalJournal(entries: readonly RemovalEntry[], now: number): RemovalEntry[] {
  const kept = uniqueRemovalEntries(entries).filter((entry) => !(entry.pushed && now - entry.at > REMOVAL_PUSHED_TTL_MS));
  if (kept.length <= REMOVAL_JOURNAL_LIMIT) return kept;
  const newest = new Set([...kept].sort((a, b) => b.at - a.at).slice(0, REMOVAL_JOURNAL_LIMIT));
  return kept.filter((entry) => newest.has(entry));
}

/** The journal entry of the version of `item` removed now (п. 1). */
export function removalEntryOf(
  kind: ProjectItemKind,
  item: object,
  at: number,
  options: { scope?: ProjectItemHashScope; pushed?: boolean } = {},
): RemovalEntry {
  const record = item as Record<string, unknown>;
  const id = kind === 'groupConfigs' ? normalizeTeamGroupPath(record.path) : String(record.id ?? '');
  const label = kind === 'groupConfigs'
    ? id
    : kind === 'hosts'
      ? sourceLabelOf('hosts', record)
      : labelOf(kind === 'snippets' ? 'snippets' : kind, record);
  return { kind, id, at, hash: itemHash(kind, item, options.scope), pushed: options.pushed === true, label };
}

/** An active removal record of a project (3.13 п. 6): a key, identity or proxy profile removed in the project. */
export interface ProjectRemovalRecord {
  kind: ProjectCredentialKind;
  id: string;
  at: number;
  /** `projectItemHash` of the removed version. */
  hash: string;
  /** The device that removed it (`clowderMeta.removed[].by`), when known. */
  by?: string;
}

const isCredentialKind = (value: unknown): value is ProjectCredentialKind =>
  typeof value === 'string' && (PROJECT_CREDENTIAL_KINDS as readonly string[]).includes(value);

/**
 * 3.13 п. 3 (№ 18): the duplicate of a `removed` record for members on
 * Clowder 1.0.0 — `{ entityType, id, deletedAt: at, deviceId: 'clowder-r4:' + hash }`.
 */
export function markedRemovalDeletion(record: Pick<ProjectRemovalRecord, 'kind' | 'id' | 'at' | 'hash'>): SyncDeletionRecord {
  return { entityType: record.kind, id: record.id, deletedAt: record.at, deviceId: `${CLOWDER_R4_DELETION_MARK}${record.hash}` };
}

/**
 * 3.13 п. 6, п. 12: the marked records of a payload's `syncMeta.deletions`
 * (the hash comes from the mark). Records of the manager without the mark
 * are not removals of keys, identities or proxy profiles: Clowder 1.0.0
 * writes one whenever a key stops being used by a host.
 */
export function readMarkedRemovalDeletions(payload: Partial<SyncPayload> | null | undefined): ProjectRemovalRecord[] {
  const out: ProjectRemovalRecord[] = [];
  for (const record of arrayOf(payload?.syncMeta?.deletions)) {
    if (!isRecord(record) || !isCredentialKind(record.entityType) || !nonEmptyId(record.id)) continue;
    if (typeof record.deletedAt !== 'number' || !Number.isFinite(record.deletedAt)) continue;
    const device = typeof record.deviceId === 'string' ? record.deviceId : '';
    if (!device.startsWith(CLOWDER_R4_DELETION_MARK)) continue;
    const hash = device.slice(CLOWDER_R4_DELETION_MARK.length);
    if (!SHA256_HEX_PATTERN.test(hash)) continue;
    out.push({ kind: record.entityType, id: record.id, at: record.deletedAt, hash });
  }
  return out;
}

const compareDeletionRecords = (a: SyncDeletionRecord, b: SyncDeletionRecord): number =>
  a.entityType.localeCompare(b.entityType) || a.id.localeCompare(b.id);

/**
 * 3.13 п. 3: `syncMeta.deletions` of an upload with the marked duplicate of
 * every `removed` record (`clowderMeta.removed`) whose item the upload does
 * not hold — it replaces the manager's own record for the same id. Run last,
 * after the sync engine computed the upload's deletions. The payload itself
 * when nothing changes (also without `syncMeta`).
 */
export function withMarkedRemovalDeletions<T extends Partial<SyncPayload>>(
  payload: T,
  removed: ReadonlyArray<Pick<ProjectRemovalRecord, 'kind' | 'id' | 'at' | 'hash'>> | null | undefined,
): T {
  const meta = payload?.syncMeta;
  if (!meta || !Array.isArray(meta.deletions)) return payload;
  const marked = new Map<string, SyncDeletionRecord>();
  for (const record of arrayOf(removed)) {
    if (!isRecord(record) || !isCredentialKind(record.kind) || !nonEmptyId(record.id)) continue;
    if (typeof record.at !== 'number' || !Number.isFinite(record.at) || !SHA256_HEX_PATTERN.test(String(record.hash))) continue;
    if (credentialIdsIn(payload, record.kind).includes(record.id)) continue;
    const key = removalKeyOf(record.kind, record.id);
    const current = marked.get(key);
    if (!current || record.at >= current.deletedAt) marked.set(key, markedRemovalDeletion(record));
  }
  if (marked.size === 0) return payload;
  const kept = meta.deletions.filter((record) => !marked.has(removalKeyOf(record?.entityType, record?.id)));
  const deletions = [...kept, ...marked.values()].sort(compareDeletionRecords);
  const same = deletions.length === meta.deletions.length
    && deletions.every((record, index) => JSON.stringify(record) === JSON.stringify(meta.deletions[index]));
  return same ? payload : { ...payload, syncMeta: { ...meta, deletions } };
}

/**
 * 3.13 п. 6: the active removal records of a project file — its
 * `clowderMeta.removed`, its marked `syncMeta.deletions` and the device
 * cache's `removed` (`meta_cache_v1`) — for ids the file does not hold. Per
 * item the newest (the one naming its device first). A8 (gate4-1): a record
 * this device saw cancelled (`cancelled`: the item was in the file again,
 * 4.5) is never active again — a device that missed that file sends it
 * again from its cache. Pure.
 */
export function activeRemovalRecords(input: {
  file: Partial<SyncPayload> | null | undefined;
  fileRemoved?: readonly ClowderMetaRemoved[] | null;
  cacheRemoved?: readonly ClowderMetaRemoved[] | null;
  cancelled?: readonly ClowderMetaRemoved[] | null;
}): ProjectRemovalRecord[] {
  const present: Record<ProjectCredentialKind, Set<string>> = {
    keys: new Set(credentialIdsIn(input.file, 'keys')),
    identities: new Set(credentialIdsIn(input.file, 'identities')),
    proxyProfiles: new Set(credentialIdsIn(input.file, 'proxyProfiles')),
  };
  const cancelled = new Set(arrayOf(input.cancelled).filter(isRecord).map((record) => removalRecordIdentity(record)));
  const out = new Map<string, ProjectRemovalRecord>();
  const add = (record: ProjectRemovalRecord) => {
    if (present[record.kind].has(record.id)) return;
    if (cancelled.has(removalRecordIdentity(record))) return;
    const key = removalKeyOf(record.kind, record.id);
    const current = out.get(key);
    if (!current || record.at > current.at || (record.at === current.at && !current.by && record.by)) out.set(key, record);
  };
  const fromMeta = (records: readonly ClowderMetaRemoved[] | null | undefined) => {
    for (const record of arrayOf(records)) {
      if (!isRecord(record) || !isCredentialKind(record.kind) || !nonEmptyId(record.id)) continue;
      if (typeof record.at !== 'number' || !Number.isFinite(record.at) || !SHA256_HEX_PATTERN.test(String(record.hash))) continue;
      add({
        kind: record.kind, id: record.id, at: record.at, hash: record.hash,
        ...(typeof record.by === 'string' && record.by ? { by: record.by } : {}),
      });
    }
  };
  fromMeta(input.fileRemoved);
  for (const record of readMarkedRemovalDeletions(input.file)) add(record);
  fromMeta(input.cacheRemoved);
  return [...out.values()].sort((a, b) => a.at - b.at);
}

/**
 * 3.13 п. 9 (`withoutRemovedItems`): `payload` without every item that has
 * an active removal (the journal, the file, the cache) with the same hash —
 * the regular upload, the upload after a pull, the re-upload after the
 * manager's merge, after a key change and «Сделать общей» alike. Another
 * version of the item stays (an edit wins over the removal). Snippets are
 * hashed with the payload's own project hosts. The payload itself when
 * nothing is left out.
 */
export function withoutRemovedItems<P extends Partial<SyncPayload>>(
  payload: P,
  removals: ReadonlyArray<{ kind: ProjectItemKind; id: string; hash: string }> | null | undefined,
  scope: ProjectGroupScope,
): P {
  const hashes = new Map<string, Set<string>>();
  for (const removal of arrayOf(removals)) {
    if (!isRecord(removal) || !nonEmptyId(removal.id) || typeof removal.hash !== 'string') continue;
    const key = removalKeyOf(removal.kind, removal.id);
    if (!hashes.has(key)) hashes.set(key, new Set());
    (hashes.get(key) as Set<string>).add(removal.hash);
  }
  if (hashes.size === 0 || !payload) return payload;
  const hashScope: ProjectItemHashScope = {
    ...scope,
    hostIds: arrayOf(payload.hosts).filter((host) => isRecord(host) && inProjectGroup(host.group, scope)).map((host) => host.id),
  };
  let changed = false;
  const next: Record<string, unknown> = { ...(payload as object) };
  for (const kind of PROJECT_ITEM_KINDS) {
    const items = (payload as Record<string, unknown>)[kind];
    if (!Array.isArray(items)) continue;
    const kept = items.filter((item) => {
      if (!isRecord(item)) return true;
      const id = kind === 'groupConfigs' ? normalizeTeamGroupPath(item.path) : item.id;
      const set = nonEmptyId(id) ? hashes.get(removalKeyOf(kind, id)) : undefined;
      if (!set) return true;
      try {
        return !set.has(itemHash(kind, item, hashScope));
      } catch {
        return true;
      }
    });
    if (kept.length !== items.length) {
      changed = true;
      next[kind] = kept;
    }
  }
  return changed ? (next as P) : payload;
}

/**
 * A3b fix r3 (3.13 п. 7–8, 3.6 п. 6, 7.2, 7.3): what a key, identity or
 * proxy profile id stands for among `removedIds` (the ids with an active
 * removal record of a project): the id itself, or the removed Y whose
 * automatic personal copy `copyId('personal', Y)` it is — the copy the
 * removal leaves personal carries the removed secret (3.5 treats it as Y
 * too). null: neither. «Решено по умолчанию»: the personal copy counts
 * whatever its content now (the safe side; a new key can always be added).
 */
export function removedIdResolver(
  removedIds: Partial<Record<ProjectCredentialKind, Iterable<string>>> | null | undefined,
): (kind: ProjectCredentialKind, id: string) => string | null {
  const byId: Record<ProjectCredentialKind, Map<string, string>> = { keys: new Map(), identities: new Map(), proxyProfiles: new Map() };
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    for (const id of removedIds?.[kind] ?? []) {
      if (!nonEmptyId(id)) continue;
      byId[kind].set(id, id);
      const personal = copyId(PERSONAL_SPACE_ID, id);
      if (!byId[kind].has(personal)) byId[kind].set(personal, id);
    }
  }
  return (kind, id) => byId[kind]?.get(id) ?? null;
}

/** An item a plan of «Добавить в проект» would list that stands for a removed one. */
export interface RemovedPlanItem {
  kind: ProjectCredentialKind;
  /** The id it would be listed under (a new copy, or a copy that is here). */
  id: string;
  /** Its source. */
  sourceId: string;
  /** The id `isRemoved` matched when it is not `id`: the source, or the item the source is a copy of. */
  removedId?: string;
}

/**
 * 3.13 п. 7, 3.6 п. 6, 3.5, 7.2: the items an ok plan of «Добавить в
 * проект» would newly list in `target` (a new copy, or a copy that is here
 * and is listed now — the request and every key or identity it brings
 * along) that stand for an item removed in the project (`isRemoved`):
 * - the listed id itself (the same id every time for the same version);
 * - its source — a personal item (or its personal copy, by the predicate)
 *   with the removed id, for example after a restore or a rejoin;
 * - the item here that the source is the copy of (`projectCopyId(uid, X,
 *   hash X)` of an X here: a copy another device of yours made).
 * Such an item is never shared again: its secret would go to every member
 * under another id. Items the project has already (its own, the original of
 * a personal copy, an older copy) are not new: they are not named.
 */
export function removedItemsOfPlan(
  data: TeamSyncLocalData,
  target: ProjectSpace,
  projects: readonly ProjectSpace[],
  plan: Extract<AddToProjectPlan, { status: 'ok' }>,
  isRemoved: (kind: ProjectCredentialKind, id: string) => boolean,
): RemovedPlanItem[] {
  const all = projects.some((project) => project.id === target.id)
    ? projects.map((project) => (project.id === target.id ? target : project))
    : [target, ...projects];
  const groupScope = projectGroupScope(target, all);
  const hashScope: ProjectItemHashScope = {
    ...groupScope,
    hostIds: groupScope.groupPath
      ? arrayOf(data.hosts).filter((host) => inProjectGroup(host.group, groupScope)).map((host) => host.id)
      : [],
  };
  const copySourceOf = recognizedCopySources(indexVault(data), target.uid, hashScope);
  const out: RemovedPlanItem[] = [];
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    for (const step of plan.steps) {
      if (step.kind !== kind) continue;
      if (step.action !== 'newCopy' && !(step.action === 'existingCopy' && step.adopt)) continue;
      if (isRemoved(kind, step.id)) {
        out.push({ kind, id: step.id, sourceId: step.sourceId });
        continue;
      }
      const origins = [step.sourceId, copySourceOf(kind, step.sourceId)]
        .filter((id): id is string => nonEmptyId(id) && id !== step.id);
      const removedId = origins.find((id) => isRemoved(kind, id));
      if (removedId !== undefined) out.push({ kind, id: step.id, sourceId: step.sourceId, removedId });
    }
  }
  return out;
}

/**
 * 3.13, 3.6 п. 6, 7.2: the items «Добавить в проект» of `request` would
 * list in `target` that stand for an item removed in the project
 * (`removedItemsOfPlan`): its new copy (`projectCopyId`, the same id every
 * time for the same version), a copy that is here already, and the key or
 * identity it brings along — by their ids, their sources (a personal item
 * with the removed id: the key of a personal identity, the identity of a
 * proxy profile) and the items those are copies of. Such an item is never
 * shared again: the next round would remove it again with its cascade, or
 * its secret would go out under a new id. Modelled as a new copy (no older
 * copy of `copies_v1` is offered); empty when the plan cannot be made.
 */
export function removedCopiesOfAdd(
  data: TeamSyncLocalData,
  target: ProjectSpace,
  request: { kind: ProjectCredentialKind; id: string },
  projects: readonly ProjectSpace[],
  isRemoved: (kind: ProjectCredentialKind, id: string) => boolean,
): RemovedPlanItem[] {
  let plan: AddToProjectPlan;
  try {
    plan = planAddToProject(data, target, request, { projects, confirmOtherProjects: true });
  } catch {
    return [];
  }
  if (plan.status !== 'ok') return [];
  return removedItemsOfPlan(data, target, projects, plan, isRemoved);
}

/** The project's items that use one key, identity or proxy profile (the window 7.3: «Используют хостов проекта: 3»). */
export interface ProjectItemUses {
  hosts: Array<{ id: string; label: string }>;
  groupConfigs: string[];
  identities: Array<{ id: string; label: string }>;
  proxyProfiles: Array<{ id: string; label: string }>;
}

const referencesTarget = (item: Record<string, unknown>, sourceKind: ReferenceSourceKind, kind: ProjectCredentialKind, id: string): boolean =>
  credentialFieldsOf(sourceKind).some(({ field, target }) =>
    (target === kind || (target === 'credential' && (kind === 'keys' || kind === 'identities')))
    && readReferenceIds(item, field).includes(id));

/**
 * The project's hosts and group configs (its group, without other projects'
 * subtrees), identities and proxy profiles (`project.members`) that use the
 * key, identity or proxy profile `id` (3.6 fields).
 */
export function findProjectItemUses(
  data: TeamSyncLocalData,
  project: ProjectSpace,
  projects: readonly ProjectSpace[],
  kind: ProjectCredentialKind,
  id: string,
): ProjectItemUses {
  const all = projects.some((entry) => entry.id === project.id) ? projects : [project, ...projects];
  const scope = projectGroupScope(project, all);
  const pick = projectItemsPick(scope, project.members);
  const uses: ProjectItemUses = { hosts: [], groupConfigs: [], identities: [], proxyProfiles: [] };
  if (!normalizeTeamGroupPath(scope.groupPath)) return uses;
  for (const host of arrayOf(data.hosts)) {
    if (isRecord(host) && pick.host(host) && referencesTarget(host, 'hosts', kind, id)) {
      uses.hosts.push({ id: host.id, label: sourceLabelOf('hosts', host) });
    }
  }
  for (const config of arrayOf(data.groupConfigs)) {
    if (isRecord(config) && pick.config(config) && referencesTarget(config, 'groupConfigs', kind, id)) {
      uses.groupConfigs.push(normalizeTeamGroupPath(config.path));
    }
  }
  for (const identity of arrayOf(data.identities)) {
    if (isRecord(identity) && identity.id !== id && pick.identity(identity.id) && referencesTarget(identity, 'identities', kind, id)) {
      uses.identities.push({ id: identity.id, label: labelOf('identities', identity) });
    }
  }
  for (const profile of arrayOf(data.proxyProfiles)) {
    if (isRecord(profile) && profile.id !== id && pick.proxy(profile.id) && referencesTarget(profile, 'proxyProfiles', kind, id)) {
      uses.proxyProfiles.push({ id: profile.id, label: labelOf('proxyProfiles', profile) });
    }
  }
  return uses;
}

/** One key, identity or proxy profile to remove from the project (3.13). */
export interface ProjectItemRemoval {
  kind: ProjectCredentialKind;
  id: string;
}

export interface RemoveProjectItemsResult<T extends TeamSyncLocalData> {
  /** The vault after the removal; `data` itself when nothing changed. */
  data: T;
  /** What was removed (the version removed: its hash for the journal). */
  removed: Array<{ kind: ProjectCredentialKind; id: string; label: string; hash: string }>;
  /**
   * 3.13 п. 8: personal items use it and its personal copy cannot be made
   * here (an unreadable secret): it is not removed, its project references
   * are removed all the same and it is no longer the project's (the caller
   * unlists it).
   */
  kept: Array<{ kind: ProjectCredentialKind; id: string; label: string; warning: SplitPersonalUsesWarning }>;
  /** Personal copies made first (3.7). */
  copies: Array<{ kind: ProjectCredentialKind; id: string; sourceId: string }>;
  /** The project's items whose reference was removed (the cascade, п. 2). */
  unlinked: ProjectItemUses;
}

/**
 * 3.13 п. 2 and п. 8: the keys, identities and proxy profiles `items` of
 * `project` leave the vault in one change.
 * - Personal items (hosts outside every project group, personal group
 *   configs, identities and proxy profiles no project lists) that use one
 *   switch to its personal copy first (`copyId('personal', id)`, 3.7; made
 *   as `splitPersonalUses` makes it). When that copy cannot be made (its
 *   secret is not readable here) the item is not removed (`kept`).
 * - The cascade: the references of the project's items (its hosts and group
 *   configs, the identities and proxy profiles `project.members` lists) are
 *   removed — as «Снять ссылку» does (a key login goes to the password or
 *   the automatic login). Nothing of personal items or other projects is
 *   removed.
 * `project.members`: the list (the UI) or the round's members (a receiver).
 * Pure; ids not here are ignored.
 */
export function removeProjectItems<T extends TeamSyncLocalData>(
  data: T,
  project: ProjectSpace,
  projects: readonly ProjectSpace[],
  items: readonly ProjectItemRemoval[],
): RemoveProjectItemsResult<T> {
  const all = projects.some((entry) => entry.id === project.id)
    ? projects.map((entry) => (entry.id === project.id ? project : entry))
    : [project, ...projects];
  const empty: RemoveProjectItemsResult<T> = {
    data, removed: [], kept: [], copies: [], unlinked: { hosts: [], groupConfigs: [], identities: [], proxyProfiles: [] },
  };
  const index = indexVault(data);
  const seen = new Set<string>();
  const targets = arrayOf(items).filter((item) => {
    const key = removalKeyOf(item?.kind, item?.id);
    if (!isCredentialKind(item?.kind) || !nonEmptyId(item?.id) || seen.has(key) || !index[item.kind].has(item.id)) return false;
    seen.add(key);
    return true;
  });
  if (targets.length === 0) return empty;
  const isPersonalPath = (path: unknown) => !all.some((entry) => isPathInTeamScope(path, entry.groupPath));
  const isPersonalCredential = (kind: ProjectCredentialKind, id: string) => spaceOfCredential(kind, id, all) === PERSONAL_SPACE_ID;
  const personalPick = {
    host: (host: Host) => isPersonalPath(host.group),
    config: (config: GroupConfig) => isPersonalPath(config.path),
    identity: (id: string) => isPersonalCredential('identities', id),
    proxy: (id: string) => isPersonalCredential('proxyProfiles', id),
  };
  const usedPersonally = (target: ProjectItemRemoval): boolean =>
    arrayOf(data.hosts).some((host) => isRecord(host) && personalPick.host(host) && referencesTarget(host, 'hosts', target.kind, target.id))
    || arrayOf(data.groupConfigs).some((config) => isRecord(config) && personalPick.config(config)
      && referencesTarget(config, 'groupConfigs', target.kind, target.id))
    || arrayOf(data.identities).some((identity) => isRecord(identity) && identity.id !== target.id
      && personalPick.identity(identity.id) && referencesTarget(identity, 'identities', target.kind, target.id))
    || arrayOf(data.proxyProfiles).some((profile) => isRecord(profile) && profile.id !== target.id
      && personalPick.proxy(profile.id) && referencesTarget(profile, 'proxyProfiles', target.kind, target.id));

  /** The listed item a personal copy `copyId('personal', X)` was made of. */
  const personalCopySource = (kind: ProjectCredentialKind, copy: string): string => {
    for (const entry of all) {
      for (const id of entry.members?.[kind] ?? []) if (nonEmptyId(id) && copyId(PERSONAL_SPACE_ID, id) === copy) return id;
    }
    return '';
  };

  // 3.7 first: personal uses switch to personal copies.
  let current: T = data;
  const idMap = emptyIdMap();
  const kept: RemoveProjectItemsResult<T>['kept'] = [];
  const copies: RemoveProjectItemsResult<T>['copies'] = [];
  const removable: ProjectItemRemoval[] = [];
  for (const target of targets) {
    if (!usedPersonally(target)) {
      removable.push(target);
      continue;
    }
    const plan = planPersonalCopy(current, all, target.kind, target.id);
    if (plan.status !== 'ok') {
      kept.push({ kind: target.kind, id: target.id, label: labelOf(target.kind, index[target.kind].get(target.id)), warning: plan.warning });
      continue;
    }
    for (const kind of PROJECT_CREDENTIAL_KINDS) {
      const created = plan.created[kind] as Array<{ id: string }>;
      if (created.length === 0) continue;
      const here = new Set(arrayOf((current as TeamSyncLocalData)[kind] as Array<{ id: string }> | undefined).map((item) => item.id));
      const fresh = created.filter((item) => !here.has(item.id));
      if (fresh.length === 0) continue;
      for (const item of fresh) copies.push({ kind, id: item.id, sourceId: personalCopySource(kind, item.id) });
      current = { ...current, [kind]: [...arrayOf((current as TeamSyncLocalData)[kind] as unknown[] | undefined), ...fresh] } as T;
    }
    if (plan.id !== target.id) idMap[target.kind][target.id] = plan.id;
    removable.push(target);
  }
  if (hasMappedIds(idMap)) {
    current = mapReferenceSources(current, personalPick, (item, sourceKind) =>
      rewriteReferences(item, sourceKind, (targetKind, value) => mappedReference(targetKind, value, idMap)));
  }

  // The cascade in the project (also for an item kept as personal: it leaves the project).
  const scope = projectGroupScope(project, all);
  const unlinked: ProjectItemUses = { hosts: [], groupConfigs: [], identities: [], proxyProfiles: [] };
  for (const target of targets) {
    const uses = findProjectItemUses(current, project, all, target.kind, target.id);
    unlinked.hosts.push(...uses.hosts.filter((use) => !unlinked.hosts.some((entry) => entry.id === use.id)));
    unlinked.groupConfigs.push(...uses.groupConfigs.filter((path) => !unlinked.groupConfigs.includes(path)));
    unlinked.identities.push(...uses.identities.filter((use) => !seen.has(removalKeyOf('identities', use.id))
      && !unlinked.identities.some((entry) => entry.id === use.id)));
    unlinked.proxyProfiles.push(...uses.proxyProfiles.filter((use) => !seen.has(removalKeyOf('proxyProfiles', use.id))
      && !unlinked.proxyProfiles.some((entry) => entry.id === use.id)));
  }
  current = unlinkProjectReferences(current, scope, project.members, targets.map((target) => ({ kind: target.kind, id: target.id })));

  // The removal itself.
  const drop = new Set(removable.map((target) => removalKeyOf(target.kind, target.id)));
  const removed: RemoveProjectItemsResult<T>['removed'] = removable.map((target) => {
    const item = index[target.kind].get(target.id) as object;
    return { kind: target.kind, id: target.id, label: labelOf(target.kind, item), hash: itemHash(target.kind, item) };
  });
  if (drop.size > 0) {
    const without = <I>(kind: ProjectCredentialKind, list: I[] | undefined): I[] | undefined => (Array.isArray(list)
      ? list.filter((item) => !(isRecord(item) && drop.has(removalKeyOf(kind, String(item.id)))))
      : list);
    const identities = without('identities', current.identities);
    const proxyProfiles = without('proxyProfiles', current.proxyProfiles);
    current = {
      ...current,
      keys: without('keys', current.keys) as SSHKey[],
      ...(identities !== undefined ? { identities } : {}),
      ...(proxyProfiles !== undefined ? { proxyProfiles } : {}),
    };
  }
  return { data: current, removed, kept, copies, unlinked };
}

/**
 * A3b (3.13 п. 2–3): what the cascade of a removal changed in one of the
 * project's items, kept in the journal entry of the removal (on this device
 * only) so that a removal the edit of a teammate cancels takes its cascade
 * back too («удаление отменяется»). Only reference fields (3.6) and the
 * login fields the cascade resets are kept — never a secret.
 */
export interface CascadeUndo {
  kind: ReferenceSourceKind;
  /** The item id; the path of a group config. */
  id: string;
  /** `projectItemHash` of the item right after the cascade: it is restored only while it is still that version. */
  hash: string;
  /** The changed fields (dotted for a nested reference field) with their values before the cascade. */
  set: Record<string, unknown>;
  /** The changed fields the item did not have before the cascade. */
  unset: string[];
}

/** The login fields a cascade may reset with a key reference (`withoutDanglingKeyLogin`). */
const CASCADE_LOGIN_FIELDS: Readonly<Record<ReferenceSourceKind, readonly string[]>> = Object.freeze({
  hosts: ['authMethod', 'authPolicyVersion', 'identityFilePaths', 'identityAgent', 'identitiesOnly', 'useSshAgent'],
  groupConfigs: ['authMethod', 'authPolicyVersion', 'identityFilePaths', 'identityAgent', 'identitiesOnly', 'useSshAgent'],
  identities: ['authMethod'],
  proxyProfiles: [],
});

/** The fields a cascade may change in an item of `kind` (and that a `CascadeUndo` may restore). */
const cascadeFieldsOf = (kind: ReferenceSourceKind): string[] =>
  uniqueIds([...credentialFieldsOf(kind).map((entry) => entry.field), ...CASCADE_LOGIN_FIELDS[kind]]);

const readFieldPath = (item: Record<string, unknown>, path: string): { has: boolean; value?: unknown } => {
  const dot = path.indexOf('.');
  if (dot < 0) return hasOwn(item, path) && item[path] !== undefined ? { has: true, value: item[path] } : { has: false };
  const parent = item[path.slice(0, dot)];
  const child = path.slice(dot + 1);
  return isRecord(parent) && hasOwn(parent, child) && parent[child] !== undefined
    ? { has: true, value: parent[child] }
    : { has: false };
};

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const cascadeSourcesOf = (data: TeamSyncLocalData, kind: ReferenceSourceKind): Map<string, Record<string, unknown>> => {
  const items = (kind === 'hosts' ? data.hosts : kind === 'groupConfigs' ? data.groupConfigs
    : kind === 'identities' ? data.identities : data.proxyProfiles) as unknown[] | undefined;
  const out = new Map<string, Record<string, unknown>>();
  for (const item of arrayOf(items)) {
    if (!isRecord(item)) continue;
    const id = kind === 'groupConfigs' ? normalizeTeamGroupPath(item.path) : item.id;
    if (nonEmptyId(id) && !out.has(id)) out.set(id, item);
  }
  return out;
};

/**
 * 3.13 п. 2–3: the undo of a cascade — for each item of `unlinked` (the
 * result of `removeProjectItems`), the fields that differ between `before`
 * and `after` (`cascadeFieldsOf`) with their values before. Pure.
 */
export function cascadeUndoOf(before: TeamSyncLocalData, after: TeamSyncLocalData, unlinked: ProjectItemUses): CascadeUndo[] {
  const out: CascadeUndo[] = [];
  const ids: Record<ReferenceSourceKind, string[]> = {
    hosts: unlinked.hosts.map((use) => use.id),
    groupConfigs: unlinked.groupConfigs.map((path) => normalizeTeamGroupPath(path)),
    identities: unlinked.identities.map((use) => use.id),
    proxyProfiles: unlinked.proxyProfiles.map((use) => use.id),
  };
  for (const kind of ['hosts', 'groupConfigs', 'identities', 'proxyProfiles'] as const) {
    if (ids[kind].length === 0) continue;
    const was = cascadeSourcesOf(before, kind);
    const now = cascadeSourcesOf(after, kind);
    for (const id of uniqueIds(ids[kind])) {
      const old = was.get(id);
      const next = now.get(id);
      if (!old || !next || old === next) continue;
      const set: Record<string, unknown> = {};
      const unset: string[] = [];
      for (const field of cascadeFieldsOf(kind)) {
        const a = readFieldPath(old, field);
        const b = readFieldPath(next, field);
        if (a.has === b.has && sameJson(a.value, b.value)) continue;
        if (a.has) set[field] = a.value;
        else unset.push(field);
      }
      if (Object.keys(set).length === 0 && unset.length === 0) continue;
      out.push({ kind, id, hash: itemHash(kind, next), set, unset });
    }
  }
  return out;
}

/** One stored `CascadeUndo`, or null when it is not one (its fields limited to `cascadeFieldsOf`). */
function normalizeCascadeUndo(value: unknown): CascadeUndo | null {
  if (!isRecord(value)) return null;
  const kind = value.kind;
  if (kind !== 'hosts' && kind !== 'groupConfigs' && kind !== 'identities' && kind !== 'proxyProfiles') return null;
  if (!nonEmptyId(value.id) || typeof value.hash !== 'string' || !SHA256_HEX_PATTERN.test(value.hash)) return null;
  const allowed = new Set(cascadeFieldsOf(kind));
  const set: Record<string, unknown> = {};
  for (const [field, fieldValue] of Object.entries(isRecord(value.set) ? value.set : {})) {
    if (allowed.has(field) && fieldValue !== undefined) set[field] = fieldValue;
  }
  const unset = arrayOf(value.unset as unknown[] | undefined)
    .filter((field): field is string => typeof field === 'string' && allowed.has(field) && !hasOwn(set, field));
  if (Object.keys(set).length === 0 && unset.length === 0) return null;
  return { kind, id: value.id, hash: value.hash, set, unset };
}

const withFieldPath = (item: Record<string, unknown>, path: string, has: boolean, value?: unknown): Record<string, unknown> => {
  const dot = path.indexOf('.');
  if (dot < 0) {
    if (has) return { ...item, [path]: value };
    const { [path]: _dropped, ...rest } = item;
    return rest;
  }
  const parentKey = path.slice(0, dot);
  const child = path.slice(dot + 1);
  const parent = isRecord(item[parentKey]) ? item[parentKey] as Record<string, unknown> : null;
  if (!parent) return has ? { ...item, [parentKey]: { [child]: value } } : item;
  if (has) return { ...item, [parentKey]: { ...parent, [child]: value } };
  const { [child]: _dropped, ...rest } = parent;
  return { ...item, [parentKey]: rest };
};

/**
 * 3.13 п. 3 («удаление отменяется»): the cascade of a removal the edit of
 * a teammate cancelled is taken back — each item of `undo` that is still
 * the version the cascade left (its hash) gets its fields back; an item
 * changed since (by you or by a teammate) stays as it is. Applying it again
 * changes nothing (the item is no longer that version). `data` itself when
 * nothing is restored.
 */
export function restoreCascade<T extends TeamSyncLocalData>(data: T, undo: readonly unknown[] | null | undefined): T {
  const records = arrayOf(undo as unknown[] | undefined).map(normalizeCascadeUndo).filter((record): record is CascadeUndo => record !== null);
  if (records.length === 0) return data;
  let next: T = data;
  for (const record of records) {
    const field = record.kind;
    const items = arrayOf((next as TeamSyncLocalData)[field] as unknown[] | undefined);
    const index = items.findIndex((item) => isRecord(item)
      && (field === 'groupConfigs' ? normalizeTeamGroupPath(item.path) : item.id) === record.id);
    if (index < 0) continue;
    const current = items[index] as Record<string, unknown>;
    let hash: string;
    try {
      hash = itemHash(field, current);
    } catch {
      continue;
    }
    if (hash !== record.hash) continue;
    let restored = current;
    for (const [path, value] of Object.entries(record.set)) restored = withFieldPath(restored, path, true, value);
    for (const path of record.unset) restored = withFieldPath(restored, path, false);
    const list = [...items];
    list[index] = restored;
    next = { ...next, [field]: list };
  }
  return next;
}

/**
 * 3.13 п. 16: hosts, package snippets and group configs (by path) removed
 * from the vault as they are (no cascade: nothing references them by id
 * but jump chains, which may dangle, 3.10). The vault itself when none is
 * here.
 */
export function removeVaultItems<T extends TeamSyncLocalData>(
  data: T,
  items: ReadonlyArray<{ kind: 'hosts' | 'snippets' | 'groupConfigs'; id: string }>,
): T {
  const drop = new Set(arrayOf(items).map((item) => removalKeyOf(item.kind, item.kind === 'groupConfigs' ? normalizeTeamGroupPath(item.id) : item.id)));
  if (drop.size === 0) return data;
  const hosts = arrayOf(data.hosts).filter((host) => !drop.has(removalKeyOf('hosts', host.id)));
  const snippets = arrayOf(data.snippets).filter((snippet) => !drop.has(removalKeyOf('snippets', snippet.id)));
  const groupConfigs = Array.isArray(data.groupConfigs)
    ? data.groupConfigs.filter((config) => !drop.has(removalKeyOf('groupConfigs', normalizeTeamGroupPath(config?.path))))
    : data.groupConfigs;
  if (hosts.length === arrayOf(data.hosts).length && snippets.length === arrayOf(data.snippets).length
    && (groupConfigs?.length ?? 0) === (data.groupConfigs?.length ?? 0)) return data;
  return { ...data, hosts, snippets, ...(groupConfigs !== undefined ? { groupConfigs } : {}) };
}

// ---------------------------------------------------------------------------
// A4: several projects on one device (3.4 «Отделить копию», 3.16)
// ---------------------------------------------------------------------------

/**
 * 3.4 / 3.16: the keys, identities and proxy profiles the OTHER projects
 * here list (the projects whose list is in force). For a round of
 * `projectId` they are never its own: it never lists, pulls, overwrites or
 * removes one (another project's item is always «чужой» for it).
 */
export function otherProjectsMembers(projectId: string, projects: readonly ProjectSpace[]): CredentialIdLists {
  return unionCredentialIds(...projectsInForce(projects)
    .filter((project) => project.id !== projectId)
    .map((project) => project.members));
}

/** Host and snippet ids (the team item ids) of `data` that lie in another project's group here (3.16). */
export interface OtherProjectItemIds {
  hosts: string[];
  snippets: string[];
}

/**
 * 3.16: the hosts and package snippets of `data` that lie in the group of a
 * project here other than `projectId` (by their path, 3.14). A round of
 * `projectId` never takes one into its group, never asks about it as a
 * copy outside the group (P4c) and never overwrites it. Empty when there is
 * no other project with a group.
 */
export function findOtherProjectItems(
  data: Pick<TeamSyncLocalData, 'hosts' | 'snippets'>,
  projectId: string,
  projects: readonly ProjectGroupEntry[],
): OtherProjectItemIds {
  const others = projects.filter((project) => project.id !== projectId && normalizeTeamGroupPath(project.groupPath));
  if (others.length === 0) return { hosts: [], snippets: [] };
  const elsewhere = (path: unknown): boolean => {
    const space = spaceOfPath(path, projects);
    return space !== PERSONAL_SPACE_ID && space !== projectId;
  };
  return {
    hosts: uniqueIds(arrayOf(data.hosts).filter((host) => elsewhere(host.group)).map((host) => host.id)),
    snippets: uniqueIds(arrayOf(data.snippets).filter((snippet) => elsewhere(snippet.package)).map((snippet) => snippet.id)),
  };
}

/** One item «Отделить копию для «B»» takes out of project B (3.4). */
export interface ProjectSplitItem {
  kind: ProjectCredentialKind;
  /** The id the file of B brings and another project lists here. */
  id: string;
  /** `projectCopyId(B uid, id, hash)`: the copy B's items use from now on. */
  copyId: string;
  /** `projectItemHash` of B's file version: the `removed` record carries it (3.13). */
  hash: string;
  label: string;
}

export type ProjectSplitPlan =
  | {
      status: 'ok';
      items: ProjectSplitItem[];
      /** The copies, made from B's file versions (every field but `id` and `order`). */
      created: Pick<AddToProjectCreated, 'keys' | 'identities' | 'proxyProfiles'>;
      /** The id → copy id map B's references switch by. */
      idMap: SpaceIdMap;
    }
  /** The file's version of an item carries a secret this device cannot read: no copy (nothing changed). */
  | { status: 'unreadableSecret'; kind: ProjectCredentialKind; id: string; label: string }
  /** An item is not in the file (nothing to copy from). */
  | { status: 'notInFile'; kind: ProjectCredentialKind; id: string };

/**
 * 3.4 «Отделить копию для «B»» (A4): for each id the file of project B
 * (`file`, as decrypted — never healed with this device's secrets: the
 * item here is another project's) brings while another project here lists
 * it, a copy `projectCopyId(B, X, hash of the file's X)` of the FILE's
 * version (3.5: every field but `id` and `order`, the source's times; a key
 * by path without its passphrase). An identity's key and a proxy profile's
 * identity that are split too point at their copies. Pure; the caller adds
 * the copies, switches B's references (`applyProjectSplit`) and records the
 * removal of each X in B (3.13: B's members lose X if they did not change
 * it; here X stays in the other project).
 */
export function planProjectSplit(
  file: Partial<SyncPayload> | null | undefined,
  projectUid: string,
  requests: ReadonlyArray<{ kind: ProjectCredentialKind; id: string }>,
): ProjectSplitPlan {
  const wanted = emptyCredentialIdLists();
  for (const request of arrayOf(requests)) {
    if (nonEmptyId(request?.id) && !wanted[request.kind].includes(request.id)) wanted[request.kind].push(request.id);
  }
  const index: Record<ProjectCredentialKind, Map<string, object>> = {
    keys: firstById(arrayOf(file?.keys)),
    identities: firstById(arrayOf(file?.identities)),
    proxyProfiles: firstById(arrayOf(file?.proxyProfiles)),
  };
  const items: ProjectSplitItem[] = [];
  const idMap: Record<ProjectCredentialKind, Record<string, string>> = { keys: {}, identities: {}, proxyProfiles: {} };
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    for (const id of wanted[kind]) {
      const item = index[kind].get(id);
      if (!item) return { status: 'notInFile', kind, id };
      if (hasUnreadableSecret(kind, item)) return { status: 'unreadableSecret', kind, id, label: labelOf(kind, item) };
      const hash = itemHash(kind, item);
      const copyId = projectCopyId(projectUid, id, hash);
      idMap[kind][id] = copyId;
      items.push({ kind, id, copyId, hash, label: labelOf(kind, item) });
    }
  }
  const created: Pick<AddToProjectCreated, 'keys' | 'identities' | 'proxyProfiles'> = { keys: [], identities: [], proxyProfiles: [] };
  for (const split of items) {
    const source = index[split.kind].get(split.id) as Record<string, unknown>;
    const retarget: CopyRetarget = {};
    if (split.kind === 'identities' && nonEmptyId(source.keyId) && idMap.keys[source.keyId]) {
      retarget.keyId = idMap.keys[source.keyId];
    }
    const config = isRecord(source.config) ? source.config : null;
    if (split.kind === 'proxyProfiles' && config && nonEmptyId(config.identityId) && idMap.identities[config.identityId]) {
      retarget.identityId = idMap.identities[config.identityId];
    }
    const copy = buildSpaceCopy(split.kind, source as never, split.copyId, 'project', retarget);
    (created[split.kind] as object[]).push(copy);
  }
  return { status: 'ok', items, created, idMap };
}

/**
 * The split applied to this device's vault (3.4): each copy is added when
 * it is not here yet (one with its id here already is kept as it is), and
 * every reference of the project's items (its hosts and group configs, the
 * identities and proxy profiles `members` lists) to a split id switches to
 * its copy. Nothing else is touched: the other project's item stays as it
 * is. `data` itself when nothing changes.
 */
export function applyProjectSplit<T extends TeamSyncLocalData>(
  data: T,
  scope: ProjectGroupScope,
  members: Partial<CredentialIdLists> | null | undefined,
  plan: Pick<Extract<ProjectSplitPlan, { status: 'ok' }>, 'created' | 'idMap'>,
): T {
  const here = indexVault(data);
  const missing = {
    keys: plan.created.keys.filter((item) => !here.keys.has(item.id)),
    identities: plan.created.identities.filter((item) => !here.identities.has(item.id)),
    proxyProfiles: plan.created.proxyProfiles.filter((item) => !here.proxyProfiles.has(item.id)),
    snippets: [] as Snippet[],
  };
  const withCopies = withCreatedItems(data, missing);
  const copyIds = unionCredentialIds(
    { identities: plan.created.identities.map((item) => item.id) },
    { proxyProfiles: plan.created.proxyProfiles.map((item) => item.id) },
  );
  return retargetProjectReferences(withCopies, scope, unionCredentialIds(members, copyIds), plan.idMap);
}

/**
 * A4 (3.4, 3.13 п. 6): the cascade of a removal made to follow the project
 * file. An item of the project the cascade changed (`before` → `after`, its
 * uses in `unlinked`) whose version in `file` points a cleared reference
 * field at another item — not a removed one (`removedIds`) — takes the
 * file's value there instead of none, and the file's login fields the
 * cascade reset with it: the member who removed the item pointed it there
 * («Отделить копию для «B»»: the copy). A field the file leaves empty, or
 * still points at the removed item, stays cleared; every other field stays
 * this device's. `after` itself when nothing follows.
 */
export function cascadeFollowingFile<T extends TeamSyncLocalData>(
  before: TeamSyncLocalData,
  after: T,
  unlinked: ProjectItemUses,
  file: Partial<SyncPayload> | null | undefined,
  removedIds: Partial<CredentialIdLists>,
): T {
  if (!file) return after;
  const removed = new Set(PROJECT_CREDENTIAL_KINDS.flatMap((kind) => removedIds[kind] ?? []));
  let next: T = after;
  for (const record of cascadeUndoOf(before, after, unlinked)) {
    const fileItem = cascadeSourcesOf(file as TeamSyncLocalData, record.kind).get(record.id);
    if (!fileItem) continue;
    const referenceFields = new Set<string>(credentialFieldsOf(record.kind).map((entry) => entry.field));
    const follow: Array<{ field: string; has: boolean; value?: unknown }> = [];
    for (const field of Object.keys(record.set)) {
      if (!referenceFields.has(field)) continue;
      const inFile = readFieldPath(fileItem, field);
      if (inFile.has && nonEmptyId(inFile.value) && !removed.has(inFile.value)) follow.push({ field, has: true, value: inFile.value });
    }
    if (follow.length === 0) continue;
    // Every other field the cascade changed takes the file's value too (none where the file has none).
    const followed = new Set(follow.map((entry) => entry.field));
    for (const field of [...Object.keys(record.set), ...record.unset]) {
      if (followed.has(field)) continue;
      const inFile = readFieldPath(fileItem, field);
      const removedValue = referenceFields.has(field) && inFile.has && nonEmptyId(inFile.value) && removed.has(inFile.value);
      follow.push(removedValue ? { field, has: false } : { field, has: inFile.has, value: inFile.value });
    }
    const items = arrayOf((next as TeamSyncLocalData)[record.kind] as unknown[] | undefined);
    const index = items.findIndex((item) => isRecord(item)
      && (record.kind === 'groupConfigs' ? normalizeTeamGroupPath(item.path) : item.id) === record.id);
    if (index < 0) continue;
    let item = items[index] as Record<string, unknown>;
    for (const entry of follow) item = withFieldPath(item, entry.field, entry.has, entry.value);
    const list = [...items];
    list[index] = item;
    next = { ...next, [record.kind]: list };
  }
  return next;
}

/**
 * A4 (3.4 / 3.16), the project manager's last line: an upload of a project
 * never carries a key, identity or proxy profile another project here lists
 * — whatever the list, the base or a merged file of this project say (for
 * Freedom before `migration_v1` too: its upload by references). Throws
 * `ProjectForeignItemError`; `payload` itself when it carries none.
 */
export function refuseOtherProjectItems<P extends Partial<SyncPayload>>(payload: P, otherListed: Partial<CredentialIdLists>): P {
  const foreign: Array<{ kind: ProjectCredentialKind; id: string }> = [];
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    const listed = new Set(otherListed[kind] ?? []);
    if (listed.size === 0) continue;
    for (const item of arrayOf(payload[kind] as Array<{ id?: unknown }> | undefined)) {
      if (nonEmptyId(item?.id) && listed.has(item.id)) foreign.push({ kind, id: item.id });
    }
  }
  if (foreign.length > 0) throw new ProjectForeignItemError(foreign);
  return payload;
}

/**
 * «Объединить» without a base loses nothing here (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.17 «Повторный вход», team-sync.md P3,
 * N5; A8 f1).
 *
 * Nothing is agreed for the group yet (a join, a rejoin after «Покинуть
 * проект» — which erased the base —, a restore, a return from 1.0.0) and the
 * pull resolves an item both sides hold that no base knows by the project's
 * version (P3: «ни одна база его не знает — командная»). When this device's
 * version differs, it stays here as a personal copy, and the round says so:
 * - hosts, package snippets and group settings in `<группа>_mine` (as
 *   «Вынести в «Личные»», 3.22 п. 3) — the next free `<группа>_mineN` when
 *   that path is another project's or holds other group settings;
 * - scripts, keys, identities and proxy profiles beside the original, in no
 *   project's list (personal).
 * The copy id is `copyId('personal', 'kept:<kind>:<id>:<hash>')`: the same
 * version kept on two of your devices is one copy, and it is never the id of
 * an automatic personal copy (3.7). Nothing of it is in the project slice:
 * it never reaches the project file. Pure.
 */
import type { GroupConfig, Host, Snippet } from '../../../domain/models';
import type { SyncPayload } from '../../../domain/sync';
import {
  copyId,
  hasCredentialIds,
  PERSONAL_SPACE_ID,
  PROJECT_CREDENTIAL_KINDS,
  projectItemHash,
  spaceOfPath,
  splitPersonalUses,
  type CredentialIdLists,
  type ProjectCredentialKind,
  type ProjectGroupEntry,
  type ProjectGroupScope,
  type ProjectItemHashScope,
  type ProjectItemKind,
  type ProjectItemKinds,
  type ProjectSpace,
} from '../../../domain/projectSpaces';
import {
  isPathInTeamScope,
  normalizeTeamGroupPath,
  teamGroupConfigHasSettings,
  type TeamSyncLocalData,
  type TeamSyncPayload,
} from '../../../domain/teamSync';

/** One item the pull gave the project's version, kept here as a personal copy. */
export interface KeptPersonalCopy {
  kind: ProjectItemKind;
  /** The item's id (a group setting: its path). */
  id: string;
  label: string;
  /** The copy's id (a group setting: its path). */
  copyId: string;
}

export interface KeptPersonalCopies<T extends TeamSyncLocalData> {
  /** The vault with the copies. */
  data: T;
  /** Where the hosts, package snippets and group settings were kept. */
  group: string;
  items: KeptPersonalCopy[];
}

export interface KeepReplacedInput<T extends TeamSyncLocalData> {
  /** This device's vault as the round goes on with it. */
  data: T;
  /** The project slice of `data` the pull resolves. */
  local: Partial<SyncPayload>;
  /** The project file as the round sees it (normalized). */
  file: Partial<SyncPayload>;
  /** The content base of the pull (the agreed, else the stored base), or none. */
  base: Partial<SyncPayload> | null | undefined;
  /** The project's group scope (the other projects' groups cut out). */
  scope: ProjectGroupScope;
  /** Every project here: `<группа>_mine` must be personal. */
  projects: readonly ProjectGroupEntry[];
}

const KINDS: readonly ProjectItemKind[] = ['hosts', 'snippets', 'groupConfigs', 'keys', 'identities', 'proxyProfiles'];
const MAX_TARGETS = 99;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const arrayOf = <T>(value: readonly T[] | null | undefined): T[] =>
  (Array.isArray(value) ? value.filter((item): boolean => isRecord(item)) : []);

const keyOf = (kind: ProjectItemKind, item: Record<string, unknown>): string => {
  const value = kind === 'groupConfigs' ? normalizeTeamGroupPath(item.path) : item.id;
  return typeof value === 'string' ? value : '';
};

const labelOf = (kind: ProjectItemKind, item: Record<string, unknown>, key: string): string => {
  const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
  if (kind === 'groupConfigs') return key;
  return text(item.label) ?? (kind === 'identities' ? text(item.username) : null) ?? key;
};

const withoutOrder = (item: Record<string, unknown>): Record<string, unknown> => {
  const { order: _order, ...rest } = item;
  return rest;
};

const movedPath = (path: unknown, from: string, to: string): string => {
  const normalized = normalizeTeamGroupPath(path);
  return normalized === from ? to : `${to}${normalized.slice(from.length)}`;
};

/**
 * `data` with a personal copy of each item of `local` that `file` holds in
 * another version no base knows (the pull gives it the project's version);
 * null when there is none.
 */
export function keepReplacedAsPersonalCopies<T extends TeamSyncLocalData>(
  input: KeepReplacedInput<T>,
): KeptPersonalCopies<T> | null {
  const groupPath = normalizeTeamGroupPath(input.scope.groupPath);
  if (!groupPath) return null;
  const inGroup = (path: unknown) => isPathInTeamScope(path, groupPath);
  const hostIds = new Set<string>();
  for (const host of [...arrayOf(input.local.hosts), ...arrayOf(input.file.hosts)]) {
    if (typeof host.id === 'string' && inGroup(host.group)) hostIds.add(host.id);
  }
  const hashScope: ProjectItemHashScope = { ...input.scope, hostIds };
  const hashOf = (kind: ProjectItemKind, item: unknown): string =>
    (projectItemHash as (kind: ProjectItemKind, item: unknown, scope: ProjectItemHashScope) => string)(kind, item, hashScope);

  // What the pull gives the project's version: both sides, no base, other content.
  const replaced: Array<{ kind: ProjectItemKind; key: string; item: Record<string, unknown>; hash: string }> = [];
  for (const kind of KINDS) {
    const theirs = new Map<string, Record<string, unknown>>();
    for (const item of arrayOf((input.file as Record<string, unknown[] | undefined>)[kind])) {
      const key = keyOf(kind, item as Record<string, unknown>);
      if (key && !theirs.has(key)) theirs.set(key, item as Record<string, unknown>);
    }
    const known = new Set(arrayOf((input.base as Record<string, unknown[] | undefined> | null | undefined)?.[kind])
      .map((item) => keyOf(kind, item as Record<string, unknown>)));
    const seen = new Set<string>();
    for (const item of arrayOf((input.local as Record<string, unknown[] | undefined>)[kind])) {
      const mine = item as Record<string, unknown>;
      const key = keyOf(kind, mine);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const version = theirs.get(key);
      if (!version || known.has(key)) continue;
      // A group config without settings holds nothing the project's version would replace.
      if (kind === 'groupConfigs' && !teamGroupConfigHasSettings(mine as unknown as GroupConfig)) continue;
      const hash = hashOf(kind, mine);
      if (hash === hashOf(kind, version)) continue;
      replaced.push({ kind, key, item: mine, hash });
    }
  }
  if (replaced.length === 0) return null;

  const vaultOf = (kind: ProjectItemKind): Record<string, unknown>[] =>
    arrayOf((input.data as unknown as Record<string, unknown[] | undefined>)[kind]) as Record<string, unknown>[];
  const configs = new Map(vaultOf('groupConfigs').map((config) => [normalizeTeamGroupPath(config.path), config]));
  const configsToKeep = replaced.filter((entry) => entry.kind === 'groupConfigs');
  // `<группа>_mine`: personal, and no other group settings where these go.
  let target = '';
  for (let index = 1; index <= MAX_TARGETS && !target; index += 1) {
    const candidate = `${groupPath}_mine${index === 1 ? '' : index}`;
    if (spaceOfPath(candidate, input.projects) !== PERSONAL_SPACE_ID) continue;
    const free = configsToKeep.every((entry) => {
      const there = configs.get(movedPath(entry.key, groupPath, candidate));
      return !there || hashOf('groupConfigs', there) === entry.hash;
    });
    if (free) target = candidate;
  }
  if (!target) return null;

  const added: Record<ProjectItemKind, Record<string, unknown>[]> = {
    hosts: [], snippets: [], groupConfigs: [], keys: [], identities: [], proxyProfiles: [],
  };
  const groups: string[] = [];
  const packages: string[] = [];
  const items: KeptPersonalCopy[] = [];
  for (const { kind, key, item, hash } of replaced) {
    // The copy is of the vault's own item (the slice is the project's view of it).
    const source = vaultOf(kind).find((existing) => keyOf(kind, existing) === key) ?? item;
    const label = labelOf(kind, source, key);
    if (kind === 'groupConfigs') {
      const path = movedPath(key, groupPath, target);
      // These settings are kept there already (an earlier round, another device of yours).
      if (configs.has(path)) continue;
      added.groupConfigs.push({ ...withoutOrder(source), path });
      groups.push(path);
      items.push({ kind, id: key, label, copyId: path });
      continue;
    }
    const id = copyId(PERSONAL_SPACE_ID, `kept:${kind}:${key}:${hash}`);
    // This version is kept already (an earlier round, another device of yours).
    if (vaultOf(kind).some((existing) => existing.id === id)) continue;
    const copy: Record<string, unknown> = { ...withoutOrder(source), id };
    if (kind === 'hosts' && inGroup((source as unknown as Host).group)) {
      copy.group = movedPath((source as unknown as Host).group, groupPath, target);
      groups.push(copy.group as string);
    } else if (kind === 'snippets' && inGroup((source as unknown as Snippet).package)) {
      copy.package = movedPath((source as unknown as Snippet).package, groupPath, target);
      packages.push(copy.package as string);
    }
    added[kind].push(copy);
    items.push({ kind, id: key, label, copyId: id });
  }
  if (items.length === 0) return null;

  const withAdded = <K extends ProjectItemKind>(kind: K): ProjectItemKinds[K][] =>
    [...vaultOf(kind), ...added[kind]] as unknown as ProjectItemKinds[K][];
  const union = (list: readonly string[] | undefined, more: readonly string[]): string[] => {
    const out = [...(list ?? [])];
    for (const path of more) {
      if (!out.some((known) => normalizeTeamGroupPath(known) === path)) out.push(path);
    }
    return out;
  };
  const data = { ...input.data } as T;
  for (const kind of KINDS) {
    if (added[kind].length > 0) (data as unknown as Record<string, unknown>)[kind] = withAdded(kind);
  }
  if (groups.length > 0) data.customGroups = union(input.data.customGroups, [target, ...groups]);
  if (packages.length > 0) data.snippetPackages = union(input.data.snippetPackages, packages);
  return { data, group: target, items };
}

/**
 * MB-5: keep rule K versions (`conflict.local` on `conflict.fields`) as personal
 * copies without overwriting the existing project items in `data`.
 */
export function keepRuleKAsPersonalCopies<T extends TeamSyncLocalData>(input: {
  data: T;
  conflicts: readonly { collection: string; key: string; fields: readonly string[]; local: unknown }[];
  slice: TeamSyncPayload;
  removals?: readonly { kind: string; id: string }[];
  scope: { groupPath: string };
  projects: readonly ProjectSpace[];
}): KeptPersonalCopies<T> | null {
  const groupPath = normalizeTeamGroupPath(input.scope.groupPath);
  if (!groupPath || input.conflicts.length === 0) return null;
  const removed = new Set((input.removals ?? []).map((entry) => `${entry.kind}:${entry.id}`));
  const withFields = (base: Record<string, unknown>, conflict: { fields: readonly string[]; local: unknown }): Record<string, unknown> => {
    const out = { ...base };
    const local = (conflict.local ?? {}) as Record<string, unknown>;
    for (const field of conflict.fields) {
      if (field in local) out[field] = local[field];
      else delete out[field];
    }
    return out;
  };
  const mineSlice: Record<string, unknown[]> = {
    hosts: [...arrayOf(input.slice.hosts)],
    snippets: [...arrayOf(input.slice.snippets)],
    groupConfigs: [...arrayOf(input.slice.groupConfigs)],
    keys: [...arrayOf(input.slice.keys)],
    identities: [...arrayOf(input.slice.identities)],
    proxyProfiles: [...arrayOf(input.slice.proxyProfiles)],
  };
  const dataWithMine: Record<string, unknown> = { ...(input.data as unknown as Record<string, unknown>) };
  for (const kind of KINDS) {
    dataWithMine[kind] = [...arrayOf((input.data as unknown as Record<string, unknown[] | undefined>)[kind])];
  }
  for (const conflict of input.conflicts) {
    const kind = conflict.collection as ProjectItemKind;
    if (!KINDS.includes(kind) || removed.has(`${kind}:${conflict.key}`)) continue;
    const sliceList = mineSlice[kind] as Record<string, unknown>[];
    const sliceIdx = sliceList.findIndex((item) => keyOf(kind, item) === conflict.key);
    if (sliceIdx < 0) continue;
    sliceList[sliceIdx] = withFields(sliceList[sliceIdx], conflict);
    const vaultList = dataWithMine[kind] as Record<string, unknown>[];
    const vaultIdx = vaultList.findIndex((item) => keyOf(kind, item) === conflict.key);
    if (vaultIdx >= 0) vaultList[vaultIdx] = withFields(vaultList[vaultIdx], conflict);
  }
  const kept = keepReplacedAsPersonalCopies({
    data: dataWithMine as T,
    local: mineSlice as unknown as TeamSyncLocalData,
    file: input.slice,
    base: null,
    scope: input.scope,
    projects: input.projects,
  });
  if (!kept) return null;
  const out = { ...kept.data } as T;
  for (const kind of KINDS) {
    const orig = arrayOf((input.data as unknown as Record<string, unknown[] | undefined>)[kind]);
    const baseLen = (dataWithMine[kind] as unknown[]).length;
    const added = arrayOf((kept.data as unknown as Record<string, unknown[] | undefined>)[kind]).slice(baseLen);
    (out as unknown as Record<string, unknown>)[kind] = added.length > 0 ? [...orig, ...added] : (input.data as unknown as Record<string, unknown>)[kind];
  }
  return { data: out, group: kept.group, items: kept.items };
}

/**
 * MB-6: for a viewer with `teamTake`, move new own hosts, snippets and group
 * settings into `<group>_mine`/`_mineN`, unlist new project credentials, and
 * make personal copies of project credentials those moved items use (3.7).
 */
export function moveViewerNewOwnItemsOut<T extends TeamSyncLocalData>(input: {
  data: T;
  own: { hosts: readonly string[]; snippets: readonly string[]; groupSettings: readonly string[] };
  local: TeamSyncPayload;
  remote: Partial<TeamSyncPayload>;
  groupPath: string;
  projects: readonly ProjectSpace[];
  unlist: (ids: CredentialIdLists) => readonly ProjectSpace[];
}): KeptPersonalCopies<T> | null {
  const groupPath = normalizeTeamGroupPath(input.groupPath);
  if (!groupPath) return null;
  const hostSet = new Set(input.own.hosts);
  const snippetSet = new Set(input.own.snippets);
  const configSet = new Set(input.own.groupSettings.map((path) => normalizeTeamGroupPath(path)));
  const newCreds: Record<ProjectCredentialKind, Array<{ id: string; label?: string; username?: string }>> = {
    keys: [], identities: [], proxyProfiles: [],
  };
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    const remoteIds = new Set(((input.remote[kind] ?? []) as Array<{ id?: string }>).map((item) => item?.id).filter(Boolean));
    for (const item of ((input.local[kind] ?? []) as Array<{ id?: string; label?: string; username?: string }>)) {
      if (item?.id && !remoteIds.has(item.id)) newCreds[kind].push({ id: item.id, label: item.label, username: item.username });
    }
  }
  const hasNewCreds = PROJECT_CREDENTIAL_KINDS.some((kind) => newCreds[kind].length > 0);
  if (hostSet.size === 0 && snippetSet.size === 0 && configSet.size === 0 && !hasNewCreds) return null;

  const configs = new Map(arrayOf(input.data.groupConfigs).map((config) => [normalizeTeamGroupPath(config.path), config as unknown as Record<string, unknown>]));
  let target = '';
  for (let index = 1; index <= MAX_TARGETS && !target; index += 1) {
    const candidate = `${groupPath}_mine${index === 1 ? '' : index}`;
    if (spaceOfPath(candidate, input.projects) !== PERSONAL_SPACE_ID) continue;
    const free = [...configSet].every((path) => !configs.has(movedPath(path, groupPath, candidate)));
    if (free) target = candidate;
  }
  if (!target) return null;

  const items: KeptPersonalCopy[] = [];
  const groups: string[] = [];
  const packages: string[] = [];
  const inGroup = (path: unknown) => isPathInTeamScope(path, groupPath);
  const union = (list: readonly string[] | undefined, more: readonly string[]): string[] => {
    const out = [...(list ?? [])];
    for (const path of more) {
      if (!out.some((known) => normalizeTeamGroupPath(known) === path)) out.push(path);
    }
    return out;
  };

  const next = { ...input.data } as T;
  if (hostSet.size > 0) {
    next.hosts = arrayOf(input.data.hosts).map((host) => {
      if (!hostSet.has(host.id)) return host;
      const group = inGroup(host.group) ? movedPath(host.group, groupPath, target) : target;
      groups.push(group);
      items.push({ kind: 'hosts', id: host.id, label: host.label || host.id, copyId: host.id });
      return { ...host, group };
    });
  }
  if (snippetSet.size > 0) {
    next.snippets = arrayOf(input.data.snippets).map((snippet) => {
      if (!snippetSet.has(snippet.id)) return snippet;
      const pkg = inGroup(snippet.package) ? movedPath(snippet.package, groupPath, target) : target;
      packages.push(pkg);
      items.push({ kind: 'snippets', id: snippet.id, label: snippet.label || snippet.id, copyId: snippet.id });
      return { ...snippet, package: pkg };
    });
  }
  if (configSet.size > 0) {
    next.groupConfigs = arrayOf(input.data.groupConfigs).map((config) => {
      const normalized = normalizeTeamGroupPath(config.path);
      if (!configSet.has(normalized)) return config;
      const path = movedPath(normalized, groupPath, target);
      groups.push(path);
      items.push({ kind: 'groupConfigs', id: normalized, label: normalized, copyId: path });
      return { ...config, path };
    });
  }
  if (groups.length > 0) next.customGroups = union(input.data.customGroups, [target, ...groups]);
  if (packages.length > 0) next.snippetPackages = union(input.data.snippetPackages, packages);

  const unlistIds: CredentialIdLists = {
    keys: newCreds.keys.map((item) => item.id),
    identities: newCreds.identities.map((item) => item.id),
    proxyProfiles: newCreds.proxyProfiles.map((item) => item.id),
  };
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    for (const item of newCreds[kind]) {
      items.push({ kind, id: item.id, label: item.label || item.username || item.id, copyId: item.id });
    }
  }
  const projectsAfter = hasCredentialIds(unlistIds) ? input.unlist(unlistIds) : input.projects;
  const split = splitPersonalUses(next, projectsAfter);
  return { data: split.data, group: target, items };
}

/**
 * Team group sync scope (fork: Clowder team sync).
 *
 * One host group path (e.g. "Freedom") is shared with colleagues through a
 * separate cloud target encrypted with a separate team master key. This module
 * is the pure scope logic for that pipeline:
 *
 * - `buildTeamPayload` extracts the shared slice of the local vault: hosts,
 *   group configs, custom groups and snippet packages inside the team group,
 *   plus the closure of everything those hosts/group configs reference
 *   (identities, keys, proxy profiles, scripts) even when it lives outside the
 *   team group. Settings, plugin data, notes, known hosts, port forwarding and
 *   device-local host fields are never part of a team payload.
 * - `applyTeamPayload` merges a remote team payload back into full local
 *   arrays for the existing full-replace importers. Everything outside the
 *   team group is preserved. Identities, keys and proxy profiles are only
 *   upserted (never deleted) in v1, because they may still be used by
 *   personal hosts.
 *
 * Personal sync is not affected by this module.
 */

// Fork (clowder server, B4): rule K for server projects.
import { changedOnBothSides } from './clowderServer/ruleK';
import type {
  GroupConfig,
  Host,
  Identity,
  KnownHost,
  PortForwardingRule,
  ProxyProfile,
  Snippet,
  SSHKey,
  VaultNote,
} from './models';
import {
  assertNoForbiddenAISecrets,
  enforceProjectSnippetRunAllScope,
  extractProjectAIRules,
  extractProjectKnownHosts,
  extractProjectNotes,
  extractProjectPortForwardingRules,
  extractProjectSftpBookmarks,
  isLegacyProjectSyncCategories,
  isPathInProjectCategoryScope,
  knownHostSelectorKey,
  preserveHostSftpBookmarks,
  resolveProjectCategoryScope,
  sanitizeHostSftpBookmarks,
  sanitizeProjectAIRules,
  sanitizeProjectKnownHost,
  sanitizeProjectNote,
  sanitizeProjectPortForwardingRule,
  sanitizeProjectSftpBookmark,
  stripHostSftpBookmarks,
  type ProjectAIRules,
  type ProjectSftpBookmark,
} from './projectCategories';
import {
  normalizeProjectSyncCategories,
  type ProjectSyncCategories,
  type ProjectSyncCategoriesInput,
} from './projectSyncScope';
import type {
  CloudSyncPayloadEntityKey,
  SyncDeletionRecord,
  SyncPayload,
  SyncReliabilityMeta,
} from './sync';
import { findSyncPayloadEncryptedCredentialPaths } from './credentials';
import { normalizeGroupTargetPath } from './hostGroupPathMutations';
import { mergeSyncPayloads } from './syncMerge';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The vault slices the team pipeline reads and writes. */
export interface TeamSyncLocalData {
  hosts: Host[];
  keys: SSHKey[];
  identities?: Identity[];
  proxyProfiles?: ProxyProfile[];
  snippets: Snippet[];
  customGroups: string[];
  snippetPackages?: string[];
  groupConfigs?: GroupConfig[];
  /** Optional v2 project sync categories (omitted on legacy G1 payloads). */
  notes?: VaultNote[];
  noteGroups?: string[];
  portForwardingRules?: PortForwardingRule[];
  knownHosts?: KnownHost[];
  sftpBookmarks?: ProjectSftpBookmark[];
  aiRules?: ProjectAIRules;
  settings?: SyncPayload['settings'];
}

/** A SyncPayload restricted to the team scope, tagged with the team group. */
export type TeamSyncPayload = SyncPayload & {
  teamGroupPath: string;
  sftpBookmarks?: ProjectSftpBookmark[];
  aiRules?: ProjectAIRules;
};

/** Full replacement arrays for the existing vault importers. */
export interface TeamSyncApplyResult {
  hosts: Host[];
  keys: SSHKey[];
  identities: Identity[];
  proxyProfiles: ProxyProfile[];
  snippets: Snippet[];
  customGroups: string[];
  snippetPackages: string[];
  groupConfigs: GroupConfig[];
  /** Present only when enabled via `options.syncCategories` on v2 projects. */
  notes?: VaultNote[];
  noteGroups?: string[];
  portForwardingRules?: PortForwardingRule[];
  knownHosts?: KnownHost[];
  sftpBookmarks?: ProjectSftpBookmark[];
  aiRules?: ProjectAIRules;
  /** Sanitized AI safety rules projection (`commandBlocklist`, `quickMessages`, `hostPermissions` only). */
  settings?: SyncPayload['settings'];
}

/** The in-scope selection of a vault (no device-field stripping). */
export interface TeamScopeSelection {
  teamGroupPath: string;
  hosts: Host[];
  keys: SSHKey[];
  identities: Identity[];
  proxyProfiles: ProxyProfile[];
  snippets: Snippet[];
  customGroups: string[];
  snippetPackages: string[];
  groupConfigs: GroupConfig[];
}

/** References from team items to data that is not shared with the team. */
export type TeamOutOfScopeReference =
  | {
      kind: 'jumpHost';
      sourceType: 'host' | 'groupConfig';
      /** Host id, or group path for group configs. */
      sourceId: string;
      sourceLabel: string;
      targetHostId: string;
      targetLabel?: string;
      /** True when the jump host does not exist locally at all. */
      missing: boolean;
    }
  | {
      /** An ancestor group of the team group carries inherited defaults. */
      kind: 'ancestorGroupConfig';
      path: string;
    };

export class TeamSyncScopeMismatchError extends Error {
  readonly localGroupPath: string;
  readonly remoteGroupPath: string;

  constructor(localGroupPath: string, remoteGroupPath: string) {
    super(
      `Team sync group mismatch: this device shares "${localGroupPath}" but the team file is for "${remoteGroupPath}"`,
    );
    this.name = 'TeamSyncScopeMismatchError';
    this.localGroupPath = localGroupPath;
    this.remoteGroupPath = remoteGroupPath;
  }
}

/**
 * The configured team group changed while a team upload was in flight (a
 * local rename was followed, or another group was picked). The slice was
 * built for `slicedGroupPath`; projecting it onto the new group would upload
 * an empty team file, so nothing is uploaded and the next round retries.
 */
export class TeamSyncGroupChangedError extends Error {
  readonly slicedGroupPath: string;
  readonly currentGroupPath: string | null;

  constructor(slicedGroupPath: string, currentGroupPath: string | null) {
    super(
      `Team group changed during the upload: the slice is for "${slicedGroupPath}", the team group is now "${currentGroupPath ?? ''}"`,
    );
    this.name = 'TeamSyncGroupChangedError';
    this.slicedGroupPath = slicedGroupPath;
    this.currentGroupPath = currentGroupPath;
  }
}

/** Matched by name too, so a copy of this module in another chunk still counts. */
export const isTeamSyncGroupChangedError = (error: unknown): error is TeamSyncGroupChangedError =>
  error instanceof TeamSyncGroupChangedError
  || (Boolean(error) && typeof error === 'object'
    && (error as { name?: unknown }).name === 'TeamSyncGroupChangedError');

// ---------------------------------------------------------------------------
// Scope matching
// ---------------------------------------------------------------------------

/** Normalize a group path the same way group targets are normalized. */
export function normalizeTeamGroupPath(value: unknown): string {
  return typeof value === 'string' ? normalizeGroupTargetPath(value) : '';
}

/**
 * True when `path` is the team group or one of its descendants.
 * "Free" never matches "Freedom": only exact or `teamPath + "/"` prefixes do.
 */
export function isPathInTeamScope(path: unknown, teamPath: unknown): boolean {
  const scope = normalizeTeamGroupPath(teamPath);
  if (!scope) return false;
  const normalized = normalizeTeamGroupPath(path);
  if (!normalized) return false;
  return normalized === scope || normalized.startsWith(`${scope}/`);
}

export function isHostInTeamScope(host: Pick<Host, 'group'>, teamPath: unknown): boolean {
  return isPathInTeamScope(host.group, teamPath);
}

/** Read and normalize the team group carried by a remote payload, if any. */
export function readTeamGroupPathFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const value = (payload as { teamGroupPath?: unknown }).teamGroupPath;
  const normalized = normalizeTeamGroupPath(value);
  return normalized || null;
}

/**
 * Follow a group rename: when the team group (or one of its ancestors) is
 * renamed from `from` to `to`, return the new team path; otherwise return the
 * team path unchanged.
 */
export function remapTeamGroupPath(teamPath: string, from: string, to: string): string {
  const scope = normalizeTeamGroupPath(teamPath);
  const source = normalizeTeamGroupPath(from);
  const target = normalizeTeamGroupPath(to);
  if (!scope || !source || !target) return scope;
  if (scope === source) return target;
  if (scope.startsWith(`${source}/`)) return target + scope.slice(source.length);
  return scope;
}

const requireTeamGroupPath = (teamPath: unknown): string => {
  const scope = normalizeTeamGroupPath(teamPath);
  if (!scope) {
    throw new Error('Team group path is not configured');
  }
  return scope;
};

// ---------------------------------------------------------------------------
// Device-local host fields
// ---------------------------------------------------------------------------

/**
 * Host fields that describe this device rather than the server. They never
 * leave the device through the team pipeline and are always restored from
 * the local copy on apply. Path-based auth (`identityFilePaths`, reference
 * keys with `filePath`) is intentionally NOT listed: teammates keep their own
 * key file at the same path. `order` (the host's place in this device's
 * list) is the device's own too (fix6, R7), as for every team collection.
 */
export const TEAM_DEVICE_LOCAL_HOST_FIELDS = [
  'order',
  'lastConnectedAt',
  'managedSourceId',
  'localShell',
  'localShellArgs',
  'localShellName',
  'localShellIcon',
  'localStartDir',
] as const satisfies ReadonlyArray<keyof Host>;

type MutableHost = Record<string, unknown> & Host;

export function stripTeamDeviceLocalHostFields(host: Host): Host {
  let next: MutableHost | null = null;
  for (const field of TEAM_DEVICE_LOCAL_HOST_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(host, field)) {
      next ??= { ...host } as MutableHost;
      delete next[field];
    }
  }
  // The serial device path is local to the machine the port is plugged into.
  if (host.serialConfig && host.serialConfig.path) {
    next ??= { ...host } as MutableHost;
    next.serialConfig = { ...host.serialConfig, path: '' };
  }
  return next ?? host;
}

/** Device-local fields always come from the local copy (or are absent). */
function mergeTeamHostDeviceFields(incoming: Host, local: Host | undefined): Host {
  const base = stripTeamDeviceLocalHostFields(incoming);
  if (!local) return base;
  const restored: Record<string, unknown> = {};
  for (const field of TEAM_DEVICE_LOCAL_HOST_FIELDS) {
    if (local[field] !== undefined) restored[field] = local[field];
  }
  if (base.serialConfig && local.serialConfig?.path) {
    restored.serialConfig = { ...base.serialConfig, path: local.serialConfig.path };
  }
  return Object.keys(restored).length > 0 ? ({ ...base, ...restored } as Host) : base;
}

// ---------------------------------------------------------------------------
// Scope extraction and closure
// ---------------------------------------------------------------------------

type ReferenceSource = Pick<
  Host,
  | 'identityId'
  | 'telnetIdentityId'
  | 'identityFileId'
  | 'proxyProfileId'
  | 'proxyConfig'
  | 'loginScriptId'
> & Partial<Pick<Host, 'connectScriptIds' | 'outputTriggers' | 'pluginConnection' | 'rdpConfig' | 'vncConfig'>>;

const addId = (set: Set<string>, value: unknown) => {
  if (typeof value === 'string' && value.length > 0) set.add(value);
};

/**
 * Select the team slice of `data`: in-scope hosts, group configs, custom
 * groups, snippet packages and package snippets, plus the closure of the
 * identities, keys, proxy profiles and scripts referenced by in-scope hosts
 * and group configs. Jump hosts outside the scope are NOT pulled in (their ids
 * are kept on the host; see `listTeamOutOfScopeReferences`). Input order is
 * preserved for every collection.
 */
export function collectTeamScope(
  data: TeamSyncLocalData,
  teamPath: unknown,
  options: { otherGroupPaths?: readonly string[] } = {},
): TeamScopeSelection {
  const scope = requireTeamGroupPath(teamPath);
  const inScope = options.otherGroupPaths && options.otherGroupPaths.length > 0
    ? (path: unknown) => isPathInProjectCategoryScope(path, { groupPath: scope, otherGroupPaths: options.otherGroupPaths })
    : (path: unknown) => isPathInTeamScope(path, scope);

  const hosts = (data.hosts ?? []).filter((host) => inScope(host.group));
  const groupConfigs = (data.groupConfigs ?? []).filter((config) => inScope(config.path));
  const customGroups = (data.customGroups ?? []).filter((path) => inScope(path));
  const snippetPackages = (data.snippetPackages ?? []).filter((path) => inScope(path));

  const identityIds = new Set<string>();
  const keyIds = new Set<string>();
  const proxyProfileIds = new Set<string>();
  const scriptIds = new Set<string>();
  const credentialIds = new Set<string>();

  const collectReferences = (source: ReferenceSource) => {
    addId(identityIds, source.identityId);
    addId(identityIds, source.telnetIdentityId);
    addId(identityIds, source.rdpConfig?.identityId);
    addId(identityIds, source.vncConfig?.identityId);
    addId(identityIds, source.proxyConfig?.identityId);
    addId(keyIds, source.identityFileId);
    addId(proxyProfileIds, source.proxyProfileId);
    addId(scriptIds, source.loginScriptId);
    for (const id of source.connectScriptIds ?? []) addId(scriptIds, id);
    for (const trigger of source.outputTriggers ?? []) addId(scriptIds, trigger?.scriptId);
    addId(credentialIds, source.pluginConnection?.credentialId);
  };
  hosts.forEach(collectReferences);
  groupConfigs.forEach(collectReferences);

  const proxyProfiles = (data.proxyProfiles ?? []).filter((profile) => proxyProfileIds.has(profile.id));
  for (const profile of proxyProfiles) addId(identityIds, profile.config?.identityId);

  // Plugin credential references resolve to an identity or a key.
  for (const id of credentialIds) {
    identityIds.add(id);
    keyIds.add(id);
  }

  const identities = (data.identities ?? []).filter((identity) => identityIds.has(identity.id));
  for (const identity of identities) addId(keyIds, identity.keyId);

  const keys = (data.keys ?? []).filter((key) => keyIds.has(key.id));
  const snippets = (data.snippets ?? []).filter(
    (snippet) => inScope(snippet.package) || scriptIds.has(snippet.id),
  );

  return {
    teamGroupPath: scope,
    hosts,
    keys,
    identities,
    proxyProfiles,
    snippets,
    customGroups,
    snippetPackages,
    groupConfigs,
  };
}

/**
 * `syncedAt` of a new team payload: the time plus a random fraction of a
 * millisecond, so two devices building a payload in the same millisecond
 * still stamp different files (the stamp identifies a team file version for
 * `teamPayloadDescendsFrom`). Exactly representable (n/1024).
 */
export function teamSyncStamp(now: number = Date.now(), random: () => number = Math.random): number {
  return Math.floor(now) + Math.floor(random() * 1024) / 1024;
}

/** Every team item may carry `order`: its place in this device's list or tree. */
type TeamOrderedItem = { order?: number };

/**
 * An item as the team sees it: without `order` (fix5 S3a for group configs,
 * fix6 R7 for every collection). The place in a list or tree is this
 * device's own: never sent, never compared, never taken from the team.
 */
export function stripTeamItemOrder<T extends TeamOrderedItem>(item: T): T {
  if (!Object.prototype.hasOwnProperty.call(item, 'order')) return item;
  const { order: _order, ...rest } = item;
  return rest as T;
}

export const stripTeamGroupConfigOrder = (config: GroupConfig): GroupConfig => stripTeamItemOrder(config);

/** The team's copy of an item with this device's own `order` (none for a new item). */
function withLocalOrder<T extends TeamOrderedItem>(incoming: T, local: T | undefined): T {
  const stripped = stripTeamItemOrder(incoming);
  return local?.order !== undefined ? { ...stripped, order: local.order } : stripped;
}

/** An empty field: no value, an empty string, an empty array or an empty object. */
const isEmptyContent = (value: unknown): boolean =>
  value === undefined || value === ''
  || (Array.isArray(value) && value.length === 0)
  || (Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.keys(value as object).length === 0);

/**
 * Deep copy for content comparisons: object keys sorted; empty fields
 * dropped — `undefined`, empty strings (fix6: an empty credential field is
 * no credential, the same as an absent one), and empty arrays and objects
 * (fix7 R1-FP: an editor that saves an unchanged item with `tags: []` did
 * not change it), also once their own fields were dropped.
 */
const canonicalizeContent = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeContent);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const item = isEmptyContent(record[key]) ? undefined : canonicalizeContent(record[key]);
      if (isEmptyContent(item)) continue;
      out[key] = item;
    }
    return out;
  }
  return value;
};

/** The settings of a group config: everything but its path and tree order. */
const groupConfigSettings = (config: GroupConfig): Record<string, unknown> => {
  const { path: _path, order: _order, ...values } = config;
  return canonicalizeContent(values) as Record<string, unknown>;
};

/**
 * True when a group config carries settings. A config with only a path and a
 * tree order (the vault gives every custom group one) is no team data: it is
 * never uploaded and never counts as the team's settings (fix6, R7).
 */
export const teamGroupConfigHasSettings = (config: GroupConfig): boolean =>
  Object.keys(groupConfigSettings(config)).length > 0;

export interface BuildTeamPayloadOptions {
  syncedAt?: number;
  /** Optional v2 category toggles. Omitted / legacy defaults preserve G1 byte-for-byte. */
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null;
  projectId?: string;
  otherGroupPaths?: readonly string[];
}

/**
 * Build the payload uploaded to the team target. Only the team slice and its
 * reference closure are included; device-local host fields, the `order` of
 * every item and group configs without settings are left out.
 *
 * When `options.syncCategories` enables v2 categories (notes, portForwarding,
 * knownHosts, sftpBookmarks, aiRules), only enabled, project-scoped, sanitized
 * categories are attached; legacy callers (syncCategories omitted or legacy
 * defaults) emit zero extra keys (G1).
 */
export function buildTeamPayload(
  data: TeamSyncLocalData,
  teamPath: unknown,
  options: BuildTeamPayloadOptions = {},
): TeamSyncPayload {
  const selection = collectTeamScope(data, teamPath, { otherGroupPaths: options.otherGroupPaths });
  const basePayload: TeamSyncPayload = {
    hosts: selection.hosts.map(stripTeamDeviceLocalHostFields),
    keys: selection.keys.map(stripTeamItemOrder),
    identities: selection.identities.map(stripTeamItemOrder),
    proxyProfiles: selection.proxyProfiles.map(stripTeamItemOrder),
    snippets: selection.snippets.map(stripTeamItemOrder),
    customGroups: selection.customGroups,
    snippetPackages: selection.snippetPackages,
    groupConfigs: selection.groupConfigs.filter(teamGroupConfigHasSettings).map(stripTeamItemOrder),
    syncedAt: options.syncedAt ?? teamSyncStamp(),
    teamGroupPath: selection.teamGroupPath,
  };

  if (isLegacyProjectSyncCategories(options.syncCategories)) {
    return basePayload;
  }

  const categories = normalizeProjectSyncCategories(options.syncCategories, 'legacy');
  const ctx = resolveProjectCategoryScope({
    groupPath: selection.teamGroupPath,
    projectId: options.projectId,
    otherGroupPaths: options.otherGroupPaths,
    projectHosts: selection.hosts,
  });

  const payload: TeamSyncPayload = {
    ...basePayload,
    hosts: categories.sftpBookmarks
      ? basePayload.hosts.map((host) => sanitizeHostSftpBookmarks(host, ctx))
      : basePayload.hosts.map(stripHostSftpBookmarks),
    ...(categories.credentials ? {} : { keys: [], identities: [], proxyProfiles: [] }),
    ...(categories.snippets
      ? {
          snippets: basePayload.snippets.map((snippet) =>
            isPathInProjectCategoryScope(snippet.package, ctx)
              ? enforceProjectSnippetRunAllScope(snippet, ctx)
              : snippet,
          ),
        }
      : { snippets: [], snippetPackages: [] }),
  };

  if (categories.notes) {
    const extracted = extractProjectNotes(data.notes, data.noteGroups, ctx);
    payload.notes = extracted.notes;
    payload.noteGroups = extracted.noteGroups;
  }
  if (categories.portForwarding) {
    payload.portForwardingRules = extractProjectPortForwardingRules(data.portForwardingRules, ctx);
  }
  if (categories.knownHosts) {
    payload.knownHosts = extractProjectKnownHosts(data.knownHosts, ctx);
  }
  if (categories.sftpBookmarks) {
    payload.sftpBookmarks = extractProjectSftpBookmarks(data.sftpBookmarks, ctx);
  }
  if (categories.aiRules) {
    const aiRules = extractProjectAIRules(
      { aiRules: data.aiRules, settingsAi: data.settings?.ai },
      ctx,
    );
    if (aiRules) {
      assertNoForbiddenAISecrets(aiRules);
      payload.aiRules = aiRules;
    }
  }

  return payload;
}

/**
 * Re-project any payload (e.g. a three-way merge result that also saw a
 * remote file written by an un-forked client) onto the team scope before it
 * is uploaded. Keeps `syncedAt` and the reliability metadata.
 */
export function projectTeamPayload(
  payload: SyncPayload & Partial<Pick<TeamSyncPayload, 'sftpBookmarks' | 'aiRules'>>,
  teamPath: unknown,
  options: Omit<BuildTeamPayloadOptions, 'syncedAt'> = {},
): TeamSyncPayload {
  const projected = buildTeamPayload(
    {
      hosts: payload.hosts ?? [],
      keys: payload.keys ?? [],
      identities: payload.identities ?? [],
      proxyProfiles: payload.proxyProfiles ?? [],
      snippets: payload.snippets ?? [],
      customGroups: payload.customGroups ?? [],
      snippetPackages: payload.snippetPackages ?? [],
      groupConfigs: payload.groupConfigs ?? [],
      ...(options.syncCategories
        ? {
            notes: payload.notes,
            noteGroups: payload.noteGroups,
            portForwardingRules: payload.portForwardingRules,
            knownHosts: payload.knownHosts,
            sftpBookmarks: payload.sftpBookmarks,
            aiRules: payload.aiRules,
            settings: payload.settings,
          }
        : {}),
    },
    teamPath,
    { ...options, syncedAt: payload.syncedAt },
  );
  return payload.syncMeta ? { ...projected, syncMeta: payload.syncMeta } : projected;
}

/**
 * Throw when a remote payload declares a different team group than this
 * device. Applying it would delete the local team group (nothing of ours is
 * in the remote scope), so fail closed instead.
 */
export function assertTeamPayloadMatchesGroup(payload: unknown, teamPath: unknown): void {
  const scope = requireTeamGroupPath(teamPath);
  const remote = readTeamGroupPathFromPayload(payload);
  if (remote && remote !== scope) {
    throw new TeamSyncScopeMismatchError(scope, remote);
  }
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/**
 * Replace the scoped part of `local` with `incoming` (matched by key).
 * `canReplace(local, incoming)` may refuse a replacement: the local item is
 * then kept as is and the incoming copy is dropped.
 */
function replaceScoped<T>(
  local: readonly T[],
  incoming: readonly T[],
  keyOf: (item: T) => string,
  isScoped: (item: T) => boolean,
  canReplace: (localItem: T, incomingItem: T) => boolean = () => true,
): T[] {
  const incomingByKey = new Map<string, T>();
  for (const item of incoming) {
    const key = keyOf(item);
    if (!incomingByKey.has(key)) incomingByKey.set(key, item);
  }
  const emitted = new Set<string>();
  const result: T[] = [];
  for (const item of local) {
    const key = keyOf(item);
    const replacement = incomingByKey.get(key);
    if (replacement !== undefined) {
      if (!emitted.has(key)) {
        result.push(canReplace(item, replacement) ? replacement : item);
        emitted.add(key);
      }
      continue;
    }
    if (isScoped(item)) continue;
    result.push(item);
  }
  for (const [key, item] of incomingByKey) {
    if (!emitted.has(key)) {
      result.push(item);
      emitted.add(key);
    }
  }
  return result;
}

/** Upsert by id; an incoming item keeps the local item's `order` (fix6, R7). */
function upsertById<T extends { id: string } & TeamOrderedItem>(local: readonly T[], incoming: readonly T[]): T[] {
  const localById = firstById(local);
  const incomingItems = new Set<T>(incoming);
  return replaceScoped(local, incoming, (item) => item.id, () => false)
    .map((item) => (incomingItems.has(item) ? withLocalOrder(item, localById.get(item.id)) : item));
}

function firstById<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items) if (!map.has(item.id)) map.set(item.id, item);
  return map;
}

export interface ApplyTeamPayloadOptions {
  /**
   * The team group this device synced last (the `teamGroupPath` of the stored
   * sync base). When the team group was switched or renamed by a teammate,
   * local items still inside this previous group may move into the new one.
   */
  previousTeamGroupPath?: string | null;
  /**
   * Team items (by id) whose local copy lives outside the team scope and must
   * stay there: the user moved them out of the group since the last agreed
   * state, or chose to keep them private. Every other local copy outside the
   * scope is taken over by the team (it moves into the group). When omitted,
   * every local copy outside the scope stays (the conservative default).
   */
  keepOutsideIds?: Partial<TeamItemIdSets>;
  /**
   * Optional v2 project sync category toggles. Omitted / legacy defaults
   * preserve exact 1.0/1.1 apply semantics and return shape (G1).
   */
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null;
  projectId?: string;
  otherGroupPaths?: readonly string[];
}

/** Ids of the team items a push can remove: in-scope hosts and package snippets. */
export interface TeamItemIdSets {
  hosts: ReadonlySet<string>;
  snippets: ReadonlySet<string>;
}

/** Plain (storable) form of TeamItemIdSets. */
export interface TeamItemIdLists {
  hosts: string[];
  snippets: string[];
}

const EMPTY_ID_SET: ReadonlySet<string> = new Set<string>();

export const toTeamItemIdSets = (lists: Partial<TeamItemIdLists> | null | undefined): TeamItemIdSets => ({
  hosts: new Set(lists?.hosts ?? []),
  snippets: new Set(lists?.snippets ?? []),
});

/**
 * Ids of the in-scope hosts and in-scope package snippets of a team payload.
 * Closure scripts (referenced snippets outside the group) are not team items:
 * they follow the hosts that use them.
 */
export function collectTeamItemIds(
  payload: Partial<SyncPayload> | null | undefined,
  teamPath: unknown,
): TeamItemIdSets {
  const scope = normalizeTeamGroupPath(teamPath);
  if (!payload || !scope) return { hosts: EMPTY_ID_SET, snippets: EMPTY_ID_SET };
  const inScope = (path: unknown) => isPathInTeamScope(path, scope);
  return {
    hosts: new Set((payload.hosts ?? []).filter((host) => inScope(host.group)).map((host) => host.id)),
    snippets: new Set((payload.snippets ?? []).filter((snippet) => inScope(snippet.package)).map((snippet) => snippet.id)),
  };
}

/**
 * Merge a remote team payload into the local vault and return full arrays for
 * the existing full-replace importers. Pure: no I/O.
 *
 * - hosts: in-scope local hosts are replaced by the remote team hosts (by id);
 *   in-scope local hosts missing remotely are removed; out-of-scope hosts are
 *   untouched. A remote team host whose id lives OUTSIDE the scope locally
 *   (the user dragged it out of the group, or it is a personal host)
 *   replaces the local copy only when it is not in `keepOutsideIds` (the
 *   round passes the ids moved out since the agreed base and the private
 *   ones). Without that option only a local copy still inside the previous
 *   team group (`previousTeamGroupPath`: a teammate switched or renamed the
 *   group) is replaced. Device-local fields come from the local copy.
 * - groupConfigs / customGroups / snippetPackages: the in-scope part is
 *   replaced by the remote one; everything else is kept.
 * - snippets: in-scope package snippets are replaced; remote closure scripts
 *   outside the scope are upserted by id; other local snippets are kept. A
 *   remote in-scope package snippet re-homes a local snippet that lives
 *   outside the scope only under the same rule as hosts.
 * - identities / keys / proxyProfiles: upsert by id only. Nothing is deleted
 *   in v1 because personal hosts may still use them.
 *
 * The remote payload is first re-scoped with the same extractor used for
 * uploads, so out-of-scope data in a remote file (for example one written by
 * an un-forked client) is ignored. Settings, plugin data, notes, known hosts
 * and port forwarding are never read from it.
 */
export function applyTeamPayload(
  localData: TeamSyncLocalData,
  remote: SyncPayload,
  teamPath: unknown,
  options: ApplyTeamPayloadOptions = {},
): TeamSyncApplyResult {
  const scope = requireTeamGroupPath(teamPath);
  assertTeamPayloadMatchesGroup(remote, scope);
  const inScope = options.otherGroupPaths && options.otherGroupPaths.length > 0
    ? (path: unknown) => isPathInProjectCategoryScope(path, { groupPath: scope, otherGroupPaths: options.otherGroupPaths })
    : (path: unknown) => isPathInTeamScope(path, scope);
  const previousScope = normalizeTeamGroupPath(options.previousTeamGroupPath);
  const inPreviousScope = (path: unknown) =>
    Boolean(previousScope) && previousScope !== scope && isPathInTeamScope(path, previousScope);
  // A local item outside the team scope is taken over by the team when the
  // caller does not keep it outside (keepOutsideIds: the user's choice always
  // wins). Without that option: only when it still sits in the group the
  // team used before (teammate-driven switch).
  const keepOutside = options.keepOutsideIds;
  const mayRehome = (localPath: unknown, keptOutside: (id: string) => boolean, id: string) =>
    inScope(localPath) || (keepOutside ? !keptOutside(id) : inPreviousScope(localPath));
  const keepsHostOutside = (id: string) => (keepOutside?.hosts ?? EMPTY_ID_SET).has(id);
  const keepsSnippetOutside = (id: string) => (keepOutside?.snippets ?? EMPTY_ID_SET).has(id);

  const incoming = collectTeamScope(
    {
      hosts: Array.isArray(remote.hosts) ? remote.hosts : [],
      keys: Array.isArray(remote.keys) ? remote.keys : [],
      identities: Array.isArray(remote.identities) ? remote.identities : [],
      proxyProfiles: Array.isArray(remote.proxyProfiles) ? remote.proxyProfiles : [],
      snippets: Array.isArray(remote.snippets) ? remote.snippets : [],
      customGroups: Array.isArray(remote.customGroups) ? remote.customGroups : [],
      snippetPackages: Array.isArray(remote.snippetPackages) ? remote.snippetPackages : [],
      groupConfigs: Array.isArray(remote.groupConfigs) ? remote.groupConfigs : [],
    },
    scope,
    { otherGroupPaths: options.otherGroupPaths },
  );

  const localHosts = localData.hosts ?? [];
  const localHostById = new Map<string, Host>();
  for (const host of localHosts) {
    if (!localHostById.has(host.id)) localHostById.set(host.id, host);
  }
  const incomingHosts = new Set<Host>(incoming.hosts);
  const hosts = replaceScoped(
    localHosts,
    incoming.hosts,
    (host) => host.id,
    (host) => inScope(host.group),
    (localHost) => mayRehome(localHost.group, keepsHostOutside, localHost.id),
  ).map((host) => {
    // Only incoming hosts need device-field handling; untouched local hosts
    // keep their identity so React consumers see no spurious changes.
    if (!incomingHosts.has(host)) return host;
    return mergeTeamHostDeviceFields(host, localHostById.get(host.id));
  });

  // A collection missing from the remote payload means "unknown", not
  // "empty": keep the local in-scope part rather than deleting it.
  const customGroups = Array.isArray(remote.customGroups)
    ? replaceScoped(
        localData.customGroups ?? [],
        incoming.customGroups,
        (path) => normalizeTeamGroupPath(path),
        (path) => inScope(path),
      )
    : [...(localData.customGroups ?? [])];
  // Group configs: the team's settings replace the local ones by path; the
  // tree order is never taken from the team (S3a): an incoming config keeps
  // the local config's `order` (none for a new one). A local config the team
  // does not have (only a path and an order — no team data, R7 — or settings
  // the team removed) keeps its device part (path, order) while its group
  // still exists here.
  const incomingConfigs = incoming.groupConfigs.filter(teamGroupConfigHasSettings);
  const incomingConfigPaths = new Set(incomingConfigs.map((config) => normalizeTeamGroupPath(config.path)));
  const groupPathsAfter = collectGroupPaths({ hosts, groups: customGroups });
  const localConfigByPath = new Map<string, GroupConfig>();
  for (const config of localData.groupConfigs ?? []) {
    const key = normalizeTeamGroupPath(config.path);
    if (!localConfigByPath.has(key)) localConfigByPath.set(key, config);
  }
  const incomingConfigSet = new Set<GroupConfig>(incomingConfigs);
  const groupConfigs = Array.isArray(remote.groupConfigs)
    ? replaceScoped(
        (localData.groupConfigs ?? []).flatMap((config): GroupConfig[] => {
          const key = normalizeTeamGroupPath(config.path);
          if (!inScope(config.path) || incomingConfigPaths.has(key)) return [config];
          if (!groupPathsAfter.has(key)) return [];
          if (!teamGroupConfigHasSettings(config)) return [config];
          return [config.order !== undefined ? { path: config.path, order: config.order } : { path: config.path }];
        }),
        incomingConfigs,
        (config) => normalizeTeamGroupPath(config.path),
        () => false,
      ).map((config) => (incomingConfigSet.has(config)
        ? withLocalOrder(config, localConfigByPath.get(normalizeTeamGroupPath(config.path)))
        : config))
    : [...(localData.groupConfigs ?? [])];
  const snippetPackages = Array.isArray(remote.snippetPackages)
    ? replaceScoped(
        localData.snippetPackages ?? [],
        incoming.snippetPackages,
        (path) => normalizeTeamGroupPath(path),
        (path) => inScope(path),
      )
    : [...(localData.snippetPackages ?? [])];
  const localSnippetById = firstById(localData.snippets ?? []);
  const incomingSnippets = new Set<Snippet>(incoming.snippets);
  const snippets = Array.isArray(remote.snippets)
    ? replaceScoped(
        localData.snippets ?? [],
        incoming.snippets,
        (snippet) => snippet.id,
        (snippet) => inScope(snippet.package),
        // Closure scripts outside the scope are plain updates; an in-scope
        // package snippet must not pull a local out-of-scope one into the team.
        (localSnippet, incomingSnippet) =>
          !inScope(incomingSnippet.package)
          || mayRehome(localSnippet.package, keepsSnippetOutside, localSnippet.id),
      ).map((snippet) => (incomingSnippets.has(snippet)
        ? withLocalOrder(snippet, localSnippetById.get(snippet.id))
        : snippet))
    : [...(localData.snippets ?? [])];

  if (isLegacyProjectSyncCategories(options.syncCategories)) {
    return {
      hosts,
      keys: upsertById(localData.keys ?? [], incoming.keys),
      identities: upsertById(localData.identities ?? [], incoming.identities),
      proxyProfiles: upsertById(localData.proxyProfiles ?? [], incoming.proxyProfiles),
      snippets,
      customGroups,
      snippetPackages,
      groupConfigs,
    };
  }

  const categories = normalizeProjectSyncCategories(options.syncCategories, 'legacy');
  const ctx = resolveProjectCategoryScope(
    { groupPath: scope, projectId: options.projectId, otherGroupPaths: options.otherGroupPaths },
    hosts,
  );
  const remoteExtended = remote as SyncPayload & Partial<Pick<TeamSyncPayload, 'sftpBookmarks' | 'aiRules'>>;

  const incomingHostIds = new Set(incoming.hosts.map((host) => host.id));
  const finalHosts = categories.sftpBookmarks
    ? hosts.map((host) => (incomingHostIds.has(host.id) && inScope(host.group) ? sanitizeHostSftpBookmarks(host, ctx) : host))
    : preserveHostSftpBookmarks(hosts, localHosts);
  const finalSnippets = categories.snippets
    ? snippets.map((snippet) =>
        incomingSnippets.has(snippet) && inScope(snippet.package)
          ? enforceProjectSnippetRunAllScope(snippet, ctx)
          : snippet,
      )
    : [...(localData.snippets ?? [])];
  const finalSnippetPackages = categories.snippets
    ? snippetPackages
    : [...(localData.snippetPackages ?? [])];

  const result: TeamSyncApplyResult = {
    hosts: finalHosts,
    keys: categories.credentials ? upsertById(localData.keys ?? [], incoming.keys) : [...(localData.keys ?? [])],
    identities: categories.credentials
      ? upsertById(localData.identities ?? [], incoming.identities)
      : [...(localData.identities ?? [])],
    proxyProfiles: categories.credentials
      ? upsertById(localData.proxyProfiles ?? [], incoming.proxyProfiles)
      : [...(localData.proxyProfiles ?? [])],
    snippets: finalSnippets,
    customGroups,
    snippetPackages: finalSnippetPackages,
    groupConfigs,
  };

  if (categories.notes && Array.isArray(remoteExtended.notes)) {
    const incomingNotes = remoteExtended.notes
      .map((note) => sanitizeProjectNote(note, ctx))
      .filter((note): note is VaultNote => note !== null);
    const localNoteById = firstById(localData.notes ?? []);
    const incomingNoteSet = new Set(incomingNotes);
    result.notes = replaceScoped(
      localData.notes ?? [],
      incomingNotes,
      (note) => note.id,
      (note) => inScope(note.group),
      (localNote) => inScope(localNote.group),
    ).map((note) => (incomingNoteSet.has(note) ? withLocalOrder(note, localNoteById.get(note.id)) : note));
    if (Array.isArray(remoteExtended.noteGroups)) {
      const incomingGroups = extractProjectNotes([], remoteExtended.noteGroups, ctx).noteGroups;
      result.noteGroups = replaceScoped(
        localData.noteGroups ?? [],
        incomingGroups,
        (path) => normalizeTeamGroupPath(path),
        (path) => inScope(path),
      );
    }
  }

  if (categories.portForwarding && Array.isArray(remoteExtended.portForwardingRules)) {
    const incomingRules = remoteExtended.portForwardingRules
      .map((rule) => sanitizeProjectPortForwardingRule(rule, ctx))
      .filter((rule): rule is PortForwardingRule => rule !== null);
    const localRuleById = firstById(localData.portForwardingRules ?? []);
    const incomingRuleSet = new Set(incomingRules);
    result.portForwardingRules = replaceScoped(
      localData.portForwardingRules ?? [],
      incomingRules,
      (rule) => rule.id,
      (rule) => typeof rule.hostId === 'string' && ctx.projectHostIds.has(rule.hostId),
      (localRule) => typeof localRule.hostId === 'string' && ctx.projectHostIds.has(localRule.hostId),
    ).map((rule) => {
      if (!incomingRuleSet.has(rule)) return rule;
      const localRule = localRuleById.get(rule.id);
      if (!localRule) return rule;
      return withLocalOrder(
        {
          ...rule,
          status: localRule.status,
          ...(localRule.error !== undefined ? { error: localRule.error } : {}),
          ...(localRule.lastUsedAt !== undefined ? { lastUsedAt: localRule.lastUsedAt } : {}),
        },
        localRule,
      );
    });
  }

  if (categories.knownHosts && Array.isArray(remoteExtended.knownHosts)) {
    const incomingKh = remoteExtended.knownHosts
      .map((kh) => sanitizeProjectKnownHost(kh, ctx))
      .filter((kh): kh is KnownHost => kh !== null);
    const localKhBySel = new Map<string, KnownHost>();
    for (const kh of localData.knownHosts ?? []) {
      const sel = knownHostSelectorKey(kh);
      if (!localKhBySel.has(sel)) localKhBySel.set(sel, kh);
    }
    const incomingKhSet = new Set(incomingKh);
    result.knownHosts = replaceScoped<KnownHost>(
      localData.knownHosts ?? [],
      incomingKh,
      (kh) => knownHostSelectorKey(kh),
      (kh) => Boolean(sanitizeProjectKnownHost(kh, ctx)),
      (localKh) => Boolean(sanitizeProjectKnownHost(localKh, ctx)),
    ).map((kh) => {
      if (!incomingKhSet.has(kh)) return kh;
      const localKh = localKhBySel.get(knownHostSelectorKey(kh));
      if (!localKh) return kh;
      return withLocalOrder(
        { ...kh, ...(localKh.lastSeen !== undefined ? { lastSeen: localKh.lastSeen } : {}) },
        localKh,
      );
    });
  }

  if (categories.sftpBookmarks && Array.isArray(remoteExtended.sftpBookmarks)) {
    const incomingBms = remoteExtended.sftpBookmarks
      .map((bm) => sanitizeProjectSftpBookmark(bm, ctx))
      .filter((bm): bm is ProjectSftpBookmark => bm !== null);
    result.sftpBookmarks = replaceScoped(
      localData.sftpBookmarks ?? [],
      incomingBms,
      (bm) => bm.id,
      (bm) => Boolean(sanitizeProjectSftpBookmark(bm, ctx)),
      (localBm) => Boolean(sanitizeProjectSftpBookmark(localBm, ctx)),
    );
  }

  const rawIncomingAi = remoteExtended.aiRules ?? remoteExtended.settings?.ai;
  if (categories.aiRules && rawIncomingAi !== undefined) {
    const sanitizedAi = sanitizeProjectAIRules(rawIncomingAi, ctx, { stampQuickMessageGroup: true });
    if (sanitizedAi) {
      assertNoForbiddenAISecrets(sanitizedAi);
      result.aiRules = sanitizedAi;
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Warnings
// ---------------------------------------------------------------------------

/**
 * List references from the team scope to data that is not shared:
 * jump hosts outside the team group (their ids stay on the team host, so the
 * chain breaks for teammates) and ancestor groups whose defaults the team
 * hosts inherit locally but teammates will not receive.
 */
export function listTeamOutOfScopeReferences(
  data: Pick<TeamSyncLocalData, 'hosts' | 'groupConfigs'>,
  teamPath: unknown,
): TeamOutOfScopeReference[] {
  const scope = normalizeTeamGroupPath(teamPath);
  if (!scope) return [];
  const inScope = (path: unknown) => isPathInTeamScope(path, scope);
  const hostById = new Map<string, Host>();
  for (const host of data.hosts ?? []) {
    if (!hostById.has(host.id)) hostById.set(host.id, host);
  }

  const references: TeamOutOfScopeReference[] = [];
  const addChain = (
    sourceType: 'host' | 'groupConfig',
    sourceId: string,
    sourceLabel: string,
    hostIds: readonly string[] | undefined,
  ) => {
    for (const targetHostId of hostIds ?? []) {
      const target = hostById.get(targetHostId);
      if (target && inScope(target.group)) continue;
      references.push({
        kind: 'jumpHost',
        sourceType,
        sourceId,
        sourceLabel,
        targetHostId,
        ...(target ? { targetLabel: target.label } : {}),
        missing: !target,
      });
    }
  };

  for (const host of data.hosts ?? []) {
    if (!inScope(host.group)) continue;
    addChain('host', host.id, host.label, host.hostChain?.hostIds);
  }
  for (const config of data.groupConfigs ?? []) {
    if (!inScope(config.path)) continue;
    addChain('groupConfig', config.path, config.path, config.hostChain?.hostIds);
  }

  const parts = scope.split('/');
  const ancestors = new Set(parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/')));
  for (const config of data.groupConfigs ?? []) {
    const path = normalizeTeamGroupPath(config.path);
    if (ancestors.has(path) && teamGroupConfigHasSettings(config)) {
      references.push({ kind: 'ancestorGroupConfig', path });
    }
  }

  return references;
}

// ---------------------------------------------------------------------------
// Round helpers (presence, content, canonical hash, rename following)
// ---------------------------------------------------------------------------

type TeamGroupPresenceSource = Pick<TeamSyncLocalData, 'hosts' | 'customGroups' | 'groupConfigs'>;

/**
 * True when the team HOST group exists in `data`: a host, an (empty) custom
 * group or a group config at or under `teamPath`. Snippets and snippet
 * packages never count: after a rename of the host group a same-named
 * snippet package must not make the group look present.
 */
export function isTeamGroupPresent(data: TeamGroupPresenceSource, teamPath: unknown): boolean {
  const scope = normalizeTeamGroupPath(teamPath);
  if (!scope) return false;
  const inScope = (path: unknown) => isPathInTeamScope(path, scope);
  return (data.hosts ?? []).some((host) => inScope(host.group))
    || (data.customGroups ?? []).some((path) => inScope(path))
    || (data.groupConfigs ?? []).some((config) => inScope(config.path));
}

export interface TeamSliceContentSummary {
  /** Hosts at or under the group. */
  hosts: number;
  /** Package snippets in the group plus scripts its hosts reference. */
  snippets: number;
  /** Group configs that carry settings (not just path/order). */
  groupSettings: number;
}

/** What sharing `teamPath` from `data` would send to the team. */
export function summarizeTeamSliceContent(
  data: TeamSyncLocalData,
  teamPath: unknown,
): TeamSliceContentSummary {
  const selection = collectTeamScope(data, teamPath);
  return {
    hosts: selection.hosts.length,
    snippets: selection.snippets.length,
    groupSettings: selection.groupConfigs.filter(teamGroupConfigHasSettings).length,
  };
}

export const teamSliceHasContent = (summary: TeamSliceContentSummary): boolean =>
  summary.hosts > 0 || summary.snippets > 0 || summary.groupSettings > 0;

/** True when the team slice has anything worth syncing. */
export function hasTeamPayloadData(payload: Partial<SyncPayload> | null | undefined): boolean {
  if (!payload) return false;
  return (payload.hosts?.length ?? 0) > 0
    || (payload.snippets?.length ?? 0) > 0
    || (payload.customGroups?.length ?? 0) > 0
    || (payload.snippetPackages?.length ?? 0) > 0
    || (payload.groupConfigs?.length ?? 0) > 0;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Deep copy with object keys sorted, so property order never matters. */
const canonicalizeValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareText)) {
      if (record[key] !== undefined) out[key] = canonicalizeValue(record[key]);
    }
    return out;
  }
  return value;
};

const sortedById = <T extends { id: string }>(items: readonly T[] | undefined): T[] =>
  [...(items ?? [])].sort((a, b) => compareText(String(a.id), String(b.id)));

const sortedPaths = (items: readonly string[] | undefined): string[] =>
  [...(items ?? [])].map((path) => normalizeTeamGroupPath(path) || String(path)).sort(compareText);

/**
 * Content hash of a team payload. Order-insensitive (collections sorted by id
 * or path, object keys sorted) and blind to timestamps, sync metadata, the
 * group tag, the `order` of every item and group configs without settings
 * (not team data: S3a, fix6 R7), so two devices holding the same team data
 * always agree. A drag-reorder is this device's own and changes nothing.
 */
export function getTeamPayloadHash(
  payload: Partial<SyncPayload> & Partial<Pick<TeamSyncPayload, 'sftpBookmarks' | 'aiRules'>>,
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null,
): string {
  const team = <T extends { id: string } & TeamOrderedItem>(items: readonly T[] | undefined) =>
    sortedById(items).map(stripTeamItemOrder);
  const baseHashInput: Record<string, unknown> = {
    hosts: team(payload.hosts),
    keys: team(payload.keys),
    identities: team(payload.identities),
    proxyProfiles: team(payload.proxyProfiles),
    snippets: team(payload.snippets),
    customGroups: sortedPaths(payload.customGroups),
    snippetPackages: sortedPaths(payload.snippetPackages),
    groupConfigs: [...(payload.groupConfigs ?? [])].filter(teamGroupConfigHasSettings).map(stripTeamItemOrder)
      .sort((a, b) => compareText(normalizeTeamGroupPath(a.path), normalizeTeamGroupPath(b.path))),
  };
  if (!isLegacyProjectSyncCategories(syncCategories)) {
    const categories = normalizeProjectSyncCategories(syncCategories, 'legacy');
    if (categories.notes) {
      baseHashInput.notes = team(payload.notes);
      baseHashInput.noteGroups = sortedPaths(payload.noteGroups);
    }
    if (categories.portForwarding) {
      baseHashInput.portForwardingRules = team(payload.portForwardingRules);
    }
    if (categories.knownHosts) {
      baseHashInput.knownHosts = [...(payload.knownHosts ?? [])]
        .map(stripTeamItemOrder)
        .sort((a, b) => compareText(knownHostSelectorKey(a), knownHostSelectorKey(b)));
    }
    if (categories.sftpBookmarks) {
      baseHashInput.sftpBookmarks = sortedById(payload.sftpBookmarks);
    }
    if (categories.aiRules && payload.aiRules) {
      baseHashInput.aiRules = payload.aiRules;
    }
  }
  return JSON.stringify(canonicalizeValue(baseHashInput));
}

/** The group-shaped part of a vault before/after a group mutation. */
export interface TeamGroupMutationSnapshot {
  hosts: ReadonlyArray<Pick<Host, 'id' | 'group'>>;
  groups?: readonly string[];
  configs?: ReadonlyArray<Pick<GroupConfig, 'path'>>;
}

const collectGroupPaths = (snapshot: TeamGroupMutationSnapshot): Set<string> => {
  const paths = new Set<string>();
  const add = (value: unknown) => {
    const normalized = normalizeTeamGroupPath(value);
    if (!normalized) return;
    const parts = normalized.split('/');
    for (let index = 1; index <= parts.length; index += 1) {
      paths.add(parts.slice(0, index).join('/'));
    }
  };
  for (const host of snapshot.hosts ?? []) add(host.group);
  for (const path of snapshot.groups ?? []) add(path);
  for (const config of snapshot.configs ?? []) add(config.path);
  return paths;
};

/**
 * Work out where the team group went after one local group mutation (rename
 * or move of the group or of one of its ancestors). Returns the new team
 * path, or null when the team group is unaffected, was deleted, or the
 * mutation is ambiguous. The renamed root is the shallowest ancestor-or-self
 * of the team group that disappeared and whose whole subtree reappears under
 * exactly one new path, with every surviving host following it.
 */
export function inferTeamGroupPathAfterMutation(
  teamPath: unknown,
  before: TeamGroupMutationSnapshot,
  after: TeamGroupMutationSnapshot,
): string | null {
  const scope = normalizeTeamGroupPath(teamPath);
  if (!scope) return null;
  const beforePaths = collectGroupPaths(before);
  const afterPaths = collectGroupPaths(after);
  if (!beforePaths.has(scope) || afterPaths.has(scope)) return null;
  const newPaths = [...afterPaths].filter((path) => !beforePaths.has(path));
  if (newPaths.length === 0) return null;

  const afterHostGroups = new Map<string, string>();
  for (const host of after.hosts ?? []) {
    afterHostGroups.set(host.id, normalizeTeamGroupPath(host.group));
  }
  const underPath = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

  const parts = scope.split('/');
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const source = parts.slice(0, depth).join('/');
    if (afterPaths.has(source)) continue;
    const subtree = [...beforePaths].filter((path) => underPath(path, source));
    const candidates = newPaths.filter((target) => {
      if (underPath(target, source)) return false;
      const mapped = (path: string) => target + path.slice(source.length);
      if (!subtree.every((path) => afterPaths.has(mapped(path)))) return false;
      return (before.hosts ?? []).every((host) => {
        const group = normalizeTeamGroupPath(host.group);
        if (!group || !underPath(group, source)) return true;
        const moved = afterHostGroups.get(host.id);
        return moved === undefined || moved === mapped(group);
      });
    });
    if (candidates.length === 1) return remapTeamGroupPath(scope, source, candidates[0]);
    if (candidates.length > 1) return null;
  }
  return null;
}

/**
 * Where the team group went after one local group mutation, as a path
 * mapping (`from` = the old team group, `to` = the new one), or null when the
 * team group is unaffected, deleted or the mutation is ambiguous.
 */
export interface TeamGroupFollowPlan {
  from: string;
  to: string;
}

export function planTeamGroupFollow(
  teamPath: unknown,
  before: TeamGroupMutationSnapshot,
  after: TeamGroupMutationSnapshot,
): TeamGroupFollowPlan | null {
  const from = normalizeTeamGroupPath(teamPath);
  if (!from) return null;
  const to = inferTeamGroupPathAfterMutation(from, before, after);
  return to && to !== from ? { from, to } : null;
}

/** `path` moved from under `from` to under `to`; other paths are returned as is. */
function remapPathUnder<T extends string | undefined>(path: T, from: string, to: string): T | string {
  const normalized = normalizeTeamGroupPath(path);
  if (!normalized) return path;
  if (normalized === from) return to;
  if (normalized.startsWith(`${from}/`)) return to + normalized.slice(from.length);
  return path;
}

/**
 * Snippets whose package is at or under the old team group move with the
 * team group (same ids, only `package` changes). Other snippets keep their
 * identity.
 */
export function followTeamSnippetPackages<T extends Pick<Snippet, 'package'>>(
  snippets: readonly T[],
  plan: TeamGroupFollowPlan,
): T[] {
  return snippets.map((snippet) => {
    const next = remapPathUnder(snippet.package, plan.from, plan.to);
    return next === snippet.package ? snippet : { ...snippet, package: next };
  });
}

/** The snippet package list after the team group moved (unique, order kept). */
export function followTeamSnippetPackagePaths(paths: readonly string[], plan: TeamGroupFollowPlan): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const next = remapPathUnder(path, plan.from, plan.to);
    const key = normalizeTeamGroupPath(next) || next;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(next);
  }
  return result;
}

/**
 * A team payload whose group paths moved from `from` to `to` (hosts, package
 * snippets, custom groups, snippet packages, group configs and the tag).
 * Used to compare a team file still named after the old group with the slice
 * of a group this device renamed.
 */
export function remapTeamPayloadGroup(payload: SyncPayload, from: string, to: string): SyncPayload {
  const source = normalizeTeamGroupPath(from);
  const target = normalizeTeamGroupPath(to);
  if (!source || !target) return payload;
  const plan = { from: source, to: target };
  return {
    ...payload,
    hosts: (payload.hosts ?? []).map((host) => {
      const group = remapPathUnder(host.group, source, target);
      return group === host.group ? host : { ...host, group };
    }),
    snippets: followTeamSnippetPackages(payload.snippets ?? [], plan),
    customGroups: (payload.customGroups ?? []).map((path) => remapPathUnder(path, source, target)),
    snippetPackages: (payload.snippetPackages ?? []).map((path) => remapPathUnder(path, source, target)),
    groupConfigs: (payload.groupConfigs ?? []).map((config) => {
      const path = remapPathUnder(config.path, source, target);
      return path === config.path ? config : { ...config, path };
    }),
    ...(readTeamGroupPathFromPayload(payload) === source ? { teamGroupPath: target } : {}),
  } as SyncPayload;
}

/**
 * "Switch to group X" (G1/G2): everything this device holds in the previous
 * team group `from` — hosts, package snippets, subgroups, snippet packages
 * and group configs — moves under `to` (same ids; only the paths change).
 * A group config whose new path already has one stays where it is — unless
 * the config there has no settings (only a path and a tree order, as the
 * vault gives every group): then the moved settings fill it and it keeps its
 * own order (fix6, R5). When both carry settings, this device's own config
 * at the new path is asked about (N5) and the moved one stays behind (G2).
 * Nothing moves when one path is inside the other. Returns `data` itself
 * when nothing moves.
 */
export function moveTeamGroupItems<T extends TeamSyncLocalData>(data: T, from: unknown, to: unknown): T {
  const source = normalizeTeamGroupPath(from);
  const target = normalizeTeamGroupPath(to);
  if (!source || !target || isPathInTeamScope(target, source) || isPathInTeamScope(source, target)) return data;
  const inSource = (path: unknown) => isPathInTeamScope(path, source);
  const plan = { from: source, to: target };
  const moves = (data.hosts ?? []).some((host) => inSource(host.group))
    || (data.snippets ?? []).some((snippet) => inSource(snippet.package))
    || (data.customGroups ?? []).some(inSource)
    || (data.snippetPackages ?? []).some(inSource)
    || (data.groupConfigs ?? []).some((config) => inSource(config.path));
  if (!moves) return data;
  const configs = data.groupConfigs ?? [];
  const configByPath = new Map<string, GroupConfig>();
  for (const config of configs) {
    const key = normalizeTeamGroupPath(config.path);
    if (!configByPath.has(key)) configByPath.set(key, config);
  }
  // R5: a config moving onto a path whose config carries no settings fills it.
  const fills = new Map<string, GroupConfig>();
  for (const config of configs) {
    const key = normalizeTeamGroupPath(remapPathUnder(config.path, source, target));
    const taken = configByPath.get(key);
    if (key === normalizeTeamGroupPath(config.path) || !taken || fills.has(key)) continue;
    if (!teamGroupConfigHasSettings(taken) && teamGroupConfigHasSettings(config)) fills.set(key, config);
  }
  const filling = new Set(fills.values());
  return {
    ...data,
    hosts: (data.hosts ?? []).map((host) => {
      const group = remapPathUnder(host.group, source, target);
      return group === host.group ? host : { ...host, group };
    }),
    snippets: followTeamSnippetPackages(data.snippets ?? [], plan),
    customGroups: followTeamSnippetPackagePaths(data.customGroups ?? [], plan),
    snippetPackages: followTeamSnippetPackagePaths(data.snippetPackages ?? [], plan),
    groupConfigs: configs.filter((config) => !filling.has(config)).map((config) => {
      const fill = fills.get(normalizeTeamGroupPath(config.path));
      if (fill && configByPath.get(normalizeTeamGroupPath(config.path)) === config) {
        return withLocalOrder({ ...fill, path: config.path }, config);
      }
      const path = remapPathUnder(config.path, source, target);
      if (path === config.path || configByPath.has(normalizeTeamGroupPath(path))) return config;
      return { ...config, path };
    }),
  };
}

export interface TeamItemsLeftInGroup {
  groupPath: string;
  hosts: number;
  snippets: number;
  /** Subgroups, snippet packages and group configs. */
  groups: number;
}

/**
 * What still lives at or under `from` but outside `to` (after a switch from
 * `from` to `to`), or null when nothing does. Group configs count only when
 * they carry settings (not just a path and a tree order).
 */
export function findTeamItemsLeftInGroup(
  data: Pick<TeamSyncLocalData, 'hosts' | 'snippets' | 'customGroups' | 'snippetPackages' | 'groupConfigs'>,
  from: unknown,
  to: unknown,
): TeamItemsLeftInGroup | null {
  const source = normalizeTeamGroupPath(from);
  const target = normalizeTeamGroupPath(to);
  if (!source) return null;
  const left = (path: unknown) => isPathInTeamScope(path, source) && !isPathInTeamScope(path, target);
  const groups = new Set([
    ...(data.customGroups ?? []).filter(left).map((path) => normalizeTeamGroupPath(path)),
    ...(data.snippetPackages ?? []).filter(left).map((path) => normalizeTeamGroupPath(path)),
    // A config with no settings (path / tree order only) is no team data.
    ...(data.groupConfigs ?? [])
      .filter((config) => left(config.path) && teamGroupConfigHasSettings(config))
      .map((config) => normalizeTeamGroupPath(config.path)),
  ]);
  const result: TeamItemsLeftInGroup = {
    groupPath: source,
    hosts: (data.hosts ?? []).filter((host) => left(host.group)).length,
    snippets: (data.snippets ?? []).filter((snippet) => left(snippet.package)).length,
    groups: groups.size,
  };
  return result.hosts > 0 || result.snippets > 0 || result.groups > 0 ? result : null;
}

// ---------------------------------------------------------------------------
// Agreement record and the push invariant
// ---------------------------------------------------------------------------

/**
 * What this device last agreed on with the team file, stored next to the
 * team config (device-local, never synced).
 *
 * - `groupPath` / `agreed`: the stored team sync base is the last state this
 *   device and the team file agreed on for `groupPath`. It stops being
 *   agreed when the user chooses "Not selected" (and for a fork build that
 *   never wrote the record): a base kept from before is stale, and deleting
 *   by it would remove team items the user never removed while sharing.
 * - `privateIds`: team items whose local copies the user chose to keep
 *   private (they live outside the group). They are never moved into the
 *   group and never removed from the team file.
 * - `renamedFrom`: the user renamed the team group locally; until the next
 *   upload the team file still carries this name. "Switch to group X"
 *   writes it too (the previous team group, whose copies move into X).
 * - `mergeConfirmed`: sharing this device's own items in the group is
 *   confirmed although nothing is agreed yet ("Merge into team", or a
 *   followed rename of an agreed group). Without it (and without `agreed`)
 *   the round asks first when the group holds items the team file does not
 *   know (N5). Stored only when true.
 */
export interface TeamSyncAgreement {
  groupPath: string | null;
  agreed: boolean;
  privateIds: TeamItemIdLists;
  renamedFrom: string | null;
  mergeConfirmed?: boolean;
}

export const VOID_TEAM_SYNC_AGREEMENT: TeamSyncAgreement = Object.freeze({
  groupPath: null,
  agreed: false,
  privateIds: Object.freeze({ hosts: [], snippets: [] }) as unknown as TeamItemIdLists,
  renamedFrom: null,
}) as TeamSyncAgreement;

/** The same ids in each list (order ignored; lists hold unique ids). */
function sameIdLists(a: TeamItemIdLists, b: TeamItemIdLists): boolean {
  return a.hosts.length === b.hosts.length && a.snippets.length === b.snippets.length
    && a.hosts.every((id) => b.hosts.includes(id)) && a.snippets.every((id) => b.snippets.includes(id));
}

const readIdList = (value: unknown): string[] =>
  Array.isArray(value)
    ? [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))]
    : [];

export function normalizeTeamSyncAgreement(value: unknown): TeamSyncAgreement {
  if (!value || typeof value !== 'object') return VOID_TEAM_SYNC_AGREEMENT;
  const raw = value as Partial<Record<keyof TeamSyncAgreement, unknown>>;
  const groupPath = normalizeTeamGroupPath(raw.groupPath) || null;
  if (!groupPath) return VOID_TEAM_SYNC_AGREEMENT;
  const privateIds = raw.privateIds && typeof raw.privateIds === 'object'
    ? raw.privateIds as Partial<Record<keyof TeamItemIdLists, unknown>>
    : {};
  return {
    groupPath,
    agreed: raw.agreed === true,
    privateIds: { hosts: readIdList(privateIds.hosts), snippets: readIdList(privateIds.snippets) },
    renamedFrom: normalizeTeamGroupPath(raw.renamedFrom) || null,
    ...(raw.mergeConfirmed === true ? { mergeConfirmed: true } : {}),
  };
}

/**
 * True when this device may share its own items of the record's group
 * without asking (N5): the record is agreed, or the merge was confirmed.
 */
export const isTeamSyncAgreementConfirmed = (record: TeamSyncAgreement | null | undefined): boolean =>
  Boolean(record && (record.agreed || record.mergeConfirmed === true));

/**
 * The record after a full vault restore (fix6, R4): neither agreed nor
 * merge-confirmed — the restored vault is not a state agreed with the team,
 * so the next round is a union (nothing is removed from the team, team
 * items restored away come back) and asks about what differs. The group,
 * the private ids and a pending rename stay.
 */
export const teamSyncAgreementAfterRestore = (record: TeamSyncAgreement): TeamSyncAgreement =>
  (record.groupPath
    ? { groupPath: record.groupPath, agreed: false, privateIds: record.privateIds, renamedFrom: record.renamedFrom }
    : VOID_TEAM_SYNC_AGREEMENT);

/**
 * True when two agreement records are the same record (fix7, R4H: a round
 * compares the WHOLE record it read at its start with the stored one before
 * it writes; private ids compare as sets).
 */
export function sameTeamSyncAgreement(a: TeamSyncAgreement, b: TeamSyncAgreement): boolean {
  const left = normalizeTeamSyncAgreement(a);
  const right = normalizeTeamSyncAgreement(b);
  return left.groupPath === right.groupPath
    && left.agreed === right.agreed
    && left.renamedFrom === right.renamedFrom
    && (left.mergeConfirmed === true) === (right.mergeConfirmed === true)
    && sameIdLists(left.privateIds, right.privateIds);
}

/** The part of a stored agreement that belongs to `teamPath` (or null). */
export function teamSyncAgreementFor(
  agreement: TeamSyncAgreement,
  teamPath: unknown,
): TeamSyncAgreement | null {
  const scope = normalizeTeamGroupPath(teamPath);
  return scope && agreement.groupPath === scope ? agreement : null;
}

export interface TeamCopiesOutsideScope {
  hosts: string[];
  snippets: string[];
}

export const hasTeamCopies = (copies: TeamCopiesOutsideScope): boolean =>
  copies.hosts.length > 0 || copies.snippets.length > 0;

/**
 * Local copies of team items that live OUTSIDE the team group: local hosts
 * and snippets outside `teamPath` whose ids are team items of `remote`
 * (for example after the user left the team and moved the shared hosts to a
 * personal group). Items in `previousTeamGroupPath` (a teammate-driven group
 * switch moves them) and ids in `skipIds` (already decided) are not listed.
 */
export function findTeamCopiesOutsideScope(
  localData: Pick<TeamSyncLocalData, 'hosts' | 'snippets'>,
  remote: Partial<SyncPayload> | null | undefined,
  teamPath: unknown,
  options: { previousTeamGroupPath?: string | null; skipIds?: Partial<TeamItemIdSets> } = {},
): TeamCopiesOutsideScope {
  const scope = normalizeTeamGroupPath(teamPath);
  if (!scope || !remote) return { hosts: [], snippets: [] };
  const team = collectTeamItemIds(remote, scope);
  const previous = normalizeTeamGroupPath(options.previousTeamGroupPath);
  const movable = (path: unknown) =>
    isPathInTeamScope(path, scope)
    || (Boolean(previous) && previous !== scope && isPathInTeamScope(path, previous));
  const skipHosts = options.skipIds?.hosts ?? EMPTY_ID_SET;
  const skipSnippets = options.skipIds?.snippets ?? EMPTY_ID_SET;
  return {
    hosts: [...new Set((localData.hosts ?? [])
      .filter((host) => team.hosts.has(host.id) && !movable(host.group) && !skipHosts.has(host.id))
      .map((host) => host.id))],
    snippets: [...new Set((localData.snippets ?? [])
      .filter((snippet) => team.snippets.has(snippet.id) && !movable(snippet.package) && !skipSnippets.has(snippet.id))
      .map((snippet) => snippet.id))],
  };
}

/**
 * The private ids that stay private:
 * - a local copy still lives outside the team group: kept;
 * - the local copy moved into the group: no longer private (its version goes
 *   to the team);
 * - no local copy at all: kept while `teamFile` still has the item (P4d: the
 *   next pull brings the team version into the group), dropped once the team
 *   no longer has it. Without `teamFile`, dropped.
 */
export function pruneTeamPrivateIds(
  privateIds: TeamItemIdLists,
  localData: Pick<TeamSyncLocalData, 'hosts' | 'snippets'>,
  teamPath: unknown,
  teamFile?: Partial<SyncPayload> | null,
): TeamItemIdLists {
  const scope = normalizeTeamGroupPath(teamPath);
  const outsideHosts = new Set((localData.hosts ?? [])
    .filter((host) => !isPathInTeamScope(host.group, scope)).map((host) => host.id));
  const outsideSnippets = new Set((localData.snippets ?? [])
    .filter((snippet) => !isPathInTeamScope(snippet.package, scope)).map((snippet) => snippet.id));
  const localHosts = new Set((localData.hosts ?? []).map((host) => host.id));
  const localSnippets = new Set((localData.snippets ?? []).map((snippet) => snippet.id));
  const team = collectTeamItemIds(teamFile ?? null, scope);
  return {
    hosts: privateIds.hosts.filter((id) => outsideHosts.has(id) || (!localHosts.has(id) && team.hosts.has(id))),
    snippets: privateIds.snippets.filter((id) =>
      outsideSnippets.has(id) || (!localSnippets.has(id) && team.snippets.has(id))),
  };
}

/**
 * Private ids with no local copy anywhere (the user deleted their own copy)
 * whose team version the team file still has: the round brings that version
 * into the group (P4d).
 */
export function findOrphanedTeamPrivateIds(
  privateIds: Partial<TeamItemIdLists> | null | undefined,
  localData: Pick<TeamSyncLocalData, 'hosts' | 'snippets'>,
  teamFile: Partial<SyncPayload> | null | undefined,
  teamPath: unknown,
): TeamItemIdLists {
  const team = collectTeamItemIds(teamFile, teamPath);
  const localHosts = new Set((localData.hosts ?? []).map((host) => host.id));
  const localSnippets = new Set((localData.snippets ?? []).map((snippet) => snippet.id));
  return {
    hosts: (privateIds?.hosts ?? []).filter((id) => !localHosts.has(id) && team.hosts.has(id)),
    snippets: (privateIds?.snippets ?? []).filter((id) => !localSnippets.has(id) && team.snippets.has(id)),
  };
}

/**
 * Team items (in-scope hosts and package snippets) that `before` (the team
 * file a push was built on) has and `after` (the pushed payload) no longer
 * has, whose local copy lives OUTSIDE the group: the user dragged them out
 * (fix6, R3). They become private, so the team versions are never taken
 * back into the group.
 */
export function findTeamItemsMovedOut(
  before: Partial<SyncPayload> | null | undefined,
  after: Partial<SyncPayload> | null | undefined,
  localData: Pick<TeamSyncLocalData, 'hosts' | 'snippets'>,
  teamPath: unknown,
): TeamItemIdLists {
  const scope = normalizeTeamGroupPath(teamPath);
  if (!scope || !before) return { hosts: [], snippets: [] };
  const was = collectTeamItemIds(before, scope);
  const still = collectTeamItemIds(after, scope);
  const outside = (path: unknown) => !isPathInTeamScope(path, scope);
  return {
    hosts: [...new Set((localData.hosts ?? [])
      .filter((host) => was.hosts.has(host.id) && !still.hosts.has(host.id) && outside(host.group))
      .map((host) => host.id))],
    snippets: [...new Set((localData.snippets ?? [])
      .filter((snippet) => was.snippets.has(snippet.id) && !still.snippets.has(snippet.id) && outside(snippet.package))
      .map((snippet) => snippet.id))],
  };
}

/**
 * The payload as a payload of `teamPath`: as is when it is tagged with that
 * group (or untagged), mapped under the new name when it still carries the
 * name of the group this device renamed (`renamedFrom`), null for another
 * group.
 */
export function teamPayloadForGroup<T extends SyncPayload>(
  payload: T | null | undefined,
  teamPath: unknown,
  renamedFrom?: string | null,
): SyncPayload | null {
  if (!payload) return null;
  const scope = normalizeTeamGroupPath(teamPath);
  const tag = readTeamGroupPathFromPayload(payload);
  if (!tag || tag === scope) return payload;
  const from = normalizeTeamGroupPath(renamedFrom);
  return from && from === tag ? remapTeamPayloadGroup(payload, from, scope) : null;
}

export interface TeamPushGuardInput {
  /** The team slice this device holds now (what it would upload). */
  outgoing: TeamSyncPayload;
  /** The team file as last seen (or the stored base when the file is gone). */
  remote: SyncPayload | null;
  /** The last state this device and the team file agreed on for this group, or null. */
  agreedBase: SyncPayload | null;
  /** Team items this device keeps private: never removed from the team file. */
  privateIds?: Partial<TeamItemIdSets>;
  teamPath: unknown;
  /** The team file may still carry the group's previous name (local rename). */
  renamedFrom?: string | null;
}

export interface TeamPushGuardResult {
  payload: TeamSyncPayload;
  /** Team items the upload keeps although this device does not hold them in the group. */
  kept: TeamItemIdLists;
}

const selectTeamScopeOf = (payload: Partial<SyncPayload>, scope: string): TeamScopeSelection => collectTeamScope(
  {
    hosts: payload.hosts ?? [],
    keys: payload.keys ?? [],
    identities: payload.identities ?? [],
    proxyProfiles: payload.proxyProfiles ?? [],
    snippets: payload.snippets ?? [],
    customGroups: payload.customGroups ?? [],
    snippetPackages: payload.snippetPackages ?? [],
    groupConfigs: payload.groupConfigs ?? [],
  },
  scope,
);

/**
 * `target` plus the team items `ids` taken from `source` (a team payload of
 * the same group), with what they need: the keys, identities, proxy profiles
 * and scripts they reference and the subgroups / snippet packages they live
 * in. Items `target` already has are not replaced. Returns `target` itself
 * when there is nothing to add.
 */
export function withTeamItemsFrom(
  target: TeamSyncPayload,
  source: Partial<SyncPayload> | null | undefined,
  ids: Partial<TeamItemIdLists>,
  teamPath: unknown,
): TeamSyncPayload {
  const scope = requireTeamGroupPath(teamPath);
  if (!source) return target;
  const inScope = (path: unknown) => isPathInTeamScope(path, scope);
  const sourceScope = selectTeamScopeOf(source, scope);
  const hostIds = new Set(ids.hosts ?? []);
  const snippetIds = new Set(ids.snippets ?? []);
  const targetHosts = new Set(target.hosts.map((host) => host.id));
  const targetSnippets = new Set(target.snippets.map((snippet) => snippet.id));
  const addedHosts = sourceScope.hosts.filter((host) => hostIds.has(host.id) && !targetHosts.has(host.id));
  const addedSnippets = sourceScope.snippets.filter((snippet) =>
    inScope(snippet.package) && snippetIds.has(snippet.id) && !targetSnippets.has(snippet.id));
  if (addedHosts.length === 0 && addedSnippets.length === 0) return target;

  const withMissing = <T extends { id: string }>(primary: readonly T[], extra: readonly T[]): T[] => {
    const present = new Set(primary.map((item) => item.id));
    return [...primary, ...extra.filter((item) => !present.has(item.id))];
  };
  const neededPaths = (paths: readonly string[], used: readonly unknown[]): string[] => {
    const usedPaths = used.map((path) => normalizeTeamGroupPath(path)).filter(Boolean);
    return paths.filter((path) => {
      const normalized = normalizeTeamGroupPath(path);
      return usedPaths.some((usedPath) => usedPath === normalized || usedPath.startsWith(`${normalized}/`));
    });
  };
  const unionPaths = (primary: readonly string[], extra: readonly string[]): string[] => {
    const present = new Set(primary.map((path) => normalizeTeamGroupPath(path)));
    return [...primary, ...extra.filter((path) => !present.has(normalizeTeamGroupPath(path)))];
  };

  return buildTeamPayload(
    {
      hosts: [...target.hosts, ...addedHosts],
      keys: withMissing(target.keys ?? [], sourceScope.keys),
      identities: withMissing(target.identities ?? [], sourceScope.identities),
      proxyProfiles: withMissing(target.proxyProfiles ?? [], sourceScope.proxyProfiles),
      // Added package snippets plus the scripts the added hosts may reference.
      snippets: withMissing(target.snippets ?? [], [
        ...addedSnippets,
        ...sourceScope.snippets.filter((snippet) => !inScope(snippet.package)),
      ]),
      customGroups: unionPaths(
        target.customGroups ?? [],
        neededPaths(sourceScope.customGroups, addedHosts.map((host) => host.group)),
      ),
      snippetPackages: unionPaths(
        target.snippetPackages ?? [],
        neededPaths(sourceScope.snippetPackages, addedSnippets.map((snippet) => snippet.package)),
      ),
      groupConfigs: target.groupConfigs ?? [],
    },
    scope,
    { syncedAt: target.syncedAt },
  );
}

/**
 * P2, the push invariant of the team channel: an upload may only remove a
 * team item (an in-scope host or package snippet, by id) from the team file
 * when that item was in the AGREED base for this group and is no longer in
 * the group on this device (deleted, or moved out, after that base) — and
 * the user did not choose to keep its copy private. Every other team item
 * the team file has but `outgoing` lacks is carried over unchanged (with the
 * keys, identities, proxy profiles and scripts it references; reported as
 * `kept`). Without an agreed base (join, group switch, after "Not selected")
 * nothing is removed.
 *
 * A team file made for another group is not guarded (choosing another group
 * replaces it on purpose), except a file still named after the group this
 * device renamed (`renamedFrom`): it is compared under the new name.
 */
export function guardTeamPushDeletions(input: TeamPushGuardInput): TeamPushGuardResult {
  const scope = requireTeamGroupPath(input.teamPath);
  const none: TeamPushGuardResult = { payload: input.outgoing, kept: { hosts: [], snippets: [] } };
  const remote = teamPayloadForGroup(input.remote, scope, input.renamedFrom);
  if (!remote) return none;

  const remoteScope = selectTeamScopeOf(remote, scope);
  const inScope = (path: unknown) => isPathInTeamScope(path, scope);
  const outgoingHosts = new Set(input.outgoing.hosts.map((host) => host.id));
  const outgoingSnippets = new Set(input.outgoing.snippets.map((snippet) => snippet.id));
  const agreed = collectTeamItemIds(input.agreedBase, scope);
  const privateHosts = input.privateIds?.hosts ?? EMPTY_ID_SET;
  const privateSnippets = input.privateIds?.snippets ?? EMPTY_ID_SET;

  const kept: TeamItemIdLists = {
    hosts: remoteScope.hosts
      .filter((host) => !outgoingHosts.has(host.id) && (!agreed.hosts.has(host.id) || privateHosts.has(host.id)))
      .map((host) => host.id),
    snippets: remoteScope.snippets
      .filter((snippet) =>
        inScope(snippet.package)
        && !outgoingSnippets.has(snippet.id)
        && (!agreed.snippets.has(snippet.id) || privateSnippets.has(snippet.id)))
      .map((snippet) => snippet.id),
  };
  if (kept.hosts.length === 0 && kept.snippets.length === 0) return none;
  return { payload: withTeamItemsFrom(input.outgoing, remote, kept, scope), kept };
}

// ---------------------------------------------------------------------------
// P1 / P3: what a pull may remove, and whose content wins
// ---------------------------------------------------------------------------

/**
 * True when `payload` (a team file) DESCENDS from `base` (this device's
 * agreed base for the group): it is that very file (same `syncedAt`), or it
 * was uploaded by a device whose stored base was exactly that file — the v1
 * manager writes the `syncedAt` of the uploader's base into every upload
 * (`syncMeta.baseSyncedAt`). A file uploaded on top of an older state (two
 * uploads within a second: the second PUT overwrote the first) does not
 * descend from the first one.
 */
export function teamPayloadDescendsFrom(
  payload: Partial<SyncPayload> | null | undefined,
  base: Partial<SyncPayload> | null | undefined,
): boolean {
  const stamp = base?.syncedAt;
  if (!payload || typeof stamp !== 'number' || !Number.isFinite(stamp) || stamp <= 0) return false;
  return payload.syncedAt === stamp || payload.syncMeta?.baseSyncedAt === stamp;
}

const teamCollectionKey = (collection: CloudSyncPayloadEntityKey, id: string): string =>
  collection === 'hosts' || collection === 'snippets' ? id : (normalizeTeamGroupPath(id) || id);

/** True when the team file records an explicit deletion of `key` in `collection`. */
export function hasTeamDeletionRecord(
  payload: Partial<SyncPayload> | null | undefined,
  collection: CloudSyncPayloadEntityKey,
  key: string,
): boolean {
  return (payload?.syncMeta?.deletions ?? []).some((record) =>
    record.entityType === collection && teamCollectionKey(collection, record.id) === key);
}

const deletionRecordKey = (record: SyncDeletionRecord): string =>
  `${record.entityType}:${teamCollectionKey(record.entityType, record.id)}`;

const withDeletionRecords = <T extends Partial<SyncPayload>>(
  payload: T,
  keep: (record: SyncDeletionRecord) => boolean,
): T => {
  const records = payload.syncMeta?.deletions;
  if (!payload.syncMeta || !Array.isArray(records) || records.length === 0) return payload;
  const kept = records.filter(keep);
  if (kept.length === records.length) return payload;
  return { ...payload, syncMeta: { ...payload.syncMeta, deletions: kept } };
};

/**
 * P1: `remote` without the deletion records this device has already
 * applied: the same record (same item, not newer) is in `base` — this
 * device's stored base for the group. Team files carry records forward
 * (withCarriedTeamDeletions), so an old record keeps arriving after the
 * item was put back here (moved back into the group, a subgroup or package
 * re-created): it must not delete it again. Any other record counts — also
 * one older than the base (fix5: a deletion that won a PUT race is not
 * dropped by its timestamp). Without a base every record counts.
 */
export function withoutAppliedTeamDeletions<T extends Partial<SyncPayload>>(
  remote: T,
  base: Partial<SyncPayload> | null | undefined,
): T {
  if (!remote || !base) return remote;
  const applied = new Map<string, number>();
  for (const record of base.syncMeta?.deletions ?? []) {
    if (!record || typeof record.id !== 'string' || typeof record.entityType !== 'string') continue;
    const key = deletionRecordKey(record);
    const at = typeof record.deletedAt === 'number' ? record.deletedAt : -Infinity;
    if (!applied.has(key) || at > (applied.get(key) as number)) applied.set(key, at);
  }
  if (applied.size === 0) return remote;
  return withDeletionRecords(remote, (record) => {
    if (!record || typeof record.id !== 'string' || typeof record.entityType !== 'string') return true;
    const seen = applied.get(deletionRecordKey(record));
    const at = typeof record.deletedAt === 'number' ? record.deletedAt : null;
    return seen === undefined || (at !== null && at > seen);
  });
}

/**
 * The two sides of the team manager's upload-time three-way merge
 * (fork hook `prepareMergePayloads`): deletion records never act as
 * tombstones against an item they no longer describe.
 * - remote: records this device already applied are dropped
 *   (withoutAppliedTeamDeletions against the stored base);
 * - local: the records this upload carries forward from the team file are
 *   dropped for items the newer remote holds (re-added since; the merge
 *   would delete them from the team file otherwise).
 */
export function prepareTeamMergeSides<T extends SyncPayload>(
  base: SyncPayload | null | undefined,
  local: T,
  remote: T,
): { local: T; remote: T } {
  const held = new Set<string>();
  for (const collection of ['hosts', 'snippets', 'keys', 'identities', 'proxyProfiles', 'groupConfigs', 'customGroups', 'snippetPackages'] as const) {
    for (const value of (remote[collection] ?? []) as unknown[]) {
      const id = typeof value === 'string'
        ? value
        : (value as { id?: unknown; path?: unknown })?.id ?? (value as { path?: unknown })?.path;
      if (typeof id === 'string') held.add(`${collection}:${teamCollectionKey(collection, id)}`);
    }
  }
  return {
    local: withDeletionRecords(local, (record) => !record || !held.has(deletionRecordKey(record))),
    remote: withoutAppliedTeamDeletions(remote, base),
  };
}

/**
 * P1: remote absence is not a deletion. A pull may remove an in-scope item
 * this device holds only when the team file descends from this device's
 * agreed base for the group, or carries an explicit deletion record for it.
 */
export function mayPullRemoveTeamItem(
  remote: Partial<SyncPayload> | null | undefined,
  agreedBase: Partial<SyncPayload> | null | undefined,
  collection: CloudSyncPayloadEntityKey,
  key: string,
): boolean {
  return hasTeamDeletionRecord(remote, collection, key) || teamPayloadDescendsFrom(remote, agreedBase);
}

/**
 * Fork (clowder server, B4, rule K): an item changed here and in the file
 * since the base, differently. Returns what this device holds after the pull
 * (merged field by field, or the file's version while the person decides).
 * `info.held` (fix F1): a mark 3.22 holds the item in this round.
 */
export type TeamItemMerge = (
  collection: CloudSyncPayloadEntityKey,
  key: string,
  base: unknown,
  local: unknown,
  remote: unknown,
  info?: { held?: boolean },
) => unknown;

export interface TeamPullInput {
  /** Fork (clowder server, B4): rule K for items changed on both sides (a server project); absent: P3 as in 1.0.0. */
  itemMerge?: TeamItemMerge;
  /** The team slice this device holds now. */
  local: SyncPayload;
  /** The team file for this group: healed, stripped and projected. */
  remote: SyncPayload;
  /** The agreed base for this group, or null. */
  agreedBase: SyncPayload | null;
  /** A stored base for this group that is not agreed: used for content only. */
  storedBase?: SyncPayload | null;
  /** Private team items: never treated as deleted here. */
  privateIds?: Partial<TeamItemIdSets>;
  teamPath: unknown;
}

/**
 * The team slice this device should hold after pulling `remote` (pure).
 *
 * Content (P3): an item both sides hold is resolved three-way against the
 * agreed base, or else against the stored base for this group; when neither
 * base knows the item, the TEAM copy wins.
 *
 * Presence:
 * - an item only this device holds stays unless P1 allows the pull to
 *   remove it (or the three-way merge kept it anyway);
 * - an item only the team file has is added here, unless this device
 *   deleted it (or moved it out) after the AGREED base and it is not private
 *   (P2 then removes it from the team file); a base that is not agreed never
 *   turns into local deletions;
 * - keys, identities, proxy profiles and scripts are never removed here.
 */
export function resolveTeamPull(input: TeamPullInput): TeamSyncPayload {
  const scope = requireTeamGroupPath(input.teamPath);
  const inScope = (path: unknown) => isPathInTeamScope(path, scope);
  const { local, remote, agreedBase } = input;
  const contentBase = agreedBase ?? input.storedBase ?? null;
  const raw = mergeSyncPayloads(contentBase, local, remote).payload;
  const agreedIds = collectTeamItemIds(agreedBase, scope);
  const privateHosts = input.privateIds?.hosts ?? EMPTY_ID_SET;
  const privateSnippets = input.privateIds?.snippets ?? EMPTY_ID_SET;
  const agreedPaths = (collection: 'customGroups' | 'snippetPackages' | 'groupConfigs'): Set<string> => {
    const values = (agreedBase?.[collection] ?? []) as Array<string | GroupConfig>;
    return new Set(values.map((value) => normalizeTeamGroupPath(typeof value === 'string' ? value : value.path)));
  };

  function resolve<T>(
    collection: CloudSyncPayloadEntityKey,
    keyOf: (item: T) => string,
    pick: (payload: SyncPayload) => readonly T[] | undefined,
    presence: null | {
      isTeamItem: (item: T) => boolean;
      /** This device removed it after the agreed base (and it is not private). */
      removedHere: (key: string) => boolean;
    },
  ): T[] {
    const byKey = (items: readonly T[] | undefined) => {
      const map = new Map<string, T>();
      for (const item of items ?? []) {
        const key = keyOf(item);
        if (key && !map.has(key)) map.set(key, item);
      }
      return map;
    };
    const localItems = byKey(pick(local));
    const remoteItems = byKey(pick(remote));
    const mergedItems = byKey(pick(raw));
    const baseItems = byKey(contentBase ? pick(contentBase) : []);
    const baseKeys = new Set(baseItems.keys());
    const out: T[] = [];
    const seen = new Set<string>();
    for (const key of [...mergedItems.keys(), ...localItems.keys(), ...remoteItems.keys()]) {
      if (seen.has(key)) continue;
      seen.add(key);
      const mine = localItems.get(key);
      const theirs = remoteItems.get(key);
      const merged = mergedItems.get(key);
      if (mine !== undefined && theirs !== undefined) {
        // Fork (clowder server, B4): rule K instead of «prefer this device's».
        const before = baseItems.get(key);
        if (input.itemMerge && before !== undefined && changedOnBothSides(before, mine, theirs)) {
          out.push(input.itemMerge(collection, key, before, mine, theirs) as T);
        } else {
          out.push(baseKeys.has(key) ? (merged ?? theirs) : theirs);
        }
      } else if (mine !== undefined) {
        if (merged !== undefined) out.push(merged);
        else if (!presence || !presence.isTeamItem(mine)
          || !mayPullRemoveTeamItem(remote, agreedBase, collection, key)) out.push(mine);
      } else if (theirs !== undefined) {
        if (merged !== undefined) out.push(merged);
        else if (!presence || !presence.isTeamItem(theirs) || !presence.removedHere(key)) out.push(theirs);
      }
    }
    return out;
  }

  const idKey = <T extends { id: string }>(item: T) => item.id;
  const pathKey = (path: string) => normalizeTeamGroupPath(path);
  const pathPresence = (collection: 'customGroups' | 'snippetPackages' | 'groupConfigs') => {
    const agreed = agreedPaths(collection);
    return { isTeamItem: () => true, removedHere: (key: string) => agreed.has(key) };
  };
  const hosts = resolve<Host>('hosts', idKey, (payload) => payload.hosts, {
    isTeamItem: (host) => inScope(host.group),
    removedHere: (id) => agreedIds.hosts.has(id) && !privateHosts.has(id),
  });
  const snippets = resolve<Snippet>('snippets', idKey, (payload) => payload.snippets, {
    isTeamItem: (snippet) => inScope(snippet.package),
    removedHere: (id) => agreedIds.snippets.has(id) && !privateSnippets.has(id),
  });

  return buildTeamPayload(
    {
      hosts,
      snippets,
      keys: resolve<SSHKey>('keys', idKey, (payload) => payload.keys, null),
      identities: resolve<Identity>('identities', idKey, (payload) => payload.identities, null),
      proxyProfiles: resolve<ProxyProfile>('proxyProfiles', idKey, (payload) => payload.proxyProfiles, null),
      customGroups: resolve<string>('customGroups', pathKey, (payload) => payload.customGroups, pathPresence('customGroups')),
      snippetPackages: resolve<string>(
        'snippetPackages', pathKey, (payload) => payload.snippetPackages, pathPresence('snippetPackages'),
      ),
      groupConfigs: resolve<GroupConfig>(
        'groupConfigs', (config) => normalizeTeamGroupPath(config.path), (payload) => payload.groupConfigs,
        pathPresence('groupConfigs'),
      ),
    },
    scope,
    { syncedAt: remote.syncedAt },
  );
}

/** Deletion records carried from one team file version to the next. */
export const TEAM_DELETION_RECORD_LIMIT = 1000;

/**
 * `outgoing` carrying the deletion records of the team file it was built on
 * (newest first, at most TEAM_DELETION_RECORD_LIMIT). The manager adds the
 * deletions of this upload and drops records of items present again, so a
 * deletion stays visible to a device that skipped some versions (P1).
 */
export function withCarriedTeamDeletions<T extends SyncPayload>(
  outgoing: T,
  teamFile: Partial<SyncPayload> | null | undefined,
): T {
  // An item this upload carries again is not deleted any more.
  const present = (record: SyncDeletionRecord): boolean => {
    const values = (outgoing as Partial<Record<CloudSyncPayloadEntityKey, unknown>>)[record.entityType];
    if (!Array.isArray(values)) return false;
    const key = teamCollectionKey(record.entityType, record.id);
    return values.some((value) => {
      const id = typeof value === 'string'
        ? value
        : (value as { id?: unknown; path?: unknown })?.id ?? (value as { path?: unknown })?.path;
      return typeof id === 'string' && teamCollectionKey(record.entityType, id) === key;
    });
  };
  const records: SyncDeletionRecord[] = [...(teamFile?.syncMeta?.deletions ?? [])]
    .filter((record) => record && typeof record.id === 'string' && typeof record.entityType === 'string')
    .filter((record) => !present(record))
    .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0))
    .slice(0, TEAM_DELETION_RECORD_LIMIT);
  if (records.length === 0) return outgoing;
  const meta: SyncReliabilityMeta = {
    schemaVersion: 1,
    generatedAt: Date.now(),
    localChanged: false,
    deletions: records,
    changeSummary: { hasLocalChanges: false, hasRemoteChanges: false, hasConflicts: false, byEntity: {}, conflicts: [] },
  };
  return { ...outgoing, syncMeta: meta };
}

// ---------------------------------------------------------------------------
// P4: the agreement record lifecycle
// ---------------------------------------------------------------------------

const unionIdLists = (...lists: Array<Partial<TeamItemIdLists> | null | undefined>): TeamItemIdLists => ({
  hosts: [...new Set(lists.flatMap((list) => list?.hosts ?? []))],
  snippets: [...new Set(lists.flatMap((list) => list?.snippets ?? []))],
});

export interface TeamAgreementWrite {
  /** The stored record, read right before the write. */
  current: TeamSyncAgreement;
  /** The team group in the config, read right before the write. */
  configGroupPath: string | null;
  /** The group this round synced. */
  roundGroupPath: string;
  agreed: boolean;
  privateIds: TeamItemIdLists;
  /** The team file still carries the group's previous name. */
  renamedFrom: string | null;
  /** "Merge into team" was confirmed in this round (kept once stored). */
  mergeConfirmed?: boolean;
  /** Keeps only the private ids that are still private (see pruneTeamPrivateIds). */
  prune?: (ids: TeamItemIdLists) => TeamItemIdLists;
  /**
   * The stored record is no longer the one this round read at its start or
   * wrote last (fix7, R4H: a restore voided it, the group was renamed or
   * switched): the round's state is not written.
   */
  recordChanged?: boolean;
}

/**
 * P4b: the record a round may write at its end (compare-and-set), or null
 * when nothing may be written.
 * - The record changed under the round (`recordChanged`, R4H), or the team
 *   group changed during the round: a record of this round's group (or
 *   moved by a followed rename of it) keeps everything — `agreed` included —
 *   and only gains the round's private ids; after any other change (another
 *   group, "Not selected") nothing is written.
 * - Same group, same record: the round's state, with the private ids merged
 *   with the stored ones, then pruned.
 */
export function planTeamAgreementWrite(input: TeamAgreementWrite): TeamSyncAgreement | null {
  const round = normalizeTeamGroupPath(input.roundGroupPath);
  const config = normalizeTeamGroupPath(input.configGroupPath) || null;
  const { current } = input;
  if (!round) return null;
  if (config !== round || input.recordChanged) {
    const ofRound = config === round
      ? current.groupPath === round
      : Boolean(config) && current.groupPath === config && current.renamedFrom === round;
    if (!ofRound) return null;
    const privateIds = unionIdLists(current.privateIds, input.privateIds);
    return sameIdLists(privateIds, current.privateIds) ? null : { ...current, privateIds };
  }
  const own = current.groupPath === round;
  const merged = unionIdLists(own ? current.privateIds : null, input.privateIds);
  const mergeConfirmed = input.mergeConfirmed === true || (own && current.mergeConfirmed === true);
  return {
    groupPath: round,
    agreed: input.agreed,
    privateIds: input.prune ? input.prune(merged) : merged,
    renamedFrom: normalizeTeamGroupPath(input.renamedFrom) || null,
    ...(mergeConfirmed ? { mergeConfirmed: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// N5 / N7: what needs the user
// ---------------------------------------------------------------------------

/**
 * Items of the team slice that are this device's own CHANGES (fix6, R1): ids
 * (paths for group settings). `hosts` and `snippets` (package snippets) are
 * always listed; the other collections only when something of theirs was
 * changed here.
 */
export interface TeamChangedItems extends TeamItemIdLists {
  scripts?: string[];
  identities?: string[];
  keys?: string[];
  proxyProfiles?: string[];
  groupSettings?: string[];
}

/**
 * This device's OWN items in the group (one rule for the join, the N5
 * question after picking a group, and "Switch to group"; fix6 R1: the same
 * rule for every collection the team slice carries):
 * - `hosts`, `snippets`, `groupSettings`: in-group hosts, package snippets
 *   and group settings that neither the team file nor the base has (new
 *   here; `packages`: the snippet packages of those snippets, for the
 *   "rename it first" hint);
 * - `changed`: items the team file or the base has whose content here
 *   differs from both. Scripts, identities, keys and proxy profiles new here
 *   come with the (new or changed) host or group setting that uses them.
 * - `changedNotInBase`: how many of `changed` the base never had (only the
 *   team file has them): this device's own items that happen to carry a team
 *   item's id or path, so renaming the group first still applies (fix7, R5B).
 */
export interface TeamOwnItems extends TeamItemIdLists {
  packages: string[];
  groupSettings: string[];
  changed: TeamChangedItems;
  changedNotInBase: number;
}

const teamItemContent = (item: unknown): string => JSON.stringify(canonicalizeContent(item));
/** Without device-local fields (`lastConnectedAt`, `order`...). */
const teamHostContent = (host: Host): string => teamItemContent(stripTeamDeviceLocalHostFields(host));
const teamOrderedContent = (item: TeamOrderedItem): string => teamItemContent(stripTeamItemOrder(item));
const teamConfigContent = (config: GroupConfig): string => JSON.stringify(groupConfigSettings(config));

/**
 * R1, the one rule: an item is the team's when its content (no device
 * fields, no order, empty strings, arrays and objects = absent) equals the team file's version
 * or the base's version; it is new when neither has it; otherwise it was
 * changed here.
 */
function judgeTeamItem<T>(
  mine: T,
  theirs: T | undefined,
  known: T | undefined,
  contentOf: (item: T) => string,
): 'team' | 'new' | 'changed' {
  const content = contentOf(mine);
  if ((theirs !== undefined && contentOf(theirs) === content) || (known !== undefined && contentOf(known) === content)) {
    return 'team';
  }
  return theirs === undefined && known === undefined ? 'new' : 'changed';
}

const configsWithSettingsByPath = (
  payload: Partial<SyncPayload> | null | undefined,
  scope: string,
): Map<string, GroupConfig> => {
  const map = new Map<string, GroupConfig>();
  for (const config of payload?.groupConfigs ?? []) {
    const path = normalizeTeamGroupPath(config.path);
    if (path && isPathInTeamScope(path, scope) && teamGroupConfigHasSettings(config) && !map.has(path)) {
      map.set(path, config);
    }
  }
  return map;
};

const EMPTY_OWN_ITEMS: TeamOwnItems = Object.freeze({
  hosts: [],
  snippets: [],
  packages: [],
  groupSettings: [],
  changed: { hosts: [], snippets: [] },
  changedNotInBase: 0,
}) as TeamOwnItems;

/**
 * This device's own items in the team slice of `local` (see TeamOwnItems),
 * compared with the team file and the stored/agreed `base` of the group. A
 * group config without settings counts only when the base — what this
 * device last had — has settings at its path (they were cleared here:
 * changed); settings only the team file has were added by the team (fix7,
 * V6-L1: an empty same-named group joins without a question). `within`
 * (a switch: the group as it was before the previous team group moved in)
 * limits the verdict to the items it holds.
 */
export function findTeamOwnItems(
  local: Partial<SyncPayload>,
  teamFile: Partial<SyncPayload> | null | undefined,
  teamPath: unknown,
  base?: Partial<SyncPayload> | null,
  options: { within?: Partial<SyncPayload> | null } = {},
): TeamOwnItems {
  const scope = normalizeTeamGroupPath(teamPath);
  if (!scope) return EMPTY_OWN_ITEMS;
  const inScope = (path: unknown) => isPathInTeamScope(path, scope);
  const mine = selectTeamScopeOf(local, scope);
  const within = options.within ? selectTeamScopeOf(options.within, scope) : null;
  let changedNotInBase = 0;
  const judge = <T>(
    items: readonly T[],
    keyOf: (item: T) => string,
    theirs: Map<string, T>,
    known: Map<string, T>,
    contentOf: (item: T) => string,
    allowed: Set<string> | null,
    countsWhenNew: (item: T) => boolean = () => true,
  ) => {
    const verdict = { new: [] as string[], changed: [] as string[] };
    const seen = new Set<string>();
    for (const item of items) {
      const key = keyOf(item);
      if (!key || seen.has(key) || (allowed && !allowed.has(key))) continue;
      seen.add(key);
      const result = judgeTeamItem(item, theirs.get(key), known.get(key), contentOf);
      if (result === 'changed' || (result === 'new' && countsWhenNew(item))) verdict[result].push(key);
      if (result === 'changed' && !known.has(key)) changedNotInBase += 1;
    }
    return verdict;
  };
  const idOf = (item: { id: string }) => item.id;
  const idsOf = (items: ReadonlyArray<{ id: string }> | undefined) => (within ? new Set((items ?? []).map(idOf)) : null);
  const byIdOf = <T extends { id: string }>(items: readonly T[] | undefined) => firstById(items ?? []);
  const isPackageSnippet = (snippet: Snippet) => inScope(snippet.package);

  const hosts = judge<Host>(mine.hosts, idOf, byIdOf(teamFile?.hosts), byIdOf(base?.hosts), teamHostContent, idsOf(within?.hosts));
  // Scripts, identities, keys and proxy profiles are in the slice because a
  // host or group setting uses them: a new one comes with that (new or
  // changed) host or setting and is counted there; a changed one counts.
  const snippetOf = (items: readonly Snippet[], packaged: boolean) => judge<Snippet>(
    items.filter((snippet) => isPackageSnippet(snippet) === packaged), idOf,
    byIdOf(teamFile?.snippets), byIdOf(base?.snippets), teamOrderedContent, idsOf(within?.snippets),
    () => packaged,
  );
  const packaged = snippetOf(mine.snippets, true);
  const scripts = snippetOf(mine.snippets, false);
  const closure = <T extends { id: string } & TeamOrderedItem>(
    items: readonly T[], theirs: readonly T[] | undefined, known: readonly T[] | undefined, allowedFrom: readonly T[] | undefined,
  ) => judge<T>(items, idOf, byIdOf(theirs), byIdOf(known), teamOrderedContent, idsOf(allowedFrom), () => false);
  const identities = closure(mine.identities, teamFile?.identities, base?.identities, within?.identities);
  const keys = closure(mine.keys, teamFile?.keys, base?.keys, within?.keys);
  const proxyProfiles = closure(mine.proxyProfiles, teamFile?.proxyProfiles, base?.proxyProfiles, within?.proxyProfiles);
  const configPath = (config: GroupConfig) => normalizeTeamGroupPath(config.path);
  const knownConfigs = configsWithSettingsByPath(base, scope);
  const configs = judge<GroupConfig>(
    // A config with no settings is this device's change only when the base
    // has settings at its path (cleared here); otherwise it is no team data.
    mine.groupConfigs.filter((config) => teamGroupConfigHasSettings(config) || knownConfigs.has(configPath(config))),
    configPath,
    configsWithSettingsByPath(teamFile, scope), knownConfigs, teamConfigContent,
    within ? new Set(within.groupConfigs.map(configPath)) : null,
  );

  const newSnippets = new Set(packaged.new);
  const packages = [...new Set(mine.snippets
    .filter((snippet) => newSnippets.has(snippet.id))
    .map((snippet) => normalizeTeamGroupPath(snippet.package))
    .filter(Boolean))].sort(compareText);
  const extra: Omit<TeamChangedItems, 'hosts' | 'snippets'> = {};
  for (const [name, verdict] of [
    ['scripts', scripts], ['identities', identities], ['keys', keys], ['proxyProfiles', proxyProfiles],
  ] as const) {
    if (verdict.changed.length > 0) extra[name] = verdict.changed;
  }
  if (configs.changed.length > 0) extra.groupSettings = [...configs.changed].sort(compareText);
  return {
    hosts: hosts.new,
    snippets: packaged.new,
    packages,
    groupSettings: [...configs.new].sort(compareText),
    changed: { hosts: hosts.changed, snippets: packaged.changed, ...extra },
    changedNotInBase,
  };
}

/** How many items `changed` lists, over every collection. */
export const countTeamChangedItems = (changed: TeamChangedItems): number =>
  changed.hosts.length + changed.snippets.length + (changed.scripts?.length ?? 0)
  + (changed.identities?.length ?? 0) + (changed.keys?.length ?? 0) + (changed.proxyProfiles?.length ?? 0)
  + (changed.groupSettings?.length ?? 0);

export const hasTeamOwnItems = (own: TeamOwnItems): boolean =>
  own.hosts.length > 0 || own.snippets.length > 0 || own.groupSettings.length > 0
  || countTeamChangedItems(own.changed) > 0;

/**
 * Team items (in-scope hosts and package snippets) this device holds in the
 * group whose ids the team file does not know, plus the snippet packages
 * they live in (the "new" part of findTeamOwnItems without a base).
 */
export function findTeamItemsUnknownToFile(
  local: Partial<SyncPayload>,
  teamFile: Partial<SyncPayload> | null | undefined,
  teamPath: unknown,
): TeamItemIdLists & { packages: string[] } {
  const own = findTeamOwnItems(local, teamFile, teamPath, null);
  return { hosts: own.hosts, snippets: own.snippets, packages: own.packages };
}

/**
 * Group configs with settings (passwords, users, proxies...) that this
 * device holds at or under the group and that are its OWN (findTeamOwnItems:
 * new or changed here), sorted.
 */
export function findTeamGroupSettingsUnknownToFile(
  local: Partial<SyncPayload>,
  teamFile: Partial<SyncPayload> | null | undefined,
  teamPath: unknown,
  base?: Partial<SyncPayload> | null,
): string[] {
  const scope = normalizeTeamGroupPath(teamPath);
  if (!scope) return [];
  const own = findTeamOwnItems(local, teamFile, scope, base);
  const withSettings = configsWithSettingsByPath(local, scope);
  return [...own.groupSettings, ...(own.changed.groupSettings ?? []).filter((path) => withSettings.has(path))]
    .sort(compareText);
}

/**
 * In-group copies of team items (ids of the team file's hosts and package
 * snippets) changed here (findTeamOwnItems).
 */
export function findTeamCopiesChangedHere(
  local: Partial<SyncPayload>,
  teamFile: Partial<SyncPayload> | null | undefined,
  teamPath: unknown,
  base?: Partial<SyncPayload> | null,
): TeamItemIdLists {
  if (!teamFile) return { hosts: [], snippets: [] };
  const team = collectTeamItemIds(teamFile, teamPath);
  const { changed } = findTeamOwnItems(local, teamFile, teamPath, base);
  return {
    hosts: changed.hosts.filter((id) => team.hosts.has(id)),
    snippets: changed.snippets.filter((id) => team.snippets.has(id)),
  };
}

/**
 * "Take the team version" (fix6, R2): `data` with the team's versions of
 * the items `own.changed` lists — the team file's copy, or else the base's
 * (the last team version this device saw). Device-local host fields and
 * every item's order stay this device's; new items stay as they are.
 * Returns `data` itself when nothing is replaced.
 */
export function takeTeamVersions<T extends TeamSyncLocalData>(
  data: T,
  own: TeamOwnItems,
  teamFile: Partial<SyncPayload> | null | undefined,
  base: Partial<SyncPayload> | null | undefined,
  teamPath: unknown,
): T {
  const scope = requireTeamGroupPath(teamPath);
  let replaced = false;
  const replace = <I extends { id: string } & TeamOrderedItem>(
    items: readonly I[] | undefined,
    ids: ReadonlyArray<string> | undefined,
    versions: ReadonlyArray<readonly I[] | undefined>,
    adapt: (team: I, local: I) => I,
  ): I[] | undefined => {
    const wanted = new Set(ids ?? []);
    if (!items || wanted.size === 0) return items as I[] | undefined;
    const sources = versions.map((list) => firstById(list ?? []));
    return items.map((item) => {
      if (!wanted.has(item.id)) return item;
      const team = sources.map((source) => source.get(item.id)).find((version) => version !== undefined);
      if (!team) return item;
      replaced = true;
      return adapt(team, item);
    });
  };
  const { changed } = own;
  const hosts = replace(data.hosts, changed.hosts, [teamFile?.hosts, base?.hosts], mergeTeamHostDeviceFields);
  const snippets = replace(
    data.snippets, [...changed.snippets, ...(changed.scripts ?? [])], [teamFile?.snippets, base?.snippets], withLocalOrder,
  );
  const identities = replace(data.identities, changed.identities, [teamFile?.identities, base?.identities], withLocalOrder);
  const keys = replace(data.keys, changed.keys, [teamFile?.keys, base?.keys], withLocalOrder);
  const proxyProfiles = replace(
    data.proxyProfiles, changed.proxyProfiles, [teamFile?.proxyProfiles, base?.proxyProfiles], withLocalOrder,
  );
  const settingsPaths = new Set(changed.groupSettings ?? []);
  const teamConfigs = [configsWithSettingsByPath(teamFile, scope), configsWithSettingsByPath(base, scope)];
  const groupConfigs = settingsPaths.size === 0 ? data.groupConfigs : (data.groupConfigs ?? []).map((config) => {
    const path = normalizeTeamGroupPath(config.path);
    if (!settingsPaths.has(path)) return config;
    const team = teamConfigs.map((source) => source.get(path)).find((version) => version !== undefined);
    if (!team) return config;
    replaced = true;
    return withLocalOrder({ ...team, path: config.path }, config);
  });
  if (!replaced) return data;
  return {
    ...data,
    hosts: hosts ?? data.hosts,
    snippets: snippets ?? data.snippets,
    keys: keys ?? data.keys,
    ...(identities ? { identities } : {}),
    ...(proxyProfiles ? { proxyProfiles } : {}),
    ...(groupConfigs ? { groupConfigs } : {}),
  };
}

/** Snippet packages at or under the team group that hold snippets or are listed. */
export function listTeamSnippetPackages(
  data: Pick<TeamSyncLocalData, 'snippets' | 'snippetPackages'>,
  teamPath: unknown,
): string[] {
  const scope = normalizeTeamGroupPath(teamPath);
  if (!scope) return [];
  const paths = [
    ...(data.snippets ?? []).map((snippet) => snippet.package),
    ...(data.snippetPackages ?? []),
  ].map((path) => normalizeTeamGroupPath(path)).filter((path) => path && isPathInTeamScope(path, scope));
  return [...new Set(paths)].sort(compareText);
}

export interface TeamUnreadableCredential {
  kind: 'host' | 'key' | 'identity' | 'proxyProfile' | 'groupSettings';
  label: string;
}

const CREDENTIAL_PATH = /^(hosts|keys|identities|proxyProfiles|groupConfigs)\[(\d+)\]/;

/**
 * The team items whose secrets this device cannot decrypt (enc:v1), one
 * entry per item, in payload order: hosts, keys, identities, proxy
 * profiles, group settings.
 */
export function listTeamUnreadableCredentials(payload: SyncPayload): TeamUnreadableCredential[] {
  const seen = new Set<string>();
  const out: TeamUnreadableCredential[] = [];
  for (const path of findSyncPayloadEncryptedCredentialPaths(payload)) {
    const match = CREDENTIAL_PATH.exec(path);
    if (!match || seen.has(`${match[1]}:${match[2]}`)) continue;
    seen.add(`${match[1]}:${match[2]}`);
    const index = Number(match[2]);
    switch (match[1]) {
      case 'hosts': {
        const host = payload.hosts[index];
        out.push({ kind: 'host', label: host?.label || host?.hostname || host?.id || '?' });
        break;
      }
      case 'keys': {
        const item = payload.keys[index];
        out.push({ kind: 'key', label: item?.label || item?.id || '?' });
        break;
      }
      case 'identities': {
        const item = payload.identities?.[index];
        out.push({ kind: 'identity', label: item?.label || item?.username || item?.id || '?' });
        break;
      }
      case 'proxyProfiles': {
        const item = payload.proxyProfiles?.[index];
        out.push({ kind: 'proxyProfile', label: item?.label || item?.id || '?' });
        break;
      }
      default: {
        const item = payload.groupConfigs?.[index];
        out.push({ kind: 'groupSettings', label: item?.path || '?' });
      }
    }
  }
  return out;
}

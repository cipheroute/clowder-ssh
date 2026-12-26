/**
 * Fork (clowder server, B4): a server project's items and the project file
 * the sync round knows (docs/clowder/server-design.md 6.1, 6.5;
 * projects-design.md 5.4). Pure.
 *
 * The round of stage A works on one "project file" (a TeamSyncPayload). A
 * server project keeps the same content as items with revisions:
 * - hosts, keys, identities, proxy profiles, snippets: one item each, the
 *   entity id is the key;
 * - group configs (with settings): one item each, the path is the key (the
 *   main process turns it into an id the server cannot read);
 * - the group of the project and the empty groups and packages: one item
 *   `paths` ({ teamGroupPath, customGroups, snippetPackages }).
 *
 * The mirror is what this device knows of the server: every item at its
 * revision (a removal is a tombstone), the cursor and the server's instance
 * id. The file the round sees is built from it; what the round uploads is
 * turned into put / delete operations against it.
 */

import { CLOWDER_META_FORMAT, type ClowderMetaRemoved, type ClowderMetaRemovedKind } from '../clowderProjects';
import type { GroupConfig, Host, KnownHost, PortForwardingRule, VaultNote } from '../models';
import {
  assertNoForbiddenAISecrets,
  isLegacyProjectSyncCategories,
  preserveHostSftpBookmarks,
  stripHostSftpBookmarks,
  type ProjectAIRules,
  type ProjectSftpBookmark,
} from '../projectCategories';
import {
  canEmitDeletionForCategory,
  isSyncCategoryEnabled,
  LEGACY_PROJECT_SYNC_CATEGORIES,
  normalizeProjectSyncCategories,
  type ProjectSyncCategories,
  type ProjectSyncCategoriesInput,
  type ProjectSyncCategoryKey,
} from '../projectSyncScope';
import type { SyncDeletionRecord } from '../sync';
import { normalizeTeamGroupPath, type TeamSyncPayload } from '../teamSync';

export type ServerItemKind = 'hosts' | 'keys' | 'identities' | 'proxyProfiles' | 'snippets' | 'groupConfigs' | 'paths';

export const SERVER_ENTITY_KINDS = ['hosts', 'keys', 'identities', 'proxyProfiles', 'snippets'] as const;
type ServerEntityKind = (typeof SERVER_ENTITY_KINDS)[number];

/** Map each server wire item kind to its owning sync category. */
export function serverItemCategory(kind: ServerItemKind): ProjectSyncCategoryKey {
  if (kind === 'keys' || kind === 'identities' || kind === 'proxyProfiles') return 'credentials';
  if (kind === 'snippets') return 'snippets';
  return 'hosts';
}

/** Removed only by an explicit removal (projects-design 3.13), never because they are missing. */
const CREDENTIAL_KINDS = new Set<ServerItemKind>(['keys', 'identities', 'proxyProfiles']);

export const PATHS_ITEM_KEY = 'paths';

export interface ServerPathsData {
  teamGroupPath: string;
  customGroups: string[];
  snippetPackages: string[];
  /** Optional v2 project sync categories (omitted on legacy 1.x/default payloads). */
  notes?: VaultNote[];
  noteGroups?: string[];
  portForwardingRules?: PortForwardingRule[];
  knownHosts?: KnownHost[];
  sftpBookmarks?: ProjectSftpBookmark[];
  aiRules?: ProjectAIRules;
}

export interface ServerLogicalItem {
  kind: ServerItemKind;
  key: string;
  data: unknown;
}

/** An item as this device last knew it on the server. */
export interface ServerMirrorItem {
  kind: ServerItemKind;
  key: string;
  revision: number;
  deleted: boolean;
  data?: unknown;
  /** A tombstone: the hash of the removed version. */
  hash?: string;
  authorId: string;
  updatedAt: number;
}

export interface ServerMirror {
  v: 1;
  /** The server's instance id when this mirror was read (a restore changes it: С1). */
  instanceId: string;
  /** The project seq up to which every change is in the mirror. */
  cursor: number;
  keyVersion: number;
  items: Record<string, ServerMirrorItem>;
}

export const emptyServerMirror = (): ServerMirror => ({ v: 1, instanceId: '', cursor: 0, keyVersion: 0, items: {} });

export const serverItemSlot = (kind: ServerItemKind, key: string): string => `${kind}:${key}`;

/** Object keys sorted at every level: the same content, the same text. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonical(v);
    }
    return out;
  }
  return value;
}

export const sameServerItemData = (a: unknown, b: unknown): boolean => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

const sortedPaths = (paths: readonly string[] | undefined): string[] =>
  [...new Set((paths ?? []).map((path) => normalizeTeamGroupPath(path)).filter(Boolean))].sort();

/** The items of a project file (what the round uploads). */
export function serverItemsOfPayload(
  payload: TeamSyncPayload,
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null,
): ServerLogicalItem[] {
  const legacyMode = isLegacyProjectSyncCategories(syncCategories);
  const categories = syncCategories == null
    ? LEGACY_PROJECT_SYNC_CATEGORIES
    : normalizeProjectSyncCategories(syncCategories, 'legacy');
  const out: ServerLogicalItem[] = [];
  for (const kind of SERVER_ENTITY_KINDS) {
    if (!isSyncCategoryEnabled(categories, serverItemCategory(kind))) continue;
    for (const item of (payload[kind] ?? []) as Array<{ id?: unknown }>) {
      if (typeof item?.id !== 'string' || !item.id) continue;
      if (kind === 'hosts' && !legacyMode && !categories.sftpBookmarks) {
        out.push({ kind, key: item.id, data: stripHostSftpBookmarks(item as Host) });
      } else {
        out.push({ kind, key: item.id, data: item });
      }
    }
  }
  for (const config of payload.groupConfigs ?? []) {
    const path = normalizeTeamGroupPath(config?.path);
    if (path) out.push({ kind: 'groupConfigs', key: path, data: { ...config, path } });
  }
  const teamGroupPath = normalizeTeamGroupPath(payload.teamGroupPath);
  if (teamGroupPath) {
    const data: ServerPathsData = {
      teamGroupPath,
      customGroups: sortedPaths(payload.customGroups),
      snippetPackages: categories.snippets ? sortedPaths(payload.snippetPackages) : [],
    };
    if (!legacyMode) {
      if (categories.notes && (Array.isArray(payload.notes) || Array.isArray(payload.noteGroups))) {
        data.notes = payload.notes ?? [];
        data.noteGroups = sortedPaths(payload.noteGroups);
      }
      if (categories.portForwarding && Array.isArray(payload.portForwardingRules)) {
        data.portForwardingRules = payload.portForwardingRules;
      }
      if (categories.knownHosts && Array.isArray(payload.knownHosts)) {
        data.knownHosts = payload.knownHosts;
      }
      if (categories.sftpBookmarks && Array.isArray(payload.sftpBookmarks)) {
        data.sftpBookmarks = payload.sftpBookmarks;
      }
      if (categories.aiRules && payload.aiRules !== undefined) {
        assertNoForbiddenAISecrets(payload.aiRules);
        data.aiRules = payload.aiRules;
      }
    }
    out.push({ kind: 'paths', key: PATHS_ITEM_KEY, data });
  }
  return out;
}

/** The data of item (kind, key) in a project file or slice, or undefined when it has none. */
export function serverPayloadItem(payload: TeamSyncPayload, kind: string, key: string): unknown {
  return serverItemsOfPayload(payload).find((item) => item.kind === kind && item.key === key)?.data;
}

const liveItems = (mirror: ServerMirror): ServerMirrorItem[] => Object.values(mirror.items).filter((item) => !item.deleted);

/**
 * The project file this device's round sees for the server state in
 * `mirror`, or null while the project has nothing (no file yet: the round
 * uploads this device's group). `syncedAt` is the cursor and the file
 * descends from `baseSyncedAt` (the cursor of the last agreed state): the
 * server's history is one line, so a host gone from the server since then
 * is removed here (P1). Tombstones are deletion records; a removed key,
 * identity or proxy profile is a `removed` record with the hash of the
 * removed version (3.13).
 */
export function serverProjectFile(
  mirror: ServerMirror,
  context: {
    uid: string;
    name?: string;
    baseSyncedAt?: number;
    syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null;
  },
): TeamSyncPayload | null {
  const live = liveItems(mirror);
  if (live.length === 0 && mirror.cursor === 0) return null;
  const categories = context.syncCategories == null
    ? null
    : normalizeProjectSyncCategories(context.syncCategories, 'legacy');
  const byKind = <T>(kind: ServerEntityKind): T[] =>
    live.filter((item) => item.kind === kind).map((item) => item.data as T).filter((data) => data && typeof data === 'object');
  const paths = live.find((item) => item.kind === 'paths')?.data as Partial<ServerPathsData> | undefined;
  const deletions: SyncDeletionRecord[] = [];
  const removed: ClowderMetaRemoved[] = [];
  for (const item of Object.values(mirror.items)) {
    if (!item.deleted) continue;
    if (categories && !isSyncCategoryEnabled(categories, serverItemCategory(item.kind))) continue;
    if (CREDENTIAL_KINDS.has(item.kind)) {
      if (item.hash) {
        removed.push({ kind: item.kind as ClowderMetaRemovedKind, id: item.key, at: item.updatedAt, by: item.authorId, hash: item.hash });
      }
    } else if (item.kind === 'hosts' || item.kind === 'snippets' || item.kind === 'groupConfigs') {
      deletions.push({ entityType: item.kind, id: item.key, deletedAt: item.updatedAt, deviceId: 'clowder-server' });
    }
  }
  const syncedAt = Math.max(1, mirror.cursor);
  const extended: Partial<TeamSyncPayload> = {};
  if (paths) {
    if ((!categories || categories.notes) && (Array.isArray(paths.notes) || Array.isArray(paths.noteGroups))) {
      extended.notes = Array.isArray(paths.notes) ? [...paths.notes] : [];
      extended.noteGroups = Array.isArray(paths.noteGroups) ? [...paths.noteGroups] : [];
    }
    if ((!categories || categories.portForwarding) && Array.isArray(paths.portForwardingRules)) {
      extended.portForwardingRules = [...paths.portForwardingRules];
    }
    if ((!categories || categories.knownHosts) && Array.isArray(paths.knownHosts)) {
      extended.knownHosts = [...paths.knownHosts];
    }
    if ((!categories || categories.sftpBookmarks) && Array.isArray(paths.sftpBookmarks)) {
      extended.sftpBookmarks = [...paths.sftpBookmarks];
    }
    if ((!categories || categories.aiRules) && paths.aiRules !== undefined) {
      extended.aiRules = paths.aiRules;
    }
  }
  return {
    hosts: byKind('hosts'),
    keys: !categories || categories.credentials ? byKind('keys') : [],
    identities: !categories || categories.credentials ? byKind('identities') : [],
    proxyProfiles: !categories || categories.credentials ? byKind('proxyProfiles') : [],
    snippets: !categories || categories.snippets ? byKind('snippets') : [],
    groupConfigs: live.filter((item) => item.kind === 'groupConfigs').map((item) => item.data as GroupConfig),
    customGroups: Array.isArray(paths?.customGroups) ? [...paths.customGroups] : [],
    snippetPackages: (!categories || categories.snippets) && Array.isArray(paths?.snippetPackages)
      ? [...paths.snippetPackages]
      : [],
    ...extended,
    teamGroupPath: typeof paths?.teamGroupPath === 'string' ? paths.teamGroupPath : '',
    syncedAt,
    syncMeta: {
      schemaVersion: 1,
      generatedAt: syncedAt,
      ...(context.baseSyncedAt ? { baseSyncedAt: Math.max(1, context.baseSyncedAt) } : {}),
      localChanged: false,
      deletions,
      changeSummary: { added: 0, updated: 0, deleted: deletions.length },
    },
    clowderMeta: {
      format: CLOWDER_META_FORMAT,
      projectId: context.uid,
      ...(context.name ? { projectName: context.name } : {}),
      members: {},
      authors: {},
      changes: [],
      removed,
    },
  } as unknown as TeamSyncPayload;
}

export interface ServerPushOp {
  op: 'put' | 'delete';
  kind: ServerItemKind;
  key: string;
  baseRevision: number;
  data?: unknown;
  hash?: string;
}

export interface ServerRemovalRecord {
  kind: string;
  id: string;
  hash: string;
}

export interface ServerPushPlan {
  ops: ServerPushOp[];
  /** Items the operations remove (the shrink guard, rule С5). */
  removes: number;
  /** Items alive on the server before them. */
  live: number;
}

/**
 * What the upload of `outgoing` sends against the server state `mirror`: a
 * put for every item that is new or different (base revision: the mirror's,
 * 0 for a new one, a tombstone's for one put back), a delete for every host,
 * snippet or group config the file no longer has (P2: the round decided),
 * and for a key, identity or proxy profile only when this upload carries its
 * removal (3.13): a credential merely missing is never removed.
 */
export function planServerPush(
  outgoing: TeamSyncPayload,
  mirror: ServerMirror,
  removals: readonly ServerRemovalRecord[] = [],
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null,
): ServerPushPlan {
  const legacyMode = isLegacyProjectSyncCategories(syncCategories);
  const categories = syncCategories == null
    ? LEGACY_PROJECT_SYNC_CATEGORIES
    : normalizeProjectSyncCategories(syncCategories, 'legacy');
  const ops: ServerPushOp[] = [];
  const wantedItems = serverItemsOfPayload(outgoing, syncCategories);
  const knownPathsItem = mirror.items[serverItemSlot('paths', PATHS_ITEM_KEY)];
  const knownPaths = knownPathsItem && !knownPathsItem.deleted
    ? (knownPathsItem.data as Partial<ServerPathsData> | undefined)
    : undefined;

  const adjustedWanted = wantedItems.map((item) => {
    if (item.kind === 'hosts' && !legacyMode && !categories.sftpBookmarks) {
      const known = mirror.items[serverItemSlot('hosts', item.key)];
      if (known && !known.deleted && known.data && typeof known.data === 'object') {
        const [preserved] = preserveHostSftpBookmarks([item.data as Host], [known.data as Host]);
        return { ...item, data: preserved };
      }
    }
    if (item.kind === 'paths' && knownPaths) {
      const pathsData: ServerPathsData = { ...(item.data as ServerPathsData) };
      if (!categories.snippets && Array.isArray(knownPaths.snippetPackages)) {
        pathsData.snippetPackages = sortedPaths(knownPaths.snippetPackages);
      }
      if (!categories.notes) {
        if (Array.isArray(knownPaths.notes)) pathsData.notes = knownPaths.notes;
        if (Array.isArray(knownPaths.noteGroups)) pathsData.noteGroups = knownPaths.noteGroups;
      }
      if (!categories.portForwarding && Array.isArray(knownPaths.portForwardingRules)) {
        pathsData.portForwardingRules = knownPaths.portForwardingRules;
      }
      if (!categories.knownHosts && Array.isArray(knownPaths.knownHosts)) {
        pathsData.knownHosts = knownPaths.knownHosts;
      }
      if (!categories.sftpBookmarks && Array.isArray(knownPaths.sftpBookmarks)) {
        pathsData.sftpBookmarks = knownPaths.sftpBookmarks;
      }
      if (!categories.aiRules && knownPaths.aiRules !== undefined) {
        pathsData.aiRules = knownPaths.aiRules;
      }
      return { ...item, data: pathsData };
    }
    return item;
  });

  const wanted = new Map(adjustedWanted.map((item) => [serverItemSlot(item.kind, item.key), item]));
  for (const [slot, item] of wanted) {
    if (!isSyncCategoryEnabled(categories, serverItemCategory(item.kind))) continue;
    const known = mirror.items[slot];
    if (known && !known.deleted && sameServerItemData(known.data, item.data)) continue;
    ops.push({ op: 'put', kind: item.kind, key: item.key, baseRevision: known?.revision ?? 0, data: item.data });
  }
  const removing = new Map(removals.map((record) => [serverItemSlot(record.kind as ServerItemKind, record.id), record]));
  for (const [slot, known] of Object.entries(mirror.items)) {
    if (known.deleted || wanted.has(slot) || known.kind === 'paths') continue;
    if (!canEmitDeletionForCategory(categories, serverItemCategory(known.kind))) continue;
    if (CREDENTIAL_KINDS.has(known.kind)) {
      const record = removing.get(slot);
      if (record) ops.push({ op: 'delete', kind: known.kind, key: known.key, baseRevision: known.revision, hash: record.hash });
      continue;
    }
    ops.push({ op: 'delete', kind: known.kind, key: known.key, baseRevision: known.revision, hash: '' });
  }
  const live = liveItems(mirror).filter((item) => item.kind !== 'paths').length;
  return { ops, removes: ops.filter((op) => op.op === 'delete').length, live };
}

export interface ServerPulledItem {
  kind: ServerItemKind;
  key: string;
  deleted: boolean;
  data?: unknown;
  hash?: string;
  revision: number;
  seq: number;
  authorId: string;
  updatedAt: number;
}

/**
 * The mirror after pulled changes. `wentBack`: items the server gave at a
 * lower revision than this device already has — rule С2: the mirror is not
 * changed then (the caller raises the alarm).
 */
export function applyServerPull(
  mirror: ServerMirror,
  pulled: { items: readonly ServerPulledItem[]; next: number; instanceId: string; keyVersion: number },
): { mirror: ServerMirror; wentBack: Array<{ kind: ServerItemKind; key: string; had: number; got: number }> } {
  const items = { ...mirror.items };
  const wentBack: Array<{ kind: ServerItemKind; key: string; had: number; got: number }> = [];
  for (const item of pulled.items) {
    const slot = serverItemSlot(item.kind, item.key);
    const had = items[slot];
    if (had && item.revision < had.revision) {
      wentBack.push({ kind: item.kind, key: item.key, had: had.revision, got: item.revision });
      continue;
    }
    items[slot] = {
      kind: item.kind, key: item.key, revision: item.revision, deleted: item.deleted,
      ...(item.deleted ? { hash: item.hash ?? '' } : { data: item.data }),
      authorId: item.authorId, updatedAt: item.updatedAt,
    };
  }
  if (wentBack.length > 0) return { mirror, wentBack };
  return {
    mirror: { ...mirror, items, cursor: Math.max(mirror.cursor, pulled.next), instanceId: pulled.instanceId, keyVersion: pulled.keyVersion },
    wentBack,
  };
}

/**
 * The mirror after this device's own operations were taken (the cursor
 * stays: others' changes may lie between). A result never lowers a revision
 * this device has (rule С2; the main process already refuses an answer that
 * does not give each operation its base revision + 1, B4 review CRY-2).
 */
export function applyServerPushResults(
  mirror: ServerMirror,
  ops: readonly ServerPushOp[],
  results: ReadonlyArray<{ kind: ServerItemKind; key: string; revision: number }>,
  context: { accountId: string; at: number },
): ServerMirror {
  const items = { ...mirror.items };
  const byslot = new Map(ops.map((op) => [serverItemSlot(op.kind, op.key), op]));
  for (const result of results) {
    const slot = serverItemSlot(result.kind, result.key);
    const op = byslot.get(slot);
    if (!op || result.revision <= (items[slot]?.revision ?? 0)) continue;
    items[slot] = {
      kind: op.kind, key: op.key, revision: result.revision, deleted: op.op === 'delete',
      ...(op.op === 'delete' ? { hash: op.hash ?? '' } : { data: op.data }),
      authorId: context.accountId, updatedAt: context.at,
    };
  }
  return { ...mirror, items };
}

/** A mirror read back from storage, or null when it is not one. */
export function normalizeServerMirror(value: unknown): ServerMirror | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<ServerMirror>;
  if (raw.v !== 1 || typeof raw.instanceId !== 'string' || !Number.isSafeInteger(raw.cursor)
    || !Number.isSafeInteger(raw.keyVersion) || !raw.items || typeof raw.items !== 'object') {
    return null;
  }
  return raw as ServerMirror;
}

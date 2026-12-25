/**
 * `clowderMeta` of a project file on this device (fork: Clowder projects,
 * docs/clowder/projects-design.md 4.5, 3.21, 8; 10.2 A3a).
 *
 * The metadata lives inside the encrypted project file only. The project
 * manager (`CloudSyncManager`) takes it off before a merge and puts it back
 * right before encryption (`prepareMergePayloads` / `decorateOutgoingPayload`),
 * so it never reaches the vault, the stored base, the "up to date" hash, the
 * shrink guard or the personal file. This module is what the manager and
 * the round need around it:
 *
 * - `checkProjectFileMeta`: a file for a newer format or another project is
 *   never applied, merged or answered (3.21);
 * - `composeProjectOutgoingMeta`: the metadata an upload carries — the
 *   inspected and merged files' metadata, this device as a member, and from
 *   the device cache what a Clowder 1.0.0 upload dropped (members, author
 *   records whose hash still matches, `removed` for ids the file lacks);
 * - the device cache `clowder_project_local_v1:<id>::meta_cache_v1`, kept
 *   after every read and every upload of the file (best effort: a failed
 *   write only means less comes back after a 1.0.0 upload);
 * - the registry name of the project from `clowderMeta.projectName` (4.1).
 *
 * Fork (clowder projects, 1.2 A6): «Кто что изменил» (section 8, 7.6, 7.7).
 * An upload records what it added, changed and removed against the file
 * version it replaces (`composeProjectUploadMeta`, domain/clowderMetaAuthors.ts)
 * — what a mark of 3.22 holds goes as the file has it, so it is no change of
 * the upload. The cache also keeps `changes` («Последние
 * изменения»), which author records no longer match the file (`stale`: «автор
 * последней правки неизвестен») and the edits of this device another
 * member's upload replaced (7.7, told by the next round).
 * A6 (r3): and what a pull left this device to send against a teammate's
 * version until that upload goes (`heldEdits`, 7.7 across a failed upload).
 */

import {
  checkClowderMetaFile,
  CLOWDER_META_FIELD,
  CLOWDER_META_REMOVED_LIMIT,
  clowderMetaItemKey,
  clowderProjectLocalStorageKey,
  findClowderProjectEntry,
  FREEDOM_PROJECT_ID,
  isClowderProjectId,
  mergeClowderMeta,
  mergeClowderMetaCache,
  readClowderMetaFor,
  withClowderProjectName,
  writeClowderProjectsRegistry,
  withClowderMetaRemovals,
  type ClowderMetaAuthor,
  type ClowderMetaItems,
  type ClowderMetaChange,
  type ClowderMetaMember,
  type ClowderMetaRemoved,
  type ClowderProjectId,
  type ClowderProjectMeta,
} from '../../../domain/clowderProjects';
import {
  CLOWDER_HELD_EDITS_LIMIT,
  findReplacedOwnEdits,
  heldClowderEdits,
  recordClowderMetaChanges,
  withHeldClowderEdits,
  type ClowderEditConflict,
  type ClowderHeldEdit,
  type ClowderMetaPayloadItems,
  type ClowderReplacedOwnEdit,
} from '../../../domain/clowderMetaAuthors';
import {
  PROJECT_CREDENTIAL_KINDS,
  PROJECT_ITEM_KINDS,
  projectItemHash,
  removalRecordIdentity,
  type ProjectItemKind,
} from '../../../domain/projectSpaces';
import { SYNC_STORAGE_KEYS, type SyncPayload } from '../../../domain/sync';
import { healPoisonedSecretsForMerge } from '../../../domain/credentials';
import { normalizeTeamGroupPath, readTeamGroupPathFromPayload } from '../../../domain/teamSync';
import type { SyncVaultChannel } from '../../../domain/syncVault';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';
import { localClowderProjectsStorage } from './clowderProjectsStartup';
import { readLocalClowderProjectsRegistry } from './projectSyncChannels';

/** «Подпись этого устройства» (section 8): device-wide, empty unless entered; never the computer name. */
export const CLOWDER_DEVICE_LABEL_STORAGE_KEY = 'clowder_device_label_v1';

const hasLocalStorage = (): boolean => typeof globalThis.localStorage !== 'undefined';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** The project of a channel as the metadata names it (local id and uid). */
const projectOf = (channel: SyncVaultChannel): { id: ClowderProjectId; uid: ClowderProjectId } | null =>
  (channel.kind === 'project' && isClowderProjectId(channel.id) && channel.uid ? { id: channel.id, uid: channel.uid } : null);

// ---------------------------------------------------------------------------
// The check at pull (3.21)
// ---------------------------------------------------------------------------

/** Why a round refuses a project file because of its `clowderMeta` (null: it may go on). */
export type ProjectFileMetaRefusal = 'projectFileNewerFormat' | 'projectFileOtherProject';

export function checkProjectFileMeta(channel: SyncVaultChannel, payload: unknown): ProjectFileMetaRefusal | null {
  const project = projectOf(channel);
  if (!project || !payload) return null;
  const check = checkClowderMetaFile(payload, project.uid);
  if (check.status === 'newerFormat') return 'projectFileNewerFormat';
  if (check.status === 'otherProject') return 'projectFileOtherProject';
  return null;
}

// ---------------------------------------------------------------------------
// Items of a payload (the authors' and `removed` keys, 4.5)
// ---------------------------------------------------------------------------

const itemIdOf = (kind: ProjectItemKind, item: unknown): string | null => {
  if (!isRecord(item)) return null;
  const id = kind === 'groupConfigs' ? item.path : item.id;
  return typeof id === 'string' && id ? id : null;
};

/** A6: the name of an item in «Последние изменения» (a host's label, else its address). */
const itemLabelOf = (kind: ProjectItemKind, item: Record<string, unknown>): string | null => {
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  if (kind === 'groupConfigs') return text(item.path) || null;
  if (kind === 'hosts') return text(item.label) || text(item.hostname) || null;
  return text(item.label) || text(item.name) || null;
};

/**
 * Presence, current hash (on demand), name and every key of the items of a
 * payload, keyed `"<kind>:<id>"`.
 */
export function projectMetaItems(payload: Partial<SyncPayload> | null | undefined): ClowderMetaPayloadItems {
  const entries = new Map<string, { kind: ProjectItemKind; item: object }>();
  for (const kind of PROJECT_ITEM_KINDS) {
    const items = (payload as Record<string, unknown> | null | undefined)?.[kind];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const id = itemIdOf(kind, item);
      if (id && !entries.has(clowderMetaItemKey(kind, id))) entries.set(clowderMetaItemKey(kind, id), { kind, item });
    }
  }
  const groupPath = typeof (payload as { teamGroupPath?: unknown } | null | undefined)?.teamGroupPath === 'string'
    ? (payload as { teamGroupPath: string }).teamGroupPath
    : '';
  const hostIds = new Set(
    (Array.isArray(payload?.hosts) ? payload.hosts : []).flatMap((host) => (isRecord(host) && typeof host.id === 'string' ? [host.id] : [])),
  );
  const hashes = new Map<string, string | null>();
  let sortedKeys: string[] | null = null;
  return {
    has: (key) => entries.has(key),
    keys: () => (sortedKeys ??= [...entries.keys()].sort()),
    label: (key) => {
      const entry = entries.get(key);
      return entry ? itemLabelOf(entry.kind, entry.item as Record<string, unknown>) : null;
    },
    hash: (key) => {
      if (hashes.has(key)) return hashes.get(key) ?? null;
      const entry = entries.get(key);
      let hash: string | null = null;
      if (entry) {
        try {
          hash = (projectItemHash as (kind: ProjectItemKind, item: object, scope?: unknown) => string)(
            entry.kind,
            entry.item,
            { groupPath, hostIds },
          );
        } catch {
          hash = null;
        }
      }
      hashes.set(key, hash);
      return hash;
    },
  };
}

// ---------------------------------------------------------------------------
// The device cache `meta_cache_v1` (4.2, 4.5)
// ---------------------------------------------------------------------------

/** The last project file this device read or wrote, as the tab needs it (3.21). */
export interface ProjectMetaLastFile {
  at: number;
  /** The file carried `clowderMeta`. */
  hadMeta: boolean;
  /** Another device wrote it (its file meta names another device id). */
  byOtherDevice: boolean;
}

export interface ProjectMetaCacheRecord {
  v: 1;
  meta: ClowderProjectMeta | null;
  lastFile?: ProjectMetaLastFile;
  /**
   * A8 (gate4-1): the `removed` records this device saw cancelled — the
   * item was in the file again (4.5) — oldest first, at most 1000. A device
   * that missed that file (offline meanwhile) sends the same record again
   * from its cache: here it is never active again (3.13 п. 6), never cached
   * and never carried.
   */
  cancelled?: ClowderMetaRemoved[];
  /**
   * Fork (clowder projects, 1.2 A6, 7.6): the author records of `meta` that
   * do not belong to the item's content in the file last read or sent
   * (another hash: a member on an older version changed it) — «Автор
   * последней правки неизвестен (участник на старой версии)».
   */
  stale?: string[];
  /**
   * Fork (clowder projects, 1.2 A6, 7.7): this device's edits another
   * member's upload replaced, seen in a file and not told yet (the next
   * round that completes tells them while this device holds that version).
   */
  replacedEdits?: ClowderReplacedOwnEdit[];
  /**
   * Fork (clowder projects, 1.2 A6 r3, 7.7): a pull recorded the file as the
   * base while this device still had to send its own version of these items
   * against a teammate's — the version each edit started from and the
   * teammate's (`group`: the project group they are for). Kept until an
   * upload goes, so that a retry after a failed upload (also in another
   * window, or after a restart) still names the conflict.
   */
  heldEdits?: ProjectHeldEdits;
}

/** A6 (r3, 7.7): the held edits of a project group (`ProjectMetaCacheRecord.heldEdits`). */
export interface ProjectHeldEdits {
  group: string;
  items: Record<string, ClowderHeldEdit>;
}

/** A6: at most this many replaced edits wait to be told. */
const REPLACED_EDITS_LIMIT = 50;

const EMPTY_CACHE: ProjectMetaCacheRecord = Object.freeze({ v: 1, meta: null }) as ProjectMetaCacheRecord;

const cacheKey = (projectId: ClowderProjectId): string => clowderProjectLocalStorageKey(projectId, 'meta_cache_v1');

const normalizeLastFile = (value: unknown): ProjectMetaLastFile | undefined =>
  (isRecord(value) && typeof value.at === 'number' && Number.isFinite(value.at)
    ? { at: value.at, hadMeta: value.hadMeta === true, byOtherDevice: value.byOtherDevice === true }
    : undefined);

const normalizeCancelled = (value: unknown): ClowderMetaRemoved[] =>
  (Array.isArray(value) ? value : []).flatMap((record): ClowderMetaRemoved[] => (
    isRecord(record) && (PROJECT_CREDENTIAL_KINDS as readonly unknown[]).includes(record.kind)
    && typeof record.id === 'string' && Boolean(record.id) && typeof record.hash === 'string'
    && typeof record.at === 'number' && Number.isFinite(record.at)
      ? [{
          kind: record.kind as ClowderMetaRemoved['kind'],
          id: record.id,
          at: record.at,
          by: typeof record.by === 'string' ? record.by : '',
          hash: record.hash,
        }]
      : []));

const normalizeStale = (value: unknown): string[] =>
  (Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string' && key.length > 0) : []);

const normalizeReplacedEdits = (value: unknown): ClowderReplacedOwnEdit[] =>
  (Array.isArray(value) ? value : []).flatMap((edit): ClowderReplacedOwnEdit[] => {
    if (!isRecord(edit) || typeof edit.kind !== 'string' || typeof edit.id !== 'string' || typeof edit.hash !== 'string') return [];
    const finite = (field: unknown) => typeof field === 'number' && Number.isFinite(field);
    return [{
      kind: edit.kind,
      id: edit.id,
      label: typeof edit.label === 'string' ? edit.label : edit.id,
      hash: edit.hash,
      ...(finite(edit.ownAt) ? { ownAt: edit.ownAt as number } : {}),
      ...(typeof edit.by === 'string' && edit.by ? { by: edit.by } : {}),
      ...(finite(edit.at) ? { at: edit.at as number } : {}),
    }];
  }).slice(-REPLACED_EDITS_LIMIT);

const normalizeHeldEdits = (value: unknown): ProjectHeldEdits | undefined => {
  if (!isRecord(value) || typeof value.group !== 'string' || !value.group || !isRecord(value.items)) return undefined;
  const items: Record<string, ClowderHeldEdit> = {};
  for (const [key, entry] of Object.entries(value.items).slice(0, CLOWDER_HELD_EDITS_LIMIT)) {
    if (!key || key === '__proto__' || !isRecord(entry)) continue;
    if (typeof entry.base !== 'string' || !entry.base || typeof entry.file !== 'string' || !entry.file) continue;
    items[key] = { base: entry.base, file: entry.file };
  }
  return Object.keys(items).length > 0 ? { group: value.group, items } : undefined;
};

/** The cache of a project (empty when missing, unreadable or for another uid). */
export function readProjectMetaCache(projectId: ClowderProjectId, uid: ClowderProjectId = projectId): ProjectMetaCacheRecord {
  if (!hasLocalStorage()) return EMPTY_CACHE;
  const stored = localStorageAdapter.read<unknown>(cacheKey(projectId));
  if (!isRecord(stored) || stored.v !== 1) return EMPTY_CACHE;
  const meta = isRecord(stored.meta) ? readClowderMetaFor({ [CLOWDER_META_FIELD]: stored.meta }, uid) : null;
  const lastFile = normalizeLastFile(stored.lastFile);
  const cancelled = normalizeCancelled(stored.cancelled);
  const stale = normalizeStale(stored.stale);
  const replacedEdits = normalizeReplacedEdits(stored.replacedEdits);
  const heldEdits = normalizeHeldEdits(stored.heldEdits);
  return {
    v: 1,
    meta,
    ...(lastFile ? { lastFile } : {}),
    ...(cancelled.length > 0 ? { cancelled } : {}),
    ...(stale.length > 0 ? { stale } : {}),
    ...(replacedEdits.length > 0 ? { replacedEdits } : {}),
    ...(heldEdits ? { heldEdits } : {}),
  };
}

// ---------------------------------------------------------------------------
// A6 (7.6, 7.7): what the cache tells about authors
// ---------------------------------------------------------------------------

/** The author records of `meta` whose hash is not the content `items` (the file) holds now. */
function staleAuthorKeys(meta: ClowderProjectMeta | null, items: ClowderMetaItems): string[] {
  if (!meta) return [];
  return Object.entries(meta.authors)
    .filter(([key, record]) => items.has(key) && items.hash(key) !== record.hash)
    .map(([key]) => key)
    .sort();
}

/**
 * The stale keys after a file (or an upload) with `items`: the records of
 * the items it holds are judged again; for the items it lacks the earlier
 * judgement stays (a 1.0.0 upload drops keys no host uses).
 */
function nextStaleKeys(
  known: readonly string[] | undefined,
  meta: ClowderProjectMeta | null,
  items: ClowderMetaItems,
): string[] | undefined {
  const kept = (known ?? []).filter((key) => !items.has(key) && Boolean(meta?.authors[key]));
  const next = [...new Set([...kept, ...staleAuthorKeys(meta, items)])].sort();
  return next.length > 0 ? next : undefined;
}

/** The replaced edits waiting to be told, with the ones `found` now (one per item: the newest). */
function nextReplacedEdits(
  known: readonly ClowderReplacedOwnEdit[] | undefined,
  found: readonly ClowderReplacedOwnEdit[],
): ClowderReplacedOwnEdit[] | undefined {
  if (found.length === 0) return known?.length ? [...known] : undefined;
  const byItem = new Map((known ?? []).map((edit) => [`${edit.kind}:${edit.id}`, edit]));
  for (const edit of found) byItem.set(`${edit.kind}:${edit.id}`, edit);
  return [...byItem.values()].slice(-REPLACED_EDITS_LIMIT);
}

// ---------------------------------------------------------------------------
// A8 (gate4-1): removals this device saw cancelled (4.5)
// ---------------------------------------------------------------------------

/** `meta` without the `removed` records this device saw cancelled. */
function withoutCancelledRemoved(meta: ClowderProjectMeta, cancelled: readonly ClowderMetaRemoved[] | undefined): ClowderProjectMeta {
  if (!cancelled?.length || meta.removed.length === 0) return meta;
  const known = new Set(cancelled.map(removalRecordIdentity));
  const removed = meta.removed.filter((record) => !known.has(removalRecordIdentity(record)));
  return removed.length === meta.removed.length ? meta : { ...meta, removed };
}

/**
 * The cancelled records after `previous` became `next` for a file (or an
 * upload) with `items`: a cached `removed` record that went because the item
 * is in the file again joins them (4.5; a 1.0.0 file keeps the removed
 * version itself recorded, п. 13 — it does not go).
 */
function withNewlyCancelled(
  known: readonly ClowderMetaRemoved[] | undefined,
  previous: ClowderProjectMeta | null,
  next: ClowderProjectMeta | null,
  items: ClowderMetaItems,
): ClowderMetaRemoved[] | undefined {
  const kept = new Set((next?.removed ?? []).map(removalRecordIdentity));
  const gone = (previous?.removed ?? []).filter((record) =>
    items.has(clowderMetaItemKey(record.kind, record.id)) && !kept.has(removalRecordIdentity(record)));
  if (gone.length === 0) return known?.length ? [...known] : undefined;
  const byIdentity = new Map((known ?? []).map((record) => [removalRecordIdentity(record), record]));
  for (const record of gone) byIdentity.set(removalRecordIdentity(record), { kind: record.kind, id: record.id, at: record.at, by: record.by, hash: record.hash });
  return [...byIdentity.values()].sort((a, b) => a.at - b.at).slice(-CLOWDER_META_REMOVED_LIMIT);
}

/** The cache record with `cancelled`, `stale`, `replacedEdits` and `heldEdits` (none: the field is left out). */
const cacheRecordWith = (
  record: Omit<ProjectMetaCacheRecord, 'cancelled' | 'stale' | 'replacedEdits' | 'heldEdits'>,
  cancelled: ClowderMetaRemoved[] | undefined,
  extra: Pick<ProjectMetaCacheRecord, 'stale' | 'replacedEdits' | 'heldEdits'> = {},
): ProjectMetaCacheRecord => ({
  ...record,
  ...(cancelled?.length ? { cancelled } : {}),
  ...(extra.stale?.length ? { stale: extra.stale } : {}),
  ...(extra.replacedEdits?.length ? { replacedEdits: extra.replacedEdits } : {}),
  ...(extra.heldEdits ? { heldEdits: extra.heldEdits } : {}),
});

function writeProjectMetaCache(projectId: ClowderProjectId, record: ProjectMetaCacheRecord): void {
  try {
    if (!localStorageAdapter.write(cacheKey(projectId), record)) {
      console.warn('[Clowder projects] Could not store the project metadata cache');
    }
  } catch (error) {
    console.warn('[Clowder projects] Could not store the project metadata cache:', error);
  }
}

// ---------------------------------------------------------------------------
// Reading a project file (the manager's inspect)
// ---------------------------------------------------------------------------

/** Who wrote a file (the plaintext file meta of the cloud object). */
export interface ProjectFileWriter {
  writerDeviceId?: string | null;
  ownDeviceId?: string | null;
  now?: number;
}

/**
 * The project file `payload` was read here: its metadata goes into the cache
 * (only when it is this project's and of a format this version reads), the
 * tab learns whether a member on Clowder 1.0.0 wrote it last (3.21), and the
 * registry takes the project's name from it (4.1). Never throws.
 */
export function noteInspectedProjectFile(
  channel: SyncVaultChannel,
  payload: Partial<SyncPayload> | null | undefined,
  writer: ProjectFileWriter = {},
): void {
  const project = projectOf(channel);
  if (!project || !payload || !hasLocalStorage()) return;
  try {
    const check = checkClowderMetaFile(payload, project.uid);
    if (check.status === 'newerFormat' || check.status === 'otherProject') return;
    const record = readProjectMetaCache(project.id, project.uid);
    const now = writer.now ?? Date.now();
    const byOtherDevice = Boolean(writer.writerDeviceId) && writer.writerDeviceId !== writer.ownDeviceId;
    const items = projectMetaItems(payload);
    const meta = check.status === 'ok'
      // A8 (gate4-1): a record this device saw cancelled is not learnt again from a file.
      ? mergeClowderMetaCache(record.meta, withoutCancelledRemoved(check.meta, record.cancelled), items.has)
      : withoutRemovedBackInFile(record.meta, items);
    const cancelled = withNewlyCancelled(record.cancelled, record.meta, meta, items);
    const hadMeta = check.status === 'ok';
    // Fork (clowder projects, 1.2 A6): which records the file's content no
    // longer matches (7.6), and this device's edits a member replaced (7.7).
    const stale = nextStaleKeys(record.stale, meta, items);
    const replacedEdits = nextReplacedEdits(
      record.replacedEdits,
      check.status === 'ok' ? findReplacedOwnEdits(record.meta, check.meta, writer.ownDeviceId, items.label) : [],
    );
    // The same file read again (every few minutes): nothing is written.
    const unchanged = record.lastFile?.hadMeta === hadMeta && record.lastFile.byOtherDevice === byOtherDevice
      && JSON.stringify(record.meta) === JSON.stringify(meta)
      && JSON.stringify(record.cancelled ?? []) === JSON.stringify(cancelled ?? [])
      && JSON.stringify(record.stale ?? []) === JSON.stringify(stale ?? [])
      && JSON.stringify(record.replacedEdits ?? []) === JSON.stringify(replacedEdits ?? []);
    if (!unchanged) {
      writeProjectMetaCache(project.id, cacheRecordWith(
        { v: 1, meta, lastFile: { at: now, hadMeta, byOtherDevice } },
        cancelled,
        // A6 (r3): a read of the file sends nothing — what is held stays.
        { stale, replacedEdits, heldEdits: record.heldEdits },
      ));
    }
    if (check.status === 'ok' && check.meta.projectName) updateRegistryName(project.id, check.meta.projectName);
  } catch (error) {
    console.warn('[Clowder projects] Could not note the project file metadata:', error);
  }
}

/**
 * 4.5 for a file a member on Clowder 1.0.0 wrote (no `clowderMeta`): a
 * cached `removed` record goes when the file holds the item again in another
 * version (an edit wins, 3.13 п. 3). The removed version itself stays
 * recorded: 1.0.0 sends every key a host uses, so a teammate's concurrent
 * host edit brings it along without anyone undoing the removal (п. 13). The
 * cache itself when nothing goes.
 */
function withoutRemovedBackInFile(cache: ClowderProjectMeta | null, items: ClowderMetaItems): ClowderProjectMeta | null {
  if (!cache) return cache;
  const back = (removed: ClowderMetaRemoved): boolean => {
    const key = clowderMetaItemKey(removed.kind, removed.id);
    return items.has(key) && items.hash(key) !== removed.hash;
  };
  return cache.removed.some(back) ? { ...cache, removed: cache.removed.filter((removed) => !back(removed)) } : cache;
}

function updateRegistryName(projectId: ClowderProjectId, name: string): void {
  const next = withClowderProjectName(readLocalClowderProjectsRegistry(), projectId, name);
  if (!next) return;
  if (!writeClowderProjectsRegistry(localClowderProjectsStorage, next)) {
    console.warn('[Clowder projects] Could not store the project name');
  }
}

// ---------------------------------------------------------------------------
// An upload (the manager's decorate)
// ---------------------------------------------------------------------------

/** `member_name_v1` as stored ('' when cleared here), null when none was ever stored. */
function storedProjectMemberName(projectId: ClowderProjectId): string | null {
  if (!hasLocalStorage()) return null;
  const stored = localStorageAdapter.read<unknown>(clowderProjectLocalStorageKey(projectId, 'member_name_v1'));
  const name = typeof stored === 'string' ? stored : isRecord(stored) && typeof stored.name === 'string' ? stored.name : null;
  return name === null ? null : name.trim().slice(0, 100);
}

/** «Ваше имя в проекте» (`member_name_v1`); '' when none was entered. */
export function readProjectMemberName(projectId: ClowderProjectId): string {
  return storedProjectMemberName(projectId) ?? '';
}

/**
 * Fork (clowder projects, 1.2 A6, WHO-4): «Ваше имя в проекте» was cleared
 * here (an empty name is stored, 7.4 «по желанию»): the next upload takes the
 * name out of the project file. False also when none was ever stored here
 * (joined again): then the file's name for this device stays.
 */
export function isProjectMemberNameCleared(projectId: ClowderProjectId): boolean {
  return storedProjectMemberName(projectId) === '';
}

/** «Подпись этого устройства» (`clowder_device_label_v1`); null when none was entered. */
export function readClowderDeviceLabel(): string | null {
  if (!hasLocalStorage()) return null;
  const stored = localStorageAdapter.read<unknown>(CLOWDER_DEVICE_LABEL_STORAGE_KEY);
  const label = typeof stored === 'string' ? stored.trim().slice(0, 100) : '';
  return label || null;
}

/**
 * Fork (clowder projects, 1.2 A6, section 8, 7.4): store «Подпись этого
 * устройства» (trimmed, at most 100 characters); empty removes it. It goes
 * into the project files only from the next upload, and only as typed —
 * never the computer name. False when storage refused the write.
 */
export function writeClowderDeviceLabel(label: string): boolean {
  if (!hasLocalStorage()) return false;
  const trimmed = label.trim().slice(0, 100);
  try {
    if (!trimmed) {
      localStorageAdapter.remove(CLOWDER_DEVICE_LABEL_STORAGE_KEY);
      return readClowderDeviceLabel() === null;
    }
    return localStorageAdapter.write(CLOWDER_DEVICE_LABEL_STORAGE_KEY, trimmed);
  } catch {
    return false;
  }
}

/** This device's id (`netcatty_device_id_v1`, shared by every sync channel); '' when none yet. */
export function readOwnDeviceId(): string {
  if (!hasLocalStorage()) return '';
  const stored = localStorageAdapter.read<unknown>(SYNC_STORAGE_KEYS.DEVICE_ID);
  return typeof stored === 'string' ? stored : '';
}

const registryNameOf = (projectId: ClowderProjectId): string | null => {
  const entry = findClowderProjectEntry(readLocalClowderProjectsRegistry(), projectId);
  // Fork (clowder server, B4): a server project's name too.
  return (entry?.status === 'bucket' || entry?.status === 'server') && entry.project.name.trim() ? entry.project.name.trim() : null;
};

export interface ProjectOutgoingMetaInput {
  /** This device (`netcatty_device_id_v1`). */
  deviceId: string;
  /** The raw `clowderMeta` of the files this upload carries forward, oldest first (each checked here). */
  files: readonly unknown[];
  /** The outgoing payload (the project view). */
  payload: Partial<SyncPayload>;
  now?: number;
  /**
   * Fork (clowder projects, A3b, 3.13 п. 3): the removals of this device's
   * journal the upload carries — a `removed` record each, `by` this device.
   */
  removals?: ReadonlyArray<Pick<ClowderMetaRemoved, 'kind' | 'id' | 'at' | 'hash'>>;
  /**
   * Fork (clowder projects, 1.2 A6, section 8): the file version this upload
   * replaces — the last one the manager merged in, else the one it inspected
   * (`payload` null: no file in the cloud) — and its raw `clowderMeta`.
   * Absent: not known here; nothing is recorded.
   */
  replaces?: { payload: Partial<SyncPayload> | null; meta: unknown };
  /** A6 (7.7): the version this device's edits started from (the round's stored base before its pull). */
  editBase?: Partial<SyncPayload> | null;
}

/**
 * Fork (clowder projects, 1.2 A6, section 8, 7.7): what the records of an
 * upload compare with (the manager's hook):
 * - `replaces`: the file version it replaces, healed with this upload's
 *   secrets (ciphertext a teammate's build put there is no change of this
 *   device; a merged file came healed). Left out when that version is not
 *   known here, or is another group's file (a switch, «Сделать общей эту
 *   группу»): every item would look new. A file still named after the
 *   group renamed here (`renamedFrom`) is this group's, as for the round:
 *   the upload of the rename changed every host of it (their group) and is
 *   recorded so — else every record would stop matching the content;
 * - `editBase`: the version the round's edits started from, while it is for
 *   the group of the upload (a base still named after a renamed group would
 *   make every edited host look changed by both).
 */
export function projectUploadRecordsInput(
  upload: {
    replaces: { payload: SyncPayload | null; meta: unknown; merged: boolean } | null;
    editBase: SyncPayload | null;
    /** The group renamed here (the round's agreement record); null: none. */
    renamedFrom?: string | null;
  },
  outgoing: SyncPayload,
): Pick<ProjectOutgoingMetaInput, 'replaces' | 'editBase'> {
  const group = readTeamGroupPathFromPayload(outgoing);
  const out: Pick<ProjectOutgoingMetaInput, 'replaces' | 'editBase'> = {};
  const file = upload.replaces?.payload ?? null;
  const fileGroup = file ? readTeamGroupPathFromPayload(file) : null;
  const renamedFrom = normalizeTeamGroupPath(upload.renamedFrom) || null;
  if (upload.replaces && (!file || fileGroup === group || (renamedFrom !== null && fileGroup === renamedFrom))) {
    let healed = file;
    if (file && !upload.replaces.merged) {
      try {
        healed = healPoisonedSecretsForMerge(file, outgoing, null);
      } catch {
        healed = file;
      }
    }
    out.replaces = { payload: healed, meta: upload.replaces.meta };
  }
  if (upload.editBase && readTeamGroupPathFromPayload(upload.editBase) === group) out.editBase = upload.editBase;
  return out;
}

/** What an upload carries: its metadata and the items both sides changed (7.7). */
export interface ProjectUploadMeta {
  meta: ClowderProjectMeta;
  conflicts: ClowderEditConflict[];
}

/** The `clowderMeta` an upload of `channel` carries (4.5): see the module comment. */
export function composeProjectOutgoingMeta(channel: SyncVaultChannel, input: ProjectOutgoingMetaInput): ClowderProjectMeta | null {
  return composeProjectUploadMeta(channel, input)?.meta ?? null;
}

/**
 * The `clowderMeta` of an upload (4.5) with this device's records (A6,
 * section 8) when the version it replaces is known, and the items it changed
 * while a teammate changed them too (7.7).
 */
export function composeProjectUploadMeta(channel: SyncVaultChannel, input: ProjectOutgoingMetaInput): ProjectUploadMeta | null {
  const project = projectOf(channel);
  if (!project) return null;
  const items = projectMetaItems(input.payload);
  const cache = readProjectMetaCache(project.id, project.uid);
  const meta = mergeClowderMeta({
    uid: project.uid,
    // A `p…` project is named where it was created (the registry). Freedom
    // never was: its registry name is this device's group (or «Команда»)
    // from M0, so it only carries the name a file has — renaming the
    // project for every member from a local default would be wrong. By uid:
    // a `team` file joined here under a `p…` id (another team next to
    // Freedom) is named by the label typed here, never sent to its members.
    projectName: project.uid === FREEDOM_PROJECT_ID ? null : registryNameOf(project.id),
    self: {
      deviceId: input.deviceId,
      name: readProjectMemberName(project.id),
      // 1.2 A6 (WHO-4): cleared here → the file keeps no name for this device.
      ...(isProjectMemberNameCleared(project.id) ? { nameCleared: true } : {}),
      deviceLabel: readClowderDeviceLabel(),
      now: input.now ?? Date.now(),
    },
    // A8 (gate4-1): a record this device saw cancelled is never carried again.
    files: input.files.map((raw) => {
      const file = raw ? readClowderMetaFor({ [CLOWDER_META_FIELD]: raw }, project.uid) : null;
      return file ? withoutCancelledRemoved(file, cache.cancelled) : null;
    }),
    cache: cache.meta,
    items,
  });
  const withRemovals = input.removals?.length ? withClowderMetaRemovals(meta, input.removals, input.deviceId, items.has) : meta;
  if (!input.replaces) return { meta: withRemovals, conflicts: [] };
  // Fork (clowder projects, 1.2 A6, section 8): what this upload added, changed and removed.
  const fileMeta = input.replaces.meta ? readClowderMetaFor({ [CLOWDER_META_FIELD]: input.replaces.meta }, project.uid) : null;
  const fileItems = projectMetaItems(input.replaces.payload);
  const recorded = recordClowderMetaChanges({
    meta: withRemovals,
    deviceId: input.deviceId,
    now: input.now ?? Date.now(),
    outgoing: items,
    file: fileItems,
    fileAuthors: fileMeta?.authors ?? null,
    // What the file lacks but the records here know (a 1.0.0 upload dropped it, the file was deleted) is no new item.
    knownAuthors: { ...(cache.meta?.authors ?? {}), ...(fileMeta?.authors ?? {}) },
    // A6 (r3, 7.7): with what an earlier pull held for a failed upload.
    editBase: editBaseWithHeld(cache, input.payload, input.editBase, fileItems),
    removed: (input.removals ?? []).map((record) => clowderMetaItemKey(record.kind, record.id)),
  });
  return recorded;
}

/**
 * A6 (r3, 7.7): the edit base of an upload (`editBase`: the stored base the
 * round inspected with, already checked for the upload's group) with the
 * edits a pull held for this group: they count from the version their edit
 * started from while the file still holds the teammate's version.
 */
function editBaseWithHeld(
  cache: ProjectMetaCacheRecord,
  outgoing: Partial<SyncPayload>,
  editBase: Partial<SyncPayload> | null | undefined,
  file: ClowderMetaItems,
): ClowderMetaItems | null {
  if (!editBase) return null;
  const base = projectMetaItems(editBase);
  const held = cache.heldEdits;
  return held && held.group === readTeamGroupPathFromPayload(outgoing) ? withHeldClowderEdits(base, held.items, file) : base;
}

/**
 * Fork (clowder projects, 1.2 A6 r3, 7.7): the round's pull recorded the
 * file it replaces (`replaces`) as the stored base, and `outgoing` — what
 * this device holds now — still has to go up. The items it sends its own
 * version of against a teammate's keep, in the device cache, the version
 * their edit started from (`editBase`, with what is held already) until an
 * upload goes: a failed upload's retry still names the conflict and writes
 * `replaced`. Nothing to send against a teammate's: nothing held. Best
 * effort (a failed write only loses the naming).
 */
export function holdProjectEdits(
  channel: SyncVaultChannel,
  input: Pick<ProjectOutgoingMetaInput, 'replaces' | 'editBase'> & { outgoing: Partial<SyncPayload> },
): void {
  const project = projectOf(channel);
  if (!project || !hasLocalStorage()) return;
  try {
    const record = readProjectMetaCache(project.id, project.uid);
    const group = readTeamGroupPathFromPayload(input.outgoing);
    const file = input.replaces?.payload ? projectMetaItems(input.replaces.payload) : null;
    const items = group && file
      ? heldClowderEdits(editBaseWithHeld(record, input.outgoing, input.editBase, file), file, projectMetaItems(input.outgoing))
      : {};
    writeHeldEdits(project.id, record, group && Object.keys(items).length > 0 ? { group, items } : undefined);
  } catch (error) {
    console.warn('[Clowder projects] Could not keep the edits held for the next upload:', error);
  }
}

/** A6 (r3, 7.7): nothing of this device waits to go against a teammate's version (it holds the file's). */
export function releaseProjectEdits(channel: SyncVaultChannel): void {
  const project = projectOf(channel);
  if (!project || !hasLocalStorage()) return;
  try {
    writeHeldEdits(project.id, readProjectMetaCache(project.id, project.uid), undefined);
  } catch (error) {
    console.warn('[Clowder projects] Could not release the held edits:', error);
  }
}

function writeHeldEdits(projectId: ClowderProjectId, record: ProjectMetaCacheRecord, heldEdits: ProjectHeldEdits | undefined): void {
  if (JSON.stringify(record.heldEdits ?? null) === JSON.stringify(heldEdits ?? null)) return;
  const { heldEdits: _previous, ...rest } = record;
  writeProjectMetaCache(projectId, heldEdits ? { ...rest, heldEdits } : rest);
}

/** An upload of `meta` with `payload` went out: the cache keeps it (best effort). */
export function noteUploadedProjectMeta(
  channel: SyncVaultChannel,
  meta: ClowderProjectMeta,
  payload: Partial<SyncPayload>,
  now: number = Date.now(),
  /** Fork (clowder projects, 1.2 A6, 7.7): this device — a merged file may say a member replaced its edit. */
  ownDeviceId?: string | null,
): void {
  const project = projectOf(channel);
  if (!project || !hasLocalStorage()) return;
  try {
    const record = readProjectMetaCache(project.id, project.uid);
    const items = projectMetaItems(payload);
    const next = mergeClowderMetaCache(record.meta, withoutCancelledRemoved(meta, record.cancelled), items.has);
    // A6 (r3, 7.7): the upload went — nothing is held any more (`heldEdits` left out).
    writeProjectMetaCache(project.id, cacheRecordWith({
      v: 1,
      meta: next,
      lastFile: { at: now, hadMeta: true, byOtherDevice: false },
    }, withNewlyCancelled(record.cancelled, record.meta, next, items), {
      stale: nextStaleKeys(record.stale, next, items),
      replacedEdits: nextReplacedEdits(record.replacedEdits, findReplacedOwnEdits(record.meta, meta, ownDeviceId, items.label)),
    }));
  } catch (error) {
    console.warn('[Clowder projects] Could not note the uploaded project metadata:', error);
  }
}

/**
 * 3.21: the file of `projectId` as last seen here was written by a member on
 * Clowder 1.0.0 (another device, no `clowderMeta`).
 */
export function isProjectFileFromOlderVersion(projectId: ClowderProjectId): boolean {
  const last = readProjectMetaCache(projectId).lastFile;
  return Boolean(last && !last.hadMeta && last.byOtherDevice);
}

// ---------------------------------------------------------------------------
// Fork (clowder projects, 1.2 A6): what the interface and the round read
// ---------------------------------------------------------------------------

/** «Кто что изменил» of a project as this device knows it (the cache). */
export interface ProjectWhoChanged {
  members: Record<string, ClowderMetaMember>;
  authors: Record<string, ClowderMetaAuthor>;
  /** Keys whose record is not the content of the file (7.6: «автор последней правки неизвестен»). */
  stale: ReadonlySet<string>;
  /** Oldest first (the page shows the newest 50). */
  changes: ClowderMetaChange[];
}

const EMPTY_WHO: ProjectWhoChanged = Object.freeze({
  members: {}, authors: {}, stale: new Set<string>(), changes: [],
}) as ProjectWhoChanged;

export function readProjectWhoChanged(projectId: ClowderProjectId, uid: ClowderProjectId = projectId): ProjectWhoChanged {
  const record = readProjectMetaCache(projectId, uid);
  if (!record.meta) return EMPTY_WHO;
  return {
    members: record.meta.members,
    authors: record.meta.authors,
    stale: new Set(record.stale ?? []),
    changes: record.meta.changes,
  };
}

/**
 * 7.7: the edits of this device another member's upload replaced, taken
 * from the cache — `keep` says which ones to tell (this device still holds
 * the version that replaced it); the others go too. Best effort: a failed
 * write tells them again next time.
 */
export function takeProjectReplacedEdits(
  projectId: ClowderProjectId,
  uid: ClowderProjectId,
  keep: (edit: ClowderReplacedOwnEdit) => boolean,
): ClowderReplacedOwnEdit[] {
  if (!hasLocalStorage()) return [];
  try {
    const stored = localStorageAdapter.read<unknown>(cacheKey(projectId));
    const record = readProjectMetaCache(projectId, uid);
    const pending = record.replacedEdits ?? [];
    if (pending.length === 0 || !isRecord(stored)) return [];
    const { replacedEdits: _taken, ...rest } = stored;
    writeProjectMetaCache(projectId, rest as unknown as ProjectMetaCacheRecord);
    return pending.filter((edit) => {
      try {
        return keep(edit);
      } catch {
        return false;
      }
    });
  } catch (error) {
    console.warn('[Clowder projects] Could not read the replaced edits:', error);
    return [];
  }
}

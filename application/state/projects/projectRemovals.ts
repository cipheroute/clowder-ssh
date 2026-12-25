/**
 * The removal journal of each project on this device (fork: Clowder
 * projects, docs/clowder/projects-design.md 3.13, 4.2, 10.2 A3b).
 *
 * `clowder_project_local_v1:<id>::removals_v1` = `{ v: 1, entries }`
 * (`RemovalEntry`, domain/projectSpaces.ts):
 * - an explicit removal of a key, identity or proxy profile listed in the
 *   project — «Удалить у всех» in the keychain or the proxy profiles —
 *   written only after the vault write landed (п. 1);
 * - a host, package snippet or group settings an upload of this device
 *   removed from the project file (п. 16).
 *
 * The journal never leaves the device: not in the personal file, not in a
 * project file (the round turns the in-force entries into `removed` records
 * of the upload). Entries go after the upload that delivered them, when the
 * item came back with another hash, on a restore (P4f) and at «Не выбрана»
 * (pushed ones after 30 days; at most 1000). A journal this version cannot
 * read is never written over, and the round stops (4.2,
 * `projectStateWriteFailed`).
 *
 * Next to the entries the journal keeps the notices of the rounds that were
 * not shown yet (`notices`, 3.13 п. 3, п. 5, п. 8): a round writes them in
 * the same write that drops the entry they tell about, and a round that
 * ended (not skipped) reported them and takes them away. A notice that an
 * edit of a teammate cancelled a removal carries the undo of its cascade
 * (`CascadeUndo`): every round applies it until it is taken away, so a
 * round that stops in between loses neither the notice nor the undo.
 *
 * Also here: the removed ids of a project as this device knows them now
 * (the journal and the metadata cache) for the window «Ключ удалён в
 * проекте» (7.2), and the busy flag while this window writes a removal
 * (a round in between reads nothing, `staleData`).
 */

import {
  CLOWDER_PROJECT_ID_PATTERN,
  clowderProjectLocalStorageKey,
  isClowderProjectId,
  type ClowderMetaRemoved,
  type ClowderProjectId,
} from '../../../domain/clowderProjects';
import {
  normalizeRemovalJournal,
  PROJECT_CREDENTIAL_KINDS,
  pruneRemovalJournal,
  type CascadeUndo,
  type ProjectCredentialKind,
  type RemovalEntry,
} from '../../../domain/projectSpaces';
import {
  STORAGE_KEY_IDENTITIES,
  STORAGE_KEY_KEYS,
  STORAGE_KEY_PROXY_PROFILES,
} from '../../../infrastructure/config/storageKeys';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';
import { readProjectMetaCache } from './projectMeta';

const hasLocalStorage = (): boolean => typeof globalThis.localStorage !== 'undefined';

const journalKey = (projectId: string): string => clowderProjectLocalStorageKey(projectId, 'removals_v1');

export interface StoredRemovals {
  entries: RemovalEntry[];
  /** The notices of rounds not shown yet (3.13 п. 3, п. 5, п. 8). */
  notices: PendingRemovalNotice[];
  /** False when something is stored that this version cannot read: never written over. */
  writable: boolean;
}

/** A notice not shown yet; `unlinked`: the undo of the cascade of a removal a teammate's edit cancelled. */
export type PendingRemovalNotice = ProjectRemovalNotice & { unlinked?: CascadeUndo[] };

/** The key of a notice: one per item and kind of notice (a later one replaces it). */
export const removalNoticeKey = (notice: Pick<ProjectRemovalNotice, 'what' | 'kind' | 'id'>): string =>
  `${notice.what}:${notice.kind}:${notice.id}`;

const NOTICE_KINDS = new Set<string>(PROJECT_CREDENTIAL_KINDS);

/** The stored notices: anything that is not one is dropped; one per key (the last one wins). */
function normalizePendingNotices(value: unknown): PendingRemovalNotice[] {
  const byKey = new Map<string, PendingRemovalNotice>();
  for (const item of Array.isArray(value) ? value : []) {
    if (!item || typeof item !== 'object') continue;
    const { what, kind, id, label, byName, unlinked } = item as Record<string, unknown>;
    if ((what !== 'returned' && what !== 'keptPersonal' && what !== 'returnedReadOnly') || typeof kind !== 'string' || !NOTICE_KINDS.has(kind)) continue;
    if (typeof id !== 'string' || !id) continue;
    const notice: PendingRemovalNotice = {
      what,
      kind: kind as ProjectCredentialKind,
      id,
      label: typeof label === 'string' && label ? label : id,
      ...(typeof byName === 'string' && byName ? { byName } : {}),
      ...(Array.isArray(unlinked) && unlinked.length > 0 ? { unlinked: unlinked as CascadeUndo[] } : {}),
    };
    byKey.delete(removalNoticeKey(notice));
    byKey.set(removalNoticeKey(notice), notice);
  }
  return [...byKey.values()];
}

/** The journal of a project: missing → empty; unreadable → empty, not writable. */
export function readProjectRemovals(projectId: string): StoredRemovals {
  if (!hasLocalStorage() || !isClowderProjectId(projectId)) return { entries: [], notices: [], writable: false };
  const raw = localStorageAdapter.readString(journalKey(projectId));
  if (raw === null) return { entries: [], notices: [], writable: true };
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const entries = normalizeRemovalJournal(parsed);
  return entries
    ? { entries, notices: normalizePendingNotices((parsed as { notices?: unknown }).notices), writable: true }
    : { entries: [], notices: [], writable: false };
}

/**
 * Write the journal (pruned: pushed entries older than 30 days, at most
 * 1000; nothing left → the key is removed); false: not written.
 * `notices`: the notices not shown yet — absent: the stored ones stay (a
 * journal this version cannot read is never written over).
 */
export function writeProjectRemovals(
  projectId: string,
  entries: readonly RemovalEntry[],
  now: number = Date.now(),
  notices?: readonly PendingRemovalNotice[],
): boolean {
  if (!hasLocalStorage() || !isClowderProjectId(projectId)) return false;
  const key = journalKey(projectId);
  let pending: PendingRemovalNotice[];
  if (notices === undefined) {
    const stored = readProjectRemovals(projectId);
    if (!stored.writable) return false;
    pending = stored.notices;
  } else {
    pending = normalizePendingNotices(notices);
  }
  const kept = pruneRemovalJournal(entries, now);
  if (kept.length === 0 && pending.length === 0) {
    try {
      localStorageAdapter.remove(key);
    } catch {
      // Checked below.
    }
    return localStorageAdapter.readString(key) === null;
  }
  return localStorageAdapter.write(key, {
    v: 1,
    entries: kept.map((entry) => ({ ...entry })),
    ...(pending.length > 0 ? { notices: pending.map((notice) => ({ ...notice })) } : {}),
  });
}

/**
 * Add entries (an item's earlier entry is replaced); false: not written (or
 * a journal this version cannot read). The notices not shown yet about the
 * same items go in the same write: the item is removed again, so «он
 * вернулся» is no longer true, and the undo of the earlier cascade must
 * never put back references to it (3.13 п. 3).
 */
export function addProjectRemovals(projectId: string, added: readonly RemovalEntry[], now: number = Date.now()): boolean {
  const stored = readProjectRemovals(projectId);
  if (!stored.writable) return false;
  if (added.length === 0) return true;
  const again = new Set(added.map((entry) => `${entry.kind}:${entry.id}`));
  const notices = stored.notices.filter((notice) => !again.has(`${notice.kind}:${notice.id}`));
  return writeProjectRemovals(projectId, [...stored.entries, ...added], now, notices);
}

const JOURNAL_KEY_PATTERN = /^clowder_project_local_v1:(team|p[a-z2-7]{15})::removals_v1$/;

/** Local ids of every project with a journal stored here (a registry this version cannot read included). */
export function listStoredProjectRemovalIds(): string[] {
  const storage = hasLocalStorage() ? globalThis.localStorage : null;
  const ids: string[] = [];
  if (!storage || typeof storage.key !== 'function' || typeof storage.length !== 'number') return ids;
  for (let index = 0; index < storage.length; index += 1) {
    const match = JOURNAL_KEY_PATTERN.exec(storage.key(index) ?? '');
    if (match && CLOWDER_PROJECT_ID_PATTERN.test(match[1]) && !ids.includes(match[1])) ids.push(match[1]);
  }
  return ids;
}

/**
 * 3.13 п. 10, P4f: a restore (and the run of an older version, 6.4) takes
 * the journal of every project away — the listed ids and every project with
 * a journal stored. True when none is left.
 */
export function clearAllProjectRemovals(projectIds: Iterable<string> = []): boolean {
  const ids = new Set([...projectIds, ...listStoredProjectRemovalIds()]);
  let cleared = true;
  for (const id of ids) {
    if (!isClowderProjectId(id)) continue;
    const key = journalKey(id);
    try {
      localStorageAdapter.remove(key);
    } catch {
      // Checked below.
    }
    if (localStorageAdapter.readString(key) !== null) cleared = false;
  }
  return cleared;
}

// ---------------------------------------------------------------------------
// A removal written by this window
// ---------------------------------------------------------------------------

let removalsInFlight = 0;

/** True while this window writes a removal in a project (the vault, then the journal). */
export const isProjectRemovalInFlight = (): boolean => removalsInFlight > 0;

/**
 * Runs one removal of this window (the vault write and its journal entry):
 * until it finished, a project round of this window reads nothing after the
 * network (`staleData`, retried in 3 s) — it would otherwise see the item
 * gone without its journal entry and take it back from the file.
 */
export async function trackProjectRemoval<T>(task: () => T | Promise<T>): Promise<T> {
  removalsInFlight += 1;
  try {
    return await task();
  } finally {
    removalsInFlight -= 1;
  }
}

const VAULT_STORAGE_KEYS: Record<ProjectCredentialKind, string> = {
  keys: STORAGE_KEY_KEYS,
  identities: STORAGE_KEY_IDENTITIES,
  proxyProfiles: STORAGE_KEY_PROXY_PROFILES,
};

/**
 * 3.13 п. 1: the stored vault of this device no longer has the key,
 * identity or proxy profile `id` (the write of a removal landed). A
 * collection that cannot be read counts as not written.
 */
export function isGoneFromStoredVault(kind: ProjectCredentialKind, id: string): boolean {
  const stored = localStorageAdapter.read<unknown>(VAULT_STORAGE_KEYS[kind]);
  return Array.isArray(stored) && !stored.some((item) => (item as { id?: unknown } | null)?.id === id);
}

// ---------------------------------------------------------------------------
// The round's access (teamSyncRound.ts, the environment's `removals`)
// ---------------------------------------------------------------------------

/** What a project round reads and writes of its removals. */
export interface ProjectRemovalsAccess {
  read(): StoredRemovals;
  /**
   * The entries (and the notices not shown yet — absent: the stored ones
   * stay); false: not written (the round stops, `projectStateWriteFailed`).
   */
  write(entries: readonly RemovalEntry[], notices?: readonly PendingRemovalNotice[]): boolean;
  /**
   * A round that ended (not skipped) reported `shown`: those notices are
   * taken away (best effort: a failed write shows them once more).
   */
  settleNotices(shown: readonly ProjectRemovalNotice[]): void;
  /** The `removed` records of the device cache (`meta_cache_v1`, 4.5): active for ids the file lacks (3.13 п. 6). */
  cachedRemoved(): ClowderMetaRemoved[];
  /** A8 (gate4-1): the `removed` records this device saw cancelled (4.5): never active again here. */
  cancelledRemoved?(): ClowderMetaRemoved[];
  /** True while this window writes a removal: the round reads nothing (`staleData`). */
  busy(): boolean;
  now(): number;
}

/** The access of the project `projectId` (uid `uid`) on this device. */
export function createProjectRemovalsAccess(projectId: ClowderProjectId, uid: ClowderProjectId = projectId): ProjectRemovalsAccess {
  return {
    read: () => readProjectRemovals(projectId),
    write: (entries, notices) => writeProjectRemovals(projectId, entries, Date.now(), notices),
    settleNotices: (shown) => settleProjectRemovalNotices(projectId, shown),
    cachedRemoved: () => readProjectMetaCache(projectId, uid).meta?.removed ?? [],
    cancelledRemoved: () => readProjectMetaCache(projectId, uid).cancelled ?? [],
    busy: isProjectRemovalInFlight,
    now: () => Date.now(),
  };
}

// ---------------------------------------------------------------------------
// The removed ids of a project here (the window 7.2)
// ---------------------------------------------------------------------------

/** A key, identity or proxy profile removed in a project, as this device knows it now. */
export interface KnownProjectRemoval {
  at: number;
  /** The device that removed it (`clowderMeta.removed[].by`); absent: this device's journal. */
  by?: string;
  /** The member's name in the project (the cached metadata), when known. */
  byName?: string;
}

/**
 * The keys, identities and proxy profiles removed in a project (3.13): this
 * device's journal and the cached `removed` records (`meta_cache_v1`, ids
 * the file lacked when last read), by `"<kind>:<id>"`. For the window
 * «Ключ удалён в проекте» (7.2): such an id is never shared again.
 */
export function readKnownProjectRemovals(projectId: ClowderProjectId, uid: ClowderProjectId = projectId): Map<string, KnownProjectRemoval> {
  const out = new Map<string, KnownProjectRemoval>();
  const kinds = new Set<string>(PROJECT_CREDENTIAL_KINDS);
  const meta = readProjectMetaCache(projectId, uid).meta;
  for (const record of meta?.removed ?? []) {
    const key = `${record.kind}:${record.id}`;
    const name = meta?.members?.[record.by]?.name;
    const current = out.get(key);
    if (!current || record.at >= current.at) {
      out.set(key, { at: record.at, ...(record.by ? { by: record.by } : {}), ...(name ? { byName: name } : {}) });
    }
  }
  for (const entry of readProjectRemovals(projectId).entries) {
    if (!kinds.has(entry.kind)) continue;
    const key = `${entry.kind}:${entry.id}`;
    const current = out.get(key);
    if (!current || entry.at >= current.at) out.set(key, { at: entry.at });
  }
  return out;
}

/** The removed ids of a project per kind (`readKnownProjectRemovals`). */
export function readProjectRemovedIds(projectId: ClowderProjectId, uid: ClowderProjectId = projectId): Record<ProjectCredentialKind, string[]> {
  const out: Record<ProjectCredentialKind, string[]> = { keys: [], identities: [], proxyProfiles: [] };
  for (const key of readKnownProjectRemovals(projectId, uid).keys()) {
    const at = key.indexOf(':');
    const kind = key.slice(0, at) as ProjectCredentialKind;
    if (out[kind]) out[kind].push(key.slice(at + 1));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Notices of a round (the main window shows them)
// ---------------------------------------------------------------------------

/** What a round tells about removals (3.13 п. 3, п. 5, п. 8). */
export interface ProjectRemovalNotice {
  /**
   * - `returned`: a teammate changed what you removed (or it came back here
   *   changed) — the edit wins, it is back;
   * - `keptPersonal`: removed in the project, but personal items use it and
   *   its personal copy cannot be made here: it stayed, as a personal item;
   * - `returnedReadOnly`: a removal that never reached the server because the
   *   account's role became view-only, cancelled when taking the server's version.
   */
  what: 'returned' | 'keptPersonal' | 'returnedReadOnly';
  kind: ProjectCredentialKind;
  id: string;
  label: string;
  /** The member who changed it (`returned`), when known. */
  byName?: string;
}

/** The notices `shown` (by key) leave the stored ones of the project; the entries stay as they are. */
export function settleProjectRemovalNotices(projectId: string, shown: readonly ProjectRemovalNotice[]): boolean {
  if (shown.length === 0) return true;
  const stored = readProjectRemovals(projectId);
  if (!stored.writable) return false;
  const keys = new Set(shown.map(removalNoticeKey));
  const left = stored.notices.filter((notice) => !keys.has(removalNoticeKey(notice)));
  if (left.length === stored.notices.length) return true;
  return writeProjectRemovals(projectId, stored.entries, Date.now(), left);
}

/** Dispatched in the window that ran the round: `detail` = `{ projectId, notices }`. */
export const PROJECT_REMOVAL_NOTICES_EVENT = 'clowder-project-removal-notices';

export function dispatchProjectRemovalNotices(projectId: string, notices: readonly ProjectRemovalNotice[] | undefined): void {
  if (!notices || notices.length === 0) return;
  const target = globalThis as typeof globalThis & { dispatchEvent?: (event: Event) => boolean };
  if (typeof target.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
  target.dispatchEvent(new CustomEvent(PROJECT_REMOVAL_NOTICES_EVENT, { detail: { projectId, notices: [...notices] } }));
}

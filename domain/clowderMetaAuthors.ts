/**
 * «Кто что изменил» (fork: Clowder projects, docs/clowder/projects-design.md
 * section 8, 7.6, 7.7; 10.2 A6 — Clowder 1.2): the pure part.
 *
 * The round writes the records when it sends, not the interface: every item
 * of the outgoing payload is compared with the version in the file the
 * upload replaces (the inspected file, or the newer one the manager merged
 * in) —
 * - not in the file, nor in the records (the author records of the device
 *   cache and of the file, the version this device's edits started from)
 *   → «добавил»; known there (a Clowder 1.0.0 upload dropped it, or the
 *   file was deleted from the cloud) — the same version is nothing, another
 *   one «изменил», the addition kept;
 * - other content → «изменил»;
 * - in the file, not in the upload: hosts, scripts and group settings (P2),
 *   keys, identities and proxy profiles only when this upload carries their
 *   removal (R4) → «удалил».
 * So every way of changing an item counts (drag and drop, the AI agent,
 * import, plugins). Items held by a mark «с другого устройства» (3.22) are
 * not recorded until they go: the round sends them as the file has them
 * (or not at all), so they are no change of the upload; what goes all the
 * same (a held key a host of the upload still uses) has gone and is
 * recorded.
 *
 * A record names a device id and a time, never a name: names live in
 * `members`, entered by each member. Nothing here reads the computer name.
 *
 * Both sides changed an item since the version this device's edit started
 * from (the stored base of the round): this upload keeps its version (P3)
 * and its record says whose version it replaced (`replaced`) — the round
 * result names the item (7.7), and that member's next pull tells them. A
 * later edit of this device keeps `replaced` (that member may pull only
 * then); a failed upload after the pull keeps the version the edit started
 * from for its retry (`heldClowderEdits`).
 */

import {
  clowderMetaItemKey,
  mergeClowderMetaChanges,
  type ClowderMetaAuthor,
  type ClowderMetaChange,
  type ClowderMetaItems,
  type ClowderMetaMember,
  type ClowderProjectMeta,
} from './clowderProjects';

/** The items of a payload as the records need them: presence, hash, name, every key. */
export interface ClowderMetaPayloadItems extends ClowderMetaItems {
  /** Every `"<kind>:<id>"` of the payload, sorted. */
  keys(): readonly string[];
  /** The item's name for the list of changes (host label, key label, group path…). */
  label(key: string): string | null;
}

/** Whose version an upload replaced when both sides changed the item (7.7). */
export interface ClowderMetaReplaced {
  /** The member whose version it was (absent: a member on an older version wrote it without a record). */
  by?: string;
  at?: number;
  /** The hash of the replaced version. */
  hash: string;
}

/** An item this upload changed while a teammate changed it too: this version stays (P3, 7.7). */
export interface ClowderEditConflict {
  kind: string;
  id: string;
  label: string;
  /** When this device sent its version. */
  at: number;
  /** The version it replaced: its member and time, when the file names them. */
  theirs: { by?: string; at?: number };
}

/** The kinds a removal of R4 names (keys, identities, proxy profiles). */
const CREDENTIAL_KINDS = new Set(['keys', 'identities', 'proxyProfiles']);

/** Names in `changes` are cut to this length (the list shows one line). */
export const CLOWDER_META_LABEL_LIMIT = 100;

const kindOf = (key: string): string => key.slice(0, Math.max(0, key.indexOf(':')));
const idOf = (key: string): string => key.slice(key.indexOf(':') + 1);

const asSet = (value: ReadonlySet<string> | readonly string[] | null | undefined): ReadonlySet<string> =>
  (value instanceof Set ? value : new Set(value ?? []));

const cutLabel = (label: string | null | undefined, fallback: string): string => {
  const text = (label ?? '').trim() || fallback;
  return [...text].length > CLOWDER_META_LABEL_LIMIT ? `${[...text].slice(0, CLOWDER_META_LABEL_LIMIT - 1).join('')}…` : text;
};

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** When a record was written last (the change, else the addition); -Infinity: no time. */
const recordTime = (record: ClowderMetaAuthor): number => Math.max(
  isFiniteNumber(record.changedAt) ? record.changedAt : -Infinity,
  isFiniteNumber(record.addedAt) ? record.addedAt : -Infinity,
);

/** Who wrote a record last, and when (the change, else the addition). */
export function clowderAuthorLastEdit(record: ClowderMetaAuthor | null | undefined): { by?: string; at?: number } {
  if (!record) return {};
  if (typeof record.changedBy === 'string' && record.changedBy) {
    return { by: record.changedBy, ...(isFiniteNumber(record.changedAt) ? { at: record.changedAt } : {}) };
  }
  if (typeof record.addedBy === 'string' && record.addedBy) {
    return { by: record.addedBy, ...(isFiniteNumber(record.addedAt) ? { at: record.addedAt } : {}) };
  }
  return {};
}

/**
 * A6 (r3, 7.7): the `replaced` of `previous` that an edit of this device
 * carries on — while `previous` is this device's own last edit and names
 * another member (one who can still be told); null otherwise.
 */
function carriedReplaced(previous: ClowderMetaAuthor | undefined, deviceId: string): ClowderMetaReplaced | null {
  if (!previous || clowderAuthorLastEdit(previous).by !== deviceId) return null;
  const replaced = previous.replaced as Partial<ClowderMetaReplaced> | undefined;
  if (!replaced || typeof replaced !== 'object' || typeof replaced.hash !== 'string' || !replaced.hash) return null;
  if (typeof replaced.by !== 'string' || !replaced.by || replaced.by === deviceId) return null;
  return {
    by: replaced.by,
    ...(isFiniteNumber(replaced.at) ? { at: replaced.at } : {}),
    hash: replaced.hash,
  };
}

export interface RecordClowderMetaInput {
  /** The metadata the upload carries (`mergeClowderMeta`, removals added). */
  meta: ClowderProjectMeta;
  /** This device (`netcatty_device_id_v1`). */
  deviceId: string;
  now: number;
  /** The items of the outgoing payload. */
  outgoing: ClowderMetaPayloadItems;
  /**
   * The items of the file version this upload replaces; null: not known
   * here (no file was read before this upload) — then nothing is recorded,
   * rather than every item as new.
   */
  file: ClowderMetaPayloadItems | null;
  /** The author records of that file's own metadata (whose version a conflict replaced). */
  fileAuthors?: Readonly<Record<string, ClowderMetaAuthor>> | null;
  /**
   * Author records known here beyond `meta` (the device cache, that file's
   * own): `meta` keeps a record only while its hash is the content or a file
   * holds the item, so an item the file lacks but this device changed would
   * look new — its addition comes from here. A record older than a removal
   * line of the item in `meta.changes` does not count (the item went, and
   * came back as a new one).
   */
  knownAuthors?: Readonly<Record<string, ClowderMetaAuthor>> | null;
  /**
   * The version this device's edits started from (the round's stored base
   * for the group, before its pull); null: none — no conflict is named.
   */
  editBase?: ClowderMetaItems | null;
  /** Keys of keys, identities and proxy profiles this upload removes in the project (R4). */
  removed?: ReadonlySet<string> | readonly string[] | null;
}

export interface RecordClowderMetaResult {
  meta: ClowderProjectMeta;
  /** The items this upload changed while a teammate changed them too (7.7). */
  conflicts: ClowderEditConflict[];
}

/**
 * Section 8: the metadata of an upload with this device's records — per item
 * it added or changed a record of the content it sends (`hash`), the
 * addition kept from the item's previous record; a line in `changes` per
 * item added, changed or removed (the last 200). The metadata itself when
 * nothing is recorded. Pure.
 */
export function recordClowderMetaChanges(input: RecordClowderMetaInput): RecordClowderMetaResult {
  const { meta, deviceId, now, outgoing, file } = input;
  if (!file || !deviceId) return { meta, conflicts: [] };
  const removed = asSet(input.removed);
  const authors: Record<string, ClowderMetaAuthor> = { ...meta.authors };
  const added: ClowderMetaChange[] = [];
  const conflicts: ClowderEditConflict[] = [];
  let touched = false;

  // The newest removal line of each item: a record older than it is of an item that went.
  const removedAt = new Map<string, number>();
  for (const change of meta.changes) {
    if (change.action !== 'removed') continue;
    const key = clowderMetaItemKey(change.kind, change.id);
    removedAt.set(key, Math.max(removedAt.get(key) ?? -Infinity, change.at));
  }
  const current = (key: string, record: ClowderMetaAuthor | undefined): ClowderMetaAuthor | undefined =>
    (record && !(recordTime(record) < (removedAt.get(key) ?? -Infinity)) ? record : undefined);

  for (const key of outgoing.keys()) {
    const hash = outgoing.hash(key);
    if (!hash) continue;
    const kind = kindOf(key);
    const id = idOf(key);
    const label = cutLabel(outgoing.label(key), id);
    const inFile = file.has(key);
    const known = current(key, input.knownAuthors?.[key]);
    let previous = meta.authors[key] ?? known;
    let fileHash: string | null;
    if (inFile) {
      fileHash = file.hash(key);
    } else {
      // Not in the file, but the records know the item: an upload by Clowder
      // 1.0.0 dropped it (keys no host uses), or the file was deleted from the
      // cloud and goes up again — the same version is no change, another one
      // is a change (the addition kept), never a new item.
      previous = current(key, meta.authors[key]) ?? known;
      if (previous?.hash === hash) continue;
      const baseHash = input.editBase?.has(key) ? input.editBase.hash(key) : null;
      if (!previous && !baseHash) {
        authors[key] = { addedBy: deviceId, addedAt: now, hash };
        added.push({ at: now, by: deviceId, kind, id, label, action: 'added' });
        touched = true;
        continue;
      }
      // The version this device's edits started from, else the record's.
      fileHash = baseHash ?? previous?.hash ?? null;
    }
    if (fileHash === hash) continue;
    const record: ClowderMetaAuthor = {
      ...(typeof previous?.addedBy === 'string' ? { addedBy: previous.addedBy } : {}),
      ...(isFiniteNumber(previous?.addedAt) ? { addedAt: previous.addedAt } : {}),
      changedBy: deviceId,
      changedAt: now,
      hash,
    };
    // 7.7: the file's version is not the one this device's edit started from,
    // and this device changed it too — both sides changed it; this one stays.
    const baseHash = inFile && input.editBase?.has(key) ? input.editBase.hash(key) : null;
    if (baseHash && fileHash && baseHash !== fileHash && baseHash !== hash) {
      const theirsRecord = input.fileAuthors?.[key];
      const theirs = theirsRecord && theirsRecord.hash === fileHash ? clowderAuthorLastEdit(theirsRecord) : {};
      record.replaced = { ...theirs, hash: fileHash } satisfies ClowderMetaReplaced;
      conflicts.push({ kind, id, label, at: now, theirs });
    } else {
      // A6 (r3): this device edits again the version that replaced a
      // member's (the last edit is its own): the record keeps saying whose
      // version it replaced, so that member — offline meanwhile — is still
      // told at their next pull (once: their cache must hold that version).
      const kept = carriedReplaced(previous, deviceId);
      if (kept) record.replaced = kept;
    }
    authors[key] = record;
    added.push({ at: now, by: deviceId, kind, id, label, action: 'changed' });
    touched = true;
  }

  for (const key of file.keys()) {
    if (outgoing.has(key)) continue;
    const kind = kindOf(key);
    if (CREDENTIAL_KINDS.has(kind) && !removed.has(key)) continue; // R4 only
    const id = idOf(key);
    added.push({ at: now, by: deviceId, kind, id, label: cutLabel(file.label(key), id), action: 'removed' });
    delete authors[key];
    touched = true;
  }

  if (!touched) return { meta, conflicts };
  return {
    meta: { ...meta, authors, changes: mergeClowderMetaChanges([meta.changes, added]) },
    conflicts,
  };
}

// ---------------------------------------------------------------------------
// 7.7 across a failed upload (A6, r3): the held edits
// ---------------------------------------------------------------------------

/**
 * An item a pull left this device sending its own version of against a
 * teammate's, while that upload has not gone yet: the version this device's
 * edit started from, and the teammate's version in the file it was held
 * against.
 */
export interface ClowderHeldEdit {
  base: string;
  file: string;
}

/** At most this many held edits are kept (they are the items both sides changed: few). */
export const CLOWDER_HELD_EDITS_LIMIT = 1000;

/**
 * A6 (r3, 7.7): a pull records the file as the base before its upload; if
 * that upload fails, the retry would compare with the teammate's version and
 * name no conflict. The items this device still sends its own version of
 * against a teammate's (the edit base, the file and the outgoing version all
 * differ — what this upload would name) are held: the version the edit
 * started from and the file's. Pure.
 */
export function heldClowderEdits(
  editBase: ClowderMetaItems | null | undefined,
  file: ClowderMetaPayloadItems,
  outgoing: ClowderMetaPayloadItems,
): Record<string, ClowderHeldEdit> {
  const out: Record<string, ClowderHeldEdit> = {};
  if (!editBase) return out;
  let count = 0;
  for (const key of outgoing.keys()) {
    if (count >= CLOWDER_HELD_EDITS_LIMIT) break;
    if (!file.has(key) || !editBase.has(key)) continue;
    const hash = outgoing.hash(key);
    const fileHash = file.hash(key);
    const baseHash = editBase.hash(key);
    if (!hash || !fileHash || !baseHash) continue;
    if (baseHash === fileHash || baseHash === hash || fileHash === hash) continue;
    out[key] = { base: baseHash, file: fileHash };
    count += 1;
  }
  return out;
}

/**
 * The edit base of an upload with the held edits: a held item counts from
 * the version its edit started from while `file` (the version the upload
 * replaces) still holds the teammate's version it was held against — once
 * the file holds another one (this device's upload went, or the teammate
 * sent again) the stored base decides, as for every other item. Null
 * without an edit base (no conflict is named). Pure.
 */
export function withHeldClowderEdits(
  editBase: ClowderMetaItems | null | undefined,
  held: Readonly<Record<string, ClowderHeldEdit>> | null | undefined,
  file: ClowderMetaItems,
): ClowderMetaItems | null {
  if (!editBase) return null;
  if (!held || Object.keys(held).length === 0) return editBase;
  const applies = (key: string): ClowderHeldEdit | null => {
    const entry = Object.prototype.hasOwnProperty.call(held, key) ? held[key] : undefined;
    return entry && file.has(key) && file.hash(key) === entry.file ? entry : null;
  };
  return {
    has: (key) => Boolean(applies(key)) || editBase.has(key),
    hash: (key) => applies(key)?.base ?? editBase.hash(key),
  };
}

// ---------------------------------------------------------------------------
// The other side of 7.7: «Ваша правка … заменена правкой …»
// ---------------------------------------------------------------------------

/** This device's edit that another member's upload replaced (7.7), as a pull tells it. */
export interface ClowderReplacedOwnEdit {
  kind: string;
  id: string;
  label: string;
  /** When this device sent its version (the replaced one). */
  ownAt?: number;
  /** The member whose version replaced it, and when. */
  by?: string;
  at?: number;
  /** The hash of the version that replaced it (the round tells only while this device holds it). */
  hash: string;
}

const sameRecord = (a: ClowderMetaAuthor | undefined, b: ClowderMetaAuthor | undefined): boolean =>
  Boolean(a && b) && JSON.stringify(a) === JSON.stringify(b);

/**
 * The records of `next` (a file read, or an upload's metadata) that say they
 * replaced this device's version, while this device's cache still had that
 * version as the item's last edit (7.7: «в кэше последняя правка его, а
 * пришедшая запись — чужая с другим хешем»). A device that never saw the
 * item (a fresh cache: joined again) is told nothing about old conflicts.
 * Pure.
 */
export function findReplacedOwnEdits(
  previous: ClowderProjectMeta | null | undefined,
  next: ClowderProjectMeta,
  ownDeviceId: string | null | undefined,
  labelOf: (key: string) => string | null,
): ClowderReplacedOwnEdit[] {
  if (!ownDeviceId) return [];
  const out: ClowderReplacedOwnEdit[] = [];
  for (const key of Object.keys(next.authors).sort()) {
    const record = next.authors[key];
    const replaced = record.replaced as Partial<ClowderMetaReplaced> | undefined;
    if (!replaced || typeof replaced !== 'object' || replaced.by !== ownDeviceId) continue;
    const last = clowderAuthorLastEdit(record);
    if (last.by === ownDeviceId) continue;
    const known = previous?.authors[key];
    if (!known || known.hash !== replaced.hash) continue; // not this device's last version here
    if (sameRecord(known, record)) continue; // seen before
    const id = idOf(key);
    out.push({
      kind: kindOf(key),
      id,
      label: cutLabel(labelOf(key), id),
      ...(isFiniteNumber(replaced.at) ? { ownAt: replaced.at } : {}),
      ...(last.by ? { by: last.by } : {}),
      ...(isFiniteNumber(last.at) ? { at: last.at } : {}),
      hash: record.hash,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// What the interface shows (7.6)
// ---------------------------------------------------------------------------

/** A member as the texts name them. */
export interface ClowderMemberView {
  /** The name the member entered ('' : none). */
  name: string;
  /** «Подпись этого устройства», when entered. */
  deviceLabel: string | null;
  /** The last 4 characters of the device id («устройство …a1f3»). */
  deviceTail: string;
  /** This device. */
  self: boolean;
  /**
   * Another member has the same name and this one no device label: the text
   * adds «(устройство …a1f3)» (two devices of one person, section 8).
   */
  showTail: boolean;
}

const normalizedName = (name: unknown): string => (typeof name === 'string' ? name.trim() : '');

export function clowderMemberView(
  members: Readonly<Record<string, ClowderMetaMember>> | null | undefined,
  deviceId: string,
  ownDeviceId?: string | null,
): ClowderMemberView {
  const member = members?.[deviceId];
  const name = normalizedName(member?.name);
  const label = normalizedName(member?.deviceLabel);
  const sameName = Boolean(name) && Object.entries(members ?? {}).some(([other, entry]) =>
    other !== deviceId && normalizedName(entry?.name).toLocaleLowerCase() === name.toLocaleLowerCase());
  return {
    name,
    deviceLabel: label || null,
    deviceTail: deviceId.slice(-4),
    self: Boolean(ownDeviceId) && deviceId === ownDeviceId,
    showTail: !label && (sameName || !name),
  };
}

/** What a card's mark and an editor's line say about an item (7.6). */
export interface ClowderAuthorshipView {
  added: { by: string; at?: number } | null;
  changed: { by: string; at?: number } | null;
  /**
   * The record does not belong to the item's content in the project file
   * (another hash: a member on an older version changed it):
   * «Автор последней правки неизвестен (участник на старой версии)».
   */
  lastEditUnknown: boolean;
}

/** Null: nothing to show (no record). */
export function clowderAuthorshipView(
  record: ClowderMetaAuthor | null | undefined,
  matchesContent: boolean,
): ClowderAuthorshipView | null {
  if (!record) return null;
  const added = typeof record.addedBy === 'string' && record.addedBy
    ? { by: record.addedBy, ...(isFiniteNumber(record.addedAt) ? { at: record.addedAt } : {}) }
    : null;
  const changed = matchesContent && typeof record.changedBy === 'string' && record.changedBy
    ? { by: record.changedBy, ...(isFiniteNumber(record.changedAt) ? { at: record.changedAt } : {}) }
    : null;
  if (!matchesContent) return { added, changed: null, lastEditUnknown: true };
  if (!added && !changed) return null;
  return { added, changed, lastEditUnknown: false };
}

/**
 * «15.10 14:02» — local day, month, hours and minutes, joined by a
 * non-breaking space (a tooltip never splits the date from the time).
 */
export function formatClowderMetaTime(at: number | null | undefined): string {
  if (!isFiniteNumber(at)) return '';
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, '0');
  return `${two(date.getDate())}.${two(date.getMonth() + 1)}\u00a0${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** The key of an item in `authors` (re-exported for the interface). */
export const clowderAuthorKey = clowderMetaItemKey;

/**
 * Marks «пришло с другого устройства» of each project (fork: Clowder
 * projects, docs/clowder/projects-design.md 3.22, 4.2, 7.9, 10.2 A2e).
 *
 * Personal sync carries the whole vault between the devices of one person,
 * project items included. A project round cannot tell a deletion made on
 * another device that is in the project from one made on a device that is
 * not (there the group looks personal), from a restored old copy, from a
 * device that left the project or still runs 1.0.0. So every personal apply
 * (`withPersonalApplyMarks`, projectOtherDevice.ts) compares the slice of
 * each connected project before and after it and writes marks:
 *
 * - `removed` — the item left the slice (deleted or moved out): an absence,
 *   not a deletion (P1). The upload does not remove it from the project
 *   file and the round takes it back from the file; a copy moved out of the
 *   group stays here as this device's private one (P4c).
 * - `changed` / `added` — not sent to the project until the user answers:
 *   the upload carries the file's version (`changed`) or nothing (`added`);
 *   this device keeps what arrived. The rest goes out as usual.
 *
 * A mark keeps the item hash (`projectItemHash`): before the apply for
 * `removed`, after it otherwise. It goes by itself when this device's
 * version equals the file (the other device sent it already), when the user
 * edited the item after the mark (now it is this device's edit), after the
 * answer, and on a restore (P4f, `voidAllProjectAgreementsForRestore`).
 *
 * This module holds the storage (`clowder_project_local_v1:<id>::
 * from_other_device_v1`) and the pure parts: the items of a slice, the marks
 * of one apply, how marks of several applies combine, and what a round does
 * with them (`planOtherDeviceRound`).
 *
 * The stored value also keeps, for the block 7.9 only, the removed items a
 * round already took back (`takenBack`): «удалён прокси «office»» stays next
 * to the question about the changed and new items, and goes with it.
 *
 * Fix (loss-2): `project_writes_v1` remembers for a few minutes what this
 * device's rounds wrote from the file, so a personal merge built before such
 * a pull is undone, not asked about as another device's change.
 */

import {
  CLOWDER_PROJECT_ID_PATTERN,
  clowderProjectLocalStorageKey,
  isClowderProjectId,
} from '../../../domain/clowderProjects';
import { migrateHostsFromLegacyLineTimestamps } from '../../../domain/host';
import type { GroupConfig, Host, Identity, ProxyProfile, Snippet, SSHKey } from '../../../domain/models';
import { sha256Hex } from '../../../domain/sha256';
import {
  mergeProjectDeviceFields,
  PERSONAL_SPACE_ID,
  PROJECT_ITEM_KINDS,
  PROJECT_REFERENCE_FIELDS,
  projectItemHash,
  spaceOfPath,
  type ProjectGroupEntry,
  type ProjectGroupScope,
  type ProjectItemHashScope,
  type ProjectItemKind,
} from '../../../domain/projectSpaces';
import type { SyncPayload } from '../../../domain/sync';
import {
  isPathInTeamScope,
  normalizeTeamGroupPath,
  type TeamItemIdLists,
  type TeamSyncLocalData,
} from '../../../domain/teamSync';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';

// ---------------------------------------------------------------------------
// Model and storage (4.2)
// ---------------------------------------------------------------------------

export type OtherDeviceMarkWhat = 'removed' | 'changed' | 'added';

/**
 * The kinds a mark refers to: the item kinds of 4.2, plus the empty
 * subgroups (`customGroups`) and snippet packages of the project group —
 * fork safety (A2e): they are part of the slice too, and a removed one must
 * not leave the project file either (PSYNC-1). Their id is the path; a path
 * has no content, so it is only ever `removed` or `added`.
 */
export type OtherDeviceMarkKind = ProjectItemKind | 'customGroups' | 'snippetPackages';

export const OTHER_DEVICE_MARK_KINDS: readonly OtherDeviceMarkKind[] = Object.freeze([
  ...PROJECT_ITEM_KINDS, 'customGroups', 'snippetPackages',
]);

const isPathKind = (kind: OtherDeviceMarkKind): kind is 'customGroups' | 'snippetPackages' =>
  kind === 'customGroups' || kind === 'snippetPackages';

/** One mark of `from_other_device_v1` (4.2); unknown fields are kept. */
export interface OtherDeviceMark {
  kind: OtherDeviceMarkKind;
  /** The item id; the path of a group config. */
  id: string;
  what: OtherDeviceMarkWhat;
  /** `projectItemHash`: before the apply for `removed`, after it for the others. */
  hash: string;
  at: number;
  /** The item's name when the mark was written (the texts of 7.9). */
  label?: string;
  /**
   * Fork (clowder server, B4 review 2): the versions rule K merged the held
   * item into (a server project) — the mark stands for them too, so the item
   * stays held until the answer (`withMergedHeldVersions`).
   */
  alsoHashes?: string[];
  [unknown: string]: unknown;
}

export interface StoredOtherDeviceMarks {
  marks: OtherDeviceMark[];
  /**
   * A2e fix (7.9): the `removed` marks a round settled — taken back from the
   * project file, or kept here as a private copy while the file keeps the
   * item. Only for the block 7.9 («удалён прокси «office»»): kept while a
   * changed or new item still waits for the answer, and gone with it
   * (answer, restore, «Не выбрана», cleared by themselves).
   */
  takenBack: OtherDeviceMark[];
  /**
   * False when something is stored that this version cannot read (another
   * `v`): it is never written over, and nothing that needs it goes ahead.
   */
  writable: boolean;
}

const MARK_WHATS: readonly OtherDeviceMarkWhat[] = Object.freeze(['removed', 'changed', 'added']);
const HASH_PATTERN = /^[0-9a-f]{64}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const markKey = (kind: string, id: string): string => `${kind}:${id}`;

/** The item hashes a mark stands for: its own and those of the versions rule K merged it into. */
const markHashes = (mark: OtherDeviceMark): string[] => [
  mark.hash,
  ...(Array.isArray(mark.alsoHashes) ? mark.alsoHashes.filter((hash) => typeof hash === 'string' && HASH_PATTERN.test(hash)) : []),
];

/** True when `hash` is a version the mark stands for (its own, or one rule K merged it into). */
export const markStandsFor = (mark: OtherDeviceMark, hash: string): boolean => markHashes(mark).includes(hash);

/** At most this many merged versions per mark (the latest). */
const MAX_MERGED_VERSIONS = 8;

/**
 * Fork (clowder server, B4 review 2): the marks after rule K merged held
 * items (`keys`, `kind:id`) of a server project: each such mark also stands
 * for the item's version in `items` (the slice the round is about to apply),
 * so the item stays held until the answer — whether that apply lands or not
 * — and «Отправить в проект» then sends the merge (a teammate's edit of
 * another field stays). null: nothing to add.
 */
export function withMergedHeldVersions(
  marks: readonly OtherDeviceMark[],
  items: ReadonlyMap<string, ProjectMarkItem>,
  keys: ReadonlySet<string>,
): OtherDeviceMark[] | null {
  let added = false;
  const next = marks.map((mark) => {
    const key = markKey(mark.kind, mark.id);
    const item = items.get(key);
    if (mark.what === 'removed' || !keys.has(key) || !item) return mark;
    const hashes = markHashes(mark);
    if (hashes.includes(item.hash)) return mark;
    added = true;
    return { ...mark, alsoHashes: [...hashes.slice(1), item.hash].slice(-MAX_MERGED_VERSIONS) };
  });
  return added ? next : null;
}

/** One stored mark, or null when it is not one (dropped). */
function normalizeMark(value: unknown): OtherDeviceMark | null {
  if (!isRecord(value)) return null;
  const { kind, id, what, hash, at } = value;
  if (typeof kind !== 'string' || !(OTHER_DEVICE_MARK_KINDS as readonly string[]).includes(kind)) return null;
  if (typeof id !== 'string' || !id) return null;
  if (typeof what !== 'string' || !(MARK_WHATS as readonly string[]).includes(what)) return null;
  if (typeof hash !== 'string' || !HASH_PATTERN.test(hash)) return null;
  if (typeof at !== 'number' || !Number.isFinite(at)) return null;
  const label = typeof value.label === 'string' ? value.label : undefined;
  return {
    ...value,
    kind: kind as OtherDeviceMarkKind,
    id,
    what: what as OtherDeviceMarkWhat,
    hash,
    at,
    ...(label !== undefined ? { label } : {}),
  };
}

/**
 * A stored `from_other_device_v1` value (`{ v: 1, marks }`): its marks (one
 * per item, the last one wins; anything that is not a mark is dropped), or
 * null when this version cannot read it.
 */
export function normalizeOtherDeviceMarks(value: unknown): OtherDeviceMark[] | null {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.marks)) return null;
  return uniqueMarks(value.marks);
}

/** One mark per item (the last one wins); anything that is not a mark is dropped. */
function uniqueMarks(entries: readonly unknown[]): OtherDeviceMark[] {
  const byItem = new Map<string, OtherDeviceMark>();
  for (const entry of entries) {
    const mark = normalizeMark(entry);
    if (mark) byItem.set(markKey(mark.kind, mark.id), mark);
  }
  return [...byItem.values()];
}

/** The taken-back list of a stored value (A2e fix, 7.9): `removed` entries only. */
const normalizeTakenBack = (value: unknown): OtherDeviceMark[] =>
  (isRecord(value) && Array.isArray(value.takenBack)
    ? uniqueMarks(value.takenBack).filter((mark) => mark.what === 'removed')
    : []);

/** True while a changed or new item waits for the answer (the taken-back list is shown only then). */
const hasHeldMark = (marks: readonly OtherDeviceMark[]): boolean => marks.some((mark) => mark.what !== 'removed');

const hasLocalStorage = (): boolean => typeof globalThis.localStorage !== 'undefined';

const marksStorageKey = (projectId: string): string => clowderProjectLocalStorageKey(projectId, 'from_other_device_v1');

/** The marks of a project: missing → none; unreadable → none, not writable. */
export function readOtherDeviceMarks(projectId: string): StoredOtherDeviceMarks {
  if (!hasLocalStorage() || !isClowderProjectId(projectId)) return { marks: [], takenBack: [], writable: false };
  const raw = localStorageAdapter.readString(marksStorageKey(projectId));
  if (raw === null) return { marks: [], takenBack: [], writable: true };
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const marks = normalizeOtherDeviceMarks(parsed);
  return marks
    ? { marks, takenBack: hasHeldMark(marks) ? normalizeTakenBack(parsed) : [], writable: true }
    : { marks: [], takenBack: [], writable: false };
}

/**
 * Write the marks of a project (none: the key is removed); false: not
 * written. The taken-back list (7.9) stays as stored, plus `takenBack`
 * (removed marks a round settled), while a changed or new mark remains;
 * without one it goes.
 */
export function writeOtherDeviceMarks(
  projectId: string,
  marks: readonly OtherDeviceMark[],
  takenBack: readonly OtherDeviceMark[] = [],
): boolean {
  if (!hasLocalStorage() || !isClowderProjectId(projectId)) return false;
  const key = marksStorageKey(projectId);
  if (marks.length === 0) {
    try {
      localStorageAdapter.remove(key);
    } catch {
      // Checked below.
    }
    return localStorageAdapter.readString(key) === null;
  }
  const stored = hasHeldMark(marks) ? readOtherDeviceMarks(projectId) : null;
  const marked = new Set(marks.map((mark) => markKey(mark.kind, mark.id)));
  const shown = stored?.writable
    ? uniqueMarks([...stored.takenBack, ...takenBack])
      .filter((mark) => mark.what === 'removed' && !marked.has(markKey(mark.kind, mark.id)))
    : [];
  return localStorageAdapter.write(key, {
    v: 1,
    marks: marks.map((mark) => ({ ...mark })),
    ...(shown.length > 0 ? { takenBack: shown.map((mark) => ({ ...mark })) } : {}),
  });
}

const MARKS_KEY_PATTERN = /^clowder_project_local_v1:(team|p[a-z2-7]{15})::from_other_device_v1$/;

/** Local ids of every project with marks stored here (a registry this version cannot read included). */
export function listStoredOtherDeviceMarkProjectIds(): string[] {
  const storage = hasLocalStorage() ? globalThis.localStorage : null;
  const ids: string[] = [];
  if (!storage || typeof storage.key !== 'function' || typeof storage.length !== 'number') return ids;
  for (let index = 0; index < storage.length; index += 1) {
    const match = MARKS_KEY_PATTERN.exec(storage.key(index) ?? '');
    if (match && CLOWDER_PROJECT_ID_PATTERN.test(match[1]) && !ids.includes(match[1])) ids.push(match[1]);
  }
  return ids;
}

/**
 * 3.22 п. 4: a restore (P4f) takes the marks of every project away — the
 * listed ids and every project with marks stored. True when none is left.
 */
export function clearAllOtherDeviceMarks(projectIds: Iterable<string> = []): boolean {
  const ids = new Set([...projectIds, ...listStoredOtherDeviceMarkProjectIds()]);
  let cleared = true;
  for (const id of ids) {
    if (!isClowderProjectId(id)) continue;
    if (!writeOtherDeviceMarks(id, [])) cleared = false;
  }
  return cleared;
}

// ---------------------------------------------------------------------------
// The held items a round let go of (fix F1, clowder server)
// ---------------------------------------------------------------------------

/** How many items' last release are remembered per project (the latest stay). */
const MAX_RELEASED_HELD_ITEMS = 1000;

const releasedStorageKey = (projectId: string): string => clowderProjectLocalStorageKey(projectId, 'held_released_v1');

/**
 * Fix (clowder server, F1): when a round of the project last let go of each
 * held item (`kind:id` → time; `OtherDeviceRoundPlan.released`). A kept
 * rule K version born of a held item before that time no longer waits for
 * the answer 3.22 (serverProjectConflicts.ts). Ids and times only; nothing
 * readable here: none was let go of.
 */
export function readReleasedHeldItems(projectId: string): Map<string, number> {
  const out = new Map<string, number>();
  if (!hasLocalStorage() || !isClowderProjectId(projectId)) return out;
  const value = localStorageAdapter.read<unknown>(releasedStorageKey(projectId));
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.items)) return out;
  for (const [key, at] of Object.entries(value.items)) {
    if (typeof at === 'number' && Number.isFinite(at)) out.set(key, at);
  }
  return out;
}

/** Note that a round let go of these held items (`kind:id`) now; false: not written. */
export function noteReleasedHeldItems(projectId: string, keys: readonly string[], now: number = Date.now()): boolean {
  if (!hasLocalStorage() || !isClowderProjectId(projectId)) return false;
  const items = readReleasedHeldItems(projectId);
  for (const key of keys) {
    items.delete(key);
    items.set(key, now);
  }
  const latest = [...items].slice(-MAX_RELEASED_HELD_ITEMS);
  return localStorageAdapter.write(releasedStorageKey(projectId), { v: 1, items: Object.fromEntries(latest) });
}

// ---------------------------------------------------------------------------
// What this device's rounds wrote lately (fix loss-2, 3.22)
// ---------------------------------------------------------------------------

/**
 * One item a project round of this device changed by its apply (pulled from
 * the file): its hash before and after (null: absent). Kept for a few
 * minutes (`PROJECT_WRITES_TTL_MS`). A personal merge built before that pull
 * and applied after it brings the `from` version back: that is no change of
 * another device, the round undoes it (`planOtherDeviceRound`).
 */
export interface ProjectWrite {
  kind: OtherDeviceMarkKind;
  id: string;
  from: string | null;
  to: string | null;
  at: number;
}

/** How long a round's write is remembered (a personal merge in flight takes seconds). */
export const PROJECT_WRITES_TTL_MS = 5 * 60_000;
const MAX_PROJECT_WRITES = 500;

const writesStorageKey = (projectId: string): string => clowderProjectLocalStorageKey(projectId, 'project_writes_v1');

const hashOrNull = (value: unknown): string | null | undefined =>
  (value === null ? null : typeof value === 'string' && HASH_PATTERN.test(value) ? value : undefined);

function normalizeProjectWrite(value: unknown): ProjectWrite | null {
  if (!isRecord(value)) return null;
  const { kind, id, at } = value;
  const from = hashOrNull(value.from);
  const to = hashOrNull(value.to);
  if (typeof kind !== 'string' || !(OTHER_DEVICE_MARK_KINDS as readonly string[]).includes(kind)) return null;
  if (typeof id !== 'string' || !id || from === undefined || to === undefined || from === to) return null;
  if (typeof at !== 'number' || !Number.isFinite(at)) return null;
  return { kind: kind as OtherDeviceMarkKind, id, from, to, at };
}

/** The fresh writes of a project's rounds here (anything else: none). */
export function readProjectWrites(projectId: string, now: number = Date.now()): ProjectWrite[] {
  if (!hasLocalStorage() || !isClowderProjectId(projectId)) return [];
  const stored = localStorageAdapter.read<unknown>(writesStorageKey(projectId));
  if (!isRecord(stored) || stored.v !== 1 || !Array.isArray(stored.writes)) return [];
  return stored.writes
    .map(normalizeProjectWrite)
    .filter((write): write is ProjectWrite => Boolean(write) && now - (write as ProjectWrite).at < PROJECT_WRITES_TTL_MS);
}

/**
 * Remember what a round's apply changed in the slice (`before` → `after`).
 * A chain of applies keeps the first `from`; an item back where it started
 * is forgotten. False: not written (harmless: the marks then ask as before).
 */
export function noteProjectWrites(
  projectId: string,
  before: ReadonlyMap<string, ProjectMarkItem>,
  after: ReadonlyMap<string, ProjectMarkItem>,
  now: number = Date.now(),
): boolean {
  if (!hasLocalStorage() || !isClowderProjectId(projectId)) return false;
  const writes = new Map(readProjectWrites(projectId, now).map((write) => [markKey(write.kind, write.id), write]));
  let changed = false;
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(key);
    const next = after.get(key);
    const item = (next ?? was) as ProjectMarkItem;
    const from = was?.hash ?? null;
    const to = next?.hash ?? null;
    if (from === to) continue;
    const previous = writes.get(key);
    const first = previous && previous.to === from ? previous.from : from;
    changed = true;
    if (first === to) writes.delete(key);
    else writes.set(key, { kind: item.kind, id: item.id, from: first, to, at: now });
  }
  if (!changed) return true;
  const list = [...writes.values()].sort((a, b) => a.at - b.at).slice(-MAX_PROJECT_WRITES);
  const key = writesStorageKey(projectId);
  if (list.length === 0) {
    try {
      localStorageAdapter.remove(key);
    } catch {
      // Checked below.
    }
    return localStorageAdapter.readString(key) === null;
  }
  return localStorageAdapter.write(key, { v: 1, writes: list });
}

// ---------------------------------------------------------------------------
// The items of a slice
// ---------------------------------------------------------------------------

/** One item of a project slice as the marks see it. */
export interface ProjectMarkItem {
  kind: OtherDeviceMarkKind;
  id: string;
  hash: string;
  label: string;
  /** The item (an object; the path string of a subgroup or package). */
  item: unknown;
}

const textOf = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

const arrayOf = <T>(value: readonly T[] | null | undefined): T[] =>
  (Array.isArray(value) ? value.filter((item) => item !== null && item !== undefined) : []);

function labelOfItem(kind: OtherDeviceMarkKind, item: unknown, id: string): string {
  if (!isRecord(item) || kind === 'groupConfigs' || isPathKind(kind)) return id;
  if (kind === 'hosts') return textOf(item.label) ?? textOf(item.hostname) ?? id;
  if (kind === 'identities') return textOf(item.label) ?? textOf(item.username) ?? id;
  return textOf(item.label) ?? textOf(item.name) ?? id;
}

/** The id of an item of a collection: its id; the normalized path of a group config, a subgroup or a package. */
const itemIdOf = (kind: OtherDeviceMarkKind, item: unknown): string | null => {
  if (isPathKind(kind)) return typeof item === 'string' ? normalizeTeamGroupPath(item) || null : null;
  if (!isRecord(item)) return null;
  if (kind === 'groupConfigs') return normalizeTeamGroupPath(item.path) || null;
  return textOf(item.id);
};

/**
 * Every host, key, identity, proxy profile, snippet and group config of a
 * project slice (or of a project file view), by `kind:id`, with its item
 * hash. Snippets are hashed with the slice's own hosts (3.12). The first
 * item of an id counts.
 */
export function projectMarkItems(
  slice: Partial<SyncPayload> | null | undefined,
  scope: ProjectGroupScope,
): Map<string, ProjectMarkItem> {
  const out = new Map<string, ProjectMarkItem>();
  if (!slice) return out;
  const groupPath = normalizeTeamGroupPath(scope.groupPath);
  const hashScope: ProjectItemHashScope = {
    ...scope,
    hostIds: arrayOf(slice.hosts).filter((host) => isRecord(host) && isPathInTeamScope(host.group, groupPath))
      .map((host) => host.id),
  };
  for (const kind of OTHER_DEVICE_MARK_KINDS) {
    for (const item of arrayOf((slice as Record<string, unknown>)[kind] as unknown[] | undefined)) {
      const id = itemIdOf(kind, item);
      if (!id || out.has(markKey(kind, id))) continue;
      const hash = isPathKind(kind)
        ? sha256Hex(`clowder-path-hash:v1:${kind}:${id}`)
        : (projectItemHash as (kind: ProjectItemKind, item: object, scope?: ProjectItemHashScope) => string)(
          kind, item as object, hashScope,
        );
      out.set(markKey(kind, id), { kind, id, hash, label: labelOfItem(kind, item, id), item });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The marks of one personal apply (3.22 п. 1)
// ---------------------------------------------------------------------------

/** The marks of one apply: what left, what changed and what came into the slice. */
export function diffProjectMarkItems(
  before: ReadonlyMap<string, ProjectMarkItem>,
  after: ReadonlyMap<string, ProjectMarkItem>,
  at: number,
): OtherDeviceMark[] {
  const marks: OtherDeviceMark[] = [];
  for (const [key, item] of before) {
    const next = after.get(key);
    if (!next) {
      marks.push({ kind: item.kind, id: item.id, what: 'removed', hash: item.hash, at, label: item.label });
    } else if (next.hash !== item.hash) {
      marks.push({ kind: next.kind, id: next.id, what: 'changed', hash: next.hash, at, label: next.label });
    }
  }
  for (const [key, item] of after) {
    if (!before.has(key)) marks.push({ kind: item.kind, id: item.id, what: 'added', hash: item.hash, at, label: item.label });
  }
  return marks;
}

/**
 * The marks after another apply (`fresh`) on top of the stored ones. Per
 * item:
 * - removed, then back with the hash it had: nothing happened — no mark;
 *   back with another hash: changed;
 * - added, then removed again: it never was the project's from here — no mark;
 * - added, then changed: still added (with the new hash);
 * - otherwise the newer mark.
 * The order of the stored marks is kept; new items come last.
 */
export function mergeOtherDeviceMarks(
  existing: readonly OtherDeviceMark[],
  fresh: readonly OtherDeviceMark[],
): OtherDeviceMark[] {
  const out = new Map<string, OtherDeviceMark>();
  for (const mark of existing) out.set(markKey(mark.kind, mark.id), mark);
  for (const mark of fresh) {
    const key = markKey(mark.kind, mark.id);
    const previous = out.get(key);
    if (!previous) {
      out.set(key, mark);
    } else if (previous.what === 'removed' && mark.what === 'added') {
      if (previous.hash === mark.hash) out.delete(key);
      else out.set(key, { ...mark, what: 'changed' });
    } else if (previous.what === 'added' && mark.what === 'removed') {
      out.delete(key);
    } else if (previous.what === 'added') {
      out.set(key, { ...mark, what: 'added' });
    } else if (previous.what === 'changed' && mark.what === 'added') {
      out.set(key, { ...mark, what: 'changed' });
    } else {
      out.set(key, mark);
    }
  }
  return [...out.values()];
}

const sameMarks = (a: readonly OtherDeviceMark[], b: readonly OtherDeviceMark[]): boolean =>
  a.length === b.length && a.every((mark, index) => {
    const other = b[index];
    return mark.kind === other.kind && mark.id === other.id && mark.what === other.what
      && mark.hash === other.hash && mark.at === other.at && mark.label === other.label;
  });

/**
 * `marks` without the ones a round settled: only a mark exactly as the
 * round saw it goes (a newer mark of the same item, written by a personal
 * apply since, stays).
 */
export function withoutSettledMarks(
  marks: readonly OtherDeviceMark[],
  settled: readonly OtherDeviceMark[],
): OtherDeviceMark[] {
  const same = (a: OtherDeviceMark, b: OtherDeviceMark) =>
    a.kind === b.kind && a.id === b.id && a.what === b.what && a.hash === b.hash && a.at === b.at;
  return marks.filter((mark) => !settled.some((done) => same(mark, done)));
}

// ---------------------------------------------------------------------------
// The round (3.22 п. 2–4, 7.9)
// ---------------------------------------------------------------------------

/**
 * The user's answer in the block 7.9:
 * - `send` — «Отправить в проект»: the changes and the new items go to the
 *   project as this device's own;
 * - `take` — «Взять версию проекта»: the file's versions replace what
 *   arrived (this device's own device fields stay);
 * - `moveOut` — «Вынести новое в «Личные»»: the new hosts, snippets and
 *   group settings move to the group `<группа>_mine`.
 */
export type OtherDeviceAnswerAction = 'send' | 'take' | 'moveOut';

/**
 * Fix (concurrency-1, 3.22 п. 3): a mark exactly as the block 7.9 showed it.
 * The answer covers only these: a mark written since — a new item, or a
 * newer version of a shown one — stays held and is asked about.
 */
export type OtherDeviceShownMark = Pick<OtherDeviceMark, 'kind' | 'id' | 'what' | 'hash' | 'at'>;

const shownMarkKey = (mark: OtherDeviceShownMark): string =>
  `${mark.kind}:${mark.id}:${mark.what}:${mark.hash}:${mark.at}`;

/** One item of the round's report (7.9). */
export interface OtherDeviceReportItem {
  kind: OtherDeviceMarkKind;
  id: string;
  label: string;
  what: OtherDeviceMarkWhat;
}

/** What a project round reads and writes of its marks (the environment's `otherDeviceMarks`). */
export interface ProjectMarksAccess {
  read(): StoredOtherDeviceMarks;
  /**
   * False: not written (the round stops, `projectStateWriteFailed`).
   * `takenBack`: removed marks the round settled, kept for the block 7.9
   * while a question is open (`writeOtherDeviceMarks`).
   */
  write(marks: readonly OtherDeviceMark[], takenBack?: readonly OtherDeviceMark[]): boolean;
  /** The group scope of the project for `groupPath` (the other projects' groups cut out). */
  scope(groupPath: string): ProjectGroupScope;
  /** Every project here (the target of «Вынести в «Личные»» must be personal). */
  projects(): ProjectGroupEntry[];
  /** Fix (loss-2): what this device's rounds of the project wrote lately (`readProjectWrites`). */
  readWrites?(): ProjectWrite[];
  /** Fix (loss-2): remember what a round's apply changed in the slice (`noteProjectWrites`). */
  noteWrites?(before: ReadonlyMap<string, ProjectMarkItem>, after: ReadonlyMap<string, ProjectMarkItem>): boolean;
  /**
   * Fix (clowder server, F1): note the held items a round lets go of
   * (`noteReleasedHeldItems`), before its marks are written; false: not
   * written (the round stops). Absent: not noted (a bucket project).
   */
  noteReleased?(keys: readonly string[]): boolean;
}

export interface OtherDeviceRoundPlan<T extends TeamSyncLocalData> {
  /** The vault the round goes on with: removed items taken back from the file, the answer applied. */
  data: T;
  /** Hosts and snippets whose copy here moved out of the group (`removed`): private (P4c). */
  privateIds: TeamItemIdLists;
  /** The changed and new items that do not go to the project in this round. */
  held: OtherDeviceMark[];
  /** What came from the other device and what the round did with it (held first). */
  report: OtherDeviceReportItem[];
  /** The marks to store before anything else (cleared by themselves, «Отправить в проект»); null: as stored. */
  storeNow: OtherDeviceMark[] | null;
  /**
   * A2e fix (7.9): removed marks that went by themselves because the copy
   * here is remembered as private (the file keeps the item) — stored with
   * `storeNow` as taken back, for the block while a question is open.
   */
  takenBackNow: OtherDeviceMark[];
  /**
   * The marks the round settles once its apply landed (answered, taken back
   * from the file); null: none. They are dropped from the marks stored THEN
   * (`withoutSettledMarks`), so a personal apply that marked something in
   * the meantime keeps its marks.
   */
  settleAfterApply: OtherDeviceMark[] | null;
  /**
   * Fix (clowder server, F1): the changed and new items (`kind:id`) this
   * round lets go of — answered, edited here since the mark, gone from the
   * slice, or the file's already as marked. A kept rule K version born of
   * one (`ItemFieldConflict.held`) may go to the project from then on: its
   * «Оставить мою» waits for this, not only for the mark.
   */
  released: string[];
  /** The vault as the upload sees it: each held item as the file has it, or without it. */
  hold<D extends TeamSyncLocalData>(data: D): D;
}

export interface OtherDeviceRoundInput<T extends TeamSyncLocalData> {
  /** The stored marks of the project. */
  marks: readonly OtherDeviceMark[];
  /** This device's vault as the round works on it. */
  data: T;
  /** The project slice of a vault, as the round takes it (its rules). */
  slice: (data: TeamSyncLocalData) => Partial<SyncPayload>;
  /**
   * The project file as the round sees it (normalized), or the stored base
   * when the file is gone; null: none.
   */
  file: Partial<SyncPayload> | null;
  /**
   * `file` stands for the project here: what it lacks is not in the project
   * (marks of such items clear). False for another group's file (the round
   * asks or refuses): marks wait.
   */
  fileKnown: boolean;
  /** The group scope of the project (other projects' groups cut out). */
  scope: ProjectGroupScope;
  /** The user's answer for this project, if any. */
  answer?: OtherDeviceAnswerAction | null;
  /**
   * The marks the answer was given for, as the block showed them (fix
   * concurrency-1). Only these are answered; none: nothing is.
   */
  answerMarks?: readonly OtherDeviceShownMark[] | null;
  /** Every project here (the target of «Вынести в «Личные»» must be personal). */
  projects?: readonly ProjectGroupEntry[];
  /**
   * The hosts and snippets the project's agreement record already remembers
   * as this device's private copies (P4c). A `removed` mark of a copy here
   * outside the group that is remembered goes by itself: the record keeps
   * the file's version safe from then on.
   */
  privateIds?: Partial<TeamItemIdLists> | null;
  /**
   * Fix (loss-2): what this device's rounds of the project wrote lately. A
   * `changed` mark back on exactly the version a round replaced by the
   * file's (still the file's), or an `added` one of exactly the item a round
   * removed (still not in the file): a personal merge built before that
   * round brought it back — the round undoes it, nothing is asked.
   */
  projectWrites?: readonly ProjectWrite[] | null;
}

type CollectionName = OtherDeviceMarkKind;

const CREDENTIAL_KINDS: ReadonlySet<OtherDeviceMarkKind> = new Set(['keys', 'identities', 'proxyProfiles']);

const sameItemId = (kind: OtherDeviceMarkKind, item: unknown, id: string): boolean => itemIdOf(kind, item) === id;

/** `items` with the item of `id` replaced by `next` (null: removed); appended when missing. */
function replaceItem<I>(kind: OtherDeviceMarkKind, items: readonly I[] | undefined, id: string, next: I | null, append: boolean): I[] {
  const list = [...(items ?? [])];
  const index = list.findIndex((item) => sameItemId(kind, item, id));
  if (index < 0) return next !== null && append ? [...list, next] : list;
  if (next === null) return list.filter((item) => !sameItemId(kind, item, id));
  list[index] = next;
  return list;
}

/** True when some item of the vault has `kind:id` (also outside the slice). */
const vaultHas = (data: TeamSyncLocalData, kind: OtherDeviceMarkKind, id: string): boolean =>
  arrayOf((data as unknown as Record<CollectionName, unknown[] | undefined>)[kind]).some((item) => sameItemId(kind, item, id));

const vaultItem = (data: TeamSyncLocalData, kind: OtherDeviceMarkKind, id: string): Record<string, unknown> | null => {
  const found = arrayOf((data as unknown as Record<CollectionName, unknown[] | undefined>)[kind])
    .find((item) => sameItemId(kind, item, id));
  return isRecord(found) ? found : null;
};

function withItem<T extends TeamSyncLocalData>(data: T, kind: OtherDeviceMarkKind, id: string, next: unknown, append = false): T {
  const current = (data as unknown as Record<CollectionName, unknown[] | undefined>)[kind];
  return { ...data, [kind]: replaceItem(kind, current, id, next === undefined ? null : next, append) } as T;
}

/** The credential ids the hosts, group configs, identities and proxy profiles of a slice reference. */
function referencedCredentialIds(slice: Partial<SyncPayload>): Set<string> {
  const ids = new Set<string>();
  const read = (item: Record<string, unknown>, field: string) => {
    const dot = field.indexOf('.');
    const value = dot < 0 ? item[field] : (isRecord(item[field.slice(0, dot)])
      ? (item[field.slice(0, dot)] as Record<string, unknown>)[field.slice(dot + 1)]
      : undefined);
    if (typeof value === 'string' && value) ids.add(value);
  };
  for (const source of ['hosts', 'groupConfigs', 'identities', 'proxyProfiles'] as const) {
    for (const item of arrayOf((slice as Record<string, unknown>)[source] as unknown[] | undefined)) {
      if (!isRecord(item)) continue;
      for (const { field, target } of PROJECT_REFERENCE_FIELDS[source]) {
        if (target !== 'snippets') read(item, field);
      }
    }
  }
  return ids;
}

/** `<группа>_mine` (3.22 п. 3), or `_mine2`… when that path is another project's. */
function personalTargetGroup(groupPath: string, projects: readonly ProjectGroupEntry[]): string {
  for (let index = 1; index < 100; index += 1) {
    const candidate = `${groupPath}_mine${index === 1 ? '' : index}`;
    if (spaceOfPath(candidate, projects) === PERSONAL_SPACE_ID) return candidate;
  }
  return `${groupPath}_mine`;
}

const movedPath = (path: unknown, from: string, to: string): string => {
  const normalized = normalizeTeamGroupPath(path);
  return normalized === from ? to : `${to}${normalized.slice(from.length)}`;
};

/**
 * What one round of a project does with its marks (3.22 п. 2–4), pure.
 * Returns null when there are no marks (the round is exactly as without
 * this rule).
 *
 * 1. Marks that went by themselves: `removed` — the item is in the slice
 *    again, the file does not have it, or its copy here outside the group
 *    is remembered as private by the agreement record (P4c, `privateIds`,
 *    written by the round that first saw the mark); `changed` / `added` — the item
 *    left the slice, this device's version is not the marked one any more
 *    (an edit after the mark), or it equals the file's. A `changed` /
 *    `added` mark that only brings back what a round of this device just
 *    replaced or removed by the file's version (`projectWrites`, fix
 *    loss-2) is undone in step 3 and settles after the apply.
 * 2. The answer, for the marks the block showed (`answerMarks`): «Отправить
 *    в проект» clears those changed and new items; «Взять версию проекта»
 *    takes the file's version of each changed one; «Вынести новое в
 *    «Личные»» moves the new hosts, snippets and group settings the file
 *    does not have to `<группа>_mine`. A mark not shown stays held.
 * 3. `removed`: the item comes back from the file into the vault (when no
 *    item of that id is here at all); a host or snippet whose copy here
 *    lives outside the group stays there and becomes private (P4c); a group
 *    config left here without settings takes the file's settings back.
 * 4. `hold`: the upload carries each held item as the file has it, or
 *    nothing; a held key, identity or proxy profile is left out only while
 *    nothing that goes out uses it.
 */
export function planOtherDeviceRound<T extends TeamSyncLocalData>(
  input: OtherDeviceRoundInput<T>,
): OtherDeviceRoundPlan<T> | null {
  if (input.marks.length === 0) return null;
  const groupPath = normalizeTeamGroupPath(input.scope.groupPath);
  const sliceItems = projectMarkItems(input.slice(input.data), input.scope);
  const fileItems = projectMarkItems(input.file, input.scope);
  const fileItemOf = (mark: OtherDeviceMark) => fileItems.get(markKey(mark.kind, mark.id)) ?? null;

  // 1. Marks that went by themselves.
  const rememberedPrivate = (mark: OtherDeviceMark): boolean =>
    (mark.kind === 'hosts' || mark.kind === 'snippets')
    && Boolean(input.privateIds?.[mark.kind]?.includes(mark.id))
    && vaultHas(input.data, mark.kind, mark.id);
  const kept: OtherDeviceMark[] = [];
  const keptPrivate: OtherDeviceMark[] = [];
  // Fix (loss-2): marks that only undo what a round of this device just wrote.
  const writes = new Map((input.projectWrites ?? []).map((write) => [markKey(write.kind, write.id), write]));
  const undone = new Set<string>();
  // Fix (clowder server, F1): the changed and new items this round lets go of.
  const released = new Set<string>();
  for (const mark of input.marks) {
    const local = sliceItems.get(markKey(mark.kind, mark.id));
    const file = fileItemOf(mark);
    if (mark.what === 'removed') {
      if (local) continue;
      if (input.fileKnown && !file) continue;
      // A2e: the copy moved out here is remembered as private (P4c) — settled
      // (the file keeps the item: shown in 7.9 as taken back).
      if (rememberedPrivate(mark)) {
        keptPrivate.push(mark);
        continue;
      }
    } else {
      if (!local || !markHashes(mark).includes(local.hash)) {
        released.add(markKey(mark.kind, mark.id));
        continue;
      }
      // Fix (clowder server, F1): only the version the mark was written for
      // equals the file by itself. A version rule K merged it into
      // (`alsoHashes`) may take the file's value of every field it differs
      // in — the other device's value then waits in a kept rule K version,
      // and the mark holds it until the answer.
      const asMarked = local.hash === mark.hash;
      if (file && file.hash === local.hash && asMarked) {
        released.add(markKey(mark.kind, mark.id));
        continue;
      }
      const write = writes.get(markKey(mark.kind, mark.id));
      if (input.fileKnown && asMarked && write && write.from === mark.hash && write.to === (file?.hash ?? null)
        && (mark.what === 'added' ? !file : Boolean(file) && !isPathKind(mark.kind))) {
        undone.add(markKey(mark.kind, mark.id));
      }
    }
    kept.push(mark);
  }

  // 2. The answer.
  let data = input.data;
  const answered = new Set<string>();
  const answer = input.answer ?? null;
  // Fix (concurrency-1): the answer covers the marks the user saw, nothing written since.
  const shown = new Set((answer ? input.answerMarks ?? [] : []).map(shownMarkKey));
  const isShown = (mark: OtherDeviceMark): boolean => shown.has(shownMarkKey(mark));
  const pending = kept.filter((mark) => mark.what !== 'removed' && isShown(mark) && !undone.has(markKey(mark.kind, mark.id)));
  const hashScope: ProjectItemHashScope = {
    ...input.scope,
    hostIds: [...sliceItems.values()].filter((item) => item.kind === 'hosts').map((item) => item.id),
  };
  const fileVersion = (mark: OtherDeviceMark, file: ProjectMarkItem): object =>
    (mergeProjectDeviceFields as (kind: ProjectItemKind, incoming: object, local: object | null, scope?: ProjectItemHashScope) => object)(
      mark.kind as ProjectItemKind, file.item as object, vaultItem(data, mark.kind, mark.id), hashScope,
    );
  if (answer === 'take') {
    for (const mark of pending) {
      const file = fileItemOf(mark);
      if (!file || isPathKind(mark.kind)) continue;
      data = withItem(data, mark.kind, mark.id, fileVersion(mark, file), true);
      answered.add(markKey(mark.kind, mark.id));
    }
  } else if (answer === 'moveOut' && groupPath) {
    const target = personalTargetGroup(groupPath, input.projects ?? []);
    const movedGroups = new Set<string>();
    for (const mark of pending) {
      if (mark.what !== 'added' || fileItemOf(mark) || CREDENTIAL_KINDS.has(mark.kind)) continue;
      if (isPathKind(mark.kind)) {
        if (!vaultHas(data, mark.kind, mark.id) || !isPathInTeamScope(mark.id, groupPath)) continue;
        const moved = movedPath(mark.id, groupPath, target);
        data = withItem(data, mark.kind, mark.id, vaultHas(data, mark.kind, moved) ? null : moved);
        if (mark.kind === 'customGroups') movedGroups.add(moved);
        answered.add(markKey(mark.kind, mark.id));
        continue;
      }
      const item = vaultItem(data, mark.kind, mark.id);
      if (!item) continue;
      if (mark.kind === 'hosts' && isPathInTeamScope(item.group, groupPath)) {
        const group = movedPath(item.group, groupPath, target);
        data = withItem(data, 'hosts', mark.id, { ...(item as unknown as Host), group });
        movedGroups.add(group);
      } else if (mark.kind === 'snippets' && isPathInTeamScope(item.package, groupPath)) {
        const pkg = movedPath(item.package, groupPath, target);
        data = withItem(data, 'snippets', mark.id, { ...(item as unknown as Snippet), package: pkg });
        data = { ...data, snippetPackages: [...new Set([...(data.snippetPackages ?? []), pkg])] };
      } else if (mark.kind === 'groupConfigs') {
        const path = movedPath(item.path, groupPath, target);
        if (vaultHas(data, 'groupConfigs', path)) continue;
        data = withItem(data, 'groupConfigs', mark.id, { ...(item as unknown as GroupConfig), path });
        movedGroups.add(path);
      } else {
        continue;
      }
      answered.add(markKey(mark.kind, mark.id));
    }
    if (movedGroups.size > 0) {
      const groups = [...(data.customGroups ?? [])];
      for (const path of [target, ...movedGroups]) {
        if (!groups.some((group) => normalizeTeamGroupPath(group) === path)) groups.push(path);
      }
      data = { ...data, customGroups: groups };
    }
  }

  // 3. Removed: back from the file, or private when the copy here moved out.
  const privateIds: TeamItemIdLists = { hosts: [], snippets: [] };
  const restored = new Set<string>();
  // Fix (loss-2): what a stale personal merge undid of this device's last
  // pull: the file's version again (this device's fields stay), or gone again.
  for (const mark of kept) {
    const key = markKey(mark.kind, mark.id);
    if (!undone.has(key)) continue;
    const file = fileItemOf(mark);
    data = withItem(data, mark.kind, mark.id, mark.what === 'changed' && file ? fileVersion(mark, file) : null);
    restored.add(key);
  }
  for (const mark of kept) {
    if (mark.what !== 'removed') continue;
    if (mark.kind === 'groupConfigs' && vaultHas(data, mark.kind, mark.id)) {
      // Fix (loss-0, 3.22 п. 2): a config at this path is here without its
      // settings (an order-only one is not in the slice). Its id is its
      // path, so it never moved out: the settings come back from the file,
      // the local path and order stay — never a deletion for the members.
      const file = fileItemOf(mark);
      const local = vaultItem(data, mark.kind, mark.id);
      if (!file || !local) continue;
      const next = mergeProjectDeviceFields('groupConfigs', file.item as GroupConfig, local as unknown as GroupConfig);
      data = withItem(data, mark.kind, mark.id, { ...next, path: (local as unknown as GroupConfig).path });
      restored.add(markKey(mark.kind, mark.id));
      continue;
    }
    if (vaultHas(data, mark.kind, mark.id)) {
      if (mark.kind === 'hosts') privateIds.hosts.push(mark.id);
      else if (mark.kind === 'snippets') privateIds.snippets.push(mark.id);
      continue;
    }
    const file = fileItemOf(mark);
    if (!file) continue;
    data = withItem(data, mark.kind, mark.id, file.item, true);
    restored.add(markKey(mark.kind, mark.id));
  }

  // 4. What stays held, and the marks to store.
  const nowMarks = answer === 'send'
    ? kept.filter((mark) => mark.what === 'removed' || !isShown(mark) || undone.has(markKey(mark.kind, mark.id)))
    : kept;
  const held = nowMarks.filter((mark) => mark.what !== 'removed' && !answered.has(markKey(mark.kind, mark.id))
    && !undone.has(markKey(mark.kind, mark.id)));
  const settled = nowMarks.filter((mark) => answered.has(markKey(mark.kind, mark.id))
    || restored.has(markKey(mark.kind, mark.id)));
  // Fix (clowder server, F1): the answered items are let go of too.
  for (const mark of kept) {
    if (mark.what !== 'removed' && !nowMarks.includes(mark)) released.add(markKey(mark.kind, mark.id));
  }
  for (const key of answered) released.add(key);
  const report: OtherDeviceReportItem[] = [
    ...held.map((mark) => ({
      kind: mark.kind, id: mark.id, what: mark.what,
      label: sliceItems.get(markKey(mark.kind, mark.id))?.label ?? mark.label ?? mark.id,
    })),
    ...nowMarks.filter((mark) => mark.what === 'removed').map((mark) => ({
      kind: mark.kind, id: mark.id, what: mark.what,
      label: mark.label ?? fileItemOf(mark)?.label ?? mark.id,
    })),
  ];

  const hold = <D extends TeamSyncLocalData>(vault: D): D => {
    if (held.length === 0) return vault;
    let out = vault;
    const credentials: OtherDeviceMark[] = [];
    for (const mark of held) {
      const file = fileItemOf(mark);
      if (CREDENTIAL_KINDS.has(mark.kind) && !(mark.what === 'changed' && file)) {
        credentials.push(mark);
        continue;
      }
      out = withItem(out, mark.kind, mark.id, file ? file.item : null);
    }
    if (credentials.length > 0) {
      const used = referencedCredentialIds(input.slice(out));
      for (const mark of credentials) {
        if (!used.has(mark.id)) out = withItem(out, mark.kind, mark.id, null);
      }
    }
    return out;
  };

  return {
    data,
    privateIds,
    held,
    report,
    storeNow: sameMarks(nowMarks, input.marks) ? null : nowMarks,
    takenBackNow: keptPrivate,
    settleAfterApply: settled.length > 0 ? settled : null,
    released: [...released],
    hold,
  };
}

// ---------------------------------------------------------------------------
// The vault after a personal apply
// ---------------------------------------------------------------------------

type VaultCollections = Pick<TeamSyncLocalData,
  'hosts' | 'keys' | 'identities' | 'proxyProfiles' | 'snippets' | 'customGroups' | 'snippetPackages' | 'groupConfigs'>;

/**
 * The vault a personal apply leaves (`applySyncPayload` → the vault import):
 * every collection the payload carries replaces this device's (secrets this
 * device cannot read already stripped by the caller); a collection it lacks
 * stays as it is. Hosts get what `applySyncPayload` does to them too: the
 * legacy global «line timestamps» of an old payload becomes each host's
 * choice (`migrateHostsFromLegacyLineTimestamps`), so it is marked like any
 * other change that came with the payload.
 */
export function vaultAfterPersonalApply(before: TeamSyncLocalData, payload: Partial<SyncPayload>): TeamSyncLocalData {
  const take = <K extends keyof VaultCollections>(name: K): VaultCollections[K] =>
    (Array.isArray(payload[name as keyof SyncPayload]) ? payload[name as keyof SyncPayload] : before[name]) as VaultCollections[K];
  const legacyLineTimestamps = payload.settings?.terminalSettings?.showLineTimestamps === true;
  return {
    ...before,
    hosts: Array.isArray(payload.hosts)
      ? migrateHostsFromLegacyLineTimestamps(payload.hosts, legacyLineTimestamps)
      : before.hosts,
    keys: take('keys') as SSHKey[],
    identities: take('identities') as Identity[],
    proxyProfiles: take('proxyProfiles') as ProxyProfile[],
    snippets: take('snippets') as Snippet[],
    customGroups: take('customGroups') as string[],
    snippetPackages: take('snippetPackages') as string[],
    groupConfigs: take('groupConfigs') as GroupConfig[],
  };
}

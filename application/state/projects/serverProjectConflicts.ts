/**
 * Fork (clowder server, B4): what a server project keeps for the person on
 * this device (server-design.md 6.1, 6.2, 11 С4).
 *
 * - Conflicts of rule K (`server_conflicts_v1`): an item whose field was
 *   changed here and on the server differently stays at the server's
 *   version; this device's version waits here until «Оставить мою / Взять
 *   версию сервера». It holds item data (secrets too), so it is stored
 *   encrypted like the vault's secret fields.
 * - The problem of the last pull (`server_problem_v1`): a change that did
 *   not open (the cursor stays before it). Ids and numbers only.
 *
 * Device-local, never part of the personal file or of the project.
 *
 * B4 review (DL-5): a write is awaited and fails loudly
 * (`ProjectStateWriteError`): the round stores the kept versions before it
 * applies anything, so a failed write loses no version of this device.
 */

import { clowderProjectLocalStorageKey } from '../../../domain/clowderProjects';
import { sameServerItemData } from '../../../domain/clowderServer/projectItems';
import type { ItemFieldConflict } from '../../../domain/clowderServer/ruleK';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';
import { netcattyBridge } from '../../../infrastructure/services/netcattyBridge';
import { readTeamSyncRestoreEpoch } from '../../../infrastructure/services/teamSyncConfig';
import { ProjectStateWriteError } from './teamSliceRules';

export interface ServerProjectConflict extends ItemFieldConflict {
  /** When this device met it. */
  at: number;
  /**
   * Fix (clowder server, F1): the restore epoch when a held one was kept — a
   * restore voids every mark 3.22 (P4f), so its answer is no longer waited for.
   */
  heldEpoch?: number;
  /** RD-6: a teammate removed the item in the project while this device kept a rule K version. */
  removedInProject?: boolean;
}

export interface ServerProjectProblem {
  itemId: string;
  revision: number;
  seq: number;
  reason: string;
  at: number;
}

const hasLocalStorage = (): boolean => typeof globalThis.localStorage !== 'undefined';

const conflictsKey = (projectId: string): string => clowderProjectLocalStorageKey(projectId, 'server_conflicts_v1');
const problemKey = (projectId: string): string => clowderProjectLocalStorageKey(projectId, 'server_problem_v1');

/**
 * One card per item — and, B5 review (M2/M3 recheck), another one per item
 * for a version that came from another device of yours (held): this
 * device's own edit and the other device's value never share a card.
 */
const slotOf = (conflict: Pick<ItemFieldConflict, 'collection' | 'key' | 'held'>): string =>
  `${conflict.collection}:${conflict.key}${conflict.held ? ':held' : ''}`;

const isConflict = (value: unknown): value is ServerProjectConflict => {
  const v = value as Partial<ServerProjectConflict> | null;
  return Boolean(v) && typeof v?.collection === 'string' && typeof v?.key === 'string' && Array.isArray(v?.fields)
    && typeof v?.at === 'number';
};

/** The kept versions as stored; `unreadable`: there is a value this device cannot read (never written over). */
async function readConflictsState(projectId: string): Promise<{ items: ServerProjectConflict[]; unreadable: boolean }> {
  if (!hasLocalStorage()) return { items: [], unreadable: false };
  const stored = localStorageAdapter.readString(conflictsKey(projectId));
  if (!stored) return { items: [], unreadable: false };
  const text = stored.startsWith('enc:v1:') ? await netcattyBridge.get()?.credentialsDecrypt?.(stored) : stored;
  if (!text || text.startsWith('enc:v1:')) return { items: [], unreadable: true };
  try {
    const value = JSON.parse(text) as { v?: unknown; items?: unknown };
    return value?.v === 1 && Array.isArray(value.items)
      ? { items: value.items.filter(isConflict), unreadable: false }
      : { items: [], unreadable: true };
  } catch {
    return { items: [], unreadable: true };
  }
}

/** This device's kept versions, oldest first. */
export async function readServerProjectConflicts(projectId: string): Promise<ServerProjectConflict[]> {
  return (await readConflictsState(projectId)).items;
}

async function writeConflicts(projectId: string, items: ServerProjectConflict[]): Promise<void> {
  try {
    if (items.length === 0) {
      localStorageAdapter.remove(conflictsKey(projectId));
      return;
    }
    const text = JSON.stringify({ v: 1, items });
    const sealed = (await netcattyBridge.get()?.credentialsEncrypt?.(text)) ?? text;
    if (localStorageAdapter.writeString(conflictsKey(projectId), sealed)) return;
  } catch {
    // Below: one answer for every way a write fails.
  }
  throw new ProjectStateWriteError('server conflicts');
}

/** One write after another per project (each reads what the previous one wrote); each fails on its own. */
const queues = new Map<string, Promise<void>>();

function queued(projectId: string, task: () => Promise<void>): Promise<void> {
  const run = (queues.get(projectId) ?? Promise.resolve()).then(task);
  queues.set(projectId, run.catch(() => undefined));
  return run;
}

/** Read, change and write the kept versions (never over a value this device cannot read). */
function updateConflicts(
  projectId: string,
  change: (items: ServerProjectConflict[]) => ServerProjectConflict[] | null,
): Promise<void> {
  if (!hasLocalStorage()) return Promise.resolve();
  return queued(projectId, async () => {
    const stored = await readConflictsState(projectId);
    if (stored.unreadable) throw new ProjectStateWriteError('server conflicts');
    const next = change(stored.items);
    if (next) await writeConflicts(projectId, next);
  });
}

/**
 * Keep this device's versions (a newer conflict of the same item replaces
 * the older one). Rejects with `ProjectStateWriteError` when they could not
 * be stored.
 */
export function addServerProjectConflicts(
  projectId: string,
  conflicts: readonly ItemFieldConflict[],
  now: number = Date.now(),
  { replacing }: { replacing?: Pick<ItemFieldConflict, 'collection' | 'key' | 'held'> } = {},
): Promise<void> {
  if (conflicts.length === 0) return Promise.resolve();
  return updateConflicts(projectId, (items) => {
    const bySlot = new Map(items.map((item) => [slotOf(item), item]));
    // B5 review (M3 recheck): the card asked again in place of the one answered — never merged with it.
    if (replacing) bySlot.delete(slotOf(replacing));
    for (const conflict of conflicts) {
      const { heldEpoch, ...plain } = conflict as ItemFieldConflict & { heldEpoch?: number };
      const epoch = typeof heldEpoch === 'number' ? heldEpoch : readTeamSyncRestoreEpoch();
      const next: ServerProjectConflict = { ...plain, at: now, ...(conflict.held ? { heldEpoch: epoch } : {}) };
      const before = bySlot.get(slotOf(conflict));
      bySlot.set(slotOf(conflict), before ? withEarlierKept(before, next) : next);
    }
    return [...bySlot.values()];
  });
}

/**
 * B5 review (M3): a newer card of a held item does not replace the older one
 * — its fields the newer one lacks stay as the older one had them: the other
 * device's value (`local`) and the server's version it clashed with
 * (`remote`, so a newer server value there is still asked about, DL-4).
 * Nothing of either is lost; the newer hold starts the wait anew. Two own
 * cards: the newer replaces the older (an edit here since supersedes it).
 */
const fieldValue = (item: unknown, field: string): unknown =>
  (item && typeof item === 'object' ? (item as Record<string, unknown>)[field] : undefined);

function withEarlierKept(before: ServerProjectConflict, next: ServerProjectConflict): ServerProjectConflict {
  if (Boolean(before.held) !== Boolean(next.held)) return next;
  // RD-2: an own older field stays unless this device edited it since — the item here (the newer
  // card's `local`) holds neither the kept value nor the server's version it clashed with.
  const only = before.fields.filter((field) => !next.fields.includes(field)).filter((field) => {
    if (before.held) return true;
    const now = fieldValue(next.local, field);
    return sameServerItemData(now, fieldValue(before.local, field)) || sameServerItemData(now, fieldValue(before.remote, field));
  });
  const fieldsFrom = (side: 'local' | 'remote'): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...((next[side] ?? {}) as Record<string, unknown>) };
    const earlier = (before[side] ?? {}) as Record<string, unknown>;
    for (const field of only) {
      if (field in earlier) out[field] = earlier[field];
      else delete out[field];
    }
    return out;
  };
  return { ...next, fields: [...next.fields, ...only], local: fieldsFrom('local'), remote: fieldsFrom('remote') };
}

/**
 * Fix (clowder server, F1): «Оставить мою» of this kept version waits for
 * the answer 3.22 — its version came from another device of yours and no
 * round let go of the item since it was kept (`releasedAt`: when a round
 * last did, `readReleasedHeldItems`), nor did a restore void the marks.
 */
export function waitsForOtherDeviceAnswer(
  conflict: Pick<ServerProjectConflict, 'held' | 'heldEpoch'> & { at?: number },
  releasedAt: number | undefined,
): boolean {
  if (conflict.held !== true || conflict.heldEpoch !== readTeamSyncRestoreEpoch()) return false;
  return releasedAt === undefined || releasedAt < (conflict.at ?? 0);
}

/** The person answered about this card (or it is gone here): its kept version goes (`held`: which card of the item). */
export function removeServerProjectConflict(projectId: string, conflict: Pick<ItemFieldConflict, 'collection' | 'key' | 'held'>): Promise<void> {
  return updateConflicts(projectId, (items) => items.filter((item) => slotOf(item) !== slotOf(conflict)));
}

/** Only the kept versions `keep` says yes to stay (the items gone from the project here go, B4 review LEAK-2; RD-6 marks teammate-removed ones). */
export function pruneServerProjectConflicts(
  projectId: string,
  keep: (conflict: ServerProjectConflict) => boolean | 'keep' | 'markRemoved' | 'drop',
): Promise<void> {
  return updateConflicts(projectId, (items) => {
    let changed = false;
    const next: ServerProjectConflict[] = [];
    for (const item of items) {
      const verdict = keep(item);
      if (verdict === false || verdict === 'drop') {
        changed = true;
        continue;
      }
      if (verdict === 'markRemoved') {
        if (!item.removedInProject) changed = true;
        next.push(item.removedInProject ? item : { ...item, removedInProject: true });
        continue;
      }
      if (item.removedInProject) {
        changed = true;
        const { removedInProject: _removed, ...rest } = item;
        next.push(rest);
      } else {
        next.push(item);
      }
    }
    return changed ? next : null;
  });
}

/** The problem of the last pull (null: it was whole). */
export function noteServerProjectProblem(
  projectId: string,
  problem: Omit<ServerProjectProblem, 'at'> | null,
  now: number = Date.now(),
): void {
  if (!hasLocalStorage()) return;
  try {
    if (!problem) {
      localStorageAdapter.remove(problemKey(projectId));
      return;
    }
    const current = readServerProjectProblem(projectId);
    if (current && current.itemId === problem.itemId && current.revision === problem.revision && current.reason === problem.reason) return;
    localStorageAdapter.write(problemKey(projectId), { v: 1, ...problem, at: now });
  } catch (error) {
    console.warn('[Clowder server] Could not store the problem of a pull:', error);
  }
}

export function readServerProjectProblem(projectId: string): ServerProjectProblem | null {
  if (!hasLocalStorage()) return null;
  const value = localStorageAdapter.read<Partial<ServerProjectProblem> & { v?: unknown }>(problemKey(projectId));
  if (!value || value.v !== 1 || typeof value.itemId !== 'string' || typeof value.reason !== 'string') return null;
  return {
    itemId: value.itemId,
    revision: Number(value.revision) || 0,
    seq: Number(value.seq) || 0,
    reason: value.reason,
    at: Number(value.at) || 0,
  };
}

/**
 * Fork (clowder server, B4): rule K — an item changed here and on the
 * server since the version both started from (docs/clowder/server-design.md
 * 6.2). Pure.
 *
 * A field is a top-level field of the item (an array is one field):
 * - changed only here or only there: that side's value;
 * - changed on both sides to the same value: that value;
 * - changed on both sides differently: a conflict on that field.
 *
 * With a conflict nothing is guessed: the clashing fields stand at the
 * server's value for now — every other field is merged as above, so no edit
 * of another field is lost (B4 review DL-2) — and this device's version is
 * kept (the caller stores it) until the person answers «оставить мою / взять
 * версию сервера».
 */

const canonical = (value: unknown): string => JSON.stringify(value, (_key, v) => {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    return Object.keys(v).sort().reduce<Record<string, unknown>>((acc, k) => {
      acc[k] = (v as Record<string, unknown>)[k];
      return acc;
    }, {});
  }
  return v;
});

const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

export type ItemFieldMerge<T> =
  | { status: 'merged'; item: T }
  /** `item`: merged, the clashing `fields` at the server's value. */
  | { status: 'conflict'; fields: string[]; item: T };

/** Rule K for one item: `base` both sides started from, `local` here, `remote` on the server. */
export function mergeItemFields<T extends object>(base: T, local: T, remote: T): ItemFieldMerge<T> {
  const b = base as Record<string, unknown>;
  const l = local as Record<string, unknown>;
  const r = remote as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const conflicts: string[] = [];
  for (const field of [...new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(r)])].sort()) {
    const lv = l[field];
    const rv = r[field];
    const bv = b[field];
    let value: unknown;
    if (same(lv, rv)) value = lv;
    else if (same(lv, bv)) value = rv;
    else if (same(rv, bv)) value = lv;
    else {
      conflicts.push(field);
      value = rv;
    }
    if (value !== undefined) out[field] = value;
  }
  if (conflicts.length > 0) return { status: 'conflict', fields: conflicts, item: out as T };
  return { status: 'merged', item: out as T };
}

/** True when both sides changed the item since the base, differently (rule K applies). */
export function changedOnBothSides(base: unknown, local: unknown, remote: unknown): boolean {
  return !same(local, base) && !same(remote, base) && !same(local, remote);
}

export interface ItemFieldConflict {
  collection: string;
  key: string;
  base: unknown;
  local: unknown;
  remote: unknown;
  fields: string[];
  /**
   * Fix (clowder server, F1): this device's version came from another device
   * of yours — a mark 3.22 held the item when rule K met it. «Оставить мою»
   * waits for the answer 3.22 (`waitsForOtherDeviceAnswer`).
   */
  held?: boolean;
}

/**
 * The pull hook of a server project (TeamItemMerge, teamSync.ts): rule K;
 * a conflict is told to `onConflict` (kept until answered) and the clashing
 * fields stand at the file's value meanwhile, the other fields merged.
 * `info.held`: a mark 3.22 holds the item (the conflict says so).
 */
export function createServerItemMerge(onConflict: (conflict: ItemFieldConflict) => void) {
  return (collection: string, key: string, base: unknown, local: unknown, remote: unknown, info?: { held?: boolean }): unknown => {
    if (!base || !local || !remote || typeof base !== 'object' || typeof local !== 'object' || typeof remote !== 'object') return remote;
    const result = mergeItemFields(base as object, local as object, remote as object);
    if (result.status === 'conflict') {
      onConflict({ collection, key, base, local, remote, fields: result.fields, ...(info?.held ? { held: true } : {}) });
    }
    return result.item;
  };
}

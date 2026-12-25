/**
 * Full vault replacement: "compare and set" (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.23, 5.2, 10.2 A1d).
 *
 * A project round computes its result from this window's vault and applies
 * it as a full replacement (`importVaultData`) behind a protective backup.
 * A personal sync apply that lands in between would be erased, and the next
 * personal round would spread that as deletions. So:
 *
 * - every apply that replaces the vault takes one cross-window Web Lock,
 *   `clowder-vault-replace`: project applies (teamSyncApply.ts) and the
 *   personal sync applies (AppSideEffects.tsx, SettingsSyncTab.tsx) alike;
 * - a project apply checks, under the lock, after the protective backup and
 *   right before the import, that the vault is still the one its result was
 *   computed from (`vaultFingerprint` of the window data — and, as a second
 *   check, the stored vault strings, which another window's apply writes
 *   before this window's state catches up). Otherwise nothing is written
 *   and the round ends with `staleData` (`VaultDataChangedError`).
 * - the stamp only sees writes made after the data was handed out. A write
 *   that landed before, while this window's state still lags (another
 *   window's write being decrypted, or this window's personal apply not
 *   committed yet), is caught by the window check (`createWindowVaultLag`,
 *   `withWindowVaultLagCheck`; fix concurrency-2): the apply is refused while
 *   this window does not show such a write yet. A round reads nothing after
 *   the network while it lags (`isLocalDataBehind`, fix concurrency-0).
 *   Not covered: a check that runs between this renderer's storage cache
 *   update and the dispatch of its `storage` event.
 */

import { sha256Hex } from '../../../domain/sha256';
import type { TeamSyncLocalData } from '../../../domain/teamSync';
import {
  STORAGE_KEY_GROUP_CONFIGS,
  STORAGE_KEY_GROUPS,
  STORAGE_KEY_HOSTS,
  STORAGE_KEY_IDENTITIES,
  STORAGE_KEY_KEYS,
  STORAGE_KEY_PROXY_PROFILES,
  STORAGE_KEY_SNIPPET_PACKAGES,
  STORAGE_KEY_SNIPPETS,
} from '../../../infrastructure/config/storageKeys';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';

// ---------------------------------------------------------------------------
// Lock
// ---------------------------------------------------------------------------

/** One Web Lock for every full vault replacement, across windows (3.23). */
export const VAULT_REPLACE_LOCK_NAME = 'clowder-vault-replace';

/** The subset of `navigator.locks` used here (injectable for tests). */
export interface VaultReplaceLockManager {
  request<T>(name: string, options: { mode: 'exclusive' }, callback: (lock: unknown) => Promise<T>): Promise<T>;
}

/** `navigator.locks`, or undefined without the Web Locks API (node tests). */
export const getVaultReplaceLockManager = (): VaultReplaceLockManager | undefined => {
  if (typeof navigator === 'undefined') return undefined;
  return (navigator as Navigator & { locks?: VaultReplaceLockManager }).locks;
};

/** In-window queue, used only without the Web Locks API. */
let localTail: Promise<void> = Promise.resolve();

async function withLocalVaultReplaceLock<T>(task: () => Promise<T>): Promise<T> {
  const previous = localTail;
  let release!: () => void;
  localTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await task();
  } finally {
    release();
  }
}

/**
 * Run `task` while holding `clowder-vault-replace`. Waits for the lock (no
 * timeout: holders only write the vault, they never wait on the network).
 * Not re-entrant: a task must never take it again.
 */
export function withVaultReplaceLock<T>(
  task: () => Promise<T>,
  lockManager: VaultReplaceLockManager | null | undefined = getVaultReplaceLockManager(),
): Promise<T> {
  if (!lockManager || typeof lockManager.request !== 'function') return withLocalVaultReplaceLock(task);
  return lockManager.request(VAULT_REPLACE_LOCK_NAME, { mode: 'exclusive' }, () => task());
}

// ---------------------------------------------------------------------------
// This window's replacements (A2e fix, 3.22)
// ---------------------------------------------------------------------------

let windowReplaceCount = 0;

/** How many full replacements of the vault this window started (project applies). */
export const vaultReplaceCount = (): number => windowReplaceCount;

/**
 * Called under the lock right before a project apply (a round, the
 * migration, the split, an answer — teamSyncApply.ts) imports its result
 * into this window's vault. A personal apply after it waits until this
 * window's vault shows the import (`usePersonalApplyVault`,
 * projectOtherDevice.ts): its marks compare with the vault as it is now, not
 * with the vault from before the round (3.22).
 */
export function noteVaultReplaceStarted(): void {
  windowReplaceCount += 1;
}

// ---------------------------------------------------------------------------
// Fingerprints
// ---------------------------------------------------------------------------

/** The vault collections a project apply replaces (TeamSyncApplyResult). */
export const VAULT_REPLACE_COLLECTIONS = [
  'hosts',
  'keys',
  'identities',
  'proxyProfiles',
  'snippets',
  'customGroups',
  'snippetPackages',
  'groupConfigs',
] as const satisfies ReadonlyArray<keyof TeamSyncLocalData>;

export type VaultReplaceCollections = Pick<TeamSyncLocalData, (typeof VAULT_REPLACE_COLLECTIONS)[number]>;

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Object keys sorted at every level; arrays keep their order (an order change is a change). */
const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareText)) {
      if (record[key] !== undefined) out[key] = canonicalize(record[key]);
    }
    return out;
  }
  return value;
};

/**
 * `vaultFingerprint` (3.23): SHA-256 of the canonical JSON of every vault
 * collection a full replacement writes. Any change counts — a personal host
 * as much as a project one, an order change too.
 */
export function vaultFingerprint(data: Partial<VaultReplaceCollections>): string {
  const content = VAULT_REPLACE_COLLECTIONS.map((name) => [name, canonicalize(data?.[name] ?? null)]);
  return sha256Hex(`clowder-vault-fingerprint:v1:${JSON.stringify(content)}`);
}

/** Same collections (by reference) or the same fingerprint. */
export function isSameVaultData(a: Partial<VaultReplaceCollections>, b: Partial<VaultReplaceCollections>): boolean {
  if (a === b) return true;
  if (VAULT_REPLACE_COLLECTIONS.every((name) => a?.[name] === b?.[name])) return true;
  return vaultFingerprint(a) === vaultFingerprint(b);
}

/** Storage keys of the collections above (the persisted vault). */
const VAULT_REPLACE_STORAGE_KEYS = [
  STORAGE_KEY_HOSTS,
  STORAGE_KEY_KEYS,
  STORAGE_KEY_IDENTITIES,
  STORAGE_KEY_PROXY_PROFILES,
  STORAGE_KEY_SNIPPETS,
  STORAGE_KEY_GROUPS,
  STORAGE_KEY_SNIPPET_PACKAGES,
  STORAGE_KEY_GROUP_CONFIGS,
] as const;

/** The stored vault strings, as written (null: no storage in this context). */
export type VaultStorageStamp = ReadonlyArray<string | null>;

export function readVaultStorageStamp(
  readString: (key: string) => string | null = (key) => localStorageAdapter.readString(key),
): VaultStorageStamp | null {
  if (typeof globalThis.localStorage === 'undefined') return null;
  try {
    return VAULT_REPLACE_STORAGE_KEYS.map((key) => readString(key));
  } catch {
    return null;
  }
}

const sameStamp = (a: VaultStorageStamp, b: VaultStorageStamp): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

// ---------------------------------------------------------------------------
// Compare and set
// ---------------------------------------------------------------------------

/** The vault changed between computing a result and importing it (3.23). */
export class VaultDataChangedError extends Error {
  constructor() {
    super('The vault changed while the sync was computing; nothing was applied');
    this.name = 'VaultDataChangedError';
  }
}

export const isVaultDataChangedError = (error: unknown): boolean =>
  error instanceof VaultDataChangedError
  || (Boolean(error) && typeof error === 'object' && (error as { name?: unknown }).name === 'VaultDataChangedError');

/** Checked under the vault replace lock, right before the import. */
export interface VaultCompareAndSet {
  /** True while the vault is still the one the result was computed from. */
  isUnchanged(): boolean;
}

export interface VaultReplaceTrackerOptions {
  /** This window's vault data, read at operation time. */
  getLocalData: () => VaultReplaceCollections;
  /** The stored vault strings (default: localStorage; null: skip that check). */
  readStorageStamp?: () => VaultStorageStamp | null;
}

/**
 * Tracks the window data a round reads, so its apply can be checked
 * against it. `getLocalData` is the round's reader: the stored vault is
 * stamped the first time each data object is handed out (before the round
 * computes anything from it). `compareAndSetFor(basedOn)` builds the check
 * for a result computed from `basedOn`.
 */
export function createVaultReplaceTracker<T extends VaultReplaceCollections>(options: {
  getLocalData: () => T;
  readStorageStamp?: () => VaultStorageStamp | null;
}): {
  getLocalData: () => T;
  compareAndSetFor: (basedOn: VaultReplaceCollections) => VaultCompareAndSet;
} {
  const readStamp = options.readStorageStamp ?? (() => readVaultStorageStamp());
  const stamps = new WeakMap<object, VaultStorageStamp | null>();
  const observe = (data: T): T => {
    if (data && typeof data === 'object' && !stamps.has(data)) stamps.set(data, readStamp());
    return data;
  };
  return {
    getLocalData: () => observe(options.getLocalData()),
    compareAndSetFor: (basedOn) => {
      const stamp = basedOn && typeof basedOn === 'object' ? stamps.get(basedOn) ?? null : null;
      return {
        isUnchanged: () => {
          if (!isSameVaultData(options.getLocalData(), basedOn)) return false;
          if (!stamp) return true;
          const now = readStamp();
          return !now || sameStamp(now, stamp);
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// This window behind a vault write (fix concurrency-0, concurrency-2; 3.22, 3.23)
// ---------------------------------------------------------------------------

/** The longest one vault write holds back this window's project rounds and applies. */
export const WINDOW_VAULT_LAG_MAX_MS = 2_000;

/** The personal applies of this window (`withPersonalApplyMarks`): running, and landed. */
export interface PersonalApplyActivity {
  inFlight: number;
  landed: number;
  landedAt: number;
}

let personalApplies: PersonalApplyActivity = { inFlight: 0, landed: 0, landedAt: 0 };

export const personalApplyActivity = (): PersonalApplyActivity => personalApplies;

/**
 * Runs one personal apply of this window (inside `withPersonalApplyMarks`,
 * under the lock): while it runs and until this window's state shows its
 * import (or `WINDOW_VAULT_LAG_MAX_MS` passed), `createWindowVaultLag` says
 * this window is behind.
 */
export async function trackPersonalApply<T>(apply: () => T | Promise<T>, now: () => number = () => Date.now()): Promise<T> {
  personalApplies = { ...personalApplies, inFlight: personalApplies.inFlight + 1 };
  try {
    return await apply();
  } finally {
    personalApplies = { inFlight: personalApplies.inFlight - 1, landed: personalApplies.landed + 1, landedAt: now() };
  }
}

type VaultReplaceCollection = (typeof VAULT_REPLACE_COLLECTIONS)[number];

const COLLECTION_OF_STORAGE_KEY: ReadonlyMap<string, VaultReplaceCollection> = new Map<string, VaultReplaceCollection>([
  [STORAGE_KEY_HOSTS, 'hosts'],
  [STORAGE_KEY_KEYS, 'keys'],
  [STORAGE_KEY_IDENTITIES, 'identities'],
  [STORAGE_KEY_PROXY_PROFILES, 'proxyProfiles'],
  [STORAGE_KEY_SNIPPETS, 'snippets'],
  [STORAGE_KEY_GROUPS, 'customGroups'],
  [STORAGE_KEY_SNIPPET_PACKAGES, 'snippetPackages'],
  [STORAGE_KEY_GROUP_CONFIGS, 'groupConfigs'],
]);

export interface WindowVaultLag {
  /** Every commit of this window's vault data (the object the rounds are handed), in the same effect. */
  note(data: Partial<VaultReplaceCollections> | null | undefined): void;
  /** A `storage` event: another window wrote `key`. */
  noteStorageWrite(key: string | null | undefined): void;
  /** True while this window's data does not show a vault write yet (each one at most `maxLagMs`). */
  isBehind(): boolean;
}

/**
 * Whether this window's vault data (what rounds and applies are handed)
 * shows the last vault writes. Two writes run ahead of it: another window's
 * (a `storage` event; the state follows after decrypting) and a personal
 * apply of this window (its import is committed a moment later). Until a
 * commit changed that collection — any collection after a personal apply —
 * this window is behind: a result computed from its data would erase the
 * write (the storage stamp, taken after it, cannot tell), and a round would
 * read the old vault next to the apply's new marks. A write that never shows
 * here stops holding them back after `maxLagMs`.
 */
export function createWindowVaultLag(options: {
  now?: () => number;
  maxLagMs?: number;
  personalApplies?: () => PersonalApplyActivity;
} = {}): WindowVaultLag {
  const now = options.now ?? (() => Date.now());
  const maxLagMs = options.maxLagMs ?? WINDOW_VAULT_LAG_MAX_MS;
  const activity = options.personalApplies ?? personalApplyActivity;
  const shown = new Map<VaultReplaceCollection, unknown>();
  /** Collection → time of the youngest write of another window not shown yet. */
  const pending = new Map<VaultReplaceCollection, number>();
  let personalShown = activity().landed;
  return {
    note(data) {
      if (!data) return;
      let changed = false;
      for (const name of VAULT_REPLACE_COLLECTIONS) {
        if (shown.has(name) && shown.get(name) === data[name]) continue;
        shown.set(name, data[name]);
        pending.delete(name);
        changed = true;
      }
      const current = activity();
      if (changed && current.inFlight === 0) personalShown = current.landed;
    },
    noteStorageWrite(key) {
      const name = key ? COLLECTION_OF_STORAGE_KEY.get(key) : undefined;
      if (name) pending.set(name, now());
    },
    isBehind() {
      const at = now();
      const current = activity();
      if (current.inFlight > 0) return true;
      if (current.landed > personalShown) {
        if (at - current.landedAt < maxLagMs) return true;
        personalShown = current.landed;
      }
      for (const [name, since] of pending) {
        if (at - since < maxLagMs) return true;
        pending.delete(name);
      }
      return false;
    },
  };
}

/** Feeds `lag` with this window's `storage` events (vault keys written by other windows). */
export function subscribeWindowVaultLag(lag: Pick<WindowVaultLag, 'noteStorageWrite'>): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    lag.noteStorageWrite(event.key);
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}

/** A project apply context whose compare-and-set also fails while this window is behind (3.23). */
export function withWindowVaultLagCheck<C extends { compareAndSet?: VaultCompareAndSet }>(
  context: C | undefined,
  lag: Pick<WindowVaultLag, 'isBehind'>,
): C | undefined {
  const inner = context?.compareAndSet;
  if (!context || !inner) return context;
  return { ...context, compareAndSet: { isUnchanged: () => !lag.isBehind() && inner.isUnchanged() } };
}

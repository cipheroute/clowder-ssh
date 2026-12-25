/**
 * The mark `clowder_last_run_v1` of «Работала старая версия» (fork: Clowder
 * projects, docs/clowder/projects-design.md 6.4): its three signs as they
 * are now, and how the mark follows what THIS version changes itself.
 *
 * Within one run of the app only this version touches the data (one
 * instance at a time), so a sign that differs from the mark at the start of
 * the main window tells that an older version ran — as long as the mark
 * also follows the changes this version makes outside a Freedom round: a
 * group picked or switched in Settings, «Не выбрана», a followed rename, a
 * restore (the agreement record), a provider disconnected (Freedom's
 * anchors). `beginClowderLastRunFollow` wraps such a write: a sign of the
 * mark moves along only when it still matched the value right before the
 * write (compare and set), so a change made by an older version is never
 * covered up, and nothing moves while an older run waits to be handled.
 *
 * No import of the team sync state: teamSyncConfig.ts and Freedom's
 * manager use this module (clowderLastRun.ts has the check itself).
 */

import {
  CLOWDER_LAST_RUN_STORAGE_KEY,
  clowderOlderRunPending,
  FREEDOM_PROJECT_ID,
  parseClowderLastRun,
  type ClowderLastRun,
  type ClowderLastRunSigns,
} from '../../../domain/clowderProjects';
import { sha256Hex } from '../../../domain/sha256';
import { resolveSyncVault, syncVaultChannelStorageKey } from '../../../domain/syncVault';
import {
  STORAGE_KEY_LOCAL_VAULT_BACKUP_LAST_APP_VERSION,
  STORAGE_KEY_TEAM_SYNC_AGREEMENT,
} from '../../../infrastructure/config/storageKeys';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';

/** The remote anchor Freedom's manager saves with every base (`authMethods.ts`), per provider. */
const SYNC_REMOTE_ANCHOR_KEY = 'netcatty_sync_remote_anchor_v1';

export interface ClowderLastRunStorage {
  readString(key: string): string | null;
  /** False when the value could not be stored. */
  writeString(key: string, value: string): boolean;
}

const hasLocalStorage = (): boolean => typeof globalThis.localStorage !== 'undefined';

export const LOCAL_CLOWDER_LAST_RUN_STORAGE: ClowderLastRunStorage = Object.freeze({
  readString: (key: string) => (hasLocalStorage() ? localStorageAdapter.readString(key) : null),
  writeString: (key: string, value: string) => hasLocalStorage() && localStorageAdapter.writeString(key, value),
});

const parseJson = (raw: string | null): unknown => {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

/** What identifies the team file of an anchor (not when it was observed). */
const anchorIdentity = (value: unknown): unknown => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value ?? null;
  const anchor = value as Record<string, unknown>;
  return { signature: anchor.signature ?? null, version: anchor.version ?? null, updatedAt: anchor.updatedAt ?? null };
};

/** The three signs of 6.4 as they are now. */
export function readClowderLastRunSigns(
  storage: Pick<ClowderLastRunStorage, 'readString'> = LOCAL_CLOWDER_LAST_RUN_STORAGE,
): ClowderLastRunSigns {
  const freedom = resolveSyncVault(FREEDOM_PROJECT_ID, null);
  const anchors = freedom.builtinProviders.map((provider) => [
    provider,
    anchorIdentity(parseJson(storage.readString(
      syncVaultChannelStorageKey(freedom, `${SYNC_REMOTE_ANCHOR_KEY}_${provider}`),
    ))),
  ]);
  const agreement = storage.readString(STORAGE_KEY_TEAM_SYNC_AGREEMENT);
  return {
    upstreamVersionStamp: storage.readString(STORAGE_KEY_LOCAL_VAULT_BACKUP_LAST_APP_VERSION),
    teamAgreementHash: sha256Hex(`clowder-last-run:v1:agreement:${agreement === null ? '-' : `=${agreement}`}`),
    teamBaseStamp: sha256Hex(`clowder-last-run:v1:team-file:${JSON.stringify(anchors)}`),
  };
}

const SIGN_FIELDS = Object.freeze(['upstreamVersionStamp', 'teamAgreementHash', 'teamBaseStamp'] as const);

/** Move each sign the write changed, when the mark still had it as it was before the write. */
function followSigns(before: ClowderLastRunSigns, storage: ClowderLastRunStorage): void {
  const stored = parseClowderLastRun(storage.readString(CLOWDER_LAST_RUN_STORAGE_KEY));
  if (!stored || clowderOlderRunPending(stored).length > 0) return;
  const now = readClowderLastRunSigns(storage);
  const next: ClowderLastRun = { ...stored };
  let changed = false;
  for (const field of SIGN_FIELDS) {
    const was = before[field] ?? null;
    const is = now[field] ?? null;
    if (was === is || (stored[field] ?? null) !== was) continue;
    (next as Record<string, unknown>)[field] = is;
    changed = true;
  }
  if (changed && !storage.writeString(CLOWDER_LAST_RUN_STORAGE_KEY, JSON.stringify(next))) {
    console.warn('[Clowder projects] Could not update clowder_last_run_v1 after a change of this version');
  }
}

/**
 * Call right before this version writes a signed value (the agreement
 * record, an anchor of Freedom's manager); call the returned function right
 * after the write. Never throws: the mark is a hint, the write is the job.
 */
export function beginClowderLastRunFollow(storage: ClowderLastRunStorage = LOCAL_CLOWDER_LAST_RUN_STORAGE): () => void {
  let before: ClowderLastRunSigns | null = null;
  try {
    before = readClowderLastRunSigns(storage);
  } catch {
    before = null;
  }
  return () => {
    if (!before) return;
    try {
      followSigns(before, storage);
    } catch (error) {
      console.warn('[Clowder projects] Could not update clowder_last_run_v1:', error);
    }
  };
}

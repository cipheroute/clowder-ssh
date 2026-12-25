/**
 * Device-local team sync configuration (fork: Clowder team sync).
 *
 * `{ groupPath, joinDisabled }`: the host group shared through the team
 * pipeline, and whether this device opted out of joining from the team file
 * ("Not selected"). It is stored under its own key, outside every
 * SyncPayload, so it is never pushed to the personal cloud target. A cached
 * snapshot plus storage-event listeners make it usable from
 * `useSyncExternalStore` across windows.
 */

import {
  STORAGE_KEY_TEAM_SYNC_AGREEMENT,
  STORAGE_KEY_TEAM_SYNC_CONFIG,
  STORAGE_KEY_TEAM_SYNC_RESTORE_EPOCH,
} from '../config/storageKeys';
import {
  LOCAL_STORAGE_ADAPTER_CHANGED_EVENT,
  localStorageAdapter,
} from '../persistence/localStorageAdapter';
import type { Snippet } from '../../domain/models';
// Fork (clowder projects, 6.4): the mark clowder_last_run_v1 follows this version's own agreement writes.
import { beginClowderLastRunFollow } from '../../application/state/projects/clowderLastRunMark';
import {
  followTeamSnippetPackagePaths,
  followTeamSnippetPackages,
  isTeamSyncAgreementConfirmed,
  normalizeTeamGroupPath,
  normalizeTeamSyncAgreement,
  planTeamGroupFollow,
  teamSyncAgreementAfterRestore,
  VOID_TEAM_SYNC_AGREEMENT,
  type TeamGroupFollowPlan,
  type TeamGroupMutationSnapshot,
  type TeamSyncAgreement,
} from '../../domain/teamSync';

export interface TeamSyncConfig {
  groupPath: string | null;
  /**
   * True after the user chose "Not selected": the join flow must not adopt
   * the group from the team file again. Always false while a group is set.
   */
  joinDisabled: boolean;
}

/** Never configured: no group, joining from the team file allowed. */
const DEFAULT_CONFIG: TeamSyncConfig = Object.freeze({ groupPath: null, joinDisabled: false });

const listeners = new Set<() => void>();
let cachedConfig: TeamSyncConfig = DEFAULT_CONFIG;
let hasCachedConfig = false;
let detachStorageListeners: (() => void) | null = null;

/**
 * A stored object without a group is an explicit "Not selected" unless it
 * says `joinDisabled: false` (an explicit "join from the team file"). Older
 * fork builds stored `{ groupPath: null }` only for "Not selected".
 */
export function normalizeTeamSyncConfig(value: unknown): TeamSyncConfig {
  if (!value || typeof value !== 'object') return DEFAULT_CONFIG;
  const raw = value as { groupPath?: unknown; joinDisabled?: unknown };
  const groupPath = normalizeTeamGroupPath(raw.groupPath);
  if (groupPath) return { groupPath, joinDisabled: false };
  return raw.joinDisabled === false ? DEFAULT_CONFIG : { groupPath: null, joinDisabled: true };
}

function readStoredTeamSyncConfig(): TeamSyncConfig {
  if (typeof globalThis.localStorage === 'undefined') return DEFAULT_CONFIG;
  return normalizeTeamSyncConfig(localStorageAdapter.read<unknown>(STORAGE_KEY_TEAM_SYNC_CONFIG));
}

function updateCachedConfig(next: TeamSyncConfig, notify: boolean): TeamSyncConfig {
  if (
    hasCachedConfig
    && cachedConfig.groupPath === next.groupPath
    && cachedConfig.joinDisabled === next.joinDisabled
  ) {
    return cachedConfig;
  }
  cachedConfig = next;
  hasCachedConfig = true;
  if (notify) listeners.forEach((listener) => listener());
  return cachedConfig;
}

/** Fresh read from storage (used by the sync engine at operation time). */
export function readTeamSyncConfig(): TeamSyncConfig {
  return updateCachedConfig(readStoredTeamSyncConfig(), true);
}

/** Stable snapshot for `useSyncExternalStore`. */
export function getTeamSyncConfigSnapshot(): TeamSyncConfig {
  if (!hasCachedConfig) updateCachedConfig(readStoredTeamSyncConfig(), false);
  return cachedConfig;
}

function writeTeamSyncConfig(next: TeamSyncConfig): TeamSyncConfig {
  if (!localStorageAdapter.write(STORAGE_KEY_TEAM_SYNC_CONFIG, next)) {
    throw new Error('Unable to persist team sync configuration');
  }
  return updateCachedConfig(next, true);
}

/**
 * Share `groupPath` with the team. `null` is the explicit "Not selected":
 * sharing stops and the join flow stays off until `enableTeamSyncJoin`.
 * Any change of the group (another group, or "Not selected") voids the
 * agreement record (P4a): what happens to the old group while this device
 * does not share it must never become a deletion in the team file, also
 * after coming back to it. Only a followed rename keeps the record
 * (`createTeamGroupFollow`), and "Switch to group" moves it
 * (`switchTeamSyncGroupToTeamFile`).
 */
export function setTeamSyncGroupPath(groupPath: string | null): TeamSyncConfig {
  const normalized = normalizeTeamGroupPath(groupPath) || null;
  if (!normalized || normalized !== readTeamSyncConfig().groupPath) {
    writeTeamSyncAgreement(VOID_TEAM_SYNC_AGREEMENT);
  }
  return writeTeamSyncConfig(
    normalized
      ? { groupPath: normalized, joinDisabled: false }
      : { groupPath: null, joinDisabled: true },
  );
}

/**
 * "Switch to group X" after a group mismatch: the team file now names X (a
 * teammate renamed or switched the team group). The agreed record of the
 * current group moves to X as after a rename (`renamedFrom`, not agreed):
 * the next round moves everything of the previous group into X without a
 * question, merged against the stored base (G1/G2). It is NOT
 * merge-confirmed: this device's own items already in a local group X
 * that the team file does not know are asked about first (N5). Without an
 * agreed record it is the same as picking X.
 */
export function switchTeamSyncGroupToTeamFile(groupPath: string): TeamSyncConfig {
  const next = normalizeTeamGroupPath(groupPath);
  const current = readTeamSyncConfig().groupPath;
  const record = readTeamSyncAgreement();
  if (!next || !current || next === current || record.groupPath !== current || !record.agreed) {
    return setTeamSyncGroupPath(next || null);
  }
  writeTeamSyncAgreement({
    groupPath: next,
    agreed: false,
    privateIds: record.privateIds,
    renamedFrom: current,
  });
  return writeTeamSyncConfig({ groupPath: next, joinDisabled: false });
}

// ---------------------------------------------------------------------------
// Agreement record (see TeamSyncAgreement in domain/teamSync.ts)
// ---------------------------------------------------------------------------

/** The stored agreement; a missing or unreadable record is void (nothing agreed). */
export function readTeamSyncAgreement(): TeamSyncAgreement {
  if (typeof globalThis.localStorage === 'undefined') return VOID_TEAM_SYNC_AGREEMENT;
  return normalizeTeamSyncAgreement(localStorageAdapter.read<unknown>(STORAGE_KEY_TEAM_SYNC_AGREEMENT));
}

export function writeTeamSyncAgreement(next: TeamSyncAgreement): void {
  const followLastRun = beginClowderLastRunFollow(); // Fork (clowder projects, 6.4)
  if (!localStorageAdapter.write(STORAGE_KEY_TEAM_SYNC_AGREEMENT, normalizeTeamSyncAgreement(next))) {
    throw new Error('Unable to persist the team sync agreement');
  }
  followLastRun(); // Fork (clowder projects, 6.4)
}

/** How many restores voided the team agreement on this device (fix7, R4H). */
export function readTeamSyncRestoreEpoch(): number {
  if (typeof globalThis.localStorage === 'undefined') return 0;
  const value = localStorageAdapter.readNumber(STORAGE_KEY_TEAM_SYNC_RESTORE_EPOCH);
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * A full vault restore is about to apply (fix6, R4): the restored vault is
 * not a state agreed with the team, so the record stops being agreed (and
 * merge-confirmed) BEFORE the restored data can be uploaded. The next round
 * is a union: nothing is removed from the team, team items the backup lacks
 * come back, and copies that differ are asked about. The group, its private
 * ids and a pending rename stay; the config is untouched. The restore epoch
 * counts up every time (fix7, R4H), also when the record was already void
 * or no group is set: a round that started before can tell that a restore
 * happened under it and does not agree on (or apply over) it.
 */
export function voidTeamSyncAgreementForRestore(): void {
  if (!localStorageAdapter.writeNumber(STORAGE_KEY_TEAM_SYNC_RESTORE_EPOCH, readTeamSyncRestoreEpoch() + 1)) {
    throw new Error('Unable to persist the team sync restore epoch');
  }
  const record = readTeamSyncAgreement();
  if (!record.groupPath) return;
  writeTeamSyncAgreement(teamSyncAgreementAfterRestore(record));
}

/** No group, but take it from the team file on the next round (join). */
export function enableTeamSyncJoin(): TeamSyncConfig {
  return writeTeamSyncConfig({ groupPath: null, joinDisabled: false });
}

/**
 * Where the selected team group goes after one local group mutation, when
 * the config may follow it: only while this device shares the group with
 * an agreed (or merge-confirmed) record. Before that — a pending join / N5
 * question — renaming the local group is how the user keeps it private
 * ("rename it first"), so the config stays on the team file's group (V2).
 */
function planFollowableTeamGroupRename(
  before: TeamGroupMutationSnapshot,
  after: TeamGroupMutationSnapshot,
): TeamGroupFollowPlan | null {
  const current = readTeamSyncConfig().groupPath;
  if (!current) return null;
  const record = readTeamSyncAgreement();
  if (record.groupPath !== current || !isTeamSyncAgreementConfirmed(record)) return null;
  return planTeamGroupFollow(current, before, after);
}

/**
 * Keep the team group when it is renamed or moved locally (one group
 * mutation: `before` → `after`). Returns the new config when it changed.
 */
export function followTeamGroupPathAfterMutation(
  before: TeamGroupMutationSnapshot,
  after: TeamGroupMutationSnapshot,
): TeamSyncConfig | null {
  const plan = planFollowableTeamGroupRename(before, after);
  if (!plan) return null;
  return followTeamGroupPath(plan);
}

/**
 * Move the team config (and the agreement record) to the renamed group.
 * Until the next upload the team file still carries the old name
 * (`renamedFrom`), so private team items are still recognised in it. The
 * group was agreed (or confirmed): sharing it under the new name needs no
 * new N5 question (`mergeConfirmed`).
 */
function followTeamGroupPath(plan: TeamGroupFollowPlan): TeamSyncConfig | null {
  const current = readTeamSyncConfig();
  if (current.groupPath !== plan.from) return null;
  const record = readTeamSyncAgreement();
  if (record.groupPath !== plan.from || !isTeamSyncAgreementConfirmed(record)) return null;
  writeTeamSyncAgreement({
    groupPath: plan.to,
    agreed: false,
    privateIds: record.privateIds,
    renamedFrom: record.renamedFrom ?? plan.from,
    mergeConfirmed: true,
  });
  // Not setTeamSyncGroupPath: a followed rename keeps the record (P4a).
  return writeTeamSyncConfig({ groupPath: plan.to, joinDisabled: false });
}

/** The vault state a group mutation works on (VaultGroupMutationState). */
type TeamGroupFollowState = TeamGroupMutationSnapshot & { snippets: Snippet[] };

/**
 * Follow a rename or move of the team group inside ONE vault group mutation
 * (used by useVaultState.commitVaultGroupMutation):
 * - `observe` runs on the mutation result before it is persisted: snippets
 *   in packages at or under the team group move with it (same transaction),
 *   so the renamed group keeps its snippets in the team;
 * - `afterCommit` moves the team config and the snippet package list (a
 *   separate storage key) to the new path.
 */
export function createTeamGroupFollow<S extends TeamGroupFollowState>() {
  let plan: TeamGroupFollowPlan | null = null;
  return {
    observe<R extends { ok: true; state: S } | { ok: false }>(current: S, result: R): R {
      plan = null;
      if (!result.ok) return result;
      const okResult = result as Extract<R, { ok: true }>;
      plan = planFollowableTeamGroupRename(current, okResult.state);
      if (!plan) return result;
      return {
        ...okResult,
        state: { ...okResult.state, snippets: followTeamSnippetPackages(okResult.state.snippets, plan) },
      } as R;
    },
    afterCommit(packages: {
      read: () => readonly string[];
      write: (paths: string[]) => void;
    }): TeamSyncConfig | null {
      const followed = plan;
      plan = null;
      if (!followed) return null;
      const config = followTeamGroupPath(followed);
      packages.write(followTeamSnippetPackagePaths(packages.read(), followed));
      return config;
    },
  };
}

function installStorageListeners(): () => void {
  const target = globalThis as typeof globalThis & {
    addEventListener?: (type: string, listener: EventListener) => void;
    removeEventListener?: (type: string, listener: EventListener) => void;
  };
  if (typeof target.addEventListener !== 'function' || typeof target.removeEventListener !== 'function') {
    return () => {};
  }
  const handle: EventListener = (event) => {
    const key = event.type === 'storage'
      ? (event as StorageEvent).key
      : (event as CustomEvent<{ key?: string }>).detail?.key;
    if (key !== null && key !== STORAGE_KEY_TEAM_SYNC_CONFIG) return;
    readTeamSyncConfig();
  };
  target.addEventListener('storage', handle);
  target.addEventListener(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, handle);
  return () => {
    target.removeEventListener?.('storage', handle);
    target.removeEventListener?.(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, handle);
  };
}

export function subscribeTeamSyncConfig(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) detachStorageListeners = installStorageListeners();
  // Close the read-before-subscribe race required by useSyncExternalStore.
  readTeamSyncConfig();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      detachStorageListeners?.();
      detachStorageListeners = null;
    }
  };
}

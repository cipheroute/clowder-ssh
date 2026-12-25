/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Per-vault helpers for the CloudSyncManager method modules (fork: clowder
 * team sync). The `*Impl` functions run with `this` bound to a manager (or to
 * a lightweight test harness object), so every helper here falls back to the
 * personal (upstream) behavior when the manager carries no vault metadata.
 */

import type { SyncPayload } from '../../../domain/sync';
import type { CloudSyncConflictAction } from '../../../domain/syncStrategy';
import { SYNC_SNAPSHOT_LIMIT } from '../../../domain/syncReliability';
import {
  isProjectSyncChannel,
  resolveSyncVault,
  type SyncRemoteTarget,
  type SyncVaultChannel,
  type SyncVaultId,
} from '../../../domain/syncVault';
import {
  getConvergentSyncLocalConfig,
  type ConvergentSyncLocalConfig,
} from '../convergentSyncConfig';

const TEAM_CONVERGENT_CONFIG: ConvergentSyncLocalConfig = Object.freeze({
  enabled: false,
  initialized: false,
});

export function syncVaultIdOf(manager: any): SyncVaultId {
  return manager?.vaultId === 'team' ? 'team' : 'personal';
}

const isSyncVaultChannel = (value: unknown): value is SyncVaultChannel =>
  Boolean(value) && typeof value === 'object'
  && typeof (value as { id?: unknown }).id === 'string'
  && ((value as { kind?: unknown }).kind === 'personal' || (value as { kind?: unknown }).kind === 'project')
  && typeof (value as { managerStoragePrefix?: unknown }).managerStoragePrefix === 'string';

/**
 * Fork (clowder projects, A1c): the channel a manager runs. A real manager
 * carries it (`CloudSyncManager.channel`); a harness object without one is
 * the 1.0.0 vault its `vaultId` names (`'team'` → Freedom, else personal).
 */
export function syncVaultChannelOf(manager: any): SyncVaultChannel {
  if (isSyncVaultChannel(manager?.channel)) return manager.channel;
  return resolveSyncVault(syncVaultIdOf(manager), null);
}

/** Fork (clowder projects, A1c): the manager runs a project channel (Freedom or `p…`). */
export function isProjectVaultManager(manager: any): boolean {
  return isProjectSyncChannel(syncVaultChannelOf(manager));
}

/**
 * Project channels always run the legacy v1 smart-merge engine, so they
 * report convergent sync as never initialized regardless of the personal
 * (device-wide) convergent configuration.
 */
export function readConvergentConfigForManager(manager: any): ConvergentSyncLocalConfig {
  if (!syncVaultChannelOf(manager).convergentSync) return TEAM_CONVERGENT_CONFIG;
  return getConvergentSyncLocalConfig();
}

/** Fork (clowder projects, A1c): sync snapshots kept in localStorage (5; a `p…` project 2). */
export function syncSnapshotLimitOf(manager: any): number {
  const limit = syncVaultChannelOf(manager).snapshotLimit;
  return Number.isInteger(limit) && limit > 0 ? limit : SYNC_SNAPSHOT_LIMIT;
}

/** Last chance to rewrite a payload right before it is encrypted for upload. */
export function decorateOutgoingSyncPayload(manager: any, payload: SyncPayload): SyncPayload {
  return typeof manager?.decorateOutgoingPayload === 'function'
    ? manager.decorateOutgoingPayload(payload)
    : payload;
}

/**
 * Fork (clowder projects, A3b, 3.13 п. 3): the last rewrite of an upload,
 * after its `syncMeta` was computed (projects: the marked duplicates of
 * `clowderMeta.removed` in `syncMeta.deletions`). Personal: the same payload.
 */
export function finalizeOutgoingSyncPayload(manager: any, payload: SyncPayload): SyncPayload {
  return typeof manager?.finalizeOutgoingPayload === 'function'
    ? manager.finalizeOutgoingPayload(payload)
    : payload;
}

/**
 * The local and remote sides of a v1 three-way merge as this manager merges
 * them (projects: deletion records that no longer describe the item never act
 * as tombstones). Personal: the same objects.
 */
export function prepareMergeSyncPayloads(
  manager: any,
  base: SyncPayload | null,
  local: SyncPayload,
  remote: SyncPayload,
): { local: SyncPayload; remote: SyncPayload } {
  return typeof manager?.prepareMergePayloads === 'function'
    ? manager.prepareMergePayloads(base, local, remote)
    : { local, remote };
}

/**
 * The payload an upload's sync metadata (deletion records, `baseSyncedAt`)
 * is computed against. Projects: the round passes `upload-local` only to replace
 * another group's team file ("Share this group", R6); that upload records
 * nothing against the replaced file or an older base — its hosts are no
 * deletions of the new group, and a teammate who switches must not lose
 * them (fix8 V7-A3). Personal: the same base.
 */
export function uploadMetadataBaseOf(
  manager: any,
  base: SyncPayload | null,
  conflictAction: CloudSyncConflictAction | undefined,
): SyncPayload | null {
  return isProjectVaultManager(manager) && conflictAction === 'upload-local' ? null : base;
}

/** Reject a decrypted remote payload this manager must not merge. */
export function assertIncomingSyncPayload(manager: any, payload: SyncPayload): void {
  if (typeof manager?.assertIncomingPayload === 'function') {
    manager.assertIncomingPayload(payload);
  }
}

/**
 * Remote file name / gist description for adapters created by this manager:
 * the project channel's own file. Undefined for personal so adapters keep
 * their upstream defaults.
 */
export function remoteTargetOf(manager: any): SyncRemoteTarget | undefined {
  const channel = syncVaultChannelOf(manager);
  return isProjectSyncChannel(channel) ? channel.remoteTarget : undefined;
}

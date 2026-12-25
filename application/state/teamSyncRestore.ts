/**
 * A full vault restore and the team channel (fork: Clowder team sync, fix6 R4).
 *
 * Restoring a local vault backup (also a "Before team sync" point) or a
 * cloud revision replaces the whole vault, the team group included. If the
 * team agreement stayed agreed, the next team round would upload whatever
 * the backup lacks as deletions. So the restore voids the agreement
 * (`voidTeamSyncAgreementForRestore`) before the restored data lands: once
 * right away, and again while it holds the team round lock, so no round in
 * any window is in flight (or re-agrees) while the restored data is put in
 * place. The next round is then a union. A round that holds the lock for
 * longer than `TEAM_SYNC_RESTORE_LOCK_WAIT_MS` (a hung network call) does not
 * block the restore: it goes ahead with the agreement already void, and that
 * round, when it comes back, sees the record (or the restore epoch) changed
 * under it: it applies nothing further and never marks it agreed (fix7, R4H).
 *
 * Every full-vault replacement that can include the team group goes through
 * this guard (fix7, V6-R4u): local backups, Gist revisions, "Use cloud
 * version", the empty-vault restore and cloud-wins downloads of personal
 * sync. A guard inside another one (a replacement inside a restore) voids
 * again but does not wait for the round lock a second time.
 */
// Fork (clowder projects, 5.2): one restore voids the agreement of every
// project (Freedom exactly as in 1.0.0) and bumps the shared restore epoch.
import { voidAllProjectAgreementsForRestore } from './projects/projectTeamSyncState';
import {
  getTeamSyncRoundLockManager,
  TEAM_SYNC_ROUND_LOCK_NAME,
  type TeamSyncRoundLockManager,
} from './teamSyncRoundLock';

export const TEAM_SYNC_RESTORE_LOCK_WAIT_MS = 30_000;

/** Guards running in this window (they hold, or gave up waiting for, the round lock). */
let activeGuards = 0;

/**
 * Fork (clowder projects, A2e, 3.22 п. 6): a restore guard is applying in
 * this window. A personal apply inside it is a restore: it writes no marks
 * «с другого устройства» (the restore took them all away, P4f).
 */
export const isTeamSyncRestoreGuardActive = (): boolean => activeGuards > 0;

export interface TeamSyncRestoreGuardDependencies {
  voidAgreement?: () => void;
  /** Web Locks (tests inject one; null: none, the restore runs unguarded). */
  lockManager?: TeamSyncRoundLockManager | null;
  /** How long to wait for a running team round (default TEAM_SYNC_RESTORE_LOCK_WAIT_MS). */
  waitMs?: number;
}

/** Run a full vault restore (`apply`) with the team agreement voided first. */
export async function withTeamSyncRestoreGuard<T>(
  apply: () => Promise<T>,
  dependencies: TeamSyncRestoreGuardDependencies = {},
): Promise<T> {
  const voidAgreement = dependencies.voidAgreement ?? voidAllProjectAgreementsForRestore;
  voidAgreement();
  if (activeGuards > 0) return apply();
  const run = async (): Promise<T> => {
    activeGuards += 1;
    try {
      return await apply();
    } finally {
      activeGuards -= 1;
    }
  };
  const lockManager = dependencies.lockManager === undefined
    ? getTeamSyncRoundLockManager()
    : dependencies.lockManager;
  if (!lockManager || typeof lockManager.request !== 'function') return run();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), dependencies.waitMs ?? TEAM_SYNC_RESTORE_LOCK_WAIT_MS)
    : null;
  let acquired = false;
  try {
    return await lockManager.request(
      TEAM_SYNC_ROUND_LOCK_NAME,
      controller ? { mode: 'exclusive', signal: controller.signal } : { mode: 'exclusive' },
      async () => {
        acquired = true;
        if (timer) clearTimeout(timer);
        // A round that finished while we waited may have marked it agreed.
        voidAgreement();
        return run();
      },
    );
  } catch (error) {
    if (acquired) throw error;
    // The lock was not granted in time: restore anyway (the agreement is
    // void; the round that holds the lock notices it, R4H).
    return run();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

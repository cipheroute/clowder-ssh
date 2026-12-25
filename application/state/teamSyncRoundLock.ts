/**
 * Cross-window lock for one team sync round (fork: Clowder team sync).
 *
 * The settings window and the main window each own a team CloudSyncManager,
 * so the in-window guard in runTeamSync cannot stop both from running a round
 * at once. A Web Lock with a fork-specific name serializes rounds across
 * windows: background rounds give up when another window holds the lock,
 * manual rounds wait for it. The name differs from the managers' own locks,
 * so a round can still call into its manager without deadlocking.
 */

export const TEAM_SYNC_ROUND_LOCK_NAME = 'netcatty-team-sync-round';

/** The subset of `navigator.locks` used here (injectable for tests). */
export interface TeamSyncRoundLockManager {
  request<T>(
    name: string,
    options: { mode: 'exclusive'; ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<T>,
  ): Promise<T>;
}

/** `navigator.locks`, or undefined without the Web Locks API (node tests). */
export const getTeamSyncRoundLockManager = (): TeamSyncRoundLockManager | undefined => {
  if (typeof navigator === 'undefined') return undefined;
  return (navigator as Navigator & { locks?: TeamSyncRoundLockManager }).locks;
};

const defaultLockManager = getTeamSyncRoundLockManager;

/**
 * Run `task` while holding the team round lock.
 *
 * - `wait: false` (background rounds): when another window holds the lock,
 *   `onBusy` runs instead and the task is skipped.
 * - `wait: true` (manual rounds): wait for the lock.
 * - Without the Web Locks API (node tests) the task runs unguarded; the
 *   in-window guard in runTeamSync still applies.
 */
export async function withTeamSyncRoundLock<T>(
  options: { wait: boolean; onBusy: () => T },
  task: () => Promise<T>,
  lockManager: TeamSyncRoundLockManager | null | undefined = defaultLockManager(),
): Promise<T> {
  if (!lockManager || typeof lockManager.request !== 'function') return task();
  return lockManager.request(
    TEAM_SYNC_ROUND_LOCK_NAME,
    options.wait ? { mode: 'exclusive' } : { mode: 'exclusive', ifAvailable: true },
    async (lock) => {
      if (!lock) return options.onBusy();
      return task();
    },
  );
}

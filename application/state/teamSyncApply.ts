/**
 * Apply a team sync result through the existing vault importer (fork: clowder
 * team sync).
 *
 * Shared by the main-window runner (AppSideEffects) and the manual "Sync now"
 * button in the settings window, so both apply the team slice the same way:
 * behind a protective local backup (reason 'before_team_sync': its own cap of
 * the newest five, outside the personal retention), through the regular full-replace vault
 * import, without settings, notes, known hosts, port forwarding or plugin
 * data (a TeamSyncApplyResult never carries them).
 *
 * Unlike a personal cloud apply, local items are NOT sanitized: the result
 * holds this device's own vault (personal entities included) and any secret
 * this session could not decrypt must stay enc:v1 ciphertext, exactly as the
 * vault keeps it. Remote team items were already stripped of device-bound
 * ciphertext by the team round before they reached this result.
 */
import type { Host } from '../../domain/models';
import { retainLocalHostLastConnectedAt, type SyncPayload } from '../../domain/sync';
import type { TeamSyncApplyResult } from '../../domain/teamSync';
import { applyProtectedSyncPayload } from '../localVaultBackups';
// Fork (clowder projects): one vault replace lock and compare-and-set (3.23).
import type { TeamSyncApplyContext } from './teamSyncRound';
import { noteVaultReplaceStarted, VaultDataChangedError, withVaultReplaceLock } from './projects/vaultReplace';

export interface TeamSyncApplyDependencies {
  /** Full local payload for the protective backup taken before applying. */
  buildPreApplyPayload: () => SyncPayload | Promise<SyncPayload>;
  importVaultData: (data: string) => void | Promise<void>;
  /** Hosts currently loaded in this window (host import bookkeeping). */
  currentHosts: Host[];
  translateProtectiveBackupFailure: (message: string) => string;
  /**
   * Fork (clowder projects): what the round passed with the result (3.23):
   * the compare-and-set check, run under the vault replace lock after the
   * protective backup and right before the import, and the backup scope of a
   * `p…` project (5.2). Without it the result is applied as in 1.0.0.
   */
  context?: TeamSyncApplyContext;
}

/** Injectable implementation (tests). */
export interface TeamSyncApplyImplementation {
  applyProtectedSyncPayload: typeof applyProtectedSyncPayload;
  /** Fork (clowder projects): the `clowder-vault-replace` lock (default: Web Locks). */
  withVaultReplaceLock?: typeof withVaultReplaceLock;
}

const defaultImplementation: TeamSyncApplyImplementation = {
  applyProtectedSyncPayload,
};

/**
 * The vault import object for a team result: the same collections and host
 * bookkeeping as a personal cloud apply (this device's Recently Connected
 * timestamps are kept), but no credential stripping.
 */
export function buildTeamVaultImport(
  result: TeamSyncApplyResult,
  currentHosts: Host[] | undefined,
): TeamSyncApplyResult {
  return {
    hosts: retainLocalHostLastConnectedAt(result.hosts, currentHosts) ?? result.hosts,
    keys: result.keys,
    identities: result.identities,
    proxyProfiles: result.proxyProfiles,
    snippets: result.snippets,
    customGroups: result.customGroups,
    snippetPackages: result.snippetPackages,
    groupConfigs: result.groupConfigs,
  };
}

export function applyTeamSyncResult(
  result: TeamSyncApplyResult,
  dependencies: TeamSyncApplyDependencies,
  implementation: TeamSyncApplyImplementation = defaultImplementation,
): Promise<void> {
  // Fork (clowder projects, 3.23): under `clowder-vault-replace` (shared with
  // the personal sync applies); a vault that changed since the round read it
  // is not overwritten — the import is skipped (the backup stays, harmless)
  // and the round ends with 'staleData'.
  const { context } = dependencies;
  const withLock = implementation.withVaultReplaceLock ?? withVaultReplaceLock;
  return withLock(async () => {
    let stale = false;
    await implementation.applyProtectedSyncPayload({
      buildPreApplyPayload: dependencies.buildPreApplyPayload,
      // BK1: team pulls keep their own few backups; they never evict the
      // user's restore points from the personal retention. Fork (clowder
      // projects, A2c, 6.1 M3): the Freedom migration's backup
      // «Перед переходом на проекты» is in the personal queue instead.
      backupReason: context?.backupReason ?? 'before_team_sync',
      ...(context?.backupScope && !context.backupReason ? { backupScope: context.backupScope } : {}),
      applyPayload: () => {
        if (context?.compareAndSet && !context.compareAndSet.isUnchanged()) {
          stale = true;
          return Promise.resolve();
        }
        // Fork (clowder projects, A2e, 3.22): a personal apply after this one waits until the window shows it.
        noteVaultReplaceStarted();
        return Promise.resolve(dependencies.importVaultData(
          JSON.stringify(buildTeamVaultImport(result, dependencies.currentHosts)),
        ));
      },
      translateProtectiveBackupFailure: dependencies.translateProtectiveBackupFailure,
    });
    if (stale) throw new VaultDataChangedError();
  });
}

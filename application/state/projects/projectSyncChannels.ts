/**
 * Sync channels of this window (fork: Clowder projects,
 * docs/clowder/projects-design.md 5.1, 10.2 A1c).
 *
 * Binds the pure channel description (`resolveSyncVault` in
 * domain/syncVault.ts) to this window's storage, for the sync managers:
 * - which channel a vault id names (`p…` ids through the registry
 *   `clowder_projects_v1`; an unknown id is refused, never personal);
 * - the device-local `{ groupPath, joinDisabled }` of a project channel,
 *   read from that project's own key.
 *
 * The personal channel and Freedom (`team`) are constants: they never
 * depend on the registry, so both work exactly as in 1.0.0 also before M0,
 * after leaving, and with a registry this version cannot read.
 */

import {
  readClowderProjectsRegistry,
  type ClowderProjectsRegistry,
} from '../../../domain/clowderProjects';
import {
  PERSONAL_SYNC_VAULT_ID,
  resolveSyncVault,
  TEAM_SYNC_VAULT_ID,
  type SyncVaultChannel,
} from '../../../domain/syncVault';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';
import {
  normalizeTeamSyncConfig,
  readTeamSyncConfig,
  type TeamSyncConfig,
} from '../../../infrastructure/services/teamSyncConfig';

/** The registry as stored in this window; null when missing or unreadable. */
export function readLocalClowderProjectsRegistry(): ClowderProjectsRegistry | null {
  if (typeof globalThis.localStorage === 'undefined') return null;
  const read = readClowderProjectsRegistry({
    readString: (key) => localStorageAdapter.readString(key),
    // Reading never writes.
    writeString: () => false,
  });
  return read.status === 'ok' ? read.registry : null;
}

/**
 * The channel `vaultId` names in this window, or throws
 * `SyncVaultResolveError` (malformed id, `p…` id without exactly one usable
 * bucket entry in the registry, registry missing or unreadable).
 */
export function resolveLocalSyncVaultChannel(vaultId: unknown): SyncVaultChannel {
  if (vaultId === PERSONAL_SYNC_VAULT_ID || vaultId === TEAM_SYNC_VAULT_ID) {
    return resolveSyncVault(vaultId, null);
  }
  return resolveSyncVault(vaultId, readLocalClowderProjectsRegistry());
}

/**
 * The device-local team sync config of a project channel, read at operation
 * time. Freedom: the 1.0.0 reader (`netcatty_team_sync_config_v1`, with its
 * cache and listeners), unchanged. A `p…` project: its own key
 * `clowder_project_local_v1:<id>::team_sync_config_v1`, never Freedom's.
 * The personal channel has none.
 */
export function readProjectTeamSyncConfig(channel: SyncVaultChannel): TeamSyncConfig {
  if (channel.kind !== 'project' || !channel.teamSyncConfigStorageKey) {
    throw new Error('The personal sync channel has no team sync configuration');
  }
  if (channel.isFreedom) return readTeamSyncConfig();
  if (typeof globalThis.localStorage === 'undefined') return normalizeTeamSyncConfig(null);
  return normalizeTeamSyncConfig(localStorageAdapter.read<unknown>(channel.teamSyncConfigStorageKey));
}

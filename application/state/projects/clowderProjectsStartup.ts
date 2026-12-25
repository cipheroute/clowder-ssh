/**
 * Projects registry at start (fork: Clowder projects,
 * docs/clowder/projects-design.md 6.1 M0).
 *
 * Binds the pure registry (`domain/clowderProjects.ts`) to
 * `localStorageAdapter` and runs M0 once per start in the main window:
 * Freedom, the 1.0.0 team channel, joins the registry when it is set up on
 * this device. M0 needs no password, reads only device-local keys and writes
 * only `clowder_projects_v1`; vault data, the team channel and personal sync
 * are not touched.
 */

import { providerConnectionStorageKey } from '../../../domain/cloudProviderIds';
import {
  planClowderProjectsM0,
  readClowderProjectsRegistry,
  writeClowderProjectsRegistry,
  FREEDOM_PROJECT_ID,
  type ClowderProjectsM0Outcome,
  type ClowderProjectsStoragePort,
  type FreedomSetupProbe,
} from '../../../domain/clowderProjects';
import { SYNC_STORAGE_KEYS } from '../../../domain/sync';
import { resolveSyncVault, syncVaultChannelStorageKey } from '../../../domain/syncVault';
import {
  LOCAL_STORAGE_ADAPTER_CHANGED_EVENT,
  localStorageAdapter,
} from '../../../infrastructure/persistence/localStorageAdapter';
import { normalizeTeamSyncConfig } from '../../../infrastructure/services/teamSyncConfig';

/** The registry storage of this window (`localStorageAdapter`). */
export const localClowderProjectsStorage: ClowderProjectsStoragePort = {
  readString: (key) => localStorageAdapter.readString(key),
  writeString: (key, value) => localStorageAdapter.writeString(key, value),
};

const parseStored = (raw: string | null): unknown => {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

/**
 * A stored provider connection with credentials or config, the rule the
 * sync manager itself uses when it loads it (`loadProviderConnectionImpl`).
 * A disconnected provider keeps only `{ provider, status }`.
 */
const hasProviderCredentials = (value: unknown): boolean =>
  Boolean(value) && typeof value === 'object'
  && (
    (value as { tokens?: unknown }).tokens != null
    || Object.prototype.hasOwnProperty.call(value, 'config')
  );

/**
 * Is Freedom set up on this device (6.1 M0)? A group is chosen, or the team
 * sync manager (`netcatty_team_v1::…`) holds a provider connection or a
 * master key. The personal channel's keys never count.
 */
export function probeFreedomSetup(storage: ClowderProjectsStoragePort): FreedomSetupProbe {
  const freedom = resolveSyncVault(FREEDOM_PROJECT_ID, null);
  const config = normalizeTeamSyncConfig(parseStored(storage.readString(freedom.teamSyncConfigStorageKey!)));
  const managerValue = (key: string): unknown =>
    parseStored(storage.readString(syncVaultChannelStorageKey(freedom, key)));
  const hasMasterKey = Boolean(managerValue(SYNC_STORAGE_KEYS.MASTER_KEY_CONFIG));
  const hasProvider = freedom.builtinProviders.some((provider) =>
    hasProviderCredentials(managerValue(providerConnectionStorageKey(provider))));
  return {
    configured: Boolean(config.groupPath) || hasMasterKey || hasProvider,
    groupPath: config.groupPath,
  };
}

/** Run M0 once against `storage`. */
export function runClowderProjectsM0(
  storage: ClowderProjectsStoragePort = localClowderProjectsStorage,
  now: number = Date.now(),
): ClowderProjectsM0Outcome {
  const read = readClowderProjectsRegistry(storage);
  // An unreadable registry is never written over; no need to probe.
  if (read.status === 'unreadable') return 'registryUnreadable';
  const plan = planClowderProjectsM0(read, probeFreedomSetup(storage), now);
  if (!plan.next) return plan.outcome;
  return writeClowderProjectsRegistry(storage, plan.next) ? plan.outcome : 'writeFailed';
}

/**
 * M0 at app start (main window). Never throws: a failure only means the next
 * start tries again; personal sync and Freedom never depend on the registry.
 */
export function runClowderProjectsStartup(
  storage: ClowderProjectsStoragePort = localClowderProjectsStorage,
  now: () => number = Date.now,
): ClowderProjectsM0Outcome | null {
  try {
    const outcome = runClowderProjectsM0(storage, now());
    if (outcome === 'registryUnreadable' || outcome === 'writeFailed') {
      console.warn(`[Clowder projects] M0: ${outcome}`);
    }
    return outcome;
  } catch (error) {
    console.warn('[Clowder projects] M0 failed:', error);
    return null;
  }
}

/**
 * Fork fix (live-4): M0 again when Freedom's group is chosen or adopted
 * after start (Settings → Команда, or the round joining from the team
 * file), in this window or another one, so a device that joins Freedom
 * does not wait for a restart. Only a stored group counts: then M0 names
 * Freedom after it, as at a start after joining. M0 is idempotent: with
 * Freedom in the registry (or in `left`) nothing is written.
 */
export function watchFreedomGroupForM0(
  target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
  storage: ClowderProjectsStoragePort = localClowderProjectsStorage,
  now: () => number = Date.now,
): () => void {
  const configKey = resolveSyncVault(FREEDOM_PROJECT_ID, null).teamSyncConfigStorageKey!;
  const handle = (event: Event) => {
    const key = event.type === 'storage'
      ? (event as StorageEvent).key
      : (event as CustomEvent<{ key?: string } | null>).detail?.key;
    if (key !== configKey) return;
    try {
      if (!probeFreedomSetup(storage).groupPath) return;
    } catch {
      return;
    }
    runClowderProjectsStartup(storage, now);
  };
  target.addEventListener('storage', handle);
  target.addEventListener(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, handle);
  return () => {
    target.removeEventListener('storage', handle);
    target.removeEventListener(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, handle);
  };
}

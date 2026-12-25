/**
 * Fork (clowder server, B4): what the card and the page of a server project
 * show — its server account, role, the last sync, whether a round runs, the
 * versions kept for rule K and the problem of the last pull. Live: this
 * window's writes and the other windows'.
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { findClowderProjectEntry, type ClowderProjectId, type ClowderServerProjectLink } from '../../../domain/clowderProjects';
import {
  LOCAL_STORAGE_ADAPTER_CHANGED_EVENT,
  localStorageAdapter,
} from '../../../infrastructure/persistence/localStorageAdapter';
import { useServerAccounts } from '../clowderServer/serverAccountsStore';
import { readLocalClowderProjectsRegistry, resolveLocalSyncVaultChannel } from './projectSyncChannels';
import {
  readServerProjectConflicts,
  readServerProjectProblem,
  type ServerProjectConflict,
  type ServerProjectProblem,
} from './serverProjectConflicts';
import { getServerProjectManager, SERVER_LAST_SYNC_STORAGE_NAME } from './serverProjectManager';

export interface ServerProjectState {
  server: ClowderServerProjectLink | null;
  /** The account's server address and name here (null: no account for it on this device). */
  account: { url: string; username: string; needsLogin: boolean } | null;
  lastSyncAt: number | null;
  syncing: boolean;
  conflicts: ServerProjectConflict[];
  problem: ServerProjectProblem | null;
  /** Read the kept conflicts again (after an answer). */
  reloadConflicts: () => void;
}

const subscribeStorage = (listener: () => void) => {
  window.addEventListener('storage', listener);
  window.addEventListener(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, listener);
  return () => {
    window.removeEventListener('storage', listener);
    window.removeEventListener(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, listener);
  };
};

function readSnapshot(projectId: ClowderProjectId): string {
  try {
    const entry = findClowderProjectEntry(readLocalClowderProjectsRegistry(), projectId);
    const channel = resolveLocalSyncVaultChannel(projectId);
    const lastSync = localStorageAdapter.read<unknown>(`${channel.managerStoragePrefix}${SERVER_LAST_SYNC_STORAGE_NAME}`);
    return JSON.stringify({
      server: entry?.status === 'server' ? entry.project.server : null,
      lastSyncAt: typeof lastSync === 'number' ? lastSync : null,
      problem: readServerProjectProblem(projectId),
      conflictsKey: localStorageAdapter.readString(`clowder_project_local_v1:${projectId}::server_conflicts_v1`) ?? '',
    });
  } catch {
    return JSON.stringify({ server: null, lastSyncAt: null, problem: null, conflictsKey: '' });
  }
}

export function useServerProjectState(projectId: ClowderProjectId): ServerProjectState {
  const read = useCallback(() => readSnapshot(projectId), [projectId]);
  const raw = useSyncExternalStore(subscribeStorage, read, read);
  const snapshot = useMemo(() => JSON.parse(raw) as {
    server: ClowderServerProjectLink | null;
    lastSyncAt: number | null;
    problem: ServerProjectProblem | null;
    conflictsKey: string;
  }, [raw]);
  const { accounts } = useServerAccounts();
  const account = useMemo(() => {
    const found = snapshot.server ? accounts.find((entry) => entry.serverId === snapshot.server?.serverId) : undefined;
    return found ? { url: found.url, username: found.username, needsLogin: found.needsLogin } : null;
  }, [accounts, snapshot.server]);

  const manager = useMemo(() => {
    try {
      return getServerProjectManager(resolveLocalSyncVaultChannel(projectId));
    } catch {
      return null;
    }
  }, [projectId]);
  const [syncing, setSyncing] = useState(() => manager?.getState().syncState === 'SYNCING');
  useEffect(() => {
    if (!manager) return undefined;
    const update = () => setSyncing(manager.getState().syncState === 'SYNCING');
    update();
    return manager.subscribeToStateChanges(update);
  }, [manager]);

  const [conflicts, setConflicts] = useState<ServerProjectConflict[]>([]);
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void readServerProjectConflicts(projectId).then((items) => {
      if (!cancelled) setConflicts(items);
    });
    return () => {
      cancelled = true;
    };
  }, [projectId, snapshot.conflictsKey, reloads]);
  const reloadConflicts = useCallback(() => setReloads((count) => count + 1), []);

  return {
    server: snapshot.server,
    account,
    lastSyncAt: snapshot.lastSyncAt,
    syncing,
    conflicts,
    problem: snapshot.problem,
    reloadConflicts,
  };
}

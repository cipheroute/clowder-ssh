/**
 * Fork (clowder server): the window's list of server accounts
 * (docs/clowder/server-design.md 9). The main process owns the accounts; this
 * store mirrors its public list for every component and turns a missing
 * bridge or a thrown IPC error into an ordinary error answer.
 */
import { useEffect, useSyncExternalStore } from 'react';

import type { ClowderServerAccount, ClowderServerError, ClowderServerFailure, ClowderServerResult } from '../../../domain/clowderServer/accounts';
import { netcattyBridge } from '../../../infrastructure/services/netcattyBridge';

export interface ServerAccountsSnapshot {
  accounts: ClowderServerAccount[];
  loaded: boolean;
  error?: ClowderServerError;
}

type ServerMethods = {
  [K in keyof NetcattyBridge as K extends `clowderServer${string}` ? K : never]-?: NonNullable<NetcattyBridge[K]>;
};
type MethodName = keyof ServerMethods;
type BridgeLike = Partial<ServerMethods> | undefined;

export function createServerAccountsStore(getBridge: () => BridgeLike) {
  let snapshot: ServerAccountsSnapshot = { accounts: [], loaded: false };
  const listeners = new Set<() => void>();
  const set = (next: ServerAccountsSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };

  async function call<K extends MethodName>(
    name: K,
    ...args: Parameters<ServerMethods[K]>
  ): Promise<Awaited<ReturnType<ServerMethods[K]>> | ClowderServerFailure> {
    const fn = getBridge()?.[name] as ((...a: unknown[]) => Promise<unknown>) | undefined;
    if (!fn) return { ok: false, error: { code: 'bridge_unavailable' } };
    try {
      return (await fn(...args)) as Awaited<ReturnType<ServerMethods[K]>>;
    } catch {
      return { ok: false, error: { code: 'unknown' } };
    }
  }

  async function refresh(): Promise<void> {
    const res = (await call('clowderServerList')) as ClowderServerResult<{ accounts: ClowderServerAccount[] }>;
    if ('error' in res) set({ accounts: snapshot.accounts, loaded: true, error: res.error });
    else set({ accounts: res.accounts, loaded: true });
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    refresh,
    call,
  };
}

/** The store of this window. */
export const serverAccountsStore = createServerAccountsStore(() => netcattyBridge.get());

export function useServerAccounts(): ServerAccountsSnapshot & { refresh: () => Promise<void> } {
  const snap = useSyncExternalStore(serverAccountsStore.subscribe, serverAccountsStore.getSnapshot, serverAccountsStore.getSnapshot);
  useEffect(() => {
    if (!serverAccountsStore.getSnapshot().loaded) void serverAccountsStore.refresh();
  }, []);
  return { ...snap, refresh: serverAccountsStore.refresh };
}

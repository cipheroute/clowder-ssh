/**
 * Fork (clowder server): the window's list of server accounts — loaded from
 * the bridge, shared by every component, refreshed after each action.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createServerAccountsStore } from './serverAccountsStore.ts';

const acc = (id: string) => ({
  serverId: id, url: `https://${id}.example.com`, accountId: 'a'.repeat(32), username: 'ivan', displayName: 'Иван',
  serverRole: 'user' as const, canCreateProjects: false, instanceId: 'i'.repeat(32), serverVersion: '0.3.0',
  deviceName: 'Clowder · macOS', addedAt: 1, needsLogin: false, pendingKeys: 0,
  recoveryUnconfirmed: false, rejoinNeeded: 0,
});

test('refresh loads the list and tells every subscriber', async () => {
  const store = createServerAccountsStore(() => ({ clowderServerList: async () => ({ ok: true, accounts: [acc('sabcdefghijklmno')] }) }));
  let calls = 0;
  const off = store.subscribe(() => calls++);
  assert.deepEqual(store.getSnapshot(), { accounts: [], loaded: false });
  await store.refresh();
  assert.equal(calls, 1);
  assert.equal(store.getSnapshot().loaded, true);
  assert.equal(store.getSnapshot().accounts[0].serverId, 'sabcdefghijklmno');
  off();
  await store.refresh();
  assert.equal(calls, 1);
});

test('no bridge (a browser build) and a failed list are errors, the old list is kept', async () => {
  const none = createServerAccountsStore(() => undefined);
  await none.refresh();
  assert.deepEqual(none.getSnapshot(), { accounts: [], loaded: true, error: { code: 'bridge_unavailable' } });

  let fail = false;
  const store = createServerAccountsStore(() => ({
    clowderServerList: async () => (fail ? { ok: false as const, error: { code: 'store_unreadable' } } : { ok: true as const, accounts: [acc('sabcdefghijklmno')] }),
  }));
  await store.refresh();
  fail = true;
  await store.refresh();
  assert.equal(store.getSnapshot().accounts.length, 1);
  assert.deepEqual(store.getSnapshot().error, { code: 'store_unreadable' });
});

test('call(): a missing bridge method is an answer, not a throw; a thrown IPC error too', async () => {
  const store = createServerAccountsStore(() => ({
    clowderServerDevices: async () => { throw new Error('ipc broke'); },
  }));
  assert.deepEqual(await store.call('clowderServerLogin', { url: 'https://x.y', username: 'a', password: 'p', deviceName: 'd' }),
    { ok: false, error: { code: 'bridge_unavailable' } });
  assert.deepEqual(await store.call('clowderServerDevices', { serverId: 'sabcdefghijklmno' }), { ok: false, error: { code: 'unknown' } });
});

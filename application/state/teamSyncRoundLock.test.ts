import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TEAM_SYNC_ROUND_LOCK_NAME,
  withTeamSyncRoundLock,
  type TeamSyncRoundLockManager,
} from './teamSyncRoundLock.ts';

/** Minimal exclusive Web Locks fake: one holder per name, FIFO waiters. */
function createFakeLockManager() {
  const held = new Set<string>();
  const waiters = new Map<string, Array<() => void>>();
  const requests: Array<{ name: string; ifAvailable: boolean }> = [];
  const release = (name: string) => {
    const next = waiters.get(name)?.shift();
    if (next) next();
    else held.delete(name);
  };
  const manager: TeamSyncRoundLockManager = {
    async request(name, options, callback) {
      requests.push({ name, ifAvailable: options.ifAvailable === true });
      if (held.has(name)) {
        if (options.ifAvailable) return callback(null);
        await new Promise<void>((resolve) => {
          const queue = waiters.get(name) ?? [];
          queue.push(resolve);
          waiters.set(name, queue);
        });
      } else {
        held.add(name);
      }
      try {
        return await callback({ name });
      } finally {
        release(name);
      }
    },
  };
  return { manager, requests };
}

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test('background rounds give up while another window holds the team round lock', async () => {
  const { manager, requests } = createFakeLockManager();
  const gate = deferred();
  const order: string[] = [];

  const first = withTeamSyncRoundLock(
    { wait: true, onBusy: () => 'busy' },
    async () => {
      order.push('first:start');
      await gate.promise;
      order.push('first:end');
      return 'first';
    },
    manager,
  );
  await Promise.resolve();

  const background = await withTeamSyncRoundLock(
    { wait: false, onBusy: () => 'busy' },
    async () => {
      order.push('background');
      return 'ran';
    },
    manager,
  );
  assert.equal(background, 'busy');

  gate.resolve();
  assert.equal(await first, 'first');
  assert.deepEqual(order, ['first:start', 'first:end']);
  assert.deepEqual(requests, [
    { name: TEAM_SYNC_ROUND_LOCK_NAME, ifAvailable: false },
    { name: TEAM_SYNC_ROUND_LOCK_NAME, ifAvailable: true },
  ]);
});

test('manual rounds wait for the lock instead of skipping', async () => {
  const { manager } = createFakeLockManager();
  const gate = deferred();
  const order: string[] = [];

  const first = withTeamSyncRoundLock(
    { wait: false, onBusy: () => 'busy' },
    async () => {
      order.push('auto:start');
      await gate.promise;
      order.push('auto:end');
      return 'auto';
    },
    manager,
  );
  await Promise.resolve();

  const manual = withTeamSyncRoundLock(
    { wait: true, onBusy: () => 'busy' },
    async () => {
      order.push('manual');
      return 'manual';
    },
    manager,
  );
  await Promise.resolve();
  assert.deepEqual(order, ['auto:start']);

  gate.resolve();
  assert.equal(await first, 'auto');
  assert.equal(await manual, 'manual');
  assert.deepEqual(order, ['auto:start', 'auto:end', 'manual']);
});

test('the lock is released when a round throws', async () => {
  const { manager } = createFakeLockManager();
  await assert.rejects(
    withTeamSyncRoundLock(
      { wait: true, onBusy: () => 'busy' },
      async () => {
        throw new Error('boom');
      },
      manager,
    ),
    /boom/,
  );
  const next = await withTeamSyncRoundLock(
    { wait: false, onBusy: () => 'busy' },
    async () => 'ran',
    manager,
  );
  assert.equal(next, 'ran');
});

test('without the Web Locks API the round runs unguarded', async () => {
  let ran = 0;
  const result = await withTeamSyncRoundLock(
    { wait: false, onBusy: () => 'busy' },
    async () => {
      ran += 1;
      return 'ran';
    },
    null,
  );
  assert.equal(result, 'ran');
  assert.equal(ran, 1);
});

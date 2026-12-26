/**
 * A full vault restore voids the team agreement first, under the team round
 * lock (fork: Clowder team sync, fix6 R4).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      clear: () => store.clear(),
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      key: (index: number) => [...store.keys()][index] ?? null,
      get length() {
        return store.size;
      },
    },
  });
}

const cfg = await import('../../infrastructure/services/teamSyncConfig.ts');
const { withTeamSyncRestoreGuard } = await import('./teamSyncRestore.ts');
const { TEAM_SYNC_ROUND_LOCK_NAME } = await import('./teamSyncRoundLock.ts');

test('fix6 R4 (RUN5-RST): a restore voids the agreement, waits for the team round lock, voids again under it and only then applies the restored vault', async () => {
  cfg.setTeamSyncGroupPath('Freedom');
  const agreed = () => cfg.writeTeamSyncAgreement({
    groupPath: 'Freedom', agreed: true, privateIds: { hosts: ['p1'], snippets: [] }, renamedFrom: null,
  });
  agreed();
  const events: string[] = [];
  let held = false;
  const lockManager = {
    async request<T>(name: string, options: { mode: 'exclusive'; ifAvailable?: boolean; signal?: AbortSignal }, callback: (lock: unknown) => Promise<T>) {
      events.push(`lock ${name} wait=${!options.ifAvailable} agreed=${cfg.readTeamSyncAgreement().agreed}`);
      // A round in another window finishes (and marks the record agreed) before the lock is granted.
      agreed();
      held = true;
      try {
        return await callback({ name });
      } finally {
        held = false;
        events.push('unlock');
      }
    },
  };
  const result = await withTeamSyncRestoreGuard(async () => {
    events.push(`apply agreed=${cfg.readTeamSyncAgreement().agreed} locked=${held}`);
    return 'restored';
  }, { lockManager });
  assert.equal(result, 'restored');
  assert.deepEqual(events, [`lock ${TEAM_SYNC_ROUND_LOCK_NAME} wait=true agreed=false`, 'apply agreed=false locked=true', 'unlock']);
  assert.deepEqual(cfg.readTeamSyncAgreement(), { groupPath: 'Freedom', agreed: false, privateIds: { hosts: ['p1'], snippets: [] }, renamedFrom: null });

  // A failed apply keeps the void (the safe side) and rethrows.
  agreed();
  await assert.rejects(withTeamSyncRestoreGuard(async () => {
    throw new Error('backup unavailable');
  }, { lockManager }), /backup unavailable/);
  assert.equal(cfg.readTeamSyncAgreement().agreed, false);

  // A round that hangs on the network does not block the restore for ever.
  agreed();
  const hung = {
    request<T>(_name: string, options: { signal?: AbortSignal }) {
      return new Promise<T>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    },
  };
  const late = await withTeamSyncRestoreGuard(async () => `applied agreed=${cfg.readTeamSyncAgreement().agreed}`, { lockManager: hung, waitMs: 10 });
  assert.equal(late, 'applied agreed=false');
  // Without the Web Locks API (node): void, then apply.
  agreed();
  assert.equal(await withTeamSyncRestoreGuard(async () => cfg.readTeamSyncAgreement().agreed, { lockManager: null }), false);
});

test('fix7 R4H: every restore counts the restore epoch up (also when nothing is agreed or no group is set), so a round in flight notices it', async () => {
  cfg.setTeamSyncGroupPath('Freedom');
  cfg.writeTeamSyncAgreement({ groupPath: 'Freedom', agreed: false, privateIds: { hosts: [], snippets: [] }, renamedFrom: null });
  const before = cfg.readTeamSyncRestoreEpoch();
  const record = cfg.readTeamSyncAgreement();
  await withTeamSyncRestoreGuard(async () => undefined, { lockManager: null });
  assert.equal(cfg.readTeamSyncRestoreEpoch(), before + 1);
  assert.deepEqual(cfg.readTeamSyncAgreement(), record, 'an already void record keeps its content');
  cfg.setTeamSyncGroupPath(null);
  await withTeamSyncRestoreGuard(async () => undefined, { lockManager: null });
  assert.equal(cfg.readTeamSyncRestoreEpoch(), before + 2);
});

test('fix7 V6-R4u: a replacement inside a guarded restore (one guard inside another) voids again but does not wait for the round lock a second time', async () => {
  cfg.setTeamSyncGroupPath('Freedom');
  let requests = 0;
  const lockManager = {
    async request<T>(_name: string, _options: unknown, callback: (lock: unknown) => Promise<T>) {
      requests += 1;
      if (requests > 1) return new Promise<T>(() => undefined); // a second request would wait for ever
      return callback({});
    },
  };
  const result = await withTeamSyncRestoreGuard(async () => {
    cfg.writeTeamSyncAgreement({ groupPath: 'Freedom', agreed: true, privateIds: { hosts: [], snippets: [] }, renamedFrom: null });
    return withTeamSyncRestoreGuard(async () => `inner agreed=${cfg.readTeamSyncAgreement().agreed}`, { lockManager });
  }, { lockManager });
  assert.equal(result, 'inner agreed=false');
  assert.equal(requests, 1);
});

test('fix7 V6-R4u: every full-vault replacement of personal sync that can include the team group voids the team agreement first (restore guard); the personal apply itself is unchanged', () => {
  const settings = readFileSync(new URL('../../components/CloudSyncSettings.tsx', import.meta.url), 'utf8');
  // "Use cloud version" in the conflict dialog.
  const useRemote = /resolution === 'USE_REMOTE'\) \{([\s\S]*?)toast\.success\(t\('cloudSync\.resolve\.downloaded'\)\)/.exec(settings)?.[1] ?? '';
  assert.match(useRemote, /withRestoreBarrier\(async \(\) => \{\s*\/\/ Fork \(Clowder team sync\)[^\n]*\n(\s*\/\/[^\n]*\n)*\s*await withTeamSyncRestoreGuard\(\(\) => Promise\.resolve\(onApplyPayload\(portableRemote,\s*aiSessionBaseline\)\)\);/);
  // A manual sync whose result is the cloud copy (cloud-wins strategy).
  assert.match(settings, /const applyMerged = \(\) => Promise\.resolve\(onApplyPayload\(portableMerged,\s*payload\.aiSessions \?\? \[\]\)\);\s*await \(result\.action === 'download' \? withTeamSyncRestoreGuard\(applyMerged\) : applyMerged\(\)\);/);
  const autoSync = readFileSync(new URL('./useAutoSync.ts', import.meta.url), 'utf8');
  assert.match(autoSync, /import \{ withTeamSyncRestoreGuard \} from '\.\/teamSyncRestore';/);
  // syncNow: a cloud-wins download (strategy or the download-remote override).
  assert.match(autoSync, /const applyMerged = \(\) => Promise\.resolve\(onApplyPayload\(portableMerged,\s*payload\.aiSessions \?\? \[\]\)\);\s*await \(result\.action === 'download' \? withTeamSyncRestoreGuard\(applyMerged\) : applyMerged\(\)\);/);
  // The empty-vault restore (v1) and the startup cloud-wins download.
  const guardedRemote = autoSync.match(/await withTeamSyncRestoreGuard\(\(\) => Promise\.resolve\(onApplyPayloadRef\.current\(remotePayload,\s*localPayload\.aiSessions \?\? \[\]\)\)\);/g) ?? [];
  assert.equal(guardedRemote.length, 2, 'empty-vault restore and download-remote');
  assert.doesNotMatch(autoSync, /^\s*await Promise\.resolve\(onApplyPayloadRef\.current\(remotePayload(?:,[^)]*)?\)\);/m);
  // The empty-vault restore (v2: the convergent recovery download).
  assert.match(autoSync, /const restored = await withTeamSyncRestoreGuard\(\(\) => syncNowRef\.current\(\{\s*trigger: 'manual',\s*notifyOnFailure,\s*conflictActionOverride: 'download-remote',\s*\}\)\);/);
});

test('fix8 V7-A2: "Send anyway" (force push) of personal sync applies a cloud-wins download through the restore guard; a merge applies as before', () => {
  const dialogs = readFileSync(new URL('../../components/cloud-sync/CloudSyncDialogs.tsx', import.meta.url), 'utf8');
  assert.match(dialogs, /import \{ withTeamSyncRestoreGuard \} from '\.\.\/\.\.\/application\/state\/teamSyncRestore';/);
  const forcePush = /overrideShrink: true,([\s\S]*?)setBlockedFinding\(null\);/.exec(dialogs)?.[1] ?? '';
  assert.match(forcePush, /const applyMerged = \(\) => Promise\.resolve\(onApplyPayload\(portableMerged,\s*localPayload\.aiSessions \?\? \[\]\)\);\s*await \(result\.action === 'download' \? withTeamSyncRestoreGuard\(applyMerged\) : applyMerged\(\)\);/);
  assert.doesNotMatch(forcePush, /^\s*await Promise\.resolve\(onApplyPayload\(portableMerged(?:,[^)]*)?\)\);/m);
});

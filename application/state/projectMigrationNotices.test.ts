/**
 * What the Freedom tab says around the move to projects and its cloud
 * (fork: Clowder projects, docs/clowder/projects-design.md 6.1, 6.2, 3.24;
 * carry-overs of 10.2 A3a), on the real backup service of the main process
 * (electron/bridges/vaultBackupBridge.cjs, in a temp dir), the real
 * protective apply, the real restore guard and the real Freedom config.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import type { SyncPayload } from '../../domain/sync.ts';

const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  },
});

const require = createRequire(import.meta.url);
const vaultBackupBridge = require('../../electron/bridges/vaultBackupBridge.cjs') as {
  createVaultBackupService(options: unknown): {
    createBackup(input: Record<string, unknown>): Promise<unknown>;
    listBackups(): Promise<unknown>;
    readBackup(input: { id: string }): Promise<unknown>;
  };
};
const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clowder-notices-test-'));
test.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
const backups = vaultBackupBridge.createVaultBackupService({
  app: { getPath: () => rootDir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`enc:${value}`, 'utf8'),
    decryptString: (buffer: Buffer) => Buffer.from(buffer).toString('utf8').slice(4),
  },
  shell: { openPath: async () => '' },
});
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    addEventListener: () => {},
    removeEventListener: () => {},
    netcatty: {
      createVaultBackup: (input: Record<string, unknown>) => backups.createBackup(input),
      listVaultBackups: () => backups.listBackups(),
      readVaultBackup: (input: { id: string }) => backups.readBackup(input),
    },
  },
});

const cfg = await import('../../infrastructure/services/teamSyncConfig.ts');
const localVaultBackups = await import('../localVaultBackups.ts');
const notices = await import('./projects/projectNotices.ts');

const MIGRATION_KEY = 'clowder_project_local_v1:team::migration_v1';
const host = (id: string, extra: Record<string, unknown> = {}) => ({
  id, label: id, hostname: `${id}.example`, username: 'root', group: 'Freedom', tags: [], os: 'linux', ...extra,
});
const payloadOf = (hosts: unknown[]): SyncPayload => ({ hosts, keys: [], snippets: [], customGroups: ['Freedom'], syncedAt: 1 } as unknown as SyncPayload);

test('6.1/6.2 the interrupted move: noticed only for the backup «Перед переходом на проекты» and only before migration_v1; the restore voids every agreement, clears the mark, restores the vault', async () => {
  cfg.setTeamSyncGroupPath('Freedom');
  cfg.writeTeamSyncAgreement({ groupPath: 'Freedom', agreed: true, privateIds: { hosts: [], snippets: [] }, renamedFrom: null });
  const beforeMove = payloadOf([host('p-owner', { group: 'Private', identityFileId: 'k1' }), host('f1', { identityFileId: 'k1' })]);
  // M3 took its backup, wrote the hosts, crashed before the keys: the interrupted mark names the backup.
  const backup = await localVaultBackups.createRequiredProtectiveLocalVaultBackup(beforeMove, 'before_project_migration');
  assert.ok(backup);
  store.set('netcatty_vault_apply_in_progress_v1', JSON.stringify({ startedAt: 5, protectiveBackupId: backup.id }));
  assert.ok(localVaultBackups.readInterruptedVaultApply(), 'the interrupted mark');
  assert.deepEqual(notices.readFreedomMigrationState(), { migrated: false, interruptedBackupId: backup.id });
  assert.equal((await notices.findInterruptedMigrationBackup(backup.id))?.reason, 'before_project_migration', '«Переход на проекты прерван»');

  // Another apply's backup (a team pull) is no interrupted move.
  const teamBackup = await localVaultBackups.createRequiredProtectiveLocalVaultBackup(payloadOf([host('x')]), 'before_team_sync');
  assert.equal(await notices.findInterruptedMigrationBackup(teamBackup!.id), null);
  assert.equal(await notices.findInterruptedMigrationBackup(null), null);

  // «Восстановить копию «Перед переходом на проекты»»: the window's local-backup apply.
  let vault: SyncPayload = payloadOf([host('p-owner', { group: 'Private', identityFileId: 'copy-of-k1' })]);
  const epoch = cfg.readTeamSyncRestoreEpoch();
  await notices.restoreMigrationBackup(backup.id, (payload) => localVaultBackups.applyProtectedSyncPayload({
    buildPreApplyPayload: () => vault,
    applyPayload: () => {
      vault = payload;
    },
    translateProtectiveBackupFailure: (message) => message,
  }));
  assert.equal(localVaultBackups.readInterruptedVaultApply(), null, 'the restore clears the mark');
  assert.deepEqual((vault.hosts as Array<{ id: string; identityFileId?: string }>).map((item) => [item.id, item.identityFileId]), [['p-owner', 'k1'], ['f1', 'k1']]);
  assert.equal(cfg.readTeamSyncAgreement().agreed, false, 'P4f: the next round is a union and repeats M1–M3');
  // A new epoch voids every agreement; with navigator.locks (Electron, Node 25) the guard voids once more under the lock.
  assert.ok(cfg.readTeamSyncRestoreEpoch() > epoch, 'the restore starts a new restore epoch');
  assert.deepEqual(notices.readFreedomMigrationState(), { migrated: false, interruptedBackupId: null });

  // With migration_v1 the move is done: no notice, also with an interrupted mark of another apply.
  store.set(MIGRATION_KEY, JSON.stringify({ v: 1, at: 1, copies: 1, skipped: 0 }));
  store.set('netcatty_vault_apply_in_progress_v1', JSON.stringify({ startedAt: 6, protectiveBackupId: backup.id }));
  assert.deepEqual(notices.readFreedomMigrationState(), { migrated: true, interruptedBackupId: null });
  store.delete('netcatty_vault_apply_in_progress_v1');
  store.delete(MIGRATION_KEY);

  // The backup is gone: a clear error, nothing applied.
  let applied = false;
  await assert.rejects(
    notices.restoreMigrationBackup('missing-backup', () => {
      applied = true;
    }),
    { name: 'MigrationBackupMissingError' },
  );
  assert.equal(applied, false);
});

test('6.2 the restore runs under the restore barrier, behind the restore guard, in that order', async () => {
  const calls: string[] = [];
  await notices.restoreMigrationBackup('b1', (payload) => {
    calls.push(`apply:${(payload.hosts as Array<{ id: string }>)[0].id}`);
  }, {
    barrier: async (task) => {
      calls.push('barrier');
      return task();
    },
    read: async (id) => {
      calls.push(`read:${id}`);
      return { backup: { id } as never, payload: payloadOf([host('h1')]) };
    },
    guard: async (apply) => {
      calls.push('guard');
      return apply();
    },
  });
  assert.deepEqual(calls, ['barrier', 'read:b1', 'guard', 'apply:h1']);
});

test('3.24 Freedom banner: refusals against every ready personal cloud; a separate bucket, another provider or a disconnected one is none', () => {
  const s3 = (config: Record<string, unknown>, status = 'connected') => ({ provider: 's3', status, config: { endpoint: 'https://s3.b2.example', region: 'r', secretAccessKey: 's', ...config } });
  const personal = { s3: s3({ bucket: 'owner', prefix: '', accessKeyId: 'P' }), github: { provider: 'github', status: 'connected', tokens: { accessToken: 't' } } };
  const refusals = (team: unknown) => notices.freedomCloudRefusals({ s3: team } as never, personal as never);
  assert.deepEqual(refusals(s3({ bucket: 'owner', prefix: 'team/', accessKeyId: 'T' })), ['s3OverlappingPrefix'], 'the personal file has no prefix: it overlaps');
  assert.deepEqual(refusals(s3({ bucket: 'team', accessKeyId: 'P' })), ['s3SameAccessKey']);
  assert.deepEqual(refusals(s3({ bucket: 'team', accessKeyId: 'T' })), [], 'its own bucket and key: nothing by the settings (the probe asks whether key T opens the personal bucket)');
  assert.deepEqual(refusals(s3({ bucket: 'owner', prefix: '', accessKeyId: 'P' }, 'disconnected')), [], 'not ready');
  const webdav = (username: string) => ({ provider: 'webdav', status: 'connected', config: { endpoint: 'https://dav.example/files', authType: 'basic', username, password: 'x' } });
  assert.deepEqual(notices.freedomCloudRefusals({ webdav: webdav('me') } as never, { webdav: webdav('me') } as never), ['webdavSameLogin']);
  assert.deepEqual(notices.freedomCloudRefusals({ webdav: webdav('team') } as never, { webdav: webdav('me') } as never), []);
  assert.deepEqual(notices.freedomCloudRefusals({ s3: s3({ bucket: 'owner', accessKeyId: 'P' }) } as never, {} as never), [], 'no personal cloud');
});

test('A8 gate4-2 (3.24): the Freedom banner counts a personal cloud as «Создать проект» does — any status while it holds its config (failed, connecting, kept offline); an explicit disconnect drops the config', async () => {
  const { knownCloudOf } = await import('./projects/projectLifecycle.ts');
  const s3 = (config: Record<string, unknown>, status = 'connected') => ({
    provider: 's3', status, config: { endpoint: 'https://s3.b2.example', region: 'r', secretAccessKey: 's', ...config },
  });
  const team = { s3: s3({ bucket: 'team', accessKeyId: 'P' }) };
  for (const status of ['error', 'connecting', 'disconnected']) {
    const personal = { s3: s3({ bucket: 'owner', prefix: '', accessKeyId: 'P' }, status) };
    assert.ok(knownCloudOf(personal.s3 as never, 'netcatty-vault.json'), `create/join counts it (${status})`);
    assert.deepEqual(notices.freedomCloudRefusals(team as never, personal as never), ['s3SameAccessKey'], `the banner counts it too (${status})`);
    const other = { s3: s3({ bucket: 'freedom-team', accessKeyId: 'T' }) };
    assert.equal(notices.freedomProbePairs(other as never, personal as never).length, 1, `and the probe asks (${status})`);
  }
  const dropped = { s3: { provider: 's3', status: 'disconnected' } };
  assert.equal(knownCloudOf(dropped as never, 'netcatty-vault.json'), null);
  assert.deepEqual(notices.freedomCloudRefusals(team as never, dropped as never), [], 'disconnected without its config: none');
  assert.deepEqual(notices.freedomProbePairs(team as never, dropped as never), []);
});

test('3.24 Freedom probe pairs (row 38): every ready Freedom S3 × every ready personal S3; the personal side has no secret; none without S3 on both sides', () => {
  const s3 = (config: Record<string, unknown>, status = 'connected') => ({
    provider: 's3',
    status,
    config: { endpoint: 'https://s3.us-west-004.backblazeb2.com', region: 'us-west-004', secretAccessKey: 'secret', ...config },
  });
  const team = { s3: s3({ bucket: 'freedom-team', accessKeyId: 'TEAMALLBUCKETS', secretAccessKey: 'team-secret' }) };
  const personal = { s3: s3({ bucket: 'owner-personal', prefix: 'vault', accessKeyId: 'PERSONAL', secretAccessKey: 'personal-secret', forcePathStyle: false }) };
  const pairs = notices.freedomProbePairs(team as never, personal as never);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].project.accessKeyId, 'TEAMALLBUCKETS', 'asked with Freedom\'s key');
  assert.equal(pairs[0].project.secretAccessKey, 'team-secret');
  assert.deepEqual(pairs[0].personal, {
    endpoint: 'https://s3.us-west-004.backblazeb2.com', region: 'us-west-004', bucket: 'owner-personal', prefix: 'vault', forcePathStyle: false, allowInsecure: undefined,
  }, 'on the personal server, at the personal bucket and prefix');
  assert.ok(!JSON.stringify(pairs[0].personal).includes('personal-secret') && !JSON.stringify(pairs[0].personal).includes('PERSONAL'), 'no personal credential');
  assert.equal(pairs[0].fileName, 'netcatty-vault.json');
  const webdav = { webdav: { provider: 'webdav', status: 'connected', config: { endpoint: 'https://dav.example/files', authType: 'basic', username: 'me', password: 'x' } } };
  assert.deepEqual(notices.freedomProbePairs(team as never, webdav as never), [], 'the personal cloud is not S3: no probe');
  assert.deepEqual(notices.freedomProbePairs(webdav as never, personal as never), [], 'Freedom is not on S3: no probe');
  assert.deepEqual(notices.freedomProbePairs({ s3: s3({ bucket: 'freedom-team', accessKeyId: 'T' }, 'disconnected') } as never, personal as never), [], 'Freedom not ready');
  assert.deepEqual(notices.freedomProbePairs(team as never, {} as never), [], 'no personal cloud');
});

/**
 * Device-local team sync state per project and the restore of every project
 * (fork: Clowder projects, docs/clowder/projects-design.md 4.2, 5.2, 10.2 A1d).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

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

const cfg = await import('../../../infrastructure/services/teamSyncConfig.ts');
const { withTeamSyncRestoreGuard } = await import('../teamSyncRestore.ts');
const { TEAM_SYNC_ROUND_LOCK_NAME } = await import('../teamSyncRoundLock.ts');
const { resolveSyncVault } = await import('../../../domain/syncVault.ts');
const { projectTeamSyncStateFor } = await import('./projectTeamSyncState.ts');
const { createProjectSyncEnvironment } = await import('./projectSyncEnvironment.ts');

const P_A = 'paaaaaaaaaaaaaaa';
const P_B = 'pbbbbbbbbbbbbbbb';
const P_ORPHAN = 'pccccccccccccccc';
const entry = (id: string) => ({
  id, uid: id, type: 'bucket', name: id, fileName: id === 'team' ? 'netcatty-team-vault.json' : `clowder-project-${id}.json`, createdAt: 1,
});
const registry = { v: 1 as const, projects: [entry('team'), entry(P_A), entry(P_B)] };
const agreementKey = (id: string) => `clowder_project_local_v1:${id}::team_sync_agreement_v1`;
const configKey = (id: string) => `clowder_project_local_v1:${id}::team_sync_config_v1`;
const read = (key: string) => JSON.parse(store.get(key) ?? 'null');

function reset(): void {
  store.clear();
  store.set('clowder_projects_v1', JSON.stringify(registry));
}

test('a p… project keeps its config and agreement under its own keys; Freedom keeps the 1.0.0 ones', () => {
  reset();
  const freedom = projectTeamSyncStateFor(resolveSyncVault('team', registry));
  const projectA = projectTeamSyncStateFor(resolveSyncVault(P_A, registry));
  freedom.setGroupPath('Freedom');
  freedom.writeAgreement({ groupPath: 'Freedom', agreed: true, privateIds: { hosts: [], snippets: [] }, renamedFrom: null });
  projectA.setGroupPath('Infra');
  projectA.writeAgreement({ groupPath: 'Infra', agreed: true, privateIds: { hosts: ['h1'], snippets: [] }, renamedFrom: null });

  assert.deepEqual(read('netcatty_team_sync_config_v1'), { groupPath: 'Freedom', joinDisabled: false });
  assert.equal(read('netcatty_team_sync_agreement_v1').groupPath, 'Freedom');
  assert.deepEqual(read(configKey(P_A)), { groupPath: 'Infra', joinDisabled: false });
  assert.equal(read(agreementKey(P_A)).groupPath, 'Infra');
  assert.deepEqual(projectA.readConfig(), { groupPath: 'Infra', joinDisabled: false });
  assert.equal(projectA.readAgreement().agreed, true);
  assert.deepEqual(freedom.readConfig(), cfg.readTeamSyncConfig());

  // P4a on the project's own keys: another group voids its record only.
  projectA.setGroupPath('Infra2');
  assert.equal(projectA.readAgreement().groupPath, null);
  assert.equal(cfg.readTeamSyncAgreement().agreed, true, "Freedom's record is untouched");
  // "Not selected".
  assert.deepEqual(projectA.setGroupPath(null), { groupPath: null, joinDisabled: true });
  assert.deepEqual(projectA.readConfig(), { groupPath: null, joinDisabled: true });
  assert.deepEqual(cfg.readTeamSyncConfig(), { groupPath: 'Freedom', joinDisabled: false });

  // The round environment of each project reads its own state and the one shared epoch.
  projectA.setGroupPath('Infra');
  const envA = createProjectSyncEnvironment(resolveSyncVault(P_A, registry));
  const envTeam = createProjectSyncEnvironment(resolveSyncVault('team', registry));
  assert.equal(envA.readConfig().groupPath, 'Infra');
  assert.equal(envTeam.readConfig().groupPath, 'Freedom');
  assert.equal(envA.adoptGroupPath('Infra'), 'Infra');
  assert.equal(envA.readRestoreEpoch?.(), cfg.readTeamSyncRestoreEpoch());
  assert.equal(envTeam.readRestoreEpoch?.(), cfg.readTeamSyncRestoreEpoch());
});

test('restore guard voids every project agreement and bumps the shared epoch', async () => {
  reset();
  const agreed = (groupPath: string) => ({
    groupPath, agreed: true, privateIds: { hosts: [`private-${groupPath}`], snippets: [] }, renamedFrom: null, mergeConfirmed: true,
  });
  cfg.setTeamSyncGroupPath('Freedom');
  cfg.writeTeamSyncAgreement(agreed('Freedom'));
  store.set(configKey(P_A), JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
  store.set(agreementKey(P_A), JSON.stringify(agreed('Infra')));
  store.set(agreementKey(P_B), JSON.stringify(agreed('Ops')));
  // A record of a project the registry does not list (unreadable entry, older registry).
  store.set(agreementKey(P_ORPHAN), JSON.stringify(agreed('Lab')));
  const epochBefore = cfg.readTeamSyncRestoreEpoch();
  const otherKeysBefore = new Map([...store].filter(([key]) => !key.endsWith('team_sync_agreement_v1')
    && key !== 'netcatty_team_sync_restore_epoch_v1'));

  const events: string[] = [];
  const lockManager = {
    async request<T>(name: string, _options: unknown, callback: (lock: unknown) => Promise<T>) {
      events.push(`lock ${name}`);
      // A round in another window marks two records agreed again before the lock is granted.
      cfg.writeTeamSyncAgreement(agreed('Freedom'));
      store.set(agreementKey(P_A), JSON.stringify(agreed('Infra')));
      return callback({ name });
    },
  };
  const records = () => [
    cfg.readTeamSyncAgreement(),
    read(agreementKey(P_A)),
    read(agreementKey(P_B)),
    read(agreementKey(P_ORPHAN)),
  ];
  const restored = await withTeamSyncRestoreGuard(async () => {
    events.push('apply');
    for (const record of records()) {
      assert.equal(record.agreed, false, `${record.groupPath} is not agreed while the restore applies`);
      assert.equal(record.mergeConfirmed, undefined, `${record.groupPath} is not merge-confirmed`);
    }
    return 'restored';
  }, { lockManager });
  assert.equal(restored, 'restored');
  assert.deepEqual(events, [`lock ${TEAM_SYNC_ROUND_LOCK_NAME}`, 'apply']);
  // The group, its private ids and a pending rename stay (P4f).
  assert.deepEqual(records().map((record) => [record.groupPath, record.privateIds.hosts]), [
    ['Freedom', ['private-Freedom']],
    ['Infra', ['private-Infra']],
    ['Ops', ['private-Ops']],
    ['Lab', ['private-Lab']],
  ]);
  // One shared epoch, counted up twice (before the lock and under it).
  assert.equal(cfg.readTeamSyncRestoreEpoch(), epochBefore + 2);
  const envA = createProjectSyncEnvironment(resolveSyncVault(P_A, registry));
  assert.equal(envA.readRestoreEpoch?.(), epochBefore + 2, 'a round of P_A sees the restore (R4H)');
  // Nothing else changed (configs, registry).
  for (const [key, value] of otherKeysBefore) assert.equal(store.get(key), value, key);
});

test('restore: a failed write of a project record stops the restore before anything is applied', async () => {
  reset();
  store.set(agreementKey(P_A), JSON.stringify({ groupPath: 'Infra', agreed: true, privateIds: { hosts: [], snippets: [] }, renamedFrom: null }));
  const storage = globalThis.localStorage as unknown as { setItem: (key: string, value: string) => void };
  const realSetItem = storage.setItem;
  storage.setItem = (key: string, value: string) => {
    if (key === agreementKey(P_A)) throw new Error('QuotaExceededError');
    realSetItem(key, value);
  };
  let applied = false;
  try {
    await assert.rejects(withTeamSyncRestoreGuard(async () => {
      applied = true;
    }, { lockManager: null }));
  } finally {
    storage.setItem = realSetItem;
  }
  assert.equal(applied, false);
  assert.equal(read(agreementKey(P_A)).agreed, true);
});

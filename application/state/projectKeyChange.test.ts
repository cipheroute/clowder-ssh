/**
 * The master key of one project changes (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.5, 10.2 A4): MP-9 — with the REAL
 * CloudSyncManager of each project (key setup, encryption, the upload of
 * syncAllProviders, decorate, the stored base) and one in-memory provider
 * adapter per project (its own file).
 *
 * The key of project A changes and A uploads with it: the keys of the
 * managers of B and of Freedom stay byte for byte, B's file stays byte for
 * byte (and opens with B's key), A's file opens only with the new key.
 *
 * Its own file: the managers are process-wide singletons.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { installFakeIndexedDb } = await import('./testSupport/fakeIndexedDb.ts');
const { resetSyncBlobIdbForTests } = await import('../../infrastructure/services/cloudSync/syncBlobIdbStorage.ts');
let fakeIdb = installFakeIndexedDb();

const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    clear: () => {
      store.clear();
      resetSyncBlobIdbForTests();
      fakeIdb.restore();
      fakeIdb = installFakeIndexedDb();
    },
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

const P_A = 'paaaaaaaaaaaaaaa';
const P_B = 'pbbbbbbbbbbbbbbb';
store.set('clowder_projects_v1', JSON.stringify({
  v: 1,
  projects: [
    { id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 },
    { id: P_A, uid: P_A, type: 'bucket', name: 'A', fileName: `clowder-project-${P_A}.json`, createdAt: 2 },
    { id: P_B, uid: P_B, type: 'bucket', name: 'B', fileName: `clowder-project-${P_B}.json`, createdAt: 3 },
  ],
}));
const GROUPS: Record<string, string> = { team: 'Freedom', [P_A]: 'GroupA', [P_B]: 'GroupB' };
store.set('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: GROUPS.team, joinDisabled: false }));
for (const id of [P_A, P_B]) {
  store.set(`clowder_project_local_v1:${id}::team_sync_config_v1`, JSON.stringify({ groupPath: GROUPS[id], joinDisabled: false }));
}

const { getCloudSyncManager } = await import('../../infrastructure/services/CloudSyncManager.ts');
const { EncryptionService } = await import('../../infrastructure/services/EncryptionService.ts');
const teamSync = await import('../../domain/teamSync.ts');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const PREFIX: Record<string, string> = { team: 'netcatty_team_v1::', [P_A]: `clowder_project_v1:${P_A}::`, [P_B]: `clowder_project_v1:${P_B}::` };
const host = (id: string, group: string) => ({ id, label: id, hostname: `${id}.example`, port: 22, username: 'root', group, tags: [], os: 'linux' as const });

/** A real manager of `id` with its own in-memory file. */
async function project(id: string, password: string) {
  const mgr: Any = getCloudSyncManager(id as Any);
  await mgr.decryptionReady;
  const cloud: { file: Any } = { file: null };
  const adapter = {
    isAuthenticated: true,
    accountInfo: null,
    resourceId: `res-${id}`,
    signOut() {},
    async initializeSync() { return `res-${id}`; },
    async upload(file: unknown) { cloud.file = clone(file); return `res-${id}`; },
    async download() { return cloud.file ? clone(cloud.file) : null; },
    async deleteSync() {},
    getTokens() { return null; },
  };
  mgr.getConnectedAdapter = async () => adapter;
  mgr.state.providers.s3 = { ...mgr.state.providers.s3, status: 'connected', config: { bucket: `bucket-${id}` }, resourceId: `res-${id}` };
  mgr.providerDecrypted = { ...(mgr.providerDecrypted ?? {}), s3: true };
  await mgr.setupMasterKey(password);
  const upload = async (hosts: ReturnType<typeof host>[]) => {
    const slice = teamSync.buildTeamPayload({
      hosts, keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [GROUPS[id]], snippetPackages: [], groupConfigs: [],
    }, GROUPS[id]);
    const results = await mgr.syncAllProviders(slice);
    assert.equal([...results.values()].every((result: Any) => result.success), true, `${id}: uploaded`);
  };
  return { mgr, cloud, upload };
}

const keysOf = (id: string) => new Map([...store.entries()].filter(([key]) => key.startsWith(PREFIX[id])));

test('MP-9 a change of A\'s key does not touch the keys of B\'s manager nor B\'s file', async () => {
  const freedom = await project('team', 'freedom-pass-1');
  const a = await project(P_A, 'a-pass-old-1');
  const b = await project(P_B, 'b-pass-1');
  await freedom.upload([host('f1', GROUPS.team)]);
  await a.upload([host('a1', GROUPS[P_A])]);
  await b.upload([host('b1', GROUPS[P_B])]);
  const freedomKeys = keysOf('team');
  const bKeys = keysOf(P_B);
  const bFile = JSON.stringify(b.cloud.file);
  const freedomFile = JSON.stringify(freedom.cloud.file);
  assert.ok(bKeys.size > 0 && freedomKeys.size > 0);

  // A's key changes (the key dialog of A's page), then A uploads with it (its rotation push).
  assert.equal(await a.mgr.changeMasterKey('a-pass-old-1', 'a-pass-new-2'), true);
  await a.upload([host('a1', GROUPS[P_A]), host('a2', GROUPS[P_A])]);

  assert.deepEqual(keysOf(P_B), bKeys, 'B\'s manager keys are byte for byte the same');
  assert.deepEqual(keysOf('team'), freedomKeys, 'Freedom\'s manager keys too');
  assert.equal(JSON.stringify(b.cloud.file), bFile, 'B\'s file is byte for byte the same');
  assert.equal(JSON.stringify(freedom.cloud.file), freedomFile, 'Freedom\'s file too');
  const bPayload: Any = await EncryptionService.decryptPayload(b.cloud.file, 'b-pass-1');
  assert.deepEqual(bPayload.hosts.map((item: Any) => item.id), ['b1'], 'B opens with B\'s key');
  const aPayload: Any = await EncryptionService.decryptPayload(a.cloud.file, 'a-pass-new-2');
  assert.deepEqual(aPayload.hosts.map((item: Any) => item.id).sort(), ['a1', 'a2'], 'A opens with the new key');
  await assert.rejects(EncryptionService.decryptPayload(a.cloud.file, 'a-pass-old-1'), 'the old key no longer opens A');
  await assert.rejects(EncryptionService.decryptPayload(b.cloud.file, 'a-pass-new-2'), 'A\'s key never opens B');
  // B still works with its own key after A's change.
  assert.equal(b.mgr.getSecurityState(), 'UNLOCKED');
  await b.upload([host('b1', GROUPS[P_B]), host('b2', GROUPS[P_B])]);
  const bAfter: Any = await EncryptionService.decryptPayload(b.cloud.file, 'b-pass-1');
  assert.deepEqual(bAfter.hosts.map((item: Any) => item.id).sort(), ['b1', 'b2']);
});

test('A4 manager (3.4 / 3.16): an upload never carries a key another project lists here — by list (B), by references (Freedom before migration_v1), whatever B\'s base holds', async () => {
  const { isProjectForeignItemError } = await import('../../domain/projectSpaces.ts');
  const b: Any = getCloudSyncManager(P_B as Any);
  const freedom: Any = getCloudSyncManager('team');
  // A lists the key kA; B's stored base has it too (an old upload, 1.0.0).
  store.set(`clowder_project_local_v1:${P_A}::space_members_v1`, JSON.stringify({ v: 1, keys: ['kA'], identities: [], proxyProfiles: [] }));
  const keyA = { id: 'kA', label: 'kA', type: 'ED25519', privateKey: 'PRIVATE-A', source: 'imported', category: 'key', created: 1 };
  const withKey = (id: string) => ({
    ...teamSync.buildTeamPayload({
      hosts: [{ ...host(`${id}-h`, GROUPS[id]), identityFileId: 'kA' }] as Any,
      keys: [keyA] as Any, identities: [], proxyProfiles: [], snippets: [], customGroups: [GROUPS[id]], snippetPackages: [], groupConfigs: [],
    }, GROUPS[id]),
    keys: [keyA],
  });
  store.set(`clowder_project_local_v1:${P_B}::space_members_v1`, JSON.stringify({ v: 1, keys: ['kA'], identities: [], proxyProfiles: [] }));
  await b.saveSyncBase(withKey(P_B), 's3');
  const refusedB = await b.syncAllProviders(withKey(P_B)).then(() => null, (error: unknown) => error);
  assert.ok(isProjectForeignItemError(refusedB), 'B (by its list, even listing kA itself, and its base has kA): refused');
  const refusedFreedom = await freedom.syncAllProviders(withKey('team')).then(() => null, (error: unknown) => error);
  assert.ok(isProjectForeignItemError(refusedFreedom), 'Freedom by references (no migration_v1): refused');
  // Without another project's list holding kA nothing changes for Freedom (1.0.0).
  store.delete(`clowder_project_local_v1:${P_A}::space_members_v1`);
  store.delete(`clowder_project_local_v1:${P_B}::space_members_v1`);
  const results = await freedom.syncAllProviders(withKey('team'));
  assert.equal([...results.values()].every((result: Any) => result.success), true, 'no other project lists kA: as in 1.0.0');
});

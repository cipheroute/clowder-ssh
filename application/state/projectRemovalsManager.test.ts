/**
 * The removal in the project through the REAL Freedom CloudSyncManager
 * (fork: Clowder projects, docs/clowder/projects-design.md 3.13 п. 3, п. 9,
 * 10.2 A3b): the journal entry becomes the upload's `clowderMeta.removed`
 * record (by this device) and its marked `syncMeta.deletions` duplicate
 * (replacing the engine's own record of the id), the manager's merge and
 * decorate never send the removed version, and Freedom before migration_v1
 * ignores the journal.
 *
 * Key setup, encryption, the upload-time merge of syncAllProviders,
 * decorate and the stored base are the real ones, with an in-memory
 * provider adapter (as in projectClowderMeta.test.ts). Teammates write the
 * shared fake file directly.
 *
 * Its own file: the team manager is a process-wide singleton.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { installFakeIndexedDb } = await import('./testSupport/fakeIndexedDb.ts');
const { resetSyncBlobIdbForTests } = await import('../../infrastructure/services/cloudSync/syncBlobIdbStorage.ts');
let fakeIdb = installFakeIndexedDb();

if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') {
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
}

const cfg = await import('../../infrastructure/services/teamSyncConfig.ts');
const { getCloudSyncManager } = await import('../../infrastructure/services/CloudSyncManager.ts');
const { EncryptionService } = await import('../../infrastructure/services/EncryptionService.ts');
const { runTeamSync } = await import('./useTeamSync.ts');
const spaces = await import('../../domain/projectSpaces.ts');
const removals = await import('./projects/projectRemovals.ts');
const rulesModule = await import('./projects/teamSliceRules.ts');
const roundModule = await import('./projects/projectRemovalsRound.ts');

const TEAM = 'Freedom';
const PASSWORD = 'team-pass-123';
const IVAN = 'device-ivan';
const OLD = 'device-on-100';
const MIGRATION_KEY = 'clowder_project_local_v1:team::migration_v1';
const MEMBERS_KEY = 'clowder_project_local_v1:team::space_members_v1';
const CACHE_KEY = 'clowder_project_local_v1:team::meta_cache_v1';
const JOURNAL_KEY = 'clowder_project_local_v1:team::removals_v1';
const MARK = spaces.CLOWDER_R4_DELETION_MARK;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const host = (id: string, extra: Record<string, unknown> = {}) => ({
  id, label: id, hostname: `${id}.example`, port: 22, username: 'root', group: TEAM, tags: [], os: 'linux' as const, createdAt: 1, ...extra,
});
const sshKey = (id: string, extra: Record<string, unknown> = {}) => ({
  id, label: id, type: 'ED25519', privateKey: `PRIVATE-${id}`, source: 'imported', category: 'key', created: 1, ...extra,
});

const mgr: Any = getCloudSyncManager('team');
await mgr.decryptionReady;
let cloudFile: Any = null;
const adapter = {
  isAuthenticated: true,
  accountInfo: null,
  resourceId: 'res-1',
  signOut() {},
  async initializeSync() { return 'res-1'; },
  async upload(file: unknown) { cloudFile = clone(file); return 'res-1'; },
  async download() { return cloudFile ? clone(cloudFile) : null; },
  async deleteSync() {},
  getTokens() { return null; },
};
mgr.getConnectedAdapter = async () => adapter;
mgr.state.providers.s3 = { ...mgr.state.providers.s3, status: 'connected', config: { bucket: 'b' }, resourceId: 'res-1' };
mgr.providerDecrypted = { ...(mgr.providerDecrypted ?? {}), s3: true };
await mgr.setupMasterKey(PASSWORD);
const OWN: string = mgr.getState().deviceId;

globalThis.localStorage.setItem('clowder_projects_v1', JSON.stringify({
  v: 1,
  projects: [{ id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 }],
}));
const listFreedom = (keys: string[]) => {
  globalThis.localStorage.setItem(MIGRATION_KEY, JSON.stringify({ v: 1, at: 1, copies: 0, skipped: 0 }));
  globalThis.localStorage.setItem(MEMBERS_KEY, JSON.stringify({ v: 1, keys, identities: [], proxyProfiles: [] }));
};

let vault: Any;
const applyResult = (result: Any) => { vault = { ...vault, ...result }; };
const round = () => runTeamSync({ trigger: 'manual', getLocalData: () => vault, applyResult });
const cloud = async (): Promise<Any> => EncryptionService.decryptPayload(cloudFile, PASSWORD);
const keyIds = (payload: Any) => ((payload.keys ?? []) as Array<{ id: string }>).map((item) => item.id).sort();
const deletionsOf = (payload: Any, id: string) =>
  ((payload.syncMeta?.deletions ?? []) as Array<Any>).filter((record) => record.entityType === 'keys' && record.id === id);
const journal = () => removals.readProjectRemovals('team').entries;

async function teammateUpload(change: (payload: Any) => Any, deviceId = IVAN, appVersion = '1.1.0') {
  const current = await cloud();
  const next = change(clone(current));
  next.syncedAt = current.syncedAt + 10;
  next.syncMeta = { ...current.syncMeta, baseSyncedAt: current.syncedAt, deviceId };
  cloudFile = await EncryptionService.encryptPayload(next, PASSWORD, deviceId, deviceId, appVersion, cloudFile.meta.version);
}
const uploadOn100 = (change: (payload: Any) => Any = (payload) => payload) =>
  teammateUpload((payload: Any) => {
    const { clowderMeta: _lost, ...rest } = change(payload);
    return rest;
  }, OLD, '1.0.0');
function landBeforeUpload(upload: () => Promise<void>) {
  const realSync = mgr.syncAllProviders.bind(mgr);
  mgr.syncAllProviders = async (payload: unknown, opts: unknown) => {
    mgr.syncAllProviders = realSync;
    await upload();
    return realSync(payload, opts);
  };
  return () => { mgr.syncAllProviders = realSync; };
}

/** Freedom by its list with k1 (on h1) and k2 (no host), both listed, in the file. */
async function freshFreedom() {
  cfg.setTeamSyncGroupPath(TEAM);
  cloudFile = null;
  mgr.clearSyncBase();
  globalThis.localStorage.removeItem(CACHE_KEY);
  globalThis.localStorage.removeItem(JOURNAL_KEY);
  vault = {
    hosts: [host('h1', { identityFileId: 'k1' }), host('h2')],
    keys: [sshKey('k1'), sshKey('k2')],
    identities: [], proxyProfiles: [], snippets: [], customGroups: [TEAM], snippetPackages: [], groupConfigs: [],
  };
  listFreedom(['k1', 'k2']);
  assert.equal((await round()).status, 'pushed');
  assert.deepEqual(keyIds(await cloud()), ['k1', 'k2']);
}

/** «Удалить у всех» for k2 as the window does it: the vault first, then the journal entry. */
function removeK2Here(at = Date.now()) {
  const item = vault.keys.find((entry: Any) => entry.id === 'k2');
  vault = { ...vault, keys: vault.keys.filter((entry: Any) => entry.id !== 'k2') };
  const entry = spaces.removalEntryOf('keys', item, at);
  assert.equal(removals.addProjectRemovals('team', [entry]), true);
  return entry;
}

test('A3b manager (3.13 п. 3): the journal entry goes out as a `removed` record by this device and a marked syncMeta.deletions record that replaces the engine\'s own', async () => {
  await freshFreedom();
  const entry = removeK2Here();
  assert.equal((await round()).status, 'pushed');
  const file = await cloud();
  assert.deepEqual(keyIds(file), ['k1'], 'k2 left the file');
  const records = (file.clowderMeta.removed as Array<Any>).filter((record) => record.kind === 'keys' && record.id === 'k2');
  assert.equal(records.length, 1);
  assert.equal(records[0].by, OWN, 'by this device');
  assert.equal(records[0].hash, entry.hash, 'with the hash of the removed version');
  assert.equal(records[0].at, entry.at);
  const marked = deletionsOf(file, 'k2');
  assert.equal(marked.length, 1, 'one record of k2 in syncMeta.deletions: the marked one replaced the engine\'s');
  assert.deepEqual(marked[0], { entityType: 'keys', id: 'k2', deletedAt: entry.at, deviceId: `${MARK}${entry.hash}` });
  assert.equal(deletionsOf(file, 'k1').length, 0, 'k1 is untouched');
  assert.deepEqual(journal().map((item) => [item.id, item.pushed]), [['k2', true]], 'the entry is pushed');
  assert.equal(vault.keys.some((item: Any) => item.id === 'k2'), false);

  // The next round: the file shows the removal delivered — the entry goes, the record stays in force.
  assert.notEqual((await round()).status, 'skipped');
  assert.deepEqual(journal(), [], 'delivered: the journal entry went');
  const after = await cloud();
  assert.deepEqual(keyIds(after), ['k1']);
  assert.equal(vault.keys.some((item: Any) => item.id === 'k2'), false, 'never pulled back');

  // A teammate on 1.0.0 uploads (its upload loses clowderMeta, the marked record stays):
  // the next upload of this device carries the record again from its cache, and k2 is not pulled.
  await uploadOn100((payload: Any) => ({ ...payload, hosts: [...payload.hosts, host('o1')] }));
  assert.equal((await round()).status, 'pulled');
  assert.equal(vault.keys.some((item: Any) => item.id === 'k2'), false, 'the 1.0.0 upload did not bring k2 back');
  vault = { ...vault, hosts: vault.hosts.map((item: Any) => (item.id === 'h2' ? { ...item, port: 2202 } : item)) };
  assert.equal((await round()).status, 'pushed');
  const third = await cloud();
  assert.deepEqual(keyIds(third), ['k1']);
  assert.equal(vault.keys.some((item: Any) => item.id === 'k2'), false);
  assert.equal(deletionsOf(third, 'k2').length, 1);
  assert.equal(deletionsOf(third, 'k2')[0].deviceId, `${MARK}${entry.hash}`, 'the marked record is carried');
  assert.equal((third.clowderMeta.removed as Array<Any>).some((record) => record.id === 'k2' && record.hash === entry.hash), true,
    'the removed record is back in the metadata (from the cache)');
});

test('A3b manager (3.13 п. 9): decorate leaves out the removed version of an item, an edited version stays', async () => {
  await freshFreedom();
  const k2 = vault.keys.find((item: Any) => item.id === 'k2');
  const hash = spaces.projectItemHash('keys', k2);
  const payload = { ...vault, teamGroupPath: TEAM, syncedAt: 1 };
  const exclude = [{ kind: 'keys', id: 'k2', hash }];
  const same = await mgr.runTeamUpload(payload, async () => mgr.decorateOutgoingPayload(payload), undefined, { outgoing: [], exclude });
  assert.deepEqual(keyIds(same), ['k1'], 'the removed version is never sent');
  const edited = { ...payload, keys: payload.keys.map((item: Any) => (item.id === 'k2' ? { ...item, label: 'k2 edited' } : item)) };
  const kept = await mgr.runTeamUpload(edited, async () => mgr.decorateOutgoingPayload(edited), undefined, { outgoing: [], exclude });
  assert.deepEqual(keyIds(kept), ['k1', 'k2'], 'an edit wins over the removal');
  // Outside such an upload nothing is left out (the removals belong to one upload only).
  assert.deepEqual(keyIds(mgr.decorateOutgoingPayload(payload)), ['k1', 'k2']);
});

test('A3b manager (3.13 п. 3): finalizeOutgoingPayload writes the marked records only for ids the upload lacks', () => {
  const hash = 'b'.repeat(64);
  const payload: Any = {
    hosts: [], keys: [sshKey('k1')], snippets: [], customGroups: [], syncedAt: 1,
    syncMeta: { schemaVersion: 1, generatedAt: 1, deletions: [
      { entityType: 'hosts', id: 'h9', deletedAt: 3, deviceId: OWN },
      { entityType: 'keys', id: 'k2', deletedAt: 5, deviceId: OWN },
    ] },
    clowderMeta: { format: 2, projectId: 'team', removed: [
      { kind: 'keys', id: 'k2', at: 9, by: OWN, hash },
      { kind: 'keys', id: 'k1', at: 9, by: OWN, hash },
    ] },
  };
  const out = mgr.finalizeOutgoingPayload(payload);
  assert.deepEqual(out.syncMeta.deletions, [
    { entityType: 'hosts', id: 'h9', deletedAt: 3, deviceId: OWN },
    { entityType: 'keys', id: 'k2', deletedAt: 9, deviceId: `${MARK}${hash}` },
  ], 'k2 replaced by its marked record; k1 is in the upload: no record');
  assert.equal(payload.syncMeta.deletions.length, 2, 'the input is not changed');
  const without = { ...payload, syncMeta: undefined };
  assert.equal(mgr.finalizeOutgoingPayload(without), without, 'no syncMeta: the same payload');
  const noRemoved = { ...payload, clowderMeta: { format: 2, projectId: 'team' } };
  assert.equal(mgr.finalizeOutgoingPayload(noRemoved), noRemoved, 'no removed records: the same payload');
  // The personal channel: always the same payload (G1, byte-identical).
  assert.equal(getCloudSyncManager('personal').finalizeOutgoingPayload(payload), payload);
});

test('A3b manager (3.13 п. 9, R4-10 with the real merge): a teammate\'s upload landing during this upload still has k2 → the merged upload lacks it and carries the record', async () => {
  await freshFreedom();
  const entry = removeK2Here();
  const restore = landBeforeUpload(() => uploadOn100((payload: Any) => ({ ...payload, hosts: [...payload.hosts, host('o2')] })));
  try {
    const result = await round();
    assert.equal(result.status, 'pushed');
    assert.equal(result.mergedTeamChanges, true, 'merged in the manager');
  } finally {
    restore();
  }
  const file = await cloud();
  assert.deepEqual(keyIds(file), ['k1'], 'the merge did not bring k2 back');
  assert.ok(file.hosts.some((item: Any) => item.id === 'o2'), 'the teammate\'s host is in');
  assert.equal(file.clowderMeta.removed.some((record: Any) => record.id === 'k2' && record.by === OWN && record.hash === entry.hash), true);
  assert.equal(deletionsOf(file, 'k2')[0]?.deviceId, `${MARK}${entry.hash}`);
  assert.equal(vault.keys.some((item: Any) => item.id === 'k2'), false, 'not back here either');
  assert.ok(vault.hosts.some((item: Any) => item.id === 'o2'));
});

test('A3b manager: Freedom before migration_v1 ignores removals (the 1.0.0 rules: nothing left out, no round plan)', async () => {
  await freshFreedom();
  const k1 = vault.keys.find((item: Any) => item.id === 'k1');
  const hash = spaces.projectItemHash('keys', k1);
  // Back to «by references» (before migration_v1): decorate is the 1.0.0 slice, k1 goes by h1.
  globalThis.localStorage.removeItem(MIGRATION_KEY);
  globalThis.localStorage.removeItem(MEMBERS_KEY);
  try {
    const payload = { ...vault, teamGroupPath: TEAM, syncedAt: 1 };
    const out = await mgr.runTeamUpload(payload, async () => mgr.decorateOutgoingPayload(payload), undefined, {
      outgoing: [], exclude: [{ kind: 'keys', id: 'k1', hash }],
    });
    assert.deepEqual(keyIds(out), ['k1'], 'nothing is left out of the 1.0.0 slice');
    assert.equal((out.clowderMeta?.removed ?? []).length, 0, 'no removed record');
    assert.equal(rulesModule.teamSliceRulesForChannel(mgr.channel), rulesModule.LEGACY_TEAM_SLICE_RULES);
    // The round makes no removal plan with the 1.0.0 rules, whatever the journal holds.
    assert.equal(removals.addProjectRemovals('team', [spaces.removalEntryOf('keys', k1, Date.now())]), true);
    const plan = roundModule.planRoundRemovals({ removals: () => removals.createProjectRemovalsAccess('team') }, {
      rules: rulesModule.LEGACY_TEAM_SLICE_RULES,
      localData: vault,
      groupPath: TEAM,
      file: await cloud(),
      fileView: await cloud(),
      fileKnown: true,
      agreedBase: null,
      confirmed: false,
      takeProjectVersion: false,
    });
    assert.equal(plan, null);
    assert.deepEqual(journal().map((item) => [item.id, item.pushed]), [['k1', false]], 'the journal is left as it is');
  } finally {
    globalThis.localStorage.removeItem(JOURNAL_KEY);
    listFreedom(['k1', 'k2']);
  }
});

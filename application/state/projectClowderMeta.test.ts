/**
 * `clowderMeta` (fork: Clowder projects, docs/clowder/projects-design.md 4.5,
 * 3.21, 8; 10.2 A3a): META-1 … META-6.
 *
 * The REAL Freedom CloudSyncManager (key setup, encryption, the upload-time
 * merge of syncAllProviders, decorate, the stored base) with an in-memory
 * provider adapter, and the real round on the real device config, agreement,
 * list and metadata cache. Freedom is by its list (after migration_v1).
 * Teammates write the shared fake file directly: on 1.1 (with
 * `clowderMeta`) or on Clowder 1.0.0 (its upload loses it).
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
const { getTeamPayloadHash } = await import('../../domain/teamSync.ts');
const { detectSuspiciousShrink } = await import('../../domain/syncGuards.ts');
const { projectItemHash } = await import('../../domain/projectSpaces.ts');
const clowder = await import('../../domain/clowderProjects.ts');
const projectMeta = await import('./projects/projectMeta.ts');
const { readProjectRoundQuestion } = await import('./projects/projectRoundQuestion.ts');
const { buildCloudSyncPayload } = await import('../syncPayload.ts');

const TEAM = 'Freedom';
const PASSWORD = 'team-pass-123';
const IVAN = 'device-ivan';
const OLD = 'device-on-100';
const OTHER_UID = 'pabcdefghijklmno';
const MIGRATION_KEY = 'clowder_project_local_v1:team::migration_v1';
const MEMBERS_KEY = 'clowder_project_local_v1:team::space_members_v1';
const CACHE_KEY = 'clowder_project_local_v1:team::meta_cache_v1';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const host = (id: string, extra: Record<string, unknown> = {}) => ({
  id, label: id, hostname: `${id}.example`, port: 22, username: 'root', group: TEAM, tags: [], os: 'linux' as const, createdAt: 1, ...extra,
});
const sshKey = (id: string, extra: Record<string, unknown> = {}) => ({
  id, label: id, type: 'ED25519', privateKey: `PRIVATE-${id}`, source: 'imported', category: 'key', created: 1, ...extra,
});
const hostHash = (item: Any) => projectItemHash('hosts', item);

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

// Freedom in the registry (its name goes into the file) and by its list (migration_v1).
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
const settle = (promise: Promise<unknown>) => promise.then((value) => value, (error) => error) as Promise<Any>;
const cloud = async (): Promise<Any> => EncryptionService.decryptPayload(cloudFile, PASSWORD);
const metaOf = async (): Promise<Any> => (await cloud()).clowderMeta;
const ids = (payload: Any) => (payload.hosts as Array<{ id: string }>).map((item) => item.id).sort();

/** A teammate's upload on top of the current file (its deletion records carried). */
async function teammateUpload(change: (payload: Any) => Any, deviceId = IVAN, appVersion = '1.1.0') {
  const current = await cloud();
  const next = change(clone(current));
  next.syncedAt = current.syncedAt + 10;
  next.syncMeta = { ...current.syncMeta, baseSyncedAt: current.syncedAt, deviceId };
  cloudFile = await EncryptionService.encryptPayload(next, PASSWORD, deviceId, deviceId, appVersion, cloudFile.meta.version);
}
/** Clowder 1.0.0 builds its upload field by field: `clowderMeta` is lost. */
const uploadOn100 = (change: (payload: Any) => Any = (payload) => payload) =>
  teammateUpload((payload: Any) => {
    const { clowderMeta: _lost, ...rest } = change(payload);
    return rest;
  }, OLD, '1.0.0');

/** A fresh Freedom with two hosts on one listed key, nothing in the cloud, no cache. */
async function freshFreedom() {
  cfg.setTeamSyncGroupPath(TEAM);
  cloudFile = null;
  mgr.clearSyncBase();
  globalThis.localStorage.removeItem(CACHE_KEY);
  vault = {
    hosts: [host('h1', { identityFileId: 'k1' }), host('h2'), host('h3')],
    keys: [sshKey('k1')],
    identities: [], proxyProfiles: [], snippets: [], customGroups: [TEAM], snippetPackages: [], groupConfigs: [],
  };
  listFreedom(['k1']);
  assert.equal((await round()).status, 'pushed');
}
const editHost = (id: string, extra: Record<string, unknown>) => {
  vault = { ...vault, hosts: vault.hosts.map((item: Any) => (item.id === id ? { ...item, ...extra } : item)) };
};
/** The teammate's upload lands between this device's inspect and its upload: the manager merges. */
function landBeforeUpload(upload: () => Promise<void>) {
  const realSync = mgr.syncAllProviders.bind(mgr);
  mgr.syncAllProviders = async (payload: unknown, opts: unknown) => {
    mgr.syncAllProviders = realSync;
    await upload();
    return realSync(payload, opts);
  };
  return () => { mgr.syncAllProviders = realSync; };
}

// ---------------------------------------------------------------------------
// META-1
// ---------------------------------------------------------------------------

test('META-1 clowderMeta passes through the manager merge before the upload', async () => {
  await freshFreedom();
  const first = await metaOf();
  assert.equal(first.format, 2);
  assert.equal(first.projectId, 'team');
  assert.equal(first.projectName, undefined, 'Freedom is never named from this device\'s registry (M0\'s local name)');
  assert.deepEqual(Object.keys(first.members), [OWN], 'this device is a member');
  assert.equal(first.members[OWN].name, '', 'no name entered: empty, never the computer name');
  assert.equal('deviceLabel' in first.members[OWN], false, 'no device label unless entered');
  // Freedom before migration_v1 (by references) carries it too.
  globalThis.localStorage.removeItem(MIGRATION_KEY);
  const byReferences = mgr.decorateOutgoingPayload({ ...vault, syncedAt: 1 });
  assert.deepEqual(byReferences.keys.map((item: Any) => item.id), ['k1']);
  assert.equal(byReferences.clowderMeta.projectId, 'team');
  listFreedom(['k1']);

  // Ivan (1.1) uploads his metadata while this device's upload is on its way: the manager merges.
  editHost('h1', { port: 2200 });
  const restore = landBeforeUpload(() => teammateUpload((payload: Any) => ({
    ...payload,
    hosts: [...payload.hosts, host('b9')],
    clowderMeta: {
      ...payload.clowderMeta,
      members: { ...payload.clowderMeta.members, [IVAN]: { name: 'Иван', seenAt: 50 } },
      // A6 (1.2): a record only Ivan has (this device recorded h1–h3 itself when it added them).
      authors: { ...payload.clowderMeta.authors, 'hosts:b9': { addedBy: IVAN, addedAt: 50, hash: hostHash(host('b9')) } },
      changes: [{ at: 50, by: IVAN, kind: 'hosts', id: 'h2', label: 'h2', action: 'changed' }],
      removed: [{ kind: 'keys', id: 'k-gone', at: 50, by: IVAN, hash: 'f'.repeat(64) }],
    },
  })));
  try {
    const result = await round();
    assert.equal(result.status, 'pushed');
    assert.equal(result.mergedTeamChanges, true, 'merged in the manager');
  } finally {
    restore();
  }
  const file = await cloud();
  assert.deepEqual(ids(file), ['b9', 'h1', 'h2', 'h3']);
  assert.equal(file.hosts.find((item: Any) => item.id === 'h1').port, 2200, 'this device\'s edit went out');
  const meta = file.clowderMeta;
  assert.equal(meta.format, 2);
  assert.equal(meta.projectId, 'team');
  assert.deepEqual(Object.keys(meta.members).sort(), [IVAN, OWN].sort(), 'both members');
  assert.equal(meta.members[IVAN].name, 'Иван');
  assert.deepEqual(meta.authors['hosts:b9'], { addedBy: IVAN, addedAt: 50, hash: hostHash(host('b9')) });
  // A6 (1.2): Ivan's line is carried; this device's own lines (it added h1–h3, changed h1) are there too.
  assert.deepEqual(meta.changes.filter((change: Any) => change.by === IVAN), [{ at: 50, by: IVAN, kind: 'hosts', id: 'h2', label: 'h2', action: 'changed' }]);
  assert.ok(meta.changes.some((change: Any) => change.by === OWN && change.id === 'h1' && change.action === 'changed'));
  assert.deepEqual(meta.removed.map((record: Any) => record.id), ['k-gone']);
  // The merge applied here never brought the metadata into the vault.
  assert.ok(vault.hosts.some((item: Any) => item.id === 'b9'), 'the teammate\'s host is here');
  assert.equal(JSON.stringify(vault).includes('clowderMeta'), false);
  assert.equal(JSON.stringify(vault).includes('Иван'), false);
});

// ---------------------------------------------------------------------------
// META-2
// ---------------------------------------------------------------------------

test('META-2 clowderMeta is not in getTeamPayloadHash, not in the stored base, not in the shrink guard', async () => {
  await freshFreedom();
  const file = await cloud();
  assert.ok(file.clowderMeta);
  assert.equal(getTeamPayloadHash(file), getTeamPayloadHash(clowder.withoutClowderMeta(file)), 'not in the hash');
  assert.equal(getTeamPayloadHash(file), getTeamPayloadHash({ ...file, clowderMeta: { format: 2, projectId: 'team', x: Math.random() } }));
  const base = await mgr.loadSyncBase('s3');
  assert.ok(base && base.hosts.length === 3);
  assert.equal('clowderMeta' in base, false, 'the stored base has none');
  // Also a base stored untagged (an older build) comes back without it.
  await mgr.saveSyncBase({ hosts: [], keys: [], snippets: [], customGroups: [], syncedAt: 1, clowderMeta: { format: 2, projectId: 'team' } }, 'github');
  assert.equal('clowderMeta' in (await mgr.loadSyncBase('github')), false);

  // A teammate changes only the metadata: no upload goes back (no loop), the next round is up to date.
  await teammateUpload((payload: Any) => ({
    ...payload,
    clowderMeta: { ...payload.clowderMeta, members: { ...payload.clowderMeta.members, [IVAN]: { name: 'Иван', seenAt: 99 } } },
  }));
  const before = JSON.stringify(cloudFile);
  assert.notEqual((await round()).status, 'pushed');
  assert.equal(JSON.stringify(cloudFile), before, 'a change of the metadata alone sends nothing');
  assert.equal((await round()).status, 'unchanged');
  assert.equal(JSON.stringify(cloudFile), before);

  // The shrink guard counts items only: a large metadata on either side never trips it.
  const big = {
    format: 2,
    projectId: 'team',
    members: Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`d${index}`, { name: `m${index}`, seenAt: index }])),
    authors: {},
    changes: Array.from({ length: 200 }, (_, index) => ({ at: index, by: 'd', kind: 'hosts', id: `x${index}`, label: 'x', action: 'removed' })),
    removed: Array.from({ length: 1000 }, (_, index) => ({ kind: 'keys', id: `k${index}`, at: index, by: 'd', hash: 'a'.repeat(64) })),
  };
  const plain = clowder.withoutClowderMeta(file);
  assert.equal(detectSuspiciousShrink(plain, { ...plain, clowderMeta: big } as Any).suspicious, false);
  assert.equal(detectSuspiciousShrink({ ...plain, clowderMeta: { format: 2, projectId: 'team' } } as Any, { ...plain, clowderMeta: big } as Any).suspicious, false);
  assert.equal(detectSuspiciousShrink(plain, null, { ...plain, clowderMeta: big } as Any).suspicious, false);
});

// ---------------------------------------------------------------------------
// META-3
// ---------------------------------------------------------------------------

test('META-3 unknown keys inside clowderMeta are carried — with and without a manager merge', async () => {
  await freshFreedom();
  await teammateUpload((payload: Any) => ({
    ...payload,
    clowderMeta: {
      ...payload.clowderMeta,
      movedTo: { type: 'server', projectId: 'pserverprojectid' },
      futureFlag: [1, 2, 3],
      members: { ...payload.clowderMeta.members, [IVAN]: { name: 'Иван', seenAt: 60, futureField: 'kept' } },
    },
  }));
  assert.equal((await round()).status, 'pulled');
  editHost('h2', { port: 2022 });
  assert.equal((await round()).status, 'pushed');
  let meta = await metaOf();
  assert.deepEqual(meta.movedTo, { type: 'server', projectId: 'pserverprojectid' }, 'carried by an upload without a merge');
  assert.deepEqual(meta.futureFlag, [1, 2, 3]);
  assert.equal(meta.members[IVAN].futureField, 'kept', 'unknown fields of a member too');

  // A newer file merged in at upload time brings another unknown key: both stay, the newer value wins.
  editHost('h3', { port: 2033 });
  const restore = landBeforeUpload(() => teammateUpload((payload: Any) => ({
    ...payload,
    clowderMeta: { ...payload.clowderMeta, futureFlag: 'newer', stageB: { x: 1 } },
  })));
  try {
    assert.equal((await round()).status, 'pushed');
  } finally {
    restore();
  }
  meta = await metaOf();
  assert.deepEqual(meta.movedTo, { type: 'server', projectId: 'pserverprojectid' });
  assert.equal(meta.futureFlag, 'newer');
  assert.deepEqual(meta.stageB, { x: 1 });
});

// ---------------------------------------------------------------------------
// META-4
// ---------------------------------------------------------------------------

test('META-4 format 3 → skipped; projectId ≠ uid → skipped; Freedom without projectId is accepted', async () => {
  await freshFreedom();
  // (a) A file of a newer format: nothing applied, nothing sent, the question stays visible.
  await teammateUpload((payload: Any) => ({
    ...payload, hosts: [...payload.hosts, host('n1')], clowderMeta: { ...payload.clowderMeta, format: 3 },
  }));
  const newer = JSON.stringify(cloudFile);
  editHost('h1', { port: 2201 });
  const refusedNewer = await settle(round());
  assert.equal(refusedNewer?.reason, 'projectFileNewerFormat', `skipped (got ${refusedNewer?.reason ?? refusedNewer?.message})`);
  assert.equal(vault.hosts.some((item: Any) => item.id === 'n1'), false, 'nothing applied');
  assert.equal(JSON.stringify(cloudFile), newer, 'nothing sent');
  assert.equal(readProjectRoundQuestion('team')?.view.kind, 'skipped', 'the tab keeps showing it');
  assert.equal((await runTeamSync({ trigger: 'auto', getLocalData: () => vault, applyResult })).reason, 'projectFileNewerFormat');
  assert.equal(JSON.stringify(cloudFile), newer);

  // (b) Another project's file in this cloud.
  await teammateUpload((payload: Any) => ({ ...payload, clowderMeta: { ...payload.clowderMeta, format: 2, projectId: OTHER_UID } }));
  const other = JSON.stringify(cloudFile);
  const refusedOther = await settle(round());
  assert.equal(refusedOther?.reason, 'projectFileOtherProject');
  assert.equal(vault.hosts.some((item: Any) => item.id === 'n1'), false);
  assert.equal(JSON.stringify(cloudFile), other);

  // (c) Freedom's file without projectId: Freedom's ('team'); the round goes on.
  await teammateUpload((payload: Any) => {
    const { projectId: _none, ...meta } = payload.clowderMeta;
    return { ...payload, clowderMeta: { ...meta, format: 2 } };
  });
  const accepted = await round();
  assert.equal(accepted.status, 'pulled');
  assert.ok(vault.hosts.some((item: Any) => item.id === 'n1'), 'applied');
  assert.equal((await cloud()).hosts.find((item: Any) => item.id === 'h1').port, 2201, 'and this device\'s edit went out');
  assert.equal((await metaOf()).projectId, 'team');
  assert.equal(readProjectRoundQuestion('team'), null, 'the question is gone');

  // (d) A newer-format file merged in at upload time is never merged: nothing leaves.
  editHost('h2', { port: 2202 });
  const restore = landBeforeUpload(() => teammateUpload((payload: Any) => ({ ...payload, clowderMeta: { ...payload.clowderMeta, format: 3 } })));
  let inFlight: Any;
  try {
    inFlight = await settle(round());
  } finally {
    restore();
  }
  assert.ok(inFlight instanceof Error, 'the round did not complete');
  assert.equal((await metaOf()).format, 3, 'the newer file stays as it was');
  assert.equal((await cloud()).hosts.find((item: Any) => item.id === 'h2').port, 22, 'nothing of this device left');
  mgr.state.syncState = 'IDLE';
  mgr.state.currentConflict = null;

  // (e) A `p…` project: no projectId is another project's (only Freedom may omit it).
  assert.equal(clowder.checkClowderMetaFile({ clowderMeta: { format: 2 } }, OTHER_UID).status, 'otherProject');
  assert.equal(clowder.checkClowderMetaFile({ clowderMeta: { format: 2, projectId: OTHER_UID } }, OTHER_UID).status, 'ok');
  assert.equal(clowder.checkClowderMetaFile({ clowderMeta: { format: '2', projectId: OTHER_UID } }, OTHER_UID).status, 'newerFormat', 'fail closed');
  assert.equal(clowder.checkClowderMetaFile({ hosts: [] }, OTHER_UID).status, 'none', 'written by 1.0.0');
  assert.equal(clowder.checkClowderMetaFile({ clowderMeta: 'garbage' }, 'team').status, 'none');
});

// ---------------------------------------------------------------------------
// META-5
// ---------------------------------------------------------------------------

test('META-5 after a 1.0.0 upload (no clowderMeta) the next 1.1 upload brings back the members, the authors whose hash matches and removed for absent ids', async () => {
  await freshFreedom();
  // Ivan (1.1) writes his metadata; this device reads it (the cache keeps it).
  await teammateUpload((payload: Any) => ({
    ...payload,
    clowderMeta: {
      ...payload.clowderMeta,
      members: { ...payload.clowderMeta.members, [IVAN]: { name: 'Иван', seenAt: 70 } },
      authors: {
        'hosts:h1': { addedBy: IVAN, addedAt: 70, hash: hostHash(payload.hosts.find((item: Any) => item.id === 'h1')) },
        'hosts:h2': { changedBy: IVAN, changedAt: 71, hash: 'e'.repeat(64) },
      },
      changes: [{ at: 71, by: IVAN, kind: 'hosts', id: 'h2', label: 'h2', action: 'changed' }],
      removed: [
        { kind: 'keys', id: 'k-gone', at: 72, by: IVAN, hash: 'd'.repeat(64) },
        { kind: 'identities', id: 'i-gone', at: 73, by: IVAN, hash: 'c'.repeat(64) },
      ],
    },
  }));
  assert.equal((await round()).status, 'pulled');
  assert.equal(projectMeta.isProjectFileFromOlderVersion('team'), false);
  // A member on Clowder 1.0.0 uploads: the metadata is gone from the file.
  await uploadOn100((payload: Any) => ({ ...payload, hosts: [...payload.hosts, host('c1')] }));
  assert.equal((await cloud()).clowderMeta, undefined);
  assert.equal((await round()).status, 'pulled');
  assert.equal(projectMeta.isProjectFileFromOlderVersion('team'), true, '3.21: someone is on an older version');
  // This device's next upload brings back what the cache knows.
  editHost('h2', { port: 2222 });
  assert.equal((await round()).status, 'pushed');
  const meta = await metaOf();
  assert.deepEqual(Object.keys(meta.members).sort(), [IVAN, OWN].sort(), 'members back');
  assert.equal(meta.members[IVAN].name, 'Иван');
  assert.equal(meta.authors['hosts:h1']?.addedBy, IVAN, 'the author record whose hash still matches is back');
  // A6 (1.2): the cached record for another content is not back — this device's own edit of h2 is the record now.
  assert.notEqual(meta.authors['hosts:h2']?.changedBy, IVAN, 'one for another content is not');
  assert.equal(meta.authors['hosts:h2']?.changedBy, OWN);
  assert.deepEqual(meta.removed.map((record: Any) => record.id).sort(), ['i-gone', 'k-gone'], 'removed for ids the file lacks');
  // A6 (1.2, WHO-3): the changes come back from the cache too.
  assert.ok(meta.changes.some((change: Any) => change.by === IVAN && change.id === 'h2' && change.at === 71), 'changes are restored from the cache (A6)');
  assert.equal(projectMeta.isProjectFileFromOlderVersion('team'), false, 'this device wrote the file last');

  // A removed record for an id the file holds again goes (4.5).
  await uploadOn100((payload: Any) => ({ ...payload, keys: [...payload.keys, sshKey('k-gone')] }));
  assert.equal((await round()).status, 'pulled');
  editHost('h3', { port: 2233 });
  assert.equal((await round()).status, 'pushed');
  assert.deepEqual((await metaOf()).removed.map((record: Any) => record.id), ['i-gone']);
});

// ---------------------------------------------------------------------------
// META-6
// ---------------------------------------------------------------------------

test('META-6 clowderMeta never gets into the personal file', async () => {
  await freshFreedom();
  await teammateUpload((payload: Any) => ({
    ...payload,
    hosts: [...payload.hosts, host('b1')],
    clowderMeta: { ...payload.clowderMeta, members: { ...payload.clowderMeta.members, [IVAN]: { name: 'Иван', seenAt: 80 } }, movedTo: { x: 1 } },
  }));
  assert.equal((await round()).status, 'pulled');
  editHost('h1', { port: 2211 });
  assert.equal((await round()).status, 'pushed');
  assert.ok((await metaOf()).members[IVAN], 'the project file has it');
  assert.ok(globalThis.localStorage.getItem(CACHE_KEY)?.includes('Иван'), 'the device cache has it');

  // The personal payload: the vault (which never holds it) and the synced settings (the cache is not one).
  const personal = await buildCloudSyncPayload({
    hosts: vault.hosts, keys: vault.keys, identities: vault.identities, proxyProfiles: vault.proxyProfiles,
    snippets: vault.snippets, customGroups: vault.customGroups, snippetPackages: vault.snippetPackages,
    groupConfigs: vault.groupConfigs, notes: [], noteGroups: [], knownHosts: [],
  } as Any);
  const text = JSON.stringify(personal);
  assert.ok(personal.hosts.some((item: Any) => item.id === 'b1'), 'the personal file carries the vault, project items included');
  for (const needle of ['clowderMeta', 'meta_cache_v1', 'clowder_project_local_v1', 'Иван', 'movedTo']) {
    assert.equal(text.includes(needle), false, `no ${needle} in the personal payload`);
  }
  // The personal manager adds nothing on its way out.
  const personalManager: Any = getCloudSyncManager('personal');
  assert.equal(personalManager.decorateOutgoingPayload(personal), personal);
  assert.equal('clowderMeta' in personalManager.decorateOutgoingPayload(personal), false);
});

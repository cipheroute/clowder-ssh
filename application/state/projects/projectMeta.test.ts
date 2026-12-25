/**
 * `clowderMeta` on this device (fork: Clowder projects,
 * docs/clowder/projects-design.md 4.1, 4.5, 3.21, 8; 10.2 A3a): the device
 * cache, the name of a project, this device as a member, the 1.0.0 notice.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
let writes = 0;
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      writes += 1;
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

const { resolveSyncVault } = await import('../../../domain/syncVault.ts');
const { projectItemHash } = await import('../../../domain/projectSpaces.ts');
const meta = await import('./projectMeta.ts');

const P2 = 'pinfrastructure2';
const registry = {
  v: 1,
  projects: [
    { id: 'team', uid: 'team', type: 'bucket', name: 'Команда', fileName: 'netcatty-team-vault.json', createdAt: 1 },
    { id: P2, uid: P2, type: 'bucket', name: 'Проект 2', fileName: `clowder-project-${P2}.json`, createdAt: 2 },
  ],
};
const reset = () => {
  store.clear();
  store.set('clowder_projects_v1', JSON.stringify(registry));
};
const freedom = resolveSyncVault('team', null);
const project2 = () => resolveSyncVault(P2, registry as never);
const host = (id: string) => ({ id, label: id, hostname: `${id}.example`, username: 'root', group: 'Infra', tags: [], os: 'linux' });
const names = () => JSON.parse(store.get('clowder_projects_v1')!).projects.map((entry: { name: string }) => entry.name);

test('A3a: a `p…` project carries its registry name, Freedom only the name a file has; this device as a member with its entered name and label', () => {
  reset();
  const payload = { hosts: [host('h1')], keys: [], snippets: [], customGroups: [], syncedAt: 1, teamGroupPath: 'Infra' } as never;
  store.set(`clowder_project_local_v1:${P2}::member_name_v1`, JSON.stringify(' Владелец '));
  store.set('clowder_device_label_v1', JSON.stringify('рабочий'));
  const outP2 = meta.composeProjectOutgoingMeta(project2(), { deviceId: 'dev-1', files: [], payload, now: 5 });
  assert.equal(outP2?.projectId, P2);
  assert.equal(outP2?.projectName, 'Проект 2');
  assert.deepEqual(outP2?.members, { 'dev-1': { name: 'Владелец', deviceLabel: 'рабочий', seenAt: 5 } });
  const outTeam = meta.composeProjectOutgoingMeta(freedom, { deviceId: 'dev-1', files: [], payload, now: 5 });
  assert.equal(outTeam?.projectName, undefined, 'never «Команда» from M0');
  assert.deepEqual(outTeam?.members['dev-1'], { name: '', deviceLabel: 'рабочий', seenAt: 5 });
  const carried = meta.composeProjectOutgoingMeta(freedom, {
    deviceId: 'dev-1', files: [{ format: 2, projectName: 'Freedom' }], payload, now: 5,
  });
  assert.equal(carried?.projectName, 'Freedom', 'the file\'s name is carried');
  // A file of another project contributes nothing.
  const foreign = meta.composeProjectOutgoingMeta(project2(), {
    deviceId: 'dev-1', files: [{ format: 2, projectId: 'pabcdefghijklmno', members: { x: { name: 'X', seenAt: 9 } } }], payload, now: 5,
  });
  assert.deepEqual(Object.keys(foreign?.members ?? {}), ['dev-1']);
});

test('A3a: reading a project file — the cache keeps its metadata (not another project\'s), the registry takes its name, the same file read again writes nothing; 3.21 notice', () => {
  reset();
  const file = {
    hosts: [host('h1')], keys: [], snippets: [], customGroups: [], syncedAt: 1, teamGroupPath: 'Infra',
    clowderMeta: {
      format: 2, projectId: P2, projectName: 'Инфраструктура',
      members: { ivan: { name: 'Иван', seenAt: 3 } },
      authors: { 'hosts:h1': { addedBy: 'ivan', addedAt: 3, hash: projectItemHash('hosts', host('h1') as never) } },
      removed: [{ kind: 'keys', id: 'k-gone', at: 3, by: 'ivan', hash: 'x' }],
    },
  };
  meta.noteInspectedProjectFile(project2(), file as never, { writerDeviceId: 'ivan', ownDeviceId: 'me', now: 10 });
  const cached = meta.readProjectMetaCache(P2);
  assert.equal(cached.meta?.members.ivan.name, 'Иван');
  assert.deepEqual(cached.meta?.removed.map((record) => record.id), ['k-gone']);
  assert.deepEqual(cached.lastFile, { at: 10, hadMeta: true, byOtherDevice: true });
  assert.deepEqual(names(), ['Команда', 'Инфраструктура'], '4.1: the pull takes the name');
  assert.equal(meta.isProjectFileFromOlderVersion(P2), false);
  const before = writes;
  meta.noteInspectedProjectFile(project2(), file as never, { writerDeviceId: 'ivan', ownDeviceId: 'me', now: 20 });
  assert.equal(writes, before, 'the same file read again: nothing written');

  // Another project's file, a newer format: never cached, never names anything.
  meta.noteInspectedProjectFile(project2(), { ...file, clowderMeta: { ...file.clowderMeta, projectId: 'pabcdefghijklmno', projectName: 'X' } } as never, { now: 30 });
  meta.noteInspectedProjectFile(project2(), { ...file, clowderMeta: { ...file.clowderMeta, format: 3, projectName: 'Y' } } as never, { now: 31 });
  assert.deepEqual(names(), ['Команда', 'Инфраструктура']);
  assert.equal(meta.readProjectMetaCache(P2).lastFile?.at, 10);

  // 1.0.0 wrote it last (another device, no metadata): the notice; the cache keeps what it knew.
  const { clowderMeta: _lost, ...on100 } = file;
  meta.noteInspectedProjectFile(project2(), on100 as never, { writerDeviceId: 'old', ownDeviceId: 'me', now: 40 });
  assert.equal(meta.isProjectFileFromOlderVersion(P2), true);
  assert.equal(meta.readProjectMetaCache(P2).meta?.members.ivan.name, 'Иван');
  // This device wrote it (on 1.0.0 before the update): no notice.
  meta.noteInspectedProjectFile(project2(), on100 as never, { writerDeviceId: 'me', ownDeviceId: 'me', now: 41 });
  assert.equal(meta.isProjectFileFromOlderVersion(P2), false);
  // An upload of this device: the cache keeps what went out, no notice.
  meta.noteInspectedProjectFile(project2(), on100 as never, { writerDeviceId: 'old', ownDeviceId: 'me', now: 42 });
  const out = meta.composeProjectOutgoingMeta(project2(), { deviceId: 'me', files: [null], payload: on100 as never, now: 50 });
  assert.ok(out);
  assert.deepEqual(Object.keys(out.members).sort(), ['ivan', 'me']);
  assert.equal(out.authors['hosts:h1']?.addedBy, 'ivan', 'the matching author record from the cache');
  meta.noteUploadedProjectMeta(project2(), out, on100 as never, 51);
  assert.equal(meta.isProjectFileFromOlderVersion(P2), false);
  assert.equal(meta.readProjectMetaCache(P2).meta?.members.me.seenAt, 50);

  // The 3.21 check: a newer format, another project; Freedom without projectId is Freedom's.
  assert.equal(meta.checkProjectFileMeta(project2(), { clowderMeta: { format: 3, projectId: P2 } }), 'projectFileNewerFormat');
  assert.equal(meta.checkProjectFileMeta(project2(), { clowderMeta: { format: 2 } }), 'projectFileOtherProject');
  assert.equal(meta.checkProjectFileMeta(freedom, { clowderMeta: { format: 2 } }), null);
  assert.equal(meta.checkProjectFileMeta(freedom, { hosts: [] }), null);
  assert.equal(meta.checkProjectFileMeta(resolveSyncVault('personal', null), { clowderMeta: { format: 9 } }), null, 'personal: no check');
});

test('A4 (4.5): another team (uid `team`) joined here under a `p…` id never sends the label typed here as its name; a teammate\'s Freedom keeps its name', () => {
  const PJ = 'pjoinedteamaaaaa';
  const label = 'Bob — бывший работодатель';
  const joined = {
    v: 1,
    projects: [
      { id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 },
      { id: PJ, uid: 'team', type: 'bucket', name: label, fileName: 'netcatty-team-vault.json', createdAt: 2 },
    ],
  };
  store.clear();
  store.set('clowder_projects_v1', JSON.stringify(joined));
  const channel = resolveSyncVault(PJ, joined as never);
  assert.equal(channel.uid, 'team');
  const payload = { hosts: [host('h1')], keys: [], snippets: [], customGroups: [], syncedAt: 1, teamGroupPath: 'Ops' } as never;
  const out = meta.composeProjectOutgoingMeta(channel, { deviceId: 'dev-owner', files: [], payload, now: 5 });
  assert.equal(out?.projectId, 'team');
  assert.equal(out?.projectName, undefined, 'the local label stays here');
  assert.equal(JSON.stringify(out).includes('работодатель'), false);
  const carried = meta.composeProjectOutgoingMeta(channel, {
    deviceId: 'dev-owner', files: [{ format: 2, projectId: 'team', projectName: 'Bob team' }], payload, now: 5,
  });
  assert.equal(carried?.projectName, 'Bob team', 'the file\'s own name is carried, not replaced by the label');

  // Bob (1.1, his Freedom named «Ops» by M0) reads that upload: his project keeps its name.
  const bobs = { v: 1, projects: [{ id: 'team', uid: 'team', type: 'bucket', name: 'Ops', fileName: 'netcatty-team-vault.json', createdAt: 1 }] };
  store.clear();
  store.set('clowder_projects_v1', JSON.stringify(bobs));
  meta.noteInspectedProjectFile(resolveSyncVault('team', bobs as never), { hosts: [host('h1')], clowderMeta: out } as never, {
    writerDeviceId: 'dev-owner', ownDeviceId: 'dev-bob', now: 10,
  });
  assert.deepEqual(names(), ['Ops']);
});

test('A3b (4.5, 3.13 п. 3, п. 13): a 1.0.0 file (no clowderMeta) holding a removed key in another version drops the cached `removed` record; the removed version itself keeps it', async () => {
  const { activeRemovalRecords } = await import('../../../domain/projectSpaces.ts');
  const removals = await import('./projectRemovals.ts');
  reset();
  const team = resolveSyncVault('team', registry as never);
  const key = (label: string) => ({ id: 'k1', label, type: 'ED25519', privateKey: 'PRIVATE-k1', source: 'imported', category: 'key', created: 1 });
  const onKey = (id: string, keyId?: string) => ({ ...host(id), group: 'Freedom', ...(keyId ? { identityFileId: keyId, authMethod: 'key' } : {}) });
  const removedHash = projectItemHash('keys', key('k1') as never);
  const file = (hosts: unknown[], keys: unknown[], clowderMeta?: unknown) => ({
    hosts, keys, snippets: [], customGroups: [], syncedAt: 1, teamGroupPath: 'Freedom', ...(clowderMeta ? { clowderMeta } : {}),
  }) as never;
  const cached = () => (meta.readProjectMetaCache('team').meta?.removed ?? []).map((record) => record.id);
  // The removal was delivered: the 1.1 file has the record and no k1.
  meta.noteInspectedProjectFile(team, file([onKey('f1'), onKey('f2')], [], {
    format: 2, projectId: 'team', members: {}, authors: {}, changes: [], removed: [{ kind: 'keys', id: 'k1', at: 5, by: 'owner', hash: removedHash }],
  }), { writerDeviceId: 'owner', ownDeviceId: 'b', now: 10 });
  assert.deepEqual(cached(), ['k1']);

  // п. 13: Ivan (1.0.0) sends the removed version again (his f1 still uses it): the record stays.
  meta.noteInspectedProjectFile(team, file([onKey('f1', 'k1'), onKey('f2')], [key('k1')]), { writerDeviceId: 'ivan', ownDeviceId: 'b', now: 15 });
  assert.deepEqual(cached(), ['k1'], 'the removed version itself is no edit');
  assert.equal(removals.readKnownProjectRemovals('team').has('keys:k1'), true);

  // Ivan edits k1 and uses it on f2: the edit wins, the record goes.
  meta.noteInspectedProjectFile(team, file([onKey('f1'), onKey('f2', 'k1')], [key('k1 (Ivan)')]), { writerDeviceId: 'ivan', ownDeviceId: 'b', now: 20 });
  assert.deepEqual(cached(), [], '4.5: the record goes, the key is in the file again');
  assert.equal(removals.readKnownProjectRemovals('team').has('keys:k1'), false, '7.2: k1 is not «удалён в проекте» while it is in the project');

  // Ivan takes it off f2: 1.0.0 drops the unused key (P1-K, not a removal).
  const dropped = file([onKey('f1'), onKey('f2')], []);
  meta.noteInspectedProjectFile(team, dropped, { writerDeviceId: 'ivan', ownDeviceId: 'b', now: 30 });
  const active = activeRemovalRecords({ file: dropped, fileRemoved: [], cacheRemoved: removals.createProjectRemovalsAccess('team').cachedRemoved() });
  assert.deepEqual(active, [], 'no removal in force: the absence is no removal (3.13 п. 11)');
  const out = meta.composeProjectOutgoingMeta(team, { deviceId: 'b', files: [null], payload: dropped, now: 40 });
  assert.deepEqual(out?.removed ?? [], [], 'the upload never publishes the old record again');
});

test('A8 gate4-1 (4.5, 3.13 п. 6): a `removed` record this device saw cancelled (the item back in the file) stays cancelled when a device that missed that file sends it again — never active, never cached, never carried; a new removal of the item is', async () => {
  const { activeRemovalRecords } = await import('../../../domain/projectSpaces.ts');
  const removals = await import('./projectRemovals.ts');
  reset();
  const team = resolveSyncVault('team', registry as never);
  const key = (label: string) => ({ id: 'k1', label, type: 'ED25519', privateKey: 'PRIVATE-k1', source: 'imported', category: 'key', created: 1 });
  const onKey = (id: string, keyId?: string) => ({ ...host(id), group: 'Freedom', ...(keyId ? { identityFileId: keyId, authMethod: 'key' } : {}) });
  const removedHash = projectItemHash('keys', key('k1') as never);
  const record = { kind: 'keys', id: 'k1', at: 5, by: 'owner', hash: removedHash };
  const file = (hosts: unknown[], keys: unknown[], removed?: unknown[]) => ({
    hosts, keys, snippets: [], customGroups: [], syncedAt: 1, teamGroupPath: 'Freedom',
    ...(removed ? { clowderMeta: { format: 2, projectId: 'team', members: {}, authors: {}, changes: [], removed } } : {}),
  }) as never;
  const cached = () => (meta.readProjectMetaCache('team').meta?.removed ?? []).map((item) => item.id);
  const access = () => removals.createProjectRemovalsAccess('team');
  meta.noteInspectedProjectFile(team, file([onKey('f1')], [], [record]), { writerDeviceId: 'owner', ownDeviceId: 'me', now: 10 });
  assert.deepEqual(cached(), ['k1']);
  // Ivan (1.0.0) has an edited k1 in the file: the record goes — cancelled here.
  meta.noteInspectedProjectFile(team, file([onKey('f1', 'k1')], [key('k1 (Ivan)')]), { writerDeviceId: 'ivan', ownDeviceId: 'me', now: 20 });
  assert.deepEqual(cached(), []);
  assert.deepEqual(access().cancelledRemoved?.().map((item) => [item.id, item.at, item.hash]), [['k1', 5, removedHash]]);
  // B (offline meanwhile) sends the same record again from its cache, with its marked duplicate.
  const stale = {
    ...(file([onKey('f1')], [], [record]) as object),
    syncMeta: { deletions: [{ entityType: 'keys', id: 'k1', deletedAt: 5, deviceId: `clowder-r4:${removedHash}` }] },
  } as never;
  meta.noteInspectedProjectFile(team, stale, { writerDeviceId: 'b', ownDeviceId: 'me', now: 30 });
  assert.deepEqual(cached(), [], 'not learnt again');
  assert.deepEqual(activeRemovalRecords({
    file: stale, fileRemoved: [record as never], cacheRemoved: access().cachedRemoved(), cancelled: access().cancelledRemoved?.(),
  }), [], 'not in force: neither the record nor its marked duplicate');
  assert.equal(activeRemovalRecords({ file: stale, fileRemoved: [record as never] }).length, 1, 'without the list it would be');
  const out = meta.composeProjectOutgoingMeta(team, { deviceId: 'me', files: [(stale as { clowderMeta: unknown }).clowderMeta], payload: file([onKey('f1')], []), now: 40 });
  assert.deepEqual(out?.removed ?? [], [], 'never carried');
  // A new removal of the item (another time) is in force.
  const again = { ...record, at: 50, hash: projectItemHash('keys', key('k1 (Ivan)') as never) };
  meta.noteInspectedProjectFile(team, file([onKey('f1')], [], [again]), { writerDeviceId: 'owner', ownDeviceId: 'me', now: 60 });
  assert.deepEqual(cached(), ['k1']);
  assert.deepEqual(activeRemovalRecords({
    file: file([onKey('f1')], []), fileRemoved: [again as never], cancelled: access().cancelledRemoved?.(),
  }).map((item) => item.at), [50]);
  // п. 13: a 1.0.0 file holding the removed version itself cancels nothing.
  meta.noteInspectedProjectFile(team, file([onKey('f1', 'k1')], [key('k1 (Ivan)')]), { writerDeviceId: 'ivan', ownDeviceId: 'me', now: 70 });
  assert.deepEqual(cached(), ['k1'], 'the removed version itself is no edit');
  assert.deepEqual(access().cancelledRemoved?.().map((item) => item.at), [5]);
});

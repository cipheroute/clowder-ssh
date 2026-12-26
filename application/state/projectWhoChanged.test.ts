/**
 * «Кто что изменил» through the real round (fork: Clowder projects,
 * docs/clowder/projects-design.md section 8, 7.6, 7.7, 4.5; 10.2 A6 —
 * Clowder 1.2): WHO-2, WHO-3, WHO-4, WHO-5, WHO-7.
 *
 * The REAL Freedom CloudSyncManager (key setup, encryption, the upload-time
 * merge of syncAllProviders, decorate, the stored base) with an in-memory
 * provider adapter, the real round on the real device config, agreement,
 * list, marks of 3.22 and metadata cache. Freedom is by its list (after
 * migration_v1). Teammates write the shared fake file directly: on 1.2
 * (records, as this version writes them), on 1.1.1 (its metadata merge
 * carries the records, writes none) or on Clowder 1.0.0 (its upload loses
 * `clowderMeta`).
 *
 * Its own file: the team manager is a process-wide singleton.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';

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

// WHO-4: nothing on the way to the file asks for the computer name.
const realHostname = os.hostname.bind(os);
let hostnameCalls = 0;
(os as { hostname: () => string }).hostname = () => {
  hostnameCalls += 1;
  return realHostname();
};

const cfg = await import('../../infrastructure/services/teamSyncConfig.ts');
const { getCloudSyncManager } = await import('../../infrastructure/services/CloudSyncManager.ts');
const { EncryptionService } = await import('../../infrastructure/services/EncryptionService.ts');
const { runTeamSync } = await import('./useTeamSync.ts');
const { projectItemHash } = await import('../../domain/projectSpaces.ts');
const clowder = await import('../../domain/clowderProjects.ts');
const { formatClowderMetaTime } = await import('../../domain/clowderMetaAuthors.ts');
const projectMeta = await import('./projects/projectMeta.ts');
const otherDevice = await import('./projects/projectOtherDevice.ts');
const texts = await import('./projects/projectWhoChanged.ts');
const { ruTeamSyncMessages } = await import('../i18n/locales/ru/teamSync.ts');

const TEAM = 'Freedom';
const PASSWORD = 'team-pass-123';
const IVAN = 'device-ivan-0000a1f3';
const OWNER = 'device-owner-00005e7d';
const OLD = 'device-on-100';
const MIGRATION_KEY = 'clowder_project_local_v1:team::migration_v1';
const MEMBERS_KEY = 'clowder_project_local_v1:team::space_members_v1';
const CACHE_KEY = 'clowder_project_local_v1:team::meta_cache_v1';
const MARKS_KEY = 'clowder_project_local_v1:team::from_other_device_v1';
const NAME_KEY = 'clowder_project_local_v1:team::member_name_v1';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const ru: (key: string, values?: Record<string, string | number>) => string = (key, values) =>
  (ruTeamSyncMessages as Record<string, string>)[key].replace(/\{(\w+)\}/g, (_match, name: string) => String(values?.[name] ?? ''));
const at = (day: number, hours: number, minutes: number) => new Date(2026, 9, day, hours, minutes).getTime();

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
const round = (extra: Record<string, unknown> = {}) => runTeamSync({ trigger: 'manual', getLocalData: () => vault, applyResult, ...extra } as Any);
const cloud = async (): Promise<Any> => EncryptionService.decryptPayload(cloudFile, PASSWORD);
const metaOf = async (): Promise<Any> => (await cloud()).clowderMeta;
const who = () => projectMeta.readProjectWhoChanged('team');
const authorText = (id: string, kind = 'hosts') => texts.describeProjectItemAuthors(ru, who(), `${kind}:${id}`, OWN);

/** A teammate's upload on top of the current file (its deletion records carried). */
async function teammateUpload(change: (payload: Any) => Any, deviceId = IVAN, appVersion = '1.2.0') {
  const current = await cloud();
  const next = change(clone(current));
  next.syncedAt = current.syncedAt + 10;
  next.syncMeta = { ...current.syncMeta, baseSyncedAt: current.syncedAt, deviceId };
  cloudFile = await EncryptionService.encryptPayload(next, PASSWORD, deviceId, deviceId, appVersion, cloudFile.meta.version);
}
/** A member on Clowder 1.1.1: its upload carries `clowderMeta` (merged as 1.1.1 merges it) and writes no record. */
const uploadOn111 = (change: (payload: Any) => Any, deviceId = IVAN) =>
  teammateUpload((payload: Any) => {
    const next = change(payload);
    const file = clowder.readClowderMetaFor(payload, 'team');
    return {
      ...next,
      clowderMeta: clowder.mergeClowderMeta({
        uid: 'team',
        self: { deviceId, name: 'Иван', now: Date.now() },
        files: [file],
        items: projectMeta.projectMetaItems(clowder.withoutClowderMeta(next)),
      }),
    };
  }, deviceId, '1.1.1');
/** Clowder 1.0.0 builds its upload field by field: `clowderMeta` is lost. */
const uploadOn100 = (change: (payload: Any) => Any = (payload) => payload) =>
  teammateUpload((payload: Any) => {
    const { clowderMeta: _lost, ...rest } = change(payload);
    return rest;
  }, OLD, '1.0.0');

/** A fresh Freedom: this device («Владелец» here) adds three hosts on one listed key and an unused listed key. */
async function freshFreedom(name = 'Владелец') {
  cfg.setTeamSyncGroupPath(TEAM);
  cloudFile = null;
  mgr.clearSyncBase();
  globalThis.localStorage.removeItem(CACHE_KEY);
  globalThis.localStorage.removeItem(MARKS_KEY);
  globalThis.localStorage.removeItem(projectMeta.CLOWDER_DEVICE_LABEL_STORAGE_KEY);
  globalThis.localStorage.setItem(NAME_KEY, JSON.stringify(name));
  vault = {
    hosts: [host('h1', { identityFileId: 'k1' }), host('h2'), host('h3')],
    keys: [sshKey('k1'), sshKey('k2')],
    identities: [], proxyProfiles: [], snippets: [], customGroups: [TEAM], snippetPackages: [], groupConfigs: [],
  };
  listFreedom(['k1', 'k2']);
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
const lines = (meta: Any, by: string) => meta.changes.filter((change: Any) => change.by === by).map((change: Any) => `${change.kind}:${change.id}:${change.action}`);

// ---------------------------------------------------------------------------
// The records of an upload (section 8)
// ---------------------------------------------------------------------------

test('A6 an upload records what it added, changed and removed — never the metadata alone, never a 1.0.0-dropped key as new', async () => {
  await freshFreedom();
  let meta = await metaOf();
  assert.deepEqual(lines(meta, OWN).sort(), ['hosts:h1:added', 'hosts:h2:added', 'hosts:h3:added', 'keys:k1:added', 'keys:k2:added']);
  assert.equal(meta.authors['hosts:h1'].addedBy, OWN);
  assert.equal(meta.members[OWN].name, 'Владелец');
  // An edit: one «изменил», the addition kept.
  editHost('h2', { port: 2202 });
  assert.equal((await round()).status, 'pushed');
  meta = await metaOf();
  assert.deepEqual(lines(meta, OWN).filter((line: string) => line.endsWith(':changed')), ['hosts:h2:changed']);
  assert.equal(meta.authors['hosts:h2'].addedBy, OWN);
  assert.equal(meta.authors['hosts:h2'].changedBy, OWN);
  assert.equal(meta.authors['hosts:h2'].hash, hostHash(vault.hosts.find((item: Any) => item.id === 'h2')));
  // A host taken out of the group (P2) → «удалил».
  editHost('h3', { group: 'Личное' });
  vault = { ...vault, customGroups: [...vault.customGroups, 'Личное'] };
  assert.equal((await round()).status, 'pushed');
  meta = await metaOf();
  assert.ok(lines(meta, OWN).includes('hosts:h3:removed'));
  assert.equal(meta.authors['hosts:h3'], undefined);
  // The page reads them from the cache: the newest first.
  const recent = texts.describeRecentChanges(ru, who(), OWN);
  assert.equal(recent[0].what, 'хост «h3»');
  assert.equal(recent[0].action, 'удалил');
  assert.equal(recent[0].who, 'Владелец');
});

// ---------------------------------------------------------------------------
// WHO-2
// ---------------------------------------------------------------------------

test('WHO-2 record with another hash → «author unknown» (a member on 1.1.1 changed the item)', async () => {
  await freshFreedom();
  const addedAt = (await metaOf()).authors['hosts:h1'].addedAt;
  // Ivan on Clowder 1.1.1 changes h1: his upload keeps the record of the old content.
  await uploadOn111((payload: Any) => ({
    ...payload,
    hosts: payload.hosts.map((item: Any) => (item.id === 'h1' ? { ...item, port: 2299 } : item)),
  }));
  const carried = (await metaOf()).authors['hosts:h1'];
  assert.equal(carried.addedBy, OWN, '1.1.1 carries the record');
  assert.notEqual(carried.hash, hostHash((await cloud()).hosts.find((item: Any) => item.id === 'h1')), 'for the old content');
  assert.equal((await round()).status, 'pulled');
  assert.equal(
    authorText('h1'),
    `Добавил: Владелец, ${formatClowderMetaTime(addedAt)}. Автор последней правки неизвестен (участник на старой версии).`,
  );
  assert.equal(authorText('h2'), `Добавил: Владелец, ${formatClowderMetaTime(addedAt)}.`, 'an item nobody changed');
  // This device edits it: its record is the content again.
  editHost('h1', { port: 2300 });
  assert.equal((await round()).status, 'pushed');
  const record = (await metaOf()).authors['hosts:h1'];
  assert.equal(record.changedBy, OWN);
  assert.equal(record.addedBy, OWN, 'the addition kept');
  assert.equal(authorText('h1'), `Добавил: Владелец, ${formatClowderMetaTime(addedAt)}. Изменил: Владелец, ${formatClowderMetaTime(record.changedAt)}.`);
});

// ---------------------------------------------------------------------------
// WHO-3
// ---------------------------------------------------------------------------

test('WHO-3 restored from cache after a 1.0.0 upload', async () => {
  await freshFreedom();
  // Ivan (1.2) adds a host: his record and his line.
  const ivanAt = at(15, 14, 2);
  await teammateUpload((payload: Any) => ({
    ...payload,
    hosts: [...payload.hosts, host('b1')],
    clowderMeta: {
      ...payload.clowderMeta,
      members: { ...payload.clowderMeta.members, [IVAN]: { name: 'Иван', seenAt: ivanAt } },
      authors: { ...payload.clowderMeta.authors, 'hosts:b1': { addedBy: IVAN, addedAt: ivanAt, hash: hostHash(host('b1')) } },
      changes: [...payload.clowderMeta.changes, { at: ivanAt, by: IVAN, kind: 'hosts', id: 'b1', label: 'b1', action: 'added' }],
    },
  }));
  assert.equal((await round()).status, 'pulled');
  const before = await metaOf();
  // A member on Clowder 1.0.0 changes h2: the file loses the metadata and the key no host uses (k2).
  await uploadOn100((payload: Any) => ({
    ...payload,
    hosts: payload.hosts.map((item: Any) => (item.id === 'h2' ? { ...item, port: 2002 } : item)),
    keys: payload.keys.filter((key: Any) => key.id !== 'k2'),
  }));
  assert.equal((await cloud()).clowderMeta, undefined);
  assert.equal((await round()).status, 'pulled');
  // The marks still know: from the cache.
  assert.equal(authorText('b1'), 'Добавил: Иван, 15.10\u00a014:02.');
  assert.match(authorText('h2') ?? '', /Автор последней правки неизвестен/, '1.0.0 changed it: whose edit is not known');
  // This device's next upload brings the metadata back.
  editHost('h3', { port: 2033 });
  assert.equal((await round()).status, 'pushed');
  const meta = await metaOf();
  assert.deepEqual(Object.keys(meta.members).sort(), [IVAN, OWN].sort(), 'members back');
  assert.deepEqual(meta.authors['hosts:b1'], before.authors['hosts:b1'], 'the record whose hash matches is back');
  assert.deepEqual(meta.authors['keys:k2'], before.authors['keys:k2'], 'the key 1.0.0 dropped goes up again with its record');
  assert.equal(lines(meta, OWN).filter((line: string) => line === 'keys:k2:added').length, 1, 'and no new «добавил» for it');
  assert.notEqual(meta.authors['hosts:h2']?.hash, before.authors['hosts:h2'].hash, 'the record for the content 1.0.0 replaced is not back');
  assert.ok(!lines(meta, OWN).includes('hosts:h2:changed'), 'nor is the 1.0.0 edit written as this device\'s');
  for (const change of before.changes) {
    assert.ok(meta.changes.some((line: Any) => JSON.stringify(line) === JSON.stringify(change)), `the line ${change.kind}:${change.id}:${change.action} is back`);
  }
  assert.ok(lines(meta, OWN).includes('hosts:h3:changed'));
  assert.equal(meta.authors['hosts:h3'].addedBy, OWN, 'the addition of an item this device changed after the 1.0.0 upload is kept');
  assert.equal(meta.authors['hosts:h3'].addedAt, before.authors['hosts:h3'].addedAt);
});

test('A6 (s2 fix) the file lacks an item the records know, and this device sends another version: «изменил», the addition kept', async () => {
  // (a) Ivan adds a key no host uses; a member on Clowder 1.0.0 uploads without it; this device renames it.
  await freshFreedom();
  const ivanAt = at(15, 14, 2);
  const kIvan = sshKey('kivan');
  listFreedom(['k1', 'k2', 'kivan']);
  await teammateUpload((payload: Any) => ({
    ...payload,
    keys: [...payload.keys, kIvan],
    clowderMeta: {
      ...payload.clowderMeta,
      members: { ...payload.clowderMeta.members, [IVAN]: { name: 'Иван', seenAt: ivanAt } },
      authors: { ...payload.clowderMeta.authors, 'keys:kivan': { addedBy: IVAN, addedAt: ivanAt, hash: projectItemHash('keys', kIvan as Any) } },
      changes: [...payload.clowderMeta.changes, { at: ivanAt, by: IVAN, kind: 'keys', id: 'kivan', label: 'kivan', action: 'added' }],
    },
  }));
  assert.equal((await round()).status, 'pulled');
  assert.equal(authorText('kivan', 'keys'), 'Добавил: Иван, 15.10\u00a014:02.');
  await uploadOn100((payload: Any) => ({ ...payload, keys: payload.keys.filter((key: Any) => key.id !== 'kivan') }));
  vault = { ...vault, keys: vault.keys.map((key: Any) => (key.id === 'kivan' ? { ...key, label: 'kivan-renamed' } : key)) };
  await round();
  let meta = await metaOf();
  assert.equal((await cloud()).keys.find((key: Any) => key.id === 'kivan')?.label, 'kivan-renamed', 'it goes up again');
  const record = meta.authors['keys:kivan'];
  assert.equal(record.addedBy, IVAN, 'Ivan added it');
  assert.equal(record.addedAt, ivanAt);
  assert.equal(record.changedBy, OWN, 'this device changed it');
  assert.deepEqual(
    meta.changes.filter((change: Any) => change.id === 'kivan').map((change: Any) => [change.by, change.action]),
    [[IVAN, 'added'], [OWN, 'changed']],
    'no second «добавил»',
  );
  assert.equal(authorText('kivan', 'keys'), `Добавил: Иван, 15.10\u00a014:02. Изменил: Владелец, ${formatClowderMetaTime(record.changedAt)}.`);

  // (b) The project file is deleted from the cloud; this device edits a host and its round uploads everything again.
  await freshFreedom();
  const before = await metaOf();
  cloudFile = null;
  editHost('h2', { port: 4444 });
  assert.equal((await round()).status, 'pushed');
  meta = await metaOf();
  const fresh = lines(meta, OWN).filter((line: string) => !before.changes.some((change: Any) => `${change.kind}:${change.id}:${change.action}` === line));
  assert.deepEqual(fresh, ['hosts:h2:changed'], 'the unchanged items are no new ones, the edited one is a change');
  assert.equal(meta.authors['hosts:h2'].addedBy, OWN);
  assert.equal(meta.authors['hosts:h2'].addedAt, before.authors['hosts:h2'].addedAt, 'the addition kept');
  assert.equal(meta.authors['hosts:h2'].changedBy, OWN);
  assert.deepEqual(meta.authors['hosts:h1'], before.authors['hosts:h1'], 'an unchanged item keeps its record');
});

// ---------------------------------------------------------------------------
// WHO-4
// ---------------------------------------------------------------------------

test('WHO-4 file never contains os hostname; device label only when entered', async () => {
  hostnameCalls = 0;
  await freshFreedom('Иван');
  const hostname = realHostname();
  const check = async (what: string) => {
    const envelope = JSON.stringify(cloudFile);
    const content = JSON.stringify(await cloud());
    if (hostname.length >= 3) {
      assert.equal(envelope.includes(hostname), false, `${what}: no computer name in the envelope`);
      assert.equal(content.includes(hostname), false, `${what}: no computer name in the content`);
    }
  };
  let meta = await metaOf();
  assert.deepEqual(Object.keys(meta.members[OWN]).sort(), ['name', 'seenAt'], 'no device label unless entered');
  await check('no label');
  // «Подпись этого устройства» entered on the project page: it goes with the next upload.
  assert.equal(projectMeta.writeClowderDeviceLabel('  ноутбук  '), true);
  editHost('h1', { port: 2101 });
  assert.equal((await round()).status, 'pushed');
  meta = await metaOf();
  assert.equal(meta.members[OWN].deviceLabel, 'ноутбук');
  await check('a label');
  // Cleared: gone from the next upload.
  assert.equal(projectMeta.writeClowderDeviceLabel(''), true);
  assert.equal(projectMeta.readClowderDeviceLabel(), null);
  editHost('h1', { port: 2102 });
  assert.equal((await round()).status, 'pushed');
  meta = await metaOf();
  assert.equal('deviceLabel' in meta.members[OWN], false);
  // The records name a device id, never a name.
  for (const record of Object.values(meta.authors) as Any[]) {
    for (const field of ['addedBy', 'changedBy']) if (record[field]) assert.equal(record[field], OWN);
  }
  assert.equal(hostnameCalls, 0, 'nothing asked for the computer name');
  // Two devices of one person without a label: «Иван (устройство …a1f3)».
  await teammateUpload((payload: Any) => ({
    ...payload,
    clowderMeta: { ...payload.clowderMeta, members: { ...payload.clowderMeta.members, [IVAN]: { name: 'Иван', seenAt: 5 } } },
  }));
  assert.equal((await round()).status, 'pulled');
  assert.equal(texts.describeProjectMember(ru, who().members, IVAN, OWN), 'Иван (устройство …a1f3)');
});

// ---------------------------------------------------------------------------
// WHO-5
// ---------------------------------------------------------------------------

test('WHO-5 conflict texts of 7.7 — the round that kept its version names the item, and that member\'s next pull tells them', async () => {
  await freshFreedom('Анна');
  // (a) Both changed h1 since the last sync: Ivan sent first, this device's round keeps its version (P3).
  const ivanAt = at(15, 14, 2);
  editHost('h1', { port: 2201 });
  const ivanH1 = host('h1', { identityFileId: 'k1', label: 'h1-ivan' });
  await teammateUpload((payload: Any) => ({
    ...payload,
    hosts: payload.hosts.map((item: Any) => (item.id === 'h1' ? ivanH1 : item)),
    clowderMeta: {
      ...payload.clowderMeta,
      members: { ...payload.clowderMeta.members, [IVAN]: { name: 'Иван', seenAt: ivanAt } },
      authors: { ...payload.clowderMeta.authors, 'hosts:h1': { ...payload.clowderMeta.authors['hosts:h1'], changedBy: IVAN, changedAt: ivanAt, hash: hostHash(ivanH1) } },
    },
  }));
  const result = await round();
  assert.equal(result.status, 'pulled');
  assert.equal(result.pushedAfterPull, true);
  assert.equal((await cloud()).hosts.find((item: Any) => item.id === 'h1').port, 2201, 'this version stayed');
  assert.deepEqual(result.editConflicts, [{ kind: 'hosts', id: 'h1', label: 'h1', at: result.editConflicts[0].at, theirs: { by: IVAN, at: ivanAt } }]);
  assert.equal(
    texts.describeEditConflict(ru, result.editConflicts[0], who().members, OWN),
    'Хост «h1» меняли вы и Иван. Оставлена ваша версия, правка участника от 15.10\u00a014:02 заменена.',
  );
  assert.deepEqual((await metaOf()).authors['hosts:h1'].replaced, { by: IVAN, at: ivanAt, hash: hostHash(ivanH1) }, 'the record says whose version it replaced');

  // (b) The same when Ivan's upload lands while this device's upload is on its way (the manager merges).
  editHost('h2', { port: 2202 });
  const ivanH2 = host('h2', { label: 'h2-ivan' });
  const restore = landBeforeUpload(() => teammateUpload((payload: Any) => ({
    ...payload,
    hosts: payload.hosts.map((item: Any) => (item.id === 'h2' ? ivanH2 : item)),
    clowderMeta: {
      ...payload.clowderMeta,
      authors: { ...payload.clowderMeta.authors, 'hosts:h2': { changedBy: IVAN, changedAt: at(15, 14, 3), hash: hostHash(ivanH2) } },
    },
  })));
  let merged: Any;
  try {
    merged = await round();
  } finally {
    restore();
  }
  assert.equal(merged.status, 'pushed');
  assert.equal(merged.mergedTeamChanges, true);
  assert.deepEqual(merged.editConflicts?.map((conflict: Any) => [conflict.id, conflict.theirs]), [['h2', { by: IVAN, at: at(15, 14, 3) }]]);

  // (c) Now this device is the one whose edit is replaced. Its edit of h3 went out…
  editHost('h3', { port: 2303 });
  assert.equal((await round()).status, 'pushed');
  const mine = (await metaOf()).authors['hosts:h3'];
  // … and the owner (1.2) changed h3 at the same time; his round kept his version and says so.
  const ownerAt = at(15, 14, 5);
  const ownerH3 = host('h3', { label: 'h3-owner' });
  await teammateUpload((payload: Any) => ({
    ...payload,
    hosts: payload.hosts.map((item: Any) => (item.id === 'h3' ? ownerH3 : item)),
    clowderMeta: {
      ...payload.clowderMeta,
      members: { ...payload.clowderMeta.members, [OWNER]: { name: 'Владелец', seenAt: ownerAt } },
      authors: {
        ...payload.clowderMeta.authors,
        'hosts:h3': { changedBy: OWNER, changedAt: ownerAt, hash: hostHash(ownerH3), replaced: { by: OWN, at: mine.changedAt, hash: mine.hash } },
      },
    },
  }), OWNER);
  const pulled = await round();
  assert.equal(pulled.status, 'pulled');
  assert.equal(vault.hosts.find((item: Any) => item.id === 'h3').label, 'h3-owner', 'this device holds the owner\'s version now');
  assert.deepEqual(pulled.replacedEdits?.map((edit: Any) => [edit.id, edit.ownAt, edit.by, edit.at]), [['h3', mine.changedAt, OWNER, ownerAt]]);
  assert.equal(
    texts.describeReplacedEdit(ru, pulled.replacedEdits[0], who().members, OWN),
    `Ваша правка «h3-owner» от ${formatClowderMetaTime(mine.changedAt)} заменена правкой участника Владелец от 15.10\u00a014:05.`,
  );
  // Told once.
  editHost('h1', { port: 2211 });
  assert.equal((await round()).replacedEdits, undefined);

  // (d) A plain later edit of the owner (he had this device's version) names nothing.
  editHost('h2', { port: 2222 });
  assert.equal((await round()).status, 'pushed');
  const ownerH2 = { ...(await cloud()).hosts.find((item: Any) => item.id === 'h2'), label: 'h2-owner' };
  await teammateUpload((payload: Any) => ({
    ...payload,
    hosts: payload.hosts.map((item: Any) => (item.id === 'h2' ? ownerH2 : item)),
    clowderMeta: { ...payload.clowderMeta, authors: { ...payload.clowderMeta.authors, 'hosts:h2': { changedBy: OWNER, changedAt: ownerAt + 1, hash: hostHash(ownerH2) } } },
  }), OWNER);
  const later = await round();
  assert.equal(later.status, 'pulled');
  assert.equal(later.replacedEdits, undefined);
  assert.equal(later.editConflicts, undefined);

  // (e) Replaced, but this device changed the item again meanwhile: not «заменена» — the round names the conflict instead.
  editHost('h3', { port: 2333 });
  assert.equal((await round()).status, 'pushed');
  const mine2 = (await metaOf()).authors['hosts:h3'];
  editHost('h3', { port: 2334 });
  const ownerH3b = host('h3', { label: 'h3-owner-2' });
  await teammateUpload((payload: Any) => ({
    ...payload,
    hosts: payload.hosts.map((item: Any) => (item.id === 'h3' ? ownerH3b : item)),
    clowderMeta: {
      ...payload.clowderMeta,
      authors: {
        ...payload.clowderMeta.authors,
        'hosts:h3': { changedBy: OWNER, changedAt: ownerAt + 2, hash: hostHash(ownerH3b), replaced: { by: OWN, at: mine2.changedAt, hash: mine2.hash } },
      },
    },
  }), OWNER);
  const again = await round();
  assert.equal(again.replacedEdits, undefined, 'this device does not hold the owner\'s version');
  assert.deepEqual(again.editConflicts?.map((conflict: Any) => [conflict.id, conflict.theirs.by]), [['h3', OWNER]]);
});

// ---------------------------------------------------------------------------
// WHO-7
// ---------------------------------------------------------------------------

test('WHO-7 items held by 3.22 marks are not recorded as changed', async () => {
  await freshFreedom();
  const start = await metaOf();
  // A new key of the project here, not sent yet.
  vault = { ...vault, keys: [...vault.keys, sshKey('k3')] };
  listFreedom(['k1', 'k2', 'k3']);
  // Personal sync brings changes of the project from another device of yours: h2, the key k1, and k3.
  const before = clone(vault);
  const after = {
    ...vault,
    hosts: vault.hosts.map((item: Any) => (item.id === 'h2' ? { ...item, port: 2002 } : item)),
    keys: vault.keys.map((key: Any) => (key.id === 'k1' || key.id === 'k3' ? { ...key, label: `${key.id}-other-device` } : key)),
  };
  const marked = otherDevice.recordPersonalApplyMarks(before, after);
  assert.deepEqual(marked.team.map((mark: Any) => `${mark.kind}:${mark.id}:${mark.what}`).sort(), ['hosts:h2:changed', 'keys:k1:changed', 'keys:k3:changed']);
  vault = after;
  // This device's own edit goes out as usual; the held ones are not recorded — h2 and k1 go as the
  // file has them. k3 (no version in the file) goes all the same because h3 uses it (3.22 keeps no
  // dangling reference): it has gone, so it is recorded.
  editHost('h3', { port: 2303, identityFileId: 'k3' });
  assert.equal((await round()).status, 'pushed');
  let meta = await metaOf();
  const fresh = (all: string[]) => all.filter((line: string) => !start.changes.some((change: Any) => `${change.kind}:${change.id}:${change.action}` === line));
  assert.deepEqual(fresh(lines(meta, OWN)).sort(), ['hosts:h3:changed', 'keys:k3:added']);
  assert.deepEqual(meta.authors['hosts:h2'], start.authors['hosts:h2']);
  assert.deepEqual(meta.authors['keys:k1'], start.authors['keys:k1']);
  assert.ok((await cloud()).keys.some((key: Any) => key.id === 'k3'), 'k3 went (h3 uses it)');
  assert.equal((await cloud()).hosts.find((item: Any) => item.id === 'h2').port, 22);
  assert.equal((await cloud()).keys.find((key: Any) => key.id === 'k1').label, 'k1', 'held: the file\'s version went');
  // «Отправить в проект»: now they go — and are recorded.
  const summary = otherDevice.readOtherDeviceSummary().find((entry: Any) => entry.projectId === 'team');
  assert.ok(summary?.needsAnswer);
  const sent = await round({ teamOtherDevice: { groupPath: TEAM, action: 'send', marks: otherDevice.shownOtherDeviceMarks(summary) } });
  assert.equal(sent.status, 'pushed');
  meta = await metaOf();
  assert.deepEqual(fresh(lines(meta, OWN)).sort(), ['hosts:h2:changed', 'hosts:h3:changed', 'keys:k1:changed', 'keys:k3:added']);
  assert.equal(meta.authors['hosts:h2'].changedBy, OWN);
  assert.equal(meta.authors['keys:k1'].changedBy, OWN);
});

// ---------------------------------------------------------------------------
// The version an upload compares with (section 8, A6 r2)
// ---------------------------------------------------------------------------

const { makeEncryptedCredentialPlaceholder } = await import('../../domain/credentialsTestFixtures.ts');
/** The lines of this device that `start` did not have yet. */
const freshLines = (start: Any, meta: Any) =>
  lines(meta, OWN).filter((line: string) => !start.changes.some((change: Any) => `${change.kind}:${change.id}:${change.action}` === line));

test('A6 (r2) a rename of the project group here: its upload records every host as changed by this device — no «автор неизвестен»', async () => {
  await freshFreedom();
  vault = { ...vault, groupConfigs: [{ path: TEAM, username: 'admin' }] };
  assert.equal((await round()).status, 'pushed');
  const start = await metaOf();
  // Freedom → FreedomVPN here, followed by the team config (`renamedFrom`); the file still carries «Freedom».
  const snapshot = () => ({ hosts: vault.hosts.map((item: Any) => ({ id: item.id, group: item.group })), groups: vault.customGroups, configs: [] });
  const before = snapshot();
  vault = {
    ...vault,
    hosts: vault.hosts.map((item: Any) => ({ ...item, group: 'FreedomVPN' })),
    customGroups: ['FreedomVPN'],
    groupConfigs: [{ path: 'FreedomVPN', username: 'admin' }],
  };
  try {
    assert.ok(cfg.followTeamGroupPathAfterMutation(before as Any, snapshot() as Any), 'the rename is followed');
    assert.equal(cfg.readTeamSyncAgreement().renamedFrom, TEAM);
    const result = await round();
    assert.ok(result.status === 'pushed' || (result.status === 'pulled' && result.pushedAfterPull), result.status);
    assert.equal(result.editConflicts, undefined, 'a rename is no conflict');
    const file = await cloud();
    assert.equal(file.teamGroupPath, 'FreedomVPN');
    const meta = await metaOf();
    assert.deepEqual(freshLines(start, meta).sort(), [
      'groupConfigs:Freedom:removed', 'groupConfigs:FreedomVPN:added', 'hosts:h1:changed', 'hosts:h2:changed', 'hosts:h3:changed',
    ]);
    for (const id of ['h1', 'h2', 'h3']) {
      const record = meta.authors[`hosts:${id}`];
      assert.equal(record.hash, hostHash(file.hosts.find((item: Any) => item.id === id)), `${id}: the record is for the content (every member's pull)`);
      assert.equal(record.addedAt, start.authors[`hosts:${id}`].addedAt, `${id}: the addition kept`);
      assert.equal(authorText(id), `Добавил: Владелец, ${formatClowderMetaTime(record.addedAt)}. Изменил: Владелец, ${formatClowderMetaTime(record.changedAt)}.`);
    }
    assert.deepEqual(meta.authors['keys:k1'], start.authors['keys:k1'], 'a key has no group: unchanged');
  } finally {
    cfg.setTeamSyncGroupPath(TEAM);
  }
});

test('A6 (r2) a teammate renamed the group and this device switched while its base is still the old group\'s: no conflict named', async () => {
  await freshFreedom();
  const start = await metaOf();
  // Ivan (1.2) renames Freedom → FreedomVPN and uploads (his records for the renamed hosts).
  await teammateUpload((payload: Any) => {
    const hosts = payload.hosts.map((item: Any) => ({ ...item, group: 'FreedomVPN' }));
    const authors = { ...payload.clowderMeta.authors };
    for (const item of hosts) authors[`hosts:${item.id}`] = { ...authors[`hosts:${item.id}`], changedBy: IVAN, changedAt: at(15, 14, 2), hash: hostHash(item) };
    return { ...payload, teamGroupPath: 'FreedomVPN', hosts, customGroups: ['FreedomVPN'], clowderMeta: { ...payload.clowderMeta, authors } };
  });
  editHost('h2', { port: 2222 });
  try {
    await assert.rejects(round(), /group mismatch/);
    // «Переключиться на группу FreedomVPN»: the stored base still names «Freedom».
    cfg.switchTeamSyncGroupToTeamFile('FreedomVPN');
    const result = await round();
    assert.ok(result.status === 'pushed' || (result.status === 'pulled' && result.pushedAfterPull), result.status);
    assert.equal(result.editConflicts, undefined, 'only this device changed h2 (the rename is no edit of it)');
    const meta = await metaOf();
    assert.deepEqual(freshLines(start, meta), ['hosts:h2:changed']);
    assert.equal(meta.authors['hosts:h2'].replaced, undefined);
    assert.equal((await cloud()).hosts.find((item: Any) => item.id === 'h2').port, 2222);
  } finally {
    cfg.setTeamSyncGroupPath(TEAM);
  }
});

test('A6 (r2) «Сделать общей эту группу» over another group\'s file: nothing of that file is recorded', async () => {
  await freshFreedom();
  const start = await metaOf();
  await teammateUpload((payload: Any) => ({
    ...payload,
    teamGroupPath: 'Other',
    hosts: [host('o1', { group: 'Other' }), host('o2', { group: 'Other' })],
    keys: [],
    customGroups: ['Other'],
  }));
  // «Не выбрана», then Freedom again: nothing agreed — the round asks (R6).
  cfg.setTeamSyncGroupPath(null);
  cfg.setTeamSyncGroupPath(TEAM);
  await assert.rejects(round(), /joinNeedsConfirmation/);
  const result = await round({ teamReplace: { groupPath: TEAM, replacesGroupPath: 'Other' } });
  assert.equal(result.status, 'pushed');
  assert.deepEqual((await cloud()).hosts.map((item: Any) => item.id), ['h1', 'h2', 'h3']);
  assert.deepEqual(freshLines(start, await metaOf()), [], 'neither «удалил» for o1, o2 nor «добавил» for this group');
});

test('A6 (r2) a teammate\'s build put ciphertext (enc:v1) into a key: this device\'s upload heals it — no «изменил»', async () => {
  await freshFreedom();
  const start = await metaOf();
  await teammateUpload((payload: Any) => ({
    ...payload,
    keys: payload.keys.map((key: Any) => (key.id === 'k1' ? { ...key, privateKey: makeEncryptedCredentialPlaceholder('poison') } : key)),
  }));
  editHost('h2', { port: 2828 });
  const result = await round();
  assert.ok(result.status === 'pushed' || (result.status === 'pulled' && result.pushedAfterPull), result.status);
  assert.equal((await cloud()).keys.find((key: Any) => key.id === 'k1').privateKey, 'PRIVATE-k1', 'the readable key went up');
  const meta = await metaOf();
  assert.deepEqual(freshLines(start, meta), ['hosts:h2:changed']);
  assert.deepEqual(meta.authors['keys:k1'], start.authors['keys:k1']);
});

// ---------------------------------------------------------------------------
// A6 (r3): 7.7 after a later edit and after a failed upload; WHO-4 a cleared name
// ---------------------------------------------------------------------------

/** Ivan's upload of `ivanH1` on top of the current file (his record, his member entry). */
const ivanChangesH1 = (ivanH1: Any, ivanAt: number, extra: (payload: Any) => Any = (payload) => payload) =>
  teammateUpload((payload: Any) => extra({
    ...payload,
    hosts: payload.hosts.map((item: Any) => (item.id === 'h1' ? ivanH1 : item)),
    clowderMeta: {
      ...payload.clowderMeta,
      members: { ...payload.clowderMeta.members, [IVAN]: { name: 'Иван', seenAt: ivanAt } },
      authors: { ...payload.clowderMeta.authors, 'hosts:h1': { ...payload.clowderMeta.authors['hosts:h1'], changedBy: IVAN, changedAt: ivanAt, hash: hostHash(ivanH1) } },
    },
  }));

test('WHO-5 (r3) a conflict, then this device edits the item again before Ivan pulls: Ivan is told once, then not again', async () => {
  await freshFreedom('Анна');
  const ivanAt = at(15, 14, 2);
  editHost('h1', { port: 2201 });
  const ivanH1 = host('h1', { identityFileId: 'k1', label: 'h1-ivan' });
  await ivanChangesH1(ivanH1, ivanAt);
  // Ivan's device as his upload left it: his version is the last edit of h1 in his cache.
  let ivanCache: string | null = JSON.stringify({ v: 1, meta: await metaOf() });
  /** Ivan's device pulls the file: the pull's own steps (its metadata cache, then what its round tells) on his cache. */
  const ivanPulls = async (): Promise<Any[]> => {
    const file = await cloud();
    const own = globalThis.localStorage.getItem(CACHE_KEY);
    if (ivanCache === null) globalThis.localStorage.removeItem(CACHE_KEY);
    else globalThis.localStorage.setItem(CACHE_KEY, ivanCache);
    try {
      projectMeta.noteInspectedProjectFile(mgr.channel, file, { writerDeviceId: OWN, ownDeviceId: IVAN });
      // He holds the pulled version now (what the round checks before it tells).
      const items = projectMeta.projectMetaItems(file);
      return projectMeta.takeProjectReplacedEdits('team', 'team', (edit: Any) => items.hash(`${edit.kind}:${edit.id}`) === edit.hash);
    } finally {
      ivanCache = globalThis.localStorage.getItem(CACHE_KEY);
      if (own === null) globalThis.localStorage.removeItem(CACHE_KEY);
      else globalThis.localStorage.setItem(CACHE_KEY, own);
    }
  };
  const conflict = await round();
  assert.deepEqual(conflict.editConflicts?.map((item: Any) => [item.id, item.theirs]), [['h1', { by: IVAN, at: ivanAt }]]);
  // Before Ivan's next pull, this device edits h1 again (a plain edit of its own version).
  editHost('h1', { port: 2202 });
  const again = await round();
  assert.equal(again.status, 'pushed');
  assert.equal(again.editConflicts, undefined, 'no new conflict');
  const record = (await metaOf()).authors['hosts:h1'];
  assert.equal(record.changedBy, OWN);
  assert.equal(record.hash, hostHash(vault.hosts.find((item: Any) => item.id === 'h1')));
  assert.deepEqual(record.replaced, { by: IVAN, at: ivanAt, hash: hostHash(ivanH1) }, 'the record still says whose version it replaced');
  // Ivan pulls: told once…
  const told = await ivanPulls();
  assert.deepEqual(told.map((edit: Any) => [edit.id, edit.ownAt, edit.by, edit.at]), [['h1', ivanAt, OWN, record.changedAt]]);
  assert.equal(
    texts.describeReplacedEdit(ru, told[0], who().members, IVAN),
    `Ваша правка «h1» от 15.10\u00a014:02 заменена правкой участника Анна от ${formatClowderMetaTime(record.changedAt)}.`,
  );
  // … then not again: the same file, and after a third edit of this device.
  assert.deepEqual(await ivanPulls(), []);
  editHost('h1', { port: 2203 });
  assert.equal((await round()).status, 'pushed');
  assert.deepEqual((await metaOf()).authors['hosts:h1'].replaced?.by, IVAN);
  assert.deepEqual(await ivanPulls(), []);
});

test('WHO-5 (r3) the upload after the pull fails: the retry names the conflict and writes `replaced` — also after another failed retry and a teammate\'s newer upload (an edit on top of Ivan\'s version meanwhile names none)', async () => {
  await freshFreedom('Анна');
  const ivanAt = at(15, 14, 2);
  editHost('h1', { port: 2201 });
  const ivanH1 = host('h1', { identityFileId: 'k1', label: 'h1-ivan' });
  const ivanH3 = host('h3', { label: 'h3-ivan' });
  // Ivan changed h1 (this device did too) and h3 (only he did).
  await ivanChangesH1(ivanH1, ivanAt, (payload: Any) => ({
    ...payload,
    hosts: payload.hosts.map((item: Any) => (item.id === 'h3' ? ivanH3 : item)),
    clowderMeta: {
      ...payload.clowderMeta,
      authors: { ...payload.clowderMeta.authors, 'hosts:h3': { ...payload.clowderMeta.authors['hosts:h3'], changedBy: IVAN, changedAt: ivanAt, hash: hostHash(ivanH3) } },
    },
  }));
  const realUpload = adapter.upload;
  let failures = 0;
  (adapter as Any).upload = async (file: unknown) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error('network down');
    }
    return realUpload(file);
  };
  const heldKeys = () => Object.keys(JSON.parse(globalThis.localStorage.getItem(CACHE_KEY)!).heldEdits?.items ?? {});
  let retry: Any;
  try {
    // The round pulls (the base is Ivan's file now), then its upload fails.
    failures = 1;
    await assert.rejects(round(), /network down/);
    assert.equal(failures, 0, 'the upload after the pull failed');
    assert.equal(vault.hosts.find((item: Any) => item.id === 'h3').label, 'h3-ivan', 'the pull took Ivan\'s h3');
    assert.equal((await cloud()).hosts.find((item: Any) => item.id === 'h1').label, 'h1-ivan', 'nothing went up');
    // What still has to go against Ivan's version waits in the device cache (another window, a restart).
    assert.deepEqual(heldKeys(), ['hosts:h1']);
    // This device edits h3 on top of Ivan's version; the next round's upload fails too.
    editHost('h3', { port: 2303 });
    failures = 1;
    await assert.rejects(round(), /network down/);
    assert.deepEqual(heldKeys(), ['hosts:h1'], 'a failed upload keeps it');
    // The owner sends a change of h2 meanwhile: the retry pulls it, and its upload goes.
    const ownerH2 = host('h2', { label: 'h2-owner' });
    await teammateUpload((payload: Any) => ({
      ...payload,
      hosts: payload.hosts.map((item: Any) => (item.id === 'h2' ? ownerH2 : item)),
      clowderMeta: {
        ...payload.clowderMeta,
        authors: { ...payload.clowderMeta.authors, 'hosts:h2': { ...payload.clowderMeta.authors['hosts:h2'], changedBy: OWNER, changedAt: at(15, 14, 5), hash: hostHash(ownerH2) } },
      },
    }), OWNER);
    retry = await round();
  } finally {
    (adapter as Any).upload = realUpload;
  }
  assert.equal(retry.status, 'pulled');
  assert.equal(retry.pushedAfterPull, true);
  assert.deepEqual(retry.editConflicts?.map((item: Any) => [item.id, item.theirs]), [['h1', { by: IVAN, at: ivanAt }]]);
  assert.equal(
    texts.describeEditConflict(ru, retry.editConflicts[0], who().members, OWN),
    'Хост «h1» меняли вы и Иван. Оставлена ваша версия, правка участника от 15.10\u00a014:02 заменена.',
  );
  const meta = await metaOf();
  assert.deepEqual(meta.authors['hosts:h1'].replaced, { by: IVAN, at: ivanAt, hash: hostHash(ivanH1) });
  assert.equal(meta.authors['hosts:h3'].replaced, undefined, 'a plain edit of Ivan\'s version');
  assert.equal(meta.authors['hosts:h3'].changedBy, OWN);
  assert.equal(meta.authors['hosts:h2'].changedBy, OWNER, 'the owner\'s edit, taken here');
  const file = await cloud();
  assert.equal(file.hosts.find((item: Any) => item.id === 'h1').port, 2201, 'this version stayed (P3)');
  assert.equal(file.hosts.find((item: Any) => item.id === 'h2').label, 'h2-owner');
  // The upload went: nothing is held any more.
  assert.deepEqual(heldKeys(), []);
  editHost('h2', { port: 2222 });
  assert.equal((await round()).editConflicts, undefined);
});

test('WHO-5 (r3) a pull with nothing to send holds nothing: a later edit of the teammate\'s version is no conflict', async () => {
  await freshFreedom('Анна');
  const ivanH1 = host('h1', { identityFileId: 'k1', label: 'h1-ivan' });
  await ivanChangesH1(ivanH1, at(15, 14, 2));
  assert.equal((await round()).status, 'pulled');
  assert.equal(JSON.parse(globalThis.localStorage.getItem(CACHE_KEY)!).heldEdits, undefined);
  editHost('h1', { port: 2201 });
  const result = await round();
  assert.equal(result.status, 'pushed');
  assert.equal(result.editConflicts, undefined);
  assert.equal((await metaOf()).authors['hosts:h1'].replaced, undefined);
});

test('WHO-5 (r3) after a failed upload this device takes Ivan\'s version back: nothing is held any more, a later edit of it is no conflict', async () => {
  const heldKeys = () => Object.keys(JSON.parse(globalThis.localStorage.getItem(CACHE_KEY)!).heldEdits?.items ?? {});
  for (const how of ['up to date', 'a pull with nothing to send'] as const) {
    await freshFreedom('Анна');
    editHost('h1', { port: 2201 });
    const ivanH1 = host('h1', { identityFileId: 'k1', label: 'h1-ivan' });
    await ivanChangesH1(ivanH1, at(15, 14, 2));
    const realUpload = adapter.upload;
    (adapter as Any).upload = async () => { throw new Error('network down'); };
    try {
      await assert.rejects(round(), /network down/);
    } finally {
      (adapter as Any).upload = realUpload;
    }
    assert.deepEqual(heldKeys(), ['hosts:h1'], how);
    // Ivan's version, taken back by hand: nothing of this device's waits to go.
    editHost('h1', { port: 22, label: 'h1-ivan' });
    assert.equal(hostHash(vault.hosts.find((item: Any) => item.id === 'h1')), hostHash(ivanH1));
    if (how === 'a pull with nothing to send') {
      const ownerH2 = host('h2', { label: 'h2-owner' });
      await teammateUpload((payload: Any) => ({ ...payload, hosts: payload.hosts.map((item: Any) => (item.id === 'h2' ? ownerH2 : item)) }), OWNER);
      assert.equal((await round()).status, 'pulled', how);
    } else {
      assert.equal((await round()).status, 'unchanged', how);
    }
    assert.deepEqual(heldKeys(), [], how);
    // A later edit of Ivan's version is a plain one.
    editHost('h1', { port: 2299 });
    const later = await round();
    assert.equal(later.editConflicts, undefined, how);
    assert.equal((await metaOf()).authors['hosts:h1'].replaced, undefined, how);
  }
});

test('WHO-4 (r3) a name cleared in «Ваше имя в проекте» leaves the file; «Участники» shows the fallback, not the old name', async () => {
  const { writeWindowProjectMemberName, readWindowProjectMemberName } = await import('./projects/projectLifecycleEnvironment.ts');
  await freshFreedom('Пётр');
  assert.equal((await metaOf()).members[OWN].name, 'Пётр');
  // Cleared on the project page.
  assert.equal(writeWindowProjectMemberName('team', '   '), true);
  assert.equal(readWindowProjectMemberName('team'), '', 'the field shows it empty');
  editHost('h1', { port: 2101 });
  assert.equal((await round()).status, 'pushed');
  let meta = await metaOf();
  assert.equal(meta.members[OWN].name, '');
  assert.equal(JSON.stringify(await cloud()).includes('Пётр'), false, 'the old name is nowhere in the file');
  const row = texts.describeProjectMembers(ru, who().members, OWN).find((entry: Any) => entry.self);
  assert.equal(row?.name, `Участник (устройство …${OWN.slice(-4)})`);
  // Entered again: it goes.
  assert.equal(writeWindowProjectMemberName('team', 'Пётр И.'), true);
  editHost('h1', { port: 2102 });
  assert.equal((await round()).status, 'pushed');
  assert.equal((await metaOf()).members[OWN].name, 'Пётр И.');
  // Nothing ever stored on this device (left and joined again): the file's name stays.
  globalThis.localStorage.removeItem(NAME_KEY);
  editHost('h1', { port: 2103 });
  assert.equal((await round()).status, 'pushed');
  meta = await metaOf();
  assert.equal(meta.members[OWN].name, 'Пётр И.');
});

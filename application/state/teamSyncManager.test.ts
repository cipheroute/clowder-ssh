/**
 * The team CloudSyncManager and the real round environment together (fork:
 * Clowder team sync): the manager's last-chance projection before upload and
 * runTeamSync with the device-local config + agreement in localStorage.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { installFakeIndexedDb } = await import('./testSupport/fakeIndexedDb.ts');
const {
  SYNC_BLOB_IDB_STORE_NAME,
  resetSyncBlobIdbForTests,
} = await import('../../infrastructure/services/cloudSync/syncBlobIdbStorage.ts');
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

const teamSync = await import('../../domain/teamSync.ts');
const cfg = await import('../../infrastructure/services/teamSyncConfig.ts');
const { getCloudSyncManager } = await import('../../infrastructure/services/CloudSyncManager.ts');
const { runTeamSync } = await import('./useTeamSync.ts');

const TEAM = 'Freedom';
const host = (id: string, group: string) => ({
  id, label: id, hostname: `${id}.example`, port: 22, username: 'root', group, tags: [], os: 'linux' as const,
});
const vault = (hosts: ReturnType<typeof host>[], customGroups: string[]) => ({
  hosts, keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups, snippetPackages: [], groupConfigs: [],
});

/** The team manager with a fake connected provider and an in-memory team file. */
function stubTeamManager() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mgr: any = getCloudSyncManager('team');
  const cloud: { payload: unknown; version: number; uploads: unknown[] } = { payload: null, version: 0, uploads: [] };
  let base: unknown = null;
  let anchor = 0;
  mgr.getState = () => ({
    providers: { s3: { status: 'connected', config: { bucket: 'b' } } },
    syncState: 'IDLE',
    securityState: 'UNLOCKED',
  });
  mgr.loadSyncBase = async () => base;
  mgr.inspectProviderRemote = async () => ({
    remoteChanged: cloud.version !== anchor,
    remoteFile: cloud.payload ? { meta: { version: cloud.version, updatedAt: cloud.version } } : null,
    payload: cloud.payload,
  });
  mgr.commitRemoteInspection = async (_provider: unknown, file: { meta: { version: number } }, payload: unknown) => {
    base = payload;
    anchor = file.meta.version;
  };
  mgr.syncAllProviders = async (payload: unknown) => {
    const out = mgr.decorateOutgoingPayload(payload);
    cloud.payload = out;
    cloud.version += 1;
    cloud.uploads.push(out);
    base = out;
    anchor = cloud.version;
    return new Map([['s3', { success: true, provider: 's3', action: 'upload' }]]);
  };
  return { mgr, cloud, setBase: (next: unknown) => { base = next; anchor = cloud.version; } };
}

test('N3: the team manager refuses to re-target a slice to a group renamed during the upload', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mgr: any = getCloudSyncManager('team');
  cfg.setTeamSyncGroupPath(TEAM);
  const slice = teamSync.buildTeamPayload(vault([host('h1', TEAM)], [TEAM]), TEAM);
  assert.deepEqual(mgr.decorateOutgoingPayload(slice).hosts.map((item: { id: string }) => item.id), ['h1']);
  cfg.setTeamSyncGroupPath('FreedomVPN');
  assert.throws(() => mgr.decorateOutgoingPayload(slice), (error: unknown) =>
    teamSync.isTeamSyncGroupChangedError(error)
    && (error as InstanceType<typeof teamSync.TeamSyncGroupChangedError>).slicedGroupPath === TEAM
    && (error as InstanceType<typeof teamSync.TeamSyncGroupChangedError>).currentGroupPath === 'FreedomVPN');
  // A payload without a tag (an un-forked client's merge) is still projected.
  const { teamGroupPath: _tag, ...untagged } = slice;
  assert.equal(mgr.decorateOutgoingPayload(untagged).teamGroupPath, 'FreedomVPN');
  // The personal manager never touches payloads.
  const personal = getCloudSyncManager('personal');
  assert.equal(personal.decorateOutgoingPayload(slice), slice);
});

test('N3: an upload refused because the group changed during it leaves the manager idle', async () => {
  cfg.setTeamSyncGroupPath(TEAM);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mgr: any = getCloudSyncManager('team');
  const savedState = mgr.state;
  const adapter = { resourceId: 'r', download: async () => null, upload: async () => 'r' };
  mgr.state = {
    ...savedState,
    securityState: 'UNLOCKED',
    syncState: 'IDLE',
    providers: { ...savedState.providers, s3: { ...savedState.providers.s3, status: 'connected', config: { bucket: 'b' } } },
  };
  mgr.masterPassword = 'team-password';
  const realGetAdapter = mgr.getConnectedAdapter;
  const realCheck = mgr.checkProviderConflict;
  mgr.getConnectedAdapter = async () => adapter;
  // The remote "moved": a merge inside the upload drops the group tag. The
  // rename lands while the upload is in flight.
  mgr.checkProviderConflict = async () => {
    cfg.setTeamSyncGroupPath('FreedomVPN');
    return { conflict: false };
  };
  const slice = teamSync.buildTeamPayload(vault([host('h1', TEAM)], [TEAM]), TEAM);
  try {
    await assert.rejects(mgr.syncAllProviders(slice), { name: 'TeamSyncGroupChangedError' });
    assert.equal(mgr.getState().syncState, 'IDLE', 'not left SYNCING (the next round is not "busy")');
    assert.equal(mgr.getState().providers.s3.status, 'connected');
    // A merge inside the upload drops the tag: the group the upload was
    // sliced for still applies to it, and is forgotten afterwards.
    const { teamGroupPath: _tag, ...untagged } = slice;
    await assert.rejects(
      mgr.runTeamUpload(slice, async () => mgr.decorateOutgoingPayload(untagged)),
      { name: 'TeamSyncGroupChangedError' },
    );
    cfg.setTeamSyncGroupPath(TEAM);
    assert.equal(mgr.decorateOutgoingPayload(untagged).teamGroupPath, TEAM);
  } finally {
    mgr.getConnectedAdapter = realGetAdapter;
    mgr.checkProviderConflict = realCheck;
    mgr.state = savedState;
    mgr.masterPassword = null;
  }
});

test('N1: runTeamSync (real config + agreement): rejoining with copies kept private never uploads their deletion', async () => {
  const { cloud, setBase } = stubTeamManager();
  // The team file, and this device's base from before it left the team.
  const teamFile = teamSync.buildTeamPayload(vault([host('h1', TEAM), host('h2', TEAM)], [TEAM]), TEAM);
  cloud.payload = teamFile;
  cloud.version = 1;
  setBase(teamFile);
  cfg.setTeamSyncGroupPath(TEAM);
  cfg.writeTeamSyncAgreement({ groupPath: TEAM, agreed: true, privateIds: { hosts: [], snippets: [] }, renamedFrom: null });
  // Left the team, renamed the group away, rejoined.
  cfg.setTeamSyncGroupPath(null);
  let local = vault([host('h1', 'FreedomOld'), host('h2', 'FreedomOld')], ['FreedomOld']);
  cfg.enableTeamSyncJoin();
  const run = (extra = {}) => runTeamSync({
    trigger: 'auto',
    getLocalData: () => local,
    applyResult: (result) => { local = result as typeof local; },
    ...extra,
  });

  assert.deepEqual(await run(), {
    status: 'skipped',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: TEAM, hosts: 0, snippets: 0, copyHosts: 2 },
  });
  assert.equal(cfg.readTeamSyncConfig().groupPath, null);
  assert.equal(cloud.uploads.length, 0);

  const joined = await run({ teamCopies: { groupPath: TEAM, choice: 'keepPrivate' } });
  assert.deepEqual(joined, { status: 'pulled', adoptedGroupPath: TEAM });
  assert.deepEqual(local.hosts.map((item) => [item.id, item.group]), [['h1', 'FreedomOld'], ['h2', 'FreedomOld']]);
  assert.deepEqual(cfg.readTeamSyncAgreement(), {
    groupPath: TEAM, agreed: true, privateIds: { hosts: ['h1', 'h2'], snippets: [] }, renamedFrom: null,
  });
  for (let index = 0; index < 3; index += 1) await run();
  for (const upload of cloud.uploads) {
    assert.deepEqual((upload as { hosts: Array<{ id: string }> }).hosts.map((item) => item.id).sort(), ['h1', 'h2']);
  }
  assert.deepEqual((cloud.payload as { hosts: Array<{ id: string }> }).hosts.map((item) => item.id).sort(), ['h1', 'h2']);
});

test('V2a: runTeamSync (real config): renaming my own group as the N5 prompt advises never uploads it nor renames the team file', async () => {
  const { cloud, setBase } = stubTeamManager();
  const teamFile = teamSync.buildTeamPayload(vault([host('h1', TEAM), host('h2', TEAM)], [TEAM]), TEAM);
  cloud.payload = teamFile;
  cloud.version = 1;
  setBase(null);
  cfg.setTeamSyncGroupPath(null);
  cfg.setTeamSyncGroupPath(TEAM); // Ivan picks "Freedom": his own p1, p2 are in it
  let local = vault([host('p1', TEAM), host('p2', TEAM)], [TEAM]);
  const run = () => runTeamSync({
    trigger: 'auto',
    getLocalData: () => local,
    applyResult: (result) => { local = result as typeof local; },
  });
  assert.equal((await run()).reason, 'joinNeedsConfirmation');
  // "Rename your group first and sync again".
  const before = { hosts: local.hosts, groups: local.customGroups, configs: [] };
  local = vault(local.hosts.map((item) => ({ ...item, group: 'Freedom_mine' })), ['Freedom_mine']);
  assert.equal(cfg.followTeamGroupPathAfterMutation(before, { hosts: local.hosts, groups: local.customGroups, configs: [] }), null);
  assert.equal(cfg.readTeamSyncConfig().groupPath, TEAM);
  assert.deepEqual(await run(), { status: 'pulled' });
  assert.equal(cloud.uploads.length, 0, 'nothing uploaded');
  assert.equal((cloud.payload as { teamGroupPath?: string }).teamGroupPath, TEAM);
  assert.deepEqual(local.hosts.map((item) => [item.id, item.group]).sort(), [
    ['h1', TEAM], ['h2', TEAM], ['p1', 'Freedom_mine'], ['p2', 'Freedom_mine'],
  ]);
  for (let index = 0; index < 2; index += 1) await run();
  for (const upload of cloud.uploads) {
    assert.deepEqual((upload as { hosts: Array<{ id: string }> }).hosts.map((item) => item.id).sort(), ['h1', 'h2']);
  }
});

// ---------------------------------------------------------------------------
// Fork (clowder projects, A1c): managers of N project channels
// (docs/clowder/projects-design.md 5.1, 10.2 A1c). After the 1.0.0 tests
// above: every manager is reset first, so none of their stubs is reused.
// ---------------------------------------------------------------------------

const { resetCloudSyncManager } = await import('../../infrastructure/services/CloudSyncManager.ts');
const { localStorageAdapter } = await import('../../infrastructure/persistence/localStorageAdapter.ts');
const syncVault = await import('../../domain/syncVault.ts');
const clowderProjects = await import('../../domain/clowderProjects.ts');
const syncVaultManager = await import('../../infrastructure/services/cloudSync/syncVaultManager.ts');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyManager = any;

const P_A = 'paaaaaaaaaaaaaaa';
const P_B = 'pbbbbbbbbbbbbbbb';
const GLOBAL_DEVICE_KEYS = new Set(['netcatty_device_id_v1', 'netcatty_device_name_v1']);
const MANAGER_PREFIX: Record<string, string> = {
  personal: '',
  team: 'netcatty_team_v1::',
  [P_A]: `clowder_project_v1:${P_A}::`,
  [P_B]: `clowder_project_v1:${P_B}::`,
};

const projectEntry = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, uid: id, type: 'bucket', name, fileName: `clowder-project-${id}.json`, createdAt: 1_700_000_000_000, ...extra,
});

function writeRegistry(...projects: unknown[]): void {
  globalThis.localStorage.setItem(clowderProjects.CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, JSON.stringify({ v: 1, projects }));
}

function freshStorage(): void {
  resetCloudSyncManager();
  globalThis.localStorage.clear();
}

/** Every stored key and value. */
function storageSnapshot(): Map<string, string | null> {
  return new Map(Array.from({ length: globalThis.localStorage.length }, (_, index) => {
    const key = globalThis.localStorage.key(index)!;
    return [key, globalThis.localStorage.getItem(key)] as const;
  }));
}

async function aesKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Every key the managers read, write or remove through `localStorageAdapter`, per manager. */
function recordManagerStorage() {
  const adapter = localStorageAdapter as AnyManager;
  const real = { read: adapter.read, write: adapter.write, remove: adapter.remove };
  let current: Set<string> | null = null;
  adapter.read = (key: string) => { current?.add(key); return real.read.call(adapter, key); };
  adapter.write = (key: string, value: unknown) => { current?.add(key); return real.write.call(adapter, key, value); };
  adapter.remove = (key: string) => { current?.add(key); return real.remove.call(adapter, key); };
  return {
    start(): Set<string> { current = new Set(); return current; },
    stop(): void { current = null; },
    restore(): void { Object.assign(adapter, real); current = null; },
  };
}

test('two project managers, team and personal write disjoint storage keys', async () => {
  freshStorage();
  writeRegistry(projectEntry(P_A, 'Проект 2'), projectEntry(P_B, 'Проект 3'));
  const ids = ['personal', 'team', P_A, P_B] as const;
  const touched = new Map<string, Set<string>>();
  const recorder = recordManagerStorage();
  try {
    for (const [index, id] of ids.entries()) {
      touched.set(id, recorder.start());
      const mgr: AnyManager = getCloudSyncManager(id);
      await mgr.decryptionReady;
      mgr.setAutoSync(false, 10 + index);
      await mgr.setupMasterKey(`password-${id}`);
      mgr.addSyncHistoryEntry({ timestamp: index, provider: 's3', action: 'upload', success: true, localVersion: index });
      const slice = teamSync.buildTeamPayload(vault([host(`h-${id}`, TEAM)], [TEAM]), TEAM);
      await mgr.saveSyncBase(slice, 's3');
      await mgr.saveSyncBase({ ...slice, syncedAt: index + 1 }, 's3');
      assert.equal((await mgr.loadSyncSnapshots('s3')).length, 1);
      mgr.saveProviderAccountId('s3', `account-${id}`);
      mgr.lock();
      for (const rec of fakeIdb.db.dumpStore(SYNC_BLOB_IDB_STORE_NAME) as Array<{ key?: string }>) {
        if (typeof rec?.key === 'string') {
          const belongsToManager = id === 'personal'
            ? !rec.key.startsWith('netcatty_team_v1::') && !rec.key.startsWith('clowder_project')
            : rec.key.startsWith(MANAGER_PREFIX[id]);
          if (belongsToManager) touched.get(id)!.add(rec.key);
        }
      }
      recorder.stop();
    }
  } finally {
    recorder.restore();
  }

  const own = (id: string) => [...touched.get(id)!].filter((key) => !GLOBAL_DEVICE_KEYS.has(key)).sort();
  // The personal manager stays on the upstream keys; each project manager
  // only on its own prefix (the device id and name are shared by all).
  for (const key of own('personal')) {
    assert.equal(key.startsWith('netcatty_team_v1::') || key.startsWith('clowder_project'), false, key);
  }
  for (const id of ['team', P_A, P_B]) {
    assert.ok(own(id).length > 0, id);
    for (const key of own(id)) assert.ok(key.startsWith(MANAGER_PREFIX[id]), `${id}: ${key}`);
  }
  for (const [a, b] of [['personal', 'team'], ['personal', P_A], ['personal', P_B], ['team', P_A], ['team', P_B], [P_A, P_B]]) {
    const other = new Set(own(b));
    assert.deepEqual(own(a).filter((key) => other.has(key)), [], `${a} and ${b} share keys`);
  }
  // Same operations, same logical keys: only the prefix differs.
  const logical = (id: string) => own(id).map((key) => key.slice(MANAGER_PREFIX[id].length));
  assert.deepEqual(logical(P_A), logical('team'));
  assert.deepEqual(logical(P_B), logical('team'));
  for (const key of logical('team')) assert.ok(touched.get('personal')!.has(key), `personal ${key}`);
  for (const key of ['netcatty_master_key_config_v1', 'netcatty_sync_preferences_v1', 'netcatty_sync_history_v1',
    'netcatty_sync_base_payload_v1_s3', 'netcatty_sync_snapshots_v1_s3', 'netcatty.sync.accountId.s3']) {
    assert.ok(logical('team').includes(key), key);
  }

  // Each manager reads back only its own records, also after a restart.
  resetCloudSyncManager();
  const salts = ids.map((id) => {
    const mgr: AnyManager = getCloudSyncManager(id);
    assert.equal(mgr.getSecurityState(), 'LOCKED', id);
    assert.equal(mgr.loadProviderAccountId('s3'), `account-${id}`);
    assert.equal(mgr.getState().syncHistory[0].timestamp, ids.indexOf(id));
    return mgr.getState().masterKeyConfig.salt;
  });
  assert.equal(new Set(salts).size, ids.length);

  // Cross-window: a storage event reaches only the manager it belongs to.
  const target = globalThis as unknown as { window?: unknown };
  const hadWindow = 'window' in target;
  if (!hadWindow) target.window = { localStorage: globalThis.localStorage };
  try {
    for (const id of ids) {
      const config = { salt: `moved-${id}`, verificationHash: 'h', kdf: 'PBKDF2', kdfIterations: 1 };
      const storageKey = syncVault.syncVaultChannelStorageKey(getCloudSyncManager(id).channel, 'netcatty_master_key_config_v1');
      for (const other of ids) {
        (getCloudSyncManager(other) as AnyManager).handleStorageEvent({
          storageArea: globalThis.localStorage, key: storageKey, newValue: JSON.stringify(config),
        });
      }
      for (const other of ids) {
        const salt = getCloudSyncManager(other).getState().masterKeyConfig?.salt;
        assert.equal(salt === `moved-${id}`, other === id, `${storageKey} → ${other}`);
      }
    }
  } finally {
    if (!hadWindow) delete target.window;
  }

  // Channel strings of the managers (5.1): files, v2 locks, engines.
  const team = getCloudSyncManager('team');
  const projectA = getCloudSyncManager(P_A);
  const personal = getCloudSyncManager('personal');
  assert.equal(personal.isProjectVault, false);
  assert.equal(team.isProjectVault, true);
  assert.equal(projectA.isProjectVault, true);
  assert.equal(team.remoteTarget.fileName, 'netcatty-team-vault.json');
  assert.equal(projectA.remoteTarget.fileName, `clowder-project-${P_A}.json`);
  assert.equal(getCloudSyncManager(P_B).remoteTarget.fileName, `clowder-project-${P_B}.json`);
  assert.equal(syncVaultManager.remoteTargetOf(personal), undefined);
  assert.equal(syncVaultManager.remoteTargetOf(projectA)?.fileName, `clowder-project-${P_A}.json`);
  assert.equal(personal.convergentLockName, 'netcatty-convergent-sync-v2');
  assert.equal(team.convergentLockName, 'netcatty-team-v1-convergent-sync-v2');
  assert.equal(projectA.convergentLockName, `clowder-project-${P_A}-convergent-sync-v2`);
  assert.deepEqual({ ...syncVaultManager.readConvergentConfigForManager(projectA) }, { enabled: false, initialized: false });
  // A `p…` project connects S3 and WebDAV only, and never a plugin provider.
  await assert.rejects(projectA.startProviderAuth('github'), /not available for this project/);
  await assert.rejects(projectA.startProviderAuth('google', 'http://127.0.0.1/cb'), /not available for this project/);
  await assert.rejects((projectA as AnyManager).getConnectedAdapter('onedrive'), /not available for this project/);
  await assert.rejects(projectA.connectPluginProvider('plugin.example.sync'), /built-in providers only/);
  freshStorage();
});

test('p… manager keeps 2 snapshots', async () => {
  freshStorage();
  writeRegistry(projectEntry(P_A, 'Проект 2'));
  for (const [id, limit] of [[P_A, 2], ['team', 5], ['personal', 5]] as const) {
    const mgr: AnyManager = getCloudSyncManager(id);
    assert.equal(mgr.channel.snapshotLimit, limit);
    mgr.state.unlockedKey = { derivedKey: await aesKey() };
    for (let index = 0; index < 8; index += 1) {
      await mgr.saveSyncBase(teamSync.buildTeamPayload(vault([host(`b${index}`, TEAM)], [TEAM]), TEAM), 's3');
    }
    const snapshots = await mgr.loadSyncSnapshots('s3');
    // The newest bases before the current one, newest first.
    assert.deepEqual(
      snapshots.map((entry: { payload: { hosts: Array<{ id: string }> } }) => entry.payload.hosts[0].id),
      ['b6', 'b5', 'b4', 'b3', 'b2'].slice(0, limit),
      id,
    );
    assert.deepEqual((await mgr.loadSyncBase('s3')).hosts.map((item: { id: string }) => item.id), ['b7']);
    mgr.state.unlockedKey = null;
  }
  freshStorage();
});

test("decorate of project p… uses its own group path, not Freedom's", async () => {
  freshStorage();
  writeRegistry(projectEntry(P_A, 'Проект 2'));
  const INFRA = 'Infra';
  cfg.setTeamSyncGroupPath(TEAM);
  const channelA = getCloudSyncManager(P_A).channel;
  assert.equal(channelA.teamSyncConfigStorageKey, `clowder_project_local_v1:${P_A}::team_sync_config_v1`);
  globalThis.localStorage.setItem(channelA.teamSyncConfigStorageKey!, JSON.stringify({ groupPath: INFRA, joinDisabled: false }));

  const local = vault([host('f1', TEAM), host('i1', INFRA), host('i2', `${INFRA}/db`), host('me', 'Personal')], [TEAM, INFRA, 'Personal']);
  // An untagged payload (a merge result): each manager projects it onto its own group.
  const untagged = { ...local, syncedAt: 1 };
  const team: AnyManager = getCloudSyncManager('team');
  const projectA: AnyManager = getCloudSyncManager(P_A);
  const ids = (payload: { hosts: Array<{ id: string }> }) => payload.hosts.map((item) => item.id).sort();
  const outA = projectA.decorateOutgoingPayload(untagged);
  assert.deepEqual(ids(outA), ['i1', 'i2']);
  assert.equal(outA.teamGroupPath, INFRA);
  const outTeam = team.decorateOutgoingPayload(untagged);
  assert.deepEqual(ids(outTeam), ['f1']);
  assert.equal(outTeam.teamGroupPath, TEAM);
  assert.equal(getCloudSyncManager('personal').decorateOutgoingPayload(untagged), untagged);

  // A Freedom slice is never re-targeted onto project A, nor the other way round.
  const freedomSlice = teamSync.buildTeamPayload(local, TEAM);
  const infraSlice = teamSync.buildTeamPayload(local, INFRA);
  assert.throws(() => projectA.decorateOutgoingPayload(freedomSlice), (error: unknown) =>
    teamSync.isTeamSyncGroupChangedError(error)
    && (error as InstanceType<typeof teamSync.TeamSyncGroupChangedError>).currentGroupPath === INFRA);
  assert.throws(() => team.decorateOutgoingPayload(infraSlice), (error: unknown) =>
    teamSync.isTeamSyncGroupChangedError(error)
    && (error as InstanceType<typeof teamSync.TeamSyncGroupChangedError>).currentGroupPath === TEAM);
  // Incoming files are checked against the project's own group too.
  assert.doesNotThrow(() => projectA.assertIncomingPayload(infraSlice));
  assert.throws(() => projectA.assertIncomingPayload(freedomSlice), { name: 'TeamSyncScopeMismatchError' });
  assert.throws(() => team.assertIncomingPayload(infraSlice), { name: 'TeamSyncScopeMismatchError' });

  // The base is the project's own, seen as a slice of the group it was made for.
  projectA.state.unlockedKey = { derivedKey: await aesKey() };
  team.state.unlockedKey = { derivedKey: await aesKey() };
  await projectA.saveSyncBase({ ...infraSlice, hosts: [...infraSlice.hosts, host('stray', 'Personal')] }, 's3');
  assert.deepEqual(ids(await projectA.loadSyncBase('s3')), ['i1', 'i2']);
  assert.equal(await team.loadSyncBase('s3'), null, 'never the base of project A');

  // Freedom's group never stands in for a project without one, and back.
  cfg.setTeamSyncGroupPath(null);
  assert.throws(() => team.decorateOutgoingPayload(untagged), /Team group is not configured/);
  assert.deepEqual(ids(projectA.decorateOutgoingPayload(untagged)), ['i1', 'i2']);
  cfg.setTeamSyncGroupPath(TEAM);
  globalThis.localStorage.removeItem(channelA.teamSyncConfigStorageKey!);
  assert.throws(() => projectA.decorateOutgoingPayload(untagged), /Team group is not configured/);
  assert.deepEqual(ids(team.decorateOutgoingPayload(untagged)), ['f1']);
  assert.equal(cfg.readTeamSyncConfig().groupPath, TEAM, "Freedom's config untouched");
  projectA.state.unlockedKey = null;
  team.state.unlockedKey = null;
  freshStorage();
});

test('getCloudSyncManager(unknown) throws', () => {
  freshStorage();
  const P_SRV = 'psrvsrvsrvsrvsrv';
  const P_DUP = 'pddddddddddddddd';
  const P_BAD = 'pccccccccccccccc';
  // B4: a usable server project has no cloud sync manager either.
  const P_SRV_OK = 'psrvsrvsrvsrvok2';
  writeRegistry(
    projectEntry(P_A, 'Проект 2'),
    { id: P_SRV, uid: P_SRV, type: 'server', name: 'Server' },
    { id: P_SRV_OK, uid: 'pspacespacespace', type: 'server', name: 'Server', createdAt: 1, server: { serverId: 'sabcdefghijklmno', projectId: 'a'.repeat(32), role: 'owner' } },
    projectEntry(P_DUP, 'One'),
    projectEntry(P_DUP, 'Two'),
    projectEntry(P_BAD, 'Bad', { fileName: 'netcatty-vault.json' }),
  );
  const personal = getCloudSyncManager('personal');
  const team = getCloudSyncManager('team');
  const projectA = getCloudSyncManager(P_A);
  assert.equal(getCloudSyncManager(P_A), projectA);
  assert.equal(projectA.vaultId, P_A);
  const before = storageSnapshot();

  const refused: unknown[] = [
    '', 'Team', 'TEAM', 'team ', ' personal', 'Personal', 'p123', `P${'a'.repeat(15)}`, `p${'a'.repeat(16)}`,
    `p${'1'.repeat(15)}`, '../x', 'team/../a', `pabc:def${'g'.repeat(7)}`, P_B, P_SRV, P_SRV_OK, P_DUP, P_BAD,
    null, 42, {}, [],
  ];
  for (const id of refused) {
    assert.throws(() => getCloudSyncManager(id as never), (error: unknown) =>
      error instanceof syncVault.SyncVaultResolveError, JSON.stringify(id));
  }
  // Nothing was created or written for a refused id; it never got the personal manager.
  assert.deepEqual(storageSnapshot(), before);

  // A project that is no longer in the registry (left), or a registry this
  // version cannot read: refused. Personal and Freedom never depend on it.
  writeRegistry(projectEntry(P_B, 'Проект 3'));
  assert.throws(() => getCloudSyncManager(P_A), syncVault.SyncVaultResolveError);
  globalThis.localStorage.setItem(clowderProjects.CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, '{not json');
  assert.throws(() => getCloudSyncManager(P_B), syncVault.SyncVaultResolveError);
  globalThis.localStorage.removeItem(clowderProjects.CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY);
  assert.throws(() => getCloudSyncManager(P_B), syncVault.SyncVaultResolveError);
  assert.equal(getCloudSyncManager('personal'), personal);
  assert.equal(getCloudSyncManager('team'), team);
  assert.equal(getCloudSyncManager(), personal);
  freshStorage();
});

test('P1 #1 (v1.2.4): WebDAV project sync never treats HTTP 304 as deleted remoteFile; personal keeps 304 savings', async (t) => {
  freshStorage();
  const INFRA = 'Infra';
  writeRegistry(projectEntry(P_A, 'Проект WebDAV'));
  const { netcattyBridge } = await import('../../infrastructure/services/netcattyBridge.ts');
  const { inspectProviderRemoteStateImpl } = await import('../../infrastructure/services/cloudSync/authMethods.ts');
  const { createProjectSyncEnvironment } = await import('./projects/projectSyncEnvironment.ts');
  const { runTeamSyncWith } = await import('./teamSyncRound.ts');
  const { readClowderMetaField } = await import('../../domain/clowderProjects.ts');

  type StoredRemote = { file: unknown; etag: string; uploads: number };
  const remotes = new Map<string, StoredRemote>();
  const downloadCalls: Array<{ fileName: string | undefined; etag: string | undefined }> = [];
  const webdavConfig = { endpoint: 'https://dav.example.test/remote.php/dav', authType: 'basic' as const, username: 'u', password: 'p' };

  t.mock.method(netcattyBridge, 'get', () => ({
    cloudSyncWebdavInitialize: async (_config: unknown, fileName?: string) => ({
      resourceId: `/${fileName ?? 'netcatty-vault.json'}`,
    }),
    cloudSyncWebdavDownload: async (_config: unknown, etag?: string, fileName?: string) => {
      downloadCalls.push({ fileName, etag });
      const key = fileName ?? 'netcatty-vault.json';
      const entry = remotes.get(key);
      if (!entry) return { syncedFile: null };
      if (etag && etag === entry.etag) return { syncedFile: null, notModified: true };
      return { syncedFile: structuredClone(entry.file), etag: entry.etag };
    },
    cloudSyncWebdavUpload: async (_config: unknown, next: unknown, fileName?: string) => {
      const key = fileName ?? 'netcatty-vault.json';
      const prev = remotes.get(key);
      const uploads = (prev?.uploads ?? 0) + 1;
      const etag = `"v${uploads}"`;
      remotes.set(key, { file: structuredClone(next), etag, uploads });
      return { resourceId: `/${key}`, etag };
    },
  }));

  try {
    // 1. Bucket project (`p…`) over WebDAV: round 1 pushes and anchors `"v1"`;
    //    round 2 (idle, after restart) MUST fetch the full remoteFile/payload
    //    instead of triggering HTTP 304 -> remoteFile: null -> infinite re-upload.
    const projectMgr: AnyManager = getCloudSyncManager(P_A);
    await projectMgr.decryptionReady;
    await projectMgr.setupMasterKey('project-webdav-pass-1');
    await projectMgr.connectConfigProvider('webdav', webdavConfig);
    const projectChannel = projectMgr.channel;
    globalThis.localStorage.setItem(
      projectChannel.teamSyncConfigStorageKey!,
      JSON.stringify({ groupPath: INFRA, joinDisabled: false }),
    );
    const projectLocal = vault([host('h-dav-1', INFRA)], [INFRA]);
    const projectEnv = createProjectSyncEnvironment(projectChannel);
    const runProjectRound = () => runTeamSyncWith({
      trigger: 'auto',
      getLocalData: () => projectLocal as never,
      applyResult: async () => undefined,
    } as never, { ...projectEnv, manager: projectMgr, ensureUnlocked: async () => true });

    const round1 = await runProjectRound();
    assert.equal(round1.status, 'pushed');
    const projectFileName = projectChannel.remoteTarget.fileName;
    assert.equal(remotes.get(projectFileName)?.uploads, 1);
    assert.equal(projectMgr.loadSyncAnchor('webdav')?.webdavEtag, '"v1"');

    // Simulate restart (drop cached adapter), then inspect directly and run idle round 2.
    projectMgr.adapters.clear();
    downloadCalls.length = 0;
    const inspected = await projectMgr.inspectProviderRemote('webdav');
    assert.equal(inspected.remoteChanged, false);
    assert.ok(inspected.remoteFile, 'project WebDAV inspection must return full remoteFile, never null on cached ETag');
    assert.ok(inspected.payload, 'project WebDAV inspection must decrypt full payload');
    assert.equal(inspected.payload.teamGroupPath, INFRA);
    assert.ok(readClowderMetaField(inspected.payload), 'clowderMeta must remain intact');
    assert.ok(projectMgr.projectInspectedMeta, 'manager must retain projectInspectedMeta');
    assert.deepEqual(downloadCalls, [{ fileName: projectFileName, etag: undefined }]);

    // Even direct inspectProviderRemoteStateImpl(..., allowNotModified=true) must never omit remoteFile on project vaults.
    const directAdapter = await projectMgr.getConnectedAdapter('webdav');
    const directState = await inspectProviderRemoteStateImpl.call(projectMgr, 'webdav', directAdapter, true);
    assert.equal(directState.remoteChanged, false);
    assert.ok(directState.remoteFile, 'direct state inspection on project vault must never return 304 remoteFile: null');

    // Idle round 2 must return unchanged with zero extra uploads.
    projectMgr.adapters.clear();
    const round2 = await runProjectRound();
    assert.equal(round2.status, 'unchanged');
    assert.equal(remotes.get(projectFileName)?.uploads, 1, 'idle WebDAV project round must not re-upload');

    // 2. Freedom (`team`) bucket project over WebDAV behaves identically.
    const teamMgr: AnyManager = getCloudSyncManager('team');
    await teamMgr.decryptionReady;
    await teamMgr.setupMasterKey('team-webdav-pass-1');
    await teamMgr.connectConfigProvider('webdav', webdavConfig);
    cfg.setTeamSyncGroupPath(TEAM);
    const teamLocal = vault([host('h-team-dav', TEAM)], [TEAM]);
    const teamEnv = createProjectSyncEnvironment(teamMgr.channel);
    const teamRound1 = await runTeamSyncWith({
      trigger: 'auto',
      getLocalData: () => teamLocal as never,
      applyResult: async () => undefined,
    } as never, { ...teamEnv, manager: teamMgr, ensureUnlocked: async () => true });
    assert.equal(teamRound1.status, 'pushed');
    teamMgr.adapters.clear();
    downloadCalls.length = 0;
    const teamInspected = await teamMgr.inspectProviderRemote('webdav');
    assert.equal(teamInspected.remoteChanged, false);
    assert.ok(teamInspected.remoteFile, 'Freedom WebDAV inspection must return full remoteFile');
    assert.deepEqual(downloadCalls, [{ fileName: 'netcatty-team-vault.json', etag: undefined }]);

    // 3. Personal vault STILL uses conditional HTTP 304 GET savings.
    const personalMgr: AnyManager = getCloudSyncManager('personal');
    await personalMgr.decryptionReady;
    await personalMgr.setupMasterKey('personal-webdav-pass-1');
    await personalMgr.connectConfigProvider('webdav', webdavConfig);
    const personalUpload = await personalMgr.syncToProvider('webdav', {
      hosts: [host('h-pers', 'Personal')], keys: [], identities: [], snippets: [], customGroups: ['Personal'], syncedAt: 1,
    });
    assert.equal(personalUpload.success, true);
    assert.equal(personalMgr.loadSyncAnchor('webdav')?.webdavEtag, '"v1"');
    personalMgr.adapters.clear();
    downloadCalls.length = 0;
    const personalInspected = await personalMgr.inspectProviderRemote('webdav');
    assert.deepEqual(personalInspected, { remoteChanged: false, remoteFile: null, payload: null });
    assert.deepEqual(downloadCalls, [{ fileName: undefined, etag: '"v1"' }]);
  } finally {
    freshStorage();
  }
});

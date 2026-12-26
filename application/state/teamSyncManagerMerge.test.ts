/**
 * The REAL team CloudSyncManager upload-time three-way merge (fork: clowder
 * team sync, fix4 V1): real key setup, encryption, conflict check and
 * smart-merge in syncAllProviders, with an in-memory provider adapter and
 * runTeamSync on the real device config + agreement. A teammate's upload
 * lands between this device's inspect and its upload, so the manager merges.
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

const TEAM = 'Freedom';
const PASSWORD = 'team-pass-123';
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const host = (id: string, group: string) => ({
  id, label: id, hostname: `${id}.example`, port: 22, username: 'root', group, tags: [], os: 'linux' as const, createdAt: 1,
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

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
cfg.setTeamSyncGroupPath(TEAM);

let vault: Any = {
  hosts: ['h1', 'h2', 'h3', 'h4', 'h5'].map((id) => host(id, TEAM)),
  keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [TEAM, 'Private'], snippetPackages: [], groupConfigs: [],
};
const applyResult = (result: Any) => { vault = { ...vault, ...result }; };
const round = () => runTeamSync({ trigger: 'manual', getLocalData: () => vault, applyResult });
const cloud = async (): Promise<Any> => EncryptionService.decryptPayload(cloudFile, PASSWORD);
const ids = (payload: Any) => (payload.hosts as Array<{ id: string }>).map((item) => item.id).sort();

/** A teammate's upload on top of the current team file (its deletion records carried). */
async function teammateUpload(change: (payload: Any) => Any) {
  const current = await cloud();
  const next = change(clone(current));
  next.syncedAt = current.syncedAt + 10;
  next.syncMeta = { ...current.syncMeta, baseSyncedAt: current.syncedAt, deviceId: 'teammate' };
  cloudFile = await EncryptionService.encryptPayload(next, PASSWORD, 'teammate', 'Teammate', '1.0.0', cloudFile.meta.version);
}

test('V1 (real manager): an old record carried by the newer team file never deletes, in the merge, a host put back here', async () => {
  assert.equal((await round()).status, 'pushed');
  // h1 out of the group: the upload records its deletion.
  vault = { ...vault, hosts: vault.hosts.map((item: Any) => (item.id === 'h1' ? { ...item, group: 'Private' } : item)) };
  assert.equal((await round()).status, 'pushed');
  assert.deepEqual((await cloud()).syncMeta.deletions.map((record: Any) => record.id), ['h1']);
  // ...and back in. A teammate's upload (carrying the old h1 record) lands
  // between this device's inspect and its upload.
  vault = { ...vault, hosts: vault.hosts.map((item: Any) => (item.id === 'h1' ? { ...item, group: TEAM } : item)) };
  const realSync = mgr.syncAllProviders.bind(mgr);
  mgr.syncAllProviders = async (payload: unknown, opts: unknown) => {
    mgr.syncAllProviders = realSync;
    await teammateUpload((payload: Any) => ({ ...payload, hosts: [...payload.hosts, host('b1', TEAM)] }));
    return realSync(payload, opts);
  };
  await round();
  const h1 = vault.hosts.find((item: Any) => item.id === 'h1');
  assert.equal(h1?.group, TEAM, 'h1 is still in this device\'s group');
  assert.deepEqual(ids(await cloud()), ['b1', 'h1', 'h2', 'h3', 'h4', 'h5'], 'the merged upload keeps h1');
});

test('V1 (real manager): the team manager drops stale records before merging; the personal manager does not', () => {
  const record = (id: string, deletedAt: number) => ({ entityType: 'hosts', id, deletedAt });
  const meta = (deletions: unknown[]) => ({ schemaVersion: 1, generatedAt: 1, localChanged: false, deletions, changeSummary: {} });
  const base = { hosts: [], syncedAt: 100, syncMeta: meta([record('applied', 120)]) };
  const local = { hosts: [], syncedAt: 300, syncMeta: meta([record('back', 120)]) };
  const remote = { hosts: [host('back', TEAM)], syncedAt: 200, syncMeta: meta([record('applied', 120)]) };
  const sides = mgr.prepareMergePayloads(base, local, remote);
  assert.deepEqual(sides.local.syncMeta.deletions, []);
  assert.deepEqual(sides.remote.syncMeta.deletions, []);
  const personal = getCloudSyncManager().prepareMergePayloads(base as Any, local as Any, remote as Any);
  assert.equal(personal.local, local);
  assert.equal(personal.remote, remote);
});

test('fix6 R7 (real manager): a team base stored by an earlier build (order, group configs with only a path) is read like a team payload, so the first upload is not blocked by the shrink guard', async () => {
  const { detectSuspiciousShrink } = await import('../../domain/syncGuards.ts');
  const { buildTeamPayload } = await import('../../domain/teamSync.ts');
  const old = {
    ...(await mgr.loadSyncBase('s3')),
    hosts: [{ ...host('h2', TEAM), order: 3 }],
    customGroups: [TEAM, `${TEAM}/EU`, `${TEAM}/US`],
    groupConfigs: [{ path: TEAM }, { path: `${TEAM}/EU` }, { path: `${TEAM}/US`, order: 5 }],
    teamGroupPath: TEAM,
  };
  await mgr.saveSyncBase(old, 's3');
  const base = await mgr.loadSyncBase('s3');
  assert.deepEqual(base.groupConfigs, []);
  assert.equal(base.hosts[0].order, undefined);
  assert.equal(base.syncedAt, old.syncedAt, 'the version stamp stays');
  const outgoing = buildTeamPayload({ ...vault, hosts: [host('h2', TEAM)], customGroups: [TEAM, `${TEAM}/EU`, `${TEAM}/US`] }, TEAM);
  assert.equal(detectSuspiciousShrink(outgoing, base).suspicious, false);
});

test('fix7 R4H (real manager and config): a restore voiding the agreement while the upload is on the wire leaves it void; one that voids an already void record during a pull (the restore epoch) too', async () => {
  cfg.setTeamSyncGroupPath(TEAM);
  await round();
  assert.equal(cfg.readTeamSyncAgreement().agreed, true);
  // A: agreed, the upload is on the wire when withTeamSyncRestoreGuard gives up waiting: void, then apply.
  vault = { ...vault, hosts: vault.hosts.map((item: Any) => (item.id === 'h2' ? { ...item, port: 2000 } : item)) };
  const backup = clone(vault);
  const realSync = mgr.syncAllProviders.bind(mgr);
  let restoredDuringUpload = false;
  mgr.syncAllProviders = async (payload: unknown, opts: unknown) => {
    mgr.syncAllProviders = realSync;
    const result = await realSync(payload, opts);
    cfg.voidTeamSyncAgreementForRestore();
    vault = clone(backup);
    restoredDuringUpload = true;
    return result;
  };
  try {
    assert.equal((await round()).status, 'pushed');
  } finally {
    mgr.syncAllProviders = realSync;
  }
  assert.ok(restoredDuringUpload);
  assert.equal(cfg.readTeamSyncAgreement().agreed, false, 'the round re-marked the record agreed');

  // B: the record is already void; a union round pulls a teammate's host and
  // the same backup is restored again right after the apply.
  await teammateUpload((payload: Any) => ({ ...payload, hosts: [...payload.hosts, host('t8', TEAM)] }));
  const voided = cfg.readTeamSyncAgreement();
  const epoch = cfg.readTeamSyncRestoreEpoch();
  let restoredAfterApply = false;
  const apply = (result: Any) => {
    vault = { ...vault, ...result };
    cfg.voidTeamSyncAgreementForRestore();
    vault = clone(backup);
    restoredAfterApply = true;
  };
  await assert.rejects(
    runTeamSync({ trigger: 'manual', getLocalData: () => vault, applyResult: apply }),
    { name: 'TeamSyncSkippedError', reason: 'restoreInProgress' },
  );
  assert.ok(restoredAfterApply);
  assert.deepEqual(cfg.readTeamSyncAgreement(), voided, 'the content did not change, the epoch did: not agreed');
  assert.equal(cfg.readTeamSyncRestoreEpoch(), epoch + 1);
  // The next round is the union: t8 comes back, nothing of the team is deleted.
  assert.equal((await round()).status, 'pulled');
  assert.ok(vault.hosts.some((item: Any) => item.id === 't8'));
  assert.ok(ids(await cloud()).includes('t8'));
});

test('fix7 R6-DEADEND (real manager): another group picked after a teammate\'s upload is asked about, and "Share it" replaces the team file without merging it', async () => {
  cfg.setTeamSyncGroupPath(TEAM);
  await runTeamSync({ trigger: 'manual', getLocalData: () => vault, applyResult, teamMerge: { groupPath: TEAM } });
  assert.equal(cfg.readTeamSyncAgreement().agreed, true);
  await teammateUpload((payload: Any) => ({ ...payload, hosts: [...payload.hosts, host('t9', TEAM)] }));
  const work = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8', 'w9'].map((id) => host(id, 'Work'));
  vault = { ...vault, hosts: [...vault.hosts, ...work], customGroups: [...vault.customGroups, 'Work'] };
  cfg.setTeamSyncGroupPath('Work');
  const asked = await round().then((value: unknown) => value, (error: unknown) => error) as Any;
  assert.equal(asked?.name, 'TeamSyncSkippedError', `asked (got ${asked?.name ?? JSON.stringify(asked)})`);
  assert.equal(asked.joinConflict.teamFileGroupPath, TEAM);
  assert.equal((await cloud()).teamGroupPath, TEAM);
  // fix8 V7-A1: a "Merge into team" answer never replaces another group's file: asked again.
  const merged = await runTeamSync({ trigger: 'manual', getLocalData: () => vault, applyResult, teamMerge: { groupPath: 'Work' } })
    .then((value: unknown) => value, (error: unknown) => error) as Any;
  assert.equal(merged?.reason, 'joinNeedsConfirmation', `asked again (got ${merged?.name ?? JSON.stringify(merged)})`);
  assert.equal((await cloud()).teamGroupPath, TEAM);
  // fix8 (adapted): "Share Work" is the explicit R6 answer naming the replaced file's group.
  const shared = await runTeamSync({
    trigger: 'manual', getLocalData: () => vault, applyResult, teamReplace: { groupPath: 'Work', replacesGroupPath: TEAM },
  });
  assert.equal(shared.status, 'pushed');
  const file = await cloud();
  assert.equal(file.teamGroupPath, 'Work');
  assert.deepEqual(ids(file), work.map((item) => item.id));
  // fix8 V7-A3: the replacing upload records nothing against the Freedom base it replaced.
  assert.deepEqual(file.syncMeta.deletions, [], 'no deletion records of the replaced group');
  assert.equal(file.syncMeta.baseSyncedAt, undefined, 'it does not claim to descend from the replaced file');
});

test('fix8 V7-A3/V7-A4 (real manager): "Share Ops" from a device that never synced records no deletions of the replaced group (the manager would compare with the decrypted team file); stopped by the shrink guard, "Send anyway" with the kept answer completes', async () => {
  // The cloud holds the Work file (9 hosts); this device has no stored base.
  mgr.clearSyncBase();
  assert.equal(await mgr.loadSyncBase('s3'), null);
  vault = { ...vault, hosts: [host('o1', 'Ops')], customGroups: ['Ops'] };
  cfg.setTeamSyncGroupPath('Ops');
  const answer = { teamReplace: { groupPath: 'Ops', replacesGroupPath: 'Work' } };
  await assert.rejects(
    runTeamSync({ trigger: 'manual', getLocalData: () => vault, applyResult, ...answer }),
    { name: 'TeamSyncShrinkBlockedError' },
  );
  assert.equal((await cloud()).teamGroupPath, 'Work', 'nothing replaced');
  assert.notEqual(cfg.readTeamSyncAgreement().mergeConfirmed, true, 'not confirmed before the upload');
  const sent = await runTeamSync({ trigger: 'manual', getLocalData: () => vault, applyResult, overrideShrink: true, ...answer });
  assert.equal(sent.status, 'pushed');
  const file = await cloud();
  assert.equal(file.teamGroupPath, 'Ops');
  assert.deepEqual(ids(file), ['o1']);
  assert.deepEqual(file.syncMeta.deletions, [], 'no deletion records of the Work hosts');
  assert.equal(file.syncMeta.baseSyncedAt, undefined);
  assert.equal(cfg.readTeamSyncAgreement().agreed, true);
});

test('fix8 V7-A3: only a team upload that replaces the remote file (upload-local) computes its sync metadata without a base; personal is unchanged', async () => {
  const { uploadMetadataBaseOf } = await import('../../infrastructure/services/cloudSync/syncVaultManager.ts');
  const base = { hosts: [], syncedAt: 100 } as Any;
  assert.equal(uploadMetadataBaseOf(mgr, base, 'upload-local'), null);
  assert.equal(uploadMetadataBaseOf(mgr, base, undefined), base);
  assert.equal(uploadMetadataBaseOf(getCloudSyncManager(), base, 'upload-local'), base);
  assert.equal(uploadMetadataBaseOf({}, base, 'upload-local'), base);
});

// ---------------------------------------------------------------------------
// A2b: the slice by the project's list (projects-design.md 3.19 P5-K)
// ---------------------------------------------------------------------------

const MIGRATION_KEY = 'clowder_project_local_v1:team::migration_v1';
const MEMBERS_KEY = 'clowder_project_local_v1:team::space_members_v1';
const KX = 'k-no-host';
const sshKey = (id: string, extra: Record<string, unknown> = {}) => ({
  id, label: id, type: 'ED25519', privateKey: `PRIVATE-${id}`, source: 'imported', category: 'key', created: 1, ...extra,
});
/** Freedom after its migration_v1 (A2c writes it): its slice is by the list. */
const listFreedom = (keys: string[]) => {
  globalThis.localStorage.setItem(MIGRATION_KEY, JSON.stringify({ v: 1, at: 1, copies: 0, skipped: 0 }));
  globalThis.localStorage.setItem(MEMBERS_KEY, JSON.stringify({ v: 1, keys, identities: [], proxyProfiles: [] }));
};
const unlistFreedom = () => {
  globalThis.localStorage.removeItem(MIGRATION_KEY);
  globalThis.localStorage.removeItem(MEMBERS_KEY);
};
const keyOf = (payload: Any, id: string) => (payload?.keys ?? []).find((item: Any) => item.id === id);
const listedKeys = (): string[] => (JSON.parse(globalThis.localStorage.getItem(MEMBERS_KEY) ?? '{}').keys ?? []).slice().sort();

test('T-K3 before migration Freedom slice is by references (real manager and environment)', async () => {
  const { LEGACY_TEAM_SLICE_RULES, teamSliceRulesForChannel } = await import('./projects/teamSliceRules.ts');
  const { resolveProjectSyncChannel } = await import('./projects/projectSyncEnvironment.ts');
  unlistFreedom();
  cfg.setTeamSyncGroupPath(TEAM);
  const channel = resolveProjectSyncChannel('team');
  assert.equal(teamSliceRulesForChannel(channel), LEGACY_TEAM_SLICE_RULES, 'no migration_v1: the 1.0.0 rules');
  const payload: Any = {
    hosts: [{ ...host('r1', TEAM), identityFileId: 'k-ref' }],
    keys: [sshKey('k-ref'), sshKey('k-free')],
    identities: [], proxyProfiles: [], snippets: [], customGroups: [TEAM], snippetPackages: [], groupConfigs: [], syncedAt: 1,
  };
  assert.deepEqual(mgr.decorateOutgoingPayload(payload).keys.map((item: Any) => item.id), ['k-ref'], 'by references');
  // A migration_v1 this version cannot read is no migration.
  globalThis.localStorage.setItem(MIGRATION_KEY, JSON.stringify({ v: 2 }));
  assert.equal(teamSliceRulesForChannel(channel), LEGACY_TEAM_SLICE_RULES);
  listFreedom(['k-ref', 'k-free']);
  assert.equal(teamSliceRulesForChannel(channel).byList, true, 'after migration_v1: by the list');
  assert.deepEqual(mgr.decorateOutgoingPayload(payload).keys.map((item: Any) => item.id), ['k-ref', 'k-free']);
  unlistFreedom();
});

test('T-K1 key without host survives push, base load, pull on second device and manager merge (real manager: push, base load, merge)', async () => {
  cfg.setTeamSyncGroupPath(TEAM);
  cloudFile = null;
  mgr.clearSyncBase();
  vault = {
    hosts: [{ ...host('h1', TEAM), identityFileId: 'k-host' }, host('h2', TEAM)],
    keys: [sshKey('k-host'), sshKey(KX, { label: 'deploy' })],
    identities: [], proxyProfiles: [], snippets: [], customGroups: [TEAM], snippetPackages: [], groupConfigs: [],
  };
  listFreedom(['k-host', KX]);
  try {
    assert.equal((await round()).status, 'pushed');
    assert.equal(keyOf(await cloud(), KX)?.label, 'deploy', 'push: the listed key no host uses is in the team file');
    assert.equal(keyOf(await mgr.loadSyncBase('s3'), KX)?.label, 'deploy', 'base load: the stored base keeps it');
    assert.equal((await round()).status, 'unchanged');
    // A teammate's upload lands between this device's check and its upload: the manager merges.
    vault = { ...vault, hosts: vault.hosts.map((item: Any) => (item.id === 'h1' ? { ...item, port: 2200 } : item)) };
    const realSync = mgr.syncAllProviders.bind(mgr);
    mgr.syncAllProviders = async (payload: unknown, opts: unknown) => {
      mgr.syncAllProviders = realSync;
      // The teammate adds a host and a key no host uses (in the project file from now on).
      await teammateUpload((payload: Any) => ({
        ...payload, hosts: [...payload.hosts, host('b9', TEAM)], keys: [...payload.keys, sshKey('k-mate')],
      }));
      return realSync(payload, opts);
    };
    const merged = await round();
    assert.equal(merged.status, 'pushed');
    assert.equal(merged.mergedTeamChanges, true, 'merged in the manager');
    const file = await cloud();
    assert.equal(keyOf(file, KX)?.label, 'deploy', 'manager merge: still in the team file');
    assert.ok(ids(file).includes('b9'));
    assert.ok(keyOf(file, 'k-mate'), 'the merged file\'s own key is allowed (prepareMergePayloads)');
    assert.ok(keyOf(vault, KX) && vault.hosts.some((item: Any) => item.id === 'b9'), 'the merge applied here keeps it');
    assert.ok(keyOf(vault, 'k-mate'), 'and takes the teammate\'s key');
    assert.deepEqual(listedKeys(), ['k-host', 'k-mate', KX].sort(), 'P4-K: the list = what the project has now');
  } finally {
    unlistFreedom();
  }
});

test('T-K2 decorate throws ProjectForeignItemError for a credential outside the allowed set; nothing uploaded', async () => {
  cfg.setTeamSyncGroupPath(TEAM);
  listFreedom(['k-host', KX]);
  try {
    // A slice with a personal key (as if a round got it wrong): not listed, not in the file, not in the base.
    const payload: Any = {
      hosts: [{ ...host('h1', TEAM), identityFileId: 'k-host' }, { ...host('h2', TEAM), identityFileId: 'k-personal' }],
      keys: [sshKey('k-host'), sshKey(KX), sshKey('k-personal', { privateKey: 'PRIVATE-PERSONAL' })],
      identities: [], proxyProfiles: [], snippets: [], customGroups: [TEAM], snippetPackages: [], groupConfigs: [],
      syncedAt: Date.now(), teamGroupPath: TEAM,
    };
    assert.throws(() => mgr.decorateOutgoingPayload(payload), (error: Any) =>
      error?.name === 'ProjectForeignItemError' && error.items.length === 1 && error.items[0].id === 'k-personal');
    const before = JSON.stringify(cloudFile);
    await assert.rejects(mgr.syncAllProviders(payload), { name: 'ProjectForeignItemError' });
    assert.equal(JSON.stringify(cloudFile), before, 'nothing uploaded');
    assert.equal(JSON.stringify(await cloud()).includes('PRIVATE-PERSONAL'), false);
    assert.notEqual(mgr.getState().syncState, 'SYNCING', 'the manager is idle again');
    // Without it the same upload goes out — also with the list lost: what the
    // stored base holds is allowed (the ids of the base, P4-K: no dead end).
    listFreedom([]);
    const allowed = { ...payload, hosts: payload.hosts.slice(0, 1), keys: payload.keys.slice(0, 2), syncedAt: Date.now() + 1 };
    const results = [...(await mgr.syncAllProviders(allowed)).values()];
    assert.ok(results.length > 0 && results.every((result: Any) => result.success), JSON.stringify(results));
    assert.ok(keyOf(await cloud(), KX));
  } finally {
    unlistFreedom();
  }
});

// ---------------------------------------------------------------------------
// A2 review fixes (slice-round): leak-4 and compat-1 on the real manager
// ---------------------------------------------------------------------------

test('leak-4 (real manager): a teammate\'s upload between inspect and upload brings an id that is a personal key here — refused before the PUT: never sent, never overwritten, never listed; the next round asks', async () => {
  cfg.setTeamSyncGroupPath(TEAM);
  cloudFile = null;
  mgr.clearSyncBase();
  vault = {
    hosts: [{ ...host('h1', TEAM), identityFileId: 'k-host' }, { ...host('mine', 'Private'), identityFileId: 'k-p' }],
    keys: [sshKey('k-host'), sshKey('k-p', { label: 'my personal', privateKey: 'MINE' })],
    identities: [], proxyProfiles: [], snippets: [], customGroups: [TEAM, 'Private'], snippetPackages: [], groupConfigs: [],
  };
  listFreedom(['k-host']);
  try {
    assert.equal((await round()).status, 'pushed');
    vault = { ...vault, hosts: vault.hosts.map((item: Any) => (item.id === 'h1' ? { ...item, port: 2200 } : item)) };
    const realSync = mgr.syncAllProviders.bind(mgr);
    mgr.syncAllProviders = async (payload: unknown, opts: unknown) => {
      mgr.syncAllProviders = realSync;
      await teammateUpload((payload: Any) => ({
        ...payload,
        hosts: [...payload.hosts, { ...host('b9', TEAM), identityFileId: 'k-p' }],
        keys: [...payload.keys, sshKey('k-p', { label: 'ivans', privateKey: 'IVANS' })],
      }));
      return realSync(payload, opts);
    };
    const refused = await round().then((value: unknown) => value, (error: unknown) => error) as Any;
    assert.equal(refused?.name, 'ProjectForeignItemError', `refused (got ${refused?.name ?? JSON.stringify(refused)})`);
    assert.equal(keyOf(await cloud(), 'k-p')?.privateKey, 'IVANS', 'the teammate\'s file stays as it was');
    assert.equal(JSON.stringify(await cloud()).includes('MINE'), false, 'never sent');
    assert.equal(keyOf(vault, 'k-p')?.privateKey, 'MINE', 'yours is never overwritten');
    assert.equal(listedKeys().includes('k-p'), false, 'never listed');
    assert.equal(keyOf(await mgr.loadSyncBase('s3'), 'k-p'), undefined, 'the stored base never holds it');
    assert.notEqual(mgr.getState().syncState, 'SYNCING', 'the manager is idle again');
    const asked = await round().then((value: unknown) => value, (error: unknown) => error) as Any;
    assert.equal(asked?.reason, 'idCollision', `the next round asks (got ${asked?.reason ?? asked?.name ?? JSON.stringify(asked)})`);
    assert.equal(JSON.stringify(await cloud()).includes('MINE'), false);
  } finally {
    unlistFreedom();
  }
});

test('compat-1 (real manager, 3.12 next to 1.0.0): the last line keeps an outside snippet target only as the inspected file has it for that snippet — a 1.0.0 teammate\'s stay, this device\'s own never leave', async () => {
  cfg.setTeamSyncGroupPath(TEAM);
  cloudFile = null;
  mgr.clearSyncBase();
  const s1 = { id: 's1', label: 's1', command: 'uptime', package: TEAM, targets: ['h1'], tags: [] };
  vault = {
    hosts: [host('h1', TEAM), host('p-owner', 'Private')],
    keys: [], identities: [], proxyProfiles: [], snippets: [s1], customGroups: [TEAM, 'Private'], snippetPackages: [TEAM], groupConfigs: [],
  };
  listFreedom([]);
  const s1In = (payload: Any) => (payload?.snippets ?? []).find((item: Any) => item.id === 's1');
  try {
    assert.equal((await round()).status, 'pushed');
    // A teammate on 1.0.0 points s1 at his own host and group too (his upload carries them as they are).
    await teammateUpload((payload: Any) => ({
      ...payload,
      snippets: payload.snippets.map((item: Any) => (item.id === 's1' ? { ...item, targets: ['h1', 'p-ivan'], targetGroups: ['IvanOwn'] } : item)),
    }));
    assert.equal((await round()).status, 'pulled');
    // This device adds its own outside target, then edits a Freedom host: one upload.
    vault = {
      ...vault,
      hosts: vault.hosts.map((item: Any) => (item.id === 'h1' ? { ...item, port: 2200 } : item)),
      snippets: vault.snippets.map((item: Any) => (item.id === 's1' ? { ...item, targets: [...item.targets, 'p-owner'], targetGroups: ['Private'] } : item)),
    };
    // As if the round got it wrong: one more outside target the file lacks for s1 (the last line drops it).
    const realSync = mgr.syncAllProviders.bind(mgr);
    mgr.syncAllProviders = async (payload: Any, opts: unknown) => {
      mgr.syncAllProviders = realSync;
      const wrong = {
        ...payload,
        snippets: payload.snippets.map((item: Any) => (item.id === 's1'
          ? { ...item, targets: [...item.targets, 'p-other'], targetGroups: [...(item.targetGroups ?? []), 'Other'] }
          : item)),
      };
      return realSync(wrong, opts);
    };
    assert.equal((await round()).status, 'pushed');
    const file = await cloud();
    assert.deepEqual(s1In(file).targets, ['h1', 'p-ivan'], 'the teammate\'s target stays; this device\'s own and one the file lacks never leave');
    assert.deepEqual(s1In(file).targetGroups, ['IvanOwn']);
    assert.equal(JSON.stringify(file).includes('p-owner'), false);
    assert.equal(JSON.stringify(file).includes('p-other'), false);
    assert.equal(file.hosts.find((item: Any) => item.id === 'h1')?.port, 2200);
    assert.equal((await round()).status, 'unchanged', 'no upload for the targets alone');
    // Outside an upload the last line keeps none.
    const payload: Any = {
      hosts: [host('h1', TEAM)], keys: [], identities: [], proxyProfiles: [], customGroups: [TEAM], snippetPackages: [TEAM], groupConfigs: [],
      snippets: [{ ...s1, targets: ['h1', 'p-ivan'], targetGroups: ['IvanOwn'] }],
      syncedAt: Date.now(), teamGroupPath: TEAM,
    };
    const out = mgr.decorateOutgoingPayload(payload);
    assert.deepEqual(s1In(out).targets, ['h1']);
    assert.deepEqual(s1In(out).targetGroups, []);
  } finally {
    unlistFreedom();
  }
});

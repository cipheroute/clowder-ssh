/**
 * «Работала старая версия» (fork: Clowder projects, docs/clowder/projects-design.md
 * 6.4, № 31; carry-over of 10.2 A3a): the mark `clowder_last_run_v1`.
 *
 * A device runs this version (the mark is written), then Clowder 1.0.0 runs
 * on the same data, then this version starts again: each of the three signs
 * alone is noticed, and the run is handled as a restore (P4f) — the
 * agreement of every project voided, the shared restore epoch +1, the marks
 * «с другого устройства» gone — once. A normal restart, a normal update and
 * the first start of this version are not. Only the start of the main
 * window compares: a group picked or switched in the Settings window, and
 * this version's own writes outside a round (the mark follows them, compare
 * and set), are no older run. The real round entry (`runProjectSync`)
 * handles a run the start found but could not handle before its round, and
 * writes the mark after a Freedom round.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
/** Keys whose write fails (storage full). */
const failingKeys = new Set<string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    clear: () => store.clear(),
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      if (failingKeys.has(key)) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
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
const lastRun = await import('./clowderLastRun.ts');
const marks = await import('./projectOtherDeviceMarks.ts');
const { CLOWDER_LAST_RUN_STORAGE_KEY, clowderOlderRunPending, detectOlderVersionRun, parseClowderLastRun } = await import('../../../domain/clowderProjects.ts');
const { runProjectSync } = await import('./projectSyncEnvironment.ts');
const { voidAllProjectAgreementsForRestore } = await import('./projectTeamSyncState.ts');
const { getCloudSyncManager } = await import('../../../infrastructure/services/CloudSyncManager.ts');

const UPSTREAM_KEY = 'netcatty_local_vault_backup_last_app_version_v1';
const ANCHOR_KEY = 'netcatty_team_v1::netcatty_sync_remote_anchor_v1_s3';
const P2 = 'pinfrastructure2';
const P2_AGREEMENT_KEY = `clowder_project_local_v1:${P2}::team_sync_agreement_v1`;
const P2_CONFIG_KEY = `clowder_project_local_v1:${P2}::team_sync_config_v1`;
const P2_MARKS_KEY = `clowder_project_local_v1:${P2}::from_other_device_v1`;
const TEAM_MARKS_KEY = 'clowder_project_local_v1:team::from_other_device_v1';
const TEAM_AGREEMENT_KEY = 'netcatty_team_sync_agreement_v1';
const EPOCH_KEY = 'netcatty_team_sync_restore_epoch_v1';

const agreed = (groupPath: string) => ({ groupPath, agreed: true, privateIds: { hosts: [], snippets: [] }, renamedFrom: null });
const anchor = (version: number) => JSON.stringify({ signature: `sig-${version}`, version, updatedAt: version * 1000, observedAt: Date.now() });
const mark = (id: string) => ({ kind: 'hosts', id, what: 'changed', hash: 'a'.repeat(64), at: 1, label: id });

/** A device on this version: Freedom and «Проект 2» agreed, marks waiting, then the mark written. */
function deviceOn11(version = '1.1.0') {
  store.clear();
  failingKeys.clear();
  lastRun.resetClowderLastRunCheckForTests();
  store.set('clowder_projects_v1', JSON.stringify({
    v: 1,
    projects: [
      { id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 },
      { id: P2, uid: P2, type: 'bucket', name: 'Проект 2', fileName: `clowder-project-${P2}.json`, createdAt: 2 },
    ],
  }));
  cfg.setTeamSyncGroupPath('Freedom');
  cfg.writeTeamSyncAgreement(agreed('Freedom'));
  store.set(P2_CONFIG_KEY, JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
  store.set(P2_AGREEMENT_KEY, JSON.stringify(agreed('Infra')));
  store.set(UPSTREAM_KEY, version);
  store.set(ANCHOR_KEY, anchor(5));
  assert.ok(marks.writeOtherDeviceMarks('team', [mark('h1')] as never));
  assert.ok(marks.writeOtherDeviceMarks(P2, [mark('i1')] as never));
  assert.ok(lastRun.noteClowderLastRun({ ...lastRun.LOCAL_CLOWDER_LAST_RUN, version }));
}

/** The state after a start: agreements, epoch, marks. */
const state = () => ({
  freedomAgreed: cfg.readTeamSyncAgreement().agreed,
  projectAgreed: JSON.parse(store.get(P2_AGREEMENT_KEY) ?? '{}').agreed,
  epoch: cfg.readTeamSyncRestoreEpoch(),
  marks: [store.has(TEAM_MARKS_KEY), store.has(P2_MARKS_KEY)],
});
const UNTOUCHED = { freedomAgreed: true, projectAgreed: true, epoch: 0, marks: [true, true] };
const HANDLED = { freedomAgreed: false, projectAgreed: false, epoch: 1, marks: [false, false] };

/** Clowder 1.0.0 writes the agreement record (its writeTeamSyncAgreement: the record, nothing about the mark). */
const writeAgreementAs100 = (record: ReturnType<typeof agreed>) => store.set(TEAM_AGREEMENT_KEY, JSON.stringify(record));
const storedMark = () => parseClowderLastRun(store.get(CLOWDER_LAST_RUN_STORAGE_KEY) ?? null);
/** A Freedom round of this window through the real entry (no provider: it stops after the 6.4 step). */
const freedomRound = () => runProjectSync('team', {
  trigger: 'auto',
  getLocalData: () => ({ hosts: [], keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [], snippetPackages: [], groupConfigs: [] }),
  applyResult: () => {},
});

/** This version starts again (a new window: the check has not run in it). */
const startAgain = () => {
  lastRun.resetClowderLastRunCheckForTests();
  return lastRun.ensureClowderLastRunChecked().signs;
};

test('ROLLBACK-1 a device that ran 1.1, then 1.0.0, then 1.1 again: each sign is noticed and handled as a restore (every project), once', () => {
  // 1.0.0 made its version-change backup: it wrote its version into the upstream stamp.
  deviceOn11();
  store.set(UPSTREAM_KEY, '1.0.0');
  assert.deepEqual(startAgain(), ['upstreamVersion']);
  assert.deepEqual(state(), HANDLED, 'every agreement voided, the shared epoch +1, the marks gone');
  assert.deepEqual(startAgain(), [], 'handled once: the mark was written right away');
  assert.deepEqual(state(), HANDLED);

  // 1.0.0 ran a Freedom round: it rewrote the agreement record.
  deviceOn11();
  writeAgreementAs100({ ...agreed('Freedom'), privateIds: { hosts: ['moved-out-on-100'], snippets: [] } });
  assert.deepEqual(startAgain(), ['teamAgreement']);
  assert.deepEqual(state(), HANDLED);

  // 1.0.0 synced Freedom: the team file it remembers is another one.
  deviceOn11();
  store.set(ANCHOR_KEY, anchor(6));
  assert.deepEqual(startAgain(), ['teamBase']);
  assert.deepEqual(state(), HANDLED);

  // All three together, then the first round of each project is a union (not agreed): N5 asks where the group differs.
  deviceOn11();
  store.set(UPSTREAM_KEY, '1.0.0');
  writeAgreementAs100({ ...agreed('Freedom'), privateIds: { hosts: ['x'], snippets: [] } });
  store.set(ANCHOR_KEY, anchor(7));
  assert.deepEqual(startAgain(), ['upstreamVersion', 'teamAgreement', 'teamBase']);
  assert.deepEqual(state(), HANDLED);
  assert.equal(cfg.readTeamSyncAgreement().groupPath, 'Freedom', 'the group and its private ids stay (P4f)');
  assert.deepEqual(cfg.readTeamSyncAgreement().privateIds.hosts, ['x']);
});

test('ROLLBACK-2 not an older run: a restart, an update of this version (1.1.0 → 1.1.1), the first start of this version, a check already made in this window', () => {
  // A plain restart: nothing changed outside this version.
  deviceOn11();
  assert.deepEqual(startAgain(), []);
  assert.deepEqual(state(), UNTOUCHED);

  // An update: the check runs before the version-change backup (the stamp is still 1.1.0), the mark is written after it.
  deviceOn11('1.1.0');
  assert.deepEqual(startAgain(), []);
  store.set(UPSTREAM_KEY, '1.1.1'); // ensureVersionChangeBackup of 1.1.1
  assert.ok(lastRun.noteClowderLastRun({ ...lastRun.LOCAL_CLOWDER_LAST_RUN, version: '1.1.1' }));
  assert.deepEqual(startAgain(), [], 'the next start sees what this version wrote');
  assert.deepEqual(state(), UNTOUCHED);

  // This version's own rounds change the agreement and the team file: the mark follows them.
  cfg.writeTeamSyncAgreement({ ...agreed('Freedom'), renamedFrom: null });
  store.set(ANCHOR_KEY, anchor(9));
  assert.ok(lastRun.noteClowderLastRun()); // after a Freedom round
  assert.deepEqual(startAgain(), []);
  assert.deepEqual(state(), UNTOUCHED);

  // The first start of this version: no mark to compare with.
  deviceOn11();
  store.delete(CLOWDER_LAST_RUN_STORAGE_KEY);
  store.set(UPSTREAM_KEY, '1.0.0');
  assert.deepEqual(startAgain(), []);
  assert.deepEqual(state(), UNTOUCHED);

  // Once per window: a later change in this window (this version's own) is not checked again.
  deviceOn11();
  assert.deepEqual(startAgain(), []);
  store.set(ANCHOR_KEY, anchor(8));
  assert.deepEqual(lastRun.ensureClowderLastRunChecked().signs, []);
  assert.deepEqual(state(), UNTOUCHED);

  // An unreadable mark is no mark.
  assert.equal(parseClowderLastRun('{"v":2}'), null);
  assert.equal(parseClowderLastRun('not json'), null);
  assert.deepEqual(detectOlderVersionRun(null, { upstreamVersionStamp: 'x', teamAgreementHash: 'y', teamBaseStamp: 'z' }), []);
});

test('ROLLBACK-3 a void that cannot be written stops the round; the next round tries again', () => {
  deviceOn11();
  store.set(UPSTREAM_KEY, '1.0.0');
  lastRun.resetClowderLastRunCheckForTests();
  const failing = { ...lastRun.LOCAL_CLOWDER_LAST_RUN, voidAllAgreements: () => { throw new Error('quota'); } };
  assert.throws(() => lastRun.ensureClowderLastRunChecked(failing), /quota/);
  assert.deepEqual(state(), UNTOUCHED, 'nothing voided');
  assert.deepEqual(lastRun.ensureClowderLastRunChecked().signs, ['upstreamVersion'], 'checked again, handled');
  assert.deepEqual(state(), HANDLED);
});

test('ROLLBACK-4 the real round entry: a run the main window found but could not handle is handled before the round of any window reads the agreement; until then no round goes; the mark is written after a Freedom round', async () => {
  deviceOn11();
  store.set(UPSTREAM_KEY, '1.0.0');
  lastRun.resetClowderLastRunCheckForTests();
  // The start of the main window: found, but the void cannot be written — kept in the mark for every window.
  failingKeys.add(EPOCH_KEY);
  assert.throws(() => lastRun.ensureClowderLastRunChecked(), /restore epoch/);
  assert.deepEqual(state(), UNTOUCHED, 'nothing voided');
  assert.deepEqual(clowderOlderRunPending(storedMark()), ['upstreamVersion']);
  assert.equal(lastRun.noteClowderLastRun(), false, 'nothing rewrites the mark meanwhile');
  assert.deepEqual(clowderOlderRunPending(storedMark()), ['upstreamVersion']);

  // The Settings window (its own module state): its round does not go while it cannot be handled.
  lastRun.resetClowderLastRunCheckForTests();
  await assert.rejects(freedomRound(), /restore epoch/);
  assert.deepEqual(state(), UNTOUCHED);
  assert.deepEqual(clowderOlderRunPending(storedMark()), ['upstreamVersion'], 'still waiting');

  // Storage works again: the next round of that window handles it first.
  failingKeys.clear();
  let agreedSeenByRound: boolean | null = null;
  // No provider is connected: the round stops at once (after the 6.4 step).
  const result = await runProjectSync('team', {
    trigger: 'auto',
    getLocalData: () => {
      agreedSeenByRound = cfg.readTeamSyncAgreement().agreed;
      return { hosts: [], keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [], snippetPackages: [], groupConfigs: [] };
    },
    applyResult: () => {},
  });
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'noProvider');
  assert.deepEqual(state(), HANDLED, 'handled before the round');
  assert.notEqual(agreedSeenByRound, true);
  const written = storedMark();
  assert.ok(written);
  assert.deepEqual(clowderOlderRunPending(written), [], 'no longer waiting');
  assert.deepEqual(
    { upstreamVersionStamp: written.upstreamVersionStamp, teamAgreementHash: written.teamAgreementHash, teamBaseStamp: written.teamBaseStamp },
    lastRun.readClowderLastRunSigns(),
    'after the Freedom round the mark is what this version sees now',
  );
  assert.deepEqual(startAgain(), []);
  assert.equal(cfg.readTeamSyncRestoreEpoch(), 1, 'handled once');

  // A start whose void failed and that could not even keep it in the mark: the rounds of that (main) window check again.
  deviceOn11();
  store.set(UPSTREAM_KEY, '1.0.0');
  lastRun.resetClowderLastRunCheckForTests();
  failingKeys.add(EPOCH_KEY);
  failingKeys.add(CLOWDER_LAST_RUN_STORAGE_KEY);
  assert.throws(() => lastRun.ensureClowderLastRunChecked(), /restore epoch/);
  assert.deepEqual(clowderOlderRunPending(storedMark()), []);
  await assert.rejects(freedomRound(), /restore epoch/);
  failingKeys.clear();
  assert.equal((await freedomRound()).reason, 'noProvider');
  assert.deepEqual(state(), HANDLED);

  // A waiting run this version cannot read is never taken as handled.
  const mark = storedMark()!;
  const ALL = ['upstreamVersion', 'teamAgreement', 'teamBase'];
  assert.deepEqual(clowderOlderRunPending({ ...mark, olderRunPending: true } as never), ALL);
  assert.deepEqual(clowderOlderRunPending({ ...mark, olderRunPending: ['newer-sign'] } as never), ALL);
  assert.deepEqual(clowderOlderRunPending({ ...mark, olderRunPending: ['teamBase', 'newer-sign'] } as never), ['teamBase']);
  assert.deepEqual(clowderOlderRunPending({ ...mark, olderRunPending: [] }), []);
  assert.deepEqual(clowderOlderRunPending(null), []);
});

test('ROLLBACK-5 wiring: at start the check runs before M0 and before the version-change backup; the mark is written right after the backup', async () => {
  const fs = await import('node:fs');
  const source = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
  const sideEffects = source('../../app/AppSideEffects.tsx');
  assert.match(
    sideEffects,
    /ensureClowderLastRunChecked\(\);\n\s+await ensureVersionChangeBackup\(payload, info\?\.version \?\? null\);\n\s+noteClowderLastRun\(\);/,
  );
  const startup = source('./useClowderProjectsStartup.ts');
  assert.ok(startup.indexOf('ensureClowderLastRunChecked()') > 0);
  assert.ok(startup.indexOf('ensureClowderLastRunChecked()') < startup.indexOf('runClowderProjectsStartup();'));
  const environment = source('./projectSyncEnvironment.ts');
  assert.equal((environment.match(/const refused = checkLastRunBeforeRound\(\);/g) ?? []).length, 2, 'both round entries');
  assert.equal((environment.match(/\.finally\(\(\) => noteLastRunAfterRound\(channel\)\)/g) ?? []).length, 2);
});

test('ROLLBACK-6 not an older run: the Freedom group picked, switched or «Не выбрана» in the Settings window and its first round there; a round of the main window under way', async () => {
  /** After the main window started (checked, mark written), the Settings window (its own module state) does `change`, then its round runs. */
  const inSettingsWindow = async (change: () => void) => {
    deviceOn11();
    assert.deepEqual(startAgain(), [], 'the start of the main window');
    lastRun.resetClowderLastRunCheckForTests();
    change();
    assert.equal((await freedomRound()).reason, 'noProvider');
    return state();
  };
  const othersUntouched = (after: ReturnType<typeof state>, freedomMarks = true) => {
    assert.equal(after.epoch, 0, 'the restore epoch stays');
    assert.equal(after.projectAgreed, true, '«Проект 2» stays agreed');
    assert.deepEqual(after.marks, [freedomMarks, true], 'the marks «с другого устройства» stay');
  };

  // pickGroup: another group (P4a voids Freedom's own record — nothing else).
  let after = await inSettingsWindow(() => cfg.setTeamSyncGroupPath('Freedom2'));
  othersUntouched(after);
  assert.equal(cfg.readTeamSyncConfig().groupPath, 'Freedom2');
  assert.deepEqual(startAgain(), [], 'the next start of the main window sees nothing either');

  // switchToRemoteGroup: the agreed record moves to the team file's group.
  after = await inSettingsWindow(() => cfg.switchTeamSyncGroupToTeamFile('Freedom3'));
  othersUntouched(after);
  assert.equal(cfg.readTeamSyncAgreement().renamedFrom, 'Freedom');
  assert.deepEqual(startAgain(), []);

  // «Не выбрана»: Freedom's list, mark and marks go by № 50 (6.1) — the other projects keep theirs.
  after = await inSettingsWindow(() => cfg.setTeamSyncGroupPath(null));
  othersUntouched(after, false);
  assert.deepEqual(startAgain(), []);

  // A Freedom round of the main window saved its anchor and has not written the mark yet when the Settings window's first round starts.
  after = await inSettingsWindow(() => store.set(ANCHOR_KEY, anchor(6)));
  assert.deepEqual(after, UNTOUCHED, 'rounds compare nothing');
});

test('ROLLBACK-7 this version\'s own writes outside a round move the mark along (compare and set); a change of an older version is still found after them', async () => {
  const freedomManager = getCloudSyncManager('team') as unknown as {
    saveSyncAnchor(provider: string, file: unknown, resourceId?: string | null): Promise<void>;
    clearSyncAnchor(provider?: string): void;
  };
  const syncedFile = (version: number) => ({ meta: { version, updatedAt: version * 1000, deviceId: 'd1', iv: 'iv', salt: 'salt' }, payload: `cipher-${version}` });

  // Then this version quits before any Freedom round: the next start sees nothing.
  deviceOn11();
  assert.deepEqual(startAgain(), []);
  cfg.writeTeamSyncAgreement({ ...agreed('Freedom'), renamedFrom: 'Freedom-old', mergeConfirmed: true } as never); // a followed rename (3.15)
  freedomManager.clearSyncAnchor('s3'); // the provider disconnected in the Team tab
  assert.equal(store.has(ANCHOR_KEY), false);
  await freedomManager.saveSyncAnchor('s3', syncedFile(11), 'res-1'); // a connect that recorded the team file
  assert.ok(store.has(ANCHOR_KEY));
  voidAllProjectAgreementsForRestore(); // a restore in this version (P4f)
  assert.deepEqual(startAgain(), [], 'all of it was this version\'s own');
  assert.equal(cfg.readTeamSyncRestoreEpoch(), 1, 'only the restore itself counted');

  // The personal manager's anchors are no sign: the mark is not touched.
  const before = store.get(CLOWDER_LAST_RUN_STORAGE_KEY);
  const personalManager = getCloudSyncManager('personal') as unknown as { clearSyncAnchor(provider?: string): void };
  personalManager.clearSyncAnchor();
  assert.equal(store.get(CLOWDER_LAST_RUN_STORAGE_KEY), before);

  // 1.0.0 rewrote the record, then this version wrote it again before the check: the mark does not follow — still found.
  deviceOn11();
  writeAgreementAs100({ ...agreed('Freedom'), privateIds: { hosts: ['moved-out-on-100'], snippets: [] } });
  cfg.writeTeamSyncAgreement({ ...agreed('Freedom'), renamedFrom: 'Freedom-old' });
  freedomManager.clearSyncAnchor('s3');
  assert.deepEqual(startAgain(), ['teamAgreement'], 'the agreement change of 1.0.0 is not covered up (the anchor clear was this version\'s own)');
  assert.deepEqual(state(), HANDLED);

  // 1.0.0 synced Freedom, then this version saved an anchor before the check: still found.
  deviceOn11();
  store.set(ANCHOR_KEY, anchor(6));
  await freedomManager.saveSyncAnchor('s3', syncedFile(12), 'res-1');
  assert.deepEqual(startAgain(), ['teamBase']);
  assert.deepEqual(state(), HANDLED);
});

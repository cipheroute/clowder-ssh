import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') {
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
}

const {
  createTeamGroupFollow,
  enableTeamSyncJoin,
  followTeamGroupPathAfterMutation,
  normalizeTeamSyncConfig,
  readTeamSyncAgreement,
  readTeamSyncConfig,
  setTeamSyncGroupPath,
  switchTeamSyncGroupToTeamFile,
  voidTeamSyncAgreementForRestore,
  writeTeamSyncAgreement,
} = await import('../../infrastructure/services/teamSyncConfig.ts');
const {
  STORAGE_KEY_TEAM_SYNC_AGREEMENT,
  STORAGE_KEY_TEAM_SYNC_CONFIG,
} = await import('../../infrastructure/config/storageKeys.ts');

const stored = () => JSON.parse(globalThis.localStorage.getItem(STORAGE_KEY_TEAM_SYNC_CONFIG) ?? 'null');

test('DS-3: "Not selected" is persisted as an explicit opt-out; picking a group or joining clears it', () => {
  globalThis.localStorage.removeItem(STORAGE_KEY_TEAM_SYNC_CONFIG);
  assert.deepEqual(readTeamSyncConfig(), { groupPath: null, joinDisabled: false }, 'fresh install joins');

  setTeamSyncGroupPath('Freedom');
  assert.deepEqual(readTeamSyncConfig(), { groupPath: 'Freedom', joinDisabled: false });

  setTeamSyncGroupPath(null);
  assert.deepEqual(stored(), { groupPath: null, joinDisabled: true });
  assert.deepEqual(readTeamSyncConfig(), { groupPath: null, joinDisabled: true });

  enableTeamSyncJoin();
  assert.deepEqual(readTeamSyncConfig(), { groupPath: null, joinDisabled: false });

  setTeamSyncGroupPath(null);
  setTeamSyncGroupPath('/Freedom/');
  assert.deepEqual(readTeamSyncConfig(), { groupPath: 'Freedom', joinDisabled: false });
});

test('DS-3: config normalization keeps the opt-out (older builds stored it without the flag)', () => {
  assert.deepEqual(normalizeTeamSyncConfig(null), { groupPath: null, joinDisabled: false });
  assert.deepEqual(normalizeTeamSyncConfig({ groupPath: null }), { groupPath: null, joinDisabled: true });
  assert.deepEqual(normalizeTeamSyncConfig({ groupPath: '', joinDisabled: false }), { groupPath: null, joinDisabled: false });
  assert.deepEqual(normalizeTeamSyncConfig({ groupPath: 'A/B', joinDisabled: true }), { groupPath: 'A/B', joinDisabled: false });
});

test('DS-5: the team config follows a local rename of the team group', () => {
  setTeamSyncGroupPath('Freedom');
  // fix4 (V2a): only an agreed (or merge-confirmed) group is followed.
  writeTeamSyncAgreement({ groupPath: 'Freedom', agreed: true, privateIds: { hosts: [], snippets: [] }, renamedFrom: null });
  const before = {
    hosts: [{ id: 't1', group: 'Freedom' }, { id: 'p', group: 'Home' }],
    groups: ['Freedom', 'Home'],
    configs: [{ path: 'Freedom' }, { path: 'Home' }],
  };
  // Unrelated mutation: nothing changes.
  assert.equal(followTeamGroupPathAfterMutation(before, { ...before, groups: ['Freedom', 'Home', 'New'] }), null);
  assert.equal(readTeamSyncConfig().groupPath, 'Freedom');

  const after = {
    hosts: [{ id: 't1', group: 'FreedomVPN' }, { id: 'p', group: 'Home' }],
    groups: ['FreedomVPN', 'Home'],
    configs: [{ path: 'FreedomVPN' }, { path: 'Home' }],
  };
  assert.deepEqual(followTeamGroupPathAfterMutation(before, after), { groupPath: 'FreedomVPN', joinDisabled: false });
  assert.deepEqual(stored(), { groupPath: 'FreedomVPN', joinDisabled: false });

  // Nothing to follow without a team group.
  setTeamSyncGroupPath(null);
  assert.equal(followTeamGroupPathAfterMutation(before, after), null);
});

test('DS-5/N5: every group rename/move commit in the vault is followed by the team group (and its snippet packages)', () => {
  const source = readFileSync(new URL('./useVaultState.ts', import.meta.url), 'utf8');
  const start = source.indexOf('const commitVaultGroupMutation = useCallback(');
  assert.ok(start > 0);
  const body = source.slice(start, source.indexOf('const readPersistedManagedSources', start));
  assert.match(body, /mutate: observedMutate/);
  // The mutation result is observed before it is persisted (snippets move in
  // the same transaction) and the config + package list follow after it.
  assert.match(body, /teamGroupFollow\.observe\(current, mutate\(current\)\)/);
  assert.match(body, /teamGroupFollow\.afterCommit\(\{[\s\S]*STORAGE_KEY_SNIPPET_PACKAGES[\s\S]*\}\)/);
});


test('N1: "Not selected" voids the agreement record (a missing record is void too)', () => {
  globalThis.localStorage.removeItem(STORAGE_KEY_TEAM_SYNC_AGREEMENT);
  assert.deepEqual(readTeamSyncAgreement(), { groupPath: null, agreed: false, privateIds: { hosts: [], snippets: [] }, renamedFrom: null });
  setTeamSyncGroupPath('Freedom');
  writeTeamSyncAgreement({ groupPath: 'Freedom', agreed: true, privateIds: { hosts: ['p'], snippets: [] }, renamedFrom: null });
  setTeamSyncGroupPath('Freedom');
  assert.equal(readTeamSyncAgreement().agreed, true, 'choosing a group keeps it');
  setTeamSyncGroupPath(null);
  assert.deepEqual(readTeamSyncAgreement(), { groupPath: null, agreed: false, privateIds: { hosts: [], snippets: [] }, renamedFrom: null });
  enableTeamSyncJoin();
  assert.equal(readTeamSyncAgreement().agreed, false, 'joining again starts from nothing agreed');
});

test('N5: a vault group mutation that renames the team group moves its snippet packages in the same commit', () => {
  setTeamSyncGroupPath('Freedom');
  writeTeamSyncAgreement({ groupPath: 'Freedom', agreed: true, privateIds: { hosts: ['p'], snippets: [] }, renamedFrom: null });
  const current = {
    groups: ['Freedom', 'Home'],
    configs: [],
    managedSources: [],
    hosts: [{ id: 't1', group: 'Freedom' }, { id: 'p', group: 'Home' }],
    snippets: [
      { id: 's1', label: 's1', command: 'ls', package: 'Freedom' },
      { id: 's2', label: 's2', command: 'ls', package: 'Freedom/deploy' },
      { id: 'own', label: 'own', command: 'ls', package: 'Home' },
    ],
  };
  // What the tree's rename produces: hosts and groups move, snippets do not.
  const renamed = {
    ...current,
    groups: ['FreedomVPN', 'Home'],
    hosts: [{ id: 't1', group: 'FreedomVPN' }, { id: 'p', group: 'Home' }],
  };
  const follow = createTeamGroupFollow<typeof current>();
  const observed = follow.observe(current, { ok: true as const, state: renamed });
  assert.ok(observed.ok);
  assert.deepEqual(observed.state.snippets.map((item) => item.package), ['FreedomVPN', 'FreedomVPN/deploy', 'Home']);
  assert.equal(observed.state.snippets[2], current.snippets[2]);

  let packages = ['Freedom', 'Freedom/deploy', 'Home'];
  const config = follow.afterCommit({ read: () => packages, write: (paths) => { packages = paths; } });
  assert.deepEqual(config, { groupPath: 'FreedomVPN', joinDisabled: false });
  assert.deepEqual(packages, ['FreedomVPN', 'FreedomVPN/deploy', 'Home']);
  assert.deepEqual(readTeamSyncAgreement(), {
    groupPath: 'FreedomVPN',
    agreed: false,
    privateIds: { hosts: ['p'], snippets: [] },
    renamedFrom: 'Freedom',
    mergeConfirmed: true,
  });

  // An unrelated mutation or a failed one changes nothing.
  const other = createTeamGroupFollow<typeof current>();
  const unrelated = { ...renamed, groups: [...renamed.groups, 'Lab'] };
  assert.equal(other.observe(renamed, { ok: true as const, state: unrelated }).state, unrelated);
  let untouched = false;
  assert.equal(other.afterCommit({ read: () => [], write: () => { untouched = true; } }), null);
  assert.equal(untouched, false);
  const failed = { ok: false as const, error: 'x' };
  assert.equal(other.observe(renamed, failed), failed);
});


test('SW/P4a: any group change except a followed rename voids the agreement (Freedom -> Other -> Freedom is not agreed)', () => {
  const agreed = { groupPath: 'Freedom', agreed: true, privateIds: { hosts: ['p'], snippets: [] }, renamedFrom: null };
  setTeamSyncGroupPath('Freedom');
  writeTeamSyncAgreement(agreed);
  setTeamSyncGroupPath('Other');
  setTeamSyncGroupPath('Freedom');
  assert.equal(readTeamSyncAgreement().agreed, false);
  assert.equal(readTeamSyncAgreement().groupPath, null);

  // A followed rename moves the record instead (not agreed until the next upload).
  writeTeamSyncAgreement(agreed);
  const before = { hosts: [{ id: 't1', group: 'Freedom' }], groups: ['Freedom'], configs: [] };
  const after = { hosts: [{ id: 't1', group: 'FreedomVPN' }], groups: ['FreedomVPN'], configs: [] };
  assert.deepEqual(followTeamGroupPathAfterMutation(before, after), { groupPath: 'FreedomVPN', joinDisabled: false });
  assert.deepEqual(readTeamSyncAgreement(), {
    groupPath: 'FreedomVPN', agreed: false, privateIds: { hosts: ['p'], snippets: [] }, renamedFrom: 'Freedom', mergeConfirmed: true,
  });
});

test('P4a: "Switch to group" after a mismatch moves an agreed record like a rename; otherwise it is a plain pick', () => {
  setTeamSyncGroupPath('Freedom');
  writeTeamSyncAgreement({ groupPath: 'Freedom', agreed: true, privateIds: { hosts: ['p'], snippets: [] }, renamedFrom: null });
  assert.deepEqual(switchTeamSyncGroupToTeamFile('FreedomVPN'), { groupPath: 'FreedomVPN', joinDisabled: false });
  assert.deepEqual(readTeamSyncAgreement(), {
    groupPath: 'FreedomVPN', agreed: false, privateIds: { hosts: ['p'], snippets: [] }, renamedFrom: 'Freedom',
  });
  // Not agreed: nothing to carry.
  switchTeamSyncGroupToTeamFile('Other');
  assert.equal(readTeamSyncConfig().groupPath, 'Other');
  assert.equal(readTeamSyncAgreement().groupPath, null);
});

test('V2a: a rename of the selected group is not followed while nothing is agreed or confirmed for it (pending join / N5)', () => {
  // Ivan picked "Freedom" (record voided) and was asked; he renames his own group as advised.
  setTeamSyncGroupPath(null);
  setTeamSyncGroupPath('Freedom');
  const current = {
    groups: ['Freedom'],
    configs: [],
    managedSources: [],
    hosts: [{ id: 'p1', group: 'Freedom' }],
    snippets: [{ id: 's1', label: 's1', command: 'ls', package: 'Freedom' }],
  };
  const renamed = { ...current, groups: ['Freedom_mine'], hosts: [{ id: 'p1', group: 'Freedom_mine' }] };
  const follow = createTeamGroupFollow<typeof current>();
  const observed = follow.observe(current, { ok: true as const, state: renamed });
  assert.ok(observed.ok);
  assert.equal(observed.state, renamed, 'snippet packages are not renamed with a group that is not shared yet');
  let packages = ['Freedom'];
  assert.equal(follow.afterCommit({ read: () => packages, write: (paths) => { packages = paths; } }), null);
  assert.deepEqual(packages, ['Freedom']);
  assert.equal(readTeamSyncConfig().groupPath, 'Freedom', 'the config stays on the team file\'s group');
  assert.equal(readTeamSyncAgreement().groupPath, null, 'no record is created for the renamed private group');

  const before = { hosts: current.hosts, groups: current.groups, configs: [] };
  const after = { hosts: renamed.hosts, groups: renamed.groups, configs: [] };
  assert.equal(followTeamGroupPathAfterMutation(before, after), null);
  // A record that is not agreed and not confirmed ("Switch to group") is not followed either.
  writeTeamSyncAgreement({ groupPath: 'Freedom', agreed: false, privateIds: { hosts: [], snippets: [] }, renamedFrom: 'Old' });
  assert.equal(followTeamGroupPathAfterMutation(before, after), null);
  // "Merge into team" confirmed: followed, and the moved record stays confirmed.
  writeTeamSyncAgreement({ groupPath: 'Freedom', agreed: false, privateIds: { hosts: [], snippets: [] }, renamedFrom: null, mergeConfirmed: true });
  assert.deepEqual(followTeamGroupPathAfterMutation(before, after), { groupPath: 'Freedom_mine', joinDisabled: false });
  assert.deepEqual(readTeamSyncAgreement(), {
    groupPath: 'Freedom_mine', agreed: false, privateIds: { hosts: [], snippets: [] }, renamedFrom: 'Freedom', mergeConfirmed: true,
  });
});

test('V2b: "Switch to group" moves an agreed record without confirming a merge (the round asks about the target group\'s own items)', () => {
  setTeamSyncGroupPath('Freedom');
  writeTeamSyncAgreement({ groupPath: 'Freedom', agreed: true, privateIds: { hosts: [], snippets: [] }, renamedFrom: null, mergeConfirmed: true });
  switchTeamSyncGroupToTeamFile('FreedomVPN');
  assert.deepEqual(readTeamSyncAgreement(), {
    groupPath: 'FreedomVPN', agreed: false, privateIds: { hosts: [], snippets: [] }, renamedFrom: 'Freedom',
  });
});

test('fix6 R4: a vault restore voids the agreement (not agreed, not merge-confirmed); the group, its private ids, a pending rename and the config stay', () => {
  setTeamSyncGroupPath('Freedom');
  writeTeamSyncAgreement({
    groupPath: 'Freedom', agreed: true, privateIds: { hosts: ['p1'], snippets: ['s1'] }, renamedFrom: 'Old', mergeConfirmed: true,
  });
  voidTeamSyncAgreementForRestore();
  assert.deepEqual(readTeamSyncAgreement(), {
    groupPath: 'Freedom', agreed: false, privateIds: { hosts: ['p1'], snippets: ['s1'] }, renamedFrom: 'Old',
  });
  assert.deepEqual(readTeamSyncConfig(), { groupPath: 'Freedom', joinDisabled: false });
  // "Not selected" stays an opt-out; a void record stays void.
  setTeamSyncGroupPath(null);
  voidTeamSyncAgreementForRestore();
  assert.deepEqual(readTeamSyncConfig(), { groupPath: null, joinDisabled: true });
  assert.equal(readTeamSyncAgreement().groupPath, null);
});

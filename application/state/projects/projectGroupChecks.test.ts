/**
 * The group checks of 3.2 on a device with several projects (fork: Clowder
 * projects, docs/clowder/projects-design.md 3.2, 3.15, P4a, 10.2 A4; the
 * carry-over of A2d: a group that holds a project root): the round's check,
 * the guard of a group rename or move, the last line in the vault mutation
 * and the follow of a `p…` project's group.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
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

const groups = await import('./projectGroupChecks.ts');
const follow = await import('./projectGroupFollow.ts');
const guard = await import('./projectSpaceGuard.ts');

const P2 = 'pinfrastructure2';
const projects = [
  { id: 'team' as const, uid: 'team' as const, groupPath: 'Work/Freedom', members: {} },
  { id: P2 as `p${string}`, uid: P2 as `p${string}`, groupPath: 'Infra', members: {} },
];

const REGISTRY = JSON.stringify({
  v: 1,
  projects: [
    { id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 },
    { id: P2, uid: P2, type: 'bucket', name: 'Проект 2', fileName: `clowder-project-${P2}.json`, createdAt: 2 },
  ],
});

test('A4 (3.2): the round of a project checks its own group and the group of its file (after renamedFrom)', () => {
  assert.equal(groups.checkRoundProjectGroups(P2, null, 'Infra', null, projects), null);
  assert.equal(groups.checkRoundProjectGroups(P2, { teamGroupPath: 'Infra' } as never, 'Infra', null, projects), null);
  const renamedHere = groups.checkRoundProjectGroups(P2, { teamGroupPath: 'Work/Freedom' } as never, 'Infra', 'Work/Freedom', projects);
  assert.equal(renamedHere, null, 'a file still named after the group renamed here is this group');
  const conflict = groups.checkRoundProjectGroups(P2, { teamGroupPath: 'Work/Freedom/x' } as never, 'Infra', null, projects);
  assert.deepEqual(conflict && [conflict.reason, conflict.groupPath, conflict.otherProjectId, conflict.otherGroupPath], [
    'insideOtherProject', 'Work/Freedom/x', 'team', 'Work/Freedom',
  ]);
  const holds = groups.checkRoundProjectGroups(P2, { teamGroupPath: 'Work' } as never, null, null, projects);
  assert.equal(holds?.reason, 'containsOtherProject', 'joining from such a file (no group yet) too');
  assert.equal(groups.checkRoundProjectGroups('team', { teamGroupPath: 'Infra' } as never, 'Work/Freedom', null, projects)?.reason, 'sameGroup');
  assert.equal(groups.checkRoundProjectGroups('team', { teamGroupPath: 'Infra' } as never, 'Work/Freedom', null, [projects[0]]), null,
    'one project: nothing to check (1.0.0)');
});

test('A4 (3.2): checkGroupForProject — choosing, creating, joining', () => {
  assert.equal(groups.checkGroupForProject('Ops', { requireTopLevel: true }, projects), null);
  assert.equal(groups.checkGroupForProject('Ops/x', { requireTopLevel: true }, projects)?.reason, 'notTopLevel');
  assert.equal(groups.checkGroupForProject('Infra', {}, projects)?.reason, 'sameGroup');
  assert.equal(groups.checkGroupForProject('Infra', { projectId: P2 }, projects), null, 'its own group');
  assert.equal(groups.checkGroupForProject('Work', {}, projects)?.reason, 'containsOtherProject');
  assert.equal(groups.checkGroupForProject('Infra2', {}, projects), null, 'neighbours are fine');
});

test('A4 (3.2, 3.15; carry-over of A2d): a rename or move of a group holding a project root', () => {
  // Into another project: refused (row 26).
  assert.equal(guard.projectGroupMoveRefusal('Work', 'Infra/Work', projects)?.reason, 'insideOtherProject');
  // A rename onto another project's group: refused (row 23).
  assert.equal(guard.projectGroupMoveRefusal('Infra', 'Work/Freedom', projects)?.reason, 'sameGroup');
  // A new project's group under another group: refused (top level, № 10).
  assert.equal(guard.projectGroupMoveRefusal('Infra', 'Private/Infra', projects)?.reason, 'projectGroupMoved');
  // Freedom's group (or a group holding it) under a personal group: the project follows (P4a).
  assert.equal(guard.projectGroupMoveRefusal('Work', 'Private/Work', projects), null);
  assert.equal(guard.projectGroupMoveRefusal('Work/Freedom', 'Private/Freedom', projects), null);
  // A rename in place: fine.
  assert.equal(guard.projectGroupMoveRefusal('Infra', 'Infra-2', projects), null);
  assert.equal(guard.projectGroupMoveRefusal('Home', 'Infra/Home', projects), null, 'a personal group with no project root: the 3.15 window decides');
});

test('A4 (3.2, 10.3): the guard of a group path change refuses with the window, nothing changes', async () => {
  const asked: unknown[] = [];
  const env = {
    data: () => ({ hosts: [], keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [], snippetPackages: [], groupConfigs: [] }),
    projects: () => projects,
    projectName: (id: string) => (id === 'team' ? 'Freedom' : 'Проект 2'),
    ask: async (model: unknown) => {
      asked.push(model);
      return 'confirm' as const;
    },
    write: { keys: () => {}, identities: () => {}, proxyProfiles: () => {}, snippets: () => {} },
    addMembers: () => true,
    addCopies: () => true,
    readCopies: () => ({}),
    notifyPersonalCopy: () => {},
  };
  const result = await guard.guardGroupPathChange(env as never, { fromPath: 'Work', toPath: 'Infra/Work', hosts: [] });
  assert.equal(result, null);
  assert.deepEqual(asked, [{
    kind: 'groupRefused',
    reason: 'insideOtherProject',
    projectName: 'Freedom',
    groupPath: 'Work/Freedom',
    newGroupPath: 'Infra/Work/Freedom',
    otherProjectName: 'Проект 2',
    otherGroupPath: 'Infra',
  }]);
});

test('A4 (3.2 last line, P4a): the vault group mutation refuses a conflict and follows a `p…` project\'s rename', () => {
  store.clear();
  store.set('clowder_projects_v1', REGISTRY);
  store.set('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: 'Work/Freedom', joinDisabled: false }));
  store.set(`clowder_project_local_v1:${P2}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
  store.set(`clowder_project_local_v1:${P2}::team_sync_agreement_v1`, JSON.stringify({
    groupPath: 'Infra', agreed: true, privateIds: { hosts: ['x'], snippets: [] },
  }));
  const before = {
    hosts: [{ id: 'i1', group: 'Infra' }, { id: 'f1', group: 'Work/Freedom' }],
    groups: ['Infra', 'Work', 'Work/Freedom'],
    configs: [],
    snippets: [{ id: 's1', package: 'Infra' }, { id: 's2', package: 'Other' }],
  };
  // «Work» (it holds Freedom's group) moved into «Infra» (the AI agent, a bypass): refused with the text, nothing written.
  const into = {
    ...before,
    hosts: [{ id: 'i1', group: 'Infra' }, { id: 'f1', group: 'Infra/Work/Freedom' }],
    groups: ['Infra', 'Infra/Work', 'Infra/Work/Freedom'],
  };
  const refusing = follow.createProjectGroupsFollow<never>();
  const refused = refusing.observe(before as never, { ok: true, state: into } as never) as { ok: boolean; error?: string };
  assert.equal(refused.ok, false);
  assert.match(String(refused.error), /«Freedom».*«Infra\/Work\/Freedom».*«Проект 2»/);
  // «Infra» under «Private»: a new project's group stays at the top level.
  const under = { ...before, hosts: [{ id: 'i1', group: 'Private/Infra' }, { id: 'f1', group: 'Work/Freedom' }], groups: ['Private', 'Private/Infra', 'Work', 'Work/Freedom'] };
  const nested = follow.createProjectGroupsFollow<never>().observe(before as never, { ok: true, state: under } as never) as { ok: boolean; error?: string };
  assert.equal(nested.ok, false);
  assert.match(String(nested.error), /верхнем уровне/);
  // A refused mutation stays refused (the result of an earlier step is passed through).
  assert.deepEqual(follow.createProjectGroupsFollow<never>().observe(before as never, { ok: false, error: 'x' } as never), { ok: false, error: 'x' });
  // «Infra» → «Infra-2»: its packages move in the mutation; the config and the record follow after the commit.
  const renamed = { ...before, hosts: [{ id: 'i1', group: 'Infra-2' }, { id: 'f1', group: 'Work/Freedom' }], groups: ['Infra-2', 'Work', 'Work/Freedom'] };
  const following = follow.createProjectGroupsFollow<never>();
  const observed = following.observe(before as never, { ok: true, state: renamed } as never) as { ok: true; state: typeof before };
  assert.equal(observed.ok, true);
  assert.deepEqual(observed.state.snippets, [{ id: 's1', package: 'Infra-2' }, { id: 's2', package: 'Other' }]);
  let packages = ['Infra', 'Other'];
  following.afterCommit({ read: () => packages, write: (paths) => { packages = paths; } });
  assert.deepEqual(packages, ['Infra-2', 'Other']);
  assert.deepEqual(JSON.parse(store.get(`clowder_project_local_v1:${P2}::team_sync_config_v1`) as string), { groupPath: 'Infra-2', joinDisabled: false });
  assert.deepEqual(JSON.parse(store.get(`clowder_project_local_v1:${P2}::team_sync_agreement_v1`) as string), {
    groupPath: 'Infra-2', agreed: false, privateIds: { hosts: ['x'], snippets: [] }, renamedFrom: 'Infra', mergeConfirmed: true,
  }, 'P4a: renamedFrom, merge-confirmed, the private ids kept');
  assert.deepEqual(JSON.parse(store.get('netcatty_team_sync_config_v1') as string), { groupPath: 'Work/Freedom', joinDisabled: false }, 'Freedom untouched');
  // Before the record is agreed (a pending N5), renaming is how the user keeps the group out: the config stays (V2).
  store.set(`clowder_project_local_v1:${P2}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
  store.set(`clowder_project_local_v1:${P2}::team_sync_agreement_v1`, JSON.stringify({ groupPath: 'Infra', agreed: false, privateIds: { hosts: [], snippets: [] } }));
  const pending = follow.createProjectGroupsFollow<never>();
  pending.observe(before as never, { ok: true, state: renamed } as never);
  pending.afterCommit({ read: () => ['Infra'], write: () => {} });
  assert.deepEqual(JSON.parse(store.get(`clowder_project_local_v1:${P2}::team_sync_config_v1`) as string), { groupPath: 'Infra', joinDisabled: false });
});

test('1.2 Новая группа: the name is trimmed, not empty, top level, not an existing group', () => {
  const existing = ['Home', 'Home/sub', 'Infra', 'Work', 'Work/Freedom'];
  assert.deepEqual(groups.checkNewProjectGroupName('  Lab  ', existing), { ok: true, groupPath: 'Lab' });
  assert.deepEqual(groups.checkNewProjectGroupName('Новая группа', existing), { ok: true, groupPath: 'Новая группа' });
  for (const empty of ['', '   ', undefined, null, 5]) {
    assert.deepEqual(groups.checkNewProjectGroupName(empty, existing), { ok: false, reason: 'empty', groupPath: '' }, String(empty));
  }
  assert.deepEqual(groups.checkNewProjectGroupName('Lab/db', existing), { ok: false, reason: 'slash', groupPath: 'Lab/db' });
  assert.deepEqual(groups.checkNewProjectGroupName('/Lab', existing), { ok: false, reason: 'slash', groupPath: '/Lab' });
  assert.deepEqual(groups.checkNewProjectGroupName('Lab\\db', existing), { ok: false, reason: 'slash', groupPath: 'Lab\\db' }, 'the vault reads «\\» as «/»');
  assert.deepEqual(groups.checkNewProjectGroupName(' Home ', existing), { ok: false, reason: 'exists', groupPath: 'Home' });
  assert.deepEqual(groups.checkNewProjectGroupName('Work', existing), { ok: false, reason: 'exists', groupPath: 'Work' }, 'a group around a project group exists too');
  assert.deepEqual(groups.checkNewProjectGroupName('Infra', [' Infra ']), { ok: false, reason: 'exists', groupPath: 'Infra' }, 'the vault paths are compared normalized');
  assert.deepEqual(groups.checkNewProjectGroupName('home', existing), { ok: true, groupPath: 'home' }, 'group paths are case-sensitive, as in the vault');
  // A name that is no group here yet but another project's group (its group was removed here): 3.2 refuses it at «Создать».
  assert.equal(groups.checkNewProjectGroupName('Lab', []).ok, true);
  assert.equal(groups.checkGroupForProject('Infra', { requireTopLevel: true }, projects)?.reason, 'sameGroup');
});

test('1.2 Новая группа: a snippet package name is refused — the project would take its personal snippets (3.1)', () => {
  const vault = {
    snippetPackages: ['Deploy', ' Tools '],
    snippets: [{ id: 's1', package: 'Deploy' }, { id: 's2', package: 'Ops/Deploy' }, { id: 's3', package: '' }, { id: 's4' }],
  };
  assert.deepEqual(groups.listSnippetPackagePaths(vault), ['Deploy', 'Ops', 'Ops/Deploy', 'Tools'], 'every package path with its parents, normalized');
  const scripts = groups.listSnippetPackagePaths(vault);
  assert.deepEqual(groups.checkNewProjectGroupName('Deploy', [], scripts), { ok: false, reason: 'scripts', groupPath: 'Deploy' });
  assert.deepEqual(groups.checkNewProjectGroupName(' Ops ', [], scripts), { ok: false, reason: 'scripts', groupPath: 'Ops' }, 'the parent of a package too');
  assert.deepEqual(groups.checkNewProjectGroupName('Tools', [], scripts), { ok: false, reason: 'scripts', groupPath: 'Tools' });
  assert.deepEqual(groups.checkNewProjectGroupName('Deploy', ['Deploy'], scripts), { ok: false, reason: 'exists', groupPath: 'Deploy' }, 'a group of that name: «уже есть» first');
  assert.deepEqual(groups.checkNewProjectGroupName('Lab', [], scripts), { ok: true, groupPath: 'Lab' });
  assert.deepEqual(groups.checkNewProjectGroupName('Deploy', []), { ok: true, groupPath: 'Deploy' }, 'without the package paths nothing is refused for them');
  assert.deepEqual(groups.listSnippetPackagePaths({}), []);
});

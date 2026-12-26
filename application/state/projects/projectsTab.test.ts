/**
 * The «Проекты» tab's application side (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.2, 3.24, 7.4, 7.5, 10.2 A4): the list,
 * the group pickers, the cloud form, the generated master key and the texts
 * of every refusal (en and ru).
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

const list = await import('./useProjectsList.ts');
const groups = await import('./projectGroupChecks.ts');
const form = await import('./projectCloudForm.ts');
const view = await import('./projectLifecycleView.ts');
const { default: en } = await import('../../i18n/locales/en.ts');
const { default: ru } = await import('../../i18n/locales/ru.ts');

const P2 = 'pinfrastructure2';
const registry = (extra: Record<string, unknown> = {}) => ({
  v: 1 as const,
  projects: [
    { id: P2, uid: P2, type: 'bucket', name: 'Проект 2', fileName: `clowder-project-${P2}.json`, createdAt: 2 },
  ],
  ...extra,
});

test('A4 (7.4): the list — registry order; Freedom before M0 too, not after «Покинуть проект»', () => {
  store.clear();
  store.set('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: 'Freedom', joinDisabled: false }));
  const before = list.listProjectsForTab(registry() as never);
  assert.deepEqual(before.map((entry) => [entry.id, entry.name, entry.isFreedom, entry.inRegistry]), [
    ['team', 'Freedom', true, false],
    [P2, 'Проект 2', false, true],
  ]);
  assert.equal(before[0].fileName, 'netcatty-team-vault.json');
  assert.equal(before[1].type, 'bucket');
  const left = list.listProjectsForTab(registry({ left: ['team'] }) as never);
  assert.deepEqual(left.map((entry) => entry.id), [P2], 'left: not listed');
  const both = list.listProjectsForTab({
    v: 1,
    projects: [
      { id: P2, uid: P2, type: 'bucket', name: 'Проект 2', fileName: `clowder-project-${P2}.json`, createdAt: 2 },
      { id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 },
    ],
  } as never);
  assert.deepEqual(both.map((entry) => [entry.id, entry.inRegistry]), [[P2, true], ['team', true]], 'the registry order');
  assert.deepEqual(list.listProjectsForTab(null).map((entry) => entry.id), ['team'], 'no registry: Freedom alone (1.0.0)');
});

test('P1 #5 & #9: listProjectsForTab classifies github_repo cleanly and readProjectSpaces excludes personal GitHub sync', async () => {
  store.clear();
  const { readProjectSpaces, readProjectSpaceSnapshot } = await import('./projectSpaceState.ts');
  const { resolveSyncVault } = await import('../../../domain/syncVault.ts');

  const GH_PERS = 'pgithubpers22222';
  const GH_TEAM = 'pgithubteam33333';
  const ghRegistry = {
    v: 1 as const,
    projects: [
      {
        id: GH_PERS,
        uid: GH_PERS,
        type: 'github_repo' as const,
        kind: 'github_repo' as const,
        name: 'Personal Vault',
        createdAt: 1,
        owner: 'alice',
        repo: 'clowder-personal-vault',
        branch: 'main',
        githubLogin: 'alice',
        role: 'admin' as const,
        keyVersion: 1,
        projectId: 'personal',
        isPersonal: true,
      },
      {
        id: GH_TEAM,
        uid: GH_TEAM,
        type: 'github_repo' as const,
        kind: 'github_repo' as const,
        name: 'Ops Repo',
        createdAt: 2,
        owner: 'acme',
        repo: 'clowder-ops',
        branch: 'main',
        githubLogin: 'alice',
        role: 'admin' as const,
        keyVersion: 1,
        projectId: GH_TEAM,
        isPersonal: false,
      },
    ],
  };
  store.set('clowder_projects_v1', JSON.stringify(ghRegistry));
  store.set(`clowder_project_local_v1:${GH_TEAM}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Ops', joinDisabled: false }));

  // listProjectsForTab classifies github_repo properly (never type: 'bucket' with fileName: "undefined")
  const tabEntries = list.listProjectsForTab(ghRegistry);
  const persEntry = tabEntries.find((e) => e.id === GH_PERS);
  const teamEntry = tabEntries.find((e) => e.id === GH_TEAM);
  assert.deepEqual(persEntry, {
    id: GH_PERS,
    name: 'Personal Vault',
    fileName: '',
    type: 'github_repo',
    isPersonal: true,
    isFreedom: false,
    inRegistry: true,
  });
  assert.deepEqual(teamEntry, {
    id: GH_TEAM,
    name: 'Ops Repo',
    fileName: '',
    type: 'github_repo',
    isFreedom: false,
    inRegistry: true,
  });

  // Personal GitHub Sync is excluded from project spaces (zero-project parity!)
  const personalOnlyRegistry = { v: 1 as const, projects: [ghRegistry.projects[0]] };
  store.set('clowder_projects_v1', JSON.stringify(personalOnlyRegistry));
  const spacesPersonalOnly = readProjectSpaces(personalOnlyRegistry);
  assert.equal(spacesPersonalOnly.some((s) => s.id === GH_PERS), false);
  assert.equal(spacesPersonalOnly.some((s) => s.listInForce !== false), false, 'zero-project parity preserved');
  assert.equal(readProjectSpaceSnapshot(resolveSyncVault(GH_PERS, personalOnlyRegistry)), null);

  // Team GitHub Repo IS included in project spaces
  store.set('clowder_projects_v1', JSON.stringify(ghRegistry));
  const spacesBoth = readProjectSpaces(ghRegistry);
  assert.equal(spacesBoth.some((s) => s.id === GH_PERS), false);
  assert.equal(spacesBoth.some((s) => s.id === GH_TEAM), true);
  assert.ok(readProjectSpaceSnapshot(resolveSyncVault(GH_TEAM, ghRegistry)));
});

test('A4 (3.2, 7.4, 7.5, № 10): the group pickers leave out the other projects\' groups, their parents and subgroups', () => {
  const projects = [
    { id: 'team' as const, uid: 'team' as const, groupPath: 'Work/Freedom', members: {} },
    { id: P2 as `p${string}`, uid: P2 as `p${string}`, groupPath: 'Infra', members: {} },
  ];
  const paths = ['Home', 'Infra', 'Infra/db', 'Work', 'Work/Freedom', 'Work/Freedom/x', 'Work/Other'];
  assert.deepEqual(groups.listGroupsForProject(paths, 'team', 'Work/Freedom', projects), ['Home', 'Work', 'Work/Freedom', 'Work/Freedom/x', 'Work/Other'],
    'Freedom: neither «Infra» nor under it; its own group, around it and under it are its own business');
  assert.ok(!groups.listGroupsForProject(paths, 'team', 'Work/Freedom', projects).includes('Infra'), 'Freedom: never «Infra»');
  assert.ok(!groups.listGroupsForProject(paths, 'team', 'Work/Freedom', projects).includes('Infra/db'), 'nor under it');
  assert.deepEqual(groups.listGroupsForProject(paths, P2, 'Infra', projects), ['Home', 'Infra'], 'a `p…` project: top level, its own group, not «Work» (it holds Freedom)');
  assert.deepEqual(groups.listGroupsForNewProject(paths, projects), ['Home'], 'a new project: a free top-level group');
  assert.deepEqual(groups.listGroupsForProject(paths, 'team', null, [projects[0]]), paths, 'one project: every group (1.0.0)');
});

test('A4 (7.5): the cloud form — what is missing, the endpoint, the provider\'s fields only', () => {
  const draft = structuredClone(form.EMPTY_PROJECT_CLOUD_DRAFT);
  assert.deepEqual(form.readProjectCloudDraft(draft), { status: 'invalid', key: 'projects.cloud.form.s3Required' });
  draft.s3 = { ...draft.s3, endpoint: 's3.example.com', region: 'eu', bucket: 'b', accessKeyId: 'AK', secretAccessKey: 'SK', prefix: ' team/ ' };
  assert.deepEqual(form.readProjectCloudDraft(draft), {
    status: 'ok',
    cloud: { provider: 's3', config: { endpoint: 'https://s3.example.com', region: 'eu', bucket: 'b', accessKeyId: 'AK', secretAccessKey: 'SK', prefix: 'team/', forcePathStyle: false, allowInsecure: false } },
  });
  draft.provider = 'webdav';
  assert.equal((form.readProjectCloudDraft(draft) as { key?: string }).key, 'projects.cloud.form.webdavEndpoint');
  draft.webdav = { ...draft.webdav, endpoint: 'http://dav.local/x', username: 'u' };
  assert.equal((form.readProjectCloudDraft(draft) as { key?: string }).key, 'projects.cloud.form.webdavCredentials');
  draft.webdav = { ...draft.webdav, password: 'p' };
  assert.deepEqual(form.readProjectCloudDraft(draft), {
    status: 'ok', cloud: { provider: 'webdav', config: { endpoint: 'http://dav.local/x', authType: 'basic', username: 'u', password: 'p', allowInsecure: false } },
  });
  draft.webdav = { ...draft.webdav, authType: 'token' };
  assert.equal((form.readProjectCloudDraft(draft) as { key?: string }).key, 'projects.cloud.form.webdavToken');
  assert.equal(form.projectFileNameForId('team'), 'netcatty-team-vault.json');
  assert.equal(form.projectFileNameForId(P2), `clowder-project-${P2}.json`);
  assert.equal(form.projectFileNameForId('nope'), '');
});

test('A4 (7.5): «Сгенерировать» — 24 characters of a 32-letter alphabet in groups of 4, from the CSPRNG', () => {
  const key = form.generateProjectMasterKey((length) => Uint8Array.from({ length }, (_, index) => index * 7));
  assert.match(key, /^[a-km-np-z2-9]{4}(-[a-km-np-z2-9]{4}){5}$/);
  assert.equal(form.generateProjectMasterKey((length) => new Uint8Array(length)), 'aaaa-aaaa-aaaa-aaaa-aaaa-aaaa');
  const real = new Set(Array.from({ length: 20 }, () => form.generateProjectMasterKey()));
  assert.equal(real.size, 20, 'different every time');
  assert.ok([...real].every((value) => value.length === 29));
});

test('A4 (3.2, 3.17, 3.24, 7.5): every refusal has a text in en and ru with the same placeholders', () => {
  const messages = [
    view.describeProjectGroupRefusal({ reason: 'noGroup', groupPath: '' }),
    view.describeProjectGroupRefusal({ reason: 'notTopLevel', groupPath: 'A/B' }),
    ...(['sameGroup', 'insideOtherProject', 'containsOtherProject'] as const).map((reason) => view.describeProjectGroupRefusal({
      reason, groupPath: 'Infra', otherProjectId: P2, otherProjectName: 'Проект 2', otherGroupPath: 'Infra',
    })),
    view.describeProjectCloudRefusal({ status: 'probeFailed' }),
    ...(['s3OverlappingPrefix', 's3SameAccessKey', 'webdavSameLogin', 's3ProbeReadable'] as const).map((refusal) => view.describeProjectCloudRefusal({ status: 'refused', refusals: [refusal] })),
    view.describeProjectCloudRefusal({ status: 'refused', refusals: ['sameCloudAsProject'], sameAs: 'Freedom' }),
    ...view.describeProjectCloudWarnings(['s3SameBucket', 's3SameBucketAsProject', 's3SameBucket']),
    ...(['invalidName', 'invalidMasterKey', 'registryUnreadable', 'invalidId', 'invalidFileName', 'noProjectFile', 'wrongMasterKey', 'projectFileNewerFormat', 'projectFileOtherProject'] as const)
      .map((reason) => view.describeProjectLifecycleRefusal({ reason })),
    view.describeProjectLifecycleRefusal({ reason: 'fileNotReadable', message: 'x' }),
    view.describeProjectLifecycleRefusal({ reason: 'storageFailed' }),
    ...(['registryUnreadable', 'storageFailed', 'invalidId'] as const).map((reason) => view.describeLeaveProjectRefusal({ status: 'refused', reason })),
    // 1.2 «Новая группа…»: the name taken (or unusable) when checked again in createProject.
    ...(['empty', 'slash', 'exists', 'scripts'] as const).map((reason) => view.describeProjectLifecycleRefusal({ reason: 'newGroup', check: { ok: false, reason, groupPath: 'Lab' } })),
  ];
  assert.equal(messages.length, 31);
  const placeholders = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
  for (const message of messages) {
    assert.equal(typeof en[message.key], 'string', `en has ${message.key}`);
    assert.equal(typeof ru[message.key], 'string', `ru has ${message.key}`);
    assert.deepEqual(placeholders(ru[message.key]), placeholders(en[message.key]), message.key);
    for (const name of placeholders(en[message.key])) assert.ok(message.values && name in message.values, `${message.key} gets {${name}}`);
  }
  assert.deepEqual(view.describeProjectCloudRefusal({ status: 'refused', refusals: ['sameCloudAsProject'], sameAs: 'Freedom' }), {
    key: 'projects.cloud.sameCloudAsProject', values: { project: 'Freedom' },
  });
  assert.equal(ru['projects.cloud.sameCloudAsProject'], 'Это облако уже подключено как «{project}».');
  assert.equal(ru['projects.cloud.probeFailed'], 'Не удалось проверить ключ, повторите.');
  assert.deepEqual(view.describeProjectLifecycleRefusal({ reason: 'newGroup', check: { ok: false, reason: 'exists', groupPath: 'Lab' } }), {
    key: 'projects.create.newGroup.exists', values: { group: 'Lab' },
  }, 'the text of the name field');
  assert.equal(view.describeProjectCloudRefusal({ status: 'refused', refusals: ['sameCloudAsProject', 's3ProbeReadable'] }).key, 'projects.cloud.s3ProbeReadable',
    'the personal file reachable is said first');
  assert.match(ru['projects.leave.confirmMessage'], /На других ваших устройствах проект останется\. Чтобы убрать его везде, покиньте его на каждом\./, '3.17');
  assert.equal(ru['teamSync.split.action'], 'Отделить копию для «{project}»');
  assert.equal(ru['teamSync.section.projects'], 'Проекты');
});

test('A4 (3.2, 3.17): the join refusal names the group as taken and asks to rename it; leaving while a round runs has its text', () => {
  const refusal = { reason: 'sameGroup', groupPath: 'Infra', otherProjectId: P2, otherProjectName: 'P3', otherGroupPath: 'Infra' } as const;
  const joining = view.describeProjectLifecycleRefusal({ reason: 'group', group: refusal, joining: true });
  assert.deepEqual(joining, { key: 'projects.join.groupRefused.sameGroup', values: { group: 'Infra', other: 'P3', otherGroup: 'Infra' } });
  const formatMessage = (locale: Record<string, string>, message: { key: string; values?: Record<string, string> }) =>
    locale[message.key].replace(/\{(\w+)\}/g, (_, name: string) => message.values?.[name] ?? `{${name}}`);
  assert.equal(
    formatMessage(ru, joining as { key: string; values?: Record<string, string> }),
    'Группа «Infra» уже занята проектом «P3» на этом устройстве. Чтобы подключиться, участникам одного из проектов нужно переименовать группу.',
    'the text of 3.2',
  );
  // «Создать проект» keeps its own text (the group is chosen there).
  assert.equal(view.describeProjectLifecycleRefusal({ reason: 'group', group: refusal }).key, 'projects.group.sameGroup');
  const messages = [
    ...(['sameGroup', 'insideOtherProject', 'containsOtherProject'] as const).map((reason) => view.describeJoinGroupRefusal({
      reason, groupPath: 'Infra', otherProjectId: P2, otherProjectName: 'P3', otherGroupPath: 'Infra',
    })),
    view.describeJoinGroupRefusal({ reason: 'noGroup', groupPath: '' }),
    view.describeLeaveProjectRefusal({ status: 'refused', reason: 'busy' }),
  ];
  const placeholders = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
  for (const message of messages) {
    assert.equal(typeof en[message.key], 'string', `en has ${message.key}`);
    assert.equal(typeof ru[message.key], 'string', `ru has ${message.key}`);
    assert.deepEqual(placeholders(ru[message.key]), placeholders(en[message.key]), message.key);
    for (const name of placeholders(en[message.key])) assert.ok(message.values && name in message.values, `${message.key} gets {${name}}`);
  }
  for (const message of messages.slice(0, 3)) assert.match(ru[message.key], /Чтобы подключиться, участникам одного из проектов нужно переименовать группу\.$/);
});

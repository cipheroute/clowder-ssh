/**
 * Create, join and leave a project (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.2, 3.17, 3.24, 7.5, 10.2 A4): MP-4,
 * MP-7, MP-8, MP-11.
 *
 * The lifecycle (projectLifecycle.ts) runs on a fake environment: an
 * in-memory localStorage (with the real registry functions), the clouds this
 * device knows, the probe of the main process, the project file of a cloud
 * not connected yet, the managers and the master key files (spies). The
 * group checks are the real ones (`checkGroupForProject`) over the projects
 * of the fake device.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import type { ProjectSpace } from '../../../domain/projectSpaces.ts';
import type { ProviderConnection, S3Config, SyncedFile, SyncPayload, WebDAVConfig } from '../../../domain/sync.ts';
import type {
  KnownCloud,
  PersonalBucketProbeResult,
  ProjectCloudInput,
  ProjectLifecycleEnvironment,
} from './projectLifecycle.ts';

// The modules read localStorage when they are used: a shim first.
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

const lifecycle = await import('./projectLifecycle.ts');
const groups = await import('./projectGroupChecks.ts');
const clowder = await import('../../../domain/clowderProjects.ts');
const startup = await import('./clowderProjectsStartup.ts');

const FREEDOM_GROUP = 'Freedom';
const P3 = 'pinfrastructure3' as const;

const s3 = (extra: Partial<S3Config> = {}): S3Config => ({
  endpoint: 'https://s3.eu-central-003.backblazeb2.com',
  region: 'eu-central-003',
  bucket: 'team-bucket',
  accessKeyId: 'project-key',
  secretAccessKey: 'project-secret',
  ...extra,
});
const webdav = (extra: Partial<WebDAVConfig> = {}): WebDAVConfig => ({
  endpoint: 'https://dav.example.com:8443/remote.php/dav',
  authType: 'basic',
  username: 'team',
  password: 'team-pass',
  ...extra,
});

/** The personal S3 cloud of the owner: bucket «owner-bucket», prefix «vault». */
const PERSONAL_S3: KnownCloud = {
  target: {
    provider: 's3',
    endpoint: 'https://s3.eu-central-003.backblazeb2.com',
    bucket: 'owner-bucket',
    prefix: 'vault',
    accessKeyId: 'owner-key',
    fileName: 'netcatty-vault.json',
  },
  s3: { endpoint: 'https://s3.eu-central-003.backblazeb2.com', region: 'eu-central-003', bucket: 'owner-bucket', prefix: 'vault' },
};
const PERSONAL_WEBDAV: KnownCloud = {
  target: { provider: 'webdav', endpoint: 'https://dav.example.com:8443/personal', username: 'owner', fileName: 'netcatty-vault.json' },
};

interface FakeOptions {
  personal?: KnownCloud[];
  others?: KnownCloud[];
  probe?: (input: unknown) => Promise<PersonalBucketProbeResult>;
  projects?: ProjectSpace[];
  file?: SyncedFile | null;
  payload?: SyncPayload | Error;
}

/** A device: its storage (the shim), its clouds, its projects, spies on the managers and the master key files. */
function fakeDevice(options: FakeOptions = {}) {
  const calls: string[] = [];
  const probes: unknown[] = [];
  const projects = options.projects ?? [{ id: 'team', uid: 'team', groupPath: FREEDOM_GROUP, members: {} } as ProjectSpace];
  let random = 0;
  const env: ProjectLifecycleEnvironment = {
    storage: globalThis.localStorage,
    registry: {
      readString: (key) => globalThis.localStorage.getItem(key),
      writeString: (key, value) => {
        globalThis.localStorage.setItem(key, value);
        return true;
      },
    },
    personalClouds: () => options.personal ?? [PERSONAL_S3],
    projectClouds: () => options.others ?? [],
    checkGroup: (groupPath, opts) => groups.checkGroupForProject(groupPath, opts, projects),
    probe: async (input) => {
      probes.push(input);
      return options.probe ? options.probe(input) : { status: 'denied' };
    },
    fetchProjectFile: async (cloud: ProjectCloudInput, fileName: string) => {
      calls.push(`fetch:${cloud.provider}:${fileName}`);
      return options.file === undefined ? ({ meta: { version: 1 }, payload: 'cipher' } as unknown as SyncedFile) : options.file;
    },
    decryptProjectFile: async (_file, masterKey) => {
      calls.push(`decrypt:${masterKey}`);
      if (options.payload instanceof Error) throw options.payload;
      return options.payload ?? ({ hosts: [], keys: [], snippets: [], customGroups: [], syncedAt: 1, teamGroupPath: 'Infra' } as unknown as SyncPayload);
    },
    manager: (projectId) => ({
      setupMasterKey: async (password) => {
        calls.push(`setupMasterKey:${projectId}:${password}`);
        globalThis.localStorage.setItem(projectId === 'team' ? 'netcatty_team_v1::netcatty_master_key_config_v1' : `clowder_project_v1:${projectId}::netcatty_master_key_config_v1`, '{"v":1}');
      },
      connectConfigProvider: async (provider) => {
        calls.push(`connect:${projectId}:${provider}`);
        globalThis.localStorage.setItem(projectId === 'team' ? 'netcatty_team_v1::netcatty_provider_s3_v1' : `clowder_project_v1:${projectId}::netcatty_provider_${provider}_v1`, '{"status":"connected"}');
      },
    }),
    resetManager: (projectId) => {
      calls.push(`reset:${projectId}`);
    },
    writeConfig: (projectId, groupPath) => {
      calls.push(`config:${projectId}:${groupPath}`);
      const key = projectId === 'team' ? 'netcatty_team_sync_config_v1' : `clowder_project_local_v1:${projectId}::team_sync_config_v1`;
      globalThis.localStorage.setItem(key, JSON.stringify({ groupPath, joinDisabled: false }));
    },
    resetFreedomAfterLeave: () => {
      globalThis.localStorage.setItem('netcatty_team_sync_agreement_v1', JSON.stringify({ groupPath: null, agreed: false, privateIds: { hosts: [], snippets: [] } }));
      globalThis.localStorage.setItem('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: null, joinDisabled: true }));
    },
    setSessionPassword: async (projectId, password) => {
      calls.push(`setSessionPassword:${projectId}:${password}`);
    },
    clearSessionPassword: async (projectId) => {
      calls.push(`clearSessionPassword:${projectId}`);
    },
    now: () => 1_000,
    randomBytes: (length) => {
      random += 1;
      return new Uint8Array(length).map((_, index) => (index * 7 + random) % 256);
    },
  };
  return { env, calls, probes };
}

const snapshot = () => new Map(store);
const resetStore = (entries: Record<string, string> = {}) => {
  store.clear();
  for (const [key, value] of Object.entries(entries)) store.set(key, value);
};
const REGISTRY_WITH_FREEDOM = JSON.stringify({
  v: 1,
  projects: [{ id: 'team', uid: 'team', type: 'bucket', name: FREEDOM_GROUP, fileName: 'netcatty-team-vault.json', createdAt: 1 }],
});

// ---------------------------------------------------------------------------
// MP-8: 3.24 with the probe
// ---------------------------------------------------------------------------

test('MP-8 isolation: an overlapping prefix → refused; the same accessKeyId → refused; WebDAV with the same host and login → refused', async () => {
  const fileName = 'clowder-project-paaaaaaaaaaaaaaa.json';
  const overlap = await lifecycle.checkProjectCloud({
    cloud: { provider: 's3', config: s3({ bucket: 'owner-bucket', prefix: 'vault/team' }) }, fileName, personal: [PERSONAL_S3], others: [],
  });
  assert.deepEqual(overlap, { status: 'refused', refusals: ['s3OverlappingPrefix'] });
  const emptyPrefix = await lifecycle.checkProjectCloud({
    cloud: { provider: 's3', config: s3({ bucket: 'owner-bucket', prefix: '' }) }, fileName, personal: [PERSONAL_S3], others: [],
  });
  assert.equal(emptyPrefix.status, 'refused', 'an empty prefix overlaps everything');
  const sameKey = await lifecycle.checkProjectCloud({
    cloud: { provider: 's3', config: s3({ accessKeyId: 'owner-key' }) }, fileName, personal: [PERSONAL_S3], others: [],
  });
  assert.deepEqual(sameKey, { status: 'refused', refusals: ['s3SameAccessKey'] }, 'the same key, any bucket');
  const dav = await lifecycle.checkProjectCloud({
    cloud: { provider: 'webdav', config: webdav({ endpoint: 'https://DAV.example.com:8443/other', username: 'owner' }) },
    fileName, personal: [PERSONAL_WEBDAV], others: [],
  });
  assert.deepEqual(dav, { status: 'refused', refusals: ['webdavSameLogin'] });
  const davOther = await lifecycle.checkProjectCloud({
    cloud: { provider: 'webdav', config: webdav({ username: 'team' }) }, fileName, personal: [PERSONAL_WEBDAV], others: [],
  });
  assert.deepEqual(davOther, { status: 'ok', warnings: [] }, 'another login: fine');
  const sameBucket = await lifecycle.checkProjectCloud({
    cloud: { provider: 's3', config: s3({ bucket: 'owner-bucket', prefix: 'team' }) }, fileName, personal: [PERSONAL_S3], others: [],
    probe: async () => ({ status: 'denied' }),
  });
  assert.deepEqual(sameBucket, { status: 'ok', warnings: ['s3SameBucket'] }, 'the same bucket, another prefix: a warning');
});

test('MP-8 isolation: probe 200 → refused; probe 403 → allowed; a network error → «повторите», nothing created', async () => {
  const cloud: ProjectCloudInput = { provider: 's3', config: s3() };
  const readable = await lifecycle.checkProjectCloud({
    cloud, fileName: 'f.json', personal: [PERSONAL_S3], others: [], probe: async () => ({ status: 'readable' }),
  });
  assert.deepEqual(readable, { status: 'refused', refusals: ['s3ProbeReadable'] });
  const probes: unknown[] = [];
  const denied = await lifecycle.checkProjectCloud({
    cloud, fileName: 'f.json', personal: [PERSONAL_S3], others: [], probe: async (input) => {
      probes.push(input);
      return { status: 'denied' };
    },
  });
  assert.deepEqual(denied, { status: 'ok', warnings: [] });
  assert.deepEqual(probes, [{
    project: s3(),
    personal: PERSONAL_S3.s3,
    fileName: 'netcatty-vault.json',
  }], 'the project\'s credentials list the personal bucket at the personal file');
  const failed = await lifecycle.checkProjectCloud({
    cloud, fileName: 'f.json', personal: [PERSONAL_S3], others: [], probe: async () => ({ status: 'error', message: 'ENOTFOUND' }),
  });
  assert.deepEqual(failed, { status: 'probeFailed', message: 'ENOTFOUND' });
  const thrown = await lifecycle.checkProjectCloud({
    cloud, fileName: 'f.json', personal: [PERSONAL_S3], others: [], probe: async () => { throw new Error('IPC down'); },
  });
  assert.equal(thrown.status, 'probeFailed');
  // Personal WebDAV: no S3 probe to run; a personal sync that is not S3 is not probed.
  assert.deepEqual(await lifecycle.checkProjectCloud({ cloud, fileName: 'f.json', personal: [PERSONAL_WEBDAV], others: [] }), { status: 'ok', warnings: [] });

  // «Создать проект» with a failing probe: nothing is stored.
  resetStore({ clowder_projects_v1: REGISTRY_WITH_FREEDOM });
  const before = snapshot();
  const device = fakeDevice({ probe: async () => ({ status: 'error', message: 'ETIMEDOUT' }) });
  const created = await lifecycle.createProject(device.env, { name: 'Проект 2', groupPath: 'Infra', cloud, masterKey: 'master-key-123', memberName: 'Owner' });
  assert.deepEqual(created, { status: 'refused', refusal: { reason: 'cloud', check: { status: 'probeFailed', message: 'ETIMEDOUT' } } });
  assert.deepEqual(snapshot(), before, 'nothing stored');
  assert.deepEqual(device.calls, [], 'no manager, no master key file');
  // Probe 200 at creation: refused the same way.
  const open = fakeDevice({ probe: async () => ({ status: 'readable' }) });
  const refusedOpen = await lifecycle.createProject(open.env, { name: 'Проект 2', groupPath: 'Infra', cloud, masterKey: 'master-key-123' });
  assert.equal(refusedOpen.status, 'refused');
  assert.deepEqual(snapshot(), before);
  // Probe 403: created — the registry entry, the manager's key and cloud, the group, the name.
  const ok = fakeDevice({ probe: async () => ({ status: 'denied' }) });
  const result = await lifecycle.createProject(ok.env, { name: 'Проект 2', groupPath: 'Infra', cloud, masterKey: 'master-key-123', memberName: 'Owner' });
  assert.equal(result.status, 'ok');
  const id = (result as { projectId: string }).projectId;
  assert.match(id, /^p[a-z2-7]{15}$/);
  const registry = JSON.parse(store.get('clowder_projects_v1') as string);
  assert.deepEqual(registry.projects[1], { id, uid: id, type: 'bucket', name: 'Проект 2', fileName: `clowder-project-${id}.json`, createdAt: 1000 });
  assert.deepEqual(ok.calls, [
    `setupMasterKey:${id}:master-key-123`,
    `setSessionPassword:${id}:master-key-123`,
    `connect:${id}:s3`,
    `config:${id}:Infra`,
  ]);
  assert.equal(store.get(`clowder_project_local_v1:${id}::member_name_v1`), '"Owner"');
});

test('MP-8 (3.24): a personal S3 whose last sync failed, still connecting or offline with its config is checked and probed; an explicit disconnect is not', async () => {
  const config = {
    endpoint: 'https://s3.eu-central-003.backblazeb2.com',
    region: 'eu-central-003',
    bucket: 'owner-bucket',
    prefix: 'vault',
    accessKeyId: 'owner-key',
    secretAccessKey: 'owner-secret',
  };
  const fileName = 'clowder-project-paaaaaaaaaaaaaaa.json';
  for (const status of ['error', 'connecting', 'disconnected'] as const) {
    const connection = { provider: 's3', status, config, ...(status === 'error' ? { error: 'Sync blocked: would delete too much' } : {}) } as ProviderConnection;
    const personal = lifecycle.knownCloudOf(connection, 'netcatty-vault.json');
    assert.ok(personal, `${status} with its config: still the personal cloud`);
    assert.deepEqual(personal.target, PERSONAL_S3.target);
    const same = await lifecycle.checkProjectCloud({
      cloud: { provider: 's3', config: { ...config } }, fileName, personal: [personal], others: [],
    });
    assert.deepEqual(same, { status: 'refused', refusals: ['s3OverlappingPrefix', 's3SameAccessKey'] }, `${status}: the personal bucket and key refused`);
    const probes: unknown[] = [];
    const readable = await lifecycle.checkProjectCloud({
      cloud: { provider: 's3', config: s3({ accessKeyId: 'master-app-key' }) }, fileName, personal: [personal], others: [],
      probe: async (input) => {
        probes.push(input);
        return { status: 'readable' };
      },
    });
    assert.deepEqual(readable, { status: 'refused', refusals: ['s3ProbeReadable'] }, `${status}: another key that reads the personal bucket`);
    assert.equal(probes.length, 1);
    // A project cloud in the same state still counts as that project's.
    const other = lifecycle.knownCloudOf({ provider: 's3', status, config: s3() } as ProviderConnection, fileName);
    assert.ok(other);
    const again = await lifecycle.checkProjectCloud({
      cloud: { provider: 's3', config: s3() }, fileName, personal: [], others: [{ ...other, projectId: P3, projectName: 'Infra' }],
    });
    assert.deepEqual(again, { status: 'refused', refusals: ['sameCloudAsProject'], sameAs: 'Infra' });
  }
  // `disconnectProvider` drops the config: no personal cloud any more.
  assert.equal(lifecycle.knownCloudOf({ provider: 's3', status: 'disconnected' } as ProviderConnection, 'netcatty-vault.json'), null);
  assert.equal(lifecycle.knownCloudOf(null, 'netcatty-vault.json'), null);
});

test('MP-8 (3.2, № 10): «Создать проект» refuses a nested group and the group of another project (nothing stored)', async () => {
  resetStore({ clowder_projects_v1: REGISTRY_WITH_FREEDOM });
  const before = snapshot();
  const device = fakeDevice();
  for (const [groupPath, reason] of [['Infra/sub', 'notTopLevel'], [FREEDOM_GROUP, 'sameGroup'], ['', 'noGroup']] as const) {
    const result = await lifecycle.createProject(device.env, { name: 'P', groupPath, cloud: { provider: 's3', config: s3() }, masterKey: 'master-key-123' });
    assert.equal(result.status === 'refused' && result.refusal.reason === 'group' && result.refusal.group.reason, reason, groupPath);
  }
  const short = await lifecycle.createProject(device.env, { name: 'P', groupPath: 'Infra', cloud: { provider: 's3', config: s3() }, masterKey: 'short' });
  assert.deepEqual(short, { status: 'refused', refusal: { reason: 'invalidMasterKey' } });
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(device.calls, []);
});

test('1.2 «Новая группа…»: the new group\'s name is checked at «Создать» and again after the cloud check (nothing stored)', async () => {
  resetStore({ clowder_projects_v1: REGISTRY_WITH_FREEDOM });
  const before = snapshot();
  const cloud = { provider: 's3', config: s3() } as const;
  /** The vault of the window as it is when asked (another window or a personal pull may change it). */
  let vault = { groups: ['Lab'], scripts: [] as string[] };
  const checkNewGroup = () => groups.checkNewProjectGroupName('Lab', vault.groups, vault.scripts);
  const input = { name: 'P', groupPath: 'Lab', cloud, masterKey: 'master-key-123', checkNewGroup };

  // Taken already at «Создать»: refused before the cloud is checked.
  const early = fakeDevice();
  assert.deepEqual(await lifecycle.createProject(early.env, input), {
    status: 'refused', refusal: { reason: 'newGroup', check: { ok: false, reason: 'exists', groupPath: 'Lab' } },
  });
  assert.equal(early.probes.length, 0, 'before the probe');

  // Free at «Создать»; a group, then a snippet package of that name comes while the probe waits: refused after it.
  for (const [arrived, reason] of [[{ groups: ['Lab'], scripts: [] }, 'exists'], [{ groups: [], scripts: ['Lab'] }, 'scripts']] as const) {
    vault = { groups: [], scripts: [] };
    const late = fakeDevice({
      probe: async () => {
        vault = { groups: [...arrived.groups], scripts: [...arrived.scripts] };
        return { status: 'denied' };
      },
    });
    assert.deepEqual(await lifecycle.createProject(late.env, input), {
      status: 'refused', refusal: { reason: 'newGroup', check: { ok: false, reason, groupPath: 'Lab' } },
    }, reason);
    assert.equal(late.probes.length, 1, `${reason}: after the probe`);
    assert.deepEqual(late.calls, [], `${reason}: no manager, no master key file, no config`);
    assert.deepEqual(snapshot(), before, `${reason}: nothing stored`);
  }

  // Still free: created on it.
  vault = { groups: [], scripts: [] };
  const ok = fakeDevice();
  const created = await lifecycle.createProject(ok.env, input);
  assert.equal(created.status, 'ok');
  assert.ok(ok.calls.includes(`config:${(created as { projectId: string }).projectId}:Lab`));
});

// ---------------------------------------------------------------------------
// MP-4 and MP-11: joining
// ---------------------------------------------------------------------------

test('MP-4 joining a project whose file is for «Infra» while «Infra» is another project\'s here → refused, nothing written', async () => {
  resetStore({
    clowder_projects_v1: JSON.stringify({
      v: 1,
      projects: [
        { id: 'team', uid: 'team', type: 'bucket', name: FREEDOM_GROUP, fileName: 'netcatty-team-vault.json', createdAt: 1 },
        { id: P3, uid: P3, type: 'bucket', name: 'P3', fileName: `clowder-project-${P3}.json`, createdAt: 2 },
      ],
    }),
    [`clowder_project_local_v1:${P3}::team_sync_config_v1`]: JSON.stringify({ groupPath: 'Infra', joinDisabled: false }),
    'netcatty_vault_hosts_v1': '[]',
  });
  const before = snapshot();
  const writes: string[] = [];
  const realSet = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = (key: string, value: string) => {
    writes.push(key);
    realSet(key, value);
  };
  try {
    const device = fakeDevice({
      projects: [
        { id: 'team', uid: 'team', groupPath: FREEDOM_GROUP, members: {} },
        { id: P3, uid: P3, groupPath: 'Infra', members: {} },
      ] as ProjectSpace[],
      payload: { hosts: [], keys: [], snippets: [], customGroups: [], syncedAt: 1, teamGroupPath: 'Infra' } as unknown as SyncPayload,
    });
    const uid = 'pjoinjoinjoinjoi';
    const result = await lifecycle.joinProject(device.env, {
      uid, fileName: `clowder-project-${uid}.json`, cloud: { provider: 's3', config: s3() }, masterKey: 'master-key-123', memberName: 'Owner',
    });
    assert.equal(result.status, 'refused');
    const refusal = (result as { refusal: { reason: string; group?: { reason: string; otherProjectName: string; groupPath: string } } }).refusal;
    assert.equal(refusal.reason, 'group');
    assert.equal((refusal as { joining?: boolean }).joining, true, 'the refusal of a join (its text: the members rename the group)');
    assert.equal(refusal.group?.reason, 'sameGroup');
    assert.equal(refusal.group?.groupPath, 'Infra');
    assert.deepEqual(writes, [], 'not one localStorage write');
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(device.calls, [`fetch:s3:clowder-project-${uid}.json`, 'decrypt:master-key-123'], 'no manager, no master key file (safeStorage)');
  } finally {
    globalThis.localStorage.setItem = realSet;
  }
});

test('MP-11 the same cloud twice → «Это облако уже подключено как «X»»; an invalid id or file name is refused before anything', async () => {
  resetStore({ clowder_projects_v1: REGISTRY_WITH_FREEDOM });
  const before = snapshot();
  const freedomCloud: KnownCloud = {
    target: { provider: 's3', endpoint: 'https://s3.eu-central-003.backblazeb2.com', bucket: 'team-bucket', prefix: '', accessKeyId: 'project-key', fileName: 'netcatty-team-vault.json' },
    projectId: 'team',
    projectName: FREEDOM_GROUP,
  };
  const device = fakeDevice({ others: [freedomCloud] });
  // Freedom's own cloud and file joined again (another team's uid `team` in the same bucket would be the same file).
  const twice = await lifecycle.joinProject(device.env, {
    uid: 'team', fileName: 'netcatty-team-vault.json', cloud: { provider: 's3', config: s3({ prefix: '/' }) }, masterKey: 'master-key-123',
  });
  assert.deepEqual(twice, {
    status: 'refused',
    refusal: { reason: 'cloud', check: { status: 'refused', refusals: ['sameCloudAsProject'], sameAs: FREEDOM_GROUP } },
  });
  for (const [uid, fileName, reason] of [
    ['Team', 'netcatty-team-vault.json', 'invalidId'],
    ['../x', 'x.json', 'invalidId'],
    ['pjoinjoinjoinjoi', 'clowder-project-pother.json', 'invalidFileName'],
    ['team', 'clowder-project-team.json', 'invalidFileName'],
  ] as const) {
    const result = await lifecycle.joinProject(device.env, { uid, fileName, cloud: { provider: 's3', config: s3({ bucket: 'b2' }) }, masterKey: 'k' });
    assert.equal(result.status === 'refused' && result.refusal.reason, reason, `${uid} / ${fileName}`);
  }
  assert.deepEqual(snapshot(), before, 'nothing stored');
  assert.deepEqual(device.calls, [], 'the cloud was not even read');
  // Another bucket of the same project id: a project file there is a separate cloud (joined, a warning only for a shared bucket).
  const elsewhere = await lifecycle.joinProject(device.env, {
    uid: 'pjoinjoinjoinjoi', fileName: 'clowder-project-pjoinjoinjoinjoi.json', cloud: { provider: 's3', config: s3({ bucket: 'team-bucket', prefix: 'p2' }) }, masterKey: 'master-key-123',
  });
  assert.equal(elsewhere.status, 'ok');
  assert.deepEqual((elsewhere as { warnings: string[] }).warnings, ['s3SameBucketAsProject']);
});

test('MP-11 (4.1): a wrong master key or no project file → refused, nothing stored; another team\'s `team` next to Freedom gets a new local id', async () => {
  resetStore({ clowder_projects_v1: REGISTRY_WITH_FREEDOM, netcatty_team_sync_config_v1: JSON.stringify({ groupPath: FREEDOM_GROUP, joinDisabled: false }) });
  const before = snapshot();
  const wrongKey = fakeDevice({ payload: new Error('OperationError') });
  const cloud: ProjectCloudInput = { provider: 's3', config: s3({ bucket: 'other-team' }) };
  assert.deepEqual(await lifecycle.joinProject(wrongKey.env, { uid: 'team', fileName: 'netcatty-team-vault.json', cloud, masterKey: 'nope' }),
    { status: 'refused', refusal: { reason: 'wrongMasterKey' } });
  const noFile = fakeDevice({ file: null });
  assert.deepEqual(await lifecycle.joinProject(noFile.env, { uid: 'team', fileName: 'netcatty-team-vault.json', cloud, masterKey: 'k' }),
    { status: 'refused', refusal: { reason: 'noProjectFile' } });
  const otherProject = fakeDevice({ payload: { hosts: [], snippets: [], customGroups: [], syncedAt: 1, clowderMeta: { format: 2, projectId: 'pzzzzzzzzzzzzzzz' } } as unknown as SyncPayload });
  assert.deepEqual(await lifecycle.joinProject(otherProject.env, { uid: 'team', fileName: 'netcatty-team-vault.json', cloud, masterKey: 'k' }),
    { status: 'refused', refusal: { reason: 'projectFileOtherProject' } });
  assert.deepEqual(snapshot(), before);
  // Another team (uid `team`, its own bucket, group «Ops»): a new local `p…` id, the team file name, the group from the file later.
  const other = fakeDevice({ payload: { hosts: [], snippets: [], customGroups: [], syncedAt: 1, teamGroupPath: 'Ops' } as unknown as SyncPayload });
  const joined = await lifecycle.joinProject(other.env, { uid: 'team', fileName: 'netcatty-team-vault.json', cloud, masterKey: 'their-key-123', name: 'Ops team' });
  assert.equal(joined.status, 'ok');
  const id = (joined as { projectId: string }).projectId;
  assert.match(id, /^p[a-z2-7]{15}$/, 'Freedom keeps `team`');
  const entry = JSON.parse(store.get('clowder_projects_v1') as string).projects[1];
  assert.deepEqual([entry.id, entry.uid, entry.fileName, entry.name], [id, 'team', 'netcatty-team-vault.json', 'Ops team']);
  assert.ok(other.calls.includes(`config:${id}:null`), 'no group yet: the first round takes «Ops» from the file');
});

// ---------------------------------------------------------------------------
// MP-8 / MP-11: a registry write while «Создать проект» / «Войти вручную» wait on the network
// ---------------------------------------------------------------------------

const registryPort = {
  readString: (key: string) => globalThis.localStorage.getItem(key),
  writeString: (key: string, value: string) => {
    globalThis.localStorage.setItem(key, value);
    return true;
  },
};
const registryIds = () => (JSON.parse(store.get('clowder_projects_v1') ?? '{"projects":[]}').projects as Array<{ id: string }>).map((entry) => entry.id);
/** The main window's M0 right after Freedom's group was picked there: it adds the `team` entry. */
const m0InMainWindow = () => {
  store.set('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: FREEDOM_GROUP, joinDisabled: false }));
  return startup.runClowderProjectsM0(registryPort, 5);
};
const JOINED = 'pjoinedproject22';

test('MP-8/MP-11 (6.1): a registry write made while the checks wait on the network is kept — M0 during the probe, the download, a failed setup', async () => {
  const outcomes: string[] = [];
  // «Создать проект»: M0 adds Freedom during the 3.24 probe.
  resetStore();
  const create = fakeDevice({
    probe: async () => {
      outcomes.push(m0InMainWindow());
      return { status: 'denied' };
    },
  });
  const created = await lifecycle.createProject(create.env, {
    name: 'Infra', groupPath: 'Infra', cloud: { provider: 's3', config: s3() }, masterKey: 'correct horse battery',
  });
  assert.equal(created.status, 'ok', JSON.stringify(created));
  assert.deepEqual(registryIds(), ['team', (created as { projectId: string }).projectId], 'Freedom (M0) kept next to the new project');

  // «Войти вручную»: M0 adds Freedom during the download of the project file.
  resetStore();
  const join = fakeDevice();
  const fetch = join.env.fetchProjectFile;
  join.env.fetchProjectFile = async (cloud, fileName) => {
    outcomes.push(m0InMainWindow());
    return fetch(cloud, fileName);
  };
  const joined = await lifecycle.joinProject(join.env, {
    uid: JOINED, fileName: `clowder-project-${JOINED}.json`, cloud: { provider: 's3', config: s3() }, masterKey: 'k',
  });
  assert.equal(joined.status, 'ok', JSON.stringify(joined));
  assert.deepEqual(registryIds(), ['team', JOINED]);

  // A failed setup undoes only the new entry: Freedom, added by M0 meanwhile, stays.
  resetStore();
  const failing = fakeDevice();
  failing.env.manager = () => ({
    setupMasterKey: async () => {
      outcomes.push(m0InMainWindow());
      throw new Error('disk full');
    },
    connectConfigProvider: async () => undefined,
  });
  const failed = await lifecycle.createProject(failing.env, {
    name: 'Infra', groupPath: 'Infra', cloud: { provider: 's3', config: s3() }, masterKey: 'correct horse battery',
  });
  assert.deepEqual(failed, { status: 'refused', refusal: { reason: 'storageFailed', message: 'disk full' } });
  assert.deepEqual(registryIds(), ['team']);
  assert.deepEqual(outcomes, ['addedFreedom', 'addedFreedom', 'addedFreedom'], 'M0 wrote each time');

  // A failed rejoin of a left Freedom: it stays left (M0 never brings it back).
  resetStore({ clowder_projects_v1: JSON.stringify({ v: 1, projects: [], left: ['team'] }) });
  const rejoin = fakeDevice({ payload: { hosts: [], snippets: [], customGroups: [], syncedAt: 1, teamGroupPath: FREEDOM_GROUP } as unknown as SyncPayload });
  rejoin.env.manager = () => ({
    setupMasterKey: async () => {
      throw new Error('disk full');
    },
    connectConfigProvider: async () => undefined,
  });
  const rejoined = await lifecycle.joinProject(rejoin.env, {
    uid: 'team', fileName: 'netcatty-team-vault.json', cloud: { provider: 's3', config: s3() }, masterKey: 'k',
  });
  assert.equal(rejoined.status === 'refused' && rejoined.refusal.reason, 'storageFailed', JSON.stringify(rejoined));
  assert.deepEqual(JSON.parse(store.get('clowder_projects_v1') as string), { v: 1, projects: [], left: ['team'] });
});

// ---------------------------------------------------------------------------
// MP-7: leaving
// ---------------------------------------------------------------------------

test('MP-7 leaving: exactly the keys of 3.17 are erased; M0 does not bring Freedom back; nothing else changes', async () => {
  const P2 = 'pinfrastructure2';
  const others: Record<string, string> = {
    // The vault, personal sync, another project, device-wide marks: never touched.
    netcatty_vault_hosts_v1: '[{"id":"h1","group":"Infra"}]',
    netcatty_vault_keys_v1: '[{"id":"k1"}]',
    netcatty_master_key_config_v1: '{"personal":true}',
    netcatty_provider_s3_v1: '{"personal":true}',
    netcatty_team_sync_restore_epoch_v1: '3',
    clowder_last_run_v1: '{"version":"1.1.0"}',
    clowder_device_label_v1: '"laptop"',
    [`clowder_project_v1:${P3}::netcatty_provider_s3_v1`]: '{"p3":true}',
    [`clowder_project_local_v1:${P3}::space_members_v1`]: '{"v":1,"keys":["k3"],"identities":[],"proxyProfiles":[]}',
  };
  const p2Keys: Record<string, string> = {
    [`clowder_project_v1:${P2}::netcatty_provider_s3_v1`]: '{"s3":1}',
    [`clowder_project_v1:${P2}::netcatty_master_key_config_v1`]: '{"k":1}',
    [`clowder_project_v1:${P2}::netcatty_sync_snapshots_v1`]: '[]',
    [`clowder_project_local_v1:${P2}::team_sync_config_v1`]: '{"groupPath":"Infra","joinDisabled":false}',
    [`clowder_project_local_v1:${P2}::team_sync_agreement_v1`]: '{"groupPath":"Infra","agreed":true}',
    [`clowder_project_local_v1:${P2}::space_members_v1`]: '{"v":1,"keys":["k1"],"identities":[],"proxyProfiles":[]}',
    [`clowder_project_local_v1:${P2}::removals_v1`]: '{"v":1,"entries":[]}',
    [`clowder_project_local_v1:${P2}::from_other_device_v1`]: '{}',
    [`clowder_project_local_v1:${P2}::copies_v1`]: '{}',
    [`clowder_project_local_v1:${P2}::member_name_v1`]: '"Owner"',
    [`clowder_project_local_v1:${P2}::meta_cache_v1`]: '{}',
    [`clowder_project_local_v1:${P2}::mode_v1`]: '"edit"',
    [`clowder_project_local_v1:${P2}::round_question_v1`]: '{}',
  };
  const freedomKeys: Record<string, string> = {
    'netcatty_team_v1::netcatty_provider_s3_v1': '{"s3":1}',
    'netcatty_team_v1::netcatty_master_key_config_v1': '{"k":1}',
    'netcatty_team_v1::netcatty_sync_base_v1': '{}',
    'clowder_project_local_v1:team::space_members_v1': '{"v":1,"keys":[],"identities":[],"proxyProfiles":[]}',
    'clowder_project_local_v1:team::migration_v1': '{"v":1,"at":1,"copies":0,"skipped":0}',
    'clowder_project_local_v1:team::meta_cache_v1': '{}',
  };
  const registry = {
    v: 1,
    projects: [
      { id: 'team', uid: 'team', type: 'bucket', name: FREEDOM_GROUP, fileName: 'netcatty-team-vault.json', createdAt: 1 },
      { id: P2, uid: P2, type: 'bucket', name: 'Infra', fileName: `clowder-project-${P2}.json`, createdAt: 2 },
      { id: P3, uid: P3, type: 'bucket', name: 'P3', fileName: `clowder-project-${P3}.json`, createdAt: 3 },
    ],
  };
  resetStore({
    ...others,
    ...p2Keys,
    ...freedomKeys,
    netcatty_team_sync_config_v1: JSON.stringify({ groupPath: FREEDOM_GROUP, joinDisabled: false }),
    netcatty_team_sync_agreement_v1: JSON.stringify({ groupPath: FREEDOM_GROUP, agreed: true, privateIds: { hosts: [], snippets: [] } }),
    clowder_projects_v1: JSON.stringify(registry),
  });
  const device = fakeDevice();
  assert.deepEqual(lifecycle.projectKeysToErase(globalThis.localStorage, P2).sort(), Object.keys(p2Keys).sort());

  // Every way this lifecycle could reach a cloud (the probe, a project file, a manager): a spy.
  const reached: string[] = [];
  const watched = (env: ProjectLifecycleEnvironment): ProjectLifecycleEnvironment => ({
    ...env,
    probe: async (input) => {
      reached.push('probe');
      return env.probe!(input);
    },
    fetchProjectFile: async (cloud, fileName) => {
      reached.push(`fetch:${fileName}`);
      return env.fetchProjectFile(cloud, fileName);
    },
    manager: (projectId) => {
      reached.push(`manager:${projectId}`);
      return env.manager(projectId);
    },
  });

  // «Покинуть проект» «Infra».
  assert.deepEqual(await lifecycle.leaveProject(watched(device.env), P2), { status: 'ok' });
  for (const key of Object.keys(p2Keys)) assert.equal(store.has(key), false, `${key} erased`);
  for (const [key, value] of Object.entries({ ...others, ...freedomKeys })) assert.equal(store.get(key), value, `${key} untouched`);
  const afterInfra = JSON.parse(store.get('clowder_projects_v1') as string);
  assert.deepEqual(afterInfra.projects.map((entry: { id: string }) => entry.id), ['team', P3]);
  assert.deepEqual(afterInfra.left, [P2]);
  assert.deepEqual(device.calls, [`reset:${P2}`, `clearSessionPassword:${P2}`, `reset:${P2}`], 'the master key file (safeStorage) goes; nothing is uploaded or deleted in the cloud');

  // «Покинуть проект» Freedom.
  const freedom = fakeDevice();
  assert.deepEqual(await lifecycle.leaveProject(watched(freedom.env), 'team'), { status: 'ok' });
  for (const key of Object.keys(freedomKeys)) assert.equal(store.has(key), false, `${key} erased`);
  assert.deepEqual(JSON.parse(store.get('netcatty_team_sync_config_v1') as string), { groupPath: null, joinDisabled: true }, '«Не выбрана»');
  assert.equal(JSON.parse(store.get('netcatty_team_sync_agreement_v1') as string).agreed, false, 'an empty agreement record');
  for (const [key, value] of Object.entries(others)) assert.equal(store.get(key), value, `${key} untouched`);
  assert.ok(freedom.calls.includes('clearSessionPassword:team'), 'netcatty_team_cloud_sync_master_password_v1 goes');
  const afterFreedom = JSON.parse(store.get('clowder_projects_v1') as string);
  assert.deepEqual(afterFreedom.left, [P2, 'team']);
  // M0 never brings Freedom back (it is configured again: a group is chosen).
  globalThis.localStorage.setItem('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: FREEDOM_GROUP, joinDisabled: false }));
  const m0 = clowder.planClowderProjectsM0(clowder.readClowderProjectsRegistry(freedom.env.registry), { configured: true, groupPath: FREEDOM_GROUP }, 5);
  assert.deepEqual(m0, { outcome: 'unchanged', next: null });
  // The other members: no cloud was reached — no probe, no project file, no manager (so no upload or delete).
  assert.deepEqual(reached, []);
  for (const run of [device, freedom]) {
    assert.deepEqual(run.probes, []);
    assert.ok(!run.calls.some((call) => /^(fetch|decrypt|connect|setupMasterKey):/.test(call)), run.calls.join(', '));
  }
  // A malformed id is refused.
  assert.deepEqual(await lifecycle.leaveProject(device.env, '../x'), { status: 'refused', reason: 'invalidId' });
});

// ---------------------------------------------------------------------------
// 3.17: leaving and a round in flight (the one round lock)
// ---------------------------------------------------------------------------

/** An exclusive Web Locks fake: one holder, FIFO waiters, `ifAvailable`, an abort `signal`. */
function fakeRoundLocks() {
  let held = false;
  const waiters: Array<() => void> = [];
  const manager = {
    async request<T>(
      name: string,
      options: { mode: 'exclusive'; ifAvailable?: boolean; signal?: AbortSignal },
      callback: (lock: unknown) => Promise<T>,
    ): Promise<T> {
      if (held) {
        if (options.ifAvailable) return callback(null);
        await new Promise<void>((resolve, reject) => {
          const grant = () => resolve();
          waiters.push(grant);
          options.signal?.addEventListener('abort', () => {
            const index = waiters.indexOf(grant);
            if (index >= 0) waiters.splice(index, 1);
            reject(Object.assign(new Error('The lock request was aborted'), { name: 'AbortError' }));
          });
        });
      }
      held = true;
      try {
        return await callback({ name });
      } finally {
        const next = waiters.shift();
        if (next) next();
        else held = false;
      }
    },
  };
  return manager;
}

test('MP-7 (3.17): leaving waits for a round of the project in flight; a round behind it finds the project gone; a round that keeps the lock → «busy», nothing changed', async () => {
  const P2 = 'pinfrastructure2' as const;
  const registry = {
    v: 1,
    projects: [
      { id: 'team', uid: 'team', type: 'bucket', name: FREEDOM_GROUP, fileName: 'netcatty-team-vault.json', createdAt: 1 },
      { id: P2, uid: P2, type: 'bucket', name: 'Infra', fileName: `clowder-project-${P2}.json`, createdAt: 2 },
    ],
  };
  const p2Keys: Record<string, string> = {
    [`clowder_project_v1:${P2}::netcatty_provider_s3_v1`]: '{"s3":1}',
    [`clowder_project_v1:${P2}::netcatty_sync_base_v1`]: '{"base":1}',
    [`clowder_project_local_v1:${P2}::team_sync_config_v1`]: '{"groupPath":"Infra","joinDisabled":false}',
    [`clowder_project_local_v1:${P2}::team_sync_agreement_v1`]: '{"groupPath":"Infra","agreed":true}',
    [`clowder_project_local_v1:${P2}::space_members_v1`]: '{"v":1,"keys":["k1"],"identities":[],"proxyProfiles":[]}',
  };
  const { TEAM_SYNC_ROUND_LOCK_NAME } = await import('../teamSyncRoundLock.ts');
  const { resolveSyncVault } = await import('../../../domain/syncVault.ts');
  const { createProjectSyncEnvironment } = await import('./projectSyncEnvironment.ts');
  const { runTeamSyncWith } = await import('../teamSyncRound.ts');

  // 1. A round of «Infra» holds the lock (another window): it waits on the network, then writes its
  //    base, anchors, list and metadata cache. Leaving waits for it, then erases — the late writes too.
  resetStore({ ...p2Keys, clowder_projects_v1: JSON.stringify(registry) });
  const locks = fakeRoundLocks();
  const device = fakeDevice();
  const env: ProjectLifecycleEnvironment = {
    ...device.env,
    withRoundLock: (task, onBusy) => lifecycle.withProjectRoundLock(task, onBusy, locks, 1_000),
  };
  let network!: () => void;
  const networkDone = new Promise<void>((resolve) => {
    network = resolve;
  });
  const order: string[] = [];
  const round = locks.request(TEAM_SYNC_ROUND_LOCK_NAME, { mode: 'exclusive' }, async () => {
    await networkDone;
    store.set(`clowder_project_v1:${P2}::netcatty_sync_base_v1`, '{"late":true}');
    store.set(`clowder_project_v1:${P2}::netcatty_sync_anchors_v1`, '{"late":true}');
    store.set(`clowder_project_local_v1:${P2}::space_members_v1`, '{"late":true}');
    store.set(`clowder_project_local_v1:${P2}::meta_cache_v1`, '{"late":true}');
    order.push('round wrote');
  });
  // A round of «Infra» that resolved its channel and environment before the leave and waits behind it (a manual round).
  const roundEnv = createProjectSyncEnvironment(resolveSyncVault(P2, registry as never));
  const leaving = lifecycle.leaveProject(env, P2).then((result) => {
    order.push('left');
    return result;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, [], 'leaving waits for the round');
  assert.equal(JSON.parse(store.get('clowder_projects_v1') as string).left, undefined, 'the registry is not touched yet');
  assert.equal(store.get(`clowder_project_v1:${P2}::netcatty_provider_s3_v1`), '{"s3":1}', 'nothing is erased yet');
  network();
  await round;
  assert.deepEqual(await leaving, { status: 'ok' });
  assert.deepEqual(order, ['round wrote', 'left'], 'the round finished first');
  assert.deepEqual(lifecycle.projectKeysToErase(globalThis.localStorage, P2), [], 'no key of «Infra» is left, the late writes included');
  assert.deepEqual(JSON.parse(store.get('clowder_projects_v1') as string).left, [P2]);

  // 2. The round that waited behind the leave: «Не выбрана» — it stops before it reads or writes anything.
  assert.deepEqual(roundEnv.readConfig(), { groupPath: null, joinDisabled: true });
  const before = snapshot();
  const touched: string[] = [];
  const manager = {
    getState: () => ({ syncState: 'IDLE', securityState: 'UNLOCKED', providers: { s3: { status: 'connected', config: { bucket: 'b' } } } }),
    loadSyncBase: async () => {
      touched.push('loadSyncBase');
      return null;
    },
    inspectProviderRemote: async () => {
      touched.push('inspect');
      return { payload: null };
    },
  };
  const result = await runTeamSyncWith({
    trigger: 'auto',
    getLocalData: () => ({ hosts: [], keys: [], identities: [], snippets: [], customGroups: [], snippetPackages: [], proxyProfiles: [], groupConfigs: [] }) as never,
    applyResult: async () => {
      touched.push('apply');
      return true as never;
    },
  } as never, { ...roundEnv, manager: manager as never, ensureUnlocked: async () => true });
  assert.deepEqual(result, { status: 'skipped', reason: 'joinDisabled' });
  assert.deepEqual(touched, [], 'no download, no apply');
  assert.deepEqual(snapshot(), before, 'not one localStorage write');
  // Freedom never depends on the registry: its config is read as in 1.0.0.
  store.set('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: FREEDOM_GROUP, joinDisabled: false }));
  assert.equal(createProjectSyncEnvironment(resolveSyncVault('team', null)).readConfig().groupPath, FREEDOM_GROUP);

  // 3. A round that keeps the lock longer than leaving waits: «busy», nothing changed.
  resetStore({ ...p2Keys, clowder_projects_v1: JSON.stringify(registry) });
  const stuck = fakeRoundLocks();
  let release!: () => void;
  const held = stuck.request(TEAM_SYNC_ROUND_LOCK_NAME, { mode: 'exclusive' }, () => new Promise<void>((resolve) => {
    release = resolve;
  }));
  const beforeBusy = snapshot();
  const busy = fakeDevice();
  const refused = await lifecycle.leaveProject({
    ...busy.env,
    withRoundLock: (task, onBusy) => lifecycle.withProjectRoundLock(task, onBusy, stuck, 30),
  }, P2);
  assert.deepEqual(refused, { status: 'refused', reason: 'busy' });
  assert.deepEqual(snapshot(), beforeBusy, 'nothing erased, the registry as it was');
  assert.deepEqual(busy.calls, [], 'no manager reset, the master key file stays');
  release();
  await held;
  // Without the Web Locks API (node, tests): unguarded.
  assert.equal(await lifecycle.withProjectRoundLock(async () => 'ran', () => 'busy', null), 'ran');
});

test('P1 #8: leaving a github_repo project erases clowder_github_last_sync_v1 and mirror/conflict keys', async () => {
  const GH_PERS = 'pgithubpers22222';
  const GH_OTHER = 'pgithubother3333';
  const ghRegistry = {
    v: 1,
    projects: [
      {
        id: GH_PERS,
        uid: GH_PERS,
        type: 'github_repo',
        kind: 'github_repo',
        name: 'Personal Vault',
        createdAt: 1,
        owner: 'alice',
        repo: 'clowder-personal-vault',
        branch: 'main',
        githubLogin: 'alice',
        role: 'admin',
        keyVersion: 1,
        projectId: 'personal',
        isPersonal: true,
      },
      {
        id: GH_OTHER,
        uid: GH_OTHER,
        type: 'github_repo',
        kind: 'github_repo',
        name: 'Other Repo',
        createdAt: 2,
        owner: 'acme',
        repo: 'clowder-other',
        branch: 'main',
        githubLogin: 'alice',
        role: 'admin',
        keyVersion: 1,
        projectId: GH_OTHER,
        isPersonal: false,
      },
    ],
  };
  resetStore({
    clowder_projects_v1: JSON.stringify(ghRegistry),
    [`clowder_project_local_v1:${GH_PERS}::github_mirror_v1`]: 'enc:mirror',
    [`clowder_project_local_v1:${GH_PERS}::github_problem_v1`]: '{"err":1}',
    [`clowder_github_last_sync_v1:${GH_PERS}`]: '12345',
    'clowder_github_last_sync_v1:personal': '12345',
    'clowder_github_personal_mirror_v1:personal': 'enc:pmirror',
    'clowder_github_personal_conflicts_v1:personal': 'enc:pconflicts',
    [`clowder_github_mirror_v1:${GH_PERS}`]: 'enc:legacy-mirror',
    [`clowder_github_conflicts_v1:${GH_PERS}`]: 'enc:legacy-conflicts',
    [`clowder_github_last_sync_v1:${GH_OTHER}`]: '99999',
  });
  const device = fakeDevice();
  assert.deepEqual(await lifecycle.leaveProject(device.env, GH_PERS), { status: 'ok' });
  assert.equal(store.has(`clowder_project_local_v1:${GH_PERS}::github_mirror_v1`), false);
  assert.equal(store.has(`clowder_project_local_v1:${GH_PERS}::github_problem_v1`), false);
  assert.equal(store.has(`clowder_github_last_sync_v1:${GH_PERS}`), false);
  assert.equal(store.has('clowder_github_last_sync_v1:personal'), false);
  assert.equal(store.has('clowder_github_personal_mirror_v1:personal'), false);
  assert.equal(store.has('clowder_github_personal_conflicts_v1:personal'), false);
  assert.equal(store.has(`clowder_github_mirror_v1:${GH_PERS}`), false);
  assert.equal(store.has(`clowder_github_conflicts_v1:${GH_PERS}`), false);
  // Other GitHub project untouched
  assert.equal(store.get(`clowder_github_last_sync_v1:${GH_OTHER}`), '99999');
});

test('P1 #2 (v1.2.4): leaveProject and forgetProject delete channel-prefixed IndexedDB sync_blobs; rejoin with K2 succeeds', async () => {
  const { installFakeIndexedDb } = await import('../testSupport/fakeIndexedDb.ts');
  const {
    idbGetSyncBlob,
    idbPutSyncBlob,
    resetSyncBlobIdbForTests,
  } = await import('../../../infrastructure/services/cloudSync/syncBlobIdbStorage.ts');
  const { getCloudSyncManager, resetCloudSyncManager } = await import('../../../infrastructure/services/CloudSyncManager.ts');
  const { createWindowProjectLifecycleEnvironment } = await import('./projectLifecycleEnvironment.ts');

  const P_REJOIN = 'prejoinproject22' as const;
  const P_FAIL = 'pfailedsetup3333' as const;
  const K1 = 'project-master-key-K1';
  const K2 = 'project-master-key-K2';
  const K3 = 'project-master-key-K3';

  const makePayload = (label: string, group: string): SyncPayload => ({
    hosts: [{
      id: `h-${label}`,
      label,
      hostname: `${label}.example`,
      port: 22,
      username: 'root',
      group,
      tags: [],
      os: 'linux',
    }],
    keys: [],
    identities: [],
    snippets: [],
    customGroups: [group],
    syncedAt: Date.now(),
    teamGroupPath: group,
  } as unknown as SyncPayload);

  resetCloudSyncManager();
  resetSyncBlobIdbForTests();
  const fakeIdb = installFakeIndexedDb();

  try {
    const registry = {
      v: 1,
      projects: [
        { id: 'team', uid: 'team', type: 'bucket', name: FREEDOM_GROUP, fileName: 'netcatty-team-vault.json', createdAt: 1 },
        { id: P_REJOIN, uid: P_REJOIN, type: 'bucket', name: 'Infra', fileName: `clowder-project-${P_REJOIN}.json`, createdAt: 2 },
        { id: P3, uid: P3, type: 'bucket', name: 'P3', fileName: `clowder-project-${P3}.json`, createdAt: 3 },
      ],
    };
    resetStore({
      clowder_projects_v1: JSON.stringify(registry),
      netcatty_team_sync_config_v1: JSON.stringify({ groupPath: FREEDOM_GROUP, joinDisabled: false }),
      [`clowder_project_local_v1:${P_REJOIN}::team_sync_config_v1`]: JSON.stringify({ groupPath: 'Infra', joinDisabled: false }),
      [`clowder_project_local_v1:${P3}::team_sync_config_v1`]: JSON.stringify({ groupPath: 'P3', joinDisabled: false }),
    });

    // Populate IndexedDB sync_blobs for personal, Freedom (team), P_REJOIN (under K1, s3 + webdav), and P3.
    const personalMgr = getCloudSyncManager('personal');
    const teamMgr = getCloudSyncManager('team');
    const rejoinMgr = getCloudSyncManager(P_REJOIN);
    const p3Mgr = getCloudSyncManager(P3);
    await Promise.all([
      personalMgr.setupMasterKey('personal-master-key-1'),
      teamMgr.setupMasterKey('freedom-master-key-1'),
      rejoinMgr.setupMasterKey(K1),
      p3Mgr.setupMasterKey('p3-master-key-1'),
    ]);

    // Saving twice writes BOTH sync_base_payload_v1_<p> AND sync_snapshots_v1_<p> into IndexedDB.
    await personalMgr.saveSyncBase(makePayload('pers-1', 'Personal'), 's3');
    await personalMgr.saveSyncBase(makePayload('pers-2', 'Personal'), 's3');
    await teamMgr.saveSyncBase(makePayload('team-1', FREEDOM_GROUP), 's3');
    await teamMgr.saveSyncBase(makePayload('team-2', FREEDOM_GROUP), 's3');
    await rejoinMgr.saveSyncBase(makePayload('infra-k1-1', 'Infra'), 's3');
    await rejoinMgr.saveSyncBase(makePayload('infra-k1-2', 'Infra'), 's3');
    await rejoinMgr.saveSyncBase(makePayload('infra-k1-dav', 'Infra'), 'webdav');
    await p3Mgr.saveSyncBase(makePayload('p3-1', 'P3'), 's3');
    await p3Mgr.saveSyncBase(makePayload('p3-2', 'P3'), 's3');

    const pRejoinPrefix = `clowder_project_v1:${P_REJOIN}::`;
    assert.ok(await idbGetSyncBlob(`${pRejoinPrefix}netcatty_sync_base_payload_v1_s3`), 'P_REJOIN s3 base in IDB');
    assert.ok(await idbGetSyncBlob(`${pRejoinPrefix}netcatty_sync_snapshots_v1_s3`), 'P_REJOIN s3 snapshots in IDB');
    assert.ok(await idbGetSyncBlob(`${pRejoinPrefix}netcatty_sync_base_payload_v1_webdav`), 'P_REJOIN webdav base in IDB');
    assert.ok(await idbGetSyncBlob('netcatty_sync_base_payload_v1_s3'), 'personal s3 base in IDB');
    assert.ok(await idbGetSyncBlob('netcatty_team_v1::netcatty_sync_snapshots_v1_s3'), 'Freedom s3 snapshots in IDB');
    assert.ok(await idbGetSyncBlob(`clowder_project_v1:${P3}::netcatty_sync_snapshots_v1_s3`), 'P3 s3 snapshots in IDB');

    // Leave P_REJOIN through the real window environment (mocking only IPC password/probe/network).
    const winEnv: ProjectLifecycleEnvironment = {
      ...createWindowProjectLifecycleEnvironment(),
      withRoundLock: undefined,
      followLastRun: undefined,
      setSessionPassword: async () => undefined,
      clearSessionPassword: async () => undefined,
      probe: async () => ({ status: 'denied' }),
      personalClouds: () => [],
      projectClouds: () => [],
      checkGroup: () => null,
      fetchProjectFile: async () => ({ meta: { version: 2 }, payload: 'cipher-k2' } as unknown as SyncedFile),
      decryptProjectFile: async () => makePayload('infra-k2-remote', 'Infra'),
    };
    assert.deepEqual(await lifecycle.leaveProject(winEnv, P_REJOIN), { status: 'ok' });

    // Every channel-prefixed IDB key of P_REJOIN must be deleted; personal, Freedom and P3 untouched.
    for (const idbKey of lifecycle.projectSyncBlobIdbKeysToErase(P_REJOIN)) {
      assert.equal(await idbGetSyncBlob(idbKey), null, `${idbKey} must be deleted on leave`);
    }
    assert.ok(await idbGetSyncBlob('netcatty_sync_base_payload_v1_s3'), 'personal s3 base untouched');
    assert.ok(await idbGetSyncBlob('netcatty_sync_snapshots_v1_s3'), 'personal s3 snapshots untouched');
    assert.ok(await idbGetSyncBlob('netcatty_team_v1::netcatty_sync_snapshots_v1_s3'), 'Freedom snapshots untouched');
    assert.ok(await idbGetSyncBlob(`clowder_project_v1:${P3}::netcatty_sync_snapshots_v1_s3`), 'P3 snapshots untouched');

    // Rejoin the SAME project id (`P_REJOIN`) with a NEW master key K2.
    const rejoinResult = await lifecycle.joinProject({
      ...winEnv,
      manager: (projectId) => {
        const real = getCloudSyncManager(projectId);
        return {
          setupMasterKey: (password) => real.setupMasterKey(password),
          connectConfigProvider: async () => undefined,
        };
      },
    }, {
      uid: P_REJOIN,
      fileName: `clowder-project-${P_REJOIN}.json`,
      cloud: { provider: 's3', config: s3() },
      masterKey: K2,
      name: 'Infra',
    });
    assert.equal(rejoinResult.status, 'ok');
    assert.equal((rejoinResult as { projectId: string }).projectId, P_REJOIN);

    // 1st and 2nd saveSyncBase under K2 MUST succeed (previously 2nd failed decrypting stale K1 snapshots).
    const rejoinedMgr = getCloudSyncManager(P_REJOIN);
    await rejoinedMgr.saveSyncBase(makePayload('infra-k2-1', 'Infra'), 's3');
    await rejoinedMgr.saveSyncBase(makePayload('infra-k2-2', 'Infra'), 's3');
    const snapshots = await rejoinedMgr.loadSyncSnapshots('s3');
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].payload.hosts[0].id, 'h-infra-k2-1');

    // Key rotation K2 -> K3 (`reencryptProjectSyncStorageImpl`) MUST succeed with no leftover K1 provider blobs.
    await rejoinedMgr.changeMasterKey(K2, K3);
    assert.equal((await rejoinedMgr.loadSyncBase('s3'))?.hosts[0].id, 'h-infra-k2-2');

    // Leaving Freedom (`team`) deletes all `netcatty_team_v1::*` IDB blobs without touching personal blobs.
    assert.deepEqual(await lifecycle.leaveProject(winEnv, 'team'), { status: 'ok' });
    for (const idbKey of lifecycle.projectSyncBlobIdbKeysToErase('team')) {
      assert.equal(await idbGetSyncBlob(idbKey), null, `${idbKey} must be deleted when leaving Freedom`);
    }
    assert.ok(await idbGetSyncBlob('netcatty_sync_base_payload_v1_s3'), 'personal s3 base still intact after leaving Freedom');
    assert.ok(await idbGetSyncBlob('netcatty_sync_snapshots_v1_s3'), 'personal s3 snapshots still intact after leaving Freedom');

    // `forgetProject` (failed setup rollback) also deletes channel-prefixed IDB blobs.
    const failPrefix = `clowder_project_v1:${P_FAIL}::`;
    const staleFailKey = `${failPrefix}netcatty_sync_snapshots_v1_s3`;
    await idbPutSyncBlob(staleFailKey, 'stale-k1-ciphertext');
    assert.equal(await idbGetSyncBlob(staleFailKey), 'stale-k1-ciphertext');
    const failedJoin = await lifecycle.joinProject({
      ...winEnv,
      manager: () => ({
        setupMasterKey: async () => undefined,
        connectConfigProvider: async () => {
          throw new Error('simulated setup failure');
        },
      }),
    }, {
      uid: P_FAIL,
      fileName: `clowder-project-${P_FAIL}.json`,
      cloud: { provider: 's3', config: s3({ bucket: 'fail-bucket' }) },
      masterKey: K2,
    });
    assert.deepEqual(failedJoin, { status: 'refused', refusal: { reason: 'storageFailed', message: 'simulated setup failure' } });
    assert.equal(await idbGetSyncBlob(staleFailKey), null, 'forgetProject must erase channel-prefixed IDB blobs');
  } finally {
    resetCloudSyncManager();
    resetSyncBlobIdbForTests();
    fakeIdb.restore();
    resetStore();
  }
});

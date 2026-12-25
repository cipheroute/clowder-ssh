/**
 * Fork (clowder server, B4): a server project is a project here like a
 * bucket one (projects-design.md 5.4): the runner syncs it, its group is its
 * space, its question and agreement are kept as every project's — through
 * its own manager, never a cloud one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
    setItem: (key: string, value: string) => {
      storage.set(key, String(value));
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => storage.clear(),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  },
});

const { listProjectSyncIds, createProjectSyncEnvironment, projectRoundManager } = await import('./projectSyncEnvironment.ts');
const { readProjectSpaces, readProjectNames } = await import('./projectSpaceState.ts');
const { listProjectAgreementIds, projectTeamSyncStateFor } = await import('./projectTeamSyncState.ts');
const { readProjectRoundQuestions } = await import('./projectRoundQuestion.ts');
const { listProjectsForTab } = await import('./useProjectsList.ts');
const { resolveLocalSyncVaultChannel } = await import('./projectSyncChannels.ts');
const { ServerProjectManager } = await import('./serverProjectManager.ts');
const { addServerProjectConflicts, readServerProjectConflicts } = await import('./serverProjectConflicts.ts');
const { answerServerConflict, letServerVersionStandHere } = await import('./serverProjectAnswers.ts');
const { readProjectRemovals, writeProjectRemovals } = await import('./projectRemovals.ts');
const { leaveServerProject, leaveServerProjectHere } = await import('../clowderServer/serverMembers.ts');
const { VaultDataChangedError } = await import('./vaultReplace.ts');

const P_A = 'paaaaaaaaaaaaaaa';
const P_SRV = 'psrvsrvsrvsrvsrv';
const SPACE = 'pspacespacespace';

const bucket = { id: P_A, uid: P_A, type: 'bucket', name: 'Бакет', fileName: `clowder-project-${P_A}.json`, createdAt: 1 };
const server = {
  id: P_SRV, uid: SPACE, type: 'server', name: 'На сервере', createdAt: 2,
  server: { serverId: 'sabcdefghijklmno', projectId: 'a'.repeat(32), role: 'editor' },
};

test.beforeEach(() => {
  storage.clear();
  storage.set('clowder_projects_v1', JSON.stringify({ v: 1, projects: [{ ...bucket, id: 'team', uid: 'team', fileName: 'netcatty-team-vault.json', name: 'Freedom' }, bucket, server] }));
  storage.set(`clowder_project_local_v1:${P_SRV}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Сервер', joinDisabled: false }));
  storage.set(`clowder_project_local_v1:${P_SRV}::team_sync_agreement_v1`, JSON.stringify({ v: 1 }));
});

test('the runner, the spaces, the names and the agreements know the server project', () => {
  assert.deepEqual(listProjectSyncIds(), ['team', P_A, P_SRV]);
  const space = readProjectSpaces().find((entry) => entry.id === P_SRV);
  assert.deepEqual([space?.uid, space?.groupPath], [SPACE, 'Сервер']);
  assert.equal(readProjectNames()[P_SRV], 'На сервере');
  assert.ok(listProjectAgreementIds().includes(P_SRV));
  const card = listProjectsForTab(JSON.parse(storage.get('clowder_projects_v1')!)).find((entry) => entry.id === P_SRV);
  assert.deepEqual([card?.type, card?.name, card?.server?.role], ['server', 'На сервере', 'editor']);
});

test('the round of a server project: its own manager, rule K, the file checked against its space id', () => {
  const channel = resolveLocalSyncVaultChannel(P_SRV);
  const env = createProjectSyncEnvironment(channel);
  assert.ok(env.manager instanceof ServerProjectManager);
  assert.equal(projectRoundManager(channel), env.manager);
  assert.equal(typeof env.itemMerge, 'function');
  assert.equal(env.migrate, undefined);
  assert.equal(env.checkFileMeta?.({ clowderMeta: { format: 2, projectId: 'pzzzzzzzzzzzzzzz' } } as never), 'projectFileOtherProject');
  assert.equal(env.checkFileMeta?.({ clowderMeta: { format: 2, projectId: SPACE } } as never), null);
  // A bucket project keeps its cloud manager and P3.
  const bucketEnv = createProjectSyncEnvironment(resolveLocalSyncVaultChannel(P_A));
  assert.equal(bucketEnv.manager instanceof ServerProjectManager, false);
  assert.equal(bucketEnv.itemMerge, undefined);
});

test('a question a server project\'s round stopped at is shown like every project\'s', () => {
  storage.set(`clowder_project_local_v1:${P_SRV}::round_question_v1`, JSON.stringify({
    v: 1, at: 5, groupPath: 'Сервер',
    view: { kind: 'skipped', reason: 'serverForgotProject', message: { key: 'teamSync.error.serverForgotProject' } },
  }));
  assert.deepEqual(readProjectRoundQuestions().map((question) => [question.projectId, question.name]), [[P_SRV, 'На сервере']]);
});

test('kept rule K versions this device cannot read are never written over (the write says so: DL-5)', async () => {
  const { addServerProjectConflicts, readServerProjectConflicts } = await import('./serverProjectConflicts.ts');
  const { isProjectStateWriteError } = await import('./teamSliceRules.ts');
  const key = `clowder_project_local_v1:${P_SRV}::server_conflicts_v1`;
  storage.set(key, 'enc:v1:c2VhbGVkIGVsc2V3aGVyZQ==');
  await assert.rejects(addServerProjectConflicts(P_SRV, [{ collection: 'hosts', key: 'h1', base: {}, local: {}, remote: {}, fields: ['label'] }]),
    (error: unknown) => isProjectStateWriteError(error));
  assert.equal(storage.get(key), 'enc:v1:c2VhbGVkIGVsc2V3aGVyZQ==');
  assert.deepEqual(await readServerProjectConflicts(P_SRV), []);
});

test('the mirror of a server project is stored sealed like the vault\'s secret fields', async () => {
  const { createWindowServerMirrorStore } = await import('./serverProjectManager.ts');
  const seal = (text: string) => `enc:v1:${Buffer.from(text, 'utf8').toString('base64')}`;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: { netcatty: {
      credentialsEncrypt: async (text: string) => seal(text),
      credentialsDecrypt: async (value: string) => Buffer.from(value.slice('enc:v1:'.length), 'base64').toString('utf8'),
    } },
  });
  try {
    const store = createWindowServerMirrorStore(resolveLocalSyncVaultChannel(P_SRV));
    const mirror = {
      v: 1 as const, instanceId: 'i'.repeat(32), cursor: 3, keyVersion: 1,
      items: { 'keys:k1': { kind: 'keys' as const, key: 'k1', revision: 1, deleted: false, data: { id: 'k1', privateKey: 'TOP SECRET' }, authorId: '', updatedAt: 1 } },
    };
    await store.write(mirror);
    const stored = storage.get(`clowder_project_v1:${P_SRV}::server_mirror_v1`)!;
    assert.match(stored, /^enc:v1:/);
    assert.equal(stored.includes('TOP SECRET'), false);
    assert.deepEqual(await store.read(), mirror);
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
});

test('CRY-3: a stored mirror that does not parse is an error, never «not synced yet» (the round stops, nothing written over it)', async () => {
  const { createWindowServerMirrorStore } = await import('./serverProjectManager.ts');
  const seal = (text: string) => `enc:v1:${Buffer.from(text, 'utf8').toString('base64')}`;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: { netcatty: {
      credentialsEncrypt: async (text: string) => seal(text),
      credentialsDecrypt: async (value: string) => Buffer.from(value.slice('enc:v1:'.length), 'base64').toString('utf8'),
    } },
  });
  try {
    const store = createWindowServerMirrorStore(resolveLocalSyncVaultChannel(P_SRV));
    const key = `clowder_project_v1:${P_SRV}::server_mirror_v1`;
    for (const value of [seal('{"v":1,"instanceId":"x","cursor":3,"keyVersion":1.5,"items":{}}'), seal('not json'), '{"v":2}']) {
      storage.set(key, value);
      await assert.rejects(store.read(), undefined, value);
      assert.equal(storage.get(key), value);
    }
    storage.delete(key);
    assert.equal(await store.read(), null, 'nothing stored: not synced yet');
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
});

test('LEAK-2 (review 2): a round that applied nothing (the vault not loaded yet) never drops a kept rule K version', async () => {
  const { runProjectSync } = await import('./projectSyncEnvironment.ts');
  const { addServerProjectConflicts, readServerProjectConflicts } = await import('./serverProjectConflicts.ts');
  const { STORAGE_KEY_HOSTS } = await import('../../../infrastructure/config/storageKeys.ts');
  // The vault on disk has h1; this window has not loaded it yet.
  storage.set(STORAGE_KEY_HOSTS, JSON.stringify([{ id: 'h1', label: 'web', group: 'Сервер' }]));
  await addServerProjectConflicts(P_SRV, [{ collection: 'hosts', key: 'h1', base: { id: 'h1' }, local: { id: 'h1', port: 2202 }, remote: { id: 'h1', port: 2201 }, fields: ['port'] }]);
  const empty = { hosts: [], keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [], snippetPackages: [], groupConfigs: [] };
  const result = await runProjectSync(P_SRV as never, { trigger: 'auto', getLocalData: () => empty as never, applyResult: async () => {} });
  assert.deepEqual([result.status, (result as { reason?: string }).reason], ['skipped', 'vaultNotReady']);
  assert.equal((await readServerProjectConflicts(P_SRV)).length, 1, 'the only copy of my port stays');
});

test('RD-2: newer own rule K card merges with earlier own card on both pull and 409 paths, unless this device edited the old field since', async () => {
  storage.clear();
  const hBase = { id: 'h1', label: 'old', hostname: 'h1.ex', port: 22, username: 'u', group: 'Infra', tags: [], os: 'linux' };
  const hMinePort = { ...hBase, port: 2202 };
  const hTheirsPort = { ...hBase, port: 2201 };

  await addServerProjectConflicts(P_SRV, [{
    collection: 'hosts', key: 'h1', fields: ['port'], base: hBase, local: hMinePort, remote: hTheirsPort,
  }], 100);
  await addServerProjectConflicts(P_SRV, [{
    collection: 'hosts', key: 'h1', fields: ['label'],
    base: hTheirsPort,
    local: { ...hTheirsPort, label: 'mine' },
    remote: { ...hTheirsPort, label: 'theirs' },
  }], 200);
  const [pullMerged] = await readServerProjectConflicts(P_SRV);
  assert.deepEqual(pullMerged?.fields.slice().sort(), ['label', 'port']);
  assert.equal((pullMerged?.local as { port?: number; label?: string }).port, 2202);
  assert.equal((pullMerged?.local as { port?: number; label?: string }).label, 'mine');

  storage.clear();
  await addServerProjectConflicts(P_SRV, [{
    collection: 'hosts', key: 'h1', fields: ['port'], base: hBase, local: hMinePort, remote: hTheirsPort,
  }], 100);
  await addServerProjectConflicts(P_SRV, [{
    collection: 'hosts', key: 'h1', fields: ['label'],
    base: hTheirsPort,
    local: { ...hMinePort, label: 'mine' },
    remote: { ...hTheirsPort, label: 'theirs' },
  }], 200);
  const [retryMerged] = await readServerProjectConflicts(P_SRV);
  assert.deepEqual(retryMerged?.fields.slice().sort(), ['label', 'port']);
  assert.equal((retryMerged?.local as { port?: number; label?: string }).port, 2202);

  storage.clear();
  await addServerProjectConflicts(P_SRV, [{
    collection: 'hosts', key: 'h1', fields: ['port'], base: hBase, local: hMinePort, remote: hTheirsPort,
  }], 100);
  await addServerProjectConflicts(P_SRV, [{
    collection: 'hosts', key: 'h1', fields: ['label'],
    base: hTheirsPort,
    local: { ...hBase, port: 2203, label: 'mine' },
    remote: { ...hTheirsPort, label: 'theirs' },
  }], 200);
  const [edited] = await readServerProjectConflicts(P_SRV);
  assert.deepEqual(edited?.fields, ['label']);
});

test('RD-3: answerServerConflict returns changed when a round merged another field into the slot, and done when slot is gone', async () => {
  storage.clear();
  storage.set('clowder_projects_v1', JSON.stringify({ v: 1, projects: [server] }));
  const hBase = { id: 'h1', label: 'old', hostname: 'h1.ex', port: 22, username: 'u', group: 'Infra', tags: [], os: 'linux' };
  const shown = {
    collection: 'hosts', key: 'h1', fields: ['port'],
    base: hBase, local: { ...hBase, port: 2202 }, remote: { ...hBase, port: 2201 },
  };
  await addServerProjectConflicts(P_SRV, [shown], 100);
  await addServerProjectConflicts(P_SRV, [{
    collection: 'hosts', key: 'h1', fields: ['label'],
    base: shown.remote, local: { ...(shown.remote as object), label: 'mine' }, remote: { ...(shown.remote as object), label: 'theirs' },
  }], 200);
  const empty = { hosts: [], keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [], snippetPackages: [], groupConfigs: [] };
  const outcome = await answerServerConflict(P_SRV as never, shown, 'takeServer', () => empty as never);
  assert.equal(outcome, 'changed');
  const [stillStored] = await readServerProjectConflicts(P_SRV);
  assert.deepEqual(stillStored?.fields.slice().sort(), ['label', 'port'], 'slot was not deleted');

  storage.clear();
  storage.set('clowder_projects_v1', JSON.stringify({ v: 1, projects: [server] }));
  const goneOutcome = await answerServerConflict(P_SRV as never, shown, 'takeServer', () => empty as never);
  assert.equal(goneOutcome, 'done');
});

test('RD-4: letServerVersionStandHere drops unsent removals and adds returnedReadOnly notices with unlinked', async () => {
  storage.clear();
  storage.set('clowder_projects_v1', JSON.stringify({ v: 1, projects: [server] }));
  const ch = resolveLocalSyncVaultChannel(P_SRV);
  const state = projectTeamSyncStateFor(ch);
  state.setGroupPath('Infra');
  state.writeAgreement({ ...state.readAgreement(), groupPath: 'Infra', agreed: true, mergeConfirmed: true });
  writeProjectRemovals(ch.id, [{
    kind: 'keys', id: 'k1', label: 'Deploy Key', hash: 'a'.repeat(64), pushed: false, at: 10,
    unlinked: [{ kind: 'hosts', id: 'h1', field: 'identityFileId', value: 'k1' }],
  }], 10);
  assert.equal(readProjectRemovals(ch.id).entries.length, 1, 'unsent removal stored');
  await letServerVersionStandHere(P_SRV as never);
  const after = readProjectRemovals(ch.id);
  assert.equal(after.entries.length, 0, 'unsent removal dropped');
  assert.equal(after.notices.length, 1);
  assert.equal(after.notices[0]?.what, 'returnedReadOnly');
  assert.equal((after.notices[0]?.unlinked?.[0] as { value?: string } | undefined)?.value, 'k1');
});

test('RD-5 + MB-5: leaveServerProject checks dropKept under lock, and leaveServerProjectHere keeps rule K versions in <group>_mine (refusing on stale)', async () => {
  storage.clear();
  storage.set('clowder_projects_v1', JSON.stringify({ v: 1, projects: [server] }));
  const ch = resolveLocalSyncVaultChannel(P_SRV);
  projectTeamSyncStateFor(ch).setGroupPath('Infra');
  const hServer = { id: 'h1', label: 'web', hostname: 'h1.ex', port: 2201, username: 'u', group: 'Infra', tags: [], os: 'linux' };
  const hMine = { ...hServer, port: 2202 };
  await addServerProjectConflicts(P_SRV, [{
    collection: 'hosts', key: 'h1', fields: ['port'], base: { ...hServer, port: 22 }, local: hMine, remote: hServer,
  }], 100);

  const refused = await leaveServerProject(P_SRV as never, { dropKept: 0 });
  assert.deepEqual(refused, { ok: false, error: { code: 'kept_versions' } });
  assert.equal((await readServerProjectConflicts(P_SRV)).length, 1);

  let vault = { hosts: [hServer], keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: ['Infra'], snippetPackages: [], groupConfigs: [] };
  const staleRes = await leaveServerProjectHere(P_SRV as never, {
    force: true,
    vault: {
      getLocalData: () => vault as never,
      applyResult: async () => { throw new VaultDataChangedError(); },
    },
  });
  assert.deepEqual(staleRes, { ok: false, reason: 'storage' });
  assert.equal((await readServerProjectConflicts(P_SRV)).length, 1);
  assert.equal(JSON.parse(storage.get('clowder_projects_v1')!).projects.length, 1);

  const okRes = await leaveServerProjectHere(P_SRV as never, {
    force: true,
    vault: {
      getLocalData: () => vault as never,
      applyResult: async (next) => { vault = next as typeof vault; },
    },
  });
  assert.deepEqual(okRes, { ok: true });
  assert.equal(vault.hosts.find((h) => h.id === 'h1')?.port, 2201);
  assert.equal(vault.hosts.find((h) => h.group === 'Infra_mine')?.port, 2202);
  assert.equal(JSON.parse(storage.get('clowder_projects_v1')!).projects.length, 0);
});

test('RD-6: afterApply keeps own rule K card with removedInProject when teammate removed item, drops own-removed and held cards', async () => {
  storage.clear();
  storage.set('clowder_projects_v1', JSON.stringify({ v: 1, projects: [server] }));
  const ch = resolveLocalSyncVaultChannel(P_SRV);
  const env = createProjectSyncEnvironment(ch);
  const h1 = { id: 'h1', label: 'web', hostname: 'h1.ex', port: 2201, username: 'u', group: 'Infra', tags: [], os: 'linux' };
  const h2 = { ...h1, id: 'h2' };
  const h3 = { ...h1, id: 'h3' };
  await addServerProjectConflicts(P_SRV, [
    { collection: 'hosts', key: 'h1', fields: ['port'], base: { ...h1, port: 22 }, local: { ...h1, port: 2202 }, remote: h1 },
    { collection: 'hosts', key: 'h2', fields: ['port'], base: { ...h2, port: 22 }, local: { ...h2, port: 2202 }, remote: h2 },
    { collection: 'hosts', key: 'h3', fields: ['port'], held: true, base: { ...h3, port: 22 }, local: { ...h3, port: 2202 }, remote: h3 },
  ], 100);
  const empty = { hosts: [], keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [], snippetPackages: [], groupConfigs: [] };
  await env.afterApply?.(empty as never, { basedOn: { ...empty, hosts: [h1, h3] } as never });
  const after = await readServerProjectConflicts(P_SRV);
  assert.equal(after.length, 1, 'only own teammate-removed card stays');
  assert.equal(after[0]?.key, 'h1');
  assert.equal(after[0]?.removedInProject, true);
});

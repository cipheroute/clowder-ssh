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

const { connectServerProject, createServerProject, listServerProjects } = await import('./serverProjects.ts');
const { listClowderSyncProjects } = await import('../../../domain/clowderProjects.ts');

const ACCOUNT = { serverId: 'sabcdefghijklmno' };
const SPACE = 'pspacespacespace';
const PROJECT_ID = 'a'.repeat(32);
const registry = () => JSON.parse(storage.get('clowder_projects_v1') ?? '{"v":1,"projects":[]}');

test.beforeEach(() => {
  storage.clear();
  storage.set('clowder_projects_v1', JSON.stringify({ v: 1, projects: [] }));
});

test('the server\'s projects with what is here; «Подключить» adds the space as a server project that takes its group from the project', async () => {
  const bridge = {
    clowderServerProjects: async () => ({ ok: true as const, projects: [
      { projectId: PROJECT_ID, name: 'Проект 2', spaceId: SPACE, role: 'editor' },
      { projectId: 'b'.repeat(32), name: 'Odd', spaceId: 'pzzzzzzzzzzzzzzz', role: 'admin' },
    ] }),
  };
  const before = await listServerProjects(bridge, ACCOUNT);
  assert.ok(before.ok);
  assert.deepEqual(before.ok && before.projects.map((p) => [p.name, p.role, p.hereAs]), [['Проект 2', 'editor', null]], 'an unknown role is not listed');

  const connected = connectServerProject(ACCOUNT, { projectId: PROJECT_ID, name: 'Проект 2', spaceId: SPACE, role: 'editor' }, 7);
  assert.deepEqual(connected, { ok: true, projectId: SPACE });
  assert.deepEqual(listClowderSyncProjects(registry()), [{
    id: SPACE, uid: SPACE, type: 'server', name: 'Проект 2', createdAt: 7,
    server: { serverId: ACCOUNT.serverId, projectId: PROJECT_ID, role: 'editor' },
  }]);
  assert.deepEqual(JSON.parse(storage.get(`clowder_project_local_v1:${SPACE}::team_sync_config_v1`)!), { groupPath: null, joinDisabled: false });
  const after = await listServerProjects(bridge, ACCOUNT);
  assert.equal(after.ok && after.projects[0].hereAs, SPACE);
  assert.deepEqual(connectServerProject(ACCOUNT, { projectId: PROJECT_ID, name: 'Проект 2', spaceId: SPACE, role: 'editor' }), { ok: false, error: { code: 'alreadyHere' } });
  assert.deepEqual(connectServerProject(ACCOUNT, { projectId: PROJECT_ID, name: 'x', spaceId: 'team', role: 'editor' }), { ok: false, error: { code: 'badProject' } });
});

test('«Создать проект»: the server project with a new space id, then the entry with its group; a refused group sends nothing', async () => {
  const calls: unknown[] = [];
  const bridge = {
    clowderServerProjectCreate: async (input: { serverId: string; name: string; spaceId: string }) => {
      calls.push(input);
      return { ok: true as const, project: { projectId: PROJECT_ID } };
    },
  };
  const created = await createServerProject(bridge, ACCOUNT, { name: ' Инфра ', groupPath: 'Infra' }, 9);
  assert.ok(created.ok);
  const id = created.ok ? created.projectId : '';
  assert.match(id, /^p[a-z2-7]{15}$/);
  assert.deepEqual(calls, [{ serverId: ACCOUNT.serverId, name: 'Инфра', spaceId: id }]);
  assert.deepEqual(listClowderSyncProjects(registry()).map((p) => [p.id, p.uid, p.type, (p as { server?: { role: string } }).server?.role]), [[id, id, 'server', 'owner']]);
  assert.equal(JSON.parse(storage.get(`clowder_project_local_v1:${id}::team_sync_config_v1`)!).groupPath, 'Infra');

  const refused = await createServerProject(bridge, ACCOUNT, { name: 'Two', groupPath: 'Infra/sub' }, 10);
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.error.code, 'group');
  assert.equal(calls.length, 1);
});

test('B5 review (recheck 3, P1): a project connected here is known as such — an invite refused for it offers no «Забыть проект»', async () => {
  const { serverProjectConnectedHere } = await import('./serverMembers.ts');
  assert.equal(serverProjectConnectedHere(ACCOUNT.serverId, PROJECT_ID), false);
  assert.deepEqual(connectServerProject(ACCOUNT, { projectId: PROJECT_ID, name: 'Проект 2', spaceId: SPACE, role: 'editor' }), { ok: true, projectId: SPACE });
  assert.equal(serverProjectConnectedHere(ACCOUNT.serverId, PROJECT_ID), true);
  assert.equal(serverProjectConnectedHere('sotherserverxxxxx', PROJECT_ID), false);
  assert.equal(serverProjectConnectedHere(ACCOUNT.serverId, 'b'.repeat(32)), false);
});

test('MB-1: rebindOrphanServerProjects rebinds projects left without an account when pinned for this account', async () => {
  const { rebindOrphanServerProjects } = await import('./serverProjects.ts');
  const { readLocalClowderProjectsRegistry } = await import('../projects/projectSyncChannels.ts');
  const { findClowderProjectEntry } = await import('../../../domain/clowderProjects.ts');

  const orphanAccount = { serverId: 'sorphanaccountxx' };
  const otherAccount = { serverId: 'sotheraccountxxx' };
  const newAccount = { serverId: 'snewaccountxxxxx' };
  const orphanSpace = 'porphanprojectxx';
  const otherSpace = 'potherprojectxxx';
  const otherProjectId = 'c'.repeat(32);

  assert.deepEqual(connectServerProject(orphanAccount, { projectId: PROJECT_ID, name: 'Orphan', spaceId: orphanSpace, role: 'editor' }), { ok: true, projectId: orphanSpace });
  assert.deepEqual(connectServerProject(otherAccount, { projectId: otherProjectId, name: 'Other', spaceId: otherSpace, role: 'viewer' }), { ok: true, projectId: otherSpace });

  // Only orphanAccount is missing from known accounts; its projectId is in pinnedProjectIds.
  const rebound = rebindOrphanServerProjects(newAccount.serverId, [PROJECT_ID, otherProjectId], [otherAccount]);
  assert.equal(rebound, true);

  const reg = readLocalClowderProjectsRegistry();
  const orphanEntry = findClowderProjectEntry(reg, orphanSpace);
  const otherEntry = findClowderProjectEntry(reg, otherSpace);
  assert.equal(orphanEntry?.status === 'server' && orphanEntry.project.server.serverId, newAccount.serverId);
  assert.equal(otherEntry?.status === 'server' && otherEntry.project.server.serverId, otherAccount.serverId, 'an entry whose account still exists is untouched');
});

test('UI-1 & MB-10: roleChangeChangesKey, nextKeyOwners and isSoleMember helpers', async () => {
  const { isSoleMember, nextKeyOwners, roleChangeChangesKey } = await import('../../../domain/clowderServer/members.ts');
  const me = { accountId: 'a1', username: 'olga', displayName: 'Ольга', role: 'owner' as const, addedAt: 1, hasCurrentKey: true, bound: true, fingerprint: 'fp1', me: true };
  const ed = { accountId: 'a2', username: 'ivan', displayName: 'Иван', role: 'editor' as const, addedAt: 2, hasCurrentKey: true, bound: true, fingerprint: 'fp2', me: false };
  const unnamedOwner = { accountId: 'a3', username: 'petya', displayName: 'Петя', role: 'owner' as const, addedAt: 3, hasCurrentKey: true, bound: true, fingerprint: 'fp3', me: false };
  const view = { owners: ['a1'], members: [me, ed, unnamedOwner] };

  assert.equal(roleChangeChangesKey(view, ed, 'viewer'), false);
  assert.equal(roleChangeChangesKey(view, ed, 'owner'), true);
  assert.equal(roleChangeChangesKey(view, unnamedOwner, 'owner'), true);
  assert.equal(roleChangeChangesKey(view, me, 'editor'), true);

  assert.deepEqual(nextKeyOwners(view, 'a2', 'owner').map((m) => m.accountId), ['a1', 'a2']);
  assert.deepEqual(nextKeyOwners({ owners: ['a1', 'a2'], members: [me, { ...ed, role: 'owner' }] }, 'a2', 'editor').map((m) => m.accountId), ['a1']);

  assert.equal(isSoleMember({ members: [me] }), true);
  assert.equal(isSoleMember({ members: [me, ed] }), false);
});

test('MB-7 & UI-8: acceptServerInvite treats alreadyHere for same server+project as ok and surfaces keyUpload', async () => {
  const { acceptServerInvite } = await import('./serverMembers.ts');
  const { serverAccountsStore } = await import('./serverAccountsStore.ts');
  assert.deepEqual(connectServerProject(ACCOUNT, { projectId: PROJECT_ID, name: 'Проект 2', spaceId: SPACE, role: 'editor' }), { ok: true, projectId: SPACE });
  const origCall = serverAccountsStore.call.bind(serverAccountsStore);
  serverAccountsStore.call = (async () => ({
    ok: true,
    joined: { projectId: PROJECT_ID, role: 'editor', keyVersion: 2, invitedBy: 'a1', name: 'Проект 2', spaceId: SPACE, keyError: 'key_upload' },
  })) as typeof serverAccountsStore.call;
  try {
    const res = await acceptServerInvite(ACCOUNT.serverId, 'clowder:srv:1:x');
    assert.deepEqual(res, { ok: true, projectId: SPACE, name: 'Проект 2', keyUpload: true });
  } finally {
    serverAccountsStore.call = origCall;
  }
});

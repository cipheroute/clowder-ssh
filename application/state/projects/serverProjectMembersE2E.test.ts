/**
 * Fork (clowder server, B5): the members of a server project end to end —
 * two accounts, each on its own device with its own storage and bridge,
 * against a real clowder-server on 127.0.0.1 (server-design.md 5.3, 5.4, 7):
 * an invite taken into the account of a device, a removal with the key
 * change and «Смените секреты», 403 `removed` letting the project go there
 * (everything stays personal), «Только просмотр», «Покинуть проект».
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  deviceIn,
  hostOf,
  needsGo,
  registerOn,
  round,
  setHost,
  startLocalServer,
  switchTo,
  tempRoot,
  type Device,
} from './test-support/serverDevices.ts';

const { createServerProject } = await import('../clowderServer/serverProjects.ts');
const members = await import('../clowderServer/serverMembers.ts');
const { confirmedRecipients } = await import('../../../domain/clowderServer/members.ts');
const { writeProjectSpaceMembers } = await import('./projectSpaceState.ts');
const { readLocalClowderProjectsRegistry } = await import('./projectSyncChannels.ts');
const { findClowderProjectEntry } = await import('../../../domain/clowderProjects.ts');
const { answerServerConflict, letServerVersionStandHere } = await import('./serverProjectAnswers.ts');
const { addServerProjectConflicts, readServerProjectConflicts } = await import('./serverProjectConflicts.ts');

/** True while `device` lists the project. */
const listed = (device: Device, projectId: string): boolean => {
  switchTo(device);
  return Boolean(findClowderProjectEntry(readLocalClowderProjectsRegistry(), projectId));
};

/** The project let go on `device` after a round (it runs once the round let go of the lock). */
async function untilGone(device: Device, projectId: string) {
  for (let i = 0; i < 100 && listed(device, projectId); i++) await new Promise((resolve) => setTimeout(resolve, 20));
}

/** Olga (owner, device O) with «Инфра» for her group «Infra» (h1 with a password, k1), and Petya (device P) joined by her invite. */
async function team(t: { after: (fn: () => void) => void }, role: 'editor' | 'viewer' = 'editor') {
  const server = await startLocalServer(t);
  const root = tempRoot(t);
  const o = deviceIn(root, 'O');
  const p = deviceIn(root, 'P');
  const ownerServer = await registerOn(o, server, 'olga', 'admin');
  const memberServer = await registerOn(p, server, 'petya', 'user');
  o.vault = {
    ...o.vault,
    hosts: [{ id: 'h1', label: 'web', hostname: 'web.example', port: 22, username: 'root', password: 'team-pw', group: 'Infra', tags: [], os: 'linux', identityFileId: 'k1' }],
    keys: [{ id: 'k1', label: 'deploy', type: 'ED25519', privateKey: '-----k1-----', created: 1 }],
    customGroups: ['Infra'],
  };
  switchTo(o);
  const created = await createServerProject(o.win.netcatty as never, { serverId: ownerServer }, { name: 'Инфра', groupPath: 'Infra' });
  assert.equal(created.ok, true, JSON.stringify(created));
  const projectId = (created as { projectId: string }).projectId;
  assert.ok(writeProjectSpaceMembers(projectId as never, { v: 1, keys: ['k1'], identities: [], proxyProfiles: [] }));
  assert.equal((await round(o, projectId)).status, 'pushed');
  switchTo(o);
  const invite = await members.createServerInvite(projectId as never, role);
  assert.equal(invite.ok, true, JSON.stringify(invite));
  switchTo(p);
  const inspected = await p.call('inspectCode', { text: (invite as { code: string }).code });
  assert.equal(inspected.serverId, memberServer, 'the invite goes into the account this device has');
  const joined = await members.acceptServerInvite(memberServer, (invite as { code: string }).code);
  assert.equal(joined.ok, true, JSON.stringify(joined));
  assert.equal((joined as { projectId: string }).projectId, projectId, 'the same space id on every device');
  assert.equal((await round(p, projectId)).status, 'pulled');
  assert.deepEqual([hostOf(p, 'h1')?.password, p.vault.keys.map((key) => key.id)], ['team-pw', ['k1']]);
  return { server, o, p, projectId, ownerServer, memberServer };
}

test('B5: a removal changes the key; the removed device lets the project go (its hosts stay personal); the owner gets «Смените секреты»', needsGo, async (t) => {
  const { o, p, projectId } = await team(t);
  switchTo(o);
  const view = await members.loadServerMembers(projectId as never);
  assert.equal(view.ok, true, JSON.stringify(view));
  const petya = (view as { members: Array<{ username: string; accountId: string; bound: boolean }> }).members.find((m) => m.username === 'petya')!;
  assert.equal(petya.bound, true, 'the next key reaches Petya');
  const removed = await members.removeServerMember(projectId as never, { accountId: petya.accountId, label: 'Петя' }, o.vault as never,
    confirmedRecipients((view as unknown as { members: never[] }).members, petya.accountId));
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.deepEqual((removed as { rotated: { keyVersion: number; recipients: unknown[] } }).rotated, { keyVersion: 2, recipients: [], skipped: [] });
  switchTo(o);
  const secrets = members.readSecretsToChange(projectId as never);
  assert.deepEqual(secrets?.removed, ['Петя']);
  assert.deepEqual(secrets?.items.map((item) => `${item.kind}:${item.id}`).sort(), ['hosts:h1', 'keys:k1']);

  // Petya's next round: 403 removed — the project goes there, everything stays personal.
  await assert.rejects(round(p, projectId), (error: unknown) => (error as { reason?: string }).reason === 'serverProjectRemoved');
  await untilGone(p, projectId);
  assert.equal(listed(p, projectId), false, 'the project left Petya\'s device');
  assert.deepEqual([hostOf(p, 'h1')?.group, hostOf(p, 'h1')?.password, p.vault.keys.map((key) => key.id)], ['Infra', 'team-pw', ['k1']], 'nothing removed');

  // Olga goes on under key 2.
  setHost(o, 'h1', { password: 'new-pw' });
  assert.equal((await round(o, projectId)).status, 'pushed');
  switchTo(o);
  members.dismissSecretsToChange(projectId as never);
  assert.equal(members.readSecretsToChange(projectId as never), null);
});

test('B5: removed while this device keeps rule K versions of the project — it stays until the person lets it go', needsGo, async (t) => {
  const { o, p, projectId } = await team(t);
  setHost(o, 'h1', { port: 2201 });
  await round(o, projectId);
  setHost(p, 'h1', { port: 2202 });
  await round(p, projectId);
  switchTo(p);
  assert.equal((await readServerProjectConflicts(projectId)).length, 1, 'Petya\'s port waits for an answer');
  switchTo(o);
  const view = await members.loadServerMembers(projectId as never);
  const petya = (view as { members: Array<{ username: string; accountId: string }> }).members.find((m) => m.username === 'petya')!;
  assert.equal((await members.removeServerMember(projectId as never, { accountId: petya.accountId, label: 'Петя' }, o.vault as never,
    confirmedRecipients((view as unknown as { members: never[] }).members, petya.accountId))).ok, true);
  await assert.rejects(round(p, projectId), (error: unknown) => (error as { reason?: string }).reason === 'serverProjectRemoved');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(listed(p, projectId), true, 'kept versions: the person decides');
  switchTo(p);
  assert.deepEqual(await members.leaveServerProjectHere(projectId as never), { ok: false, reason: 'keptVersions' });
  assert.deepEqual(await members.leaveServerProjectHere(projectId as never, {
    force: true,
    vault: {
      getLocalData: () => p.vault as never,
      applyResult: async (result) => { p.vault = { ...p.vault, ...(result as unknown as Partial<typeof p.vault>) }; },
    },
  }), { ok: true });
  assert.equal(listed(p, projectId), false);
  assert.equal(hostOf(p, 'h1')?.group, 'Infra');
  assert.equal(p.vault.hosts.find((h) => h.group === 'Infra_mine')?.port, 2202);
});

test('B5: «Только просмотр» — a viewer\'s edit never reaches the server; «Вернуть версию сервера» puts the server\'s version back', needsGo, async (t) => {
  const { o, p, projectId } = await team(t, 'viewer');
  setHost(p, 'h1', { label: 'mine' });
  await assert.rejects(round(p, projectId), (error: unknown) => (error as { reason?: string }).reason === 'serverReadOnly');
  await round(o, projectId);
  assert.equal(hostOf(o, 'h1')?.label, 'web', 'nothing of the viewer reached the project');
  // A change of the owner still comes to the viewer.
  setHost(o, 'h1', { port: 2222 });
  await round(o, projectId);
  await assert.rejects(round(p, projectId), (error: unknown) => (error as { reason?: string }).reason === 'serverReadOnly');
  assert.deepEqual([hostOf(p, 'h1')?.label, hostOf(p, 'h1')?.port], ['mine', 2222]);
  // «Вернуть версию сервера».
  switchTo(p);
  await letServerVersionStandHere(projectId as never);
  await round(p, projectId, { teamTake: { groupPath: 'Infra' } } as never);
  assert.deepEqual([hostOf(p, 'h1')?.label, hostOf(p, 'h1')?.port], ['web', 2222]);
  assert.equal((await round(p, projectId)).status, 'unchanged', 'nothing waits any more');
  // «Оставить мою» of a viewer: refused by the role.
  switchTo(p);
  const viewerConflict = { collection: 'hosts', key: 'h1', base: {}, local: { label: 'x' }, remote: { label: 'web' }, fields: ['label'] };
  await addServerProjectConflicts(projectId, [viewerConflict]);
  await assert.rejects(answerServerConflict(projectId as never, viewerConflict, 'keepMine', () => p.vault as never), (error: unknown) => (error as { reason?: string }).reason === 'serverReadOnly');
});

test('B5: «Покинуть проект» — the account leaves on the server, the project goes here; the owner is asked to change the key', needsGo, async (t) => {
  const { o, p, projectId } = await team(t);
  switchTo(p);
  const left = await members.leaveServerProject(projectId as never);
  assert.equal(left.ok, true, JSON.stringify(left));
  assert.equal(listed(p, projectId), false);
  assert.equal(hostOf(p, 'h1')?.password, 'team-pw', 'everything stays personal');
  switchTo(o);
  const view = await members.loadServerMembers(projectId as never);
  assert.deepEqual([(view as { rotationPending: boolean }).rotationPending, (view as { members: unknown[] }).members.length], [true, 1]);
  const rotated = await members.rotateServerProjectKey(projectId as never, confirmedRecipients((view as unknown as { members: never[] }).members));
  assert.equal(rotated.ok, true, JSON.stringify(rotated));
  assert.equal((rotated as { rotated: { keyVersion: number } }).rotated.keyVersion, 2);
  switchTo(o);
  assert.equal((await members.loadServerMembers(projectId as never) as { rotationPending: boolean }).rotationPending, false);
  setHost(o, 'h1', { label: 'web 2' });
  assert.equal((await round(o, projectId)).status, 'pushed');
});

test('B5 review W1/U2: «Покинуть проект» with this device\'s edits waiting for an answer — refused until the person confirms they go', needsGo, async (t) => {
  const { o, p, projectId } = await team(t);
  setHost(o, 'h1', { port: 2201 });
  await round(o, projectId);
  setHost(p, 'h1', { port: 2202 });
  await round(p, projectId);
  switchTo(p);
  assert.equal((await readServerProjectConflicts(projectId)).length, 1);
  assert.deepEqual(await members.leaveServerProject(projectId as never), { ok: false, error: { code: 'kept_versions' } });
  assert.equal(listed(p, projectId), true, 'nothing done: still a member here and on the server');
  switchTo(o);
  assert.equal((await members.loadServerMembers(projectId as never) as { members: unknown[] }).members.length, 2);
  switchTo(p);
  assert.equal((await members.leaveServerProject(projectId as never, { dropKept: 1 })).ok, true);
  assert.equal(listed(p, projectId), false);
});


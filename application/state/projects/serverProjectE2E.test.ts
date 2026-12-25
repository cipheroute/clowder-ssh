/**
 * Fork (clowder server, B4): a server project end to end — two devices of
 * one account, each with its own storage and its own main-process bridge,
 * against a real clowder-server on 127.0.0.1 (server-design.md 6.1–6.3, 11).
 * Every round is the real round (`runProjectSync`) through the real bridge.
 * Rounds of the two devices run one after another: the test swaps the
 * window's storage and bridge between them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  hostOf,
  makeDevice,
  needsGo,
  newHost,
  personalSync,
  round,
  setHost,
  startLocalServer,
  switchTo,
  tempRoot,
  type Device,
} from './test-support/serverDevices.ts';

const { createServerProject, connectServerProject, listServerProjects } = await import('../clowderServer/serverProjects.ts');
const { answerServerConflict, answerServerForgotProject } = await import('./serverProjectAnswers.ts');
const { readServerProjectConflicts } = await import('./serverProjectConflicts.ts');
const { writeProjectSpaceMembers } = await import('./projectSpaceState.ts');
const { addProjectRemovals } = await import('./projectRemovals.ts');
const { projectItemHash } = await import('../../../domain/projectSpaces.ts');
const { resetServerProjectManager } = await import('./serverProjectManager.ts');
const { createProjectMarksAccess } = await import('./projectOtherDevice.ts');

/**
 * The account on two devices (registered on A, logged in on B) and A's
 * project «Инфра» for its group «Infra» (h1 with its key k1), connected and
 * synced on B.
 */
async function sharedProject(t: { after: (fn: () => void) => void }) {
  const server = await startLocalServer(t);
  const tmp = tempRoot(t);
  const a = makeDevice('A', fs.mkdtempSync(path.join(tmp, 'a-')));
  const b = makeDevice('B', fs.mkdtempSync(path.join(tmp, 'b-')));

  // The account: registered on A, logged in on B.
  const setup = 'clowder:setup:1:' + Buffer.from(JSON.stringify({ url: server.url, code: server.setupCode('admin') })).toString('base64url');
  const registered = await a.call('register', { code: setup, username: 'anna', displayName: 'Анна', password: 'anna password 1', deviceName: 'A' });
  assert.equal(registered.ok, true, JSON.stringify(registered));
  const serverId = (registered.account as { serverId: string }).serverId;
  const loggedIn = await b.call('login', { url: server.url, username: 'anna', password: 'anna password 1', deviceName: 'B' });
  assert.equal(loggedIn.ok, true);
  // Each device names the server by its own local id.
  const serverIdB = (loggedIn.account as { serverId: string }).serverId;

  // A creates the project for its group «Infra» (its key listed in the project) and uploads it.
  const k1 = { id: 'k1', label: 'deploy', type: 'ED25519', privateKey: '-----k1-----', created: 1 };
  a.vault = {
    ...a.vault,
    hosts: [{ id: 'h1', label: 'web', hostname: 'web.example', port: 22, username: 'root', group: 'Infra', tags: [], os: 'linux', identityFileId: 'k1' }],
    keys: [k1],
    customGroups: ['Infra'],
  };
  switchTo(a);
  const created = await createServerProject(a.win.netcatty as never, { serverId }, { name: 'Инфра', groupPath: 'Infra' });
  assert.equal(created.ok, true, JSON.stringify(created));
  const projectId = (created as { projectId: string }).projectId;
  assert.ok(writeProjectSpaceMembers(projectId as never, { v: 1, keys: ['k1'], identities: [], proxyProfiles: [] }));
  assert.equal((await round(a, projectId)).status, 'pushed');

  // B connects from the account's list; its first round takes the group and the items.
  switchTo(b);
  const listed = await listServerProjects(b.win.netcatty as never, { serverId: serverIdB });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const listing = (listed as { projects: Array<{ projectId: string; name: string; spaceId: string; role: 'owner' }> }).projects[0];
  assert.deepEqual([listing.name, listing.spaceId, listing.role], ['Инфра', projectId, 'owner']);
  assert.deepEqual(connectServerProject({ serverId: serverIdB }, listing), { ok: true, projectId });
  assert.equal((await round(b, projectId)).status, 'pulled');
  assert.deepEqual([hostOf(b, 'h1')?.label, hostOf(b, 'h1')?.group, b.vault.keys.map((key) => key.id)], ['web', 'Infra', ['k1']]);
  return { server, a, b, serverId, serverIdB, projectId, listing, k1 };
}

test('two devices of one account share a server project: join, rule K, 409, R4, offline edits, a forgotten project', needsGo, async (t) => {
  const { a, b, serverId, projectId, listing, k1 } = await sharedProject(t);

  // Rule K: different fields of h1 on each device — both kept.
  setHost(a, 'h1', { label: 'web A' });
  assert.equal((await round(a, projectId)).status, 'pushed');
  setHost(b, 'h1', { username: 'deploy' });
  const bMerged = await round(b, projectId);
  assert.equal(bMerged.status, 'pulled');
  assert.equal(bMerged.pushedAfterPull, true);
  await round(a, projectId);
  for (const device of [a, b]) assert.deepEqual([hostOf(device, 'h1')?.label, hostOf(device, 'h1')?.username], ['web A', 'deploy'], device.name);

  // Rule K: the same field on each device — the server's version stands; B's waits for the answer.
  setHost(a, 'h1', { port: 2201 });
  await round(a, projectId);
  setHost(b, 'h1', { port: 2202 });
  await round(b, projectId);
  assert.equal(hostOf(b, 'h1')?.port, 2201);
  switchTo(b);
  const conflicts = await readServerProjectConflicts(projectId);
  assert.deepEqual(conflicts.map((c) => [c.key, c.fields, (c.local as { port: number }).port]), [['h1', ['port'], 2202]]);
  assert.equal(await answerServerConflict(projectId as never, conflicts[0], 'keepMine', () => b.vault as never), 'done');
  await round(b, projectId);
  await round(a, projectId);
  for (const device of [a, b]) assert.equal(hostOf(device, 'h1')?.port, 2202, device.name);
  switchTo(b);
  assert.deepEqual(await readServerProjectConflicts(projectId), []);

  // 409: A changes h1 on the server between B's pull and B's upload; B merges by rule K and sends once more.
  b.beforePush = async () => {
    const pulled = await a.call('projectPull', { serverId, projectId: listing.projectId, since: 0 });
    const current = (pulled.items as Array<{ kind: string; key: string; revision: number; data: Record<string, unknown> }>)
      .filter((item) => item.kind === 'hosts' && item.key === 'h1').at(-1)!;
    const pushed = await a.call('projectPush', { serverId, projectId: listing.projectId, ops: [
      { op: 'put', kind: 'hosts', key: 'h1', baseRevision: current.revision, data: { ...current.data, tags: ['prod'] } },
    ] });
    assert.equal(pushed.ok, true);
  };
  setHost(b, 'h1', { label: 'web B' });
  const raced = await round(b, projectId);
  assert.equal(raced.mergedTeamChanges, true, 'the merge of the retry was applied here');
  assert.deepEqual([hostOf(b, 'h1')?.label, hostOf(b, 'h1')?.tags], ['web B', ['prod']]);
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.label, hostOf(a, 'h1')?.tags], ['web B', ['prod']]);

  // Rule K for a key too: A renames it, B replaces its private part — both kept.
  const keyOf = (device: Device) => device.vault.keys.find((key) => key.id === 'k1');
  a.vault = { ...a.vault, keys: a.vault.keys.map((key) => (key.id === 'k1' ? { ...key, label: 'deploy A' } : key)) };
  await round(a, projectId);
  b.vault = { ...b.vault, keys: b.vault.keys.map((key) => (key.id === 'k1' ? { ...key, privateKey: '-----k1 rotated-----' } : key)) };
  await round(b, projectId);
  await round(a, projectId);
  for (const device of [a, b]) assert.deepEqual([keyOf(device)?.label, keyOf(device)?.privateKey], ['deploy A', '-----k1 rotated-----'], device.name);
  const keptK1 = { ...k1, label: 'deploy A', privateKey: '-----k1 rotated-----' };

  // R4: A removes the project's key for everyone; B loses it too.
  a.vault = { ...a.vault, keys: [], hosts: a.vault.hosts.map((host) => ({ ...host, identityFileId: undefined })) };
  switchTo(a);
  assert.ok(addProjectRemovals(projectId, [{ kind: 'keys', id: 'k1', at: Date.now(), hash: projectItemHash('keys', keptK1 as never), pushed: false }]));
  await round(a, projectId);
  await round(b, projectId);
  assert.deepEqual(b.vault.keys, []);
  assert.equal(hostOf(b, 'h1')?.identityFileId, undefined);

  // Offline: the edit stays here and goes up once the server answers again.
  b.offline = true;
  setHost(b, 'h1', { label: 'offline edit' });
  await assert.rejects(round(b, projectId));
  assert.equal(hostOf(b, 'h1')?.label, 'offline edit');
  b.offline = false;
  await round(b, projectId);
  await round(a, projectId);
  assert.equal(hostOf(a, 'h1')?.label, 'offline edit');

  // С1: the server B knew is gone (another instance id): a question, nothing removed; «Взять версию сервера».
  const mirrorKey = `clowder_project_v1:${projectId}::server_mirror_v1`;
  const mirror = JSON.parse(b.storage.getItem(mirrorKey)!);
  b.storage.setItem(mirrorKey, JSON.stringify({ ...mirror, instanceId: 'f'.repeat(32) }));
  await assert.rejects(round(b, projectId), (error: unknown) => (error as { reason?: string }).reason === 'serverForgotProject');
  assert.ok(hostOf(b, 'h1'), 'nothing was removed');
  switchTo(b);
  await answerServerForgotProject(projectId as never, 'takeServer');
  const after = await round(b, projectId);
  assert.notEqual(after.status, 'skipped');
  assert.equal(hostOf(b, 'h1')?.label, 'offline edit');
});

// --- Independent review of B4 (cloud, 884ee69) -------------------------------------

test('LEAK-1: an item a mark 3.22 holds — merged by rule K here, nothing of it leaves before the answer', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  setHost(a, 'h1', { port: 2201 });
  assert.equal((await round(a, projectId)).status, 'pushed');
  // B's laptop changed h1 (its label and the same port, differently); B's personal sync brought it.
  await personalSync(b, () => setHost(b, 'h1', { label: 'from laptop', port: 2299 }));
  await round(b, projectId);
  await round(b, projectId);
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.label, hostOf(a, 'h1')?.port], ['web', 2201], 'nothing of the held edit reached the project');
  assert.deepEqual([hostOf(b, 'h1')?.label, hostOf(b, 'h1')?.port], ['from laptop', 2201], 'merged here: the server\'s port stands');
  switchTo(b);
  const [kept] = await readServerProjectConflicts(projectId);
  assert.deepEqual([kept?.fields, (kept?.local as { port?: number } | undefined)?.port], [['port'], 2299], 'the laptop\'s port is kept for the answer');
  assert.equal(await answerServerConflict(projectId as never, kept, 'keepMine', () => b.vault as never), 'held', 'the mark is answered first');
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.label, hostOf(a, 'h1')?.port], ['web', 2201]);
});

test('DL-1: a 409 merge whose apply failed, or the app quit before it, sends no old version over the others\' edits and removes nothing', needsGo, async (t) => {
  const { a, b, serverId, projectId, listing } = await sharedProject(t);
  const agreementKey = `clowder_project_local_v1:${projectId}::team_sync_agreement_v1`;
  for (const quit of [false, true]) {
    const tag = quit ? 'quit' : 'failed';
    // Between B's pull and B's upload, A tags h1 and adds a host on the server.
    b.beforePush = async () => {
      const pulled = await a.call('projectPull', { serverId, projectId: listing.projectId, since: 0 });
      const current = (pulled.items as Array<{ kind: string; key: string; revision: number; data: Record<string, unknown> }>)
        .filter((item) => item.kind === 'hosts' && item.key === 'h1').at(-1)!;
      const pushed = await a.call('projectPush', { serverId, projectId: listing.projectId, ops: [
        { op: 'put', kind: 'hosts', key: 'h1', baseRevision: current.revision, data: { ...current.data, tags: [tag] } },
        { op: 'put', kind: 'hosts', key: `h-${tag}`, baseRevision: 0, data: newHost(`h-${tag}`) },
      ] });
      assert.equal(pushed.ok, true, JSON.stringify(pushed));
    };
    setHost(b, 'h1', { label: `B ${tag}` });
    const agreed = b.storage.getItem(agreementKey);
    b.failApplies = 1;
    await assert.rejects(round(b, projectId), /vault import failed/);
    assert.equal(hostOf(b, 'h1')?.label, `B ${tag}`);
    if (quit) {
      // The app quit right after the retry: the agreement as it was, a new manager.
      b.storage.setItem(agreementKey, agreed!);
      resetServerProjectManager();
    }
    await round(b, projectId);
    await round(a, projectId);
    for (const device of [a, b]) {
      assert.deepEqual([hostOf(device, 'h1')?.label, hostOf(device, 'h1')?.tags], [`B ${tag}`, [tag]], `${tag}: ${device.name}`);
      assert.ok(hostOf(device, `h-${tag}`), `${tag}: ${device.name} keeps the host A added`);
    }
  }
});

test('DL-3: «Загрузить мою копию» sends this device\'s versions and removes nothing on the server this device did not remove', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  // The server B knew is "gone" (another instance id); meanwhile A adds h3 there, B adds h2 and edits h1 here.
  const mirrorKey = `clowder_project_v1:${projectId}::server_mirror_v1`;
  b.storage.setItem(mirrorKey, JSON.stringify({ ...JSON.parse(b.storage.getItem(mirrorKey)!), instanceId: 'f'.repeat(32) }));
  a.vault = { ...a.vault, hosts: [...a.vault.hosts, newHost('h3')] };
  assert.equal((await round(a, projectId)).status, 'pushed');
  b.vault = { ...b.vault, hosts: [...b.vault.hosts, newHost('h2')] };
  setHost(b, 'h1', { label: 'B version' });
  await assert.rejects(round(b, projectId), (error: unknown) => (error as { reason?: string }).reason === 'serverForgotProject');
  switchTo(b);
  await answerServerForgotProject(projectId as never, 'uploadMine');
  await round(b, projectId);
  await round(b, projectId);
  await round(a, projectId);
  assert.deepEqual(a.vault.hosts.map((host) => host.id).sort(), ['h1', 'h2', 'h3'], 'h3 stays on the server');
  assert.equal(hostOf(a, 'h1')?.label, 'B version', 'my versions went up');
  assert.ok(hostOf(b, 'h3'), 'what the server has and this device had not came here');
});

test('DL-5: a kept rule K version that cannot be stored stops the round before anything is applied', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  setHost(a, 'h1', { port: 2201 });
  await round(a, projectId);
  setHost(b, 'h1', { port: 2202 });
  const conflictsKey = `clowder_project_local_v1:${projectId}::server_conflicts_v1`;
  b.storage.failing.add(conflictsKey);
  const failed = await round(b, projectId).then(() => null, (error: unknown) => error);
  assert.ok(failed, 'the round did not go through');
  assert.equal(hostOf(b, 'h1')?.port, 2202, 'my version is still here');
  b.storage.failing.delete(conflictsKey);
  await round(b, projectId);
  assert.equal(hostOf(b, 'h1')?.port, 2201);
  switchTo(b);
  assert.deepEqual((await readServerProjectConflicts(projectId)).map((c) => (c.local as { port: number }).port), [2202]);
});

test('LEAK-2: «Оставить мою» sends nothing for an item a mark 3.22 holds, or one gone from the project here', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  setHost(a, 'h1', { port: 2201 });
  await round(a, projectId);
  setHost(b, 'h1', { port: 2202 });
  await round(b, projectId);
  switchTo(b);
  const [conflict] = await readServerProjectConflicts(projectId);
  assert.equal((conflict?.local as { port?: number } | undefined)?.port, 2202);
  // B's laptop renamed h1 meanwhile (a mark 3.22): the kept port waits for that answer first.
  await personalSync(b, () => setHost(b, 'h1', { label: 'from laptop' }));
  assert.equal(await answerServerConflict(projectId as never, conflict, 'keepMine', () => b.vault as never), 'held');
  assert.equal((await readServerProjectConflicts(projectId)).length, 1, 'the card stays');
  // h1 moved out of the project here: nothing goes, the card goes.
  setHost(b, 'h1', { group: 'Личное' });
  assert.equal(await answerServerConflict(projectId as never, conflict, 'keepMine', () => b.vault as never), 'done');
  assert.deepEqual(await readServerProjectConflicts(projectId), []);
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.port, hostOf(a, 'h1')?.label], [2201, 'web'], 'nothing of B\'s went up');
});

// --- The check of the fixes (review 2) ---------------------------------------------

test('LEAK-1 (review 2): after «Отправить в проект» the held item goes merged by rule K — a teammate\'s edit of another field stays', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  setHost(a, 'h1', { port: 2201 });
  await round(a, projectId);
  await personalSync(b, () => setHost(b, 'h1', { label: 'from laptop' }));
  await round(b, projectId);
  await round(b, projectId);
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.label, hostOf(a, 'h1')?.port], ['web', 2201], 'nothing left before the answer');
  switchTo(b);
  const marks = createProjectMarksAccess(projectId as never).read().marks
    .filter((mark) => mark.what !== 'removed')
    .map(({ kind, id, what, hash, at }) => ({ kind, id, what, hash, at }));
  assert.deepEqual(marks.map((mark) => `${mark.kind}:${mark.id}`), ['hosts:h1'], 'h1 still waits for the answer');
  await round(b, projectId, { teamOtherDevice: { groupPath: 'Infra', action: 'send', marks } } as never);
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.label, hostOf(a, 'h1')?.port], ['from laptop', 2201], 'my label went up, A\'s port stayed');
});

test('DL-4 (review 2): «Оставить мою» after the server changed the field again and this device edited it since — that newest edit wins, the card goes', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  setHost(a, 'h1', { port: 2201 });
  await round(a, projectId);
  setHost(b, 'h1', { port: 2202 });
  await round(b, projectId);
  switchTo(b);
  const [conflict] = await readServerProjectConflicts(projectId);
  // A changes the port again; B's round takes it; then B edits the port here.
  setHost(a, 'h1', { port: 2203 });
  await round(a, projectId);
  await round(b, projectId);
  assert.equal(hostOf(b, 'h1')?.port, 2203);
  setHost(b, 'h1', { port: 2299 });
  switchTo(b);
  assert.equal(await answerServerConflict(projectId as never, conflict, 'keepMine', () => b.vault as never), 'done');
  assert.deepEqual(await readServerProjectConflicts(projectId), []);
  await round(b, projectId);
  await round(a, projectId);
  for (const device of [a, b]) assert.equal(hostOf(device, 'h1')?.port, 2299, device.name);
});

// --- The check of e35ae3b (cloud) ----------------------------------------------------

const heldMarks = (projectId: string) => createProjectMarksAccess(projectId as never).read().marks
  .filter((mark) => mark.what !== 'removed')
  .map(({ kind, id, what, hash, at }) => ({ kind, id, what, hash, at }));

const setKeys = (device: Device, patch: Record<string, unknown>) => {
  device.vault = { ...device.vault, keys: device.vault.keys.map((key) => ({ ...key, ...patch })) };
};

test('F1: rule K put the server\'s value into a held item — the mark stays, «Оставить мою» sends nothing before the answer 3.22 (host password, key)', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  setHost(a, 'h1', { password: 'team-pass' });
  setKeys(a, { privateKey: '-----team-----' });
  assert.equal((await round(a, projectId)).status, 'pushed');
  // B's personal sync brings the laptop's own password of h1 and its own k1.
  await personalSync(b, () => {
    setHost(b, 'h1', { password: 'MY-PERSONAL-SECRET' });
    setKeys(b, { privateKey: '-----MY-KEY-----' });
  });
  await round(b, projectId);
  assert.deepEqual([hostOf(b, 'h1')?.password, b.vault.keys[0]?.privateKey], ['team-pass', '-----team-----'], 'the server\'s values stand here');
  // Any later round: the vault equals the project now.
  await round(b, projectId);
  switchTo(b);
  const kept = await readServerProjectConflicts(projectId);
  assert.deepEqual(kept.map((conflict) => `${conflict.collection}:${conflict.key}:${conflict.fields.join()}`).sort(), ['hosts:h1:password', 'keys:k1:privateKey']);
  for (const conflict of kept) {
    assert.equal(await answerServerConflict(projectId as never, conflict, 'keepMine', () => b.vault as never), 'held', conflict.collection);
  }
  await round(b, projectId);
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.password, a.vault.keys[0]?.privateKey], ['team-pass', '-----team-----'], 'nothing of the laptop reached the project');
  switchTo(b);
  assert.equal((await readServerProjectConflicts(projectId)).length, 2, 'the cards stay');
  assert.deepEqual(heldMarks(projectId).map((mark) => `${mark.kind}:${mark.id}`).sort(), ['hosts:h1', 'keys:k1'], 'both still wait for the answer 3.22');
});

test('F1: a kept version born of a held item waits for the answer 3.22 even without its mark; after «Отправить в проект» «Оставить мою» sends it', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  setHost(a, 'h1', { password: 'team-pass' });
  await round(a, projectId);
  await personalSync(b, () => setHost(b, 'h1', { password: 'MY-PERSONAL-SECRET' }));
  await round(b, projectId);
  switchTo(b);
  const [kept] = await readServerProjectConflicts(projectId);
  assert.equal((kept?.local as { password?: string } | undefined)?.password, 'MY-PERSONAL-SECRET');
  // The mark goes some other way (as the bug of e35ae3b did): the card still waits for the answer.
  const access = createProjectMarksAccess(projectId as never);
  const stored = access.read();
  assert.ok(access.write([], []));
  assert.equal(await answerServerConflict(projectId as never, kept, 'keepMine', () => b.vault as never), 'heldClosed');
  assert.ok(access.write(stored.marks, stored.takenBack));
  // The answer 3.22: «Отправить в проект» (the merged h1 equals the project's).
  await round(b, projectId, { teamOtherDevice: { groupPath: 'Infra', action: 'send', marks: heldMarks(projectId) } } as never);
  switchTo(b);
  assert.deepEqual(heldMarks(projectId), []);
  assert.equal(await answerServerConflict(projectId as never, kept, 'keepMine', () => b.vault as never), 'done');
  await round(b, projectId);
  await round(a, projectId);
  assert.equal(hostOf(a, 'h1')?.password, 'MY-PERSONAL-SECRET', 'sent after both answers');
  assert.equal(hostOf(b, 'h1')?.password, 'MY-PERSONAL-SECRET');
});

test('F2: a 409 in a round with a held item — rule K merges it into the retry\'s merge; after «Отправить в проект» the teammate\'s edit stays', needsGo, async (t) => {
  const { a, b, serverId, projectId, listing } = await sharedProject(t);
  a.vault = { ...a.vault, hosts: [...a.vault.hosts, newHost('h2')] };
  await round(a, projectId);
  await round(b, projectId);
  await personalSync(b, () => setHost(b, 'h1', { password: 'MY-PERSONAL-SECRET' }));
  setHost(b, 'h2', { label: 'B h2' });
  // Between B's pull and B's upload, A tags h1 and changes h2's port on the server.
  b.beforePush = async () => {
    const pulled = await a.call('projectPull', { serverId, projectId: listing.projectId, since: 0 });
    const latest = (key: string) => (pulled.items as Array<{ kind: string; key: string; revision: number; data: Record<string, unknown> }>)
      .filter((item) => item.kind === 'hosts' && item.key === key).at(-1)!;
    const pushed = await a.call('projectPush', { serverId, projectId: listing.projectId, ops: [
      { op: 'put', kind: 'hosts', key: 'h1', baseRevision: latest('h1').revision, data: { ...latest('h1').data, tags: ['prod'] } },
      { op: 'put', kind: 'hosts', key: 'h2', baseRevision: latest('h2').revision, data: { ...latest('h2').data, port: 2202 } },
    ] });
    assert.equal(pushed.ok, true, JSON.stringify(pushed));
  };
  await round(b, projectId);
  assert.equal(b.beforePush, null, 'the upload met the 409');
  assert.deepEqual([hostOf(b, 'h1')?.password, hostOf(b, 'h1')?.tags], ['MY-PERSONAL-SECRET', ['prod']], 'merged here by rule K');
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.password, hostOf(a, 'h1')?.tags], [undefined, ['prod']], 'nothing of the held h1 left');
  assert.deepEqual([hostOf(a, 'h2')?.label, hostOf(a, 'h2')?.port], ['B h2', 2202]);
  switchTo(b);
  assert.deepEqual(heldMarks(projectId).map((mark) => `${mark.kind}:${mark.id}`), ['hosts:h1'], 'h1 still waits for the answer');
  await round(b, projectId, { teamOtherDevice: { groupPath: 'Infra', action: 'send', marks: heldMarks(projectId) } } as never);
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.password, hostOf(a, 'h1')?.tags], ['MY-PERSONAL-SECRET', ['prod']], 'A\'s tags stayed');
});

test('F2: a clash of a held item in the 409 merge — the server\'s value stands, the other device\'s waits for the answer 3.22', needsGo, async (t) => {
  const { a, b, serverId, projectId, listing } = await sharedProject(t);
  a.vault = { ...a.vault, hosts: [...a.vault.hosts, newHost('h2')] };
  await round(a, projectId);
  await round(b, projectId);
  await personalSync(b, () => setHost(b, 'h1', { password: 'MY-PERSONAL-SECRET' }));
  setHost(b, 'h2', { label: 'B h2' });
  b.beforePush = async () => {
    const pulled = await a.call('projectPull', { serverId, projectId: listing.projectId, since: 0 });
    const latest = (key: string) => (pulled.items as Array<{ kind: string; key: string; revision: number; data: Record<string, unknown> }>)
      .filter((item) => item.kind === 'hosts' && item.key === key).at(-1)!;
    const pushed = await a.call('projectPush', { serverId, projectId: listing.projectId, ops: [
      { op: 'put', kind: 'hosts', key: 'h1', baseRevision: latest('h1').revision, data: { ...latest('h1').data, password: 'team-pass', tags: ['prod'] } },
      { op: 'put', kind: 'hosts', key: 'h2', baseRevision: latest('h2').revision, data: { ...latest('h2').data, port: 2202 } },
    ] });
    assert.equal(pushed.ok, true, JSON.stringify(pushed));
  };
  await round(b, projectId);
  assert.deepEqual([hostOf(b, 'h1')?.password, hostOf(b, 'h1')?.tags], ['team-pass', ['prod']]);
  switchTo(b);
  const [kept] = await readServerProjectConflicts(projectId);
  assert.deepEqual([kept?.key, kept?.fields, (kept?.local as { password?: string } | undefined)?.password, kept?.held], ['h1', ['password'], 'MY-PERSONAL-SECRET', true]);
  assert.deepEqual(heldMarks(projectId).map((mark) => `${mark.kind}:${mark.id}`), ['hosts:h1']);
  await round(b, projectId);
  switchTo(b);
  assert.equal(await answerServerConflict(projectId as never, kept, 'keepMine', () => b.vault as never), 'held');
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.password, hostOf(a, 'h1')?.tags], ['team-pass', ['prod']]);
});

// --- B5 review (independent check of 47055d1): marks 3.22 and rule K --------------------------------

test('B5 review M1: a teammate\'s edit of another field pulled into a held item is no edit here — the mark stays, «Оставить мою» sends nothing', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  setHost(a, 'h1', { password: 'team-pass' });
  await round(a, projectId);
  await personalSync(b, () => setHost(b, 'h1', { password: 'MY-PERSONAL-SECRET' }));
  await round(b, projectId);
  // The teammate renames h1; B's rounds pull it (no rule K: only the server changed the label).
  setHost(a, 'h1', { label: 'web renamed' });
  await round(a, projectId);
  await round(b, projectId);
  await round(b, projectId);
  assert.deepEqual([hostOf(b, 'h1')?.label, hostOf(b, 'h1')?.password], ['web renamed', 'team-pass']);
  switchTo(b);
  assert.deepEqual(heldMarks(projectId).map((mark) => `${mark.kind}:${mark.id}`), ['hosts:h1'], 'still waits for the answer 3.22');
  const [kept] = await readServerProjectConflicts(projectId);
  assert.equal(await answerServerConflict(projectId as never, kept, 'keepMine', () => b.vault as never), 'held');
  await round(a, projectId);
  assert.equal(hostOf(a, 'h1')?.password, 'team-pass', 'the laptop\'s password never reached the project');
});

test('B5 review M3: a second clash of a held item keeps the other device\'s value of the first one in the card', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  setHost(a, 'h1', { password: 'team-pass' });
  await round(a, projectId);
  await personalSync(b, () => setHost(b, 'h1', { label: 'from laptop', password: 'MY-PERSONAL-SECRET' }));
  await round(b, projectId);
  switchTo(b);
  assert.deepEqual((await readServerProjectConflicts(projectId)).map((c) => c.fields), [['password']]);
  // The teammate renames h1: a clash on the label too.
  setHost(a, 'h1', { label: 'A label' });
  await round(a, projectId);
  await round(b, projectId);
  switchTo(b);
  const cards = await readServerProjectConflicts(projectId);
  assert.equal(cards.length, 1);
  assert.deepEqual([...cards[0].fields].sort(), ['label', 'password']);
  const local = cards[0].local as { label?: string; password?: string };
  assert.deepEqual([local.label, local.password], ['from laptop', 'MY-PERSONAL-SECRET'], 'nothing of the laptop is lost');
  assert.equal(cards[0].held, true);
});

// --- B5 review, check of the fixes (006a1e5): marks 3.22 and rule K ---------------------------------

test('B5 recheck M1: an edit here while a 409 upload is on its way is this device\'s edit — the item is let go and the edit goes', needsGo, async (t) => {
  const { a, b, serverId, projectId, listing } = await sharedProject(t);
  a.vault = { ...a.vault, hosts: [...a.vault.hosts, newHost('h2')] };
  await round(a, projectId);
  await round(b, projectId);
  await personalSync(b, () => setHost(b, 'h1', { label: 'from laptop' }));
  await round(b, projectId);
  setHost(b, 'h2', { label: 'B h2' });
  b.beforePush = async () => {
    const pulled = await a.call('projectPull', { serverId, projectId: listing.projectId, since: 0 });
    const h2 = (pulled.items as Array<{ kind: string; key: string; revision: number; data: Record<string, unknown> }>)
      .filter((item) => item.kind === 'hosts' && item.key === 'h2').at(-1)!;
    assert.equal((await a.call('projectPush', { serverId, projectId: listing.projectId, ops: [
      { op: 'put', kind: 'hosts', key: 'h2', baseRevision: h2.revision, data: { ...h2.data, port: 2202 } },
    ] })).ok, true);
    setHost(b, 'h1', { password: 'TYPED-HERE' }); // the person's own edit, made here meanwhile
  };
  await round(b, projectId);
  assert.equal(b.beforePush, null, 'the upload met the 409');
  await round(b, projectId);
  await round(b, projectId);
  await round(a, projectId);
  switchTo(b);
  assert.deepEqual([heldMarks(projectId), hostOf(a, 'h1')?.password], [[], 'TYPED-HERE']);
});

test('B5 recheck M3: a merged card still asks again about a field the server changed after its first clash (DL-4)', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  setHost(a, 'h1', { password: 'team-pass' });
  await round(a, projectId);
  await personalSync(b, () => setHost(b, 'h1', { label: 'from laptop', password: 'MY-PERSONAL-SECRET' }));
  await round(b, projectId);
  setHost(a, 'h1', { password: 'team-pass-2' });
  await round(a, projectId);
  await round(b, projectId);
  setHost(a, 'h1', { label: 'teammate label' });
  await round(a, projectId);
  await round(b, projectId);
  switchTo(b);
  assert.deepEqual([...(await readServerProjectConflicts(projectId))[0].fields].sort(), ['label', 'password']);
  await round(b, projectId, { teamOtherDevice: { groupPath: 'Infra', action: 'send', marks: heldMarks(projectId) } } as never);
  switchTo(b);
  const [card] = await readServerProjectConflicts(projectId);
  assert.equal((card.remote as { password?: string }).password, 'team-pass', 'the server version the password clashed with');
  assert.equal(await answerServerConflict(projectId as never, card, 'keepMine', () => b.vault as never), 'changed');
  await round(b, projectId);
  await round(a, projectId);
  assert.equal(hostOf(a, 'h1')?.password, 'team-pass-2', 'the teammate\'s newer password stays');
});

test('B5 recheck M2: after the closed question, a value typed here that clashes again is this device\'s own — «Оставить мою» sends it', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  setHost(a, 'h1', { password: 'team-pass' });
  await round(a, projectId);
  await personalSync(b, () => setHost(b, 'h1', { password: 'MY-PERSONAL-SECRET' }));
  await round(b, projectId);
  switchTo(b);
  const [kept] = await readServerProjectConflicts(projectId);
  // loss-2: a stale personal merge brings the laptop's version back; the round undoes it.
  await personalSync(b, () => setHost(b, 'h1', { password: 'MY-PERSONAL-SECRET' }));
  await round(b, projectId);
  await round(b, projectId);
  switchTo(b);
  assert.deepEqual(heldMarks(projectId), []);
  assert.equal(await answerServerConflict(projectId as never, kept, 'keepMine', () => b.vault as never), 'heldClosed');
  setHost(b, 'h1', { password: 'TYPED-HERE' });
  setHost(a, 'h1', { password: 'teammate-new' });
  await round(a, projectId);
  await round(b, projectId);
  switchTo(b);
  // Two cards of h1 now: the other device's value (waits) and this device's own edit (its own card).
  const cards = await readServerProjectConflicts(projectId);
  assert.deepEqual(cards.map((c) => [(c.local as { password?: string }).password, c.held ?? false]).sort(), [['MY-PERSONAL-SECRET', true], ['TYPED-HERE', false]]);
  const card = cards.find((c) => !c.held)!;
  assert.equal(await answerServerConflict(projectId as never, card, 'keepMine', () => b.vault as never), 'done');
  await round(b, projectId);
  await round(a, projectId);
  assert.equal(hostOf(a, 'h1')?.password, 'TYPED-HERE');
});

// --- B5 review, second check of the fixes (10a2ade) ---------------------------------------------

type PulledItems = Array<{ kind: string; key: string; revision: number; data: Record<string, unknown> }>;

/** In the window between B's pull and B's upload, A pushes these changes (h2's port makes the 409). */
const teammateDuringUpload = (a: Device, serverId: string, projectId: string, patches: Record<string, Record<string, unknown>>, after?: () => unknown) => async () => {
  const pulled = await a.call('projectPull', { serverId, projectId, since: 0 });
  const latest = (key: string) => (pulled.items as PulledItems).filter((item) => item.kind === 'hosts' && item.key === key).at(-1)!;
  const pushed = await a.call('projectPush', { serverId, projectId, ops: Object.entries(patches).map(([key, patch]) => (
    { op: 'put', kind: 'hosts', key, baseRevision: latest(key).revision, data: { ...latest(key).data, ...patch } }
  )) });
  assert.equal(pushed.ok, true, JSON.stringify(pushed));
  await after?.();
};

test('B5 recheck 2 M1: a held clash and a 409 in one round — the mark followed in the pull still holds the item, nothing of the laptop leaves', needsGo, async (t) => {
  const { a, b, serverId, projectId, listing } = await sharedProject(t);
  a.vault = { ...a.vault, hosts: [...a.vault.hosts, newHost('h2')] };
  await round(a, projectId);
  await round(b, projectId);
  setHost(a, 'h1', { password: 'team-pass' });
  await round(a, projectId);
  await personalSync(b, () => setHost(b, 'h1', { password: 'MY-PERSONAL-SECRET' }));
  setHost(b, 'h2', { label: 'B h2' });
  b.beforePush = teammateDuringUpload(a, serverId, listing.projectId, { h2: { port: 2202 }, h1: { username: 'teammate-user' } });
  await round(b, projectId);
  assert.equal(b.beforePush, null, 'the upload met the 409');
  await round(b, projectId);
  await round(b, projectId);
  switchTo(b);
  assert.deepEqual(heldMarks(projectId).map((m) => m.id), ['h1']);
  const held = (await readServerProjectConflicts(projectId)).find((c) => c.held)!;
  assert.equal((held.local as { password?: string }).password, 'MY-PERSONAL-SECRET');
  assert.equal(await answerServerConflict(projectId as never, held, 'keepMine', () => b.vault as never), 'held');
  await round(b, projectId);
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.password, hostOf(a, 'h1')?.username], ['team-pass', 'teammate-user']);
});

test('B5 recheck 2 M1: the pull changed a held item and the same round met a 409 — after «Отправить в проект» the teammate\'s second edit stays', needsGo, async (t) => {
  const { a, b, serverId, projectId, listing } = await sharedProject(t);
  a.vault = { ...a.vault, hosts: [...a.vault.hosts, newHost('h2')] };
  await round(a, projectId);
  await round(b, projectId);
  await personalSync(b, () => setHost(b, 'h1', { label: 'from laptop' }));
  await round(b, projectId);
  setHost(a, 'h1', { port: 2201 });
  await round(a, projectId);
  setHost(b, 'h2', { label: 'B h2' });
  b.beforePush = teammateDuringUpload(a, serverId, listing.projectId, { h2: { port: 2202 }, h1: { username: 'teammate-user' } });
  await round(b, projectId);
  assert.equal(b.beforePush, null, 'the upload met the 409');
  assert.deepEqual([hostOf(b, 'h1')?.label, hostOf(b, 'h1')?.port, hostOf(b, 'h1')?.username], ['from laptop', 2201, 'teammate-user']);
  await round(b, projectId);
  switchTo(b);
  await round(b, projectId, { teamOtherDevice: { groupPath: 'Infra', action: 'send', marks: heldMarks(projectId) } } as never);
  await round(b, projectId);
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.label, hostOf(a, 'h1')?.port, hostOf(a, 'h1')?.username], ['from laptop', 2201, 'teammate-user']);
});

test('B5 recheck 2 M1: a held item edited here during a 409 upload while a teammate edits another field of it — both edits stay', needsGo, async (t) => {
  const { a, b, serverId, projectId, listing } = await sharedProject(t);
  a.vault = { ...a.vault, hosts: [...a.vault.hosts, newHost('h2')] };
  await round(a, projectId);
  await round(b, projectId);
  await personalSync(b, () => setHost(b, 'h1', { label: 'from laptop' }));
  await round(b, projectId);
  setHost(b, 'h2', { label: 'B h2' });
  b.beforePush = teammateDuringUpload(a, serverId, listing.projectId, { h2: { port: 2202 }, h1: { port: 2201 } },
    () => setHost(b, 'h1', { password: 'TYPED-HERE' }));
  await round(b, projectId);
  assert.equal(b.beforePush, null, 'the upload met the 409');
  await round(b, projectId);
  await round(b, projectId);
  await round(a, projectId);
  await round(b, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.port, hostOf(a, 'h1')?.password, hostOf(b, 'h1')?.port], [2201, 'TYPED-HERE', 2201]);
});

test('B5 recheck 2 M3: «Оставить мою» after the server took one of the card\'s values — the other one goes, no endless «changed»', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  setHost(a, 'h1', { label: 'team label', password: 'team-pass' });
  await round(a, projectId);
  await personalSync(b, () => setHost(b, 'h1', { label: 'from laptop', password: 'MY-PERSONAL-SECRET' }));
  await round(b, projectId);
  switchTo(b);
  await round(b, projectId, { teamOtherDevice: { groupPath: 'Infra', action: 'send', marks: heldMarks(projectId) } } as never);
  setHost(a, 'h1', { label: 'from laptop' });
  await round(a, projectId);
  await round(b, projectId);
  const outcomes: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    switchTo(b);
    const [card] = await readServerProjectConflicts(projectId);
    if (!card) break;
    outcomes.push(await answerServerConflict(projectId as never, card, 'keepMine', () => b.vault as never));
    if (outcomes.at(-1) === 'done') break;
  }
  await round(b, projectId);
  await round(a, projectId);
  assert.equal(outcomes.at(-1), 'done', JSON.stringify(outcomes));
  assert.equal(hostOf(a, 'h1')?.password, 'MY-PERSONAL-SECRET');
});

test('B5 recheck 2 M1: the laptop\'s change of a held item lands while the upload meets a 409 — still held, the teammate\'s field stays through «Отправить в проект»', needsGo, async (t) => {
  const { a, b, serverId, projectId, listing } = await sharedProject(t);
  a.vault = { ...a.vault, hosts: [...a.vault.hosts, newHost('h2')] };
  await round(a, projectId);
  await round(b, projectId);
  await personalSync(b, () => setHost(b, 'h1', { label: 'from laptop' }));
  await round(b, projectId);
  setHost(b, 'h2', { label: 'B h2' });
  b.beforePush = teammateDuringUpload(a, serverId, listing.projectId, { h2: { port: 2202 }, h1: { port: 2201 } },
    () => personalSync(b, () => setHost(b, 'h1', { password: 'LAPTOP-SECRET' })));
  await round(b, projectId);
  assert.equal(b.beforePush, null, 'the upload met the 409');
  switchTo(b);
  assert.deepEqual([heldMarks(projectId).map((m) => m.id), hostOf(b, 'h1')?.port, hostOf(b, 'h1')?.password], [['h1'], 2201, 'LAPTOP-SECRET']);
  await round(b, projectId);
  switchTo(b);
  await round(b, projectId, { teamOtherDevice: { groupPath: 'Infra', action: 'send', marks: heldMarks(projectId) } } as never);
  await round(b, projectId);
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.port, hostOf(a, 'h1')?.password], [2201, 'LAPTOP-SECRET']);
});

// --- B5 review, third check (the second check's fixes) -----------------------------------------

const cardsHere = async (projectId: string) => (await readServerProjectConflicts(projectId))
  .map((card) => ({ held: Boolean(card.held), fields: card.fields, local: card.local as Record<string, unknown> }));

test('B5 recheck 3 P1: «Оставить мою» on a card of the other device\'s version asked again — this device\'s own card of the item stays', needsGo, async (t) => {
  const { a, b, projectId } = await sharedProject(t);
  setHost(a, 'h1', { password: 'team-pass' });
  await round(a, projectId);
  await personalSync(b, () => setHost(b, 'h1', { password: 'LAPTOP-SECRET' }));
  await round(b, projectId);
  // A password typed here lets go of the hold; the teammate changes it too: a card of this device's own.
  setHost(b, 'h1', { password: 'TYPED-HERE' });
  setHost(a, 'h1', { password: 'teammate-new' });
  await round(a, projectId);
  await round(b, projectId);
  switchTo(b);
  const held = (await readServerProjectConflicts(projectId)).find((card) => card.held)!;
  assert.equal(await answerServerConflict(projectId as never, held, 'keepMine', () => b.vault as never), 'changed');
  switchTo(b);
  const cards = await cardsHere(projectId);
  assert.deepEqual(cards.map((card) => [card.held, card.local.password]).sort(), [[false, 'TYPED-HERE'], [true, 'LAPTOP-SECRET']]);
});

test('B5 recheck 3 P2: the laptop\'s change of an item not held when the round began lands during a 409 upload — held, and the teammate\'s field stays', needsGo, async (t) => {
  const { a, b, serverId, projectId, listing } = await sharedProject(t);
  a.vault = { ...a.vault, hosts: [...a.vault.hosts, newHost('h2')] };
  await round(a, projectId);
  await round(b, projectId);
  setHost(b, 'h2', { label: 'B h2' });
  b.beforePush = teammateDuringUpload(a, serverId, listing.projectId, { h2: { port: 2202 }, h1: { port: 2201 } },
    () => personalSync(b, () => setHost(b, 'h1', { password: 'LAPTOP-SECRET' })));
  await round(b, projectId);
  assert.equal(b.beforePush, null, 'the upload met the 409');
  await round(b, projectId);
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.port, hostOf(a, 'h1')?.password], [2201, undefined], 'nothing of the laptop before the answer');
  switchTo(b);
  await round(b, projectId, { teamOtherDevice: { groupPath: 'Infra', action: 'send', marks: heldMarks(projectId) } } as never);
  await round(b, projectId);
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.port, hostOf(a, 'h1')?.password], [2201, 'LAPTOP-SECRET']);
});

test('B5 recheck 3 P2: an item edited here during a 409 upload while a teammate edits another field of it — both edits stay', needsGo, async (t) => {
  const { a, b, serverId, projectId, listing } = await sharedProject(t);
  a.vault = { ...a.vault, hosts: [...a.vault.hosts, newHost('h2')] };
  await round(a, projectId);
  await round(b, projectId);
  setHost(b, 'h2', { label: 'B h2' });
  b.beforePush = teammateDuringUpload(a, serverId, listing.projectId, { h2: { port: 2202 }, h1: { port: 2201 } },
    () => setHost(b, 'h1', { password: 'TYPED-HERE' }));
  await round(b, projectId);
  assert.equal(b.beforePush, null, 'the upload met the 409');
  await round(b, projectId);
  await round(a, projectId);
  assert.deepEqual([hostOf(a, 'h1')?.port, hostOf(a, 'h1')?.password, hostOf(b, 'h1')?.port], [2201, 'TYPED-HERE', 2201]);
});

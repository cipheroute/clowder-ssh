import test from 'node:test';
import assert from 'node:assert/strict';

import type { ClowderServerProjectRole } from '../../../domain/clowderProjects.ts';
import type { ServerItemKind, ServerMirror, ServerPushOp } from '../../../domain/clowderServer/projectItems.ts';
import type { ItemFieldConflict } from '../../../domain/clowderServer/ruleK.ts';
import { resolveSyncVault } from '../../../domain/syncVault.ts';
import type { SyncPayload } from '../../../domain/sync.ts';
import type { TeamSyncPayload } from '../../../domain/teamSync.ts';
import { pickTeamProvider, TeamSyncSkippedError } from '../teamSyncRound.ts';
import { isProjectStateWriteError, ProjectStateWriteError } from './teamSliceRules.ts';
import {
  SERVER_ROUND_PROVIDER,
  ServerProjectManager,
  type ServerProjectPullOk,
  type ServerProjectPushOk,
  type ServerProjectTransport,
} from './serverProjectManager.ts';

const LOCAL_ID = 'psrvsrvsrvsrvsrv';
const SPACE = 'pspacespacespace';
const SERVER_ID = 'sabcdefghijklmno';
const PROJECT_ID = '0123456789abcdef0123456789abcdef';

const channel = resolveSyncVault(LOCAL_ID, {
  v: 1,
  projects: [{
    id: LOCAL_ID, uid: SPACE, type: 'server', name: 'Проект 2', createdAt: 1,
    server: { serverId: SERVER_ID, projectId: PROJECT_ID, role: 'editor' },
  }],
});

/** A server in memory: revisions per item, one sequence, 409 on a stale base revision. */
class FakeServer {
  instanceId = 'i'.repeat(32);
  seq = 0;
  items = new Map<string, { kind: ServerItemKind; key: string; revision: number; seq: number; deleted: boolean; data?: unknown; hash?: string }>();
  pushes: ServerPushOp[][] = [];
  missing = false;
  /** The pull stops before a change that does not open (CRY-4). */
  stuck: ServerProjectPullOk['problem'] | null = null;
  /** What a lying server puts into a pull answer (CRY-3). */
  lie: Partial<ServerProjectPullOk> | null = null;
  /** The error every call answers with (CRY-1). */
  failure: { code: string } | null = null;

  transport(): ServerProjectTransport {
    return {
      pull: async ({ since }) => {
        if (this.failure) return { ok: false, error: this.failure };
        if (this.missing) return { ok: false, error: { code: 'not_found', status: 404 } };
        const items = [...this.items.values()].filter((item) => item.seq > since).sort((a, b) => a.seq - b.seq)
          .map((item) => ({ ...item, authorId: 'b'.repeat(32), updatedAt: item.seq }));
        const result: ServerProjectPullOk = {
          ok: true, instanceId: this.instanceId, role: 'editor', keyVersion: 1, items,
          next: items.length ? items[items.length - 1].seq : since, projectSeq: this.seq, complete: true,
          ...(this.stuck ? { items: [], next: since, complete: false, problem: this.stuck } : {}),
          ...(this.lie ?? {}),
        };
        return result;
      },
      push: async ({ ops }) => {
        if (this.failure) return { ok: false, error: this.failure };
        this.pushes.push(ops);
        const conflicts = ops.filter((op) => (this.items.get(`${op.kind}:${op.key}`)?.revision ?? 0) !== op.baseRevision);
        if (conflicts.length) {
          return { ok: false, error: { code: 'conflict', status: 409 }, conflicts: conflicts.map((op) => ({ kind: op.kind, key: op.key, revision: 0 })) };
        }
        const results = ops.map((op) => this.write(op.kind, op.key, op.op === 'delete' ? null : op.data, op.hash));
        const ok: ServerProjectPushOk = { ok: true, seq: this.seq, results };
        return ok;
      },
    };
  }

  /** A change made by someone else (or by the push). */
  write(kind: ServerItemKind, key: string, data: unknown | null, hash = '') {
    const slot = `${kind}:${key}`;
    const revision = (this.items.get(slot)?.revision ?? 0) + 1;
    this.seq += 1;
    this.items.set(slot, data === null
      ? { kind, key, revision, seq: this.seq, deleted: true, hash }
      : { kind, key, revision, seq: this.seq, deleted: false, data });
    return { kind, key, revision, seq: this.seq };
  }
}

const host = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, label: id, hostname: `${id}.example`, port: 22, username: 'root', group: 'P2', tags: [], os: 'linux', ...extra });

const slice = (hosts: unknown[], extra: Record<string, unknown> = {}): SyncPayload => ({
  hosts, keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [], snippetPackages: [], groupConfigs: [],
  syncedAt: 1, teamGroupPath: 'P2', ...extra,
} as unknown as SyncPayload);

interface SetupInput {
  role?: ClowderServerProjectRole;
  server?: FakeServer;
  keys?: string[];
  /** The mirror on "disk", shared by managers of one device (a restart). */
  disk?: { mirror: ServerMirror | null };
  keepConflicts?: (found: ItemFieldConflict[]) => Promise<void>;
}

function setup(input: SetupInput = {}) {
  const server = input.server ?? new FakeServer();
  const disk = input.disk ?? { mirror: null };
  const conflicts: ItemFieldConflict[] = [];
  const synced: number[] = [];
  const problems: unknown[] = [];
  const space = {
    project: { id: LOCAL_ID, uid: SPACE, groupPath: 'P2', members: { keys: input.keys ?? [], identities: [], proxyProfiles: [] } },
    projects: [] as unknown[],
    membersWritable: true,
  };
  space.projects = [space.project];
  const manager = new ServerProjectManager({
    channel,
    transport: server.transport(),
    store: {
      read: async () => (disk.mirror ? structuredClone(disk.mirror) : null),
      write: async (mirror) => {
        disk.mirror = structuredClone(mirror);
      },
    },
    readRole: () => input.role ?? 'editor',
    noteRole: () => {},
    readGroupPath: () => 'P2',
    readSpace: () => space as never,
    keepConflicts: input.keepConflicts ?? (async (found) => {
      conflicts.push(...found);
    }),
    noteProblem: (problem) => problems.push(problem),
    noteSynced: (at) => synced.push(at),
    now: () => 1_000,
  });
  return { server, manager, conflicts, synced, problems, disk, stored: () => disk.mirror };
}

/** One round's worth of manager calls: base, inspect, commit when it changed. */
async function look(manager: ServerProjectManager) {
  const base = await manager.loadSyncBase();
  const inspection = await manager.inspectProviderRemote();
  return { base, ...inspection };
}

test('the round goes by the server, never a cloud; an empty project has no file yet; the upload sends items and they come back as the same file', async () => {
  const { server, manager } = setup();
  assert.equal(pickTeamProvider(manager), SERVER_ROUND_PROVIDER);
  const first = await look(manager);
  assert.deepEqual([first.base, first.remoteFile, first.payload, first.remoteChanged], [null, null, null, false]);

  const results = await manager.syncAllProviders(slice([host('h-1'), host('h-2')]));
  assert.equal(results.get(SERVER_ROUND_PROVIDER)?.success, true);
  assert.deepEqual(server.pushes[0].map((op) => `${op.op}:${op.kind}:${op.key}@${op.baseRevision}`).sort(),
    ['put:hosts:h-1@0', 'put:hosts:h-2@0', 'put:paths:paths@0']);

  // Our own changes come back: nothing new for the round, the cursor follows.
  const again = await look(manager);
  assert.equal(again.remoteChanged, false);
  assert.deepEqual(again.payload?.hosts.map((h) => h.id).sort(), ['h-1', 'h-2']);
  assert.deepEqual((again.base as TeamSyncPayload).hosts.map((h) => h.id).sort(), ['h-1', 'h-2']);
  const nothing = await manager.syncAllProviders(slice([host('h-1'), host('h-2')]));
  assert.equal(nothing.get(SERVER_ROUND_PROVIDER)?.action, 'none');
  assert.equal(server.pushes.length, 1);
});

test('another member\'s change: the file has it and descends from the agreed state; commit makes it the base', async () => {
  const { server, manager } = setup();
  await look(manager);
  await manager.syncAllProviders(slice([host('h-1'), host('h-2')]));
  server.write('hosts', 'h-1', host('h-1', { username: 'deploy' }));
  server.write('hosts', 'h-2', null);
  const seen = await look(manager);
  assert.equal(seen.remoteChanged, true);
  assert.deepEqual(seen.payload?.hosts.map((h) => [h.id, h.username]), [['h-1', 'deploy']]);
  assert.deepEqual(seen.payload?.syncMeta?.deletions.map((d) => d.id), ['h-2']);
  assert.ok((seen.payload?.syncMeta?.baseSyncedAt ?? 0) >= 1);
  await manager.commitRemoteInspection();
  const next = await manager.loadSyncBase();
  assert.deepEqual(next?.hosts.map((h) => h.username), ['deploy']);
});

test('С1: another instance id, or a sequence below the cursor, or no project: a question, nothing applied or removed', async () => {
  for (const change of ['instance', 'seq', 'missing'] as const) {
    const { server, manager, stored } = setup();
    await look(manager);
    await manager.syncAllProviders(slice([host('h-1')]));
    await look(manager);
    const before = JSON.stringify(stored());
    if (change === 'instance') server.instanceId = 'j'.repeat(32);
    if (change === 'seq') server.seq = 0;
    if (change === 'missing') server.missing = true;
    await manager.loadSyncBase();
    await assert.rejects(manager.inspectProviderRemote(), (error: unknown) =>
      error instanceof TeamSyncSkippedError && error.reason === (change === 'missing' ? 'serverProjectGone' : 'serverForgotProject'), change);
    assert.equal(JSON.stringify(stored()), before, `${change}: the mirror is untouched`);
  }
});

test('С2: an older revision than this device has is never applied', async () => {
  const { server, manager, stored } = setup();
  await look(manager);
  await manager.syncAllProviders(slice([host('h-1')]));
  await look(manager);
  const before = JSON.stringify(stored());
  // The server gives h-1 again, at revision 0, after the cursor.
  server.seq += 1;
  server.items.set('hosts:h-1', { kind: 'hosts', key: 'h-1', revision: 0, seq: server.seq, deleted: false, data: host('h-1', { label: 'old' }) });
  await manager.loadSyncBase();
  await assert.rejects(manager.inspectProviderRemote(), (error: unknown) => error instanceof TeamSyncSkippedError && error.reason === 'serverWentBack');
  assert.equal(JSON.stringify(stored()), before);
});

test('409: the server\'s newer change is merged by rule K and sent once more; a field changed on both sides waits for the answer', async () => {
  const { server, manager, conflicts } = setup();
  await look(manager);
  await manager.syncAllProviders(slice([host('h-1'), host('h-2')]));
  await look(manager);
  // Meanwhile on the server: h-1's user, h-2's label.
  server.write('hosts', 'h-1', host('h-1', { username: 'deploy' }));
  server.write('hosts', 'h-2', host('h-2', { label: 'theirs' }));
  // This device did not pull yet: it changes h-1's label and h-2's label.
  const results = await manager.syncAllProviders(slice([host('h-1', { label: 'web' }), host('h-2', { label: 'mine' })]));
  const result = results.get(SERVER_ROUND_PROVIDER)!;
  assert.equal(result.success, true);
  assert.equal(result.action, 'merge');
  assert.ok(result.remoteFile);
  const merged = Object.fromEntries((result.mergedPayload?.hosts ?? []).map((h) => [h.id, h]));
  assert.deepEqual([merged['h-1'].label, merged['h-1'].username], ['web', 'deploy']);
  assert.equal(merged['h-2'].label, 'theirs', 'the server\'s version stands');
  assert.deepEqual(conflicts.map((c) => [c.key, c.fields]), [['h-2', ['label']]]);
  assert.equal((conflicts[0].local as { label: string }).label, 'mine');
  const retry = server.pushes.at(-1)!;
  assert.deepEqual(retry.map((op) => `${op.op}:${op.key}@${op.baseRevision}`), ['put:h-1@2']);
  assert.equal((server.items.get('hosts:h-1')?.data as { label: string }).label, 'web');
  // The round applies the merge and commits it: the base is the server's state.
  await manager.commitRemoteInspection();
  const base = await manager.loadSyncBase();
  assert.deepEqual(base?.hosts.map((h) => [h.id, h.label]).sort(), [['h-1', 'web'], ['h-2', 'theirs']]);
});

test('С5: more than 10 removals, or more than half of the project, wait for «Всё равно отправить»', async () => {
  const { server, manager } = setup();
  await look(manager);
  const many = Array.from({ length: 12 }, (_, i) => host(`h-${i}`));
  await manager.syncAllProviders(slice(many));
  await look(manager);
  const blocked = (await manager.syncAllProviders(slice(many.slice(0, 1)))).get(SERVER_ROUND_PROVIDER)!;
  assert.deepEqual([blocked.success, blocked.shrinkBlocked, blocked.finding?.suspicious], [false, true, true]);
  assert.equal(server.pushes.length, 1, 'nothing was sent');
  const half = (await manager.syncAllProviders(slice(many.slice(0, 5)))).get(SERVER_ROUND_PROVIDER)!;
  assert.equal(half.shrinkBlocked, true, '7 of 12');
  const two = (await manager.syncAllProviders(slice(many.slice(0, 10)))).get(SERVER_ROUND_PROVIDER)!;
  assert.equal(two.success, true, '2 of 12 go without asking');
  await look(manager);
  const forced = (await manager.syncAllProviders(slice([]), { overrideShrink: true })).get(SERVER_ROUND_PROVIDER)!;
  assert.equal(forced.success, true);
  assert.equal([...server.items.values()].filter((item) => item.kind === 'hosts' && !item.deleted).length, 0);
});

test('a viewer\'s round sends nothing; an item of another space never leaves (С3)', async () => {
  const viewer = setup({ role: 'viewer' });
  await look(viewer.manager);
  await assert.rejects(viewer.manager.syncAllProviders(slice([host('h-1')])), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'serverReadOnly');
  assert.equal(viewer.server.pushes.length, 0);

  const editor = setup();
  await look(editor.manager);
  const key = { id: 'k-personal', label: 'mine', type: 'ED25519', privateKey: 'secret', created: 1 };
  await assert.rejects(editor.manager.syncAllProviders(slice([host('h-1', { identityFileId: 'k-personal' })], { keys: [key] })),
    (error: unknown) => (error as { name?: string }).name === 'ProjectForeignItemError');
  assert.equal(editor.server.pushes.length, 0);
});

test('С1 answered: the server\'s whole state becomes the mirror; the rounds go on against it', async () => {
  const { server, manager, stored } = setup();
  await look(manager);
  await manager.syncAllProviders(slice([host('h-1'), host('h-2')]));
  await look(manager);
  // The server was restored from a copy that knows only h-1, as another instance.
  const restored = new FakeServer();
  restored.instanceId = 'r'.repeat(32);
  restored.write('hosts', 'h-1', host('h-1'));
  restored.write('paths', 'paths', { teamGroupPath: 'P2', customGroups: [], snippetPackages: [] });
  const after = setup({ server: restored });
  await after.manager.adoptServerState();
  assert.equal(after.stored()?.instanceId, 'r'.repeat(32));
  const base = await after.manager.loadSyncBase();
  assert.deepEqual(base?.hosts.map((h) => h.id), ['h-1']);
  const seen = await after.manager.inspectProviderRemote();
  assert.equal(seen.remoteChanged, false, 'nothing new against the adopted state');
  // «Загрузить мою копию»: h-2 goes up again against the server's revisions.
  await after.manager.syncAllProviders(slice([host('h-1'), host('h-2')]));
  assert.deepEqual(restored.pushes.at(-1)?.map((op) => `${op.op}:${op.key}@${op.baseRevision}`), ['put:h-2@0']);
  assert.ok(server && stored());
});

test('rule K answered «Оставить мою»: my values of the clashing fields go up; the next round brings them as a server change', async () => {
  const { server, manager, conflicts } = setup();
  await look(manager);
  await manager.syncAllProviders(slice([host('h-1')]));
  await look(manager);
  server.write('hosts', 'h-1', host('h-1', { label: 'theirs', username: 'deploy' }));
  await manager.syncAllProviders(slice([host('h-1', { label: 'mine' })]));
  await manager.commitRemoteInspection();
  assert.deepEqual(conflicts.map((c) => c.fields), [['label']]);
  // The vault holds the merge: the server's label, the server's user.
  const here = { current: host('h-1', { label: 'theirs', username: 'deploy' }) };
  assert.equal(await manager.sendKeptFields(conflicts[0], here), 'sent');
  const sent = server.items.get('hosts:h-1')?.data as { label: string; username: string };
  assert.deepEqual([sent.label, sent.username], ['mine', 'deploy'], 'only the clashing field is mine');
  const next = await look(manager);
  assert.equal(next.remoteChanged, true);
  assert.equal(next.payload?.hosts[0].label, 'mine');
  // Changed on the server again meanwhile: answer again after a round.
  server.write('hosts', 'h-1', host('h-1', { label: 'again' }));
  assert.equal(await manager.sendKeptFields(conflicts[0], here), 'changed');
});

test('409 while the group was renamed on the server: nothing more is sent (the round asks)', async () => {
  const { server, manager } = setup();
  await look(manager);
  const hosts = Array.from({ length: 12 }, (_, i) => host(`h-${i}`));
  await manager.syncAllProviders(slice(hosts));
  await look(manager);
  // Another device renamed P2 → P3: every host and the paths item changed on the server.
  for (const h of hosts) server.write('hosts', h.id, { ...h, group: 'P3' });
  server.write('paths', 'paths', { teamGroupPath: 'P3', customGroups: [], snippetPackages: [] });
  const pushesBefore = server.pushes.length;
  await assert.rejects(
    manager.syncAllProviders(slice([host('h-0', { label: 'edited' }), ...hosts.slice(1)])),
    (error: unknown) => (error as { name?: string }).name === 'TeamSyncGroupChangedError',
  );
  assert.equal(server.pushes.length, pushesBefore + 1, 'only the refused first try');
  assert.equal([...server.items.values()].filter((item) => item.kind === 'hosts' && !item.deleted).length, 12);
});


test('rule K answered «Оставить мою» after the item was removed on the server: the edit wins, it comes back in my version', async () => {
  const { server, manager, conflicts } = setup();
  await look(manager);
  await manager.syncAllProviders(slice([host('h-1')]));
  await look(manager);
  server.write('hosts', 'h-1', host('h-1', { label: 'theirs' }));
  await manager.syncAllProviders(slice([host('h-1', { label: 'mine' })]));
  await manager.commitRemoteInspection();
  server.write('hosts', 'h-1', null);
  await look(manager);
  await manager.commitRemoteInspection();
  // The edit won here (3.13): the item is still in the project's slice.
  assert.equal(await manager.sendKeptFields(conflicts[0], { current: host('h-1', { label: 'theirs' }) }), 'sent');
  const back = server.items.get('hosts:h-1')!;
  assert.deepEqual([back.deleted, (back.data as { label: string }).label], [false, 'mine']);
});

// --- Independent review of B4 (cloud, 884ee69) -------------------------------------

test('DL-1: after a 409 the mirror of the retry waits for the round\'s apply; a failed apply or a quit leaves the agreed state', async () => {
  const { server, manager, disk } = setup();
  await look(manager);
  await manager.syncAllProviders(slice([host('h-1'), host('h-2')]));
  await look(manager);
  const agreed = JSON.stringify(disk.mirror);
  // Meanwhile on the server: h-1 tagged, h-3 added.
  server.write('hosts', 'h-1', host('h-1', { tags: ['prod'] }));
  server.write('hosts', 'h-3', host('h-3'));
  const result = (await manager.syncAllProviders(slice([host('h-1', { label: 'mine' }), host('h-2')]))).get(SERVER_ROUND_PROVIDER)!;
  assert.equal(result.action, 'merge');
  assert.equal(JSON.stringify(disk.mirror), agreed, 'nothing written before the round applied the merge');
  // The apply failed, or the app quit: the next round (a new manager here) gets the others' changes as changes.
  const restarted = setup({ server, disk });
  const next = await look(restarted.manager);
  assert.equal(next.remoteChanged, true);
  assert.deepEqual(next.payload?.hosts.map((h) => [h.id, h.tags]).sort(), [['h-1', ['prod']], ['h-2', []], ['h-3', []]]);
  // The apply landed: the round commits, the mirror is the server's state.
  await manager.commitRemoteInspection();
  assert.deepEqual(Object.keys(disk.mirror!.items).filter((slot) => slot.startsWith('hosts:')).sort(), ['hosts:h-1', 'hosts:h-2', 'hosts:h-3']);
});

test('DL-6: a plan of more than 500 operations sends the project\'s group (paths) in its first batch', async () => {
  const { server, manager } = setup();
  await look(manager);
  await manager.syncAllProviders(slice(Array.from({ length: 600 }, (_, i) => host(`h-${i}`))));
  assert.equal(server.pushes.length, 2);
  assert.ok(server.pushes.every((batch) => batch.length <= 500));
  assert.deepEqual(server.pushes[0].filter((op) => op.kind === 'paths').map((op) => op.key), ['paths'], 'the group goes first');
});

test('CRY-4: a pull that stopped before a change that did not open is no sync — «last sync» stays', async () => {
  const { server, manager, synced, problems } = setup();
  await look(manager);
  assert.equal(synced.length, 1);
  server.stuck = { itemId: 'h-9', revision: 1, seq: 99, reason: 'decrypt' };
  await look(manager);
  assert.equal(synced.length, 1, 'not noted as synced');
  assert.deepEqual(problems.at(-1), server.stuck);
});

test('CRY-3: a pull whose key version or sequence is not a whole number is refused; the mirror stays', async () => {
  const { server, manager, stored } = setup();
  await look(manager);
  await manager.syncAllProviders(slice([host('h-1')]));
  await look(manager);
  const before = JSON.stringify(stored());
  for (const lie of [{ keyVersion: 1.5 }, { keyVersion: 0 }, { next: 2.5 }, { projectSeq: 1.5 }] as Array<Partial<ServerProjectPullOk>>) {
    server.lie = lie;
    await manager.loadSyncBase();
    await assert.rejects(manager.inspectProviderRemote(), undefined, JSON.stringify(lie));
    await manager.commitRemoteInspection();
    assert.equal(JSON.stringify(stored()), before, JSON.stringify(lie));
  }
});

test('DL-5: the kept versions of a 409 merge are stored before anything more goes; a failed write sends nothing more', async () => {
  const { server, manager } = setup({ keepConflicts: async () => {
    throw new ProjectStateWriteError('server conflicts');
  } });
  await look(manager);
  await manager.syncAllProviders(slice([host('h-1')]));
  await look(manager);
  server.write('hosts', 'h-1', host('h-1', { label: 'theirs', username: 'deploy' }));
  const pushes = server.pushes.length;
  await assert.rejects(manager.syncAllProviders(slice([host('h-1', { label: 'mine' })])), (error: unknown) => isProjectStateWriteError(error));
  assert.equal(server.pushes.length, pushes + 1, 'only the refused first try');
});

test('CRY-1: a project key the device cannot trust stops the round with its own reason and shows as the project\'s problem', async () => {
  const { server, manager, problems } = setup();
  // Fix F3: a key this account did not wrap (an early build) has its own reason.
  for (const [code, reason] of [['project_key_changed', 'serverProjectKeyChanged'], ['project_key_unverified', 'serverProjectKeyUnverified']]) {
    server.failure = { code };
    await manager.loadSyncBase();
    await assert.rejects(manager.inspectProviderRemote(), (error: unknown) =>
      error instanceof TeamSyncSkippedError && error.reason === reason, code);
    assert.equal((problems.at(-1) as { reason?: string } | undefined)?.reason, code);
  }
});

/** A rule K conflict on h-1's label: mine here, theirs on the server (the server's version stands). */
async function labelConflict() {
  const ctx = setup();
  await look(ctx.manager);
  await ctx.manager.syncAllProviders(slice([host('h-1')]));
  await look(ctx.manager);
  ctx.server.write('hosts', 'h-1', host('h-1', { label: 'theirs', username: 'deploy' }));
  await ctx.manager.syncAllProviders(slice([host('h-1', { label: 'mine' })]));
  await ctx.manager.commitRemoteInspection();
  assert.deepEqual(ctx.conflicts.map((c) => c.fields), [['label']]);
  return ctx;
}

test('DL-4: «Оставить мою» after the server changed the field again sends nothing; after the item changed here, the kept version goes', async () => {
  const { server, manager, conflicts } = await labelConflict();
  // The round pulled a newer label from the server.
  server.write('hosts', 'h-1', host('h-1', { label: 'again', username: 'deploy' }));
  await look(manager);
  await manager.commitRemoteInspection();
  const pushes = server.pushes.length;
  assert.equal(await manager.sendKeptFields(conflicts[0], { current: host('h-1', { label: 'again', username: 'deploy' }) }), 'changed');
  assert.equal(server.pushes.length, pushes, 'the newer label is not overwritten');
  // Changed here after the conflict: this device's newer edit goes by the round, not the kept one.
  const fresh = { ...conflicts[0], remote: host('h-1', { label: 'again', username: 'deploy' }) };
  assert.equal(await manager.sendKeptFields(fresh, { current: host('h-1', { label: 'edited here', username: 'deploy' }) }), 'dropped');
  assert.equal(server.pushes.length, pushes);
});

test('LEAK-2: «Оставить мою» for an item removed on the server sends this device\'s current item, or nothing when it is gone here', async () => {
  const { server, manager, conflicts } = await labelConflict();
  server.write('hosts', 'h-1', null);
  await look(manager);
  await manager.commitRemoteInspection();
  const pushes = server.pushes.length;
  assert.equal(await manager.sendKeptFields(conflicts[0], { current: null }), 'dropped');
  assert.equal(server.pushes.length, pushes, 'gone here: nothing goes');
  // Still here (the edit won): the current item with my label, not the old copy kept with the conflict.
  assert.equal(await manager.sendKeptFields(conflicts[0], { current: host('h-1', { label: 'theirs', username: 'deploy', port: 2222 }) }), 'sent');
  const back = server.items.get('hosts:h-1')!;
  assert.deepEqual([back.deleted, (back.data as { label: string }).label, (back.data as { port: number }).port], [false, 'mine', 2222]);
});

test('LEAK-2: «Оставить мою» goes through the same last line as the round — a version outside the project\'s group never leaves', async () => {
  const { server, manager } = setup();
  await look(manager);
  await manager.syncAllProviders(slice([host('h-1', { group: 'P2/web' })]));
  await look(manager);
  const pushes = server.pushes.length;
  const conflict = {
    collection: 'hosts', key: 'h-1', fields: ['group'],
    base: host('h-1', { group: 'P2/web' }), local: host('h-1', { group: 'Личное' }), remote: host('h-1', { group: 'P2/web' }),
  };
  assert.equal(await manager.sendKeptFields(conflict, { current: host('h-1', { group: 'P2/web' }) }), 'refused');
  assert.equal(server.pushes.length, pushes);
  assert.equal((server.items.get('hosts:h-1')?.data as { group: string }).group, 'P2/web');
});

test('RD-1: rotation_needed from bridge maps to TeamSyncSkippedError(serverRotationNeeded)', async () => {
  const server = new FakeServer();
  const baseTransport = server.transport();
  server.transport = () => ({ ...baseTransport, push: async () => ({ ok: false, error: { code: 'rotation_needed' } }) });
  const { manager } = setup({ server });
  await look(manager);
  await assert.rejects(
    manager.syncAllProviders(slice([host('h-1')])),
    (error: unknown) => error instanceof TeamSyncSkippedError && error.reason === 'serverRotationNeeded',
  );
});

test('P0 #2: ServerProjectManager enforces syncCategories and never deletes disabled categories remotely', async () => {
  const server = new FakeServer();
  server.write('hosts', 'h-1', host('h-1', { label: 'v1', sftpBookmarks: [{ id: 'bm-srv', path: '/srv/app', label: 'App' }] }));
  server.write('snippets', 'sn-1', { id: 'sn-1', label: 'Deploy', command: 'echo hi', package: 'P2' });
  server.write('paths', 'paths', {
    teamGroupPath: 'P2',
    customGroups: [],
    snippetPackages: ['P2'],
    notes: [{ id: 'n-srv', title: 'Server Note', content: 'keep me', group: 'P2', createdAt: 1, updatedAt: 2 }],
    noteGroups: ['P2'],
  });

  const disk = { mirror: null as ServerMirror | null };
  const space = {
    project: { id: LOCAL_ID, uid: SPACE, groupPath: 'P2', members: { keys: [], identities: [], proxyProfiles: [] } },
    projects: [] as unknown[],
    membersWritable: true,
  };
  space.projects = [space.project];
  const manager = new ServerProjectManager({
    channel,
    transport: server.transport(),
    store: {
      read: async () => (disk.mirror ? structuredClone(disk.mirror) : null),
      write: async (mirror) => {
        disk.mirror = structuredClone(mirror);
      },
    },
    readRole: () => 'editor',
    noteRole: () => {},
    readGroupPath: () => 'P2',
    readSpace: () => space as never,
    readSyncCategories: () => ({
      hosts: true,
      credentials: false,
      snippets: false,
      notes: false,
      portForwarding: true,
      knownHosts: false,
      sftpBookmarks: false,
      aiRules: false,
    }),
    keepConflicts: async () => {},
    noteProblem: () => {},
    now: () => 1_000,
  });

  const inspected = await look(manager);
  assert.deepEqual(inspected.payload?.snippets, [], 'disabled snippets excluded from pulled view');
  assert.equal(inspected.payload?.notes, undefined, 'disabled notes excluded from pulled view');
  await manager.commitRemoteInspection();

  // Push host update + portForwarding rule while snippets/notes/sftpBookmarks are disabled
  const pushRes = await manager.syncAllProviders(slice([host('h-1', { label: 'v2' })], {
    portForwardingRules: [{ id: 'pf-1', label: 'DB', type: 'local', localPort: 15432, bindAddress: '127.0.0.1', hostId: 'h-1', status: 'inactive', createdAt: 1 }],
  }));
  assert.equal(pushRes.get(SERVER_ROUND_PROVIDER)?.success, true);
  assert.equal(server.items.get('snippets:sn-1')?.deleted, false, 'server snippet NOT deleted when snippets disabled');
  assert.deepEqual((server.items.get('hosts:h-1')?.data as { sftpBookmarks?: unknown }).sftpBookmarks, [{ id: 'bm-srv', path: '/srv/app', label: 'App' }]);
  const pathsData = server.items.get('paths:paths')?.data as { snippetPackages?: string[]; notes?: Array<{ id: string }>; portForwardingRules?: Array<{ id: string }> };
  assert.deepEqual(pathsData.snippetPackages, ['P2']);
  assert.deepEqual(pathsData.notes?.map((n) => n.id), ['n-srv']);
  assert.deepEqual(pathsData.portForwardingRules?.map((r) => r.id), ['pf-1']);

  // sendKeptFields refuses disabled category
  const outcome = await manager.sendKeptFields(
    { collection: 'snippets', key: 'sn-1', fields: ['command'], local: { command: 'x' }, remote: { command: 'echo hi' } },
    { current: { id: 'sn-1', label: 'Deploy', command: 'echo hi', package: 'P2' } },
  );
  assert.equal(outcome, 'refused');
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { getTeamPayloadHash, mayPullRemoveTeamItem, type TeamSyncPayload } from '../teamSync.ts';
import {
  applyServerPull,
  applyServerPushResults,
  emptyServerMirror,
  planServerPush,
  serverItemSlot,
  serverItemsOfPayload,
  serverProjectFile,
  type ServerMirror,
  type ServerPulledItem,
} from './projectItems.ts';

const host = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, label: id, hostname: `${id}.example`, port: 22, username: 'root', group: 'P2', tags: [], os: 'linux', ...extra }) as never;
const key = (id: string, extra: Record<string, unknown> = {}) => ({ id, label: id, type: 'ED25519', privateKey: `---${id}---`, created: 1, ...extra });

const file = (over: Partial<TeamSyncPayload> = {}): TeamSyncPayload => ({
  hosts: [host('h-1', { identityFileId: 'k-1' }), host('h-2', { group: 'P2/db' })],
  keys: [key('k-1')],
  identities: [],
  proxyProfiles: [],
  snippets: [],
  customGroups: ['P2/empty'],
  snippetPackages: [],
  groupConfigs: [{ path: 'P2/db', username: 'postgres' } as never],
  syncedAt: 5,
  teamGroupPath: 'P2',
  ...over,
} as TeamSyncPayload);

/** The mirror as if every item of `payload` had come from the server at revision 1. */
function pulledMirror(payload: TeamSyncPayload, cursor = 10): ServerMirror {
  const items: ServerPulledItem[] = serverItemsOfPayload(payload).map((item, index) => ({
    ...item, deleted: false, revision: 1, seq: index + 1, authorId: 'a'.repeat(32), updatedAt: 100,
  }));
  return applyServerPull(emptyServerMirror(), { items, next: cursor, instanceId: 'i'.repeat(32), keyVersion: 1 }).mirror;
}

test('a project file survives the trip through server items: the same team payload', () => {
  const original = file();
  const back = serverProjectFile(pulledMirror(original), { uid: 'pabcdefghijklmno', name: 'Проект 2' });
  assert.ok(back);
  assert.equal(getTeamPayloadHash(back!), getTeamPayloadHash(original));
  assert.equal(back!.teamGroupPath, 'P2');
  const meta = (back as unknown as { clowderMeta: { projectId: string; format: number; projectName: string } }).clowderMeta;
  assert.deepEqual([meta.projectId, meta.format, meta.projectName], ['pabcdefghijklmno', 2, 'Проект 2']);
  assert.equal(serverProjectFile(emptyServerMirror(), { uid: 'pabcdefghijklmno' }), null, 'an empty project has no file yet');
});

test('the upload against the server: only what differs, with base revisions; a missing key is never removed', () => {
  const mirror = pulledMirror(file());
  assert.deepEqual(planServerPush(file(), mirror).ops, [], 'the same content: nothing to send');

  const changed = file({
    hosts: [host('h-1', { identityFileId: 'k-1', label: 'web 2' }), host('h-3')],
    keys: [],
  });
  const plan = planServerPush(changed, mirror);
  const summary = plan.ops.map((op) => `${op.op}:${op.kind}:${op.key}@${op.baseRevision}`).sort();
  assert.deepEqual(summary, ['delete:hosts:h-2@1', 'put:hosts:h-1@1', 'put:hosts:h-3@0']);
  assert.equal(plan.removes, 1);

  const removing = planServerPush(changed, mirror, [{ kind: 'keys', id: 'k-1', hash: 'hash-of-k1' }]);
  assert.deepEqual(removing.ops.filter((op) => op.kind === 'keys'), [{ op: 'delete', kind: 'keys', key: 'k-1', baseRevision: 1, hash: 'hash-of-k1' }]);
});

test('tombstones: a host gone is a deletion record, a removed key a removed record with its hash; the file descends from the base', () => {
  let mirror = pulledMirror(file());
  mirror = applyServerPull(mirror, {
    items: [
      { kind: 'hosts', key: 'h-2', deleted: true, hash: '', revision: 2, seq: 11, authorId: 'b'.repeat(32), updatedAt: 200 },
      { kind: 'keys', key: 'k-1', deleted: true, hash: 'hash-k1', revision: 2, seq: 12, authorId: 'b'.repeat(32), updatedAt: 201 },
    ],
    next: 12, instanceId: 'i'.repeat(32), keyVersion: 1,
  }).mirror;
  const view = serverProjectFile(mirror, { uid: 'pabcdefghijklmno', baseSyncedAt: 10 })!;
  assert.deepEqual(view.hosts.map((h) => h.id), ['h-1']);
  assert.deepEqual(view.keys, []);
  assert.deepEqual(view.syncMeta?.deletions.map((d) => [d.entityType, d.id]), [['hosts', 'h-2']]);
  const removed = (view as unknown as { clowderMeta: { removed: Array<{ kind: string; id: string; hash: string }> } }).clowderMeta.removed;
  assert.deepEqual(removed.map((r) => [r.kind, r.id, r.hash]), [['keys', 'k-1', 'hash-k1']]);
  assert.equal(view.syncedAt, 12);
  assert.equal(mayPullRemoveTeamItem(view, { syncedAt: 10 } as never, 'hosts', 'h-1'), true, 'descends from the agreed base');
});

test('rule С2: a revision lower than this device has is not taken (the mirror stays)', () => {
  const mirror = pulledMirror(file());
  const back = applyServerPull(mirror, {
    items: [{ kind: 'hosts', key: 'h-1', deleted: false, data: host('h-1', { label: 'old' }), revision: 0, seq: 11, authorId: '', updatedAt: 1 }],
    next: 11, instanceId: 'i'.repeat(32), keyVersion: 1,
  });
  assert.deepEqual(back.wentBack, [{ kind: 'hosts', key: 'h-1', had: 1, got: 0 }]);
  assert.equal(back.mirror, mirror);
});

test('own operations taken into the mirror keep the cursor', () => {
  const mirror = pulledMirror(file(), 10);
  const plan = planServerPush(file({ hosts: [host('h-1', { label: 'x', identityFileId: 'k-1' }), host('h-2', { group: 'P2/db' })] }), mirror);
  const next = applyServerPushResults(mirror, plan.ops, [{ kind: 'hosts', key: 'h-1', revision: 2 }], { accountId: 'a'.repeat(32), at: 300 });
  assert.equal(next.cursor, 10);
  assert.equal(next.items[serverItemSlot('hosts', 'h-1')].revision, 2);
  assert.equal((next.items[serverItemSlot('hosts', 'h-1')].data as { label: string }).label, 'x');
});

test('CRY-2: the results of an upload never lower a revision this device has', () => {
  const mirror = pulledMirror(file());
  const at5 = { ...mirror, items: { ...mirror.items, [serverItemSlot('hosts', 'h-1')]: { ...mirror.items[serverItemSlot('hosts', 'h-1')], revision: 5 } } };
  const ops = [{ op: 'put' as const, kind: 'hosts' as const, key: 'h-1', baseRevision: 5, data: host('h-1', { label: 'x' }) }];
  const after = applyServerPushResults(at5, ops, [{ kind: 'hosts', key: 'h-1', revision: 2 }], { accountId: '', at: 1 });
  assert.equal(after.items[serverItemSlot('hosts', 'h-1')].revision, 5);
  assert.equal((after.items[serverItemSlot('hosts', 'h-1')].data as { label: string }).label, 'h-1', 'nothing of that result is taken');
});

test('P0 #2: server syncCategories disables pushes & deletes for disabled categories and roundtrips enabled v2 categories', () => {
  const full = file({
    hosts: [host('h-1', { identityFileId: 'k-1', sftpBookmarks: [{ id: 'bm-1', path: '/srv/app', label: 'App' }] })],
    snippets: [{ id: 'sn-1', label: 'Deploy', command: 'echo ok', package: 'P2' } as never],
    snippetPackages: ['P2'],
    notes: [{ id: 'n-1', title: 'Runbook', content: 'step 1', group: 'P2', createdAt: 1, updatedAt: 2 } as never],
    noteGroups: ['P2'],
    portForwardingRules: [{ id: 'pf-1', label: 'DB', type: 'local', localPort: 15432, bindAddress: '127.0.0.1', hostId: 'h-1', status: 'inactive', createdAt: 1 } as never],
    aiRules: { commandBlocklist: ['rm -rf /'] },
  });
  const allEnabled = {
    hosts: true as const,
    credentials: true,
    snippets: true,
    notes: true,
    portForwarding: true,
    knownHosts: true,
    sftpBookmarks: true,
    aiRules: true,
  };
  const items: ServerPulledItem[] = serverItemsOfPayload(full, allEnabled).map((item, index) => ({
    ...item, deleted: false, revision: 1, seq: index + 1, authorId: 'a'.repeat(32), updatedAt: 100,
  }));
  const mirror = applyServerPull(emptyServerMirror(), { items, next: 10, instanceId: 'i'.repeat(32), keyVersion: 1 }).mirror;

  // All enabled: roundtrips extended categories through serverProjectFile
  const hydrated = serverProjectFile(mirror, { uid: 'pabcdefghijklmno', syncCategories: allEnabled })!;
  assert.deepEqual(hydrated.notes?.map((n) => n.id), ['n-1']);
  assert.deepEqual(hydrated.portForwardingRules?.map((r) => r.id), ['pf-1']);
  assert.deepEqual(hydrated.aiRules, { commandBlocklist: ['rm -rf /'] });

  // Member disables snippets, credentials, notes, sftpBookmarks and updates host h-1 label:
  // MUST NOT emit deletes for snippets/keys, MUST carry forward snippetPackages, notes, and host.sftpBookmarks!
  const disabledCats = {
    ...allEnabled,
    credentials: false,
    snippets: false,
    notes: false,
    sftpBookmarks: false,
  };
  const outgoing = file({
    hosts: [host('h-1', { identityFileId: 'k-1', label: 'renamed' })],
    keys: [],
    snippets: [],
    snippetPackages: [],
    portForwardingRules: full.portForwardingRules,
    aiRules: full.aiRules,
  });
  const plan = planServerPush(outgoing, mirror, [{ kind: 'keys', id: 'k-1', hash: 'h' }], disabledCats);
  assert.equal(plan.ops.some((op) => op.op === 'delete' && (op.kind === 'snippets' || op.kind === 'keys')), false);
  assert.equal(plan.ops.some((op) => op.kind === 'snippets' || op.kind === 'keys'), false);
  const hostPut = plan.ops.find((op) => op.op === 'put' && op.kind === 'hosts' && op.key === 'h-1');
  assert.ok(hostPut);
  assert.deepEqual((hostPut!.data as { sftpBookmarks?: unknown }).sftpBookmarks, [{ id: 'bm-1', path: '/srv/app', label: 'App' }]);
  // paths was unchanged because disabled snippetPackages & notes were carried forward from mirror!
  assert.equal(plan.ops.some((op) => op.kind === 'paths'), false);
});

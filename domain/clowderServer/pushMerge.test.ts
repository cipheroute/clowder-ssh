import test from 'node:test';
import assert from 'node:assert/strict';

import type { TeamSyncPayload } from '../teamSync.ts';
import {
  applyServerPull,
  emptyServerMirror,
  planServerPush,
  serverItemsOfPayload,
  type ServerMirror,
  type ServerPulledItem,
} from './projectItems.ts';
import { mergeServerUpload } from './pushMerge.ts';

const host = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, label: id, hostname: `${id}.example`, port: 22, username: 'root', group: 'P2', tags: [], os: 'linux', ...extra });
const key = (id: string, extra: Record<string, unknown> = {}) => ({ id, label: id, type: 'ED25519', privateKey: `---${id}---`, created: 1, ...extra });

const file = (over: Partial<Record<keyof TeamSyncPayload, unknown>> = {}): TeamSyncPayload => ({
  hosts: [host('h-1'), host('h-2'), host('h-3'), host('h-4')],
  keys: [key('k-1')],
  identities: [], proxyProfiles: [], snippets: [], snippetPackages: [], groupConfigs: [],
  customGroups: ['P2/base'],
  syncedAt: 5,
  teamGroupPath: 'P2',
  ...over,
} as unknown as TeamSyncPayload);

const AUTHOR = 'a'.repeat(32);
const INSTANCE = 'i'.repeat(32);

function mirrorOf(payload: TeamSyncPayload): ServerMirror {
  const items: ServerPulledItem[] = serverItemsOfPayload(payload).map((item, index) => ({
    ...item, deleted: false, revision: 1, seq: index + 1, authorId: AUTHOR, updatedAt: 1,
  }));
  return applyServerPull(emptyServerMirror(), { items, next: items.length, instanceId: INSTANCE, keyVersion: 1 }).mirror;
}

/** The server after others' changes: each pulled at revision 2. */
function serverAfter(base: ServerMirror, changes: Array<Omit<ServerPulledItem, 'revision' | 'seq' | 'authorId' | 'updatedAt'>>): ServerMirror {
  const items = changes.map((change, index) => ({ ...change, revision: 2, seq: base.cursor + index + 1, authorId: 'b'.repeat(32), updatedAt: 2 }));
  return applyServerPull(base, { items, next: base.cursor + items.length, instanceId: INSTANCE, keyVersion: 1 }).mirror;
}

test('after a 409: what only one side changed is kept from that side; the retry goes against the newer revisions', () => {
  const base = mirrorOf(file());
  const remote = serverAfter(base, [
    { kind: 'hosts', key: 'h-1', deleted: false, data: host('h-1', { username: 'deploy' }) },
    { kind: 'hosts', key: 'h-3', deleted: false, data: host('h-3', { label: 'renamed there' }) },
    { kind: 'hosts', key: 'h-2', deleted: true, hash: '' },
  ]);
  const outgoing = file({
    hosts: [
      host('h-1', { label: 'web here' }), // both changed, other fields: merged
      host('h-2', { label: 'edited here' }), // removed there, edited here: the edit wins
      // h-3 removed here, edited there: the edit wins
      // h-4 removed here, untouched there: removed
    ],
    keys: [], // missing here without a removal: never removed
  });
  const merged = mergeServerUpload({ outgoing, base, remote });
  assert.deepEqual(merged.conflicts, []);
  const hosts = Object.fromEntries(merged.payload.hosts.map((h) => [h.id, h]));
  assert.deepEqual(Object.keys(hosts).sort(), ['h-1', 'h-2', 'h-3']);
  assert.deepEqual([hosts['h-1'].label, hosts['h-1'].username], ['web here', 'deploy']);
  assert.equal(hosts['h-2'].label, 'edited here');
  assert.equal(hosts['h-3'].label, 'renamed there');
  assert.deepEqual(merged.payload.keys.map((k) => k.id), ['k-1']);

  const plan = planServerPush(merged.payload, remote);
  assert.deepEqual(plan.ops.map((op) => `${op.op}:${op.key}@${op.baseRevision}`).sort(), ['delete:h-4@1', 'put:h-1@2', 'put:h-2@2']);
});

test('after a 409: the same field changed on both sides is a conflict; the server\'s version stands, this device\'s is handed over', () => {
  const base = mirrorOf(file());
  const remote = serverAfter(base, [{ kind: 'hosts', key: 'h-1', deleted: false, data: host('h-1', { username: 'theirs' }) }]);
  const merged = mergeServerUpload({ outgoing: file({ hosts: [host('h-1', { username: 'mine' }), host('h-2'), host('h-3'), host('h-4')] }), base, remote });
  assert.deepEqual(merged.conflicts.map((c) => [c.collection, c.key, c.fields]), [['hosts', 'h-1', ['username']]]);
  assert.equal((merged.conflicts[0].local as { username: string }).username, 'mine');
  assert.equal(merged.payload.hosts.find((h) => h.id === 'h-1')?.username, 'theirs');
  assert.deepEqual(planServerPush(merged.payload, remote).ops, [], 'nothing to send: the conflict waits for the answer');
});

test('after a 409: empty groups and packages added on both sides are all kept; a key removed here by an explicit removal goes', () => {
  const base = mirrorOf(file());
  const remote = serverAfter(base, [
    { kind: 'paths', key: 'paths', deleted: false, data: { teamGroupPath: 'P2', customGroups: ['P2/base', 'P2/theirs'], snippetPackages: [] } },
  ]);
  const removals = [{ kind: 'keys', id: 'k-1', hash: 'hash-k1' }];
  const merged = mergeServerUpload({ outgoing: file({ customGroups: ['P2/mine'], keys: [] }), base, remote, removals });
  assert.deepEqual(merged.payload.customGroups, ['P2/mine', 'P2/theirs'], 'P2/base removed here, the other two added');
  assert.deepEqual(merged.payload.keys, []);
  const ops = planServerPush(merged.payload, remote, removals).ops.map((op) => `${op.op}:${op.kind}:${op.key}@${op.baseRevision}`).sort();
  assert.deepEqual(ops, ['delete:keys:k-1@1', 'put:paths:paths@2']);
});

test('DL-2: after a 409 a clash on one field keeps this device\'s edits of the other fields in the retry', () => {
  const base = mirrorOf(file());
  const remote = serverAfter(base, [{ kind: 'hosts', key: 'h-1', deleted: false, data: host('h-1', { username: 'theirs', port: 2201 }) }]);
  const merged = mergeServerUpload({
    outgoing: file({ hosts: [host('h-1', { username: 'mine', label: 'web here' }), host('h-2'), host('h-3'), host('h-4')] }), base, remote,
  });
  assert.deepEqual(merged.conflicts.map((c) => [c.key, c.fields]), [['h-1', ['username']]]);
  const h1 = merged.payload.hosts.find((h) => h.id === 'h-1');
  assert.deepEqual([h1?.username, h1?.port, h1?.label], ['theirs', 2201, 'web here']);
  assert.deepEqual(planServerPush(merged.payload, remote).ops.map((op) => `${op.op}:${op.key}@${op.baseRevision}`), ['put:h-1@2'],
    'the label goes up; the username waits for the answer');
});

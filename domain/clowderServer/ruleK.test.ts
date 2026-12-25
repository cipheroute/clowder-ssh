import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveTeamPull, type TeamSyncPayload } from '../teamSync.ts';
import { createServerItemMerge, mergeItemFields, type ItemFieldConflict } from './ruleK.ts';

test('rule K: fields changed on one side each are both kept; one field changed differently is a conflict', () => {
  const base: Record<string, unknown> = { id: 'h', label: 'web', username: 'root', tags: ['a'] };
  assert.deepEqual(mergeItemFields(base, { ...base, label: 'web 2' }, { ...base, username: 'deploy' }),
    { status: 'merged', item: { id: 'h', label: 'web 2', username: 'deploy', tags: ['a'] } });
  assert.deepEqual(mergeItemFields(base, { ...base, label: 'x' }, { ...base, label: 'y', tags: ['b'] }),
    { status: 'conflict', fields: ['label'], item: { id: 'h', label: 'y', username: 'root', tags: ['b'] } });
  // An array is one field; the same change on both sides is no conflict.
  assert.deepEqual(mergeItemFields(base, { ...base, tags: ['a', 'b'] }, { ...base, tags: ['a', 'b'], username: 'u' }),
    { status: 'merged', item: { id: 'h', label: 'web', username: 'u', tags: ['a', 'b'] } });
  // A field removed here and changed there: a conflict, not a silent loss.
  const { username: _gone, ...withoutUser } = base;
  assert.deepEqual(mergeItemFields(base, withoutUser, { ...base, username: 'deploy' }),
    { status: 'conflict', fields: ['username'], item: { id: 'h', label: 'web', username: 'deploy', tags: ['a'] } });
});

const payload = (hosts: unknown[]): TeamSyncPayload => ({
  hosts, keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [], snippetPackages: [], groupConfigs: [],
  syncedAt: 1, teamGroupPath: 'P2',
} as unknown as TeamSyncPayload);
const host = (extra: Record<string, unknown>) => ({ id: 'h-1', label: 'web', hostname: 'web.example', username: 'root', group: 'P2', tags: [], os: 'linux', ...extra });

test('the pull of a server project merges by rule K; 1.0.0\'s pull keeps only this device\'s edit', () => {
  const base = payload([host({})]);
  const local = payload([host({ label: 'web 2' })]);
  const remote = payload([host({ username: 'deploy' })]);
  const p3 = resolveTeamPull({ local, remote, agreedBase: base, teamPath: 'P2' });
  assert.deepEqual([p3.hosts[0].label, p3.hosts[0].username], ['web 2', 'root'], '«prefer local»: the server\'s edit is gone');

  const conflicts: ItemFieldConflict[] = [];
  const k = resolveTeamPull({ local, remote, agreedBase: base, teamPath: 'P2', itemMerge: createServerItemMerge((c) => conflicts.push(c)) });
  assert.deepEqual([k.hosts[0].label, k.hosts[0].username], ['web 2', 'deploy']);
  assert.deepEqual(conflicts, []);

  const clash = resolveTeamPull({
    local: payload([host({ username: 'mine' })]), remote, agreedBase: base, teamPath: 'P2',
    itemMerge: createServerItemMerge((c) => conflicts.push(c)),
  });
  assert.equal(clash.hosts[0].username, 'deploy', 'the server\'s version stands meanwhile');
  assert.deepEqual(conflicts.map((c) => [c.collection, c.key, c.fields]), [['hosts', 'h-1', ['username']]]);
  assert.equal((conflicts[0].local as { username: string }).username, 'mine', 'this device\'s edit is handed over to be kept');
});

test('rule K for keys, identities and proxy profiles of a project pull too (not «prefer this device\'s»)', async () => {
  const { resolveProjectPullCredentials } = await import('../projectSpaces.ts');
  const key = (extra: Record<string, unknown>) => ({ id: 'k1', label: 'deploy', type: 'ED25519', privateKey: 'old', created: 1, ...extra });
  const identity = (extra: Record<string, unknown>) => ({ id: 'i1', label: 'root', username: 'root', password: 'old', ...extra });
  const base = { keys: [key({})], identities: [identity({})], proxyProfiles: [] };
  const local = { keys: [key({ label: 'mine' })], identities: [identity({ password: 'new' })], proxyProfiles: [] };
  const remote = { keys: [key({ privateKey: 'rotated' })], identities: [identity({ password: 'other' })], proxyProfiles: [] };
  const conflicts: ItemFieldConflict[] = [];
  const out = resolveProjectPullCredentials(local as never, remote as never, base as never, createServerItemMerge((c) => conflicts.push(c)));
  assert.deepEqual([out.keys[0].label, out.keys[0].privateKey], ['mine', 'rotated']);
  assert.equal(out.identities[0].password, 'other', 'a clash: the server\'s version stands');
  assert.deepEqual(conflicts.map((c) => [c.collection, c.key, c.fields]), [['identities', 'i1', ['password']]]);
  // Without the hook (bucket projects): as before.
  const p3 = resolveProjectPullCredentials(local as never, remote as never, base as never);
  assert.deepEqual([p3.keys[0].label, p3.keys[0].privateKey, p3.identities[0].password], ['mine', 'old', 'new']);
});

test('DL-2: a clash on one field keeps the edits of every other field from both sides; the clashing field stands at the server\'s value', () => {
  const base = { id: 'h', label: 'web', username: 'root', port: 22 };
  const local = { ...base, label: 'mine', username: 'deploy' };
  const remote = { ...base, label: 'theirs', port: 2201 };
  const result = mergeItemFields(base, local, remote);
  assert.equal(result.status, 'conflict');
  assert.deepEqual(result.status === 'conflict' ? [result.fields, result.item] : null,
    [['label'], { id: 'h', label: 'theirs', username: 'deploy', port: 2201 }]);
  const conflicts: ItemFieldConflict[] = [];
  const merge = createServerItemMerge((c) => conflicts.push(c));
  assert.deepEqual(merge('hosts', 'h', base, local, remote), { id: 'h', label: 'theirs', username: 'deploy', port: 2201 },
    'my username stays here (and goes up), the label waits for the answer');
  assert.deepEqual(conflicts.map((c) => [c.fields, (c.local as { label: string }).label]), [[['label'], 'mine']]);
});

/**
 * Fork (clowder server, B5): the pure helpers of a server project's members
 * (server-design.md 5.4): «Смените секреты», the recipients a person
 * confirms, the owners the key names against the owners by role.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { confirmedRecipients, keyNamesMe, keyOwnersNoMore, mayLeaveServerProject, ownersNotInKey, secretItemsOf } from './members.ts';

const member = (accountId: string, role: 'owner' | 'editor' | 'viewer', over: Record<string, unknown> = {}) => ({
  accountId, username: accountId, displayName: '', role, addedAt: 1, hasCurrentKey: true, bound: true, fingerprint: `fp-${accountId}`, me: false, ...over,
});

test('«Смените секреты»: every item a removed member could know a secret of — SSH and Telnet passwords, proxies, keys, identities', () => {
  const items = secretItemsOf({
    hosts: [
      { id: 'h-ssh', label: 'ssh', password: 'p' },
      { id: 'h-telnet', label: 'switch', telnetPassword: 't' },
      { id: 'h-proxy', label: 'via proxy', proxyConfig: { password: 'x' } },
      { id: 'h-none', label: 'no secret' },
    ],
    keys: [{ id: 'k', label: 'deploy', privateKey: '---' }, { id: 'k-pub', label: 'public only', privateKey: '' }],
    identities: [{ id: 'i', label: 'root', password: 'r' }],
    proxyProfiles: [{ id: 'pp', label: 'office', config: { password: 'o' } }],
    groupConfigs: [{ path: 'Infra/Switches', telnetPassword: 'g' }, { path: 'Infra/Plain' }],
  });
  assert.deepEqual(items.map((item) => `${item.kind}:${item.id}`), [
    'hosts:h-ssh', 'hosts:h-telnet', 'hosts:h-proxy', 'keys:k', 'identities:i', 'proxyProfiles:pp', 'groupConfigs:Infra/Switches',
  ]);
});

test('the recipients a person confirms: bound members but this account and the one removed, with their fingerprints', () => {
  const members = [member('me', 'owner', { me: true }), member('a', 'editor'), member('b', 'viewer', { bound: false }), member('c', 'editor')];
  assert.deepEqual(confirmedRecipients(members, 'c'), [{ accountId: 'a', fingerprint: 'fp-a' }]);
});

test('B5 review W2/U1, T2, U5: the owners the key names against the owners by role; who may leave', () => {
  const members = [member('me', 'owner', { me: true }), member('a', 'owner'), member('b', 'editor')];
  assert.equal(keyNamesMe({ members, owners: ['me'] }), true);
  assert.equal(keyNamesMe({ members, owners: ['a'] }), false);
  assert.deepEqual(keyOwnersNoMore({ members, owners: ['me', 'a', 'b'] }), ['b'], 'a demoted owner the key still names: the key change leaves them out');
  assert.deepEqual(ownersNotInKey({ members, owners: ['me'] }).map((m) => m.accountId), ['a'], 'named in the key only on purpose');
  assert.deepEqual(ownersNotInKey({ members, owners: [] }), [], 'a key of an early build names no one');
  // The last owner the key names stays while there are other members.
  assert.equal(mayLeaveServerProject({ role: 'owner', members, owners: ['me'] }), false);
  assert.equal(mayLeaveServerProject({ role: 'owner', members, owners: ['me', 'a'] }), true);
  assert.equal(mayLeaveServerProject({ role: 'owner', members, owners: ['a'] }), true, 'an owner the key does not name may go');
  assert.equal(mayLeaveServerProject({ role: 'owner', members: [members[0], members[2]], owners: ['me'] }), false, 'the last owner');
  assert.equal(mayLeaveServerProject({ role: 'editor', members, owners: ['a'] }), true);
});

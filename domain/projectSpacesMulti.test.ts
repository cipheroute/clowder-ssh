/**
 * The pure functions of several projects on one device (fork: Clowder
 * projects, docs/clowder/projects-design.md 3.4, 3.13 п. 6, 3.16, 10.2 A4).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyProjectSplit,
  cascadeFollowingFile,
  findOtherProjectItems,
  otherProjectsMembers,
  planProjectSplit,
  projectCopyId,
  projectItemHash,
  refuseOtherProjectItems,
  removeProjectItems,
  isProjectForeignItemError,
  type ProjectSpace,
} from './projectSpaces.ts';
import type { Host, Identity, SSHKey } from './models.ts';
import type { SyncPayload } from './sync.ts';
import type { TeamSyncLocalData } from './teamSync.ts';

const P2 = 'pinfrastructure2';
const freedom: ProjectSpace = { id: 'team', uid: 'team', groupPath: 'Freedom', members: { keys: ['k-free'], identities: [], proxyProfiles: [] } };
const infra: ProjectSpace = { id: P2, uid: P2, groupPath: 'Infra', members: { keys: ['k-infra'], identities: ['id-infra'], proxyProfiles: [] } };
const stale: ProjectSpace = { id: 'pstalestalestale', uid: 'pstalestalestale', groupPath: 'Old', members: { keys: ['k-old'] }, listInForce: false };

const host = (id: string, group: string, extra: Partial<Host> = {}): Host => ({ id, label: id, hostname: `${id}.x`, username: 'root', tags: [], os: 'linux', group, ...extra } as Host);
const key = (id: string, extra: Partial<SSHKey> = {}): SSHKey => ({ id, label: id, type: 'ED25519', privateKey: `PRIVATE-${id}`, source: 'imported', category: 'key', created: 5, ...extra } as SSHKey);
const identity = (id: string, extra: Partial<Identity> = {}): Identity => ({ id, label: id, username: 'u', authMethod: 'key', created: 5, ...extra } as Identity);
const vault = (extra: Partial<TeamSyncLocalData> = {}): TeamSyncLocalData => ({
  hosts: [], keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [], snippetPackages: [], groupConfigs: [], ...extra,
});

test('A4 (3.16): otherProjectsMembers — what the other projects whose list is in force list', () => {
  assert.deepEqual(otherProjectsMembers(P2, [freedom, infra, stale]), { keys: ['k-free'], identities: [], proxyProfiles: [] });
  assert.deepEqual(otherProjectsMembers('team', [freedom, infra]), { keys: ['k-infra'], identities: ['id-infra'], proxyProfiles: [] });
  assert.deepEqual(otherProjectsMembers('team', [freedom]), { keys: [], identities: [], proxyProfiles: [] });
});

test('A4 (3.16): findOtherProjectItems — the hosts and package snippets in another project\'s group', () => {
  const data = vault({
    hosts: [host('f1', 'Freedom'), host('f2', 'Freedom/sub'), host('i1', 'Infra'), host('p1', 'Private')],
    snippets: [{ id: 's1', label: 's1', command: 'x', package: 'Freedom' }, { id: 's2', label: 's2', command: 'y', package: 'Infra' }] as never,
  });
  assert.deepEqual(findOtherProjectItems(data, P2, [freedom, infra]), { hosts: ['f1', 'f2'], snippets: ['s1'] });
  assert.deepEqual(findOtherProjectItems(data, 'team', [freedom, infra]), { hosts: ['i1'], snippets: ['s2'] });
  assert.deepEqual(findOtherProjectItems(data, 'team', [freedom]), { hosts: [], snippets: [] }, 'no other project');
  assert.deepEqual(findOtherProjectItems(data, 'team', [freedom, { ...infra, groupPath: '' }]), { hosts: [], snippets: [] }, 'one without a group');
});

test('A4 (3.4): planProjectSplit copies the FILE\'s versions, with the copy ids of B and the hash of each file version', () => {
  const file = {
    keys: [key('k-free', { label: 'theirs', privateKey: 'PRIVATE-theirs', order: 3 } as Partial<SSHKey>)],
    identities: [identity('id-x', { keyId: 'k-free' })],
    proxyProfiles: [],
  } as unknown as SyncPayload;
  const plan = planProjectSplit(file, P2, [{ kind: 'keys', id: 'k-free' }, { kind: 'identities', id: 'id-x' }, { kind: 'keys', id: 'k-free' }]);
  assert.equal(plan.status, 'ok');
  if (plan.status !== 'ok') return;
  const keyHash = projectItemHash('keys', file.keys[0]);
  const keyCopy = projectCopyId(P2, 'k-free', keyHash);
  assert.deepEqual(plan.items.map((item) => [item.kind, item.id, item.copyId, item.hash, item.label]), [
    ['keys', 'k-free', keyCopy, keyHash, 'theirs'],
    ['identities', 'id-x', projectCopyId(P2, 'id-x', projectItemHash('identities', file.identities![0])), projectItemHash('identities', file.identities![0]), 'id-x'],
  ]);
  assert.deepEqual(plan.created.keys, [{ ...key('k-free', { label: 'theirs', privateKey: 'PRIVATE-theirs' }), id: keyCopy }], 'every field but id and order, the source\'s time');
  assert.equal(plan.created.identities[0].keyId, keyCopy, 'an identity split with its key points at the key\'s copy');
  assert.deepEqual(plan.idMap, { keys: { 'k-free': keyCopy }, identities: { 'id-x': plan.items[1].copyId }, proxyProfiles: {} });
  // The same input on another device: the same plan (deterministic).
  assert.deepEqual(planProjectSplit(file, P2, [{ kind: 'keys', id: 'k-free' }, { kind: 'identities', id: 'id-x' }]), plan);
  // Not in the file / a secret of another device: no plan.
  assert.deepEqual(planProjectSplit(file, P2, [{ kind: 'keys', id: 'missing' }]), { status: 'notInFile', kind: 'keys', id: 'missing' });
  const unreadable = { keys: [key('k-enc', { privateKey: 'enc:v1:djEwQVDWRdug3rd4g+FQA0GciphertextOfAnotherDevice==' })] } as unknown as SyncPayload;
  assert.equal(planProjectSplit(unreadable, P2, [{ kind: 'keys', id: 'k-enc' }]).status, 'unreadableSecret');
});

test('A4 (3.4): applyProjectSplit adds the copies and switches only the project\'s references', () => {
  const file = { keys: [key('k-free', { privateKey: 'PRIVATE-theirs' })] } as unknown as SyncPayload;
  const plan = planProjectSplit(file, P2, [{ kind: 'keys', id: 'k-free' }]);
  assert.equal(plan.status, 'ok');
  if (plan.status !== 'ok') return;
  const copyId = plan.items[0].copyId;
  const data = vault({
    hosts: [
      host('f1', 'Freedom', { identityFileId: 'k-free' } as Partial<Host>),
      host('i1', 'Infra', { identityFileId: 'k-free' } as Partial<Host>),
      host('p1', 'Private', { identityFileId: 'k-free' } as Partial<Host>),
    ],
    keys: [key('k-free')],
    identities: [identity('id-infra', { keyId: 'k-free' }), identity('id-personal', { keyId: 'k-free' })],
  });
  const scope = { groupPath: 'Infra', otherGroupPaths: ['Freedom'] };
  const next = applyProjectSplit(data, scope, infra.members, plan);
  assert.equal(next.hosts.find((item) => item.id === 'i1')?.identityFileId, copyId, 'B\'s host on the copy');
  assert.equal(next.hosts.find((item) => item.id === 'f1')?.identityFileId, 'k-free', 'A\'s host untouched');
  assert.equal(next.hosts.find((item) => item.id === 'p1')?.identityFileId, 'k-free', 'a personal host untouched');
  assert.equal(next.identities?.find((item) => item.id === 'id-infra')?.keyId, copyId, 'B\'s identity on the copy');
  assert.equal(next.identities?.find((item) => item.id === 'id-personal')?.keyId, 'k-free');
  assert.deepEqual(next.keys.find((item) => item.id === 'k-free'), key('k-free'), 'A\'s key untouched');
  assert.equal(next.keys.find((item) => item.id === copyId)?.privateKey, 'PRIVATE-theirs');
  // Again: nothing to add, nothing to switch.
  assert.equal(applyProjectSplit(next, scope, infra.members, plan), next);
});

test('A4 (3.13 п. 6): the cascade at a receiver follows the file where the remover pointed a reference elsewhere', () => {
  const project: ProjectSpace = { ...infra, members: { keys: ['k-x', 'k-copy'], identities: [], proxyProfiles: [] } };
  const before = vault({
    hosts: [
      host('i1', 'Infra', { identityFileId: 'k-x', authMethod: 'key', port: 2201 } as Partial<Host>),
      host('i2', 'Infra', { identityFileId: 'k-x', authMethod: 'key' } as Partial<Host>),
    ],
    keys: [key('k-x'), key('k-copy')],
  });
  const removal = removeProjectItems(before, project, [project], [{ kind: 'keys', id: 'k-x' }]);
  assert.equal(removal.data.hosts.find((item) => item.id === 'i1')?.identityFileId, undefined, 'the plain cascade unlinks');
  // The file: i1 on the copy (the remover split it), i2 without a key (a plain removal).
  const file = {
    hosts: [
      host('i1', 'Infra', { identityFileId: 'k-copy', authMethod: 'key' } as Partial<Host>),
      host('i2', 'Infra', { authMethod: 'password' } as Partial<Host>),
    ],
  } as unknown as SyncPayload;
  const next = cascadeFollowingFile(before, removal.data, removal.unlinked, file, { keys: ['k-x'] });
  const i1 = next.hosts.find((item) => item.id === 'i1');
  assert.equal(i1?.identityFileId, 'k-copy', 'i1 takes the file\'s reference');
  assert.equal(i1?.authMethod, 'key', 'and the login fields the cascade reset');
  assert.equal(i1?.port, 2201, 'every other field stays this device\'s');
  assert.deepEqual(next.hosts.find((item) => item.id === 'i2'), removal.data.hosts.find((item) => item.id === 'i2'), 'i2 stays as the cascade left it');
  assert.equal(cascadeFollowingFile(before, removal.data, removal.unlinked, null, { keys: ['k-x'] }), removal.data, 'no file: as it is');
  // The file still pointing at the removed key: the cascade stays.
  const stalefile = { hosts: [host('i1', 'Infra', { identityFileId: 'k-x', authMethod: 'key' } as Partial<Host>)] } as unknown as SyncPayload;
  assert.equal(cascadeFollowingFile(before, removal.data, removal.unlinked, stalefile, { keys: ['k-x'] }), removal.data);
});

test('A4 (3.4 / 3.16): refuseOtherProjectItems — the last line never lets another project\'s item out', () => {
  const payload = { hosts: [], keys: [key('k-free'), key('k-own')], identities: [], proxyProfiles: [] } as unknown as SyncPayload;
  assert.equal(refuseOtherProjectItems(payload, { keys: [], identities: [], proxyProfiles: [] }), payload);
  assert.equal(refuseOtherProjectItems(payload, { keys: ['k-x'] }), payload);
  assert.throws(() => refuseOtherProjectItems(payload, { keys: ['k-free'] }), (error) => isProjectForeignItemError(error)
    && (error as unknown as { items: Array<{ id: string }> }).items.map((item) => item.id).join() === 'k-free');
});

/**
 * «Объединить» without a base keeps this device's version as a personal
 * copy (fork: Clowder projects, docs/clowder/projects-design.md 3.17,
 * team-sync.md P3; a8b f1).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import type { GroupConfig, Host, Snippet, SSHKey } from '../../../domain/models.ts';
import type { SyncPayload } from '../../../domain/sync.ts';
import type { TeamSyncLocalData } from '../../../domain/teamSync.ts';
import { copyId, projectItemHash } from '../../../domain/projectSpaces.ts';
import { keepReplacedAsPersonalCopies } from './projectKeptCopies.ts';

const G = 'Проект 2';
const host = (id: string, group: string, extra: Partial<Host> = {}): Host => ({
  id, label: id, hostname: `${id}.example`, username: 'root', tags: [], os: 'linux', group, ...extra,
});
const key = (id: string, extra: Partial<SSHKey> = {}): SSHKey => ({
  id, label: id, type: 'ED25519', privateKey: `PRIVATE-${id}`, source: 'imported', category: 'key', created: 1, ...extra,
});
const vault = (overrides: Partial<TeamSyncLocalData> = {}): TeamSyncLocalData => ({
  hosts: [], keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [G], snippetPackages: [], groupConfigs: [],
  ...overrides,
});
const file = (overrides: Partial<SyncPayload> = {}): Partial<SyncPayload> => ({ hosts: [], keys: [], snippets: [], customGroups: [G], ...overrides });
const keptId = (kind: string, id: string, item: unknown, scopeHosts: string[] = []) => copyId(
  'personal',
  `kept:${kind}:${id}:${(projectItemHash as (kind: string, item: unknown, scope: unknown) => string)(kind, item, { groupPath: G, hostIds: scopeHosts })}`,
);
const run = (data: TeamSyncLocalData, theirs: Partial<SyncPayload>, base: Partial<SyncPayload> | null = null, projects = [{ id: 'p2' as never, groupPath: G }]) =>
  keepReplacedAsPersonalCopies({ data, local: data, file: theirs, base, scope: { groupPath: G }, projects });

test('a8b f1: a host the file has in another version no base knows → a personal copy in «<группа>_mine» (subgroup kept), the original untouched', () => {
  const mine = host('h1', `${G}/lab`, { port: 2299, order: 3 } as Partial<Host>);
  const data = vault({ hosts: [mine], customGroups: [G, `${G}/lab`] });
  const result = run(data, file({ hosts: [host('h1', `${G}/lab`, { label: 'edited by the owner' })] }));
  assert.ok(result);
  const id = keptId('hosts', 'h1', mine, ['h1']);
  assert.equal(result.group, `${G}_mine`);
  assert.deepEqual(result.items, [{ kind: 'hosts', id: 'h1', label: 'h1', copyId: id }]);
  assert.deepEqual(result.data.hosts[0], mine, 'the original stays as it is (the pull gives it the project version)');
  const copy = result.data.hosts.find((item) => item.id === id);
  assert.equal(copy?.group, `${G}_mine/lab`);
  assert.equal(copy?.port, 2299);
  assert.equal((copy as { order?: number }).order, undefined, 'no order of the original');
  assert.deepEqual(result.data.customGroups, [G, `${G}/lab`, `${G}_mine`, `${G}_mine/lab`]);
  assert.equal(data.hosts.length, 1, 'pure');
});

test('a8b f1: nothing is kept when nothing would be replaced — a base knows the item (P3 three-way), the same content (device fields, order), an item the file lacks, a group config without settings', () => {
  const mine = host('h1', G, { port: 2299 });
  const theirs = file({ hosts: [host('h1', G)] });
  assert.equal(run(vault({ hosts: [mine] }), theirs, { hosts: [host('h1', G)] } as Partial<SyncPayload>), null, 'a base knows it');
  assert.equal(run(vault({ hosts: [{ ...host('h1', G), lastConnectedAt: 9, order: 4 } as Host] }), theirs), null, 'only device fields and order differ');
  assert.equal(run(vault({ hosts: [host('new', G, { port: 1 })] }), theirs), null, 'a new item goes out as this device\'s own');
  assert.equal(run(vault({ groupConfigs: [{ path: G, order: 1 } as GroupConfig] }), file({ groupConfigs: [{ path: G, username: 'deploy' } as GroupConfig] })), null, 'no settings here');
  assert.equal(keepReplacedAsPersonalCopies({ data: vault(), local: vault(), file: file(), base: null, scope: { groupPath: '' }, projects: [] }), null, 'no group');
});

test('a8b f1: a package snippet, group settings and a key are kept too — the snippet and the settings under «<группа>_mine», the key as a personal key in no list (the vault\'s own item, its passphrase too)', () => {
  const snippet: Snippet = { id: 's1', label: 'deploy', command: 'make deploy', package: `${G}/ops` };
  const config = { path: `${G}/ops`, username: 'mine' } as GroupConfig;
  const vaultKey = key('k1', { label: 'deploy key', passphrase: 'PASS', source: 'reference' } as Partial<SSHKey>);
  const data = vault({ snippets: [snippet], snippetPackages: [`${G}/ops`], groupConfigs: [config], keys: [vaultKey] });
  const local = { ...data, keys: [{ ...vaultKey, passphrase: undefined }] }; // the slice: no passphrase of a key by path (3.8)
  const result = keepReplacedAsPersonalCopies({
    data,
    local,
    file: file({
      snippets: [{ ...snippet, command: 'make deploy-v2' }],
      groupConfigs: [{ path: `${G}/ops`, username: 'deploy' } as GroupConfig],
      keys: [key('k1', { label: 'deploy key (owner)', source: 'reference' } as Partial<SSHKey>)],
    }),
    base: null,
    scope: { groupPath: G },
    projects: [{ id: 'p2' as never, groupPath: G }],
  });
  assert.ok(result);
  assert.deepEqual(result.items.map((item) => [item.kind, item.id]), [['snippets', 's1'], ['groupConfigs', `${G}/ops`], ['keys', 'k1']]);
  const snippetCopy = result.data.snippets.find((item) => item.id !== 's1');
  assert.equal(snippetCopy?.package, `${G}_mine/ops`);
  assert.equal(snippetCopy?.command, 'make deploy');
  assert.ok(result.data.snippetPackages.includes(`${G}_mine/ops`));
  assert.deepEqual(result.data.groupConfigs.find((item) => item.path === `${G}_mine/ops`)?.username, 'mine');
  assert.equal(result.items[1].copyId, `${G}_mine/ops`);
  const keyCopy = result.data.keys.find((item) => item.id === result.items[2].copyId);
  assert.equal(keyCopy?.label, 'deploy key');
  assert.equal(keyCopy?.passphrase, 'PASS', 'the copy is of the vault\'s item');
  assert.ok(result.data.customGroups.includes(`${G}_mine/ops`));
});

test('a8b f1: «<группа>_mine» of another project, or holding other group settings, → the next free «<группа>_mineN»; settings kept there already → not again', () => {
  const mine = host('h1', G, { port: 2299 });
  const theirs = file({ hosts: [host('h1', G)], groupConfigs: [{ path: G, username: 'deploy' } as GroupConfig] });
  const other = [{ id: 'p2' as never, groupPath: G }, { id: 'p3' as never, groupPath: `${G}_mine` }];
  assert.equal(run(vault({ hosts: [mine] }), theirs, null, other)?.group, `${G}_mine2`, 'another project\'s group');
  const config = { path: G, username: 'mine' } as GroupConfig;
  const taken = vault({ hosts: [mine], groupConfigs: [config, { path: `${G}_mine`, username: 'someone else' } as GroupConfig] });
  assert.equal(run(taken, theirs)?.group, `${G}_mine2`, 'other settings there');
  const keptBefore = vault({ groupConfigs: [config, { path: `${G}_mine`, username: 'mine' } as GroupConfig] });
  assert.equal(run(keptBefore, theirs), null, 'the same settings are kept there already');
});

test('a8b f1: the same version kept before (an earlier round, another device of yours) is not copied again; the copy id is stable', () => {
  const mine = host('h1', G, { port: 2299 });
  const theirs = file({ hosts: [host('h1', G)] });
  const first = run(vault({ hosts: [mine] }), theirs);
  assert.ok(first);
  assert.equal(run(vault({ hosts: [mine] }), theirs)?.items[0].copyId, first.items[0].copyId, 'stable');
  assert.equal(run(first.data, theirs), null, 'kept already');
  const edited = { ...mine, port: 2300 };
  const again = run({ ...first.data, hosts: [edited, ...first.data.hosts.slice(1)] }, theirs);
  assert.notEqual(again?.items[0].copyId, first.items[0].copyId, 'another version: another copy');
});

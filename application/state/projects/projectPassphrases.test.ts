/**
 * Passphrases of keys by path by space (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.8, 3.9, 10.2 A2d: PASS-3 … PASS-6).
 * PASS-1 and PASS-2 (the project file and the apply) are round tests in
 * teamSyncRound.test.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    clear: () => store.clear(),
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  },
});
Object.defineProperty(globalThis, 'window', { configurable: true, value: { netcatty: undefined } });

import type { Host, SSHKey } from '../../../domain/models.ts';
import type { ProjectSpace } from '../../../domain/projectSpaces.ts';
import { loadDefaultKeyPassphrase, rememberImportedKeyPassphrase } from '../../defaultKeyPassphrases.ts';
import { handleVaultAgentOp, type VaultAgentApiDeps } from '../../../infrastructure/ai/vaultAgentBridgeClient.ts';
import { keyReuseFilterFor, personalImportReuse } from './projectKeyReuse.ts';
import {
  createRequestPassphraseRemember,
  findAutoAnswerKey,
  importedKeyPassphraseFilter,
  passphraseTargetForHost,
  passphraseTargetForRequest,
  rememberKeyPassphraseFor,
} from './projectPassphrases.ts';
import { mergePluginImporterDrafts } from '../../../domain/pluginImporter.ts';

const PATH = '/Users/owner/.ssh/id_ed25519';

const byPath = (id: string, extra: Partial<SSHKey> = {}): SSHKey => ({
  id,
  label: id,
  type: 'ED25519',
  privateKey: '',
  source: 'reference',
  filePath: PATH,
  category: 'key',
  created: 1,
  ...extra,
});

const host = (id: string, group: string, extra: Partial<Host> = {}): Host => ({
  id, label: id, hostname: `${id}.example`, username: 'root', tags: [], os: 'linux', group, ...extra,
});

/** Freedom after migration_v1: it lists the project key by path; the personal key has the same path. */
const PROJECTS: ProjectSpace[] = [{ id: 'team', uid: 'team', groupPath: 'Freedom', members: { keys: ['k-project'] } }];
const HOSTS = [
  host('h-personal', 'Private', { identityFileId: 'k-personal' }),
  host('h-project', 'Freedom', { identityFileId: 'k-project' }),
];
const SESSIONS = [{ id: 's-personal', hostId: 'h-personal' }, { id: 's-project', hostId: 'h-project' }];

function vaultKeys(): { keys: SSHKey[]; updates: number } {
  return {
    keys: [byPath('k-personal', { passphrase: 'personal-old' }), byPath('k-project', { passphrase: 'project-old' })],
    updates: 0,
  };
}

test('PASS-3 rememberKeyPassphrase from the session of a personal host writes only into personal keys', async () => {
  store.clear();
  const vault = vaultKeys();
  const remember = createRequestPassphraseRemember({
    sessions: () => SESSIONS,
    hosts: () => HOSTS,
    projects: () => PROJECTS,
  });
  await remember({
    sessionId: 's-personal',
    keyPath: PATH,
    passphrase: 'personal-new',
    keys: vault.keys,
    getKeys: () => vault.keys,
    updateKeys: (keys) => {
      vault.keys = keys;
      vault.updates += 1;
    },
  });
  const byId = (id: string) => vault.keys.find((key) => key.id === id);
  assert.equal(byId('k-personal')?.passphrase, 'personal-new');
  assert.equal(byId('k-personal')?.savePassphrase, true);
  assert.equal(byId('k-project')?.passphrase, 'project-old', 'the project key is not touched');
  // From the session of the project host: only the project's key (its passphrase stays on this device, 3.8).
  await remember({
    sessionId: 's-project',
    keyPath: PATH,
    passphrase: 'project-new',
    keys: vault.keys,
    getKeys: () => vault.keys,
    updateKeys: (keys) => {
      vault.keys = keys;
    },
  });
  assert.equal(byId('k-project')?.passphrase, 'project-new');
  assert.equal(byId('k-personal')?.passphrase, 'personal-new');
  // The handler of the passphrase modal passes the request's session (AppHandlers.ts).
  const handlers = readFileSync(new URL('../../app/AppHandlers.ts', import.meta.url), 'utf8');
  assert.match(handlers, /sessionId: request\.sessionId, \/\/ Fork \(clowder projects, 3\.8\)/);
  const sideEffects = readFileSync(new URL('../../app/AppSideEffects.tsx', import.meta.url), 'utf8');
  assert.match(sideEffects, /rememberKeyPassphrase: rememberPassphraseForRequest/);
});

test('PASS-4 a request without a session writes only into the device store', async () => {
  store.clear();
  for (const sessionId of [undefined, 's-unknown']) {
    const vault = vaultKeys();
    await createRequestPassphraseRemember({ sessions: () => SESSIONS, hosts: () => HOSTS, projects: () => PROJECTS })({
      ...(sessionId ? { sessionId } : {}),
      keyPath: PATH,
      passphrase: 'device-only',
      keys: vault.keys,
      getKeys: () => vault.keys,
      updateKeys: () => {
        vault.updates += 1;
      },
    });
    assert.equal(vault.updates, 0, 'no key is written');
    assert.equal(await loadDefaultKeyPassphrase(PATH), 'device-only', 'the device store by path has it');
  }
  // No project list in force (Freedom before migration_v1): 1.0.0 — every key with the path.
  store.clear();
  const vault = vaultKeys();
  await rememberKeyPassphraseFor(
    passphraseTargetForHost(null, [{ ...PROJECTS[0], members: {}, listInForce: false }]),
    { keyPath: PATH, passphrase: 'as-1.0.0', keys: vault.keys, getKeys: () => vault.keys, updateKeys: (keys) => { vault.keys = keys; } },
  );
  assert.deepEqual(vault.keys.map((key) => key.passphrase), ['as-1.0.0', 'as-1.0.0']);
});

test('PASS-5 the auto-answer takes the key of the host\'s space', () => {
  const keys = vaultKeys().keys;
  const answer = (sessionId: string | undefined) =>
    findAutoAnswerKey(keys, PATH, passphraseTargetForRequest(sessionId, SESSIONS, HOSTS, PROJECTS))?.passphrase;
  assert.equal(answer('s-project'), 'project-old', 'the project host: this device\'s passphrase of the project key');
  assert.equal(answer('s-personal'), 'personal-old', 'the personal host: the personal key');
  assert.equal(answer(undefined), 'personal-old', 'no host: as 1.0.0 (the first key by path; each is this device\'s own)');
  // Only the project's key by path, personal ones are not considered for a project host.
  const onlyPersonal = [byPath('k-personal', { passphrase: 'personal-old' })];
  assert.equal(findAutoAnswerKey(onlyPersonal, PATH, passphraseTargetForRequest('s-project', SESSIONS, HOSTS, PROJECTS)), undefined);
  const sideEffects = readFileSync(new URL('../../app/AppSideEffects.tsx', import.meta.url), 'utf8');
  assert.match(sideEffects, /findAutoAnswerKey\(currentKeys, request\.keyPath, passphraseTarget\)/);
});

test('PASS-6 the agent\'s saveKeyPassphrase follows the same rule', async () => {
  store.clear();
  const vault = vaultKeys();
  let hosts = HOSTS.map((item) => ({ ...item }));
  const deps = {
    getHosts: () => hosts,
    getNotes: () => [],
    getCustomGroups: () => ['Freedom', 'Private'],
    getGroupConfigs: () => [],
    getPortForwardingRules: () => [],
    getManagedSources: () => [],
    snippets: [],
    get keys() {
      return vault.keys;
    },
    identities: [],
    knownHosts: [],
    proxyProfiles: [],
    resolveEffectiveHost: (item: Host) => item,
    updateHostNotes: () => {},
    updateCustomGroups: () => {},
    updateGroupConfigs: () => {},
    updatePortForwardingRules: () => {},
    updateManagedSources: () => {},
    updateHosts: (next: Host[]) => {
      hosts = next;
    },
    commitVaultGroupMutation: async () => ({ ok: false as const, error: 'unused' }),
    // As useVaultAgentBridge wires it (Fork, clowder projects, 3.8).
    saveKeyPassphrase: (keyPath: string, passphrase: string, context?: { host?: Host }) => rememberKeyPassphraseFor(
      passphraseTargetForHost(context?.host ?? null, PROJECTS),
      { keyPath, passphrase, keys: vault.keys, getKeys: () => vault.keys, updateKeys: (keys) => { vault.keys = keys; } },
    ),
    resolveKeyPassphraseAliases: async (keyPath: string) => [keyPath],
    readKeyPassphrases: async () => ({ values: [], unreadable: false }),
    removeKeyPassphrases: () => {},
    updateNotes: () => {},
    updateSnippets: () => {},
    startTunnel: async () => ({ success: true }),
    stopTunnel: async () => ({ success: true }),
    stopRuleTunnels: async () => ({ success: true }),
  } as unknown as VaultAgentApiDeps;
  const result = await handleVaultAgentOp('host.update', { hostId: 'h-project', passphrase: 'agent-pass' }, deps);
  assert.equal((result as { ok: boolean }).ok, true, JSON.stringify(result));
  const byId = (id: string) => vault.keys.find((key) => key.id === id);
  assert.equal(byId('k-project')?.passphrase, 'agent-pass', 'the project host: its project key');
  assert.equal(byId('k-personal')?.passphrase, 'personal-old', 'the personal key with the same path is not touched');
  const personal = await handleVaultAgentOp('host.update', { hostId: 'h-personal', passphrase: 'agent-personal' }, deps);
  assert.equal((personal as { ok: boolean }).ok, true);
  assert.equal(byId('k-personal')?.passphrase, 'agent-personal');
  assert.equal(byId('k-project')?.passphrase, 'agent-pass');
  // The bridge passes the space-aware saver (useVaultAgentBridge.ts).
  const bridge = readFileSync(new URL('../useVaultAgentBridge.ts', import.meta.url), 'utf8');
  assert.match(bridge, /passphraseTargetForHost\(context\?\.host \?\? null, readProjectSpaces\(\)\)/);
});

test('A2d (3.9) key reuse looks only into the destination space; the importer reuses only personal keys', () => {
  const keys = [byPath('k-personal'), byPath('k-project')];
  const forPersonal = keyReuseFilterFor('personal', PROJECTS);
  const forProject = keyReuseFilterFor('team', PROJECTS);
  assert.deepEqual(keys.filter((key) => forPersonal!(key)).map((key) => key.id), ['k-personal']);
  assert.deepEqual(keys.filter((key) => forProject!(key)).map((key) => key.id), ['k-project']);
  assert.equal(keyReuseFilterFor('team', [{ ...PROJECTS[0], listInForce: false }]), undefined, '1.0.0: every key');
  // The plugin importer: an imported key equal to a project key is a new personal key, not the project's.
  const imported = byPath('k-imported');
  const merged = mergePluginImporterDrafts(
    { hosts: [], identities: [], keys: [byPath('k-project')], snippets: [], customGroups: [] },
    { hosts: [host('h-new', 'Imported', { identityFileId: 'k-imported' })], identities: [], keys: [imported], snippets: [], groups: [] } as never,
    personalImportReuse(PROJECTS),
  );
  assert.deepEqual(merged.keys.map((key) => key.id), ['k-project', 'k-imported']);
  assert.equal(merged.hosts.find((item) => item.id === 'h-new')?.identityFileId, 'k-imported');
  const legacy = mergePluginImporterDrafts(
    { hosts: [], identities: [], keys: [byPath('k-project')], snippets: [], customGroups: [] },
    { hosts: [], identities: [], keys: [imported], snippets: [], groups: [] } as never,
    personalImportReuse([{ ...PROJECTS[0], listInForce: false }]),
  );
  assert.deepEqual(legacy.keys.map((key) => key.id), ['k-project'], '1.0.0: the same key is reused');
});

test('A2d (3.8) an imported passphrase (CSV / vault import, the agent\'s import) goes into personal keys by path only', async () => {
  store.clear();
  const keys = { list: [byPath('k-personal'), byPath('k-project')] };
  const saved = await rememberImportedKeyPassphrase({
    keyPath: PATH,
    passphrase: 'imported',
    keys: keys.list,
    getKeys: () => keys.list,
    updateKeys: (next) => {
      keys.list = next;
    },
    keyFilter: importedKeyPassphraseFilter(PROJECTS),
  });
  assert.equal(saved, 'saved');
  const byId = (id: string) => keys.list.find((key) => key.id === id);
  assert.equal(byId('k-personal')?.passphrase, 'imported');
  assert.equal(byId('k-personal')?.savePassphrase, true);
  assert.equal(byId('k-project')?.passphrase, undefined, 'the project key by path is not touched');
  assert.equal(await loadDefaultKeyPassphrase(PATH), 'imported', 'the device store by path has it');
  // No project list in force (Freedom before migration_v1): 1.0.0 — every key with the path.
  assert.equal(importedKeyPassphraseFilter([{ ...PROJECTS[0], members: {}, listInForce: false }]), undefined);
  assert.equal(importedKeyPassphraseFilter([]), undefined);
  // Both imports pass the filter.
  const importHandlers = readFileSync(new URL('../useVaultImportHandlers.ts', import.meta.url), 'utf8');
  assert.match(importHandlers, /keyFilter: importedKeyPassphraseFilter\(\), \/\/ Fork \(clowder projects, 3\.8\)/);
  const bridge = readFileSync(new URL('../useVaultAgentBridge.ts', import.meta.url), 'utf8');
  assert.match(bridge, /saveImportedKeyPassphrase: \(keyPath, passphrase\) => rememberImportedKeyPassphrase\(\{[\s\S]*?keyFilter: importedKeyPassphraseFilter\(\),/);
});

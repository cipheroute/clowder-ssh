/**
 * guards-2 (verify): the AI agent moving a personal host / group into a
 * project (Freedom after migration_v1) — 3.6 п. 5 says host.update AND
 * group.update refuse a reference to another space. And the round's last
 * line (3.6 п. 6) still stops it, so nothing personal is uploaded.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleVaultAgentOp, type VaultAgentApiDeps } from './vaultAgentBridgeClient.ts';
import * as spaces from '../../domain/projectSpaces.ts';
import type { GroupConfig, Host, SSHKey, Snippet } from '../../domain/models.ts';

const host = (id: string, group: string, extra: Partial<Host> = {}): Host => ({
  id, label: id, hostname: `${id}.example`, username: 'root', tags: [], os: 'linux', group, port: 22, protocol: 'ssh', ...extra,
} as Host);
const key = (id: string, label = id): SSHKey => ({
  id, label, type: 'ED25519', privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${id}\n-----END OPENSSH PRIVATE KEY-----`, created: 1,
} as unknown as SSHKey);

// Freedom after migration_v1: its list is in force and has one key.
const projects: spaces.ProjectSpace[] = [{
  id: 'team' as never, uid: 'team' as never, groupPath: 'Freedom',
  members: { keys: ['k-team'], identities: [], proxyProfiles: [] },
}];

function setUp() {
  let hosts: Host[] = [
    host('h-project', 'Freedom', { identityFileId: 'k-team' }),
    host('h-keyed', 'Private', { identityFileId: 'k-personal' }),
    host('h-script', 'Private2', { connectScriptIds: ['s-personal'], password: 'host-secret' }),
  ];
  let groups = ['Freedom', 'Private', 'Private/Sub', 'Private2'];
  let configs: GroupConfig[] = [
    { path: 'Private/Sub', identityFileId: 'k-personal' } as GroupConfig,
    { path: 'Private2', loginScriptId: 's-personal' } as GroupConfig,
  ];
  const keys = [key('k-team'), key('k-personal', 'my personal key')];
  const snippets: Snippet[] = [{
    id: 's-personal', label: 'my token script', command: 'echo $MY_TOKEN', kind: 'script', targets: [],
  } as unknown as Snippet];
  const data = () => ({
    hosts, keys, identities: [], proxyProfiles: [], snippets, customGroups: groups, snippetPackages: [], groupConfigs: configs,
  });
  const deps = {
    getHosts: () => hosts,
    getNotes: () => [],
    getCustomGroups: () => groups,
    getGroupConfigs: () => configs,
    getPortForwardingRules: () => [],
    getManagedSources: () => [],
    snippets,
    keys,
    identities: [],
    knownHosts: [],
    proxyProfiles: [],
    resolveEffectiveHost: (item: Host) => item,
    updateHostNotes: () => {},
    updateCustomGroups: (next: string[]) => { groups = next; },
    updateGroupConfigs: (next: GroupConfig[]) => { configs = next; },
    updatePortForwardingRules: () => {},
    updateManagedSources: () => {},
    updateHosts: (next: Host[]) => { hosts = next; },
    updateSnippets: () => {},
    commitVaultGroupMutation: async (mutate: (state: unknown) => { ok: boolean; state?: { groups: string[]; configs: GroupConfig[]; hosts: Host[] } }) => {
      const result = mutate({ groups, configs, hosts, managedSources: [], snippets });
      if (result.ok && result.state) { groups = result.state.groups; configs = result.state.configs; hosts = result.state.hosts; }
      return result;
    },
    saveKeyPassphrase: async () => {},
    resolveKeyPassphraseAliases: async (path: string) => [path],
    readKeyPassphrases: async () => ({ values: [], unreadable: false }),
    removeKeyPassphrases: () => {},
    updateNotes: () => {},
    startTunnel: async () => ({ success: true }),
    stopTunnel: async () => ({ success: true }),
    stopRuleTunnels: async () => ({ success: true }),
    // As useVaultAgentBridge wires it.
    checkProjectSpaces: (item: Host | GroupConfig, sourceKind: 'hosts' | 'groupConfigs', before?: Host | GroupConfig | null) =>
      spaces.checkAgentCrossSpaceReferences(item, sourceKind, data() as never, projects, before),
  } as unknown as VaultAgentApiDeps;
  return { deps, data, hosts: () => hosts, configs: () => configs };
}

/** What the round's last line (3.6 п. 6) says about the vault now. */
function roundLastLine(data: ReturnType<ReturnType<typeof setUp>['data']>) {
  const project = projects[0];
  const outgoing = spaces.selectProjectSlice(data as never, project, project.members, { file: null, base: null });
  const references = spaces.findCrossSpaceReferences(outgoing as never, data as never, project, { projects, members: project.members, removedIds: {} });
  return { outgoing, foreign: [...references.foreign, ...references.recognizedCopies] };
}

test('guards-2 baseline: host.update of a personally keyed host into Freedom is refused (3.6 п. 5)', async () => {
  const { deps, hosts } = setUp();
  const refused = await handleVaultAgentOp('host.update', { hostId: 'h-keyed', group: 'Freedom' }, deps) as { ok: boolean; error?: string };
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? '', /ключ из другого пространства/);
  assert.equal(hosts().find((item) => item.id === 'h-keyed')?.group, 'Private');
});

test('guards-2 A: group.update moving a personal group under Freedom must be refused when a moved host or config uses a personal key', async () => {
  const { deps, hosts, configs, data } = setUp();
  const result = await handleVaultAgentOp('group.update', { path: 'Private', newPath: 'Freedom/Private' }, deps) as { ok: boolean; error?: string };
  const keyed = hosts().find((item) => item.id === 'h-keyed')!;
  const subConfig = configs().find((config) => config.path.endsWith('/Sub'));
  // The round's last line holds either way: nothing personal is uploaded.
  const line = roundLastLine(data());
  assert.ok(!line.outgoing.keys.some((item) => item.id === 'k-personal'), 'the personal key is never in the outgoing slice');
  if (result.ok) {
    assert.ok(line.foreign.some((ref) => ref.sourceId === 'h-keyed' && ref.targetId === 'k-personal'), 'round would stop on foreignCredentials');
  }
  assert.equal(result.ok, false, `group.update accepted: h-keyed now in ${keyed.group} on ${keyed.identityFileId}, sub-config ${subConfig?.path} on ${subConfig?.identityFileId}`);
  assert.match(result.error ?? '', /ключ из другого пространства/);
  assert.equal(keyed.group, 'Private', 'nothing saved');
});

test('guards-2 B: host.update moving a personal host that runs a personal script into Freedom must be refused (3.12: no new script references)', async () => {
  const { deps, hosts, data } = setUp();
  const result = await handleVaultAgentOp('host.update', { hostId: 'h-script', group: 'Freedom' }, deps) as { ok: boolean; error?: string };
  const line = roundLastLine(data());
  assert.ok(!line.outgoing.snippets.some((item) => item.id === 's-personal'), 'the personal script is never in the outgoing slice');
  if (result.ok) {
    assert.ok(line.foreign.some((ref) => ref.sourceId === 'h-script' && ref.targetId === 's-personal'), 'round would stop on foreignCredentials');
  }
  assert.equal(result.ok, false, `host.update accepted: h-script now in ${hosts().find((item) => item.id === 'h-script')?.group}`);
  assert.match(result.error ?? '', /«my token script»/);
});

test('guards-2 C: group.update moving a personal group whose config runs a personal login script must be refused', async () => {
  const { deps, configs } = setUp();
  const result = await handleVaultAgentOp('group.update', { path: 'Private2', newPath: 'Freedom/Private2' }, deps) as { ok: boolean; error?: string };
  assert.equal(result.ok, false, `group.update accepted: config ${JSON.stringify(configs().find((config) => config.path.endsWith('Private2')))}`);
  assert.match(result.error ?? '', /«my token script»/);
});

test('guards-2 D: still allowed — a rename inside Freedom, an inherited script kept on a Freedom host, a move out to personal', async () => {
  const { deps, hosts } = setUp();
  // An inherited 1.0.0 script reference of a Freedom host stays allowed on an unrelated edit.
  deps.updateHosts(hosts().map((item) => (item.id === 'h-project' ? { ...item, connectScriptIds: ['s-personal'] } : item)));
  const edited = await handleVaultAgentOp('host.update', { hostId: 'h-project', label: 'renamed' }, deps) as { ok: boolean; error?: string };
  assert.equal(edited.ok, true, edited.error);
  // A subgroup rename inside Freedom keeps the inherited script allowed too.
  deps.updateHosts(hosts().map((item) => (item.id === 'h-project' ? { ...item, group: 'Freedom/A' } : item)));
  deps.updateCustomGroups([...deps.getCustomGroups(), 'Freedom/A']);
  const renamed = await handleVaultAgentOp('group.update', { path: 'Freedom/A', newPath: 'Freedom/B' }, deps) as { ok: boolean; error?: string };
  assert.equal(renamed.ok, true, renamed.error);
  assert.equal(hosts().find((item) => item.id === 'h-project')?.group, 'Freedom/B');
  // Moving a personal group elsewhere in the personal space is fine.
  const personal = await handleVaultAgentOp('group.update', { path: 'Private', newPath: 'Mine' }, deps) as { ok: boolean; error?: string };
  assert.equal(personal.ok, true, personal.error);
  // A personal host with only a password still moves (3.15's window is the UI's).
  deps.updateHosts([...hosts(), host('h-plain', 'Private2', { password: 'pw' })]);
  const moved = await handleVaultAgentOp('host.update', { hostId: 'h-plain', group: 'Freedom' }, deps) as { ok: boolean; error?: string };
  assert.equal(moved.ok, true, moved.error);
});

test('guards-2 E: only a subgroup config uses the personal key → refused; an inherited config script renamed inside Freedom → allowed', async () => {
  const { deps, hosts, configs } = setUp();
  deps.updateHosts(hosts().filter((item) => item.id !== 'h-keyed'));
  const refused = await handleVaultAgentOp('group.update', { path: 'Private', newPath: 'Freedom/Private' }, deps) as { ok: boolean; error?: string };
  assert.equal(refused.ok, false, 'the Private/Sub config would bring k-personal into Freedom');
  assert.match(refused.error ?? '', /«my personal key»/);
  assert.ok(configs().some((config) => config.path === 'Private/Sub'), 'nothing saved');
  deps.updateGroupConfigs([...configs(), { path: 'Freedom/A/x', loginScriptId: 's-personal' } as GroupConfig]);
  deps.updateCustomGroups([...deps.getCustomGroups(), 'Freedom/A', 'Freedom/A/x']);
  const renamed = await handleVaultAgentOp('group.update', { path: 'Freedom/A', newPath: 'Freedom/B' }, deps) as { ok: boolean; error?: string };
  assert.equal(renamed.ok, true, renamed.error);
  assert.ok(configs().some((config) => config.path === 'Freedom/B/x' && config.loginScriptId === 's-personal'));
});

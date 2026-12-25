/**
 * Fork (clowder projects, 3.12, 3.6 п. 5): the agent's snippet/script saves
 * never attach a personal script to a project host through the script's
 * targets — refused like host.connectScripts.set, nothing saved.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleVaultAgentOp, type VaultAgentApiDeps } from './vaultAgentBridgeClient.ts';
import { checkAgentCrossSpaceReferences, type ProjectSpace } from '../../domain/projectSpaces.ts';
import type { Host, Snippet } from '../../domain/models.ts';

const TEAM = 'Freedom';
const host = (id: string, group: string, extra: Partial<Host> = {}): Host => ({
  id, label: id, hostname: `${id}.example`, username: 'root', tags: [], os: 'linux', group, ...extra,
} as Host);
const script = (id: string, extra: Partial<Snippet> = {}): Snippet => ({
  id, label: id, command: `echo ${id}-TOKEN`, kind: 'script', trigger: 'onConnect', targets: [], ...extra,
} as unknown as Snippet);

function setup(options: { snippets?: Snippet[]; hosts?: Host[]; listInForce?: boolean } = {}) {
  const state = {
    hosts: options.hosts ?? [host('h-project', TEAM), host('h-own', 'Private')],
    snippets: options.snippets ?? [script('s-personal'), script('s-project', { package: TEAM })],
  };
  const projects = (): ProjectSpace[] => [{
    id: 'team', uid: 'team', groupPath: TEAM, members: { v: 1, keys: [], identities: [], proxyProfiles: [] },
    ...(options.listInForce === false ? { listInForce: false } : {}),
  } as unknown as ProjectSpace];
  const data = (snippets?: Snippet[]) => ({
    hosts: state.hosts, keys: [], identities: [], proxyProfiles: [], snippets: snippets ?? state.snippets,
    customGroups: [TEAM, 'Private'], snippetPackages: [TEAM], groupConfigs: [],
  });
  const deps = {
    getHosts: () => state.hosts,
    getNotes: () => [],
    getCustomGroups: () => [TEAM, 'Private'],
    getGroupConfigs: () => [],
    getPortForwardingRules: () => [],
    getManagedSources: () => [],
    get snippets() { return state.snippets; },
    keys: [], identities: [], knownHosts: [], proxyProfiles: [],
    resolveEffectiveHost: (item: Host) => item,
    updateHosts: (next: Host[]) => { state.hosts = next; },
    updateSnippets: (next: Snippet[]) => { state.snippets = next; },
    // As useVaultAgentBridge wires it (the vault snapshot, or the snippets about to be saved).
    checkProjectSpaces: (item: Host, sourceKind: 'hosts', before?: Host | null, snippets?: Snippet[]) =>
      checkAgentCrossSpaceReferences(item, sourceKind, data(snippets) as never, projects(), before),
  } as unknown as VaultAgentApiDeps;
  return { deps, state };
}

const projectHost = (state: { hosts: Host[] }) => state.hosts.find((item) => item.id === 'h-project')!;

test('3.12: scripts.targets.set / scripts.update / scripts.create / snippets.create / snippets.update refuse a personal script on a Freedom host; nothing is saved', async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['scripts.targets.set', { scriptId: 's-personal', targets: ['h-project'] }],
    ['scripts.update', { scriptId: 's-personal', targets: ['h-project'] }],
    ['snippets.update', { snippetId: 's-personal', targets: ['h-project'] }],
    ['scripts.create', { label: 'new', command: 'echo NEW-TOKEN', trigger: 'onConnect', targets: ['h-project'] }],
    ['snippets.create', { label: 'new', command: 'echo NEW-TOKEN', kind: 'script', trigger: 'onConnect', targets: ['h-project'] }],
  ];
  for (const [op, params] of cases) {
    const { deps, state } = setup();
    const snippetsBefore = state.snippets;
    const hostsBefore = state.hosts;
    const result = await handleVaultAgentOp(op, params, deps) as { ok: boolean; error?: string };
    assert.equal(result.ok, false, `${op} is refused (${JSON.stringify(result)})`);
    assert.match(result.error ?? '', /другого пространства/);
    assert.equal(state.snippets, snippetsBefore, `${op}: snippets not saved`);
    assert.equal(state.hosts, hostsBefore, `${op}: hosts not saved`);
    assert.equal(projectHost(state).connectScriptIds, undefined);
  }
});

test('3.12: a project script on a Freedom host, a personal script on a personal host, and a host that already ran the script are accepted', async () => {
  {
    const { deps, state } = setup();
    const result = await handleVaultAgentOp('scripts.targets.set', { scriptId: 's-project', targets: ['h-project'] }, deps) as { ok: boolean };
    assert.equal(result.ok, true);
    assert.deepEqual(projectHost(state).connectScriptIds, ['s-project']);
  }
  {
    const { deps, state } = setup();
    const result = await handleVaultAgentOp('scripts.targets.set', { scriptId: 's-personal', targets: ['h-own'] }, deps) as { ok: boolean };
    assert.equal(result.ok, true);
    assert.deepEqual(state.hosts.find((item) => item.id === 'h-own')!.connectScriptIds, ['s-personal']);
  }
  {
    // An inherited script by reference (1.0.0): the Freedom host already runs it; retargeting it to a personal host too is no new reference.
    const { deps, state } = setup({
      hosts: [host('h-project', TEAM, { connectScriptIds: ['s-personal'] }), host('h-own', 'Private')],
      snippets: [script('s-personal', { targets: ['h-project'] })],
    });
    const result = await handleVaultAgentOp('scripts.targets.set', { scriptId: 's-personal', targets: ['h-project', 'h-own'] }, deps) as { ok: boolean };
    assert.equal(result.ok, true);
    assert.deepEqual(projectHost(state).connectScriptIds, ['s-personal']);
  }
  {
    // Freedom before migration_v1: 1.0.0, no check.
    const { deps, state } = setup({ listInForce: false });
    const result = await handleVaultAgentOp('scripts.targets.set', { scriptId: 's-personal', targets: ['h-project'] }, deps) as { ok: boolean };
    assert.equal(result.ok, true);
    assert.deepEqual(projectHost(state).connectScriptIds, ['s-personal']);
  }
});

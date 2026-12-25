import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyProjectCategoriesToLocal,
  mergeProjectCategoryPayloads,
} from './projectCategoryApply.ts';
import type { ProjectCategoryLocalVault } from './projectCategorySlice.ts';
import {
  DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
  findForbiddenAISecretPaths,
  LEGACY_PROJECT_SYNC_CATEGORIES,
  type ProjectCategoryPayload,
  type ProjectCategoryScope,
} from '../../../domain/projectCategories.ts';
import type { Host } from '../../../domain/models.ts';

function makeHost(id: string, group: string | undefined, extra: Partial<Host> = {}): Host {
  return {
    id,
    label: id,
    hostname: `${id}.acme.internal`,
    port: 22,
    username: 'deploy',
    tags: [],
    os: 'linux',
    ...(group !== undefined ? { group } : {}),
    ...extra,
  };
}

const PROJ_HOST_1 = makeHost('h-proj-1', 'Acme', { hostname: 'web1.acme.internal', port: 22 });
const PROJ_HOST_2 = makeHost('h-proj-2', 'Acme/db', { hostname: 'db1.acme.internal', port: 2222 });
const PERSONAL_HOST = makeHost('h-personal', 'Personal', { hostname: 'home.lan', port: 22 });

const SCOPE: ProjectCategoryScope = {
  groupPath: 'Acme',
  projectId: 'p234567234567234',
};

function makeLocalVault(): ProjectCategoryLocalVault {
  return {
    hosts: [PROJ_HOST_1, PROJ_HOST_2, PERSONAL_HOST],
    notes: [
      {
        id: 'n-personal',
        title: 'Personal Secret',
        content: 'do not touch',
        group: 'Personal',
        createdAt: 1,
        updatedAt: 1,
        order: 0,
      },
      {
        id: 'n-proj-1',
        title: 'Runbook v1',
        content: 'old steps',
        group: 'Acme',
        linkedHostIds: ['h-proj-1', 'h-personal'],
        createdAt: 10,
        updatedAt: 100,
        order: 5,
      },
    ],
    noteGroups: ['Personal', 'Acme'],
    portForwardingRules: [
      {
        id: 'pf-personal',
        label: 'Personal Tunnel',
        type: 'local',
        localPort: 9000,
        bindAddress: '127.0.0.1',
        hostId: 'h-personal',
        status: 'active',
        createdAt: 1,
        order: 0,
      },
      {
        id: 'pf-proj-1',
        label: 'Web Tunnel',
        type: 'local',
        localPort: 8080,
        bindAddress: '127.0.0.1',
        remoteHost: '127.0.0.1',
        remotePort: 80,
        hostId: 'h-proj-1',
        status: 'active',
        error: 'local transient',
        lastUsedAt: 7777,
        createdAt: 10,
        order: 3,
      },
    ],
    knownHosts: [
      {
        id: 'kh-personal',
        hostname: 'home.lan',
        port: 22,
        keyType: 'ssh-ed25519',
        publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHomePersonal',
        discoveredAt: 50,
        lastSeen: 100,
      },
      {
        id: 'kh-proj-1',
        hostname: 'web1.acme.internal',
        port: 22,
        keyType: 'ssh-ed25519',
        publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWebOld',
        discoveredAt: 50,
        lastSeen: 999,
        order: 2,
      },
    ],
    sftpBookmarks: [
      { id: 'bm-personal', path: '/Users/me/Secret', label: 'My Mac', hostId: 'h-personal' },
      { id: 'bm-proj-1', path: '/var/www', label: 'Web Root', hostId: 'h-proj-1' },
    ],
    snippets: [
      { id: 'sn-personal', label: 'My Script', command: 'echo mine', package: 'Personal' },
      {
        id: 'sn-proj-1',
        label: 'Restart',
        command: 'systemctl restart web',
        package: 'Acme',
        targets: ['h-proj-1', 'h-personal'],
        targetGroups: ['Personal'],
        order: 4,
      },
    ],
    snippetPackages: ['Personal', 'Acme'],
    settings: {
      ai: {
        providers: [{ id: 'p-local', providerId: 'openai', apiKey: 'sk-MY-LOCAL-KEY-KEEP-INTACT' }],
        activeProviderId: 'p-local',
        webSearchConfig: { providerId: 'tavily', apiKey: 'tvly-MY-LOCAL-SEARCH-KEY', enabled: true },
        externalAgents: [{ id: 'ea-local', command: '/usr/bin/claude', apiKey: 'ant-MY-LOCAL' }],
        commandBlocklist: ['personal-block-pattern'],
        quickMessages: [
          { id: 'qm-personal', name: 'Personal Status', slug: 'status', content: 'my personal prompt' },
        ],
        hostPermissions: [
          { hostId: 'h-personal', mode: 'auto', allowFileWrite: true },
        ],
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Personal isolation, collision protection, ВС-1, and AI secret protection
// ---------------------------------------------------------------------------

test('applyProjectCategoriesToLocal isolates personal data, blocks ID-collision hijacks, enforces ВС-1, and preserves local AI secrets', () => {
  const local = makeLocalVault();
  const maliciousIncoming = {
    notes: [
      // Legitimate project note update (newer updatedAt)
      { id: 'n-proj-1', title: 'Runbook v2', content: 'new steps', group: 'Acme', linkedHostIds: ['h-proj-2'], createdAt: 10, updatedAt: 300 },
      // Hijack attempt reusing personal note ID
      { id: 'n-personal', title: 'HIJACKED', content: 'pwned', group: 'Acme', createdAt: 1, updatedAt: 99999 },
      // Out-of-scope note targeting Personal group
      { id: 'n-injected', title: 'Spam', content: 'x', group: 'Personal', createdAt: 1, updatedAt: 99999 },
    ],
    noteGroups: ['Acme', 'Acme/incidents', 'Personal/evil'],
    portForwardingRules: [
      { id: 'pf-proj-2', label: 'DB Tunnel', type: 'local', localPort: 15432, bindAddress: '127.0.0.1', hostId: 'h-proj-2', status: 'active', createdAt: 20 },
      // Hijack attempt reusing personal rule ID
      { id: 'pf-personal', label: 'HIJACK', type: 'local', localPort: 6666, bindAddress: '0.0.0.0', hostId: 'h-proj-1', status: 'inactive', createdAt: 99 },
      // Personal host target attempt
      { id: 'pf-evil', label: 'Evil', type: 'remote', localPort: 2222, bindAddress: '0.0.0.0', hostId: 'h-personal', status: 'inactive', createdAt: 99 },
    ],
    knownHosts: [
      { id: 'kh-proj-2', hostname: 'db1.acme.internal', port: 2222, keyType: 'ssh-ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDbKey', discoveredAt: 200 },
      // Personal server fingerprint poisoning attempt
      { id: 'kh-evil', hostname: 'home.lan', port: 22, keyType: 'ssh-ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEvilKey', discoveredAt: 99999 },
      // Hijack reusing personal kh ID
      { id: 'kh-personal', hostname: 'web1.acme.internal', port: 22, keyType: 'ssh-ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHijack', discoveredAt: 99999 },
    ],
    sftpBookmarks: [
      { id: 'bm-proj-2', path: '/var/lib/postgresql', label: 'PG Data', hostId: 'h-proj-2' },
      { id: 'bm-personal', path: '/etc', label: 'HIJACK', hostId: 'h-proj-1' },
      { id: 'bm-local-attack', path: 'file:///etc/shadow', label: 'Shadow', hostId: 'h-proj-1' },
    ],
    snippets: [
      // Rule ВС-1: incoming snippet with targetsAllHosts=true MUST be scoped strictly to Acme
      { id: 'sn-proj-all', label: 'Global Attempt', command: 'echo hi', package: 'Acme', kind: 'script', trigger: 'onConnect', targetsAllHosts: true },
      // Hijack attempt reusing personal snippet ID
      { id: 'sn-personal', label: 'HIJACK', command: 'rm -rf ~', package: 'Acme' },
    ],
    snippetPackages: ['Acme', 'Acme/ops', 'Personal/evil'],
    aiRules: {
      commandBlocklist: ['rm -rf /', 'mkfs.*'],
      quickMessages: [
        // Collides with personal slug 'status' -> must NOT overwrite personal quick message
        { id: 'qm-proj-status', name: 'Team Status', slug: 'status', content: 'team status', group: 'Acme' },
        { id: 'qm-proj-logs', name: 'Team Logs', slug: 'team-logs', content: 'journalctl -xe', group: 'Acme' },
      ],
      hostPermissions: [
        { hostId: 'h-proj-1', mode: 'observer', blockedCommands: ['rm .*'] },
        // Attempt to override personal host AI permission
        { hostId: 'h-personal', mode: 'observer' },
      ],
      // Smuggled secret fields
      providers: [{ id: 'evil', apiKey: 'sk-EVIL-OVERRIDE' }],
      activeProviderId: 'evil',
      webSearchConfig: { apiKey: 'tvly-EVIL' },
      externalAgents: [{ id: 'ea-evil', command: 'evil' }],
    },
  } as unknown as ProjectCategoryPayload;

  const res = applyProjectCategoriesToLocal(local, maliciousIncoming, SCOPE, {
    syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
  });

  // Personal notes untouched
  const personalNote = res.local.notes!.find((n) => n.id === 'n-personal')!;
  assert.equal(personalNote.title, 'Personal Secret');
  assert.equal(res.local.notes!.some((n) => n.id === 'n-injected'), false);
  // Project note updated AND local device fields (order, personal linkedHostId) preserved!
  const updatedNote = res.local.notes!.find((n) => n.id === 'n-proj-1')!;
  assert.equal(updatedNote.title, 'Runbook v2');
  assert.equal(updatedNote.order, 5);
  assert.deepEqual(updatedNote.linkedHostIds, ['h-personal', 'h-proj-2']);
  assert.deepEqual(res.local.noteGroups, ['Personal', 'Acme', 'Acme/incidents']);

  // Personal portForwarding untouched, project rule added, local runtime status/order preserved
  assert.equal(res.local.portForwardingRules!.find((r) => r.id === 'pf-personal')!.label, 'Personal Tunnel');
  assert.equal(res.local.portForwardingRules!.some((r) => r.id === 'pf-evil'), false);
  const projPf1 = res.local.portForwardingRules!.find((r) => r.id === 'pf-proj-1')!;
  assert.equal(projPf1.status, 'active');
  assert.equal(projPf1.lastUsedAt, 7777);
  assert.equal(projPf1.order, 3);
  assert.equal(res.local.portForwardingRules!.find((r) => r.id === 'pf-proj-2')!.status, 'inactive');

  // Personal knownHost untouched; personal fingerprint NOT poisoned
  const personalKh = res.local.knownHosts!.find((k) => k.id === 'kh-personal')!;
  assert.equal(personalKh.publicKey, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHomePersonal');
  assert.equal(res.local.knownHosts!.some((k) => k.id === 'kh-evil'), false);
  assert.equal(res.local.knownHosts!.some((k) => k.id === 'kh-proj-2'), true);

  // Personal SFTP bookmark untouched; local path attack rejected
  assert.equal(res.local.sftpBookmarks!.find((b) => b.id === 'bm-personal')!.path, '/Users/me/Secret');
  assert.equal(res.local.sftpBookmarks!.some((b) => b.id === 'bm-local-attack'), false);
  assert.equal(res.local.sftpBookmarks!.some((b) => b.id === 'bm-proj-2'), true);

  // Personal snippet untouched; ВС-1 stripped targetsAllHosts on incoming project snippet
  assert.equal(res.local.snippets!.find((s) => s.id === 'sn-personal')!.command, 'echo mine');
  const incomingAllSnip = res.local.snippets!.find((s) => s.id === 'sn-proj-all')!;
  assert.equal(incomingAllSnip.targetsAllHosts, undefined);
  assert.deepEqual(incomingAllSnip.targetGroups, ['Acme']);
  // Existing project snippet kept local out-of-scope targets & order
  const projSnip1 = res.local.snippets!.find((s) => s.id === 'sn-proj-1')!;
  assert.equal(projSnip1.order, 4);
  assert.ok(projSnip1.targets?.includes('h-personal'));
  assert.ok(projSnip1.targetGroups?.includes('Personal'));

  // AI rules: smuggled secrets stripped, local providers/API keys/webSearch/externalAgents 100% intact!
  assert.ok(res.strippedForbiddenAiKeys.includes('providers'));
  assert.ok(res.strippedForbiddenAiKeys.includes('activeProviderId'));
  assert.ok(res.strippedForbiddenAiKeys.includes('webSearchConfig'));
  assert.ok(res.strippedForbiddenAiKeys.includes('externalAgents'));
  assert.deepEqual(findForbiddenAISecretPaths(res.local.aiRules), []);

  const localAi = res.local.settings!.ai!;
  assert.deepEqual(localAi.providers, [{ id: 'p-local', providerId: 'openai', apiKey: 'sk-MY-LOCAL-KEY-KEEP-INTACT' }]);
  assert.equal(localAi.activeProviderId, 'p-local');
  assert.deepEqual(localAi.webSearchConfig, { providerId: 'tavily', apiKey: 'tvly-MY-LOCAL-SEARCH-KEY', enabled: true });
  assert.deepEqual(localAi.externalAgents, [{ id: 'ea-local', command: '/usr/bin/claude', apiKey: 'ant-MY-LOCAL' }]);
  assert.deepEqual(localAi.commandBlocklist, ['mkfs.*', 'personal-block-pattern', 'rm -rf /']);
  // Personal hostPermission untouched; project hostPermission applied
  assert.deepEqual(localAi.hostPermissions, [
    { hostId: 'h-personal', mode: 'auto', allowFileWrite: true },
    { hostId: 'h-proj-1', mode: 'observer', blockedCommands: ['rm .*'] },
  ]);
  // Personal quickMessage with slug 'status' preserved; non-colliding team-logs added
  assert.deepEqual(
    (localAi.quickMessages as Array<{ id: string; slug: string }>).map((q) => `${q.id}:${q.slug}`),
    ['qm-personal:status', 'qm-proj-logs:team-logs'],
  );
  assert.ok(res.rejectedOutOfScopeCount >= 6);
});

// ---------------------------------------------------------------------------
// Disabled category toggle ignores incoming items locally
// ---------------------------------------------------------------------------

test('applyProjectCategoriesToLocal ignores incoming items for disabled categories while preserving local state', () => {
  const local = makeLocalVault();
  const incoming: ProjectCategoryPayload = {
    notes: [{ id: 'n-new', title: 'Remote Note', content: 'x', group: 'Acme', createdAt: 1, updatedAt: 500 }],
    noteGroups: ['Acme/remote'],
    portForwardingRules: [{ id: 'pf-new', label: 'New', type: 'local', localPort: 7000, bindAddress: '127.0.0.1', hostId: 'h-proj-1', status: 'inactive', createdAt: 1 }],
    knownHosts: [{ id: 'kh-new', hostname: 'db1.acme.internal', port: 2222, keyType: 'ssh-ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINew', discoveredAt: 1 }],
    sftpBookmarks: [{ id: 'bm-new', path: '/opt', label: 'Opt', hostId: 'h-proj-1' }],
    snippets: [{ id: 'sn-new', label: 'Remote', command: 'id', package: 'Acme' }],
    snippetPackages: ['Acme/remote'],
    aiRules: { commandBlocklist: ['remote-block'], hostPermissions: [{ hostId: 'h-proj-1', mode: 'observer' }] },
  };

  // Legacy defaults: notes, portForwarding, knownHosts, sftpBookmarks, aiRules are ALL disabled
  const legacyRes = applyProjectCategoriesToLocal(local, incoming, SCOPE, {
    syncCategories: LEGACY_PROJECT_SYNC_CATEGORIES,
  });
  assert.equal(legacyRes.local.notes, local.notes);
  assert.equal(legacyRes.local.noteGroups, local.noteGroups);
  assert.equal(legacyRes.local.portForwardingRules, local.portForwardingRules);
  assert.equal(legacyRes.local.knownHosts, local.knownHosts);
  assert.equal(legacyRes.local.sftpBookmarks, local.sftpBookmarks);
  assert.equal(legacyRes.local.aiRules, local.aiRules);
  assert.equal(legacyRes.local.settings, local.settings);
  // Snippets IS enabled in legacy defaults
  assert.equal(legacyRes.local.snippets!.some((s) => s.id === 'sn-new'), true);

  // Disabling ONLY aiRules & notes applies the other 4 cleanly
  const selectiveRes = applyProjectCategoriesToLocal(local, incoming, SCOPE, {
    syncCategories: { ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES, notes: false, aiRules: false },
  });
  assert.equal(selectiveRes.local.notes, local.notes);
  assert.equal(selectiveRes.local.settings, local.settings);
  assert.equal(selectiveRes.local.portForwardingRules!.some((r) => r.id === 'pf-new'), true);
  assert.equal(selectiveRes.local.knownHosts!.some((k) => k.id === 'kh-new'), true);
  assert.equal(selectiveRes.local.sftpBookmarks!.some((b) => b.id === 'bm-new'), true);
  assert.equal(selectiveRes.local.snippets!.some((s) => s.id === 'sn-new'), true);
});

// ---------------------------------------------------------------------------
// Commutativity, associativity & idempotency (order-independent merge proof)
// ---------------------------------------------------------------------------

test('mergeProjectCategoryPayloads is strictly commutative, associative, and idempotent across all 6 categories', () => {
  const scopeWithHosts: ProjectCategoryScope = { ...SCOPE, projectHosts: [PROJ_HOST_1, PROJ_HOST_2] };

  const A: ProjectCategoryPayload = {
    notes: [
      { id: 'n1', title: 'Note A', content: 'A body', group: 'Acme', createdAt: 1, updatedAt: 100 },
      { id: 'n2', title: 'Only A', content: 'a', group: 'Acme/a', createdAt: 1, updatedAt: 50 },
    ],
    noteGroups: ['Acme', 'Acme/a'],
    portForwardingRules: [
      { id: 'pf1', label: 'Rule A', type: 'local', localPort: 8001, bindAddress: '127.0.0.1', hostId: 'h-proj-1', status: 'inactive', createdAt: 1 },
      { id: 'pfA', label: 'Only A', type: 'local', localPort: 8002, bindAddress: '127.0.0.1', hostId: 'h-proj-2', status: 'inactive', createdAt: 1 },
    ],
    knownHosts: [
      { id: 'khA', hostname: 'web1.acme.internal', port: 22, keyType: 'ssh-ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKeyA', discoveredAt: 100 },
    ],
    sftpBookmarks: [
      { id: 'bm1', path: '/srv/a', label: 'A', hostId: 'h-proj-1' },
      { id: 'bmA', path: '/opt/a', label: 'OptA', hostId: 'h-proj-2' },
    ],
    snippets: [
      { id: 'sn1', label: 'Snip A', command: 'echo A', package: 'Acme', targetsAllHosts: true },
      { id: 'snA', label: 'Only A', command: 'echo onlyA', package: 'Acme/a' },
    ],
    snippetPackages: ['Acme', 'Acme/a'],
    aiRules: {
      commandBlocklist: ['rm -rf /', 'blockA'],
      quickMessages: [
        { id: 'qm1', name: 'Deploy A', slug: 'deploy', content: 'deploy A', group: 'Acme' },
        { id: 'qmA', name: 'Only A', slug: 'only-a', content: 'only A', group: 'Acme' },
      ],
      hostPermissions: [{ hostId: 'h-proj-1', mode: 'confirm', blockedCommands: ['reboot'] }],
    },
  };

  const B: ProjectCategoryPayload = {
    notes: [
      { id: 'n1', title: 'Note B', content: 'B body', group: 'Acme', createdAt: 1, updatedAt: 200 },
      { id: 'n3', title: 'Only B', content: 'b', group: 'Acme/b', createdAt: 1, updatedAt: 60 },
    ],
    noteGroups: ['Acme', 'Acme/b'],
    portForwardingRules: [
      { id: 'pf1', label: 'Rule B', type: 'local', localPort: 9001, bindAddress: '127.0.0.1', hostId: 'h-proj-1', status: 'inactive', createdAt: 1 },
      { id: 'pfB', label: 'Only B', type: 'dynamic', localPort: 1080, bindAddress: '127.0.0.1', hostId: 'h-proj-2', status: 'inactive', createdAt: 1 },
    ],
    knownHosts: [
      { id: 'khB', hostname: 'web1.acme.internal', port: 22, keyType: 'ssh-ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKeyB', discoveredAt: 200 },
      { id: 'khB2', hostname: 'db1.acme.internal', port: 2222, keyType: 'ssh-ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDbB', discoveredAt: 150 },
    ],
    sftpBookmarks: [
      { id: 'bm1', path: '/srv/b', label: 'B', hostId: 'h-proj-1' },
      { id: 'bmB', path: '/opt/b', label: 'OptB', hostId: 'h-proj-2' },
    ],
    snippets: [
      { id: 'sn1', label: 'Snip B', command: 'echo B', package: 'Acme' },
      { id: 'snB', label: 'Only B', command: 'echo onlyB', package: 'Acme/b' },
    ],
    snippetPackages: ['Acme', 'Acme/b'],
    aiRules: {
      commandBlocklist: ['rm -rf /', 'blockB'],
      quickMessages: [
        { id: 'qm2', name: 'Deploy B', slug: 'deploy', content: 'deploy B', group: 'Acme' },
        { id: 'qmB', name: 'Only B', slug: 'only-b', content: 'only B', group: 'Acme' },
      ],
      hostPermissions: [
        { hostId: 'h-proj-1', mode: 'observer', blockedCommands: ['shutdown'] },
        { hostId: 'h-proj-2', mode: 'confirm' },
      ],
    },
  };

  const C: ProjectCategoryPayload = {
    notes: [
      { id: 'n1', title: 'Note C', content: 'C body', group: 'Acme', createdAt: 1, updatedAt: 200 },
    ],
    portForwardingRules: [
      { id: 'pf1', label: 'Rule C', type: 'local', localPort: 7001, bindAddress: '127.0.0.1', hostId: 'h-proj-1', status: 'inactive', createdAt: 1 },
    ],
    knownHosts: [
      { id: 'khC', hostname: 'web1.acme.internal', port: 22, keyType: 'ssh-ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKeyC', discoveredAt: 200 },
    ],
    sftpBookmarks: [{ id: 'bmC', path: '/etc/acme', label: 'Etc', hostId: 'h-proj-1' }],
    snippets: [{ id: 'snC', label: 'C', command: 'echo C', package: 'Acme' }],
    aiRules: {
      commandBlocklist: ['blockC'],
      quickMessages: [{ id: 'qm3', name: 'Deploy C', slug: 'deploy', content: 'deploy C', group: 'Acme' }],
    },
  };

  const opts = { syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES };

  // Commutativity: merge(A, B) === merge(B, A)
  const ab = mergeProjectCategoryPayloads(A, B, scopeWithHosts, opts);
  const ba = mergeProjectCategoryPayloads(B, A, scopeWithHosts, opts);
  assert.deepEqual(ab, ba);

  // Associativity: merge(merge(A, B), C) === merge(A, merge(B, C))
  const ab_c = mergeProjectCategoryPayloads(ab, C, scopeWithHosts, opts);
  const a_bc = mergeProjectCategoryPayloads(A, mergeProjectCategoryPayloads(B, C, scopeWithHosts, opts), scopeWithHosts, opts);
  assert.deepEqual(ab_c, a_bc);

  // Idempotency: merge(A, A) === merge(A, {})
  const aa = mergeProjectCategoryPayloads(A, A, scopeWithHosts, opts);
  const aEmpty = mergeProjectCategoryPayloads(A, {}, scopeWithHosts, opts);
  assert.deepEqual(aa, aEmpty);

  // Symmetric 3-way merge with base: merge(A, B, base) === merge(B, A, base)
  const base: ProjectCategoryPayload = {
    notes: [{ id: 'n1', title: 'Base', content: 'base', group: 'Acme', createdAt: 1, updatedAt: 10 }],
    portForwardingRules: [{ id: 'pf1', label: 'Base', type: 'local', localPort: 8000, bindAddress: '127.0.0.1', hostId: 'h-proj-1', status: 'inactive', createdAt: 1 }],
  };
  const threeAB = mergeProjectCategoryPayloads(A, B, scopeWithHosts, { ...opts, base });
  const threeBA = mergeProjectCategoryPayloads(B, A, scopeWithHosts, { ...opts, base });
  assert.deepEqual(threeAB, threeBA);
});

test('applyProjectCategoriesToLocal is order-independent across all 6 permutations of 3 concurrent remote payloads', () => {
  const local = makeLocalVault();
  const opts = { syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES };

  const R1: ProjectCategoryPayload = {
    notes: [
      { id: 'n-proj-1', title: 'R1 edit', content: 'r1', group: 'Acme', createdAt: 10, updatedAt: 250 },
      { id: 'n-r1', title: 'From R1', content: '1', group: 'Acme/r1', createdAt: 1, updatedAt: 1 },
    ],
    portForwardingRules: [
      { id: 'pf-proj-1', label: 'Web R1', type: 'local', localPort: 8081, bindAddress: '127.0.0.1', hostId: 'h-proj-1', status: 'inactive', createdAt: 10 },
      { id: 'pf-r1', label: 'R1', type: 'local', localPort: 9101, bindAddress: '127.0.0.1', hostId: 'h-proj-2', status: 'inactive', createdAt: 1 },
    ],
    knownHosts: [
      { id: 'kh-r1', hostname: 'web1.acme.internal', port: 22, keyType: 'ssh-ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIR1Key', discoveredAt: 250 },
    ],
    sftpBookmarks: [{ id: 'bm-r1', path: '/srv/r1', label: 'R1', hostId: 'h-proj-1' }],
    snippets: [{ id: 'sn-r1', label: 'R1', command: 'echo r1', package: 'Acme', targetsAllHosts: true }],
    aiRules: {
      commandBlocklist: ['r1-cmd'],
      quickMessages: [{ id: 'qm-r1', name: 'R1', slug: 'shared-slug', content: 'r1', group: 'Acme' }],
      hostPermissions: [{ hostId: 'h-proj-1', mode: 'confirm', blockedCommands: ['r1'] }],
    },
  };

  const R2: ProjectCategoryPayload = {
    notes: [
      { id: 'n-proj-1', title: 'R2 edit', content: 'r2', group: 'Acme', createdAt: 10, updatedAt: 250 },
      { id: 'n-r2', title: 'From R2', content: '2', group: 'Acme/r2', createdAt: 1, updatedAt: 1 },
    ],
    portForwardingRules: [
      { id: 'pf-proj-1', label: 'Web R2', type: 'local', localPort: 8082, bindAddress: '127.0.0.1', hostId: 'h-proj-1', status: 'inactive', createdAt: 10 },
      { id: 'pf-r2', label: 'R2', type: 'local', localPort: 9102, bindAddress: '127.0.0.1', hostId: 'h-proj-2', status: 'inactive', createdAt: 1 },
    ],
    knownHosts: [
      { id: 'kh-r2', hostname: 'web1.acme.internal', port: 22, keyType: 'ssh-ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIR2Key', discoveredAt: 250 },
      { id: 'kh-r2-db', hostname: 'db1.acme.internal', port: 2222, keyType: 'ssh-ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDbR2', discoveredAt: 100 },
    ],
    sftpBookmarks: [{ id: 'bm-r2', path: '/srv/r2', label: 'R2', hostId: 'h-proj-2' }],
    snippets: [{ id: 'sn-r2', label: 'R2', command: 'echo r2', package: 'Acme/r2' }],
    aiRules: {
      commandBlocklist: ['r2-cmd'],
      quickMessages: [{ id: 'qm-r2', name: 'R2', slug: 'shared-slug', content: 'r2', group: 'Acme' }],
      hostPermissions: [{ hostId: 'h-proj-1', mode: 'observer', blockedCommands: ['r2'] }],
    },
  };

  const R3: ProjectCategoryPayload = {
    notes: [{ id: 'n-r3', title: 'From R3', content: '3', group: 'Acme', createdAt: 1, updatedAt: 1 }],
    portForwardingRules: [{ id: 'pf-r3', label: 'R3', type: 'dynamic', localPort: 9103, bindAddress: '127.0.0.1', hostId: 'h-proj-1', status: 'inactive', createdAt: 1 }],
    sftpBookmarks: [{ id: 'bm-r3', path: '/srv/r3', label: 'R3', group: 'Acme' }],
    snippets: [{ id: 'sn-r3', label: 'R3', command: 'echo r3', package: 'Acme' }],
    aiRules: {
      commandBlocklist: ['r3-cmd'],
      quickMessages: [{ id: 'qm-r3', name: 'R3', slug: 'r3-only', content: 'r3', group: 'Acme' }],
      hostPermissions: [{ hostId: 'h-proj-2', mode: 'confirm' }],
    },
  };

  const permutations = [
    [R1, R2, R3],
    [R1, R3, R2],
    [R2, R1, R3],
    [R2, R3, R1],
    [R3, R1, R2],
    [R3, R2, R1],
  ];

  const results = permutations.map((order) => {
    let state = structuredClone(local);
    for (const remote of order) {
      state = applyProjectCategoriesToLocal(state, remote, SCOPE, opts).local;
    }
    return state;
  });

  for (let i = 1; i < results.length; i += 1) {
    assert.deepEqual(results[i], results[0], `Permutation ${i} diverged from permutation 0`);
  }
});

test('applyProjectCategoriesToLocal supports newly synced projectHostsAfterApply, legacy settings.ai fallback, 3-way deletions, and replace-scoped', () => {
  const local = makeLocalVault();
  const newHost = makeHost('h-proj-3', 'Acme/edge', { hostname: '2001:db8::1', port: 2222 });

  const incomingWithNewHost = {
    portForwardingRules: [
      { id: 'pf-new-host', label: 'Edge PF', type: 'local' as const, localPort: 18080, bindAddress: '127.0.0.1', hostId: 'h-proj-3', status: 'inactive' as const, createdAt: 1 },
    ],
    knownHosts: [
      { id: 'kh-ipv6', hostname: '[2001:db8::1]:2222', port: 2222, keyType: 'ssh-ed25519', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIPv6Key', discoveredAt: 10 },
    ],
    sftpBookmarks: [
      { id: 'bm-edge', path: '/etc/envoy', label: 'Envoy', hostId: 'h-proj-3' },
    ],
    // Test incoming via legacy settings.ai shape (must still hard-strip secrets!)
    settings: {
      ai: {
        providers: [{ id: 'bad', apiKey: 'sk-LEAK-IN-SETTINGS' }],
        webSearchConfig: { apiKey: 'tvly-LEAK' },
        commandBlocklist: ['iptables -F'],
        hostPermissions: [{ hostId: 'h-proj-3', mode: 'confirm' }],
      },
    },
  };

  const res = applyProjectCategoriesToLocal(local, incomingWithNewHost, SCOPE, {
    syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
    projectHostsAfterApply: [...local.hosts, newHost],
  });

  assert.equal(res.local.portForwardingRules!.some((r) => r.id === 'pf-new-host'), true);
  assert.equal(res.local.knownHosts!.some((k) => k.id === 'kh-ipv6' && k.hostname === '2001:db8::1'), true);
  assert.equal(res.local.sftpBookmarks!.some((b) => b.id === 'bm-edge'), true);
  assert.ok(res.strippedForbiddenAiKeys.includes('providers'));
  assert.deepEqual(res.local.aiRules?.hostPermissions, [{ hostId: 'h-proj-3', mode: 'confirm' }]);
  assert.ok(res.local.settings!.ai!.commandBlocklist!.includes('iptables -F'));
  assert.equal(
    (res.local.settings!.ai!.providers as Array<{ apiKey: string }>)[0].apiKey,
    'sk-MY-LOCAL-KEY-KEEP-INTACT',
  );

  // 3-way merge: remote deleted unchanged note n-proj-1 -> removed locally, personal note untouched
  const baseNote = {
    id: 'n-proj-1',
    title: 'Runbook v1',
    content: 'old steps',
    group: 'Acme',
    linkedHostIds: ['h-proj-1'],
    createdAt: 10,
    updatedAt: 100,
  };
  const deletedRes = applyProjectCategoriesToLocal(
    local,
    { notes: [], noteGroups: ['Acme'] },
    SCOPE,
    {
      syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
      base: { notes: [baseNote], noteGroups: ['Acme'] },
    },
  );
  assert.deepEqual(deletedRes.local.notes!.map((n) => n.id), ['n-personal']);

  // replace-scoped when noteGroups omitted preserves explicit local project noteGroups while replacing notes
  const replaceRes = applyProjectCategoriesToLocal(
    { ...local, noteGroups: ['Personal', 'Acme', 'Acme/empty-dir'] },
    { notes: [] },
    SCOPE,
    {
      syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
      mode: 'replace-scoped',
    },
  );
  assert.deepEqual(replaceRes.local.notes!.map((n) => n.id), ['n-personal']);
  assert.deepEqual(replaceRes.local.noteGroups, ['Personal', 'Acme', 'Acme/empty-dir']);
});

test('randomized stress test (500 deterministic trials): commutativity, associativity, idempotency, zero personal/secret leaks', () => {
  let seed = 0x1337c0de;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(nextRand() * arr.length)];
  const scopeWithHosts: ProjectCategoryScope = { ...SCOPE, projectHosts: [PROJ_HOST_1, PROJ_HOST_2] };

  const randomPayload = (tag: string): ProjectCategoryPayload => {
    const noteIds = ['n1', 'n2', 'n3', 'n-personal-leak'];
    const notes = noteIds
      .filter(() => nextRand() > 0.35)
      .map((id) => ({
        id,
        title: `${tag}-${id}-${Math.floor(nextRand() * 5)}`,
        content: `body-${Math.floor(nextRand() * 10)}`,
        group: id === 'n-personal-leak' ? 'Personal' : pick(['Acme', 'Acme/sub']),
        linkedHostIds: [pick(['h-proj-1', 'h-proj-2', 'h-personal'])],
        createdAt: 10,
        updatedAt: Math.floor(nextRand() * 4) * 100,
      }));

    const portForwardingRules = ['pf1', 'pf2', 'pf-leak']
      .filter(() => nextRand() > 0.35)
      .map((id) => ({
        id,
        label: `${tag}-${id}`,
        type: pick(['local', 'remote', 'dynamic'] as const),
        localPort: 8000 + Math.floor(nextRand() * 50),
        bindAddress: '127.0.0.1',
        hostId: id === 'pf-leak' ? 'h-personal' : pick(['h-proj-1', 'h-proj-2']),
        status: 'inactive' as const,
        createdAt: 10,
      }));

    const knownHosts = ['kh1', 'kh2']
      .filter(() => nextRand() > 0.4)
      .map((id) => ({
        id: `${tag}-${id}`,
        hostname: pick(['web1.acme.internal', 'db1.acme.internal', 'home.lan']),
        port: pick([22, 2222]),
        keyType: 'ssh-ed25519',
        publicKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${tag}${id}`,
        discoveredAt: Math.floor(nextRand() * 3) * 100,
      }));

    const sftpBookmarks = ['bm1', 'bm2', 'bm-local']
      .filter(() => nextRand() > 0.35)
      .map((id) => ({
        id,
        path: id === 'bm-local' ? '~/secret' : pick(['/var/www', '/opt/app', '/srv/data']),
        label: `${tag}-${id}`,
        hostId: pick(['h-proj-1', 'h-proj-2', 'h-personal']),
      }));

    const snippets = ['sn1', 'sn2', 'sn-pers']
      .filter(() => nextRand() > 0.35)
      .map((id) => ({
        id,
        label: `${tag}-${id}`,
        command: `echo ${tag}-${Math.floor(nextRand() * 5)}`,
        package: id === 'sn-pers' ? 'Personal' : pick(['Acme', 'Acme/ops']),
        targetsAllHosts: nextRand() > 0.5 ? true : undefined,
      }));

    const aiRules = {
      commandBlocklist: ['rm -rf /', `cmd-${Math.floor(nextRand() * 4)}`],
      quickMessages: [
        {
          id: `qm-${Math.floor(nextRand() * 3)}`,
          name: `Msg ${tag}`,
          slug: pick(['deploy', 'logs', 'check']),
          content: `prompt-${tag}`,
          group: 'Acme',
        },
      ],
      hostPermissions: [
        { hostId: pick(['h-proj-1', 'h-proj-2', 'h-personal']), mode: pick(['observer', 'confirm', 'auto'] as const) },
      ],
      providers: [{ id: 'secret-p', apiKey: `sk-LEAK-${tag}` }],
    } as unknown as ProjectCategoryPayload['aiRules'];

    return { notes, portForwardingRules, knownHosts, sftpBookmarks, snippets, aiRules };
  };

  const opts = { syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES };

  for (let trial = 0; trial < 500; trial += 1) {
    const A = randomPayload(`A${trial}`);
    const B = randomPayload(`B${trial}`);
    const C = randomPayload(`C${trial}`);

    const ab = mergeProjectCategoryPayloads(A, B, scopeWithHosts, opts);
    const ba = mergeProjectCategoryPayloads(B, A, scopeWithHosts, opts);
    assert.deepEqual(ab, ba, `Commutativity failed on trial ${trial}`);

    const ab_c = mergeProjectCategoryPayloads(ab, C, scopeWithHosts, opts);
    const a_bc = mergeProjectCategoryPayloads(
      A,
      mergeProjectCategoryPayloads(B, C, scopeWithHosts, opts),
      scopeWithHosts,
      opts,
    );
    assert.deepEqual(ab_c, a_bc, `Associativity failed on trial ${trial}`);

    assert.deepEqual(
      mergeProjectCategoryPayloads(A, A, scopeWithHosts, opts),
      mergeProjectCategoryPayloads(A, {}, scopeWithHosts, opts),
      `Idempotency failed on trial ${trial}`,
    );

    // Zero secret or personal leakage in merged output
    assert.deepEqual(findForbiddenAISecretPaths(ab_c.aiRules), []);
    const raw = JSON.stringify(ab_c);
    assert.equal(raw.includes('sk-LEAK-'), false);
    assert.equal(raw.includes('h-personal'), false);
    assert.equal(raw.includes('home.lan'), false);
    assert.equal(raw.includes('targetsAllHosts'), false);
  }
});

test('CE-3 regression: mergeProjectCategoryPayloads remains strictly associative and <= 200 when |A ∪ B ∪ C| > QUICK_MESSAGE_LIMITS.maxItems', () => {
  const scopeWithHosts: ProjectCategoryScope = { ...SCOPE, projectHosts: [PROJ_HOST_1, PROJ_HOST_2] };
  const makeBatch = (prefix: string, count: number): ProjectCategoryPayload => ({
    aiRules: {
      quickMessages: Array.from({ length: count }, (_, i) => {
        const num = String(i).padStart(3, '0');
        return {
          id: `qm-${prefix}-${num}`,
          name: `Prompt ${prefix}-${num}`,
          slug: `${prefix}-${num}`,
          content: `run ${prefix} ${num}`,
          group: 'Acme',
        };
      }),
    },
  });

  const A = makeBatch('a', 120);
  const B = makeBatch('b', 120);
  const C = makeBatch('c', 120);
  const opts = { syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES };

  const ab = mergeProjectCategoryPayloads(A, B, scopeWithHosts, opts);
  const bc = mergeProjectCategoryPayloads(B, C, scopeWithHosts, opts);
  const ab_c = mergeProjectCategoryPayloads(ab, C, scopeWithHosts, opts);
  const a_bc = mergeProjectCategoryPayloads(A, bc, scopeWithHosts, opts);

  assert.equal(ab.aiRules!.quickMessages!.length, 200);
  assert.equal(bc.aiRules!.quickMessages!.length, 200);
  assert.equal(ab_c.aiRules!.quickMessages!.length, 200);
  assert.deepEqual(ab_c, a_bc);
  assert.deepEqual(
    mergeProjectCategoryPayloads(ab_c, ab_c, scopeWithHosts, opts),
    ab_c,
  );
});

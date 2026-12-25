import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assertNoForbiddenAISecrets,
  DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
  enforceProjectSnippetRunAllScope,
  evaluateAiSnippetCreationTarget,
  evaluateProjectSnippetOnPersonalHost,
  evaluateSnippetShareSecurityNotice,
  extractProjectAIRules,
  extractProjectHostSftpBookmarks,
  extractProjectKnownHosts,
  extractProjectNotes,
  extractProjectPortForwardingRules,
  extractProjectSftpBookmarks,
  extractProjectSnippets,
  findForbiddenAISecretPaths,
  isLegacyProjectSyncCategories,
  isPersonalLocalSftpPath,
  LEGACY_PROJECT_SYNC_CATEGORIES,
  normalizeKnownHostPattern,
  normalizeProjectSyncCategories,
  orderSnippetsForHostPicker,
  resolveProjectCategoryScope,
  resolveProjectSnippetTargetHosts,
  sanitizeProjectAIRules,
  sanitizeProjectKnownHost,
  sanitizeProjectNote,
  sanitizeProjectPortForwardingRule,
  sanitizeProjectSftpBookmark,
  sanitizeProjectSnippet,
  stripHostSftpBookmarks,
  validateSnippetSpaceTransfer,
  type ProjectCategoryScope,
  type ProjectSftpBookmark,
} from './projectCategories.ts';
import type {
  Host,
  KnownHost,
  PortForwardingRule,
  Snippet,
  VaultNote,
} from './models.ts';

function makeHost(id: string, group: string | undefined, extra: Partial<Host> = {}): Host {
  return {
    id,
    label: id,
    hostname: `${id}.prod.example`,
    port: 22,
    username: 'deploy',
    tags: [],
    os: 'linux',
    ...(group !== undefined ? { group } : {}),
    ...extra,
  };
}

const PROJ_HOST_1 = makeHost('h-proj-1', 'Acme', { hostname: 'web1.acme.internal', port: 2222 });
const PROJ_HOST_2 = makeHost('h-proj-2', 'Acme/db', { hostname: 'db1.acme.internal', port: 22 });
const PROJ_WIN_HOST = makeHost('h-proj-win', 'Acme/win', { hostname: 'win1.acme.internal', port: 22, os: 'windows' });
const OTHER_PROJ_HOST = makeHost('h-other-proj', 'Acme/SubProject', { hostname: 'sub.other.internal', port: 22 });
const PERSONAL_HOST = makeHost('h-personal', 'Personal', { hostname: 'home.lan', port: 22 });
const SERIAL_PROJ_HOST = makeHost('h-serial', 'Acme', { hostname: 'tty0', protocol: 'serial' });

const ALL_HOSTS: Host[] = [
  PROJ_HOST_1,
  PROJ_HOST_2,
  PROJ_WIN_HOST,
  OTHER_PROJ_HOST,
  PERSONAL_HOST,
  SERIAL_PROJ_HOST,
];

const SCOPE: ProjectCategoryScope = {
  groupPath: 'Acme',
  otherGroupPaths: ['Acme/SubProject'],
  projectId: 'p123456723456723',
};

const CTX = resolveProjectCategoryScope(SCOPE, ALL_HOSTS);

// ---------------------------------------------------------------------------
// Category contract normalization & scope resolution
// ---------------------------------------------------------------------------

test('normalizeProjectSyncCategories preserves legacy defaults and always forces hosts=true', () => {
  assert.deepEqual(normalizeProjectSyncCategories(undefined), LEGACY_PROJECT_SYNC_CATEGORIES);
  assert.equal(isLegacyProjectSyncCategories(undefined), true);
  assert.equal(isLegacyProjectSyncCategories(LEGACY_PROJECT_SYNC_CATEGORIES), true);
  assert.equal(isLegacyProjectSyncCategories(DEFAULT_NEW_PROJECT_SYNC_CATEGORIES), false);

  const custom = normalizeProjectSyncCategories(
    {
      hosts: false as unknown as true,
      notes: true,
      aiRules: false,
    },
    'new',
  );
  assert.equal(custom.hosts, true);
  assert.equal(custom.notes, true);
  assert.equal(custom.aiRules, false);
  assert.equal(custom.portForwarding, true);
});

test('resolveProjectCategoryScope excludes personal hosts and nested other projects', () => {
  assert.equal(CTX.projectHostIds.has('h-proj-1'), true);
  assert.equal(CTX.projectHostIds.has('h-proj-2'), true);
  assert.equal(CTX.projectHostIds.has('h-proj-win'), true);
  assert.equal(CTX.projectHostIds.has('h-other-proj'), false);
  assert.equal(CTX.projectHostIds.has('h-personal'), false);
  // Serial host is in projectHostIds but NOT in SSH endpoints
  assert.equal(CTX.projectEndpoints.has('web1.acme.internal:2222'), true);
  assert.equal(CTX.projectEndpoints.has('db1.acme.internal:22'), true);
  assert.equal(CTX.projectEndpoints.has('home.lan:22'), false);
  assert.equal(CTX.projectEndpoints.has('tty0:22'), false);
});

// ---------------------------------------------------------------------------
// 1. Notes
// ---------------------------------------------------------------------------

test('extractProjectNotes isolates project notes, strips personal linkedHostIds & order, ignores personal notes', () => {
  const notes: VaultNote[] = [
    {
      id: 'n-proj-1',
      title: '  Deploy Runbook  ',
      content: '# Steps',
      group: 'Acme/ops',
      tags: ['ops', 'ops', ' prod '],
      linkedHostIds: ['h-proj-1', 'h-personal', 'h-other-proj'],
      createdAt: 100,
      updatedAt: 200,
      order: 7,
      isPinned: true,
    },
    {
      id: 'n-personal-1',
      title: 'Bank PIN',
      content: '1234',
      group: 'Personal',
      createdAt: 1,
      updatedAt: 2,
    },
    {
      id: 'n-ungrouped',
      title: 'Diary',
      content: 'private',
      createdAt: 1,
      updatedAt: 2,
    },
    {
      id: 'n-other-proj',
      title: 'Subproject secret',
      content: 'secret',
      group: 'Acme/SubProject/docs',
      createdAt: 1,
      updatedAt: 2,
    },
  ];
  const noteGroups = ['Personal', 'Acme', 'Acme/empty', 'Acme/SubProject', 'Acme/SubProject/x'];

  const extracted = extractProjectNotes(notes, noteGroups, CTX);

  assert.deepEqual(extracted.notes.map((n) => n.id), ['n-proj-1']);
  assert.deepEqual(extracted.notes[0], {
    id: 'n-proj-1',
    title: 'Deploy Runbook',
    content: '# Steps',
    group: 'Acme/ops',
    tags: ['ops', 'prod'],
    linkedHostIds: ['h-proj-1'],
    createdAt: 100,
    updatedAt: 200,
    isPinned: true,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(extracted.notes[0], 'order'), false);
  assert.deepEqual(extracted.noteGroups, ['Acme', 'Acme/empty', 'Acme/ops']);
  assert.equal(sanitizeProjectNote({ id: 'bad', title: 'x', content: 'y', group: 'Acme2' }, CTX), null);
});

// ---------------------------------------------------------------------------
// 2. Port Forwarding
// ---------------------------------------------------------------------------

test('extractProjectPortForwardingRules keeps only project-host tunnels and strips runtime/device fields', () => {
  const rules: PortForwardingRule[] = [
    {
      id: 'pf-proj',
      label: 'DB Tunnel',
      order: 3,
      type: 'local',
      localPort: 15432,
      bindAddress: '127.0.0.1',
      remoteHost: '127.0.0.1',
      remotePort: 5432,
      hostId: 'h-proj-2',
      autoStart: true,
      status: 'active',
      error: 'stale transient error',
      createdAt: 10,
      lastUsedAt: 99999,
    },
    {
      id: 'pf-personal',
      label: 'Home NAS',
      type: 'local',
      localPort: 8443,
      bindAddress: '127.0.0.1',
      remoteHost: 'localhost',
      remotePort: 443,
      hostId: 'h-personal',
      status: 'inactive',
      createdAt: 10,
    },
    {
      id: 'pf-unbound',
      label: 'Orphan',
      type: 'dynamic',
      localPort: 1080,
      bindAddress: '127.0.0.1',
      status: 'inactive',
      createdAt: 10,
    },
    {
      id: 'pf-other-proj',
      label: 'Other Project',
      type: 'remote',
      localPort: 8080,
      bindAddress: '127.0.0.1',
      hostId: 'h-other-proj',
      status: 'inactive',
      createdAt: 10,
    },
  ];

  const extracted = extractProjectPortForwardingRules(rules, CTX);
  assert.deepEqual(extracted, [
    {
      id: 'pf-proj',
      label: 'DB Tunnel',
      type: 'local',
      localPort: 15432,
      bindAddress: '127.0.0.1',
      remoteHost: '127.0.0.1',
      remotePort: 5432,
      hostId: 'h-proj-2',
      autoStart: true,
      status: 'inactive',
      createdAt: 10,
    },
  ]);
  assert.equal(Object.prototype.hasOwnProperty.call(extracted[0], 'order'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(extracted[0], 'error'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(extracted[0], 'lastUsedAt'), false);

  // Rejects invalid ports
  assert.equal(
    sanitizeProjectPortForwardingRule({ ...rules[0], localPort: 70000 }, CTX),
    null,
  );
});

// ---------------------------------------------------------------------------
// 3. Known Hosts
// ---------------------------------------------------------------------------

test('extractProjectKnownHosts matches exact project host:port only and rejects personal/hashed/wildcard entries', () => {
  const knownHosts: KnownHost[] = [
    {
      id: 'kh-proj-bracketed',
      hostname: '[WEB1.ACME.INTERNAL]:2222',
      port: 2222,
      keyType: 'ssh-ed25519',
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIProjectWeb1Key',
      discoveredAt: 500,
      lastSeen: 9999,
      convertedToHostId: 'h-proj-1',
      order: 4,
    },
    {
      id: 'kh-proj-wrong-port',
      hostname: 'web1.acme.internal',
      port: 22,
      keyType: 'ssh-ed25519',
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWrongPort',
      discoveredAt: 500,
    },
    {
      id: 'kh-personal',
      hostname: 'home.lan',
      port: 22,
      keyType: 'ssh-ed25519',
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPersonalHome',
      discoveredAt: 500,
    },
    {
      id: 'kh-hashed',
      hostname: '|1|abc123=|def456=',
      port: 22,
      keyType: 'ssh-ed25519',
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHashed',
      discoveredAt: 500,
    },
    {
      id: 'kh-wildcard',
      hostname: '*.acme.internal',
      port: 22,
      keyType: 'ssh-ed25519',
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWildcard',
      discoveredAt: 500,
    },
    {
      id: 'kh-proj-personal-converted',
      hostname: 'db1.acme.internal',
      port: 22,
      keyType: 'ssh-ed25519',
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDbKey',
      discoveredAt: 600,
      convertedToHostId: 'h-personal',
    },
  ];

  assert.equal(normalizeKnownHostPattern('|1|abc'), null);
  assert.equal(normalizeKnownHostPattern('*.example.com'), null);

  const extracted = extractProjectKnownHosts(knownHosts, CTX);
  assert.deepEqual(extracted.map((k) => k.id), ['kh-proj-personal-converted', 'kh-proj-bracketed']);

  const webKh = extracted.find((k) => k.id === 'kh-proj-bracketed')!;
  assert.equal(webKh.hostname, 'web1.acme.internal');
  assert.equal(webKh.port, 2222);
  assert.equal(webKh.convertedToHostId, 'h-proj-1');
  assert.ok(webKh.fingerprint && webKh.fingerprint.length > 10);
  assert.equal(Object.prototype.hasOwnProperty.call(webKh, 'order'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(webKh, 'lastSeen'), false);

  const dbKh = extracted.find((k) => k.id === 'kh-proj-personal-converted')!;
  assert.equal(Object.prototype.hasOwnProperty.call(dbKh, 'convertedToHostId'), false);

  assert.equal(sanitizeProjectKnownHost(knownHosts[2], CTX), null);
});

// ---------------------------------------------------------------------------
// 4. SFTP Bookmarks
// ---------------------------------------------------------------------------

test('extractProjectSftpBookmarks blocks personal local paths, unscoped globals, and personal servers', () => {
  assert.equal(isPersonalLocalSftpPath('~/Downloads'), true);
  assert.equal(isPersonalLocalSftpPath('/Users/alice/Documents'), true);
  assert.equal(isPersonalLocalSftpPath('file:///etc/passwd'), true);
  assert.equal(isPersonalLocalSftpPath('C:\\Users\\alice'), true);
  assert.equal(isPersonalLocalSftpPath('C:\\inetpub\\wwwroot', { allowWindowsPath: true }), false);
  assert.equal(isPersonalLocalSftpPath('/var/www/app'), false);

  const bookmarks: Array<ProjectSftpBookmark & Record<string, unknown>> = [
    { id: 'bm-proj-host', path: '/var/log/nginx', label: 'Nginx Logs', hostId: 'h-proj-1' },
    { id: 'bm-proj-group', path: '/opt/acme/releases', label: 'Releases', group: 'Acme/ops' },
    { id: 'bm-proj-win', path: 'C:\\inetpub\\wwwroot', label: 'IIS', hostId: 'h-proj-win' },
    { id: 'bm-win-on-linux', path: 'C:\\Users\\alice\\secrets', label: 'Local C', hostId: 'h-proj-1' },
    { id: 'bm-mac-local', path: '/Users/alice/Desktop', label: 'Mac Desktop', hostId: 'h-proj-1' },
    { id: 'bm-tilde', path: '~/private', label: 'Home', group: 'Acme' },
    { id: 'bm-local-flag', path: '/srv/data', label: 'Local', hostId: 'h-proj-1', isLocal: true },
    { id: 'bm-personal-host', path: '/srv/media', label: 'NAS', hostId: 'h-personal' },
    { id: 'bm-smuggled-host', path: '/srv/media', label: 'Smuggled', hostId: 'h-personal', group: 'Acme' },
    { id: 'bm-unscoped-global', path: '/var/www', label: 'Global', global: true },
    { id: 'bm-other-proj', path: '/srv/other', label: 'Other', group: 'Acme/SubProject' },
  ];

  const extracted = extractProjectSftpBookmarks(bookmarks, CTX);
  assert.deepEqual(extracted.map((b) => b.id), ['bm-proj-group', 'bm-proj-host', 'bm-proj-win']);
  assert.equal(sanitizeProjectSftpBookmark(bookmarks[3], CTX), null);
  assert.equal(sanitizeProjectSftpBookmark(bookmarks[8], CTX), null);

  // Per-host bookmarks extraction & stripping
  const hostWithBms: Host = {
    ...PROJ_HOST_1,
    sftpBookmarks: [
      { id: 'hbm-ok', path: '/etc/nginx', label: 'Nginx' },
      { id: 'hbm-local', path: '~/Downloads', label: 'Local' },
    ],
  };
  const fromHosts = extractProjectHostSftpBookmarks([hostWithBms, PERSONAL_HOST], CTX);
  assert.deepEqual(fromHosts, [{ id: 'hbm-ok', path: '/etc/nginx', label: 'Nginx', hostId: 'h-proj-1' }]);
  assert.equal(Object.prototype.hasOwnProperty.call(stripHostSftpBookmarks(hostWithBms), 'sftpBookmarks'), false);
});

// ---------------------------------------------------------------------------
// 5. Snippets + Rules ВС-1..ВС-5
// ---------------------------------------------------------------------------

test('Rule ВС-1: targetsAllHosts on a project snippet is strictly scoped to project hosts and never runs on personal hosts', () => {
  const globalProjectScript: Snippet = {
    id: 'sn-all',
    label: 'Restart app',
    command: 'systemctl restart app',
    kind: 'script',
    trigger: 'onConnect',
    package: 'Acme/ops',
    targetsAllHosts: true,
    targets: ['h-proj-1', 'h-personal'],
    targetGroups: ['Personal', 'Acme/db'],
    order: 9,
  };

  const sanitized = sanitizeProjectSnippet(globalProjectScript, CTX)!;
  assert.equal(sanitized.targetsAllHosts, undefined);
  assert.deepEqual(sanitized.targets, ['h-proj-1']);
  assert.deepEqual(sanitized.targetGroups, ['Acme', 'Acme/db']);
  assert.equal(Object.prototype.hasOwnProperty.call(sanitized, 'order'), false);

  // Even when resolving the RAW un-sanitized snippet with targetsAllHosts=true:
  const resolvedHosts = resolveProjectSnippetTargetHosts(globalProjectScript, ALL_HOSTS, CTX);
  assert.deepEqual(
    resolvedHosts.map((h) => h.id).sort(),
    ['h-proj-1', 'h-proj-2', 'h-proj-win'],
  );
  assert.equal(resolvedHosts.some((h) => h.id === 'h-personal'), false);
  assert.equal(resolvedHosts.some((h) => h.id === 'h-other-proj'), false);
  assert.equal(resolvedHosts.some((h) => h.id === 'h-serial'), false);

  // Unscoped onOutput trigger is also scoped to project group (never fires on personal sessions)
  const onOutputRaw: Snippet = {
    id: 'sn-out',
    label: 'Watch errors',
    command: 'echo alert',
    kind: 'script',
    trigger: 'onOutput',
    triggerPattern: 'FATAL',
    package: 'Acme',
  };
  const scopedOut = enforceProjectSnippetRunAllScope(onOutputRaw, CTX);
  assert.deepEqual(scopedOut.targetGroups, ['Acme']);
});

test('extractProjectSnippets isolates project packages and excludes personal & nested-project snippets', () => {
  const snippets: Snippet[] = [
    { id: 'sn-proj', label: 'Status', command: 'uptime', package: 'Acme/tools' },
    { id: 'sn-personal', label: 'My home', command: 'ls', package: 'Personal' },
    { id: 'sn-subproj', label: 'Sub', command: 'ls', package: 'Acme/SubProject' },
  ];
  const extracted = extractProjectSnippets(snippets, ['Acme', 'Acme/empty', 'Personal', 'Acme/SubProject'], CTX);
  assert.deepEqual(extracted.snippets.map((s) => s.id), ['sn-proj']);
  assert.deepEqual(extracted.snippetPackages, ['Acme', 'Acme/empty', 'Acme/tools']);
});

test('Rules ВС-2..ВС-5: personal assignment policy, host picker order, AI creation notice, secret warning, two-step transfer', () => {
  // ВС-2
  const bucketDecision = evaluateProjectSnippetOnPersonalHost({ providerKind: 'bucket' });
  assert.equal(bucketDecision.allowed, true);
  assert.equal(bucketDecision.directReferenceWithoutCopy, true);
  assert.equal(bucketDecision.requiresSharedEditWarning, true);
  assert.equal(bucketDecision.requiresRoleWarning, false);
  assert.equal(bucketDecision.canEditOrMove, true);

  const ghViewerDecision = evaluateProjectSnippetOnPersonalHost({ providerKind: 'github_repo', role: 'viewer' });
  assert.equal(ghViewerDecision.requiresRoleWarning, true);
  assert.equal(ghViewerDecision.canEditOrMove, false);

  const projects = [{ id: 'p1', name: 'Acme', groupPath: 'Acme', otherGroupPaths: ['Acme/SubProject'] }];
  const allSnips: Snippet[] = [
    { id: 's-pers', label: 'Personal', command: 'ls' },
    { id: 's-proj', label: 'Project', command: 'df -h', package: 'Acme' },
  ];
  const forProjHost = orderSnippetsForHostPicker(allSnips, PROJ_HOST_1, projects);
  assert.deepEqual(forProjHost.primary.map((s) => s.id), ['s-proj']);
  assert.deepEqual(forProjHost.secondary.map((s) => s.id), ['s-pers']);

  const forPersonalHost = orderSnippetsForHostPicker(allSnips, PERSONAL_HOST, projects);
  assert.deepEqual(forPersonalHost.primary.map((s) => s.id), ['s-pers']);
  assert.deepEqual(forPersonalHost.secondary.map((s) => s.id), ['s-proj']);

  // ВС-3
  const aiInProj = evaluateAiSnippetCreationTarget('Acme/ops', projects, { explicitPackageRequested: true });
  assert.deepEqual(aiInProj, {
    allowed: true,
    inProject: true,
    projectId: 'p1',
    projectName: 'Acme',
    requiresVisibilityNotice: true,
  });
  const aiImplicit = evaluateAiSnippetCreationTarget('Acme/ops', projects, { explicitPackageRequested: false });
  assert.equal(aiImplicit.allowed, false);
  const aiPersonal = evaluateAiSnippetCreationTarget('Personal', projects);
  assert.equal(aiPersonal.inProject, false);
  assert.equal(aiPersonal.requiresVisibilityNotice, false);

  // ВС-4
  const secretNotice = evaluateSnippetShareSecurityNotice('moveToProject', {
    label: 'Deploy',
    command: 'curl -H "Authorization: Bearer sk-live-secret-token-1234567890" https://api.example',
  });
  assert.equal(secretNotice.warnsSharedWithMembers, true);
  assert.equal(secretNotice.warnsAiProviderAccess, true);
  assert.equal(secretNotice.possibleSecretDetected, true);

  const personalNotice = evaluateSnippetShareSecurityNotice('makePersonal', {
    label: 'Deploy',
    command: 'sk-live-secret-token-1234567890',
  });
  assert.equal(personalNotice.warnsSharedWithMembers, false);

  // ВС-5
  assert.deepEqual(validateSnippetSpaceTransfer('p1', 'p2'), {
    allowed: false,
    reason: 'direct_project_to_project_forbidden',
    requiredSteps: ['makePersonal', 'moveToProject'],
  });
  assert.equal(validateSnippetSpaceTransfer('personal', 'p1').allowed, true);
  assert.equal(validateSnippetSpaceTransfer('p1', 'personal').allowed, true);
});

// ---------------------------------------------------------------------------
// 6. AI Rules — HARD SECURITY STRIP PROOF
// ---------------------------------------------------------------------------

test('sanitizeProjectAIRules & extractProjectAIRules HARD STRIP providers, API keys, tokens, webSearchConfig, activeProviderId, externalAgents', () => {
  const dirtySettingsAi = {
    providers: [
      {
        id: 'openai-1',
        providerId: 'openai',
        name: 'My OpenAI',
        apiKey: 'sk-SUPER-SECRET-OPENAI-KEY-99999',
        customHeaders: { Authorization: 'Bearer super-secret-header' },
        baseURL: 'https://private-proxy.internal',
        enabled: true,
      },
    ],
    activeProviderId: 'openai-1',
    activeModelId: 'gpt-5',
    globalPermissionMode: 'auto',
    toolIntegrationMode: 'mcp',
    defaultAgentId: 'catty',
    commandTimeout: 60,
    responseIdleTimeout: 30,
    maxIterations: 20,
    agentModelMap: { catty: 'gpt-5' },
    agentProviderMap: { catty: 'openai-1' },
    agentThinkingMap: { catty: 'high' },
    showTerminalSelectionAction: true,
    webSearchConfig: {
      providerId: 'tavily',
      apiKey: 'tvly-SECRET-SEARCH-KEY-12345',
      apiHost: 'https://api.tavily.com',
      enabled: true,
    },
    externalAgents: [
      {
        id: 'claude-cli',
        name: 'Claude',
        command: '/usr/local/bin/claude',
        apiKey: 'sk-ant-SECRET-EXTERNAL-AGENT',
        env: { ANTHROPIC_API_KEY: 'sk-ant-ENV-SECRET' },
        enabled: true,
      },
    ],
    apiKey: 'top-level-secret-key',
    token: 'top-level-secret-token',
    commandBlocklist: ['rm -rf /', 'mkfs.*', 'rm -rf /', '  '],
    quickMessages: [
      {
        id: 'qm-proj',
        name: 'Check Health',
        slug: 'check-health',
        content: 'systemctl status app',
        group: 'Acme',
        apiKey: 'smuggled-qm-api-key',
        token: 'smuggled-qm-token',
      },
      {
        id: 'qm-personal',
        name: 'My Private Prompt',
        slug: 'private-prompt',
        content: 'personal prompt with private details',
      },
      {
        id: 'qm-other-proj',
        name: 'Subproj Prompt',
        slug: 'subproj',
        content: 'subproject only',
        group: 'Acme/SubProject',
      },
    ],
    hostPermissions: [
      {
        hostId: 'h-proj-1',
        mode: 'confirm',
        blockedCommands: ['reboot', 'shutdown'],
        allowedCommands: ['systemctl status .*'],
        allowFileWrite: false,
        maxConcurrentCommands: 2,
        apiKey: 'smuggled-hostperm-key',
        headers: { 'x-secret': 'leak' },
      },
      {
        hostId: 'h-personal',
        mode: 'auto',
        allowFileWrite: true,
      },
      {
        hostId: 'h-other-proj',
        mode: 'observer',
      },
    ],
  };

  // Audit helper detects secrets on raw input
  const rawHits = findForbiddenAISecretPaths(dirtySettingsAi);
  assert.ok(rawHits.includes('providers'));
  assert.ok(rawHits.includes('webSearchConfig'));
  assert.ok(rawHits.includes('activeProviderId'));
  assert.ok(rawHits.includes('externalAgents'));
  assert.ok(rawHits.includes('apiKey'));
  assert.throws(() => assertNoForbiddenAISecrets(dirtySettingsAi));

  // Direct sanitizeProjectAIRules (used on project AI rules payloads)
  const sanitizedDirect = sanitizeProjectAIRules(dirtySettingsAi, CTX)!;
  assert.deepEqual(findForbiddenAISecretPaths(sanitizedDirect), []);
  assertNoForbiddenAISecrets(sanitizedDirect);
  const directJson = JSON.stringify(sanitizedDirect);
  for (const secret of [
    'sk-SUPER-SECRET',
    'tvly-SECRET',
    'sk-ant-SECRET',
    'sk-ant-ENV-SECRET',
    'top-level-secret',
    'smuggled-qm',
    'smuggled-hostperm',
    'openai-1',
    'h-personal',
    'h-other-proj',
  ]) {
    assert.equal(directJson.includes(secret), false, `Secret leaked into sanitized AI rules: ${secret}`);
  }

  // extractProjectAIRules from full local settings.ai ALSO excludes unscoped personal quickMessages!
  const extracted = extractProjectAIRules({ settingsAi: dirtySettingsAi }, CTX)!;
  assert.deepEqual(findForbiddenAISecretPaths(extracted), []);
  assert.deepEqual(extracted, {
    commandBlocklist: ['mkfs.*', 'rm -rf /'],
    quickMessages: [
      {
        id: 'qm-proj',
        name: 'Check Health',
        slug: 'check-health',
        content: 'systemctl status app',
        group: 'Acme',
      },
    ],
    hostPermissions: [
      {
        hostId: 'h-proj-1',
        mode: 'confirm',
        allowedCommands: ['systemctl status .*'],
        blockedCommands: ['reboot', 'shutdown'],
        allowFileWrite: false,
        maxConcurrentCommands: 2,
      },
    ],
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  attachProjectCategoriesToTeamPayload,
  categoryKeyForEntityType,
  filterDeletionsForEnabledCategories,
  planProjectCategoryPushDiff,
  preserveDisabledCategoriesForBucketUpload,
  sliceProjectCategories,
  type CategoryDeletionRecord,
  type ProjectCategoryLocalVault,
} from './projectCategorySlice.ts';
import {
  DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
  findForbiddenAISecretPaths,
  LEGACY_PROJECT_SYNC_CATEGORIES,
  type ProjectCategoryPayload,
  type ProjectCategoryScope,
  type ProjectSyncCategories,
} from '../../../domain/projectCategories.ts';
import { applyTeamPayload, buildTeamPayload, getTeamPayloadHash, projectTeamPayload } from '../../../domain/teamSync.ts';
import type { Host, KnownHost, PortForwardingRule, Snippet, VaultNote } from '../../../domain/models.ts';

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

const PROJ_HOST = makeHost('h-proj-1', 'Freedom', {
  hostname: 'srv1.freedom.example',
  port: 22,
  sftpBookmarks: [
    { id: 'hbm-1', path: '/srv/app', label: 'App' },
    { id: 'hbm-local', path: '~/Downloads', label: 'Local' },
  ],
});
const PERSONAL_HOST = makeHost('h-personal', 'Personal', {
  hostname: 'home.example',
  port: 22,
});

const SCOPE: ProjectCategoryScope = {
  groupPath: 'Freedom',
  projectId: 'team',
};

function makeRichVault(): ProjectCategoryLocalVault {
  const projNote: VaultNote = {
    id: 'note-1',
    title: 'Runbook',
    content: 'restart service',
    group: 'Freedom/ops',
    linkedHostIds: ['h-proj-1', 'h-personal'],
    createdAt: 10,
    updatedAt: 20,
    order: 2,
  };
  const personalNote: VaultNote = {
    id: 'note-personal',
    title: 'Diary',
    content: 'private thoughts',
    group: 'Personal',
    createdAt: 10,
    updatedAt: 20,
  };
  const projPf: PortForwardingRule = {
    id: 'pf-1',
    label: 'Postgres',
    type: 'local',
    localPort: 15432,
    bindAddress: '127.0.0.1',
    remoteHost: '127.0.0.1',
    remotePort: 5432,
    hostId: 'h-proj-1',
    status: 'active',
    error: 'transient',
    createdAt: 10,
    lastUsedAt: 500,
    order: 1,
  };
  const personalPf: PortForwardingRule = {
    id: 'pf-personal',
    label: 'Home Router',
    type: 'local',
    localPort: 8080,
    bindAddress: '127.0.0.1',
    hostId: 'h-personal',
    status: 'inactive',
    createdAt: 10,
  };
  const projKh: KnownHost = {
    id: 'kh-1',
    hostname: 'srv1.freedom.example',
    port: 22,
    keyType: 'ssh-ed25519',
    publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFreedomKey',
    discoveredAt: 100,
    lastSeen: 900,
    order: 0,
  };
  const personalKh: KnownHost = {
    id: 'kh-personal',
    hostname: 'home.example',
    port: 22,
    keyType: 'ssh-ed25519',
    publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHomeKey',
    discoveredAt: 100,
  };
  const projSnippet: Snippet = {
    id: 'sn-1',
    label: 'Healthcheck',
    command: 'uptime',
    package: 'Freedom',
    targetsAllHosts: true,
    order: 5,
  };
  const personalSnippet: Snippet = {
    id: 'sn-personal',
    label: 'Backup home',
    command: 'rsync ...',
    package: 'Personal',
  };

  return {
    hosts: [PROJ_HOST, PERSONAL_HOST],
    keys: [],
    identities: [],
    proxyProfiles: [],
    snippets: [projSnippet, personalSnippet],
    snippetPackages: ['Freedom', 'Personal'],
    customGroups: ['Freedom', 'Personal'],
    groupConfigs: [],
    notes: [projNote, personalNote],
    noteGroups: ['Freedom', 'Freedom/ops', 'Personal'],
    portForwardingRules: [projPf, personalPf],
    knownHosts: [projKh, personalKh],
    sftpBookmarks: [
      { id: 'bm-1', path: '/var/www', label: 'Web', hostId: 'h-proj-1' },
      { id: 'bm-personal', path: '/home/me', label: 'Me', hostId: 'h-personal' },
      { id: 'bm-local', path: 'C:\\Users\\me', label: 'WinLocal', hostId: 'h-proj-1' },
    ],
    settings: {
      ai: {
        providers: [{ id: 'p1', providerId: 'openai', apiKey: 'sk-DO-NOT-LEAK-999' }],
        activeProviderId: 'p1',
        webSearchConfig: { providerId: 'tavily', apiKey: 'tvly-DO-NOT-LEAK', enabled: true },
        externalAgents: [{ id: 'ea1', command: '/bin/claude', apiKey: 'ant-DO-NOT-LEAK' }],
        commandBlocklist: ['rm -rf /'],
        quickMessages: [
          { id: 'qm-proj', name: 'Status', slug: 'status', content: 'systemctl status', group: 'Freedom' },
          { id: 'qm-personal', name: 'Personal', slug: 'mine', content: 'personal prompt' },
        ],
        hostPermissions: [
          { hostId: 'h-proj-1', mode: 'confirm', blockedCommands: ['reboot'] },
          { hostId: 'h-personal', mode: 'auto' },
        ],
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Legacy G1 byte-for-byte compatibility
// ---------------------------------------------------------------------------

test('G1 legacy compatibility: undefined or Freedom defaults emit NO extra keys on bucket payload', () => {
  const local = makeRichVault();
  const baseTeamPayload = buildTeamPayload(
    {
      hosts: local.hosts,
      keys: local.keys ?? [],
      identities: local.identities,
      proxyProfiles: local.proxyProfiles,
      snippets: local.snippets ?? [],
      customGroups: local.customGroups ?? [],
      snippetPackages: local.snippetPackages,
      groupConfigs: local.groupConfigs,
    },
    'Freedom',
    { syncedAt: 12345 },
  );

  const attachedUndefined = attachProjectCategoriesToTeamPayload(baseTeamPayload, local, SCOPE, undefined);
  assert.equal(attachedUndefined, baseTeamPayload);
  assert.equal(JSON.stringify(attachedUndefined), JSON.stringify(baseTeamPayload));

  const attachedLegacy = attachProjectCategoriesToTeamPayload(
    baseTeamPayload,
    local,
    SCOPE,
    LEGACY_PROJECT_SYNC_CATEGORIES,
  );
  assert.equal(attachedLegacy, baseTeamPayload);
  assert.equal(JSON.stringify(attachedLegacy), JSON.stringify(baseTeamPayload));

  for (const field of ['notes', 'noteGroups', 'portForwardingRules', 'knownHosts', 'sftpBookmarks', 'aiRules', 'settings']) {
    assert.equal(Object.prototype.hasOwnProperty.call(attachedLegacy, field), false, `${field} must not exist in G1 payload`);
  }

  // Legacy sliceProjectCategories omits all 5 optional v2 keys
  const legacySlice = sliceProjectCategories(local, SCOPE, undefined);
  assert.equal(legacySlice.isLegacyMode, true);
  assert.deepEqual(Object.keys(legacySlice.payload).sort(), ['snippetPackages', 'snippets']);
});

// ---------------------------------------------------------------------------
// Selective extraction for all 6 categories
// ---------------------------------------------------------------------------

test('sliceProjectCategories extracts all 6 enabled categories cleanly with zero personal/secret leakage', () => {
  const local = makeRichVault();
  const slice = sliceProjectCategories(local, SCOPE, DEFAULT_NEW_PROJECT_SYNC_CATEGORIES);

  assert.equal(slice.isLegacyMode, false);
  assert.deepEqual(slice.disabledCategories, []);
  assert.deepEqual(slice.payload.notes?.map((n) => n.id), ['note-1']);
  assert.deepEqual(slice.payload.notes?.[0].linkedHostIds, ['h-proj-1']);
  assert.deepEqual(slice.payload.noteGroups, ['Freedom', 'Freedom/ops']);
  assert.deepEqual(slice.payload.portForwardingRules?.map((r) => r.id), ['pf-1']);
  assert.equal(slice.payload.portForwardingRules?.[0].status, 'inactive');
  assert.deepEqual(slice.payload.knownHosts?.map((k) => k.id), ['kh-1']);
  assert.deepEqual(slice.payload.sftpBookmarks?.map((b) => b.id), ['bm-1']);
  assert.deepEqual(slice.payload.snippets?.map((s) => s.id), ['sn-1']);
  assert.equal(slice.payload.snippets?.[0].targetsAllHosts, undefined);
  assert.deepEqual(slice.payload.snippets?.[0].targetGroups, ['Freedom']);
  assert.deepEqual(slice.payload.snippetPackages, ['Freedom']);
  assert.deepEqual(findForbiddenAISecretPaths(slice.payload.aiRules), []);
  assert.deepEqual(slice.payload.aiRules, {
    commandBlocklist: ['rm -rf /'],
    quickMessages: [{ id: 'qm-proj', name: 'Status', slug: 'status', content: 'systemctl status', group: 'Freedom' }],
    hostPermissions: [{ hostId: 'h-proj-1', mode: 'confirm', blockedCommands: ['reboot'] }],
  });

  const serialized = JSON.stringify(slice.payload);
  for (const forbidden of [
    'note-personal',
    'pf-personal',
    'kh-personal',
    'bm-personal',
    'bm-local',
    'sn-personal',
    'qm-personal',
    'sk-DO-NOT-LEAK',
    'tvly-DO-NOT-LEAK',
    'ant-DO-NOT-LEAK',
    'h-personal',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `Leaked "${forbidden}" into project slice`);
  }
});

test('attachProjectCategoriesToTeamPayload strips host.sftpBookmarks when sftpBookmarks=false and sanitizes them when true', () => {
  const local = makeRichVault();
  const baseTeamPayload = buildTeamPayload(
    {
      hosts: local.hosts,
      keys: [],
      snippets: local.snippets ?? [],
      customGroups: local.customGroups ?? [],
      snippetPackages: local.snippetPackages,
      groupConfigs: [],
    },
    'Freedom',
    { syncedAt: 99 },
  );

  const disabledSftp = attachProjectCategoriesToTeamPayload(baseTeamPayload, local, SCOPE, {
    ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
    sftpBookmarks: false,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(disabledSftp, 'sftpBookmarks'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(disabledSftp.hosts[0], 'sftpBookmarks'), false);

  const enabledSftp = attachProjectCategoriesToTeamPayload(baseTeamPayload, local, SCOPE, {
    ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
    sftpBookmarks: true,
  });
  assert.deepEqual(enabledSftp.hosts[0].sftpBookmarks, [{ id: 'hbm-1', path: '/srv/app', label: 'App' }]);
  assert.deepEqual(enabledSftp.sftpBookmarks?.map((b) => b.id), ['bm-1']);
});

// ---------------------------------------------------------------------------
// CRITICAL SAFETY RULE: disabled category NEVER emits deletions / tombstones
// ---------------------------------------------------------------------------

test('planProjectCategoryPushDiff emits ZERO puts and ZERO deletes for every disabled category', () => {
  const local = makeRichVault();
  const fullSlice = sliceProjectCategories(local, SCOPE, DEFAULT_NEW_PROJECT_SYNC_CATEGORIES).payload;

  // Remote baseline holds items in ALL 6 categories
  const remoteBaseline: ProjectCategoryPayload = structuredClone(fullSlice);

  // User disables ALL optional categories + snippets locally (and has empty local slice)
  const allDisabled: ProjectSyncCategories = {
    hosts: true,
    credentials: false,
    snippets: false,
    notes: false,
    portForwarding: false,
    knownHosts: false,
    sftpBookmarks: false,
    aiRules: false,
  };

  const diff = planProjectCategoryPushDiff({}, remoteBaseline, allDisabled);
  assert.deepEqual(diff.ops, []);
  assert.deepEqual(diff.skippedDisabledCategories.sort(), [
    'aiRules',
    'credentials',
    'knownHosts',
    'notes',
    'portForwarding',
    'sftpBookmarks',
    'snippets',
  ]);

  // Verify per-category: disabling ONLY notes emits zero notes deletes while enabled portForwarding still diffs normally
  const notesDisabledOnly: ProjectSyncCategories = {
    ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
    notes: false,
  };
  const partialLocal: ProjectCategoryPayload = {
    ...fullSlice,
    notes: undefined,
    noteGroups: undefined,
    portForwardingRules: [], // deleted while enabled -> SHOULD emit delete
  };
  const partialDiff = planProjectCategoryPushDiff(partialLocal, remoteBaseline, notesDisabledOnly);
  assert.equal(partialDiff.ops.some((op) => op.category === 'notes'), false);
  assert.deepEqual(partialDiff.ops, [
    { op: 'delete', category: 'portForwarding', kind: 'portForwardingRules', key: 'pf-1' },
  ]);
});

test('filterDeletionsForEnabledCategories strips deletion records for disabled categories', () => {
  assert.equal(categoryKeyForEntityType('notes'), 'notes');
  assert.equal(categoryKeyForEntityType('portForwardingRules'), 'portForwarding');
  assert.equal(categoryKeyForEntityType('knownHosts'), 'knownHosts');
  assert.equal(categoryKeyForEntityType('keys'), 'credentials');

  const deletions: CategoryDeletionRecord[] = [
    { entityType: 'hosts', id: 'h1', deletedAt: 1, deviceId: 'd1' },
    { entityType: 'notes', id: 'n1', deletedAt: 1, deviceId: 'd1' },
    { entityType: 'noteGroups', id: 'Freedom/ops', deletedAt: 1, deviceId: 'd1' },
    { entityType: 'portForwardingRules', id: 'pf1', deletedAt: 1, deviceId: 'd1' },
    { entityType: 'knownHosts', id: 'kh1', deletedAt: 1, deviceId: 'd1' },
    { entityType: 'snippets', id: 'sn1', deletedAt: 1, deviceId: 'd1' },
  ];

  const kept = filterDeletionsForEnabledCategories(deletions, {
    ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
    notes: false,
    knownHosts: false,
    snippets: false,
  });

  assert.deepEqual(kept.map((d) => d.entityType), ['hosts', 'portForwardingRules']);
});

test('preserveDisabledCategoriesForBucketUpload carries remote disabled categories forward without wiping teammates', () => {
  const local = makeRichVault();
  const fullSlice = sliceProjectCategories(local, SCOPE, DEFAULT_NEW_PROJECT_SYNC_CATEGORIES).payload;

  const remoteBucket = {
    hosts: [PROJ_HOST],
    keys: [],
    snippets: fullSlice.snippets ?? [],
    snippetPackages: fullSlice.snippetPackages ?? [],
    customGroups: ['Freedom'],
    notes: fullSlice.notes,
    noteGroups: fullSlice.noteGroups,
    portForwardingRules: fullSlice.portForwardingRules,
    knownHosts: fullSlice.knownHosts,
    sftpBookmarks: fullSlice.sftpBookmarks,
    aiRules: fullSlice.aiRules,
    syncedAt: 100,
    teamGroupPath: 'Freedom',
  };

  // Member B unchecked notes and aiRules locally and pushes a host change
  const memberBCategories: ProjectSyncCategories = {
    ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
    notes: false,
    aiRules: false,
  };
  const outgoingB = {
    hosts: [{ ...PROJ_HOST, label: 'Updated Label' }],
    keys: [],
    snippets: fullSlice.snippets ?? [],
    snippetPackages: fullSlice.snippetPackages ?? [],
    customGroups: ['Freedom'],
    portForwardingRules: fullSlice.portForwardingRules,
    knownHosts: fullSlice.knownHosts,
    sftpBookmarks: fullSlice.sftpBookmarks,
    syncedAt: 200,
    teamGroupPath: 'Freedom',
    syncMeta: {
      schemaVersion: 1 as const,
      generatedAt: 200,
      localChanged: true,
      deletions: [
        { entityType: 'notes' as const, id: 'note-1', deletedAt: 200, deviceId: 'dev-b' },
        { entityType: 'hosts' as const, id: 'h-deleted', deletedAt: 200, deviceId: 'dev-b' },
      ],
      changeSummary: { hasLocalChanges: true, hasRemoteChanges: false, hasConflicts: false, byEntity: {}, conflicts: [] },
    },
  };

  const preserved = preserveDisabledCategoriesForBucketUpload(outgoingB, remoteBucket, memberBCategories);
  // Teammates' notes and aiRules survive untouched in the bucket!
  assert.deepEqual(preserved.notes, remoteBucket.notes);
  assert.deepEqual(preserved.noteGroups, remoteBucket.noteGroups);
  assert.deepEqual(preserved.aiRules, remoteBucket.aiRules);
  // Accidental note deletion stripped; host deletion preserved
  assert.deepEqual(preserved.syncMeta?.deletions?.map((d) => d.entityType), ['hosts']);

  // Disabling sftpBookmarks also preserves remote host-attached sftpBookmarks on bucket upload
  const remoteWithHostBm = {
    ...remoteBucket,
    hosts: [{ ...PROJ_HOST, sftpBookmarks: [{ id: 'team-bm', path: '/var/log', label: 'Logs' }] }],
  };
  const outgoingNoSftp = {
    ...outgoingB,
    hosts: [{ ...PROJ_HOST, label: 'Edited Host', sftpBookmarks: undefined }],
  };
  const preservedSftp = preserveDisabledCategoriesForBucketUpload(outgoingNoSftp, remoteWithHostBm, {
    ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
    sftpBookmarks: false,
  });
  assert.deepEqual(preservedSftp.hosts?.[0].sftpBookmarks, [{ id: 'team-bm', path: '/var/log', label: 'Logs' }]);
  assert.deepEqual(preservedSftp.sftpBookmarks, remoteWithHostBm.sftpBookmarks);
});

// ---------------------------------------------------------------------------
// Minimal hook in domain/teamSync.ts (preserving G1!)
// ---------------------------------------------------------------------------

test('domain/teamSync.ts hook preserves G1 when syncCategories omitted and handles v2 categories when enabled', () => {
  const local = makeRichVault();
  const teamLocal = {
    hosts: local.hosts,
    keys: local.keys ?? [],
    identities: local.identities,
    proxyProfiles: local.proxyProfiles,
    snippets: local.snippets ?? [],
    customGroups: local.customGroups ?? [],
    snippetPackages: local.snippetPackages,
    groupConfigs: local.groupConfigs,
    notes: local.notes,
    noteGroups: local.noteGroups,
    portForwardingRules: local.portForwardingRules,
    knownHosts: local.knownHosts,
    sftpBookmarks: local.sftpBookmarks,
    settings: local.settings,
  };

  // G1: omitted syncCategories -> ZERO v2 keys
  const legacyBuilt = buildTeamPayload(teamLocal, 'Freedom', { syncedAt: 55 });
  for (const field of ['notes', 'noteGroups', 'portForwardingRules', 'knownHosts', 'sftpBookmarks', 'aiRules', 'settings']) {
    assert.equal(Object.prototype.hasOwnProperty.call(legacyBuilt, field), false, `${field} must not appear in legacy buildTeamPayload`);
  }
  const legacyProjected = projectTeamPayload(legacyBuilt, 'Freedom');
  assert.equal(JSON.stringify(legacyProjected), JSON.stringify(legacyBuilt));

  // v2: all categories enabled -> extracts all 6 cleanly, strips AI secrets, enforces ВС-1
  const v2Built = buildTeamPayload(teamLocal, 'Freedom', {
    syncedAt: 55,
    syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
    projectId: 'team',
  });
  assert.deepEqual(v2Built.notes?.map((n) => n.id), ['note-1']);
  assert.deepEqual(v2Built.portForwardingRules?.map((r) => r.id), ['pf-1']);
  assert.deepEqual(v2Built.knownHosts?.map((k) => k.id), ['kh-1']);
  assert.deepEqual(v2Built.sftpBookmarks?.map((b) => b.id), ['bm-1']);
  assert.equal(v2Built.snippets[0].targetsAllHosts, undefined);
  assert.deepEqual(v2Built.snippets[0].targetGroups, ['Freedom']);
  assert.deepEqual(findForbiddenAISecretPaths(v2Built.aiRules), []);
  assert.equal(JSON.stringify(v2Built).includes('sk-DO-NOT-LEAK'), false);

  // getTeamPayloadHash detects v2 category edits when syncCategories is passed, and ignores them on legacy hash
  const v2Edited = { ...v2Built, notes: [{ ...v2Built.notes![0], title: 'Updated Runbook' }] };
  assert.notEqual(
    getTeamPayloadHash(v2Built, DEFAULT_NEW_PROJECT_SYNC_CATEGORIES),
    getTeamPayloadHash(v2Edited, DEFAULT_NEW_PROJECT_SYNC_CATEGORIES),
  );
  assert.equal(getTeamPayloadHash(v2Built), getTeamPayloadHash(v2Edited));

  // applyTeamPayload with v2 syncCategories applies enabled categories while preserving personal items
  const receiverLocal = {
    ...teamLocal,
    notes: [local.notes![1]], // only personal note locally
    noteGroups: ['Personal'],
    portForwardingRules: [local.portForwardingRules![1]], // only personal PF
    knownHosts: [local.knownHosts![1]], // only personal KH
    sftpBookmarks: [local.sftpBookmarks![1]], // only personal BM
  };
  const applied = applyTeamPayload(receiverLocal, v2Built, 'Freedom', {
    syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
    projectId: 'team',
  });
  assert.deepEqual(applied.notes?.map((n) => n.id), ['note-personal', 'note-1']);
  assert.deepEqual(applied.portForwardingRules?.map((r) => r.id), ['pf-personal', 'pf-1']);
  assert.deepEqual(applied.knownHosts?.map((k) => k.id), ['kh-personal', 'kh-1']);
  assert.deepEqual(applied.sftpBookmarks?.map((b) => b.id), ['bm-personal', 'bm-1']);
  assert.deepEqual(applied.aiRules, v2Built.aiRules);

  // applyTeamPayload without syncCategories returns exact legacy shape (no v2 keys)
  const appliedLegacy = applyTeamPayload(receiverLocal, v2Built, 'Freedom');
  for (const field of ['notes', 'noteGroups', 'portForwardingRules', 'knownHosts', 'sftpBookmarks', 'aiRules']) {
    assert.equal(Object.prototype.hasOwnProperty.call(appliedLegacy, field), false);
  }

  // CE-1 regression: buildTeamPayload & applyTeamPayload honor otherGroupPaths across hosts, snippets, groups, configs
  const subProjHost = makeHost('h-subproj', 'Freedom/SubProjC', { hostname: 'sub.example' });
  const subProjSnippet: Snippet = { id: 'sn-sub', label: 'Sub', command: 'echo sub', package: 'Freedom/SubProjC' };
  const builtWithOther = buildTeamPayload(
    {
      ...teamLocal,
      hosts: [...teamLocal.hosts, subProjHost],
      snippets: [...teamLocal.snippets, subProjSnippet],
      customGroups: ['Freedom', 'Freedom/SubProjC', 'Personal'],
      snippetPackages: ['Freedom', 'Freedom/SubProjC', 'Personal'],
      groupConfigs: [
        { path: 'Freedom', username: 'deploy' },
        { path: 'Freedom/SubProjC', username: 'subuser' },
      ],
    },
    'Freedom',
    {
      syncedAt: 56,
      syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
      projectId: 'team',
      otherGroupPaths: ['Freedom/SubProjC'],
    },
  );
  assert.deepEqual(builtWithOther.hosts.map((h) => h.id), ['h-proj-1']);
  assert.deepEqual(builtWithOther.snippets.map((s) => s.id), ['sn-1']);
  assert.deepEqual(builtWithOther.customGroups, ['Freedom']);
  assert.deepEqual(builtWithOther.snippetPackages, ['Freedom']);
  assert.deepEqual(builtWithOther.groupConfigs?.map((c) => c.path), ['Freedom']);

  // CE-2 regression: buildTeamPayload & applyTeamPayload sanitize host.sftpBookmarks when sftpBookmarks=true (never leak ~/Downloads)
  assert.deepEqual(v2Built.hosts[0].sftpBookmarks, [{ id: 'hbm-1', path: '/srv/app', label: 'App' }]);
  assert.equal(JSON.stringify(v2Built).includes('~/Downloads'), false);
  const pollutedRemote = {
    ...v2Built,
    hosts: [
      {
        ...PROJ_HOST,
        sftpBookmarks: [
          { id: 'hbm-1', path: '/srv/app', label: 'App' },
          { id: 'hbm-evil', path: '~/Downloads', label: 'Evil Local' },
        ],
      },
    ],
  };
  const appliedSanitizedHostBms = applyTeamPayload(receiverLocal, pollutedRemote, 'Freedom', {
    syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
    projectId: 'team',
  });
  const appliedProjHost = appliedSanitizedHostBms.hosts.find((h) => h.id === 'h-proj-1')!;
  assert.deepEqual(appliedProjHost.sftpBookmarks, [{ id: 'hbm-1', path: '/srv/app', label: 'App' }]);
});

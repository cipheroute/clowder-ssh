import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import test from 'node:test';

import fc from 'fast-check';

import {
  attachProjectCategoriesToTeamPayload,
  filterDeletionsForEnabledCategories,
  planProjectCategoryPushDiff,
  preserveDisabledCategoriesForBucketUpload,
  sliceProjectCategories,
  type CategoryDeletionRecord,
  type ProjectCategoryLocalVault,
} from '../application/state/projects/projectCategorySlice.ts';
import {
  applyProjectCategoriesToLocal,
  mergeProjectCategoryPayloads,
} from '../application/state/projects/projectCategoryApply.ts';
import { createMemoryGitHubSyncCacheStore } from '../application/state/projects/githubRepoManager.ts';
import {
  encodeGitHubItemId,
  runGitHubRepoSyncRound,
  type GitHubExplicitRemoval,
  type GitHubSyncVaultPayload,
} from '../application/state/projects/githubRepoSyncRound.ts';
import { GitHubRepoAdapter } from '../infrastructure/services/adapters/GitHubRepoAdapter.ts';
import type {
  GitHubRepoTreeEntry,
  NetcattyGitHubRepoBridge,
} from '../types/global/netcatty-bridge-github-repo.ts';
import {
  categoryForGitHubItemKind,
  decodeBase64Url,
  decodeGitHubInviteCode,
  encodeBase64Url,
  encodeGitHubInviteCode,
  GITHUB_AEAD_ALG,
  GITHUB_CRYPTO_VERSION,
  GITHUB_INVITE_CODE_PREFIX,
  GITHUB_ROLES,
  githubItemPath as contractGitHubItemPath,
  githubKeyWrapPath as contractGitHubKeyWrapPath,
  githubTombstonePath as contractGitHubTombstonePath,
  isValidGitHubItemId as contractIsValidGitHubItemId,
  looksLikeGitHubInviteCode,
  parseGitHubRepoPath as contractParseGitHubRepoPath,
  type GitHubInvitePayload,
  type GitHubRole,
  type ItemEnvelope,
  type ItemPlaintext,
  type MetaEnvelope,
  type MetaPayload,
  type TombstoneEnvelope,
  type TombstonePlaintext,
} from './githubRepoContract.ts';
import {
  assertSafeGitHubRepoName,
  GitHubRepoFormatError,
  githubRepoItemPath,
  githubRepoKeyWrapPath,
  githubRepoTombstonePath,
  isSafeGitHubItemId,
  normalizeGitHubLogin as formatNormalizeGitHubLogin,
  parseGitHubRepoPath as formatParseGitHubRepoPath,
  sanitizeGitHubItemId,
} from './githubRepoFormat.ts';
import type {
  GroupConfig,
  Host,
  Identity,
  KnownHost,
  PortForwardingRule,
  ProxyProfile,
  SftpBookmark,
  Snippet,
  SSHKey,
  VaultNote,
} from './models.ts';
import {
  canonicalCategoryJson,
  DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
  disabledSyncCategories,
  enforceProjectSnippetRunAllScope,
  findForbiddenAISecretPaths,
  FORBIDDEN_AI_SECRET_KEYS,
  FREEDOM_LEGACY_SYNC_CATEGORIES,
  isLegacyProjectSyncCategories,
  isPathInProjectCategoryScope,
  LEGACY_PROJECT_SYNC_CATEGORIES,
  resolveProjectCategoryScope,
  resolveProjectSnippetTargetHosts,
  sanitizeProjectSnippet,
  type ProjectAIHostPermission,
  type ProjectAIQuickMessage,
  type ProjectAIRules,
  type ProjectCategoryPayload,
  type ProjectCategoryScope,
  type ProjectSftpBookmark,
  type ProjectSyncCategories,
  type ProjectSyncCategoryKey,
} from './projectCategories.ts';
import {
  categoryForSyncEntityKey,
  filterDeletionsByEnabledCategories,
  PROJECT_SYNC_CATEGORY_KEYS,
  PROJECT_SYNC_OPTIONAL_CATEGORY_KEYS,
} from './projectSyncScope.ts';
import {
  applyTeamPayload,
  buildTeamPayload,
  getTeamPayloadHash,
  TEAM_DEVICE_LOCAL_HOST_FIELDS,
  type TeamSyncLocalData,
} from './teamSync.ts';

// ---------------------------------------------------------------------------
// Shared Arbitraries
// ---------------------------------------------------------------------------

const TARGET_GROUP = 'ProjA';
const TARGET_SUBGROUPS = ['ProjA', 'ProjA/web', 'ProjA/ops'] as const;
const OTHER_PROJECT_GROUP = 'ProjB';
const OTHER_PROJECT_SUBGROUPS = ['ProjB', 'ProjB/db'] as const;
const NESTED_OTHER_PROJECT_GROUP = 'ProjA/SubProjC';
const PERSONAL_GROUPS: readonly (string | undefined)[] = [
  undefined,
  'Personal',
  'Personal/home',
  'ProjA2',
  'ProjA-personal',
];

const TARGET_PROJECT_ID = 'p234567234567234';
const OTHER_PROJECT_ID = 'p765432765432765';

const safeIdTokenArb = fc.stringMatching(/^[a-z0-9]{2,8}$/);
const safeTextArb = fc.stringMatching(/^[A-Za-z0-9 _.-]{1,24}$/);
const safeSlugArb = fc.stringMatching(/^[a-z0-9]{1,6}(?:-[a-z0-9]{1,6}){0,2}$/);
const safeRemotePathArb = fc
  .array(fc.stringMatching(/^[a-z0-9._-]{1,10}$/), { minLength: 1, maxLength: 3 })
  .map((parts) => `/${parts.join('/')}`)
  .filter((p) => !p.startsWith('/Users/') && !p.includes('..'));

const personalLocalSftpPathArb = fc.constantFrom(
  '~/Downloads',
  '~/.ssh',
  '~',
  '~\\Documents',
  '/Users/alice/Documents',
  '/Users/bob/.config',
  'file:///etc/passwd',
  'C:\\Users\\alice\\keys',
  'D:/private/backup',
  '\\\\fileserver\\private',
);

const syncCategoriesArb: fc.Arbitrary<ProjectSyncCategories> = fc.record({
  hosts: fc.constant(true as const),
  credentials: fc.boolean(),
  snippets: fc.boolean(),
  notes: fc.boolean(),
  portForwarding: fc.boolean(),
  knownHosts: fc.boolean(),
  sftpBookmarks: fc.boolean(),
  aiRules: fc.boolean(),
});

const hostProtocolArb = fc.constantFrom<'ssh' | 'local' | 'serial' | 'telnet'>(
  'ssh',
  'ssh',
  'ssh',
  'local',
  'serial',
  'telnet',
);

function makeHost(
  id: string,
  group: string | undefined,
  hostname: string,
  port: number,
  extra: Partial<Host> = {},
): Host {
  return {
    id,
    label: `label-${id}`,
    hostname,
    port,
    username: 'deploy',
    tags: [],
    os: 'linux',
    ...(group !== undefined ? { group } : {}),
    ...extra,
  };
}

interface GeneratedRichVault {
  vault: ProjectCategoryLocalVault & TeamSyncLocalData;
  scope: ProjectCategoryScope;
  personalCanaries: string[];
  hostLocalBookmarkCanaries: string[];
  otherProjectCanaries: string[];
  secretCanaries: string[];
  personalHostIds: Set<string>;
  otherProjectHostIds: Set<string>;
  targetProjectHostIds: Set<string>;
}

const forbiddenSecretKeyArb = fc.constantFrom(...FORBIDDEN_AI_SECRET_KEYS);

const richVaultArb = (options: { includeNestedOtherProject?: boolean; includeHostLocalBookmarks?: boolean } = {}): fc.Arbitrary<GeneratedRichVault> =>
  fc.record({
    projHostCount: fc.integer({ min: 1, max: 3 }),
    otherHostCount: fc.integer({ min: 1, max: 2 }),
    personalHostCount: fc.integer({ min: 1, max: 3 }),
    projGroups: fc.array(fc.constantFrom(...TARGET_SUBGROUPS), { minLength: 1, maxLength: 3 }),
    otherGroups: fc.array(fc.constantFrom(...OTHER_PROJECT_SUBGROUPS), { minLength: 1, maxLength: 2 }),
    personalGroups: fc.array(fc.constantFrom(...PERSONAL_GROUPS), { minLength: 1, maxLength: 3 }),
    ports: fc.array(fc.integer({ min: 22, max: 65000 }), { minLength: 8, maxLength: 8 }),
    secretSuffixes: fc.array(fc.stringMatching(/^[A-Za-z0-9]{10,16}$/), { minLength: 6, maxLength: 6 }),
    nestedSecretKeys: fc.array(forbiddenSecretKeyArb, { minLength: 2, maxLength: 4 }),
    extraBlocklist: fc.array(safeTextArb, { minLength: 0, maxLength: 3 }),
    projNoteCount: fc.integer({ min: 0, max: 2 }),
    personalNoteCount: fc.integer({ min: 1, max: 2 }),
    localSftpPath: personalLocalSftpPathArb,
    remoteSftpPath: safeRemotePathArb,
    includeNestedOther: fc.constant(Boolean(options.includeNestedOtherProject)),
    includeHostLocalBm: fc.constant(Boolean(options.includeHostLocalBookmarks)),
    aiPermMode: fc.constantFrom<'observer' | 'confirm' | 'auto'>('observer', 'confirm', 'auto'),
    snippetTrigger: fc.constantFrom<'onConnect' | 'onOutput' | undefined>('onConnect', 'onOutput', undefined),
  }).map((r) => {
    const personalCanaries: string[] = [];
    const hostLocalBookmarkCanaries: string[] = [];
    const otherProjectCanaries: string[] = [];
    const secretCanaries: string[] = [];
    const personalHostIds = new Set<string>();
    const otherProjectHostIds = new Set<string>();
    const targetProjectHostIds = new Set<string>();

    const hosts: Host[] = [];
    for (let i = 0; i < r.projHostCount; i += 1) {
      const id = `h-proj-${i}`;
      targetProjectHostIds.add(id);
      const hostBookmarks: SftpBookmark[] = [
        { id: `hbm-proj-${i}`, path: r.remoteSftpPath, label: `ProjDir-${i}` },
      ];
      if (r.includeHostLocalBm) {
        const localBmId = `hbm-local-personal-${i}`;
        hostLocalBookmarkCanaries.push(localBmId);
        hostBookmarks.push({ id: localBmId, path: r.localSftpPath, label: 'PersonalLocalBm' });
      }
      hosts.push(
        makeHost(id, r.projGroups[i % r.projGroups.length], `srv${i}.proja.internal`, r.ports[i], {
          order: i + 1,
          lastConnectedAt: 1000 + i,
          localStartDir: '/home/localuser/private',
          sftpBookmarks: hostBookmarks,
        }),
      );
    }

    for (let i = 0; i < r.otherHostCount; i += 1) {
      const id = `h-other-${i}`;
      const group = r.includeNestedOther && i === 0
        ? NESTED_OTHER_PROJECT_GROUP
        : r.otherGroups[i % r.otherGroups.length];
      otherProjectHostIds.add(id);
      otherProjectCanaries.push(id, `other${i}.projb.internal`);
      hosts.push(makeHost(id, group, `other${i}.projb.internal`, r.ports[3 + i]));
    }

    for (let i = 0; i < r.personalHostCount; i += 1) {
      const id = `h-pers-${i}`;
      personalHostIds.add(id);
      personalCanaries.push(id, `home${i}.personal.lan`);
      hosts.push(makeHost(id, r.personalGroups[i % r.personalGroups.length], `home${i}.personal.lan`, r.ports[5 + i]));
    }

    const firstProjHostId = 'h-proj-0';
    const firstPersonalHostId = 'h-pers-0';
    const firstOtherHostId = 'h-other-0';

    // Unreferenced personal/other credentials (MUST NOT leak!)
    const keys: SSHKey[] = [
      {
        id: 'key-pers-unref',
        label: 'Personal Private Key',
        privateKey: `PRIVKEY-PERS-${r.secretSuffixes[0]}`,
        type: 'ED25519',
        source: 'generated',
        category: 'key',
        created: Date.UTC(2026, 0, 1),
        order: 9,
      },
      {
        id: 'key-other-unref',
        label: 'Other Project Key',
        privateKey: `PRIVKEY-OTHER-${r.secretSuffixes[1]}`,
        type: 'ED25519',
        source: 'generated',
        category: 'key',
        created: Date.UTC(2026, 0, 1),
      },
    ];
    personalCanaries.push('key-pers-unref', `PRIVKEY-PERS-${r.secretSuffixes[0]}`);
    otherProjectCanaries.push('key-other-unref', `PRIVKEY-OTHER-${r.secretSuffixes[1]}`);

    const identities: Identity[] = [
      {
        id: 'ident-pers-unref',
        label: 'Personal Identity',
        username: 'personal-root',
        authMethod: 'password',
        password: `PASS-PERS-${r.secretSuffixes[2]}`,
        created: 1,
        order: 3,
      },
    ];
    personalCanaries.push('ident-pers-unref', `PASS-PERS-${r.secretSuffixes[2]}`);

    const proxyProfiles: ProxyProfile[] = [
      {
        id: 'proxy-pers-unref',
        label: 'Personal SOCKS',
        config: { type: 'socks5', host: '127.0.0.1', port: 1080, password: `PROXY-PERS-${r.secretSuffixes[3]}` },
        createdAt: 1,
      },
    ];
    personalCanaries.push('proxy-pers-unref', `PROXY-PERS-${r.secretSuffixes[3]}`);

    const notes: VaultNote[] = [];
    for (let i = 0; i < r.projNoteCount; i += 1) {
      notes.push({
        id: `note-proj-${i}`,
        title: `Runbook ${i}`,
        content: `Steps ${i}`,
        group: r.projGroups[i % r.projGroups.length],
        linkedHostIds: [firstProjHostId, firstPersonalHostId, firstOtherHostId],
        createdAt: 10,
        updatedAt: 20 + i,
        order: i,
      });
    }
    for (let i = 0; i < r.personalNoteCount; i += 1) {
      const id = `note-pers-${i}`;
      personalCanaries.push(id, `personal-diary-${i}`);
      notes.push({
        id,
        title: `Diary ${i}`,
        content: `personal-diary-${i}`,
        group: r.personalGroups[i % r.personalGroups.length],
        linkedHostIds: [firstPersonalHostId],
        createdAt: 10,
        updatedAt: 30 + i,
      });
    }
    otherProjectCanaries.push('note-other-0', 'projb-secret-runbook');
    notes.push({
      id: 'note-other-0',
      title: 'Other Note',
      content: 'projb-secret-runbook',
      group: r.includeNestedOther ? NESTED_OTHER_PROJECT_GROUP : OTHER_PROJECT_GROUP,
      createdAt: 10,
      updatedAt: 40,
    });

    const noteGroups = [
      ...TARGET_SUBGROUPS,
      OTHER_PROJECT_GROUP,
      ...(r.includeNestedOther ? [NESTED_OTHER_PROJECT_GROUP] : []),
      'Personal',
      'ProjA2',
    ];

    const portForwardingRules: PortForwardingRule[] = [
      {
        id: 'pf-proj-0',
        label: 'Proj DB',
        type: 'local',
        localPort: 15432,
        bindAddress: '127.0.0.1',
        remoteHost: '127.0.0.1',
        remotePort: 5432,
        hostId: firstProjHostId,
        status: 'active',
        error: 'local-only-err',
        lastUsedAt: 9999,
        createdAt: 1,
        order: 2,
      },
      {
        id: 'pf-pers-0',
        label: 'Personal Router',
        type: 'local',
        localPort: 8443,
        bindAddress: '127.0.0.1',
        hostId: firstPersonalHostId,
        status: 'inactive',
        createdAt: 1,
      },
      {
        id: 'pf-other-0',
        label: 'Other Proj Tunnel',
        type: 'remote',
        localPort: 9443,
        bindAddress: '127.0.0.1',
        hostId: firstOtherHostId,
        status: 'inactive',
        createdAt: 1,
      },
    ];
    personalCanaries.push('pf-pers-0');
    otherProjectCanaries.push('pf-other-0');

    const knownHosts: KnownHost[] = [
      {
        id: 'kh-proj-0',
        hostname: 'srv0.proja.internal',
        port: r.ports[0],
        keyType: 'ssh-ed25519',
        publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIProjAKey0',
        discoveredAt: 100,
        lastSeen: 999,
        order: 1,
        convertedToHostId: firstPersonalHostId,
      },
      {
        id: 'kh-pers-0',
        hostname: 'home0.personal.lan',
        port: r.ports[5],
        keyType: 'ssh-ed25519',
        publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPersonalKey0',
        discoveredAt: 100,
      },
      {
        id: 'kh-hashed-0',
        hostname: '|1|salt123=|hash456=',
        port: 22,
        keyType: 'ssh-ed25519',
        publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHashedKey0',
        discoveredAt: 100,
      },
      {
        id: 'kh-wildcard-0',
        hostname: '*.proja.internal',
        port: r.ports[0],
        keyType: 'ssh-ed25519',
        publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWildcardKey0',
        discoveredAt: 100,
      },
      {
        id: 'kh-other-0',
        hostname: 'other0.projb.internal',
        port: r.ports[3],
        keyType: 'ssh-ed25519',
        publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherKey0',
        discoveredAt: 100,
      },
    ];
    personalCanaries.push('kh-pers-0', 'kh-hashed-0', 'kh-wildcard-0');
    otherProjectCanaries.push('kh-other-0');

    const sftpBookmarks: ProjectSftpBookmark[] = [
      { id: 'bm-proj-0', path: r.remoteSftpPath, label: 'Shared App', hostId: firstProjHostId },
      { id: 'bm-pers-host', path: '/srv/mine', label: 'Pers Host BM', hostId: firstPersonalHostId },
      { id: 'bm-pers-localpath', path: r.localSftpPath, label: 'Local Path BM', hostId: firstProjHostId },
      { id: 'bm-pers-global', path: '/var/log', label: 'Global BM', global: true },
      { id: 'bm-other-host', path: '/srv/other', label: 'Other BM', hostId: firstOtherHostId, projectId: OTHER_PROJECT_ID },
    ];
    personalCanaries.push('bm-pers-host', 'bm-pers-localpath', 'bm-pers-global');
    otherProjectCanaries.push('bm-other-host');

    const snippets: Snippet[] = [
      {
        id: 'sn-proj-0',
        label: 'Proj Script',
        command: 'uptime',
        package: TARGET_GROUP,
        targetsAllHosts: true,
        trigger: r.snippetTrigger,
        targets: [firstProjHostId, firstPersonalHostId, firstOtherHostId],
        targetGroups: [TARGET_GROUP, 'Personal', OTHER_PROJECT_GROUP],
        order: 7,
      },
      {
        id: 'sn-pers-0',
        label: 'Personal Script',
        command: 'echo personal-secret-cmd',
        package: 'Personal',
      },
      {
        id: 'sn-other-0',
        label: 'Other Proj Script',
        command: 'echo other-proj-cmd',
        package: r.includeNestedOther ? NESTED_OTHER_PROJECT_GROUP : OTHER_PROJECT_GROUP,
      },
    ];
    personalCanaries.push('sn-pers-0', 'personal-secret-cmd');
    otherProjectCanaries.push('sn-other-0', 'other-proj-cmd');

    const snippetPackages = [
      TARGET_GROUP,
      OTHER_PROJECT_GROUP,
      ...(r.includeNestedOther ? [NESTED_OTHER_PROJECT_GROUP] : []),
      'Personal',
    ];
    const customGroups = [
      ...TARGET_SUBGROUPS,
      OTHER_PROJECT_GROUP,
      ...(r.includeNestedOther ? [NESTED_OTHER_PROJECT_GROUP] : []),
      'Personal',
      'ProjA2',
    ];
    const groupConfigs: GroupConfig[] = [
      { path: TARGET_GROUP, username: 'proj-admin', order: 1 },
      { path: 'Personal', username: 'pers-admin', password: `GC-PERS-${r.secretSuffixes[4]}` },
      { path: r.includeNestedOther ? NESTED_OTHER_PROJECT_GROUP : OTHER_PROJECT_GROUP, username: 'other-admin' },
    ];
    personalCanaries.push(`GC-PERS-${r.secretSuffixes[4]}`);

    const apiKeyCanary = `sk-CANARY-OPENAI-${r.secretSuffixes[0]}`;
    const searchKeyCanary = `tvly-CANARY-SEARCH-${r.secretSuffixes[1]}`;
    const extAgentCanary = `ant-CANARY-AGENT-${r.secretSuffixes[2]}`;
    const nestedSecretCanary = `tok-CANARY-NESTED-${r.secretSuffixes[3]}`;
    const bearerCanary = `Bearer-CANARY-${r.secretSuffixes[4]}`;
    const persQmCanary = `qm-pers-secret-${r.secretSuffixes[5]}`;
    secretCanaries.push(
      apiKeyCanary,
      searchKeyCanary,
      extAgentCanary,
      nestedSecretCanary,
      bearerCanary,
    );
    personalCanaries.push('qm-pers-0', persQmCanary);

    const poisonedExtraFields: Record<string, unknown> = {};
    for (const k of r.nestedSecretKeys) {
      poisonedExtraFields[k] = nestedSecretCanary;
    }

    const rawAiRules = {
      commandBlocklist: ['rm -rf /', ...r.extraBlocklist],
      quickMessages: [
        {
          id: 'qm-proj-0',
          name: 'Team Status',
          slug: 'team-status',
          content: 'systemctl status app',
          group: TARGET_GROUP,
          apiKey: apiKeyCanary,
          token: nestedSecretCanary,
          secret: bearerCanary,
          ...poisonedExtraFields,
        },
        {
          id: 'qm-other-0',
          name: 'Other QM',
          slug: 'other-qm',
          content: 'other-proj-qm-content',
          group: OTHER_PROJECT_GROUP,
        },
      ],
      hostPermissions: [
        {
          hostId: firstProjHostId,
          mode: r.aiPermMode,
          blockedCommands: ['shutdown'],
          apiKey: apiKeyCanary,
          token: nestedSecretCanary,
          ...poisonedExtraFields,
        },
        {
          hostId: firstPersonalHostId,
          mode: 'auto' as const,
        },
        {
          hostId: firstOtherHostId,
          mode: 'observer' as const,
        },
      ],
      providers: [{ id: 'prov-1', providerId: 'openai', apiKey: apiKeyCanary, token: nestedSecretCanary }],
      webSearchConfig: { providerId: 'tavily', apiKey: searchKeyCanary, enabled: true },
      externalAgents: [{ id: 'ea-1', command: '/usr/bin/claude', apiKey: extAgentCanary }],
      activeProviderId: 'prov-1',
      apiKey: apiKeyCanary,
      secret: bearerCanary,
      ...poisonedExtraFields,
    };
    otherProjectCanaries.push('qm-other-0', 'other-proj-qm-content');

    const settingsAi = {
      providers: [{ id: 'prov-local', providerId: 'anthropic', apiKey: apiKeyCanary }],
      activeProviderId: 'prov-local',
      webSearchConfig: { providerId: 'tavily', apiKey: searchKeyCanary, enabled: true },
      externalAgents: [{ id: 'ea-local', command: 'codex', apiKey: extAgentCanary }],
      commandBlocklist: ['mkfs.*'],
      quickMessages: [
        { id: 'qm-pers-0', name: 'Personal Prompt', slug: 'pers-prompt', content: persQmCanary },
        {
          id: 'qm-proj-settings',
          name: 'Proj Settings Prompt',
          slug: 'proj-settings',
          content: 'journalctl -n 50',
          group: TARGET_GROUP,
          apiKey: apiKeyCanary,
          token: nestedSecretCanary,
        },
      ],
      hostPermissions: [
        { hostId: firstProjHostId, mode: r.aiPermMode, token: nestedSecretCanary },
        { hostId: firstPersonalHostId, mode: 'auto' as const, allowFileWrite: true },
      ],
    };

    const scope: ProjectCategoryScope = {
      groupPath: TARGET_GROUP,
      projectId: TARGET_PROJECT_ID,
      otherGroupPaths: r.includeNestedOther
        ? [OTHER_PROJECT_GROUP, NESTED_OTHER_PROJECT_GROUP]
        : [OTHER_PROJECT_GROUP],
    };

    const vault: ProjectCategoryLocalVault & TeamSyncLocalData = {
      hosts,
      keys,
      identities,
      proxyProfiles,
      snippets,
      snippetPackages,
      customGroups,
      groupConfigs,
      notes,
      noteGroups,
      portForwardingRules,
      knownHosts,
      sftpBookmarks,
      aiRules: rawAiRules as unknown as ProjectAIRules,
      settings: { ai: settingsAi },
    };

    return {
      vault,
      scope,
      personalCanaries,
      hostLocalBookmarkCanaries,
      otherProjectCanaries,
      secretCanaries,
      personalHostIds,
      otherProjectHostIds,
      targetProjectHostIds,
    };
  });

// Arbitrary for valid 6-category payloads scoped to fixed project hosts (for P3)
const P3_HOSTS: Host[] = [
  makeHost('h-p1', TARGET_GROUP, 'web1.proja.internal', 22),
  makeHost('h-p2', 'ProjA/ops', 'db1.proja.internal', 2222),
  makeHost('h-pers', 'Personal', 'home.personal.lan', 22),
];
const P3_SCOPE: ProjectCategoryScope = {
  groupPath: TARGET_GROUP,
  projectId: TARGET_PROJECT_ID,
  otherGroupPaths: [OTHER_PROJECT_GROUP],
  projectHosts: P3_HOSTS,
};

const noteArb: fc.Arbitrary<VaultNote> = fc.record({
  id: fc.constantFrom('n1', 'n2', 'n3', 'n4', 'n5'),
  title: safeTextArb,
  content: safeTextArb,
  group: fc.constantFrom('ProjA', 'ProjA/web', 'ProjA/ops', 'Personal', 'ProjB'),
  tags: fc.option(fc.array(safeSlugArb, { maxLength: 3 }), { nil: undefined }),
  linkedHostIds: fc.option(fc.array(fc.constantFrom('h-p1', 'h-p2', 'h-pers'), { maxLength: 3 }), { nil: undefined }),
  isPinned: fc.option(fc.boolean(), { nil: undefined }),
  createdAt: fc.integer({ min: 0, max: 100 }),
  updatedAt: fc.integer({ min: 0, max: 200 }),
  order: fc.option(fc.integer({ min: 0, max: 20 }), { nil: undefined }),
});

const pfRuleArb: fc.Arbitrary<PortForwardingRule> = fc.record({
  id: fc.constantFrom('pf1', 'pf2', 'pf3', 'pf4'),
  label: safeTextArb,
  type: fc.constantFrom<'local' | 'remote' | 'dynamic'>('local', 'remote', 'dynamic'),
  localPort: fc.integer({ min: 1024, max: 65000 }),
  bindAddress: fc.constantFrom('127.0.0.1', '0.0.0.0'),
  remoteHost: fc.option(fc.constantFrom('127.0.0.1', '10.0.0.5'), { nil: undefined }),
  remotePort: fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
  hostId: fc.constantFrom('h-p1', 'h-p2', 'h-pers'),
  status: fc.constantFrom<'active' | 'inactive' | 'connecting' | 'error'>('active', 'inactive', 'connecting', 'error'),
  autoStart: fc.option(fc.boolean(), { nil: undefined }),
  createdAt: fc.integer({ min: 0, max: 100 }),
});

const knownHostArb: fc.Arbitrary<KnownHost> = fc.record({
  id: fc.constantFrom('kh1', 'kh2', 'kh3', 'kh4'),
  endpoint: fc.constantFrom(
    { hostname: 'web1.proja.internal', port: 22 },
    { hostname: 'db1.proja.internal', port: 2222 },
    { hostname: 'home.personal.lan', port: 22 },
    { hostname: '|1|hash|val', port: 22 },
  ),
  keyType: fc.constantFrom('ssh-ed25519', 'ssh-rsa'),
  keySuffix: fc.stringMatching(/^[A-Za-z0-9]{12,20}$/),
  discoveredAt: fc.integer({ min: 1, max: 500 }),
}).map((r) => ({
  id: r.id,
  hostname: r.endpoint.hostname,
  port: r.endpoint.port,
  keyType: r.keyType,
  publicKey: `${r.keyType} AAAAC3NzaC1lZDI1NTE5AAAA${r.keySuffix}`,
  discoveredAt: r.discoveredAt,
}));

const sftpBookmarkArb: fc.Arbitrary<ProjectSftpBookmark> = fc.record({
  id: fc.constantFrom('bm1', 'bm2', 'bm3', 'bm4'),
  path: fc.oneof(safeRemotePathArb, personalLocalSftpPathArb),
  label: safeTextArb,
  hostId: fc.option(fc.constantFrom('h-p1', 'h-p2', 'h-pers'), { nil: undefined }),
  group: fc.option(fc.constantFrom('ProjA', 'ProjA/ops', 'Personal', 'ProjB'), { nil: undefined }),
});

const snippetArb: fc.Arbitrary<Snippet> = fc.record({
  id: fc.constantFrom('sn1', 'sn2', 'sn3', 'sn4'),
  label: safeTextArb,
  command: safeTextArb,
  package: fc.constantFrom('ProjA', 'ProjA/ops', 'Personal', 'ProjB'),
  tags: fc.option(fc.array(safeSlugArb, { maxLength: 3 }), { nil: undefined }),
  targetsAllHosts: fc.option(fc.boolean(), { nil: undefined }),
  trigger: fc.option(fc.constantFrom<'onConnect' | 'onOutput'>('onConnect', 'onOutput'), { nil: undefined }),
  targets: fc.option(fc.array(fc.constantFrom('h-p1', 'h-p2', 'h-pers'), { maxLength: 3 }), { nil: undefined }),
  targetGroups: fc.option(fc.array(fc.constantFrom('ProjA', 'ProjA/ops', 'Personal'), { maxLength: 2 }), { nil: undefined }),
  order: fc.option(fc.integer({ min: 0, max: 10 }), { nil: undefined }),
});

const aiQuickMessageArb: fc.Arbitrary<ProjectAIQuickMessage> = fc.record({
  id: fc.constantFrom('qm1', 'qm2', 'qm3', 'qm4'),
  name: safeTextArb,
  slug: fc.constantFrom('status', 'restart', 'logs', 'deploy', 'health'),
  content: safeTextArb,
  description: fc.option(safeTextArb, { nil: undefined }),
  group: fc.option(fc.constantFrom('ProjA', 'ProjA/ops', 'Personal'), { nil: undefined }),
});

const aiHostPermArb: fc.Arbitrary<ProjectAIHostPermission> = fc.record({
  hostId: fc.constantFrom('h-p1', 'h-p2', 'h-pers'),
  mode: fc.constantFrom<'observer' | 'confirm' | 'auto'>('observer', 'confirm', 'auto'),
  allowedCommands: fc.option(fc.array(safeSlugArb, { maxLength: 3 }), { nil: undefined }),
  blockedCommands: fc.option(fc.array(safeSlugArb, { maxLength: 3 }), { nil: undefined }),
  allowFileWrite: fc.option(fc.boolean(), { nil: undefined }),
  maxConcurrentCommands: fc.option(fc.integer({ min: 1, max: 8 }), { nil: undefined }),
});

const categoryPayloadArb: fc.Arbitrary<ProjectCategoryPayload> = fc.record({
  notes: fc.array(noteArb, { maxLength: 5 }),
  noteGroups: fc.array(fc.constantFrom('ProjA', 'ProjA/web', 'ProjA/ops', 'Personal', 'ProjB'), { maxLength: 4 }),
  portForwardingRules: fc.array(pfRuleArb, { maxLength: 4 }),
  knownHosts: fc.array(knownHostArb, { maxLength: 4 }),
  sftpBookmarks: fc.array(sftpBookmarkArb, { maxLength: 4 }),
  snippets: fc.array(snippetArb, { maxLength: 4 }),
  snippetPackages: fc.array(fc.constantFrom('ProjA', 'ProjA/ops', 'Personal', 'ProjB'), { maxLength: 3 }),
  aiRules: fc.option(
    fc.record({
      commandBlocklist: fc.array(fc.constantFrom('rm -rf /', 'mkfs.*', 'dd if=', 'reboot', 'halt'), { maxLength: 4 }),
      quickMessages: fc.array(aiQuickMessageArb, { maxLength: 4 }),
      hostPermissions: fc.array(aiHostPermArb, { maxLength: 3 }),
    }),
    { nil: undefined },
  ),
});

// ---------------------------------------------------------------------------
// Invariant P1: Zero Personal Data Leak
// ---------------------------------------------------------------------------

test('P1a (500 trials): sliceProjectCategories leaks ZERO personal items, ZERO other-project items, and ZERO forbidden AI secrets', () => {
  fc.assert(
    fc.property(
      richVaultArb({ includeNestedOtherProject: true, includeHostLocalBookmarks: true }),
      syncCategoriesArb,
      fc.boolean(),
      (gen, categories, includeHostSftpBookmarks) => {
        const result = sliceProjectCategories(gen.vault, gen.scope, categories, {
          includeHostSftpBookmarks,
        });
        const serialized = JSON.stringify(result.payload);

        for (const canary of gen.personalCanaries) {
          assert.equal(serialized.includes(canary), false, `Personal canary leaked into slice: ${canary}`);
        }
        for (const canary of gen.hostLocalBookmarkCanaries) {
          assert.equal(serialized.includes(canary), false, `Personal host local SFTP bookmark leaked into slice: ${canary}`);
        }
        for (const canary of gen.otherProjectCanaries) {
          assert.equal(serialized.includes(canary), false, `Other-project canary leaked into slice: ${canary}`);
        }
        for (const secret of gen.secretCanaries) {
          assert.equal(serialized.includes(secret), false, `AI secret canary leaked into slice: ${secret}`);
        }

        // Strict forbidden-key audit on aiRules
        assert.deepEqual(findForbiddenAISecretPaths(result.payload.aiRules), []);

        // Every referenced host ID inside sliced payload belongs strictly to target project
        for (const note of result.payload.notes ?? []) {
          for (const hid of note.linkedHostIds ?? []) {
            assert.equal(gen.targetProjectHostIds.has(hid), true, `Foreign linkedHostId: ${hid}`);
          }
        }
        for (const rule of result.payload.portForwardingRules ?? []) {
          assert.equal(gen.targetProjectHostIds.has(rule.hostId), true, `Foreign PF hostId: ${rule.hostId}`);
        }
        for (const bm of result.payload.sftpBookmarks ?? []) {
          if (bm.hostId) {
            assert.equal(gen.targetProjectHostIds.has(bm.hostId), true, `Foreign SFTP hostId: ${bm.hostId}`);
          }
          assert.equal(bm.path.startsWith('~'), false, `Personal tilde path leaked: ${bm.path}`);
          assert.equal(bm.path.startsWith('/Users/'), false, `Personal macOS path leaked: ${bm.path}`);
          assert.equal(/^file:\/\//i.test(bm.path), false, `file:// URI leaked: ${bm.path}`);
        }
        for (const perm of result.payload.aiRules?.hostPermissions ?? []) {
          assert.equal(gen.targetProjectHostIds.has(perm.hostId), true, `Foreign AI perm hostId: ${perm.hostId}`);
        }

        // Disabled categories must be completely omitted from payload keys
        if (!categories.notes) {
          assert.equal(Object.hasOwn(result.payload, 'notes'), false);
          assert.equal(Object.hasOwn(result.payload, 'noteGroups'), false);
        }
        if (!categories.portForwarding) {
          assert.equal(Object.hasOwn(result.payload, 'portForwardingRules'), false);
        }
        if (!categories.knownHosts) {
          assert.equal(Object.hasOwn(result.payload, 'knownHosts'), false);
        }
        if (!categories.sftpBookmarks) {
          assert.equal(Object.hasOwn(result.payload, 'sftpBookmarks'), false);
        }
        if (!categories.snippets) {
          assert.equal(Object.hasOwn(result.payload, 'snippets'), false);
          assert.equal(Object.hasOwn(result.payload, 'snippetPackages'), false);
        }
        if (!categories.aiRules) {
          assert.equal(Object.hasOwn(result.payload, 'aiRules'), false);
        }
      },
    ),
    { numRuns: 500 },
  );
});

test('P1b (500 trials): buildTeamPayload & attachProjectCategoriesToTeamPayload leak ZERO personal items, ZERO AI secrets, and ZERO device-local fields', () => {
  fc.assert(
    fc.property(
      richVaultArb({ includeNestedOtherProject: true, includeHostLocalBookmarks: true }),
      syncCategoriesArb,
      (gen, categories) => {
        const isLegacy = isLegacyProjectSyncCategories(categories);
        const teamPayload = buildTeamPayload(gen.vault, gen.scope.groupPath, {
          syncedAt: 42,
          syncCategories: categories,
          projectId: gen.scope.projectId,
          otherGroupPaths: gen.scope.otherGroupPaths,
        });
        const serialized = JSON.stringify(teamPayload);

        // Across ALL 128 category subsets (including G1 legacy): zero AI secrets, zero settings, zero personal/other-project entities
        for (const secret of gen.secretCanaries) {
          assert.equal(serialized.includes(secret), false, `AI secret canary leaked into buildTeamPayload: ${secret}`);
        }
        assert.deepEqual(findForbiddenAISecretPaths(teamPayload.aiRules), []);
        assert.equal(Object.hasOwn(teamPayload, 'settings'), false);

        for (const host of teamPayload.hosts) {
          assert.equal(gen.targetProjectHostIds.has(host.id), true, `Foreign host in buildTeamPayload: ${host.id}`);
          for (const field of TEAM_DEVICE_LOCAL_HOST_FIELDS) {
            assert.equal(Object.hasOwn(host, field), false, `Device-local host field leaked: ${field}`);
          }
        }
        for (const key of teamPayload.keys) {
          assert.equal(key.id.startsWith('key-pers-') || key.id.startsWith('key-other-'), false, `Foreign key leaked: ${key.id}`);
        }
        for (const ident of teamPayload.identities ?? []) {
          assert.equal(ident.id.startsWith('ident-pers-'), false, `Foreign identity leaked: ${ident.id}`);
        }
        for (const proxy of teamPayload.proxyProfiles ?? []) {
          assert.equal(proxy.id.startsWith('proxy-pers-'), false, `Foreign proxy leaked: ${proxy.id}`);
        }
        for (const sn of teamPayload.snippets) {
          assert.equal(isPathInProjectCategoryScope(sn.package, gen.scope), true, `Foreign snippet leaked: ${sn.id}`);
        }
        for (const cg of teamPayload.customGroups) {
          assert.equal(isPathInProjectCategoryScope(cg, gen.scope), true, `Foreign customGroup leaked: ${cg}`);
        }
        for (const gc of teamPayload.groupConfigs ?? []) {
          assert.equal(isPathInProjectCategoryScope(gc.path, gen.scope), true, `Foreign groupConfig leaked: ${gc.path}`);
        }

        // In v2 category mode (non-legacy): even cross-space references on project items (snippet.targets, host.sftpBookmarks, note.linkedHostIds) must be scrubbed
        if (!isLegacy) {
          for (const canary of gen.personalCanaries) {
            assert.equal(serialized.includes(canary), false, `Personal canary leaked into v2 buildTeamPayload: ${canary}`);
          }
          for (const canary of gen.hostLocalBookmarkCanaries) {
            assert.equal(serialized.includes(canary), false, `Host local SFTP bookmark leaked into v2 buildTeamPayload: ${canary}`);
          }
          for (const canary of gen.otherProjectCanaries) {
            assert.equal(serialized.includes(canary), false, `Other-project canary leaked into v2 buildTeamPayload: ${canary}`);
          }
        }

        // Also check attachProjectCategoriesToTeamPayload
        const baseLegacy = buildTeamPayload(gen.vault, gen.scope.groupPath, {
          syncedAt: 42,
          otherGroupPaths: gen.scope.otherGroupPaths,
        });
        const attached = attachProjectCategoriesToTeamPayload(baseLegacy, gen.vault, gen.scope, categories);
        const attachedJson = JSON.stringify(attached);
        for (const secret of gen.secretCanaries) {
          assert.equal(attachedJson.includes(secret), false, `AI secret canary leaked into attachProjectCategoriesToTeamPayload: ${secret}`);
        }
        assert.deepEqual(findForbiddenAISecretPaths(attached.aiRules), []);
        if (!isLegacy) {
          for (const canary of gen.personalCanaries) {
            assert.equal(attachedJson.includes(canary), false, `Personal canary leaked into attachProjectCategoriesToTeamPayload: ${canary}`);
          }
          for (const canary of gen.hostLocalBookmarkCanaries) {
            assert.equal(
              attachedJson.includes(canary),
              false,
              `Host local SFTP bookmark leaked into attachProjectCategoriesToTeamPayload: ${canary}`,
            );
          }
          for (const canary of gen.otherProjectCanaries) {
            assert.equal(attachedJson.includes(canary), false, `Other-project canary leaked into attachProjectCategoriesToTeamPayload: ${canary}`);
          }
        }
      },
    ),
    { numRuns: 500 },
  );
});

// ---------------------------------------------------------------------------
// Invariant P2: Disabled Toggle Never Emits Deletions & Never Mutates Local
// ---------------------------------------------------------------------------

const allEntityTypesArb = fc.constantFrom(
  'hosts',
  'customGroups',
  'groupConfigs',
  'paths',
  'keys',
  'identities',
  'proxyProfiles',
  'snippets',
  'snippetPackages',
  'notes',
  'noteGroups',
  'portForwardingRules',
  'knownHosts',
  'sftpBookmarks',
  'aiRules',
  'unknownFutureCollection',
  '__proto__',
  '',
);

const deletionRecordArb: fc.Arbitrary<CategoryDeletionRecord> = fc.record({
  entityType: allEntityTypesArb,
  id: safeIdTokenArb,
  deletedAt: fc.integer({ min: 1, max: 1_000_000 }),
  deviceId: fc.constant('dev-1'),
});

test('P2a (500 trials): filterDeletionsForEnabledCategories & planProjectCategoryPushDiff NEVER emit deletions for disabled categories', () => {
  fc.assert(
    fc.property(
      fc.array(deletionRecordArb, { maxLength: 30 }),
      categoryPayloadArb,
      categoryPayloadArb,
      syncCategoriesArb,
      (deletions, localRaw, remoteRaw, categories) => {
        const disabled = new Set<ProjectSyncCategoryKey>(disabledSyncCategories(categories));

        // 1. filterDeletionsForEnabledCategories (application layer)
        const kept = filterDeletionsForEnabledCategories(deletions, categories);
        for (const item of kept) {
          const cat = categoryForSyncEntityKey(item.entityType);
          assert.notEqual(cat, null, `Unknown entityType passed deletion guard: ${item.entityType}`);
          assert.equal(disabled.has(cat!), false, `Disabled category deletion leaked: ${item.entityType} (${cat})`);
        }
        // Every enabled known entity deletion IS kept
        const expectedCount = deletions.filter((d) => {
          const cat = categoryForSyncEntityKey(d.entityType);
          return cat !== null && !disabled.has(cat);
        }).length;
        assert.equal(kept.length, expectedCount);

        // 2. filterDeletionsByEnabledCategories (domain layer) with category/entityType/kind forms
        const domainCandidates = deletions.map((d, idx) => {
          const cat = categoryForSyncEntityKey(d.entityType);
          if (idx % 3 === 0 && cat) return { category: cat, id: d.id };
          if (idx % 3 === 1) return { kind: d.entityType, id: d.id };
          return { entityType: d.entityType, id: d.id };
        });
        const keptDomain = filterDeletionsByEnabledCategories(domainCandidates, categories);
        for (const entry of keptDomain) {
          const cat = entry.category ?? categoryForSyncEntityKey(entry.entityType ?? entry.kind ?? '');
          assert.notEqual(cat, null);
          assert.equal(disabled.has(cat!), false);
        }

        // 3. planProjectCategoryPushDiff — even with empty local or arbitrary local vs rich remote baseline
        const remoteBaseline = mergeProjectCategoryPayloads(remoteRaw, {}, P3_SCOPE, {
          syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
        });
        const localSlice = mergeProjectCategoryPayloads(localRaw, {}, P3_SCOPE, {
          syncCategories: categories,
        });
        const diffFull = planProjectCategoryPushDiff(localSlice, remoteBaseline, categories);
        const diffEmptyLocal = planProjectCategoryPushDiff({}, remoteBaseline, categories);

        for (const diff of [diffFull, diffEmptyLocal]) {
          for (const op of diff.ops) {
            assert.equal(
              disabled.has(op.category),
              false,
              `Push diff emitted ${op.op} for disabled category ${op.category}`,
            );
          }
          for (const dis of disabled) {
            assert.equal(
              diff.skippedDisabledCategories.includes(dis),
              true,
              `Disabled category ${dis} missing from skippedDisabledCategories`,
            );
          }
        }

        // 4. preserveDisabledCategoriesForBucketUpload carries remote data & strips disabled deletions
        const outgoingBucket: Parameters<typeof preserveDisabledCategoriesForBucketUpload>[0] = {
          hosts: P3_HOSTS.filter((h) => h.group?.startsWith(TARGET_GROUP)).map((h) => ({ ...h })),
          keys: [],
          snippets: localSlice.snippets ?? [],
          snippetPackages: localSlice.snippetPackages ?? [],
          customGroups: [TARGET_GROUP],
          ...localSlice,
          syncedAt: 200,
          syncMeta: {
            schemaVersion: 1 as const,
            generatedAt: 200,
            localChanged: true,
            deletions: deletions as unknown as NonNullable<Parameters<typeof preserveDisabledCategoriesForBucketUpload>[0]['syncMeta']>['deletions'],
            changeSummary: { hasLocalChanges: true, hasRemoteChanges: false, hasConflicts: false, byEntity: {}, conflicts: [] },
          },
        };
        const remoteBucket: NonNullable<Parameters<typeof preserveDisabledCategoriesForBucketUpload>[1]> = {
          hosts: P3_HOSTS.filter((h) => h.group?.startsWith(TARGET_GROUP)).map((h) => ({
            ...h,
            sftpBookmarks: [{ id: `rbm-${h.id}`, path: '/srv/remote', label: 'Remote' }],
          })),
          keys: [{ id: 'rk-1', label: 'Remote Key', privateKey: 'k', type: 'ED25519' as const, source: 'generated' as const, category: 'key' as const, created: Date.UTC(2026, 0, 1) }],
          identities: [{ id: 'ri-1', label: 'Remote Id', username: 'u', authMethod: 'password' as const, created: 1 }],
          proxyProfiles: [{ id: 'rp-1', label: 'Remote Proxy', config: { type: 'socks5' as const, host: '1.2.3.4', port: 1080 }, createdAt: 1 }],
          ...remoteBaseline,
          syncedAt: 100,
        };
        const preserved = preserveDisabledCategoriesForBucketUpload(outgoingBucket, remoteBucket, categories);
        for (const d of preserved.syncMeta?.deletions ?? []) {
          const cat = categoryForSyncEntityKey(d.entityType);
          assert.notEqual(cat, null);
          assert.equal(disabled.has(cat!), false, `Bucket upload kept deletion for disabled category ${d.entityType}`);
        }
        if (!categories.notes) {
          assert.deepEqual(preserved.notes, remoteBucket.notes);
          assert.deepEqual(preserved.noteGroups, remoteBucket.noteGroups);
        }
        if (!categories.portForwarding) {
          assert.deepEqual(preserved.portForwardingRules, remoteBucket.portForwardingRules);
        }
        if (!categories.knownHosts) {
          assert.deepEqual(preserved.knownHosts, remoteBucket.knownHosts);
        }
        if (!categories.sftpBookmarks) {
          assert.deepEqual(preserved.sftpBookmarks, remoteBucket.sftpBookmarks);
          assert.deepEqual(preserved.hosts?.[0].sftpBookmarks, remoteBucket.hosts?.[0].sftpBookmarks);
        }
        if (!categories.snippets) {
          assert.deepEqual(preserved.snippets, remoteBucket.snippets);
          assert.deepEqual(preserved.snippetPackages, remoteBucket.snippetPackages);
        }
        if (!categories.aiRules) {
          assert.deepEqual(preserved.aiRules, remoteBucket.aiRules);
        }
        if (!categories.credentials) {
          assert.deepEqual(preserved.keys, remoteBucket.keys);
          assert.deepEqual(preserved.identities, remoteBucket.identities);
          assert.deepEqual(preserved.proxyProfiles, remoteBucket.proxyProfiles);
        }
      },
    ),
    { numRuns: 500 },
  );
});

test('P2b (500 trials): applying remote payloads with disabled categories NEVER modifies local personal or disabled-category items', () => {
  fc.assert(
    fc.property(
      richVaultArb({ includeNestedOtherProject: false, includeHostLocalBookmarks: false }),
      categoryPayloadArb,
      syncCategoriesArb,
      fc.constantFrom<'merge' | 'replace-scoped'>('merge', 'replace-scoped'),
      (gen, incomingPayload, categories, mode) => {
        const localBefore = structuredClone(gen.vault);
        const res = applyProjectCategoriesToLocal(gen.vault, incomingPayload, gen.scope, {
          syncCategories: categories,
          mode,
        });

        // Disabled categories must stay completely untouched
        if (!categories.notes) {
          assert.deepEqual(res.local.notes, localBefore.notes);
          assert.deepEqual(res.local.noteGroups, localBefore.noteGroups);
        }
        if (!categories.portForwarding) {
          assert.deepEqual(res.local.portForwardingRules, localBefore.portForwardingRules);
        }
        if (!categories.knownHosts) {
          assert.deepEqual(res.local.knownHosts, localBefore.knownHosts);
        }
        if (!categories.sftpBookmarks) {
          assert.deepEqual(res.local.sftpBookmarks, localBefore.sftpBookmarks);
        }
        if (!categories.snippets) {
          assert.deepEqual(res.local.snippets, localBefore.snippets);
          assert.deepEqual(res.local.snippetPackages, localBefore.snippetPackages);
        }
        if (!categories.aiRules) {
          assert.deepEqual(res.local.aiRules, localBefore.aiRules);
          assert.deepEqual(res.local.settings, localBefore.settings);
        }

        // Personal items MUST remain intact across ALL categories (even enabled ones!)
        const ctx = resolveProjectCategoryScope(gen.scope, localBefore.hosts);
        assert.deepEqual(
          (res.local.notes ?? []).filter((n) => !isPathInProjectCategoryScope(n.group, ctx)),
          (localBefore.notes ?? []).filter((n) => !isPathInProjectCategoryScope(n.group, ctx)),
        );
        assert.deepEqual(
          (res.local.portForwardingRules ?? []).filter((r) => !ctx.projectHostIds.has(r.hostId)),
          (localBefore.portForwardingRules ?? []).filter((r) => !ctx.projectHostIds.has(r.hostId)),
        );
        assert.deepEqual(
          (res.local.snippets ?? []).filter((s) => !isPathInProjectCategoryScope(s.package, ctx)),
          (localBefore.snippets ?? []).filter((s) => !isPathInProjectCategoryScope(s.package, ctx)),
        );
        // Personal AI secrets inside local.settings.ai MUST stay 100% untouched
        assert.deepEqual(res.local.settings?.ai?.providers, localBefore.settings?.ai?.providers);
        assert.deepEqual(res.local.settings?.ai?.webSearchConfig, localBefore.settings?.ai?.webSearchConfig);
        assert.deepEqual(res.local.settings?.ai?.externalAgents, localBefore.settings?.ai?.externalAgents);
        assert.deepEqual(res.local.settings?.ai?.activeProviderId, localBefore.settings?.ai?.activeProviderId);
      },
    ),
    { numRuns: 500 },
  );
});

// ---------------------------------------------------------------------------
// Invariant P3: Algebraic Merge Laws (Commutativity, Associativity, Idempotency)
// ---------------------------------------------------------------------------

test('P3a (500 trials): mergeProjectCategoryPayloads is strictly commutative (2-way and 3-way)', () => {
  fc.assert(
    fc.property(
      categoryPayloadArb,
      categoryPayloadArb,
      fc.option(categoryPayloadArb, { nil: null }),
      syncCategoriesArb,
      (A, B, base, categories) => {
        const ab = mergeProjectCategoryPayloads(A, B, P3_SCOPE, { syncCategories: categories });
        const ba = mergeProjectCategoryPayloads(B, A, P3_SCOPE, { syncCategories: categories });
        assert.deepEqual(ab, ba);
        assert.equal(canonicalCategoryJson(ab), canonicalCategoryJson(ba));

        if (base !== null) {
          const ab3 = mergeProjectCategoryPayloads(A, B, P3_SCOPE, { syncCategories: categories, base });
          const ba3 = mergeProjectCategoryPayloads(B, A, P3_SCOPE, { syncCategories: categories, base });
          assert.deepEqual(ab3, ba3);
          assert.equal(canonicalCategoryJson(ab3), canonicalCategoryJson(ba3));
        }
      },
    ),
    { numRuns: 500 },
  );
});

test('P3b (500 trials): mergeProjectCategoryPayloads is strictly associative: merge(merge(A, B), C) === merge(A, merge(B, C))', () => {
  fc.assert(
    fc.property(
      categoryPayloadArb,
      categoryPayloadArb,
      categoryPayloadArb,
      syncCategoriesArb,
      (A, B, C, categories) => {
        const opts = { syncCategories: categories };
        const left = mergeProjectCategoryPayloads(
          mergeProjectCategoryPayloads(A, B, P3_SCOPE, opts),
          C,
          P3_SCOPE,
          opts,
        );
        const right = mergeProjectCategoryPayloads(
          A,
          mergeProjectCategoryPayloads(B, C, P3_SCOPE, opts),
          P3_SCOPE,
          opts,
        );
        assert.deepEqual(left, right);
        assert.equal(canonicalCategoryJson(left), canonicalCategoryJson(right));
      },
    ),
    { numRuns: 500 },
  );

  // Boundary check: associativity must also hold when |A ∪ B| exceeds QUICK_MESSAGE_LIMITS.maxItems (200)
  const makeBatch = (prefix: string, count: number): ProjectCategoryPayload => ({
    aiRules: {
      quickMessages: Array.from({ length: count }, (_, idx) => ({
        id: `${prefix}-${idx}`,
        name: `Msg ${prefix} ${idx}`,
        slug: `${prefix}-${String(idx).padStart(3, '0')}`,
        content: `echo ${prefix}-${idx}`,
        group: TARGET_GROUP,
      })),
    },
  });
  const bigA = makeBatch('a', 120);
  const bigB = makeBatch('b', 120);
  const bigC = makeBatch('c', 120);
  const optsAi = { syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES };
  const bigLeft = mergeProjectCategoryPayloads(
    mergeProjectCategoryPayloads(bigA, bigB, P3_SCOPE, optsAi),
    bigC,
    P3_SCOPE,
    optsAi,
  );
  const bigRight = mergeProjectCategoryPayloads(
    bigA,
    mergeProjectCategoryPayloads(bigB, bigC, P3_SCOPE, optsAi),
    P3_SCOPE,
    optsAi,
  );
  assert.deepEqual(bigLeft, bigRight);
  assert.ok((bigLeft.aiRules?.quickMessages?.length ?? 0) <= 200);
});

test('P3c (500 trials): mergeProjectCategoryPayloads is strictly idempotent: merge(A, A) === A (for canonical/sanitized A) and absorption merge(merge(A, B), B) === merge(A, B)', () => {
  fc.assert(
    fc.property(
      categoryPayloadArb,
      categoryPayloadArb,
      syncCategoriesArb,
      (rawA, rawB, categories) => {
        const opts = { syncCategories: categories };
        const A = mergeProjectCategoryPayloads(rawA, {}, P3_SCOPE, opts);
        const AA = mergeProjectCategoryPayloads(A, A, P3_SCOPE, opts);
        assert.deepEqual(AA, A);
        assert.equal(canonicalCategoryJson(AA), canonicalCategoryJson(A));

        const AEmpty = mergeProjectCategoryPayloads(A, {}, P3_SCOPE, opts);
        const EmptyA = mergeProjectCategoryPayloads({}, A, P3_SCOPE, opts);
        assert.deepEqual(AEmpty, A);
        assert.deepEqual(EmptyA, A);

        // Absorption law for join-semilattice
        const AB = mergeProjectCategoryPayloads(rawA, rawB, P3_SCOPE, opts);
        const ABB = mergeProjectCategoryPayloads(AB, rawB, P3_SCOPE, opts);
        assert.deepEqual(ABB, AB);
      },
    ),
    { numRuns: 500 },
  );
});

// ---------------------------------------------------------------------------
// Invariant P4: ВС-1 Script Scope Safety
// ---------------------------------------------------------------------------

test('P4 (500 trials): resolveProjectSnippetTargetHosts NEVER selects a personal host or another project host (even with targetsAllHosts=true & onOutput)', () => {
  const mixedHostsArb = fc.array(
    fc.record({
      suffix: safeIdTokenArb,
      space: fc.constantFrom<'target' | 'targetSub' | 'other' | 'nestedOther' | 'personal' | 'prefixTrap'>(
        'target',
        'targetSub',
        'other',
        'nestedOther',
        'personal',
        'prefixTrap',
      ),
      protocol: hostProtocolArb,
      port: fc.integer({ min: 22, max: 65000 }),
    }),
    { minLength: 1, maxLength: 16 },
  ).map((rows) => {
    const seen = new Set<string>();
    const hosts: Host[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      const id = `h-${i}-${r.suffix}`;
      if (seen.has(id)) continue;
      seen.add(id);
      let group: string | undefined;
      if (r.space === 'target') group = TARGET_GROUP;
      else if (r.space === 'targetSub') group = 'ProjA/prod';
      else if (r.space === 'other') group = OTHER_PROJECT_GROUP;
      else if (r.space === 'nestedOther') group = NESTED_OTHER_PROJECT_GROUP;
      else if (r.space === 'prefixTrap') group = 'ProjA2';
      else group = i % 2 === 0 ? undefined : 'Personal';

      hosts.push(makeHost(id, group, `${id}.example.internal`, r.port, { protocol: r.protocol }));
    }
    return hosts;
  });

  fc.assert(
    fc.property(
      mixedHostsArb,
      fc.record({
        id: safeIdTokenArb,
        label: safeTextArb,
        command: safeTextArb,
        pkg: fc.constantFrom('ProjA', 'ProjA/prod', 'ProjA/ops'),
        targetsAllHosts: fc.option(fc.boolean(), { nil: undefined }),
        trigger: fc.option(fc.constantFrom<'onConnect' | 'onOutput'>('onConnect', 'onOutput'), { nil: undefined }),
        kind: fc.option(fc.constantFrom<'command' | 'script'>('command', 'script'), { nil: undefined }),
        pickTargetIndices: fc.array(fc.integer({ min: 0, max: 15 }), { maxLength: 8 }),
        targetGroups: fc.option(
          fc.array(
            fc.constantFrom(
              'ProjA',
              'ProjA/prod',
              'Personal',
              'ProjB',
              NESTED_OTHER_PROJECT_GROUP,
              'ProjA2',
              '',
              '/',
            ),
            { maxLength: 5 },
          ),
          { nil: undefined },
        ),
      }),
      (allHosts, spec) => {
        const scope: ProjectCategoryScope = {
          groupPath: TARGET_GROUP,
          projectId: TARGET_PROJECT_ID,
          otherGroupPaths: [OTHER_PROJECT_GROUP, NESTED_OTHER_PROJECT_GROUP],
        };
        const ctx = resolveProjectCategoryScope(scope, allHosts);

        const targetIds = spec.pickTargetIndices
          .map((idx) => allHosts[idx % allHosts.length]?.id)
          .filter((id): id is string => Boolean(id));

        const snippet: Snippet = {
          id: `sn-${spec.id}`,
          label: spec.label,
          command: spec.command,
          package: spec.pkg,
          ...(spec.kind !== undefined ? { kind: spec.kind } : {}),
          ...(spec.targetsAllHosts !== undefined ? { targetsAllHosts: spec.targetsAllHosts } : {}),
          ...(spec.trigger !== undefined ? { trigger: spec.trigger } : {}),
          ...(targetIds.length > 0 ? { targets: targetIds } : {}),
          ...(spec.targetGroups !== undefined ? { targetGroups: spec.targetGroups } : {}),
        };

        const resolved = resolveProjectSnippetTargetHosts(snippet, allHosts, ctx);
        for (const host of resolved) {
          assert.equal(host.protocol !== 'serial', true, 'Serial host must never be selected');
          assert.equal(ctx.projectHostIds.has(host.id), true, `Non-project host selected: ${host.id}`);
          assert.equal(
            isPathInProjectCategoryScope(host.group, scope),
            true,
            `Host outside project scope selected: ${host.id} (group=${String(host.group)})`,
          );
          assert.equal(
            host.group === NESTED_OTHER_PROJECT_GROUP || host.group?.startsWith(`${NESTED_OTHER_PROJECT_GROUP}/`),
            false,
            `Nested other-project host selected: ${host.id}`,
          );
        }

        // Also verify enforceProjectSnippetRunAllScope & sanitizeProjectSnippet invariants
        const enforced = enforceProjectSnippetRunAllScope(snippet, ctx);
        assert.equal(enforced.targetsAllHosts, undefined, 'ВС-1 must always strip targetsAllHosts');
        for (const tid of enforced.targets ?? []) {
          assert.equal(ctx.projectHostIds.has(tid), true, `Foreign target id retained: ${tid}`);
        }
        for (const tg of enforced.targetGroups ?? []) {
          assert.equal(isPathInProjectCategoryScope(tg, scope), true, `Foreign targetGroup retained: ${tg}`);
        }
        if (snippet.targetsAllHosts === true) {
          assert.equal(enforced.targetGroups?.includes(TARGET_GROUP), true);
        }
        if (snippet.trigger === 'onOutput') {
          const hasExplicitInScope =
            (enforced.targets?.length ?? 0) > 0 || (enforced.targetGroups?.length ?? 0) > 0;
          assert.equal(hasExplicitInScope, true, 'onOutput project script must never remain unscoped');
        }

        const sanitized = sanitizeProjectSnippet(snippet, ctx);
        assert.notEqual(sanitized, null);
        assert.equal(sanitized!.targetsAllHosts, undefined);
      },
    ),
    { numRuns: 500 },
  );
});

// ---------------------------------------------------------------------------
// Invariant P5: G1 Legacy Byte-for-Byte Backward Compatibility
// ---------------------------------------------------------------------------

const EXTENDED_V2_KEYS = [
  'notes',
  'noteGroups',
  'portForwardingRules',
  'knownHosts',
  'sftpBookmarks',
  'aiRules',
  'settings',
] as const;

test('P5 (500 trials): G1 legacy defaults produce byte-identical JSON/hashes and ZERO extended keys', () => {
  fc.assert(
    fc.property(
      richVaultArb({ includeNestedOtherProject: false, includeHostLocalBookmarks: false }),
      fc.integer({ min: 1, max: 1_000_000_000 }),
      (gen, syncedAt) => {
        // Rename TARGET_GROUP -> Freedom-style group for G1 test (works for any groupPath, test both Freedom & custom)
        const legacyOnlyVault: TeamSyncLocalData = {
          hosts: gen.vault.hosts,
          keys: gen.vault.keys ?? [],
          identities: gen.vault.identities,
          proxyProfiles: gen.vault.proxyProfiles,
          snippets: gen.vault.snippets ?? [],
          customGroups: gen.vault.customGroups ?? [],
          snippetPackages: gen.vault.snippetPackages,
          groupConfigs: gen.vault.groupConfigs,
        };

        const legacyBaseline = buildTeamPayload(legacyOnlyVault, gen.scope.groupPath, { syncedAt });
        const legacyJson = JSON.stringify(legacyBaseline);
        const legacyHash = getTeamPayloadHash(legacyBaseline);

        const variants = [
          buildTeamPayload(gen.vault, gen.scope.groupPath, { syncedAt, syncCategories: undefined }),
          buildTeamPayload(gen.vault, gen.scope.groupPath, { syncedAt, syncCategories: null }),
          buildTeamPayload(gen.vault, gen.scope.groupPath, {
            syncedAt,
            syncCategories: LEGACY_PROJECT_SYNC_CATEGORIES,
          }),
          buildTeamPayload(gen.vault, gen.scope.groupPath, {
            syncedAt,
            syncCategories: FREEDOM_LEGACY_SYNC_CATEGORIES,
          }),
          attachProjectCategoriesToTeamPayload(legacyBaseline, gen.vault, gen.scope, undefined),
          attachProjectCategoriesToTeamPayload(legacyBaseline, gen.vault, gen.scope, LEGACY_PROJECT_SYNC_CATEGORIES),
        ];

        for (const payload of variants) {
          assert.equal(JSON.stringify(payload), legacyJson);
          assert.equal(getTeamPayloadHash(payload), legacyHash);
          assert.equal(getTeamPayloadHash(payload, LEGACY_PROJECT_SYNC_CATEGORIES), legacyHash);
          for (const key of EXTENDED_V2_KEYS) {
            assert.equal(Object.hasOwn(payload, key), false, `Extended v2 key "${key}" leaked into legacy payload`);
          }
        }

        // Legacy applyTeamPayload must also emit zero v2 keys even when remote payload includes v2 categories
        const v2Remote = buildTeamPayload(gen.vault, gen.scope.groupPath, {
          syncedAt: syncedAt + 1,
          syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
          projectId: gen.scope.projectId,
        });
        for (const legacyOpt of [undefined, null, LEGACY_PROJECT_SYNC_CATEGORIES] as const) {
          const applied = applyTeamPayload(gen.vault, v2Remote, gen.scope.groupPath, {
            syncCategories: legacyOpt,
          });
          for (const key of EXTENDED_V2_KEYS) {
            assert.equal(Object.hasOwn(applied, key), false, `Extended v2 key "${key}" leaked into legacy applyTeamPayload`);
          }
        }
      },
    ),
    { numRuns: 500 },
  );
});

// ---------------------------------------------------------------------------
// Invariant P6: GitHub Path Traversal & Invite Code Roundtrip
// ---------------------------------------------------------------------------

const hostileTokenArb = fc.oneof(
  fc.string({ maxLength: 160 }),
  fc.tuple(
    fc.constantFrom('', '.', '..', '../', '../../', '/etc/', '.clowder/', '.clowder/items/', '.clowder/tombstones/', '.clowder/key_wraps/'),
    fc.constantFrom('..', '../meta', '..\\meta', '%2e%2e%2f', '%2f', '%5c', '\0', 'CON', 'NUL', 'COM1', 'LPT9', 'a.', '.hidden', 'a/b', 'a\\b', 'host:1', 'a..b', 'repo.git', '-bad', 'bad-', 'a--b', 'normal_id'),
    fc.constantFrom('', '.enc', '.json', '.git', '/extra', '..enc', '\n', ' '),
  ).map(([a, b, c]) => `${a}${b}${c}`),
);

const validGitHubLoginArb = fc
  .array(fc.stringMatching(/^[A-Za-z0-9]{1,8}$/), { minLength: 1, maxLength: 3 })
  .map((parts) => parts.join('-'))
  .filter((s) => s.length >= 1 && s.length <= 39);

const validGitHubRepoArb = fc
  .stringMatching(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,30}$/)
  .filter((s) => s !== '.' && s !== '..' && !s.includes('..') && !s.endsWith('.git'));

const validGitHubProjectIdArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{3,31}$/);

const validInvitePayloadArb: fc.Arbitrary<GitHubInvitePayload> = fc.record({
  owner: validGitHubLoginArb,
  repo: validGitHubRepoArb,
  projectId: validGitHubProjectIdArb,
  keyVersion: fc.integer({ min: 1, max: 1_000_000 }),
  inviteSecretBytes: fc.uint8Array({ minLength: 16, maxLength: 64 }),
  invitedLogin: fc.option(validGitHubLoginArb, { nil: undefined }),
  role: fc.constantFrom<GitHubRole>(...GITHUB_ROLES),
}).map((r) => ({
  owner: r.owner,
  repo: r.repo,
  projectId: r.projectId,
  keyVersion: r.keyVersion,
  inviteSecret: encodeBase64Url(r.inviteSecretBytes),
  ...(r.invitedLogin !== undefined ? { invitedLogin: r.invitedLogin } : {}),
  role: r.role,
}));

function assertStrictlyInsideClowder(repoPath: string): void {
  assert.equal(repoPath.startsWith('.clowder/'), true, `Path escaped .clowder/: ${JSON.stringify(repoPath)}`);
  assert.equal(repoPath.includes('..'), false, `Path contains "..": ${JSON.stringify(repoPath)}`);
  assert.equal(repoPath.includes('\\'), false, `Path contains backslash: ${JSON.stringify(repoPath)}`);
  assert.equal(repoPath.includes('\0'), false, `Path contains NUL: ${JSON.stringify(repoPath)}`);
  assert.equal(repoPath.includes('//'), false, `Path contains "//": ${JSON.stringify(repoPath)}`);
  assert.equal(path.posix.normalize(repoPath), repoPath, `Non-canonical path accepted: ${JSON.stringify(repoPath)}`);
  assert.equal(
    path.posix.normalize(repoPath).startsWith('.clowder/'),
    true,
    `Normalized path escaped .clowder/: ${JSON.stringify(repoPath)}`,
  );
}

test('P6a (500 trials): arbitrary untrusted itemIds/logins/repo names/paths NEVER escape .clowder/', () => {
  fc.assert(
    fc.property(hostileTokenArb, (untrusted) => {
      // 1. sanitizeGitHubItemId + item/tombstone path builders (githubRepoFormat.ts)
      let safeId: string | null = null;
      try {
        safeId = sanitizeGitHubItemId(untrusted);
      } catch (err) {
        assert.equal(err instanceof GitHubRepoFormatError, true);
        assert.equal(isSafeGitHubItemId(untrusted), false);
      }
      if (safeId !== null) {
        assert.equal(isSafeGitHubItemId(safeId), true);
        const itemPath = githubRepoItemPath(safeId);
        const tombPath = githubRepoTombstonePath(safeId);
        assertStrictlyInsideClowder(itemPath);
        assertStrictlyInsideClowder(tombPath);
        assert.deepEqual(formatParseGitHubRepoPath(itemPath), {
          kind: 'item',
          itemId: safeId,
          path: itemPath,
        });
        assert.deepEqual(formatParseGitHubRepoPath(tombPath), {
          kind: 'tombstone',
          itemId: safeId,
          path: tombPath,
        });
      }

      // 2. normalizeGitHubLogin + key wrap path builder
      let safeLogin: string | null = null;
      try {
        safeLogin = formatNormalizeGitHubLogin(untrusted);
      } catch (err) {
        assert.equal(err instanceof GitHubRepoFormatError, true);
      }
      if (safeLogin !== null) {
        const wrapPath = githubRepoKeyWrapPath(safeLogin);
        assertStrictlyInsideClowder(wrapPath);
        assert.deepEqual(formatParseGitHubRepoPath(wrapPath), {
          kind: 'key_wrap',
          githubLogin: safeLogin,
          path: wrapPath,
        });
      }

      // 3. assertSafeGitHubRepoName
      let safeRepo: string | null = null;
      try {
        safeRepo = assertSafeGitHubRepoName(untrusted);
      } catch (err) {
        assert.equal(err instanceof GitHubRepoFormatError, true);
      }
      if (safeRepo !== null) {
        assert.equal(safeRepo.includes('..'), false);
        assert.equal(safeRepo.includes('/'), false);
        assert.equal(safeRepo.includes('\\'), false);
        assert.equal(safeRepo.includes('\0'), false);
        assert.equal(safeRepo.endsWith('.git'), false);
      }

      // 4. parseGitHubRepoPath (githubRepoFormat.ts)
      const parsedFormat = formatParseGitHubRepoPath(untrusted);
      if (parsedFormat !== null) {
        assertStrictlyInsideClowder(parsedFormat.path);
        const segments = parsedFormat.path.split('/');
        assert.equal(segments[0], '.clowder');
        assert.equal(segments.length === 2 || segments.length === 3, true);
      }

      // 5. parseGitHubRepoPath & path builders (githubRepoContract.ts)
      const parsedContract = contractParseGitHubRepoPath(untrusted);
      if (parsedContract.kind !== 'other') {
        assertStrictlyInsideClowder(untrusted);
      }
      if (contractIsValidGitHubItemId(untrusted)) {
        assertStrictlyInsideClowder(contractGitHubItemPath(untrusted));
        assertStrictlyInsideClowder(contractGitHubTombstonePath(untrusted));
      }
      try {
        const contractWrap = contractGitHubKeyWrapPath(untrusted);
        assertStrictlyInsideClowder(contractWrap);
      } catch (err) {
        assert.equal(err instanceof TypeError, true);
      }
    }),
    { numRuns: 500 },
  );
});

test('P6b (500 trials): GitHubInvitePayload roundtrips losslessly through encodeGitHubInviteCode / decodeGitHubInviteCode', () => {
  fc.assert(
    fc.property(
      validInvitePayloadArb,
      fc.constantFrom('', '  ', '\n\t'),
      fc.constantFrom('', ' ', '\r\n'),
      (payload, leadWs, trailWs) => {
        const encoded = encodeGitHubInviteCode(payload);
        assert.equal(encoded.startsWith(GITHUB_INVITE_CODE_PREFIX), true);
        assert.equal(looksLikeGitHubInviteCode(encoded), true);

        const decoded = decodeGitHubInviteCode(`${leadWs}${encoded}${trailWs}`);
        assert.equal(decoded.ok, true);
        if (decoded.ok) {
          assert.equal(decoded.version, 1);
          const expected: GitHubInvitePayload = {
            ...payload,
            ...(payload.invitedLogin !== undefined
              ? { invitedLogin: payload.invitedLogin.trim().toLowerCase() }
              : {}),
          };
          assert.deepEqual(decoded.payload, expected);
          // Re-encoding normalized decoded payload is byte-identical
          assert.equal(encodeGitHubInviteCode(decoded.payload), encoded);
        }
      },
    ),
    { numRuns: 500 },
  );
});

test('P6c (500 trials): arbitrary corrupted / mutated invite strings are cleanly rejected without throwing', () => {
  const corruptedInviteArb = fc.oneof(
    // Arbitrary random strings (almost surely invalid)
    fc.string({ maxLength: 200 }).filter((s) => !s.trim().startsWith(GITHUB_INVITE_CODE_PREFIX)),
    // Unsupported versions
    fc.tuple(
      fc.integer({ min: 0, max: 99 }).filter((v) => v !== 1),
      fc.stringMatching(/^[A-Za-z0-9_-]{1,64}$/),
    ).map(([v, body]) => `clowder:gh:${v}:${body}`),
    // Truncated valid invite codes
    fc.tuple(validInvitePayloadArb, fc.integer({ min: 0, max: 400 })).map(([payload, cut]) => {
      const code = encodeGitHubInviteCode(payload);
      const len = cut % code.length;
      return code.slice(0, len);
    }),
    // Non-canonical base64url padding / illegal chars appended
    fc.tuple(validInvitePayloadArb, fc.constantFrom('=', '==', '+', '/', '!', '?', '$')).map(
      ([payload, suffix]) => `${encodeGitHubInviteCode(payload)}${suffix}`,
    ),
    // Valid JSON envelope with corrupted schema field
    fc.tuple(
      validInvitePayloadArb,
      fc.constantFrom<'owner' | 'repo' | 'projectId' | 'keyVersion' | 'inviteSecret' | 'invitedLogin' | 'role'>(
        'owner',
        'repo',
        'projectId',
        'keyVersion',
        'inviteSecret',
        'invitedLogin',
        'role',
      ),
    ).map(([payload, field]) => {
      const broken: Record<string, unknown> = { ...payload };
      if (field === 'owner') broken.owner = '../evil';
      else if (field === 'repo') broken.repo = 'bad..repo';
      else if (field === 'projectId') broken.projectId = 'x';
      else if (field === 'keyVersion') broken.keyVersion = 0;
      else if (field === 'inviteSecret') broken.inviteSecret = encodeBase64Url(new Uint8Array(8));
      else if (field === 'invitedLogin') broken.invitedLogin = 'bad--login';
      else if (field === 'role') broken.role = 'superadmin';
      const encoded = encodeBase64Url(new TextEncoder().encode(JSON.stringify(broken)));
      return `${GITHUB_INVITE_CODE_PREFIX}${encoded}`;
    }),
  );

  fc.assert(
    fc.property(corruptedInviteArb, (corrupted) => {
      const res = decodeGitHubInviteCode(corrupted);
      assert.equal(res.ok, false, `Corrupted invite unexpectedly accepted: ${corrupted}`);
      if (!res.ok) {
        assert.equal(typeof res.reason, 'string');
        assert.equal(typeof res.message, 'string');
      }
    }),
    { numRuns: 500 },
  );

  // Ensure PROJECT_SYNC_CATEGORY_KEYS & PROJECT_SYNC_OPTIONAL_CATEGORY_KEYS stay consistent
  assert.equal(PROJECT_SYNC_CATEGORY_KEYS.length, PROJECT_SYNC_OPTIONAL_CATEGORY_KEYS.length + 1);
});

// ---------------------------------------------------------------------------
// Invariant P7: GitHub Repo Sync Round Invariants (githubRepoSyncRound.ts)
// ---------------------------------------------------------------------------

class PropGitHubRepoFixture {
  files = new Map<string, { sha: string; content: string }>();
  role: GitHubRole = 'write';
  putFileCalls: Array<{ path: string; content: string }> = [];
  deleteFileCalls: Array<{ path: string; sha: string }> = [];
  pinnedKeyVersion = 0;
  private commitCounter = 0;

  private shaOf(content: string): string {
    return crypto.createHash('sha1').update(content).digest('hex');
  }

  private encodePayload(obj: unknown): string {
    return encodeBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
  }

  private decodePayload<T>(ciphertext: string): T {
    const bytes = decodeBase64Url(ciphertext);
    if (!bytes) throw new Error('Invalid base64url ciphertext');
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  }

  snapshotFiles(): Map<string, { sha: string; content: string }> {
    const copy = new Map<string, { sha: string; content: string }>();
    for (const [k, v] of this.files) copy.set(k, { ...v });
    return copy;
  }

  clone(): PropGitHubRepoFixture {
    const next = new PropGitHubRepoFixture();
    next.files = this.snapshotFiles();
    next.role = this.role;
    next.pinnedKeyVersion = this.pinnedKeyVersion;
    next.commitCounter = this.commitCounter;
    return next;
  }

  bridge(roleOverride?: () => GitHubRole): NetcattyGitHubRepoBridge {
    const getRole = () => (roleOverride ? roleOverride() : this.role);
    const partial: Partial<NetcattyGitHubRepoBridge> = {
      getRepoInfo: async ({ owner, repo }) => ({
        ok: true,
        repo: {
          id: 1,
          owner,
          repo,
          fullName: `${owner}/${repo}`,
          private: true,
          defaultBranch: 'main',
          htmlUrl: `https://github.com/${owner}/${repo}`,
          role: getRole(),
        },
      }),
      getTree: async ({ branch }) => {
        const entries: GitHubRepoTreeEntry[] = [];
        for (const [filePath, file] of this.files) {
          entries.push({ path: filePath, sha: file.sha, type: 'blob', mode: '100644', size: file.content.length });
        }
        return {
          ok: true,
          commitSha: `commit-${this.commitCounter}`,
          treeSha: this.shaOf(JSON.stringify([...this.files.entries()].sort())),
          branch: branch ?? 'main',
          truncated: false,
          entries,
        };
      },
      getFile: async ({ path: filePath }) => {
        const file = this.files.get(filePath);
        if (!file) return { ok: true, exists: false, path: filePath };
        return {
          ok: true,
          exists: true,
          path: filePath,
          sha: file.sha,
          content: file.content,
          encoding: 'utf8',
          size: file.content.length,
        };
      },
      putFile: async ({ path: filePath, content, sha }) => {
        this.putFileCalls.push({ path: filePath, content });
        if (getRole() === 'read') {
          return { ok: false, error: { code: 'read_only_forbidden', status: 403, message: 'Read-only access' } };
        }
        const existing = this.files.get(filePath);
        if (existing && sha !== existing.sha) {
          return { ok: false, error: { code: 'conflict', status: 409, message: 'SHA mismatch' } };
        }
        if (!existing && sha) {
          return { ok: false, error: { code: 'conflict', status: 409, message: 'Unexpected SHA for new file' } };
        }
        const nextSha = this.shaOf(content);
        this.commitCounter += 1;
        this.files.set(filePath, { sha: nextSha, content });
        return { ok: true, path: filePath, sha: nextSha, commitSha: `commit-${this.commitCounter}` };
      },
      deleteFile: async ({ path: filePath, sha }) => {
        this.deleteFileCalls.push({ path: filePath, sha });
        if (getRole() === 'read') {
          return { ok: false, error: { code: 'read_only_forbidden', status: 403, message: 'Read-only access' } };
        }
        const existing = this.files.get(filePath);
        if (!existing) return { ok: false, error: { code: 'not_found', status: 404, message: 'Not found' } };
        if (existing.sha !== sha) {
          return { ok: false, error: { code: 'conflict', status: 409, message: 'SHA mismatch on delete' } };
        }
        this.files.delete(filePath);
        this.commitCounter += 1;
        return { ok: true, path: filePath, commitSha: `commit-${this.commitCounter}` };
      },
      encryptItem: async ({ projectId, itemId, revision, keyVersion, plaintext, updatedBy, updatedAt, isTombstone }) => {
        const kv = keyVersion ?? 1;
        const ts = updatedAt ?? 1000;
        if (isTombstone) {
          const env: TombstoneEnvelope = {
            v: GITHUB_CRYPTO_VERSION,
            projectId,
            itemId,
            kind: plaintext.kind,
            revision,
            keyVersion: kv,
            alg: GITHUB_AEAD_ALG,
            iv: encodeBase64Url(new Uint8Array(12).fill(1)),
            ciphertext: this.encodePayload(plaintext),
            deletedBy: updatedBy,
            deletedAt: ts,
          };
          return { ok: true, envelope: env, keyVersion: kv };
        }
        const env: ItemEnvelope = {
          v: GITHUB_CRYPTO_VERSION,
          projectId,
          itemId,
          kind: plaintext.kind,
          revision,
          keyVersion: kv,
          alg: GITHUB_AEAD_ALG,
          iv: encodeBase64Url(new Uint8Array(12).fill(2)),
          ciphertext: this.encodePayload(plaintext),
          updatedBy,
          updatedAt: ts,
        };
        return { ok: true, envelope: env, keyVersion: kv };
      },
      decryptItem: async ({ envelope }) => ({
        ok: true,
        plaintext: this.decodePayload<ItemPlaintext | TombstonePlaintext>(envelope.ciphertext),
        keyVersion: envelope.keyVersion,
      }),
      encryptMeta: async ({ projectId, keyVersion, meta, updatedBy, updatedAt }) => {
        const kv = keyVersion ?? meta.keyVersion;
        const env: MetaEnvelope = {
          v: GITHUB_CRYPTO_VERSION,
          projectId,
          keyVersion: kv,
          alg: GITHUB_AEAD_ALG,
          iv: encodeBase64Url(new Uint8Array(12).fill(3)),
          ciphertext: this.encodePayload(meta),
          updatedBy,
          updatedAt: updatedAt ?? meta.updatedAt,
        };
        return { ok: true, envelope: env, keyVersion: kv };
      },
      decryptMeta: async ({ envelope }) => ({
        ok: true,
        meta: this.decodePayload<MetaPayload>(envelope.ciphertext),
        keyVersion: envelope.keyVersion,
      }),
      verifyPin: async ({ keyVersion }) => {
        if (this.pinnedKeyVersion > 0 && keyVersion < this.pinnedKeyVersion) {
          return {
            ok: true,
            status: 'project_key_rollback',
            pinnedKeyVersion: this.pinnedKeyVersion,
            reason: 'Key rollback rejected',
          };
        }
        this.pinnedKeyVersion = Math.max(this.pinnedKeyVersion, keyVersion);
        return { ok: true, status: 'verified', pinnedKeyVersion: this.pinnedKeyVersion };
      },
    };
    return partial as NetcattyGitHubRepoBridge;
  }
}

const P7_PROJECT_ID = 'p234567234567234' as const;

function makeP7Payload(seed: {
  hosts: Array<{ id: string; label: string; port: number; username: string }>;
  notes: Array<{ id: string; title: string; content: string }>;
  snippets: Array<{ id: string; label: string; command: string }>;
  pfRules: Array<{ id: string; localPort: number; hostId: string }>;
  knownHosts: Array<{ id: string; hostname: string; keySuffix: string }>;
  bookmarks: Array<{ id: string; path: string; label: string }>;
  keys: Array<{ id: string; label: string }>;
  blocklist: string[];
}): GitHubSyncVaultPayload {
  return {
    teamGroupPath: TARGET_GROUP,
    customGroups: [TARGET_GROUP],
    hosts: seed.hosts.map((h) => makeHost(h.id, TARGET_GROUP, `${h.id}.proja.internal`, h.port, {
      label: h.label,
      username: h.username,
    })),
    keys: seed.keys.map((k) => ({
      id: k.id,
      label: k.label,
      privateKey: `KEY-${k.id}`,
      type: 'ED25519' as const,
      source: 'generated' as const,
      category: 'key' as const,
      created: Date.UTC(2026, 0, 1),
    })),
    identities: [],
    proxyProfiles: [],
    snippets: seed.snippets.map((s) => ({
      id: s.id,
      label: s.label,
      command: s.command,
      package: TARGET_GROUP,
    })),
    snippetPackages: [TARGET_GROUP],
    notes: seed.notes.map((n) => ({
      id: n.id,
      title: n.title,
      content: n.content,
      group: TARGET_GROUP,
      createdAt: 100,
      updatedAt: 200,
    })),
    noteGroups: [TARGET_GROUP],
    portForwardingRules: seed.pfRules.map((r) => ({
      id: r.id,
      label: `PF ${r.id}`,
      type: 'local' as const,
      localPort: r.localPort,
      bindAddress: '127.0.0.1',
      hostId: r.hostId,
      status: 'inactive' as const,
      createdAt: 100,
    })),
    knownHosts: seed.knownHosts.map((kh) => ({
      id: kh.id,
      hostname: kh.hostname,
      port: 22,
      keyType: 'ssh-ed25519',
      publicKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA${kh.keySuffix}`,
      discoveredAt: 100,
    })),
    sftpBookmarks: seed.bookmarks.map((b) => ({ id: b.id, path: b.path, label: b.label })),
    settings: {
      ai: {
        providers: [{ id: 'p-local', providerId: 'openai', apiKey: 'sk-LOCAL-ONLY-DO-NOT-SYNC' }],
        commandBlocklist: seed.blocklist,
        quickMessages: [],
        hostPermissions: [],
      },
    },
  };
}

const p7PayloadSeedArb = fc.record({
  hosts: fc.uniqueArray(
    fc.record({
      id: fc.constantFrom('h1', 'h2', 'h3', 'h4'),
      label: safeTextArb,
      port: fc.integer({ min: 22, max: 65000 }),
      username: fc.constantFrom('root', 'deploy', 'ubuntu', 'admin'),
    }),
    { minLength: 1, maxLength: 4, selector: (h) => h.id },
  ),
  notes: fc.uniqueArray(
    fc.record({
      id: fc.constantFrom('n1', 'n2', 'n3'),
      title: safeTextArb,
      content: safeTextArb,
    }),
    { minLength: 1, maxLength: 3, selector: (n) => n.id },
  ),
  snippets: fc.uniqueArray(
    fc.record({
      id: fc.constantFrom('sn1', 'sn2', 'sn3'),
      label: safeTextArb,
      command: safeTextArb,
    }),
    { minLength: 1, maxLength: 3, selector: (s) => s.id },
  ),
  pfRules: fc.uniqueArray(
    fc.record({
      id: fc.constantFrom('pf1', 'pf2'),
      localPort: fc.integer({ min: 1024, max: 60000 }),
      hostId: fc.constant('h1'),
    }),
    { minLength: 1, maxLength: 2, selector: (r) => r.id },
  ),
  knownHosts: fc.uniqueArray(
    fc.record({
      id: fc.constantFrom('kh1', 'kh2'),
      hostname: fc.constantFrom('h1.proja.internal', 'h2.proja.internal'),
      keySuffix: fc.stringMatching(/^[A-Za-z0-9]{12,16}$/),
    }),
    { minLength: 1, maxLength: 2, selector: (k) => k.id },
  ),
  bookmarks: fc.uniqueArray(
    fc.record({
      id: fc.constantFrom('bm1', 'bm2'),
      path: safeRemotePathArb,
      label: safeTextArb,
    }),
    { minLength: 1, maxLength: 2, selector: (b) => b.id },
  ),
  keys: fc.uniqueArray(
    fc.record({
      id: fc.constantFrom('k1', 'k2'),
      label: safeTextArb,
    }),
    { minLength: 1, maxLength: 2, selector: (k) => k.id },
  ),
  blocklist: fc.array(fc.constantFrom('rm -rf /', 'mkfs.*', 'dd if='), { minLength: 1, maxLength: 3 }),
});

function categoryFromGitHubPath(repoPath: string): ProjectSyncCategoryKey | null {
  const parsed = contractParseGitHubRepoPath(repoPath);
  if (parsed.kind !== 'item' && parsed.kind !== 'tombstone') return null;
  const sep = parsed.itemId.indexOf('__');
  if (sep <= 0) return null;
  const kind = parsed.itemId.slice(0, sep);
  return categoryForSyncEntityKey(kind);
}

function canonicalGitHubVaultView(payload: GitHubSyncVaultPayload): string {
  const byId = <T extends { id: string }>(arr: readonly T[] | undefined): T[] =>
    [...(arr ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return canonicalCategoryJson({
    teamGroupPath: payload.teamGroupPath,
    customGroups: [...(payload.customGroups ?? [])].sort(),
    hosts: byId(payload.hosts),
    keys: byId(payload.keys),
    snippets: byId(payload.snippets),
    snippetPackages: [...(payload.snippetPackages ?? [])].sort(),
    notes: byId(payload.notes),
    noteGroups: [...(payload.noteGroups ?? [])].sort(),
    portForwardingRules: byId(payload.portForwardingRules),
    knownHosts: byId(payload.knownHosts),
    sftpBookmarks: byId(payload.sftpBookmarks),
    aiBlocklist: [...(payload.settings?.ai?.commandBlocklist ?? [])].sort(),
  });
}

test('P7a (200 trials): role === "read" (viewer) NEVER invokes putFile or deleteFile across arbitrary local edits/deletions & syncCategories', async () => {
  await fc.assert(
    fc.asyncProperty(
      p7PayloadSeedArb,
      p7PayloadSeedArb,
      syncCategoriesArb,
      fc.boolean(),
      async (remoteSeed, viewerSeed, categories, fetchRole) => {
        const fixture = new PropGitHubRepoFixture();
        const adminAdapter = new GitHubRepoAdapter(fixture.bridge(() => 'admin'));
        const target = adminAdapter.createTeamTarget({ owner: 'alice', repo: 'team-vault', projectId: P7_PROJECT_ID });

        // Admin populates the repo
        await runGitHubRepoSyncRound({
          adapter: adminAdapter,
          target,
          store: createMemoryGitHubSyncCacheStore(),
          localPayload: makeP7Payload(remoteSeed),
          syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
          role: 'admin',
          actorLogin: 'alice',
          now: () => 1000,
        });

        const filesBefore = fixture.snapshotFiles();
        fixture.putFileCalls = [];
        fixture.deleteFileCalls = [];

        // Viewer syncs with arbitrary local additions, modifications, and explicit deletions
        const viewerAdapter = new GitHubRepoAdapter(fixture.bridge(() => 'read'));
        const viewerStore = createMemoryGitHubSyncCacheStore();
        const viewerLocal = makeP7Payload(viewerSeed);
        // Also delete some items from viewerLocal to try provoking tombstones
        viewerLocal.hosts = viewerLocal.hosts?.slice(0, 1) ?? [];
        viewerLocal.notes = [];

        const explicitRemovals: GitHubExplicitRemoval[] = remoteSeed.keys.map((k) => ({
          kind: 'keys',
          entityId: k.id,
        }));

        const res = await runGitHubRepoSyncRound({
          adapter: viewerAdapter,
          target,
          store: viewerStore,
          localPayload: viewerLocal,
          syncCategories: categories,
          role: 'read',
          fetchRole,
          actorLogin: 'carol',
          explicitRemovals,
          overrideShrink: true,
          now: () => 2000,
        });

        assert.equal(fixture.putFileCalls.length, 0, `Viewer invoked putFile: ${fixture.putFileCalls.map((c) => c.path).join(', ')}`);
        assert.equal(fixture.deleteFileCalls.length, 0, `Viewer invoked deleteFile: ${fixture.deleteFileCalls.map((c) => c.path).join(', ')}`);
        assert.equal(res.readOnly, true);
        assert.equal(res.role, 'read');
        assert.equal(res.stats.pushedItems, 0);
        assert.equal(res.stats.pushedTombstones, 0);
        assert.deepEqual(fixture.files, filesBefore);
      },
    ),
    { numRuns: 200 },
  );
});

test('P7b (200 trials): disabled ProjectSyncCategories NEVER emit .clowder/tombstones/* or item deletions in githubRepoSyncRound', async () => {
  const categoriesWithSomeDisabledArb = syncCategoriesArb.filter(
    (cats) => disabledSyncCategories(cats).length > 0,
  );

  await fc.assert(
    fc.asyncProperty(
      p7PayloadSeedArb,
      categoriesWithSomeDisabledArb,
      async (initialSeed, reducedCategories) => {
        const fixture = new PropGitHubRepoFixture();
        const adapter = new GitHubRepoAdapter(fixture.bridge(() => 'write'));
        const target = adapter.createTeamTarget({ owner: 'alice', repo: 'team-vault', projectId: P7_PROJECT_ID });

        const initialPayload = makeP7Payload(initialSeed);

        // Peer A pushes all 8 categories
        await runGitHubRepoSyncRound({
          adapter,
          target,
          store: createMemoryGitHubSyncCacheStore(),
          localPayload: initialPayload,
          syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
          role: 'write',
          actorLogin: 'alice',
          now: () => 1000,
        });

        // Peer B first pulls with ALL categories enabled so B's agreedItems cache tracks EVERY item
        const storeB = createMemoryGitHubSyncCacheStore();
        let localB: GitHubSyncVaultPayload = { teamGroupPath: TARGET_GROUP, hosts: [] };
        await runGitHubRepoSyncRound({
          adapter,
          target,
          store: storeB,
          localPayload: localB,
          syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
          role: 'write',
          actorLogin: 'bob',
          applyPayload: (p) => {
            localB = p;
          },
          now: () => 1500,
        });

        const disabled = new Set<ProjectSyncCategoryKey>(disabledSyncCategories(reducedCategories));
        const filesBefore = fixture.snapshotFiles();
        fixture.putFileCalls = [];
        fixture.deleteFileCalls = [];

        // Peer B disables categories AND wipes local items in every disabled category (+ lists them in explicitRemovals)
        const mutatedLocalB: GitHubSyncVaultPayload = structuredClone(localB);
        const explicitRemovals: GitHubExplicitRemoval[] = [];
        if (!reducedCategories.credentials) {
          for (const k of mutatedLocalB.keys ?? []) explicitRemovals.push({ kind: 'keys', entityId: k.id });
          mutatedLocalB.keys = [];
          mutatedLocalB.identities = [];
          mutatedLocalB.proxyProfiles = [];
        }
        if (!reducedCategories.snippets) {
          for (const s of mutatedLocalB.snippets ?? []) explicitRemovals.push({ kind: 'snippets', entityId: s.id });
          mutatedLocalB.snippets = [];
          mutatedLocalB.snippetPackages = [];
        }
        if (!reducedCategories.notes) {
          for (const n of mutatedLocalB.notes ?? []) explicitRemovals.push({ kind: 'notes', entityId: n.id });
          mutatedLocalB.notes = [];
          mutatedLocalB.noteGroups = [];
        }
        if (!reducedCategories.portForwarding) {
          for (const r of mutatedLocalB.portForwardingRules ?? []) {
            explicitRemovals.push({ kind: 'portForwardingRules', entityId: r.id });
          }
          mutatedLocalB.portForwardingRules = [];
        }
        if (!reducedCategories.knownHosts) {
          for (const kh of mutatedLocalB.knownHosts ?? []) explicitRemovals.push({ kind: 'knownHosts', entityId: kh.id });
          mutatedLocalB.knownHosts = [];
        }
        if (!reducedCategories.sftpBookmarks) {
          for (const bm of mutatedLocalB.sftpBookmarks ?? []) {
            explicitRemovals.push({ kind: 'sftpBookmarks', entityId: bm.id });
          }
          mutatedLocalB.sftpBookmarks = [];
        }
        if (!reducedCategories.aiRules) {
          if (mutatedLocalB.settings?.ai) {
            mutatedLocalB.settings = {
              ...mutatedLocalB.settings,
              ai: { ...mutatedLocalB.settings.ai, commandBlocklist: [], quickMessages: [], hostPermissions: [] },
            };
          }
        }
        // Also edit a host (always-enabled category) to guarantee the round actually pushes
        if (mutatedLocalB.hosts && mutatedLocalB.hosts.length > 0) {
          mutatedLocalB.hosts[0] = { ...mutatedLocalB.hosts[0], label: 'Edited Host By B' };
        }

        const beforeDisabledLocalSnapshot = structuredClone(mutatedLocalB);
        let appliedB = mutatedLocalB;

        await runGitHubRepoSyncRound({
          adapter,
          target,
          store: storeB,
          localPayload: mutatedLocalB,
          syncCategories: reducedCategories,
          role: 'write',
          actorLogin: 'bob',
          explicitRemovals,
          overrideShrink: true,
          applyPayload: (p) => {
            appliedB = p;
          },
          now: () => 2000,
        });

        // 1. ZERO puts or tombstones emitted for ANY disabled category
        for (const call of fixture.putFileCalls) {
          const cat = categoryFromGitHubPath(call.path);
          if (cat !== null) {
            assert.equal(
              disabled.has(cat),
              false,
              `Disabled category "${cat}" emitted putFile on ${call.path}`,
            );
          }
        }

        // 2. ZERO deleteFile calls for ANY disabled category
        for (const call of fixture.deleteFileCalls) {
          const cat = categoryFromGitHubPath(call.path);
          if (cat !== null) {
            assert.equal(
              disabled.has(cat),
              false,
              `Disabled category "${cat}" emitted deleteFile on ${call.path}`,
            );
          }
        }

        // 3. Every remote blob belonging to a disabled category survived byte-for-byte untouched
        for (const [filePath, prevEntry] of filesBefore) {
          const cat = categoryFromGitHubPath(filePath);
          if (cat !== null && disabled.has(cat)) {
            assert.deepEqual(
              fixture.files.get(filePath),
              prevEntry,
              `Remote file ${filePath} for disabled category "${cat}" was altered or deleted`,
            );
          }
        }

        // 4. Local disabled-category items were NOT overwritten by remote data
        if (!reducedCategories.notes) assert.deepEqual(appliedB.notes, beforeDisabledLocalSnapshot.notes);
        if (!reducedCategories.snippets) assert.deepEqual(appliedB.snippets, beforeDisabledLocalSnapshot.snippets);
        if (!reducedCategories.portForwarding) {
          assert.deepEqual(appliedB.portForwardingRules, beforeDisabledLocalSnapshot.portForwardingRules);
        }
        if (!reducedCategories.knownHosts) assert.deepEqual(appliedB.knownHosts, beforeDisabledLocalSnapshot.knownHosts);
        if (!reducedCategories.sftpBookmarks) {
          assert.deepEqual(appliedB.sftpBookmarks, beforeDisabledLocalSnapshot.sftpBookmarks);
        }
        if (!reducedCategories.credentials) assert.deepEqual(appliedB.keys, beforeDisabledLocalSnapshot.keys);
        // Verify encodeGitHubItemId always yields valid item IDs for every synced item
        assert.equal(categoryForGitHubItemKind('notes'), 'notes');
        assert.equal(encodeGitHubItemId('notes', 'n1').startsWith('notes__'), true);
      },
    ),
    { numRuns: 200 },
  );
});

test('P7c (200 trials): concurrent disjoint item & disjoint-field edits converge identically regardless of sync order (A->B vs B->A)', async () => {
  const concurrentDisjointArb = fc.record({
    basePort: fc.integer({ min: 22, max: 20000 }),
    // Peer A edits host h-shared label & h-a port, adds h-new-a and note-a
    aSharedLabel: safeTextArb.map((s) => `A-${s}`),
    aHostPort: fc.integer({ min: 20001, max: 40000 }),
    aNewHostPort: fc.integer({ min: 22, max: 65000 }),
    aNoteTitle: safeTextArb,
    aSnippetCmd: safeTextArb,
    // Peer B edits host h-shared port & h-b username, adds h-new-b and note-b
    bSharedPort: fc.integer({ min: 40001, max: 65000 }),
    bHostUser: fc.constantFrom('bob', 'ops', 'sre', 'runner'),
    bNewHostPort: fc.integer({ min: 22, max: 65000 }),
    bNoteTitle: safeTextArb,
    bBookmarkPath: safeRemotePathArb,
  });

  await fc.assert(
    fc.asyncProperty(concurrentDisjointArb, async (spec) => {
      const baseFixture = new PropGitHubRepoFixture();
      const baseAdapter = new GitHubRepoAdapter(baseFixture.bridge(() => 'write'));
      const target = baseAdapter.createTeamTarget({ owner: 'alice', repo: 'team-vault', projectId: P7_PROJECT_ID });

      const basePayload: GitHubSyncVaultPayload = {
        teamGroupPath: TARGET_GROUP,
        customGroups: [TARGET_GROUP],
        hosts: [
          makeHost('h-shared', TARGET_GROUP, 'shared.proja.internal', spec.basePort, {
            label: 'Initial Shared',
            username: 'root',
          }),
          makeHost('h-a', TARGET_GROUP, 'a.proja.internal', 22, { label: 'Host A', username: 'root' }),
          makeHost('h-b', TARGET_GROUP, 'b.proja.internal', 22, { label: 'Host B', username: 'root' }),
        ],
        keys: [],
        identities: [],
        proxyProfiles: [],
        snippets: [{ id: 'sn-base', label: 'Base', command: 'uptime', package: TARGET_GROUP }],
        snippetPackages: [TARGET_GROUP],
        notes: [{ id: 'n-base', title: 'Base', content: 'init', group: TARGET_GROUP, createdAt: 1, updatedAt: 1 }],
        noteGroups: [TARGET_GROUP],
        portForwardingRules: [],
        knownHosts: [],
        sftpBookmarks: [],
      };

      // Seed base repo + both peers' initial synced state
      const seedStoreA = createMemoryGitHubSyncCacheStore();
      const seedStoreB = createMemoryGitHubSyncCacheStore();
      await runGitHubRepoSyncRound({
        adapter: baseAdapter,
        target,
        store: seedStoreA,
        localPayload: basePayload,
        syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
        role: 'write',
        actorLogin: 'alice',
        now: () => 1000,
      });
      let syncedBaseB: GitHubSyncVaultPayload = { teamGroupPath: TARGET_GROUP, hosts: [] };
      await runGitHubRepoSyncRound({
        adapter: baseAdapter,
        target,
        store: seedStoreB,
        localPayload: syncedBaseB,
        syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
        role: 'write',
        actorLogin: 'bob',
        applyPayload: (p) => {
          syncedBaseB = p;
        },
        now: () => 1001,
      });

      const cacheSnapA = await seedStoreA.read();
      const cacheSnapB = await seedStoreB.read();
      assert.ok(cacheSnapA && cacheSnapB);

      // Construct Peer A's offline disjoint edits (edits h-shared.label, h-a.port; adds h-new-a, n-a, sn-a)
      const makeLocalA = (): GitHubSyncVaultPayload => ({
        ...structuredClone(basePayload),
        hosts: [
          makeHost('h-shared', TARGET_GROUP, 'shared.proja.internal', spec.basePort, {
            label: spec.aSharedLabel,
            username: 'root',
          }),
          makeHost('h-a', TARGET_GROUP, 'a.proja.internal', spec.aHostPort, { label: 'Host A', username: 'root' }),
          makeHost('h-b', TARGET_GROUP, 'b.proja.internal', 22, { label: 'Host B', username: 'root' }),
          makeHost('h-new-a', TARGET_GROUP, 'newa.proja.internal', spec.aNewHostPort),
        ],
        notes: [
          ...(structuredClone(basePayload.notes) ?? []),
          { id: 'n-a', title: spec.aNoteTitle, content: 'from-a', group: TARGET_GROUP, createdAt: 2, updatedAt: 2 },
        ],
        snippets: [
          ...(structuredClone(basePayload.snippets) ?? []),
          { id: 'sn-a', label: 'A Script', command: spec.aSnippetCmd, package: TARGET_GROUP },
        ],
      });

      // Construct Peer B's offline disjoint edits (edits h-shared.port, h-b.username; adds h-new-b, n-b, bm-b)
      const makeLocalB = (): GitHubSyncVaultPayload => ({
        ...structuredClone(syncedBaseB),
        hosts: [
          makeHost('h-shared', TARGET_GROUP, 'shared.proja.internal', spec.bSharedPort, {
            label: 'Initial Shared',
            username: 'root',
          }),
          makeHost('h-a', TARGET_GROUP, 'a.proja.internal', 22, { label: 'Host A', username: 'root' }),
          makeHost('h-b', TARGET_GROUP, 'b.proja.internal', 22, { label: 'Host B', username: spec.bHostUser }),
          makeHost('h-new-b', TARGET_GROUP, 'newb.proja.internal', spec.bNewHostPort),
        ],
        notes: [
          ...(structuredClone(syncedBaseB.notes) ?? []),
          { id: 'n-b', title: spec.bNoteTitle, content: 'from-b', group: TARGET_GROUP, createdAt: 3, updatedAt: 3 },
        ],
        sftpBookmarks: [{ id: 'bm-b', path: spec.bBookmarkPath, label: 'B Dir' }],
      });

      const runOrder = async (first: 'A' | 'B') => {
        const worldFixture = baseFixture.clone();
        const worldAdapter = new GitHubRepoAdapter(worldFixture.bridge(() => 'write'));
        const storeA = createMemoryGitHubSyncCacheStore();
        const storeB = createMemoryGitHubSyncCacheStore();
        await storeA.write(structuredClone(cacheSnapA));
        await storeB.write(structuredClone(cacheSnapB));

        let localA = makeLocalA();
        let localB = makeLocalB();
        let clock = 2000;

        const syncA = async () => {
          const r = await runGitHubRepoSyncRound({
            adapter: worldAdapter,
            target,
            store: storeA,
            localPayload: localA,
            syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
            role: 'write',
            actorLogin: 'alice',
            applyPayload: (p) => {
              localA = p;
            },
            now: () => {
              clock += 10;
              return clock;
            },
          });
          assert.equal(r.conflicts.length, 0, `Unexpected conflict for A in ${first}-first order`);
          localA = r.mergedPayload;
        };

        const syncB = async () => {
          const r = await runGitHubRepoSyncRound({
            adapter: worldAdapter,
            target,
            store: storeB,
            localPayload: localB,
            syncCategories: DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
            role: 'write',
            actorLogin: 'bob',
            applyPayload: (p) => {
              localB = p;
            },
            now: () => {
              clock += 10;
              return clock;
            },
          });
          assert.equal(r.conflicts.length, 0, `Unexpected conflict for B in ${first}-first order`);
          localB = r.mergedPayload;
        };

        if (first === 'A') {
          await syncA();
          await syncB();
          await syncA();
        } else {
          await syncB();
          await syncA();
          await syncB();
        }

        const viewA = canonicalGitHubVaultView(localA);
        const viewB = canonicalGitHubVaultView(localB);
        assert.equal(viewA, viewB, `Peers A and B diverged in ${first}-first order`);
        return viewA;
      };

      const convergedAFirst = await runOrder('A');
      const convergedBFirst = await runOrder('B');
      assert.equal(
        convergedAFirst,
        convergedBFirst,
        'Concurrent disjoint edits converged differently between A->B and B->A sync orders',
      );
    }),
    { numRuns: 200 },
  );
});

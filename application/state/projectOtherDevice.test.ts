/**
 * Changes of a project that came from another device of yours (fork:
 * Clowder projects, docs/clowder/projects-design.md 3.22, 7.9, 10.2 A2e):
 * PSYNC-1 … PSYNC-6, PSYNC-SCAN.
 *
 * Every "device" runs the real project round (teamSyncRound.ts) with the
 * real slice rules, space state and marks (projects/*), the real config and
 * agreement of each project, the real apply (teamSyncApply.ts →
 * applyProtectedSyncPayload, compare-and-set of 3.23) and the real vault
 * backup service of the main process (in a temp dir). Only the project
 * managers and the clouds are fakes (one fake bucket per project). Personal
 * sync between two devices of one person is the wrapped apply
 * (`withPersonalApplyMarks`) of the other device's vault, as 10.1 says.
 * Each device has its own localStorage and its own backups.
 *
 * Projects: Freedom (`team`, group «Freedom», by its list: migration_v1 is
 * written) and «Infra» (`pinfrastructure2`, group «Infra»).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import type { Host, ProxyProfile, SSHKey } from '../../domain/models.ts';
import type { CloudProvider, SyncPayload, SyncResult } from '../../domain/sync.ts';
import type { TeamSyncApplyResult, TeamSyncLocalData } from '../../domain/teamSync.ts';
import type { SyncVaultChannel } from '../../domain/syncVault.ts';
import type { CredentialIdLists } from '../../domain/projectSpaces.ts';
import type {
  TeamSyncApplyContext,
  TeamSyncRoundEnvironment,
  TeamSyncRoundManager,
  TeamSyncRunOptions,
  TeamSyncRunResult,
  TeamSyncTrigger,
} from './teamSyncRound.ts';

// ---------------------------------------------------------------------------
// One localStorage and one backup service per device (switched per call)
// ---------------------------------------------------------------------------

let storage = new Map<string, string>();
let failWrites: ((key: string) => boolean) | null = null;
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
    setItem: (key: string, value: string) => {
      if (failWrites?.(key)) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      storage.set(key, String(value));
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => storage.clear(),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  },
});

interface BackupService {
  createBackup(input: Record<string, unknown>): Promise<{ created: boolean; backup: { id: string; reason: string; scope?: string } }>;
  listBackups(): Promise<Array<{ id: string; reason: string; scope?: string; createdAt: number }>>;
  readBackup(input: { id: string }): Promise<{ backup: { reason: string }; payload: SyncPayload }>;
}

const require = createRequire(import.meta.url);
const vaultBackupBridge = require('../../electron/bridges/vaultBackupBridge.cjs') as {
  createVaultBackupService(options: unknown): BackupService;
};
const tempDirs: string[] = [];
const newBackupService = (): BackupService => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clowder-other-device-test-'));
  tempDirs.push(rootDir);
  return vaultBackupBridge.createVaultBackupService({
    app: { getPath: () => rootDir },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(`enc:${value}`, 'utf8'),
      decryptString: (buffer: Buffer) => Buffer.from(buffer).toString('utf8').slice(4),
    },
    shell: { openPath: async () => '' },
  });
};
test.after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

let backups: BackupService = newBackupService();
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    addEventListener: () => {},
    removeEventListener: () => {},
    netcatty: {
      createVaultBackup: (input: Record<string, unknown>) => backups.createBackup(input),
      listVaultBackups: () => backups.listBackups(),
      readVaultBackup: (input: { id: string }) => backups.readBackup(input),
    },
  },
});

// The modules read localStorage and the bridge: imported after the shims.
const { healPoisonedSecretsForMerge, stripSyncPayloadEncryptedCredentials } = await import('../../domain/credentials.ts');
const { resolveSyncVault } = await import('../../domain/syncVault.ts');
const { detectSuspiciousShrink } = await import('../../domain/syncGuards.ts');
const { mergeSyncPayloads } = await import('../../domain/syncMerge.ts');
const { withSyncReliabilityMeta } = await import('../../domain/syncReliability.ts');
const teamSync = await import('../../domain/teamSync.ts');
const projectSpaces = await import('../../domain/projectSpaces.ts');
const { CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY } = await import('../../domain/clowderProjects.ts');
const storageKeys = await import('../../infrastructure/config/storageKeys.ts');
const teamSyncConfig = await import('../../infrastructure/services/teamSyncConfig.ts');
const localVaultBackups = await import('../localVaultBackups.ts');
const { applyTeamSyncResult } = await import('./teamSyncApply.ts');
const { applySyncPayload } = await import('../syncPayload.ts');
const { runTeamSyncWith, runTeamKeyRotationPushWith, TeamSyncSkippedError } = await import('./teamSyncRound.ts');
const { withTeamSyncRestoreGuard } = await import('./teamSyncRestore.ts');
const { withProjectApplyContext } = await import('./projects/projectSyncEnvironment.ts');
const { projectTeamSyncStateFor, voidAllProjectAgreementsForRestore } = await import('./projects/projectTeamSyncState.ts');
const spaceState = await import('./projects/projectSpaceState.ts');
const { teamSliceRulesForChannel } = await import('./projects/teamSliceRules.ts');
const otherDevice = await import('./projects/projectOtherDevice.ts');
const marksModule = await import('./projects/projectOtherDeviceMarks.ts');
const { describeOtherDeviceChanges } = await import('../../components/projects/OtherDeviceChanges.tsx');
const { ruTeamSyncMessages } = await import('../i18n/locales/ru/teamSync.ts');
/** The block's texts as the user reads them (ru). */
const ruT = (key: string, values: Record<string, string | number> = {}): string =>
  ((ruTeamSyncMessages as Record<string, string>)[key] ?? key)
    .replace(/\{(\w+)\}/g, (_match, name: string) => String(values[name] ?? `{${name}}`));

const FREEDOM = 'Freedom';
const INFRA = 'Infra';
const TEAM = 'team' as const;
const P2 = 'pinfrastructure2' as const;
type ProjectId = typeof TEAM | typeof P2;

const REGISTRY = {
  v: 1,
  projects: [
    { id: TEAM, uid: TEAM, type: 'bucket', name: FREEDOM, fileName: 'netcatty-team-vault.json', createdAt: 1 },
    { id: P2, uid: P2, type: 'bucket', name: INFRA, fileName: `clowder-project-${P2}.json`, createdAt: 2 },
  ],
};
const CHANNELS: Record<ProjectId, SyncVaultChannel> = {
  [TEAM]: resolveSyncVault(TEAM, null),
  [P2]: resolveSyncVault(P2, REGISTRY as never),
};
const GROUPS: Record<ProjectId, string> = { [TEAM]: FREEDOM, [P2]: INFRA };
const marksKey = (id: ProjectId) => `clowder_project_local_v1:${id}::from_other_device_v1`;
const listKey = (id: ProjectId) => `clowder_project_local_v1:${id}::space_members_v1`;

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const host = (id: string, group: string | undefined, extra: Partial<Host> = {}): Host => ({
  id,
  label: id,
  hostname: `${id}.example`,
  username: 'root',
  tags: [],
  os: 'linux',
  ...(group !== undefined ? { group } : {}),
  ...extra,
} as Host);

const key = (id: string, extra: Partial<SSHKey> = {}): SSHKey => ({
  id,
  label: id,
  type: 'ED25519',
  privateKey: `PRIVATE-${id}`,
  source: 'imported',
  category: 'key',
  created: 1,
  ...extra,
} as SSHKey);

const proxy = (id: string, label: string): ProxyProfile => ({
  id,
  label,
  config: { type: 'socks5', host: 'proxy.example', port: 1080 },
  createdAt: 1,
} as ProxyProfile);

const vault = (overrides: Partial<TeamSyncLocalData> = {}): TeamSyncLocalData => ({
  hosts: [],
  keys: [],
  identities: [],
  proxyProfiles: [],
  snippets: [],
  customGroups: [FREEDOM, INFRA, 'Private'],
  snippetPackages: [],
  groupConfigs: [],
  ...overrides,
});

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const ids = (items: ReadonlyArray<{ id: string }> | undefined) => (items ?? []).map((item) => item.id).sort();
const hostById = (data: { hosts: Host[] } | null | undefined, id: string) => data?.hosts.find((item) => item.id === id);
const withHost = (data: TeamSyncLocalData, id: string, change: Partial<Host>): TeamSyncLocalData => ({
  ...data,
  hosts: data.hosts.map((item) => (item.id === id ? { ...item, ...change } : item)),
});

// ---------------------------------------------------------------------------
// Clouds and devices
// ---------------------------------------------------------------------------

interface Cloud {
  version: number;
  payload: SyncPayload | null;
  uploads: number;
}

const newCloud = (): Cloud => ({ version: 0, payload: null, uploads: 0 });

/** One device: its vault, its own localStorage and backups, a fake manager per project. */
class Device {
  readonly storage = new Map<string, string>();
  readonly backups = newBackupService();
  readonly anchors = new Map<ProjectId, number>();
  readonly bases = new Map<ProjectId, SyncPayload | null>();
  imports = 0;
  /** Runs inside the protective backup: between computing a result and its import (3.23). */
  interfere: (() => void) | null = null;

  constructor(
    readonly name: string,
    readonly clouds: Partial<Record<ProjectId, Cloud>>,
    public vault: TeamSyncLocalData,
    lists: Partial<Record<ProjectId, Partial<CredentialIdLists>>> = {},
  ) {
    this.storage.set(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, JSON.stringify(REGISTRY));
    for (const id of Object.keys(clouds) as ProjectId[]) {
      const config = JSON.stringify({ groupPath: GROUPS[id], joinDisabled: false });
      this.storage.set(CHANNELS[id].teamSyncConfigStorageKey as string, config);
      const members = lists[id] ?? {};
      this.storage.set(listKey(id), JSON.stringify({
        v: 1, keys: members.keys ?? [], identities: members.identities ?? [], proxyProfiles: members.proxyProfiles ?? [],
      }));
      // Freedom by its list (after its migration, A2c).
      if (id === TEAM) this.storage.set('clowder_project_local_v1:team::migration_v1', JSON.stringify({ v: 1, at: 1, copies: 0, skipped: 0 }));
    }
    if (!clouds[TEAM]) {
      // Not in Freedom: «Не выбрана».
      this.storage.set(storageKeys.STORAGE_KEY_TEAM_SYNC_CONFIG, JSON.stringify({ groupPath: null, joinDisabled: true }));
    }
  }

  /** This device's localStorage and backups are the ones the modules see now. */
  activate(): this {
    storage = this.storage;
    backups = this.backups;
    return this;
  }

  manager(id: ProjectId): TeamSyncRoundManager {
    const device = this;
    const cloud = this.clouds[id] as Cloud;
    const channel = CHANNELS[id];
    const groupOf = () => projectTeamSyncStateFor(channel).readConfig().groupPath;
    /** Like CloudSyncManager: the base by the project view once the list is in force (A2b). */
    const viewBase = (base: SyncPayload | null): SyncPayload | null => {
      const groupPath = teamSync.readTeamGroupPathFromPayload(base);
      if (!base || !groupPath) return base;
      const space = spaceState.readProjectSpaceSnapshot(channel);
      return space
        ? projectSpaces.projectFileView(base, spaceState.projectScopeFor(space, groupPath))
        : teamSync.projectTeamPayload(base, groupPath);
    };
    return {
      getState: () => ({
        providers: { s3: { status: 'connected', config: { bucket: id } } },
        syncState: 'IDLE',
        securityState: 'UNLOCKED',
      }),
      loadSyncBase: async () => viewBase(clone(device.bases.get(id) ?? null)),
      inspectProviderRemote: async () => {
        if (!cloud.payload) return { remoteChanged: false, remoteFile: null, payload: null };
        return {
          remoteChanged: cloud.version !== (device.anchors.get(id) ?? 0),
          remoteFile: { meta: { version: cloud.version, updatedAt: cloud.version } } as never,
          payload: clone(cloud.payload),
        };
      },
      commitRemoteInspection: async (_provider, remoteFile, payload) => {
        device.bases.set(id, clone(payload));
        device.anchors.set(id, (remoteFile as unknown as { meta: { version: number } }).meta.version);
      },
      syncAllProviders: async (payload, opts) => {
        const results = new Map<CloudProvider, SyncResult>();
        const groupPath = groupOf();
        if (!groupPath) throw new Error('Team group is not configured');
        const base = device.bases.get(id) ?? null;
        let out: SyncPayload = clone(payload);
        let merged = false;
        let mergedWith: SyncPayload | null = null;
        if (cloud.payload && cloud.version !== (device.anchors.get(id) ?? 0) && opts?.conflictActionOverride !== 'upload-local') {
          const remoteRaw = clone(cloud.payload);
          teamSync.assertTeamPayloadMatchesGroup(remoteRaw, groupPath);
          const sides = teamSync.prepareTeamMergeSides(
            base,
            healPoisonedSecretsForMerge(out, remoteRaw, base),
            healPoisonedSecretsForMerge(remoteRaw, out, base),
          );
          out = stripSyncPayloadEncryptedCredentials(mergeSyncPayloads(base, sides.local, sides.remote).payload);
          merged = true;
          mergedWith = remoteRaw;
        }
        const finding = detectSuspiciousShrink(out, base, base ? null : cloud.payload);
        if (finding.suspicious && !opts?.overrideShrink) {
          results.set('s3', { success: false, provider: 's3', action: 'none', shrinkBlocked: true, finding });
          return results;
        }
        // CloudSyncManager.decorateOutgoingPayload: by references, or the project's last line (A2b).
        const space = spaceState.readProjectSpaceSnapshot(channel);
        out = space
          ? projectSpaces.projectOutgoingPayload(out, spaceState.projectScopeFor(space, groupPath), [
              space.project.members,
              projectSpaces.credentialIdsOf(base),
              projectSpaces.credentialIdsOf(mergedWith),
            ])
          : teamSync.projectTeamPayload(out, groupPath);
        const mergedOut = clone(out);
        out = withSyncReliabilityMeta(out, base, { deviceId: device.name, now: Date.now() });
        cloud.version += 1;
        cloud.payload = clone(out);
        cloud.uploads += 1;
        device.anchors.set(id, cloud.version);
        device.bases.set(id, clone(out));
        results.set('s3', {
          success: true,
          provider: 's3',
          action: merged ? 'merge' : 'upload',
          ...(merged ? { mergedPayload: mergedOut } : {}),
        });
        return results;
      },
    };
  }

  /** The environment of `createProjectSyncEnvironment(id)`, with the fake manager. */
  env(id: ProjectId, overrides: Partial<TeamSyncRoundEnvironment> = {}): TeamSyncRoundEnvironment {
    const channel = CHANNELS[id];
    const state = projectTeamSyncStateFor(channel);
    return {
      manager: this.manager(id),
      isRestoreInProgress: () => false,
      hasInterruptedApply: () => Boolean(localVaultBackups.readInterruptedVaultApply()),
      ensureUnlocked: async () => true,
      readConfig: () => state.readConfig(),
      adoptGroupPath: (groupPath) => state.setGroupPath(groupPath).groupPath,
      hasPersistedHosts: () => this.vault.hosts.length > 0,
      readAgreement: () => state.readAgreement(),
      writeAgreement: (next) => state.writeAgreement(next),
      readRestoreEpoch: teamSyncConfig.readTeamSyncRestoreEpoch,
      sliceRules: () => teamSliceRulesForChannel(channel),
      otherDeviceMarks: () => otherDevice.createProjectMarksAccess(id),
      ...overrides,
    };
  }

  /** The window's full payload (the protective backup's content). */
  payload(): SyncPayload {
    return { ...clone(this.vault), syncedAt: Date.now() } as SyncPayload;
  }

  /** The apply of AppSideEffects: applyTeamSyncResult with the round's context, the real protective backup. */
  readonly applyResult = (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => applyTeamSyncResult(result, {
    buildPreApplyPayload: () => {
      const before = this.payload();
      const interfere = this.interfere;
      this.interfere = null;
      interfere?.();
      return before;
    },
    importVaultData: (json) => {
      this.imports += 1;
      this.vault = JSON.parse(json) as TeamSyncApplyResult;
    },
    currentHosts: this.vault.hosts,
    translateProtectiveBackupFailure: (message) => message,
    context,
  });

  /** One round of a project as `runProjectSync(id)` runs it. */
  round(id: ProjectId, trigger: TeamSyncTrigger = 'auto', extra: Partial<TeamSyncRunOptions> = {}): Promise<TeamSyncRunResult> {
    this.activate();
    return runTeamSyncWith(withProjectApplyContext({
      trigger,
      getLocalData: () => this.vault,
      applyResult: this.applyResult,
      ...extra,
    }, CHANNELS[id]), this.env(id));
  }

  /**
   * Personal sync brought `incoming` (another device's vault of the same
   * person): the wrapped apply of AppSideEffects / SettingsSyncTab — the
   * marks, then the vault import of `applySyncPayload`.
   */
  async personalApply(incoming: TeamSyncLocalData): Promise<void> {
    this.activate();
    const payload = { ...clone(incoming), syncedAt: Date.now() } as SyncPayload;
    await otherDevice.withPersonalApplyMarks({ payload, readVault: () => this.vault }, async () => {
      this.vault = marksModule.vaultAfterPersonalApply(this.vault, stripSyncPayloadEncryptedCredentials(payload));
    });
  }

  marks(id: ProjectId): Array<{ kind: string; id: string; what: string }> {
    const raw = this.storage.get(marksKey(id));
    if (!raw) return [];
    return (JSON.parse(raw) as { marks: Array<{ kind: string; id: string; what: string }> }).marks
      .map(({ kind, id: itemId, what }) => ({ kind, id: itemId, what }));
  }

  summary() {
    this.activate();
    return otherDevice.readOtherDeviceSummary();
  }
}

const fileHost = (cloud: Cloud, id: string) => hostById(cloud.payload as { hosts: Host[] } | null, id);
const fileIds = (cloud: Cloud) => ids(cloud.payload?.hosts);
const reportOf = (result: TeamSyncRunResult) =>
  (result.otherDevice ?? []).map((item) => `${item.what}:${item.kind}:${item.id}`).sort();

/** The answer as TeamSyncSettings sends it: for the marks the block 7.9 shows now (fix concurrency-1). */
const answerOf = (device: Device, groupPath: string, action: 'send' | 'take' | 'moveOut') => {
  const projectId = groupPath === INFRA ? P2 : TEAM;
  const card = device.summary().find((entry) => entry.projectId === projectId);
  assert.ok(card, `the block 7.9 shows ${projectId}`);
  return { teamOtherDevice: { groupPath, action, marks: otherDevice.shownOtherDeviceMarks(card) } };
};

/** «Infra» shared by the owner's device D1 and Ivan: i1 on key k-infra, i2, i3 on the proxy «office». */
async function infraPair() {
  const cloud = newCloud();
  const d1 = new Device('d1', { [P2]: cloud }, vault({
    hosts: [
      host('i1', INFRA, { identityFileId: 'k-infra' }),
      host('i2', INFRA),
      host('i3', INFRA, { proxyProfileId: 'office' }),
      host('home', 'Private'),
    ],
    keys: [key('k-infra'), key('k-home')],
    proxyProfiles: [proxy('office', 'office')],
  }), { [P2]: { keys: ['k-infra'], proxyProfiles: ['office'] } });
  const ivan = new Device('ivan', { [P2]: cloud }, vault({ hosts: [host('ivan-home', 'Private')] }));
  assert.equal((await d1.round(P2)).status, 'pushed');
  assert.equal((await ivan.round(P2)).status, 'pulled');
  assert.equal((await ivan.round(P2)).status, 'unchanged');
  assert.equal((await d1.round(P2)).status, 'unchanged');
  return { cloud, d1, ivan };
}

// ---------------------------------------------------------------------------
// PSYNC-1
// ---------------------------------------------------------------------------

test('PSYNC-1 a personal apply removed every project host on a member device → nothing is removed from the file, the hosts come back', async () => {
  const { cloud, d1, ivan } = await infraPair();
  const before = JSON.stringify(cloud.payload);
  const uploads = cloud.uploads;
  // Another device of the owner (not in «Infra»: there the group looked
  // personal) deleted the group with its hosts; personal sync brings that here.
  const elsewhere = clone(d1.vault);
  elsewhere.hosts = elsewhere.hosts.filter((item) => item.group !== INFRA);
  elsewhere.customGroups = elsewhere.customGroups.filter((path) => path !== INFRA);
  await d1.personalApply(elsewhere);
  assert.deepEqual(ids(d1.vault.hosts), ['home'], 'the apply removed them here');
  assert.deepEqual(d1.marks(P2).map((mark) => `${mark.what}:${mark.kind}:${mark.id}`).sort(), [
    'removed:customGroups:Infra', 'removed:hosts:i1', 'removed:hosts:i2', 'removed:hosts:i3',
  ]);

  const result = await d1.round(P2);
  assert.equal(result.status, 'pulled', 'taken back from the project file');
  assert.deepEqual(reportOf(result), ['removed:customGroups:Infra', 'removed:hosts:i1', 'removed:hosts:i2', 'removed:hosts:i3']);
  assert.ok(d1.vault.customGroups.includes(INFRA), 'the group came back too');
  assert.deepEqual(ids(d1.vault.hosts), ['home', 'i1', 'i2', 'i3'], 'the hosts came back');
  assert.equal(hostById(d1.vault, 'i1')?.identityFileId, 'k-infra');
  assert.equal(JSON.stringify(cloud.payload), before, 'nothing removed from the file');
  assert.equal(cloud.uploads, uploads, 'nothing uploaded');
  assert.deepEqual(d1.marks(P2), [], 'the marks went once the hosts were back');
  // The colleague lost nothing.
  assert.equal((await ivan.round(P2)).status, 'unchanged');
  assert.deepEqual(ids(ivan.vault.hosts), ['i1', 'i2', 'i3', 'ivan-home']);
  // And the next rounds stay in sync.
  assert.equal((await d1.round(P2)).status, 'unchanged');
  assert.equal(cloud.uploads, uploads);
});

test('A2e (control for PSYNC-1): the same removal applied without the hook is a deletion for the whole project', async () => {
  const { cloud, d1 } = await infraPair();
  d1.activate();
  d1.vault = { ...d1.vault, hosts: d1.vault.hosts.filter((item) => item.id !== 'i2') };
  assert.equal((await d1.round(P2)).status, 'pushed');
  assert.deepEqual(fileIds(cloud), ['i1', 'i3'], 'without the marks the absence goes out as a deletion (P2)');
});

// ---------------------------------------------------------------------------
// PSYNC-2
// ---------------------------------------------------------------------------

test('PSYNC-2 a personal apply changed 2 hosts and removed a proxy → the upload carries the file versions, the proxy comes back, the question names 2 hosts and 1 proxy; «Взять версию проекта» → the file versions here', async () => {
  const { cloud, d1, ivan } = await infraPair();
  const arrived = clone(d1.vault);
  arrived.hosts = arrived.hosts.map((item) => (item.id === 'i1' ? { ...item, port: 2201 } : item.id === 'i2' ? { ...item, port: 2202 } : item));
  arrived.proxyProfiles = [];
  await d1.personalApply(arrived);
  assert.deepEqual(d1.marks(P2).map((mark) => `${mark.what}:${mark.kind}:${mark.id}`).sort(), [
    'changed:hosts:i1', 'changed:hosts:i2', 'removed:proxyProfiles:office',
  ]);

  // An edit of this device's own goes out as usual; the project does not stop.
  d1.vault = { ...d1.vault, hosts: [...d1.vault.hosts, host('i4', INFRA)] };
  const result = await d1.round(P2);
  assert.ok(result.status === 'pushed' || (result.status === 'pulled' && result.pushedAfterPull), JSON.stringify(result));
  assert.deepEqual(reportOf(result), ['changed:hosts:i1', 'changed:hosts:i2', 'removed:proxyProfiles:office'],
    'the question names 2 hosts and 1 proxy');
  // The upload: the file's versions of the held hosts, the proxy kept, the own new host.
  assert.equal(fileHost(cloud, 'i1')?.port, undefined, 'i1 as the file had it');
  assert.equal(fileHost(cloud, 'i2')?.port, undefined, 'i2 as the file had it');
  assert.ok(fileHost(cloud, 'i4'), 'the own edit went out');
  assert.deepEqual(ids(cloud.payload?.proxyProfiles), ['office'], 'the proxy stays in the file');
  // Here: what arrived stays, the proxy is back.
  assert.equal(hostById(d1.vault, 'i1')?.port, 2201);
  assert.equal(hostById(d1.vault, 'i2')?.port, 2202);
  assert.deepEqual(ids(d1.vault.proxyProfiles), ['office'], 'the proxy came back from the file');
  // The block 7.9 the user sees: the 2 hosts that wait for the answer and
  // the proxy the round already took back (A2e fix: kept next to the question).
  const shown = () => {
    const summary = d1.summary();
    assert.equal(summary.length, 1);
    return {
      project: summary[0].projectId,
      changed: summary[0].changed.map((item) => item.id),
      added: summary[0].added,
      removed: summary[0].removed.map((item) => `${item.kind}:${item.label}`),
      needsAnswer: summary[0].needsAnswer,
      text: describeOtherDeviceChanges(ruT, summary[0]),
    };
  };
  const expected = {
    project: P2,
    changed: ['i1', 'i2'],
    added: [],
    removed: ['proxyProfiles:office'],
    needsAnswer: true,
    text: 'С другого вашего устройства пришли изменения «Infra»: изменены хосты: i1, i2; удалены прокси: office.',
  };
  assert.deepEqual(shown(), expected, 'the question names 2 hosts and 1 proxy');
  assert.deepEqual(d1.marks(P2).map((mark) => `${mark.what}:${mark.id}`).sort(), ['changed:i1', 'changed:i2'],
    'the removed mark itself went: the proxy is back');
  // Held on the next rounds too, until the answer.
  assert.equal((await d1.round(P2)).status, 'unchanged');
  assert.equal(fileHost(cloud, 'i1')?.port, undefined);
  assert.deepEqual(shown(), expected, 'the block stays as it was until the answer');
  // The colleague never sees the arrived versions.
  assert.equal((await ivan.round(P2)).status, 'pulled');
  assert.equal(hostById(ivan.vault, 'i1')?.port, undefined);

  // «Взять версию проекта».
  const uploads = cloud.uploads;
  const taken = await d1.round(P2, 'manual', answerOf(d1, INFRA, 'take'));
  assert.notEqual(taken.status, 'skipped');
  assert.equal(hostById(d1.vault, 'i1')?.port, undefined, 'the file version here');
  assert.equal(hostById(d1.vault, 'i2')?.port, undefined);
  assert.deepEqual(d1.marks(P2), [], 'answered');
  assert.deepEqual(d1.summary(), []);
  assert.equal(cloud.uploads, uploads, 'nothing to upload');
  assert.equal((await d1.round(P2)).status, 'unchanged');
});

// ---------------------------------------------------------------------------
// PSYNC-3
// ---------------------------------------------------------------------------

test('PSYNC-3 a host moved by a personal apply from group B to group A → the file of B keeps it; A\'s upload lacks it until «Отправить в проект»', async () => {
  const freedomCloud = newCloud();
  const infraCloud = newCloud();
  // D1 is in both projects; Ivan only in Freedom (B).
  const d1 = new Device('d1', { [TEAM]: freedomCloud, [P2]: infraCloud }, vault({
    hosts: [host('f1', FREEDOM), host('f2', FREEDOM), host('i1', INFRA)],
  }));
  const ivan = new Device('ivan', { [TEAM]: freedomCloud }, vault({ hosts: [host('ivan-home', 'Private')] }));
  assert.equal((await d1.round(TEAM)).status, 'pushed');
  assert.equal((await d1.round(P2)).status, 'pushed');
  assert.equal((await ivan.round(TEAM)).status, 'pulled');
  assert.equal((await d1.round(TEAM)).status, 'unchanged');

  // On another device of the owner f2 went from Freedom into Infra.
  await d1.personalApply(withHost(clone(d1.vault), 'f2', { group: INFRA }));
  assert.deepEqual(d1.marks(TEAM), [{ kind: 'hosts', id: 'f2', what: 'removed' }]);
  assert.deepEqual(d1.marks(P2), [{ kind: 'hosts', id: 'f2', what: 'added' }]);

  // B (Freedom): the file keeps f2; here it stays in Infra (private for Freedom, P4c).
  const freedomUploads = freedomCloud.uploads;
  const b = await d1.round(TEAM);
  assert.notEqual(b.status, 'skipped', JSON.stringify(b));
  assert.deepEqual(fileIds(freedomCloud), ['f1', 'f2'], 'the file of B keeps it');
  assert.equal(freedomCloud.uploads, freedomUploads, 'nothing removed, nothing uploaded');
  assert.equal(hostById(d1.vault, 'f2')?.group, INFRA, 'here it stays where it came');
  assert.equal((await ivan.round(TEAM)).status, 'unchanged');
  assert.ok(hostById(ivan.vault, 'f2'), 'the colleague of B keeps it');

  // A (Infra): an own edit goes out, f2 does not.
  d1.vault = withHost(d1.vault, 'i1', { port: 2200 });
  const a = await d1.round(P2);
  assert.equal(a.status, 'pushed');
  assert.deepEqual(reportOf(a), ['added:hosts:f2']);
  assert.deepEqual(fileIds(infraCloud), ['i1'], 'A\'s upload lacks it');
  assert.equal(hostById(infraCloud.payload as { hosts: Host[] }, 'i1')?.port, 2200);
  assert.equal((await d1.round(P2)).status, 'unchanged', 'still held');

  // «Отправить в проект».
  const sent = await d1.round(P2, 'manual', answerOf(d1, INFRA, 'send'));
  assert.equal(sent.status, 'pushed');
  assert.deepEqual(fileIds(infraCloud), ['f2', 'i1']);
  assert.deepEqual(d1.marks(P2), []);
  // Freedom still keeps its copy in its file (private here).
  assert.equal((await d1.round(TEAM)).status, 'unchanged');
  assert.deepEqual(fileIds(freedomCloud), ['f1', 'f2']);
});

// ---------------------------------------------------------------------------
// PSYNC-4
// ---------------------------------------------------------------------------

test('PSYNC-4 a changed item equal to the file → the mark goes, no question', async () => {
  const { cloud, d1, ivan } = await infraPair();
  // Ivan (or another device of the owner in the project) already sent the change.
  ivan.vault = withHost(ivan.vault, 'i1', { port: 2222 });
  assert.equal((await ivan.round(P2)).status, 'pushed');
  // Personal sync brings the same version to D1 before its own round.
  await d1.personalApply(withHost(clone(d1.vault), 'i1', { port: 2222 }));
  assert.deepEqual(d1.marks(P2), [{ kind: 'hosts', id: 'i1', what: 'changed' }]);
  const uploads = cloud.uploads;
  const result = await d1.round(P2);
  assert.notEqual(result.status, 'skipped');
  assert.equal(result.otherDevice, undefined, 'no question');
  assert.deepEqual(d1.marks(P2), [], 'the mark went by itself');
  assert.deepEqual(d1.summary(), []);
  assert.equal(hostById(d1.vault, 'i1')?.port, 2222);
  assert.equal(cloud.uploads, uploads, 'nothing to send');
});

// ---------------------------------------------------------------------------
// PSYNC-5
// ---------------------------------------------------------------------------

test('PSYNC-5 an own edit after the mark → the mark goes, the item goes out as this device\'s', async () => {
  const { cloud, d1, ivan } = await infraPair();
  await d1.personalApply(withHost(clone(d1.vault), 'i1', { port: 2201 }));
  assert.deepEqual(d1.marks(P2), [{ kind: 'hosts', id: 'i1', what: 'changed' }]);
  // The user edits the host afterwards: now it is this device's edit.
  d1.vault = withHost(d1.vault, 'i1', { label: 'db-mine' });
  const result = await d1.round(P2);
  assert.equal(result.status, 'pushed');
  assert.equal(result.otherDevice, undefined);
  assert.deepEqual(d1.marks(P2), []);
  assert.deepEqual({ port: fileHost(cloud, 'i1')?.port, label: fileHost(cloud, 'i1')?.label }, { port: 2201, label: 'db-mine' });
  assert.equal((await ivan.round(P2)).status, 'pulled');
  assert.equal(hostById(ivan.vault, 'i1')?.label, 'db-mine');
});

// ---------------------------------------------------------------------------
// PSYNC-6
// ---------------------------------------------------------------------------

test('PSYNC-6 a restore takes the marks away (and a personal apply inside a restore writes none)', async () => {
  const freedomCloud = newCloud();
  const infraCloud = newCloud();
  const d1 = new Device('d1', { [TEAM]: freedomCloud, [P2]: infraCloud }, vault({
    hosts: [host('f1', FREEDOM), host('i1', INFRA)],
  }));
  assert.equal((await d1.round(TEAM)).status, 'pushed');
  assert.equal((await d1.round(P2)).status, 'pushed');
  const restorePoint = clone(d1.vault);
  await d1.personalApply({ ...withHost(clone(d1.vault), 'i1', { port: 1 }), hosts: [host('i1', INFRA, { port: 1 })] });
  assert.equal(d1.marks(TEAM).length, 1);
  assert.equal(d1.marks(P2).length, 1);

  // A restore (a local backup, a revision, «Использовать облачную версию»): the guard, then the apply.
  d1.activate();
  await withTeamSyncRestoreGuard(
    () => otherDevice.withPersonalApplyMarks(
      { payload: { ...clone(restorePoint), hosts: [host('i1', INFRA, { port: 9 })], syncedAt: 1 } as SyncPayload, readVault: () => d1.vault },
      async () => {
        d1.vault = { ...clone(restorePoint), hosts: [host('i1', INFRA, { port: 9 })] };
      },
    ),
    { lockManager: null },
  );
  assert.deepEqual(d1.marks(TEAM), [], 'the marks of Freedom went');
  assert.deepEqual(d1.marks(P2), [], 'and of every other project; the restored vault wrote none');
  assert.equal(d1.storage.has(marksKey(TEAM)) || d1.storage.has(marksKey(P2)), false);
  assert.deepEqual(d1.summary(), []);
  // The agreement of every project is void: the next rounds are unions.
  assert.equal(teamSyncConfig.readTeamSyncAgreement().agreed, false);

  // The restore function on its own does the same (6.4 and the other restore paths).
  await d1.personalApply(withHost(clone(d1.vault), 'i1', { port: 10 }));
  assert.equal(d1.marks(P2).length, 1);
  d1.activate();
  voidAllProjectAgreementsForRestore();
  assert.deepEqual(d1.marks(P2), []);
});

// ---------------------------------------------------------------------------
// PSYNC-SCAN
// ---------------------------------------------------------------------------

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'); // a path with Cyrillic or spaces stays a path
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'dist-electron', 'release', 'out', 'build', 'coverage']);

function listSources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) listSources(path.join(dir, entry.name), out);
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name) && !/\.test\.[a-z]+$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

/**
 * The index of the quote that closes the string opened at `open`, or -1 when
 * it is no string: a '…' or "…" string ends on its own line (an apostrophe of
 * JSX text is no string), a `…` template may span lines.
 */
function stringEnd(text: string, open: number): number {
  const quote = text[open];
  for (let index = open + 1; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\') {
      index += 1;
    } else if (char === quote) {
      return index;
    } else if (char === '\n' && quote !== '`') {
      return -1;
    }
  }
  return -1;
}

/** The index of the parenthesis that closes the one at `open` (strings skipped; comments are blanked before), or -1. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"' || char === "'" || char === '`') {
      const end = stringEnd(text, index);
      if (end > 0) index = end;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * Code without comments, the same length and offsets. Strings are skipped
 * first and kept as they are: a `//` inside 'https://…' is no comment.
 */
function withoutComments(text: string): string {
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '/' && (text[index + 1] === '/' || text[index + 1] === '*')) {
      const line = text[index + 1] === '/';
      const found = line ? text.indexOf('\n', index) : text.indexOf('*/', index + 2);
      const stop = found < 0 ? text.length : (line ? found : found + 2);
      out += text.slice(index, stop).replace(/[^\n]/g, ' ');
      index = stop - 1;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const end = stringEnd(text, index);
      if (end > 0) {
        out += text.slice(index, end + 1);
        index = end;
        continue;
      }
    }
    out += char;
  }
  return out;
}

test('PSYNC-SCAN every call of applySyncPayload( outside tests sits inside withPersonalApplyMarks', () => {
  // The scanner itself: a `//` inside a string is no comment, a comment's
  // quote or parenthesis opens nothing, an apostrophe of JSX text is no string.
  const sample = [
    "withPersonalApplyMarks(load('https://example/x)'), () => {",
    "  // don't (",
    '  return <p>Don\'t</p> && applySyncPayload(payload);',
    '}); applySyncPayload(other);',
    "const after = 'quoted';",
  ].join('\n');
  const stripped = withoutComments(sample);
  assert.equal(stripped.length, sample.length);
  assert.ok(stripped.includes("'https://example/x)'"), 'the string is kept');
  assert.ok(!stripped.includes("don't"), 'the comment is blanked');
  const open = stripped.indexOf('(');
  const close = closingParen(stripped, open);
  assert.ok(close > stripped.indexOf('applySyncPayload(payload)') && close < stripped.indexOf('applySyncPayload(other)'), 'the wrapper closes where it does');

  const calls: string[] = [];
  const outside: string[] = [];
  for (const file of listSources(ROOT)) {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.includes('applySyncPayload(') && !raw.includes('prepareSyncPayloadApply(')) continue;
    const rel = path.relative(ROOT, file);
    if (rel === 'application/syncPayload.ts') continue;
    const text = withoutComments(raw);
    const wrappers: Array<[number, number]> = [];
    for (const match of text.matchAll(/withPersonalApplyMarks\s*\(/g)) {
      const open = (match.index ?? 0) + match[0].length - 1;
      wrappers.push([open, closingParen(text, open)]);
    }
    for (const match of text.matchAll(/\b(?:applySyncPayload|prepareSyncPayloadApply)\(/g)) {
      const at = match.index ?? 0;
      if (/function\s+$/.test(text.slice(Math.max(0, at - 20), at))) continue;
      const where = `${rel}:${text.slice(0, at).split('\n').length}`;
      calls.push(where);
      const insideWrapper = wrappers.some(([open, close]) => open < at && close > at);
      // In v1.2.4, onPrepareMigrationPayload prepares credentials before returning a
      // thunk whose execution is wrapped in withPersonalApplyMarks(..., applyPreparedPayload).
      const returnsWrappedApply = match[0] === 'prepareSyncPayloadApply('
        && /return \(\) => withPersonalApplyMarks\(\{ payload, readVault: readPersonalApplyVault \}, applyPreparedPayload\);/.test(
          text.slice(at, at + 450),
        );
      if (!insideWrapper && !returnsWrappedApply) outside.push(where);
    }
  }
  assert.deepEqual(outside, [], 'every personal apply is wrapped (3.22 п. 6)');
  // The places of 3.22 п. 6: two in AppSideEffects.tsx, two in SettingsSyncTab.tsx (migration prepare + applyPersonalPayload).
  assert.deepEqual(
    [...new Set(calls.map((where) => where.replace(/:\d+$/, '')))].sort(),
    ['application/app/AppSideEffects.tsx', 'components/settings/tabs/SettingsSyncTab.tsx'],
  );
  assert.equal(calls.filter((where) => where.startsWith('application/app/AppSideEffects.tsx')).length, 2);
  assert.equal(calls.filter((where) => where.startsWith('components/settings/tabs/SettingsSyncTab.tsx')).length, 2);
  // The three personal apply handlers of SettingsSyncTab all run through withPersonalApplyMarks.
  const tab = fs.readFileSync(path.join(ROOT, 'components/settings/tabs/SettingsSyncTab.tsx'), 'utf8');
  {
    const body = tab.slice(tab.indexOf('const onPrepareMigrationPayload = useCallback('));
    assert.match(body.slice(0, body.indexOf('],')), /withPersonalApplyMarks\(\{ payload, readVault: readPersonalApplyVault \}, applyPreparedPayload\)/, 'onPrepareMigrationPayload wraps its returned apply');
  }
  for (const handler of ['onApplyPayload', 'onApplyConvergentPayload']) {
    const body = tab.slice(tab.indexOf(`const ${handler} = useCallback(`));
    assert.match(body.slice(0, body.indexOf('],')), /applyPersonalPayload\(payload/, `${handler} uses the wrapped apply`);
  }
});

// ---------------------------------------------------------------------------
// More of 3.22
// ---------------------------------------------------------------------------

test('A2e (3.22 п. 3): «Вынести новое в «Личные»» moves the new hosts to <группа>_mine; nothing leaves', async () => {
  const { cloud, d1 } = await infraPair();
  const arrived = clone(d1.vault);
  arrived.hosts = [...arrived.hosts, host('test-3', `${INFRA}/lab`)];
  await d1.personalApply(arrived);
  assert.deepEqual(d1.marks(P2), [{ kind: 'hosts', id: 'test-3', what: 'added' }]);
  const uploads = cloud.uploads;
  assert.equal((await d1.round(P2)).status, 'unchanged', 'held: nothing to send');
  const moved = await d1.round(P2, 'manual', answerOf(d1, INFRA, 'moveOut'));
  assert.notEqual(moved.status, 'skipped');
  assert.equal(hostById(d1.vault, 'test-3')?.group, `${INFRA}_mine/lab`);
  assert.ok(d1.vault.customGroups.includes(`${INFRA}_mine`));
  assert.deepEqual(d1.marks(P2), []);
  assert.equal(cloud.uploads, uploads, 'nothing left the device');
  assert.deepEqual(fileIds(cloud), ['i1', 'i2', 'i3']);
  assert.equal((await d1.round(P2)).status, 'unchanged');
});

test('A2e (3.22, 4.2; fix loss-1): a personal apply whose marks cannot be written runs as a restore (P4f: every agreement void, nothing leaves a project file); a round whose marks cannot be written stops', async () => {
  const { cloud, d1, ivan } = await infraPair();
  const fileBefore = JSON.stringify(cloud.payload);
  const agreementOf = () => projectTeamSyncStateFor(CHANNELS[P2]).readAgreement();
  assert.equal(agreementOf().agreed, true);
  const epoch = teamSyncConfig.readTeamSyncRestoreEpoch();
  const warn = console.warn;
  console.warn = () => {};
  failWrites = (k) => k === marksKey(P2);
  try {
    // The personal manager may already have uploaded this payload and saved it as its base: it must land here.
    await d1.personalApply({ ...clone(d1.vault), hosts: d1.vault.hosts.filter((item) => item.group !== INFRA) });
    assert.deepEqual(ids(d1.vault.hosts), ['home'], 'the personal apply ran');
    assert.equal(agreementOf().agreed, false, 'the project agreement is void (P4f): the next round is a union');
    assert.equal(teamSyncConfig.readTeamSyncRestoreEpoch(), epoch + 1, 'a round in flight does not agree on the old record');
  } finally {
    failWrites = null;
    console.warn = warn;
  }
  // Nothing leaves the project file: the void agreement turns nothing missing into deletions; the hosts come back.
  assert.notEqual((await d1.round(P2)).status, 'skipped');
  assert.equal(JSON.stringify(cloud.payload), fileBefore, 'the project file is untouched');
  assert.deepEqual(ids(d1.vault.hosts), ['home', 'i1', 'i2', 'i3']);
  assert.equal((await ivan.round(P2)).status, 'unchanged');
  assert.deepEqual(ids(ivan.vault.hosts), ['i1', 'i2', 'i3', 'ivan-home'], 'the colleague loses nothing');
  // A stored value this version cannot read: the apply runs as a restore too (the value goes, as on a restore).
  d1.storage.set(marksKey(P2), JSON.stringify({ v: 2, marks: [] }));
  console.warn = () => {};
  try {
    await d1.personalApply(withHost(clone(d1.vault), 'i1', { port: 1 }));
  } finally {
    console.warn = warn;
  }
  assert.equal(hostById(d1.vault, 'i1')?.port, 1, 'applied');
  assert.equal(d1.storage.has(marksKey(P2)), false);
  // A round with such a value stops.
  d1.storage.set(marksKey(P2), JSON.stringify({ v: 2, marks: [] }));
  assert.deepEqual((await d1.round(P2)), { status: 'skipped', reason: 'projectStateWriteFailed' });
  await assert.rejects(d1.round(P2, 'manual'), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'projectStateWriteFailed');
  assert.equal(d1.storage.get(marksKey(P2)), JSON.stringify({ v: 2, marks: [] }));
});

test('A2e (3.22): Freedom before migration_v1 (by references) — a host deletion from another device deletes nothing for the colleague', async () => {
  const cloud = newCloud();
  const d1 = new Device('d1', { [TEAM]: cloud }, vault({ hosts: [host('f1', FREEDOM, { identityFileId: 'k1' }), host('f2', FREEDOM)], keys: [key('k1')] }));
  const ivan = new Device('ivan', { [TEAM]: cloud }, vault({ hosts: [host('ivan-home', 'Private')] }));
  for (const device of [d1, ivan]) {
    device.storage.delete('clowder_project_local_v1:team::migration_v1');
    device.storage.delete(listKey(TEAM));
  }
  assert.equal((await d1.round(TEAM)).status, 'pushed');
  assert.equal((await ivan.round(TEAM)).status, 'pulled');
  // A device of the owner not in Freedom removed f1 and its key.
  await d1.personalApply({ ...clone(d1.vault), hosts: [host('f2', FREEDOM)], keys: [] });
  assert.deepEqual(d1.marks(TEAM).map((mark) => `${mark.what}:${mark.kind}:${mark.id}`).sort(), ['removed:hosts:f1', 'removed:keys:k1']);
  const result = await d1.round(TEAM);
  assert.notEqual(result.status, 'skipped');
  assert.deepEqual(fileIds(cloud), ['f1', 'f2'], 'nothing removed from the file');
  assert.deepEqual(ids(cloud.payload?.keys), ['k1']);
  assert.deepEqual(ids(d1.vault.hosts), ['f1', 'f2'], 'f1 came back');
  assert.deepEqual(ids(d1.vault.keys), ['k1'], 'with its key');
  assert.equal((await ivan.round(TEAM)).status, 'unchanged');
  assert.deepEqual(ids(ivan.vault.hosts), ['f1', 'f2', 'ivan-home']);
});

test('A2e (3.22): the key rotation upload holds the changed items and keeps the removed ones in the file too', async () => {
  const { cloud, d1 } = await infraPair();
  const arrived = clone(d1.vault);
  arrived.hosts = arrived.hosts.filter((item) => item.id !== 'i2').map((item) => (item.id === 'i1' ? { ...item, port: 2201 } : item));
  await d1.personalApply(arrived);
  d1.activate();
  const pushed = await runTeamKeyRotationPushWith(withProjectApplyContext({
    getLocalData: () => d1.vault,
    applyResult: d1.applyResult,
  }, CHANNELS[P2]), d1.env(P2));
  assert.equal(pushed.status, 'pushed');
  assert.deepEqual(fileIds(cloud), ['i1', 'i2', 'i3'], 'i2 is not removed');
  assert.equal(fileHost(cloud, 'i1')?.port, undefined, 'i1 as the file had it');
});

test('A2e (3.22 п. 1): marks of several applies combine per item', () => {
  const at = 1;
  const hash = (n: number) => String(n).repeat(64).slice(0, 64);
  const mark = (id: string, what: 'removed' | 'changed' | 'added', h: number) => ({ kind: 'hosts' as const, id, what, hash: hash(h), at });
  const merged = marksModule.mergeOtherDeviceMarks(
    [mark('a', 'removed', 1), mark('b', 'removed', 1), mark('c', 'added', 2), mark('d', 'added', 2), mark('e', 'changed', 3)],
    [mark('a', 'added', 1), mark('b', 'added', 4), mark('c', 'removed', 2), mark('d', 'changed', 5), mark('e', 'removed', 3), mark('f', 'changed', 6)],
  );
  assert.deepEqual(merged.map((entry) => `${entry.id}:${entry.what}:${entry.hash[0]}`), [
    'b:changed:4', // removed, back with other content
    'd:added:5', // still new
    'e:removed:3',
    'f:changed:6',
  ], 'a: back as it was — no mark; c: new, then gone — no mark');
  // Order and device fields do not make marks.
  const scope = { groupPath: INFRA };
  const before = marksModule.projectMarkItems({ hosts: [host('h', INFRA, { order: 1, lastConnectedAt: 5 } as Partial<Host>)] }, scope);
  const after = marksModule.projectMarkItems({ hosts: [host('h', INFRA, { order: 7, lastConnectedAt: 9 } as Partial<Host>)] }, scope);
  assert.deepEqual(marksModule.diffProjectMarkItems(before, after, at), []);
  // Unknown stored entries are dropped, an unknown version is not readable.
  assert.deepEqual(marksModule.normalizeOtherDeviceMarks({ v: 1, marks: [{ kind: 'hosts', id: 'x', what: 'gone', hash: hash(1), at: 1 }, mark('y', 'added', 1)] })?.map((entry) => entry.id), ['y']);
  assert.equal(marksModule.normalizeOtherDeviceMarks({ v: 2, marks: [] }), null);
});

test('A2e (3.22 п. 1): the hosts a personal apply leaves are the ones applySyncPayload imports (a legacy payload\'s global line timestamps included)', async () => {
  const { d1 } = await infraPair();
  d1.activate();
  const payload = {
    ...clone(d1.vault),
    hosts: [...clone(d1.vault.hosts), host('i9', INFRA, { showLineTimestamps: false } as Partial<Host>)],
    settings: { terminalSettings: { showLineTimestamps: true } },
    syncedAt: 1,
  } as unknown as SyncPayload;
  let imported: { hosts: Host[] } | null = null;
  await applySyncPayload(payload, {
    importVaultData: (json: string) => {
      imported = JSON.parse(json) as { hosts: Host[] };
    },
  });
  const after = marksModule.vaultAfterPersonalApply(d1.vault, stripSyncPayloadEncryptedCredentials(payload));
  const timestamps = (hosts: Host[] | undefined) => (hosts ?? []).map((item) => `${item.id}:${String(item.showLineTimestamps)}`).sort();
  assert.deepEqual(timestamps(after.hosts), timestamps((imported as { hosts: Host[] } | null)?.hosts));
  assert.deepEqual(timestamps(after.hosts), ['home:true', 'i1:true', 'i2:true', 'i3:true', 'i9:false']);
  // So the hook marks them: the change came with the payload, it is not this device's own.
  await otherDevice.withPersonalApplyMarks({ payload, readVault: () => d1.vault }, async () => {
    d1.vault = after;
  });
  assert.deepEqual(d1.marks(P2).map((mark) => `${mark.what}:${mark.id}`).sort(), ['added:i9', 'changed:i1', 'changed:i2', 'changed:i3']);
});

test('A2e (3.22 п. 6): a personal apply while no project has a group writes nothing', async () => {
  const d1 = new Device('solo', {}, vault({ hosts: [host('h', 'Private')] }));
  await d1.personalApply(vault({ hosts: [] }));
  assert.equal([...d1.storage.keys()].some((name) => name.endsWith('::from_other_device_v1')), false);
});

test('A2e (3.22 п. 2, P4c): a copy another device of yours moved out of the group stays private — the agreement remembers it, then the mark goes; the file keeps it for good', async () => {
  const freedomCloud = newCloud();
  const d1 = new Device('d1', { [TEAM]: freedomCloud }, vault({ hosts: [host('f1', FREEDOM), host('f2', FREEDOM)] }));
  const ivan = new Device('ivan', { [TEAM]: freedomCloud }, vault({ hosts: [host('ivan-home', 'Private')] }));
  assert.equal((await d1.round(TEAM)).status, 'pushed');
  assert.equal((await ivan.round(TEAM)).status, 'pulled');
  // Another device of the owner moved f2 out of Freedom into a personal group.
  await d1.personalApply(withHost(clone(d1.vault), 'f2', { group: 'Private' }));
  assert.deepEqual(d1.marks(TEAM), [{ kind: 'hosts', id: 'f2', what: 'removed' }]);
  const uploads = freedomCloud.uploads;
  const first = await d1.round(TEAM);
  assert.equal(first.status, 'unchanged', 'nothing goes out');
  assert.deepEqual(reportOf(first), ['removed:hosts:f2']);
  assert.deepEqual(teamSyncConfig.readTeamSyncAgreement().privateIds.hosts, ['f2'], 'remembered as private (P4c) by a round that sent nothing');
  // The next round finds it remembered: the mark went by itself.
  const second = await d1.round(TEAM);
  assert.equal(second.status, 'unchanged');
  assert.equal(second.otherDevice, undefined);
  assert.deepEqual(d1.marks(TEAM), []);
  assert.deepEqual(d1.summary(), []);
  // Without the mark the file still keeps f2: the move-out never becomes a removal for the members.
  for (let index = 0; index < 2; index += 1) assert.equal((await d1.round(TEAM)).status, 'unchanged');
  assert.deepEqual(fileIds(freedomCloud), ['f1', 'f2']);
  assert.equal(freedomCloud.uploads, uploads);
  assert.equal(hostById(d1.vault, 'f2')?.group, 'Private', 'here it stays where it came');
  assert.equal((await ivan.round(TEAM)).status, 'unchanged');
  assert.ok(hostById(ivan.vault, 'f2'));
  // An own edit in the group still goes out; f2 stays in the file.
  d1.vault = withHost(d1.vault, 'f1', { port: 2201 });
  assert.equal((await d1.round(TEAM)).status, 'pushed');
  assert.deepEqual(fileIds(freedomCloud), ['f1', 'f2']);
});

test('A2e (3.22 п. 2, P4c): a round that would send nothing at all still remembers the copy moved out as private', async () => {
  // The only way to an empty upload while a moved-out copy is kept: the
  // project file is another group's (R6), so nothing of this group is
  // guarded from it, and the group holds only what is held back.
  const freedomCloud = newCloud();
  const other = new Device('other', { [TEAM]: freedomCloud }, vault({ hosts: [host('o1', 'Other')], customGroups: ['Other'] }));
  other.storage.set(CHANNELS[TEAM].teamSyncConfigStorageKey as string, JSON.stringify({ groupPath: 'Other', joinDisabled: false }));
  assert.equal((await other.round(TEAM)).status, 'pushed');
  const otherFile = JSON.stringify(freedomCloud.payload);
  const d1 = new Device('d1', { [TEAM]: freedomCloud }, vault({ hosts: [host('f1', FREEDOM)], customGroups: ['Private'] }));
  d1.activate();
  // An earlier record of Freedom here, not agreed (as after a restore).
  teamSyncConfig.writeTeamSyncAgreement({ groupPath: FREEDOM, agreed: false, privateIds: { hosts: [], snippets: [] }, renamedFrom: null });
  // Another device of the owner moved f1 out of Freedom and made n1 there.
  await d1.personalApply({ ...clone(d1.vault), hosts: [host('f1', 'Private'), host('n1', FREEDOM)] });
  assert.deepEqual(d1.marks(TEAM).map((mark) => `${mark.what}:${mark.id}`).sort(), ['added:n1', 'removed:f1']);
  const uploads = freedomCloud.uploads;
  // «Сделать общей эту группу» (R6) for the file of «Other»: n1 is held, f1 is not in the group.
  const result = await d1.round(TEAM, 'manual', { teamReplace: { groupPath: FREEDOM, replacesGroupPath: 'Other' } });
  assert.equal(result.status, 'unchanged', JSON.stringify(result));
  assert.deepEqual(teamSyncConfig.readTeamSyncAgreement().privateIds.hosts, ['f1'], 'remembered as private (P4c)');
  assert.equal(freedomCloud.uploads, uploads, 'nothing went out');
  assert.equal(JSON.stringify(freedomCloud.payload), otherFile, 'the file is as it was');
  assert.equal(hostById(d1.vault, 'f1')?.group, 'Private', 'here it stays where it came');
  assert.equal(hostById(d1.vault, 'n1')?.group, FREEDOM);
});

test('A2e (7.9): what a round took back stays in the block while a question is open, and goes with the question', async () => {
  const { cloud, d1 } = await infraPair();
  const removedOf = () => d1.summary().flatMap((entry) => entry.removed.map((item) => `${item.kind}:${item.id}`));
  const changedOf = () => d1.summary().flatMap((entry) => entry.changed.map((item) => item.id));
  // The other device changed i1 and deleted i2.
  const arrive = (port: number) => {
    const arrived = withHost(clone(d1.vault), 'i1', { port });
    arrived.hosts = arrived.hosts.filter((item) => item.id !== 'i2');
    return d1.personalApply(arrived);
  };
  await arrive(2201);
  assert.equal((await d1.round(P2)).status, 'pulled', 'i2 taken back from the file');
  assert.ok(hostById(d1.vault, 'i2'));
  assert.deepEqual({ changed: changedOf(), removed: removedOf() }, { changed: ['i1'], removed: ['hosts:i2'] });
  // The question goes by itself (an own edit of i1): the taken-back list goes with it.
  d1.vault = withHost(d1.vault, 'i1', { label: 'db-mine' });
  assert.equal((await d1.round(P2)).status, 'pushed');
  assert.deepEqual(d1.summary(), []);
  assert.equal(d1.storage.has(marksKey(P2)), false);

  // Again, then «Отправить в проект»: the block goes as a whole.
  await arrive(2301);
  assert.equal((await d1.round(P2)).status, 'pulled');
  assert.deepEqual(removedOf(), ['hosts:i2']);
  assert.equal((await d1.round(P2, 'manual', answerOf(d1, INFRA, 'send'))).status, 'pushed');
  assert.equal(fileHost(cloud, 'i1')?.port, 2301);
  assert.deepEqual(d1.summary(), []);
  assert.equal(d1.storage.has(marksKey(P2)), false);

  // A copy moved out (kept private, the file keeps it) is listed as well once its mark went.
  const freedomCloud = newCloud();
  const d2 = new Device('d2', { [TEAM]: freedomCloud }, vault({ hosts: [host('f1', FREEDOM), host('f2', FREEDOM)] }));
  assert.equal((await d2.round(TEAM)).status, 'pushed');
  await d2.personalApply(withHost(withHost(clone(d2.vault), 'f2', { group: 'Private' }), 'f1', { port: 2201 }));
  assert.equal((await d2.round(TEAM)).status, 'unchanged');
  assert.deepEqual(teamSyncConfig.readTeamSyncAgreement().privateIds.hosts, ['f2']);
  assert.equal((await d2.round(TEAM)).status, 'unchanged');
  assert.deepEqual(d2.marks(TEAM), [{ kind: 'hosts', id: 'f1', what: 'changed' }], 'the mark of f2 went by itself');
  const [summary] = d2.summary();
  assert.deepEqual(
    { changed: summary.changed.map((item) => item.id), removed: summary.removed.map((item) => item.id) },
    { changed: ['f1'], removed: ['f2'] },
  );
  assert.deepEqual(fileIds(freedomCloud), ['f1', 'f2']);
  // The pure part: the list lives only next to a changed or new mark.
  d2.activate();
  const removed = { kind: 'hosts' as const, id: 'x', what: 'removed' as const, hash: 'a'.repeat(64), at: 1 };
  const changed = { ...removed, id: 'y', what: 'changed' as const };
  assert.ok(marksModule.writeOtherDeviceMarks(TEAM, [changed], [removed]));
  assert.deepEqual(marksModule.readOtherDeviceMarks(TEAM).takenBack.map((mark) => mark.id).sort(), ['f2', 'x']);
  assert.ok(marksModule.writeOtherDeviceMarks(TEAM, [{ ...removed, id: 'z' }]));
  assert.deepEqual(marksModule.readOtherDeviceMarks(TEAM).takenBack, [], 'no question: no list');
  assert.equal(JSON.parse(d2.storage.get(marksKey(TEAM)) as string).takenBack, undefined);
});

test('A2e (3.22, 3.23): a personal apply that lands right after the round\'s apply keeps its marks (the round drops only the marks it settled)', async () => {
  const { cloud, d1 } = await infraPair();
  const elsewhere = clone(d1.vault);
  elsewhere.hosts = elsewhere.hosts.filter((item) => item.id !== 'i1' && item.id !== 'i2');
  await d1.personalApply(elsewhere);
  assert.deepEqual(d1.marks(P2).map((mark) => `${mark.what}:${mark.id}`).sort(), ['removed:i1', 'removed:i2']);
  // The round takes i1 and i2 back from the file; between its apply and the
  // settling of its marks, personal sync brings a change of i2.
  let landed = false;
  const result = await d1.round(P2, 'auto', {
    applyResult: async (applied, context) => {
      await d1.applyResult(applied, context);
      if (landed) return;
      landed = true;
      await d1.personalApply(withHost(clone(d1.vault), 'i2', { port: 2202 }));
    },
  });
  assert.equal(result.status, 'pulled');
  assert.ok(landed);
  assert.deepEqual(d1.marks(P2), [{ kind: 'hosts', id: 'i2', what: 'changed' }], 'the new mark stays; only the settled ones went');
  assert.equal(hostById(d1.vault, 'i2')?.port, 2202);
  // The change of i2 is held: the file keeps its version.
  const uploads = cloud.uploads;
  assert.equal((await d1.round(P2)).status, 'unchanged');
  assert.equal(fileHost(cloud, 'i2')?.port, undefined);
  assert.equal(cloud.uploads, uploads);
  // The pure part: a newer mark of the same item is never dropped.
  const mark = (what: 'removed' | 'changed', at: number) => ({ kind: 'hosts' as const, id: 'h', what, hash: 'a'.repeat(64), at });
  assert.deepEqual(marksModule.withoutSettledMarks([mark('changed', 2), mark('removed', 1)], [mark('removed', 1)]), [mark('changed', 2)]);
  assert.deepEqual(marksModule.withoutSettledMarks([mark('removed', 3)], [mark('removed', 1)]), [mark('removed', 3)]);
});

test('A2e (3.22, 3.23): a personal apply compares with the vault once this window shows the last writes — a round that just applied is not reverted unmarked', async () => {
  const { cloud, d1, ivan } = await infraPair();
  ivan.vault = { ...ivan.vault, hosts: [...ivan.vault.hosts, host('i5', INFRA)] };
  assert.equal((await ivan.round(P2)).status, 'pushed');
  /** The window: what React committed last (the tracker is told after every commit). */
  const scenario = async (useTracker: boolean) => {
    const device = new Device('d1', { [P2]: cloud }, clone(d1.vault), { [P2]: { keys: ['k-infra'], proxyProfiles: ['office'] } });
    for (const [name, value] of d1.storage) device.storage.set(name, value);
    device.anchors.set(P2, d1.anchors.get(P2) as number);
    device.bases.set(P2, clone(d1.bases.get(P2) ?? null));
    device.activate();
    const tracker = otherDevice.createPersonalApplyVaultTracker();
    tracker.note(device.vault);
    // Personal sync built its payload from the window as it was (no i5)…
    const stale = clone(device.vault);
    const payload = { ...stale, syncedAt: Date.now() } as SyncPayload;
    // …then the project round pulled i5 and imported it; React has not committed it yet.
    assert.equal((await device.round(P2)).status, 'pulled');
    assert.ok(hostById(device.vault, 'i5'));
    assert.equal(tracker.isBehind(), true, 'the window does not show the round yet');
    setTimeout(() => tracker.note(device.vault), 30); // the commit lands a moment later
    device.activate();
    await otherDevice.withPersonalApplyMarks(
      { payload, readVault: useTracker ? tracker.read : () => stale },
      async () => {
        device.vault = marksModule.vaultAfterPersonalApply(device.vault, stripSyncPayloadEncryptedCredentials(payload));
      },
    );
    assert.equal(hostById(device.vault, 'i5'), undefined, 'the personal apply took i5 away here');
    return device;
  };
  // With the tracker: i5 is marked removed, the next round takes it back; the members keep it.
  const fixed = await scenario(true);
  assert.deepEqual(fixed.marks(P2), [{ kind: 'hosts', id: 'i5', what: 'removed' }]);
  assert.notEqual((await fixed.round(P2)).status, 'skipped');
  assert.ok(hostById(fixed.vault, 'i5'), 'i5 is back');
  assert.ok(fileHost(cloud, 'i5'), 'the file keeps i5');
  // Control (the vault read before the window caught up): no mark, and the next round deletes i5 for everyone.
  const control = await scenario(false);
  assert.deepEqual(control.marks(P2), []);
  assert.equal((await control.round(P2)).status, 'pushed');
  assert.equal(fileHost(cloud, 'i5'), undefined, 'without waiting, the colleague\'s host is deleted from the project');
});

test('A2e (3.22): the tracker of a window\'s vault — this window\'s project imports, other windows\' writes, the longest wait', async () => {
  let replaces = 0;
  let clock = 0;
  const slept: number[] = [];
  const tracker = otherDevice.createPersonalApplyVaultTracker({
    replaceCount: () => replaces,
    waitMs: 100,
    now: () => clock,
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
  });
  const v1 = vault({ hosts: [host('a', INFRA)] });
  tracker.note(v1);
  assert.equal(tracker.isBehind(), false);
  // A project import of this window: behind until a commit changes the vault.
  replaces += 1;
  assert.equal(tracker.isBehind(), true);
  tracker.note({ ...v1 });
  assert.equal(tracker.isBehind(), true, 'a render with the same collections is not the import');
  const v2 = { ...v1, hosts: [host('a', INFRA), host('b', INFRA)] };
  tracker.note(v2);
  assert.equal(tracker.isBehind(), false);
  assert.equal(await tracker.read(), v2);
  assert.deepEqual(slept, [], 'no wait when the window is current');
  // A write of another window: behind until that collection changed here.
  tracker.noteStorageWrite('some-other-key');
  assert.equal(tracker.isBehind(), false, 'not a vault key');
  tracker.noteStorageWrite(storageKeys.STORAGE_KEY_KEYS);
  assert.equal(tracker.isBehind(), true);
  const v3 = { ...v2, hosts: [host('c', INFRA)] };
  tracker.note(v3);
  assert.equal(tracker.isBehind(), true, 'another collection changed, not the keys');
  const v4 = { ...v3, keys: [key('k')] };
  tracker.note(v4);
  assert.equal(tracker.isBehind(), false);
  // A write that never shows here delays one read only (then it counts as shown).
  tracker.noteStorageWrite(storageKeys.STORAGE_KEY_SNIPPETS);
  const warn = console.warn;
  const warnings: unknown[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args[0]);
  try {
    assert.equal(await tracker.read(), v4);
  } finally {
    console.warn = warn;
  }
  assert.ok(clock >= 100 && slept.length > 0, 'waited up to the limit');
  assert.equal(warnings.length, 1);
  assert.equal(tracker.isBehind(), false);
  // Not loaded: null.
  tracker.note(null);
  assert.equal(await tracker.read(), null);
});

test('A2e (3.22): usePersonalApplyVault gives the committed vault; after a write of another window it waits for the next commit', async () => {
  const React = await import('react');
  const { act, create } = await import('react-test-renderer');
  const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
  const previous = { add: win.addEventListener, remove: win.removeEventListener };
  const listeners = new Set<(event: unknown) => void>();
  win.addEventListener = (type: string, listener: (event: unknown) => void) => {
    if (type === 'storage') listeners.add(listener);
  };
  win.removeEventListener = (type: string, listener: (event: unknown) => void) => {
    if (type === 'storage') listeners.delete(listener);
  };
  const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, writable: true, value: true });
  try {
    const reads: Array<() => Promise<TeamSyncLocalData | null>> = [];
    const Probe = ({ data }: { data: TeamSyncLocalData | null }) => {
      reads.push(otherDevice.usePersonalApplyVault(data));
      return null;
    };
    const v1 = vault({ hosts: [host('a', INFRA)] });
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Probe, { data: null }));
    });
    assert.equal(await reads[reads.length - 1](), null, 'not loaded');
    await act(async () => {
      renderer.update(React.createElement(Probe, { data: v1 }));
    });
    assert.equal(await reads[reads.length - 1](), v1);
    assert.equal(listeners.size, 1);
    // Another window wrote the hosts: the read waits until this window commits them.
    for (const listener of listeners) listener({ key: storageKeys.STORAGE_KEY_HOSTS });
    let result: unknown = 'waiting';
    const pending = reads[reads.length - 1]().then((value) => {
      result = value;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(result, 'waiting');
    const v2 = { ...v1, hosts: [host('b', INFRA)] };
    await act(async () => {
      renderer.update(React.createElement(Probe, { data: v2 }));
    });
    await pending;
    assert.equal(result, v2);
    assert.ok(reads.every((read) => read === reads[0]), 'one stable reader');
    await act(async () => {
      renderer.unmount();
    });
    assert.equal(listeners.size, 0);
  } finally {
    win.addEventListener = previous.add;
    win.removeEventListener = previous.remove;
    if (actEnvironment) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment);
    else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
});

test('A2e (3.22 п. 1; fix loss-1): a personal apply in a window whose vault is not loaded yet runs as a restore while a project has a group (unmarked, its removals reach no member: every agreement is void)', async () => {
  const { d1 } = await infraPair();
  d1.activate();
  let applied = false;
  const warn = console.warn;
  console.warn = () => {};
  try {
    await otherDevice.withPersonalApplyMarks({ payload: { ...clone(d1.vault), hosts: [], syncedAt: 1 } as SyncPayload, readVault: () => null }, () => {
      applied = true;
    });
  } finally {
    console.warn = warn;
  }
  assert.equal(applied, true);
  assert.equal(projectTeamSyncStateFor(CHANNELS[P2]).readAgreement().agreed, false);
  assert.deepEqual(d1.marks(P2), []);
  // With no project group here it is the upstream apply (under the lock).
  const solo = new Device('solo', {}, vault({ hosts: [host('h', 'Private')] })).activate();
  await otherDevice.withPersonalApplyMarks({ payload: { ...clone(solo.vault), syncedAt: 1 } as SyncPayload, readVault: () => null }, () => {
    applied = true;
  });
  assert.equal(applied, true);
  // Inside a restore guard (P4f) the apply runs and writes no marks.
  d1.activate();
  applied = false;
  await withTeamSyncRestoreGuard(() => otherDevice.withPersonalApplyMarks(
    { payload: { ...clone(d1.vault), syncedAt: 1 } as SyncPayload, readVault: () => null },
    () => {
      applied = true;
    },
  ), { lockManager: null });
  assert.equal(applied, true);
});

// ---------------------------------------------------------------------------
// Fix round «other-device» (post-A2 review)
// ---------------------------------------------------------------------------

const settingsOf = (data: { groupConfigs?: unknown[] } | null | undefined, groupPath: string) =>
  ((data?.groupConfigs ?? []) as Array<Record<string, unknown>>).find((config) => config.path === groupPath);

test('loss-0 (3.22 п. 2): a personal apply that clears a project group\'s settings deletes nothing — they come back from the file, the colleague keeps them (a project and Freedom before migration_v1)', async () => {
  for (const [id, group] of [[P2, INFRA], [TEAM, FREEDOM]] as const) {
    const cloud = newCloud();
    const d1 = new Device('d1', { [id]: cloud }, vault({
      hosts: [host('g1', group), host('g2', `${group}/web`), host('home', 'Private')],
      customGroups: [FREEDOM, INFRA, `${group}/web`, 'Private'],
      groupConfigs: [
        { path: group, username: 'deploy', port: 2222, order: 1 },
        { path: `${group}/web`, username: 'web', order: 2 },
      ] as never,
    }));
    const ivan = new Device('ivan', { [id]: cloud }, vault({ hosts: [host('ivan-home', 'Private')] }));
    if (id === TEAM) {
      // Freedom by references (the 1.0.0 slice): the channel to Ivan on 1.0.0.
      for (const device of [d1, ivan]) {
        device.storage.delete('clowder_project_local_v1:team::migration_v1');
        device.storage.delete(listKey(TEAM));
      }
    }
    assert.equal((await d1.round(id)).status, 'pushed');
    assert.equal((await ivan.round(id)).status, 'pulled');
    assert.equal(settingsOf(ivan.vault, group)?.username, 'deploy');
    const before = JSON.stringify(cloud.payload);
    const uploads = cloud.uploads;
    // Another device of the owner (not in the project) cleared the group's
    // settings: the vault keeps an order-only config there.
    const elsewhere = clone(d1.vault);
    elsewhere.groupConfigs = (elsewhere.groupConfigs ?? []).map((config) =>
      (config.path === group ? { path: group, order: 1 } : config)) as never;
    await d1.personalApply(elsewhere);
    assert.deepEqual(d1.marks(id).map((mark) => `${mark.what}:${mark.kind}:${mark.id}`), [`removed:groupConfigs:${group}`]);
    const result = await d1.round(id);
    assert.equal(result.status, 'pulled', `${id}: taken back from the project file`);
    assert.equal(JSON.stringify(cloud.payload), before, `${id}: nothing removed from the file`);
    assert.equal(cloud.uploads, uploads, `${id}: nothing uploaded`);
    assert.deepEqual(settingsOf(d1.vault, group), { path: group, username: 'deploy', port: 2222, order: 1 }, 'the settings are back, the order stays');
    assert.deepEqual(d1.marks(id), []);
    assert.equal((await ivan.round(id)).status, 'unchanged');
    assert.equal(settingsOf(ivan.vault, group)?.username, 'deploy', `${id}: the colleague keeps them`);
    assert.equal((await d1.round(id)).status, 'unchanged');
  }
});

const { isRestoreInProgress: realIsRestoreInProgress } = await import('./projects/projectSyncEnvironment.ts');
const vaultReplaceModule = await import('./projects/vaultReplace.ts');

const marksOf = (device: Device, id: ProjectId) => device.marks(id).map((mark) => `${mark.what}:${mark.kind}:${mark.id}`).sort();
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

/** d1 and Ivan share `id` (Infra by its list, or Freedom by references: the 1.0.0 slice) with g1, g2, and are in sync. */
async function racePair(id: ProjectId) {
  const group = GROUPS[id];
  const cloud = newCloud();
  const d1 = new Device('d1', { [id]: cloud }, vault({ hosts: [host('g1', group), host('g2', group), host('home', 'Private')] }));
  const ivan = new Device('ivan', { [id]: cloud }, vault({ hosts: [host('ivan-home', 'Private')] }));
  if (id === TEAM) {
    for (const device of [d1, ivan]) {
      device.storage.delete('clowder_project_local_v1:team::migration_v1');
      device.storage.delete(listKey(TEAM));
    }
  }
  assert.equal((await d1.round(id)).status, 'pushed');
  assert.equal((await ivan.round(id)).status, 'pulled');
  assert.equal((await d1.round(id)).status, 'unchanged');
  // The laptop is not in the project (the group looks personal there): it deleted g2 and made «secret» with a personal password.
  const elsewhere = clone(d1.vault);
  elsewhere.hosts = [...elsewhere.hosts.filter((item) => item.id !== 'g2'), host('secret', group, { password: 'my-personal-password' } as Partial<Host>)];
  const payload = { ...elsewhere, syncedAt: Date.now() } as SyncPayload;
  return { cloud, d1, ivan, group, payload };
}

/** A round of `id` whose download waits for `network` (the real cross-window barrier check). */
function gatedRound(device: Device, id: ProjectId, network: Promise<void>, extra: Partial<TeamSyncRunOptions> = {}) {
  const onNetwork = gate();
  const base = device.env(id, { isRestoreInProgress: realIsRestoreInProgress });
  const env: TeamSyncRoundEnvironment = {
    ...base,
    manager: {
      ...base.manager,
      inspectProviderRemote: async (provider: CloudProvider) => {
        const out = await base.manager.inspectProviderRemote(provider);
        onNetwork.open();
        await network;
        device.activate();
        return out;
      },
    },
  };
  device.activate();
  const result = runTeamSyncWith(withProjectApplyContext({
    trigger: 'auto',
    getLocalData: () => device.vault,
    applyResult: device.applyResult,
    ...extra,
  }, CHANNELS[id]), env);
  return { result, onNetwork: onNetwork.opened };
}

/** AppSideEffects.handleApplySyncPayload: the hook, then the real protective apply (barrier, backup, import). */
function protectedPersonalApply(device: Device, payload: SyncPayload, importInto: (next: TeamSyncLocalData) => void) {
  device.activate();
  return otherDevice.withPersonalApplyMarks({ payload, readVault: () => device.vault }, () => localVaultBackups.applyProtectedSyncPayload({
    buildPreApplyPayload: () => device.payload(),
    applyPayload: async () => {
      importInto(marksModule.vaultAfterPersonalApply(device.vault, stripSyncPayloadEncryptedCredentials(payload)));
    },
    translateProtectiveBackupFailure: (message) => message,
  }));
}

async function afterRace(id: ProjectId, cloud: Cloud, d1: Device, ivan: Device) {
  const next = await d1.round(id);
  assert.equal(next.status, 'pulled', `${id}: g2 taken back from the file`);
  assert.ok(hostById(d1.vault, 'g2'));
  assert.deepEqual(fileIds(cloud), ['g1', 'g2'], `${id}: nothing removed, «secret» not sent`);
  assert.deepEqual(marksOf(d1, id), ['added:hosts:secret'], `${id}: «secret» still waits for the answer`);
  assert.equal((await ivan.round(id)).status, 'unchanged');
  assert.ok(hostById(ivan.vault, 'g2'), `${id}: the colleague keeps g2`);
  assert.equal(hostById(ivan.vault, 'secret'), undefined, `${id}: the personal password never reached the colleague`);
}

test('concurrency-0 (3.22, 3.23): a round back from the network while a personal apply sits between its marks and its import reads nothing — the marks hold, the colleague loses nothing, the personal host stays here (a project and Freedom by references)', async () => {
  for (const id of [P2, TEAM] as const) {
    const { cloud, d1, ivan, payload } = await racePair(id);
    const network = gate();
    const backup = gate();
    const backupStarted = gate();
    const service = d1.backups as { createBackup: BackupService['createBackup'] };
    const realCreate = service.createBackup.bind(d1.backups);
    service.createBackup = async (input) => {
      backupStarted.open();
      await backup.opened;
      return realCreate(input);
    };
    let applying: Promise<unknown> = Promise.resolve();
    try {
      const round = gatedRound(d1, id, network.opened);
      await round.onNetwork;
      applying = protectedPersonalApply(d1, payload, (next) => {
        d1.vault = next;
      });
      await backupStarted.opened; // the marks are written, the barrier is up, the backup is in IPC
      assert.deepEqual(marksOf(d1, id), ['added:hosts:secret', 'removed:hosts:g2']);
      network.open();
      // Without the check the round would wait for the lock the personal apply holds: give up after 2 s.
      const during = await Promise.race([round.result, new Promise((resolve) => setTimeout(() => resolve('waiting for the lock'), 2_000))]);
      assert.deepEqual(during, { status: 'skipped', reason: 'restoreInProgress' }, `${id}: the round in between reads nothing`);
      assert.deepEqual(marksOf(d1, id), ['added:hosts:secret', 'removed:hosts:g2'], `${id}: the marks hold`);
    } finally {
      network.open();
      backup.open();
      await applying;
      service.createBackup = realCreate;
    }
    await afterRace(id, cloud, d1, ivan);
  }
});

test('concurrency-0 (3.22, 3.23): the import landed and the barrier is down, but this window does not show it yet → the round reads nothing (staleData); once the window commits, the marks work as usual', async () => {
  for (const id of [P2, TEAM] as const) {
    const { cloud, d1, ivan, payload } = await racePair(id);
    // The window: React commits the imported vault a moment after the import.
    const lag = vaultReplaceModule.createWindowVaultLag();
    lag.note(d1.vault);
    let committed: TeamSyncLocalData | null = null;
    const network = gate();
    const round = gatedRound(d1, id, network.opened, { isLocalDataBehind: () => lag.isBehind() });
    await round.onNetwork;
    await protectedPersonalApply(d1, payload, (next) => {
      committed = next;
    });
    assert.equal(realIsRestoreInProgress(), false, 'the barrier is down');
    assert.equal(hostById(d1.vault, 'g2')?.id, 'g2', 'the window still shows the vault from before the import');
    assert.equal(lag.isBehind(), true);
    network.open();
    assert.deepEqual(await round.result, { status: 'skipped', reason: 'staleData' }, `${id}: the round in between reads nothing`);
    assert.deepEqual(marksOf(d1, id), ['added:hosts:secret', 'removed:hosts:g2'], `${id}: the marks hold`);
    d1.vault = committed as unknown as TeamSyncLocalData;
    lag.note(d1.vault);
    assert.equal(lag.isBehind(), false, 'the commit shows the import');
    await afterRace(id, cloud, d1, ivan);
  }
});

/** A manual round of `id` with `extra`, where `during` (a personal apply) lands while the round downloads the file. */
async function roundWithApplyDuringDownload(device: Device, id: ProjectId, extra: Partial<TeamSyncRunOptions>, during: () => Promise<void>) {
  const base = device.env(id);
  let landed = false;
  const env: TeamSyncRoundEnvironment = {
    ...base,
    manager: {
      ...base.manager,
      inspectProviderRemote: async (provider: CloudProvider) => {
        const out = await base.manager.inspectProviderRemote(provider);
        if (!landed) {
          landed = true;
          await during();
        }
        device.activate();
        return out;
      },
    },
  };
  device.activate();
  const result = await runTeamSyncWith(withProjectApplyContext({
    trigger: 'manual',
    getLocalData: () => device.vault,
    applyResult: device.applyResult,
    ...extra,
  }, CHANNELS[id]), env);
  assert.ok(landed);
  return result;
}

test('concurrency-1 (3.22 п. 3, 7.9): «Отправить в проект» sends what the block showed — a new item (a personal password) or a newer version marked while the round runs stays here, held and asked about (Freedom and a project)', async () => {
  for (const id of [TEAM, P2] as const) {
    const group = GROUPS[id];
    const cloud = newCloud();
    const d1 = new Device('d1', { [id]: cloud }, vault({ hosts: [host('g1', group), host('g2', group)] }));
    const ivan = new Device('ivan', { [id]: cloud }, vault({ hosts: [host('ivan-home', 'Private')] }));
    assert.equal((await d1.round(id)).status, 'pushed');
    assert.equal((await ivan.round(id)).status, 'pulled');
    // The block shows «изменены хосты: g1» (port 2201 from the laptop).
    await d1.personalApply(withHost(clone(d1.vault), 'g1', { port: 2201 }));
    const answer = answerOf(d1, group, 'send');
    assert.deepEqual(answer.teamOtherDevice.marks.map((mark) => `${mark.what}:${mark.id}`), ['changed:g1']);
    // While the round downloads, the laptop's next payload lands: «secret» with a personal password, and g2 changed.
    const result = await roundWithApplyDuringDownload(d1, id, answer, () => d1.personalApply({
      ...withHost(clone(d1.vault), 'g2', { port: 2299 }),
      hosts: [...withHost(clone(d1.vault), 'g2', { port: 2299 }).hosts, host('secret', group, { password: 'my-personal-password' } as Partial<Host>)],
    }));
    assert.equal(result.status, 'pushed', `${id}: ${JSON.stringify(result)}`);
    assert.equal(fileHost(cloud, 'g1')?.port, 2201, `${id}: the shown change went to the project`);
    assert.equal(fileHost(cloud, 'secret'), undefined, `${id}: the item the user never saw did not`);
    assert.equal(fileHost(cloud, 'g2')?.port, undefined, `${id}: nor the change marked meanwhile`);
    assert.deepEqual(marksOf(d1, id), ['added:hosts:secret', 'changed:hosts:g2'], `${id}: they wait for the next answer`);
    const [card] = d1.summary().filter((entry) => entry.projectId === id);
    assert.deepEqual({ changed: card.changed.map((item) => item.id), added: card.added.map((item) => item.id) }, { changed: ['g2'], added: ['secret'] });
    assert.equal((await ivan.round(id)).status, 'pulled');
    assert.equal(hostById(ivan.vault, 'secret'), undefined, `${id}: the colleague never gets the personal password`);
    assert.equal(hostById(ivan.vault, 'g1')?.port, 2201);
    // A newer version of a shown item (marked again after the block was drawn) is not answered by the old answer either.
    const stale = answerOf(d1, group, 'send');
    await d1.personalApply(withHost(withHost(clone(d1.vault), 'g2', { port: 2300 }), 'secret', { password: 'another-password' } as Partial<Host>));
    assert.equal((await d1.round(id, 'manual', stale)).status, 'unchanged');
    assert.equal(fileHost(cloud, 'g2')?.port, undefined, `${id}: g2 at 2300 was never shown`);
    assert.equal(fileHost(cloud, 'secret'), undefined, `${id}: nor «secret» with its new password`);
    assert.deepEqual(marksOf(d1, id), ['added:hosts:secret', 'changed:hosts:g2']);
    // An answer that names no marks answers nothing.
    assert.equal((await d1.round(id, 'manual', { teamOtherDevice: { groupPath: group, action: 'send', marks: [] } })).status, 'unchanged');
    assert.equal(fileHost(cloud, 'secret'), undefined);
  }
});

test('concurrency-1 (3.22 п. 3, 7.9): «Взять версию проекта» and «Вынести новое» touch only what the block showed — an edit or a new item marked while the round runs is kept and asked about', async () => {
  const { cloud, d1 } = await infraPair();
  // The block shows «изменены хосты: i1».
  await d1.personalApply(withHost(clone(d1.vault), 'i1', { port: 2201 }));
  const take = answerOf(d1, INFRA, 'take');
  // While the round downloads, the laptop's edit of i2 lands.
  const taken = await roundWithApplyDuringDownload(d1, P2, take, () => d1.personalApply(withHost(clone(d1.vault), 'i2', { port: 2202 })));
  assert.notEqual(taken.status, 'skipped');
  assert.equal(hostById(d1.vault, 'i1')?.port, undefined, 'the shown one: the project version');
  assert.equal(hostById(d1.vault, 'i2')?.port, 2202, 'the one never shown is not replaced');
  assert.deepEqual(marksOf(d1, P2), ['changed:hosts:i2'], 'and it is asked about');
  assert.equal(fileHost(cloud, 'i2')?.port, undefined, 'held: not sent');

  // «Вынести новое»: the block shows the new n1; n2 lands while the round runs.
  const arrived = clone(d1.vault);
  arrived.hosts = [...arrived.hosts, host('n1', INFRA)];
  await d1.personalApply(arrived);
  const moveOut = answerOf(d1, INFRA, 'moveOut');
  assert.deepEqual(moveOut.teamOtherDevice.marks.map((mark) => `${mark.what}:${mark.id}`).sort(), ['added:n1', 'changed:i2']);
  const moved = await roundWithApplyDuringDownload(d1, P2, moveOut, () => d1.personalApply({
    ...clone(d1.vault), hosts: [...clone(d1.vault).hosts, host('n2', INFRA)],
  }));
  assert.notEqual(moved.status, 'skipped');
  assert.equal(hostById(d1.vault, 'n1')?.group, `${INFRA}_mine`, 'the shown new host moved');
  assert.equal(hostById(d1.vault, 'n2')?.group, INFRA, 'the one never shown stays where it came');
  assert.deepEqual(marksOf(d1, P2), ['added:hosts:n2', 'changed:hosts:i2']);
  assert.deepEqual(fileIds(cloud), ['i1', 'i2', 'i3'], 'nothing new left the device');
});

test('loss-2 (3.22): a personal merge built before a project pull and applied after it does not revert the teammate\'s edit or bring back his deletion — the round takes the file\'s version again, nothing is asked, nothing goes out (a project and Freedom by references)', async () => {
  for (const id of [P2, TEAM] as const) {
    const { cloud, d1, ivan } = await racePair(id);
    // Personal sync builds its payload from the window now…
    const localAtT0 = clone(d1.vault);
    // …meanwhile Ivan changes g2 and deletes g1, and d1's round pulls that.
    ivan.vault = withHost(ivan.vault, 'g2', { port: 2202 });
    ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.filter((item) => item.id !== 'g1') };
    assert.equal((await ivan.round(id)).status, 'pushed');
    assert.equal((await d1.round(id)).status, 'pulled');
    assert.equal(hostById(d1.vault, 'g2')?.port, 2202);
    assert.equal(hostById(d1.vault, 'g1'), undefined);
    const file = JSON.stringify(cloud.payload);
    const uploads = cloud.uploads;
    // The personal merge from t0 (another device of the owner renamed «home») lands now.
    await d1.personalApply(withHost(localAtT0, 'home', { label: 'home-renamed' }));
    assert.equal(hostById(d1.vault, 'g2')?.port, undefined, `${id}: the stale merge reverted g2 here`);
    assert.deepEqual(marksOf(d1, id), ['added:hosts:g1', 'changed:hosts:g2']);
    const result = await d1.round(id);
    assert.equal(result.status, 'pulled', `${id}: ${JSON.stringify(result)}`);
    assert.equal(result.otherDevice, undefined, `${id}: nothing to ask — no device of the owner changed them`);
    assert.equal(hostById(d1.vault, 'g2')?.port, 2202, `${id}: Ivan's edit is back here`);
    assert.equal(hostById(d1.vault, 'g1'), undefined, `${id}: Ivan's deletion holds`);
    assert.equal(hostById(d1.vault, 'home')?.label, 'home-renamed', `${id}: the personal change itself stays`);
    assert.deepEqual(d1.marks(id), []);
    assert.deepEqual(d1.summary(), []);
    assert.equal(JSON.stringify(cloud.payload), file, `${id}: the project file is untouched`);
    assert.equal(cloud.uploads, uploads);
    assert.equal((await ivan.round(id)).status, 'unchanged');
    assert.equal(hostById(ivan.vault, 'g2')?.port, 2202);
    assert.equal((await d1.round(id)).status, 'unchanged');
  }
});

test('loss-2 (3.22): only an exact undo of this device\'s last pull is undone — a real change from another device is still held and asked about; a teammate\'s new host still comes back; an old write is forgotten', async () => {
  const { cloud, d1, ivan } = await infraPair();
  ivan.vault = { ...withHost(ivan.vault, 'i2', { port: 2202 }), hosts: [...withHost(ivan.vault, 'i2', { port: 2202 }).hosts, host('i5', INFRA)] };
  assert.equal((await ivan.round(P2)).status, 'pushed');
  const localAtT0 = clone(d1.vault);
  assert.equal((await d1.round(P2)).status, 'pulled');
  // The laptop changed i2 itself (port 2299), on top of the old version; it never saw i5.
  await d1.personalApply(withHost(localAtT0, 'i2', { port: 2299 }));
  assert.deepEqual(marksOf(d1, P2), ['changed:hosts:i2', 'removed:hosts:i5']);
  const result = await d1.round(P2);
  assert.deepEqual(reportOf(result), ['changed:hosts:i2', 'removed:hosts:i5']);
  assert.equal(hostById(d1.vault, 'i2')?.port, 2299, 'held: what arrived stays here');
  assert.ok(hostById(d1.vault, 'i5'), 'the new host of the colleague is back');
  assert.equal(fileHost(cloud, 'i2')?.port, 2202, 'and the file keeps the colleague\'s version');
  assert.deepEqual(marksOf(d1, P2), ['changed:hosts:i2']);
  // The pure part: a write older than the TTL is forgotten; a chain keeps its first version.
  d1.activate();
  const item = (hash: string) => new Map([['hosts:h', { kind: 'hosts' as const, id: 'h', hash: hash.repeat(64), label: 'h', item: {} }]]);
  const none = new Map();
  assert.ok(marksModule.noteProjectWrites(P2, item('a'), item('b'), 1_000));
  assert.ok(marksModule.noteProjectWrites(P2, item('b'), item('c'), 2_000));
  assert.deepEqual(marksModule.readProjectWrites(P2, 3_000).filter((write) => write.id === 'h').map((write) => `${write.from?.[0]}>${write.to?.[0]}`), ['a>c']);
  assert.ok(marksModule.noteProjectWrites(P2, item('c'), none, 4_000));
  assert.deepEqual(marksModule.readProjectWrites(P2, 5_000).filter((write) => write.id === 'h').map((write) => `${write.from?.[0]}>${write.to}`), ['a>null']);
  assert.deepEqual(marksModule.readProjectWrites(P2, 4_000 + marksModule.PROJECT_WRITES_TTL_MS).filter((write) => write.id === 'h'), []);
});

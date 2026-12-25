/**
 * The removal in the project (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.13, 10.2 A3b): R4-1 … R4-17, PSYNC-7.
 *
 * Every "device" runs the real project round (teamSyncRound.ts) with the
 * real slice rules, space state, marks and removal journal (projects/*), the
 * real metadata cache (`meta_cache_v1`), the real config and agreement of
 * each project, the real apply (teamSyncApply.ts, compare-and-set of 3.23)
 * and the real vault backup service of the main process (in a temp dir).
 * «Удалить у всех» is the real `guardDeleteFromProject` (the window 7.3
 * answered). Only the project managers and the clouds are fakes, one fake
 * bucket per project; the fake manager does what CloudSyncManager does
 * around a project file: `clowderMeta` off before a merge and composed
 * before encryption (with the journal's removals), the last line
 * (`withoutRemovedItems`), and after the deletions are computed the marked
 * duplicates `clowder-r4:<hash>` (`withMarkedRemovalDeletions`). A device
 * on Clowder 1.0.0 uploads by references and loses `clowderMeta`. Personal
 * sync between two devices of one person is the wrapped apply
 * (`withPersonalApplyMarks`) of the other device's vault (10.1).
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

import type { Host, Identity, ProxyProfile, SSHKey } from '../../domain/models.ts';
import type { CloudProvider, SyncPayload, SyncResult } from '../../domain/sync.ts';
import type { TeamSyncApplyResult, TeamSyncLocalData } from '../../domain/teamSync.ts';
import type { SyncVaultChannel } from '../../domain/syncVault.ts';
import type { CredentialIdLists, ProjectCredentialKind } from '../../domain/projectSpaces.ts';
import type {
  TeamSyncApplyContext,
  TeamSyncRoundEnvironment,
  TeamSyncRoundManager,
  TeamSyncRunOptions,
  TeamSyncRunResult,
  TeamSyncTrigger,
} from './teamSyncRound.ts';
import type { SpaceDialogModel } from './projects/projectSpaceGuard.ts';

// ---------------------------------------------------------------------------
// One localStorage and one backup service per device (switched per call)
// ---------------------------------------------------------------------------

let storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
    setItem: (key: string, value: string) => {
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
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clowder-removals-test-'));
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
    dispatchEvent: () => true,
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
const clowder = await import('../../domain/clowderProjects.ts');
const storageKeys = await import('../../infrastructure/config/storageKeys.ts');
const teamSyncConfig = await import('../../infrastructure/services/teamSyncConfig.ts');
const localVaultBackups = await import('../localVaultBackups.ts');
const { applyTeamSyncResult } = await import('./teamSyncApply.ts');
const { runTeamSyncRound, runTeamSyncWith, runTeamKeyRotationPushWith, TeamSyncSkippedError } = await import('./teamSyncRound.ts');
const { withProjectApplyContext } = await import('./projects/projectSyncEnvironment.ts');
const { projectTeamSyncStateFor, voidAllProjectAgreementsForRestore } = await import('./projects/projectTeamSyncState.ts');
const spaceState = await import('./projects/projectSpaceState.ts');
const { teamSliceRulesForChannel } = await import('./projects/teamSliceRules.ts');
const otherDevice = await import('./projects/projectOtherDevice.ts');
const marksModule = await import('./projects/projectOtherDeviceMarks.ts');
const projectMeta = await import('./projects/projectMeta.ts');
const removals = await import('./projects/projectRemovals.ts');
const { guardDeleteFromProject, guardMove, guardPick, guardSave } = await import('./projects/projectSpaceGuard.ts');

const FREEDOM = 'Freedom';
const INFRA = 'Infra';
const TEAM = 'team' as const;
const P2 = 'pinfrastructure2' as const;
type ProjectId = typeof TEAM | typeof P2;
const ENC = 'enc:v1:djEwQVDWRdug3rd4g+FQA0GciphertextOfAnotherDevice==';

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
const listKey = (id: ProjectId) => `clowder_project_local_v1:${id}::space_members_v1`;
const journalKey = (id: ProjectId) => `clowder_project_local_v1:${id}::removals_v1`;
const MIGRATION_KEY = 'clowder_project_local_v1:team::migration_v1';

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

const identity = (id: string, extra: Partial<Identity> = {}): Identity => ({
  id,
  label: id,
  username: 'deploy',
  authMethod: 'password',
  password: `pass-${id}`,
  created: 1,
  ...extra,
} as Identity);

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
const hostById = (data: { hosts: Host[] } | null | undefined, id: string) => data?.hosts.find((item) => item.id === id);
const keyById = (data: { keys?: SSHKey[] } | null | undefined, id: string) => data?.keys?.find((item) => item.id === id);
const outcome = (promise: Promise<unknown>) => promise.then((value) => value, (error: unknown) => error);

// ---------------------------------------------------------------------------
// Clouds and devices
// ---------------------------------------------------------------------------

interface Cloud {
  version: number;
  payload: SyncPayload | null;
  uploads: number;
  writer: string | null;
}

const newCloud = (): Cloud => ({ version: 0, payload: null, uploads: 0, writer: null });

type Removals = NonNullable<Parameters<TeamSyncRoundManager['syncAllProviders']>[1]>['removals'];

/** One device: its vault, its own localStorage and backups, a fake manager per project. */
class Device {
  readonly storage = new Map<string, string>();
  readonly backups = newBackupService();
  readonly anchors = new Map<ProjectId, number>();
  readonly bases = new Map<ProjectId, SyncPayload | null>();
  readonly inspected = new Map<ProjectId, unknown>();
  /** The upload sent its removals as the round asked (the last call). */
  lastRemovals: Removals | null = null;
  lastAsked: SpaceDialogModel[] = [];
  /** Runs once, inside this device's upload, before the PUT (another device's upload lands first). */
  beforeUpload: (() => Promise<void>) | null = null;

  constructor(
    readonly name: string,
    readonly clouds: Partial<Record<ProjectId, Cloud>>,
    public vault: TeamSyncLocalData,
    lists: Partial<Record<ProjectId, Partial<CredentialIdLists>>> = {},
    /** Clowder 1.0.0: Freedom by references, no `clowderMeta`, no journal. */
    readonly old = false,
  ) {
    this.storage.set(clowder.CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, JSON.stringify(REGISTRY));
    for (const id of Object.keys(clouds) as ProjectId[]) {
      this.storage.set(CHANNELS[id].teamSyncConfigStorageKey as string, JSON.stringify({ groupPath: GROUPS[id], joinDisabled: false }));
      if (old) continue;
      const members = lists[id] ?? {};
      this.storage.set(listKey(id), JSON.stringify({
        v: 1, keys: members.keys ?? [], identities: members.identities ?? [], proxyProfiles: members.proxyProfiles ?? [],
      }));
      if (id === TEAM) this.storage.set(MIGRATION_KEY, JSON.stringify({ v: 1, at: 1, copies: 0, skipped: 0 }));
    }
    if (!clouds[TEAM]) this.storage.set(storageKeys.STORAGE_KEY_TEAM_SYNC_CONFIG, JSON.stringify({ groupPath: null, joinDisabled: true }));
  }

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
    const viewBase = (base: SyncPayload | null): SyncPayload | null => {
      const groupPath = teamSync.readTeamGroupPathFromPayload(base);
      if (!base || !groupPath) return base;
      const stripped = clowder.withoutClowderMeta(base);
      const space = spaceState.readProjectSpaceSnapshot(channel);
      return space
        ? projectSpaces.projectFileView(stripped, spaceState.projectScopeFor(space, groupPath))
        : teamSync.projectTeamPayload(stripped, groupPath);
    };
    return {
      getState: () => ({ providers: { s3: { status: 'connected', config: { bucket: id } } }, syncState: 'IDLE', securityState: 'UNLOCKED' }),
      loadSyncBase: async () => viewBase(clone(device.bases.get(id) ?? null)),
      inspectProviderRemote: async () => {
        if (!cloud.payload) return { remoteChanged: false, remoteFile: null, payload: null };
        const payload = clone(cloud.payload);
        if (!device.old) {
          device.inspected.set(id, clowder.readClowderMetaField(payload) ?? null);
          projectMeta.noteInspectedProjectFile(channel, payload, { writerDeviceId: cloud.writer, ownDeviceId: device.name });
        }
        return {
          remoteChanged: cloud.version !== (device.anchors.get(id) ?? 0),
          remoteFile: { meta: { version: cloud.version, updatedAt: cloud.version } } as never,
          payload,
        };
      },
      commitRemoteInspection: async (_provider, remoteFile, payload) => {
        device.bases.set(id, clone(payload));
        device.anchors.set(id, (remoteFile as unknown as { meta: { version: number } }).meta.version);
      },
      syncAllProviders: async (payload, opts) => {
        device.lastRemovals = opts?.removals ?? null;
        const results = new Map<CloudProvider, SyncResult>();
        const groupPath = groupOf();
        if (!groupPath) throw new Error('Team group is not configured');
        if (device.beforeUpload) {
          const run = device.beforeUpload;
          device.beforeUpload = null;
          await run();
          device.activate();
        }
        const base = device.bases.get(id) ?? null;
        let out: SyncPayload = clone(payload);
        let merged = false;
        let mergedWith: SyncPayload | null = null;
        const metaFiles: unknown[] = [device.inspected.get(id) ?? null];
        if (cloud.payload && cloud.version !== (device.anchors.get(id) ?? 0) && opts?.conflictActionOverride !== 'upload-local') {
          const remoteRaw = clone(cloud.payload);
          teamSync.assertTeamPayloadMatchesGroup(remoteRaw, groupPath);
          metaFiles.push(clowder.readClowderMetaField(remoteRaw) ?? null);
          const sides = teamSync.prepareTeamMergeSides(
            base,
            healPoisonedSecretsForMerge(clowder.withoutClowderMeta(out), remoteRaw, base),
            healPoisonedSecretsForMerge(clowder.withoutClowderMeta(remoteRaw), out, base),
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
        // CloudSyncManager.decorateOutgoingPayload.
        const space = spaceState.readProjectSpaceSnapshot(channel);
        let meta: ReturnType<typeof projectMeta.composeProjectOutgoingMeta> = null;
        if (device.old) {
          out = teamSync.projectTeamPayload(out, groupPath);
        } else {
          const scope = space ? spaceState.projectScopeFor(space, groupPath) : { groupPath };
          let view = space
            ? projectSpaces.projectOutgoingPayload(out, scope, [
                space.project.members,
                projectSpaces.credentialIdsOf(base),
                projectSpaces.credentialIdsOf(mergedWith),
              ])
            : teamSync.projectTeamPayload(out, groupPath);
          if (space && opts?.removals?.exclude.length) view = projectSpaces.withoutRemovedItems(view, opts.removals.exclude, scope);
          meta = projectMeta.composeProjectOutgoingMeta(channel, {
            deviceId: device.name, files: metaFiles, payload: view, removals: opts?.removals?.outgoing ?? [],
          });
          out = meta ? { ...view, clowderMeta: meta } as SyncPayload : view;
        }
        const mergedOut = clone(out);
        out = withSyncReliabilityMeta(out, base, { deviceId: device.name, now: Date.now() });
        // CloudSyncManager.finalizeOutgoingPayload (3.13 п. 3).
        if (!device.old) {
          out = projectSpaces.withMarkedRemovalDeletions(out, (out as { clowderMeta?: { removed?: [] } }).clowderMeta?.removed ?? []);
        }
        cloud.version += 1;
        cloud.payload = clone(out);
        cloud.uploads += 1;
        cloud.writer = device.name;
        device.anchors.set(id, cloud.version);
        device.bases.set(id, clone(out));
        if (meta) {
          projectMeta.noteUploadedProjectMeta(channel, meta, out);
          device.inspected.set(id, meta);
        }
        results.set('s3', { success: true, provider: 's3', action: merged ? 'merge' : 'upload', ...(merged ? { mergedPayload: mergedOut } : {}) });
        return results;
      },
    };
  }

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
      ...(this.old ? {} : {
        otherDeviceMarks: () => otherDevice.createProjectMarksAccess(id),
        checkFileMeta: (payload: SyncPayload) => projectMeta.checkProjectFileMeta(channel, payload),
        removals: () => removals.createProjectRemovalsAccess(id, id),
      }),
      ...overrides,
    };
  }

  readonly applyResult = (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => applyTeamSyncResult(result, {
    buildPreApplyPayload: () => ({ ...clone(this.vault), syncedAt: Date.now() } as SyncPayload),
    importVaultData: (json) => {
      this.vault = JSON.parse(json) as TeamSyncApplyResult;
    },
    currentHosts: this.vault.hosts,
    translateProtectiveBackupFailure: (message) => message,
    context,
  });

  round(id: ProjectId, trigger: TeamSyncTrigger = 'auto', extra: Partial<TeamSyncRunOptions> = {}): Promise<TeamSyncRunResult> {
    this.activate();
    return runTeamSyncWith(withProjectApplyContext({
      trigger,
      getLocalData: () => this.vault,
      applyResult: this.applyResult,
      ...extra,
    }, CHANNELS[id]), this.env(id));
  }

  /** A round on another machine: not serialized with this process's rounds. */
  roundElsewhere(id: ProjectId, trigger: TeamSyncTrigger = 'auto'): Promise<TeamSyncRunResult> {
    this.activate();
    return runTeamSyncRound(withProjectApplyContext({
      trigger,
      getLocalData: () => this.vault,
      applyResult: this.applyResult,
    }, CHANNELS[id]), this.env(id));
  }

  rotationPush(id: ProjectId): Promise<TeamSyncRunResult> {
    this.activate();
    return runTeamKeyRotationPushWith(withProjectApplyContext({
      getLocalData: () => this.vault,
      applyResult: this.applyResult,
    }, CHANNELS[id]), this.env(id));
  }

  async personalApply(incoming: TeamSyncLocalData): Promise<void> {
    this.activate();
    const payload = { ...clone(incoming), syncedAt: Date.now() } as SyncPayload;
    await otherDevice.withPersonalApplyMarks({ payload, readVault: () => this.vault }, async () => {
      this.vault = marksModule.vaultAfterPersonalApply(this.vault, stripSyncPayloadEncryptedCredentials(payload));
    });
  }

  /**
   * «Удалить» in the keychain or the proxy profiles: the real
   * `guardDeleteFromProject` on this device, the window 7.3 answered «Удалить
   * у всех». `writeFails`: the vault write does not land (storage full).
   */
  async deleteInProject(kind: ProjectCredentialKind, itemId: string, options: { writeFails?: boolean } = {}) {
    this.activate();
    const device = this;
    const asked: SpaceDialogModel[] = [];
    const result = await guardDeleteFromProject({
      data: () => clone(device.vault),
      projects: () => spaceState.readProjectSpaces(),
      projectName: (projectId) => (projectId === TEAM ? FREEDOM : INFRA),
      ask: async (model) => {
        asked.push(model);
        return 'confirm';
      },
      write: {
        keys: (next) => { device.vault = { ...device.vault, keys: next }; },
        identities: (next) => { device.vault = { ...device.vault, identities: next }; },
        proxyProfiles: (next) => { device.vault = { ...device.vault, proxyProfiles: next }; },
        snippets: (next) => { device.vault = { ...device.vault, snippets: next }; },
      },
      addMembers: (projectId, add) => spaceState.addProjectSpaceMembers(projectId as ProjectId, add),
      addCopies: () => true,
      readCopies: () => ({}),
      notifyPersonalCopy: () => {},
      knownRemovals: (projectId) => removals.readKnownProjectRemovals(projectId as ProjectId, projectId as ProjectId),
      writeRemoval: async (_before, next) => {
        device.vault = clone(next);
        return !options.writeFails;
      },
      addRemovals: (projectId, entries) => removals.addProjectRemovals(projectId, entries),
      now: () => Date.now(),
    }, { kind, id: itemId });
    this.lastAsked = asked;
    return result;
  }

  journal(id: ProjectId): Array<{ kind: string; id: string; pushed: boolean; hash: string }> {
    const raw = this.storage.get(journalKey(id));
    return raw ? (JSON.parse(raw) as { entries: Array<{ kind: string; id: string; pushed: boolean; hash: string }> }).entries : [];
  }

  list(id: ProjectId): CredentialIdLists {
    return JSON.parse(this.storage.get(listKey(id)) ?? '{"keys":[],"identities":[],"proxyProfiles":[]}') as CredentialIdLists;
  }
}

const removedRecords = (cloud: Cloud) =>
  ((cloud.payload as { clowderMeta?: { removed?: Array<{ kind: string; id: string; hash: string; by: string }> } } | null)
    ?.clowderMeta?.removed ?? []).map(({ kind, id, hash, by }) => ({ kind, id, hash, by }));
const markedDeletions = (cloud: Cloud) =>
  (cloud.payload?.syncMeta?.deletions ?? []).filter((record) => String(record.deviceId ?? '').startsWith('clowder-r4:'));
const hashOfKey = (item: SSHKey) => projectSpaces.projectItemHash('keys', item);

/** «Infra» shared by the owner and Ivan: i1 and i2 on the key k-infra, i3 on the proxy «office». */
async function infraPair(extra: { ivanVault?: Partial<TeamSyncLocalData> } = {}) {
  const cloud = newCloud();
  const owner = new Device('owner', { [P2]: cloud }, vault({
    hosts: [
      host('i1', INFRA, { identityFileId: 'k-infra', authMethod: 'key' } as Partial<Host>),
      host('i2', INFRA, { identityFileId: 'k-infra', authMethod: 'key' } as Partial<Host>),
      host('i3', INFRA, { proxyProfileId: 'office' }),
      host('home', 'Private'),
    ],
    keys: [key('k-infra'), key('k-home')],
    proxyProfiles: [proxy('office', 'office')],
  }), { [P2]: { keys: ['k-infra'], proxyProfiles: ['office'] } });
  const ivan = new Device('ivan', { [P2]: cloud }, vault({ hosts: [host('ivan-home', 'Private')], ...(extra.ivanVault ?? {}) }));
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal((await ivan.round(P2)).status, 'pulled');
  assert.equal((await ivan.round(P2)).status, 'unchanged');
  assert.equal((await owner.round(P2)).status, 'unchanged');
  assert.ok(keyById(ivan.vault, 'k-infra'), 'Ivan has the project key');
  return { cloud, owner, ivan };
}

// ---------------------------------------------------------------------------
// R4-1 … R4-4
// ---------------------------------------------------------------------------

test('R4-1 the removal reaches another member on 1.1, with the cascade there; the file has the `removed` record with the hash and the marked syncMeta.deletions record', async () => {
  const { cloud, owner, ivan } = await infraPair();
  const removedHash = hashOfKey(keyById(owner.vault, 'k-infra') as SSHKey);
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  const window73 = owner.lastAsked.find((model) => model.kind === 'deleteInProject');
  assert.ok(window73 && window73.kind === 'deleteInProject', 'the window 7.3 was asked');
  assert.deepEqual(window73.hosts.sort(), ['i1', 'i2'], 'it names the project hosts that use the key');
  assert.equal(keyById(owner.vault, 'k-infra'), undefined, 'removed here');
  assert.equal(hostById(owner.vault, 'i1')?.identityFileId, undefined, 'the cascade here');
  assert.deepEqual(owner.journal(P2).map((entry) => [entry.kind, entry.id, entry.hash, entry.pushed]), [['keys', 'k-infra', removedHash, false]]);

  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined, 'gone from the file');
  assert.deepEqual(removedRecords(cloud), [{ kind: 'keys', id: 'k-infra', hash: removedHash, by: 'owner' }]);
  assert.deepEqual(markedDeletions(cloud).map((record) => [record.entityType, record.id, record.deviceId]), [
    ['keys', 'k-infra', `clowder-r4:${removedHash}`],
  ], 'the marked duplicate replaced the manager\'s own record');
  assert.deepEqual(owner.lastRemovals?.outgoing.map((record) => record.id), ['k-infra']);
  assert.deepEqual(owner.journal(P2).map((entry) => entry.pushed), [true], 'the upload carried it');
  assert.equal(owner.list(P2).keys.includes('k-infra'), false, 'no longer listed');

  // Ivan (1.1, agreed): removed there too, with the cascade on his hosts.
  assert.equal((await ivan.round(P2)).status, 'pulled');
  assert.equal(keyById(ivan.vault, 'k-infra'), undefined, 'removed at the receiver');
  assert.equal(hostById(ivan.vault, 'i1')?.identityFileId, undefined);
  assert.equal(hostById(ivan.vault, 'i2')?.identityFileId, undefined);
  assert.equal(ivan.list(P2).keys.includes('k-infra'), false);
  // The next rounds: nothing comes back, the owner's journal entry goes once the file shows it delivered.
  assert.equal((await owner.round(P2)).status, 'unchanged');
  assert.deepEqual(owner.journal(P2), [], 'delivered: the entry went (3.13 п. 10)');
  assert.equal((await ivan.round(P2)).status, 'unchanged');
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined);
  assert.equal(removedRecords(cloud).length, 1, 'the record stays while the key is not in the file');
});

test('R4-2 a teammate uploaded between the removal and the round → the remover\'s pull does not bring K back', async () => {
  const { cloud, owner, ivan } = await infraPair();
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.map((item) => (item.id === 'i3' ? { ...item, port: 2203 } : item)) };
  assert.equal((await ivan.round(P2)).status, 'pushed');
  assert.ok(keyById(cloud.payload, 'k-infra'), 'Ivan\'s upload still carried K');
  const result = await owner.round(P2);
  assert.equal(result.status, 'pulled');
  assert.equal(result.pushedAfterPull, true);
  assert.equal(keyById(owner.vault, 'k-infra'), undefined, 'the pull did not bring K back (3.13 п. 4)');
  assert.equal(hostById(owner.vault, 'i3')?.port, 2203, 'Ivan\'s edit came in');
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined, 'the removal went out');
  assert.equal(removedRecords(cloud).length, 1);
  assert.equal((await ivan.round(P2)).status, 'pulled');
  assert.equal(keyById(ivan.vault, 'k-infra'), undefined);
});

test('R4-3 a teammate changed K before the removal went out → K comes back to the remover with a notice, the journal entry goes', async () => {
  const { cloud, owner, ivan } = await infraPair();
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  ivan.vault = { ...ivan.vault, keys: ivan.vault.keys.map((item) => (item.id === 'k-infra' ? { ...item, label: 'k-infra (Ivan)' } : item)) };
  assert.equal((await ivan.round(P2)).status, 'pushed');
  const result = await owner.round(P2);
  assert.notEqual(result.status, 'skipped');
  assert.deepEqual(result.removalNotices?.map((notice) => [notice.what, notice.id]), [['returned', 'k-infra']]);
  assert.equal(keyById(owner.vault, 'k-infra')?.label, 'k-infra (Ivan)', 'the edit wins: K is back');
  assert.deepEqual(owner.journal(P2), [], 'the entry went');
  assert.equal(keyById(cloud.payload, 'k-infra')?.label, 'k-infra (Ivan)');
  assert.deepEqual(removedRecords(cloud), [], 'no removal was sent');
  // A3b fix («удаление отменяется», decision: the cascade goes back too): the hosts keep the key, here, in the file, at Ivan's.
  for (const id of ['i1', 'i2']) {
    assert.equal(hostById(owner.vault, id)?.identityFileId, 'k-infra', `${id}: the cascade was taken back`);
    assert.equal(hostById(owner.vault, id)?.authMethod, 'key');
    assert.equal(hostById(cloud.payload as never, id)?.identityFileId, 'k-infra', `${id}: no cascade went out`);
  }
  assert.equal((await ivan.round(P2)).status, 'unchanged');
  assert.equal(hostById(ivan.vault, 'i1')?.identityFileId, 'k-infra', 'Ivan\'s hosts keep the key he edited');
  owner.activate();
  assert.deepEqual(removals.readProjectRemovals(P2).notices, [], 'reported: the notice was taken away');
  assert.equal((await owner.round(P2)).removalNotices, undefined, 'told once');
});

test('R4-4 the receiver changed K (agreed) → K stays and goes back, the `removed` record goes', async () => {
  const { cloud, owner, ivan } = await infraPair();
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal(removedRecords(cloud).length, 1);
  // Ivan had changed K before he pulled the removal.
  ivan.vault = { ...ivan.vault, keys: ivan.vault.keys.map((item) => (item.id === 'k-infra' ? { ...item, label: 'k-infra (edited)' } : item)) };
  const result = await ivan.round(P2);
  assert.equal(result.status, 'pulled');
  assert.equal(result.pushedAfterPull, true, 'his version went back');
  assert.equal(keyById(ivan.vault, 'k-infra')?.label, 'k-infra (edited)', 'it stays here');
  assert.equal(keyById(cloud.payload, 'k-infra')?.label, 'k-infra (edited)');
  assert.deepEqual(removedRecords(cloud), [], 'the record went');
  assert.deepEqual(markedDeletions(cloud), [], 'and its marked duplicate');
  // The remover: the edit wins, K comes back with a notice.
  const back = await owner.round(P2);
  assert.deepEqual(back.removalNotices?.map((notice) => [notice.what, notice.id]), [['returned', 'k-infra']]);
  assert.equal(keyById(owner.vault, 'k-infra')?.label, 'k-infra (edited)');
  assert.deepEqual(owner.journal(P2), []);
});

// ---------------------------------------------------------------------------
// R4-5 … R4-8
// ---------------------------------------------------------------------------

test('R4-5 after a restore: the same hash → removed; another hash → an N5 item, «Взять версию проекта» removes it', async () => {
  const { cloud, owner, ivan } = await infraPair();
  ivan.vault = { ...ivan.vault, identities: [identity('id-ops')] };
  // A second listed key so both cases run in one project.
  owner.vault = { ...owner.vault, keys: [...owner.vault.keys, key('k-two')] };
  owner.activate();
  spaceState.addProjectSpaceMembers(P2, { keys: ['k-two'] });
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal((await ivan.round(P2)).status, 'pulled');
  // Ivan restores a backup: his record is void (P4f); k-two is an older version there.
  ivan.activate();
  voidAllProjectAgreementsForRestore();
  ivan.vault = { ...ivan.vault, keys: ivan.vault.keys.map((item) => (item.id === 'k-two' ? { ...item, label: 'k-two (old backup)' } : item)) };
  // Meanwhile the owner removes both keys.
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  assert.equal(await owner.deleteInProject('keys', 'k-two'), 'deleted');
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.deepEqual(removedRecords(cloud).map((record) => record.id).sort(), ['k-infra', 'k-two']);

  const uploads = cloud.uploads;
  const asked = await outcome(ivan.round(P2, 'manual'));
  assert.ok(asked instanceof TeamSyncSkippedError && asked.reason === 'joinNeedsConfirmation', `N5 (got ${String(asked)})`);
  const conflict = (asked as InstanceType<typeof TeamSyncSkippedError>).joinConflict;
  assert.deepEqual(conflict?.removedInProject?.map((item) => [item.kind, item.id, item.label]), [['keys', 'k-two', 'k-two (old backup)']]);
  assert.deepEqual(conflict?.changedItems, { keys: 1 });
  assert.equal(cloud.uploads, uploads, 'nothing sent before the answer');
  // «Взять версию проекта»: k-two goes here; k-infra (the same hash) went without a question.
  const taken = await ivan.round(P2, 'manual', { teamTake: { groupPath: INFRA } });
  assert.notEqual(taken.status, 'skipped');
  assert.equal(keyById(ivan.vault, 'k-infra'), undefined, 'the same hash: removed');
  assert.equal(keyById(ivan.vault, 'k-two'), undefined, 'another hash, «Взять версию проекта»: removed');
  assert.equal(keyById(cloud.payload, 'k-two'), undefined, 'and not sent back');
});

test('R4-6 K came back to the remover by personal sync with the same hash → removed again, never sent', async () => {
  const { cloud, owner } = await infraPair();
  const before = clone(owner.vault);
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  // Another device of the owner (an older personal merge) brings the key back unchanged.
  await owner.personalApply({ ...clone(owner.vault), keys: before.keys });
  assert.ok(keyById(owner.vault, 'k-infra'), 'back here');
  const result = await owner.round(P2);
  assert.notEqual(result.status, 'skipped');
  assert.equal(keyById(owner.vault, 'k-infra'), undefined, 'removed again');
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined, 'not sent');
  assert.equal(removedRecords(cloud).length, 1, 'the removal went out');
  assert.deepEqual(otherDevice.readOtherDeviceSummary(), [], 'no question «с другого устройства»');
});

test('R4-7 K came back with another hash → the entry goes; later K disappears by personal sync → no removal, it comes back from the file', async () => {
  const { cloud, owner } = await infraPair();
  const before = clone(owner.vault);
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  await owner.personalApply({
    ...clone(owner.vault),
    keys: before.keys.map((item) => (item.id === 'k-infra' ? { ...item, label: 'k-infra (other device)' } : item)),
  });
  const result = await owner.round(P2);
  assert.deepEqual(result.removalNotices?.map((notice) => [notice.what, notice.id]), [['returned', 'k-infra']]);
  assert.deepEqual(owner.journal(P2), [], 'the entry went: the edit wins');
  assert.ok(keyById(cloud.payload, 'k-infra'), 'nothing was removed in the project');
  // Later the key disappears here through personal sync: an absence, not a removal.
  await owner.personalApply({ ...clone(owner.vault), keys: owner.vault.keys.filter((item) => item.id !== 'k-infra') });
  assert.equal(keyById(owner.vault, 'k-infra'), undefined);
  await owner.round(P2);
  assert.ok(keyById(owner.vault, 'k-infra'), 'back from the file');
  assert.ok(keyById(cloud.payload, 'k-infra'), 'still in the file');
  assert.deepEqual(removedRecords(cloud), []);
});

test('R4-8 the vault write fails (storage full) → no journal entry; nothing is removed for anyone', async () => {
  const { cloud, owner, ivan } = await infraPair();
  assert.equal(await owner.deleteInProject('keys', 'k-infra', { writeFails: true }), 'failed');
  assert.ok(owner.lastAsked.some((model) => model.kind === 'notice' && model.reason === 'storageFull'), 'the user is told');
  assert.deepEqual(owner.journal(P2), [], 'no entry');
  // The round takes K back from the file (an absence is no removal, P1-K).
  await owner.round(P2);
  assert.ok(keyById(owner.vault, 'k-infra'), 'back from the file');
  assert.ok(keyById(cloud.payload, 'k-infra'));
  assert.deepEqual(removedRecords(cloud), []);
  await ivan.round(P2);
  assert.ok(keyById(ivan.vault, 'k-infra'), 'Ivan keeps it');
});

// ---------------------------------------------------------------------------
// R4-9 … R4-12
// ---------------------------------------------------------------------------

test('R4-9 Ivan (1.0.0) uploaded without clowderMeta; the offline device B removes K by the marked record and does not send it back', async () => {
  const cloud = newCloud();
  const shared = {
    hosts: [host('f1', FREEDOM, { identityFileId: 'k1', authMethod: 'key' } as Partial<Host>), host('f2', FREEDOM)],
    keys: [key('k1')],
  };
  const owner = new Device('owner', { [TEAM]: cloud }, vault(clone(shared)), { [TEAM]: { keys: ['k1'] } });
  const b = new Device('b', { [TEAM]: cloud }, vault(), {});
  const ivan = new Device('ivan', { [TEAM]: cloud }, vault(), {}, true);
  assert.equal((await owner.round(TEAM)).status, 'pushed');
  assert.equal((await b.round(TEAM)).status, 'pulled');
  assert.equal((await ivan.round(TEAM)).status, 'pulled');
  assert.ok(keyById(b.vault, 'k1') && keyById(ivan.vault, 'k1'));
  // The owner removes k1 (f1 loses it); B is offline.
  assert.equal(await owner.deleteInProject('keys', 'k1'), 'deleted');
  assert.equal((await owner.round(TEAM)).status, 'pushed');
  // Ivan on 1.0.0 pulls (keeps his k1: 1.0.0 never removes keys) and uploads an edit: clowderMeta is lost.
  assert.equal((await ivan.round(TEAM)).status, 'pulled');
  assert.ok(keyById(ivan.vault, 'k1'), '1.0.0 keeps the key, unused');
  ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.map((item) => (item.id === 'f2' ? { ...item, port: 2002 } : item)) };
  assert.equal((await ivan.round(TEAM)).status, 'pushed');
  assert.equal((cloud.payload as { clowderMeta?: unknown }).clowderMeta, undefined, 'the 1.0.0 upload lost clowderMeta');
  assert.equal(markedDeletions(cloud).length, 1, 'but carried the marked record');
  // B comes back online: the marked record removes k1 there, nothing goes back.
  const result = await b.round(TEAM);
  assert.notEqual(result.status, 'skipped');
  assert.equal(keyById(b.vault, 'k1'), undefined, 'removed by the marked record');
  assert.equal(hostById(b.vault, 'f2')?.port, 2002);
  assert.equal(keyById(cloud.payload, 'k1'), undefined, 'not sent back');
});

test('R4-10 a removal that arrives in the manager\'s merge during this device\'s upload → applied; the next round does not send K', async () => {
  const { cloud, owner, ivan } = await infraPair();
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  // Ivan edits i3; the owner's removal lands between his check and his upload.
  ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.map((item) => (item.id === 'i3' ? { ...item, port: 2203 } : item)) };
  ivan.beforeUpload = async () => {
    assert.equal((await owner.roundElsewhere(P2)).status, 'pushed');
  };
  const result = await ivan.round(P2);
  assert.equal(result.status, 'pushed');
  assert.equal(result.mergedTeamChanges, true, 'the manager merged the removal in');
  assert.equal(keyById(ivan.vault, 'k-infra'), undefined, 'applied here');
  assert.equal(hostById(ivan.vault, 'i1')?.identityFileId, undefined, 'with the cascade');
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined);
  assert.equal(hostById(cloud.payload as never, 'i3')?.port, 2203, 'Ivan\'s edit went out');
  const uploads = cloud.uploads;
  await ivan.round(P2);
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined, 'the next round does not send K');
  assert.ok(cloud.uploads >= uploads);
});

test('R4-11 a `removed` record for an id that is personal here → not removed; a project host\'s reference offers only «Снять ссылку»', async () => {
  const { cloud, owner, ivan } = await infraPair();
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal((await ivan.round(P2)).status, 'pulled');
  // Ivan restores a backup made before the removal: K is back here, personal (the list does not have it).
  ivan.activate();
  voidAllProjectAgreementsForRestore();
  ivan.vault = {
    ...ivan.vault,
    keys: [...ivan.vault.keys, key('k-infra')],
    hosts: ivan.vault.hosts.map((item) => (item.id === 'i1' ? { ...item, identityFileId: 'k-infra', authMethod: 'key' } as Host : item)),
  };
  assert.equal(ivan.list(P2).keys.includes('k-infra'), false);
  const uploads = cloud.uploads;
  const asked = await outcome(ivan.round(P2, 'manual', { teamMerge: { groupPath: INFRA } }));
  assert.ok(asked instanceof TeamSyncSkippedError && asked.reason === 'foreignCredentials', `foreignCredentials (got ${String(asked)})`);
  const reference = (asked as InstanceType<typeof TeamSyncSkippedError>).foreignReferences?.[0];
  assert.equal(reference?.targetId, 'k-infra');
  assert.equal(reference?.removed, true);
  assert.deepEqual(reference?.actions, ['unlink'], 'only «Снять ссылку»');
  assert.ok(keyById(ivan.vault, 'k-infra'), 'the personal key is never removed');
  assert.equal(cloud.uploads, uploads, 'nothing sent');
  // «Снять ссылку»: the host goes without it, the key stays personal here.
  const unlinked = await ivan.round(P2, 'manual', {
    teamMerge: { groupPath: INFRA },
    teamForeign: { groupPath: INFRA, action: 'unlink' },
  });
  assert.notEqual(unlinked.status, 'skipped');
  assert.equal(hostById(ivan.vault, 'i1')?.identityFileId, undefined);
  assert.ok(keyById(ivan.vault, 'k-infra'));
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined, 'never shared again');
});

test('R4-12 a concurrent host edit that references the removed K → a dangling reference, a warning, the round goes on; the cascade at the receiver', async () => {
  const { cloud, owner, ivan } = await infraPair();
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  // Ivan edits i1 (still on K); the owner's removal lands while his upload is in flight.
  ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.map((item) => (item.id === 'i1' ? { ...item, port: 2201 } : item)) };
  ivan.beforeUpload = async () => {
    assert.equal((await owner.roundElsewhere(P2)).status, 'pushed');
  };
  assert.equal((await ivan.round(P2)).status, 'pushed');
  assert.equal(hostById(cloud.payload as never, 'i1')?.identityFileId, 'k-infra', 'Ivan\'s version of i1 went into the file, still on K');
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined);
  assert.equal(keyById(ivan.vault, 'k-infra'), undefined, 'the receiver removed K');
  assert.equal(hostById(ivan.vault, 'i1')?.identityFileId, undefined, 'the cascade at the receiver');
  // The owner (with an edit of his own to send): a dangling reference, a warning, not a stop.
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.map((item) => (item.id === 'i2' ? { ...item, port: 2202 } : item)) };
  const result = await owner.round(P2);
  assert.notEqual(result.status, 'skipped');
  assert.equal(hostById(owner.vault, 'i1')?.port, 2201);
  assert.ok(result.danglingReferences?.some((reference) => reference.targetId === 'k-infra'), 'warned');
  // Ivan sends his cleaned i1; everyone ends without the reference.
  await ivan.round(P2);
  await owner.round(P2);
  assert.equal(hostById(cloud.payload as never, 'i1')?.identityFileId, undefined);
  assert.equal(hostById(owner.vault, 'i1')?.identityFileId, undefined);
});

// ---------------------------------------------------------------------------
// R4-13 … R4-17, PSYNC-7
// ---------------------------------------------------------------------------

test('R4-13 the manager\'s unmarked records for keys are not counted', async () => {
  const { cloud, ivan } = await infraPair();
  // A file without k-infra and with an unmarked deletion record of it (1.0.0 writes one whenever a key stops being used).
  const file = clone(cloud.payload) as SyncPayload;
  file.keys = file.keys.filter((item) => item.id !== 'k-infra');
  file.hosts = file.hosts.map((item) => ({ ...item, identityFileId: undefined }) as Host);
  file.syncMeta = {
    ...(file.syncMeta as NonNullable<SyncPayload['syncMeta']>),
    deletions: [{ entityType: 'keys', id: 'k-infra', deletedAt: Date.now(), deviceId: 'device-on-100' }],
  };
  delete (file as { clowderMeta?: unknown }).clowderMeta;
  file.syncedAt += 10;
  cloud.payload = file;
  cloud.version += 1;
  cloud.writer = 'device-on-100';
  const result = await ivan.round(P2);
  assert.notEqual(result.status, 'skipped');
  assert.ok(keyById(ivan.vault, 'k-infra'), 'not removed: no removal record');
  assert.ok(keyById(cloud.payload, 'k-infra'), 'and carried back into the file (P1-K)');
});

test('R4-14 the upload after a change of the project key does not bring K back', async () => {
  const { cloud, owner } = await infraPair();
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  // The key changed (the base is the file before the removal): the re-upload.
  const pushed = await owner.rotationPush(P2);
  assert.equal(pushed.status, 'pushed');
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined, 'not carried from the base');
  assert.equal(removedRecords(cloud).length, 1, 'the removal went with it');
  assert.equal(markedDeletions(cloud).length, 1);
});

test('R4-15 personal uses and an unreadable secret → K becomes personal, it is not removed', async () => {
  const { cloud, owner, ivan } = await infraPair();
  // Ivan's personal host uses the project key, whose secret his session cannot read.
  ivan.vault = {
    ...ivan.vault,
    hosts: [...ivan.vault.hosts, host('ivan-box', 'Private', { identityFileId: 'k-infra', authMethod: 'key' } as Partial<Host>)],
    keys: ivan.vault.keys.map((item) => (item.id === 'k-infra' ? { ...item, privateKey: ENC } : item)),
  };
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  assert.equal((await owner.round(P2)).status, 'pushed');
  const result = await ivan.round(P2);
  assert.notEqual(result.status, 'skipped', `the round goes on (${JSON.stringify(result)})`);
  assert.deepEqual(result.removalNotices?.map((notice) => [notice.what, notice.id]), [['keptPersonal', 'k-infra']]);
  assert.ok(keyById(ivan.vault, 'k-infra'), 'not removed');
  assert.equal(hostById(ivan.vault, 'ivan-box')?.identityFileId, 'k-infra', 'the personal host keeps it');
  assert.equal(hostById(ivan.vault, 'i1')?.identityFileId, undefined, 'the project hosts lose it');
  assert.equal(ivan.list(P2).keys.includes('k-infra'), false, 'no longer the project\'s');
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined, 'never sent back');
});

test('R4-16 removing a personal copy is local only', async () => {
  const { cloud, owner } = await infraPair();
  const copy = projectSpaces.copyId('personal', 'k-infra');
  owner.vault = {
    ...owner.vault,
    keys: [...owner.vault.keys, { ...key('k-infra'), id: copy }],
    hosts: owner.vault.hosts.map((item) => (item.id === 'home' ? { ...item, identityFileId: copy } : item)),
  };
  assert.equal(await owner.deleteInProject('keys', copy), 'notProject', 'a personal item: the upstream deletion');
  assert.equal(owner.lastAsked.length, 0, 'no window 7.3');
  assert.deepEqual(owner.journal(P2), [], 'no journal entry');
  owner.vault = { ...owner.vault, keys: owner.vault.keys.filter((item) => item.id !== copy) };
  const uploads = cloud.uploads;
  await owner.round(P2);
  assert.equal(cloud.uploads, uploads, 'nothing for the project');
  assert.ok(keyById(owner.vault, 'k-infra'), 'the project key is not touched');
  assert.deepEqual(removedRecords(cloud), []);
});

test('R4-17 a host removed and sent by D2 came back to D2 by personal sync with the same hash → removed again, not sent as new', async () => {
  const { cloud, owner, ivan } = await infraPair();
  const stale = clone(owner.vault);
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.filter((item) => item.id !== 'i2') };
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal(hostById(cloud.payload as never, 'i2'), undefined);
  assert.deepEqual(owner.journal(P2).map((entry) => [entry.kind, entry.id, entry.pushed]), [['hosts', 'i2', true]], 'the upload\'s removal is in the journal (3.13 п. 16)');
  // A stale personal merge of the owner's other device brings i2 back.
  await owner.personalApply(stale);
  assert.ok(hostById(owner.vault, 'i2'), 'back here');
  const result = await owner.round(P2);
  assert.notEqual(result.status, 'skipped');
  assert.equal(hostById(owner.vault, 'i2'), undefined, 'removed again');
  assert.equal(hostById(cloud.payload as never, 'i2'), undefined, 'not sent as new');
  assert.deepEqual(otherDevice.readOtherDeviceSummary(), [], 'nothing asked');
  await ivan.round(P2);
  assert.equal(hostById(ivan.vault, 'i2'), undefined);
});

test('PSYNC-7 a removal by R4 on D2 (a member) reached D1 by personal sync first → D1 took K back, D2 removed it again; in the end K is in neither the file nor either device', async () => {
  const cloud = newCloud();
  const shared = {
    hosts: [host('i1', INFRA, { identityFileId: 'k-infra', authMethod: 'key' } as Partial<Host>), host('i2', INFRA)],
    keys: [key('k-infra')],
  };
  const d1 = new Device('d1', { [P2]: cloud }, vault(clone(shared)), { [P2]: { keys: ['k-infra'] } });
  const d2 = new Device('d2', { [P2]: cloud }, vault(clone(shared)), { [P2]: { keys: ['k-infra'] } });
  assert.equal((await d1.round(P2)).status, 'pushed');
  assert.notEqual((await d2.round(P2)).status, 'skipped');
  assert.equal((await d1.round(P2)).status, 'unchanged');
  // D2 removes K; personal sync carries that to D1 before D2's round.
  assert.equal(await d2.deleteInProject('keys', 'k-infra'), 'deleted');
  await d1.personalApply(clone(d2.vault));
  assert.equal(keyById(d1.vault, 'k-infra'), undefined);
  // D1's round: an absence (3.22): K comes back from the file.
  await d1.round(P2);
  assert.ok(keyById(d1.vault, 'k-infra'), 'D1 took K back');
  assert.ok(keyById(cloud.payload, 'k-infra'));
  // Personal sync brings it back to D2: D2 removes it again and sends the removal.
  await d2.personalApply(clone(d1.vault));
  assert.ok(keyById(d2.vault, 'k-infra'));
  assert.notEqual((await d2.round(P2)).status, 'skipped');
  assert.equal(keyById(d2.vault, 'k-infra'), undefined, 'D2 removed it again');
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined);
  // D1 receives the removal.
  await d1.round(P2);
  assert.equal(keyById(d1.vault, 'k-infra'), undefined, 'D1 removed it by the record');
  assert.equal(hostById(d1.vault, 'i1')?.identityFileId, undefined);
  assert.equal((await d2.round(P2)).status, 'unchanged');
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined, 'in the end: not in the file');
});

// ---------------------------------------------------------------------------
// A3b: more of 3.13
// ---------------------------------------------------------------------------

test('A3b (3.13 п. 2, edge case 55): removing a project proxy profile cascades only in the project; a personal host gets a personal copy first', async () => {
  const { cloud, owner, ivan } = await infraPair();
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.map((item) => (item.id === 'home' ? { ...item, proxyProfileId: 'office' } : item)) };
  assert.equal(await owner.deleteInProject('proxyProfiles', 'office'), 'deleted');
  const copy = projectSpaces.copyId('personal', 'office');
  assert.equal(hostById(owner.vault, 'home')?.proxyProfileId, copy, 'the personal host switched to its personal copy');
  assert.ok(owner.vault.proxyProfiles?.some((item) => item.id === copy));
  assert.equal(hostById(owner.vault, 'i3')?.proxyProfileId, undefined, 'the project host lost it');
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal(cloud.payload?.proxyProfiles?.some((item) => item.id === 'office'), false);
  assert.equal(cloud.payload?.proxyProfiles?.some((item) => item.id === copy), false, 'the personal copy never leaves');
  await ivan.round(P2);
  assert.equal(ivan.vault.proxyProfiles?.some((item) => item.id === 'office'), false, 'removed for the member');
  assert.equal(hostById(ivan.vault, 'i3')?.proxyProfileId, undefined);
});

test('A3b (3.13 п. 10, P4f): a restore takes every journal away; the window 7.2 names a removed key and offers only «Снять ссылку»', async () => {
  const { owner } = await infraPair();
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  assert.equal(owner.journal(P2).length, 1);
  owner.activate();
  const known = removals.readKnownProjectRemovals(P2, P2);
  assert.ok(known.has('keys:k-infra'), 'known as removed here (7.2)');
  voidAllProjectAgreementsForRestore();
  assert.deepEqual(owner.journal(P2), [], 'the restore took it away');
});

test('A3b (3.13 п. 1): a round in this window waits while a removal is being written (staleData)', async () => {
  const { owner } = await infraPair();
  owner.activate();
  let release!: () => void;
  const writing = removals.trackProjectRemoval(() => new Promise<void>((resolve) => { release = resolve; }));
  assert.deepEqual(await owner.round(P2), { status: 'skipped', reason: 'staleData' });
  release();
  await writing;
  assert.notEqual((await owner.round(P2)).status, 'skipped');
});


// ---------------------------------------------------------------------------
// A3b fix (verification of A3b): the cancelled removal's cascade, a skipped
// round, a copy removed in the project offered again
// ---------------------------------------------------------------------------

test('A3b fix (3.13 п. 3): a cancelled removal takes back its cascade only where the host is unchanged; a skipped round keeps the notice and the undo', async () => {
  const { cloud, owner, ivan } = await infraPair();
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  // After the removal the owner edits i2 (it stays as edited), and a project host gets a personal key (the round stops).
  owner.vault = {
    ...owner.vault,
    hosts: owner.vault.hosts.map((item) => {
      if (item.id === 'i2') return { ...item, port: 2222 };
      if (item.id === 'i3') return { ...item, identityFileId: 'k-home', authMethod: 'key' } as Host;
      return item;
    }),
  };
  ivan.vault = { ...ivan.vault, keys: ivan.vault.keys.map((item) => (item.id === 'k-infra' ? { ...item, label: 'k-infra (Ivan)' } : item)) };
  assert.equal((await ivan.round(P2)).status, 'pushed');

  const stopped = await owner.round(P2);
  assert.deepEqual([stopped.status, stopped.reason], ['skipped', 'foreignCredentials']);
  assert.equal(stopped.removalNotices, undefined, 'a skipped round reports nothing');
  assert.deepEqual(owner.journal(P2), [], 'the entry went in the plan');
  owner.activate();
  const pending = removals.readProjectRemovals(P2).notices;
  assert.deepEqual(pending.map((notice) => [notice.what, notice.id]), [['returned', 'k-infra']], 'the notice waits, with the undo');
  assert.ok((pending[0].unlinked ?? []).some((undo) => undo.kind === 'hosts' && undo.id === 'i1'));
  assert.equal(hostById(owner.vault, 'i1')?.identityFileId, undefined, 'nothing written by the skipped round');

  // The personal key off the project host: the next round reports the notice and takes the cascade back.
  owner.vault = {
    ...owner.vault,
    hosts: owner.vault.hosts.map((item) => (item.id === 'i3' ? { ...item, identityFileId: undefined, authMethod: 'password' } as Host : item)),
  };
  const result = await owner.round(P2);
  assert.notEqual(result.status, 'skipped');
  assert.deepEqual(result.removalNotices?.map((notice) => [notice.what, notice.id, notice.byName ?? null]), [['returned', 'k-infra', null]]);
  assert.equal(keyById(owner.vault, 'k-infra')?.label, 'k-infra (Ivan)');
  assert.equal(hostById(owner.vault, 'i1')?.identityFileId, 'k-infra', 'i1 unchanged since the cascade: restored');
  assert.equal(hostById(owner.vault, 'i2')?.identityFileId, undefined, 'i2 edited since: stays as edited');
  assert.equal(hostById(owner.vault, 'i2')?.port, 2222);
  assert.equal(hostById(cloud.payload as never, 'i1')?.identityFileId, 'k-infra');
  owner.activate();
  assert.deepEqual(removals.readProjectRemovals(P2).notices, [], 'reported: taken away');
  assert.equal((await owner.round(P2)).removalNotices, undefined);
});

/** The guard of this device on its vault (the windows answered «confirm»). */
function guardEnv(device: Device, asked: SpaceDialogModel[]) {
  return {
    data: () => clone(device.vault),
    projects: () => spaceState.readProjectSpaces(),
    projectName: (projectId: string) => (projectId === TEAM ? FREEDOM : INFRA),
    ask: async (model: SpaceDialogModel) => {
      asked.push(model);
      return 'confirm' as const;
    },
    write: {
      keys: (next: SSHKey[]) => { device.vault = { ...device.vault, keys: next }; },
      identities: (next: Identity[]) => { device.vault = { ...device.vault, identities: next }; },
      proxyProfiles: (next: ProxyProfile[]) => { device.vault = { ...device.vault, proxyProfiles: next }; },
      snippets: (next: TeamSyncLocalData['snippets']) => { device.vault = { ...device.vault, snippets: next }; },
    },
    addMembers: (projectId: string, add: Partial<CredentialIdLists>) => spaceState.addProjectSpaceMembers(projectId as ProjectId, add),
    addCopies: () => true,
    readCopies: () => ({}),
    notifyPersonalCopy: () => {},
    knownRemovals: (projectId: string) => removals.readKnownProjectRemovals(projectId as ProjectId, projectId as ProjectId),
    now: () => Date.now(),
  };
}

test('A3b fix (7.2, 3.6 п. 6, 3.13): a personal key whose project copy was removed is never added again — the pick, the save, the move and the round offer only «Снять ссылку»', async () => {
  const { cloud, owner, ivan } = await infraPair();
  owner.vault = { ...owner.vault, hosts: [...owner.vault.hosts, host('i4', INFRA)] };
  owner.activate();
  const copy = await guardPick(guardEnv(owner, []) as never, { space: P2, kind: 'keys', id: 'k-home' });
  assert.ok(copy && copy !== 'k-home', 'the first «Добавить в проект» made the copy');
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.map((item) => (item.id === 'i4' ? { ...item, identityFileId: copy, authMethod: 'key' } as Host : item)) };
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal((await ivan.round(P2)).status, 'pulled');
  assert.equal(await owner.deleteInProject('keys', copy as string), 'deleted');
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal((await owner.round(P2)).status, 'unchanged');
  assert.deepEqual(owner.journal(P2), [], 'delivered: only the cached `removed` record knows it now');
  const noCopy = () => {
    assert.equal(keyById(owner.vault, copy as string), undefined, 'no copy made');
    assert.equal(owner.list(P2).keys.includes(copy as string), false, 'nothing listed');
  };

  // The pick (the editor, the menu «Добавить в проект…»): the window 7.2 «удалён в проекте», never «Добавить».
  owner.activate();
  let asked: SpaceDialogModel[] = [];
  assert.equal(await guardPick(guardEnv(owner, asked) as never, { space: P2, kind: 'keys', id: 'k-home' }), null);
  assert.deepEqual(asked.map((model) => model.kind), ['removedInProject']);
  const window72 = asked[0];
  assert.ok(window72.kind === 'removedInProject' && window72.items[0].label === 'k-home', 'it names the key the user picked');
  noCopy();

  // The save of a project host that references it: «Снять ссылку».
  asked = [];
  const saved = await guardSave(guardEnv(owner, asked) as never, {
    space: P2, sourceKind: 'hosts', item: { ...host('i4', INFRA), identityFileId: 'k-home', authMethod: 'key' } as Host, before: host('i4', INFRA),
  });
  assert.deepEqual(asked.map((model) => model.kind), ['removedInProject']);
  assert.equal((saved as Host | null)?.identityFileId, undefined, 'the reference is removed');
  noCopy();

  // A personal host on that key moved into the project: «Снять ссылку», then the move.
  asked = [];
  const moved = host('home', 'Private', { identityFileId: 'k-home', authMethod: 'key' } as Partial<Host>);
  const inTarget = await guardMove(guardEnv(owner, asked) as never, { hosts: [moved], targetGroupPath: INFRA });
  assert.ok(inTarget, 'moved');
  assert.deepEqual(asked.map((model) => model.kind), ['removedInProject', 'move']);
  assert.equal(inTarget({ ...moved, group: INFRA }).identityFileId, undefined, 'the moved host lost the reference');
  noCopy();

  // The round: a project host on the personal key (written past the editors) — «Снять ссылку» only.
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.map((item) => (item.id === 'i4' ? { ...item, identityFileId: 'k-home', authMethod: 'key' } as Host : item)) };
  const refused = await outcome(owner.round(P2, 'manual'));
  assert.ok(refused instanceof TeamSyncSkippedError && refused.reason === 'foreignCredentials', `foreignCredentials (got ${String(refused)})`);
  const reference = (refused as InstanceType<typeof TeamSyncSkippedError>).foreignReferences?.find((entry) => entry.targetId === 'k-home');
  assert.equal(reference?.removed, true);
  assert.deepEqual(reference?.actions, ['unlink'], 'no «Добавить в проект»');
  const unlinked = await owner.round(P2, 'manual', { teamForeign: { groupPath: INFRA, action: 'unlink' } });
  assert.notEqual(unlinked.status, 'skipped');
  assert.equal(hostById(owner.vault, 'i4')?.identityFileId, undefined);
  assert.ok(keyById(owner.vault, 'k-home'), 'the personal key stays');
  assert.equal(keyById(cloud.payload, copy as string), undefined, 'never shared again');
  assert.equal(keyById(cloud.payload, 'k-home'), undefined);
  noCopy();
});

// ---------------------------------------------------------------------------
// A3b fix r2: a mixed question — a reference to a removed item and an addable one
// ---------------------------------------------------------------------------

type ForeignRow = [string, string[] | undefined, boolean | undefined];
const foreignRows = (skipped: unknown): ForeignRow[] =>
  ((skipped as { foreignReferences?: Array<{ targetId: string; actions?: string[]; removed?: boolean }> }).foreignReferences ?? [])
    .map((reference): ForeignRow => [reference.targetId, reference.actions, reference.removed]);
const keysWithSecret = (data: { keys?: SSHKey[] } | null | undefined, secret: string) =>
  (data?.keys ?? []).filter((item) => item.privateKey === secret).map((item) => item.id);

test('A3b fix r2 (3.13 п. 7, 3.6 п. 6, R4-11): a mixed question — a removed id that is personal here and an addable personal key — «Добавить в проект» never copies or sends the removed key; with «снять ссылки на удалённые» it unlinks it and adds the other in one answer', async () => {
  const { cloud, owner, ivan } = await infraPair({ ivanVault: { keys: [key('ivan-z')] } });
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal((await ivan.round(P2)).status, 'pulled');
  // Ivan restores a backup made before the removal: k-infra is personal here, i1 uses it; i2 uses his personal ivan-z.
  ivan.activate();
  voidAllProjectAgreementsForRestore();
  ivan.vault = {
    ...ivan.vault,
    keys: [...ivan.vault.keys, key('k-infra')],
    hosts: ivan.vault.hosts.map((item) => (item.id === 'i1' ? { ...item, identityFileId: 'k-infra', authMethod: 'key' } as Host
      : item.id === 'i2' ? { ...item, identityFileId: 'ivan-z', authMethod: 'key' } as Host : item)),
  };
  const merge = { teamMerge: { groupPath: INFRA } };
  const asked = await outcome(ivan.round(P2, 'manual', merge));
  assert.ok(asked instanceof TeamSyncSkippedError && asked.reason === 'foreignCredentials', `foreignCredentials (got ${String(asked)})`);
  assert.deepEqual(foreignRows(asked), [['k-infra', ['unlink'], true], ['ivan-z', ['addToProject', 'unlink'], false]]);
  const uploads = cloud.uploads;
  const keysBefore = ivan.vault.keys.map((item) => item.id);
  const removedCopy = projectSpaces.projectCopyId(P2, 'k-infra', hashOfKey(key('k-infra')));

  // «Добавить в проект» alone: the removed key is never copied, listed or sent; its reference is asked about again.
  const partial = await outcome(ivan.round(P2, 'manual', { ...merge, teamForeign: { groupPath: INFRA, action: 'addToProject' } }));
  assert.ok(partial instanceof TeamSyncSkippedError && partial.reason === 'foreignCredentials', `foreignCredentials (got ${String(partial)})`);
  assert.deepEqual(foreignRows(partial), [['k-infra', ['unlink'], true]], 'only «Снять ссылку» for the removed key');
  assert.deepEqual(ivan.vault.keys.map((item) => item.id), keysBefore, 'nothing written by the skipped round');
  assert.equal(ivan.list(P2).keys.includes(removedCopy), false, 'no copy of the removed key is listed');
  assert.equal(ivan.list(P2).keys.includes('k-infra'), false);
  assert.equal(cloud.uploads, uploads, 'nothing sent');
  assert.deepEqual(keysWithSecret(cloud.payload, 'PRIVATE-k-infra'), [], 'the removed secret is not in the file');

  // The answer of the settings window for a mixed question: the removed references go, the rest is added — one step.
  const answered = await ivan.round(P2, 'manual', { ...merge, teamForeign: { groupPath: INFRA, action: 'addToProject', unlinkRemoved: true } });
  assert.notEqual(answered.status, 'skipped');
  assert.equal(hostById(ivan.vault, 'i1')?.identityFileId, undefined, 'the removed key\'s reference is removed');
  assert.notEqual(hostById(ivan.vault, 'i1')?.authMethod, 'key');
  const ivanCopy = hostById(ivan.vault, 'i2')?.identityFileId;
  assert.ok(ivanCopy && ivanCopy !== 'ivan-z', 'i2 is on the project copy of ivan-z');
  assert.equal(keyById(cloud.payload, ivanCopy)?.privateKey, 'PRIVATE-ivan-z');
  assert.equal(hostById(cloud.payload as never, 'i2')?.identityFileId, ivanCopy);
  assert.equal(hostById(cloud.payload as never, 'i1')?.identityFileId, undefined);
  assert.ok(keyById(ivan.vault, 'k-infra'), 'the personal key stays here');
  assert.deepEqual(keysWithSecret(cloud.payload, 'PRIVATE-k-infra'), [], 'never shared again');
  assert.equal(ivan.list(P2).keys.includes(removedCopy), false);
  assert.equal(ivan.list(P2).keys.includes('k-infra'), false);
});

test('A3b fix r2 (7.2, 3.13): a mixed question — a personal key whose project copy was removed and an addable personal key — «Добавить в проект» never makes the removed copy again; the host keeps its key until it is unlinked', async () => {
  const { cloud, owner, ivan } = await infraPair();
  owner.vault = { ...owner.vault, keys: [...owner.vault.keys, key('k-z')], hosts: [...owner.vault.hosts, host('i4', INFRA), host('i5', INFRA)] };
  owner.activate();
  const copy = await guardPick(guardEnv(owner, []) as never, { space: P2, kind: 'keys', id: 'k-home' });
  assert.ok(copy && copy !== 'k-home');
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.map((item) => (item.id === 'i4' ? { ...item, identityFileId: copy, authMethod: 'key' } as Host : item)) };
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal((await ivan.round(P2)).status, 'pulled');
  assert.equal(await owner.deleteInProject('keys', copy as string), 'deleted');
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal((await owner.round(P2)).status, 'unchanged');
  assert.deepEqual(owner.journal(P2), [], 'delivered: only the cached `removed` record knows it now');
  // Written past the editors: i4 on the personal k-home (its copy was removed), i5 on the personal k-z.
  owner.vault = {
    ...owner.vault,
    hosts: owner.vault.hosts.map((item) => (item.id === 'i4' ? { ...item, identityFileId: 'k-home', authMethod: 'key' } as Host
      : item.id === 'i5' ? { ...item, identityFileId: 'k-z', authMethod: 'key' } as Host : item)),
  };
  const asked = await outcome(owner.round(P2, 'manual'));
  assert.ok(asked instanceof TeamSyncSkippedError && asked.reason === 'foreignCredentials', `foreignCredentials (got ${String(asked)})`);
  assert.deepEqual(foreignRows(asked), [['k-home', ['unlink'], true], ['k-z', ['addToProject', 'unlink'], false]]);
  const uploads = cloud.uploads;

  const partial = await outcome(owner.round(P2, 'manual', { teamForeign: { groupPath: INFRA, action: 'addToProject' } }));
  assert.ok(partial instanceof TeamSyncSkippedError && partial.reason === 'foreignCredentials', `foreignCredentials (got ${String(partial)})`);
  assert.deepEqual(foreignRows(partial), [['k-home', ['unlink'], true]], 'asked again: only «Снять ссылку»');
  assert.equal(keyById(owner.vault, copy as string), undefined, 'the removed copy is not made again');
  assert.equal(owner.list(P2).keys.includes(copy as string), false, 'nor listed');
  assert.equal(hostById(owner.vault, 'i4')?.identityFileId, 'k-home', 'i4 keeps its key: nothing removed silently');
  assert.equal(cloud.uploads, uploads, 'nothing sent');
  assert.equal(owner.journal(P2).length, 0, 'no new removal');

  const answered = await owner.round(P2, 'manual', { teamForeign: { groupPath: INFRA, action: 'addToProject', unlinkRemoved: true } });
  assert.notEqual(answered.status, 'skipped');
  assert.equal(answered.removalNotices, undefined);
  assert.equal(hostById(owner.vault, 'i4')?.identityFileId, undefined, 'the reference the user agreed to remove');
  const zCopy = hostById(owner.vault, 'i5')?.identityFileId;
  assert.ok(zCopy && zCopy !== 'k-z' && zCopy !== copy);
  assert.equal(keyById(cloud.payload, zCopy)?.privateKey, 'PRIVATE-k-z');
  assert.equal(keyById(cloud.payload, copy as string), undefined, 'never shared again');
  assert.deepEqual(keysWithSecret(cloud.payload, 'PRIVATE-k-home'), []);
  assert.ok(keyById(owner.vault, 'k-home'), 'the personal key stays');
  assert.equal(owner.list(P2).keys.includes(copy as string), false);
});

test('A3b fix r2 (3.13 п. 3): a «returned» notice still pending (the upload after the pull failed), then the user removes K again → the old undo is dropped: the hosts stay unlinked, no stale notice', async () => {
  const { cloud, owner, ivan } = await infraPair();
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  ivan.vault = { ...ivan.vault, keys: ivan.vault.keys.map((item) => (item.id === 'k-infra' ? { ...item, label: 'k-infra (Ivan)' } : item)) };
  assert.equal((await ivan.round(P2)).status, 'pushed');
  // The owner's round pulls K back with i1/i2 restored; its upload then fails (the notice and its undo stay).
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.map((item) => (item.id === 'i3' ? { ...item, port: 2203 } : item)) };
  owner.beforeUpload = async () => { throw new Error('network down'); };
  const failed = await outcome(owner.round(P2));
  assert.ok(failed instanceof Error && failed.message === 'network down', `the upload failed (got ${String(failed)})`);
  assert.ok(keyById(owner.vault, 'k-infra'), 'K is back here');
  assert.equal(hostById(owner.vault, 'i1')?.identityFileId, 'k-infra', 'the cascade was taken back');
  owner.activate();
  assert.deepEqual(removals.readProjectRemovals(P2).notices.map((notice) => [notice.what, notice.id]), [['returned', 'k-infra']]);

  // The user removes K again: the new entry replaces the notice and its undo in the same write.
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  assert.equal(hostById(owner.vault, 'i1')?.identityFileId, undefined);
  owner.activate();
  assert.deepEqual(removals.readProjectRemovals(P2).notices, [], 'no stale notice or undo');
  assert.deepEqual(owner.journal(P2).map((entry) => [entry.kind, entry.id]), [['keys', 'k-infra']]);

  const result = await owner.round(P2);
  assert.notEqual(result.status, 'skipped');
  assert.equal(result.removalNotices, undefined, 'no «k-infra вернулся»: it was removed again');
  assert.equal(result.danglingReferences, undefined, 'no reference to the removed key is put back');
  for (const id of ['i1', 'i2']) {
    assert.equal(hostById(owner.vault, id)?.identityFileId, undefined, `${id} stays unlinked here`);
    assert.equal(hostById(cloud.payload as never, id)?.identityFileId, undefined, `${id} unlinked in the file`);
  }
  assert.equal(keyById(owner.vault, 'k-infra'), undefined);
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined, 'the removal went out');
  assert.deepEqual(removedRecords(cloud).map((record) => record.id), ['k-infra']);
  // Ivan: K and its references go with the cascade.
  assert.notEqual((await ivan.round(P2)).status, 'skipped');
  assert.equal(keyById(ivan.vault, 'k-infra'), undefined);
  assert.equal(hostById(ivan.vault, 'i1')?.identityFileId, undefined);
});

// ---------------------------------------------------------------------------
// A3b fix r3: a removed id brought along by what is added (the key of an identity, the identity of a proxy profile)
// ---------------------------------------------------------------------------

type ForeignRowVia = [string, string, string[] | undefined, boolean | undefined, string | undefined];
const foreignRowsVia = (skipped: unknown): ForeignRowVia[] =>
  ((skipped as { foreignReferences?: Array<{ sourceId: string; targetId: string; actions?: string[]; removed?: boolean; removedVia?: string }> })
    .foreignReferences ?? []).map((reference): ForeignRowVia => [reference.sourceId, reference.targetId, reference.actions, reference.removed, reference.removedVia]);
const proxyOn = (id: string, identityId: string): ProxyProfile => ({ ...proxy(id, id), config: { ...proxy(id, id).config, identityId } });

/**
 * The R4-11 setting: the owner removed k-infra; Ivan restored a backup made
 * before, so k-infra is personal here — and so are his identity ivan-id
 * (keyId k-infra) and his proxy profile ivan-proxy (identity ivan-id).
 */
async function removedKeyThroughDependencies() {
  const { cloud, owner, ivan } = await infraPair({ ivanVault: { keys: [key('ivan-z')] } });
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal((await ivan.round(P2)).status, 'pulled');
  ivan.activate();
  voidAllProjectAgreementsForRestore();
  ivan.vault = {
    ...ivan.vault,
    keys: [...ivan.vault.keys, key('k-infra')],
    identities: [...(ivan.vault.identities ?? []), identity('ivan-id', { authMethod: 'key', keyId: 'k-infra', password: undefined } as Partial<Identity>)],
    proxyProfiles: [...(ivan.vault.proxyProfiles ?? []), proxyOn('ivan-proxy', 'ivan-id')],
  };
  assert.equal(ivan.list(P2).keys.includes('k-infra'), false, 'personal here');
  return { cloud, owner, ivan };
}

test('A3b fix r3 (3.13 п. 7, 3.6 п. 6, 3.5, R4-11): a removed id that is personal here, brought along by a personal identity or proxy profile a project host uses → only «Снять ссылку»; «Добавить в проект» never copies, lists or sends the removed key', async () => {
  const { cloud, ivan } = await removedKeyThroughDependencies();
  ivan.vault = {
    ...ivan.vault,
    hosts: ivan.vault.hosts.map((item) => (item.id === 'i1' ? { ...item, proxyProfileId: 'ivan-proxy' }
      : item.id === 'i2' ? { ...item, identityId: 'ivan-id', authMethod: 'key' } as Host : item)),
  };
  const merge = { teamMerge: { groupPath: INFRA } };
  const asked = await outcome(ivan.round(P2, 'manual', merge));
  assert.ok(asked instanceof TeamSyncSkippedError && asked.reason === 'foreignCredentials', `foreignCredentials (got ${String(asked)})`);
  assert.deepEqual(foreignRowsVia(asked), [
    ['i1', 'ivan-proxy', ['unlink'], true, 'k-infra'],
    ['i2', 'ivan-id', ['unlink'], true, 'k-infra'],
  ], 'only «Снять ссылку», naming the removed key they bring along');
  const uploads = cloud.uploads;
  const removedCopy = projectSpaces.projectCopyId(P2, 'k-infra', hashOfKey(key('k-infra')));
  const nothingShared = (when: string) => {
    assert.deepEqual(keysWithSecret(cloud.payload, 'PRIVATE-k-infra'), [], `${when}: the removed secret is not in the file`);
    assert.deepEqual(keysWithSecret(ivan.vault, 'PRIVATE-k-infra'), ['k-infra'], `${when}: no copy of the removed key here`);
    assert.equal(ivan.list(P2).keys.includes(removedCopy), false, `${when}: nothing listed`);
    assert.equal(ivan.list(P2).keys.includes('k-infra'), false, when);
    assert.deepEqual(ivan.list(P2).identities ?? [], [], `${when}: no identity copy listed`);
    assert.deepEqual(ivan.list(P2).proxyProfiles, ['office'], `${when}: no proxy copy listed`);
  };
  nothingShared('asked');

  // «Добавить в проект» alone: nothing to add — asked again, nothing written, nothing sent.
  const partial = await outcome(ivan.round(P2, 'manual', { ...merge, teamForeign: { groupPath: INFRA, action: 'addToProject' } }));
  assert.ok(partial instanceof TeamSyncSkippedError && partial.reason === 'foreignCredentials', `foreignCredentials (got ${String(partial)})`);
  assert.deepEqual(foreignRowsVia(partial).map((row) => row[1]), ['ivan-proxy', 'ivan-id']);
  assert.equal(cloud.uploads, uploads, 'nothing sent');
  nothingShared('«Добавить в проект»');

  // With «снять ссылки на удалённые» (the settings window of a mixed question): the references go, nothing is added.
  const answered = await ivan.round(P2, 'manual', { ...merge, teamForeign: { groupPath: INFRA, action: 'addToProject', unlinkRemoved: true } });
  assert.notEqual(answered.status, 'skipped');
  assert.ok(!hostById(ivan.vault, 'i1')?.proxyProfileId, 'i1 lost the personal proxy');
  assert.ok(!hostById(ivan.vault, 'i2')?.identityId, 'i2 lost the personal identity');
  assert.ok(!hostById(cloud.payload as never, 'i2')?.identityId);
  assert.ok(!hostById(cloud.payload as never, 'i1')?.proxyProfileId);
  assert.ok(ivan.vault.identities?.some((item) => item.id === 'ivan-id' && item.keyId === 'k-infra'), 'the personal identity stays as it was');
  assert.equal((cloud.payload?.identities ?? []).some((item) => item.label === 'ivan-id'), false, 'the identity is not shared');
  nothingShared('«снять ссылки»');
  const after = await outcome(ivan.round(P2));
  assert.notEqual((after as { status?: string }).status, 'skipped', 'the round goes on');
  nothingShared('the next round');
});

test('A3b fix r3 (7.2, 3.13 п. 7, 3.15): the editor, the save and the move — a personal identity or proxy profile that brings a removed key opens «Ключ удалён в проекте» (naming the key), never «Добавить в проект»; no copy is made', async () => {
  const { cloud, ivan } = await removedKeyThroughDependencies();
  const noCopy = (when: string) => {
    assert.deepEqual(keysWithSecret(ivan.vault, 'PRIVATE-k-infra'), ['k-infra'], `${when}: no copy of the removed key`);
    assert.equal(ivan.vault.identities?.filter((item) => item.label === 'ivan-id').length, 1, `${when}: no identity copy`);
    assert.equal(ivan.vault.proxyProfiles?.filter((item) => item.label === 'ivan-proxy').length, 1, `${when}: no proxy copy`);
    assert.equal(ivan.list(P2).keys.length, 0, `${when}: nothing listed`);
    assert.deepEqual(ivan.list(P2).identities ?? [], []);
  };

  // The pick of the identity (the editor of a project host, the menu «Добавить в проект…»).
  let asked: SpaceDialogModel[] = [];
  assert.equal(await guardPick(guardEnv(ivan, asked) as never, { space: P2, kind: 'identities', id: 'ivan-id' }), null);
  assert.deepEqual(asked.map((model) => model.kind), ['removedInProject']);
  const window72 = asked[0];
  assert.ok(window72.kind === 'removedInProject');
  assert.deepEqual(window72.items.map((item) => [item.kind, item.label, item.via]), [['identities', 'ivan-id', 'k-infra']]);
  noCopy('pick identity');

  // The pick of the proxy profile (its identity, and that one's key).
  asked = [];
  assert.equal(await guardPick(guardEnv(ivan, asked) as never, { space: P2, kind: 'proxyProfiles', id: 'ivan-proxy' }), null);
  assert.deepEqual(asked.map((model) => model.kind), ['removedInProject']);
  noCopy('pick proxy');

  // The save of a project host on the identity: «Снять ссылку».
  asked = [];
  const saved = await guardSave(guardEnv(ivan, asked) as never, {
    space: P2, sourceKind: 'hosts', item: { ...host('i2', INFRA), identityId: 'ivan-id', authMethod: 'key' } as Host, before: host('i2', INFRA),
  });
  assert.deepEqual(asked.map((model) => model.kind), ['removedInProject']);
  assert.ok(saved, 'saved');
  assert.ok(!(saved as Host).identityId, 'the reference is removed');
  noCopy('save');

  // A personal host on the proxy profile moved into the project: «Снять ссылку», then the move.
  asked = [];
  const moved = host('ivan-home', 'Private', { proxyProfileId: 'ivan-proxy' });
  const inTarget = await guardMove(guardEnv(ivan, asked) as never, { hosts: [moved], targetGroupPath: INFRA });
  assert.ok(inTarget, 'moved');
  assert.deepEqual(asked.map((model) => model.kind), ['removedInProject', 'move']);
  assert.ok(!inTarget({ ...moved, group: INFRA }).proxyProfileId, 'the moved host lost the reference');
  noCopy('move');
  assert.deepEqual(keysWithSecret(cloud.payload, 'PRIVATE-k-infra'), []);
});

test('A3b fix r3 (3.13 п. 8, 3.5, 7.2): the personal copy the removal left (a host moved out of the project earlier) stands for the removed key — the pick, the move back and the round offer only «Снять ссылку»', async () => {
  const { cloud, owner, ivan } = await infraPair();
  // Ivan moves i1 out of the project: its key becomes his personal copy (3.7).
  ivan.activate();
  const out = await guardMove(guardEnv(ivan, []) as never, { hosts: [hostById(ivan.vault, 'i1') as Host], targetGroupPath: 'Private' });
  assert.ok(out);
  const personal = projectSpaces.copyId('personal', 'k-infra');
  ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.map((item) => (item.id === 'i1' ? out({ ...item, group: 'Private' }) : item)) };
  assert.equal(hostById(ivan.vault, 'i1')?.identityFileId, personal, 'on the personal copy');
  assert.equal(keyById(ivan.vault, personal)?.privateKey, 'PRIVATE-k-infra');
  assert.notEqual((await ivan.round(P2)).status, 'skipped');
  assert.notEqual((await owner.round(P2)).status, 'skipped');
  // The owner removes k-infra; Ivan's round removes it with the cascade, the personal copy stays.
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.notEqual((await ivan.round(P2)).status, 'skipped');
  assert.equal(keyById(ivan.vault, 'k-infra'), undefined);
  assert.ok(keyById(ivan.vault, personal), 'the personal copy stays (7.3)');

  // The pick: the window 7.2 «удалён в проекте».
  ivan.activate();
  let asked: SpaceDialogModel[] = [];
  assert.equal(await guardPick(guardEnv(ivan, asked) as never, { space: P2, kind: 'keys', id: personal }), null);
  assert.deepEqual(asked.map((model) => model.kind), ['removedInProject']);
  // i1 moved back into the project: «Снять ссылку», then the move; nothing copied.
  asked = [];
  const back = await guardMove(guardEnv(ivan, asked) as never, { hosts: [hostById(ivan.vault, 'i1') as Host], targetGroupPath: INFRA });
  assert.ok(back);
  assert.deepEqual(asked.map((model) => model.kind), ['removedInProject', 'move']);
  assert.equal(back({ ...(hostById(ivan.vault, 'i1') as Host), group: INFRA }).identityFileId, undefined);
  assert.deepEqual(keysWithSecret(ivan.vault, 'PRIVATE-k-infra'), [personal], 'no project copy of it');
  // The round: i1 back in the project on the personal copy (written past the editors) — only «Снять ссылку».
  ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.map((item) => (item.id === 'i1' ? { ...item, group: INFRA } : item)) };
  const refused = await outcome(ivan.round(P2, 'manual'));
  assert.ok(refused instanceof TeamSyncSkippedError && refused.reason === 'foreignCredentials', `foreignCredentials (got ${String(refused)})`);
  assert.deepEqual(foreignRowsVia(refused), [['i1', personal, ['unlink'], true, undefined]]);
  const answered = await outcome(ivan.round(P2, 'manual', { teamForeign: { groupPath: INFRA, action: 'addToProject' } }));
  assert.ok(answered instanceof TeamSyncSkippedError && answered.reason === 'foreignCredentials', 'asked again');
  assert.deepEqual(keysWithSecret(cloud.payload, 'PRIVATE-k-infra'), [], 'never shared again');
  assert.deepEqual(keysWithSecret(ivan.vault, 'PRIVATE-k-infra'), [personal]);
  assert.equal(ivan.list(P2).keys.length, 0);
});

test('A3b fix r3 (3.13, 7.2): the removal arrives while the window «Добавить в проект» is open — the answer still makes no copy of the removed key an identity brings along', async () => {
  const { cloud, ivan } = await removedKeyThroughDependencies();
  // The window was opened before this device knew the removal: knownRemovals answers empty until the user confirms.
  let known = false;
  const asked: SpaceDialogModel[] = [];
  const env = {
    ...guardEnv(ivan, asked),
    knownRemovals: (projectId: string) => (known
      ? removals.readKnownProjectRemovals(projectId as ProjectId, projectId as ProjectId)
      : new Map()),
    ask: async (model: SpaceDialogModel) => {
      asked.push(model);
      if (model.kind === 'addOne') known = true;
      return 'confirm' as const;
    },
  };
  assert.equal(await guardPick(env as never, { space: P2, kind: 'identities', id: 'ivan-id' }), null, 'nothing assigned');
  assert.deepEqual(asked.map((model) => model.kind), ['addOne', 'removedInProject']);
  const last = asked[1];
  assert.ok(last.kind === 'removedInProject' && last.items[0].via === 'k-infra', 'it names the removed key');
  assert.deepEqual(keysWithSecret(ivan.vault, 'PRIVATE-k-infra'), ['k-infra'], 'no copy made');
  assert.equal(ivan.list(P2).keys.length, 0, 'nothing listed');
  assert.deepEqual(ivan.list(P2).identities ?? [], []);
  assert.deepEqual(keysWithSecret(cloud.payload, 'PRIVATE-k-infra'), []);
});

// ---------------------------------------------------------------------------
// A3–A4 review fixes (removal): 1.0.0 members, the remover's own edit, a
// round that stops after the plan, group settings by path (п. 16)
// ---------------------------------------------------------------------------

/** Freedom: the owner (1.1, by list) with f1 on k1 and f2; B on 1.1; Ivan on Clowder 1.0.0. */
async function freedomWithIvanOnOld() {
  const cloud = newCloud();
  const shared = {
    hosts: [host('f1', FREEDOM, { identityFileId: 'k1', authMethod: 'key' } as Partial<Host>), host('f2', FREEDOM)],
    keys: [key('k1')],
  };
  const owner = new Device('owner', { [TEAM]: cloud }, vault(clone(shared)), { [TEAM]: { keys: ['k1'] } });
  const b = new Device('b', { [TEAM]: cloud }, vault(), {});
  const ivan = new Device('ivan', { [TEAM]: cloud }, vault(), {}, true);
  assert.equal((await owner.round(TEAM)).status, 'pushed');
  assert.equal((await b.round(TEAM)).status, 'pulled');
  assert.equal((await ivan.round(TEAM)).status, 'pulled');
  return { cloud, owner, b, ivan };
}

const cachedRemovedIds = (device: Device, id: ProjectId) => {
  device.activate();
  return (projectMeta.readProjectMetaCache(id, id).meta?.removed ?? []).map((record) => record.id);
};

const assertK1StaysRemoved = (cloud: Cloud, owner: Device, b: Device, ivan: Device) => {
  assert.equal(keyById(owner.vault, 'k1'), undefined, 'the owner: k1 stays removed');
  assert.equal(keyById(b.vault, 'k1'), undefined, 'B: k1 stays removed');
  assert.equal(keyById(cloud.payload, 'k1'), undefined, 'the file: no k1');
  assert.equal(hostById(cloud.payload as never, 'f1')?.port, 2201, 'Ivan\'s edit of f1 is in the file');
  assert.equal(hostById(cloud.payload as never, 'f1')?.identityFileId, undefined, 'the file\'s f1 has no reference to k1');
  assert.equal(hostById(ivan.vault, 'f1')?.port, 2201, 'Ivan keeps his edit');
  assert.equal(hostById(ivan.vault, 'f1')?.identityFileId, undefined, 'Ivan took the clean f1: 1.0.0 stops sending k1');
};

test('R4-12b (3.13 п. 13, № 69) Ivan (1.0.0) edited a host on K before he pulled the removal; his upload sends K again by that reference → K stays removed for everyone, his edit stays, the uploads stop', async () => {
  const { cloud, owner, b, ivan } = await freedomWithIvanOnOld();
  ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.map((item) => (item.id === 'f1' ? { ...item, port: 2201 } : item)) };
  assert.equal(await owner.deleteInProject('keys', 'k1'), 'deleted');
  assert.equal((await owner.round(TEAM)).status, 'pushed');
  await b.round(TEAM);
  await ivan.round(TEAM);
  assert.ok(keyById(cloud.payload, 'k1'), '1.0.0 sent k1 again: his f1 still uses it');
  assert.equal((cloud.payload as { clowderMeta?: unknown }).clowderMeta, undefined);
  for (let i = 0; i < 3; i += 1) {
    await owner.round(TEAM);
    await ivan.round(TEAM);
  }
  await owner.round(TEAM);
  await owner.round(TEAM); // two owner rounds in a row: the journal entry goes as delivered
  await ivan.round(TEAM);
  await owner.round(TEAM);
  await b.round(TEAM);
  await ivan.round(TEAM);
  await owner.round(TEAM);
  await b.round(TEAM);
  assertK1StaysRemoved(cloud, owner, b, ivan);
  const quiet = cloud.uploads;
  for (let i = 0; i < 2; i += 1) {
    await owner.round(TEAM);
    await b.round(TEAM);
    await ivan.round(TEAM);
  }
  assert.equal(cloud.uploads, quiet, 'no upload back and forth');
  assertK1StaysRemoved(cloud, owner, b, ivan);
});

test('R4-12c (3.13 п. 13, № 69) the removal is delivered (the journal entry gone) before Ivan (1.0.0, an unsent edit of a host on K) syncs → the cached record keeps K out, it stays removed for everyone', async () => {
  const { cloud, owner, b, ivan } = await freedomWithIvanOnOld();
  ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.map((item) => (item.id === 'f1' ? { ...item, port: 2201 } : item)) };
  assert.equal(await owner.deleteInProject('keys', 'k1'), 'deleted');
  assert.equal((await owner.round(TEAM)).status, 'pushed');
  await owner.round(TEAM);
  assert.deepEqual(owner.journal(TEAM), [], 'delivered: the journal entry went');
  await b.round(TEAM);
  assert.equal(keyById(b.vault, 'k1'), undefined, 'B removed it');
  await ivan.round(TEAM);
  assert.ok(keyById(cloud.payload, 'k1'), '1.0.0 sent k1 again: his f1 still uses it');
  await owner.round(TEAM);
  assert.deepEqual(cachedRemovedIds(owner, TEAM), ['k1'], 'the removed version itself in a 1.0.0 file keeps the cached record (п. 13)');
  assert.equal(keyById(owner.vault, 'k1'), undefined, 'not pulled back');
  assert.ok(removedRecords(cloud).some((record) => record.id === 'k1'), 'the owner\'s upload carries the record again');
  for (let i = 0; i < 3; i += 1) {
    await owner.round(TEAM);
    await b.round(TEAM);
    await ivan.round(TEAM);
  }
  assertK1StaysRemoved(cloud, owner, b, ivan);
  const quiet = cloud.uploads;
  for (let i = 0; i < 2; i += 1) {
    await owner.round(TEAM);
    await b.round(TEAM);
    await ivan.round(TEAM);
  }
  assert.equal(cloud.uploads, quiet, 'no upload back and forth');
  assertK1StaysRemoved(cloud, owner, b, ivan);
});

test('R4-9b (4.5, 3.13 п. 3, п. 11) Ivan (1.0.0) puts an edited K back on a host, later takes it off (1.0.0 drops the unused key) → the cached `removed` record went when K was back; nobody loses the edited K', async () => {
  const { cloud, owner, b, ivan } = await freedomWithIvanOnOld();
  assert.equal(await owner.deleteInProject('keys', 'k1'), 'deleted');
  assert.equal((await owner.round(TEAM)).status, 'pushed');
  assert.notEqual((await b.round(TEAM)).status, 'skipped');
  assert.equal(keyById(b.vault, 'k1'), undefined, 'B removed it (receiver)');
  await owner.round(TEAM);
  assert.deepEqual(owner.journal(TEAM), [], 'delivered');
  assert.equal((await ivan.round(TEAM)).status, 'pulled');
  assert.ok(keyById(ivan.vault, 'k1'), '1.0.0 keeps k1 (unused)');
  assert.deepEqual(cachedRemovedIds(b, TEAM), ['k1']);
  // Ivan (1.0.0) edits k1 and uses it on f2: it is in the file again, without clowderMeta.
  ivan.vault = {
    ...ivan.vault,
    keys: ivan.vault.keys.map((item) => (item.id === 'k1' ? { ...item, label: 'k1 (Ivan uses it again)' } : item)),
    hosts: ivan.vault.hosts.map((item) => (item.id === 'f2' ? { ...item, identityFileId: 'k1', authMethod: 'key' } as Host : item)),
  };
  assert.equal((await ivan.round(TEAM)).status, 'pushed');
  assert.equal((cloud.payload as { clowderMeta?: unknown }).clowderMeta, undefined);
  await owner.round(TEAM);
  await b.round(TEAM);
  assert.equal(keyById(owner.vault, 'k1')?.label, 'k1 (Ivan uses it again)', 'the edit wins: the owner has it back');
  assert.equal(keyById(b.vault, 'k1')?.label, 'k1 (Ivan uses it again)', 'B has it back');
  assert.deepEqual(cachedRemovedIds(owner, TEAM), [], '4.5: the record goes, the key is in the file again');
  assert.deepEqual(cachedRemovedIds(b, TEAM), []);
  // Ivan takes k1 off f2: the 1.0.0 upload drops the unused key (P1-K: no removal).
  ivan.vault = {
    ...ivan.vault,
    hosts: ivan.vault.hosts.map((item) => (item.id === 'f2' ? { ...item, identityFileId: undefined, authMethod: 'password' } as Host : item)),
  };
  assert.equal((await ivan.round(TEAM)).status, 'pushed');
  assert.equal(keyById(cloud.payload, 'k1'), undefined, 'the 1.0.0 upload dropped the unused key');
  await b.round(TEAM);
  await owner.round(TEAM);
  await ivan.round(TEAM);
  await b.round(TEAM);
  assert.ok(keyById(b.vault, 'k1'), 'B keeps the edited k1 (nobody removed it)');
  assert.ok(keyById(owner.vault, 'k1'), 'the owner keeps the edited k1');
  assert.deepEqual(removedRecords(cloud), [], 'no old record is published again');
});

test('R4-9c (4.5, 3.13 п. 3, п. 6; A8 gate4-1) B is offline while Ivan (1.0.0) has an edited K in the file; Ivan drops it, B comes back and sends its old cached `removed` record again → the owner, who saw the edit, keeps the edited K; it goes back to the file and to B', async () => {
  const { cloud, owner, b, ivan } = await freedomWithIvanOnOld();
  assert.equal(await owner.deleteInProject('keys', 'k1'), 'deleted');
  assert.equal((await owner.round(TEAM)).status, 'pushed');
  assert.notEqual((await b.round(TEAM)).status, 'skipped');
  assert.equal(keyById(b.vault, 'k1'), undefined, 'B removed it (receiver)');
  await owner.round(TEAM);
  assert.equal((await ivan.round(TEAM)).status, 'pulled');
  // B goes offline. Ivan (1.0.0) uses an edited k1 again; the owner takes it back.
  ivan.vault = {
    ...ivan.vault,
    keys: ivan.vault.keys.map((item) => (item.id === 'k1' ? { ...item, label: 'k1 (Ivan uses it again)' } : item)),
    hosts: ivan.vault.hosts.map((item) => (item.id === 'f2' ? { ...item, identityFileId: 'k1', authMethod: 'key' } as Host : item)),
  };
  assert.equal((await ivan.round(TEAM)).status, 'pushed');
  await owner.round(TEAM);
  await owner.round(TEAM);
  assert.equal(keyById(owner.vault, 'k1')?.label, 'k1 (Ivan uses it again)', 'the edit wins: the owner has it back');
  assert.deepEqual(cachedRemovedIds(owner, TEAM), [], '4.5: the record went');
  // Ivan takes it off f2 (1.0.0 drops the unused key, P1-K); the owner is away; B comes back and edits a host.
  ivan.vault = {
    ...ivan.vault,
    hosts: ivan.vault.hosts.map((item) => (item.id === 'f2' ? { ...item, identityFileId: undefined, authMethod: 'password' } as Host : item)),
  };
  assert.equal((await ivan.round(TEAM)).status, 'pushed');
  await b.round(TEAM);
  b.vault = { ...b.vault, hosts: b.vault.hosts.map((item) => (item.id === 'f1' ? { ...item, port: 2203 } : item)) };
  assert.equal((await b.round(TEAM)).status, 'pushed');
  assert.deepEqual(removedRecords(cloud).map((record) => record.id), ['k1'], 'B never saw the edit: its cache sends the old record again');
  // The owner saw that record cancelled: it removes nothing.
  await owner.round(TEAM);
  assert.equal(keyById(owner.vault, 'k1')?.label, 'k1 (Ivan uses it again)', 'the owner keeps the edited k1 (nobody removed it)');
  await owner.round(TEAM);
  assert.equal(keyById(cloud.payload, 'k1')?.label, 'k1 (Ivan uses it again)', 'listed: it goes back to the file');
  assert.deepEqual(removedRecords(cloud), [], 'the old record is not carried again');
  await b.round(TEAM);
  assert.equal(keyById(b.vault, 'k1')?.label, 'k1 (Ivan uses it again)', 'B gets the edited k1');
  assert.equal(hostById(b.vault, 'f1')?.port, 2203, 'and keeps its edit');
  await ivan.round(TEAM);
  assert.equal(keyById(ivan.vault, 'k1')?.label, 'k1 (Ivan uses it again)', 'Ivan keeps it');
  // A new removal of the edited k1 (another time) is in force again for everyone.
  assert.equal(await owner.deleteInProject('keys', 'k1'), 'deleted');
  assert.equal((await owner.round(TEAM)).status, 'pushed');
  await b.round(TEAM);
  assert.equal(keyById(b.vault, 'k1'), undefined, 'B removes it: a new removal');
  assert.equal(keyById(owner.vault, 'k1'), undefined);
});

test('R4-18 (3.13 п. 3, п. 5) the remover edited K and removed it before the edit went out (a stale personal merge brings back the version before the edit) → nobody else changed K: the removal goes, no «изменили в проекте»', async () => {
  const { cloud, owner, ivan } = await infraPair();
  const stale = clone(owner.vault);
  owner.vault = { ...owner.vault, keys: owner.vault.keys.map((item) => (item.id === 'k-infra' ? { ...item, label: 'k-infra (renamed)' } : item)) };
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  await owner.personalApply(stale);
  assert.ok(keyById(owner.vault, 'k-infra'), 'back here: the version before the edit');
  const result = await owner.round(P2);
  assert.deepEqual(result.removalNotices ?? [], []);
  assert.equal(keyById(owner.vault, 'k-infra'), undefined, 'removed again');
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined);
  assert.deepEqual(removedRecords(cloud).map((record) => record.id), ['k-infra']);
  await ivan.round(P2);
  assert.equal(keyById(ivan.vault, 'k-infra'), undefined, 'Ivan (agreed base, unchanged) removes it');
  assert.equal(hostById(ivan.vault, 'i1')?.identityFileId, undefined, 'with the cascade');
});

test('R4-18b (3.13 п. 3) the remover edited K and removed it before the next round → the removal goes; an edit Ivan sent first still cancels it', async () => {
  const { cloud, owner, ivan } = await infraPair();
  owner.vault = { ...owner.vault, keys: owner.vault.keys.map((item) => (item.id === 'k-infra' ? { ...item, label: 'k-infra (renamed)' } : item)) };
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  const result = await owner.round(P2);
  assert.notEqual(result.status, 'skipped');
  assert.deepEqual(result.removalNotices ?? [], [], 'nobody else changed it');
  assert.equal(keyById(owner.vault, 'k-infra'), undefined);
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined, 'neither version goes out');
  await ivan.round(P2);
  assert.equal(keyById(ivan.vault, 'k-infra'), undefined);

  // Control: Ivan's own edit went out first → the edit wins (п. 3).
  const second = await infraPair();
  second.ivan.vault = {
    ...second.ivan.vault,
    keys: second.ivan.vault.keys.map((item) => (item.id === 'k-infra' ? { ...item, label: 'k-infra (Ivan)' } : item)),
  };
  await second.ivan.round(P2);
  assert.equal(keyById(second.cloud.payload, 'k-infra')?.label, 'k-infra (Ivan)', 'Ivan\'s edit went out first');
  second.owner.vault = {
    ...second.owner.vault,
    keys: second.owner.vault.keys.map((item) => (item.id === 'k-infra' ? { ...item, label: 'k-infra (renamed)' } : item)),
  };
  assert.equal(await second.owner.deleteInProject('keys', 'k-infra'), 'deleted');
  const cancelled = await second.owner.round(P2);
  assert.deepEqual((cancelled.removalNotices ?? []).map((notice) => [notice.what, notice.id]), [['returned', 'k-infra']]);
  assert.equal(keyById(second.owner.vault, 'k-infra')?.label, 'k-infra (Ivan)', 'Ivan\'s edit came back');
  assert.deepEqual(second.owner.journal(P2), []);
});

/** Round 1 delivers the removal of k-infra; a stale personal merge brings it back unchanged (п. 5). */
async function deliveredThenBack() {
  const pair = await infraPair();
  const { owner, cloud } = pair;
  const before = clone(owner.vault);
  assert.equal(await owner.deleteInProject('keys', 'k-infra'), 'deleted');
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.deepEqual(owner.journal(P2).map((entry) => [entry.id, entry.pushed]), [['k-infra', true]]);
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined);
  assert.ok(removedRecords(cloud).some((record) => record.id === 'k-infra'), 'the file has the `removed` record');
  assert.equal(owner.list(P2).keys.includes('k-infra'), false, 'round 1 unlisted it');
  await owner.personalApply({ ...clone(owner.vault), keys: before.keys });
  const back = keyById(owner.vault, 'k-infra');
  assert.ok(back, 'back here');
  assert.equal(hashOfKey(back!), hashOfKey(keyById(before, 'k-infra')!), 'same hash');
  return pair;
}

test('R4-20 (3.13 п. 5, п. 10) K is back by personal sync after the removal was delivered, and the round stops after its plan (foreignCredentials) → the journal entry stays; K is removed again once the round goes on', async () => {
  const { owner, cloud, ivan } = await deliveredThenBack();
  owner.vault = { ...owner.vault, hosts: [...owner.vault.hosts, host('imported', INFRA, { identityFileId: 'k-home', authMethod: 'key' } as Partial<Host>)] };
  const stopped = await owner.round(P2);
  assert.equal(stopped.status, 'skipped');
  assert.equal((stopped as { reason?: string }).reason, 'foreignCredentials');
  assert.deepEqual(owner.journal(P2).map((entry) => entry.id), ['k-infra'], 'the entry stays while K is here');
  assert.notEqual((await owner.round(P2, 'manual', { teamForeign: { groupPath: INFRA, action: 'unlink' } })).status, 'skipped');
  assert.equal(keyById(owner.vault, 'k-infra'), undefined, 'removed again (п. 5)');
  await owner.round(P2);
  assert.deepEqual(owner.journal(P2), [], 'K gone, the record in the file: the entry goes (п. 10)');
  assert.equal(keyById(owner.vault, 'k-infra'), undefined);
  await ivan.round(P2);
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined, 'never back in the file');
  assert.equal(keyById(ivan.vault, 'k-infra'), undefined, 'Ivan never gets it back');
});

test('R4-20b (3.13 п. 5, п. 10) the same with a round that stops on credentialsUnavailable → K is removed again once the key is readable', async () => {
  const { owner, cloud } = await deliveredThenBack();
  owner.activate();
  spaceState.addProjectSpaceMembers(P2, { keys: ['k-new'] });
  owner.vault = {
    ...owner.vault,
    keys: [...owner.vault.keys, key('k-new', { privateKey: ENC })],
    hosts: [...owner.vault.hosts, host('i4', INFRA, { identityFileId: 'k-new', authMethod: 'key' } as Partial<Host>)],
  };
  const stopped = await owner.round(P2);
  assert.equal(stopped.status, 'skipped');
  assert.equal((stopped as { reason?: string }).reason, 'credentialsUnavailable');
  assert.deepEqual(owner.journal(P2).map((entry) => entry.id), ['k-infra'], 'the entry stays while K is here');
  owner.vault = { ...owner.vault, keys: owner.vault.keys.map((item) => (item.id === 'k-new' ? key('k-new') : item)) };
  await owner.round(P2);
  await owner.round(P2);
  assert.equal(keyById(owner.vault, 'k-infra'), undefined, 'removed again (п. 5)');
  assert.deepEqual(owner.journal(P2), []);
  assert.equal(keyById(cloud.payload, 'k-infra'), undefined, 'never back in the file');
});

/** commitGroupPathChange (components/VaultView.tsx) on the vault: subgroups, settings and hosts follow. */
const moveGroupPath = (data: TeamSyncLocalData, from: string, to: string): TeamSyncLocalData => {
  const inTree = (path: string | undefined) => Boolean(path) && (path === from || path!.startsWith(`${from}/`));
  const rename = (path: string) => (path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : path);
  return {
    ...data,
    customGroups: Array.from(new Set(data.customGroups.map(rename))),
    groupConfigs: (data.groupConfigs ?? []).map((config) => (inTree(config.path) ? { ...config, path: rename(config.path) } : config)),
    hosts: data.hosts.map((item) => (item.group && inTree(item.group) ? { ...item, group: rename(item.group) } : item)),
  };
};
const configAt = (data: { groupConfigs?: Array<{ path: string }> } | null | undefined, path: string) =>
  (data?.groupConfigs ?? []).find((config) => config.path === path) as Record<string, unknown> | undefined;

/** Infra with the subgroup Infra/sub (its settings: deploy, port 2222) and enough siblings that the shrink guard stays quiet. */
async function infraWithSubgroup() {
  const pair = await infraPair();
  const { owner, ivan, cloud } = pair;
  owner.vault = {
    ...owner.vault,
    customGroups: [...owner.vault.customGroups, 'Infra/sub', 'Infra/a', 'Infra/b', 'Infra/c'],
    groupConfigs: [
      { path: 'Infra', username: 'ops' },
      { path: 'Infra/sub', username: 'deploy', port: 2222 },
      { path: 'Infra/a', port: 22 }, { path: 'Infra/b', port: 23 }, { path: 'Infra/c', port: 24 },
    ] as never,
    hosts: [
      ...owner.vault.hosts,
      host('sub-1', 'Infra/sub'), host('a-1', 'Infra/a'), host('b-1', 'Infra/b'), host('c-1', 'Infra/c'), host('i4', INFRA), host('i5', INFRA),
    ],
  };
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.notEqual((await ivan.round(P2)).status, 'skipped');
  assert.equal(configAt(ivan.vault, 'Infra/sub')?.port, 2222, 'Ivan has the settings');
  assert.equal(configAt(cloud.payload, 'Infra/sub')?.port, 2222);
  return pair;
}

test('R4-19 (3.13 п. 16) a project subgroup renamed and renamed back keeps its settings — here, in the file and at Ivan', async () => {
  const { cloud, owner, ivan } = await infraWithSubgroup();
  owner.vault = moveGroupPath(owner.vault, 'Infra/sub', 'Infra/sub2');
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.notEqual((await ivan.round(P2)).status, 'skipped');
  assert.equal(configAt(ivan.vault, 'Infra/sub2')?.port, 2222, 'Ivan follows the rename');
  assert.ok(owner.journal(P2).some((entry) => entry.kind === 'groupConfigs' && entry.id === 'Infra/sub'), 'п. 16 noted the old path');
  owner.vault = moveGroupPath(owner.vault, 'Infra/sub2', 'Infra/sub');
  const back = await owner.round(P2);
  assert.notEqual(back.status, 'skipped');
  await ivan.round(P2);
  assert.equal(configAt(owner.vault, 'Infra/sub')?.port, 2222, 'the owner keeps the settings of Infra/sub');
  assert.equal(configAt(cloud.payload, 'Infra/sub')?.port, 2222, 'they go to the project');
  assert.equal(configAt(ivan.vault, 'Infra/sub')?.port, 2222, 'Ivan has them');
  assert.equal(owner.journal(P2).some((entry) => entry.kind === 'groupConfigs' && entry.id === 'Infra/sub'), false, 'the entry went');
});

test('R4-19b (3.13 п. 16, 3.15) a project subgroup dragged to «Личные» and back keeps its settings', async () => {
  const { cloud, owner, ivan } = await infraWithSubgroup();
  owner.vault = moveGroupPath(owner.vault, 'Infra/sub', 'Private/sub');
  assert.notEqual((await owner.round(P2)).status, 'skipped');
  assert.equal(configAt(cloud.payload, 'Infra/sub'), undefined, 'gone from the file');
  owner.vault = moveGroupPath(owner.vault, 'Private/sub', 'Infra/sub');
  assert.notEqual((await owner.round(P2)).status, 'skipped');
  await ivan.round(P2);
  assert.equal(configAt(owner.vault, 'Infra/sub')?.port, 2222, 'the owner keeps the settings');
  assert.equal(configAt(cloud.payload, 'Infra/sub')?.port, 2222, 'they go to the project');
  assert.equal(configAt(ivan.vault, 'Infra/sub')?.port, 2222, 'Ivan has them');
});

test('R4-19c (3.13 п. 16) group settings removed here and brought back by a stale personal merge are removed again, never sent as new', async () => {
  const { cloud, owner, ivan } = await infraWithSubgroup();
  const stale = clone(owner.vault);
  owner.vault = { ...owner.vault, groupConfigs: (owner.vault.groupConfigs ?? []).filter((config) => config.path !== 'Infra/sub') };
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal(configAt(cloud.payload, 'Infra/sub'), undefined);
  await ivan.round(P2);
  assert.equal(configAt(ivan.vault, 'Infra/sub')?.port, undefined, 'Ivan lost them by the deletion');
  await owner.personalApply(stale);
  assert.equal(configAt(owner.vault, 'Infra/sub')?.port, 2222, 'back here by personal sync');
  assert.notEqual((await owner.round(P2)).status, 'skipped');
  assert.equal(configAt(owner.vault, 'Infra/sub'), undefined, 'removed again (п. 16)');
  assert.equal(configAt(cloud.payload, 'Infra/sub')?.port, undefined, 'not sent as new');
  await ivan.round(P2);
  assert.equal(configAt(ivan.vault, 'Infra/sub')?.port, undefined, 'Ivan does not get it back');
});

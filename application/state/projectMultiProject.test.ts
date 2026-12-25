/**
 * Several projects on one device (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.2, 3.4, 3.15, 3.16, 3.17, 10.2 A4):
 * MP-1, MP-2, MP-3, MP-5, MP-6, MP-10 (rounds); MP-4, MP-7, MP-8, MP-9 and
 * MP-11 are in projectLifecycle.test.ts.
 *
 * Every "device" runs the real project round (teamSyncRound.ts) with the
 * real slice rules, space state, marks and removal journal (projects/*), the
 * real metadata cache, the real config and agreement of each project, the
 * real apply (teamSyncApply.ts, compare-and-set of 3.23) and the real vault
 * backup service of the main process (in a temp dir). Moves between spaces
 * go through the real `guardMove` (the windows of 3.15 answered). Only the
 * project managers and the clouds are fakes, one fake bucket per project;
 * the fake manager does what CloudSyncManager does around a project file
 * (`clowderMeta` off before a merge and composed before encryption, the
 * last line, the marked removal duplicates), as in projectRemovals.test.ts.
 *
 * Projects: Freedom (`team`, group «Freedom», by its list: migration_v1 is
 * written) and «Infra» (`pinfrastructure2`, group «Infra»). The owner is in
 * both; Ivan only in Freedom; Petr only in «Infra».
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import type { Host, Identity, SSHKey } from '../../domain/models.ts';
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
import type { SpaceDialogAnswer, SpaceDialogModel } from './projects/projectSpaceGuard.ts';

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
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clowder-multi-project-test-'));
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
const { runTeamSyncWith, TeamSyncSkippedError } = await import('./teamSyncRound.ts');
const { describeTeamSyncError } = await import('./teamSyncView.ts');
const { withProjectApplyContext } = await import('./projects/projectSyncEnvironment.ts');
const { projectTeamSyncStateFor, voidAllProjectAgreementsForRestore } = await import('./projects/projectTeamSyncState.ts');
const spaceState = await import('./projects/projectSpaceState.ts');
const { teamSliceRulesForChannel } = await import('./projects/teamSliceRules.ts');
const otherDevice = await import('./projects/projectOtherDevice.ts');
const otherDeviceMarks = await import('./projects/projectOtherDeviceMarks.ts');
const projectMeta = await import('./projects/projectMeta.ts');
const removals = await import('./projects/projectRemovals.ts');
const { guardMove } = await import('./projects/projectSpaceGuard.ts');
const { checkRoundProjectGroups } = await import('./projects/projectGroupChecks.ts');
const { planProjectRoundQuestion } = await import('./projects/projectRoundQuestion.ts');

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
const NAMES: Record<ProjectId, string> = { [TEAM]: FREEDOM, [P2]: INFRA };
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
const hostById = (data: { hosts?: Host[] } | null | undefined, id: string) => data?.hosts?.find((item) => item.id === id);
const keyById = (data: { keys?: SSHKey[] } | null | undefined, id: string) => data?.keys?.find((item) => item.id === id);
const identityById = (data: { identities?: Identity[] } | null | undefined, id: string) =>
  data?.identities?.find((item) => item.id === id);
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

/** One device: its vault, its own localStorage and backups, a fake manager per project. */
class Device {
  readonly storage = new Map<string, string>();
  readonly backups = newBackupService();
  readonly anchors = new Map<ProjectId, number>();
  readonly bases = new Map<ProjectId, SyncPayload | null>();
  readonly inspected = new Map<ProjectId, unknown>();
  /** Every result the round handed to its apply (the arrays before the import). */
  readonly applied: TeamSyncApplyResult[] = [];
  lastAsked: SpaceDialogModel[] = [];

  constructor(
    readonly name: string,
    readonly clouds: Partial<Record<ProjectId, Cloud>>,
    public vault: TeamSyncLocalData,
    lists: Partial<Record<ProjectId, Partial<CredentialIdLists>>> = {},
    groups: Partial<Record<ProjectId, string | null>> = {},
  ) {
    this.storage.set(clowder.CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, JSON.stringify(REGISTRY));
    for (const id of Object.keys(clouds) as ProjectId[]) {
      const groupPath = id in groups ? groups[id] ?? null : GROUPS[id];
      this.storage.set(CHANNELS[id].teamSyncConfigStorageKey as string, JSON.stringify({ groupPath, joinDisabled: false }));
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
        device.inspected.set(id, clowder.readClowderMetaField(payload) ?? null);
        projectMeta.noteInspectedProjectFile(channel, payload, { writerDeviceId: cloud.writer, ownDeviceId: device.name });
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
        const results = new Map<CloudProvider, SyncResult>();
        const groupPath = groupOf();
        if (!groupPath) throw new Error('Team group is not configured');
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
        // CloudSyncManager.decorateOutgoingPayload (the last line, 3.19 P5-K).
        const space = spaceState.readProjectSpaceSnapshot(channel);
        const scope = space ? spaceState.projectScopeFor(space, groupPath) : { groupPath };
        if (space && opts?.refuseMergedIds && mergedWith) {
          const brought = projectSpaces.credentialIdsOf(mergedWith);
          for (const kind of projectSpaces.PROJECT_CREDENTIAL_KINDS) {
            const refused = brought[kind].find((itemId) => opts.refuseMergedIds?.[kind].includes(itemId));
            if (refused) throw new projectSpaces.ProjectForeignItemError([{ kind, id: refused }]);
          }
        }
        let view = space
          ? projectSpaces.projectOutgoingPayload(out, scope, [
              space.project.members,
              projectSpaces.credentialIdsOf(base),
              projectSpaces.credentialIdsOf(mergedWith),
            ])
          : teamSync.projectTeamPayload(out, groupPath);
        if (space && opts?.removals?.exclude.length) view = projectSpaces.withoutRemovedItems(view, opts.removals.exclude, scope);
        const meta = projectMeta.composeProjectOutgoingMeta(channel, {
          deviceId: device.name, files: metaFiles, payload: view, removals: opts?.removals?.outgoing ?? [],
        });
        out = meta ? { ...view, clowderMeta: meta } as SyncPayload : view;
        const mergedOut = clone(out);
        out = withSyncReliabilityMeta(out, base, { deviceId: device.name, now: Date.now() });
        // CloudSyncManager.finalizeOutgoingPayload (3.13 п. 3).
        out = projectSpaces.withMarkedRemovalDeletions(out, (out as { clowderMeta?: { removed?: [] } }).clowderMeta?.removed ?? []);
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
      otherDeviceMarks: () => otherDevice.createProjectMarksAccess(id),
      checkFileMeta: (payload: SyncPayload) => projectMeta.checkProjectFileMeta(channel, payload),
      removals: () => removals.createProjectRemovalsAccess(id, id),
      checkFileGroup: (file, groupPath, renamedFrom) => checkRoundProjectGroups(id, file, groupPath, renamedFrom),
      ...overrides,
    };
  }

  readonly applyResult = (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => {
    this.applied.push(result);
    return applyTeamSyncResult(result, {
      buildPreApplyPayload: () => ({ ...clone(this.vault), syncedAt: Date.now() } as SyncPayload),
      importVaultData: (json) => {
        this.vault = JSON.parse(json) as TeamSyncApplyResult;
      },
      currentHosts: this.vault.hosts,
      translateProtectiveBackupFailure: (message) => message,
      context,
    });
  };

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
   * A drag of hosts into `targetGroupPath` in the vault list: the real
   * `guardMove` (the windows answered by `answer`), then the hosts are
   * written there with the mapper, as VaultView commits a move.
   */
  async move(hostIds: string[], targetGroupPath: string, answer: (model: SpaceDialogModel) => SpaceDialogAnswer = () => 'confirm') {
    this.activate();
    const device = this;
    const asked: SpaceDialogModel[] = [];
    const moving = device.vault.hosts.filter((item) => hostIds.includes(item.id));
    const mapper = await guardMove({
      data: () => clone(device.vault),
      projects: () => spaceState.readProjectSpaces(),
      projectName: (projectId) => NAMES[projectId as ProjectId] ?? projectId,
      ask: async (model) => {
        asked.push(model);
        return answer(model);
      },
      write: {
        keys: (next) => { device.vault = { ...device.vault, keys: next }; },
        identities: (next) => { device.vault = { ...device.vault, identities: next }; },
        proxyProfiles: (next) => { device.vault = { ...device.vault, proxyProfiles: next }; },
        snippets: (next) => { device.vault = { ...device.vault, snippets: next }; },
      },
      addMembers: (projectId, add) => spaceState.addProjectSpaceMembers(projectId as ProjectId, add),
      addCopies: (projectId, copies) => spaceState.addProjectCopies(projectId as ProjectId, copies),
      readCopies: (projectId) => spaceState.readProjectCopies(projectId as ProjectId),
      notifyPersonalCopy: () => {},
      knownRemovals: (projectId) => removals.readKnownProjectRemovals(projectId as ProjectId, projectId as ProjectId),
      now: () => Date.now(),
    }, { hosts: moving, targetGroupPath });
    this.lastAsked = asked;
    if (!mapper) return false;
    this.vault = {
      ...this.vault,
      hosts: this.vault.hosts.map((item) => (hostIds.includes(item.id) ? mapper({ ...item, group: targetGroupPath }) : item)),
    };
    return true;
  }

  journal(id: ProjectId): Array<{ kind: string; id: string; pushed: boolean; hash: string }> {
    const raw = this.storage.get(journalKey(id));
    return raw ? (JSON.parse(raw) as { entries: Array<{ kind: string; id: string; pushed: boolean; hash: string }> }).entries : [];
  }

  list(id: ProjectId): CredentialIdLists {
    return JSON.parse(this.storage.get(listKey(id)) ?? '{"keys":[],"identities":[],"proxyProfiles":[]}') as CredentialIdLists;
  }

  agreement(id: ProjectId) {
    this.activate();
    return projectTeamSyncStateFor(CHANNELS[id]).readAgreement();
  }
}

const removedRecords = (cloud: Cloud) =>
  ((cloud.payload as { clowderMeta?: { removed?: Array<{ kind: string; id: string; hash: string; by: string }> } } | null)
    ?.clowderMeta?.removed ?? []).map(({ kind, id, hash, by }) => ({ kind, id, hash, by }));
const hashOfKey = (item: SSHKey) => projectSpaces.projectItemHash('keys', item);

/**
 * The owner in both projects, Ivan in Freedom, Petr in «Infra». Freedom: f1
 * on the key k-free (listed in Freedom). «Infra»: i1 on the key k-infra and
 * i2 on the identity id-infra (both listed in «Infra»). Everyone in sync.
 */
async function threeDevices() {
  const freedom = newCloud();
  const infra = newCloud();
  const owner = new Device('owner', { [TEAM]: freedom, [P2]: infra }, vault({
    hosts: [
      host('f1', FREEDOM, { identityFileId: 'k-free', authMethod: 'key' } as Partial<Host>),
      host('i1', INFRA, { identityFileId: 'k-infra', authMethod: 'key' } as Partial<Host>),
      host('i2', INFRA, { identityId: 'id-infra' } as Partial<Host>),
      host('home', 'Private'),
    ],
    keys: [key('k-free'), key('k-infra'), key('k-home')],
    identities: [identity('id-infra')],
  }), {
    [TEAM]: { keys: ['k-free'] },
    [P2]: { keys: ['k-infra'], identities: ['id-infra'] },
  });
  const ivan = new Device('ivan', { [TEAM]: freedom }, vault({ hosts: [host('ivan-home', 'Private')] }));
  const petr = new Device('petr', { [P2]: infra }, vault({ hosts: [host('petr-home', 'Private')] }));
  assert.equal((await owner.round(TEAM)).status, 'pushed');
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal((await ivan.round(TEAM)).status, 'pulled');
  assert.equal((await petr.round(P2)).status, 'pulled');
  for (const [device, id] of [[owner, TEAM], [owner, P2], [ivan, TEAM], [petr, P2]] as const) {
    assert.equal((await device.round(id)).status, 'unchanged', `${device.name} ${id} is in sync`);
  }
  return { freedom, infra, owner, ivan, petr };
}

/** The slice of a project in a vault, as the round reads it (by its list, its group). */
function sliceOf(device: Device, id: ProjectId, data: TeamSyncLocalData = device.vault) {
  device.activate();
  return teamSync.getTeamPayloadHash(teamSliceRulesForChannel(CHANNELS[id]).slice(data, GROUPS[id]));
}

// ---------------------------------------------------------------------------
// MP-1: an apply of project A leaves project B's slice as the same objects
// ---------------------------------------------------------------------------

test('MP-1 an apply of project A does not change the slice of B (B\'s items are the same objects)', async () => {
  const { owner, ivan } = await threeDevices();
  // Ivan changes Freedom; the owner's Freedom round pulls and applies it.
  ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.map((item) => (item.id === 'f1' ? { ...item, port: 2201 } : item)) };
  assert.equal((await ivan.round(TEAM)).status, 'pushed');
  const before = owner.vault;
  const infraBefore = sliceOf(owner, P2, before);
  owner.applied.length = 0;
  assert.equal((await owner.round(TEAM)).status, 'pulled');
  assert.equal(hostById(owner.vault, 'f1')?.port, 2201, 'Freedom\'s change came in');
  assert.equal(owner.applied.length, 1, 'one apply');
  const [result] = owner.applied;
  // Every item of «Infra» in what the round applied is the very object the vault had.
  for (const id of ['i1', 'i2']) assert.equal(hostById(result, id), hostById(before, id), `host ${id} is the same object`);
  assert.equal(keyById(result, 'k-infra'), keyById(before, 'k-infra'), 'k-infra is the same object');
  assert.equal(identityById(result, 'id-infra'), identityById(before, 'id-infra'), 'id-infra is the same object');
  assert.equal(hostById(result, 'home'), hostById(before, 'home'), 'a personal host is the same object');
  assert.equal(keyById(result, 'k-home'), keyById(before, 'k-home'), 'a personal key is the same object');
  // And the slice of «Infra» after the import is the same content.
  assert.deepEqual(sliceOf(owner, P2), infraBefore, 'the slice of «Infra» did not change');
  assert.equal((await owner.round(P2)).status, 'unchanged', '«Infra» has nothing to send');
});

// ---------------------------------------------------------------------------
// MP-2: 3.4 «Отделить копию для «B»»
// ---------------------------------------------------------------------------

test('MP-2 a 3.4 conflict skips the round; «Отделить копию для B» → the hosts of B\'s file on the copy and a `removed` record for X; A is untouched', async () => {
  const { freedom, infra, owner, ivan, petr } = await threeDevices();
  // Petr's «Infra» file brings the id k-free — his own key with that id (e.g. a
  // host moved from Freedom into «Infra» on Clowder 1.0.0) — on his host p1.
  const petrKey = key('k-free', { label: 'k-free (Petr)', privateKey: 'PRIVATE-petr' });
  petr.vault = {
    ...petr.vault,
    hosts: [...petr.vault.hosts, host('p1', INFRA, { identityFileId: 'k-free', authMethod: 'key' } as Partial<Host>)],
    keys: [...petr.vault.keys, petrKey],
  };
  petr.activate();
  assert.ok(spaceState.addProjectSpaceMembers(P2, { keys: ['k-free'] }));
  assert.equal((await petr.round(P2)).status, 'pushed');
  assert.equal(keyById(infra.payload, 'k-free')?.privateKey, 'PRIVATE-petr', 'the «Infra» file has Petr\'s k-free');

  const ownerBefore = clone(owner.vault);
  const freedomFile = clone(freedom.payload);
  const infraVersion = infra.version;
  // The automatic round: skipped, nothing applied or sent.
  const auto = await owner.round(P2);
  assert.deepEqual(auto, { status: 'skipped', reason: 'idInOtherProject' });
  assert.deepEqual(owner.vault, ownerBefore, 'nothing applied');
  assert.equal(infra.version, infraVersion, 'nothing sent');
  // The manual round names the item, the project that lists it, and the file's project.
  const manual = await outcome(owner.round(P2, 'manual'));
  assert.ok(manual instanceof TeamSyncSkippedError);
  assert.equal((manual as InstanceType<typeof TeamSyncSkippedError>).reason, 'idInOtherProject');
  assert.deepEqual((manual as InstanceType<typeof TeamSyncSkippedError>).projectItems?.map((item) => [item.kind, item.id, item.projectName]), [
    ['keys', 'k-free', FREEDOM],
  ]);
  const view = describeTeamSyncError(manual);
  assert.equal(view.kind === 'skipped' && view.reason, 'idInOtherProject');
  assert.equal(view.kind === 'skipped' ? view.split?.projectName : null, INFRA, 'the answer is «Отделить копию для «Infra»»');
  const question = planProjectRoundQuestion({ error: manual });
  assert.equal(question.action, 'set', 'the question stays visible after automatic rounds');

  // «Отделить копию для «Infra»».
  const answered = await owner.round(P2, 'manual', { teamSplitCopies: { groupPath: INFRA } });
  assert.notEqual(answered.status, 'skipped');
  const fileHash = hashOfKey(petrKey);
  const copyId = projectSpaces.projectCopyId(P2, 'k-free', fileHash);
  // The «Infra» file: p1 on the copy (Petr's version, another id), no k-free, a `removed` record with the file version's hash.
  assert.equal(hostById(infra.payload, 'p1')?.identityFileId, copyId, 'the hosts of B\'s file use the copy');
  assert.equal(keyById(infra.payload, 'k-free'), undefined, 'X left B\'s file');
  assert.equal(keyById(infra.payload, copyId)?.privateKey, 'PRIVATE-petr', 'the copy is made from B\'s file version');
  assert.deepEqual(removedRecords(infra), [{ kind: 'keys', id: 'k-free', hash: fileHash, by: 'owner' }]);
  // Here: A keeps its item as it was; the copy is B's.
  assert.deepEqual(keyById(owner.vault, 'k-free'), keyById(ownerBefore, 'k-free'), 'Freedom\'s k-free is untouched');
  assert.equal(hostById(owner.vault, 'f1')?.identityFileId, 'k-free', 'Freedom\'s host keeps k-free');
  assert.equal(hostById(owner.vault, 'p1')?.identityFileId, copyId);
  assert.ok(owner.list(P2).keys.includes(copyId), 'the copy is listed in «Infra»');
  assert.equal(owner.list(P2).keys.includes('k-free'), false);
  assert.ok(owner.list(TEAM).keys.includes('k-free'), 'k-free is still Freedom\'s');
  assert.deepEqual(freedom.payload, freedomFile, 'Freedom\'s file is untouched');
  assert.equal(keyById(infra.payload, 'k-free'), undefined);
  // Petr (1.1): his k-free goes by the `removed` record (he did not change it), p1 comes on the copy.
  assert.equal((await petr.round(P2)).status, 'pulled');
  assert.equal(keyById(petr.vault, 'k-free'), undefined, 'removed at Petr\'s');
  assert.equal(hostById(petr.vault, 'p1')?.identityFileId, copyId);
  assert.equal(keyById(petr.vault, copyId)?.privateKey, 'PRIVATE-petr');
  // Ivan (Freedom only) is not affected.
  assert.equal((await ivan.round(TEAM)).status, 'unchanged');
  assert.ok(keyById(ivan.vault, 'k-free'));
  // The next rounds: nothing to do; the journal entry went once the file showed the removal delivered.
  assert.equal((await owner.round(P2)).status, 'unchanged');
  assert.deepEqual(owner.journal(P2), []);
  assert.equal((await owner.round(TEAM)).status, 'unchanged');
  assert.deepEqual(keyById(owner.vault, 'k-free'), keyById(ownerBefore, 'k-free'));
});

test('MP-2 (3.4): «Отделить копию» stays in force when its upload did not go out, and is refused for a secret this device cannot read', async () => {
  const { infra, owner, petr } = await threeDevices();
  const petrKey = key('k-free', { label: 'k-free (Petr)', privateKey: 'PRIVATE-petr' });
  petr.vault = {
    ...petr.vault,
    hosts: [...petr.vault.hosts, host('p1', INFRA, { identityFileId: 'k-free', authMethod: 'key' } as Partial<Host>)],
    keys: [...petr.vault.keys, petrKey],
  };
  petr.activate();
  assert.ok(spaceState.addProjectSpaceMembers(P2, { keys: ['k-free'] }));
  assert.equal((await petr.round(P2)).status, 'pushed');
  // The upload of the answer fails (the network): the split stays recorded.
  owner.activate();
  const failing = owner.env(P2);
  const manager = failing.manager;
  const failed = await outcome(runTeamSyncWith(withProjectApplyContext({
    trigger: 'manual',
    getLocalData: () => owner.vault,
    applyResult: owner.applyResult,
    teamSplitCopies: { groupPath: INFRA },
  }, CHANNELS[P2]), {
    ...failing,
    manager: { ...manager, syncAllProviders: async () => { throw new Error('network down'); } },
  }));
  assert.ok(failed instanceof Error && /network down/.test(failed.message));
  assert.deepEqual(owner.journal(P2).map((entry) => [entry.kind, entry.id, entry.pushed]), [['keys', 'k-free', false]]);
  // The next automatic round carries it without asking again.
  const next = await owner.round(P2);
  assert.notEqual(next.status, 'skipped');
  assert.equal(keyById(infra.payload, 'k-free'), undefined);
  assert.equal(removedRecords(infra).length, 1);
  assert.equal(keyById(owner.vault, 'k-free')?.privateKey, 'PRIVATE-k-free', 'Freedom\'s k-free is untouched');

  // An unreadable secret in the file's version: no copy, nothing changed, the question names the reason.
  const second = await threeDevices();
  second.petr.vault = {
    ...second.petr.vault,
    hosts: [...second.petr.vault.hosts, host('p2', INFRA, { identityFileId: 'k-free', authMethod: 'key' } as Partial<Host>)],
    keys: [...second.petr.vault.keys, key('k-free', { privateKey: 'enc:v1:djEwQVDWRdug3rd4g+FQA0GciphertextOfAnotherDevice==' })],
  };
  second.petr.activate();
  assert.ok(spaceState.addProjectSpaceMembers(P2, { keys: ['k-free'] }));
  // Petr's own build cannot send an unreadable secret: put it into the file as another build would.
  const file = clone(second.infra.payload) as SyncPayload;
  file.hosts = [...file.hosts, host('p2', INFRA, { identityFileId: 'k-free', authMethod: 'key' } as Partial<Host>)];
  file.keys = [...(file.keys ?? []), key('k-free', { privateKey: 'enc:v1:djEwQVDWRdug3rd4g+FQA0GciphertextOfAnotherDevice==' })];
  second.infra.payload = file;
  second.infra.version += 1;
  const before = clone(second.owner.vault);
  const refused = await outcome(second.owner.round(P2, 'manual', { teamSplitCopies: { groupPath: INFRA } }));
  assert.ok(refused instanceof TeamSyncSkippedError);
  assert.equal((refused as InstanceType<typeof TeamSyncSkippedError>).splitPlan?.status, 'unreadableSecret');
  const refusedView = describeTeamSyncError(refused);
  assert.equal(refusedView.kind === 'skipped' ? refusedView.split?.needs : null, 'unreadableSecret');
  assert.deepEqual(second.owner.vault, before, 'nothing changed');
  assert.deepEqual(second.owner.journal(P2), []);
});

// ---------------------------------------------------------------------------
// MP-3: projectGroupConflict
// ---------------------------------------------------------------------------

test('MP-3 projectGroupConflict: no N5, R6 or «Переключиться» answers; nothing applied or sent', async () => {
  const { freedom, infra, owner } = await threeDevices();
  // A member of «Infra» who has no Freedom renamed its group to «Freedom» and uploaded.
  const renamed = teamSync.remapTeamPayloadGroup(clone(infra.payload) as SyncPayload, INFRA, FREEDOM);
  assert.equal(teamSync.readTeamGroupPathFromPayload(renamed), FREEDOM);
  infra.payload = renamed;
  infra.version += 1;
  infra.writer = 'petr';
  const before = clone(owner.vault);
  const agreement = owner.agreement(P2);
  const auto = await owner.round(P2);
  assert.deepEqual(auto, { status: 'skipped', reason: 'projectGroupConflict' });
  const manual = await outcome(owner.round(P2, 'manual'));
  assert.ok(manual instanceof TeamSyncSkippedError);
  const skipped = manual as InstanceType<typeof TeamSyncSkippedError>;
  assert.equal(skipped.reason, 'projectGroupConflict');
  assert.equal(skipped.joinConflict, undefined, 'no N5 / R6 question');
  assert.deepEqual(
    [skipped.groupConflict?.groupPath, skipped.groupConflict?.otherProjectId, skipped.groupConflict?.projectName, skipped.groupConflict?.otherProjectName],
    [FREEDOM, TEAM, INFRA, FREEDOM],
  );
  const view = describeTeamSyncError(manual);
  assert.equal(view.kind, 'skipped', 'not «mismatch» (no «Переключиться»), not «joinConfirm» (no N5 / R6)');
  assert.equal(view.kind === 'skipped' && view.split, undefined, 'no other answer either');
  assert.deepEqual(view.message, {
    key: 'teamSync.error.projectGroupConflict.sameGroup',
    values: { project: INFRA, group: FREEDOM, other: FREEDOM, otherGroup: FREEDOM },
  });
  assert.equal(planProjectRoundQuestion({ error: manual }).action, 'set', 'it stays visible');
  // Nothing changed anywhere.
  assert.deepEqual(owner.vault, before);
  assert.deepEqual(owner.agreement(P2), agreement);
  assert.equal(teamSync.readTeamGroupPathFromPayload(freedom.payload), FREEDOM, 'Freedom\'s file is untouched');
  assert.equal(teamSync.readTeamGroupPathFromPayload(infra.payload), FREEDOM, 'the renamed file stays as it is');
  // Joining from such a file is refused the same way (no group yet: the group comes from the file).
  const joiner = new Device('joiner', { [TEAM]: freedom, [P2]: infra }, vault({ hosts: [host('j-home', 'Private')] }), {}, { [P2]: null });
  joiner.activate();
  assert.equal((await joiner.round(TEAM)).status, 'pulled');
  assert.deepEqual(await joiner.round(P2), { status: 'skipped', reason: 'projectGroupConflict' });
  joiner.activate();
  assert.equal(projectTeamSyncStateFor(CHANNELS[P2]).readConfig().groupPath, null, 'no group adopted');
  assert.equal(hostById(joiner.vault, 'i1'), undefined, 'nothing applied');
});

// ---------------------------------------------------------------------------
// MP-5: a move A → B
// ---------------------------------------------------------------------------

test('MP-5 a move A → B: the confirmation; B\'s members get it, A\'s lose it (P2); its keys are copied with a second confirmation', async () => {
  const { freedom, infra, owner, ivan, petr } = await threeDevices();
  // «Отмена» at the second confirmation: nothing moves, no copy.
  const before = clone(owner.vault);
  assert.equal(await owner.move(['f1'], INFRA, (model) => (model.kind === 'move' && model.step === 'otherProject' ? 'cancel' : 'confirm')), false);
  assert.deepEqual(owner.vault, before, 'nothing moved, nothing copied');
  // Both confirmed.
  assert.equal(await owner.move(['f1'], INFRA), true);
  const asked = owner.lastAsked.filter((model) => model.kind === 'move');
  assert.deepEqual(asked.map((model) => model.kind === 'move' && [model.step, model.projectName, model.fromProjectName, model.hosts]), [
    ['first', INFRA, FREEDOM, ['f1']],
    ['otherProject', INFRA, FREEDOM, ['f1']],
  ]);
  const first = asked[0];
  assert.ok(first.kind === 'move');
  assert.deepEqual(first.items.map((item) => [item.kind, item.id, item.sourceSpace, item.sourceProjectName]), [
    ['keys', 'k-free', TEAM, FREEDOM],
  ], 'the window names the key and the project it comes from');
  const copyId = projectSpaces.projectCopyId(P2, 'k-free', hashOfKey(keyById(owner.vault, 'k-free') as SSHKey));
  assert.equal(hostById(owner.vault, 'f1')?.group, INFRA);
  assert.equal(hostById(owner.vault, 'f1')?.identityFileId, copyId, 'the host uses the copy in «Infra»');
  assert.ok(owner.list(P2).keys.includes(copyId));
  assert.ok(owner.list(TEAM).keys.includes('k-free'), 'the original stays in Freedom');
  // The rounds: «Infra» gets it, Freedom loses it.
  assert.equal((await owner.round(P2)).status, 'pushed');
  assert.equal(hostById(infra.payload, 'f1')?.identityFileId, copyId);
  assert.ok(keyById(infra.payload, copyId));
  assert.equal(keyById(infra.payload, 'k-free'), undefined, 'Freedom\'s key does not go to «Infra»');
  assert.equal((await owner.round(TEAM)).status, 'pushed');
  assert.equal(hostById(freedom.payload, 'f1'), undefined, 'P2: gone from Freedom\'s file');
  assert.ok(keyById(freedom.payload, 'k-free'), 'P1-K: Freedom keeps its key');
  assert.equal(hostById(owner.vault, 'f1')?.group, INFRA, 'here it stays in «Infra»');
  assert.equal((await ivan.round(TEAM)).status, 'pulled');
  assert.equal(hostById(ivan.vault, 'f1'), undefined, 'Ivan (Freedom) loses it');
  assert.ok(keyById(ivan.vault, 'k-free'));
  assert.equal((await petr.round(P2)).status, 'pulled');
  assert.equal(hostById(petr.vault, 'f1')?.group, INFRA, 'Petr («Infra») gets it');
  assert.equal(hostById(petr.vault, 'f1')?.identityFileId, copyId);
  assert.equal(keyById(petr.vault, copyId)?.privateKey, 'PRIVATE-k-free');
  assert.equal(keyById(petr.vault, 'k-free'), undefined);
  for (const [device, id] of [[owner, TEAM], [owner, P2], [ivan, TEAM], [petr, P2]] as const) {
    assert.equal((await device.round(id)).status, 'unchanged', `${device.name} ${id} settles`);
  }
});

// ---------------------------------------------------------------------------
// MP-6: B's round never takes an item from A's group (3.16)
// ---------------------------------------------------------------------------

test('MP-6 the round of B never takes an item from A\'s group (3.16)', async () => {
  const { freedom, infra, owner, ivan, petr } = await threeDevices();
  // Olga is in both projects; she moves f1 from Freedom into «Infra» and sends «Infra» first.
  const olga = new Device('olga', { [TEAM]: freedom, [P2]: infra }, vault({ hosts: [host('olga-home', 'Private')] }));
  assert.equal((await olga.round(TEAM)).status, 'pulled');
  assert.equal((await olga.round(P2)).status, 'pulled');
  assert.equal(await olga.move(['f1'], INFRA), true);
  assert.equal((await olga.round(P2)).status, 'pushed');
  assert.equal(hostById(infra.payload, 'f1')?.group, INFRA, 'the «Infra» file has f1');
  assert.equal(hostById(freedom.payload, 'f1')?.group, FREEDOM, 'Freedom\'s file still has it');
  // The owner's «Infra» round: f1 lies in Freedom's group here — never taken, never overwritten.
  const f1 = clone(hostById(owner.vault, 'f1'));
  const result = await owner.round(P2);
  assert.notEqual(result.status, 'skipped');
  assert.deepEqual(hostById(owner.vault, 'f1'), f1, 'f1 stays in Freedom, as it was');
  assert.equal(hostById(infra.payload, 'f1')?.group, INFRA, 'and the «Infra» file keeps it (no removal for B\'s members)');
  // Olga sends Freedom (f1 leaves its file); then the owner's rounds move it over.
  assert.equal((await olga.round(TEAM)).status, 'pushed');
  assert.equal(hostById(freedom.payload, 'f1'), undefined);
  assert.equal((await owner.round(TEAM)).status, 'pulled');
  assert.equal(hostById(owner.vault, 'f1'), undefined, 'Freedom\'s pull takes it out of Freedom here');
  assert.equal((await owner.round(P2)).status, 'pulled');
  assert.equal(hostById(owner.vault, 'f1')?.group, INFRA, 'in the end f1 is in «Infra» here');
  assert.equal(owner.vault.hosts.filter((item) => item.id === 'f1').length, 1, 'once');
  assert.equal(hostById(infra.payload, 'f1')?.group, INFRA);
  assert.equal(hostById(freedom.payload, 'f1'), undefined);
  // Freedom's members lose it, «Infra»'s get it.
  assert.equal((await ivan.round(TEAM)).status, 'pulled');
  assert.equal(hostById(ivan.vault, 'f1'), undefined);
  assert.equal((await petr.round(P2)).status, 'pulled');
  assert.equal(hostById(petr.vault, 'f1')?.group, INFRA);
});

test('MP-6 (3.16): without an agreed base (a restore), even the answer «take» about copies never takes another project\'s host', async () => {
  const { freedom, infra, owner } = await threeDevices();
  const olga = new Device('olga', { [TEAM]: freedom, [P2]: infra }, vault({ hosts: [host('olga-home', 'Private')] }));
  assert.equal((await olga.round(TEAM)).status, 'pulled');
  assert.equal((await olga.round(P2)).status, 'pulled');
  assert.equal(await olga.move(['f1'], INFRA), true);
  assert.equal((await olga.round(P2)).status, 'pushed');
  owner.activate();
  voidAllProjectAgreementsForRestore();
  const f1 = clone(hostById(owner.vault, 'f1'));
  for (const extra of [{}, { teamCopies: { groupPath: INFRA, choice: 'take' as const } }, { teamMerge: { groupPath: INFRA } }]) {
    const result = await outcome(owner.round(P2, 'manual', extra));
    if (result instanceof Error) {
      assert.ok(result instanceof TeamSyncSkippedError, String(result));
      assert.notEqual((result as InstanceType<typeof TeamSyncSkippedError>).reason, 'copiesNeedConfirmation', 'f1 is no copy of «Infra»');
      assert.equal((result as InstanceType<typeof TeamSyncSkippedError>).joinConflict?.copyHosts, undefined);
    }
    assert.deepEqual(hostById(owner.vault, 'f1'), f1, 'f1 stays in Freedom, as it was');
    assert.equal(owner.vault.hosts.filter((item) => item.id === 'f1').length, 1);
  }
  assert.equal(hostById(infra.payload, 'f1')?.group, INFRA, 'the «Infra» file keeps it');
  assert.equal(hostById(freedom.payload, 'f1')?.group, FREEDOM, 'Freedom\'s file keeps it too (Olga has not sent Freedom yet)');
});

test('MP-6 (3.16): a key another project lists here is never pulled or overwritten by B\'s file, and the manager refuses it from a merged file', async () => {
  const { infra, owner } = await threeDevices();
  // A newer «Infra» file brings k-free (another version) while the owner's upload is in flight.
  const before = clone(keyById(owner.vault, 'k-free'));
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.map((item) => (item.id === 'i1' ? { ...item, port: 2222 } : item)) };
  const file = clone(infra.payload) as SyncPayload;
  file.keys = [...(file.keys ?? []), key('k-free', { privateKey: 'PRIVATE-other' })];
  owner.activate();
  const env = owner.env(P2);
  const manager = env.manager;
  let injected = false;
  const result = await outcome(runTeamSyncWith(withProjectApplyContext({
    trigger: 'manual',
    getLocalData: () => owner.vault,
    applyResult: owner.applyResult,
  }, CHANNELS[P2]), {
    ...env,
    manager: {
      ...manager,
      syncAllProviders: async (payload, opts) => {
        if (!injected) {
          injected = true;
          infra.payload = file;
          infra.version += 1;
        }
        return manager.syncAllProviders(payload, opts);
      },
    },
  }));
  assert.ok(result instanceof projectSpaces.ProjectForeignItemError, 'the merged k-free is refused before anything leaves');
  assert.deepEqual(keyById(owner.vault, 'k-free'), before, 'Freedom\'s k-free is untouched');
  // The next round sees the file: 3.4 (never applied).
  assert.deepEqual(await owner.round(P2), { status: 'skipped', reason: 'idInOtherProject' });
  assert.deepEqual(keyById(owner.vault, 'k-free'), before);
});

// ---------------------------------------------------------------------------
// MP-10: a restore resets every project
// ---------------------------------------------------------------------------

test('MP-10 a restore resets every project: each agreement is voided, the journals and marks go, the next round of each is a union', async () => {
  const { freedom, infra, owner, ivan, petr } = await threeDevices();
  owner.activate();
  assert.equal(owner.agreement(TEAM).agreed, true);
  assert.equal(owner.agreement(P2).agreed, true);
  // A journal entry and a mark in each project.
  assert.ok(removals.addProjectRemovals(TEAM, [{ kind: 'hosts', id: 'gone', at: 1, hash: 'a'.repeat(64), pushed: true }]));
  assert.ok(removals.addProjectRemovals(P2, [{ kind: 'hosts', id: 'gone', at: 1, hash: 'a'.repeat(64), pushed: true }]));
  const mark = (id: string) => ({ kind: 'hosts' as const, id, what: 'changed' as const, hash: 'b'.repeat(64), at: 1, label: id });
  assert.ok(otherDeviceMarks.writeOtherDeviceMarks(TEAM, [mark('f1')]));
  assert.ok(otherDeviceMarks.writeOtherDeviceMarks(P2, [mark('i1')]));
  assert.equal(otherDeviceMarks.readOtherDeviceMarks(TEAM).marks.length, 1, 'a mark in Freedom');
  assert.equal(otherDeviceMarks.readOtherDeviceMarks(P2).marks.length, 1, 'a mark in «Infra»');
  const epoch = teamSyncConfig.readTeamSyncRestoreEpoch();
  owner.activate();
  voidAllProjectAgreementsForRestore();
  assert.equal(teamSyncConfig.readTeamSyncRestoreEpoch(), epoch + 1, 'one restore epoch for every project');
  assert.equal(owner.agreement(TEAM).agreed, false, 'Freedom is no longer agreed');
  assert.equal(owner.agreement(P2).agreed, false, '«Infra» is no longer agreed');
  assert.deepEqual(owner.journal(TEAM), []);
  assert.deepEqual(owner.journal(P2), []);
  assert.deepEqual(otherDeviceMarks.readOtherDeviceMarks(TEAM).marks, [], 'Freedom\'s marks go');
  assert.deepEqual(otherDeviceMarks.readOtherDeviceMarks(P2).marks, [], '«Infra»\'s marks go');
  assert.equal(globalThis.localStorage.getItem(`clowder_project_local_v1:${P2}::from_other_device_v1`), null);
  assert.equal(globalThis.localStorage.getItem('clowder_project_local_v1:team::from_other_device_v1'), null);
  assert.deepEqual(owner.list(TEAM).keys, ['k-free'], 'the lists stay');
  // The restored vault is an old one: it lacks f1 and i2 (both are in the project files).
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.filter((item) => item.id !== 'f1' && item.id !== 'i2') };
  // Each project's next round is a union (or the N5 question): nothing is removed from any file.
  for (const id of [TEAM, P2] as const) {
    const result = await outcome(owner.round(id, 'manual'));
    if (result instanceof Error) {
      assert.ok(result instanceof TeamSyncSkippedError, `${id}: ${String(result)}`);
      assert.equal((result as InstanceType<typeof TeamSyncSkippedError>).reason, 'joinNeedsConfirmation', `${id}: N5`);
    } else {
      assert.notEqual((result as TeamSyncRunResult).status, 'skipped', `${id}: a union`);
    }
  }
  assert.ok(hostById(freedom.payload, 'f1'), 'Freedom\'s file keeps f1');
  assert.ok(hostById(infra.payload, 'i2'), '«Infra»\'s file keeps i2');
  assert.ok(hostById(owner.vault, 'f1'), 'f1 came back from Freedom\'s file');
  assert.ok(hostById(owner.vault, 'i2'), 'i2 came back from «Infra»\'s file');
  assert.equal((await ivan.round(TEAM)).status, 'unchanged', 'Ivan lost nothing');
  assert.equal((await petr.round(P2)).status, 'unchanged', 'Petr lost nothing');
});

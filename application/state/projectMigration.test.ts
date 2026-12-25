/**
 * The Freedom migration (fork: Clowder projects, docs/clowder/projects-design.md
 * 6, 10.2 A2c): MIG-1 … MIG-11.
 *
 * Every "device" runs the real Freedom round (teamSyncRound.ts) with the real
 * migration step (projects/projectMigration.ts), the real slice rules and
 * space state (projects/teamSliceRules.ts, projectSpaceState.ts), the real
 * Freedom config and agreement (teamSyncConfig.ts), the real apply
 * (teamSyncApply.ts → applyProtectedSyncPayload, compare-and-set of 3.23)
 * and the real vault backup service of the main process
 * (electron/bridges/vaultBackupBridge.cjs, in a temp dir). Only the team
 * manager and the cloud are fakes: a shared fake bucket, a manager that
 * merges like the v1 manager and projects the upload like CloudSyncManager
 * (by references before migration_v1, the project's last line after it).
 * Each device has its own localStorage and its own backups.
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
import type {
  TeamSyncApplyContext,
  TeamSyncRoundEnvironment,
  TeamSyncRoundManager,
  TeamSyncRunOptions,
  TeamSyncRunResult,
  TeamSyncTrigger,
} from './teamSyncRound.ts';
import type { TeamSyncMigrationInput } from './projects/projectMigration.ts';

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
  trimBackups(input: { maxCount: number }): Promise<{ deletedCount: number; keptCount: number }>;
}

const require = createRequire(import.meta.url);
const vaultBackupBridge = require('../../electron/bridges/vaultBackupBridge.cjs') as {
  TEAM_SYNC_BACKUP_MAX_COUNT: number;
  PROJECT_MIGRATION_BACKUP_REASON: string;
  createVaultBackupService(options: unknown): BackupService;
};
const tempDirs: string[] = [];
const newBackupService = (): BackupService => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clowder-migration-test-'));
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
const storageKeys = await import('../../infrastructure/config/storageKeys.ts');
const teamSyncConfig = await import('../../infrastructure/services/teamSyncConfig.ts');
const localVaultBackups = await import('../localVaultBackups.ts');
const { applyTeamSyncResult } = await import('./teamSyncApply.ts');
const { runTeamSyncRound, runTeamSyncWith, TeamSyncSkippedError } = await import('./teamSyncRound.ts');
const { withProjectApplyContext } = await import('./projects/projectSyncEnvironment.ts');
const { projectTeamSyncStateFor } = await import('./projects/projectTeamSyncState.ts');
const spaceState = await import('./projects/projectSpaceState.ts');
const { teamSliceRulesForChannel } = await import('./projects/teamSliceRules.ts');
const migration = await import('./projects/projectMigration.ts');

const { copyId } = projectSpaces;
const FREEDOM = 'Freedom';
const ENC = 'enc:v1:djEwQVDWRdug3rd4g+FQA0GciphertextOfAnotherDevice==';
const LIST_KEY = 'clowder_project_local_v1:team::space_members_v1';
const MARK_KEY = 'clowder_project_local_v1:team::migration_v1';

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

const identity = (id: string, keyId: string): Identity => ({
  id,
  label: id,
  username: 'deploy',
  authMethod: 'key',
  keyId,
  created: 1,
} as Identity);

const vault = (overrides: Partial<TeamSyncLocalData> = {}): TeamSyncLocalData => ({
  hosts: [],
  keys: [],
  identities: [],
  proxyProfiles: [],
  snippets: [],
  customGroups: [FREEDOM, 'Private'],
  snippetPackages: [],
  groupConfigs: [],
  ...overrides,
});

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const ids = (items: ReadonlyArray<{ id: string }> | undefined) => (items ?? []).map((item) => item.id).sort();
const hostById = (data: { hosts: Host[] }, id: string) => data.hosts.find((item) => item.id === id);
const keyById = (data: { keys: SSHKey[] }, id: string) => data.keys.find((item) => item.id === id);

class OperationError extends Error {
  constructor() {
    super('The operation failed for an operation-specific reason');
    this.name = 'OperationError';
  }
}

// ---------------------------------------------------------------------------
// Cloud and devices
// ---------------------------------------------------------------------------

interface Cloud {
  version: number;
  key: string | null;
  payload: SyncPayload | null;
  uploads: number;
}

const newCloud = (): Cloud => ({ version: 0, key: null, payload: null, uploads: 0 });

const CHANNEL = resolveSyncVault('team', null);

/** One device: its vault, its own localStorage and backups, a fake Freedom manager. */
class Device {
  readonly storage = new Map<string, string>();
  readonly backups = newBackupService();
  anchor = 0;
  base: SyncPayload | null = null;
  /** The file as last inspected (CloudSyncManager: `projectInspectedFile`, compat-1). */
  inspected: SyncPayload | null = null;
  /** Clowder 1.1 here: the round runs the migration step (before: 1.0.0, no step). */
  upgraded = false;
  imports = 0;
  applies: Array<TeamSyncApplyContext | undefined> = [];
  migrationInputs: TeamSyncMigrationInput[] = [];
  /** Runs inside the protective backup: between computing a result and its import (3.23). */
  interfere: (() => void) | null = null;
  /** The next import writes the hosts and then the process "crashes" (6.2). */
  crashAfterHosts = false;
  readonly manager: TeamSyncRoundManager;

  constructor(readonly name: string, readonly cloud: Cloud, public vault: TeamSyncLocalData, groupPath: string | null = FREEDOM) {
    this.storage.set(storageKeys.STORAGE_KEY_TEAM_SYNC_CONFIG, JSON.stringify(
      groupPath ? { groupPath, joinDisabled: false } : { groupPath: null, joinDisabled: false },
    ));
    const device = this;
    const groupOf = () => projectTeamSyncStateFor(CHANNEL).readConfig().groupPath;
    /** Like CloudSyncManager: the base by the project view once the list is in force (A2b). */
    const viewBase = (base: SyncPayload | null): SyncPayload | null => {
      const groupPath = teamSync.readTeamGroupPathFromPayload(base);
      if (!base || !groupPath) return base;
      const space = spaceState.readProjectSpaceSnapshot(CHANNEL);
      return space
        ? projectSpaces.projectFileView(base, spaceState.projectScopeFor(space, groupPath))
        : teamSync.projectTeamPayload(base, groupPath);
    };
    this.manager = {
      getState: () => ({
        providers: { s3: { status: 'connected', config: { bucket: 'team' } } },
        syncState: 'IDLE',
        securityState: 'UNLOCKED',
      }),
      loadSyncBase: async () => viewBase(clone(device.base)),
      inspectProviderRemote: async () => {
        if (!cloud.payload) {
          device.inspected = null;
          return { remoteChanged: false, remoteFile: null, payload: null };
        }
        if (cloud.key !== 'K1') throw new OperationError();
        device.inspected = clone(cloud.payload);
        return {
          remoteChanged: cloud.version !== device.anchor,
          remoteFile: { meta: { version: cloud.version, updatedAt: cloud.version } } as never,
          payload: clone(cloud.payload),
        };
      },
      commitRemoteInspection: async (_provider, remoteFile, payload) => {
        device.base = clone(payload);
        device.anchor = (remoteFile as unknown as { meta: { version: number } }).meta.version;
      },
      syncAllProviders: async (payload, opts) => {
        const results = new Map<CloudProvider, SyncResult>();
        const groupPath = groupOf();
        if (!groupPath) throw new Error('Team group is not configured');
        let out: SyncPayload = clone(payload);
        let merged = false;
        let mergedWith: SyncPayload | null = null;
        if (cloud.payload && cloud.version !== device.anchor && opts?.conflictActionOverride !== 'upload-local') {
          const remoteRaw = clone(cloud.payload);
          teamSync.assertTeamPayloadMatchesGroup(remoteRaw, groupPath);
          const sides = teamSync.prepareTeamMergeSides(
            device.base,
            healPoisonedSecretsForMerge(out, remoteRaw, device.base),
            healPoisonedSecretsForMerge(remoteRaw, out, device.base),
          );
          out = stripSyncPayloadEncryptedCredentials(mergeSyncPayloads(device.base, sides.local, sides.remote).payload);
          merged = true;
          mergedWith = remoteRaw;
        }
        const finding = detectSuspiciousShrink(out, device.base, device.base ? null : cloud.payload);
        if (finding.suspicious && !opts?.overrideShrink) {
          results.set('s3', { success: false, provider: 's3', action: 'none', shrinkBlocked: true, finding });
          return results;
        }
        // CloudSyncManager.decorateOutgoingPayload: by references, or the project's last line (A2b;
        // the ids the round holds outside the project never allowed by the merged file, 3.4 / 3.4a;
        // outside snippet targets kept only as the inspected or merged file has them, compat-1).
        const space = spaceState.readProjectSpaceSnapshot(CHANNEL);
        const mergedIds = projectSpaces.credentialIdsOf(mergedWith);
        out = space
          ? projectSpaces.projectOutgoingPayload(out, spaceState.projectScopeFor(space, groupPath), [
              space.project.members,
              projectSpaces.credentialIdsOf(device.base),
              opts?.refuseMergedIds ? projectSpaces.minusCredentialIds(mergedIds, opts.refuseMergedIds) : mergedIds,
            ], [...(device.inspected ? [device.inspected] : []), ...(mergedWith ? [mergedWith] : [])])
          : teamSync.projectTeamPayload(out, groupPath);
        const mergedOut = clone(out);
        out = withSyncReliabilityMeta(out, device.base, { deviceId: device.name, now: Date.now() });
        cloud.version += 1;
        cloud.key = 'K1';
        cloud.payload = clone(out);
        cloud.uploads += 1;
        device.anchor = cloud.version;
        device.base = clone(out);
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

  /** This device's localStorage and backups are the ones the modules see now. */
  activate(): this {
    storage = this.storage;
    backups = this.backups;
    return this;
  }

  /** The environment of `createProjectSyncEnvironment('team')`, with the fake manager. */
  env(): TeamSyncRoundEnvironment {
    const state = projectTeamSyncStateFor(CHANNEL);
    const step = migration.createFreedomMigrationStep();
    return {
      manager: this.manager,
      isRestoreInProgress: () => false,
      hasInterruptedApply: () => Boolean(localVaultBackups.readInterruptedVaultApply()),
      ensureUnlocked: async () => true,
      readConfig: () => state.readConfig(),
      adoptGroupPath: (groupPath) => state.setGroupPath(groupPath).groupPath,
      hasPersistedHosts: () => this.vault.hosts.length > 0,
      readAgreement: () => state.readAgreement(),
      writeAgreement: (next) => state.writeAgreement(next),
      readRestoreEpoch: teamSyncConfig.readTeamSyncRestoreEpoch,
      sliceRules: () => teamSliceRulesForChannel(CHANNEL),
      ...(this.upgraded
        ? {
            migrate: (input: TeamSyncMigrationInput) => {
              this.migrationInputs.push(input);
              return step(input);
            },
          }
        : {}),
    };
  }

  /** The window's full payload (the protective backup's content). */
  payload(): SyncPayload {
    return { ...clone(this.vault), syncedAt: Date.now() } as SyncPayload;
  }

  /** The apply of AppSideEffects: applyTeamSyncResult with the round's context, the real protective backup. */
  readonly applyResult = (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => {
    this.applies.push(context);
    return applyTeamSyncResult(result, {
      buildPreApplyPayload: () => {
        const before = this.payload();
        const interfere = this.interfere;
        this.interfere = null;
        interfere?.();
        return before;
      },
      importVaultData: (json) => {
        this.imports += 1;
        const imported = JSON.parse(json) as TeamSyncApplyResult;
        if (this.crashAfterHosts) {
          // The importer writes hosts and keys separately (6.2): a crash between them.
          this.crashAfterHosts = false;
          this.vault = { ...this.vault, hosts: imported.hosts };
          throw new Error('The window crashed between writing hosts and keys');
        }
        this.vault = imported;
      },
      currentHosts: this.vault.hosts,
      translateProtectiveBackupFailure: (message) => message,
      context,
    });
  };

  /** One round of Freedom as `runProjectSync('team')` runs it. */
  round(trigger: TeamSyncTrigger = 'auto', extra: Partial<TeamSyncRunOptions> = {}): Promise<TeamSyncRunResult> {
    this.activate();
    migration.clearStaleFreedomProjectSpace(projectTeamSyncStateFor(CHANNEL).readConfig());
    return runTeamSyncWith(withProjectApplyContext({
      trigger,
      getLocalData: () => this.vault,
      applyResult: this.applyResult,
      ...extra,
    }, CHANNEL), this.env());
  }

  /** A round on another machine: not serialized with this process's rounds. */
  roundElsewhere(trigger: TeamSyncTrigger = 'auto'): Promise<TeamSyncRunResult> {
    this.activate();
    return runTeamSyncRound(withProjectApplyContext({
      trigger,
      getLocalData: () => this.vault,
      applyResult: this.applyResult,
    }, CHANNEL), this.env());
  }

  /** Rounds until the migration ran (at most `limit`); returns every result. */
  async roundsUntilMigrated(limit = 3): Promise<TeamSyncRunResult[]> {
    const results: TeamSyncRunResult[] = [];
    for (let index = 0; index < limit; index += 1) {
      const result = await this.round();
      results.push(result);
      if (result.migrated) break;
    }
    return results;
  }

  members() {
    return this.storage.has(LIST_KEY) ? JSON.parse(this.storage.get(LIST_KEY)!) as { keys: string[]; identities: string[]; proxyProfiles: string[] } : null;
  }

  mark() {
    return this.storage.has(MARK_KEY) ? JSON.parse(this.storage.get(MARK_KEY)!) as { v: number; at: number; copies: number; skipped: number } : null;
  }

  agreement() {
    this.activate();
    return teamSyncConfig.readTeamSyncAgreement();
  }

  /** What `withTeamSyncRestoreGuard` does before a restore applies (P4f). */
  voidForRestore(): void {
    this.activate();
    teamSyncConfig.voidTeamSyncAgreementForRestore();
  }
}

const migratedOf = (results: TeamSyncRunResult[]) => results.find((result) => result.migrated)?.migrated;

/**
 * The shared Freedom of 1.0.0: f1 on key K1, f2 on identity I1 (its key
 * K2). The owner's personal host uses K1; Ivan's personal hosts use K1 and
 * I1. Both synced on 1.0.0 (the file is by references).
 */
const K1 = 'k-deploy';
const K2 = 'k-identity';
const I1 = 'i-deploy';
const freedomItems = () => ({
  hosts: [host('f1', FREEDOM, { identityFileId: K1 }), host('f2', FREEDOM, { identityId: I1 })],
  keys: [key(K1, { label: 'deploy' }), key(K2, { label: 'identity key' })],
  identities: [identity(I1, K2)],
});

async function freedomOn100(options: { ownerPersonal?: boolean; ivanPersonal?: boolean } = {}) {
  const cloud = newCloud();
  const shared = freedomItems();
  const owner = new Device('owner', cloud, vault({
    ...clone(shared),
    hosts: [
      ...clone(shared.hosts),
      ...(options.ownerPersonal === false ? [] : [host('p-owner', 'Private', { identityFileId: K1 })]),
    ],
    keys: [...clone(shared.keys), key('k-personal')],
  }));
  const ivan = new Device('ivan', cloud, vault());
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');
  assert.equal((await ivan.round()).status, 'unchanged');
  if (options.ivanPersonal !== false) {
    ivan.vault = {
      ...ivan.vault,
      hosts: [...ivan.vault.hosts, host('p-ivan1', 'Private', { identityFileId: K1 }), host('p-ivan2', 'Private', { identityId: I1 })],
    };
  }
  assert.equal((await ivan.round()).status, 'unchanged', 'personal hosts are nothing of the team');
  return { cloud, owner, ivan };
}

const fileText = (cloud: Cloud) => JSON.stringify(cloud.payload);

// ---------------------------------------------------------------------------
// MIG-1
// ---------------------------------------------------------------------------

test('MIG-1 two devices, one Freedom file, other personal hosts → the same list; copies with the same ids where both need them', async () => {
  const { cloud, owner, ivan } = await freedomOn100();
  owner.upgraded = true;
  ivan.upgraded = true;
  const ownerRun = migratedOf(await owner.roundsUntilMigrated());
  const ivanRun = migratedOf(await ivan.roundsUntilMigrated());
  assert.ok(ownerRun && ivanRun, 'both migrated');

  // The same list on both: exactly what the file holds (6.2, determinism).
  const expected = { v: 1, keys: [K1, K2], identities: [I1], proxyProfiles: [] };
  assert.deepEqual(owner.members(), expected);
  assert.deepEqual(ivan.members(), expected);
  assert.deepEqual(projectSpaces.credentialIdsOf(cloud.payload), { keys: [K1, K2], identities: [I1], proxyProfiles: [] });

  // Copies where each device's personal items need them, with the same ids.
  const k1Copy = copyId('personal', K1);
  assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, k1Copy);
  assert.equal(hostById(ivan.vault, 'p-ivan1')?.identityFileId, k1Copy, 'the same id on both devices');
  const i1Copy = copyId('personal', I1);
  const k2Copy = copyId('personal', K2);
  assert.equal(hostById(ivan.vault, 'p-ivan2')?.identityId, i1Copy);
  assert.equal(ivan.vault.identities?.find((item) => item.id === i1Copy)?.keyId, k2Copy, 'the identity copy uses the key copy');
  assert.deepEqual({ owner: ownerRun.copies, ivan: ivanRun.copies }, { owner: 1, ivan: 3 });
  assert.deepEqual(ids(owner.vault.keys), [K1, K2, 'k-personal', k1Copy].sort());
  assert.deepEqual(ids(ivan.vault.keys), [K1, K2, k1Copy, k2Copy].sort());
  // The same copy of K1 on both (content of the source, without id and order).
  const strip = (item: SSHKey | undefined) => {
    const { order: _order, ...rest } = (item ?? {}) as SSHKey & { order?: number };
    return rest;
  };
  assert.deepEqual(strip(keyById(owner.vault, k1Copy)), strip(keyById(ivan.vault, k1Copy)));
  // Freedom's hosts are untouched on both.
  for (const device of [owner, ivan]) {
    assert.equal(hostById(device.vault, 'f1')?.identityFileId, K1);
    assert.equal(hostById(device.vault, 'f2')?.identityId, I1);
    assert.deepEqual(device.mark() && { v: device.mark()!.v, skipped: device.mark()!.skipped }, { v: 1, skipped: 0 });
  }
  assert.equal(owner.mark()?.copies, 1);
  assert.equal(ivan.mark()?.copies, 3);
});

// ---------------------------------------------------------------------------
// MIG-2
// ---------------------------------------------------------------------------

test('MIG-2 a repeat (M1–M3 again) → importVaultData is not called', async () => {
  const { owner } = await freedomOn100();
  owner.upgraded = true;
  assert.ok(migratedOf(await owner.roundsUntilMigrated()));
  assert.equal(owner.imports, 1, 'the migration wrote the vault once');
  const backupsBefore = (await owner.backups.listBackups()).length;
  // The mark and the list are lost (a failed write, a cleared storage): the next round repeats M1–M3.
  owner.storage.delete(MARK_KEY);
  owner.storage.delete(LIST_KEY);
  const again = migratedOf(await owner.roundsUntilMigrated());
  assert.ok(again, 'migrated again');
  assert.equal(owner.imports, 1, 'importVaultData is not called: the copies and switches are there');
  assert.deepEqual({ copies: again.copies, applied: again.applied }, { copies: 0, applied: false });
  assert.equal((await owner.backups.listBackups()).length, backupsBefore, 'no backup either');
  assert.deepEqual(owner.members()?.keys, [K1, K2]);
  assert.equal(owner.mark()?.copies, 0);
  assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, copyId('personal', K1));
});

// ---------------------------------------------------------------------------
// MIG-3
// ---------------------------------------------------------------------------

test('MIG-3 a migration round with no other change uploads nothing: the file in the fake bucket is byte for byte the same', async () => {
  // The owner has personal uses (the migration writes the vault, the round
  // ends); Ivan has none (nothing written, the round goes on by the list).
  const { cloud, owner, ivan } = await freedomOn100({ ivanPersonal: false });
  const before = fileText(cloud);
  const { version, uploads } = cloud;
  owner.upgraded = true;
  ivan.upgraded = true;
  const ownerRuns = await owner.roundsUntilMigrated();
  const ivanRuns = await ivan.roundsUntilMigrated();
  assert.equal(migratedOf(ownerRuns)?.applied, true);
  assert.equal(migratedOf(ivanRuns)?.applied, false);
  assert.deepEqual(ivanRuns.at(-1), {
    status: 'unchanged',
    migrated: { copies: 0, skipped: 0, applied: false, warnings: [] },
  }, 'Ivan: migrated and, by the list, up to date in the same round');
  // A few more rounds on both, now by the list (M4): still up to date.
  for (const device of [owner, ivan, owner, ivan]) {
    assert.deepEqual(await device.round(), { status: 'unchanged' });
  }
  assert.equal(fileText(cloud), before, 'byte for byte the same file');
  assert.deepEqual({ version: cloud.version, uploads: cloud.uploads }, { version, uploads }, 'nothing uploaded');
  assert.ok(owner.mark() && ivan.mark());
});

// ---------------------------------------------------------------------------
// MIG-4
// ---------------------------------------------------------------------------

test('MIG-4 a key only in the base is not listed; the Freedom host is on the key from the file', async () => {
  const KP = 'k-old';
  const KF = 'k-new';
  const cloud = newCloud();
  const owner = new Device('owner', cloud, vault({
    hosts: [host('f1', FREEDOM, { identityFileId: KP }), host('p-owner', 'Private', { identityFileId: KP })],
    keys: [key(KP)],
  }));
  const ivan = new Device('ivan', cloud, vault());
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');
  // Ivan (still 1.0.0) puts f1 on a new key: the file stops sharing KP.
  ivan.vault = {
    ...ivan.vault,
    hosts: ivan.vault.hosts.map((item) => (item.id === 'f1' ? { ...item, identityFileId: KF } : item)),
    keys: [...ivan.vault.keys, key(KF)],
  };
  assert.equal((await ivan.round()).status, 'pushed');
  assert.deepEqual(ids(cloud.payload?.keys), [KF]);
  assert.deepEqual(ids(owner.base?.keys), [KP], 'the owner\'s base still has KP');

  // The owner upgrades: the pull comes first, then M1 by the file.
  owner.upgraded = true;
  const runs = await owner.roundsUntilMigrated();
  assert.deepEqual(runs[0], { status: 'pulled' }, 'the pull changed the vault: the migration waits for the next round');
  assert.ok(migratedOf(runs), 'migrated on the next round');
  assert.deepEqual(owner.members(), { v: 1, keys: [KF], identities: [], proxyProfiles: [] }, 'KP is not listed: it is personal');
  assert.equal(hostById(owner.vault, 'f1')?.identityFileId, KF, 'the Freedom host is on the key from the file');
  assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, KP, 'the personal host keeps the personal key, no copy');
  assert.equal(migratedOf(runs)?.copies, 0);
  // KP never goes back into the file.
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.map((item) => (item.id === 'f1' ? { ...item, port: 2222 } : item)) };
  assert.equal((await owner.round()).status, 'pushed');
  assert.deepEqual(ids(cloud.payload?.keys), [KF]);

  // The step itself never merges the base into the list (№ 48).
  const step = migration.createFreedomMigrationStep({
    hasMark: () => false,
    readProjects: () => [],
    membersWritable: () => true,
    writeMembers: (next) => {
      written = next;
      return true;
    },
    writeMark: () => true,
    now: () => 1,
  });
  let written: unknown = null;
  const data = vault({ hosts: [host('f1', FREEDOM, { identityFileId: KF })], keys: [key(KF), key(KP)] });
  const file = teamSync.buildTeamPayload(data, FREEDOM) as SyncPayload;
  const base = { ...file, keys: [key(KF), key(KP)] };
  const outcome = await step({
    groupPath: FREEDOM,
    file,
    fileExists: true,
    base,
    record: { groupPath: FREEDOM, agreed: true, privateIds: { hosts: [], snippets: [] }, renamedFrom: null },
    pulledChanges: false,
    getLocalData: () => data,
    applyResult: () => assert.fail('nothing to write'),
    isAgreementIntact: () => true,
  });
  assert.equal(outcome.status, 'migrated');
  assert.deepEqual(written, { v: 1, keys: [KF], identities: [], proxyProfiles: [] });
  // No file in the cloud at all (deleted): the agreed base is the source.
  written = null;
  await step({
    groupPath: FREEDOM,
    file: null,
    fileExists: false,
    base,
    record: { groupPath: FREEDOM, agreed: true, privateIds: { hosts: [], snippets: [] }, renamedFrom: null },
    pulledChanges: false,
    getLocalData: () => data,
    applyResult: () => assert.fail('nothing to write'),
    isAgreementIntact: () => true,
  });
  assert.deepEqual(written, { v: 1, keys: [KF, KP], identities: [], proxyProfiles: [] });
});

// ---------------------------------------------------------------------------
// MIG-5
// ---------------------------------------------------------------------------

const noMigration = (device: Device) => {
  assert.equal(device.mark(), null, 'no migration_v1');
  assert.equal(device.members(), null, 'no list');
};

test('MIG-5 another group\'s file, an unanswered N5 or R6, joinDisabled → no M1 and no migration_v1', async () => {
  // A teammate renamed the group (the file is another group's): a mismatch, nothing applied.
  {
    const { cloud, owner, ivan } = await freedomOn100();
    ivan.activate();
    ivan.storage.set(storageKeys.STORAGE_KEY_TEAM_SYNC_CONFIG, JSON.stringify({ groupPath: 'Freedom-2', joinDisabled: false }));
    ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.map((item) => (item.group === FREEDOM ? { ...item, group: 'Freedom-2' } : item)) };
    assert.equal((await ivan.round('auto', { teamReplace: { groupPath: 'Freedom-2', replacesGroupPath: FREEDOM } })).status, 'pushed');
    assert.equal(teamSync.readTeamGroupPathFromPayload(cloud.payload), 'Freedom-2');
    owner.upgraded = true;
    await assert.rejects(owner.round('manual'), (error: unknown) => error instanceof teamSync.TeamSyncScopeMismatchError,
      'the agreed group\'s file is another group\'s: refused');
    noMigration(owner);
    assert.equal(owner.migrationInputs.length, 0, 'the step is never asked');
  }
  // R6: a group picked here while the file is Freedom's, nothing agreed for it.
  {
    const { owner } = await freedomOn100();
    owner.upgraded = true;
    owner.activate();
    migration.changeFreedomGroup(() => teamSyncConfig.setTeamSyncGroupPath('Private'));
    const asked = await owner.round('manual').catch((error: unknown) => error);
    assert.ok(asked instanceof TeamSyncSkippedError && asked.reason === 'joinNeedsConfirmation', `R6 asked (got ${String(asked)})`);
    assert.equal(asked.joinConflict?.teamFileGroupPath, FREEDOM);
    noMigration(owner);
  }
  // N5: the group picked again with an own host the file does not know.
  {
    const { owner } = await freedomOn100();
    owner.upgraded = true;
    owner.activate();
    migration.changeFreedomGroup(() => teamSyncConfig.setTeamSyncGroupPath(null));
    migration.changeFreedomGroup(() => teamSyncConfig.setTeamSyncGroupPath(FREEDOM));
    owner.vault = { ...owner.vault, hosts: [...owner.vault.hosts, host('f-own', FREEDOM)] };
    assert.deepEqual(await owner.round(), {
      status: 'skipped',
      reason: 'joinNeedsConfirmation',
      joinConflict: { groupPath: FREEDOM, hosts: 1, snippets: 0 },
    }, 'N5 asked');
    noMigration(owner);
    // Answered: «Объединить с командой» — then the migration runs.
    const merged = await owner.round('manual', { teamMerge: { groupPath: FREEDOM } });
    assert.equal(merged.status, 'pulled');
    assert.ok(migratedOf([merged, ...await owner.roundsUntilMigrated()]), 'after the answer the migration runs');
  }
  // «Не выбрана» (joinDisabled): nothing runs.
  {
    const { owner } = await freedomOn100();
    owner.upgraded = true;
    owner.activate();
    migration.changeFreedomGroup(() => teamSyncConfig.setTeamSyncGroupPath(null));
    assert.deepEqual(await owner.round(), { status: 'skipped', reason: 'joinDisabled' });
    noMigration(owner);
  }
});

// ---------------------------------------------------------------------------
// MIG-6
// ---------------------------------------------------------------------------

test('MIG-6 «Не выбрана» erases the list and migration_v1', async () => {
  const { owner, cloud } = await freedomOn100();
  owner.upgraded = true;
  assert.ok(migratedOf(await owner.roundsUntilMigrated()));
  assert.ok(owner.mark() && owner.members());
  owner.activate();
  assert.equal(spaceState.isProjectSpaceListInForce('team'), true);
  // «Не выбрана» (and «Не подключаться», the same call in the Team tab).
  migration.changeFreedomGroup(() => teamSyncConfig.setTeamSyncGroupPath(null));
  noMigration(owner);
  assert.equal(spaceState.isProjectSpaceListInForce('team'), false, 'Freedom is by references again');
  // The group again: M1 runs anew from its file; the copies are reused.
  migration.changeFreedomGroup(() => teamSyncConfig.setTeamSyncGroupPath(FREEDOM));
  const imports = owner.imports;
  const again = migratedOf(await owner.roundsUntilMigrated());
  assert.ok(again);
  assert.equal(owner.imports, imports, 'nothing to write again');
  assert.deepEqual(owner.members()?.keys, [K1, K2]);

  // Another group picked: erased too (the list was the previous group's file).
  migration.changeFreedomGroup(() => teamSyncConfig.setTeamSyncGroupPath('Private'));
  noMigration(owner);
  migration.changeFreedomGroup(() => teamSyncConfig.setTeamSyncGroupPath(FREEDOM));
  assert.ok(migratedOf(await owner.roundsUntilMigrated()));
  // The same group picked again changes nothing.
  migration.changeFreedomGroup(() => teamSyncConfig.setTeamSyncGroupPath(FREEDOM));
  assert.ok(owner.mark());
  // «Переключиться на группу X» that moves the agreed record (a teammate renamed it) keeps them.
  owner.activate();
  migration.changeFreedomGroup(() => teamSyncConfig.switchTeamSyncGroupToTeamFile('Freedom-renamed'));
  assert.ok(owner.mark() && owner.members(), 'a followed switch keeps the list');
  assert.equal(owner.agreement().renamedFrom, FREEDOM);
  // A mark left without a group (e.g. «Не выбрана» in 1.0.0) is erased before the next round.
  owner.storage.set(storageKeys.STORAGE_KEY_TEAM_SYNC_CONFIG, JSON.stringify({ groupPath: null, joinDisabled: true }));
  assert.deepEqual(await owner.round(), { status: 'skipped', reason: 'joinDisabled' });
  noMigration(owner);
  assert.ok(cloud.payload);
});

// ---------------------------------------------------------------------------
// MIG-7
// ---------------------------------------------------------------------------

test('MIG-7 a crash between writing hosts and keys → the interrupted-apply mark; restoring «before_project_migration» → the next round migrates, dangling references repaired', async () => {
  const k1Copy = copyId('personal', K1);
  // (a) Restore the backup «Перед переходом на проекты».
  {
    const { owner } = await freedomOn100();
    owner.upgraded = true;
    owner.crashAfterHosts = true;
    await assert.rejects(owner.round(), /crashed between writing hosts and keys/);
    owner.activate();
    assert.ok(localVaultBackups.readInterruptedVaultApply(), 'the interrupted-apply mark stays');
    noMigration(owner);
    assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, k1Copy, 'the hosts were written…');
    assert.equal(keyById(owner.vault, k1Copy), undefined, '…the copy was not: a dangling reference');
    assert.deepEqual(await owner.round(), { status: 'skipped', reason: 'interruptedApply' }, 'sync stands still');
    // «Восстановить копию «Перед переходом на проекты»».
    const listed = await owner.backups.listBackups();
    const point = listed.find((item) => item.reason === 'before_project_migration');
    assert.ok(point, 'the backup is listed with its reason');
    const restored = await owner.backups.readBackup({ id: point.id });
    owner.voidForRestore();
    await localVaultBackups.applyProtectedSyncPayload({
      buildPreApplyPayload: () => owner.payload(),
      applyPayload: () => {
        owner.vault = vault(clone(restored.payload) as Partial<TeamSyncLocalData>);
      },
      translateProtectiveBackupFailure: (message) => message,
    });
    assert.equal(localVaultBackups.readInterruptedVaultApply(), null, 'the restore clears the mark');
    assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, K1, 'the vault from before the migration');
    assert.equal(owner.agreement().agreed, false, 'the restore voided the agreement (P4f)');
    const run = migratedOf(await owner.roundsUntilMigrated());
    assert.ok(run, 'the next round migrates');
    assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, k1Copy);
    assert.ok(keyById(owner.vault, k1Copy));
    assert.ok(owner.mark());
  }
  // (b) «Продолжить синхронизацию» without a restore: the split repairs the dangling reference.
  {
    const { owner } = await freedomOn100();
    owner.upgraded = true;
    owner.crashAfterHosts = true;
    await assert.rejects(owner.round(), /crashed/);
    owner.activate();
    localVaultBackups.clearInterruptedVaultApply();
    assert.equal(keyById(owner.vault, k1Copy), undefined);
    const run = migratedOf(await owner.roundsUntilMigrated());
    assert.ok(run, 'migrated');
    assert.equal(run.copies, 1, 'the missing copy is made again');
    assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, k1Copy);
    assert.equal(keyById(owner.vault, k1Copy)?.privateKey, `PRIVATE-${K1}`);
    assert.equal(hostById(owner.vault, 'f1')?.identityFileId, K1);
  }
});

// ---------------------------------------------------------------------------
// MIG-8
// ---------------------------------------------------------------------------

test('MIG-8 an unreadable key → no copy, a warning; the list and migration_v1 are written with skipped: 1', async () => {
  const KN = 'k-nohost';
  const { cloud, owner, ivan } = await freedomOn100({ ivanPersonal: false });
  // Ivan migrated, and a key no host uses is in Freedom (made in the project there).
  ivan.upgraded = true;
  assert.ok(migratedOf(await ivan.roundsUntilMigrated()));
  ivan.activate();
  spaceState.writeProjectSpaceMembers('team', { v: 1, keys: [K1, K2, KN], identities: [I1], proxyProfiles: [] });
  ivan.vault = { ...ivan.vault, keys: [...ivan.vault.keys, key(KN, { label: 'no host' })] };
  assert.equal((await ivan.round()).status, 'pushed');
  assert.ok(keyById(cloud.payload as SyncPayload, KN), 'in the file');
  // On the owner the same key came over personal sync from another computer:
  // its secret is not readable here; a personal host uses it.
  owner.vault = {
    ...owner.vault,
    hosts: [...owner.vault.hosts, host('p-owner2', 'Private', { identityFileId: KN })],
    keys: [...owner.vault.keys, key(KN, { label: 'no host', privateKey: ENC })],
  };
  owner.upgraded = true;
  const run = migratedOf(await owner.roundsUntilMigrated());
  assert.ok(run, 'migrated');
  assert.deepEqual({ copies: run.copies, skipped: run.skipped }, { copies: 1, skipped: 1 });
  assert.deepEqual(run.warnings.map((item) => [item.kind, item.id, item.reason, item.personalHosts]), [['keys', KN, 'unreadableSecret', 1]]);
  assert.equal(keyById(owner.vault, copyId('personal', KN)), undefined, 'no copy');
  assert.equal(hostById(owner.vault, 'p-owner2')?.identityFileId, KN, 'the personal host keeps the reference');
  assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, copyId('personal', K1), 'the rest goes on');
  assert.deepEqual(owner.members()?.keys, [K1, K2, KN]);
  assert.deepEqual({ copies: owner.mark()?.copies, skipped: owner.mark()?.skipped }, { copies: 1, skipped: 1 });
  // By the list the unreadable key now stops the round (3.19a) until «Взять версию проекта».
  const uploads = cloud.uploads;
  const asked = await owner.round('manual').catch((error: unknown) => error);
  assert.ok(asked instanceof TeamSyncSkippedError && asked.reason === 'credentialsUnavailable');
  const taken = await owner.round('manual', { teamTakeUnreadable: { groupPath: FREEDOM } });
  assert.equal(taken.status, 'pulled');
  assert.equal(keyById(owner.vault, KN)?.privateKey, `PRIVATE-${KN}`);
  assert.equal(cloud.uploads, uploads);
  assert.equal(JSON.stringify(cloud.payload).includes('enc:v1'), false);
});

// ---------------------------------------------------------------------------
// MIG-9
// ---------------------------------------------------------------------------

test('MIG-9 a personal apply between computing and import → nothing written; the repeat succeeds', async () => {
  const { owner } = await freedomOn100();
  owner.upgraded = true;
  // A personal sync apply lands inside the protective backup, right before the import.
  owner.interfere = () => {
    owner.vault = { ...owner.vault, hosts: [...owner.vault.hosts, host('p-from-personal-sync', 'Private')] };
  };
  assert.deepEqual(await owner.round(), { status: 'skipped', reason: 'staleData' });
  assert.equal(owner.imports, 0, 'importVaultData was not called');
  noMigration(owner);
  assert.ok(hostById(owner.vault, 'p-from-personal-sync'), 'the personal change is intact');
  assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, K1);
  // The runner repeats the round 3 s later.
  const run = migratedOf(await owner.roundsUntilMigrated());
  assert.ok(run);
  assert.ok(hostById(owner.vault, 'p-from-personal-sync'), 'still there after the migration');
  assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, copyId('personal', K1));
  assert.ok(owner.mark());
});

// ---------------------------------------------------------------------------
// MIG-10
// ---------------------------------------------------------------------------

test('MIG-10 the «before_project_migration» backup is not pushed out by 6 team backups', async () => {
  assert.equal(vaultBackupBridge.PROJECT_MIGRATION_BACKUP_REASON, 'before_project_migration');
  const { owner } = await freedomOn100();
  owner.upgraded = true;
  assert.ok(migratedOf(await owner.roundsUntilMigrated()));
  const migrationApply = owner.applies.find((context) => context?.backupReason === 'before_project_migration');
  assert.ok(migrationApply, 'the migration apply asks for «Перед переходом на проекты»');
  assert.equal(migrationApply.backupScope, undefined);
  let listed = await owner.backups.listBackups();
  const point = listed.find((item) => item.reason === 'before_project_migration');
  assert.ok(point, 'written by the real backup service');
  assert.equal(point.scope, undefined, 'the personal queue: no team scope');
  assert.equal(listed.filter((item) => item.reason === 'before_team_sync').length, 0, 'the migration took no team backup');
  // Six Freedom pulls later (the team keeps its newest five).
  for (let index = 0; index < 6; index += 1) {
    const payload = owner.payload();
    payload.hosts = [...payload.hosts, host(`team-${index}`, FREEDOM)];
    await owner.backups.createBackup({ payload, reason: 'before_team_sync', maxCount: 20 });
  }
  listed = await owner.backups.listBackups();
  assert.equal(listed.filter((item) => item.reason === 'before_team_sync').length, vaultBackupBridge.TEAM_SYNC_BACKUP_MAX_COUNT);
  assert.ok(listed.some((item) => item.id === point.id), 'the migration backup is still there');
  // It is a restore point of the personal retention.
  await owner.backups.trimBackups({ maxCount: 1 });
  listed = await owner.backups.listBackups();
  assert.ok(listed.some((item) => item.id === point.id), 'the newest personal restore point');
  assert.equal(listed.filter((item) => item.reason !== 'before_team_sync').length, 1);
});

// ---------------------------------------------------------------------------
// MIG-11
// ---------------------------------------------------------------------------

test('MIG-11 a failed write of the list → no migration_v1, the round stops', async () => {
  const { owner, cloud } = await freedomOn100();
  owner.upgraded = true;
  const uploads = cloud.uploads;
  failWrites = (storageKey) => storageKey === LIST_KEY;
  try {
    await assert.rejects(owner.round('manual'), (error: unknown) =>
      error instanceof TeamSyncSkippedError && error.reason === 'projectStateWriteFailed');
    assert.deepEqual(await owner.round(), { status: 'skipped', reason: 'projectStateWriteFailed' }, 'the runner skips too');
  } finally {
    failWrites = null;
  }
  noMigration(owner);
  assert.equal(cloud.uploads, uploads, 'nothing uploaded');
  // A failed write of the mark after the list: the list alone is not in force.
  failWrites = (storageKey) => storageKey === MARK_KEY;
  try {
    assert.deepEqual(await owner.round(), { status: 'skipped', reason: 'projectStateWriteFailed' });
  } finally {
    failWrites = null;
  }
  assert.equal(owner.mark(), null);
  owner.activate();
  assert.equal(spaceState.isProjectSpaceListInForce('team'), false);
  // The next round repeats M1–M3 (the copies are there: nothing to write).
  const imports = owner.imports;
  const run = migratedOf(await owner.roundsUntilMigrated());
  assert.ok(run);
  assert.equal(owner.imports, imports);
  assert.ok(owner.mark() && owner.members());
});

// ---------------------------------------------------------------------------
// A2d carry-over (A2c verifier): the migration import keeps the rest of the vault
// ---------------------------------------------------------------------------

test('MIG-12 (A2d carry-over) the migration import keeps a snippet, a snippet package, a personal group config and an empty custom group', async () => {
  const { owner, cloud } = await freedomOn100();
  // Personal items of every other collection the import replaces (toApplyResult in projectMigration.ts).
  const snippets = [
    { id: 's-loose', label: 'loose snippet', command: 'uptime', tags: [] },
    { id: 's-packaged', label: 'packaged snippet', command: 'df -h', tags: [], package: 'Private/tools' },
  ] as unknown as TeamSyncLocalData['snippets'];
  owner.vault = {
    ...owner.vault,
    snippets,
    snippetPackages: ['Private/tools'],
    customGroups: [...owner.vault.customGroups, 'Empty'],
    // The personal group config uses the Freedom key: M2 switches it to the personal copy.
    groupConfigs: [{ path: 'Private', identityFileId: K1, port: 2200 } as never],
  };
  assert.equal((await owner.round()).status, 'unchanged', 'nothing of it is Freedom\'s');
  const fileBefore = fileText(cloud);
  owner.upgraded = true;
  const imports = owner.imports;
  const run = migratedOf(await owner.roundsUntilMigrated());
  assert.ok(run?.applied, 'the migration wrote the vault (the personal host and config needed copies)');
  assert.equal(owner.imports, imports + 1, 'through one import');
  const copy = copyId('personal', K1);
  assert.deepEqual(owner.vault.snippets, snippets, 'both snippets survive the import');
  assert.deepEqual(owner.vault.snippetPackages, ['Private/tools'], 'the snippet package survives');
  assert.ok(owner.vault.customGroups.includes('Empty'), 'the empty custom group survives');
  assert.deepEqual(owner.vault.customGroups, [FREEDOM, 'Private', 'Empty']);
  assert.deepEqual(owner.vault.groupConfigs, [{ path: 'Private', identityFileId: copy, port: 2200 }],
    'the personal group config survives, switched to the personal copy (3.7)');
  assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, copy);
  assert.equal(fileText(cloud), fileBefore, 'the Freedom file is not changed by the migration');
});

// ---------------------------------------------------------------------------
// Fork safety of M1 (3.4a next to M1) and the record's compare-and-set (M3)
// ---------------------------------------------------------------------------

test('A2c: M1 never lists a file id that is a personal item here with other content (3.4a); the round by the list then asks', async () => {
  const KC = 'k-collides';
  const { cloud, owner, ivan } = await freedomOn100({ ivanPersonal: false });
  ivan.upgraded = true;
  assert.ok(migratedOf(await ivan.roundsUntilMigrated()));
  ivan.activate();
  spaceState.writeProjectSpaceMembers('team', { v: 1, keys: [K1, K2, KC], identities: [I1], proxyProfiles: [] });
  ivan.vault = { ...ivan.vault, keys: [...ivan.vault.keys, key(KC, { label: 'Ivan\'s', privateKey: 'IVAN' })] };
  assert.equal((await ivan.round()).status, 'pushed');
  // The owner holds his own personal key with that id and other content.
  owner.vault = { ...owner.vault, keys: [...owner.vault.keys, key(KC, { label: 'mine', privateKey: 'MINE' })] };
  owner.upgraded = true;
  assert.ok(migratedOf(await owner.roundsUntilMigrated()));
  assert.deepEqual(owner.members()?.keys, [K1, K2], 'not listed');
  assert.equal(keyById(owner.vault, KC)?.privateKey, 'MINE', 'never overwritten');
  const asked = await owner.round('manual').catch((error: unknown) => error);
  assert.ok(asked instanceof TeamSyncSkippedError && asked.reason === 'idCollision', `asked (got ${String(asked)})`);
  assert.equal(keyById(owner.vault, KC)?.privateKey, 'MINE');
  assert.equal(keyById(cloud.payload as SyncPayload, KC)?.privateKey, 'IVAN');
});

test('A2c: M1 keeps an unsent edit of a Freedom key listed (what the 1.0.0 slice shares is Freedom\'s); the round by the list sends it', async () => {
  const { cloud, owner } = await freedomOn100();
  owner.vault = { ...owner.vault, keys: owner.vault.keys.map((item) => (item.id === K1 ? { ...item, label: 'deploy (edited here)' } : item)) };
  owner.upgraded = true;
  assert.ok(migratedOf(await owner.roundsUntilMigrated()));
  assert.deepEqual(owner.members()?.keys, [K1, K2], 'listed although its content differs from the file');
  assert.equal(keyById(owner.vault, K1)?.label, 'deploy (edited here)');
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal(keyById(cloud.payload as SyncPayload, K1)?.label, 'deploy (edited here)', 'the edit goes out as before');
  assert.equal(keyById(owner.vault, copyId('personal', K1))?.label, 'deploy (edited here)', 'the personal copy is of this device\'s version');
});

test('A2c: a restore landing during the migration apply → neither the list nor the mark is written; the next round repeats', async () => {
  const { owner } = await freedomOn100();
  owner.upgraded = true;
  owner.interfere = () => owner.voidForRestore();
  const result = await owner.round();
  assert.deepEqual(result, { status: 'skipped', reason: 'restoreInProgress' });
  noMigration(owner);
  assert.equal(owner.imports, 1, 'the personal copies were written (harmless)');
  const run = migratedOf(await owner.roundsUntilMigrated());
  assert.ok(run, 'the next rounds (a union first) migrate');
  assert.equal(run.applied, false, 'nothing left to write');
  assert.ok(owner.mark());
});

test('A2c (6.1 M1, M4): an unsent edit that puts a personal key on a Freedom host — the key is not listed and never leaves, also when the round pulls first', async () => {
  const edit = (device: Device) => {
    device.vault = {
      ...device.vault,
      hosts: device.vault.hosts.map((item) => (item.id === 'f1' ? { ...item, identityFileId: 'k-personal' } : item)),
    };
  };
  // (i) Nothing to pull: M1 before the upload, then the round by the list (M4).
  {
    const { cloud, owner } = await freedomOn100({ ownerPersonal: false, ivanPersonal: false });
    edit(owner);
    owner.upgraded = true;
    const result = await owner.round();
    // A2d (changed, 3.6 п. 6 — "Это случай 3.6: раунд спросит «Добавить в
    // проект»"): the round by the list does not send the edit, it asks.
    assert.equal(result.status, 'skipped', 'the edit does not go out before the answer (3.6, A2d)');
    assert.equal(result.reason, 'foreignCredentials');
    assert.deepEqual(result.migrated, { copies: 0, skipped: 0, applied: false, warnings: [] });
    assert.deepEqual(owner.members()?.keys, [K1, K2], 'the referenced key the file lacks is not listed (M1)');
    assert.equal(keyById(cloud.payload as SyncPayload, 'k-personal'), undefined, 'and never left (the 1.0.0 rules would send it)');
    assert.equal(hostById(cloud.payload as SyncPayload, 'f1')?.identityFileId, K1, 'A2d: nothing of the edit left');
    // «Добавить в проект»: a copy by 3.5 goes out with the host; the personal key itself never does.
    const answered = await owner.round('manual', { teamForeign: { groupPath: FREEDOM, action: 'addToProject' } });
    assert.equal(answered.status, 'pulled', 'the answer is written by the pull path (3.23)');
    assert.equal(answered.pushedAfterPull, true, 'and the edit goes out after the answer');
    const copyOfPersonal = hostById(cloud.payload as SyncPayload, 'f1')?.identityFileId;
    assert.ok(copyOfPersonal && copyOfPersonal !== 'k-personal', 'the host uses the copy in the project');
    assert.ok(keyById(cloud.payload as SyncPayload, copyOfPersonal as string), 'the copy is in the project file');
    assert.equal(keyById(cloud.payload as SyncPayload, 'k-personal'), undefined, 'the personal key never left');
    assert.ok(owner.members()?.keys.includes(copyOfPersonal as string), 'the copy is listed');
  }
  // (ii) The round pulls first: no upload by references before the migration.
  {
    const { cloud, owner, ivan } = await freedomOn100({ ownerPersonal: false, ivanPersonal: false });
    ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.map((item) => (item.id === 'f2' ? { ...item, port: 2202 } : item)) };
    assert.equal((await ivan.round()).status, 'pushed');
    edit(owner);
    owner.upgraded = true;
    const uploads = cloud.uploads;
    assert.deepEqual(await owner.round(), { status: 'pulled' }, 'pulled; the migration and any upload wait for the next round');
    assert.equal(cloud.uploads, uploads, 'nothing uploaded by references');
    assert.equal(owner.mark(), null);
    const next = await owner.round();
    // A2d (changed, 3.6 п. 6): migrated, then the round by the list asks before the upload.
    assert.equal(next.status, 'skipped');
    assert.equal(next.reason, 'foreignCredentials');
    assert.ok(next.migrated);
    assert.equal(keyById(cloud.payload as SyncPayload, 'k-personal'), undefined);
    assert.equal(hostById(cloud.payload as SyncPayload, 'f2')?.port, 2202);
    // «Снять ссылку»: the host goes out without the key.
    const unlinked = await owner.round('manual', { teamForeign: { groupPath: FREEDOM, action: 'unlink' } });
    assert.equal(unlinked.pushedAfterPull, true);
    assert.equal(hostById(cloud.payload as SyncPayload, 'f1')?.identityFileId, undefined);
    assert.equal(keyById(cloud.payload as SyncPayload, 'k-personal'), undefined);
    assert.ok(keyById(owner.vault as SyncPayload, 'k-personal'), 'the personal key stays here');
  }
});

test('live-2 (3.6 п. 6, 6.1 M1, 7.4): an automatic round stopped at «Добавить в проект» leaves its question for the Команда tab and the cat button; the answer takes it away', async () => {
  const questions = await import('./projects/projectRoundQuestion.ts');
  const QUESTION_KEY = 'clowder_project_local_v1:team::round_question_v1';
  const { cloud, owner } = await freedomOn100({ ownerPersonal: false, ivanPersonal: false });
  owner.vault = {
    ...owner.vault,
    hosts: owner.vault.hosts.map((item) => (item.id === 'f1' ? { ...item, identityFileId: 'k-personal' } : item)),
  };
  owner.upgraded = true;
  /** As `runProjectSync('team')` runs it (the main window's runner, the Команда tab). */
  const projectRound = (trigger: TeamSyncTrigger, extra: Partial<TeamSyncRunOptions> = {}) => {
    owner.activate();
    migration.clearStaleFreedomProjectSpace(projectTeamSyncStateFor(CHANNEL).readConfig());
    return questions.withProjectRoundQuestion('team', owner.env(), (env) => runTeamSyncWith(withProjectApplyContext({
      trigger,
      getLocalData: () => owner.vault,
      applyResult: owner.applyResult,
      ...extra,
    }, CHANNEL), env));
  };
  const uploads = cloud.uploads;
  const result = await projectRound('auto');
  assert.equal(result.reason, 'foreignCredentials');
  assert.equal('foreignReferences' in result, false, 'the automatic result is as before: the runner only logs it');
  assert.equal(cloud.uploads, uploads, 'nothing left');
  // Before the fix nothing kept the question: the tab showed only «Последняя синхронизация».
  const asked = questions.readProjectRoundQuestion('team');
  assert.ok(asked, 'the question of the automatic round is kept');
  assert.equal(asked.view.kind, 'foreign');
  assert.equal(asked.view.kind === 'foreign' && asked.view.canAdd, true, '«Добавить в проект» is offered');
  assert.deepEqual(asked.view.message.valueLists?.items, [{ key: 'teamSync.foreign.item', values: { source: 'f1', target: 'k-personal' } }]);
  assert.deepEqual(questions.readProjectRoundQuestions().map((item) => item.projectId), ['team'], 'the cat button sees it');
  assert.doesNotMatch(owner.storage.get(QUESTION_KEY)!, /PRIVATE-/, 'no secret in the stored question');
  // Every further automatic round stops at the same question; it stays.
  assert.equal((await projectRound('auto')).reason, 'foreignCredentials');
  assert.equal(questions.readProjectRoundQuestion('team')?.at, asked.at);
  // «Добавить в проект» in the tab (a manual round with the answer): the round goes on, the question goes.
  const answered = await projectRound('manual', { teamForeign: { groupPath: FREEDOM, action: 'addToProject' } });
  assert.equal(answered.status, 'pulled');
  assert.equal(answered.pushedAfterPull, true);
  assert.equal(questions.readProjectRoundQuestion('team'), null);
  assert.equal(owner.storage.has(QUESTION_KEY), false);
  assert.equal(keyById(cloud.payload as SyncPayload, 'k-personal'), undefined, 'the personal key never left');
  // The real rounds go through it: runProjectSync and the key rotation upload.
  const environment = fs.readFileSync(new URL('./projects/projectSyncEnvironment.ts', import.meta.url), 'utf8');
  assert.equal((environment.match(/return withProjectRoundQuestion\(channel\.id, createProjectSyncEnvironment\(channel\), \(env\) =>/g) ?? []).length, 2);
});

test('A2c: the migration step runs only when M1 may (6.1): agreed or confirmed, this group\'s file (or no file and an agreed base), no mark, a writable list; a pull that changed the vault defers it', async () => {
  const data = vault(clone(freedomItems()));
  const file = teamSync.buildTeamPayload(data, FREEDOM) as SyncPayload;
  const agreed = { groupPath: FREEDOM, agreed: true, privateIds: { hosts: [], snippets: [] }, renamedFrom: null };
  const store = {
    mark: false,
    writable: true,
    members: null as unknown,
    writes: 0,
  };
  const step = migration.createFreedomMigrationStep({
    hasMark: () => store.mark,
    readProjects: () => [],
    membersWritable: () => store.writable,
    writeMembers: (next) => {
      store.members = next;
      store.writes += 1;
      return true;
    },
    writeMark: () => {
      store.writes += 1;
      return true;
    },
    now: () => 7,
  });
  let reads = 0;
  const input = (overrides: Partial<TeamSyncMigrationInput>): TeamSyncMigrationInput => ({
    groupPath: FREEDOM,
    file,
    fileExists: true,
    base: file,
    record: agreed,
    pulledChanges: false,
    getLocalData: () => {
      reads += 1;
      return data;
    },
    applyResult: () => assert.fail('nothing to write'),
    isAgreementIntact: () => true,
    ...overrides,
  });
  const none = { status: 'none' };
  assert.deepEqual(await step(input({ record: null })), none, 'no record for this group');
  assert.deepEqual(await step(input({ record: { ...agreed, agreed: false } })), none, 'neither agreed nor confirmed');
  assert.deepEqual(await step(input({ file: null })), none, 'another group\'s file (a file exists, not this group\'s)');
  assert.deepEqual(await step(input({ file: null, fileExists: false, record: { ...agreed, agreed: false, mergeConfirmed: true } })), none,
    'no file and only a confirmed record: the base is not agreed');
  store.writable = false;
  assert.deepEqual(await step(input({})), none, 'a list of a newer version is never written over');
  store.writable = true;
  store.mark = true;
  assert.deepEqual(await step(input({})), none, 'migrated already');
  store.mark = false;
  assert.deepEqual(await step(input({ pulledChanges: true })), { status: 'deferred' });
  assert.equal(reads, 0, 'nothing was computed');
  assert.equal(store.writes, 0, 'nothing was written');
  // Merge-confirmed (N5 answered) is enough with this group's file.
  const confirmed = await step(input({ record: { ...agreed, agreed: false, mergeConfirmed: true } }));
  assert.equal(confirmed.status, 'migrated');
  assert.deepEqual(store.members, { v: 1, keys: [K1, K2], identities: [I1], proxyProfiles: [] });
  // The record changed while the step ran: nothing is written.
  store.writes = 0;
  assert.deepEqual(await step(input({ isAgreementIntact: () => false })), { status: 'recordChanged' });
  assert.equal(store.writes, 0);
});

test('A2c wiring: Freedom\'s environment runs the migration step (a p… project none); the Team tab\'s group changes go through changeFreedomGroup; a Freedom round first erases a stale list', async () => {
  const P = 'paaaaaaaaaaaaaaa';
  const device = new Device('wiring', newCloud(), vault()).activate();
  device.storage.set('clowder_projects_v1', JSON.stringify({
    v: 1,
    projects: [
      { id: 'team', uid: 'team', type: 'bucket', name: FREEDOM, fileName: 'netcatty-team-vault.json', createdAt: 1 },
      { id: P, uid: P, type: 'bucket', name: 'P', fileName: `clowder-project-${P}.json`, createdAt: 1 },
    ],
  }));
  const { createProjectSyncEnvironment, resolveProjectSyncChannel } = await import('./projects/projectSyncEnvironment.ts');
  assert.equal(typeof createProjectSyncEnvironment(resolveProjectSyncChannel('team')).migrate, 'function');
  assert.equal(createProjectSyncEnvironment(resolveProjectSyncChannel(P)).migrate, undefined);
  const source = (file: string) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
  const useTeamSync = source('./useTeamSync.ts');
  assert.match(useTeamSync, /changeFreedomGroup\(\(\) => setTeamSyncGroupPath\(groupPath\)\)/);
  assert.match(useTeamSync, /changeFreedomGroup\(\(\) => switchTeamSyncGroupToTeamFile\(groupPath\)\)/);
  assert.equal((useTeamSync.match(/setTeamSyncGroupPath\(/g) ?? []).length, 1, 'no other way to «Не выбрана» there');
  const environment = source('./projects/projectSyncEnvironment.ts');
  // Fix live-2: the round goes through withProjectRoundQuestion (its question stays visible), right after the erase.
  assert.match(environment, /if \(channel\.isFreedom\) clearStaleFreedomProjectSpace\(projectTeamSyncStateFor\(channel\)\.readConfig\(\)\);\n {2}return withProjectRoundQuestion\(channel\.id, createProjectSyncEnvironment\(channel\), \(env\) =>\n {4}runTeamSyncWith\(/);
});

// ---------------------------------------------------------------------------
// M5 (A2e carry-over): the personal split after the migration
// ---------------------------------------------------------------------------

test('M5 restoring «Перед переходом на проекты» after migration_v1 was written → the personal split runs again: the same copy, personal hosts switched, nothing uploaded', async () => {
  const { withTeamSyncRestoreGuard } = await import('./teamSyncRestore.ts');
  const { runPersonalSplit } = await import('./projects/projectPersonalSplit.ts');
  const k1Copy = copyId('personal', K1);
  const { cloud, owner } = await freedomOn100();
  owner.upgraded = true;
  assert.ok(migratedOf(await owner.roundsUntilMigrated()), 'migrated');
  assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, k1Copy);
  const mark = owner.mark();
  assert.ok(mark);
  const file = fileText(cloud);
  const { version, uploads } = cloud;

  // «Восстановить копию «Перед переходом на проекты»» after the migration completed.
  owner.activate();
  const point = (await owner.backups.listBackups()).find((item) => item.reason === 'before_project_migration');
  assert.ok(point, 'the backup of the migration');
  const restored = await owner.backups.readBackup({ id: point.id });
  await withTeamSyncRestoreGuard(() => localVaultBackups.applyProtectedSyncPayload({
    buildPreApplyPayload: () => owner.payload(),
    applyPayload: () => {
      owner.vault = vault(clone(restored.payload) as Partial<TeamSyncLocalData>);
    },
    translateProtectiveBackupFailure: (message) => message,
  }), { lockManager: null });
  assert.deepEqual(owner.mark(), mark, 'migration_v1 stays');
  assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, K1, 'the personal host points at the Freedom key again');
  assert.equal(keyById(owner.vault, k1Copy), undefined, 'the copy is gone');
  // A round alone does not split any more (the migration is done): M5 does.
  assert.notEqual((await owner.round()).status, 'skipped');
  assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, K1);

  owner.activate();
  const imports = owner.imports;
  const split = await runPersonalSplit({ getLocalData: () => owner.vault, applyResult: owner.applyResult });
  assert.deepEqual({ status: split.status, created: split.created, switched: split.switched }, { status: 'applied', created: 1, switched: 1 });
  assert.equal(owner.imports, imports + 1, 'one full write (3.23)');
  assert.equal(hostById(owner.vault, 'p-owner')?.identityFileId, k1Copy, 'the same copy id as at the migration');
  assert.equal(keyById(owner.vault, k1Copy)?.privateKey, `PRIVATE-${K1}`);
  assert.equal(hostById(owner.vault, 'f1')?.identityFileId, K1, 'Freedom\'s hosts are not touched');
  assert.equal(owner.applies.at(-1)?.compareAndSet !== undefined, true, 'compare-and-set of 3.23');
  // A second run changes nothing; the file never changed.
  owner.activate();
  assert.equal((await runPersonalSplit({ getLocalData: () => owner.vault, applyResult: owner.applyResult })).status, 'none');
  assert.equal(owner.imports, imports + 1);
  for (let index = 0; index < 2; index += 1) await owner.round();
  assert.equal(fileText(cloud), file, 'byte for byte the same file');
  assert.deepEqual({ version: cloud.version, uploads: cloud.uploads }, { version, uploads });
});

test('M5 the personal split: not before migration_v1, not on an unloaded vault, after an interrupted apply or while a restore applies; a vault changed under it → stale, nothing written', async () => {
  const { runPersonalSplit } = await import('./projects/projectPersonalSplit.ts');
  const { owner } = await freedomOn100();
  owner.activate();
  // Before migration_v1 Freedom's list is not in force: nothing to split.
  assert.equal((await runPersonalSplit({ getLocalData: () => owner.vault, applyResult: () => assert.fail('no write') })).status, 'none');
  owner.upgraded = true;
  assert.ok(migratedOf(await owner.roundsUntilMigrated()));
  owner.vault = { ...owner.vault, hosts: [...owner.vault.hosts, host('p-new', 'Private', { identityFileId: K1 })] };
  owner.activate();
  const dependencies = (overrides: Record<string, unknown>) => ({
    readProjects: () => spaceState.readProjectSpaces(),
    withRoundLock: <T>(_onBusy: () => T, task: () => Promise<T>) => task(),
    isRestoreInProgress: () => false,
    hasInterruptedApply: () => false,
    hasPersistedHosts: () => true,
    ...overrides,
  });
  const noWrite = () => assert.fail('no write');
  assert.equal((await runPersonalSplit({ getLocalData: () => ({ ...owner.vault, hosts: [] }), applyResult: noWrite }, dependencies({}))).status, 'skipped', 'an unloaded window');
  assert.equal((await runPersonalSplit({ getLocalData: () => owner.vault, applyResult: noWrite }, dependencies({ hasInterruptedApply: () => true }))).status, 'skipped');
  assert.equal((await runPersonalSplit({ getLocalData: () => owner.vault, applyResult: noWrite }, dependencies({ isRestoreInProgress: () => true }))).status, 'skipped');
  assert.equal((await runPersonalSplit({ getLocalData: () => owner.vault, applyResult: noWrite }, dependencies({ withRoundLock: <T>(onBusy: () => T) => Promise.resolve(onBusy()) }))).status, 'skipped', 'another window\'s round holds the lock');
  // A personal sync apply lands between computing the split and its import (3.23).
  const imports = owner.imports;
  owner.interfere = () => {
    owner.vault = { ...owner.vault, hosts: owner.vault.hosts.map((item) => (item.id === 'f2' ? { ...item, port: 2 } : item)) };
  };
  const stale = await runPersonalSplit({ getLocalData: () => owner.vault, applyResult: owner.applyResult }, dependencies({}));
  assert.equal(stale.status, 'stale');
  assert.equal(owner.imports, imports, 'nothing written');
  assert.equal(hostById(owner.vault, 'p-new')?.identityFileId, K1);
  const done = await runPersonalSplit({ getLocalData: () => owner.vault, applyResult: owner.applyResult }, dependencies({}));
  assert.equal(done.status, 'applied');
  assert.equal(hostById(owner.vault, 'p-new')?.identityFileId, copyId('personal', K1), 'the existing copy is used');
  assert.equal(done.created, 0);
  assert.equal(hostById(owner.vault, 'f2')?.port, 2, 'the personal apply is kept');
});

// ---------------------------------------------------------------------------
// A2 review fixes (slice-round): what M1 left out stays out (leak-0), and a
// 1.0.0 teammate's snippet targets on his own hosts (compat-1)
// ---------------------------------------------------------------------------

const PERSONAL_SECRET = 'OWNER-PERSONAL-SECRET';

/**
 * 1.0.0: the owner moved f1 (on K1) out of Freedom (R3); Ivan edited f1
 * before he got that, so f1 and K1 stay in the file and f1 is private here.
 * Only the owner's private f1 uses K1 here.
 */
async function moveOutRaceOn100() {
  const { cloud, owner, ivan } = await freedomOn100({ ownerPersonal: false, ivanPersonal: false });
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.map((item) => (item.id === 'f1' ? { ...item, group: 'Private' } : item)) };
  assert.equal((await owner.round()).status, 'pushed');
  assert.deepEqual(owner.agreement().privateIds?.hosts, ['f1'], 'R3: f1 is remembered as private');
  ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.map((item) => (item.id === 'f1' ? { ...item, label: 'f1-edited' } : item)) };
  await ivan.round();
  assert.ok(keyById(cloud.payload as SyncPayload, K1), 'Ivan\'s edit beat the move-out: f1 and K1 are in the file');
  await owner.round();
  assert.equal(hostById(owner.vault, 'f1')?.group, 'Private', 'f1 stays private here (R3)');
  return { cloud, owner, ivan };
}

/** The owner turns K1 (used only by his private f1) into his own key, on 1.0.0: nothing is sent. */
async function ownerMakesK1Personal(owner: Device) {
  owner.vault = { ...owner.vault, keys: owner.vault.keys.map((item) => (item.id === K1 ? { ...item, privateKey: PERSONAL_SECRET } : item)) };
  assert.equal((await owner.round()).status, 'unchanged', '1.0.0: no Freedom host uses K1 here');
}

test('leak-0 (3.4a next to M1): a Freedom key M1 left out is never counted through the stored base — the migration round asks (idCollision), the personal private key never leaves', async () => {
  const { cloud, owner, ivan } = await moveOutRaceOn100();
  await ownerMakesK1Personal(owner);
  owner.upgraded = true;
  const results = await owner.roundsUntilMigrated();
  assert.ok(migratedOf(results));
  assert.equal(results.at(-1)?.status, 'skipped');
  assert.equal(results.at(-1)?.reason, 'idCollision', 'the round by the list asks (3.4a)');
  assert.deepEqual(owner.members()?.keys, [K2], 'K1 is not listed');
  assert.deepEqual((owner.mark() as { notListed?: unknown } | null)?.notListed, { v: 1, keys: [K1], identities: [], proxyProfiles: [] });
  assert.equal(keyById(owner.vault, K1)?.privateKey, PERSONAL_SECRET, 'never overwritten');
  assert.ok(!fileText(cloud).includes(PERSONAL_SECRET), 'the personal private key never reached the Freedom file');
  assert.equal((await owner.round()).reason, 'idCollision', 'and the next round asks again');
  assert.ok(!fileText(cloud).includes(PERSONAL_SECRET));
  ivan.activate();
  await ivan.round();
  assert.equal(keyById(ivan.vault, K1)?.privateKey, 'PRIVATE-k-deploy', 'Ivan keeps the team\'s K1');
});

test('leak-0: the file deleted from the bucket — M1 lists from the agreed base without K1; the upload again carries the base\'s K1, never this device\'s, and the next round asks', async () => {
  const { cloud, owner } = await moveOutRaceOn100();
  await ownerMakesK1Personal(owner);
  cloud.payload = null;
  owner.upgraded = true;
  const results = await owner.roundsUntilMigrated();
  assert.ok(migratedOf(results));
  assert.equal(results.at(-1)?.status, 'pushed', 'the file is uploaded again (edge case 61)');
  assert.ok(!fileText(cloud).includes(PERSONAL_SECRET), 'without the personal private key');
  assert.equal(keyById(cloud.payload as SyncPayload, K1)?.privateKey, 'PRIVATE-k-deploy', 'K1 goes back as the base has it (P2-K)');
  assert.ok(!owner.members()?.keys.includes(K1), 'and is not listed by that upload');
  assert.equal(keyById(owner.vault, K1)?.privateKey, PERSONAL_SECRET);
  assert.equal((await owner.round()).reason, 'idCollision');
  assert.ok(!fileText(cloud).includes(PERSONAL_SECRET));
});

test('leak-0: Ivan rotated K1 after the move-out race — the upgrade never reverts his key with the stale copy here', async () => {
  const { cloud, owner, ivan } = await moveOutRaceOn100();
  ivan.vault = { ...ivan.vault, keys: ivan.vault.keys.map((item) => (item.id === K1 ? { ...item, privateKey: 'IVAN-ROTATED' } : item)) };
  assert.equal((await ivan.round()).status, 'pushed');
  owner.activate();
  await owner.round();
  assert.equal(keyById(owner.vault, K1)?.privateKey, 'PRIVATE-k-deploy', '1.0.0: K1 stays as it was here (f1 is private)');
  owner.upgraded = true;
  const results = await owner.roundsUntilMigrated();
  assert.equal(results.at(-1)?.reason, 'idCollision');
  assert.equal(keyById(cloud.payload as SyncPayload, K1)?.privateKey, 'IVAN-ROTATED', 'Ivan\'s rotation stays in the file');
  ivan.activate();
  await ivan.round();
  assert.equal(keyById(ivan.vault, K1)?.privateKey, 'IVAN-ROTATED', 'and on his device');
});

test('leak-0: the 3.4a answer then — mine a personal copy for the private host, K1 the project version and listed, nothing personal leaves', async () => {
  const { cloud, owner } = await moveOutRaceOn100();
  await ownerMakesK1Personal(owner);
  owner.upgraded = true;
  assert.equal((await owner.roundsUntilMigrated()).at(-1)?.reason, 'idCollision');
  const answered = await owner.round('manual', { teamKeepCollisions: { groupPath: FREEDOM } });
  assert.notEqual(answered.status, 'skipped');
  assert.equal(keyById(owner.vault, copyId('personal', K1))?.privateKey, PERSONAL_SECRET, 'mine is kept as a personal copy');
  assert.equal(hostById(owner.vault, 'f1')?.identityFileId, copyId('personal', K1), 'the private host uses it');
  assert.equal(keyById(owner.vault, K1)?.privateKey, 'PRIVATE-k-deploy', 'K1 has the project version');
  assert.ok(owner.members()?.keys.includes(K1), 'and is listed');
  assert.ok(!fileText(cloud).includes(PERSONAL_SECRET));
  assert.equal((await owner.round()).status, 'unchanged');
  assert.ok(!fileText(cloud).includes(PERSONAL_SECRET));
});

test('leak-0: the file deleted and a teammate uploads it again, K1 rotated, during this upload — the merge applied here never overwrites the personal K1', async () => {
  const { cloud, owner, ivan } = await moveOutRaceOn100();
  await ownerMakesK1Personal(owner);
  cloud.payload = null;
  owner.upgraded = true;
  const real = owner.manager.syncAllProviders.bind(owner.manager);
  let raced = false;
  owner.manager.syncAllProviders = async (payload, opts) => {
    if (!raced && spaceState.readProjectSpaceSnapshot(CHANNEL)) {
      raced = true;
      // Ivan (1.0.0) uploads the file again first, K1 rotated: the owner's upload merges with it.
      ivan.vault = {
        ...ivan.vault,
        hosts: ivan.vault.hosts.map((item) => (item.id === 'f2' ? { ...item, port: 2202 } : item)),
        keys: ivan.vault.keys.map((item) => (item.id === K1 ? { ...item, privateKey: 'IVAN-ROTATED' } : item)),
      };
      assert.equal((await ivan.roundElsewhere()).status, 'pushed');
      owner.activate();
    }
    return real(payload, opts);
  };
  const results = await owner.roundsUntilMigrated();
  assert.ok(raced, 'the race happened in the round by the list');
  assert.ok(migratedOf(results));
  assert.ok(!fileText(cloud).includes(PERSONAL_SECRET), 'nothing personal left');
  assert.equal(keyById(owner.vault, K1)?.privateKey, PERSONAL_SECRET, 'the personal K1 is never overwritten by the merge');
  assert.equal(hostById(owner.vault, 'f2')?.port, 2202, 'the teammate\'s change was applied');
  assert.equal(keyById(cloud.payload as SyncPayload, K1)?.privateKey, 'IVAN-ROTATED', 'and his rotation stays in the file');
  assert.ok(!owner.members()?.keys.includes(K1));
});

const s1Of = (data: { snippets?: unknown[] } | null | undefined) =>
  (data?.snippets ?? []).find((item) => (item as { id: string }).id === 's1') as { targets?: string[]; targetGroups?: string[] } | undefined;

/**
 * Freedom on 1.0.0 with the package snippet s1 on f1; the owner (personal
 * host p-owner) upgrades and migrates, Ivan stays on 1.0.0.
 */
async function snippetFreedomOneUpgraded(s1: Record<string, unknown> = {}) {
  const cloud = newCloud();
  const owner = new Device('owner', cloud, vault({
    hosts: [host('f1', FREEDOM), host('f2', FREEDOM), host('p-owner', 'Private')],
    snippets: [{ id: 's1', label: 's1', command: 'uptime', package: FREEDOM, targets: ['f1'], tags: [], ...s1 }] as never,
    snippetPackages: [FREEDOM],
  }));
  const ivan = new Device('ivan', cloud, vault({ customGroups: [FREEDOM, 'IvanOwn'] }));
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');
  assert.equal((await ivan.round()).status, 'unchanged');
  owner.activate();
  owner.upgraded = true;
  assert.ok(migratedOf(await owner.roundsUntilMigrated()));
  return { cloud, owner, ivan };
}

/** Ivan (1.0.0) points s1 at his own host and group too and sends it; the owner pulls. */
async function ivanTargetsHisOwn(owner: Device, ivan: Device) {
  ivan.activate();
  ivan.vault = {
    ...ivan.vault,
    hosts: ivan.vault.hosts.some((item) => item.id === 'p-ivan') ? ivan.vault.hosts : [...ivan.vault.hosts, host('p-ivan', 'IvanOwn')],
    snippets: ivan.vault.snippets.map((item) => (item.id === 's1'
      ? { ...item, targets: [...new Set([...(s1Of({ snippets: [item] })?.targets ?? []), 'p-ivan'])], targetGroups: ['IvanOwn'] }
      : item)),
  };
  assert.equal((await ivan.round()).status, 'pushed');
  owner.activate();
  assert.equal((await owner.round()).status, 'pulled');
}

async function ownerEditsF2(owner: Device, ivan: Device, port: number) {
  owner.activate();
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.map((item) => (item.id === 'f2' ? { ...item, port } : item)) };
  assert.equal((await owner.round()).status, 'pushed');
  ivan.activate();
  assert.equal((await ivan.round()).status, 'pulled');
  assert.equal(hostById(ivan.vault, 'f2')?.port, port);
}

test('compat-1 (3.12 next to 1.0.0): the owner\'s uploads keep the targets Ivan (1.0.0) put on his own host and group — he does not lose them, upload after upload', async () => {
  const { cloud, owner, ivan } = await snippetFreedomOneUpgraded();
  await ivanTargetsHisOwn(owner, ivan);
  assert.deepEqual(s1Of(cloud.payload)?.targets, ['f1', 'p-ivan']);
  const uploads = cloud.uploads;
  await ownerEditsF2(owner, ivan, 2201);
  assert.equal(cloud.uploads, uploads + 1, 'one upload, no extra one for the targets');
  assert.deepEqual(s1Of(cloud.payload)?.targets, ['f1', 'p-ivan'], 'the file keeps them');
  assert.deepEqual(s1Of(ivan.vault)?.targets, ['f1', 'p-ivan'], 'Ivan keeps the target on his own host');
  assert.deepEqual(s1Of(ivan.vault)?.targetGroups, ['IvanOwn'], 'and on his own group');
  await ownerEditsF2(owner, ivan, 2202);
  assert.deepEqual(s1Of(ivan.vault)?.targets, ['f1', 'p-ivan'], 'also after the next upload');
  assert.deepEqual(s1Of(ivan.vault)?.targetGroups, ['IvanOwn']);
  owner.activate();
  const settled = cloud.uploads;
  assert.equal((await owner.round()).status, 'unchanged');
  ivan.activate();
  assert.equal((await ivan.round()).status, 'unchanged');
  assert.equal(cloud.uploads, settled, 'no ping-pong');
});

test('compat-1: the owner\'s own outside targets still leave at the first upload after the migration (5.3) — Ivan\'s stay; the migration and idle rounds upload nothing', async () => {
  const { cloud, owner, ivan } = await snippetFreedomOneUpgraded({ targets: ['f1', 'p-owner'], targetGroups: ['Private'] });
  assert.deepEqual(s1Of(cloud.payload)?.targets, ['f1', 'p-owner'], 'the 1.0.0 file still has the owner\'s target');
  ivan.activate();
  ivan.vault = {
    ...ivan.vault,
    hosts: [...ivan.vault.hosts, host('p-ivan', 'IvanOwn')],
    snippets: ivan.vault.snippets.map((item) => (item.id === 's1'
      ? { ...item, targets: ['f1', 'p-owner', 'p-ivan'], targetGroups: ['Private', 'IvanOwn'] }
      : item)),
  };
  assert.equal((await ivan.round()).status, 'pushed');
  owner.activate();
  assert.equal((await owner.round()).status, 'pulled');
  const uploads = cloud.uploads;
  assert.equal((await owner.round()).status, 'unchanged');
  assert.equal(cloud.uploads, uploads, 'nothing to send for the targets alone');
  await ownerEditsF2(owner, ivan, 2222);
  assert.deepEqual(s1Of(cloud.payload)?.targets, ['f1', 'p-ivan'], 'the owner\'s own host left the file, Ivan\'s stayed');
  assert.deepEqual(s1Of(cloud.payload)?.targetGroups, ['IvanOwn'], 'the owner\'s own group left, Ivan\'s stayed');
  assert.ok(s1Of(owner.vault)?.targets?.includes('p-owner'), 'the owner keeps his own target here (3.12)');
  assert.deepEqual(s1Of(ivan.vault)?.targets, ['f1', 'p-ivan'], 'Ivan keeps his');
});

test('compat-1: Ivan removes his target — the owner\'s next upload does not bring it back; the owner\'s own new outside target never reaches the file', async () => {
  const { cloud, owner, ivan } = await snippetFreedomOneUpgraded();
  await ivanTargetsHisOwn(owner, ivan);
  ivan.activate();
  ivan.vault = { ...ivan.vault, snippets: ivan.vault.snippets.map((item) => (item.id === 's1' ? { ...item, targets: ['f1'], targetGroups: [] } : item)) };
  assert.equal((await ivan.round()).status, 'pushed');
  owner.activate();
  assert.equal((await owner.round()).status, 'pulled');
  owner.vault = {
    ...owner.vault,
    snippets: owner.vault.snippets.map((item) => (item.id === 's1' ? { ...item, targets: ['f1', 'f2', 'p-owner'], targetGroups: ['Private'] } : item)),
  };
  assert.equal((await owner.round()).status, 'pushed');
  assert.deepEqual(s1Of(cloud.payload)?.targets, ['f1', 'f2'], 'neither Ivan\'s removed target nor the owner\'s own');
  assert.deepEqual(s1Of(cloud.payload)?.targetGroups, []);
  assert.ok(!fileText(cloud).includes('p-owner'));
  ivan.activate();
  assert.equal((await ivan.round()).status, 'pulled');
  assert.deepEqual(s1Of(ivan.vault)?.targets, ['f1', 'f2']);
});

// ---------------------------------------------------------------------------
// P4a after migration_v1: the group editor renames Freedom
// ---------------------------------------------------------------------------

test('P4a after migration_v1: the group editor renames Freedom → no personal copy, the followed group\'s next round goes on, Ivan (1.0.0) keeps the same key ids', async () => {
  const { guardGroupPathChange } = await import('./projects/projectSpaceGuard.ts');
  const { cloud, owner, ivan } = await freedomOn100({ ownerPersonal: false, ivanPersonal: false });
  owner.upgraded = true;
  assert.ok(migratedOf(await owner.roundsUntilMigrated()));
  // Freedom's settings use the project identity too.
  owner.vault = { ...owner.vault, groupConfigs: [{ path: FREEDOM, username: 'ops', identityId: I1 }] };
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');

  // VaultView.handleSaveGroupConfig: the name Freedom → Freedom2, the parent stays (the window env of this window).
  owner.activate();
  const asked: unknown[] = [];
  const env = {
    data: () => owner.vault,
    projects: () => spaceState.readProjectSpaces(),
    projectName: () => 'Freedom',
    ask: async (model: unknown) => { asked.push(model); return 'confirm' as const; },
    write: {
      keys: (next: SSHKey[]) => { owner.vault = { ...owner.vault, keys: next }; },
      identities: (next: Identity[]) => { owner.vault = { ...owner.vault, identities: next }; },
      proxyProfiles: () => {},
      snippets: () => {},
    },
    addMembers: (projectId: string, add: Record<string, string[]>) => spaceState.addProjectSpaceMembers(projectId as never, add),
    addCopies: (projectId: string, copies: never) => spaceState.addProjectCopies(projectId as never, copies),
    readCopies: (projectId: string) => spaceState.readProjectCopies(projectId as never),
    notifyPersonalCopy: () => {},
  };
  const inTree = (path: string | undefined) => path === FREEDOM || Boolean(path?.startsWith(`${FREEDOM}/`));
  const keysBefore = ids(owner.vault.keys);
  const inTarget = await guardGroupPathChange(env as never, {
    fromPath: FREEDOM,
    toPath: 'Freedom2',
    hosts: owner.vault.hosts.filter((item) => inTree(item.group)),
    groupConfigs: (owner.vault.groupConfigs ?? []).filter((item) => inTree(item.path)),
  });
  assert.ok(inTarget, 'the rename goes on');
  assert.equal(asked.length, 0, 'no window');
  // commitGroupPathChange, and the follow of useVaultState.commitVaultGroupMutation (P4a).
  const before = { hosts: owner.vault.hosts, groups: owner.vault.customGroups, configs: owner.vault.groupConfigs ?? [], snippets: owner.vault.snippets };
  const rename = (path: string) => (inTree(path) ? `Freedom2${path.slice(FREEDOM.length)}` : path);
  const after = {
    hosts: owner.vault.hosts.map((item) => (inTree(item.group) ? inTarget({ ...item, group: rename(item.group!) }) : item)),
    groups: owner.vault.customGroups.map(rename),
    configs: (owner.vault.groupConfigs ?? []).map((item) => (inTree(item.path) ? inTarget.config({ ...item, path: rename(item.path) }) : item)),
    snippets: owner.vault.snippets,
  };
  const follow = teamSyncConfig.createTeamGroupFollow<typeof before>();
  const observed = follow.observe(before, { ok: true, state: after });
  assert.ok(observed.ok);
  owner.vault = { ...owner.vault, hosts: after.hosts, customGroups: after.groups, groupConfigs: after.configs };
  assert.equal(follow.afterCommit({ read: () => owner.vault.snippetPackages, write: () => {} })?.groupPath, 'Freedom2', 'the agreed group follows');

  assert.equal(hostById(owner.vault, 'f1')?.identityFileId, K1, 'f1 keeps the project key');
  assert.equal(hostById(owner.vault, 'f2')?.identityId, I1, 'f2 keeps the project identity');
  assert.equal(owner.vault.groupConfigs?.[0].identityId, I1, 'the settings keep the project identity');
  assert.deepEqual(ids(owner.vault.keys), keysBefore, 'no personal copy of a key');
  assert.deepEqual(ids(owner.vault.identities), [I1], 'no personal copy of an identity');

  const uploadsBefore = cloud.uploads;
  const next = await owner.round();
  assert.notEqual(next.status, 'skipped', `the round after the rename goes on (${next.reason ?? ''})`);
  assert.equal(cloud.uploads - uploadsBefore, 1, 'the renamed group is uploaded');
  const file = cloud.payload!;
  assert.equal(teamSync.readTeamGroupPathFromPayload(file), 'Freedom2');
  assert.deepEqual(file.hosts.map((item) => [item.id, item.group, item.identityFileId ?? item.identityId]).sort(),
    [['f1', 'Freedom2', K1], ['f2', 'Freedom2', I1]], 'teammates keep the same key and identity ids');
  assert.deepEqual(ids(file.keys), [K2, K1].sort());

  // Ivan on 1.0.0: «group mismatch» with «Switch to group Freedom2» (P4a, as before projects); then his hosts
  // are in Freedom2 on the same items.
  await assert.rejects(ivan.round(), teamSync.TeamSyncScopeMismatchError);
  ivan.activate();
  teamSyncConfig.switchTeamSyncGroupToTeamFile('Freedom2');
  const ivanResult = await ivan.round();
  assert.notEqual(ivanResult.status, 'skipped', `Ivan's round goes on (${ivanResult.reason ?? ''})`);
  assert.deepEqual(ivan.vault.hosts.map((item) => [item.id, item.group, item.identityFileId ?? item.identityId]).sort(),
    [['f1', 'Freedom2', K1], ['f2', 'Freedom2', I1]]);
});

// ---------------------------------------------------------------------------
// a2-tail 1 (3.15): a personal group renamed onto Freedom in the tree
// ---------------------------------------------------------------------------

test('3.15 after migration_v1: a personal group renamed onto Freedom (the tree\'s inline rename) — nothing of it is uploaded while the window is open or after «Отмена»; only «Переместить» shares it', async () => {
  const { guardGroupPathChange } = await import('./projects/projectSpaceGuard.ts');
  const { cloud, owner } = await freedomOn100({ ownerPersonal: false, ivanPersonal: false });
  owner.upgraded = true;
  assert.ok(migratedOf(await owner.roundsUntilMigrated()));
  // A personal group Lab: a host with a password and no key (the last line of the manager has no reference to catch).
  owner.vault = {
    ...owner.vault,
    hosts: [...owner.vault.hosts, host('p-lab', 'Lab', { password: 'HOST-SECRET', notes: 'LAB-NOTES' })],
    customGroups: [...owner.vault.customGroups.filter((path) => path !== FREEDOM), 'Lab'],
  };
  assert.notEqual((await owner.round()).status, 'skipped');
  const labInFile = () => /p-lab|HOST-SECRET|LAB-NOTES/.test(fileText(cloud));
  assert.equal(labInFile(), false, 'a personal group is nothing of Freedom');

  // VaultView.guardedGroupPathChange: the space guard first (the window env of this window), the commit only after it.
  owner.activate();
  const asked: Array<{ kind?: string; hosts?: string[] }> = [];
  let answer: (value: 'confirm' | 'cancel') => void = () => {};
  const env = {
    data: () => owner.vault,
    projects: () => spaceState.readProjectSpaces(),
    projectName: () => 'Freedom',
    ask: (model: { kind?: string; hosts?: string[] }) => {
      asked.push(model);
      return new Promise<'confirm' | 'cancel'>((resolve) => { answer = resolve; });
    },
    write: {
      keys: (next: SSHKey[]) => { owner.vault = { ...owner.vault, keys: next }; },
      identities: (next: Identity[]) => { owner.vault = { ...owner.vault, identities: next }; },
      proxyProfiles: () => {},
      snippets: () => {},
    },
    addMembers: (projectId: string, add: Record<string, string[]>) => spaceState.addProjectSpaceMembers(projectId as never, add),
    addCopies: (projectId: string, copies: never) => spaceState.addProjectCopies(projectId as never, copies),
    readCopies: (projectId: string) => spaceState.readProjectCopies(projectId as never),
    notifyPersonalCopy: () => {},
  };
  const inLab = (path: string | undefined) => path === 'Lab' || Boolean(path?.startsWith('Lab/'));
  const rename = () => guardGroupPathChange(env as never, {
    fromPath: 'Lab',
    toPath: FREEDOM,
    hosts: owner.vault.hosts.filter((item) => inLab(item.group)),
    groupConfigs: (owner.vault.groupConfigs ?? []).filter((item) => inLab(item.path)),
  });
  const uploadsBefore = cloud.uploads;
  const cancelled = rename();
  await Promise.resolve();
  assert.equal(asked.length, 1, 'the 3.15 window');
  assert.equal(asked[0].kind, 'move');
  assert.deepEqual(asked[0].hosts, ['p-lab']);

  // Rounds while the window is open: Lab is still personal here and in the file.
  assert.notEqual((await owner.round()).status, 'skipped');
  assert.notEqual((await owner.round('manual')).status, 'skipped');
  assert.equal(labInFile(), false, 'nothing of Lab leaves before the window is answered');
  answer('cancel');
  assert.equal(await cancelled, null, '«Отмена»: nothing renamed');
  assert.equal(hostById(owner.vault, 'p-lab')?.group, 'Lab');
  assert.notEqual((await owner.round()).status, 'skipped');
  assert.equal(labInFile(), false, 'cancelled: nothing of Lab leaves');
  assert.equal(cloud.uploads, uploadsBefore, 'no upload at all');

  // «Переместить»: the window named the host; now it is Freedom's and the next round shares it.
  const confirmed = rename();
  await Promise.resolve();
  assert.equal(asked.length, 2);
  answer('confirm');
  const inTarget = await confirmed;
  assert.ok(inTarget, 'confirmed: the rename goes on');
  owner.vault = {
    ...owner.vault,
    hosts: owner.vault.hosts.map((item) => (inLab(item.group) ? inTarget({ ...item, group: FREEDOM + item.group!.slice('Lab'.length) }) : item)),
    customGroups: owner.vault.customGroups.filter((path) => !inLab(path)),
  };
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal(cloud.payload?.hosts.find((item) => item.id === 'p-lab')?.group, FREEDOM, 'after the confirmed window the host is shared');
});

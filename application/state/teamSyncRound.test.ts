/**
 * Team sync round logic (fork: Clowder team sync), driven against a fake team
 * cloud that follows the v1 manager contract: inspect decrypts the remote,
 * syncAllProviders three-way merges when the remote moved past the anchor
 * (and fails as a conflict when it cannot decrypt it), the shrink guard runs
 * before upload, and an upload becomes the new base and anchor.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import type { GroupConfig, Host, Identity, ProxyProfile, Snippet, SSHKey } from '../../domain/models.ts';
import type { CloudProvider, SyncPayload, SyncResult } from '../../domain/sync.ts';
import {
  healPoisonedSecretsForMerge,
  stripSyncPayloadEncryptedCredentials,
} from '../../domain/credentials.ts';
import { detectSuspiciousShrink } from '../../domain/syncGuards.ts';
import { mergeSyncPayloads } from '../../domain/syncMerge.ts';
import { withSyncReliabilityMeta } from '../../domain/syncReliability.ts';
import {
  assertTeamPayloadMatchesGroup,
  buildTeamPayload,
  getTeamPayloadHash,
  normalizeTeamSyncAgreement,
  prepareTeamMergeSides,
  projectTeamPayload,
  teamSyncAgreementAfterRestore,
  VOID_TEAM_SYNC_AGREEMENT,
  type TeamSyncAgreement,
  type TeamSyncApplyResult,
  type TeamSyncLocalData,
} from '../../domain/teamSync.ts';
// Fork (clowder projects, A2b): the slice by the project's list.
import {
  copyId,
  credentialIdsOf,
  minusCredentialIds,
  planAddToProject,
  projectCopyId,
  projectFileView,
  projectItemHash,
  projectOutgoingPayload,
  type CredentialIdLists,
  type SpaceMembers,
} from '../../domain/projectSpaces.ts';
import {
  applyTeamPayload,
  findTeamOwnItems,
  guardTeamPushDeletions,
  listTeamUnreadableCredentials,
  readTeamGroupPathFromPayload,
  resolveTeamPull,
  takeTeamVersions,
  withTeamItemsFrom,
} from '../../domain/teamSync.ts';
import {
  createProjectAutoSyncScheduler,
} from './projects/projectSyncRunner.ts';
// Fork (clowder projects, A8 live4-2): the pages' chain of N5 and 3.4а answers.
import {
  nextProjectRoundAnswerChain,
  withChainedRoundAnswers,
  type ProjectRoundAnswerChain,
} from './projects/projectRoundAnswers.ts';
import {
  createProjectSliceRules,
  LEGACY_TEAM_SLICE_RULES,
  missingProjectMembersKey,
  projectSliceHash,
} from './projects/teamSliceRules.ts';
import {
  finishTeamKeyChange,
  getTeamAutoSyncSchedule,
  prepareTeamKeyChange,
  runTeamKeyRotationPushWith,
  runTeamSyncRound,
  runTeamSyncWith,
  TeamSyncShrinkBlockedError,
  TeamSyncSkippedError,
  type TeamCopiesResolution,
  type TeamSyncRoundEnvironment,
  type TeamSyncRoundManager,
  type TeamSyncRunOptions,
  type TeamSyncRunResult,
  type TeamSyncTrigger,
} from './teamSyncRound.ts';
import { describeTeamSyncRunResult } from './teamSyncView.ts';

const TEAM = 'Freedom';
const ENC = 'enc:v1:djEwQVDWRdug3rd4g+FQA0GciphertextOfAnotherDevice==';

const host = (id: string, group: string | undefined, extra: Partial<Host> = {}): Host => ({
  id,
  label: id,
  hostname: `${id}.example`,
  username: 'root',
  tags: [],
  os: 'linux',
  ...(group !== undefined ? { group } : {}),
  ...extra,
});

const key = (id: string, extra: Partial<SSHKey> = {}): SSHKey => ({
  id,
  label: id,
  type: 'ED25519',
  privateKey: `PRIVATE-${id}`,
  source: 'imported',
  category: 'key',
  created: 1,
  ...extra,
});

const vault = (overrides: Partial<TeamSyncLocalData> = {}): TeamSyncLocalData => ({
  hosts: [],
  keys: [],
  identities: [],
  proxyProfiles: [],
  snippets: [],
  customGroups: [TEAM],
  snippetPackages: [],
  groupConfigs: [],
  ...overrides,
});

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const ids = (items: ReadonlyArray<{ id: string }>) => items.map((item) => item.id).sort();
const hostById = (data: { hosts: Host[] }, id: string) => data.hosts.find((item) => item.id === id);

class OperationError extends Error {
  constructor() {
    super('The operation failed for an operation-specific reason');
    this.name = 'OperationError';
  }
}

interface Cloud {
  version: number;
  key: string | null;
  payload: SyncPayload | null;
  uploads: number;
}

const newCloud = (): Cloud => ({ version: 0, key: null, payload: null, uploads: 0 });

type RoundExtra = {
  overrideShrink?: boolean;
  teamCopies?: TeamCopiesResolution;
  teamMerge?: { groupPath: string };
  teamReplace?: { groupPath: string; replacesGroupPath: string };
  teamTake?: { groupPath: string };
  // Fork (clowder projects, A2b, 3.19a)
  teamTakeUnreadable?: TeamSyncRunOptions['teamTakeUnreadable'];
  teamDeleteUnreadable?: TeamSyncRunOptions['teamDeleteUnreadable'];
  // Fork (clowder projects, A2d, 3.6 п. 6 / 3.4a)
  teamForeign?: TeamSyncRunOptions['teamForeign'];
  teamKeepCollisions?: TeamSyncRunOptions['teamKeepCollisions'];
};

/** One device: its vault, its team config and its team manager state. */
class Device {
  key: string;
  anchor = 0;
  base: SyncPayload | null = null;
  /**
   * Previous bases, newest first (the real manager keeps the last five;
   * fix5: the round no longer reads them, the fake still mirrors it).
   */
  snapshots: SyncPayload[] = [];
  /** Persisted next to the team config (shared by the device's windows). */
  agreement: TeamSyncAgreement = VOID_TEAM_SYNC_AGREEMENT;
  config: { groupPath: string | null; joinDisabled: boolean };
  syncState = 'IDLE';
  persistedHosts: number | null = null;
  restoreInProgress = false;
  failNextPush: string | null = null;
  beforeUpload: (() => void | Promise<void>) | null = null;
  /** Runs once the vault took a round's apply (fix7: a restore landing right after it). */
  afterApply: (() => void | Promise<void>) | null = null;
  /** voidTeamSyncAgreementForRestore's counter (fix7, R4H). */
  restoreEpoch = 0;
  applies = 0;
  /**
   * Fork (clowder projects, A2b): the next apply throws this (a failed
   * protective backup or import).
   */
  failNextApply: string | null = null;
  /**
   * Fork (clowder projects, A2b): the project manager's last line instead of
   * the 1.0.0 projection (`mergedWith`: the file this upload merged with).
   */
  decorateOut: ((payload: SyncPayload, mergedWith: SyncPayload | null, refuse?: CredentialIdLists) => SyncPayload) | null = null;
  syncCalls: Array<{
    overrideShrink?: boolean;
    conflictActionOverride?: 'upload-local';
    refuseMergedIds?: CredentialIdLists;
  } | undefined> = [];
  readonly manager: TeamSyncRoundManager & {
    loadSyncSnapshots(provider: CloudProvider): Promise<Array<{ payload: SyncPayload }>>;
  };
  readonly env: TeamSyncRoundEnvironment;

  constructor(
    readonly name: string,
    readonly cloud: Cloud,
    public vault: TeamSyncLocalData,
    options: { key?: string; groupPath?: string | null; joinDisabled?: boolean } = {},
  ) {
    this.key = options.key ?? 'K1';
    this.config = {
      groupPath: options.groupPath === undefined ? TEAM : options.groupPath,
      joinDisabled: options.joinDisabled ?? false,
    };
    const device = this;
    this.manager = {
      getState: () => ({
        providers: { s3: { status: 'connected', config: { bucket: 'team' } } },
        syncState: device.syncState,
        securityState: 'UNLOCKED',
      }),
      loadSyncBase: async () => clone(device.base),
      loadSyncSnapshots: async () => device.snapshots.map((payload) => ({ payload: clone(payload) })),
      inspectProviderRemote: async () => {
        if (!cloud.payload) return { remoteChanged: false, remoteFile: null, payload: null };
        if (cloud.key !== device.key) throw new OperationError();
        return {
          remoteChanged: cloud.version !== device.anchor,
          remoteFile: { meta: { version: cloud.version, updatedAt: cloud.version } } as never,
          payload: clone(cloud.payload),
        };
      },
      commitRemoteInspection: async (_provider, remoteFile, payload) => {
        device.rememberBase();
        device.base = clone(payload);
        device.anchor = (remoteFile as { meta: { version: number } }).meta.version;
      },
      syncAllProviders: async (payload, opts) => {
        device.syncCalls.push(opts);
        const results = new Map<CloudProvider, SyncResult>();
        let out: SyncPayload = clone(payload);
        let merged = false;
        let mergedWith: SyncPayload | null = null;
        // conflictActionOverride 'upload-local': the remote is replaced, never merged (fix7, R6).
        if (cloud.payload && cloud.version !== device.anchor && opts?.conflictActionOverride !== 'upload-local') {
          if (cloud.key !== device.key) {
            results.set('s3', { success: false, provider: 's3', action: 'none', conflictDetected: true });
            return results;
          }
          const remoteRaw = clone(cloud.payload);
          if (device.config.groupPath) assertTeamPayloadMatchesGroup(remoteRaw, device.config.groupPath);
          // Like the team manager (prepareMergePayloads): stale deletion
          // records are no tombstones in this merge.
          const sides = prepareTeamMergeSides(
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
          device.syncState = 'BLOCKED';
          results.set('s3', { success: false, provider: 's3', action: 'none', shrinkBlocked: true, finding });
          return results;
        }
        if (!device.config.groupPath) throw new Error('Team group is not configured');
        out = device.decorateOut
          ? device.decorateOut(out, mergedWith, opts?.refuseMergedIds)
          : projectTeamPayload(out, device.config.groupPath);
        // Like the real manager: the upload records this device's base
        // (syncMeta.baseSyncedAt) and the deletions relative to it — stamped
        // before the PUT (fix5: so a race after it sees the real timestamps).
        // fix8 V7-A3: a team upload that replaces another group's file
        // (upload-local) records nothing against it.
        const mergedOut = clone(out);
        const metaBase = opts?.conflictActionOverride === 'upload-local' ? null : device.base;
        out = withSyncReliabilityMeta(out, metaBase, { deviceId: device.name, now: Date.now() });
        // The checks above passed; another device's PUT may still land
        // before ours (S3 has no conditional write): ours then overwrites it.
        await device.beforeUpload?.();
        if (device.failNextPush) {
          const error = device.failNextPush;
          device.failNextPush = null;
          results.set('s3', { success: false, provider: 's3', action: 'none', error });
          return results;
        }
        cloud.version += 1;
        cloud.key = device.key;
        cloud.payload = clone(out);
        cloud.uploads += 1;
        device.anchor = cloud.version;
        device.rememberBase();
        device.base = clone(out);
        results.set('s3', {
          success: true,
          provider: 's3',
          action: merged ? 'merge' : 'upload',
          ...(merged ? { mergedPayload: mergedOut } : {}),
        });
        return results;
      },
      clearShrinkBlockedState: () => {
        device.syncState = 'IDLE';
      },
    };
    this.env = {
      manager: this.manager,
      isRestoreInProgress: () => device.restoreInProgress,
      hasInterruptedApply: () => false,
      ensureUnlocked: async () => true,
      readConfig: () => ({ ...device.config }),
      adoptGroupPath: (groupPath) => {
        device.config = { groupPath, joinDisabled: false };
        return groupPath;
      },
      hasPersistedHosts: () => (device.persistedHosts ?? device.vault.hosts.length) > 0,
      readAgreement: () => clone(device.agreement),
      writeAgreement: (next) => {
        device.agreement = normalizeTeamSyncAgreement(clone(next));
      },
      readRestoreEpoch: () => device.restoreEpoch,
    };
  }

  rememberBase(): void {
    if (this.base) this.snapshots = [clone(this.base), ...this.snapshots].slice(0, 5);
  }

  private options(trigger: TeamSyncTrigger, extra: RoundExtra = {}) {
    return {
      trigger,
      getLocalData: () => this.vault,
      applyResult: async (result: TeamSyncApplyResult) => {
        if (this.failNextApply) {
          const message = this.failNextApply;
          this.failNextApply = null;
          throw new Error(message);
        }
        this.applies += 1;
        this.vault = clone(result);
        await this.afterApply?.();
      },
      ...extra,
    };
  }

  round(trigger: TeamSyncTrigger = 'auto', extra: RoundExtra = {}): Promise<TeamSyncRunResult> {
    return runTeamSyncWith(this.options(trigger, extra), this.env);
  }

  /** A round on another machine: not serialized with this process's rounds. */
  roundElsewhere(trigger: TeamSyncTrigger = 'auto'): Promise<TeamSyncRunResult> {
    return runTeamSyncRound(this.options(trigger), this.env);
  }

  /** "Not selected" (setTeamSyncGroupPath(null)): opts out and voids the agreement. */
  optOut(): void {
    this.config = { groupPath: null, joinDisabled: true };
    this.agreement = VOID_TEAM_SYNC_AGREEMENT;
  }

  /** What withTeamSyncRestoreGuard does before a restore applies (voidTeamSyncAgreementForRestore). */
  voidForRestore(): void {
    this.restoreEpoch += 1;
    this.agreement = teamSyncAgreementAfterRestore(this.agreement);
  }

  /** "Join from team file" (enableTeamSyncJoin). */
  enableJoin(): void {
    this.config = { groupPath: null, joinDisabled: false };
  }

  rotationPush(): Promise<TeamSyncRunResult> {
    const { trigger: _trigger, ...rest } = this.options('manual');
    return runTeamKeyRotationPushWith(rest, this.env);
  }

  /** The Team tab's change-key dialog: prepare, change the key, finish. */
  async changeKey(newKey: string): Promise<TeamSyncRunResult | null> {
    const mode = await prepareTeamKeyChange({
      groupPath: this.config.groupPath,
      providerConnected: true,
      runManualRound: () => this.round('manual'),
    });
    this.key = newKey; // changeMasterKey: base and anchor are kept
    return finishTeamKeyChange(mode, {
      runManualRound: () => this.round('manual'),
      runRotationPush: () => this.rotationPush(),
    });
  }
}

/** Two devices that already agree on the team group. */
async function syncedPair(shared: Partial<TeamSyncLocalData>, cloud = newCloud()) {
  const owner = new Device('owner', cloud, vault(clone(shared)));
  const ivan = new Device('ivan', cloud, vault(clone(shared)));
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');
  assert.equal((await ivan.round()).status, 'unchanged');
  return { owner, ivan, cloud };
}

const cloudHosts = (cloud: Cloud) => ids(cloud.payload?.hosts ?? []);

// ---------------------------------------------------------------------------
// DS-1: credentials
// ---------------------------------------------------------------------------

test('DS-1: a team slice with credentials this device cannot decrypt is never uploaded', async () => {
  const cloud = newCloud();
  const device = new Device('ivan', cloud, vault({
    hosts: [host('t1', TEAM, { identityFileId: 'k1' })],
    keys: [key('k1', { privateKey: ENC })],
  }));
  assert.deepEqual(await device.round(), { status: 'skipped', reason: 'credentialsUnavailable' });
  assert.equal(cloud.uploads, 0);
  await assert.rejects(device.round('manual'), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'credentialsUnavailable');
  assert.equal(cloud.uploads, 0);
});

test('DS-1: personal ciphertext outside the team group does not block the team and survives a pull', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('t1', TEAM)] });
  owner.vault.hosts.push(host('personal', 'Private', { password: ENC }));
  ivan.vault.hosts = [...ivan.vault.hosts, host('t2', TEAM)];
  assert.equal((await ivan.round()).status, 'pushed');
  assert.equal((await owner.round()).status, 'pulled');
  assert.equal(hostById(owner.vault, 'personal')?.password, ENC);
  assert.deepEqual(cloudHosts(cloud), ['t1', 't2']);
});

test('DS-1: device-bound ciphertext in the team file never blanks our usable key', async () => {
  const { owner, cloud } = await syncedPair({
    hosts: [host('t1', TEAM, { identityFileId: 'k1', password: 'pw' })],
    keys: [key('k1', { privateKey: 'PLAIN-KEY' })],
  });
  // An older build on Ivan's side uploaded its unreadable ciphertext.
  const poisoned = clone(cloud.payload!);
  poisoned.keys[0].privateKey = ENC;
  poisoned.hosts[0].password = ENC;
  poisoned.hosts[0].port = 2200;
  cloud.payload = poisoned;
  cloud.version += 1;
  assert.equal((await owner.round()).status, 'pulled');
  assert.equal(owner.vault.keys[0].privateKey, 'PLAIN-KEY');
  assert.equal(hostById(owner.vault, 't1')?.password, 'pw');
  assert.equal(hostById(owner.vault, 't1')?.port, 2200, 'the real edit still arrives');
  assert.equal(JSON.stringify(cloud.payload).includes('enc:v1'), false, 'and the ciphertext is gone from the team file');
});

// ---------------------------------------------------------------------------
// DS-2: team key change
// ---------------------------------------------------------------------------

test('DS-2: owner rotates and keeps editing, Ivan catches up later: no edit is lost on either side', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('a', TEAM)] });

  // Owner rotates K1 -> K2: synced first, then re-uploaded with K2.
  await owner.changeKey('K2');
  assert.equal(cloud.key, 'K2');
  // Owner keeps working: edits a, adds N. The runner uploads with K2.
  owner.vault.hosts = [host('a', TEAM, { port: 2022 }), host('N', TEAM)];
  assert.equal((await owner.round()).status, 'pushed');

  // Ivan cannot read the file and follows the hint: "Change key".
  await assert.rejects(ivan.round(), OperationError);
  const uploadsBefore = cloud.uploads;
  const result = await ivan.changeKey('K2');
  assert.equal(result?.status, 'pulled');
  assert.equal(cloud.uploads, uploadsBefore, 'the stale slice was not force-uploaded');
  assert.deepEqual(ids(ivan.vault.hosts), ['N', 'a']);
  assert.equal(hostById(ivan.vault, 'a')?.port, 2022);

  // Later rounds on both devices keep the owner's edits.
  ivan.vault.hosts = [...ivan.vault.hosts, host('I', TEAM)];
  assert.equal((await ivan.round()).status, 'pushed');
  assert.equal((await owner.round()).status, 'pulled');
  assert.equal((await owner.round()).status, 'unchanged');
  assert.equal((await ivan.round()).status, 'unchanged');
  for (const data of [owner.vault, ivan.vault, cloud.payload!]) {
    assert.deepEqual(ids(data.hosts), ['I', 'N', 'a']);
    assert.equal(hostById(data, 'a')?.port, 2022);
  }
});

test('DS-2: a rotation upload that merged a newer team file applies the merge locally', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('a', TEAM)] });
  // Both start a key change to the same new key; Ivan finishes first and
  // his upload (with K2) carries a new host.
  const ownerMode = await prepareTeamKeyChange({
    groupPath: TEAM,
    providerConnected: true,
    runManualRound: () => owner.round('manual'),
  });
  assert.equal(ownerMode, 'rotate');
  ivan.vault.hosts = [...ivan.vault.hosts, host('X', TEAM)];
  await ivan.changeKey('K2');
  assert.deepEqual(cloudHosts(cloud), ['X', 'a']);

  owner.key = 'K2';
  owner.vault.hosts = [...owner.vault.hosts, host('O', TEAM)];
  const result = await finishTeamKeyChange(ownerMode, {
    runManualRound: () => owner.round('manual'),
    runRotationPush: () => owner.rotationPush(),
  });
  assert.equal(result?.status, 'pushed');
  assert.deepEqual(cloudHosts(cloud), ['O', 'X', 'a']);
  assert.deepEqual(ids(owner.vault.hosts), ['O', 'X', 'a'], 'the merged host reached the owner vault');
  assert.equal((await owner.round()).status, 'unchanged');
  assert.equal((await ivan.round()).status, 'pulled');
  assert.deepEqual(ids(ivan.vault.hosts), ['O', 'X', 'a']);
});

test('DS-2: a key change is refused while a restore is applying; no group means nothing to sync', async () => {
  const { owner } = await syncedPair({ hosts: [host('a', TEAM)] });
  owner.restoreInProgress = true;
  await assert.rejects(
    prepareTeamKeyChange({ groupPath: TEAM, providerConnected: true, runManualRound: () => owner.round('manual') }),
    (error: unknown) => error instanceof TeamSyncSkippedError && error.reason === 'restoreInProgress',
  );
  await assert.rejects(owner.rotationPush(), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'restoreInProgress');
  assert.equal(
    await prepareTeamKeyChange({ groupPath: null, providerConnected: true, runManualRound: () => owner.round('manual') }),
    'none',
  );
  assert.equal(await finishTeamKeyChange('none', {
    runManualRound: () => Promise.reject(new Error('must not run')),
    runRotationPush: () => Promise.reject(new Error('must not run')),
  }), null);
});

// ---------------------------------------------------------------------------
// DS-3 / F9: opt-out and join retries
// ---------------------------------------------------------------------------

test('DS-3: after "Not selected" the join flow never re-adopts the group', async () => {
  const { cloud } = await syncedPair({ hosts: [host('t1', TEAM)] });
  const ivan = new Device('ivan', cloud, vault({ hosts: [host('t1', TEAM)] }), { groupPath: null, joinDisabled: true });
  ivan.anchor = cloud.version;
  ivan.base = clone(cloud.payload);
  assert.deepEqual(await ivan.round(), { status: 'skipped', reason: 'joinDisabled' });
  await assert.rejects(ivan.round('manual'), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'joinDisabled');
  assert.deepEqual(ivan.config, { groupPath: null, joinDisabled: true });
  ivan.vault.hosts.push(host('private-new', TEAM));
  assert.equal((await ivan.round()).status, 'skipped');
  assert.deepEqual(cloudHosts(cloud), ['t1'], 'nothing new was shared');
});

test('F9: the periodic check also runs while joining, never after opting out', () => {
  assert.deepEqual(
    getTeamAutoSyncSchedule({ active: true, groupPath: null, joinDisabled: false }),
    { joinCheck: true, debounced: false, periodic: true },
  );
  assert.deepEqual(
    getTeamAutoSyncSchedule({ active: true, groupPath: null, joinDisabled: true }),
    { joinCheck: false, debounced: false, periodic: false },
  );
  assert.deepEqual(
    getTeamAutoSyncSchedule({ active: true, groupPath: TEAM, joinDisabled: false }),
    { joinCheck: false, debounced: true, periodic: true },
  );
  assert.deepEqual(
    getTeamAutoSyncSchedule({ active: false, groupPath: TEAM, joinDisabled: false }),
    { joinCheck: false, debounced: false, periodic: false },
  );
});

test('F9: a joining device that found no team file joins on a later check', async () => {
  const cloud = newCloud();
  const ivan = new Device('ivan', cloud, vault({ hosts: [host('home', 'Home')], customGroups: ['Home'] }), {
    groupPath: null,
  });
  assert.deepEqual(await ivan.round(), { status: 'skipped', reason: 'noGroup' });
  const owner = new Device('owner', cloud, vault({ hosts: [host('t1', TEAM)] }));
  await owner.round();
  const result = await ivan.round();
  assert.deepEqual(result, { status: 'pulled', adoptedGroupPath: TEAM });
  assert.deepEqual(ids(ivan.vault.hosts), ['home', 't1']);
});

// ---------------------------------------------------------------------------
// DS-4: join with a same-named local group
// ---------------------------------------------------------------------------

test('DS-4: joining never merges a same-named local group that has hosts', async () => {
  const cloud = newCloud();
  const owner = new Device('owner', cloud, vault({ hosts: [host('owner-1', TEAM)] }));
  await owner.round();
  const ivanOwn = vault({
    hosts: [host('ivan-own', TEAM, { password: 'ivan-pw', identityFileId: 'ivan-key' }), host('ivan-2', `${TEAM}/EU`)],
    keys: [key('ivan-key')],
    customGroups: [TEAM, `${TEAM}/EU`],
  });
  const ivan = new Device('ivan', cloud, clone(ivanOwn), { groupPath: null });
  const uploads = cloud.uploads;

  assert.deepEqual(await ivan.round(), {
    status: 'skipped',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: TEAM, hosts: 2, snippets: 0 },
  });
  await assert.rejects(ivan.round('manual'), (error: unknown) =>
    error instanceof TeamSyncSkippedError
    && error.reason === 'joinNeedsConfirmation'
    && error.joinConflict?.hosts === 2);
  assert.equal(ivan.config.groupPath, null, 'the group was not adopted');
  assert.equal(ivan.applies, 0);
  assert.deepEqual(ivan.vault, ivanOwn);
  assert.equal(cloud.uploads, uploads);
  assert.deepEqual(cloudHosts(cloud), ['owner-1']);

  // "Merge into team": the user chose the group explicitly and confirmed
  // sharing its own hosts (N5: choosing the group alone asks again).
  ivan.config = { groupPath: TEAM, joinDisabled: false };
  await assert.rejects(ivan.round('manual'), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'joinNeedsConfirmation');
  assert.equal((await ivan.round('manual', { teamMerge: { groupPath: TEAM } })).status, 'pulled');
  assert.deepEqual(cloudHosts(cloud), ['ivan-2', 'ivan-own', 'owner-1']);
});

test('DS-4: an empty same-named local group is adopted silently', async () => {
  const cloud = newCloud();
  const owner = new Device('owner', cloud, vault({ hosts: [host('owner-1', TEAM)] }));
  await owner.round();
  const ivan = new Device('ivan', cloud, vault({
    hosts: [host('home', 'Home')],
    customGroups: [TEAM, 'Home'],
    groupConfigs: [{ path: TEAM, order: 1000 } as GroupConfig],
  }), { groupPath: null });
  const uploads = cloud.uploads;
  assert.deepEqual(await ivan.round(), { status: 'pulled', adoptedGroupPath: TEAM });
  assert.deepEqual(ids(ivan.vault.hosts), ['home', 'owner-1']);
  assert.equal(cloud.uploads, uploads, 'a join never uploads');
});

// ---------------------------------------------------------------------------
// DS-5: scope of an apply, group presence
// ---------------------------------------------------------------------------

test('DS-5: a host dragged out of the group stays private even when a teammate edited it meanwhile', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('t1', TEAM), host('h', TEAM)] });
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h'
    ? { ...item, group: 'Private', password: 'private-pw' }
    : item));
  owner.vault.customGroups = [TEAM, 'Private'];
  ivan.vault.hosts = ivan.vault.hosts.map((item) => (item.id === 'h' ? { ...item, port: 2200 } : item));
  assert.equal((await ivan.round()).status, 'pushed');

  assert.deepEqual(await owner.round(), { status: 'pulled', pushedAfterPull: true });
  const h = hostById(owner.vault, 'h');
  assert.equal(h?.group, 'Private');
  assert.equal(h?.password, 'private-pw');
  assert.deepEqual(cloudHosts(cloud), ['t1'], 'the dropped copy was not re-uploaded');
  assert.equal((await ivan.round()).status, 'pulled');
  assert.deepEqual(ids(ivan.vault.hosts), ['t1']);
  assert.equal((await owner.round()).status, 'unchanged');
});

test('DS-5: a teammate-driven group switch moves our copies into the new group', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('t1', TEAM), host('t2', TEAM)] });
  // The owner renamed Freedom -> FreedomVPN and the team file followed.
  owner.vault.hosts = owner.vault.hosts.map((item) => ({ ...item, group: 'FreedomVPN' }));
  owner.vault.customGroups = ['FreedomVPN'];
  owner.config = { groupPath: 'FreedomVPN', joinDisabled: false };
  // fix5: like followTeamGroupPath, the record moves too (without it this is
  // a pick of another group, which now asks first: D4b).
  owner.agreement = { ...owner.agreement, groupPath: 'FreedomVPN', agreed: false, renamedFrom: TEAM, mergeConfirmed: true };
  // The file still named Freedom is taken as the renamed group's, then sent under the new name.
  assert.deepEqual(await owner.round(), { status: 'pulled', pushedAfterPull: true });
  assert.equal((cloud.payload as { teamGroupPath?: string } | null)?.teamGroupPath, 'FreedomVPN');

  await assert.rejects(ivan.round('manual'), { name: 'TeamSyncScopeMismatchError' });
  ivan.config = { groupPath: 'FreedomVPN', joinDisabled: false }; // "Switch to group"
  const uploads = cloud.uploads;
  assert.equal((await ivan.round('manual')).status, 'pulled');
  assert.deepEqual(ivan.vault.hosts.map((item) => item.group), ['FreedomVPN', 'FreedomVPN']);
  assert.equal(cloud.uploads, uploads);
  assert.equal((await ivan.round()).status, 'unchanged');
});

test('DS-5: a renamed host group never uploads an empty team file, even with a same-named snippet package', async () => {
  const { owner, ivan, cloud } = await syncedPair({
    hosts: [host('x-1', TEAM), host('x-2', TEAM)],
    snippets: [{ id: 'x-s', label: 's', command: 'ls', package: TEAM } as Snippet],
    snippetPackages: [TEAM],
  });
  // Renamed outside the follow-up (or deleted): only the package remains.
  owner.vault.hosts = owner.vault.hosts.map((item) => ({ ...item, group: 'FreedomVPN' }));
  owner.vault.customGroups = ['FreedomVPN'];
  assert.deepEqual(await owner.round(), { status: 'skipped', reason: 'groupMissing' });
  assert.deepEqual(cloudHosts(cloud), ['x-1', 'x-2']);

  // A teammate's change is not merged into the missing group either.
  ivan.vault.hosts = [...ivan.vault.hosts, host('x-3', TEAM)];
  await ivan.round();
  const uploads = cloud.uploads;
  await assert.rejects(owner.round('manual'), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'groupMissing');
  assert.equal(owner.applies, 0);
  assert.equal(cloud.uploads, uploads);
  assert.deepEqual(owner.vault.hosts.map((item) => item.group), ['FreedomVPN', 'FreedomVPN']);
  assert.deepEqual(cloudHosts(cloud), ['x-1', 'x-2', 'x-3']);
});

// ---------------------------------------------------------------------------
// DS-6: shrink guard
// ---------------------------------------------------------------------------

test('DS-6: a push blocked by the shrink guard is reported with its finding and can be confirmed', async () => {
  const { owner, cloud } = await syncedPair({
    hosts: ['a', 'b', 'c', 'd', 'e'].map((id) => host(id, TEAM)),
  });
  owner.vault.hosts = owner.vault.hosts.slice(0, 2);
  const uploads = cloud.uploads;
  await assert.rejects(owner.round('manual'), (error: unknown) => {
    assert.ok(error instanceof TeamSyncShrinkBlockedError);
    assert.equal(error.finding?.entityType, 'hosts');
    assert.equal(error.finding?.lost, 3);
    assert.equal(error.finding?.baseCount, 5);
    return true;
  });
  assert.equal(owner.syncState, 'IDLE', 'the team manager is not left BLOCKED');
  assert.equal(cloud.uploads, uploads);

  assert.equal((await owner.round('manual', { overrideShrink: true })).status, 'pushed');
  assert.deepEqual(owner.syncCalls.at(-1), { overrideShrink: true });
  assert.deepEqual(cloudHosts(cloud), ['a', 'b']);
});

// ---------------------------------------------------------------------------
// DS-7: unloaded vault
// ---------------------------------------------------------------------------

test('DS-7: a window whose vault has not loaded never applies the team file', async () => {
  const { ivan, cloud, owner } = await syncedPair({ hosts: [host('t1', TEAM)] });
  owner.vault.hosts.push(host('t2', TEAM));
  await owner.round();
  const settingsWindow = new Device('ivan-settings', cloud, vault({ customGroups: [] }));
  settingsWindow.anchor = ivan.anchor;
  settingsWindow.base = clone(ivan.base);
  settingsWindow.persistedHosts = 7;
  assert.deepEqual(await settingsWindow.round(), { status: 'skipped', reason: 'vaultNotReady' });
  await assert.rejects(settingsWindow.round('manual'), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'vaultNotReady');
  assert.equal(settingsWindow.applies, 0);
});

// ---------------------------------------------------------------------------
// F2 / F3 / DS-8: redundant uploads
// ---------------------------------------------------------------------------

test('F2: concurrent additions settle after one push each (no endless ping-pong)', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM), host('h3', TEAM)] });
  owner.vault.hosts = [...owner.vault.hosts, host('h4', TEAM)];
  ivan.vault.hosts = [...ivan.vault.hosts, host('h5', TEAM)];
  await owner.round();
  await ivan.round();
  await owner.round();
  const settled = cloud.uploads;
  for (let index = 0; index < 4; index += 1) {
    assert.equal((await ivan.round()).status, 'unchanged');
    assert.equal((await owner.round()).status, 'unchanged');
  }
  assert.equal(cloud.uploads, settled);
  assert.deepEqual(ids(owner.vault.hosts), ['h1', 'h2', 'h3', 'h4', 'h5']);
  assert.deepEqual(ids(ivan.vault.hosts), ['h1', 'h2', 'h3', 'h4', 'h5']);
});

test('F2/R7: a drag-reorder is this device\'s own: nothing is uploaded and the teammate keeps their order', async () => {
  // fix6 (R7, adapted: this asserted that a reorder propagates to the
  // teammate): `order` is device-local for hosts and snippets, like the
  // tree order of group configs.
  const { owner, ivan, cloud } = await syncedPair({
    hosts: [host('h1', TEAM, { order: 1000 }), host('h2', TEAM, { order: 2000 }), host('h3', TEAM, { order: 3000 })],
  });
  const settled = cloud.uploads;
  owner.vault.hosts = [
    host('h3', TEAM, { order: 1000 }),
    host('h1', TEAM, { order: 2000 }),
    host('h2', TEAM, { order: 3000 }),
  ];
  for (let index = 0; index < 3; index += 1) {
    assert.equal((await owner.round()).status, 'unchanged');
    assert.equal((await ivan.round()).status, 'unchanged');
  }
  assert.equal(cloud.uploads, settled);
  assert.equal(hostById(ivan.vault, 'h3')?.order, 3000);
  assert.equal(JSON.stringify(cloud.payload).includes('"order"'), false);
  // A real edit still travels, and the receiver keeps its own order.
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h3' ? { ...item, port: 2203 } : item));
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');
  assert.equal(hostById(ivan.vault, 'h3')?.port, 2203);
  assert.equal(hostById(ivan.vault, 'h3')?.order, 3000);
  assert.equal(hostById(owner.vault, 'h3')?.order, 1000);
});

test('F3/F6: a restart or another window with nothing new uploads nothing; manual says up to date', async () => {
  const { owner, cloud } = await syncedPair({ hosts: [host('t1', TEAM)] });
  // Another window (or the app after a restart): same persisted base and
  // anchor, no in-memory history.
  const otherWindow = new Device('owner-settings', cloud, clone(owner.vault));
  otherWindow.anchor = owner.anchor;
  otherWindow.base = clone(owner.base);
  otherWindow.agreement = clone(owner.agreement);
  const uploads = cloud.uploads;
  assert.deepEqual(await otherWindow.round(), { status: 'unchanged' });
  assert.deepEqual(await otherWindow.round('manual'), { status: 'unchanged' });
  assert.deepEqual(await owner.round('manual'), { status: 'unchanged' });
  assert.equal(cloud.uploads, uploads);
});

test('DS-8: local additions merged in a pull are retried when the follow-up push fails', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('t1', TEAM)] });
  ivan.vault.hosts = [...ivan.vault.hosts, host('ivan-edit', TEAM)];
  await ivan.round();
  owner.vault.hosts = [...owner.vault.hosts, host('l1', TEAM)];
  owner.failNextPush = 'network down';
  await assert.rejects(owner.round(), /network down/);
  assert.deepEqual(cloudHosts(cloud), ['ivan-edit', 't1']);
  assert.equal((await owner.round()).status, 'pushed');
  assert.deepEqual(cloudHosts(cloud), ['ivan-edit', 'l1', 't1']);
});

test('a teammate change landing between inspect and upload is merged and applied locally', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('t1', TEAM)] });
  owner.vault.hosts = [...owner.vault.hosts, host('o1', TEAM)];
  // Ivan uploads right after the owner inspected the (unchanged) remote.
  ivan.vault.hosts = [...ivan.vault.hosts, host('i1', TEAM)];
  const realSync = owner.manager.syncAllProviders.bind(owner.manager);
  let raced = false;
  owner.manager.syncAllProviders = async (payload, opts) => {
    if (!raced) {
      raced = true;
      // Ivan's device uploads (another process: no shared round lock).
      await ivan.manager.syncAllProviders(buildTeamPayload(ivan.vault, TEAM));
    }
    return realSync(payload, opts);
  };
  assert.equal((await owner.round()).status, 'pushed');
  assert.deepEqual(cloudHosts(cloud), ['i1', 'o1', 't1']);
  assert.deepEqual(ids(owner.vault.hosts), ['i1', 'o1', 't1']);
  assert.equal(getTeamPayloadHash(buildTeamPayload(owner.vault, TEAM)), getTeamPayloadHash(cloud.payload!));
});

test('an edit made while the upload was in flight survives the merge that the manager returned', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('t1', TEAM)] });
  owner.vault.hosts = [...owner.vault.hosts, host('o1', TEAM)];
  ivan.vault.hosts = [...ivan.vault.hosts, host('i1', TEAM)];
  const realSync = owner.manager.syncAllProviders.bind(owner.manager);
  let raced = false;
  owner.manager.syncAllProviders = async (payload, opts) => {
    if (!raced) {
      raced = true;
      await ivan.manager.syncAllProviders(buildTeamPayload(ivan.vault, TEAM));
      // The user adds a host while the owner's upload is on the wire.
      owner.vault = { ...owner.vault, hosts: [...owner.vault.hosts, host('late', TEAM)] };
    }
    return realSync(payload, opts);
  };
  assert.equal((await owner.round()).status, 'pushed');
  assert.deepEqual(ids(owner.vault.hosts), ['i1', 'late', 'o1', 't1']);
  assert.equal((await owner.round()).status, 'pushed');
  assert.deepEqual(cloudHosts(cloud), ['i1', 'late', 'o1', 't1']);
});


// ---------------------------------------------------------------------------
// N1: the push invariant (no deletion that was not agreed and then made here)
// ---------------------------------------------------------------------------

/** Ivan left the team keeping copies, renamed them away, then rejoined. */
async function ivanRejoinsWithCopies() {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  ivan.optOut();
  ivan.vault.hosts = ivan.vault.hosts.map((item) => ({ ...item, group: 'FreedomOld', password: 'ivan-pw' }));
  ivan.vault.customGroups = ['FreedomOld'];
  ivan.enableJoin();
  return { owner, ivan, cloud };
}

test('N1: rejoining with copies of the team hosts outside the group asks first; nothing is sent or applied', async () => {
  const { ivan, cloud } = await ivanRejoinsWithCopies();
  const uploads = cloud.uploads;
  assert.deepEqual(await ivan.round(), {
    status: 'skipped',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: TEAM, hosts: 0, snippets: 0, copyHosts: 2 },
  });
  await assert.rejects(ivan.round('manual'), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'joinNeedsConfirmation'
    && error.joinConflict?.copyHosts === 2);
  assert.equal(ivan.config.groupPath, null);
  assert.equal(ivan.applies, 0);
  assert.equal(cloud.uploads, uploads);
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2']);
});

test('N1: "Take team copies" moves them into the group; no deletion is ever uploaded', async () => {
  const { owner, ivan, cloud } = await ivanRejoinsWithCopies();
  const result = await ivan.round('manual', { teamCopies: { groupPath: TEAM, choice: 'take' } });
  assert.deepEqual(result, { status: 'pulled', adoptedGroupPath: TEAM });
  assert.deepEqual(ivan.vault.hosts.map((item) => [item.id, item.group]), [['h1', TEAM], ['h2', TEAM]]);
  for (let index = 0; index < 3; index += 1) {
    assert.equal((await ivan.round()).status, 'unchanged');
    assert.equal((await owner.round()).status, 'unchanged');
  }
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2']);
  assert.deepEqual(ids(owner.vault.hosts), ['h1', 'h2']);
});

test('N1: "Keep mine private" keeps the copies out of the team and never removes the team hosts', async () => {
  const { owner, ivan, cloud } = await ivanRejoinsWithCopies();
  assert.deepEqual(
    await ivan.round('manual', { teamCopies: { groupPath: TEAM, choice: 'keepPrivate' } }),
    { status: 'pulled', adoptedGroupPath: TEAM },
  );
  assert.deepEqual(ivan.vault.hosts.map((item) => [item.id, item.group, item.password]), [
    ['h1', 'FreedomOld', 'ivan-pw'],
    ['h2', 'FreedomOld', 'ivan-pw'],
  ]);
  assert.deepEqual(ivan.agreement.privateIds, { hosts: ['h1', 'h2'], snippets: [] });
  // The debounced rounds that used to upload "hosts: []".
  for (let index = 0; index < 3; index += 1) await ivan.round();
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2'], 'the team keeps its hosts');

  // The owner keeps editing; Ivan shares a new host of his own.
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2201 } : item));
  assert.equal((await owner.round()).status, 'pushed');
  ivan.vault.hosts = [...ivan.vault.hosts, host('ivan-new', TEAM)];
  ivan.vault.customGroups = ['FreedomOld', TEAM];
  await ivan.round();
  await ivan.round();
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2', 'ivan-new']);
  assert.equal(hostById(cloud.payload!, 'h1')?.port, 2201, "the owner's edit survives Ivan's uploads");
  assert.equal(hostById(ivan.vault, 'h1')?.group, 'FreedomOld', "Ivan's private copy stays private");
  assert.equal(hostById(ivan.vault, 'h1')?.port, undefined);
  await owner.round();
  assert.deepEqual(ids(owner.vault.hosts), ['h1', 'h2', 'ivan-new']);
});

test('N1: a base kept from before "Not selected" never turns into deletions ("Merge into team" after rejoining)', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  ivan.optOut();
  // While not sharing, Ivan reorganised: deleted h1 from his device, kept h2
  // elsewhere, and made a new "Freedom" group with a host of his own.
  ivan.vault.hosts = [host('h2', 'Old'), host('ivan-own', TEAM)];
  ivan.vault.customGroups = ['Old', TEAM];
  ivan.enableJoin();
  assert.deepEqual(await ivan.round(), {
    status: 'skipped',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: TEAM, hosts: 1, snippets: 0, copyHosts: 1 },
  });
  // "Merge into team": the group is chosen explicitly (and the merge
  // confirmed, N5); then the copies are asked about.
  ivan.config = { groupPath: TEAM, joinDisabled: false };
  await assert.rejects(ivan.round('manual', { teamMerge: { groupPath: TEAM } }), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'copiesNeedConfirmation'
    && error.joinConflict?.copyHosts === 1);
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2'], 'nothing was sent before the answer');
  const result = await ivan.round('manual', { teamCopies: { groupPath: TEAM, choice: 'keepPrivate' } });
  assert.equal(result.status, 'pulled');
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2', 'ivan-own'], 'h1 and h2 were not deleted');
  assert.deepEqual(ivan.vault.hosts.map((item) => [item.id, item.group]).sort(), [
    ['h1', TEAM], ['h2', 'Old'], ['ivan-own', TEAM],
  ]);
  assert.equal((await owner.round()).status, 'pulled');
  assert.deepEqual(ids(owner.vault.hosts), ['h1', 'h2', 'ivan-own']);
});

test('N1: after the agreement, a deletion or a move-out made here is uploaded; a teammate addition never is deleted', async () => {
  const { owner, ivan, cloud } = await syncedPair({
    hosts: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => host(id, TEAM)),
  });
  // Agreed base: a..f. Ivan deletes a and drags b out; meanwhile the owner
  // adds g, and a host with id "p" that Ivan holds as a personal host (the
  // same person's personal sync): it moves into the group on Ivan's side.
  ivan.vault.hosts = [...ivan.vault.hosts.filter((item) => item.id !== 'a')
    .map((item) => (item.id === 'b' ? { ...item, group: 'Private' } : item)), host('p', 'Personal')];
  owner.vault.hosts = [...owner.vault.hosts, host('g', TEAM), host('p', TEAM)];
  assert.equal((await owner.round()).status, 'pushed');
  assert.deepEqual(await ivan.round(), { status: 'pulled', pushedAfterPull: true });
  assert.deepEqual(cloudHosts(cloud), ['c', 'd', 'e', 'f', 'g', 'p']);
  assert.equal(hostById(ivan.vault, 'b')?.group, 'Private');
  assert.equal(hostById(ivan.vault, 'p')?.group, TEAM);
  assert.equal((await owner.round()).status, 'pulled');
  assert.deepEqual(ids(owner.vault.hosts), ['c', 'd', 'e', 'f', 'g', 'p']);
});

// ---------------------------------------------------------------------------
// N3 / N4
// ---------------------------------------------------------------------------

test('N3: the team group renamed while a round waits on the network is never uploaded under the new name', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM)] });
  // Ivan's edit makes the owner pull, then push its own edit.
  ivan.vault.hosts = [...ivan.vault.hosts, host('i1', TEAM)];
  await ivan.round();
  owner.vault.hosts = owner.vault.hosts.map((item) => ({ ...item, port: 2001 }));
  const commit = owner.manager.commitRemoteInspection.bind(owner.manager);
  let renamed = false;
  owner.manager.commitRemoteInspection = async (...args) => {
    await commit(...args);
    if (!renamed) {
      renamed = true;
      // The rename hook follows Freedom -> FreedomVPN between pull and push.
      owner.vault.hosts = owner.vault.hosts.map((item) => ({ ...item, group: 'FreedomVPN' }));
      owner.vault.customGroups = ['FreedomVPN'];
      owner.config = { groupPath: 'FreedomVPN', joinDisabled: false };
      // fix5: the follow moves the record too (followTeamGroupPath).
      owner.agreement = { ...owner.agreement, groupPath: 'FreedomVPN', agreed: false, renamedFrom: TEAM, mergeConfirmed: true };
    }
  };
  const uploads = cloud.uploads;
  assert.deepEqual(await owner.round(), { status: 'skipped', reason: 'groupChanged' });
  assert.equal(cloud.uploads, uploads, 'nothing was uploaded');
  assert.deepEqual(cloudHosts(cloud), ['h1', 'i1']);
  // The next round sends the group under its new name, with its hosts
  // (the file still named Freedom is taken as the renamed group's first).
  assert.deepEqual(await owner.round('manual'), { status: 'pulled', pushedAfterPull: true });
  assert.equal((cloud.payload as { teamGroupPath?: string }).teamGroupPath, 'FreedomVPN');
  assert.deepEqual(
    cloud.payload!.hosts.map((item) => [item.id, item.group, item.port]).sort(),
    [['h1', 'FreedomVPN', 2001], ['i1', 'FreedomVPN', undefined]],
  );
  await assert.rejects(ivan.round('manual'), { name: 'TeamSyncScopeMismatchError' });
});

test('N4: a team file deleted from the cloud is uploaded again (not "up to date")', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  cloud.payload = null; // deleted from the bucket
  assert.deepEqual(await owner.round('manual'), { status: 'pushed' });
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2']);
  assert.equal((await owner.round()).status, 'unchanged');
  assert.equal((await ivan.round()).status, 'pulled');
  assert.deepEqual(ids(ivan.vault.hosts), ['h1', 'h2']);
});


test('N1: after "Not selected", copies left in the old group are not taken over silently when the team renamed the group', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  ivan.optOut();
  ivan.vault.hosts = ivan.vault.hosts.map((item) => ({ ...item, password: 'ivan-pw' }));
  // The owner renames Freedom -> FreedomVPN meanwhile (followed: fix5, the
  // record moves too, as followTeamGroupPath does).
  owner.vault.hosts = owner.vault.hosts.map((item) => ({ ...item, group: 'FreedomVPN' }));
  owner.vault.customGroups = ['FreedomVPN'];
  owner.config = { groupPath: 'FreedomVPN', joinDisabled: false };
  owner.agreement = { ...owner.agreement, groupPath: 'FreedomVPN', agreed: false, renamedFrom: TEAM, mergeConfirmed: true };
  assert.deepEqual(await owner.round(), { status: 'pulled', pushedAfterPull: true });
  ivan.enableJoin();
  assert.deepEqual(await ivan.round(), {
    status: 'skipped',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: 'FreedomVPN', hosts: 0, snippets: 0, copyHosts: 2 },
  });
  assert.equal(
    (await ivan.round('manual', { teamCopies: { groupPath: 'FreedomVPN', choice: 'keepPrivate' } })).adoptedGroupPath,
    'FreedomVPN',
  );
  assert.deepEqual(ivan.vault.hosts.map((item) => [item.id, item.group, item.password]), [
    ['h1', TEAM, 'ivan-pw'],
    ['h2', TEAM, 'ivan-pw'],
  ]);
  await ivan.round();
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2']);
});


// ---------------------------------------------------------------------------
// P1-P5: the round principles, end to end on the fake team cloud
// ---------------------------------------------------------------------------

const snippetIn = (id: string, pkg: string, extra: Partial<Snippet> = {}): Snippet =>
  ({ id, label: id, command: `echo ${id}`, package: pkg, ...extra }) as Snippet;
const portOf = (data: { hosts: Host[] } | null | undefined, id: string) =>
  data?.hosts.find((item) => item.id === id)?.port;

/** Rounds on both devices until nothing more is uploaded (or the limit is hit). */
async function settle(devices: Device[], cloud: Cloud, limit = 4) {
  for (let index = 0; index < limit; index += 1) {
    const before = cloud.uploads;
    for (const device of devices) await device.round();
    if (cloud.uploads === before) return;
  }
}

test('N2/P1: two uploads within a second (the second overwrites the first): neither device deletes its own new host', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM)] });
  owner.vault.hosts = [...owner.vault.hosts, host('a1', TEAM)];
  ivan.vault.hosts = [...ivan.vault.hosts, host('b1', TEAM)];
  // Both checked the bucket before either PUT landed: Ivan's upload lands
  // first, the owner's overwrites it.
  owner.beforeUpload = async () => {
    owner.beforeUpload = null;
    assert.equal((await ivan.roundElsewhere()).status, 'pushed');
  };
  assert.equal((await owner.round()).status, 'pushed');
  assert.deepEqual(cloudHosts(cloud), ['a1', 'h1'], 'the overwrite lost b1 in the cloud');

  // Ivan's next round: the team file does not descend from his upload, so
  // the missing b1 is not a deletion: it stays and goes up again.
  assert.deepEqual(await ivan.round(), { status: 'pulled', pushedAfterPull: true });
  assert.deepEqual(ids(ivan.vault.hosts), ['a1', 'b1', 'h1']);
  await settle([owner, ivan], cloud);
  for (const data of [owner.vault, ivan.vault, cloud.payload!]) assert.deepEqual(ids(data.hosts), ['a1', 'b1', 'h1']);

  // A real deletion on top of the agreed state still reaches the other device.
  ivan.vault.hosts = ivan.vault.hosts.filter((item) => item.id !== 'a1');
  assert.equal((await ivan.round()).status, 'pushed');
  assert.equal((await owner.round()).status, 'pulled');
  assert.deepEqual(ids(owner.vault.hosts), ['b1', 'h1']);
});

test('P1: a deletion two uploads back still arrives (the deletion record is carried forward)', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  // Ivan deletes h2 and, a bit later, adds b1: two uploads the owner never saw.
  ivan.vault.hosts = ivan.vault.hosts.filter((item) => item.id !== 'h2');
  assert.equal((await ivan.round()).status, 'pushed');
  ivan.vault.hosts = [...ivan.vault.hosts, host('b1', TEAM)];
  assert.equal((await ivan.round()).status, 'pushed');
  // The second file is not a child of the owner's agreed base: only the
  // carried deletion record lets h2 go.
  assert.equal((await owner.round()).status, 'pulled');
  assert.deepEqual(ids(owner.vault.hosts), ['b1', 'h1']);
  assert.deepEqual(cloudHosts(cloud), ['b1', 'h1']);
});

test('U2/P3: picking the group again after "Not selected" never reverts a teammate edit made meanwhile', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  ivan.optOut();
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2001 } : item));
  assert.equal((await owner.round()).status, 'pushed');
  ivan.config = { groupPath: TEAM, joinDisabled: false }; // picks Freedom again
  assert.equal((await ivan.round()).status, 'pulled');
  assert.equal(portOf(cloud.payload, 'h1'), 2001);
  assert.equal(portOf(ivan.vault, 'h1'), 2001, 'the team copy replaced the stale one');
});

test('U1/P3: after an upgrade from a build without the record an unsent edit is asked about first (fix5, S5); after "Merge into team" edits merge three-way, without any base the team copy wins', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  owner.agreement = VOID_TEAM_SYNC_AGREEMENT;
  ivan.agreement = VOID_TEAM_SYNC_AGREEMENT;
  ivan.base = null; // nothing stored either
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2001 } : item));
  // fix5 (adapted): nothing is agreed and h1 differs from the team file and
  // from the stored base — the same state as an edit made after "Not
  // selected" (X3) — so it is not uploaded silently: the user is asked.
  const uploads = cloud.uploads;
  // fix6 (R1, adapted: the conflict now also names the collections changed).
  assert.deepEqual(await owner.round(), {
    status: 'skipped',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: TEAM, hosts: 0, snippets: 0, changed: 1, changedItems: { hosts: 1 } },
  });
  assert.equal(cloud.uploads, uploads, 'nothing uploaded before the answer');
  assert.deepEqual(await owner.round('manual', { teamMerge: { groupPath: TEAM } }), { status: 'pulled', pushedAfterPull: true });
  assert.equal(portOf(cloud.payload, 'h1'), 2001, "the owner's own edit is kept (three-way against its stored base)");
  ivan.vault.hosts = ivan.vault.hosts.map((item) => (item.id === 'h2' ? { ...item, port: 2202 } : item));
  assert.equal((await ivan.round()).reason, 'joinNeedsConfirmation', 'no base: every difference is asked about');
  await ivan.round('manual', { teamMerge: { groupPath: TEAM } });
  assert.equal(portOf(cloud.payload, 'h1'), 2001, 'no base: the team copy of h1 wins over the stale one');
  assert.equal(portOf(ivan.vault, 'h1'), 2001);
  assert.equal(portOf(cloud.payload, 'h2'), undefined, 'no base: the team copy wins for h2 too');
});

test('X1/P4d: deleting MY private copy of a team host brings the team version into the group; the team keeps it', async () => {
  const { owner, ivan, cloud } = await ivanRejoinsWithCopies();
  await ivan.round('manual', { teamCopies: { groupPath: TEAM, choice: 'keepPrivate' } });
  assert.deepEqual(ivan.agreement.privateIds.hosts, ['h1', 'h2']);
  ivan.vault.hosts = [...ivan.vault.hosts.filter((item) => item.id !== 'h1'), host('b1', TEAM)];
  ivan.vault.customGroups = ['FreedomOld', TEAM];
  for (let index = 0; index < 3; index += 1) await ivan.round();
  assert.deepEqual(cloudHosts(cloud), ['b1', 'h1', 'h2'], 'the team keeps h1');
  assert.equal(hostById(ivan.vault, 'h1')?.group, TEAM, 'the team version of h1 is in the group now');
  assert.equal(hostById(ivan.vault, 'h1')?.password, undefined);
  assert.deepEqual(ivan.agreement.privateIds.hosts, ['h2']);
  await owner.round();
  assert.deepEqual(ids(owner.vault.hosts), ['b1', 'h1', 'h2']);
});

test('X2/P4c: a team file re-created from a stale base keeps what this device deleted while not sharing, and brings it back here', async () => {
  const { ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM), host('h3', TEAM)] });
  ivan.optOut();
  ivan.vault.hosts = ivan.vault.hosts.filter((item) => item.id !== 'h2'); // tidy-up while not sharing
  ivan.config = { groupPath: TEAM, joinDisabled: false }; // shares Freedom again
  cloud.payload = null; // the team file is gone from the bucket
  for (let index = 0; index < 3; index += 1) await ivan.round();
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2', 'h3']);
  assert.deepEqual(ids(ivan.vault.hosts), ['h1', 'h2', 'h3'], 'the kept team host is held here now');
});

test('X2b/P4c: the same after a followed rename before the first round', async () => {
  const { ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM), host('h3', TEAM)] });
  ivan.optOut();
  ivan.vault.hosts = ivan.vault.hosts.filter((item) => item.id !== 'h2');
  ivan.config = { groupPath: TEAM, joinDisabled: false };
  // Rename Freedom -> FreedomVPN, followed (setTeamSyncGroupPath + follow record).
  ivan.vault.hosts = ivan.vault.hosts.map((item) => ({ ...item, group: 'FreedomVPN' }));
  ivan.vault.customGroups = ['FreedomVPN'];
  ivan.config = { groupPath: 'FreedomVPN', joinDisabled: false };
  ivan.agreement = { groupPath: 'FreedomVPN', agreed: false, privateIds: { hosts: [], snippets: [] }, renamedFrom: TEAM };
  for (let index = 0; index < 3; index += 1) await ivan.round();
  assert.equal((cloud.payload as { teamGroupPath?: string }).teamGroupPath, 'FreedomVPN');
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2', 'h3']);
  assert.deepEqual(ivan.vault.hosts.map((item) => [item.id, item.group]).sort(), [
    ['h1', 'FreedomVPN'], ['h2', 'FreedomVPN'], ['h3', 'FreedomVPN'],
  ]);
});

test('X2c/P4a+P2: a deletion made after switching to another group and back never reaches the team', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM), host('h3', TEAM)] });
  // Freedom -> Other -> Freedom voids the agreement (setTeamSyncGroupPath).
  ivan.config = { groupPath: 'Other', joinDisabled: false };
  ivan.agreement = VOID_TEAM_SYNC_AGREEMENT;
  ivan.vault.hosts = ivan.vault.hosts.filter((item) => item.id !== 'h2');
  ivan.config = { groupPath: TEAM, joinDisabled: false };
  owner.vault.hosts = [...owner.vault.hosts, host('a1', TEAM)];
  await owner.round();
  await settle([ivan, owner], cloud);
  assert.deepEqual(cloudHosts(cloud), ['a1', 'h1', 'h2', 'h3']);
  assert.deepEqual(ids(ivan.vault.hosts), ['a1', 'h1', 'h2', 'h3']);
});

test('R1/P4b: a rename followed while the upload is on the wire never drops private team hosts', async () => {
  const { ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM), host('h3', TEAM)] });
  ivan.optOut();
  ivan.vault.hosts = ivan.vault.hosts.map((item) => (item.id === 'h3' ? item : { ...item, group: 'Mine' }));
  ivan.vault.customGroups = [TEAM, 'Mine'];
  ivan.config = { groupPath: TEAM, joinDisabled: false };
  await ivan.round('manual', { teamCopies: { groupPath: TEAM, choice: 'keepPrivate' } });
  assert.deepEqual(ivan.agreement.privateIds.hosts.sort(), ['h1', 'h2']);
  ivan.vault.hosts = [...ivan.vault.hosts, host('b1', TEAM)];
  ivan.beforeUpload = () => {
    ivan.beforeUpload = null;
    // createTeamGroupFollow: config + record move to FreedomVPN, agreed:false, renamedFrom.
    ivan.vault.hosts = ivan.vault.hosts.map((item) => (item.group === TEAM ? { ...item, group: 'FreedomVPN' } : item));
    ivan.vault.customGroups = ['FreedomVPN', 'Mine'];
    ivan.config = { groupPath: 'FreedomVPN', joinDisabled: false };
    ivan.agreement = { ...ivan.agreement, groupPath: 'FreedomVPN', agreed: false, renamedFrom: TEAM };
  };
  assert.equal((await ivan.round()).status, 'pushed');
  assert.equal(ivan.agreement.groupPath, 'FreedomVPN', 'the follow record was not overwritten');
  assert.deepEqual(ivan.agreement.privateIds.hosts.sort(), ['h1', 'h2']);
  for (let index = 0; index < 3; index += 1) await ivan.round();
  assert.equal((cloud.payload as { teamGroupPath?: string }).teamGroupPath, 'FreedomVPN');
  assert.deepEqual(cloudHosts(cloud), ['b1', 'h1', 'h2', 'h3']);
  assert.equal(hostById(ivan.vault, 'h1')?.group, 'Mine');
});

test('L1/P5: a private team host carrying ciphertext does not make every idle round upload again', async () => {
  const { ivan, cloud } = await ivanRejoinsWithCopies();
  await ivan.round('manual', { teamCopies: { groupPath: TEAM, choice: 'keepPrivate' } });
  const poisoned = clone(cloud.payload!);
  poisoned.hosts = poisoned.hosts.map((item) => (item.id === 'h1' ? { ...item, password: ENC } : item));
  poisoned.syncedAt += 1;
  cloud.payload = poisoned;
  cloud.version += 1;
  ivan.failNextPush = 'network down';
  await assert.rejects(ivan.round('manual'), /network down/);
  const before = cloud.uploads;
  for (let index = 0; index < 4; index += 1) await ivan.round();
  assert.ok(cloud.uploads - before <= 1, `idle rounds uploaded ${cloud.uploads - before} times`);
  assert.equal(hostById(ivan.vault, 'h1')?.password, 'ivan-pw', 'the private copy is untouched');
});

test('N5: picking the team group with own hosts the team file does not know asks first; "Merge into team" merges', async () => {
  const cloud = newCloud();
  const owner = new Device('owner', cloud, vault({ hosts: [host('owner-1', TEAM)] }));
  await owner.round();
  const ivanOwn = vault({ hosts: [host('ivan-own', TEAM, { password: 'ivan-pw' })] });
  // Ivan has his own "Freedom" and picks it in the group picker.
  const ivan = new Device('ivan', cloud, clone(ivanOwn), { groupPath: TEAM });
  const uploads = cloud.uploads;
  assert.deepEqual(await ivan.round(), {
    status: 'skipped',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: TEAM, hosts: 1, snippets: 0 },
  });
  await assert.rejects(ivan.round('manual'), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'joinNeedsConfirmation' && error.joinConflict?.hosts === 1);
  assert.equal(cloud.uploads, uploads);
  assert.equal(ivan.applies, 0);
  assert.deepEqual(ivan.vault, ivanOwn);

  assert.deepEqual(await ivan.round('manual', { teamMerge: { groupPath: TEAM } }), { status: 'pulled', pushedAfterPull: true });
  assert.deepEqual(cloudHosts(cloud), ['ivan-own', 'owner-1']);
  assert.equal((await ivan.round()).status, 'unchanged', 'answered once');
});

test('N3: a same-named snippet package is named in the join prompt, and "Merge into team" shares it (no groupMissing)', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM)] });
  ivan.optOut();
  // While not sharing, Ivan removed the host group; a snippet package of his own is called "Freedom".
  ivan.vault = vault({ customGroups: [], snippets: [snippetIn('s-own', TEAM)], snippetPackages: [TEAM] });
  ivan.enableJoin();
  assert.deepEqual(await ivan.round(), {
    status: 'skipped',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: TEAM, hosts: 0, snippets: 1, packages: [TEAM] },
  });
  ivan.config = { groupPath: TEAM, joinDisabled: false }; // "Merge into team"
  const result = await ivan.round('manual', { teamMerge: { groupPath: TEAM } });
  assert.equal(result.status, 'pulled');
  assert.deepEqual(ids(ivan.vault.snippets), ['s-own']);
  assert.deepEqual(ids(ivan.vault.hosts), ['h1']);
  assert.deepEqual(ids(cloud.payload!.snippets), ['s-own']);
  await owner.round();
  assert.deepEqual(ids(owner.vault.snippets), ['s-own']);
});

test('N7: credentialsUnavailable names the unreadable team items (at most five, then a count)', async () => {
  const cloud = newCloud();
  const hosts = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => host(id, TEAM, { label: `Host ${id}`, password: ENC }));
  const device = new Device('ivan', cloud, vault({
    hosts: [...hosts, host('k-user', TEAM, { identityFileId: 'k1' })],
    keys: [key('k1', { label: 'Deploy key', privateKey: ENC })],
  }));
  assert.deepEqual(await device.round(), { status: 'skipped', reason: 'credentialsUnavailable' });
  await assert.rejects(device.round('manual'), (error: unknown) => {
    assert.ok(error instanceof TeamSyncSkippedError);
    assert.equal(error.reason, 'credentialsUnavailable');
    assert.deepEqual(error.credentials, [
      ...hosts.map((item) => ({ kind: 'host', label: item.label })),
      { kind: 'key', label: 'Deploy key' },
    ]);
    return true;
  });
  assert.equal(cloud.uploads, 0);
});

// ---------------------------------------------------------------------------
// fix4: V1 (applied deletion records), V2b/G1/G2 (switch), F1 (join), V3 (siblings)
// ---------------------------------------------------------------------------

const deletionIds = (payload: SyncPayload | null) =>
  (payload?.syncMeta?.deletions ?? []).map((record) => `${record.entityType}:${record.id}`).sort();

test('V1a/P1: a host moved out of the group and back is not deleted again by the old deletion record a teammate carries', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, group: 'Private' } : item));
  owner.vault.customGroups = [TEAM, 'Private'];
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');
  assert.deepEqual(ids(ivan.vault.hosts), ['h2']);
  // The owner puts h1 back (same id); Ivan shares an unrelated host first.
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, group: TEAM } : item));
  ivan.vault.hosts = [...ivan.vault.hosts, host('b1', TEAM)];
  assert.equal((await ivan.round()).status, 'pushed');
  assert.deepEqual(deletionIds(cloud.payload), ['hosts:h1'], 'Ivan\'s upload carries the old record');
  await owner.round();
  assert.equal(hostById(owner.vault, 'h1')?.group, TEAM, 'the pull did not delete h1 from the owner\'s vault');
  await settle([owner, ivan], cloud);
  assert.deepEqual(cloudHosts(cloud), ['b1', 'h1', 'h2']);
  assert.deepEqual(ids(ivan.vault.hosts), ['b1', 'h1', 'h2']);
  assert.deepEqual(deletionIds(cloud.payload), [], 'a record of an item present again is dropped');
});

test('V1b/P1: a subgroup with group settings re-created after its deletion survives the next pull (path-keyed records)', async () => {
  const dev = `${TEAM}/dev`;
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM)] });
  owner.vault.customGroups = [TEAM, dev];
  owner.vault.groupConfigs = [{ path: dev, username: 'alice' } as GroupConfig];
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');
  owner.vault.customGroups = [TEAM];
  owner.vault.groupConfigs = [];
  await owner.round('manual', { overrideShrink: true });
  assert.deepEqual(deletionIds(cloud.payload), [`customGroups:${dev}`, `groupConfigs:${dev}`]);
  assert.equal((await ivan.round()).status, 'pulled');
  assert.deepEqual(ivan.vault.customGroups, [TEAM]);
  // Ivan re-creates it with new settings; the owner shares an unrelated host first.
  ivan.vault.customGroups = [TEAM, dev];
  ivan.vault.groupConfigs = [{ path: dev, username: 'bob' } as GroupConfig];
  owner.vault.hosts = [...owner.vault.hosts, host('h2', TEAM)];
  assert.equal((await owner.round()).status, 'pushed');
  assert.deepEqual(deletionIds(cloud.payload), [`customGroups:${dev}`, `groupConfigs:${dev}`], 'carried');
  await ivan.round();
  assert.deepEqual(ivan.vault.customGroups.sort(), [TEAM, dev]);
  assert.equal(ivan.vault.groupConfigs?.find((item) => item.path === dev)?.username, 'bob');
  await settle([owner, ivan], cloud);
  assert.equal(owner.vault.groupConfigs?.find((item) => item.path === dev)?.username, 'bob');
  assert.deepEqual(deletionIds(cloud.payload), [], 're-created paths are dropped from the carried records');
});

test('V1c/P1: a snippet package re-created after its deletion survives the next pull', async () => {
  const pkg = `${TEAM}/deploy`;
  const { owner, ivan, cloud } = await syncedPair({
    hosts: [host('h1', TEAM)],
    snippets: [snippetIn('s1', pkg)],
    snippetPackages: [pkg],
  });
  owner.vault.snippets = [];
  owner.vault.snippetPackages = [];
  await owner.round('manual', { overrideShrink: true });
  assert.equal((await ivan.round()).status, 'pulled');
  assert.deepEqual(ivan.vault.snippetPackages, []);
  ivan.vault.snippetPackages = [pkg];
  ivan.vault.snippets = [snippetIn('s2', pkg)];
  owner.vault.hosts = [...owner.vault.hosts, host('h2', TEAM)];
  assert.equal((await owner.round()).status, 'pushed');
  assert.ok(deletionIds(cloud.payload).includes(`snippetPackages:${pkg}`), 'carried');
  await ivan.round();
  assert.deepEqual(ivan.vault.snippetPackages, [pkg]);
  await settle([owner, ivan], cloud);
  assert.deepEqual(owner.vault.snippetPackages, [pkg]);
  assert.deepEqual(ids(owner.vault.snippets), ['s2']);
});

test('V1d/P1: in the upload-time merge an old record carried by the newer file never deletes the host put back here', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, group: 'Private' } : item));
  owner.vault.customGroups = [TEAM, 'Private'];
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, group: TEAM } : item));
  ivan.vault.hosts = [...ivan.vault.hosts, host('b1', TEAM)];
  // Ivan's upload (carrying the old h1 record) lands between the owner's inspect and upload.
  const realSync = owner.manager.syncAllProviders.bind(owner.manager);
  owner.manager.syncAllProviders = async (payload, opts) => {
    owner.manager.syncAllProviders = realSync;
    assert.equal((await ivan.roundElsewhere()).status, 'pushed');
    return realSync(payload, opts);
  };
  await owner.round();
  assert.equal(hostById(owner.vault, 'h1')?.group, TEAM);
  assert.deepEqual(cloudHosts(cloud), ['b1', 'h1', 'h2'], 'the merged upload keeps h1');
});

test('V1e/P1: in the upload-time merge the records this upload carries never delete a host the newer file has again', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, group: 'Private' } : item));
  owner.vault.customGroups = [TEAM, 'Private'];
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, group: TEAM } : item));
  ivan.vault.hosts = [...ivan.vault.hosts, host('b1', TEAM)];
  // The owner's upload (h1 back) lands between Ivan's inspect and upload.
  const realSync = ivan.manager.syncAllProviders.bind(ivan.manager);
  ivan.manager.syncAllProviders = async (payload, opts) => {
    ivan.manager.syncAllProviders = realSync;
    assert.equal((await owner.roundElsewhere()).status, 'pushed');
    return realSync(payload, opts);
  };
  assert.equal((await ivan.round()).status, 'pushed');
  assert.deepEqual(cloudHosts(cloud), ['b1', 'h1', 'h2'], 'Ivan\'s merged upload keeps h1');
  assert.deepEqual(ids(ivan.vault.hosts), ['b1', 'h1', 'h2']);
});

/** The owner renamed Freedom -> FreedomVPN (followed) and uploaded; Ivan still shares Freedom. */
async function ownerRenamedTeamGroup(shared: Partial<TeamSyncLocalData>) {
  const pair = await syncedPair(shared);
  const { owner } = pair;
  const re = (path: string | undefined) =>
    (path === TEAM ? 'FreedomVPN' : path?.startsWith(`${TEAM}/`) ? `FreedomVPN${path.slice(TEAM.length)}` : path);
  owner.vault.hosts = owner.vault.hosts.map((item) => ({ ...item, group: re(item.group) }));
  owner.vault.customGroups = owner.vault.customGroups.map((path) => re(path) as string);
  owner.vault.snippets = owner.vault.snippets.map((item) => ({ ...item, package: re(item.package) }));
  owner.vault.snippetPackages = (owner.vault.snippetPackages ?? []).map((path) => re(path) as string);
  owner.vault.groupConfigs = (owner.vault.groupConfigs ?? []).map((item) => ({ ...item, path: re(item.path) as string }));
  owner.config = { groupPath: 'FreedomVPN', joinDisabled: false };
  owner.agreement = { ...owner.agreement, groupPath: 'FreedomVPN', agreed: false, renamedFrom: TEAM, mergeConfirmed: true };
  await owner.round();
  assert.equal((pair.cloud.payload as { teamGroupPath?: string }).teamGroupPath, 'FreedomVPN');
  return pair;
}

/** "Switch to group FreedomVPN" (switchTeamSyncGroupToTeamFile on an agreed record). */
const switchToFreedomVpn = (device: Device) => {
  assert.equal(device.agreement.agreed, true);
  device.agreement = { groupPath: 'FreedomVPN', agreed: false, privateIds: device.agreement.privateIds, renamedFrom: TEAM };
  device.config = { groupPath: 'FreedomVPN', joinDisabled: false };
};

test('RUN3-G/G1: an edit made in the old group while the mismatch was pending survives "Switch to group" and is uploaded', async () => {
  const { owner, ivan, cloud } = await ownerRenamedTeamGroup({ hosts: [host('t1', TEAM), host('t2', TEAM)] });
  ivan.vault.hosts = ivan.vault.hosts.map((item) => (item.id === 't1' ? { ...item, label: 'edited-by-ivan', port: 2222 } : item));
  await assert.rejects(ivan.round('manual'), { name: 'TeamSyncScopeMismatchError' });
  switchToFreedomVpn(ivan);
  assert.deepEqual(await ivan.round('manual'), { status: 'pulled', pushedAfterPull: true });
  const t1 = hostById(ivan.vault, 't1');
  assert.equal(t1?.group, 'FreedomVPN');
  assert.equal(t1?.label, 'edited-by-ivan', 'the unpushed edit is not reverted by the team version');
  assert.equal(t1?.port, 2222);
  assert.equal(hostById(cloud.payload!, 't1')?.port, 2222, 'and it is uploaded');
  assert.equal((await owner.round()).status, 'pulled');
  assert.equal(hostById(owner.vault, 't1')?.label, 'edited-by-ivan');
  assert.equal((await ivan.round()).status, 'unchanged');
});

test('G2: "Switch to group" moves everything of the previous team group (also items new here); what stays behind is named', async () => {
  const { ivan, cloud } = await ownerRenamedTeamGroup({
    hosts: [host('t1', TEAM), host('t2', `${TEAM}/EU`)],
    customGroups: [TEAM, `${TEAM}/EU`],
    snippets: [snippetIn('s1', TEAM)],
    snippetPackages: [TEAM],
    groupConfigs: [{ path: `${TEAM}/EU`, username: 'eu' } as GroupConfig],
  });
  // While the mismatch was pending Ivan added a host and an empty subgroup
  // in the old group; he also keeps settings of his own at FreedomVPN/EU.
  ivan.vault.hosts = [...ivan.vault.hosts, host('i-new', TEAM)];
  ivan.vault.customGroups = [...ivan.vault.customGroups, `${TEAM}/Lab`, 'FreedomVPN/EU'];
  ivan.vault.groupConfigs = [...(ivan.vault.groupConfigs ?? []), { path: 'FreedomVPN/EU', username: 'eu' } as GroupConfig];
  switchToFreedomVpn(ivan);
  const result = await ivan.round('manual');
  assert.equal(result.status, 'pulled');
  assert.deepEqual(result.leftInPreviousGroup, { groupPath: TEAM, hosts: 0, snippets: 0, groups: 1 });
  assert.deepEqual(ivan.vault.hosts.map((item) => [item.id, item.group]).sort(), [
    ['i-new', 'FreedomVPN'], ['t1', 'FreedomVPN'], ['t2', 'FreedomVPN/EU'],
  ]);
  assert.deepEqual(ivan.vault.snippets.map((item) => item.package), ['FreedomVPN']);
  assert.deepEqual(ivan.vault.snippetPackages, ['FreedomVPN']);
  assert.deepEqual([...ivan.vault.customGroups].sort(), ['FreedomVPN', 'FreedomVPN/EU', 'FreedomVPN/Lab']);
  assert.deepEqual(ivan.vault.groupConfigs?.map((item) => item.path).sort(), [`${TEAM}/EU`, 'FreedomVPN/EU'],
    'the old config whose path is taken stays behind (and is reported)');
  assert.deepEqual(cloudHosts(cloud), ['i-new', 't1', 't2']);
  assert.ok((cloud.payload!.customGroups ?? []).includes('FreedomVPN/Lab'));
});

test('V2b/N5: "Switch to group X" asks first when this device already has hosts of its own in a local group X', async () => {
  const { ivan, cloud } = await (async () => {
    const pair = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
    // Ivan's own group that happens to be called FreedomVPN.
    pair.ivan.vault.hosts = [...pair.ivan.vault.hosts, host('p1', 'FreedomVPN', { password: 'ivan-own' })];
    pair.ivan.vault.customGroups = [...pair.ivan.vault.customGroups, 'FreedomVPN'];
    return pair;
  })().then(async (pair) => {
    const { owner } = pair;
    owner.vault.hosts = owner.vault.hosts.map((item) => ({ ...item, group: 'FreedomVPN' }));
    owner.vault.customGroups = ['FreedomVPN'];
    owner.config = { groupPath: 'FreedomVPN', joinDisabled: false };
    owner.agreement = { ...owner.agreement, groupPath: 'FreedomVPN', agreed: false, renamedFrom: TEAM, mergeConfirmed: true };
    await owner.round();
    assert.equal((pair.cloud.payload as { teamGroupPath?: string }).teamGroupPath, 'FreedomVPN');
    return pair;
  });
  await assert.rejects(ivan.round('manual'), { name: 'TeamSyncScopeMismatchError' });
  switchToFreedomVpn(ivan);
  const uploads = cloud.uploads;
  const before = clone(ivan.vault);
  await assert.rejects(ivan.round('manual'), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'joinNeedsConfirmation'
    && error.joinConflict?.groupPath === 'FreedomVPN' && error.joinConflict.hosts === 1);
  assert.equal(cloud.uploads, uploads, 'nothing uploaded');
  assert.deepEqual(ivan.vault, before, 'nothing applied');
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2']);
  // "Merge into team": his own host is shared too, the team copies move in.
  assert.deepEqual(await ivan.round('manual', { teamMerge: { groupPath: 'FreedomVPN' } }), { status: 'pulled', pushedAfterPull: true });
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2', 'p1']);
  assert.deepEqual(ivan.vault.hosts.map((item) => item.group), ['FreedomVPN', 'FreedomVPN', 'FreedomVPN']);
});

test('F1: joining from the team file with a same-named group that holds only copies of the team items joins directly', async () => {
  const { owner, ivan, cloud } = await syncedPair({
    hosts: [host('h1', TEAM), host('h2', TEAM)],
    groupConfigs: [{ path: TEAM, username: 'team' } as GroupConfig],
  });
  ivan.optOut();
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2001 } : item));
  assert.equal((await owner.round()).status, 'pushed');
  ivan.enableJoin(); // "Join from team file": his Freedom still holds the team's hosts
  const uploads = cloud.uploads;
  assert.deepEqual(await ivan.round('manual'), { status: 'pulled', adoptedGroupPath: TEAM });
  assert.equal(cloud.uploads, uploads, 'a join never uploads');
  assert.equal(portOf(ivan.vault, 'h1'), 2001);

  // Settings of his own at a path the team file does not have still ask.
  ivan.optOut();
  ivan.vault.groupConfigs = [...(ivan.vault.groupConfigs ?? []), { path: `${TEAM}/Mine`, password: 'own-pw' } as GroupConfig];
  ivan.enableJoin();
  await assert.rejects(ivan.round('manual'), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'joinNeedsConfirmation'
    && error.joinConflict?.groupSettings === 1 && error.joinConflict.hosts === 0);
});

test('fix5 (S1, was V3): two uploads within a second: presence is kept on both sides, for content the later upload wins (documented)', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM), host('h3', TEAM)] });
  owner.vault.hosts = [...owner.vault.hosts.map((item) => (item.id === 'h2' ? { ...item, port: 2002 } : item)), host('a1', TEAM)];
  ivan.vault.hosts = [...ivan.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2001 } : item)), host('b1', TEAM)];
  // The owner's PUT lands first, Ivan's (checked before it) overwrites it.
  ivan.beforeUpload = async () => {
    ivan.beforeUpload = null;
    assert.equal((await owner.roundElsewhere()).status, 'pushed');
  };
  assert.equal((await ivan.round()).status, 'pushed');
  assert.equal(portOf(cloud.payload, 'h2'), undefined, 'the overwrite lost the owner\'s edit in the cloud');
  await settle([owner, ivan], cloud);
  // P1: neither device deletes the other's new host.
  assert.deepEqual(cloudHosts(cloud), ['a1', 'b1', 'h1', 'h2', 'h3']);
  assert.equal(portOf(cloud.payload, 'h1'), 2001);
  // The V3 "common parent" heuristic was removed (it reverted ordinary
  // upload-time merges, D1): the later upload wins for the host both changed.
  assert.equal(portOf(cloud.payload, 'h2'), undefined, 'the later upload wins (documented limitation)');
  for (const device of [owner, ivan]) {
    assert.equal(portOf(device.vault, 'h2'), undefined);
    assert.equal(portOf(device.vault, 'h1'), 2001);
  }
});

// ---------------------------------------------------------------------------
// fix5: simplified rules (verify4 D1-D5, e2e-run4 X1-X3)
// ---------------------------------------------------------------------------

test('fix5 D1/S1: an edit of a host added in the last upload survives a teammate upload that merged it (no PUT race)', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM), host('h3', TEAM)] });
  ivan.vault.hosts = [...ivan.vault.hosts, host('b1', TEAM)];
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2001 } : item));
  // Ivan's upload (b1) lands between the owner's inspect and upload: the
  // owner's manager merges it (an ordinary upload-time merge).
  const realSync = owner.manager.syncAllProviders.bind(owner.manager);
  owner.manager.syncAllProviders = async (payload, opts) => {
    owner.manager.syncAllProviders = realSync;
    assert.equal((await ivan.roundElsewhere()).status, 'pushed');
    return realSync(payload, opts);
  };
  assert.equal((await owner.round()).status, 'pushed');
  assert.deepEqual(cloudHosts(cloud), ['b1', 'h1', 'h2', 'h3']);
  // Ivan fixes the port of his new host.
  ivan.vault.hosts = ivan.vault.hosts.map((item) => (item.id === 'b1' ? { ...item, port: 2222 } : item));
  await settle([ivan, owner], cloud);
  assert.equal(portOf(ivan.vault, 'b1'), 2222, 'Ivan\'s edit is not reverted on his own device');
  assert.equal(portOf(cloud.payload, 'b1'), 2222, 'and it reaches the team');
  assert.equal(portOf(owner.vault, 'b1'), 2222);
  assert.equal(portOf(cloud.payload, 'h1'), 2001, 'the owner\'s edit is kept too');
});

test('fix5 D2/S2: a deletion in the upload that won a PUT race (stamped before the other upload) is not undone', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM), host('h3', TEAM)] });
  owner.vault.hosts = [...owner.vault.hosts, host('a1', TEAM)];
  ivan.vault.hosts = ivan.vault.hosts.filter((item) => item.id !== 'h3');
  // Ivan's upload is stamped (deletion record of h3) when the owner's whole
  // round lands a few milliseconds later; then Ivan's PUT overwrites it.
  ivan.beforeUpload = async () => {
    ivan.beforeUpload = null;
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await owner.roundElsewhere()).status, 'pushed');
  };
  assert.equal((await ivan.round()).status, 'pushed');
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2'], 'Ivan\'s PUT won');
  await settle([owner, ivan], cloud);
  assert.ok(!cloudHosts(cloud).includes('h3'), `h3 came back in the team file: ${cloudHosts(cloud)}`);
  assert.ok(!ids(ivan.vault.hosts).includes('h3'), 'h3 came back on Ivan\'s device');
  assert.ok(!ids(owner.vault.hosts).includes('h3'), 'the deletion reached the owner');
  assert.ok(cloudHosts(cloud).includes('a1'), 'the owner\'s new host is kept (P1)');
});

const cfgAt = (payload: { groupConfigs?: GroupConfig[] } | null | undefined, path: string) =>
  (payload?.groupConfigs ?? []).find((item) => item.path === path);

/** The round's answer: a result, or the error a manual round threw. */
async function outcome(run: Promise<unknown>): Promise<unknown> {
  try {
    return await run;
  } catch (error) {
    return error;
  }
}

const isQuestion = (value: unknown, reason: string = 'joinNeedsConfirmation') =>
  value instanceof TeamSyncSkippedError && value.reason === reason;

test('fix5 X1/S3: "Switch to group X" never uploads the own group-level credentials of a local group X (team file has an order-only config at X)', async () => {
  const { ivan, cloud } = await ownerRenamedTeamGroup({
    hosts: [host('t1', TEAM), host('t2', TEAM)],
    groupConfigs: [{ path: TEAM, order: 1000 } as GroupConfig],
  });
  // fix6 (R7, adapted: this asserted that the path-only config is uploaded):
  // a config without settings is no team data at all.
  assert.equal(cfgAt(cloud.payload, 'FreedomVPN'), undefined, 'S3a/R7: neither the tree order nor a bare path is shared');
  ivan.vault.customGroups = [...ivan.vault.customGroups, 'FreedomVPN'];
  ivan.vault.groupConfigs = [...(ivan.vault.groupConfigs ?? []),
    { path: 'FreedomVPN', username: 'ivan-own', password: 'ivan-own-pw', order: 7 } as GroupConfig];
  await assert.rejects(ivan.round('manual'), { name: 'TeamSyncScopeMismatchError' });
  switchToFreedomVpn(ivan);
  const uploads = cloud.uploads;
  const result = await outcome(ivan.round('manual'));
  assert.ok(isQuestion(result), `asked first (got ${JSON.stringify(result)})`);
  assert.equal((result as TeamSyncSkippedError).joinConflict?.groupSettings, 1);
  assert.equal(cloud.uploads, uploads, 'nothing uploaded');
  assert.equal(cfgAt(cloud.payload, 'FreedomVPN')?.password, undefined);
  assert.equal(cfgAt(ivan.vault, 'FreedomVPN')?.password, 'ivan-own-pw', 'and nothing replaced locally');
});

test('fix5 X1b/S3: "Switch to group X" never uploads a personal SSH key referenced by the own root config of a local group X', async () => {
  const { ivan, cloud } = await ownerRenamedTeamGroup({
    hosts: [host('t1', TEAM), host('t2', TEAM)],
    groupConfigs: [{ path: TEAM, order: 1000 } as GroupConfig],
  });
  ivan.vault.keys = [...ivan.vault.keys, { id: 'k-ivan-personal', label: 'ivan-personal-key', type: 'ED25519', privateKey: 'PRIVATE-KEY-OF-IVAN', source: 'imported', category: 'key', created: 1 } as SSHKey];
  ivan.vault.customGroups = [...ivan.vault.customGroups, 'FreedomVPN'];
  ivan.vault.groupConfigs = [...(ivan.vault.groupConfigs ?? []),
    { path: 'FreedomVPN', username: 'ivan', authMethod: 'key', identityFileId: 'k-ivan-personal' } as GroupConfig];
  await assert.rejects(ivan.round('manual'), { name: 'TeamSyncScopeMismatchError' });
  switchToFreedomVpn(ivan);
  assert.ok(isQuestion(await outcome(ivan.round('manual'))));
  assert.deepEqual((cloud.payload?.keys ?? []).filter((item) => item.id === 'k-ivan-personal'), []);
  // A2b (rewritten for the new rule, 3.19 P5-K): once the project is by its
  // list, a reference never pulls an item in — the personal key stays out
  // even after "Merge into team" (before the list it went out with the
  // config it backs; that is only the 1.0.0 rule now, T-K3).
  listByProject(ivan);
  const merged = await outcome(ivan.round('manual', { teamMerge: { groupPath: 'FreedomVPN' } }));
  // A2d (changed, 3.6 п. 6): the config's reference to the personal key is a
  // foreign reference now — the round stops with the question «Добавить в
  // проект / Снять ссылку» instead of uploading the config without its key.
  assert.ok(!(merged instanceof Error) || isQuestion(merged) || isQuestion(merged, 'foreignCredentials'),
    `no error (got ${String((merged as Error)?.message ?? JSON.stringify(merged))})`);
  assert.ok(isQuestion(merged, 'foreignCredentials'), 'A2d: the foreign reference is asked about');
  assert.deepEqual((merged as TeamSyncSkippedError).foreignReferences?.map((item) => item.targetId), ['k-ivan-personal']);
  assert.deepEqual((cloud.payload?.keys ?? []).filter((item) => item.id === 'k-ivan-personal'), []);
  assert.equal(JSON.stringify(cloud.payload).includes('PRIVATE-KEY-OF-IVAN'), false, 'its secret never left');
});

test('fix5 X2/S3: joining never silently drops own group-level credentials at the team root path (it asks)', async () => {
  const cloud = newCloud();
  const owner = new Device('owner', cloud, vault({
    hosts: [host('t1', TEAM), host('t2', TEAM)],
    groupConfigs: [{ path: TEAM, order: 1000 } as GroupConfig],
  }));
  assert.equal((await owner.round()).status, 'pushed');
  const gs = new Device('gs', cloud, vault({
    hosts: [host('t1', TEAM), host('t2', TEAM)],
    groupConfigs: [{ path: TEAM, username: 'gs-user', password: 'gs-pw' } as GroupConfig],
  }), { groupPath: null });
  const result = await outcome(gs.round('manual'));
  assert.ok(isQuestion(result), `asked (got ${JSON.stringify(result)})`);
  assert.equal(cfgAt(gs.vault, TEAM)?.password, 'gs-pw');
  assert.equal(gs.config.groupPath, null, 'not joined before the answer');
});

test('fix5 X3/S5: a credential set on a team host while "Not selected" is not uploaded after "Join from team file" without the question', async () => {
  const { ivan, cloud } = await syncedPair({ hosts: [host('t1', TEAM), host('t2', TEAM)] });
  ivan.optOut();
  ivan.vault.hosts = ivan.vault.hosts.map((item) => (item.id === 't2' ? { ...item, password: 'ivan-private-pw' } : item));
  ivan.enableJoin();
  const first = await outcome(ivan.round('manual'));
  assert.ok(isQuestion(first), `asked (got ${JSON.stringify(first)})`);
  assert.equal((first as TeamSyncSkippedError).joinConflict?.changed, 1);
  const second = await ivan.round();
  assert.equal(second.reason, 'joinNeedsConfirmation', 'the background runner skips until answered');
  assert.equal(hostById(cloud.payload as never, 't2')?.password, undefined);
  // An unchanged copy (only a device field differs) still joins silently (F1).
  const pair = await syncedPair({ hosts: [host('u1', TEAM)] });
  pair.ivan.optOut();
  pair.ivan.vault.hosts = pair.ivan.vault.hosts.map((item) => ({ ...item, lastConnectedAt: 123 }));
  pair.ivan.enableJoin();
  assert.deepEqual(await pair.ivan.round('manual'), { status: 'pulled', adoptedGroupPath: TEAM });
});

test('fix5 X3b/S5: the same after picking the group again (N5): a copy changed while not sharing is asked about', async () => {
  const { ivan, cloud } = await syncedPair({ hosts: [host('t1', TEAM), host('t2', TEAM)] });
  ivan.optOut();
  ivan.vault.hosts = ivan.vault.hosts.map((item) => (item.id === 't2' ? { ...item, password: 'ivan-private-pw' } : item));
  ivan.config = { groupPath: TEAM, joinDisabled: false }; // picks Freedom again
  const uploads = cloud.uploads;
  assert.ok(isQuestion(await outcome(ivan.round('manual'))));
  assert.equal(cloud.uploads, uploads);
  // "Merge into team": the change is shared (three-way against the stored base).
  assert.deepEqual(await ivan.round('manual', { teamMerge: { groupPath: TEAM } }), { status: 'pulled', pushedAfterPull: true });
  assert.equal(hostById(cloud.payload as never, 't2')?.password, 'ivan-private-pw');
});

test('fix5 D3/S3: "Switch to group X" asks before it shares own group settings at X, and the team\'s settings stay', async () => {
  const { owner, ivan, cloud } = await ownerRenamedTeamGroup({
    hosts: [host('h1', TEAM), host('h2', TEAM)],
    groupConfigs: [{ path: TEAM, username: 'team' } as GroupConfig],
  });
  ivan.vault.groupConfigs = [...(ivan.vault.groupConfigs ?? []), { path: 'FreedomVPN', username: 'bob-personal' } as GroupConfig];
  await assert.rejects(ivan.round('manual'), { name: 'TeamSyncScopeMismatchError' });
  switchToFreedomVpn(ivan);
  assert.ok(isQuestion(await outcome(ivan.round('manual'))));
  await owner.round();
  assert.equal(cfgAt(cloud.payload, 'FreedomVPN')?.username, 'team');
  assert.equal(cfgAt(owner.vault, 'FreedomVPN')?.username, 'team');
});

test('fix5 S4: a picked group that is missing here and was never agreed takes the team file (no groupMissing)', async () => {
  const { ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  ivan.optOut();
  ivan.vault.hosts = []; // the whole group deleted while not sharing
  ivan.vault.customGroups = [];
  ivan.config = { groupPath: TEAM, joinDisabled: false };
  const uploads = cloud.uploads;
  assert.deepEqual(await ivan.round('manual'), { status: 'pulled' });
  assert.deepEqual(ids(ivan.vault.hosts), ['h1', 'h2']);
  assert.equal(cloud.uploads, uploads, 'nothing uploaded');
  // An agreed group gone missing still skips (nothing sent, nothing applied).
  ivan.vault.hosts = ivan.vault.hosts.map((item) => ({ ...item, group: 'Elsewhere' }));
  ivan.vault.customGroups = ['Elsewhere'];
  assert.deepEqual(await ivan.round(), { status: 'skipped', reason: 'groupMissing' });
});

test('fix5 D4/S4: after "Not selected", a deletion made then never reaches the team when the user renames the re-selected group and picks it again', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM), host('h3', TEAM)] });
  ivan.optOut();
  ivan.vault.hosts = ivan.vault.hosts.filter((item) => item.id !== 'h2'); // tidy-up while not sharing
  ivan.config = { groupPath: TEAM, joinDisabled: false }; // picks Freedom again...
  // ...and renames it before the first round (not followed: nothing agreed).
  ivan.vault.hosts = ivan.vault.hosts.map((item) => ({ ...item, group: 'FreedomVPN' }));
  ivan.vault.customGroups = ['FreedomVPN'];
  const uploads = cloud.uploads;
  assert.ok(isQuestion(await outcome(ivan.round('manual')), 'copiesNeedConfirmation'),
    'the team file would come into Freedom; the renamed copies are asked about');
  // "If you renamed the group, choose it again": the team file is another group's.
  ivan.config = { groupPath: 'FreedomVPN', joinDisabled: false };
  ivan.agreement = VOID_TEAM_SYNC_AGREEMENT;
  assert.ok(isQuestion(await outcome(ivan.round('manual'))), 'N5: nothing of FreedomVPN is shared without the question');
  assert.equal(cloud.uploads, uploads, 'nothing uploaded');
  const ownerRound = await outcome(owner.round('manual'));
  if ((ownerRound as { name?: string })?.name === 'TeamSyncScopeMismatchError') {
    switchToFreedomVpn(owner);
    await owner.round('manual');
  }
  assert.ok(ids(owner.vault.hosts).includes('h2'), 'the owner keeps h2');
  assert.ok(cloudHosts(cloud).includes('h2'));
});

test('fix5 D4b/S4: following "rename your group first" and then "choose it again" never uploads the renamed private group', async () => {
  const { ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  ivan.optOut();
  ivan.vault.hosts = [...ivan.vault.hosts, host('p1', TEAM)]; // his own host, added while not sharing
  ivan.config = { groupPath: TEAM, joinDisabled: false };
  assert.ok(isQuestion(await outcome(ivan.round('manual'))), 'N5: "rename your group first"');
  ivan.vault.hosts = ivan.vault.hosts.map((item) => ({ ...item, group: 'Freedom_mine' }));
  ivan.vault.customGroups = ['Freedom_mine'];
  await outcome(ivan.round('manual'));
  ivan.config = { groupPath: 'Freedom_mine', joinDisabled: false }; // "choose it again"
  ivan.agreement = VOID_TEAM_SYNC_AGREEMENT;
  const result = await outcome(ivan.round('manual'));
  assert.ok(isQuestion(result), `asked (got ${JSON.stringify(result)})`);
  assert.ok(!cloudHosts(cloud).includes('p1'), `p1 reached the team: ${cloudHosts(cloud)}`);
  assert.equal((cloud.payload as { teamGroupPath?: string }).teamGroupPath, TEAM);
});

test('fix5 S6: a push that merged a teammate\'s upload (landed between check and upload) reports it', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM)] });
  owner.vault.hosts = [...owner.vault.hosts, host('a1', TEAM)];
  ivan.vault.hosts = [...ivan.vault.hosts, host('b1', TEAM)];
  const realSync = owner.manager.syncAllProviders.bind(owner.manager);
  owner.manager.syncAllProviders = async (payload, opts) => {
    owner.manager.syncAllProviders = realSync;
    assert.equal((await ivan.roundElsewhere()).status, 'pushed');
    return realSync(payload, opts);
  };
  assert.deepEqual(await owner.round(), { status: 'pushed', mergedTeamChanges: true });
  assert.deepEqual(ids(owner.vault.hosts), ['a1', 'b1', 'h1']);
  assert.deepEqual(cloudHosts(cloud), ['a1', 'b1', 'h1']);
  owner.vault.hosts = [...owner.vault.hosts, host('a2', TEAM)];
  assert.deepEqual(await owner.round(), { status: 'pushed' }, 'a plain push says only "sent"');
});

// ---------------------------------------------------------------------------
// fix6: one own-item rule (R1), "Take the team version" (R2), move-outs stay
// private (R3), restore (R4), switch onto an empty group (R5), texts (R6)
// ---------------------------------------------------------------------------

const fix6Shared = (): Partial<TeamSyncLocalData> => ({
  hosts: [host('h1', TEAM, { identityId: 'id1', identityFileId: 'k1', proxyProfileId: 'px1', loginScriptId: 's1' }), host('h2', TEAM)],
  identities: [{ id: 'id1', label: 'id1', username: 'deploy', authMethod: 'password', password: 'team-pw', created: 1 } as Identity],
  keys: [key('k1')],
  proxyProfiles: [{
    id: 'px1', label: 'px1', createdAt: 1,
    config: { type: 'socks5', host: 'proxy.example', port: 1080, username: 'team', password: 'team-proxy-pw' },
  } as ProxyProfile],
  snippets: [{ id: 's1', label: 'login', command: 'echo team' } as Snippet],
});

test('fix6 R1 (V5-F2, RUN5-X3K): an identity password, key, proxy credentials or script token set while "Not selected" is asked about on picking the group again and after "Join from team file"; nothing is uploaded', async () => {
  const changes: Array<[string, (data: TeamSyncLocalData) => TeamSyncLocalData, Record<string, number>]> = [
    ['identity', (data) => ({ ...data, identities: (data.identities ?? []).map((item) => ({ ...item, password: 'bob-personal-pw' })) }), { identities: 1 }],
    ['key', (data) => ({ ...data, keys: data.keys.map((item) => ({ ...item, passphrase: 'bob-passphrase' })) }), { keys: 1 }],
    ['proxy', (data) => ({ ...data, proxyProfiles: (data.proxyProfiles ?? []).map((item) => ({ ...item, config: { ...item.config, username: 'bob', password: 'bob-proxy-pw' } })) }), { proxyProfiles: 1 }],
    ['script', (data) => ({ ...data, snippets: data.snippets.map((item) => (item.id === 's1' ? { ...item, command: 'echo bob-secret-token' } : item)) }), { scripts: 1 }],
  ];
  for (const [name, change, counts] of changes) {
    for (const path of ['pick', 'join'] as const) {
      const { ivan, cloud } = await syncedPair(fix6Shared());
      ivan.optOut();
      ivan.vault = change(ivan.vault);
      if (path === 'pick') ivan.config = { groupPath: TEAM, joinDisabled: false };
      else ivan.enableJoin();
      const uploads = cloud.uploads;
      const first = await outcome(ivan.round('manual'));
      assert.ok(isQuestion(first), `${name}/${path}: asked first (got ${JSON.stringify(first)})`);
      assert.deepEqual((first as TeamSyncSkippedError).joinConflict?.changedItems, counts, `${name}/${path}`);
      assert.equal((await ivan.round()).reason, 'joinNeedsConfirmation', `${name}/${path}: the runner skips until answered`);
      assert.equal(cloud.uploads, uploads, `${name}/${path}: nothing uploaded`);
      assert.doesNotMatch(JSON.stringify(cloud.payload), /bob-/);
    }
  }
  // The same copy with an empty password field (or another order) is not a change.
  const { ivan } = await syncedPair(fix6Shared());
  ivan.optOut();
  ivan.vault = { ...ivan.vault, keys: ivan.vault.keys.map((item) => ({ ...item, passphrase: '', order: 9 })) };
  ivan.enableJoin();
  assert.deepEqual(await ivan.round('manual'), { status: 'pulled', adoptedGroupPath: TEAM });
});

test('fix6 R1 (V5-F4): group settings cleared while "Not selected" are asked about on picking the group again; the team keeps them', async () => {
  const { owner, ivan, cloud } = await syncedPair({
    hosts: [host('h1', TEAM)],
    customGroups: [TEAM, `${TEAM}/Sub`],
    groupConfigs: [{ path: `${TEAM}/Sub`, username: 'subuser', order: 2000 } as GroupConfig],
  });
  ivan.optOut();
  ivan.vault.groupConfigs = [{ path: `${TEAM}/Sub`, order: 2000 } as GroupConfig]; // settings cleared, the group stays
  ivan.config = { groupPath: TEAM, joinDisabled: false };
  const first = await outcome(ivan.round('manual'));
  assert.ok(isQuestion(first), `asked (got ${JSON.stringify(first)})`);
  assert.deepEqual((first as TeamSyncSkippedError).joinConflict, {
    groupPath: TEAM, hosts: 0, snippets: 0, changed: 1, changedItems: { groupSettings: 1 },
  });
  await ivan.round();
  await owner.round();
  assert.equal(cfgAt(cloud.payload, `${TEAM}/Sub`)?.username, 'subuser');
  assert.equal(cfgAt(owner.vault, `${TEAM}/Sub`)?.username, 'subuser');
});

test('fix6 R2 (RUN5-X3-UX): "Take the team version" replaces the changed copies (through the protective apply), then joins; the change never reaches the team', async () => {
  for (const path of ['pick', 'join'] as const) {
    const { owner, ivan, cloud } = await syncedPair(fix6Shared());
    ivan.optOut();
    ivan.vault.hosts = ivan.vault.hosts.map((item) => (item.id === 'h2' ? { ...item, password: 'ivan-pw', lastConnectedAt: 7, order: 5 } : item));
    ivan.vault.identities = (ivan.vault.identities ?? []).map((item) => ({ ...item, password: 'bob-personal-pw' }));
    owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2001 } : item));
    assert.equal((await owner.round()).status, 'pushed');
    if (path === 'pick') ivan.config = { groupPath: TEAM, joinDisabled: false };
    else ivan.enableJoin();
    assert.ok(isQuestion(await outcome(ivan.round('manual'))), `${path}: asked first`);
    const applies = ivan.applies;
    const result = await ivan.round('manual', { teamTake: { groupPath: TEAM } });
    assert.equal(result.status, 'pulled', `${path}: ${JSON.stringify(result)}`);
    if (path === 'join') assert.equal(result.adoptedGroupPath, TEAM);
    assert.ok(ivan.applies > applies, 'applied through applyResult (the protective backup is taken there)');
    const h2 = hostById(ivan.vault, 'h2');
    assert.equal(h2?.password, undefined, 'the team version replaced the copy');
    assert.equal(h2?.lastConnectedAt, 7, 'device fields stay');
    assert.equal(h2?.order, 5, 'and the local order');
    assert.equal(ivan.vault.identities?.[0].password, 'team-pw');
    assert.equal(portOf(ivan.vault, 'h1'), 2001, "the teammate's edit arrives");
    assert.doesNotMatch(JSON.stringify(cloud.payload), /ivan-pw|bob-personal-pw/);
    assert.equal(ivan.agreement.agreed, true, `${path}: joined`);
    assert.equal((await ivan.round()).status, 'unchanged');
  }
});

test('fix6 R3 (V5-F1): a host dragged out of the group (own password set) stays outside and unchanged when the teammate edited it before pulling the move-out; the team keeps the teammate\'s version', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: ['h1', 'h2', 'h3', 'h4'].map((id) => host(id, TEAM)) });
  ivan.vault.hosts = ivan.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, group: 'Personal', password: 'bob-personal-pw' } : item));
  ivan.vault.customGroups = [...ivan.vault.customGroups, 'Personal'];
  assert.equal((await ivan.round()).status, 'pushed', 'the move-out reaches the team');
  assert.deepEqual(cloudHosts(cloud), ['h2', 'h3', 'h4']);
  assert.deepEqual(ivan.agreement.privateIds.hosts, ['h1'], 'remembered in the same write');
  // The owner edits h1 before his next round (not a same-second race).
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2001 } : item));
  await owner.round();
  assert.ok(cloudHosts(cloud).includes('h1'), 'modify beats delete: the teammate keeps the host');
  await ivan.round();
  await ivan.round();
  const h1 = hostById(ivan.vault, 'h1');
  assert.deepEqual([h1?.group, h1?.password, h1?.port], ['Personal', 'bob-personal-pw', undefined], 'Ivan\'s copy stays outside, unchanged');
  assert.equal(portOf(cloud.payload, 'h1'), 2001, "the team keeps the teammate's version");
  assert.equal(hostById(cloud.payload!, 'h1')?.password, undefined, "Ivan's password never reaches the team");
  assert.equal((await owner.round()).status, 'unchanged');
  assert.equal(portOf(owner.vault, 'h1'), 2001);

  // The same id added again later (restored from a backup): still private here.
  const pair = await syncedPair({ hosts: ['h1', 'h2', 'h3', 'h4'].map((id) => host(id, TEAM)) });
  pair.ivan.vault.hosts = pair.ivan.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, group: 'Personal', password: 'bob-personal-pw' } : item));
  await pair.ivan.round();
  assert.equal((await pair.owner.round()).status, 'pulled');
  assert.ok(!ids(pair.owner.vault.hosts).includes('h1'), 'the move-out reached the owner');
  pair.owner.vault.hosts = [...pair.owner.vault.hosts, host('h1', TEAM)];
  assert.equal((await pair.owner.round()).status, 'pushed');
  await pair.ivan.round();
  const again = hostById(pair.ivan.vault, 'h1');
  assert.deepEqual([again?.group, again?.password], ['Personal', 'bob-personal-pw']);
  // Dragged back into the group: shared again (with its own content).
  pair.ivan.vault.hosts = pair.ivan.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, group: TEAM } : item));
  await pair.ivan.round();
  assert.deepEqual(pair.ivan.agreement.privateIds.hosts, []);
  assert.equal(hostById(pair.cloud.payload!, 'h1')?.password, 'bob-personal-pw');
});

test('fix6 R4 (RUN5-RST): restoring a vault backup voids the agreement first: the next round is a union — nothing is deleted from the team, restored-away team items come back, older copies are asked about', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  const backup = clone(ivan.vault); // e.g. "Before team sync"
  owner.vault.hosts = [...owner.vault.hosts, host('h3', TEAM)];
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');
  // The restore (application/state/teamSyncRestore.ts): void, then apply.
  ivan.agreement = teamSyncAgreementAfterRestore(ivan.agreement);
  ivan.vault = clone(backup);
  const uploads = cloud.uploads;
  assert.deepEqual(await ivan.round(), { status: 'pulled' });
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2', 'h3'], 'nothing deleted from the team');
  assert.deepEqual(ids(ivan.vault.hosts), ['h1', 'h2', 'h3'], 'the restored-away team host came back');
  assert.equal(cloud.uploads, uploads);
  assert.equal(ivan.agreement.agreed, true);

  // An older copy of a team host in the backup: asked about (merge / take the team version).
  const older = clone(ivan.vault);
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2001 } : item));
  await owner.round();
  await ivan.round();
  ivan.agreement = teamSyncAgreementAfterRestore(ivan.agreement);
  ivan.vault = clone(older);
  assert.equal((await ivan.round()).reason, 'joinNeedsConfirmation');
  assert.equal(portOf(cloud.payload, 'h1'), 2001, 'the old copy did not revert the team');
  await ivan.round('manual', { teamTake: { groupPath: TEAM } });
  assert.equal(portOf(ivan.vault, 'h1'), 2001);
});

test('fix6 R5 (V5-F3): "Switch to group X" with an empty local group X (a config with only its tree order) brings the team settings in without a question; the team keeps them', async () => {
  const { owner, ivan, cloud } = await ownerRenamedTeamGroup({
    hosts: [host('h1', TEAM), host('h2', TEAM)],
    groupConfigs: [{ path: TEAM, username: 'teamuser' } as GroupConfig],
  });
  // Ivan's own empty group FreedomVPN: the vault gives it a config with only its order.
  ivan.vault.customGroups = [...ivan.vault.customGroups, 'FreedomVPN'];
  ivan.vault.groupConfigs = [...(ivan.vault.groupConfigs ?? []), { path: 'FreedomVPN', order: 3 } as GroupConfig];
  await assert.rejects(ivan.round('manual'), { name: 'TeamSyncScopeMismatchError' });
  switchToFreedomVpn(ivan);
  const result = await outcome(ivan.round('manual'));
  assert.ok(!isQuestion(result), `no question (got ${JSON.stringify(result)})`);
  assert.deepEqual(cfgAt(ivan.vault, 'FreedomVPN'), { path: 'FreedomVPN', username: 'teamuser', order: 3 });
  assert.equal(cfgAt(ivan.vault, TEAM), undefined, 'nothing stays behind');
  await owner.round();
  assert.equal(cfgAt(cloud.payload, 'FreedomVPN')?.username, 'teamuser');
  assert.equal(cfgAt(owner.vault, 'FreedomVPN')?.username, 'teamuser');

  // With a host of his own in X (V5-A2b): asked; "Merge into team" shares it and keeps the team's settings.
  const pair = await ownerRenamedTeamGroup({
    hosts: [host('h1', TEAM), host('h2', TEAM)],
    groupConfigs: [{ path: TEAM, username: 'teamuser' } as GroupConfig],
  });
  pair.ivan.vault.hosts = [...pair.ivan.vault.hosts, host('p1', 'FreedomVPN')];
  pair.ivan.vault.groupConfigs = [...(pair.ivan.vault.groupConfigs ?? []), { path: 'FreedomVPN', order: 3 } as GroupConfig];
  await assert.rejects(pair.ivan.round('manual'), { name: 'TeamSyncScopeMismatchError' });
  switchToFreedomVpn(pair.ivan);
  const asked = await outcome(pair.ivan.round('manual'));
  assert.ok(isQuestion(asked));
  assert.deepEqual((asked as TeamSyncSkippedError).joinConflict, { groupPath: 'FreedomVPN', hosts: 1, snippets: 0 });
  await pair.ivan.round('manual', { teamMerge: { groupPath: 'FreedomVPN' } });
  await pair.owner.round();
  assert.ok(cloudHosts(pair.cloud).includes('p1'));
  assert.equal(cfgAt(pair.owner.vault, 'FreedomVPN')?.username, 'teamuser');
});

test('fix6 R6 (V5-F5): picking another group while the team file is for "Freedom" names the file\'s group in the question', async () => {
  const { owner, cloud } = await syncedPair({ hosts: [host('h1', TEAM)] });
  owner.vault.hosts = [...owner.vault.hosts, host('w1', 'Work')];
  owner.vault.customGroups = [...owner.vault.customGroups, 'Work'];
  owner.config = { groupPath: 'Work', joinDisabled: false };
  owner.agreement = VOID_TEAM_SYNC_AGREEMENT; // setTeamSyncGroupPath('Work')
  const result = await outcome(owner.round('manual'));
  assert.ok(isQuestion(result), `asked (got ${JSON.stringify(result)})`);
  assert.deepEqual((result as TeamSyncSkippedError).joinConflict, { groupPath: 'Work', hosts: 1, snippets: 0, teamFileGroupPath: TEAM });
  assert.equal((cloud.payload as { teamGroupPath?: string }).teamGroupPath, TEAM);
});

const team7 = () => ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((id) => host(id, TEAM));

// ---------------------------------------------------------------------------
// fix7: an empty same-named group joins (V6-L1), empty collections (R1-FP),
// a round that straddles a restore (R4H), another group's team file is a
// question, never a dead end (R6-DEADEND)
// ---------------------------------------------------------------------------

test('fix7 V6-L1: a fresh teammate whose vault has an EMPTY group with the team group\'s name (a config with only its order) joins without a question; settings cleared while not sharing still ask (V5-A3)', async () => {
  const cloud = newCloud();
  const owner = new Device('owner', cloud, vault({
    hosts: [host('h1', TEAM), host('h2', TEAM)],
    groupConfigs: [{ path: TEAM, username: 'teamuser' } as GroupConfig],
  }));
  assert.equal((await owner.round()).status, 'pushed');
  const ivan = new Device('ivan', cloud, vault({
    customGroups: [TEAM],
    groupConfigs: [{ path: TEAM, order: 1000 } as GroupConfig],
  }), { groupPath: null });
  assert.deepEqual(await outcome(ivan.round('manual')), { status: 'pulled', adoptedGroupPath: TEAM });
  assert.deepEqual(cfgAt(ivan.vault, TEAM), { path: TEAM, username: 'teamuser', order: 1000 });
  assert.deepEqual(ids(ivan.vault.hosts), ['h1', 'h2']);

  // V5-A3: what this device last had (the base) has the settings, they were cleared here: asked.
  ivan.optOut();
  ivan.vault.groupConfigs = [{ path: TEAM, order: 1000 } as GroupConfig];
  ivan.config = { groupPath: TEAM, joinDisabled: false };
  const asked = await outcome(ivan.round('manual'));
  assert.ok(isQuestion(asked), `asked (got ${JSON.stringify(asked)})`);
  assert.deepEqual((asked as TeamSyncSkippedError).joinConflict?.changedItems, { groupSettings: 1 });
  assert.equal(cfgAt(cloud.payload, TEAM)?.username, 'teamuser');
});

test('fix7 R1-FP: a team snippet saved unchanged in the snippet editor (tags: [], targets: []) is no own change: picking the group again joins without a question', async () => {
  const snippetItem = { id: 's1', label: 's1', command: 'uptime', package: TEAM } as Snippet;
  const { ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM)], snippets: [snippetItem], snippetPackages: [TEAM] });
  ivan.optOut();
  ivan.vault.snippets = ivan.vault.snippets.map((item) => ({ ...item, tags: [], targets: [] }) as Snippet);
  ivan.vault.hosts = ivan.vault.hosts.map((item) => ({ ...item, environmentVariables: [] }) as Host);
  ivan.config = { groupPath: TEAM, joinDisabled: false };
  const result = await outcome(ivan.round('manual'));
  assert.ok(!isQuestion(result), `no question (got ${JSON.stringify((result as TeamSyncSkippedError)?.joinConflict ?? result)})`);
  assert.equal(ivan.agreement.agreed, true);
  assert.equal(cloud.payload?.snippets.find((item) => item.id === 's1')?.command, 'uptime');
});

test('fix7 R4H: a round whose upload is in flight when a vault restore lands (the guard gave up waiting) never re-marks the record agreed and applies nothing further; the teammate keeps his hosts', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  const backup = clone(owner.vault); // a restore point without h3
  ivan.vault.hosts = [...ivan.vault.hosts, host('h3', TEAM)];
  assert.equal((await ivan.round()).status, 'pushed');
  assert.equal((await owner.round()).status, 'pulled');
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2222 } : item));
  owner.beforeUpload = () => {
    owner.beforeUpload = null;
    owner.voidForRestore();
    owner.vault = clone(backup);
  };
  const result = await outcome(owner.roundElsewhere('auto'));
  assert.deepEqual(result, { status: 'pushed' }, 'the upload itself stands');
  assert.equal(owner.agreement.agreed, false, 'the round that started before the restore re-marked the record agreed');
  assert.deepEqual(ids(owner.vault.hosts), ['h1', 'h2'], 'nothing was applied over the restored vault');
  // The restore's promise: the next round is a union (or asks), nothing of the team is deleted.
  await outcome(owner.round('auto'));
  await ivan.round();
  assert.ok(cloudHosts(cloud).includes('h3'), `the team file lost h3: ${cloudHosts(cloud).join(',')}`);
  assert.ok(ids(ivan.vault.hosts).includes('h3'), 'the teammate lost his own host h3');
});

test('fix7 R4H: a manager merge that comes back after a restore landed is not applied over the restored vault', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: team7() });
  const backup = clone(ivan.vault);
  ivan.vault.hosts = ivan.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2001 } : item));
  // The owner's upload lands right after Ivan's check: the manager will merge it into Ivan's upload.
  const inspect = ivan.manager.inspectProviderRemote;
  ivan.manager.inspectProviderRemote = async (provider) => {
    const seen = await inspect(provider);
    ivan.manager.inspectProviderRemote = inspect;
    owner.vault.hosts = [...owner.vault.hosts, host('o7', TEAM)];
    assert.equal((await owner.round()).status, 'pushed');
    return seen;
  };
  // While Ivan's merged upload is on the wire he restores the backup.
  ivan.beforeUpload = () => {
    ivan.beforeUpload = null;
    ivan.voidForRestore();
    ivan.vault = clone(backup);
  };
  const applies = ivan.applies;
  const result = await outcome(ivan.roundElsewhere('auto'));
  assert.deepEqual(result, { status: 'pushed' }, 'the merged upload stands; "changes received" is not claimed');
  assert.equal(ivan.applies, applies, 'the merge was not applied over the restored vault');
  assert.deepEqual(ivan.vault, backup);
  assert.equal(ivan.agreement.agreed, false);
  assert.ok(cloudHosts(cloud).includes('o7'));
  await outcome(ivan.round());
  await owner.round();
  assert.ok(cloudHosts(cloud).includes('o7'), `the team file lost o7: ${cloudHosts(cloud).join(',')}`);
  assert.ok(ids(owner.vault.hosts).includes('o7'), 'the owner lost o7');
});

test('fix7 R4H: a restore that voids an already-void record (the restore epoch) still stops the round in flight from agreeing on what it pulled', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: team7() });
  const backup = clone(ivan.vault); // no o7
  owner.vault.hosts = [...owner.vault.hosts, host('o7', TEAM)];
  assert.equal((await owner.round()).status, 'pushed');
  // Ivan restores the backup: void, then apply (the record is now not agreed).
  ivan.voidForRestore();
  ivan.vault = clone(backup);
  const voided = clone(ivan.agreement);
  // The union round pulls o7; right after its apply he restores the same backup again.
  ivan.afterApply = () => {
    ivan.afterApply = null;
    ivan.voidForRestore();
    ivan.vault = clone(backup);
  };
  const result = await outcome(ivan.roundElsewhere('auto'));
  assert.equal((result as TeamSyncRunResult).reason, 'restoreInProgress');
  assert.deepEqual(ivan.agreement, voided, 'the record content did not change, the epoch did: not agreed');
  await ivan.round();
  await owner.round();
  assert.ok(cloudHosts(cloud).includes('o7'), `the team file lost o7: ${cloudHosts(cloud).join(',')}`);
  assert.ok(ids(owner.vault.hosts).includes('o7'), 'the owner lost o7');
  assert.ok(ids(ivan.vault.hosts).includes('o7'), 'the union brought o7 back');
});

test('fix7 R4H (guard): another group picked during a round keeps its void record (nothing is written for the old group)', async () => {
  const { ivan } = await syncedPair({ hosts: [host('h1', TEAM), host('h2', TEAM)] });
  ivan.vault.hosts = ivan.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2001 } : item));
  ivan.beforeUpload = () => {
    ivan.beforeUpload = null;
    ivan.config = { groupPath: 'Other', joinDisabled: false };
    ivan.agreement = VOID_TEAM_SYNC_AGREEMENT; // setTeamSyncGroupPath('Other')
  };
  await outcome(ivan.roundElsewhere('auto'));
  assert.deepEqual(ivan.agreement, VOID_TEAM_SYNC_AGREEMENT);
});

test('fix7 V6-R4u: a full-vault replacement through the restore guard ("Use cloud version", the empty-vault restore, a cloud-wins download) leaves the teammate\'s host the replacing copy lacks', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: team7() });
  const personalCloudCopy = clone(ivan.vault); // older than the team state
  owner.vault.hosts = [...owner.vault.hosts, host('o7', TEAM)];
  await owner.round();
  await ivan.round();
  ivan.voidForRestore(); // withTeamSyncRestoreGuard around onApplyPayload
  ivan.vault = clone(personalCloudCopy);
  await ivan.round();
  await owner.round();
  assert.ok(ids(owner.vault.hosts).includes('o7'), `the owner lost o7; team file: ${cloudHosts(cloud).join(',')}`);
  assert.ok(ids(ivan.vault.hosts).includes('o7'));
});

test('fix7 R6-DEADEND: a group picked after the teammate uploaded (owner not pulled yet), or on a device that never synced, asks the R6 question instead of a mismatch; "Share it" replaces the team file', async () => {
  // The owner picks Work after Ivan uploaded an edit (the file changed since the owner's last sync).
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('h1', TEAM)] });
  ivan.vault.hosts = ivan.vault.hosts.map((item) => ({ ...item, port: 2001 }));
  assert.equal((await ivan.round()).status, 'pushed');
  owner.vault.hosts = [...owner.vault.hosts, host('w1', 'Work')];
  owner.vault.customGroups = [...owner.vault.customGroups, 'Work'];
  owner.config = { groupPath: 'Work', joinDisabled: false };
  owner.agreement = VOID_TEAM_SYNC_AGREEMENT; // setTeamSyncGroupPath('Work')
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const asked = await outcome(owner.round('manual'));
    assert.ok(isQuestion(asked), `asked (got ${String((asked as Error)?.name ?? JSON.stringify(asked))})`);
    assert.deepEqual((asked as TeamSyncSkippedError).joinConflict, { groupPath: 'Work', hosts: 1, snippets: 0, teamFileGroupPath: TEAM });
  }
  assert.equal((await owner.round('auto')).reason, 'joinNeedsConfirmation', 'the runner skips too');
  assert.equal((cloud.payload as { teamGroupPath?: string }).teamGroupPath, TEAM, 'nothing replaced before the answer');
  // "Share Work": the team file is replaced (the teammate now gets a mismatch with "Switch to group").
  // fix8 (adapted: the R6 answer is "teamReplace", naming the replaced file's group).
  assert.equal((await owner.round('manual', { teamReplace: { groupPath: 'Work', replacesGroupPath: TEAM } })).status, 'pushed');
  assert.equal((cloud.payload as { teamGroupPath?: string }).teamGroupPath, 'Work');
  assert.deepEqual(cloudHosts(cloud), ['w1']);
  await assert.rejects(ivan.round('manual'), { name: 'TeamSyncScopeMismatchError' });

  // A device that never synced picks another group than the team file's.
  const fresh = new Device('fresh', cloud, vault({ hosts: [host('x1', 'Ops')], customGroups: ['Ops'] }), { groupPath: 'Ops' });
  const asked = await outcome(fresh.round('manual'));
  assert.ok(isQuestion(asked), `asked (got ${String((asked as Error)?.name ?? JSON.stringify(asked))})`);
  assert.equal((asked as TeamSyncSkippedError).joinConflict?.teamFileGroupPath, 'Work');
  // An empty picked group is asked about too (nothing of its own, still a replacement).
  const empty = new Device('empty', cloud, vault({ customGroups: ['Lab'] }), { groupPath: 'Lab' });
  const emptyAsked = await outcome(empty.round('manual'));
  assert.ok(isQuestion(emptyAsked), `asked (got ${String((emptyAsked as Error)?.name ?? JSON.stringify(emptyAsked))})`);
  assert.deepEqual((emptyAsked as TeamSyncSkippedError).joinConflict, { groupPath: 'Lab', hosts: 0, snippets: 0, teamFileGroupPath: 'Work' });
  assert.equal((await fresh.round('manual', { teamReplace: { groupPath: 'Ops', replacesGroupPath: 'Work' } })).status, 'pushed');
  assert.equal((cloud.payload as { teamGroupPath?: string }).teamGroupPath, 'Ops');
});

test('fix7 R5B: own copies the base never had (a joining device\'s same-named group with a team host id) are counted for the rename hint; copies changed after sharing are not', async () => {
  const cloud = newCloud();
  const owner = new Device('owner', cloud, vault({ hosts: [host('h1', TEAM), host('h2', TEAM)] }));
  await owner.round();
  const ivan = new Device('ivan', cloud, vault({ hosts: [host('h1', TEAM, { port: 2222 })] }), { groupPath: null });
  const asked = await outcome(ivan.round('manual'));
  assert.ok(isQuestion(asked), `asked (got ${JSON.stringify(asked)})`);
  assert.deepEqual((asked as TeamSyncSkippedError).joinConflict, {
    groupPath: TEAM, hosts: 0, snippets: 0, changed: 1, changedItems: { hosts: 1 }, changedNotInBase: 1,
  });
  // Shared once, changed while "Not selected": in the base, so no rename hint.
  const pair = await syncedPair({ hosts: [host('h1', TEAM)] });
  pair.ivan.optOut();
  pair.ivan.vault.hosts = pair.ivan.vault.hosts.map((item) => ({ ...item, port: 2001 }));
  pair.ivan.config = { groupPath: TEAM, joinDisabled: false };
  const again = await outcome(pair.ivan.round('manual'));
  assert.deepEqual((again as TeamSyncSkippedError).joinConflict, { groupPath: TEAM, hosts: 0, snippets: 0, changed: 1, changedItems: { hosts: 1 } });
});

// ---------------------------------------------------------------------------
// fix8: the R6 answer is explicit (V7-A1), survives "Send anyway" (V7-A4)
// ---------------------------------------------------------------------------

const fileGroup = (cloud: Cloud) => (cloud.payload as { teamGroupPath?: string } | null)?.teamGroupPath;

test('fix8 V7-A1: a pending "Merge into team" (the same-group N5 question) answered after the owner renamed the group never replaces the renamed team file: R6 is asked again; only "Share" naming the file\'s current group replaces it', async () => {
  const { owner, ivan, cloud } = await ownerRenamedTeamGroup({ hosts: [host('h1', TEAM), host('h2', TEAM), host('h3', TEAM)] });
  // Ivan: "Not selected", edited h1, deleted h3, picked Freedom again — the
  // N5 question was shown before the owner's rename reached the cloud.
  ivan.optOut();
  ivan.vault.hosts = ivan.vault.hosts
    .filter((item) => item.id !== 'h3')
    .map((item) => (item.id === 'h1' ? { ...item, port: 2001 } : item));
  ivan.config = { groupPath: TEAM, joinDisabled: false };
  const uploads = cloud.uploads;
  const stale = await outcome(ivan.round('manual', { teamMerge: { groupPath: TEAM } }));
  assert.ok(isQuestion(stale), `asked again (got ${String((stale as Error)?.name ?? JSON.stringify(stale))})`);
  assert.equal((stale as TeamSyncSkippedError).joinConflict?.teamFileGroupPath, 'FreedomVPN');
  // A "Share" answer given for another file group (the file changed since) is asked again too.
  const staleShare = await outcome(ivan.round('manual', { teamReplace: { groupPath: TEAM, replacesGroupPath: 'Work' } }));
  assert.ok(isQuestion(staleShare), `asked again (got ${String((staleShare as Error)?.name ?? JSON.stringify(staleShare))})`);
  assert.equal(cloud.uploads, uploads, 'nothing was uploaded');
  assert.equal(fileGroup(cloud), 'FreedomVPN');
  assert.equal(ivan.agreement.mergeConfirmed, undefined, 'the stale answer confirmed nothing');
  await owner.round('manual');
  assert.deepEqual(ids(owner.vault.hosts), ['h1', 'h2', 'h3'], 'the owner keeps h3');
  assert.equal(portOf(owner.vault, 'h1'), undefined, 'and his h1');
  // The explicit answer for the file's current group replaces it.
  const shared = await ivan.round('manual', { teamReplace: { groupPath: TEAM, replacesGroupPath: 'FreedomVPN' } });
  assert.equal(shared.status, 'pushed');
  assert.equal(fileGroup(cloud), TEAM);
  assert.deepEqual(cloudHosts(cloud), ['h1', 'h2']);
});

test('fix8 V7-A4: "Share X" stopped by the shrink guard leaves the record unconfirmed (no group mismatch afterwards); "Send anyway" with the kept answer replaces the team file', async () => {
  const { cloud } = await syncedPair({ hosts: team7() });
  const fresh = new Device('fresh', cloud, vault({ hosts: [host('o1', 'Ops')], customGroups: ['Ops'] }), { groupPath: 'Ops' });
  const answer = { teamReplace: { groupPath: 'Ops', replacesGroupPath: TEAM } };
  await assert.rejects(fresh.round('manual', answer), { name: 'TeamSyncShrinkBlockedError' });
  assert.equal(fileGroup(cloud), TEAM, 'nothing replaced');
  assert.equal(fresh.agreement.mergeConfirmed, undefined, 'the record is not confirmed before the replacing upload');
  // Without the answer the override alone replaces nothing: R6 again, never a mismatch.
  const again = await outcome(fresh.round('manual', { overrideShrink: true }));
  assert.ok(isQuestion(again), `asked (got ${String((again as Error)?.name ?? JSON.stringify(again))})`);
  assert.equal(fileGroup(cloud), TEAM);
  // "Send anyway" (the Team tab re-runs the kept answer with the override).
  assert.equal((await fresh.round('manual', { ...answer, overrideShrink: true })).status, 'pushed');
  assert.equal(fileGroup(cloud), 'Ops');
  assert.deepEqual(cloudHosts(cloud), ['o1']);
  assert.equal(fresh.agreement.agreed, true);
  assert.deepEqual(fresh.syncCalls.at(-1), { overrideShrink: true, conflictActionOverride: 'upload-local' });
});

// ---------------------------------------------------------------------------
// A2b: the slice by the project's list (projects-design.md 3.19 P5-K, 10.2)
// ---------------------------------------------------------------------------

/** The device-local list of a fake device's project (`space_members_v1`). */
interface FakeSpace {
  members: SpaceMembers;
  writes: number;
  failWrites: boolean;
}

/**
 * Freedom after its migration_v1 on a fake device: the round's slice rules
 * by the list (teamSliceRules.ts) and the project manager's base view and
 * last line (CloudSyncManager, A2b), as the real environment wires them.
 */
function listByProject(device: Device, members: Partial<CredentialIdLists> = {}): FakeSpace {
  const space: FakeSpace = {
    members: {
      v: 1,
      keys: [...(members.keys ?? [])],
      identities: [...(members.identities ?? [])],
      proxyProfiles: [...(members.proxyProfiles ?? [])],
    },
    writes: 0,
    failWrites: false,
  };
  device.env.sliceRules = () => {
    const project = { id: 'team' as const, uid: 'team' as const, groupPath: device.config.groupPath ?? '', members: clone(space.members) };
    return createProjectSliceRules({
      snapshot: { project, projects: [project], membersWritable: true },
      readMembers: () => ({ members: clone(space.members), writable: true }),
      writeMembers: (next) => {
        if (space.failWrites) return false;
        space.members = clone(next);
        space.writes += 1;
        return true;
      },
    });
  };
  const loadBase = device.manager.loadSyncBase.bind(device.manager);
  device.manager.loadSyncBase = async (provider) => {
    const base = await loadBase(provider);
    const groupPath = readTeamGroupPathFromPayload(base);
    return base && groupPath ? projectFileView(base, { groupPath }) : base;
  };
  // Like CloudSyncManager: the ids the round holds outside the project are never allowed by the merged file (3.4 / 3.4a).
  device.decorateOut = (payload, mergedWith, refuse) => projectOutgoingPayload(
    payload,
    { groupPath: device.config.groupPath as string },
    [space.members, credentialIdsOf(device.base), minusCredentialIds(credentialIdsOf(mergedWith), refuse)],
  );
  return space;
}

const KX = 'k-no-host';
/** A Freedom host on its key, and a listed key no host uses. */
const listedShared = (): Partial<TeamSyncLocalData> => ({
  hosts: [host('h1', TEAM, { identityFileId: 'k-host' })],
  keys: [key('k-host'), key(KX, { label: 'deploy' })],
});
const keyIn = (payload: { keys?: SSHKey[] } | null | undefined, id: string) =>
  (payload?.keys ?? []).find((item) => item.id === id);

/** Two devices of Freedom by its list, in sync: the owner shared both keys, Ivan pulled them. */
async function listedPair() {
  const cloud = newCloud();
  const owner = new Device('owner', cloud, vault(clone(listedShared())));
  const ownerSpace = listByProject(owner, { keys: ['k-host', KX] });
  const ivan = new Device('ivan', cloud, vault());
  const ivanSpace = listByProject(ivan);
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');
  assert.equal((await ivan.round()).status, 'unchanged');
  return { owner, ivan, cloud, ownerSpace, ivanSpace };
}

test('T-K1 key without host survives push, base load, pull on second device and manager merge', async () => {
  const cloud = newCloud();
  const owner = new Device('owner', cloud, vault(clone(listedShared())));
  const ownerSpace = listByProject(owner, { keys: ['k-host', KX] });
  // Push.
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal(keyIn(cloud.payload, KX)?.label, 'deploy', 'push: the listed key no host uses is in the project file');
  // Base load (the project manager's view of its base keeps every credential).
  assert.equal(keyIn(await owner.manager.loadSyncBase('s3'), KX)?.label, 'deploy', 'base load');
  assert.equal((await owner.round()).status, 'unchanged', 'and the base is no reason to upload again');
  // Pull on a second device in the project (its list is empty: the file lists it, 4.3).
  const ivan = new Device('ivan', cloud, vault());
  const ivanSpace = listByProject(ivan);
  assert.equal((await ivan.round()).status, 'pulled');
  assert.equal(keyIn(ivan.vault, KX)?.label, 'deploy', 'pull on the second device');
  assert.deepEqual([...ivanSpace.members.keys].sort(), ['k-host', KX], 'P4-K: listed there after the round');
  assert.equal((await ivan.round()).status, 'unchanged');
  // Manager merge: Ivan's upload lands between the owner's check and his upload.
  owner.vault.hosts = owner.vault.hosts.map((item) => ({ ...item, port: 2200 }));
  const realSync = owner.manager.syncAllProviders.bind(owner.manager);
  owner.manager.syncAllProviders = async (payload, opts) => {
    owner.manager.syncAllProviders = realSync;
    ivan.vault.hosts = [...ivan.vault.hosts, host('h2', TEAM)];
    assert.equal((await ivan.roundElsewhere()).status, 'pushed');
    return realSync(payload, opts);
  };
  const merged = await owner.round();
  assert.equal(merged.status, 'pushed');
  assert.equal(merged.mergedTeamChanges, true, 'the manager merged Ivan\'s upload in');
  assert.equal(keyIn(cloud.payload, KX)?.label, 'deploy', 'manager merge: still in the project file');
  assert.ok(keyIn(owner.vault, KX) && hostById(owner.vault, 'h2'), 'the merge applied here keeps it');
  assert.deepEqual(ownerSpace.members.keys.slice().sort(), ['k-host', KX]);
  // Ivan takes the owner's edit; the key stays everywhere.
  assert.equal((await ivan.round()).status, 'pulled');
  assert.equal(hostById(ivan.vault, 'h1')?.port, 2200);
  assert.ok(keyIn(ivan.vault, KX) && keyIn(cloud.payload, KX));
});

test('T-K3 before migration Freedom slice is by references', async () => {
  // Freedom before migration_v1 runs the 1.0.0 team functions themselves.
  const legacy = LEGACY_TEAM_SLICE_RULES;
  assert.equal(legacy.byList, false);
  assert.equal(legacy.forRound(null, null), legacy);
  assert.equal(legacy.pull, resolveTeamPull);
  assert.equal(legacy.apply, applyTeamPayload);
  assert.equal(legacy.guardPush, guardTeamPushDeletions);
  assert.equal(legacy.withItemsFrom, withTeamItemsFrom);
  assert.equal(legacy.ownItems, findTeamOwnItems);
  assert.equal(legacy.takeVersions, takeTeamVersions);
  assert.equal(legacy.unreadable, listTeamUnreadableCredentials);
  const data = vault(clone(listedShared()));
  assert.equal(getTeamPayloadHash(legacy.slice(data, TEAM)), getTeamPayloadHash(buildTeamPayload(data, TEAM)));
  // A round without the list (the environment of every earlier test): by references.
  const cloud = newCloud();
  const owner = new Device('owner', cloud, data);
  assert.equal((await owner.round()).status, 'pushed');
  assert.deepEqual(ids(cloud.payload!.keys), ['k-host'], 'a key no host uses never leaves (1.0.0)');
  assert.equal(getTeamPayloadHash(cloud.payload!), getTeamPayloadHash(buildTeamPayload(owner.vault, TEAM)));
  // The same vault by the list (after migration_v1): the listed key leaves too.
  const listed = new Device('listed', newCloud(), vault(clone(listedShared())));
  listByProject(listed, { keys: ['k-host', KX] });
  assert.equal((await listed.round()).status, 'pushed');
  assert.deepEqual(ids(listed.cloud.payload!.keys), ['k-host', KX]);
});

test('T-K4 runner hash changes when a member key without host changes', () => {
  const data = vault(clone(listedShared()));
  const project = { id: 'team' as const, uid: 'team' as const, groupPath: TEAM, members: { keys: ['k-host', KX] } };
  const space = { project, projects: [project] };
  const edited = { ...data, keys: data.keys.map((item) => (item.id === KX ? { ...item, label: 'deploy-2' } : item)) };
  assert.notEqual(projectSliceHash(edited, TEAM, space), projectSliceHash(data, TEAM, space), 'by the list: a change');
  assert.equal(projectSliceHash(edited, TEAM, null), projectSliceHash(data, TEAM, null), '1.0.0 (by references): no change');
  assert.equal(projectSliceHash(data, TEAM, null), getTeamPayloadHash(buildTeamPayload(data, TEAM)), 'the 1.0.0 hash itself');
  // Its order and a key nobody lists are no change.
  const reordered = { ...data, keys: [...data.keys.map((item) => ({ ...item, order: 7 })), key('k-personal')] };
  assert.equal(projectSliceHash(reordered, TEAM, space), projectSliceHash(data, TEAM, space));
  // A listed key gone missing here is, and the runner asks for a round right away.
  const missing = { ...data, keys: data.keys.filter((item) => item.id !== KX) };
  assert.notEqual(projectSliceHash(missing, TEAM, space), projectSliceHash(data, TEAM, space));
  assert.equal(missingProjectMembersKey(data, space), null);
  assert.ok(missingProjectMembersKey(missing, space));
  assert.equal(missingProjectMembersKey(missing, null), null, '1.0.0: nothing is listed');
  const requests: string[] = [];
  const scheduler = createProjectAutoSyncScheduler({
    request: (id) => requests.push(id),
    timers: { setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} },
  });
  const status = (localData: TeamSyncLocalData) => ({
    id: 'team', active: true, groupPath: TEAM, joinDisabled: false, securityState: 'UNLOCKED',
    localHash: projectSliceHash(localData, TEAM, space), missingMembersKey: missingProjectMembersKey(localData, space),
  });
  scheduler.update([status(data)]);
  scheduler.update([status(missing)]);
  assert.deepEqual(requests, ['team']);
  scheduler.dispose();
});

test('T-K5 a key in the file not held here is carried over unchanged', async () => {
  // P2-K, the rule: an upload carries every credential of the project file
  // it lacks, as the file has it — also next to a team host the guard keeps.
  const file = projectFileView({
    hosts: [host('h1', TEAM, { identityFileId: 'k-host' }), host('kept', TEAM, { identityFileId: 'k-kept' })],
    keys: [key('k-host'), key(KX, { label: 'deploy', comment: 'as in the file' } as Partial<SSHKey>), key('k-kept')],
    snippets: [],
    customGroups: [TEAM],
    syncedAt: 1,
  }, { groupPath: TEAM });
  const project = { id: 'team' as const, uid: 'team' as const, groupPath: TEAM, members: { keys: ['k-host'] } };
  const rules = createProjectSliceRules({
    snapshot: { project, projects: [project], membersWritable: false },
    readMembers: () => ({ members: { v: 1, ...project.members, identities: [], proxyProfiles: [] }, writable: false }),
    writeMembers: () => false,
  }).forRound(file, null);
  const outgoing = rules.slice(vault({ hosts: [host('h1', TEAM, { identityFileId: 'k-host' })], keys: [key('k-host')] }), TEAM);
  assert.equal(keyIn(outgoing, KX), undefined, 'not held here: not in the slice');
  const guarded = rules.guardPush({ outgoing, remote: file, agreedBase: null, teamPath: TEAM });
  assert.deepEqual(guarded.kept.hosts, ['kept']);
  assert.deepEqual(keyIn(guarded.payload, KX), keyIn(file, KX), 'carried over unchanged');
  assert.deepEqual(ids(guarded.payload.keys).sort(), ['k-host', 'k-kept', KX], 'each once');

  // In a round: Ivan lost the key here (no removal journal: no deletion,
  // P1-K) and adds a host while the cloud did not change.
  const { ivan, cloud } = await listedPair();
  const before = clone(keyIn(cloud.payload, KX));
  ivan.vault.keys = ivan.vault.keys.filter((item) => item.id !== KX);
  ivan.vault.hosts = [...ivan.vault.hosts, host('h3', TEAM)];
  const result = await ivan.round();
  assert.deepEqual(result, { status: 'pulled', pushedAfterPull: true });
  assert.ok(hostById(cloud.payload as never, 'h3'), 'Ivan\'s host went out');
  assert.deepEqual(keyIn(cloud.payload, KX), before, 'the key went out unchanged');
  assert.deepEqual(keyIn(ivan.vault, KX)?.label, 'deploy', 'and came back here');
});

test('T-K6 a listed member missing locally triggers a pull although the cloud is unchanged', async () => {
  const { ivan, cloud, ivanSpace } = await listedPair();
  ivan.vault.keys = ivan.vault.keys.filter((item) => item.id !== KX);
  const version = cloud.version;
  const uploads = cloud.uploads;
  assert.deepEqual(await ivan.round(), { status: 'pulled' });
  assert.equal(cloud.version, version, 'the cloud did not change');
  assert.equal(cloud.uploads, uploads, 'nothing uploaded');
  assert.equal(keyIn(ivan.vault, KX)?.label, 'deploy', 'the key is back from the file');
  assert.ok(ivanSpace.members.keys.includes(KX), 'still listed');
  assert.deepEqual(await ivan.round(), { status: 'unchanged' });
});

test('T-K7 unreadable member: «take project version» heals it, round continues', async () => {
  const { ivan, cloud, ivanSpace } = await listedPair();
  // The key no host uses was saved by another computer's keychain here.
  ivan.vault.keys = ivan.vault.keys.map((item) => (item.id === KX ? { ...item, privateKey: ENC } : item));
  const uploads = cloud.uploads;
  const asked = await outcome(ivan.round('manual'));
  assert.ok(isQuestion(asked, 'credentialsUnavailable'), `skipped (got ${JSON.stringify(asked)})`);
  const credentials = (asked as TeamSyncSkippedError).credentials as unknown as Array<Record<string, unknown>>;
  assert.deepEqual(credentials.map((item) => [item.kind, item.id, item.action]), [['key', KX, 'takeProjectVersion']]);
  assert.equal((await ivan.round()).reason, 'credentialsUnavailable', 'the runner skips too');
  assert.equal(cloud.uploads, uploads, 'nothing uploaded');
  // «Взять версию проекта»: the file's version replaces it, the round goes on.
  const taken = await ivan.round('manual', { teamTakeUnreadable: { groupPath: TEAM } });
  assert.equal(taken.status, 'pulled');
  assert.equal(keyIn(ivan.vault, KX)?.privateKey, `PRIVATE-${KX}`);
  assert.equal(cloud.uploads, uploads, 'nothing of it had to be sent');
  ivan.vault.hosts = [...ivan.vault.hosts, host('h4', TEAM)];
  assert.equal((await ivan.round()).status, 'pushed', 'the next rounds run as usual');
  assert.equal(JSON.stringify(cloud.payload).includes('enc:v1'), false);
  // A listed key the file does not have: «Удалить у себя» (no journal, nobody else loses anything).
  ivan.vault.keys = [...ivan.vault.keys, key('k-local', { privateKey: ENC })];
  ivanSpace.members.keys.push('k-local');
  const second = await outcome(ivan.round('manual'));
  assert.ok(isQuestion(second, 'credentialsUnavailable'));
  assert.deepEqual(
    ((second as TeamSyncSkippedError).credentials as unknown as Array<Record<string, unknown>>).map((item) => [item.id, item.action]),
    [['k-local', 'deleteHere']],
  );
  const fileKeys = ids(cloud.payload!.keys);
  const deleted = await ivan.round('manual', {
    teamDeleteUnreadable: { groupPath: TEAM, items: [{ collection: 'keys', id: 'k-local' }, { collection: 'keys', id: KX }] },
  });
  assert.equal(deleted.status, 'pulled');
  assert.equal(keyIn(ivan.vault, 'k-local'), undefined, 'deleted here');
  assert.ok(keyIn(ivan.vault, KX), 'a readable item is never deleted by the answer');
  assert.deepEqual(ids(cloud.payload!.keys), fileKeys, 'the project file is untouched');
  assert.equal(ivanSpace.members.keys.includes('k-local'), false, 'and no longer listed');
});

test('A2b: a list write that fails stops the round (projectStateWriteFailed)', async () => {
  const { ivan, ivanSpace } = await listedPair();
  ivanSpace.failWrites = true;
  ivan.vault.keys = ivan.vault.keys.filter((item) => item.id !== KX);
  ivanSpace.members.keys = ivanSpace.members.keys.filter((id) => id !== 'k-host');
  await assert.rejects(ivan.round('manual'), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'projectStateWriteFailed');
  assert.deepEqual(await ivan.round(), { status: 'skipped', reason: 'projectStateWriteFailed' });
  ivanSpace.failWrites = false;
  assert.equal((await ivan.round()).status, 'unchanged');
  assert.deepEqual(ivanSpace.members.keys.slice().sort(), ['k-host', KX], 'the list is restored from the file (P4-K)');
});

test('A2b: an id the project file brings for a personal key with other content is never taken (idCollision); the same content is adopted', async () => {
  const { cloud } = await listedPair();
  const other = new Device('other', cloud, vault({ keys: [key(KX, { label: 'my own deploy', privateKey: 'MINE' })] }));
  listByProject(other);
  const asked = await outcome(other.round('manual'));
  assert.ok(isQuestion(asked, 'idCollision'), `skipped (got ${JSON.stringify(asked)})`);
  assert.deepEqual((asked as TeamSyncSkippedError).projectItems?.map((item) => item.id), [KX]);
  assert.equal(keyIn(other.vault, KX)?.privateKey, 'MINE', 'yours is never overwritten');
  assert.equal(keyIn(cloud.payload, KX)?.privateKey, `PRIVATE-${KX}`, 'and never sent');
  const same = new Device('same', cloud, vault({ keys: [key(KX, { label: 'deploy' })] }));
  const sameSpace = listByProject(same);
  assert.equal((await same.round()).status, 'pulled');
  assert.ok(sameSpace.members.keys.includes(KX), 'the same content: listed from now on (3.4a)');
});

test('A2b carry-over (A1d): an apply that fails after the upload (a failed protective backup) leaves the record unagreed, so the next push never removes the teammate\'s merged items', async () => {
  const { owner, ivan, cloud } = await syncedPair({ hosts: [host('t1', TEAM)] });
  ivan.vault.hosts = [...ivan.vault.hosts, host('i2', TEAM)];
  // The owner's upload lands between Ivan's check and his upload: the manager merges it in.
  const realSync = ivan.manager.syncAllProviders.bind(ivan.manager);
  ivan.manager.syncAllProviders = async (payload, opts) => {
    ivan.manager.syncAllProviders = realSync;
    owner.vault.hosts = [...owner.vault.hosts, host('o2', TEAM)];
    assert.equal((await owner.roundElsewhere()).status, 'pushed');
    return realSync(payload, opts);
  };
  ivan.failNextApply = 'Protective backup failed';
  await assert.rejects(ivan.round('manual'), /Protective backup failed/);
  assert.deepEqual(cloudHosts(cloud), ['i2', 'o2', 't1'], 'the merged upload went out');
  assert.equal(hostById(ivan.vault, 'o2'), undefined, 'and was not applied here');
  assert.equal(ivan.agreement.agreed, false, 'the record is not agreed: the base is an upload this device does not hold');
  assert.equal(ivan.agreement.mergeConfirmed, true, 'still confirmed: no N5 question');
  // The next round is a union: o2 comes in, nothing of the owner's is removed.
  assert.equal((await ivan.round()).status, 'pulled');
  assert.deepEqual(cloudHosts(cloud), ['i2', 'o2', 't1']);
  assert.ok(hostById(ivan.vault, 'o2'));
  assert.equal(ivan.agreement.agreed, true);
});

test('A2b (4.3, edge case 68): the list is lost — the round lists the file\'s items itself, an edit of one goes out, the list comes back', async () => {
  const { ivan, cloud, ivanSpace } = await listedPair();
  ivanSpace.members = { v: 1, keys: [], identities: [], proxyProfiles: [] };
  ivan.vault.keys = ivan.vault.keys.map((item) => (item.id === KX ? { ...item, label: 'deploy (edited by Ivan)' } : item));
  assert.equal((await ivan.round()).status, 'pushed');
  assert.equal(keyIn(cloud.payload, KX)?.label, 'deploy (edited by Ivan)', 'the edit was sent, not replaced by the file\'s version');
  assert.equal(keyIn(ivan.vault, KX)?.label, 'deploy (edited by Ivan)');
  assert.deepEqual(ivanSpace.members.keys.slice().sort(), ['k-host', KX], 'the list is restored');
});

test('A2b (N5-K): after a restore a listed key changed here is asked about (no host needed); «Взять версию команды» takes the file\'s version and keeps this device\'s passphrase of a key by path', async () => {
  const cloud = newCloud();
  const shared = {
    hosts: [host('h1', TEAM)],
    keys: [key(KX, { label: 'deploy' }), key('k-path', { source: 'reference', filePath: '~/.ssh/id_team', privateKey: '' } as Partial<SSHKey>)],
  };
  const owner = new Device('owner', cloud, vault(clone(shared)));
  listByProject(owner, { keys: [KX, 'k-path'] });
  assert.equal((await owner.round()).status, 'pushed');
  const ivan = new Device('ivan', cloud, vault());
  const ivanSpace = listByProject(ivan);
  assert.equal((await ivan.round()).status, 'pulled');
  // Ivan's own passphrase of the key by path never leaves (3.8) and survives the pulls.
  ivan.vault.keys = ivan.vault.keys.map((item) => (item.id === 'k-path' ? { ...item, passphrase: 'ivan-pass', savePassphrase: true } : item));
  assert.equal((await ivan.round()).status, 'unchanged', 'a device field is no change');
  assert.equal(keyIn(cloud.payload, 'k-path')?.passphrase, undefined);
  // A restore: the record is void; the listed key was changed here, a new listed key was made here.
  ivan.voidForRestore();
  ivan.vault.keys = [
    ...ivan.vault.keys.map((item) => (item.id === KX
      ? { ...item, label: 'deploy (old backup)' }
      : item.id === 'k-path' ? { ...item, filePath: '~/.ssh/id_old' } : item)),
    key('k-new', { label: 'made in the project here' }),
  ];
  ivanSpace.members.keys.push('k-new');
  const asked = await outcome(ivan.round('manual'));
  assert.ok(isQuestion(asked), `asked (got ${JSON.stringify(asked)})`);
  // The changed key counts; the new listed one is this device's own new item and asks nothing (N5-K).
  assert.deepEqual((asked as TeamSyncSkippedError).joinConflict?.changedItems, { keys: 2 });
  assert.equal((asked as TeamSyncSkippedError).joinConflict?.changedNotInBase, undefined);
  assert.equal(keyIn(cloud.payload, KX)?.label, 'deploy', 'nothing sent before the answer');
  assert.equal(keyIn(cloud.payload, 'k-new'), undefined);
  const taken = await ivan.round('manual', { teamTake: { groupPath: TEAM } });
  assert.equal(taken.status, 'pulled');
  assert.equal(keyIn(ivan.vault, KX)?.label, 'deploy', 'the file\'s version');
  assert.equal((keyIn(ivan.vault, 'k-path') as SSHKey & { filePath?: string })?.filePath, '~/.ssh/id_team', 'the file\'s path');
  assert.equal(keyIn(ivan.vault, 'k-path')?.passphrase, 'ivan-pass', 'this device\'s own passphrase is kept');
  assert.equal(keyIn(ivan.vault, 'k-new')?.label, 'made in the project here', 'a new item is not touched');
  assert.equal(keyIn(cloud.payload, 'k-new')?.label, 'made in the project here', 'it is the project\'s: it goes out with the round');
  assert.equal(keyIn(cloud.payload, 'k-path')?.passphrase, undefined);
});

test('A2b (3.12): targets of a project snippet outside the project never leave and stay here through a pull', async () => {
  const snippetOf = (extra: Partial<Snippet> = {}): Snippet => ({
    id: 's1', label: 'restart', command: 'systemctl restart app', package: TEAM, tags: [], ...extra,
  } as Snippet);
  const cloud = newCloud();
  const owner = new Device('owner', cloud, vault({ hosts: [host('h1', TEAM)], snippets: [snippetOf({ targets: ['h1'] })], snippetPackages: [TEAM] }));
  listByProject(owner);
  assert.equal((await owner.round()).status, 'pushed');
  const ivan = new Device('ivan', cloud, vault({ hosts: [host('mine', 'Private')], customGroups: [TEAM, 'Private'] }));
  listByProject(ivan);
  assert.equal((await ivan.round()).status, 'pulled');
  // Ivan points the project snippet at his personal host too: a device field (3.12, No. 45).
  ivan.vault.snippets = ivan.vault.snippets.map((item) => ({ ...item, targets: ['h1', 'mine'] }));
  assert.equal((await ivan.round()).status, 'unchanged', 'nothing of the project changed');
  // The owner edits the snippet; Ivan's pull keeps his own target.
  owner.vault.snippets = owner.vault.snippets.map((item) => ({ ...item, command: 'systemctl restart app --now' }));
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');
  const mine = ivan.vault.snippets.find((item) => item.id === 's1');
  assert.equal(mine?.command, 'systemctl restart app --now');
  assert.deepEqual(mine?.targets, ['h1', 'mine'], 'the personal target stays here');
  assert.deepEqual(cloud.payload?.snippets.find((item) => item.id === 's1')?.targets, ['h1'], 'and never left');
});

// ---------------------------------------------------------------------------
// A2d: the check 3.6 п. 6 before every upload (projects-design.md 10.2 A2d)
// ---------------------------------------------------------------------------

const PROJECT = { id: 'team' as const, uid: 'team' as const };

test('REF-1 restored hosts reference a removed key; after «Взять версию проекта» the round sends, no foreignCredentials', async () => {
  const { ivan, cloud, ivanSpace } = await listedPair();
  // A restore brings back an old version of h1 that used a key the project
  // no longer has (it is here again, personal: no list, no file), and a host
  // made back then.
  ivan.voidForRestore();
  ivan.vault = {
    ...ivan.vault,
    hosts: [
      ...ivan.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, identityFileId: 'k-removed', port: 2022 } : item)),
      host('h3', TEAM),
    ],
    keys: [...ivan.vault.keys, key('k-removed', { label: 'removed in the project' })],
  };
  const uploads = cloud.uploads;
  // The check runs after N5: the restored hosts are asked about first.
  const asked = await outcome(ivan.round('manual'));
  assert.ok(isQuestion(asked), `N5 first, not foreignCredentials (got ${JSON.stringify(asked)})`);
  assert.equal(cloud.uploads, uploads);
  // «Взять версию проекта» (and «Объединить» for the new host): the restored
  // h1 is replaced by the file's version, the round sends — nothing foreign.
  const result = await ivan.round('manual', { teamTake: { groupPath: TEAM }, teamMerge: { groupPath: TEAM } });
  assert.equal(result.status, 'pulled');
  assert.equal(result.pushedAfterPull, true, 'the round sends');
  assert.equal(hostById(cloud.payload as never, 'h1')?.identityFileId, 'k-host', 'the project version of h1');
  assert.ok(hostById(cloud.payload as never, 'h3'), 'the new host went out');
  assert.equal(keyIn(cloud.payload, 'k-removed'), undefined, 'the removed key is never shared again');
  assert.ok(keyIn(ivan.vault, 'k-removed'), 'it stays here, personal');
  assert.equal(ivanSpace.members.keys.includes('k-removed'), false);
  assert.deepEqual(await ivan.round(), { status: 'unchanged' });
});

test('REF-2 a copy made on another device of yours is recognized, no duplicate', async () => {
  const cloud = newCloud();
  const shared = (): Partial<TeamSyncLocalData> => ({
    hosts: [host('h1', TEAM), host('p1', 'Private', { identityFileId: 'k-own' })],
    keys: [key('k-own', { label: 'deploy' })],
    customGroups: [TEAM, 'Private'],
  });
  // Two devices of the owner, both in the project; the personal key is the same on both (personal sync).
  const d1 = new Device('owner-d1', cloud, vault(clone(shared())));
  const d1Space = listByProject(d1);
  const d2 = new Device('owner-d2', cloud, vault(clone(shared())));
  const d2Space = listByProject(d2);
  assert.equal((await d1.round()).status, 'pushed');
  assert.equal((await d2.round()).status, 'pulled');
  // On D2: «Добавить в проект и назначить» for h1 (the editor, 7.2).
  const project = { ...PROJECT, groupPath: TEAM, members: clone(d2Space.members) };
  const plan = planAddToProject(d2.vault, project, { kind: 'keys', id: 'k-own' }, { projects: [project] });
  assert.equal(plan.status, 'ok');
  const copy = (plan as Extract<typeof plan, { status: 'ok' }>).id;
  assert.equal(copy, projectCopyId('team', 'k-own', projectItemHash('keys', key('k-own', { label: 'deploy' }))));
  d2.vault = {
    ...d2.vault,
    keys: [...d2.vault.keys, ...(plan as Extract<typeof plan, { status: 'ok' }>).created.keys],
    hosts: d2.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, identityFileId: copy } : item)),
  };
  d2Space.members.keys.push(copy);
  // Personal sync brings the host and the copy to D1 before D2's round.
  d1.vault = clone(d2.vault);
  const uploads = cloud.uploads;
  const asked = await outcome(d1.round('manual'));
  assert.ok(isQuestion(asked, 'foreignCredentials'), `asked (got ${JSON.stringify(asked)})`);
  const references = (asked as TeamSyncSkippedError).foreignReferences ?? [];
  assert.deepEqual(references.map((item) => [item.targetId, item.verdict, item.copyOf]), [[copy, 'recognizedCopy', 'k-own']]);
  assert.equal(cloud.uploads, uploads, 'nothing sent before the answer');
  const keysBefore = ids(d1.vault.keys);
  const added = await d1.round('manual', { teamForeign: { groupPath: TEAM, action: 'addToProject' } });
  assert.equal(added.status, 'pushed');
  assert.deepEqual(ids(d1.vault.keys), keysBefore, 'no new copy: the copy is simply listed');
  assert.ok(d1Space.members.keys.includes(copy));
  assert.equal(hostById(cloud.payload as never, 'h1')?.identityFileId, copy);
  assert.deepEqual(ids(cloud.payload!.keys), [copy], 'one copy in the project, the personal key stays out');
  // D2's round: nothing new, no duplicate anywhere.
  assert.equal((await d2.round()).status, 'pulled');
  assert.deepEqual(ids(d2.vault.keys), keysBefore);
  assert.deepEqual(ids(cloud.payload!.keys), [copy]);
  assert.deepEqual(await d1.round(), { status: 'unchanged' });
  assert.deepEqual(await d2.round(), { status: 'unchanged' });
});

test('REF-3 «Добавить в проект» for copyId(\'personal\', Y) with Y listed uses Y', async () => {
  const { owner, cloud, ownerSpace } = await listedPair();
  // The personal copy of the listed k-host (made when a host was moved out),
  // and a host moved back into the project that still uses it.
  const personal = copyId('personal', 'k-host');
  owner.vault = {
    ...owner.vault,
    keys: [...owner.vault.keys, { ...key('k-host'), id: personal }],
    hosts: [...owner.vault.hosts, host('h5', TEAM, { identityFileId: personal })],
  };
  const asked = await outcome(owner.round('manual'));
  assert.ok(isQuestion(asked, 'foreignCredentials'), `asked (got ${JSON.stringify(asked)})`);
  assert.deepEqual((asked as TeamSyncSkippedError).foreignReferences?.map((item) => [item.targetId, item.targetSpace, item.actions]),
    [[personal, 'personal', ['addToProject', 'unlink']]]);
  const keysBefore = ids(owner.vault.keys);
  const result = await owner.round('manual', { teamForeign: { groupPath: TEAM, action: 'addToProject' } });
  assert.equal(result.pushedAfterPull, true, 'sent (the answer is written by the pull path, 3.23)');
  assert.equal(hostById(owner.vault, 'h5')?.identityFileId, 'k-host', 'the host uses Y itself');
  assert.equal(hostById(cloud.payload as never, 'h5')?.identityFileId, 'k-host');
  assert.deepEqual(ids(owner.vault.keys), keysBefore, 'no new copy');
  assert.equal(keyIn(cloud.payload, personal), undefined, 'the personal copy never left');
  assert.equal(ownerSpace.members.keys.includes(personal), false);
});

test('REF-4 a dangling id → a warning, the round is not skipped', async () => {
  const { owner, cloud } = await listedPair();
  owner.vault = { ...owner.vault, hosts: [...owner.vault.hosts, host('h6', TEAM, { identityFileId: 'k-nowhere' })] };
  const result = await owner.round('manual');
  assert.equal(result.status, 'pushed', 'not skipped');
  assert.deepEqual(result.danglingReferences?.map((item) => [item.sourceId, item.field, item.targetId, item.verdict]),
    [['h6', 'identityFileId', 'k-nowhere', 'dangling']]);
  assert.equal(hostById(cloud.payload as never, 'h6')?.identityFileId, 'k-nowhere');
});

test('A2d (3.6 п. 6): a personal key on a project host skips the round; «Снять ссылку» removes the reference, nothing personal leaves', async () => {
  const { owner, cloud, ownerSpace } = await listedPair();
  owner.vault = {
    ...owner.vault,
    keys: [...owner.vault.keys, key('k-mine', { label: 'my personal key' })],
    hosts: owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, identityFileId: 'k-mine' } : item)),
  };
  const uploads = cloud.uploads;
  // The runner skips too, and nothing is applied or sent.
  assert.deepEqual(await owner.round(), { status: 'skipped', reason: 'foreignCredentials' });
  assert.equal(cloud.uploads, uploads);
  const unlinked = await owner.round('manual', { teamForeign: { groupPath: TEAM, action: 'unlink' } });
  assert.equal(unlinked.pushedAfterPull, true);
  assert.equal(hostById(owner.vault, 'h1')?.identityFileId, undefined);
  assert.equal(hostById(cloud.payload as never, 'h1')?.identityFileId, undefined);
  assert.equal(JSON.stringify(cloud.payload).includes('PRIVATE-k-mine'), false);
  assert.ok(keyIn(owner.vault, 'k-mine'), 'the personal key stays here');
  assert.equal(ownerSpace.members.keys.includes('k-mine'), false);
});

test('A2d (3.6 п. 6, 3.5): «Добавить в проект» copies a personal key into the project, the host switches to the copy; Freedom before migration_v1 is not checked', async () => {
  const { owner, cloud, ownerSpace } = await listedPair();
  owner.vault = {
    ...owner.vault,
    keys: [...owner.vault.keys, key('k-mine', { label: 'mine', created: 7 })],
    hosts: owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, identityFileId: 'k-mine' } : item)),
  };
  const result = await owner.round('manual', { teamForeign: { groupPath: TEAM, action: 'addToProject' } });
  assert.equal(result.pushedAfterPull, true);
  const copy = projectCopyId('team', 'k-mine', projectItemHash('keys', key('k-mine', { label: 'mine', created: 7 })));
  assert.equal(hostById(owner.vault, 'h1')?.identityFileId, copy);
  assert.equal(keyIn(cloud.payload, copy)?.label, 'mine', 'the copy keeps the label');
  assert.equal(keyIn(cloud.payload, copy)?.created, 7, 'and the creation time of the source');
  assert.equal(keyIn(cloud.payload, 'k-mine'), undefined, 'the personal key itself never leaves');
  assert.ok(keyIn(owner.vault, 'k-mine'), 'and stays here');
  assert.ok(ownerSpace.members.keys.includes(copy), 'listed at once');
  // 1.0.0 rules (Freedom before migration_v1): no check, the key goes by reference as in 1.0.0.
  const legacy = new Device('legacy', newCloud(), vault({
    hosts: [host('h1', TEAM, { identityFileId: 'k-mine' })],
    keys: [key('k-mine')],
  }));
  assert.equal((await legacy.round()).status, 'pushed');
  assert.deepEqual(ids(legacy.cloud.payload!.keys), ['k-mine']);
});

test('PASS-1 the passphrase of a project key by path is not in the outgoing slice and not in the hash', async () => {
  const cloud = newCloud();
  const owner = new Device('owner', cloud, vault({
    hosts: [host('h1', TEAM, { identityFileId: 'k-path' })],
    keys: [key('k-path', { source: 'reference', filePath: '~/.ssh/id_team', privateKey: '', passphrase: 'owner-pass', savePassphrase: true } as Partial<SSHKey>)],
  }));
  listByProject(owner, { keys: ['k-path'] });
  assert.equal((await owner.round()).status, 'pushed');
  const shared = keyIn(cloud.payload, 'k-path') as SSHKey;
  assert.equal(shared.passphrase, undefined, 'not in the file');
  assert.equal(shared.savePassphrase, undefined);
  assert.equal(JSON.stringify(cloud.payload).includes('owner-pass'), false);
  const project = { ...PROJECT, groupPath: TEAM, members: { keys: ['k-path'] } };
  const space = { project, projects: [project] };
  const changed = { ...owner.vault, keys: owner.vault.keys.map((item) => ({ ...item, passphrase: 'another', savePassphrase: false })) };
  assert.equal(projectSliceHash(changed, TEAM, space), projectSliceHash(owner.vault, TEAM, space), 'not in the runner hash');
  assert.equal(projectItemHash('keys', changed.keys[0]), projectItemHash('keys', owner.vault.keys[0]), 'not in the item hash');
  owner.vault = changed;
  assert.deepEqual(await owner.round(), { status: 'unchanged' }, 'a new passphrase is no change of the project');
});

test('PASS-2 an apply keeps this device\'s own passphrase of a key by path', async () => {
  const cloud = newCloud();
  const path = (extra: Partial<SSHKey> = {}) =>
    key('k-path', { source: 'reference', filePath: '~/.ssh/id_team', privateKey: '', label: 'team key', ...extra } as Partial<SSHKey>);
  const owner = new Device('owner', cloud, vault({ hosts: [host('h1', TEAM, { identityFileId: 'k-path' })], keys: [path({ passphrase: 'owner-pass' })] }));
  listByProject(owner, { keys: ['k-path'] });
  assert.equal((await owner.round()).status, 'pushed');
  const ivan = new Device('ivan', cloud, vault());
  listByProject(ivan);
  assert.equal((await ivan.round()).status, 'pulled');
  assert.equal(keyIn(ivan.vault, 'k-path')?.passphrase, undefined, 'the owner\'s passphrase never arrives');
  ivan.vault = { ...ivan.vault, keys: ivan.vault.keys.map((item) => ({ ...item, passphrase: 'ivan-pass', savePassphrase: true })) };
  // The owner edits the key; Ivan's pull applies the edit and keeps his passphrase.
  owner.vault = { ...owner.vault, keys: owner.vault.keys.map((item) => ({ ...item, label: 'team key (renamed)' })) };
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal((await ivan.round()).status, 'pulled');
  assert.equal(keyIn(ivan.vault, 'k-path')?.label, 'team key (renamed)');
  assert.equal(keyIn(ivan.vault, 'k-path')?.passphrase, 'ivan-pass');
  assert.equal(keyIn(ivan.vault, 'k-path')?.savePassphrase, true);
  assert.equal(keyIn(owner.vault, 'k-path')?.passphrase, 'owner-pass');
});

test('A2d (3.4a): «Взять версию проекта, мой — личной копией» keeps this device\'s key as a personal copy, personal hosts switch to it; nothing leaves', async () => {
  const { cloud } = await listedPair();
  const other = new Device('other', cloud, vault({
    hosts: [host('mine', 'Private', { identityFileId: KX })],
    keys: [key(KX, { label: 'my own deploy', privateKey: 'MINE' })],
    customGroups: [TEAM, 'Private'],
  }));
  const otherSpace = listByProject(other);
  assert.ok(isQuestion(await outcome(other.round('manual')), 'idCollision'));
  const uploads = cloud.uploads;
  const result = await other.round('manual', { teamKeepCollisions: { groupPath: TEAM } });
  assert.equal(result.status, 'pulled');
  const personal = copyId('personal', KX);
  assert.equal(keyIn(other.vault, personal)?.privateKey, 'MINE', 'mine is kept as a personal copy');
  assert.equal(keyIn(other.vault, KX)?.privateKey, `PRIVATE-${KX}`, 'the id takes the project version');
  assert.equal(hostById(other.vault, 'mine')?.identityFileId, personal, 'the personal host uses the copy');
  assert.ok(otherSpace.members.keys.includes(KX), 'listed in the project');
  assert.equal(cloud.uploads, uploads, 'nothing left the device');
  assert.equal(JSON.stringify(cloud.payload).includes('MINE'), false);
});

test('A2d (3.4a): «Взять версию проекта, мой — личной копией» with this device\'s secret unreadable → nothing changed, the question says why', async () => {
  const { cloud } = await listedPair();
  const mine = key(KX, { label: 'my own deploy', privateKey: ENC });
  const other = new Device('other', cloud, vault({
    hosts: [host('mine', 'Private', { identityFileId: KX })],
    keys: [mine],
    customGroups: [TEAM, 'Private'],
  }));
  listByProject(other);
  const vaultBefore = clone(other.vault);
  const uploads = cloud.uploads;
  const asked = await outcome(other.round('manual', { teamKeepCollisions: { groupPath: TEAM } }));
  assert.ok(isQuestion(asked, 'idCollision'), `still the question (got ${JSON.stringify(asked)})`);
  assert.equal((asked as TeamSyncSkippedError).collisionPlan?.status, 'unreadableSecret');
  assert.deepEqual(other.vault, vaultBefore, 'nothing changed here');
  assert.equal(cloud.uploads, uploads, 'nothing sent');
});

test('A2d (3.4a): the colliding id is listed only after the apply — a failed apply leaves it unlisted and this device\'s key untouched', async () => {
  const { cloud } = await listedPair();
  const other = new Device('other', cloud, vault({
    hosts: [host('mine', 'Private', { identityFileId: KX })],
    keys: [key(KX, { label: 'my own deploy', privateKey: 'MINE' })],
    customGroups: [TEAM, 'Private'],
  }));
  const otherSpace = listByProject(other);
  other.failNextApply = 'the window closed during the apply';
  await assert.rejects(other.round('manual', { teamKeepCollisions: { groupPath: TEAM } }), /the window closed/);
  assert.equal(otherSpace.members.keys.includes(KX), false, 'not listed: the vault still has the personal content');
  assert.equal(keyIn(other.vault, KX)?.privateKey, 'MINE');
  assert.equal(JSON.stringify(cloud.payload).includes('MINE'), false, 'nothing left');
  // A later round without the answer asks again (no personal content in the project).
  assert.ok(isQuestion(await outcome(other.round('manual')), 'idCollision'));
  // The answer again, the apply works: kept as a personal copy, then listed by the round's commit.
  const result = await other.round('manual', { teamKeepCollisions: { groupPath: TEAM } });
  assert.equal(result.status, 'pulled');
  assert.ok(otherSpace.members.keys.includes(KX));
  assert.equal(keyIn(other.vault, copyId('personal', KX))?.privateKey, 'MINE');
  assert.equal(JSON.stringify(cloud.payload).includes('MINE'), false);
});

// ---------------------------------------------------------------------------
// A8 live4-2: rejoining after «Покинуть проект» — N5 and 3.4а in one round
// ---------------------------------------------------------------------------

/**
 * The «answer» path of a project page (handleSyncNow): manual rounds with the
 * chain of N5 and 3.4а answers, tied to the vault the round that asked saw (g8-3).
 */
const pageRounds = (device: Device) => {
  let chain: ProjectRoundAnswerChain | null = null;
  return async (given?: RoundExtra): Promise<unknown> => {
    const askedOn = device.vault;
    const options = withChainedRoundAnswers(chain, given, askedOn);
    chain = null;
    try {
      return await device.round('manual', options);
    } catch (error) {
      chain = nextProjectRoundAnswerChain(options, error, askedOn);
      return error;
    }
  };
};

/**
 * «other» left the project and comes back: the others edited the project
 * meanwhile; here h1 was changed (its own version, N5) and KX is a personal
 * key with other content (3.4а).
 */
async function rejoinWithBothQuestions(groupPath: string | null) {
  const { owner, cloud } = await listedPair();
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, label: 'edited by the owner' } : item)) };
  assert.equal((await owner.round()).status, 'pushed');
  const other = new Device('other', cloud, vault({
    hosts: [host('h1', TEAM, { identityFileId: 'k-host', port: 2299 }), host('mine', 'Private', { identityFileId: KX })],
    keys: [key('k-host'), key(KX, { label: 'my own deploy', privateKey: 'MINE' })],
    customGroups: [TEAM, 'Private'],
  }), { groupPath });
  const space = listByProject(other);
  return { owner, cloud, other, space };
}

const assertBothApplied = async (run: { cloud: Cloud; other: Device; space: FakeSpace }, answer: 'merge' | 'take') => {
  const { cloud, other, space } = run;
  assert.equal(other.applies, 1, 'exactly one apply');
  assert.equal(keyIn(other.vault, copyId('personal', KX))?.privateKey, 'MINE', '3.4а: mine is kept as a personal copy');
  assert.equal(keyIn(other.vault, KX)?.privateKey, `PRIVATE-${KX}`, 'the id takes the project version');
  assert.equal(hostById(other.vault, 'mine')?.identityFileId, copyId('personal', KX), 'the personal host uses the copy');
  assert.ok(space.members.keys.includes(KX));
  assert.equal(JSON.stringify(cloud.payload).includes('MINE'), false, 'my personal key never reaches the file');
  if (answer === 'merge') {
    // «Объединить»: shared and agreed (P3 decides h1 as a merge without an agreed base does).
    assert.ok(hostById(cloud.payload as never, 'h1'));
    assert.deepEqual([other.agreement.groupPath, other.agreement.agreed], [TEAM, true], 'the group is agreed now');
  } else {
    assert.equal(hostById(other.vault, 'h1')?.port, undefined, '«Взять версию проекта»: the project version of h1 here');
    assert.equal(hostById(other.vault, 'h1')?.label, 'edited by the owner');
    assert.equal(hostById(cloud.payload as never, 'h1')?.port, undefined, 'and nothing of mine went out');
  }
  const after = await outcome(other.round('manual'));
  assert.ok(!(after instanceof TeamSyncSkippedError), `no further question (got ${JSON.stringify(after)})`);
};

for (const answer of ['merge', 'take'] as const) {
  test(`A8 live4-2: rejoin («Войти вручную») → N5 → «${answer === 'merge' ? 'Объединить' : 'Взять версию проекта'}» → 3.4а → «Взять версию проекта, мой — личной копией»: one round applies both, no further question`, async () => {
    const run = await rejoinWithBothQuestions(null);
    const { other } = run;
    const page = pageRounds(other);
    assert.ok(isQuestion(await page()), 'N5 first (the join)');
    // The page: «Объединить» picks the group first (commitGroupChange); «Взять версию проекта» answers as it is.
    if (answer === 'merge') other.config = { groupPath: TEAM, joinDisabled: false };
    const second = await page(answer === 'merge' ? { teamMerge: { groupPath: TEAM } } : { teamTake: { groupPath: TEAM } });
    assert.ok(isQuestion(second, 'idCollision'), `then 3.4а (got ${JSON.stringify(second)})`);
    assert.equal(other.applies, 0, 'nothing applied yet');
    const third = await page({ teamKeepCollisions: { groupPath: TEAM } });
    assert.ok(!(third instanceof Error), `applied, not N5 again (got ${third instanceof Error ? third.message : JSON.stringify(third)})`);
    await assertBothApplied(run, answer);
  });

  test(`A8 live4-2: the group picked, 3.4а first → «мой — личной копией» → N5 → «${answer === 'merge' ? 'Объединить' : 'Взять версию проекта'}»: one round applies both`, async () => {
    const run = await rejoinWithBothQuestions(TEAM);
    const { other } = run;
    const page = pageRounds(other);
    assert.ok(isQuestion(await page(), 'idCollision'), '3.4а first');
    assert.ok(isQuestion(await page({ teamKeepCollisions: { groupPath: TEAM } })), 'then N5');
    assert.equal(other.applies, 0, 'nothing applied yet');
    const third = await page(answer === 'merge' ? { teamMerge: { groupPath: TEAM } } : { teamTake: { groupPath: TEAM } });
    assert.ok(!(third instanceof Error), `applied, not 3.4а again (got ${third instanceof Error ? third.message : JSON.stringify(third)})`);
    await assertBothApplied(run, answer);
  });
}

test('A8 live4-2: the chain carries only the other question\'s answer of the same group, and ends with any other outcome', () => {
  const asked = (reason: string) => new TeamSyncSkippedError(reason as never);
  const merge = { teamMerge: { groupPath: TEAM } };
  const keep = { teamKeepCollisions: { groupPath: TEAM } };
  const chain = nextProjectRoundAnswerChain(merge, asked('idCollision'));
  assert.deepEqual(withChainedRoundAnswers(chain, keep), { ...merge, ...keep }, 'N5 into 3.4а');
  assert.deepEqual(withChainedRoundAnswers(nextProjectRoundAnswerChain(keep, asked('joinNeedsConfirmation')), merge), { ...keep, ...merge }, '3.4а into N5');
  assert.deepEqual(withChainedRoundAnswers(chain, { teamKeepCollisions: { groupPath: 'Other' } }), { teamKeepCollisions: { groupPath: 'Other' } }, 'another group: nothing carried');
  assert.equal(withChainedRoundAnswers(chain, undefined), undefined, 'a plain «Синхронизировать» carries nothing');
  assert.deepEqual(withChainedRoundAnswers(chain, { teamTake: { groupPath: TEAM } }), { teamTake: { groupPath: TEAM } }, 'an N5 answer never carries another N5 answer');
  assert.deepEqual(withChainedRoundAnswers(chain, { teamForeign: { groupPath: TEAM, action: 'unlink' } } as never), { teamForeign: { groupPath: TEAM, action: 'unlink' } }, 'other answers: as they are');
  assert.equal(nextProjectRoundAnswerChain(merge, asked('foreignCredentials')), null, 'another question ends the chain');
  assert.equal(nextProjectRoundAnswerChain(merge, new Error('network')), null, 'an error ends it');
  assert.equal(nextProjectRoundAnswerChain(undefined, asked('idCollision')), null, 'a round without these answers starts none');
});

test('a8b g8-3: the chain holds only while this device\'s vault is the one the round that asked saw', () => {
  const asked = (reason: string) => new TeamSyncSkippedError(reason as never);
  const take = { teamTake: { groupPath: TEAM } };
  const keep = { teamKeepCollisions: { groupPath: TEAM } };
  const seen = vault({ hosts: [host('h1', TEAM)] });
  const chain = nextProjectRoundAnswerChain(take, asked('idCollision'), seen);
  assert.deepEqual(withChainedRoundAnswers(chain, keep, seen), { ...take, ...keep }, 'the same vault: carried');
  assert.deepEqual(withChainedRoundAnswers(chain, keep, clone(seen)), { ...take, ...keep }, 'the same content: carried');
  const edited = { ...seen, hosts: [host('h1', TEAM, { port: 2400 })] };
  assert.deepEqual(withChainedRoundAnswers(chain, keep, edited), keep, 'an edit since: nothing carried');
  assert.deepEqual(withChainedRoundAnswers(chain, keep), keep, 'no vault to compare: nothing carried');
});

test('a8b g8-3: N5 «Взять версию проекта» → 3.4а, then an edit of the project host → the 3.4а answer does not take the project version over the edit: N5 is asked again', async () => {
  const { other } = await rejoinWithBothQuestions(null);
  const page = pageRounds(other);
  assert.ok(isQuestion(await page()), 'N5 first (the join)');
  assert.ok(isQuestion(await page({ teamTake: { groupPath: TEAM } }), 'idCollision'), 'then 3.4а');
  // Before answering 3.4а the user edits h1 here.
  other.vault = { ...other.vault, hosts: other.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2400 } : item)) };
  const third = await page({ teamKeepCollisions: { groupPath: TEAM } });
  assert.ok(isQuestion(third), `N5 again: the earlier answer was for another vault (got ${third instanceof Error ? third.message : JSON.stringify(third)})`);
  assert.equal(other.applies, 0, 'nothing applied');
  assert.equal(hostById(other.vault, 'h1')?.port, 2400, 'the edit stays');
});

test('a8b f1: rejoin → N5 «Объединить» → 3.4а: an edit of a project host made while out (no base knows it) is kept as a personal copy in «<группа>_mine», with a notice; the project version stays, nothing personal goes out', async () => {
  const { owner, cloud, other } = await rejoinWithBothQuestions(null);
  const page = pageRounds(other);
  assert.ok(isQuestion(await page()), 'N5 first (the join)');
  other.config = { groupPath: TEAM, joinDisabled: false };
  assert.ok(isQuestion(await page({ teamMerge: { groupPath: TEAM } }), 'idCollision'), 'then 3.4а');
  const result = await page({ teamKeepCollisions: { groupPath: TEAM } }) as TeamSyncRunResult;
  assert.equal(result.status, 'pulled');
  // P3: no base knows h1 — the project's version.
  assert.equal(hostById(other.vault, 'h1')?.label, 'edited by the owner');
  assert.equal(hostById(other.vault, 'h1')?.port, undefined);
  // This device's version is not lost: a personal copy outside the project group.
  const mine = host('h1', TEAM, { identityFileId: 'k-host', port: 2299 });
  const copy = copyId('personal', `kept:hosts:h1:${projectItemHash('hosts', mine)}`);
  assert.deepEqual(result.keptAsPersonal, {
    group: `${TEAM}_mine`,
    items: [{ kind: 'hosts', id: 'h1', label: 'h1', copyId: copy }],
  });
  const kept = hostById(other.vault, copy);
  assert.equal(kept?.port, 2299, 'the edit made while out is kept');
  assert.equal(kept?.group, `${TEAM}_mine`);
  assert.ok(other.vault.customGroups?.includes(`${TEAM}_mine`));
  // The notice (both pages describe the result this way).
  const message = describeTeamSyncRunResult(result);
  assert.equal(message.key, 'teamSync.result.withKeptPersonal');
  assert.equal(message.values?.group, `${TEAM}_mine`);
  assert.deepEqual(message.valueLists?.items, [{ key: 'teamSync.result.keptPersonalItem', values: { label: 'h1' } }]);
  // The copy is personal: never in the file, not kept again, no question.
  const after = await outcome(other.round('manual'));
  assert.ok(!(after instanceof Error), `no question (got ${after instanceof Error ? after.message : JSON.stringify(after)})`);
  assert.equal((after as TeamSyncRunResult).keptAsPersonal, undefined, 'kept once');
  assert.equal(other.vault.hosts.filter((item) => item.group === `${TEAM}_mine`).length, 1);
  assert.equal(hostById(cloud.payload as never, copy), undefined);
  assert.equal((cloud.payload?.hosts ?? []).some((item) => item.port === 2299 || item.group !== TEAM), false, 'the personal copy never reaches the file');
  await owner.round();
  assert.equal(hostById(owner.vault, copy), undefined, 'nothing of it at the owner');
  assert.equal(hostById(owner.vault, 'h1')?.label, 'edited by the owner', "the owner's edit is not lost either");
});

test('a8b f1: Freedom before migration_v1 (the 1.0.0 rules) keeps the 1.0.0 behaviour: «Объединить» without a base takes the team version, no copy is made', async () => {
  const cloud = newCloud();
  const owner = new Device('owner', cloud, vault({ hosts: [host('h1', TEAM)] }));
  assert.equal((await owner.round()).status, 'pushed');
  owner.vault = { ...owner.vault, hosts: [{ ...host('h1', TEAM), label: 'edited by the owner' }] };
  assert.equal((await owner.round()).status, 'pushed');
  const ivan = new Device('ivan', cloud, vault({ hosts: [host('h1', TEAM, { port: 2299 })] }));
  assert.ok(isQuestion(await outcome(ivan.round('manual'))));
  const result = await ivan.round('manual', { teamMerge: { groupPath: TEAM } });
  assert.equal(result.keptAsPersonal, undefined);
  assert.equal(hostById(ivan.vault, 'h1')?.label, 'edited by the owner');
  assert.deepEqual(ivan.vault.hosts.map((item) => item.id), ['h1'], 'no copy');
  assert.deepEqual(ivan.vault.customGroups, [TEAM]);
});

test('A2d (3.6 п. 6, after the pull): a teammate pushed, then a personal key went on a project host here → skipped before anything of the pull is applied or sent; «Добавить в проект» then pulls and pushes', async () => {
  const { owner, ivan, cloud, ownerSpace } = await listedPair();
  // Ivan edits h1 and pushes: the owner's next round pulls.
  ivan.vault = { ...ivan.vault, hosts: ivan.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2222 } : item)) };
  assert.equal((await ivan.round()).status, 'pushed');
  // The owner adds a project host on a personal key.
  owner.vault = {
    ...owner.vault,
    keys: [...owner.vault.keys, key('k-mine', { label: 'mine', privateKey: 'PERSONAL-SECRET' })],
    hosts: [...owner.vault.hosts, host('h-new', TEAM, { identityFileId: 'k-mine' })],
  };
  const uploads = cloud.uploads;
  const applies = owner.applies;
  assert.deepEqual(await owner.round(), { status: 'skipped', reason: 'foreignCredentials' });
  assert.equal(cloud.uploads, uploads, 'nothing sent');
  assert.equal(owner.applies, applies, 'nothing applied');
  assert.equal(hostById(owner.vault, 'h1')?.port, undefined, 'Ivan\'s edit is not applied here yet');
  assert.equal(JSON.stringify(cloud.payload).includes('PERSONAL-SECRET'), false, 'the personal secret never left');
  assert.equal(hostById(cloud.payload as never, 'h-new'), undefined);
  // «Добавить в проект»: the pull is applied, the copy goes out with the new host.
  const result = await owner.round('manual', { teamForeign: { groupPath: TEAM, action: 'addToProject' } });
  assert.equal(result.status, 'pulled');
  assert.equal(result.pushedAfterPull, true);
  const copy = projectCopyId('team', 'k-mine', projectItemHash('keys', key('k-mine', { label: 'mine', privateKey: 'PERSONAL-SECRET' })));
  assert.equal(hostById(owner.vault, 'h1')?.port, 2222, 'Ivan\'s edit is applied');
  assert.equal(hostById(owner.vault, 'h-new')?.identityFileId, copy);
  assert.equal(hostById(cloud.payload as never, 'h-new')?.identityFileId, copy);
  assert.equal(keyIn(cloud.payload, 'k-mine'), undefined, 'the personal key itself never leaves');
  assert.ok(ownerSpace.members.keys.includes(copy));
  assert.equal(hostById(cloud.payload as never, 'h1')?.port, 2222, 'and Ivan\'s edit stays in the file');
});

// ---------------------------------------------------------------------------
// A2 review fixes (slice-round): 3.4a never heals the file's version from the
// personal item (leak-3); a merged newer file never brings a personal id
// (leak-4)
// ---------------------------------------------------------------------------

test('leak-3 (3.4a): «Взять версию проекта, мой — личной копией» when the file\'s key secret is unreadable here — this device\'s personal private key never becomes the project version or reaches the file', async () => {
  const { cloud } = await listedPair();
  // An old build of a teammate left device-bound ciphertext for KX in the file.
  cloud.payload = { ...cloud.payload!, keys: cloud.payload!.keys.map((item) => (item.id === KX ? { ...item, privateKey: ENC } : item)) };
  cloud.version += 1;
  const other = new Device('other', cloud, vault({
    hosts: [host('mine', 'Private', { identityFileId: KX })],
    keys: [key(KX, { label: 'my own deploy', privateKey: 'OWNER-PERSONAL-SECRET' })],
    customGroups: [TEAM, 'Private'],
  }));
  listByProject(other);
  assert.ok(isQuestion(await outcome(other.round('manual')), 'idCollision'));
  await outcome(other.round('manual', { teamKeepCollisions: { groupPath: TEAM } }));
  assert.equal(keyIn(other.vault, copyId('personal', KX))?.privateKey, 'OWNER-PERSONAL-SECRET', 'mine is kept as a personal copy');
  assert.notEqual(keyIn(other.vault, KX)?.privateKey, 'OWNER-PERSONAL-SECRET', 'the project id never gets my personal secret');
  assert.equal(JSON.stringify(cloud.payload).includes('OWNER-PERSONAL-SECRET'), false, 'my personal secret never reaches the file');
});

test('leak-3 (3.4a): the same for an identity whose password in the file is unreadable here', async () => {
  const cloud = newCloud();
  const ID = 'id-x';
  const owner = new Device('owner', cloud, vault({
    hosts: [host('h1', TEAM, { identityId: ID } as Partial<Host>)],
    identities: [{ id: ID, label: 'ivan login', username: 'ivan', password: 'IVAN-PASS', authMethod: 'password', created: 1 } as Identity],
  }));
  listByProject(owner, { identities: [ID] });
  assert.equal((await owner.round()).status, 'pushed');
  cloud.payload = {
    ...cloud.payload!,
    identities: (cloud.payload!.identities ?? []).map((item) => (item.id === ID ? { ...item, password: ENC } : item)),
  };
  cloud.version += 1;
  const other = new Device('other', cloud, vault({
    hosts: [host('mine', 'Private', { identityId: ID } as Partial<Host>)],
    identities: [{ id: ID, label: 'my login', username: 'me', password: 'OWNER-PERSONAL-PASSWORD', authMethod: 'password', created: 1 } as Identity],
    customGroups: [TEAM, 'Private'],
  }));
  listByProject(other);
  assert.ok(isQuestion(await outcome(other.round('manual')), 'idCollision'));
  await outcome(other.round('manual', { teamKeepCollisions: { groupPath: TEAM } }));
  const copy = (other.vault.identities ?? []).find((item) => item.id === copyId('personal', ID));
  assert.equal(copy?.password, 'OWNER-PERSONAL-PASSWORD', 'mine is kept as a personal copy');
  assert.notEqual((other.vault.identities ?? []).find((item) => item.id === ID)?.password, 'OWNER-PERSONAL-PASSWORD');
  assert.equal(JSON.stringify(cloud.payload).includes('OWNER-PERSONAL-PASSWORD'), false, 'my personal password never reaches the file');
});

/** The owner holds a personal key 'k-p' (a personal host uses it). */
const withPersonalKp = (device: Device) => {
  device.vault = {
    ...device.vault,
    keys: [...device.vault.keys, key('k-p', { label: 'my personal', privateKey: 'MINE' })],
    hosts: [...device.vault.hosts, host('mine', 'Private', { identityFileId: 'k-p' })],
    customGroups: [...new Set([...device.vault.customGroups, 'Private'])],
  };
};
/** Ivan lists his own 'k-p' (other content) on a new Freedom host and uploads it. */
const ivanSharesKp = async (ivan: Device, ivanSpace: FakeSpace, push: () => Promise<TeamSyncRunResult>) => {
  ivan.vault = {
    ...ivan.vault,
    keys: [...ivan.vault.keys, key('k-p', { label: 'ivans', privateKey: 'IVANS' })],
    hosts: [...ivan.vault.hosts, host('h2', TEAM, { identityFileId: 'k-p' })],
  };
  ivanSpace.members.keys.push('k-p');
  assert.equal((await push()).status, 'pushed');
};
/** Ivan's upload lands between the owner's inspect and his upload (the manager merges). */
const raceOnce = (owner: Device, ivan: Device, ivanSpace: FakeSpace) => {
  const realSync = owner.manager.syncAllProviders.bind(owner.manager);
  owner.manager.syncAllProviders = async (payload, opts) => {
    owner.manager.syncAllProviders = realSync;
    await ivanSharesKp(ivan, ivanSpace, () => ivan.roundElsewhere());
    return realSync(payload, opts);
  };
};

test('leak-4 control: without a race the inspect-time check asks (idCollision) and the personal key stays', async () => {
  const { owner, ivan, cloud, ivanSpace, ownerSpace } = await listedPair();
  withPersonalKp(owner);
  await ivanSharesKp(ivan, ivanSpace, () => ivan.round());
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2200 } : item));
  assert.ok(isQuestion(await outcome(owner.round('manual')), 'idCollision'));
  assert.equal(keyIn(owner.vault, 'k-p')?.privateKey, 'MINE');
  assert.equal(ownerSpace.members.keys.includes('k-p'), false);
  assert.equal(JSON.stringify(cloud.payload).includes('MINE'), false);
});

test('leak-4 (3.4 / 3.4a at upload time): a teammate\'s upload between inspect and upload brings an id personal here — nothing leaves, nothing is applied or listed; the next round asks, and 3.4a then works', async () => {
  const { owner, ivan, cloud, ivanSpace, ownerSpace } = await listedPair();
  withPersonalKp(owner);
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2200 } : item));
  raceOnce(owner, ivan, ivanSpace);
  const applies = owner.applies;
  const uploads = cloud.uploads;
  await assert.rejects(owner.round('manual'), { name: 'ProjectForeignItemError' });
  assert.equal(cloud.uploads, uploads + 1, 'only Ivan\'s upload');
  assert.equal(owner.applies, applies, 'nothing applied here');
  assert.equal(keyIn(owner.vault, 'k-p')?.privateKey, 'MINE', 'the personal key is never overwritten');
  assert.equal(ownerSpace.members.keys.includes('k-p'), false, 'and never listed');
  assert.equal(keyIn(owner.base, 'k-p'), undefined, 'the stored base never holds it');
  assert.deepEqual(owner.syncCalls.at(-1), { refuseMergedIds: { keys: ['k-p'], identities: [], proxyProfiles: [] } });
  // The next round inspects the newer file and asks; nothing leaves.
  assert.ok(isQuestion(await outcome(owner.round('manual')), 'idCollision'));
  assert.equal(cloud.uploads, uploads + 1);
  // 3.4a: mine as a personal copy, the id takes the project version, the owner's edit goes out.
  const answered = await owner.round('manual', { teamKeepCollisions: { groupPath: TEAM } });
  assert.equal(answered.status, 'pulled');
  assert.equal(keyIn(owner.vault, copyId('personal', 'k-p'))?.privateKey, 'MINE');
  assert.equal(hostById(owner.vault, 'mine')?.identityFileId, copyId('personal', 'k-p'));
  assert.equal(keyIn(owner.vault, 'k-p')?.privateKey, 'IVANS');
  assert.ok(hostById(owner.vault, 'h2'));
  assert.equal(hostById(cloud.payload as never, 'h1')?.port, 2200, 'the owner\'s edit went out');
  assert.equal(JSON.stringify(cloud.payload).includes('MINE'), false, 'the personal key never left');
  assert.equal((await owner.round()).status, 'unchanged');
});

for (const failure of ['staleData', 'backup'] as const) {
  test(`leak-4 (${failure}): the same race, and the apply after the upload would be refused — the personal key still never reaches the file`, async () => {
    const { owner, ivan, cloud, ivanSpace } = await listedPair();
    withPersonalKp(owner);
    owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2200 } : item));
    raceOnce(owner, ivan, ivanSpace);
    let refuse = true;
    const run = () => runTeamSyncWith({
      trigger: 'auto',
      getLocalData: () => owner.vault,
      applyResult: async (result: TeamSyncApplyResult) => {
        if (refuse) {
          refuse = false;
          const error = new Error(failure === 'staleData' ? 'The vault changed meanwhile' : 'Protective backup failed');
          if (failure === 'staleData') error.name = 'VaultDataChangedError';
          throw error;
        }
        owner.vault = clone(result);
      },
    }, owner.env);
    for (let index = 0; index < 3; index += 1) await outcome(run());
    assert.equal(JSON.stringify(cloud.payload).includes('MINE'), false, 'the personal key never reaches the project file');
    assert.equal(keyIn(owner.vault, 'k-p')?.privateKey, 'MINE');
  });
}

test('leak-4: no id held outside the project → the upload options are unchanged; the 1.0.0 rules never pass them', async () => {
  const { owner } = await listedPair();
  owner.vault.hosts = owner.vault.hosts.map((item) => (item.id === 'h1' ? { ...item, port: 2200 } : item));
  assert.equal((await owner.round()).status, 'pushed');
  assert.equal(owner.syncCalls.at(-1), undefined);
  const { owner: legacy } = await syncedPair({ hosts: [host('t1', TEAM)], keys: [] });
  legacy.vault = { ...legacy.vault, keys: [key('k-personal')], hosts: [...legacy.vault.hosts, host('t2', TEAM)] };
  assert.equal((await legacy.round()).status, 'pushed');
  assert.equal(legacy.syncCalls.at(-1), undefined);
});

test('MB-6: viewer with teamTake moves new own host (with personal copy of project key) to <group>_mine and unlists new key, then pulls', async () => {
  const { owner, ivan, cloud, ownerSpace, ivanSpace } = await listedPair();
  // Owner adds k-proj and h1 using k-proj.
  ownerSpace.members.keys.push('k-proj');
  owner.vault = {
    ...owner.vault,
    keys: [...owner.vault.keys, key('k-proj', { label: 'proj', privateKey: 'PROJ-SEC' })],
    hosts: owner.vault.hosts.map((h) => (h.id === 'h1' ? { ...h, port: 2201, identityFileId: 'k-proj' } : h)),
  };
  await owner.round();

  // Ivan had h1 changed, added new host h3 using k-proj, and added new key k-new; then became viewer and clicked «Вернуть версию сервера».
  ivan.manager.isReadOnly = () => true;
  ivan.env.writeAgreement({ ...ivan.env.readAgreement(), groupPath: TEAM, agreed: false, mergeConfirmed: false });
  ivan.vault = {
    ...ivan.vault,
    keys: [...ivan.vault.keys, key('k-proj', { label: 'proj', privateKey: 'PROJ-SEC' }), key('k-new', { label: 'new', privateKey: 'NEW-SEC' })],
    hosts: [
      ...ivan.vault.hosts.map((h) => (h.id === 'h1' ? { ...h, port: 2202, identityFileId: 'k-proj' } : h)),
      host('h3', TEAM, { identityFileId: 'k-proj' }),
    ],
  };
  ivanSpace.members.keys.push('k-proj', 'k-new');

  const res = await ivan.round('manual', { teamTake: { groupPath: TEAM } });
  assert.equal(res.status, 'pulled');
  assert.equal(hostById(ivan.vault, 'h1')?.port, 2201, 'h1 took server version');
  const h3 = hostById(ivan.vault, 'h3');
  assert.equal(h3?.group, `${TEAM}_mine`, 'new host moved to <group>_mine');
  assert.notEqual(h3?.identityFileId, 'k-proj', 'h3 uses personal copy of project key');
  assert.ok(ivan.vault.keys.some((k) => k.id === h3?.identityFileId && k.privateKey === 'PROJ-SEC'));
  assert.equal(ivanSpace.members.keys.includes('k-new'), false, 'k-new unlisted from project');
  assert.ok(res.keptAsPersonal?.items.some((item) => item.id === 'h3'));
  assert.ok(res.keptAsPersonal?.items.some((item) => item.id === 'k-new'));

  // Next round pulls new changes from owner without stopping on joinNeedsConfirmation.
  owner.vault = { ...owner.vault, hosts: owner.vault.hosts.map((h) => (h.id === 'h1' ? { ...h, label: 'updated' } : h)) };
  await owner.round();
  const next = await ivan.round();
  assert.equal(next.status, 'pulled');
  assert.equal(hostById(ivan.vault, 'h1')?.label, 'updated');
  assert.equal(cloud.payload?.hosts.some((h) => h.id === 'h3'), false);
});

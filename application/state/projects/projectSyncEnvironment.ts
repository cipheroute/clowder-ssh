/**
 * The environment of one project's sync round (fork: Clowder projects,
 * docs/clowder/projects-design.md 5.2, 10.2 A1d).
 *
 * Every project runs the same round (`runTeamSyncRound`, teamSyncRound.ts)
 * under the one round lock (`netcatty-team-sync-round`). The environment
 * hands the round that project's manager, config, agreement record and
 * session password; the restore epoch is shared by all projects. Freedom
 * (`team`) gets exactly the 1.0.0 functions.
 *
 * Every round also passes through the vault replace tracking (3.23): its
 * applies carry a compare-and-set check and the backup scope of the project.
 * A2b: the round's slice rules — by the project's list once it is in force
 * (`teamSliceRules.ts`; Freedom keeps the 1.0.0 slice by references until
 * its `migration_v1`). A2c: Freedom's round runs its migration step
 * (`projectMigration.ts`, 6.1 M1–M3). A2e: every round gets the project's
 * marks «пришло с другого устройства» (`projectOtherDevice.ts`, 3.22).
 * Fork (clowder server, B4, 5.4): a server project runs the same round
 * through its own manager (`serverProjectManager.ts`) with rule K for items
 * changed on both sides; its round needs this device's session on its server.
 * B4 review: the kept versions of rule K are stored before the round's apply
 * (DL-5); after an apply that landed, those of items gone from the vault go
 * (LEAK-2).
 */

import {
  findClowderProjectEntry,
  FREEDOM_PROJECT_ID,
  listClowderSyncProjects,
  type ClowderProjectId,
  type ClowderProjectsRegistry,
} from '../../../domain/clowderProjects';
import { resolveSyncVault, type SyncVaultChannel, type SyncVaultChannelId } from '../../../domain/syncVault';
import {
  STORAGE_KEY_HOSTS,
  STORAGE_KEY_VAULT_RESTORE_IN_PROGRESS_UNTIL,
} from '../../../infrastructure/config/storageKeys';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';
import { getCloudSyncManager, type CloudSyncManager } from '../../../infrastructure/services/CloudSyncManager';
import { netcattyBridge } from '../../../infrastructure/services/netcattyBridge';
import { readTeamSyncRestoreEpoch } from '../../../infrastructure/services/teamSyncConfig';
import { readInterruptedVaultApply } from '../../localVaultBackups';
import {
  runTeamKeyRotationPushWith,
  runTeamSyncWith,
  TeamSyncSkippedError,
  type TeamSyncRoundEnvironment,
  type TeamSyncRoundManager,
  type TeamSyncRunOptions,
  type TeamSyncRunResult,
} from '../teamSyncRound';
// A2c: Freedom's migration (6.1 M1–M3).
import { clearStaleFreedomProjectSpace, createFreedomMigrationStep } from './projectMigration';
// A2e: the marks «пришло с другого устройства» of the project (3.22).
import { createProjectMarksAccess } from './projectOtherDevice';
// Fork fix (live-2): the question a round stops at stays visible after automatic rounds (3.6 п. 6, 7.4).
import { withProjectRoundQuestion } from './projectRoundQuestion';
import { readLocalClowderProjectsRegistry, resolveLocalSyncVaultChannel } from './projectSyncChannels';
import { projectTeamSyncStateFor } from './projectTeamSyncState';
import { teamSliceRulesForChannel } from './teamSliceRules';
import { createVaultReplaceTracker } from './vaultReplace';
// A3a (3.21): a project file for a newer format or another project is never applied.
// 1.2 A6 (7.7): the edits of this device another member's upload replaced.
import { checkProjectFileMeta, projectMetaItems, takeProjectReplacedEdits } from './projectMeta';
// 1.2 A6 (7.7): the notices of a round about who changed what go to the window that ran it.
import { dispatchProjectWhoNotices } from './projectWhoChanged';
// A3a (6.4): an older version ran since the last start → every project's next round is a union.
import { ensureOlderRunHandledBeforeRound, noteClowderLastRun } from './clowderLastRun';
// A3b (3.13): the removal journal of the project and what a round tells about removals.
import { createProjectRemovalsAccess, dispatchProjectRemovalNotices, readProjectRemovals } from './projectRemovals';
// A4 (3.2): the group of the project file against the other projects here.
import { checkRoundProjectGroups } from './projectGroupChecks';
// Fork (clowder server, B4): a server project's manager, rule K and the kept conflicts.
import { SERVER_ENTITY_KINDS } from '../../../domain/clowderServer/projectItems';
import { createServerItemMerge, type ItemFieldConflict } from '../../../domain/clowderServer/ruleK';
import { normalizeTeamGroupPath, type TeamSyncApplyResult, type TeamSyncLocalData } from '../../../domain/teamSync';
import { getServerProjectManager } from './serverProjectManager';
import { addServerProjectConflicts, pruneServerProjectConflicts } from './serverProjectConflicts';

/** A local restore is applying (the cross-window marker of the vault restore). */
export function isRestoreInProgress(): boolean {
  const until = localStorageAdapter.readNumber(STORAGE_KEY_VAULT_RESTORE_IN_PROGRESS_UNTIL);
  return typeof until === 'number' && until > Date.now();
}

/** True when the persisted vault has hosts (a loaded window never shows none). */
export function hasPersistedHosts(): boolean {
  const stored = localStorageAdapter.read<unknown>(STORAGE_KEY_HOSTS);
  return Array.isArray(stored) && stored.length > 0;
}

/** Unlock a project manager with the channel's session password shared by main. */
async function ensureProjectUnlocked(manager: TeamSyncRoundManager, channel: SyncVaultChannel): Promise<boolean> {
  const projectManager = manager as CloudSyncManager;
  const state = projectManager.getState();
  if (state.securityState === 'UNLOCKED') return true;
  if (state.securityState === 'NO_KEY') return false;
  const bridge = netcattyBridge.get();
  // Freedom: 'team', as in 1.0.0; a `p…` project: its local id (A1b).
  const vaultArg = channel.passwordIpcVaultArg as SyncVaultChannelId;
  const password = await bridge?.cloudSyncGetSessionPassword?.(vaultArg);
  if (!password) return false;
  const ok = await projectManager.unlock(password);
  if (!ok) void bridge?.cloudSyncClearSessionPassword?.(vaultArg);
  return ok;
}

/**
 * Fork (clowder server, B4): the round manager of a project channel — a
 * server project's own, else the channel's cloud sync manager.
 */
export function projectRoundManager(channel: SyncVaultChannel): TeamSyncRoundManager & {
  subscribeToStateChanges(callback: () => void): () => void;
} {
  return channel.server ? getServerProjectManager(channel) : getCloudSyncManager(channel.id);
}

/** Fork (clowder server, B4): a server project's round needs this device's session on its server. */
async function ensureServerSession(channel: SyncVaultChannel): Promise<boolean> {
  const list = await netcattyBridge.get()?.clowderServerList?.();
  // The app is locked: the round waits like a locked project (no question about the server).
  if (list && 'error' in list && list.error.code === 'app_locked') return false;
  const account = list?.ok ? list.accounts.find((entry) => entry.serverId === channel.server?.serverId) : undefined;
  if (!account || account.needsLogin) throw new TeamSyncSkippedError('serverNeedsLogin');
  return true;
}

/** The project channel `projectId` names here, or throws (unknown id, personal). */
export function resolveProjectSyncChannel(projectId: unknown): SyncVaultChannel {
  const channel = resolveLocalSyncVaultChannel(projectId);
  if (channel.kind !== 'project') throw new Error('The personal vault is not a project');
  return channel;
}

/**
 * A4 (3.17): false when the `p…` project of `channel` is no longer here (left
 * while its round waited for the lock; the registry unreadable now). Freedom
 * never depends on the registry (1.0.0: after its leave the config says
 * «Не выбрана»).
 */
function isProjectStillHere(channel: SyncVaultChannel): boolean {
  if (channel.isFreedom) return true;
  try {
    resolveLocalSyncVaultChannel(channel.id);
    return true;
  } catch {
    return false;
  }
}

/** True while the vault an apply left still has item (collection, key) (the project's own `paths`: always). */
function vaultHasItem(vault: TeamSyncApplyResult | TeamSyncLocalData, collection: string, key: string): boolean {
  if (collection === 'groupConfigs') return (vault.groupConfigs ?? []).some((config) => normalizeTeamGroupPath(config.path) === key);
  if (collection === 'notes' || collection === 'portForwardingRules' || collection === 'knownHosts' || collection === 'sftpBookmarks') {
    const items = (vault as unknown as Record<string, unknown>)[collection];
    return Array.isArray(items) ? (items as Array<{ id?: unknown }>).some((item) => item?.id === key) : true;
  }
  if (!(SERVER_ENTITY_KINDS as readonly string[]).includes(collection)) return true;
  return ((vault[collection as (typeof SERVER_ENTITY_KINDS)[number]] ?? []) as Array<{ id?: unknown }>).some((item) => item?.id === key);
}

/**
 * Fork (clowder server, B4 review DL-5): rule K of one round of a server
 * project. The pull only collects the kept versions; they are stored right
 * before the round's apply (`beforeApply`), and a write that fails stops the
 * round with nothing applied (`ProjectStateWriteError`): no version of this
 * device is lost. After an apply that landed (`afterApply`), the kept
 * versions of items that vault no longer has go (LEAK-2; one only moved out
 * of the project here goes with its answer, which sends nothing).
 */
function serverRoundMerge(channel: SyncVaultChannel): Pick<TeamSyncRoundEnvironment, 'itemMerge' | 'beforeApply' | 'afterApply'> {
  let kept: ItemFieldConflict[] = [];
  return {
    itemMerge: createServerItemMerge((conflict) => kept.push(conflict)),
    beforeApply: async () => {
      if (kept.length === 0) return;
      await addServerProjectConflicts(channel.id, kept);
      kept = [];
    },
    afterApply: async (applied, context) => {
      try {
        const removed = readProjectRemovals(channel.id).entries;
        await pruneServerProjectConflicts(channel.id, (conflict) => {
          if (vaultHasItem(applied, conflict.collection, conflict.key)) return 'keep';
          if (removed.some((entry) => entry.kind === conflict.collection && entry.id === conflict.key)) return 'drop';
          // RD-6: a teammate removed the item in the project (it was in `basedOn`, not in `applied`,
          // and not in our own removals journal) — keep the non-held card so «Оставить мою» can win.
          if (context?.basedOn && vaultHasItem(context.basedOn, conflict.collection, conflict.key)) {
            return conflict.held ? 'drop' : 'markRemoved';
          }
          return 'drop';
        });
      } catch (error) {
        console.warn('[Clowder server] The kept versions of a server project could not be tidied:', error);
      }
    },
  };
}

/** The real environment of a round of `channel` (manager, guards, config, agreement). */
export function createProjectSyncEnvironment(channel: SyncVaultChannel): TeamSyncRoundEnvironment {
  const state = projectTeamSyncStateFor(channel);
  return {
    manager: projectRoundManager(channel), // Fork (clowder server, B4)
    isRestoreInProgress,
    hasInterruptedApply: () => Boolean(readInterruptedVaultApply()),
    ensureUnlocked: (manager) => (channel.server ? ensureServerSession(channel) : ensureProjectUnlocked(manager, channel)),
    // A4 (3.17): a project left meanwhile reads as «Не выбрана»: the round stops before any read or write.
    readConfig: () => (isProjectStillHere(channel) ? state.readConfig() : { groupPath: null, joinDisabled: true }),
    adoptGroupPath: (groupPath) => state.setGroupPath(groupPath).groupPath,
    hasPersistedHosts,
    readAgreement: () => state.readAgreement(),
    writeAgreement: (next) => state.writeAgreement(next),
    // One restore epoch for every project (4.2).
    readRestoreEpoch: readTeamSyncRestoreEpoch,
    // A2b: by the project's list (3.19 P5-K); Freedom by references until migration_v1.
    sliceRules: () => teamSliceRulesForChannel(channel),
    // A2c: Freedom moves to projects after its pull (6.1 M1–M3); a `p…` project is by its list from the start.
    ...(channel.isFreedom ? { migrate: createFreedomMigrationStep() } : {}),
    // A2e (3.22): what came from another device of yours is held back or taken back from the file.
    otherDeviceMarks: () => createProjectMarksAccess(channel.id as ClowderProjectId, { releases: Boolean(channel.server) }),
    // A3a (3.21): `clowderMeta.format` above 2 or another `projectId`: nothing applied or sent.
    checkFileMeta: (payload) => checkProjectFileMeta(channel, payload),
    // A3b (3.13): the removal in the project (R4): the journal and the cached removal records.
    removals: () => createProjectRemovalsAccess(channel.id as ClowderProjectId, (channel.uid ?? channel.id) as ClowderProjectId),
    // A4 (3.2): a file of a group that is another project's here: nothing applied or sent, no question.
    checkFileGroup: (file, groupPath, renamedFrom) => checkRoundProjectGroups(channel.id, file, groupPath, renamedFrom),
    // 1.2 A6 (7.7): told only while this vault holds the version that replaced the edit.
    takeReplacedEdits: (data, groupPath) => {
      const items = projectMetaItems(teamSliceRulesForChannel(channel).slice(data, groupPath));
      return takeProjectReplacedEdits(
        channel.id as ClowderProjectId,
        (channel.uid ?? channel.id) as ClowderProjectId,
        (edit) => items.hash(`${edit.kind}:${edit.id}`) === edit.hash,
      );
    },
    // Fork (clowder server, B4, 6.2): an item changed here and on the server: rule K; a clash waits for the answer
    // (stored before the round's apply, DL-5).
    ...(channel.server ? serverRoundMerge(channel) : {}),
  };
}

/**
 * A3a (6.4): before every round, the run of an older version the start of
 * the main window found and could not handle yet is handled (every
 * project's agreement voided). Rounds compare nothing themselves: in the
 * Settings window, or later in a run of the app, what differs from the mark
 * is this version's own. A rejected round when it could not be handled.
 */
function checkLastRunBeforeRound(): Promise<never> | null {
  try {
    ensureOlderRunHandledBeforeRound();
    return null;
  } catch (error) {
    return Promise.reject(error);
  }
}

/** A3a (6.4): after every Freedom round, the mark of this version (its agreement and team file now). */
function noteLastRunAfterRound(channel: SyncVaultChannel): void {
  if (channel.isFreedom) noteClowderLastRun();
}

/**
 * The round options with vault replace tracking (3.23): what the round
 * reads is stamped, and each apply gets the compare-and-set check for the
 * data it was computed from, plus the backup scope of a `p…` project.
 */
export function withProjectApplyContext<O extends Pick<TeamSyncRunOptions, 'getLocalData' | 'applyResult'>>(
  options: O,
  channel: Pick<SyncVaultChannel, 'teamBackup'>,
): O {
  const tracker = createVaultReplaceTracker({ getLocalData: options.getLocalData });
  const scope = channel.teamBackup?.scope ?? null;
  return {
    ...options,
    getLocalData: tracker.getLocalData,
    applyResult: (result, context) => options.applyResult(result, {
      ...context,
      ...(context?.basedOn ? { compareAndSet: tracker.compareAndSetFor(context.basedOn) } : {}),
      ...(scope ? { backupScope: scope } : {}),
    }),
  };
}

/**
 * Fork (clowder server, B5, 5.4 п. 5): this account was removed from a
 * server project (403 `removed`): once the round let go of the lock, the
 * project goes here as «Покинуть проект» does — everything stays as personal
 * (a lying server deletes nothing); kept rule K versions wait for the person.
 */
function letRemovedProjectGo(channel: SyncVaultChannel): void {
  const entry = findClowderProjectEntry(readLocalClowderProjectsRegistry(), channel.id);
  const name = entry?.status === 'server' ? entry.project.name : channel.id;
  void import('../clowderServer/serverMembers')
    .then(({ letRemovedServerProjectGo }) => letRemovedServerProjectGo(channel.id as ClowderProjectId, name))
    .catch((error) => console.warn('[Clowder server] Could not let a removed project go:', error));
}

/** Fork (clowder server, B5): the round's answer as it was, after a removal from a server project lets it go. */
function afterServerRemoval(channel: SyncVaultChannel): [
  (result: TeamSyncRunResult) => TeamSyncRunResult,
  (error: unknown) => never,
] {
  return [
    (result) => {
      if (channel.server && result.status === 'skipped' && result.reason === 'serverProjectRemoved') letRemovedProjectGo(channel);
      return result;
    },
    (error) => {
      if (channel.server && error instanceof TeamSyncSkippedError && error.reason === 'serverProjectRemoved') letRemovedProjectGo(channel);
      throw error;
    },
  ];
}

/** One sync round of a project (Freedom: `team`). */
export function runProjectSync(projectId: ClowderProjectId, options: TeamSyncRunOptions): Promise<TeamSyncRunResult> {
  const channel = resolveProjectSyncChannel(projectId);
  const refused = checkLastRunBeforeRound(); // A3a (6.4)
  if (refused) return refused;
  // A2c (6.1, № 50): without a group Freedom's list and mark are stale.
  if (channel.isFreedom) clearStaleFreedomProjectSpace(projectTeamSyncStateFor(channel).readConfig());
  return withProjectRoundQuestion(channel.id, createProjectSyncEnvironment(channel), (env) =>
    runTeamSyncWith(withProjectApplyContext(options, channel), env))
    .then((result) => {
      dispatchProjectRemovalNotices(channel.id, result.removalNotices); // A3b (3.13): the main window tells
      dispatchProjectWhoNotices(channel.id, result); // 1.2 A6 (7.7)
      return result;
    })
    .finally(() => noteLastRunAfterRound(channel))
    .then(...afterServerRemoval(channel)); // Fork (clowder server, B5)
}

/** Re-upload a project's slice after this device rotated its key (see teamSyncRound.ts). */
export function runProjectKeyRotationPush(
  projectId: ClowderProjectId,
  options: Omit<TeamSyncRunOptions, 'trigger'>,
): Promise<TeamSyncRunResult> {
  const channel = resolveProjectSyncChannel(projectId);
  const refused = checkLastRunBeforeRound(); // A3a (6.4)
  if (refused) return refused;
  return withProjectRoundQuestion(channel.id, createProjectSyncEnvironment(channel), (env) =>
    runTeamKeyRotationPushWith(withProjectApplyContext(options, channel), env)).finally(() => noteLastRunAfterRound(channel));
}

/**
 * The projects the runner syncs, in registry order (5.2): the bucket
 * projects of the registry (fork B4: and its server projects). Freedom is always one of them, as in 1.0.0 —
 * also before M0, after leaving or with a registry this version cannot read
 * (first then) — unless the registry gives `team` another type (stage B).
 */
export function listProjectSyncIds(
  registry: ClowderProjectsRegistry | null = readLocalClowderProjectsRegistry(),
): ClowderProjectId[] {
  const ids = listClowderSyncProjects(registry).map((project) => project.id);
  if (!ids.includes(FREEDOM_PROJECT_ID)) {
    try {
      resolveSyncVault(FREEDOM_PROJECT_ID, registry);
      ids.unshift(FREEDOM_PROJECT_ID);
    } catch {
      // A `team` entry of another type: not a bucket project here.
    }
  }
  return ids;
}

/**
 * One team sync round, without React or Electron (fork: Clowder team sync).
 *
 * The decision logic of the team pipeline lives here so it can be unit-tested
 * with a fake team manager: what to pull, merge, apply, push or skip. The
 * real environment (team CloudSyncManager, localStorage guards, the team
 * config) is wired in useTeamSync.ts.
 *
 * Invariants (docs/clowder/team-sync.md, "Правила"):
 * - Local ciphertext (enc:v1) is never uploaded: a team slice holding
 *   unreadable credentials skips the round (`credentialsUnavailable`, with
 *   the items it could not read).
 * - Remote ciphertext never blanks a usable local secret (healed first).
 * - Nothing is pushed and no local deletion is merged while a shared
 *   (agreed or confirmed) team host group does not exist on this device
 *   (`groupMissing`); for a group nothing was agreed for, the team file is
 *   taken into it (nothing can be deleted).
 * - The join flow adopts the team file's group only when the user has not
 *   opted out (`joinDisabled`) and this device has nothing of its own in a
 *   group with that name (`joinNeedsConfirmation`; `findTeamOwnItems`:
 *   items the team file does not know, copies changed here, group settings
 *   that differ from the team file and the base). A group picked (or
 *   switched to) here whose agreement record is neither agreed nor
 *   merge-confirmed asks the same question when this device holds such
 *   items, until "Merge into team" — also when the team file is another
 *   group's.
 * - P1: remote absence is not a deletion: a pull removes an item held here
 *   only when the team file descends from the agreed base or records the
 *   deletion (`resolveTeamPull`); a record this device already applied
 *   never deletes an item put back since (`withoutAppliedTeamDeletions`).
 * - P2: a push removes a team item only when it was in the agreed base and
 *   this device removed it afterwards (`guardTeamPushDeletions`).
 * - P3: same-id content without a base: the team copy wins; with an agreed
 *   or stored base for the group: three-way. Two uploads within the same
 *   second (the later PUT overwrites the earlier): the later one wins.
 * - "Switch to group": the previous team group moves into the new one and
 *   is merged three-way, so edits made there meanwhile are kept.
 * - P4: the agreement record is written compare-and-set at the end of a
 *   round (`planTeamAgreementWrite`); team items a push kept but this device
 *   does not hold are brought into the group (or kept private) before it is
 *   marked agreed; a private copy deleted here brings the team version in.
 *   R4H (fix7): the WHOLE record (and the restore epoch) is compared with
 *   the one the round read at its start: once a restore voided it (or the
 *   group was renamed or switched) under the round, the round applies
 *   nothing further and never marks it agreed (it may add private ids).
 * - A team file for another group than the picked one: while nothing is
 *   agreed or confirmed for the picked group, always the question (R6:
 *   share it — replacing the team file — or keep the file's group); the
 *   mismatch only for an agreed or confirmed group (a teammate renamed it).
 * - P5: every path compares with the same healed + stripped + projected
 *   team file.
 * - An upload is never re-targeted to a group renamed while it was in flight
 *   (`groupChanged`): the next round retries.
 */
import { stripSyncPayloadEncryptedCredentials } from '../../domain/credentials';
import {
  isProviderReadyForSync,
  type CloudProvider,
  type SyncedFile,
  type SyncPayload,
  type SyncResult,
} from '../../domain/sync';
import type { ShrinkFinding } from '../../domain/syncGuards';
import { mergeSyncPayloads } from '../../domain/syncMerge';
import {
  assertTeamPayloadMatchesGroup,
  collectTeamItemIds,
  countTeamChangedItems,
  findOrphanedTeamPrivateIds,
  findTeamItemsMovedOut,
  findTeamCopiesOutsideScope,
  findTeamItemsLeftInGroup,
  getTeamPayloadHash,
  hasTeamCopies,
  hasTeamOwnItems,
  hasTeamPayloadData,
  isPathInTeamScope,
  isTeamGroupPresent,
  isTeamSyncAgreementConfirmed,
  isTeamSyncGroupChangedError,
  moveTeamGroupItems,
  normalizeTeamGroupPath,
  planTeamAgreementWrite,
  pruneTeamPrivateIds,
  readTeamGroupPathFromPayload,
  sameTeamSyncAgreement,
  teamPayloadForGroup,
  teamSyncAgreementFor,
  TeamSyncGroupChangedError,
  toTeamItemIdSets,
  withCarriedTeamDeletions,
  withoutAppliedTeamDeletions,
  type TeamChangedItems,
  type TeamCopiesOutsideScope,
  type TeamItemIdLists,
  type TeamItemIdSets,
  type TeamItemMerge,
  type TeamItemsLeftInGroup,
  type TeamOwnItems,
  type TeamPushGuardResult,
  type TeamSyncAgreement,
  type TeamSyncApplyResult,
  type TeamSyncLocalData,
  type TeamSyncPayload,
  type TeamUnreadableCredential,
} from '../../domain/teamSync';
import { withTeamSyncRoundLock } from './teamSyncRoundLock';
import { isTeamDecryptFailure } from './teamSyncView';
// Fork (clowder projects): compare-and-set of full vault replacements (3.23).
import { isVaultDataChangedError, type VaultCompareAndSet } from './projects/vaultReplace';
// Fork (clowder projects, A2b): the slice by the project's list (3.19 P5-K); 1.0.0 rules for Freedom before migration_v1.
// Fork (clowder projects, A2d): the check 3.6 п. 6 and its answers.
import {
  hasCredentialIds,
  type CollisionResolution,
  type CredentialIdLists,
  type CrossSpaceReference,
  type ForeignReferenceAnswer,
  type ForeignReferenceResolution,
  type ProjectSplitPlan,
  type ProjectUnreadableCollection,
} from '../../domain/projectSpaces';
// Fork (clowder projects, A2c): Freedom's migration step (6.1 M1–M3).
import type {
  TeamSyncMigrationInput,
  TeamSyncMigrationOutcome,
  TeamSyncMigrationSummary,
} from './projects/projectMigration';
import {
  isProjectStateWriteError,
  LEGACY_TEAM_SLICE_RULES,
  type ProjectFileItemsCheck,
  type TeamSliceRules,
} from './projects/teamSliceRules';
// Fork (clowder projects, A2e, 3.22): the marks «пришло с другого устройства».
import type {
  OtherDeviceAnswerAction,
  OtherDeviceMark,
  OtherDeviceReportItem,
  OtherDeviceShownMark,
  ProjectMarksAccess,
} from './projects/projectOtherDeviceMarks';
import {
  followMergedHeldItems,
  heldStillAsMarked,
  newRoundMarksState,
  planRoundMarks,
  withItemsMergedByRuleK,
  withMarksAfterApply,
  type RoundMarksState,
} from './projects/projectOtherDeviceRound';
// Fork (clowder projects, A3b, 3.13): the removal in the project (R4).
import type { ProjectRemovalNotice, ProjectRemovalsAccess } from './projects/projectRemovals';
import {
  planRoundRemovals,
  type RemovedInProjectItem,
  type RoundRemovalsPlan,
} from './projects/projectRemovalsRound';
// Fork (clowder projects, A4, 3.4): «Отделить копию для «B»».
import { planRoundSplit } from './projects/projectSplitRound';
// Fork (clowder projects, A8 f1): «Объединить» without a base keeps this device's version as a personal copy.
import { keepReplacedAsPersonalCopies, moveViewerNewOwnItemsOut, type KeptPersonalCopy } from './projects/projectKeptCopies';
// Fork (clowder projects, 1.2 A6, 7.7): items both sides changed, and edits of this device another member replaced.
import type { ClowderEditConflict, ClowderReplacedOwnEdit } from '../../domain/clowderMetaAuthors';

export { getTeamPayloadHash, hasTeamPayloadData };
export type { TeamUnreadableCredential };

export const TEAM_PROVIDER_ORDER: CloudProvider[] = ['github', 'google', 'onedrive', 'webdav', 's3'];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TeamSyncTrigger = 'auto' | 'manual';

export type TeamSyncRunStatus =
  | 'pulled'
  | 'pushed'
  | 'unchanged'
  | 'skipped';

export type TeamSyncSkipReason =
  | 'noProvider'
  | 'noGroup'
  /** "Not selected" was chosen: this device does not join from the team file. */
  | 'joinDisabled'
  | 'busy'
  | 'locked'
  | 'restoreInProgress'
  | 'interruptedApply'
  /** The settings window's vault has not finished loading. */
  | 'vaultNotReady'
  /** The team slice holds credentials this device cannot decrypt. */
  | 'credentialsUnavailable'
  /** The team host group does not exist on this device any more. */
  | 'groupMissing'
  /**
   * Joining would merge a same-named local group that has content, or take
   * over local copies of team items that live outside the group.
   */
  | 'joinNeedsConfirmation'
  /**
   * No agreed state with the team file for this group, and local copies of
   * team items live outside the group: take them into the group or keep
   * them private?
   */
  | 'copiesNeedConfirmation'
  /** The team group changed while the upload was in flight; nothing was uploaded. */
  | 'groupChanged'
  /**
   * Fork (clowder projects, 3.23): the vault changed between computing the
   * result and importing it (a personal sync apply landed); nothing was
   * written here. The runner repeats the round in 3 s.
   */
  | 'staleData'
  /** Fork (clowder projects, 3.4): the project file brings an id another project lists here. */
  | 'idInOtherProject'
  /** Fork (clowder projects, 3.4a): the project file brings an id of a personal item with other content. */
  | 'idCollision'
  /** Fork (clowder projects, 4.2): the project's list could not be written (storage full). */
  | 'projectStateWriteFailed'
  /**
   * Fork (clowder projects, A2d, 3.6 п. 6): an item of the outgoing slice
   * uses an item of another space here (personal, another project's, a
   * personal script): nothing is applied or sent until «Добавить в проект»
   * or «Снять ссылку».
   */
  | 'foreignCredentials'
  /** Fork (clowder projects, A3a, 3.21): the project file's `clowderMeta.format` is newer than this version reads. */
  | 'projectFileNewerFormat'
  /** Fork (clowder projects, A3a, 3.21): the project file's `clowderMeta.projectId` is not this project's uid. */
  | 'projectFileOtherProject'
  /**
   * Fork (clowder projects, A4, 3.2): the project file is for a group that
   * is another project's here (or holds one, or lies under one): nothing is
   * applied or sent, and no N5 / R6 question or «Переключиться» is offered
   * — any answer would mix two projects.
   */
  | 'projectGroupConflict'
  /**
   * Fork (clowder server, B4, rule С1): the server forgot this project (a
   * restored or another server: another instance id, or its sequence is
   * below this device's cursor). Nothing is applied or removed; the person
   * chooses «Взять версию сервера» or «Загрузить мою копию».
   */
  | 'serverForgotProject'
  /** Fork (clowder server, B4, С1): the server has no such project (any more). Nothing is removed. */
  | 'serverProjectGone'
  /** Fork (clowder server, B4, С2): the server gave an older revision than this device has: nothing applied. */
  | 'serverWentBack'
  /**
   * Fork (clowder server, B4 review CRY-1): the project key on the server is
   * not the one this device pinned (another key, version or meta): nothing
   * is pulled or sent.
   */
  | 'serverProjectKeyChanged'
  /**
   * Fork (clowder server, fix F3): the project key on the server is not this
   * account's own wrap (another account's, or a project of an early build):
   * nothing is pulled or sent.
   */
  | 'serverProjectKeyUnverified'
  /**
   * Fork (clowder server, B5 review recheck 3): this account's own wrap of
   * the project key, confirmed by no owner this device trusts (another
   * device of the account took an invite from an owner this one never knew).
   */
  | 'serverProjectKeyOwnerUnknown'
  /** Fork (clowder server, B4): this account only reads the project (viewer): nothing is sent. */
  | 'serverReadOnly'
  /** Fork (clowder server, B5 review RD-1): a removed member still holds the current key — nothing goes until the key changes. */
  | 'serverRotationNeeded'
  /** Fork (clowder server, B4): this account was removed from the project (what follows: B5). */
  | 'serverProjectRemoved'
  /** Fork (clowder server, B4): no session with the server on this device: log in again. */
  | 'serverNeedsLogin';

/**
 * What the join flow found on this device (reasons 'joinNeedsConfirmation'
 * and 'copiesNeedConfirmation').
 */
export interface TeamJoinConflict {
  groupPath: string;
  /** Hosts in a same-named local group. */
  hosts: number;
  /** Snippets in a same-named local group (packages and scripts its hosts use). */
  snippets: number;
  /** Local hosts OUTSIDE the group that are copies of team hosts (same ids). */
  copyHosts?: number;
  /** Local snippets OUTSIDE the group that are copies of team snippets. */
  copySnippets?: number;
  /** Snippet packages at or under the group that hold those snippets (rename one first). */
  packages?: string[];
  /**
   * Own group configs with settings in the group: at paths the team file
   * does not have, or with other values than the team file and the base.
   */
  groupSettings?: number;
  /**
   * Items the team file or the base has, changed here — hosts, snippets,
   * scripts, identities, keys, proxy profiles, group settings (fix5 S5,
   * fix6 R1): how many in all, and per collection (`changedItems`).
   */
  changed?: number;
  changedItems?: TeamChangedCounts;
  /**
   * How many of the changed items this device's base never had (only the
   * team file has them, fix7 R5B): the rename hint still applies to them.
   */
  changedNotInBase?: number;
  /**
   * The group the team file is for, when it is another group's (a group
   * picked here that the team file does not share, fix6 R6).
   */
  teamFileGroupPath?: string;
  /**
   * Fork (clowder projects, A3b, 3.13 п. 6): keys, identities and proxy
   * profiles removed in the project while this device holds another
   * version (no agreed base): «Взять версию проекта» removes them here,
   * «Объединить» sends this device's version back.
   */
  removedInProject?: RemovedInProjectItem[];
}

/** Per collection: how many items were changed here (only non-zero entries). */
export type TeamChangedCounts = Partial<Record<keyof TeamChangedItems, number>>;

/**
 * The user's answer for local copies of team items outside the group:
 * 'take' moves them into the group (the team versions replace them),
 * 'keepPrivate' keeps them where they are (the team versions are not shown
 * on this device and are never removed from the team file).
 */
export interface TeamCopiesResolution {
  groupPath: string;
  choice: 'take' | 'keepPrivate';
}

export interface TeamSyncRunResult {
  status: TeamSyncRunStatus;
  /** Why the round did nothing (status 'skipped'). */
  reason?: TeamSyncSkipReason;
  /** Team group adopted from the remote team file during this round (join flow). */
  adoptedGroupPath?: string;
  /** Details for reason 'joinNeedsConfirmation'. */
  joinConflict?: TeamJoinConflict;
  /** A pull was followed by an upload of this device's own additions. */
  pushedAfterPull?: boolean;
  /** "Switch to group": what stayed in the previous team group (G2). */
  leftInPreviousGroup?: TeamItemsLeftInGroup;
  /**
   * The team file moved between the check and the upload: the manager merged
   * a teammate's upload into ours, and the merge was applied here (S6).
   */
  mergedTeamChanges?: boolean;
  /** Fork (clowder projects, A2c, 6.1): Freedom moved to projects in this round (M1–M3). */
  migrated?: TeamSyncMigrationSummary;
  /**
   * Fork (clowder projects, A2d, 3.6 п. 6): references of the uploaded slice
   * to items that are nowhere here (a warning; the round went on).
   */
  danglingReferences?: CrossSpaceReference[];
  /**
   * Fork (clowder projects, A2e, 3.22, 7.9): what came from another device
   * of yours — the changed and new items held back until the answer, then
   * the removed ones the project file keeps (taken back, or kept private).
   */
  otherDevice?: OtherDeviceReportItem[];
  /**
   * Fork (clowder projects, A3b, 3.13 п. 3, п. 5, п. 8): what the round tells
   * about removals — an item removed here came back changed, or an item
   * removed in the project stayed here as a personal one.
   */
  removalNotices?: ProjectRemovalNotice[];
  /**
   * Fork (clowder projects, A8 f1): nothing agreed — what the pull gave the
   * project's version (no base knows it, P3) and this device kept as a
   * personal copy; hosts, package snippets and group settings in `group`.
   */
  keptAsPersonal?: { group: string; items: KeptPersonalCopy[] };
  /**
   * Fork (clowder projects, 1.2 A6, 7.7): items this round's upload changed
   * while a teammate changed them too — this device's version stayed (P3),
   * the teammate's was replaced.
   */
  editConflicts?: ClowderEditConflict[];
  /**
   * Fork (clowder projects, 1.2 A6, 7.7): edits of this device another
   * member's upload replaced (this device holds their version now).
   */
  replacedEdits?: ClowderReplacedOwnEdit[];
}

/**
 * Fork (clowder projects, 3.23): what the apply of a result needs besides
 * the result. The round names the window data the result was computed from;
 * the project runner adds the compare-and-set check and the backup scope.
 */
export interface TeamSyncApplyContext {
  /** The `getLocalData()` value the result was computed from. */
  basedOn?: TeamSyncLocalData;
  /** Checked under the vault replace lock right before the import. */
  compareAndSet?: VaultCompareAndSet;
  /** Protective backup scope of a `p…` project (absent: Freedom). */
  backupScope?: string;
  /**
   * Fork (clowder projects, A2c, 6.1 M3): the protective backup of the
   * Freedom migration, «Перед переходом на проекты» — in the personal queue
   * (absent: `before_team_sync`).
   */
  backupReason?: 'before_project_migration';
}

export interface TeamSyncRunOptions {
  trigger: TeamSyncTrigger;
  /** Latest local vault slices (read at each step, never cached). */
  getLocalData: () => TeamSyncLocalData;
  /** Persist full replacement arrays through the existing vault importers. */
  applyResult: (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => void | Promise<void>;
  /**
   * Fork (clowder projects, 3.22, 3.23; fix concurrency-0): true while
   * `getLocalData` does not show a vault write yet — a personal apply of
   * this window that wrote marks, or another window's write
   * (`createWindowVaultLag`). The round then reads nothing after the network
   * and ends as `staleData` (retried after 3 s): the old vault next to the
   * new marks would drop them, and the next round would delete for everyone.
   */
  isLocalDataBehind?: () => boolean;
  /** Send a push the shrink guard blocked (explicit user confirmation). */
  overrideShrink?: boolean;
  /** Answer to 'joinNeedsConfirmation' / 'copiesNeedConfirmation' about copies. */
  teamCopies?: TeamCopiesResolution;
  /**
   * "Merge into team": share this device's own items in the group although
   * the team file does not know them (answer to 'joinNeedsConfirmation').
   */
  teamMerge?: { groupPath: string };
  /**
   * "Share this group" (answer to the R6 question, fix8 V7-A1): replace the
   * team file of `replacesGroupPath` — the group the question named — with
   * this group. Honoured only while the team file is still for that group;
   * "Merge into team" never replaces another group's file.
   */
  teamReplace?: { groupPath: string; replacesGroupPath: string };
  /**
   * "Take the team version" (fix6, R2): the team's versions replace the
   * copies changed here (answer to 'joinNeedsConfirmation' when only
   * changed copies and settings are own), then the round joins as usual.
   */
  teamTake?: { groupPath: string };
  /**
   * Fork (clowder projects, 3.19a): «Взять версию проекта» — the project
   * file's version replaces each item of the slice this session cannot read
   * that the file has; the round goes on.
   */
  teamTakeUnreadable?: { groupPath: string };
  /** Fork (clowder projects, 3.19a): «Удалить у себя» — these unreadable items the file does not have. */
  teamDeleteUnreadable?: { groupPath: string; items: Array<{ collection: ProjectUnreadableCollection; id: string }> };
  /**
   * Fork (clowder projects, A2d, 3.6 п. 6): the answer to
   * `foreignCredentials` — «Добавить в проект» (copies by 3.5, references
   * switched, a copy made by another device of yours listed) or «Снять
   * ссылку» — applied to this device's vault before anything else.
   */
  teamForeign?: { groupPath: string } & ForeignReferenceAnswer;
  /** Fork (clowder projects, A2d, 3.4a): «Взять версию проекта, мой — личной копией» for `idCollision`. */
  teamKeepCollisions?: { groupPath: string };
  /**
   * Fork (clowder projects, A2e, 3.22, 7.9): the answer about what came from
   * another device of yours — «Отправить в проект», «Взять версию проекта»
   * or «Вынести новое в «Личные»» — for the marks the block showed
   * (`marks`, fix concurrency-1): a mark written since stays held.
   */
  teamOtherDevice?: { groupPath: string; action: OtherDeviceAnswerAction; marks: readonly OtherDeviceShownMark[] };
  /**
   * Fork (clowder projects, A4, 3.4): «Отделить копию для «B»» for
   * `idInOtherProject` — copies of the file's versions for this project,
   * its references switched, a `removed` record for each id; the other
   * project keeps its item.
   */
  teamSplitCopies?: { groupPath: string };
}

/** Thrown for manual runs that cannot proceed; `reason` matches TeamSyncRunResult. */
export interface TeamSyncSkipDetails {
  joinConflict?: TeamJoinConflict;
  credentials?: TeamUnreadableCredential[];
  /** Fork (clowder projects, 3.4 / 3.4a): the ids of the project file this round must not take. */
  projectItems?: ProjectFileItemsCheck['items'];
  /** Fork (clowder projects, A2d, 3.6 п. 6): the foreign references (`foreignCredentials`). */
  foreignReferences?: CrossSpaceReference[];
  /**
   * Fork (clowder projects, A2d): «Добавить в проект» needs another answer
   * (the second confirmation, the older copy) or cannot copy (an unreadable
   * secret): nothing was changed.
   */
  foreignPlan?: Exclude<ForeignReferenceResolution<TeamSyncLocalData>, { status: 'ok' }>;
  /**
   * Fork (clowder projects, A2d, 3.4a): «Взять версию проекта, мой — личной
   * копией» could not keep this device's item (its secret is not readable
   * here, or the copy's id is taken): nothing was changed.
   */
  collisionPlan?: Exclude<CollisionResolution<TeamSyncLocalData>, { status: 'ok' }>;
  /** Fork (clowder projects, A4, 3.4): the name of the project whose file brings `projectItems`. */
  projectName?: string;
  /** Fork (clowder projects, A4, 3.4): «Отделить копию» could not be carried out: nothing was changed. */
  splitPlan?: Exclude<ProjectSplitPlan, { status: 'ok' }>;
  /** Fork (clowder projects, A4, 3.2): the conflict of the file's group (`projectGroupConflict`). */
  groupConflict?: ProjectRoundGroupConflict;
}

/** Fork (clowder projects, A4, 3.2): the group of a project file that another project here owns. */
export interface ProjectRoundGroupConflict {
  /** The group the file (or this project's setting) is for. */
  groupPath: string;
  reason: 'sameGroup' | 'insideOtherProject' | 'containsOtherProject';
  otherProjectId: string;
  otherGroupPath: string;
  /** Names for the text of 3.2 (when known). */
  projectName?: string;
  otherProjectName?: string;
}

export class TeamSyncSkippedError extends Error {
  readonly reason: TeamSyncSkipReason;
  readonly joinConflict?: TeamJoinConflict;
  readonly credentials?: TeamUnreadableCredential[];
  readonly projectItems?: ProjectFileItemsCheck['items'];
  readonly foreignReferences?: CrossSpaceReference[];
  readonly foreignPlan?: TeamSyncSkipDetails['foreignPlan'];
  readonly collisionPlan?: TeamSyncSkipDetails['collisionPlan'];
  readonly projectName?: string;
  readonly splitPlan?: TeamSyncSkipDetails['splitPlan'];
  readonly groupConflict?: ProjectRoundGroupConflict;

  constructor(reason: TeamSyncSkipReason, details: TeamSyncSkipDetails = {}) {
    super(`Team sync skipped: ${reason}`);
    this.name = 'TeamSyncSkippedError';
    this.reason = reason;
    if (details.joinConflict) this.joinConflict = details.joinConflict;
    if (details.credentials?.length) this.credentials = details.credentials;
    if (details.projectItems?.length) this.projectItems = details.projectItems;
    if (details.foreignReferences?.length) this.foreignReferences = details.foreignReferences;
    if (details.foreignPlan) this.foreignPlan = details.foreignPlan;
    if (details.collisionPlan) this.collisionPlan = details.collisionPlan;
    if (details.projectName) this.projectName = details.projectName;
    if (details.splitPlan) this.splitPlan = details.splitPlan;
    if (details.groupConflict) this.groupConflict = details.groupConflict;
  }
}

/** The team push would remove too much from the team file (shrink guard). */
export class TeamSyncShrinkBlockedError extends Error {
  readonly finding: Extract<ShrinkFinding, { suspicious: true }> | null;

  constructor(finding: ShrinkFinding | undefined) {
    super('Team sync blocked: the upload would remove too much from the team file');
    this.name = 'TeamSyncShrinkBlockedError';
    this.finding = finding && finding.suspicious ? finding : null;
  }
}

/** The subset of the team CloudSyncManager a round uses (injectable). */
export interface TeamSyncRoundManager {
  getState(): { providers: unknown; syncState: string; securityState: string };
  loadSyncBase(provider: CloudProvider): Promise<SyncPayload | null>;
  inspectProviderRemote(provider: CloudProvider): Promise<{
    remoteChanged: boolean;
    remoteFile: SyncedFile | null;
    payload: SyncPayload | null;
  }>;
  commitRemoteInspection(
    provider: CloudProvider,
    remoteFile: SyncedFile,
    payload: SyncPayload,
    opts?: { recordDownload?: boolean },
  ): Promise<void>;
  syncAllProviders(
    payload: SyncPayload,
    /**
     * 'upload-local': replace the remote file, never merge it (another
     * group's file, fix7 R6); the team manager records no deletions against
     * it (fix8 V7-A3).
     */
    opts?: {
      overrideShrink?: boolean;
      conflictActionOverride?: 'upload-local';
      /** Fork (clowder projects, 3.4 / 3.4a): ids a newer file merged into this upload must not bring (refused). */
      refuseMergedIds?: CredentialIdLists;
      /**
       * Fork (clowder projects, A3b, 3.13 п. 3, п. 9): the removals of the
       * journal this upload carries as `removed` records (and their marked
       * duplicates in `syncMeta.deletions`), and every removal in force by
       * hash (left out by the manager's last line too).
       */
      removals?: TeamUploadRemovals;
      /** Fork (clowder projects, 1.2 A6, section 8): the group renamed here; the file may still carry that name. */
      renamedFrom?: string;
    },
  ): Promise<Map<CloudProvider, SyncResult>>;
  clearShrinkBlockedState?(): void;
  /** Fork (clowder projects, 1.2 A6, 7.7): the items the last upload changed while a teammate did too (taken once). */
  takeProjectUploadConflicts?(): ClowderEditConflict[];
  /**
   * Fork (clowder projects, 1.2 A6 r3, 7.7): the pull recorded the file as
   * the base and `outgoing` still has to go up — what it sends against a
   * teammate's version keeps the version its edit started from until an
   * upload goes (a failed upload's retry names the conflict).
   */
  holdProjectEdits?(outgoing: SyncPayload, renamedFrom?: string | null): void;
  /** Fork (clowder projects, 1.2 A6 r3, 7.7): this device holds the file's version — nothing is held. */
  releaseProjectEdits?(): void;
  /**
   * Fork (clowder server, B4): the provider of a manager that is no cloud
   * (a server project): its rounds go by it (absent: the first ready cloud).
   */
  roundProvider?(): CloudProvider | undefined;
  /** Fork (clowder server, MB-6): true when this account only reads the project (viewer). */
  isReadOnly?(): boolean;
}

/** Fork (clowder projects, A3b): the removals an upload carries (3.13 п. 3, п. 9). */
export interface TeamUploadRemovals {
  outgoing: RoundRemovalsPlan['outgoing'];
  exclude: RoundRemovalsPlan['exclude'];
}

/** Device-local team configuration as the round needs it. */
export interface TeamSyncRoundConfig {
  groupPath: string | null;
  joinDisabled: boolean;
}

/** Everything outside the pure logic (injectable for tests). */
export interface TeamSyncRoundEnvironment {
  manager: TeamSyncRoundManager;
  isRestoreInProgress(): boolean;
  hasInterruptedApply(): boolean;
  ensureUnlocked(manager: TeamSyncRoundManager): Promise<boolean>;
  readConfig(): TeamSyncRoundConfig;
  /** Persist the team group adopted by the join flow; returns the stored path. */
  adoptGroupPath(groupPath: string): string | null;
  /** True when the persisted vault has hosts (a loaded window never shows none). */
  hasPersistedHosts(): boolean;
  /** The device-local agreement record (void when missing). */
  readAgreement(): TeamSyncAgreement;
  writeAgreement(next: TeamSyncAgreement): void;
  /**
   * How many restores voided the agreement on this device (fix7, R4H;
   * `voidTeamSyncAgreementForRestore` counts up). Lets a round notice a
   * restore that left the record's content as it was (already void).
   */
  readRestoreEpoch?(): number;
  /**
   * Fork (clowder projects, A2b): how this round selects, compares and
   * applies its slice, read when the round starts. Absent: the 1.0.0 rules
   * (by references).
   */
  sliceRules?(): TeamSliceRules;
  /**
   * Fork (clowder projects, A2c, 6.1 M1–M3): Freedom's migration step, asked
   * after the pull and before any upload (absent: none). Once it migrated
   * without writing the vault, the rest of the round runs again by the new
   * rules (M4); once it wrote the vault, the round ends (the next one is M4).
   */
  migrate?(input: TeamSyncMigrationInput): Promise<TeamSyncMigrationOutcome>;
  /**
   * Fork (clowder projects, A2e, 3.22): the marks «пришло с другого
   * устройства» of this project (absent: none, the round is as before).
   */
  otherDeviceMarks?(): ProjectMarksAccess;
  /**
   * Fork fix (live-2, 3.6 п. 6, 7.4): told why the round stopped, with the
   * details of its question (an automatic round's result carries none), so
   * the question stays visible after automatic rounds too.
   */
  noteSkipped?(error: TeamSyncSkippedError): void;
  /**
   * Fork (clowder projects, A3a, 3.21): why the project file must not be
   * applied, merged or answered because of its `clowderMeta` (a newer
   * format, another project's file), or null (absent: no check).
   */
  checkFileMeta?(payload: SyncPayload): 'projectFileNewerFormat' | 'projectFileOtherProject' | null;
  /**
   * Fork (clowder projects, A3b, 3.13): the removal journal of the project
   * and the cache's removal records (absent: none, the round is as before).
   */
  removals?(): ProjectRemovalsAccess;
  /**
   * Fork (clowder projects, A4, 3.2): the group of the project file (after
   * `renamedFrom`; `file` null: none) and this project's own group checked
   * against the other projects here — the conflict, or null (absent: no
   * check).
   */
  checkFileGroup?(file: SyncPayload | null, groupPath: string | null, renamedFrom: string | null): ProjectRoundGroupConflict | null;
  /**
   * Fork (clowder projects, 1.2 A6, 7.7): after a round that completed, the
   * edits of this device another member's upload replaced that this vault
   * (`data`) holds the replacing version of — taken once (absent: none).
   */
  takeReplacedEdits?(data: TeamSyncLocalData, groupPath: string): ClowderReplacedOwnEdit[];
  /**
   * Fork (clowder server, B4): rule K for items changed here and in the file
   * since the base (a server project); absent: P3 «prefer this device's».
   */
  itemMerge?: TeamItemMerge;
  /**
   * Fork (clowder server, B4 review DL-5): runs before every apply of the
   * round — a server project stores the rule K versions its pull kept. A
   * throw stops the round with nothing applied.
   */
  beforeApply?(): Promise<void>;
  /** Fork (clowder server, B4 review 2): runs after every apply of the round that landed, with the vault it left. */
  afterApply?(applied: TeamSyncApplyResult, context?: TeamSyncApplyContext): Promise<void>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function pickTeamProvider(manager: Pick<TeamSyncRoundManager, 'getState' | 'roundProvider'>): CloudProvider | undefined {
  if (manager.roundProvider) return manager.roundProvider(); // Fork (clowder server, B4)
  const providers = (manager.getState().providers ?? {}) as Record<string, unknown>;
  return TEAM_PROVIDER_ORDER.find((id) => {
    const connection = providers[id];
    return Boolean(connection) && isProviderReadyForSync(connection as never);
  });
}

/**
 * True when this window's vault looks unloaded: no hosts in memory while the
 * persisted vault has some. Applying a team result then would full-replace
 * the vault with only the team slice.
 */
const isLocalVaultUnloaded = (local: TeamSyncLocalData, env: TeamSyncRoundEnvironment): boolean =>
  (local.hosts?.length ?? 0) === 0 && env.hasPersistedHosts();

/** The stored base, but only when it is tagged with the current team group. */
const baseForGroup = (base: SyncPayload | null, groupPath: string): SyncPayload | null =>
  base && readTeamGroupPathFromPayload(base) === groupPath ? base : null;

/**
 * The stored base as a base of `groupPath`: tagged with it, or with the name
 * this device renamed it from (mapped under the new name). Projected like
 * every team payload (no tree order of group configs: a base stored by an
 * older build compares like a new one).
 */
const storedBaseForGroup = (
  rules: TeamSliceRules, // Fork (clowder projects, A2b): seen by the project's rules
  base: SyncPayload | null,
  groupPath: string,
  renamedFrom: string | null,
): SyncPayload | null => {
  const mapped = base && readTeamGroupPathFromPayload(base) ? teamPayloadForGroup(base, groupPath, renamedFrom) : null;
  return mapped ? rules.view(mapped, groupPath) : null;
};

/** P5: the team file as every path compares it: healed, stripped, projected. */
const normalizeTeamFile = (
  rules: TeamSliceRules, // Fork (clowder projects, A2b): seen by the project's rules
  file: SyncPayload,
  local: SyncPayload,
  base: SyncPayload | null,
  groupPath: string,
): TeamSyncPayload => rules.normalizeFile(file, local, base, groupPath);

const EMPTY_IDS: TeamItemIdLists = { hosts: [], snippets: [] };

const unionIds = (...lists: Array<Partial<TeamItemIdLists> | null | undefined>): TeamItemIdLists => ({
  hosts: [...new Set(lists.flatMap((list) => list?.hosts ?? []))],
  snippets: [...new Set(lists.flatMap((list) => list?.snippets ?? []))],
});

const minusIds = (lists: TeamItemIdLists, remove: Partial<TeamItemIdLists>): TeamItemIdLists => {
  const hosts = new Set(remove.hosts ?? []);
  const snippets = new Set(remove.snippets ?? []);
  return {
    hosts: lists.hosts.filter((id) => !hosts.has(id)),
    snippets: lists.snippets.filter((id) => !snippets.has(id)),
  };
};

const hasIds = (lists: TeamItemIdLists): boolean => lists.hosts.length > 0 || lists.snippets.length > 0;

const idListsOf = (sets: TeamItemIdSets): TeamItemIdLists => ({
  hosts: [...sets.hosts],
  snippets: [...sets.snippets],
});

const countChanged = (changed: TeamChangedItems): TeamChangedCounts => {
  const counts: TeamChangedCounts = {};
  for (const [name, ids] of Object.entries(changed) as Array<[keyof TeamChangedItems, string[] | undefined]>) {
    if (ids && ids.length > 0) counts[name] = ids.length;
  }
  return counts;
};

const buildJoinConflict = (
  groupPath: string,
  own: TeamOwnItems | null,
  copies: TeamCopiesOutsideScope,
  teamFileGroupPath: string | null = null,
): TeamJoinConflict => ({
  groupPath,
  hosts: own?.hosts.length ?? 0,
  snippets: own?.snippets.length ?? 0,
  ...(own?.groupSettings.length ? { groupSettings: own.groupSettings.length } : {}),
  ...(own && countTeamChangedItems(own.changed) > 0
    ? {
        changed: countTeamChangedItems(own.changed),
        changedItems: countChanged(own.changed),
        ...(own.changedNotInBase > 0 ? { changedNotInBase: own.changedNotInBase } : {}),
      }
    : {}),
  ...(copies.hosts.length > 0 ? { copyHosts: copies.hosts.length } : {}),
  ...(copies.snippets.length > 0 ? { copySnippets: copies.snippets.length } : {}),
  ...(own?.packages.length ? { packages: [...own.packages] } : {}),
  ...(teamFileGroupPath && teamFileGroupPath !== groupPath ? { teamFileGroupPath } : {}),
});

const NO_COPIES: TeamCopiesOutsideScope = { hosts: [], snippets: [] };

/**
 * R4H (fix7): the agreement record as this round read it at its start (and
 * as it last wrote it), plus the restore epoch. A restore voids the record
 * and counts the epoch up (`withTeamSyncRestoreGuard`, also when it cannot
 * wait for a round that hangs on the network); a rename or another group
 * rewrites it. Once the stored record is not this one, the round applies
 * nothing further and never marks it agreed.
 */
interface TeamAgreementWatch {
  expected: TeamSyncAgreement;
  epoch: number | null;
}

const readRestoreEpoch = (env: TeamSyncRoundEnvironment): number | null =>
  (typeof env.readRestoreEpoch === 'function' ? env.readRestoreEpoch() : null);

const watchAgreement = (env: TeamSyncRoundEnvironment): TeamAgreementWatch => ({
  expected: env.readAgreement(),
  epoch: readRestoreEpoch(env),
});

/** The stored record is still the one this round works on (R4H). */
const isAgreementIntact = (env: TeamSyncRoundEnvironment, watch: TeamAgreementWatch): boolean =>
  readRestoreEpoch(env) === watch.epoch && sameTeamSyncAgreement(env.readAgreement(), watch.expected);

/**
 * Why a round whose record changed under it stops: the group was renamed or
 * switched, or else a restore voided it.
 */
const changedRecordReason = (env: TeamSyncRoundEnvironment, groupPath: string | null): TeamSyncSkipReason =>
  ((env.readConfig().groupPath ?? null) === (groupPath ?? null) ? 'restoreInProgress' : 'groupChanged');

/**
 * P4b: write the agreement record (compare-and-set against the record the
 * round read and the config as they are NOW, see planTeamAgreementWrite).
 * R4H: when the record changed under the round, only the round's private
 * ids are added to it. `prune` keeps only the private ids that are still
 * private. Returns false when the record changed under the round.
 */
function commitAgreement(
  env: TeamSyncRoundEnvironment,
  watch: TeamAgreementWatch,
  groupPath: string,
  update: { agreed: boolean; privateIds: TeamItemIdLists; renamedFrom: string | null; mergeConfirmed?: boolean },
  prune?: { localData: TeamSyncLocalData; teamFile: SyncPayload | null },
  /** Fork (clowder projects, A2b, P4-K): runs once the round's own record was written agreed. */
  onAgreed?: () => void,
): boolean {
  const current = env.readAgreement();
  const intact = readRestoreEpoch(env) === watch.epoch && sameTeamSyncAgreement(current, watch.expected);
  const configGroupPath = env.readConfig().groupPath;
  const next = planTeamAgreementWrite({
    current,
    configGroupPath,
    roundGroupPath: groupPath,
    ...update,
    ...(intact ? {} : { recordChanged: true }),
    ...(prune
      ? { prune: (ids: TeamItemIdLists) => pruneTeamPrivateIds(ids, prune.localData, groupPath, prune.teamFile) }
      : {}),
  });
  if (next) env.writeAgreement(next);
  if (intact) watch.expected = env.readAgreement();
  // Fork (clowder projects, A2b, P4-K): the list is rewritten only after this
  // round's own agreed record ("сравни и запиши").
  if (onAgreed && intact && next?.agreed === true && configGroupPath === groupPath) onAgreed();
  return intact;
}

/** Fork (clowder projects, A2d): the vault as full replacement arrays (an answer applied without a pull). */
const toApplyResult = (data: TeamSyncLocalData): TeamSyncApplyResult => ({
  hosts: data.hosts,
  keys: data.keys,
  identities: data.identities ?? [],
  proxyProfiles: data.proxyProfiles ?? [],
  snippets: data.snippets,
  customGroups: data.customGroups,
  snippetPackages: data.snippetPackages ?? [],
  groupConfigs: data.groupConfigs ?? [],
});

const toTeamCollections = (result: TeamSyncApplyResult): TeamSyncLocalData => ({
  hosts: result.hosts,
  keys: result.keys,
  identities: result.identities,
  proxyProfiles: result.proxyProfiles,
  snippets: result.snippets,
  customGroups: result.customGroups,
  snippetPackages: result.snippetPackages,
  groupConfigs: result.groupConfigs,
});

// ---------------------------------------------------------------------------
// Push
// ---------------------------------------------------------------------------

interface TeamPushContext {
  env: TeamSyncRoundEnvironment;
  options: Pick<TeamSyncRunOptions, 'getLocalData' | 'applyResult' | 'overrideShrink'>;
  groupPath: string;
  previousTeamGroupPath: string | null;
  keepOutsideIds: TeamItemIdSets;
  privateIds: TeamItemIdLists;
  /** The base whose deletion records this device has applied (V1). */
  appliedBase?: SyncPayload | null;
  /** The agreement record this round works on (R4H). */
  watch: TeamAgreementWatch;
  /**
   * The team file is another group's and the user chose to share this group
   * instead (R6): it is replaced, never merged.
   */
  replaceTeamFile?: boolean;
  /** Fork (clowder projects, A2b): this round's slice rules (1.0.0: by references). */
  rules: TeamSliceRules;
  /** Fork (clowder projects, A2b, P4-K): the manager merged a newer file into the upload: what it uploaded. */
  mergedUpload?: TeamSyncPayload;
  /** Fork (clowder projects, A3b, 3.13): this round's removals (null: none). */
  removals?: RoundRemovalsPlan | null;
  /** Fork (clowder projects, 1.2 A6, 7.7): where the items the uploads changed while a teammate did too go. */
  editConflicts?: ClowderEditConflict[];
  /** Fork (clowder projects, 1.2 A6, section 8): the group renamed here (the record's `renamedFrom`). */
  renamedFrom?: string | null;
  /** Fix (clowder server, F2): the items marks 3.22 hold in this round, and the round's marks. */
  held?: { marks: readonly OtherDeviceMark[]; state: RoundMarksState };
}

/** Returns true when the manager merged a newer team file into the upload (applied here). */
async function pushTeamPayload(context: TeamPushContext, payload: TeamSyncPayload): Promise<boolean> {
  const { env, options, groupPath, previousTeamGroupPath, keepOutsideIds, rules } = context;
  const { manager } = env;
  // The team group may have been renamed (followed) or switched while this
  // round waited on the network: never re-target the slice (the manager
  // would project it onto the new group and upload an empty team file).
  const current = env.readConfig().groupPath;
  if (current !== groupPath) throw new TeamSyncGroupChangedError(groupPath, current);
  // The team manager re-projects the payload before encryption
  // (decorateOutgoingPayload), so personal data can never be uploaded; it
  // also refuses a slice tagged with another group (TeamSyncGroupChangedError).
  // Fork (clowder projects, 3.4 / 3.4a): a newer file the manager merges in
  // at upload time was never checked here; an id it brings that this device
  // holds outside the project is refused before anything leaves (the next
  // round asks). Fork (compat-1, 3.12): the outside snippet targets a 1.0.0
  // teammate put into the file go back out with the upload.
  const latestData = rules.byList ? options.getLocalData() : null;
  const heldOutside = latestData ? rules.heldOutside(latestData, payload) : null;
  // Fork (clowder projects, A3b, 3.13 п. 3, п. 9): the removals this upload carries.
  const removals = context.removals && (context.removals.outgoing.length > 0 || context.removals.exclude.length > 0)
    ? { outgoing: context.removals.outgoing, exclude: context.removals.exclude }
    : null;
  const opts = {
    ...(options.overrideShrink ? { overrideShrink: true } : {}),
    ...(context.replaceTeamFile ? { conflictActionOverride: 'upload-local' as const } : {}),
    ...(heldOutside && hasCredentialIds(heldOutside) ? { refuseMergedIds: heldOutside } : {}),
    ...(removals ? { removals } : {}),
    ...(context.renamedFrom ? { renamedFrom: context.renamedFrom } : {}), // Fork (clowder projects, 1.2 A6)
  };
  const outgoing = latestData ? rules.forUpload(payload, latestData, groupPath) : payload;
  const resultMap = Object.keys(opts).length > 0
    ? await manager.syncAllProviders(outgoing, opts)
    : await manager.syncAllProviders(outgoing);
  const results = Array.from(resultMap.values());

  const blocked = results.find((result) => result.shrinkBlocked);
  if (blocked) {
    // Surface it as a team error with an explicit confirmation instead of
    // leaving the team manager BLOCKED with nothing to show for it.
    manager.clearShrinkBlockedState?.();
    throw new TeamSyncShrinkBlockedError(blocked.finding);
  }

  // The remote moved between inspect and upload: the manager merged and
  // uploaded the merge. Apply it here too, or the next round would treat
  // the teammate's additions as local deletions — unless the record changed
  // under the round (R4H: a restore landed): then nothing is applied over
  // the restored vault; the next round (a union) brings the additions in.
  let merged = false;
  for (const result of results) {
    if (result.mergedPayload && !result.mergedPayloadApplied) {
      const managerMerge = rules.view(
        stripSyncPayloadEncryptedCredentials(result.mergedPayload),
        groupPath,
      );
      if (!isAgreementIntact(env, context.watch)) break;
      merged = true;
      context.mergedUpload = managerMerge; // Fork (clowder projects, A2b, P4-K)
      // P1: what the manager's merge dropped from what this device sent
      // stays here unless the newer team file recorded the deletion (the
      // merge carries its deletion records; those applied here before do
      // not count, V1). The next round sends it again.
      const pulled = rules.pull({
        local: payload,
        remote: withoutAppliedTeamDeletions(managerMerge, context.appliedBase),
        agreedBase: null,
        privateIds: toTeamItemIdSets(context.privateIds),
        teamPath: groupPath,
      });
      // Edits made while the upload was in flight are not in the merge:
      // keep them (the next round uploads them).
      const latest = options.getLocalData();
      const latestSlice = rules.slice(latest, groupPath);
      const plainMerging = getTeamPayloadHash(latestSlice) === getTeamPayloadHash(payload)
        ? pulled
        : rules.view(mergeSyncPayloads(payload, latestSlice, pulled).payload, groupPath);
      // Fix (clowder server, F2): a held item is merged by rule K as in the
      // pull — the teammate's edit stays — and stays held (its mark follows
      // the merge before the apply).
      const heldMerged = new Set<string>();
      // B5 review (M1, rechecks): every item changed on both sides is merged by rule K (a teammate's edit of
      // another field stays); those still as a mark has them stay held — a mark the round read or one a
      // personal apply wrote while the upload was on its way. One edited here meanwhile is this device's
      // edit now (its clash, if any, is this device's own card).
      const stillHeld = context.held ? heldStillAsMarked(context.held.state, context.held.marks, latestSlice) : [];
      const asMarked = new Set(stillHeld.map((mark) => `${mark.kind}:${mark.id}`));
      const merge409: TeamItemMerge | undefined = env.itemMerge
        ? (collection, key, base, local, remote) => (asMarked.has(`${collection}:${key}`)
          ? withHeldItemsFollowed(env.itemMerge as TeamItemMerge, stillHeld, heldMerged)(collection, key, base, local, remote)
          : (env.itemMerge as TeamItemMerge)(collection, key, base, local, remote))
        : undefined;
      const merging = merge409
        ? withItemsMergedByRuleK(plainMerging, { uploaded: payload, local: latestSlice, remote: managerMerge }, merge409)
        : plainMerging;
      // Fork (clowder projects, A3b, 3.13 п. 6, R4-10): a removal the merge
      // brought in is applied here too (the next round does not send it).
      const removed = rules.applyMergeRemovals({
        latest, toApply: merging, merged: result.mergedPayload, uploaded: payload, base: context.appliedBase ?? null, groupPath,
      });
      const toApply = removed.toApply;
      try {
        const applying = rules.apply(removed.latest, toApply, groupPath, { previousTeamGroupPath, keepOutsideIds });
        // B5 review (M1): every held item this apply changes keeps its mark, merged by rule K or not.
        const followed = env.itemMerge ? withAllHeld(heldMerged, stillHeld) : heldMerged;
        if (followed.size > 0 && context.held) {
          followMergedHeldItems(context.held.state, rules.slice(toTeamCollections(applying), groupPath), followed);
        }
        await Promise.resolve(options.applyResult(applying, { basedOn: latest })); // Fork (clowder projects, 3.23)
      } catch (error) {
        // Fork (clowder projects, A2b carry-over): the upload is the base now.
        releaseAgreementAfterFailedApply(context);
        throw error;
      }
      if (result.remoteFile) {
        await manager.commitRemoteInspection(result.provider, result.remoteFile, managerMerge, {
          recordDownload: true,
        });
      }
      break;
    }
  }

  const failed = results.find((result) => !result.success);
  if (failed) throw new Error(failed.error || 'Team sync failed');
  if (results.length === 0) throw new Error('Team sync failed');
  // Fork (clowder projects, 1.2 A6, 7.7): the items this upload changed while a teammate did too.
  const conflicts = manager.takeProjectUploadConflicts?.() ?? [];
  if (conflicts.length > 0) context.editConflicts?.push(...conflicts);
  return merged;
}

/** Fork (clowder server, B4 review DL-5, 2): every apply of the round between `env.beforeApply` and `env.afterApply`. */
function withApplyHooks<O extends Pick<TeamSyncRunOptions, 'applyResult'>>(
  options: O,
  env: Pick<TeamSyncRoundEnvironment, 'beforeApply' | 'afterApply'>,
): O {
  const { beforeApply, afterApply } = env;
  if (!beforeApply && !afterApply) return options;
  return {
    ...options,
    applyResult: async (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => {
      await beforeApply?.();
      await Promise.resolve(options.applyResult(result, context));
      await afterApply?.(result, context);
    },
  };
}

/**
 * Fork (clowder server, B4 review LEAK-1, 2): an item a mark 3.22 holds in
 * this round (it came from another device of yours and waits for the
 * answer) is merged by rule K like any other — a teammate's edit of another
 * field is never lost — and its key goes to `merged`: before the apply its
 * mark is stored as standing for the merge too (`followMergedHeldItems`),
 * so it stays held and nothing of it leaves before the answer.
 */
function withHeldItemsFollowed(itemMerge: TeamItemMerge, held: readonly OtherDeviceMark[] | undefined, merged: Set<string>): TeamItemMerge {
  if (!held?.length) return itemMerge;
  const marked = new Set(held.map((mark) => `${mark.kind}:${mark.id}`));
  return (collection, key, base, local, remote) => {
    if (!marked.has(`${collection}:${key}`)) return itemMerge(collection, key, base, local, remote);
    merged.add(`${collection}:${key}`);
    // Fix (clowder server, F1): a clash keeps the other device's version for the answer 3.22 first.
    return itemMerge(collection, key, base, local, remote, { held: true });
  };
}

/** Fork (clowder server, B5 review M1): `merged` and the keys of every held item (`kind:id`). */
const withAllHeld = (merged: ReadonlySet<string>, held: readonly OtherDeviceMark[] | undefined): Set<string> =>
  new Set([...merged, ...(held ?? []).map((mark) => `${mark.kind}:${mark.id}`)]);

/** Kept team items not held here whose copy here lives outside the group. */
function findKeptCopiesOutside(
  groupPath: string,
  notHeld: TeamItemIdLists,
  latest: TeamSyncLocalData,
): TeamItemIdLists {
  const inScope = (path: unknown) => isPathInTeamScope(path, groupPath);
  return {
    hosts: notHeld.hosts.filter((id) => latest.hosts.some((host) => host.id === id && !inScope(host.group))),
    snippets: notHeld.snippets.filter((id) =>
      latest.snippets.some((snippet) => snippet.id === id && !inScope(snippet.package))),
  };
}

/**
 * P4c: team items the push kept although this device does not hold them in
 * the group must not turn into deletions in the next round. Items with no
 * local copy are brought into the group (as a pull would); a local copy
 * that lives outside the group stays there and the item becomes private.
 * Returns the private ids after that.
 */
async function holdKeptTeamItems(
  context: TeamPushContext,
  pushed: TeamSyncPayload,
  kept: TeamItemIdLists,
): Promise<TeamItemIdLists> {
  const { env, options, groupPath, rules } = context;
  const notHeld = minusIds(kept, context.privateIds);
  // A group renamed meanwhile: the next round (not agreed) pulls them in.
  if (!hasIds(notHeld) || env.readConfig().groupPath !== groupPath) return context.privateIds;
  const latest = options.getLocalData();
  const outsideCopies = findKeptCopiesOutside(groupPath, notHeld, latest);
  const privateIds = unionIds(context.privateIds, outsideCopies);
  const latestSlice = rules.slice(latest, groupPath);
  const incoming = rules.withItemsFrom(latestSlice, pushed, minusIds(notHeld, outsideCopies), groupPath);
  if (incoming !== latestSlice) {
    await Promise.resolve(options.applyResult(rules.apply(latest, incoming, groupPath, {
      previousTeamGroupPath: context.previousTeamGroupPath,
      keepOutsideIds: toTeamItemIdSets(unionIds(idListsOf(context.keepOutsideIds), privateIds)),
    }), { basedOn: latest })); // Fork (clowder projects, 3.23)
  }
  return privateIds;
}

/**
 * Fork (clowder projects, 3.23): an apply after the upload was refused
 * because the vault changed meanwhile (`staleData`). The stored base is the
 * upload now, and this device does not hold all of it (a teammate's items
 * merged in, items the push kept): while the record stays agreed, the next
 * push would take them for deletions here (P2). So the record stops being
 * agreed — still confirmed, no N5 question — and the next round is a union.
 * A restore that voided it already is left as it is.
 */
function releaseAgreementAfterRefusedApply(context: TeamPushContext, error: unknown): void {
  if (!isVaultDataChangedError(error)) return;
  releaseAgreementAfterFailedApply(context);
}

/**
 * Fork (clowder projects, A2b carry-over from A1d): ANY apply after the
 * upload failed (refused as `staleData`, a failed protective backup, a
 * failed import): the stored base is the upload, which this device does not
 * hold — the record stops being agreed (still confirmed: no N5 question),
 * so the next push never takes a teammate's merged items for deletions here.
 */
function releaseAgreementAfterFailedApply(context: TeamPushContext): void {
  const current = context.env.readAgreement();
  if (current.groupPath !== context.groupPath || !current.agreed) return;
  context.env.writeAgreement({ ...current, agreed: false, mergeConfirmed: true });
}

/**
 * Fork (clowder projects, A2b, P4-K): what the project file holds after an
 * upload — the upload, plus what the manager merged into it.
 */
const withMergedUpload = (uploaded: TeamSyncPayload, merged: TeamSyncPayload | undefined): TeamSyncPayload => (merged
  ? {
      ...uploaded,
      keys: [...uploaded.keys, ...merged.keys],
      identities: [...(uploaded.identities ?? []), ...(merged.identities ?? [])],
      proxyProfiles: [...(uploaded.proxyProfiles ?? []), ...(merged.proxyProfiles ?? [])],
    }
  : uploaded);

/**
 * Upload what the guard allows, carrying the team file's deletion records,
 * then hold what it kept (P4c) and mark the new base agreed (P4b). Returns
 * null when the team group changed meanwhile (nothing was uploaded), else
 * whether a teammate's upload was merged in and applied here (S6). R4H: when
 * the record changed under the round, the upload stands, but nothing more
 * is applied and the record is not marked agreed.
 */
async function pushAndAgree(
  context: TeamPushContext,
  guarded: TeamPushGuardResult,
  teamFile: SyncPayload | null,
): Promise<{ merged: boolean } | null> {
  const payload = withCarriedTeamDeletions(guarded.payload, teamFile);
  let merged: boolean;
  try {
    merged = await pushTeamPayload(context, payload);
  } catch (error) {
    // The group was renamed or switched meanwhile: nothing was uploaded.
    if (isTeamSyncGroupChangedError(error)) return null;
    releaseAgreementAfterRefusedApply(context, error); // Fork (clowder projects, 3.23)
    throw error;
  }
  const { env, watch, groupPath } = context;
  if (!isAgreementIntact(env, watch)) {
    // R4H: a restore (or a rename) landed while the upload was on the wire.
    // The upload stands; nothing is applied over the restored vault and the
    // record stays as it is now. It only remembers what this upload made
    // private (items moved out or kept outside the group), as below.
    const latest = context.options.getLocalData();
    const keptOutside = findKeptCopiesOutside(groupPath, minusIds(guarded.kept, context.privateIds), latest);
    const movedOut = findTeamItemsMovedOut(teamFile, guarded.payload, latest, groupPath);
    commitAgreement(env, watch, groupPath, {
      agreed: true, privateIds: unionIds(context.privateIds, keptOutside, movedOut), renamedFrom: null,
    });
    // Fork (clowder projects, A3b, 3.13 п. 10, п. 16): the upload stands: the journal notes it.
    context.removals?.afterUpload(guarded.payload, teamFile, latest);
    return { merged: false };
  }
  let privateIds: TeamItemIdLists;
  try {
    privateIds = await holdKeptTeamItems(context, guarded.payload, guarded.kept);
  } catch (error) {
    // Fork (clowder projects, 3.23; A2b carry-over): any failed apply after the upload.
    releaseAgreementAfterFailedApply(context);
    throw error;
  }
  const latest = context.options.getLocalData();
  // R3: a team item this push removed while its copy here lives outside the
  // group (dragged out) stays private, in the same compare-and-set write: a
  // later pull never takes it back into the group or overwrites it — also
  // when a teammate edited it before the move-out reached them, or adds the
  // same id again.
  const movedOut = findTeamItemsMovedOut(teamFile, guarded.payload, latest, groupPath);
  commitAgreement(
    env,
    watch,
    groupPath,
    { agreed: true, privateIds: unionIds(privateIds, movedOut), renamedFrom: null },
    { localData: latest, teamFile: guarded.payload },
    // Fork (clowder projects, A2b, P4-K): the list = what the project has now.
    () => context.rules.commitMembers(latest, withMergedUpload(guarded.payload, context.mergedUpload)),
  );
  // Fork (clowder projects, A3b, 3.13 п. 10, п. 16): the journal notes what went out.
  context.removals?.afterUpload(guarded.payload, teamFile, latest);
  return { merged };
}

// ---------------------------------------------------------------------------
// Round
// ---------------------------------------------------------------------------

export async function runTeamSyncRound(
  options: TeamSyncRunOptions,
  env: TeamSyncRoundEnvironment,
): Promise<TeamSyncRunResult> {
  // Fork (clowder projects, A2e, 3.22): the round reports what came from another device of yours.
  const marks = newRoundMarksState();
  // Fork (clowder projects, A3b): the round tells what it did about removals (3.13).
  const removalNotices: ProjectRemovalNotice[] = [];
  // Fork (clowder projects, 1.2 A6, 7.7): the items its uploads changed while a teammate did too.
  const who: RoundWhoState = { conflicts: [], groupPath: null };
  const result = await runRound(options, env, false, marks, removalNotices, who); // Fork (clowder projects, A2c): M4 runs the round again
  const withMarks = result.status !== 'skipped' && marks.report.length > 0 ? { ...result, otherDevice: marks.report } : result;
  const withWho = result.status === 'skipped' ? withMarks : withRoundWho(withMarks, env, options, who);
  if (result.status === 'skipped' || removalNotices.length === 0) return withWho;
  // Fork (clowder projects, A3b): reported — the notices not shown yet are taken away (a skipped round keeps them).
  env.removals?.().settleNotices(removalNotices);
  return { ...withWho, removalNotices };
}

/** Fork (clowder projects, 1.2 A6, 7.7): what a round learns about who changed what. */
interface RoundWhoState {
  conflicts: ClowderEditConflict[];
  /** The group the round worked on (the replaced edits are judged in it). */
  groupPath: string | null;
}

/**
 * Fork (clowder projects, 1.2 A6, 7.7): a completed round names the items
 * its uploads changed while a teammate did too, and the edits of this
 * device a teammate's upload replaced (while this vault holds that version).
 */
function withRoundWho(
  result: TeamSyncRunResult,
  env: TeamSyncRoundEnvironment,
  options: Pick<TeamSyncRunOptions, 'getLocalData'>,
  who: RoundWhoState,
): TeamSyncRunResult {
  let out = result;
  if (who.conflicts.length > 0) {
    const byItem = new Map(who.conflicts.map((conflict) => [`${conflict.kind}:${conflict.id}`, conflict]));
    out = { ...out, editConflicts: [...byItem.values()] };
  }
  if (who.groupPath && env.takeReplacedEdits) {
    try {
      const replaced = env.takeReplacedEdits(options.getLocalData(), who.groupPath);
      if (replaced.length > 0) out = { ...out, replacedEdits: replaced };
    } catch (error) {
      console.warn('[Clowder projects] Could not tell the replaced edits', error);
    }
  }
  return out;
}

async function runRound(
  roundOptions: TeamSyncRunOptions,
  env: TeamSyncRoundEnvironment,
  /** Fork (clowder projects, A2c): the rest of a round that migrated (M4): never migrates again. */
  afterMigration: boolean,
  /** Fork (clowder projects, A2e): the marks «с другого устройства» of this round. */
  marks: RoundMarksState = newRoundMarksState(),
  /** Fork (clowder projects, A3b): where the round's notices about removals go. */
  removalNotices: ProjectRemovalNotice[] = [],
  /** Fork (clowder projects, 1.2 A6): where the round's uploads put the items both sides changed (7.7). */
  who: RoundWhoState = { conflicts: [], groupPath: null },
): Promise<TeamSyncRunResult> {
  // Fork (clowder projects, A2e): an apply of this round settles the marks it answered or took back.
  // Fork (clowder server, B4 review DL-5): and runs between `env.beforeApply` and `env.afterApply`.
  const options = withApplyHooks(env.otherDeviceMarks ? withMarksAfterApply(roundOptions, marks) : roundOptions, env);
  const { trigger } = options;
  const skip = (reason: TeamSyncSkipReason, details: TeamSyncSkipDetails = {}): TeamSyncRunResult => {
    const skipped = new TeamSyncSkippedError(reason, details);
    env.noteSkipped?.(skipped); // Fork fix (live-2): the question, also of an automatic round
    if (trigger === 'manual') throw skipped;
    // The background runner only logs; the Team tab shows the manual error.
    return { status: 'skipped', reason, ...(details.joinConflict ? { joinConflict: details.joinConflict } : {}) };
  };

  const { manager } = env;
  const provider = pickTeamProvider(manager);
  if (!provider) return skip('noProvider');
  if (manager.getState().syncState === 'SYNCING') return skip('busy');
  // Same cross-window guards as personal auto-sync: never push while a local
  // restore is applying or after an interrupted apply left partial state.
  if (env.isRestoreInProgress()) return skip('restoreInProgress');
  if (env.hasInterruptedApply()) return skip('interruptedApply');

  const config = env.readConfig();
  let groupPath = config.groupPath;
  // "Not selected" is an explicit opt-out: never re-adopt from the team file.
  if (!groupPath && config.joinDisabled) return skip('joinDisabled');
  // R4H: the record this round works on, read before any network wait.
  const watch = watchAgreement(env);
  // Fork (clowder projects, A2b): this round's slice rules — by the
  // project's list (3.19 P5-K), or the 1.0.0 rules by references (Freedom
  // before migration_v1).
  const sliceRules = env.sliceRules?.() ?? LEGACY_TEAM_SLICE_RULES;

  if (isLocalVaultUnloaded(options.getLocalData(), env)) return skip('vaultNotReady');
  if (groupPath) {
    const unreadable = sliceRules.unreadableBeforeNetwork(options.getLocalData(), groupPath);
    if (unreadable.length > 0) return skip('credentialsUnavailable', { credentials: unreadable });
  }
  if (!(await env.ensureUnlocked(manager))) return skip('locked');

  // Load the base BEFORE inspecting: commitRemoteInspection overwrites it.
  const storedBase = await manager.loadSyncBase(provider);
  const inspection = await manager.inspectProviderRemote(provider);
  const remoteRaw = inspection.payload;
  const previousTeamGroupPath = readTeamGroupPathFromPayload(storedBase);
  // R4H: a restore (or a rename / another group) changed the record while
  // this round waited on the network: nothing is decided on the old one.
  if (!isAgreementIntact(env, watch)) return skip(changedRecordReason(env, groupPath));
  // Fork (clowder projects, 3.22, 3.23; fix concurrency-0): a personal apply
  // that started while this round waited has written its marks but not
  // imported its vault yet (the barrier), or this window does not show its
  // import yet: the vault and the marks read below would not match.
  if (env.isRestoreInProgress()) return skip('restoreInProgress');
  if (options.isLocalDataBehind?.()) return skip('staleData');
  // Fork (clowder projects, A3b, 3.13 п. 1): this window is writing a removal (the vault, then its journal entry).
  if (env.removals?.().busy()) return skip('staleData');
  // Fork (clowder projects, A3a, 3.21): a file for a newer format or another
  // project: nothing is applied or sent, and no question is asked about it.
  const fileMetaRefusal = remoteRaw ? env.checkFileMeta?.(remoteRaw) ?? null : null;
  if (fileMetaRefusal) return skip(fileMetaRefusal);
  // Fork (clowder projects, A4, 3.2): the file's group (after `renamedFrom`)
  // is another project's here: nothing is applied or sent — no N5 or R6
  // question, no «Переключиться» (any answer would mix two projects).
  const groupConflict = env.checkFileGroup?.(
    remoteRaw,
    groupPath,
    groupPath ? teamSyncAgreementFor(watch.expected, groupPath)?.renamedFrom ?? null : null,
  ) ?? null;
  if (groupConflict) return skip('projectGroupConflict', { groupConflict });
  const agreement = watch.expected;
  // Copies still in the previous team group move with a teammate-driven
  // group switch without a question — but only while that group was agreed
  // (not after "Not selected": then the user is asked). "Switch to group"
  // moves the record with `renamedFrom` (see switchTeamSyncGroupToTeamFile).
  const previousAgreedGroupPath = previousTeamGroupPath && (
    (agreement.agreed && agreement.groupPath === previousTeamGroupPath)
    || agreement.renamedFrom === previousTeamGroupPath
  ) ? previousTeamGroupPath : null;
  const resolutionFor = (path: string): TeamCopiesResolution['choice'] | null =>
    options.teamCopies && normalizeTeamGroupPath(options.teamCopies.groupPath) === path
      ? options.teamCopies.choice
      : null;
  // R2: "Take the team version" was the answer for this group.
  const takesTeamVersions = (path: string): boolean =>
    Boolean(options.teamTake) && normalizeTeamGroupPath(options.teamTake?.groupPath) === path;

  // Join flow: no local team group yet, adopt the one named by the team file
  // — but only when this device has nothing of its own in that group and no
  // local copies of its team items elsewhere (unless the user answered).
  let adoptedGroupPath: string | undefined;
  let joinCopies: TeamCopiesOutsideScope | null = null;
  if (!groupPath) {
    const remoteGroupPath = readTeamGroupPathFromPayload(remoteRaw);
    if (!remoteGroupPath) return skip('noGroup');
    const current = options.getLocalData();
    // F1: only this device's OWN items in a same-named group count (one
    // definition with N5, findTeamOwnItems): items the team file does not
    // know, copies changed here, own group settings. Unchanged copies of the
    // team's items (same ids and content as the team file or the stored
    // base, e.g. kept after "Not selected") join as they are.
    const joinBase = storedBaseForGroup(sliceRules, storedBase, remoteGroupPath, null);
    // Fork (clowder projects, A2b): listed for the round = the list ∪ the file (4.3).
    const joinRules = sliceRules.forRound(remoteRaw, joinBase);
    const slice = joinRules.slice(current, remoteGroupPath);
    const joinFile = remoteRaw ? normalizeTeamFile(joinRules, remoteRaw, slice, joinBase, remoteGroupPath) : null;
    let own = joinRules.ownItems(current, joinFile, remoteGroupPath, joinBase);
    if (hasTeamOwnItems(own) && takesTeamVersions(remoteGroupPath)) {
      // R2: the round below replaces the changed copies before anything else.
      const taken = joinRules.takeVersions(current, own, joinFile, joinBase, remoteGroupPath);
      own = joinRules.ownItems(taken, joinFile, remoteGroupPath, joinBase);
    }
    const copies = findTeamCopiesOutsideScope(current, remoteRaw, remoteGroupPath, {
      previousTeamGroupPath: previousAgreedGroupPath,
      // Fork (clowder projects, A4, 3.16): another project's items are never this project's copies.
      skipIds: toTeamItemIdSets(joinRules.otherProjectItems(current)),
    });
    if (hasTeamOwnItems(own) || (hasTeamCopies(copies) && !resolutionFor(remoteGroupPath))) {
      return skip('joinNeedsConfirmation', { joinConflict: buildJoinConflict(remoteGroupPath, own, copies) });
    }
    if (env.readConfig().joinDisabled) return skip('joinDisabled');
    groupPath = env.adoptGroupPath(remoteGroupPath);
    if (!groupPath) return skip('noGroup');
    // Adopting the group writes the (void) record of the new group.
    watch.expected = env.readAgreement();
    adoptedGroupPath = groupPath;
    joinCopies = copies;
  }
  const teamPath = groupPath;
  const adopted = adoptedGroupPath ? { adoptedGroupPath } : {};

  const record = teamSyncAgreementFor(agreement, teamPath);
  const renamedFrom = record?.renamedFrom ?? null;
  // G1/G2: "Switch to group X" (the record names the previous team group and
  // the team file already carries X): this round works on the vault as if
  // everything of the previous group were already in X — so edits made
  // there while the mismatch was pending are merged (not reverted) and
  // uploaded — and the apply moves it there.
  const switchedFrom = previousAgreedGroupPath && renamedFrom === previousAgreedGroupPath
    && renamedFrom !== teamPath && readTeamGroupPathFromPayload(remoteRaw) === teamPath
    ? renamedFrom
    : null;

  // Read after the network wait: edits made meanwhile are part of the merge.
  const actualData = options.getLocalData();
  if (isLocalVaultUnloaded(actualData, env)) return skip('vaultNotReady');
  let localData = switchedFrom ? moveTeamGroupItems(actualData, switchedFrom, teamPath) : actualData;
  // A base recorded for another group (switch) is not a base for this
  // group; one still named after the group renamed here is (mapped).
  const groupBase = storedBaseForGroup(sliceRules, storedBase, teamPath, renamedFrom);
  // The team file of this group (a file still named after the group renamed
  // here counts, mapped), or null: none, or another group's.
  const remoteForGroup = inspection.remoteFile ? teamPayloadForGroup(remoteRaw, teamPath, renamedFrom) : null;
  // Fork (clowder projects, A2b): listed for the round = the list ∪ this
  // group's file, else ∪ its stored base (4.3).
  let rules = sliceRules.forRound(remoteForGroup, groupBase);
  const answeredFor = (answer: { groupPath: string } | undefined): boolean =>
    Boolean(answer) && normalizeTeamGroupPath(answer?.groupPath) === teamPath;
  // Fork (clowder projects, A2d, 3.4a): «Взять версию проекта, мой — личной
  // копией» — this device's item is kept as its personal copy, the id takes
  // the file's version and is listed now (P4-K); nothing leaves.
  let collisionPlan: TeamSyncSkipDetails['collisionPlan'];
  if (answeredFor(options.teamKeepCollisions)) {
    const kept = rules.keepCollisionsAsPersonal(localData, teamPath);
    if (kept?.status === 'ok') {
      // Listed by this round's commit after the apply (the file has them), never before it.
      rules = rules.listNow(kept.addMembers, undefined, { persist: false });
      localData = kept.data;
    } else if (kept) {
      collisionPlan = kept; // nothing was changed: the question stays, with the reason
    }
  }
  // Fork (clowder projects, A4, 3.4): «Отделить копию для «B»» — answered
  // now, or in force from the journal: copies of the file's versions, this
  // project's references on them, the removal of each id in this project;
  // the other project keeps its item.
  let splitPlan: TeamSyncSkipDetails['splitPlan'];
  const split = planRoundSplit(env, {
    rules,
    localData,
    groupPath: teamPath,
    answered: answeredFor(options.teamSplitCopies),
    file: remoteForGroup,
  });
  if (split?.status === 'refused') {
    splitPlan = split.plan; // nothing was changed: the question stays, with the reason
  } else if (split) {
    rules = split.rules;
    localData = split.data;
  }
  // Fork (clowder projects, 3.4 / 3.4a): an id of the file another project
  // lists here, or a personal item's id with other content: nothing is
  // applied or sent.
  const fileItems = rules.checkFile(localData);
  if (fileItems) {
    return skip(fileItems.reason, {
      projectItems: fileItems.items,
      ...(collisionPlan && fileItems.reason === 'idCollision' ? { collisionPlan } : {}),
      ...(fileItems.reason === 'idInOtherProject' && fileItems.projectName ? { projectName: fileItems.projectName } : {}),
      ...(splitPlan && fileItems.reason === 'idInOtherProject' ? { splitPlan } : {}),
    });
  }
  // Fork (clowder projects, 3.19a): «Взять версию проекта» / «Удалить у себя»
  // for items this session cannot read (the pull below applies them).
  localData = rules.resolveUnreadable(localData, teamPath, {
    take: Boolean(options.teamTakeUnreadable)
      && normalizeTeamGroupPath(options.teamTakeUnreadable?.groupPath) === teamPath,
    deleteHere: options.teamDeleteUnreadable
      && normalizeTeamGroupPath(options.teamDeleteUnreadable.groupPath) === teamPath
      ? options.teamDeleteUnreadable.items
      : [],
  });
  // Fork (clowder projects, A3b, 3.13): the removals in the project — this
  // device's journal (removed again, kept out of the pull and the upload,
  // carried as `removed`) and the file's removal records (removed here with
  // their cascade, or one more N5 item). Before the marks of 3.22: an item
  // removed again is no change of another device.
  const removalFileView = remoteForGroup
    ? normalizeTeamFile(rules, remoteForGroup, rules.slice(localData, teamPath), groupBase, teamPath)
    : null;
  const removalPlan = planRoundRemovals(env, {
    rules,
    localData,
    groupPath: teamPath,
    file: remoteForGroup,
    fileView: removalFileView,
    fileKnown: Boolean(remoteForGroup) || !inspection.remoteFile,
    agreedBase: !adoptedGroupPath && record?.agreed ? groupBase : null,
    storedBase: groupBase,
    confirmed: !adoptedGroupPath && (isTeamSyncAgreementConfirmed(record) || answeredFor(options.teamMerge)),
    takeProjectVersion: answeredFor(options.teamTake),
  });
  if (removalPlan) {
    localData = removalPlan.data;
    rules = removalPlan.rules;
    for (const notice of removalPlan.notices) {
      const at = removalNotices.findIndex((known) => known.what === notice.what && known.kind === notice.kind && known.id === notice.id);
      if (at >= 0) removalNotices[at] = notice;
      else removalNotices.push(notice);
    }
  }
  // Fork (clowder projects, A2d, 3.6 п. 6): the answer to `foreignCredentials`
  // («Добавить в проект» / «Снять ссылку») on this device's vault; what it
  // adds is listed now (P4-K). The check before the upload runs again.
  // A3b (3.13, 3.6 п. 6): after the round's removals — a target removed in
  // the project (or whose copy was) offers only «Снять ссылку», so the answer
  // «Добавить в проект» never shares it again.
  if (answeredFor(options.teamForeign) && options.teamForeign) {
    const { groupPath: _answerGroup, ...answer } = options.teamForeign;
    const resolved = rules.resolveForeign(localData, teamPath, answer);
    if (resolved && resolved.status !== 'ok') {
      const references = rules.crossSpace(rules.slice(localData, teamPath), localData);
      return skip('foreignCredentials', {
        foreignReferences: references ? [...references.foreign, ...references.recognizedCopies] : [],
        foreignPlan: resolved as TeamSyncSkipDetails['foreignPlan'],
      });
    }
    if (resolved?.status === 'ok') {
      // A recognized copy is only listed (the vault itself may not change).
      rules = rules.listNow(resolved.addMembers, resolved.copiesAdded);
      localData = resolved.data;
    }
  }
  // Fork (clowder projects, A2d, 3.6 п. 6): the last line of the round
  // before every upload — on the slice that goes out, after the pull and
  // after N5, with the round's members. A foreign reference skips the round
  // (nothing applied, nothing sent); a dangling one is a warning.
  let danglingReferences: CrossSpaceReference[] = [];
  const foreignCheck = (outgoing: Partial<SyncPayload>, data: TeamSyncLocalData): TeamSyncRunResult | null => {
    const references = rules.crossSpace(outgoing, data);
    if (!references) return null;
    danglingReferences = references.dangling;
    const blocking = [...references.foreign, ...references.recognizedCopies];
    return blocking.length > 0 ? skip('foreignCredentials', { foreignReferences: blocking }) : null;
  };
  const withWarnings = (result: TeamSyncRunResult): TeamSyncRunResult =>
    (danglingReferences.length > 0 ? { ...result, danglingReferences } : result);
  // Fork (clowder projects, A2e, 3.22): what came from another device of
  // yours. Removed items come back from this group's file (or stay private
  // where their copy moved out); changed and new ones are held back from
  // every upload of this round until the answer (`hold`).
  const otherDevice = planRoundMarks(env, marks, {
    rules,
    localData,
    groupPath: teamPath,
    file: remoteForGroup
      ? normalizeTeamFile(rules, remoteForGroup, rules.slice(localData, teamPath), groupBase, teamPath)
      : (inspection.remoteFile ? null : groupBase),
    fileKnown: Boolean(remoteForGroup) || !inspection.remoteFile,
    answer: answeredFor(options.teamOtherDevice) ? options.teamOtherDevice?.action ?? null : null,
    answerMarks: answeredFor(options.teamOtherDevice) ? options.teamOtherDevice?.marks ?? null : null,
    privateIds: record?.privateIds ?? null,
  });
  if (otherDevice) localData = otherDevice.data;
  let local = rules.slice(localData, teamPath);
  const unreadable = rules.unreadable(local);
  if (unreadable.length > 0) return skip('credentialsUnavailable', { credentials: unreadable });
  // Only an AGREED base may turn missing items into deletions: a base kept
  // from before "Not selected" (or a join) is stale — content only (P3).
  const agreedBase = !adoptedGroupPath && record?.agreed ? groupBase : null;
  // Fork (clowder projects, A2e, 3.22 п. 2): a copy another device of yours moved out stays private here (P4c).
  let privateIds = otherDevice && hasIds(otherDevice.privateIds)
    ? unionIds(record?.privateIds ?? EMPTY_IDS, otherDevice.privateIds)
    : record?.privateIds ?? EMPTY_IDS;
  const mergeConfirmed = !adoptedGroupPath && Boolean(options.teamMerge)
    && normalizeTeamGroupPath(options.teamMerge?.groupPath) === teamPath;
  // R6 (fix8 V7-A1): "Share this group" names the group of the team file it
  // replaces; it counts only while the team file is still for that group.
  const teamFileGroupPath = readTeamGroupPathFromPayload(remoteRaw);
  const replaceConfirmed = !adoptedGroupPath && Boolean(options.teamReplace) && Boolean(teamFileGroupPath)
    && normalizeTeamGroupPath(options.teamReplace?.groupPath) === teamPath
    && normalizeTeamGroupPath(options.teamReplace?.replacesGroupPath) === teamFileGroupPath;
  // "Merge into team" with only snippet packages in the group: they are the
  // group's content (N3), not a renamed-away host group.
  const groupPresent = isTeamGroupPresent(localData, teamPath)
    || ((mergeConfirmed || replaceConfirmed) && hasTeamPayloadData(local));
  // The group was shared from here (agreed or confirmed) and is gone now
  // (renamed, moved or deleted locally): never push, never merge local
  // deletions. Without an agreed or confirmed record (S4) nothing can be
  // deleted anyway: the round takes the team file into the group, as on a
  // fresh device.
  const taggedBase = baseForGroup(storedBase, teamPath);
  if (!groupPresent && !adoptedGroupPath && isTeamSyncAgreementConfirmed(record)
    && taggedBase && isTeamGroupPresent(taggedBase, teamPath)) {
    return skip('groupMissing');
  }

  // No local team group yet (switch) or a fresh join: take the team file
  // without uploading anything in this round.
  const takeRemote = !groupPresent || Boolean(adoptedGroupPath);
  const confirmed = isTeamSyncAgreementConfirmed(record);
  // Another group's team file: for an agreed or confirmed group a teammate
  // renamed or switched it — fail closed ("Switch to group X"). For a group
  // nothing is agreed or confirmed for, the N5 / R6 question below asks
  // (fix7 R6-DEADEND: also when the file changed since the last sync here,
  // or this device never synced).
  if (confirmed && remoteRaw && inspection.remoteFile && !remoteForGroup
    && (inspection.remoteChanged || (takeRemote && hasTeamPayloadData(remoteRaw)))) {
    assertTeamPayloadMatchesGroup(remoteRaw, teamPath);
  }

  // P5: one view of the team file for every decision below.
  const remote = remoteForGroup ? normalizeTeamFile(rules, remoteForGroup, local, groupBase, teamPath) : null;

  // N5: nothing agreed or confirmed for this group yet and a team file
  // exists: this device's own items in the group are shared only after
  // "Merge into team" (findTeamOwnItems, one rule for every collection: new
  // here, or changed here — differs from the team file and the base). After
  // a switch only what the group held before the previous team group moved
  // in is judged (`within`). R2: "Take the team version" replaces the
  // changed copies first (the pull applies it, behind the protective
  // backup), then the round goes on as usual. R6: the team file is another
  // group's — always asked ("Share this group" replaces the team file, or
  // keep the file's group), whatever this group holds.
  const ownOf = (data: TeamSyncLocalData) => rules.ownItems(data, remote, teamPath, groupBase, {
    within: switchedFrom ? actualData : null,
  });
  if (!confirmed && remote && takesTeamVersions(teamPath)) {
    const own = ownOf(localData);
    if (hasTeamOwnItems(own)) {
      localData = rules.takeVersions(localData, own, remote, groupBase, teamPath);
      local = rules.slice(localData, teamPath);
    }
  }
  let viewerMoved: { group: string; items: KeptPersonalCopy[] } | null = null;
  if (!confirmed && remote && takesTeamVersions(teamPath) && env.manager.isReadOnly?.() && rules.project(teamPath)) {
    const moved = moveViewerNewOwnItemsOut({
      data: localData,
      own: ownOf(localData),
      local,
      remote,
      groupPath: teamPath,
      projects: rules.spaces(teamPath),
      unlist: (ids) => {
        rules = rules.unlistNow(ids);
        return rules.spaces(teamPath);
      },
    });
    if (moved) {
      localData = moved.data;
      local = rules.slice(localData, teamPath);
      viewerMoved = { group: moved.group, items: moved.items };
    }
  }
  // "Share this group" was the answer to R6: the other group's file is
  // replaced. fix8 V7-A1: only that explicit answer, given for the file's
  // current group, replaces it — "Merge into team" (an answer about this
  // group's file, maybe stale: the group was renamed or switched since)
  // asks R6 again. V7-A4: the record is not confirmed before the replacing
  // upload went out (a shrink-blocked share is re-run with the same answer;
  // a confirmed record would turn it into a group mismatch).
  let replaceTeamFile = false;
  if (!adoptedGroupPath && !confirmed && remoteRaw && inspection.remoteFile) {
    if (remote ? mergeConfirmed : replaceConfirmed) {
      if (remote
        && !commitAgreement(env, watch, teamPath, { agreed: false, privateIds, renamedFrom, mergeConfirmed: true })) {
        return skip(changedRecordReason(env, teamPath));
      }
      replaceTeamFile = !remote;
    } else {
      const own = ownOf(localData);
      if (!remote || hasTeamOwnItems(own)) {
        const joinConflict = buildJoinConflict(teamPath, own, NO_COPIES, remote ? null : teamFileGroupPath);
        return skip('joinNeedsConfirmation', {
          // Fork (clowder projects, A3b, 3.13 п. 6): «удалён в проекте, у вас другая версия».
          joinConflict: removalPlan?.questions.length ? { ...joinConflict, removedInProject: removalPlan.questions } : joinConflict,
        });
      }
    }
  }
  // P4d: a private copy deleted here: the pull brings the team version in.
  const orphans = findOrphanedTeamPrivateIds(privateIds, localData, remote, teamPath);
  const pullRemote = Boolean(remote) && (
    inspection.remoteChanged
    || (takeRemote && hasTeamPayloadData(remote))
    // Nothing agreed with the team file for this group yet: take what the
    // team has before anything is uploaded (a union: nothing is removed).
    || (!agreedBase && hasTeamPayloadData(remote))
    || hasIds(orphans)
    // A switch moves the previous group's items: only a pull applies that.
    || localData !== actualData
    // Fork (clowder projects, 3.13 п. 11): a listed item missing here comes back from the file.
    || rules.hasMissingMembers(localData, remote)
  );

  // Local copies of team items outside the group stay there when the user
  // moved them out after the agreed base, or keeps them private.
  // Fork (clowder projects, A4, 3.16): another project's hosts and package
  // snippets here are never taken into this group, never asked about.
  const otherProjectItems = rules.otherProjectItems(localData);
  if (remote && hasIds(otherProjectItems)) {
    // What this project's file brings that lies in another project's group
    // here and was never agreed in this group is held outside, like «Оставить
    // мои личными» (P4c): never taken here, never removed from this file;
    // once it is gone from the other group, the pull brings it in (P4d).
    const agreedIds = agreedBase ? collectTeamItemIds(agreedBase, teamPath) : null;
    const fileIds = collectTeamItemIds(remote, teamPath);
    const held = {
      hosts: otherProjectItems.hosts.filter((id) => fileIds.hosts.has(id) && !agreedIds?.hosts.has(id)),
      snippets: otherProjectItems.snippets.filter((id) => fileIds.snippets.has(id) && !agreedIds?.snippets.has(id)),
    };
    if (hasIds(minusIds(held, privateIds))) privateIds = unionIds(privateIds, held);
  }
  let keepOutside = unionIds(
    agreedBase ? idListsOf(collectTeamItemIds(agreedBase, teamPath)) : null,
    privateIds,
    otherProjectItems,
  );
  if (pullRemote && remote) {
    // Without an agreed base nothing tells a copy the user moved out from
    // one that was never shared from here: ask before taking it over.
    const copies = joinCopies ?? (agreedBase
      ? null
      : findTeamCopiesOutsideScope(localData, remote, teamPath, {
          previousTeamGroupPath: previousAgreedGroupPath,
          skipIds: toTeamItemIdSets(unionIds(privateIds, otherProjectItems)),
        }));
    if (copies && hasTeamCopies(copies)) {
      const choice = resolutionFor(teamPath);
      if (!choice) return skip('copiesNeedConfirmation', { joinConflict: buildJoinConflict(teamPath, null, copies) });
      if (choice === 'keepPrivate') {
        privateIds = unionIds(privateIds, copies);
        if (!commitAgreement(env, watch, teamPath, { agreed: false, privateIds, renamedFrom })) {
          return skip(changedRecordReason(env, teamPath));
        }
        keepOutside = unionIds(keepOutside, copies);
      }
      // 'take': the copies move into the group; the team versions replace them.
    }
  }
  const context: TeamPushContext = {
    env,
    options,
    groupPath: teamPath,
    previousTeamGroupPath,
    keepOutsideIds: toTeamItemIdSets(keepOutside),
    privateIds,
    appliedBase: groupBase,
    watch,
    ...(replaceTeamFile ? { replaceTeamFile: true } : {}),
    rules, // Fork (clowder projects, A2b)
    removals: removalPlan, // Fork (clowder projects, A3b)
    editConflicts: who.conflicts, // Fork (clowder projects, 1.2 A6, 7.7)
    renamedFrom, // Fork (clowder projects, 1.2 A6, section 8): a file still named so is this group's
    ...(marks.writes ? { held: { marks: otherDevice?.held ?? [], state: marks } } : {}), // Fix (clowder server, F2; B5 recheck 3)
  };
  who.groupPath = teamPath; // Fork (clowder projects, 1.2 A6)
  const privateIdSets = toTeamItemIdSets(privateIds);

  // Fork (clowder projects, A2c, 6.1 M1–M3): Freedom's migration, after the
  // pull and before any upload. Every question above was answered for this
  // group; the step checks the record and the file itself.
  const migrateHere = async (
    pulledChanges: boolean,
    status: TeamSyncRunStatus,
    extra: Partial<TeamSyncRunResult>,
  ): Promise<TeamSyncRunResult | null> => {
    if (!env.migrate || afterMigration) return null;
    const outcome = await env.migrate({
      groupPath: teamPath,
      file: remoteForGroup,
      fileExists: Boolean(inspection.remoteFile),
      base: groupBase,
      record: teamSyncAgreementFor(env.readAgreement(), teamPath),
      pulledChanges,
      getLocalData: options.getLocalData,
      applyResult: options.applyResult,
      isAgreementIntact: () => isAgreementIntact(env, watch),
    });
    if (outcome.status === 'none') return null;
    if (outcome.status === 'deferred') return { status, ...extra };
    if (outcome.status === 'recordChanged') return skip(changedRecordReason(env, teamPath));
    const migrated = outcome.summary;
    if (migrated.applied) return { status, ...extra, migrated };
    // M4: nothing was written to the vault — the rest of this round runs by
    // the project's list (its answers were given for the 1.0.0 round).
    const next = await runRound(
      { trigger, getLocalData: options.getLocalData, applyResult: roundOptions.applyResult },
      env,
      true,
      marks,
      removalNotices, // Fork (clowder projects, A3b)
      who, // Fork (clowder projects, 1.2 A6)
    );
    return { ...next, ...extra, migrated };
  };

  if (pullRemote && remote && remoteRaw && inspection.remoteFile) {
    // P1 + P3: what this device holds after the pull. Deletion records this
    // device already applied never delete an item put back here since (V1).
    // Content is three-way against the agreed (else stored) base; in a true
    // race (the later PUT overwrote ours) the later upload wins.
    // Fork (clowder projects, A8 f1): nothing agreed — this device's version
    // of what gets the project's (no base knows it) stays a personal copy.
    const kept = viewerMoved ?? (!agreedBase && rules.project(teamPath)
      ? keepReplacedAsPersonalCopies({
          data: localData, local, file: remote, base: groupBase, scope: rules.scope(teamPath), projects: rules.spaces(teamPath),
        })
      : null);
    if (kept && !viewerMoved && 'data' in kept) localData = (kept as { data: TeamSyncLocalData }).data;
    const heldMerged = new Set<string>(); // Fork (clowder server, B4 review 2)
    const merged = rules.pull({
      local,
      remote: withoutAppliedTeamDeletions(remote, groupBase),
      agreedBase,
      storedBase: groupBase,
      privateIds: privateIdSets,
      teamPath,
      ...(env.itemMerge ? { itemMerge: withHeldItemsFollowed(env.itemMerge, otherDevice?.held, heldMerged) } : {}), // Fork (clowder server, B4)
    });
    const applied = rules.apply(localData, merged, teamPath, {
      previousTeamGroupPath,
      keepOutsideIds: context.keepOutsideIds,
    });
    const appliedData = toTeamCollections(applied);
    const appliedSlice = rules.slice(appliedData, teamPath);
    // Fork (clowder projects, A2e, 3.22 п. 3): held items go out as the file has them.
    const outgoingSlice = otherDevice ? rules.slice(otherDevice.hold(appliedData), teamPath) : appliedSlice;
    // Push what this device now holds (not the raw merge): incoming copies
    // that were kept out of the group locally must not be re-uploaded — but
    // only what the push invariant allows may be removed from the team file.
    const guarded = rules.guardPush({
      outgoing: outgoingSlice,
      remote,
      agreedBase,
      privateIds: privateIdSets,
      teamPath,
    });
    // Compared with the file as stored, so ciphertext a teammate's build put
    // there is replaced by our usable copy, and a file still named after
    // the old group is uploaded under the new one.
    const uploadsAfterPull = !takeRemote
      && getTeamPayloadHash(guarded.payload) !== getTeamPayloadHash(rules.view(remoteRaw, teamPath));
    // Fork (clowder projects, A2d, 3.6 п. 6): checked before anything of the
    // pull is applied, on what this device would upload.
    if (uploadsAfterPull) {
      const refused = foreignCheck(outgoingSlice, appliedData);
      if (refused) return refused;
    }
    // Nothing of the team scope changes here (and nothing moves in from the
    // previous group): skip the full vault import.
    const localChanged = localData !== actualData || getTeamPayloadHash(appliedSlice) !== getTeamPayloadHash(local);
    // R4H: never applied over a vault restored under the round; a restore
    // that lands during the apply leaves the download unrecorded and the
    // record unagreed (the next round is a union).
    if (!isAgreementIntact(env, watch)) return skip(changedRecordReason(env, teamPath));
    // Fork (clowder server, B4 review 2): held items rule K merged keep their marks (written before the apply).
    // B5 review (M1): so does a held item the pull changed without rule K (a teammate's edit of another
    // field) — that is no edit here, and nothing of it may leave before the answer 3.22.
    const followed = env.itemMerge ? withAllHeld(heldMerged, otherDevice?.held) : heldMerged;
    if (localChanged && followed.size > 0) followMergedHeldItems(marks, appliedSlice, followed);
    if (localChanged) await Promise.resolve(options.applyResult(applied, { basedOn: actualData })); // Fork (clowder projects, 3.23)
    if (!isAgreementIntact(env, watch)) return skip(changedRecordReason(env, teamPath));
    await manager.commitRemoteInspection(provider, inspection.remoteFile, remote, {
      recordDownload: true,
    });
    // Fork (clowder projects, 1.2 A6 r3, 7.7): the base is the pulled file now;
    // what still goes against a teammate's version keeps where its edit
    // started until an upload goes (a failed upload, M4, a skip below).
    if (uploadsAfterPull) manager.holdProjectEdits?.(guarded.payload, renamedFrom);
    else manager.releaseProjectEdits?.();
    // Until this device uploads under the new name, the file keeps the old one.
    const stillRenamed = renamedFrom && readTeamGroupPathFromPayload(remoteRaw) === renamedFrom ? renamedFrom : null;
    if (!commitAgreement(env, watch, teamPath, { agreed: true, privateIds, renamedFrom: stillRenamed }, {
      localData: appliedData,
      teamFile: remote,
    }, () => rules.commitMembers(appliedData, remote))) { // Fork (clowder projects, A2b, P4-K)
      return skip(changedRecordReason(env, teamPath));
    }
    // G2: what stayed in the previous group after a switch is named.
    const leftBehind = switchedFrom ? findTeamItemsLeftInGroup(appliedData, switchedFrom, teamPath) : null;
    const extra = {
      ...adopted,
      ...(leftBehind ? { leftInPreviousGroup: leftBehind } : {}),
      ...(kept ? { keptAsPersonal: { group: kept.group, items: kept.items } } : {}), // Fork (clowder projects, A8 f1)
    };
    // Fork (clowder projects, A2c, 6.1 M1): after the pull, before the upload.
    const migratedAfterPull = await migrateHere(localChanged, 'pulled', extra);
    if (migratedAfterPull) return migratedAfterPull;
    if (takeRemote) return { status: 'pulled', ...extra };
    if (uploadsAfterPull) {
      if (!(await pushAndAgree({ ...context, appliedBase: remote }, guarded, remote))) return skip('groupChanged');
      return withWarnings({ status: 'pulled', pushedAfterPull: true, ...extra });
    }
    return inspection.remoteChanged || localChanged
      ? { status: 'pulled', ...extra }
      : { status: 'unchanged', ...extra };
  }

  // Remote unchanged since this device's last round.
  // Fork (clowder projects, A2d): an answer above changed this device's vault
  // and no pull writes it (no project file of this group): it is written
  // here, by the rule 3.23, before anything is uploaded.
  if (localData !== actualData) {
    if (!isAgreementIntact(env, watch)) return skip(changedRecordReason(env, teamPath));
    await Promise.resolve(options.applyResult(toApplyResult(localData), { basedOn: actualData }));
  }
  // Fork (clowder projects, A2c, 6.1 M1): nothing to pull — before any upload.
  const migratedHere = await migrateHere(false, 'unchanged', adopted);
  if (migratedHere) return migratedHere;
  if (takeRemote) return { status: 'unchanged', ...adopted };
  // The team file as last seen: the inspected file, or the stored base when
  // the file is gone (it is uploaded again below). Another group's file is
  // replaced on purpose (nothing to guard).
  const guardRemote = remote ?? (inspection.remoteFile || !groupBase
    ? null
    : normalizeTeamFile(rules, groupBase, local, groupBase, teamPath));
  // Fork (clowder projects, A2e, 3.22 п. 3): held items go out as the file has them.
  const outgoingLocal = otherDevice ? rules.slice(otherDevice.hold(localData), teamPath) : local;
  const guarded = rules.guardPush({
    outgoing: outgoingLocal,
    remote: guardRemote,
    agreedBase,
    privateIds: privateIdSets,
    teamPath,
  });
  // Fork (clowder projects, A2e, 3.22 п. 2): a copy another device of yours
  // moved out of the group is remembered as private (P4c) also by a round
  // that sends nothing — so the file keeps its version once the mark is gone.
  const rememberMovedOut = (): void => {
    if (!record || !otherDevice || !hasIds(minusIds(otherDevice.privateIds, record.privateIds))) return;
    if (isAgreementIntact(env, watch)) {
      commitAgreement(env, watch, teamPath, { agreed: record.agreed, privateIds, renamedFrom });
    }
  };
  if (!hasTeamPayloadData(guarded.payload)) {
    rememberMovedOut();
    return { status: 'unchanged', ...adopted };
  }
  // P5: "up to date" when the upload would equal the team file as stored
  // (healed, stripped and projected like everywhere else) — and only while
  // the file exists: a team file deleted from the cloud is uploaded again.
  if (remoteRaw && inspection.remoteFile) {
    const stored = normalizeTeamFile(rules, remoteRaw, local, groupBase, teamPath);
    if (getTeamPayloadHash(guarded.payload) === getTeamPayloadHash(stored)) {
      manager.releaseProjectEdits?.(); // Fork (clowder projects, 1.2 A6 r3, 7.7): nothing waits to go
      // Fork (clowder projects, A2b, P4-K): an agreed round that changes
      // nothing still restores a lost list.
      if (agreedBase && isAgreementIntact(env, watch)) rules.commitMembers(localData, stored);
      rememberMovedOut(); // Fork (clowder projects, A2e)
      return { status: 'unchanged', ...adopted };
    }
  }
  // Fork (clowder projects, A2d, 3.6 п. 6): the last line before the upload.
  const refused = foreignCheck(outgoingLocal, localData);
  if (refused) return refused;
  const pushed = await pushAndAgree(context, guarded, guardRemote);
  if (!pushed) return skip('groupChanged');
  return withWarnings({ status: 'pushed', ...adopted, ...(pushed.merged ? { mergedTeamChanges: true } : {}) });
}

/**
 * Upload the team slice right after the team key changed on the device that
 * rotates it (its pre-change round succeeded). A normal round cannot do this:
 * it decrypts the remote file, still encrypted with the old key. When the
 * remote moved meanwhile and the manager merged it, the merge is applied
 * locally exactly as in a normal push. The push invariant is checked against
 * the stored base (the team file as of the pre-change round).
 */
async function runTeamKeyRotationPushRound(
  options: Omit<TeamSyncRunOptions, 'trigger'>,
  env: TeamSyncRoundEnvironment,
): Promise<TeamSyncRunResult> {
  const skip = (reason: TeamSyncSkipReason, details: TeamSyncSkipDetails = {}): never => {
    throw new TeamSyncSkippedError(reason, details);
  };
  const { manager } = env;
  const provider = pickTeamProvider(manager);
  if (!provider) return skip('noProvider');
  if (manager.getState().syncState === 'SYNCING') return skip('busy');
  if (env.isRestoreInProgress()) return skip('restoreInProgress');
  if (env.hasInterruptedApply()) return skip('interruptedApply');
  const { groupPath } = env.readConfig();
  if (!groupPath) return { status: 'skipped', reason: 'noGroup' };
  const watch = watchAgreement(env);
  // Fork (clowder projects, A2b): this round's slice rules (1.0.0: by references).
  const sliceRules = env.sliceRules?.() ?? LEGACY_TEAM_SLICE_RULES;
  const earlyData = options.getLocalData();
  if (isLocalVaultUnloaded(earlyData, env)) return skip('vaultNotReady');
  if (!isTeamGroupPresent(earlyData, groupPath)) return skip('groupMissing');
  const earlyUnreadable = sliceRules.unreadable(sliceRules.slice(earlyData, groupPath));
  if (earlyUnreadable.length > 0) return skip('credentialsUnavailable', { credentials: earlyUnreadable });
  if (!(await env.ensureUnlocked(manager))) return skip('locked');
  const storedBase = await manager.loadSyncBase(provider);
  const previousTeamGroupPath = readTeamGroupPathFromPayload(storedBase);
  if (!isAgreementIntact(env, watch)) return skip(changedRecordReason(env, groupPath));
  // Fork (clowder projects, 3.22, 3.23; fix concurrency-0): the vault is read
  // after the waits, next to the marks, and not while a personal apply is
  // between its marks and its import (or this window does not show it yet).
  if (env.isRestoreInProgress()) return skip('restoreInProgress');
  if (options.isLocalDataBehind?.()) return skip('staleData');
  if (env.removals?.().busy()) return skip('staleData'); // Fork (clowder projects, A3b, 3.13 п. 1)
  const localData = options.getLocalData();
  if (isLocalVaultUnloaded(localData, env)) return skip('vaultNotReady');
  if (!isTeamGroupPresent(localData, groupPath)) return skip('groupMissing');
  let local = sliceRules.slice(localData, groupPath);
  const unreadable = sliceRules.unreadable(local);
  if (unreadable.length > 0) return skip('credentialsUnavailable', { credentials: unreadable });
  const record = teamSyncAgreementFor(watch.expected, groupPath);
  const renamedFrom = record?.renamedFrom ?? null;
  const groupBase = storedBaseForGroup(sliceRules, storedBase, groupPath, renamedFrom);
  // Fork (clowder projects, A2b): listed for the round = the list ∪ the base
  // (the team file as of the pre-change round, 4.3).
  const rules = sliceRules.forRound(null, groupBase);
  // Fork (clowder projects, A2e, 3.22): the marks «с другого устройства» —
  // against the stored base (the file as of the pre-change round): removed
  // items stay in the file, changed and new ones are held back.
  const otherDevice = planRoundMarks(env, newRoundMarksState(), {
    rules,
    localData,
    groupPath,
    file: groupBase,
    fileKnown: Boolean(groupBase),
    answer: null,
    privateIds: record?.privateIds ?? null,
  });
  // Fork (clowder projects, A3b, 3.13 п. 9): the journal's removals stay out of the re-upload too.
  const rotationRemovals = planRoundRemovals(env, {
    rules,
    localData: otherDevice?.data ?? localData,
    groupPath,
    file: groupBase,
    fileView: groupBase as TeamSyncPayload | null,
    fileKnown: Boolean(groupBase),
    agreedBase: null,
    storedBase: groupBase,
    confirmed: true,
    takeProjectVersion: false,
    receive: false,
  });
  const roundData = rotationRemovals?.data ?? otherDevice?.data ?? localData;
  const rotationRules = rotationRemovals?.rules ?? rules;
  if (rules.byList || otherDevice) {
    local = rotationRules.slice(roundData, groupPath);
    const unreadableListed = rotationRules.unreadable(local);
    if (unreadableListed.length > 0) return skip('credentialsUnavailable', { credentials: unreadableListed });
  }
  const agreedBase = record?.agreed ? groupBase : null;
  const privateIds = otherDevice && hasIds(otherDevice.privateIds)
    ? unionIds(record?.privateIds ?? EMPTY_IDS, otherDevice.privateIds)
    : record?.privateIds ?? EMPTY_IDS;
  const context: TeamPushContext = {
    env,
    options: { ...options, overrideShrink: false },
    groupPath,
    previousTeamGroupPath,
    keepOutsideIds: toTeamItemIdSets(unionIds(
      agreedBase ? idListsOf(collectTeamItemIds(agreedBase, groupPath)) : null,
      privateIds,
    )),
    privateIds,
    appliedBase: groupBase,
    watch,
    rules: rotationRules, // Fork (clowder projects, A2b)
    removals: rotationRemovals, // Fork (clowder projects, A3b)
  };
  const teamFile = groupBase ? normalizeTeamFile(rotationRules, groupBase, local, groupBase, groupPath) : null;
  // Fork (clowder projects, A2e, 3.22 п. 3): held items go out as the file has them.
  const outgoing = otherDevice ? rotationRules.slice(otherDevice.hold(roundData), groupPath) : local;
  const guarded = rotationRules.guardPush({
    outgoing,
    remote: teamFile,
    agreedBase,
    privateIds: toTeamItemIdSets(privateIds),
    teamPath: groupPath,
  });
  // Fork (clowder projects, A2d, 3.6 п. 6): the last line before the upload.
  const references = rotationRules.crossSpace(outgoing, roundData);
  const foreign = references ? [...references.foreign, ...references.recognizedCopies] : [];
  if (foreign.length > 0) return skip('foreignCredentials', { foreignReferences: foreign });
  const pushed = await pushAndAgree(context, guarded, teamFile);
  if (!pushed) return skip('groupChanged');
  return { status: 'pushed', ...(pushed.merged ? { mergedTeamChanges: true } : {}) };
}

// ---------------------------------------------------------------------------
// Serialization (one round at a time, in a window and across windows)
// ---------------------------------------------------------------------------

let teamSyncInFlight: Promise<TeamSyncRunResult> | null = null;

async function runExclusive(
  trigger: TeamSyncTrigger,
  task: () => Promise<TeamSyncRunResult>,
): Promise<TeamSyncRunResult> {
  if (teamSyncInFlight) {
    if (trigger === 'auto') return { status: 'skipped', reason: 'busy' };
    await teamSyncInFlight.catch(() => undefined);
  }
  const round = withTeamSyncRoundLock<TeamSyncRunResult>(
    {
      wait: trigger === 'manual',
      onBusy: () => ({ status: 'skipped', reason: 'busy' }),
    },
    task,
  );
  teamSyncInFlight = round;
  try {
    return await round;
  } finally {
    if (teamSyncInFlight === round) teamSyncInFlight = null;
  }
}

/**
 * Run one team sync round. Rounds never overlap inside a window or across
 * windows (Web Lock); an auto round requested while one is running is
 * skipped, a manual one waits.
 */
export function runTeamSyncWith(
  options: TeamSyncRunOptions,
  env: TeamSyncRoundEnvironment,
): Promise<TeamSyncRunResult> {
  return runExclusive(options.trigger, () => withStaleDataSkip(options.trigger, () => runTeamSyncRound(options, env)));
}

/** Key-rotation upload, serialized like a manual round. */
export function runTeamKeyRotationPushWith(
  options: Omit<TeamSyncRunOptions, 'trigger'>,
  env: TeamSyncRoundEnvironment,
): Promise<TeamSyncRunResult> {
  return runExclusive('manual', () => withStaleDataSkip('manual', () => runTeamKeyRotationPushRound(options, env)));
}

/**
 * Fork (clowder projects, 3.23): an apply the compare-and-set check refused
 * ends the round as skipped with 'staleData' (thrown for manual rounds, like
 * every skip). Nothing was written; without the check nothing changes.
 */
async function withStaleDataSkip(
  trigger: TeamSyncTrigger,
  run: () => Promise<TeamSyncRunResult>,
): Promise<TeamSyncRunResult> {
  try {
    return await run();
  } catch (error) {
    // Fork (clowder projects, 4.2): the project's list could not be written: the round stops.
    if (isProjectStateWriteError(error)) {
      if (trigger === 'manual') throw new TeamSyncSkippedError('projectStateWriteFailed');
      return { status: 'skipped', reason: 'projectStateWriteFailed' };
    }
    if (!isVaultDataChangedError(error)) throw error;
    if (trigger === 'manual') throw new TeamSyncSkippedError('staleData');
    return { status: 'skipped', reason: 'staleData' };
  }
}

// ---------------------------------------------------------------------------
// Team key change (driven by the Team tab's change-key dialog)
// ---------------------------------------------------------------------------

/**
 * - 'rotate': this device was in sync with the old key; after the change it
 *   re-uploads its team slice encrypted with the new key.
 * - 'catchUp': the team file is already encrypted with the new key (a
 *   teammate rotated it); after the change a normal round pulls it. A stale
 *   slice is never force-uploaded.
 * - 'none': nothing to sync (no team group or no cloud).
 */
export type TeamKeyChangeMode = 'none' | 'rotate' | 'catchUp';

/** Skip reasons that let the key change go ahead without re-encrypting. */
const KEY_CHANGE_NO_SYNC_REASONS = new Set<TeamSyncSkipReason>(['noProvider', 'noGroup', 'joinDisabled']);

/**
 * Before the team key changes: one manual round with the old key. Returns
 * how to finish after the change. Errors that make a key change unsafe
 * (restore in progress, unreadable credentials, missing group, network...)
 * are rethrown so the dialog keeps the old key.
 */
export async function prepareTeamKeyChange(input: {
  groupPath: string | null;
  providerConnected: boolean;
  runManualRound: () => Promise<TeamSyncRunResult>;
}): Promise<TeamKeyChangeMode> {
  if (!input.groupPath || !input.providerConnected) return 'none';
  try {
    await input.runManualRound();
    return 'rotate';
  } catch (error) {
    if (isTeamDecryptFailure(error)) return 'catchUp';
    if (error instanceof TeamSyncSkippedError && KEY_CHANGE_NO_SYNC_REASONS.has(error.reason)) {
      return 'none';
    }
    throw error;
  }
}

/** After the team key changed: finish according to `mode`. */
export async function finishTeamKeyChange(
  mode: TeamKeyChangeMode,
  actions: {
    runManualRound: () => Promise<TeamSyncRunResult>;
    runRotationPush: () => Promise<TeamSyncRunResult>;
  },
): Promise<TeamSyncRunResult | null> {
  if (mode === 'rotate') return actions.runRotationPush();
  if (mode === 'catchUp') return actions.runManualRound();
  return null;
}

// ---------------------------------------------------------------------------
// Background runner schedule
// ---------------------------------------------------------------------------

/**
 * Which background checks the main-window runner keeps alive:
 * - joinCheck: one check right away while joining (no group, not opted out);
 * - debounced: a round shortly after local team data changes;
 * - periodic: the 3-minute remote check — also while joining, so a device
 *   that connected before the team file existed still joins later.
 */
export function getTeamAutoSyncSchedule(input: {
  active: boolean;
  groupPath: string | null;
  joinDisabled: boolean;
}): { joinCheck: boolean; debounced: boolean; periodic: boolean } {
  const joining = input.active && !input.groupPath && !input.joinDisabled;
  const sharing = input.active && Boolean(input.groupPath);
  return { joinCheck: joining, debounced: sharing, periodic: sharing || joining };
}

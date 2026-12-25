/**
 * The Freedom migration (fork: Clowder projects,
 * docs/clowder/projects-design.md 6, 10.2 A2c).
 *
 * Freedom becomes project № 1 without being set up again, without its file
 * changing, with the same result on every device, and with nothing doubled
 * or removed. The round of Freedom (`teamSyncRound.ts`) asks this step after
 * its pull and before any upload, under the round lock:
 *
 * - M1. When the record of the current group is agreed or confirmed, this
 *   group's file was read in this round (or there is no file at all and the
 *   record is agreed: then the agreed base), and every question was
 *   answered: the list «что числится во Freedom» = the keys, identities and
 *   proxy profiles of that file (`migrationMembersFromFile`; never the base
 *   merged in, № 48–49).
 * - M2. `splitPersonalUses`: personal items that use a listed item switch to
 *   its personal copy `copyId('personal', id)`, made here; Freedom's hosts
 *   and settings are not touched. An unreadable secret: no copy, a warning.
 * - M3. One full import by the rule 3.23 (fingerprint, the vault replace
 *   lock), behind the backup «Перед переходом на проекты» of the personal
 *   queue; none when nothing changes (6.2). Then compare-and-set of the
 *   record: changed (a restore) → nothing is written. Else
 *   `space_members_v1`, then `migration_v1 = { v: 1, at, copies, skipped }`
 *   (fork: plus `notListed`, the file ids M1 left out, 3.4 / 3.4a);
 *   a failed write stops the round (`projectStateWriteFailed`) and the next
 *   round repeats M1–M3.
 *
 * A pull that just changed the vault defers the step to the next round: the
 * window does not show the pulled data yet, and the split must be computed
 * on what the vault import will be checked against (3.23).
 *
 * «Не выбрана» and «Не подключаться» erase the list and the mark (№ 50,
 * `changeFreedomGroup`).
 */

import { FREEDOM_PROJECT_ID } from '../../../domain/clowderProjects';
import {
  credentialIdsOf,
  emptySpaceMembers,
  hasCredentialIds,
  migrationMembersFromFile,
  projectFileView,
  projectGroupScope,
  splitPersonalUses,
  type ProjectSpace,
  type SpaceMembers,
  type SplitPersonalUsesWarning,
} from '../../../domain/projectSpaces';
import type { SyncPayload } from '../../../domain/sync';
import {
  buildTeamPayload,
  isTeamSyncAgreementConfirmed,
  type TeamSyncAgreement,
  type TeamSyncApplyResult,
  type TeamSyncLocalData,
} from '../../../domain/teamSync';
import {
  readTeamSyncAgreement,
  readTeamSyncConfig,
  type TeamSyncConfig,
} from '../../../infrastructure/services/teamSyncConfig';
import type { TeamSyncRunOptions } from '../teamSyncRound';
import {
  clearFreedomProjectSpace,
  hasStoredProjectMigrationMark,
  readProjectSpaceMembers,
  readProjectSpaces,
  writeProjectMigrationMark,
  writeProjectSpaceMembers,
  type ProjectMigrationMark,
} from './projectSpaceState';
import { ProjectStateWriteError } from './teamSliceRules';

// ---------------------------------------------------------------------------
// The round's hook (teamSyncRound.ts)
// ---------------------------------------------------------------------------

/** What Freedom's migration did in a round (6.1 M2–M3). */
export interface TeamSyncMigrationSummary {
  /** Personal copies made (M2). */
  copies: number;
  /** Items whose personal copy could not be made: their secret is not readable here (3.7). */
  skipped: number;
  /** The vault was written (one full import behind «Перед переходом на проекты»). */
  applied: boolean;
  /** Why each skipped copy could not be made (3.7). */
  warnings: SplitPersonalUsesWarning[];
}

/**
 * What the round hands the migration step (its `migrate` hook), after its
 * pull and before any upload, under the round lock.
 */
export interface TeamSyncMigrationInput {
  groupPath: string;
  /** This group's project file as decrypted in this round (mapped after a rename); null: none, or another group's. */
  file: SyncPayload | null;
  /** The cloud holds a file (of any group). */
  fileExists: boolean;
  /** The stored base of this group, as the round sees it (null: none). */
  base: SyncPayload | null;
  /** The record of this group now (null: none for it). */
  record: TeamSyncAgreement | null;
  /** This round's pull applied something here (this window may not show it yet). */
  pulledChanges: boolean;
  getLocalData: () => TeamSyncLocalData;
  applyResult: TeamSyncRunOptions['applyResult'];
  /** R4H: the record is still the one this round works on (the compare-and-set of M3). */
  isAgreementIntact: () => boolean;
}

export type TeamSyncMigrationOutcome =
  /** Nothing to do (migrated already, or a condition of M1 does not hold): the round goes on. */
  | { status: 'none' }
  /** Due, but the pull just changed the vault: the round ends after its pull; the next round migrates. */
  | { status: 'deferred' }
  /** The record changed under the round (a restore, a rename): neither the list nor the mark was written. */
  | { status: 'recordChanged' }
  /** M1–M3 done: the list and `migration_v1` are written. */
  | { status: 'migrated'; summary: TeamSyncMigrationSummary };

// ---------------------------------------------------------------------------
// The step
// ---------------------------------------------------------------------------

/** Where the step reads and writes Freedom's space state (injectable for tests). */
export interface FreedomMigrationStore {
  /** Something is stored as `migration_v1`: migrated already (or a newer version's mark, never written over). */
  hasMark(): boolean;
  /** Every project here as the space functions see them (Freedom's list is not in force yet: empty). */
  readProjects(): ProjectSpace[];
  /** False when a list is stored that this version cannot read: it is never written over (4.2). */
  membersWritable(): boolean;
  /** Write `space_members_v1`; false: not written. */
  writeMembers(next: SpaceMembers): boolean;
  /** Write `migration_v1`; false: not written. */
  writeMark(mark: ProjectMigrationMark): boolean;
  now(): number;
}

/** The store of this device (localStorage, `clowder_project_local_v1:team::*`). */
export const LOCAL_FREEDOM_MIGRATION_STORE: FreedomMigrationStore = Object.freeze({
  hasMark: () => hasStoredProjectMigrationMark(FREEDOM_PROJECT_ID),
  readProjects: () => readProjectSpaces(),
  membersWritable: () => readProjectSpaceMembers(FREEDOM_PROJECT_ID).writable,
  writeMembers: (next: SpaceMembers) => writeProjectSpaceMembers(FREEDOM_PROJECT_ID, next),
  writeMark: (mark: ProjectMigrationMark) => writeProjectMigrationMark(FREEDOM_PROJECT_ID, mark),
  now: () => Date.now(),
});

const NONE: TeamSyncMigrationOutcome = Object.freeze({ status: 'none' }) as TeamSyncMigrationOutcome;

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

/**
 * The project file M1 lists from: this group's file read in this round;
 * with no file in the cloud at all (deleted) the agreed base; else none
 * (another group's file: the round asks or refuses, M1 waits).
 */
function migrationSource(input: TeamSyncMigrationInput): SyncPayload | null {
  if (input.file) return input.file;
  return !input.fileExists && input.record?.agreed && input.base ? input.base : null;
}

/**
 * Freedom's migration step (the round's `migrate` hook): M1–M3 once, as the
 * module comment describes. Returns what the round does next.
 */
export function createFreedomMigrationStep(
  store: FreedomMigrationStore = LOCAL_FREEDOM_MIGRATION_STORE,
): (input: TeamSyncMigrationInput) => Promise<TeamSyncMigrationOutcome> {
  return async (input) => {
    if (store.hasMark()) return NONE;
    // M1: the record of this group is agreed or confirmed (the round asked
    // every question before), and this group's file was read here.
    if (!input.groupPath || !isTeamSyncAgreementConfirmed(input.record)) return NONE;
    const source = migrationSource(input);
    if (!source || !store.membersWritable()) return NONE;
    if (input.pulledChanges) return { status: 'deferred' };

    const data = input.getLocalData();
    const here = store.readProjects();
    const others = here.filter((project) => project.id !== FREEDOM_PROJECT_ID);
    const uid = here.find((project) => project.id === FREEDOM_PROJECT_ID)?.uid ?? FREEDOM_PROJECT_ID;
    const before: ProjectSpace = { id: FREEDOM_PROJECT_ID, uid, groupPath: input.groupPath, members: {} };
    const scope = projectGroupScope(before, [before, ...others]);
    const fileView = projectFileView(source, scope, {
      heal: { preferred: data as SyncPayload, fallback: input.base },
    });
    const listed = migrationMembersFromFile(
      fileView,
      data,
      credentialIdsOf(buildTeamPayload(data, input.groupPath)),
      before,
      [before, ...others],
    );

    // M2: personal uses of what is listed now switch to personal copies.
    const freedom: ProjectSpace = { ...before, members: listed.members };
    const split = splitPersonalUses(data, [freedom, ...others]);

    // M3: one full import behind «Перед переходом на проекты» (3.23), none
    // when nothing changes (6.2).
    if (split.changed) {
      await Promise.resolve(input.applyResult(toApplyResult(split.data), {
        basedOn: data,
        backupReason: 'before_project_migration',
      }));
    }
    // Compare-and-set of the record: a restore landed meanwhile → the list
    // and the mark are not written; the next round repeats M1–M3.
    if (!input.isAgreementIntact()) return { status: 'recordChanged' };
    if (!store.writeMembers(listed.members)) throw new ProjectStateWriteError('list');
    // Fork (clowder projects, 3.4 / 3.4a): what M1 left out stays out — the
    // rounds by the list never count it as Freedom's through the file or the
    // stored base, so they skip (`idCollision`) instead of sending it.
    const notListed = emptySpaceMembers();
    for (const entry of [...listed.collisions, ...listed.inOtherProject]) notListed[entry.kind].push(entry.id);
    const mark: ProjectMigrationMark = {
      v: 1,
      at: store.now(),
      copies: split.created.length,
      skipped: split.warnings.length,
      ...(hasCredentialIds(notListed) ? { notListed } : {}),
    };
    if (!store.writeMark(mark)) throw new ProjectStateWriteError('migration mark');
    return {
      status: 'migrated',
      summary: { copies: mark.copies, skipped: mark.skipped, applied: split.changed, warnings: split.warnings },
    };
  };
}

// ---------------------------------------------------------------------------
// «Не выбрана» (№ 50)
// ---------------------------------------------------------------------------

export interface FreedomGroupChangeDependencies {
  readConfig(): TeamSyncConfig;
  readAgreement(): { groupPath: string | null; renamedFrom: string | null };
  /** Erase Freedom's list and `migration_v1`; false: something is still stored. */
  clear(): boolean;
}

const LOCAL_FREEDOM_GROUP_CHANGE: FreedomGroupChangeDependencies = Object.freeze({
  readConfig: readTeamSyncConfig,
  readAgreement: readTeamSyncAgreement,
  clear: clearFreedomProjectSpace,
});

/**
 * A change of Freedom's group made in the Team tab (`change`: «Не выбрана»,
 * «Не подключаться», another group, «Переключиться на группу X»). «Не
 * выбрана» and «Не подключаться» erase the list and `migration_v1` (№ 50);
 * so does another group (fork: the safest reading — the list was taken from
 * the previous group's file; M1 runs again from the new group's file once
 * it is confirmed). Only «Переключиться на группу X» that moves the agreed
 * record (`renamedFrom`, the same project file renamed by a teammate) keeps
 * them, as a followed rename does.
 */
export function changeFreedomGroup(
  change: () => TeamSyncConfig,
  dependencies: FreedomGroupChangeDependencies = LOCAL_FREEDOM_GROUP_CHANGE,
): TeamSyncConfig {
  const before = dependencies.readConfig().groupPath;
  const next = change();
  if (next.groupPath && next.groupPath === before) return next;
  const record = dependencies.readAgreement();
  const moved = Boolean(next.groupPath && before)
    && record.groupPath === next.groupPath && record.renamedFrom === before;
  if (!moved && !dependencies.clear()) {
    console.warn('[Clowder projects] Could not erase the Freedom project list after a group change');
  }
  return next;
}

/**
 * Before a Freedom round: without a group in the config (after «Не выбрана»,
 * or a join that will adopt one) a stored list or mark is stale — M1 needs a
 * confirmed group, and every way to drop the group erases them (also one
 * made by Clowder 1.0.0). They are erased, so the round runs by 1.0.0 rules
 * and M1 runs again from the group's file.
 */
export function clearStaleFreedomProjectSpace(
  config: TeamSyncConfig,
  clear: () => boolean = clearFreedomProjectSpace,
): void {
  if (config.groupPath) return;
  if (!clear()) console.warn('[Clowder projects] Could not erase a stale Freedom project list');
}

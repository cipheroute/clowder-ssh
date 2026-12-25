/**
 * M5: personal items keep using only personal items (fork: Clowder
 * projects, docs/clowder/projects-design.md 3.7, 6.1 M5, 6.2, 10.2 A2e).
 *
 * After the migration the personal split (`splitPersonalUses`) keeps
 * running here: on every change of the vault (3 s later, in the main
 * window) and after every project round — also while a round waits for an
 * answer. It catches personal references to project items that appear
 * afterwards: a race, a personal sync apply, an old version on another
 * device, a host taken out of a project, or the restored backup «Перед
 * переходом на проекты» (the copies are gone, `migration_v1` stays,
 * personal hosts point at Freedom's keys again). It repairs dangling
 * personal references after a failure, both ways.
 *
 * Only on this device: nothing is sent. Projects whose list is not in force
 * (Freedom before `migration_v1`) take no part (their list is empty here).
 * The result is one full replacement by the rule 3.23 (fingerprint, the
 * vault replace lock) behind a protective backup, under the round lock (it
 * never runs between another window's round and its apply), and never on a
 * vault that looks unloaded, while a restore applies or after an
 * interrupted apply.
 */

import { hasCredentialIds, splitPersonalUses, type ProjectSpace, type SplitPersonalUsesWarning } from '../../../domain/projectSpaces';
import type { TeamSyncApplyResult, TeamSyncLocalData } from '../../../domain/teamSync';
import { readInterruptedVaultApply } from '../../localVaultBackups';
import type { TeamSyncApplyContext } from '../teamSyncRound';
import { withTeamSyncRoundLock } from '../teamSyncRoundLock';
import { hasPersistedHosts, isRestoreInProgress } from './projectSyncEnvironment';
import { readProjectSpaces } from './projectSpaceState';
import { createVaultReplaceTracker, isVaultDataChangedError } from './vaultReplace';

export type PersonalSplitStatus =
  /** Nothing to switch (no project list in force, or the personal items are clean). */
  | 'none'
  /** The vault was written: personal copies made, personal references switched. */
  | 'applied'
  /** The vault changed under the apply (3.23): nothing was written; the next change runs it again. */
  | 'stale'
  /** Not now: another window's round holds the lock, a restore applies, an interrupted apply, the vault is not loaded. */
  | 'skipped';

export interface PersonalSplitOutcome {
  status: PersonalSplitStatus;
  /** Personal copies made. */
  created: number;
  /** References switched. */
  switched: number;
  /** Items whose personal copy cannot be made here (an unreadable secret, 3.7). */
  warnings: SplitPersonalUsesWarning[];
}

export interface PersonalSplitOptions {
  /** This window's vault, read now. */
  getLocalData: () => TeamSyncLocalData;
  /** The full-replacement apply of project results (applyTeamSyncResult with the context). */
  applyResult: (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => void | Promise<void>;
}

export interface PersonalSplitDependencies {
  /** Every project here (a list not in force: empty). */
  readProjects(): ProjectSpace[];
  /** The round lock, without waiting (busy: `onBusy`). */
  withRoundLock<T>(onBusy: () => T, task: () => Promise<T>): Promise<T>;
  isRestoreInProgress(): boolean;
  hasInterruptedApply(): boolean;
  hasPersistedHosts(): boolean;
}

export const LOCAL_PERSONAL_SPLIT: PersonalSplitDependencies = Object.freeze({
  readProjects: () => readProjectSpaces(),
  withRoundLock: <T>(onBusy: () => T, task: () => Promise<T>) => withTeamSyncRoundLock({ wait: false, onBusy }, task),
  isRestoreInProgress,
  hasInterruptedApply: () => Boolean(readInterruptedVaultApply()),
  hasPersistedHosts,
});

const outcome = (status: PersonalSplitStatus, warnings: SplitPersonalUsesWarning[] = []): PersonalSplitOutcome => ({
  status, created: 0, switched: 0, warnings,
});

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

/** One run of M5 (see the module comment). */
export async function runPersonalSplit(
  options: PersonalSplitOptions,
  dependencies: PersonalSplitDependencies = LOCAL_PERSONAL_SPLIT,
): Promise<PersonalSplitOutcome> {
  const projects = dependencies.readProjects().filter((project) => project.listInForce !== false);
  if (!projects.some((project) => project.groupPath && hasCredentialIds(project.members))) return outcome('none');
  return dependencies.withRoundLock(() => outcome('skipped'), async () => {
    if (dependencies.isRestoreInProgress() || dependencies.hasInterruptedApply()) return outcome('skipped');
    const tracker = createVaultReplaceTracker({ getLocalData: options.getLocalData });
    const data = tracker.getLocalData();
    // A window whose vault is not loaded yet would replace the vault with its empty collections.
    if ((data.hosts?.length ?? 0) === 0 && dependencies.hasPersistedHosts()) return outcome('skipped');
    // The groups of every project here (a list not in force is empty, its group is still no personal one).
    const split = splitPersonalUses(data, dependencies.readProjects());
    if (!split.changed) return outcome('none', split.warnings);
    try {
      await Promise.resolve(options.applyResult(toApplyResult(split.data), {
        basedOn: data,
        compareAndSet: tracker.compareAndSetFor(data),
      }));
    } catch (error) {
      if (isVaultDataChangedError(error)) return outcome('stale', split.warnings);
      throw error;
    }
    return { status: 'applied', created: split.created.length, switched: split.switched, warnings: split.warnings };
  });
}

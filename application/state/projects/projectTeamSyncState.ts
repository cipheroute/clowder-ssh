/**
 * Device-local team sync state of each project channel (fork: Clowder
 * projects, docs/clowder/projects-design.md 4.2, 5.2, 10.2 A1d).
 *
 * - Freedom (`team`): the 1.0.0 functions of teamSyncConfig.ts, unchanged
 *   (`netcatty_team_sync_config_v1`, `netcatty_team_sync_agreement_v1`, with
 *   their cache and listeners).
 * - A `p…` project: the same rules on its own keys
 *   `clowder_project_local_v1:<id>::team_sync_config_v1` and
 *   `…::team_sync_agreement_v1`, never Freedom's.
 * - The restore epoch `netcatty_team_sync_restore_epoch_v1` is one for every
 *   project.
 *
 * A restore voids the agreement of EVERY project (P4f, 5.2): the restored
 * vault is agreed with none of the project files. A2e: it also takes away
 * the marks «с другого устройства» of every project (3.22 п. 4).
 */

import {
  CLOWDER_PROJECT_ID_PATTERN,
  clowderProjectLocalStoragePrefix,
  listClowderSyncProjects,
} from '../../../domain/clowderProjects';
import type { SyncVaultChannel } from '../../../domain/syncVault';
import {
  isTeamSyncAgreementConfirmed,
  normalizeTeamGroupPath,
  normalizeTeamSyncAgreement,
  teamSyncAgreementAfterRestore,
  VOID_TEAM_SYNC_AGREEMENT,
  type TeamSyncAgreement,
} from '../../../domain/teamSync';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';
import {
  readTeamSyncAgreement,
  readTeamSyncConfig,
  setTeamSyncGroupPath,
  voidTeamSyncAgreementForRestore,
  writeTeamSyncAgreement,
  type TeamSyncConfig,
} from '../../../infrastructure/services/teamSyncConfig';
import { readLocalClowderProjectsRegistry, readProjectTeamSyncConfig } from './projectSyncChannels';
// A2e (3.22 п. 4): a restore also takes away the marks «с другого устройства» of every project.
import { clearAllOtherDeviceMarks } from './projectOtherDeviceMarks';
// A3b (3.13 п. 10): a restore takes every project's removal journal away.
import { clearAllProjectRemovals } from './projectRemovals';

/** What a round of one project reads and writes about its config and agreement. */
export interface ProjectTeamSyncState {
  readConfig(): TeamSyncConfig;
  /** Share `groupPath`; null = "Not selected". A change of group voids the agreement (P4a). */
  setGroupPath(groupPath: string | null): TeamSyncConfig;
  readAgreement(): TeamSyncAgreement;
  writeAgreement(next: TeamSyncAgreement): void;
  /**
   * A4 (P4a for a `p…` project): the project's group was renamed or moved
   * from `from` to `to` here — the config and the agreement record follow
   * (`renamedFrom`, merge-confirmed), as Freedom's do (teamSyncConfig.ts).
   * Only while the record of `from` is agreed or confirmed (V2); null:
   * nothing followed. Freedom: null (its 1.0.0 follow does it).
   */
  followRename?(from: string, to: string): TeamSyncConfig | null;
  /** A4: «Подключиться по файлу проекта» — no group, the next round takes it from the file (not «Не выбрана»). */
  enableJoin?(): TeamSyncConfig;
  /**
   * A4: «Переключиться на группу X» after a group mismatch, on the project's
   * own keys — the rules of `switchTeamSyncGroupToTeamFile` (teamSyncConfig.ts).
   */
  switchToFileGroup?(groupPath: string): TeamSyncConfig;
}

/** The 1.0.0 functions: Freedom's state is never read or written any other way. */
const FREEDOM_TEAM_SYNC_STATE: ProjectTeamSyncState = Object.freeze({
  readConfig: readTeamSyncConfig,
  setGroupPath: setTeamSyncGroupPath,
  readAgreement: readTeamSyncAgreement,
  writeAgreement: writeTeamSyncAgreement,
});

const hasLocalStorage = (): boolean => typeof globalThis.localStorage !== 'undefined';

/** The agreement record of a `p…` project (void when missing or unreadable). */
function readStoredAgreement(storageKey: string): TeamSyncAgreement {
  if (!hasLocalStorage()) return VOID_TEAM_SYNC_AGREEMENT;
  return normalizeTeamSyncAgreement(localStorageAdapter.read<unknown>(storageKey));
}

function writeStoredAgreement(storageKey: string, next: TeamSyncAgreement): void {
  if (!localStorageAdapter.write(storageKey, normalizeTeamSyncAgreement(next))) {
    throw new Error('Unable to persist the project sync agreement');
  }
}

/** The state of `channel` (a project channel; the personal one has none). */
export function projectTeamSyncStateFor(channel: SyncVaultChannel): ProjectTeamSyncState {
  if (channel.kind !== 'project' || !channel.teamSyncConfigStorageKey || !channel.teamSyncAgreementStorageKey) {
    throw new Error('The personal sync channel has no team sync state');
  }
  if (channel.isFreedom) return FREEDOM_TEAM_SYNC_STATE;
  const configKey = channel.teamSyncConfigStorageKey;
  const agreementKey = channel.teamSyncAgreementStorageKey;
  const writeConfig = (next: TeamSyncConfig): TeamSyncConfig => {
    if (!localStorageAdapter.write(configKey, next)) {
      throw new Error('Unable to persist the project sync configuration');
    }
    return next;
  };
  return {
    readConfig: () => readProjectTeamSyncConfig(channel),
    // The rules of setTeamSyncGroupPath, on the project's own keys.
    setGroupPath: (groupPath) => {
      const normalized = normalizeTeamGroupPath(groupPath) || null;
      if (!normalized || normalized !== readProjectTeamSyncConfig(channel).groupPath) {
        writeStoredAgreement(agreementKey, VOID_TEAM_SYNC_AGREEMENT);
      }
      return writeConfig(normalized
        ? { groupPath: normalized, joinDisabled: false }
        : { groupPath: null, joinDisabled: true });
    },
    readAgreement: () => readStoredAgreement(agreementKey),
    writeAgreement: (next) => writeStoredAgreement(agreementKey, next),
    followRename: (from, to) => {
      const current = readProjectTeamSyncConfig(channel);
      if (current.groupPath !== from) return null;
      const record = readStoredAgreement(agreementKey);
      if (record.groupPath !== from || !isTeamSyncAgreementConfirmed(record)) return null;
      writeStoredAgreement(agreementKey, {
        groupPath: to,
        agreed: false,
        privateIds: record.privateIds,
        renamedFrom: record.renamedFrom ?? from,
        mergeConfirmed: true,
      });
      // Not setGroupPath: a followed rename keeps the record (P4a).
      return writeConfig({ groupPath: to, joinDisabled: false });
    },
    enableJoin: () => writeConfig({ groupPath: null, joinDisabled: false }),
    switchToFileGroup: (groupPath) => {
      const next = normalizeTeamGroupPath(groupPath);
      const current = readProjectTeamSyncConfig(channel).groupPath;
      const record = readStoredAgreement(agreementKey);
      if (!next || !current || next === current || record.groupPath !== current || !record.agreed) {
        const normalized = next || null;
        if (!normalized || normalized !== current) writeStoredAgreement(agreementKey, VOID_TEAM_SYNC_AGREEMENT);
        return writeConfig(normalized ? { groupPath: normalized, joinDisabled: false } : { groupPath: null, joinDisabled: true });
      }
      writeStoredAgreement(agreementKey, { groupPath: next, agreed: false, privateIds: record.privateIds, renamedFrom: current });
      return writeConfig({ groupPath: next, joinDisabled: false });
    },
  };
}

// ---------------------------------------------------------------------------
// Restore: every project
// ---------------------------------------------------------------------------

const PROJECT_AGREEMENT_KEY_PATTERN = /^clowder_project_local_v1:(p[a-z2-7]{15})::team_sync_agreement_v1$/;

/**
 * Local ids of `p…` projects that may hold an agreement record here: the
 * bucket projects of the registry, plus every stored `p…` agreement key
 * (a registry this version cannot read must not leave one agreed).
 */
export function listProjectAgreementIds(): string[] {
  const ids = new Set<string>();
  for (const project of listClowderSyncProjects(readLocalClowderProjectsRegistry())) { // Fork (clowder server, B4)
    if (project.id !== 'team' && CLOWDER_PROJECT_ID_PATTERN.test(project.id)) ids.add(project.id);
  }
  const storage = hasLocalStorage() ? globalThis.localStorage : null;
  if (storage && typeof storage.key === 'function' && typeof storage.length === 'number') {
    for (let index = 0; index < storage.length; index += 1) {
      const match = PROJECT_AGREEMENT_KEY_PATTERN.exec(storage.key(index) ?? '');
      if (match) ids.add(match[1]);
    }
  }
  return [...ids];
}

/** The same key as the channel's `teamSyncAgreementStorageKey` (domain/syncVault.ts). */
const projectAgreementKey = (id: string): string => `${clowderProjectLocalStoragePrefix(id)}team_sync_agreement_v1`;

/**
 * A full vault restore is about to apply (P4f, 5.2): the restore epoch,
 * shared by every project, counts up and Freedom's record is voided exactly
 * as in 1.0.0 (`voidTeamSyncAgreementForRestore`); then the record of every
 * other project stops being agreed (and merge-confirmed) the same way. A
 * failed write throws: the restore must not go ahead with a project agreed.
 */
export function voidAllProjectAgreementsForRestore(): void {
  voidTeamSyncAgreementForRestore();
  for (const id of listProjectAgreementIds()) {
    const key = projectAgreementKey(id);
    const record = readStoredAgreement(key);
    if (!record.groupPath) continue;
    writeStoredAgreement(key, teamSyncAgreementAfterRestore(record));
  }
  // A2e (3.22 п. 4, PSYNC-6): the restored vault is no apply of the personal
  // channel; the marks of every project go (the next round of each is a
  // union or asks, N5). One that cannot be removed is harmless: a mark only
  // ever holds an item back or takes one back from the project file.
  if (!clearAllOtherDeviceMarks(['team', ...listProjectAgreementIds()])) {
    console.warn('[Clowder projects] Could not remove the marks «с другого устройства» on restore');
  }
  // A3b (3.13 п. 10): the removal journals go too — after a restore a removal
  // is judged by the file's records alone (hash equal: removed, else N5).
  if (!clearAllProjectRemovals(['team', ...listProjectAgreementIds()])) {
    console.warn('[Clowder projects] Could not remove the removal journals on restore');
  }
}

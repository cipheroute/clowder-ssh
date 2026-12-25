/**
 * «Работала старая версия» (fork: Clowder projects,
 * docs/clowder/projects-design.md 6.4, № 31; carry-over of A3a).
 *
 * Clowder 1.0.0 keeps Freedom working on the same keys and file, but it
 * knows none of the project rules. When this version starts again after an
 * older one ran, nothing that changed there may leave as this device's own:
 * the agreement of EVERY project is voided as after a restore (P4f: the
 * shared restore epoch +1, the marks «с другого устройства» go — the
 * removal journal joins them in A3b), so the first round of each project is
 * a union and asks (N5) where the group differs.
 *
 * The mark `clowder_last_run_v1` (device-wide, never synced) holds what this
 * version saw when it last ran: the upstream version-change stamp, a hash of
 * Freedom's agreement record and a stamp of the team file Freedom's manager
 * last synced (`ClowderLastRun`, domain/clowderProjects.ts;
 * clowderLastRunMark.ts). It is
 * - compared ONLY at the start of the main window, before its
 *   version-change backup and before any round of the app run
 *   (`ensureClowderLastRunChecked`). Other windows (Settings) and later
 *   rounds compare nothing: within one run of the app only this version
 *   changes the data, so a difference there is this version's own (a group
 *   picked in Settings, a round of another window under way);
 * - written after the version-change backup at start and after every
 *   Freedom round (`noteClowderLastRun`), followed sign by sign around this
 *   version's own writes outside a round (`beginClowderLastRunFollow`), and
 *   rewritten right after a detected run of an older version was handled.
 *
 * A detected run that cannot be handled (the void fails) stays in the mark
 * (`olderRunPending`): every window handles it before its next round, no
 * round goes until then, and nothing rewrites the mark meanwhile. When even
 * that cannot be stored, only the main window knows: its rounds check again.
 *
 * Limit (section 9, row 44): when 1.0.0 neither backed up nor synced
 * Freedom, nothing tells — its edits in project groups leave as yours.
 */

import {
  CLOWDER_LAST_RUN_STORAGE_KEY,
  clowderOlderRunPending,
  detectOlderVersionRun,
  parseClowderLastRun,
  type ClowderLastRun,
  type ClowderOlderRunSign,
} from '../../../domain/clowderProjects';
import packageJson from '../../../package.json';
import {
  LOCAL_CLOWDER_LAST_RUN_STORAGE,
  readClowderLastRunSigns,
  type ClowderLastRunStorage,
} from './clowderLastRunMark';
import { voidAllProjectAgreementsForRestore } from './projectTeamSyncState';

export { readClowderLastRunSigns } from './clowderLastRunMark';

export interface ClowderLastRunDependencies extends ClowderLastRunStorage {
  /** This build's version. */
  version: string;
  now(): number;
  /** Void every project's agreement as after a restore (throws when it cannot). */
  voidAllAgreements(): void;
}

export const LOCAL_CLOWDER_LAST_RUN: ClowderLastRunDependencies = Object.freeze({
  readString: LOCAL_CLOWDER_LAST_RUN_STORAGE.readString,
  writeString: LOCAL_CLOWDER_LAST_RUN_STORAGE.writeString,
  version: String(packageJson.version ?? ''),
  now: () => Date.now(),
  voidAllAgreements: voidAllProjectAgreementsForRestore,
});

const readStoredMark = (dependencies: ClowderLastRunDependencies): ClowderLastRun | null =>
  parseClowderLastRun(dependencies.readString(CLOWDER_LAST_RUN_STORAGE_KEY));

/** The mark with the signs as they are now (no `olderRunPending`); false: not stored. */
function writeCurrentMark(dependencies: ClowderLastRunDependencies): boolean {
  const mark: ClowderLastRun = {
    v: 1,
    version: dependencies.version,
    ...readClowderLastRunSigns(dependencies),
    at: dependencies.now(),
  };
  if (dependencies.writeString(CLOWDER_LAST_RUN_STORAGE_KEY, JSON.stringify(mark))) return true;
  console.warn('[Clowder projects] Could not store clowder_last_run_v1');
  return false;
}

/**
 * Write `clowder_last_run_v1` with the signs as they are now (false: not
 * stored). Never over the run of an older version that waits to be handled.
 */
export function noteClowderLastRun(dependencies: ClowderLastRunDependencies = LOCAL_CLOWDER_LAST_RUN): boolean {
  try {
    if (clowderOlderRunPending(readStoredMark(dependencies)).length > 0) {
      console.warn('[Clowder projects] clowder_last_run_v1 kept: the run of an older version is not handled yet');
      return false;
    }
    return writeCurrentMark(dependencies);
  } catch (error) {
    console.warn('[Clowder projects] Could not store clowder_last_run_v1:', error);
    return false;
  }
}

/**
 * The run of an older version is handled: every project's agreement voided
 * as after a restore, then the mark rewritten with the signs now (which also
 * ends `olderRunPending`). Throws when the void fails: the mark keeps what
 * was found, the next round (any window) tries again.
 */
function handleOlderRun(dependencies: ClowderLastRunDependencies, signs: ClowderOlderRunSign[]): void {
  console.warn(`[Clowder projects] An older version ran since the last start (${signs.join(', ')}): every project's next round is a union`);
  dependencies.voidAllAgreements();
  writeCurrentMark(dependencies);
}

/** What the check found: the signs of an older run (empty: none); it was handled when the call returned. */
export interface ClowderLastRunCheck {
  signs: ClowderOlderRunSign[];
}

/**
 * Check `clowder_last_run_v1` against the signs now (6.4; the start of the
 * main window only). An older version ran → it is kept in the mark first
 * (`olderRunPending`: every window sees it), then every project's agreement
 * is voided as after a restore and the mark rewritten. Throws when the
 * agreements cannot be voided (no round may go on then).
 */
export function checkClowderLastRun(dependencies: ClowderLastRunDependencies = LOCAL_CLOWDER_LAST_RUN): ClowderLastRunCheck {
  const stored = readStoredMark(dependencies);
  const pending = clowderOlderRunPending(stored);
  if (pending.length > 0) {
    handleOlderRun(dependencies, pending);
    return { signs: pending };
  }
  const signs = detectOlderVersionRun(stored, readClowderLastRunSigns(dependencies));
  if (signs.length === 0 || !stored) return { signs: [] };
  if (!dependencies.writeString(CLOWDER_LAST_RUN_STORAGE_KEY, JSON.stringify({ ...stored, olderRunPending: signs }))) {
    console.warn('[Clowder projects] Could not store that an older version ran: only this window holds its rounds');
  }
  handleOlderRun(dependencies, signs);
  return { signs };
}

/** The start check of this window: not made (not the main window), failed (made again before a round), done. */
let startCheck: 'none' | 'failed' | 'done' = 'none';

/**
 * `checkClowderLastRun` once, at the start of the main window: when it
 * mounts and again (a no-op once done) before its version-change backup.
 * A failed void leaves it to be made again and throws.
 */
export function ensureClowderLastRunChecked(dependencies: ClowderLastRunDependencies = LOCAL_CLOWDER_LAST_RUN): ClowderLastRunCheck {
  if (startCheck === 'done') return { signs: [] };
  try {
    const result = checkClowderLastRun(dependencies);
    startCheck = 'done';
    return result;
  } catch (error) {
    startCheck = 'failed';
    throw error;
  }
}

/**
 * Before every project round of any window (6.4): the run of an older
 * version the start check found and could not handle is handled first;
 * in the window whose start check failed, that check is made again.
 * Nothing else is compared: what differs now is this version's own. Throws
 * when it cannot be handled: the round does not go.
 */
export function ensureOlderRunHandledBeforeRound(dependencies: ClowderLastRunDependencies = LOCAL_CLOWDER_LAST_RUN): ClowderLastRunCheck {
  if (startCheck === 'failed') return ensureClowderLastRunChecked(dependencies);
  const pending = clowderOlderRunPending(readStoredMark(dependencies));
  if (pending.length === 0) return { signs: [] };
  handleOlderRun(dependencies, pending);
  return { signs: pending };
}

/** Tests: a new window (its start check not made). */
export function resetClowderLastRunCheckForTests(): void {
  startCheck = 'none';
}

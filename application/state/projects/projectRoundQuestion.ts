/**
 * The question a project round stopped at (fork fix live-2: Clowder
 * projects, docs/clowder/projects-design.md 3.6 п. 6, 6.1 M1, 7.4).
 *
 * An automatic round (main window) that stops at a question — N5, R6, 3.4,
 * 3.4a, `foreignCredentials`, the shrink guard, a wrong key, unreadable
 * secrets — used to be only logged: the project silently stopped syncing
 * until a manual round in Settings → Команда showed the question. Now every
 * round of a project (automatic or manual, in any window) leaves the
 * question it stopped at in the device-local
 * `clowder_project_local_v1:<id>::round_question_v1`; a round that
 * completes, or finds no group to sync, takes it away. The Команда tab shows
 * it like the error of its own run, with the same answers (each answer is a
 * manual round that checks everything again); the cat button keeps an
 * «answer needed» mark and names the question in its tooltip.
 *
 * Only what the tab shows is stored (`TeamSyncErrorView`: messages, labels,
 * counts — never a secret). Not part of the personal file or of any project
 * file. Recording never changes what a round does or returns.
 */

import { useSyncExternalStore } from 'react';
import {
  clowderProjectLocalStorageKey,
  FREEDOM_PROJECT_ID,
  isClowderProjectId,
  listClowderSyncProjects,
} from '../../../domain/clowderProjects';
import { normalizeTeamGroupPath } from '../../../domain/teamSync';
import {
  LOCAL_STORAGE_ADAPTER_CHANGED_EVENT,
  localStorageAdapter,
} from '../../../infrastructure/persistence/localStorageAdapter';
import { normalizeTeamSyncConfig } from '../../../infrastructure/services/teamSyncConfig';
import {
  TeamSyncSkippedError,
  type TeamSyncRoundConfig,
  type TeamSyncRoundEnvironment,
  type TeamSyncRunResult,
} from '../teamSyncRound';
import { describeTeamSyncError, type TeamSyncErrorView } from '../teamSyncView';
import { readProjectNames } from './projectSpaceState';
import { readLocalClowderProjectsRegistry, resolveLocalSyncVaultChannel } from './projectSyncChannels';

/** Views that wait for the user: the tab offers an answer or names what to fix. */
const QUESTION_KINDS = new Set<TeamSyncErrorView['kind']>([
  'joinConfirm', // N5 (and R6 while joining)
  'foreign', // 3.6 п. 6
  'collision', // 3.4a
  'mismatch', // the file is another group's: «Переключиться на группу»
  'shrinkBlocked', // «Всё равно отправить»
  'wrongKey',
]);
/** Skip reasons that stop every round until the user acts (3.4, unreadable secrets, storage full). */
const QUESTION_SKIP_REASONS = new Set<string>([
  'idInOtherProject', 'credentialsUnavailable', 'projectStateWriteFailed',
  // Fork (clowder projects, A3a, 3.21): stops every round until a newer version, or the right file.
  'projectFileNewerFormat', 'projectFileOtherProject',
  // Fork (clowder projects, A4, 3.2): stops every round until the members rename the group.
  'projectGroupConflict',
  // Fork (clowder server, B4/B5): С1, С2, a removal from the project, no session, read-only viewer — every round stops.
  'serverForgotProject', 'serverProjectGone', 'serverWentBack', 'serverProjectRemoved', 'serverNeedsLogin', 'serverReadOnly',
]);
/** Nothing to sync any more: a question asked before is moot. */
const MOOT_SKIP_REASONS = new Set<string>(['noGroup', 'joinDisabled', 'groupMissing']);

/** True for a view the tab must keep showing until it is answered. */
export function isProjectRoundQuestionView(view: Pick<TeamSyncErrorView, 'kind'> & { reason?: unknown }): boolean {
  return QUESTION_KINDS.has(view.kind)
    || (view.kind === 'skipped' && typeof view.reason === 'string' && QUESTION_SKIP_REASONS.has(view.reason));
}

/** How a finished round changes the stored question. */
export type ProjectRoundQuestionPlan =
  | { action: 'set'; view: TeamSyncErrorView }
  | { action: 'clear' }
  /** Nothing new about the question (busy, locked, stale data, a network error…). */
  | { action: 'keep' };

const skipReasonOf = (value: unknown): string | null => {
  const reason = (value as { reason?: unknown } | null)?.reason;
  return typeof reason === 'string' ? reason : null;
};

/**
 * What the round's outcome means for the stored question. `noted`: the skip
 * the round reported (`noteSkipped`) — an automatic round's result has only
 * the reason, its question's details come from there.
 */
export function planProjectRoundQuestion(outcome:
  | { result: TeamSyncRunResult; noted?: TeamSyncSkippedError | null }
  | { error: unknown },
): ProjectRoundQuestionPlan {
  let source: unknown;
  if ('error' in outcome) {
    source = outcome.error;
    const reason = (outcome.error as { name?: unknown } | null)?.name === 'TeamSyncSkippedError' ? skipReasonOf(outcome.error) : null;
    if (reason && MOOT_SKIP_REASONS.has(reason)) return { action: 'clear' };
  } else {
    const { result, noted } = outcome;
    if (result.status !== 'skipped') return { action: 'clear' };
    const reason = result.reason ?? null;
    if (!reason) return { action: 'keep' };
    if (MOOT_SKIP_REASONS.has(reason)) return { action: 'clear' };
    source = noted && noted.reason === reason
      ? noted
      : new TeamSyncSkippedError(reason, result.joinConflict ? { joinConflict: result.joinConflict } : {});
  }
  const view = describeTeamSyncError(source);
  return isProjectRoundQuestionView(view) ? { action: 'set', view } : { action: 'keep' };
}

// ---------------------------------------------------------------------------
// Storage (device-local, 4.2)
// ---------------------------------------------------------------------------

interface StoredRoundQuestion {
  v: 1;
  /** When the round first asked it. */
  at: number;
  /** The project's group when it asked (null: joining from the project file). */
  groupPath: string | null;
  view: TeamSyncErrorView;
}

const hasLocalStorage = (): boolean => typeof globalThis.localStorage !== 'undefined';

const storageKey = (projectId: string): string => clowderProjectLocalStorageKey(projectId, 'round_question_v1');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function parseStoredRoundQuestion(raw: string | null): StoredRoundQuestion | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.view)) return null;
  const view = value.view as Record<string, unknown>;
  if (typeof view.kind !== 'string' || !isProjectRoundQuestionView(view as { kind: TeamSyncErrorView['kind'] })) return null;
  if (!isRecord(view.message) || typeof view.message.key !== 'string') return null;
  if (view.kind === 'joinConfirm' && (!isRecord(view.conflict) || typeof view.conflict.groupPath !== 'string')) return null;
  if (view.kind === 'mismatch' && typeof view.remoteGroupPath !== 'string') return null;
  const groupPath = typeof value.groupPath === 'string' ? normalizeTeamGroupPath(value.groupPath) || null : null;
  return {
    v: 1,
    at: typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : 0,
    groupPath,
    view: view as unknown as TeamSyncErrorView,
  };
}

const readStored = (projectId: string): StoredRoundQuestion | null =>
  parseStoredRoundQuestion(localStorageAdapter.readString(storageKey(projectId)));

/** Store the question (the first time it was asked is kept while it stays the same). */
function writeRoundQuestion(projectId: string, config: TeamSyncRoundConfig, view: TeamSyncErrorView, now: number): void {
  const groupPath = normalizeTeamGroupPath(config.groupPath) || null;
  const stored = readStored(projectId);
  if (stored && stored.groupPath === groupPath && JSON.stringify(stored.view) === JSON.stringify(view)) return;
  const record: StoredRoundQuestion = { v: 1, at: now, groupPath, view };
  localStorageAdapter.write(storageKey(projectId), record);
}

/** Apply the plan of a finished round. Never throws: only what is shown depends on it. */
export function settleProjectRoundQuestion(
  projectId: string,
  readConfig: () => TeamSyncRoundConfig,
  plan: ProjectRoundQuestionPlan,
  now: number = Date.now(),
): void {
  if (plan.action === 'keep' || !hasLocalStorage() || !isClowderProjectId(projectId)) return;
  try {
    if (plan.action === 'clear') localStorageAdapter.remove(storageKey(projectId));
    else writeRoundQuestion(projectId, readConfig(), plan.view, now);
  } catch (error) {
    console.warn('[Clowder projects] The question of the round could not be stored:', error);
  }
}

/**
 * Run one round of `projectId` with its question remembered: the round gets
 * `env` with `noteSkipped`, and its outcome (result or error) settles the
 * stored question. The result and the error are passed on unchanged.
 */
export async function withProjectRoundQuestion(
  projectId: string,
  env: TeamSyncRoundEnvironment,
  run: (env: TeamSyncRoundEnvironment) => Promise<TeamSyncRunResult>,
): Promise<TeamSyncRunResult> {
  let noted: TeamSyncSkippedError | null = null;
  const watched: TeamSyncRoundEnvironment = {
    ...env,
    noteSkipped: (error) => {
      noted = error;
      env.noteSkipped?.(error);
    },
  };
  const readConfig = () => env.readConfig();
  let result: TeamSyncRunResult;
  try {
    result = await run(watched);
  } catch (error) {
    settleProjectRoundQuestion(projectId, readConfig, planProjectRoundQuestion({ error }));
    throw error;
  }
  settleProjectRoundQuestion(projectId, readConfig, planProjectRoundQuestion({ result, noted }));
  return result;
}

// ---------------------------------------------------------------------------
// Reading (the Команда tab, the cat button)
// ---------------------------------------------------------------------------

export interface ProjectRoundQuestion {
  projectId: string;
  /** The project's name (the registry's; Freedom before M0: its group). */
  name: string;
  at: number;
  view: TeamSyncErrorView;
}

/**
 * The question of `projectId` while it is still about the project's current
 * group (a question for another group, or one asked while joining after
 * «Не выбрана», is not shown). Read straight from storage, no side effects.
 */
export function readProjectRoundQuestion(projectId: string, names?: Record<string, string>): ProjectRoundQuestion | null {
  if (!hasLocalStorage() || !isClowderProjectId(projectId)) return null;
  try {
    const stored = readStored(projectId);
    if (!stored) return null;
    const channel = resolveLocalSyncVaultChannel(projectId);
    if (channel.kind !== 'project' || !channel.teamSyncConfigStorageKey) return null;
    const config = normalizeTeamSyncConfig(localStorageAdapter.read<unknown>(channel.teamSyncConfigStorageKey));
    if ((config.groupPath ?? null) !== stored.groupPath) return null;
    if (!config.groupPath && config.joinDisabled) return null;
    const name = (names ?? readProjectNames())[projectId] ?? stored.groupPath ?? projectId;
    return { projectId, name, at: stored.at, view: stored.view };
  } catch {
    return null;
  }
}

/** Every project here with a question, in registry order (Freedom first before M0). */
export function readProjectRoundQuestions(): ProjectRoundQuestion[] {
  if (!hasLocalStorage()) return [];
  let ids: string[] = [];
  let names: Record<string, string> = {};
  try {
    ids = listClowderSyncProjects(readLocalClowderProjectsRegistry()).map((project) => project.id); // Fork (clowder server, B4)
    names = readProjectNames();
  } catch {
    ids = [];
  }
  if (!ids.includes(FREEDOM_PROJECT_ID)) ids.unshift(FREEDOM_PROJECT_ID);
  return ids
    .map((id) => readProjectRoundQuestion(id, names))
    .filter((question): question is ProjectRoundQuestion => question !== null);
}

function subscribeStorageChanges(callback: () => void): () => void {
  const target = globalThis as typeof globalThis & {
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  if (typeof target.addEventListener !== 'function') return () => {};
  target.addEventListener('storage', callback);
  target.addEventListener(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, callback);
  return () => {
    target.removeEventListener?.('storage', callback);
    target.removeEventListener?.(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, callback);
  };
}

let cachedKey = '';
let cachedQuestions: ProjectRoundQuestion[] = [];

/** The questions, the same array while nothing changed (useSyncExternalStore). */
function readProjectRoundQuestionsSnapshot(): ProjectRoundQuestion[] {
  const next = readProjectRoundQuestions();
  const key = JSON.stringify(next);
  if (key !== cachedKey) {
    cachedKey = key;
    cachedQuestions = next;
  }
  return cachedQuestions;
}

/** The projects whose last round waits for an answer, kept current (this window and the others). */
export function useProjectRoundQuestions(): ProjectRoundQuestion[] {
  return useSyncExternalStore(subscribeStorageChanges, readProjectRoundQuestionsSnapshot, readProjectRoundQuestionsSnapshot);
}

/** The question of one project, kept current. */
export function useProjectRoundQuestion(projectId: string): ProjectRoundQuestion | null {
  return useProjectRoundQuestions().find((question) => question.projectId === projectId) ?? null;
}

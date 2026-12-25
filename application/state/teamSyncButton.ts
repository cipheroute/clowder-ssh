/**
 * Clowder (fork): the Team toolbar button (cat) runs a team sync on demand.
 *
 * The button lives in the top bar; the team sync runner (useTeamAutoSync) lives
 * in AppSideEffects with the vault data and importers. They talk through two
 * window events so the button needs no vault props:
 *   - TEAM_SYNC_NOW_EVENT: the button asks for a round;
 *   - TEAM_SYNC_STATE_EVENT: the runner reports 'syncing', then the outcome.
 */
import type { TeamSyncRunResult } from './teamSyncRound';

export const TEAM_SYNC_NOW_EVENT = 'clowder:team-sync-now';
export const TEAM_SYNC_STATE_EVENT = 'clowder:team-sync-state';

export type TeamSyncButtonOutcome =
  /** The round finished: pulled, pushed or nothing to do. */
  | { phase: 'ok' }
  /** Team sync is not set up here (no provider, no key, locked): nothing ran. */
  | { phase: 'notReady' }
  /** The round failed or needs an answer in Settings → Team. */
  | { phase: 'error'; reason?: string };

export type TeamSyncButtonState = { phase: 'syncing' } | TeamSyncButtonOutcome;

/**
 * Fork (clowder projects, 5.2): the request may name one project (its local
 * id); without one, every ready project is synced in turn.
 */
export interface TeamSyncNowRequest {
  projectId?: string;
}

export function requestTeamSyncNow(target: EventTarget = window, projectId?: string): void {
  target.dispatchEvent(projectId
    ? new CustomEvent<TeamSyncNowRequest>(TEAM_SYNC_NOW_EVENT, { detail: { projectId } })
    : new CustomEvent(TEAM_SYNC_NOW_EVENT));
}

export function reportTeamSyncState(state: TeamSyncButtonState, target: EventTarget = window): void {
  target.dispatchEvent(new CustomEvent<TeamSyncButtonState>(TEAM_SYNC_STATE_EVENT, { detail: state }));
}

/** Outcome of a manual round for the button: skipped rounds count as failures. */
export function teamSyncOutcomeFromResult(result: TeamSyncRunResult): TeamSyncButtonOutcome {
  if (result.status === 'skipped') return { phase: 'error', reason: result.reason };
  return { phase: 'ok' };
}

/** Manual rounds throw a skipped/needs-confirmation error instead of returning it. */
export function teamSyncOutcomeFromError(error: unknown): TeamSyncButtonOutcome {
  const reason = (error as { reason?: unknown } | null)?.reason;
  return { phase: 'error', reason: typeof reason === 'string' ? reason : undefined };
}

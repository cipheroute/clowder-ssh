import assert from 'node:assert/strict';
import test from 'node:test';

import {
  reportTeamSyncState,
  requestTeamSyncNow,
  TEAM_SYNC_NOW_EVENT,
  TEAM_SYNC_STATE_EVENT,
  teamSyncOutcomeFromError,
  teamSyncOutcomeFromResult,
  type TeamSyncButtonState,
} from './teamSyncButton';

test('team button: finished rounds are a success, skipped rounds a failure', () => {
  assert.deepEqual(teamSyncOutcomeFromResult({ status: 'pulled' }), { phase: 'ok' });
  assert.deepEqual(teamSyncOutcomeFromResult({ status: 'pushed' }), { phase: 'ok' });
  assert.deepEqual(teamSyncOutcomeFromResult({ status: 'unchanged' }), { phase: 'ok' });
  assert.deepEqual(teamSyncOutcomeFromResult({ status: 'skipped', reason: 'busy' }), { phase: 'error', reason: 'busy' });
});

test('team button: thrown manual-round errors keep their reason', () => {
  assert.deepEqual(teamSyncOutcomeFromError({ reason: 'joinNeedsConfirmation' }), { phase: 'error', reason: 'joinNeedsConfirmation' });
  assert.deepEqual(teamSyncOutcomeFromError(new Error('network')), { phase: 'error', reason: undefined });
});

test('team button: request and state travel as window events', () => {
  const target = new EventTarget();
  let asked = 0;
  const states: TeamSyncButtonState[] = [];
  target.addEventListener(TEAM_SYNC_NOW_EVENT, () => { asked += 1; });
  target.addEventListener(TEAM_SYNC_STATE_EVENT, (event) => states.push((event as CustomEvent<TeamSyncButtonState>).detail));
  requestTeamSyncNow(target);
  reportTeamSyncState({ phase: 'syncing' }, target);
  reportTeamSyncState({ phase: 'ok' }, target);
  assert.equal(asked, 1);
  assert.deepEqual(states, [{ phase: 'syncing' }, { phase: 'ok' }]);
});

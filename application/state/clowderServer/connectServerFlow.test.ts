/**
 * Fork (clowder server): the steps of «Подключить сервер» (server-design.md
 * 5.1): paste a code → register, or log in, or recover; a registration or a
 * recovery shows the recovery code, and the dialog cannot be left before
 * «Я сохранил код восстановления».
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { canCloseConnectFlow, connectFlowReducer, initialConnectFlow } from './connectServerFlow.ts';

const account = {
  serverId: 'sabcdefghijklmno', url: 'https://clowder.example.com', accountId: 'a'.repeat(32), username: 'ivan', displayName: 'Иван',
  serverRole: 'user' as const, canCreateProjects: false, instanceId: 'i'.repeat(32), serverVersion: '0.3.0', deviceName: 'Clowder · macOS',
  addedAt: 1, needsLogin: false, pendingKeys: 0, recoveryUnconfirmed: false, rejoinNeeded: 0,
};

test('paste a setup code → the registration form for that server', () => {
  let s = initialConnectFlow();
  assert.equal(s.step, 'code');
  s = connectFlowReducer(s, { type: 'inspected', kind: 'setup', url: 'https://clowder.example.com', code: 'clowder:setup:1:x' });
  assert.deepEqual({ step: s.step, kind: s.kind, url: s.url }, { step: 'register', kind: 'setup', url: 'https://clowder.example.com' });
  s = connectFlowReducer(s, { type: 'submit' });
  assert.equal(s.busy, true);
  s = connectFlowReducer(s, { type: 'failed', error: { code: 'username_taken', status: 409 } });
  assert.deepEqual({ step: s.step, busy: s.busy, error: s.error?.code }, { step: 'register', busy: false, error: 'username_taken' });
});

test('a registration shows the recovery code; no way out before «I saved it»', () => {
  let s = connectFlowReducer(initialConnectFlow(), { type: 'inspected', kind: 'invite', url: account.url, code: 'clowder:srv:1:x' });
  s = connectFlowReducer(s, { type: 'submit' });
  s = connectFlowReducer(s, { type: 'registered', account, recoveryCode: 'ABCD-EFGH', joined: null });
  assert.equal(s.step, 'recovery');
  assert.equal(s.recoveryCode, 'ABCD-EFGH');
  assert.equal(canCloseConnectFlow(s), false);
  s = connectFlowReducer(s, { type: 'savedRecoveryCode', saved: true });
  assert.equal(canCloseConnectFlow(s), true);
  s = connectFlowReducer(s, { type: 'savedRecoveryCode', saved: false });
  assert.equal(canCloseConnectFlow(s), false);
  // The code is gone from the state once the flow is finished.
  s = connectFlowReducer(connectFlowReducer(s, { type: 'savedRecoveryCode', saved: true }), { type: 'finish' });
  assert.equal(s.step, 'done');
  assert.equal(s.recoveryCode, undefined);
});

test('log in and recover start from the first step; recovery gives a new code', () => {
  let s = connectFlowReducer(initialConnectFlow(), { type: 'choose', step: 'login' });
  assert.equal(s.step, 'login');
  s = connectFlowReducer(connectFlowReducer(s, { type: 'submit' }), { type: 'loggedIn', account });
  assert.equal(s.step, 'done');
  assert.equal(canCloseConnectFlow(s), true);

  s = connectFlowReducer(initialConnectFlow(), { type: 'choose', step: 'recover' });
  s = connectFlowReducer(connectFlowReducer(s, { type: 'submit' }), { type: 'recovered', account, recoveryCode: 'NEW-CODE' });
  assert.equal(s.step, 'recovery');
  assert.equal(canCloseConnectFlow(s), false);
});

test('while a request runs the dialog stays and a second submit is ignored', () => {
  let s = connectFlowReducer(initialConnectFlow(), { type: 'choose', step: 'login' });
  s = connectFlowReducer(s, { type: 'submit' });
  assert.equal(canCloseConnectFlow(s), false);
  assert.equal(connectFlowReducer(s, { type: 'submit' }), s);
  s = connectFlowReducer(s, { type: 'back' });
  assert.equal(s.step, 'login', 'no going back while busy');
});

test('reopening the dialog starts over, even after «done» or at «log in»', () => {
  let s = connectFlowReducer(initialConnectFlow(), { type: 'choose', step: 'login' });
  s = connectFlowReducer(s, { type: 'submit' });
  s = connectFlowReducer(s, { type: 'loggedIn', account });
  assert.equal(s.step, 'done');
  assert.equal(connectFlowReducer(s, { type: 'back' }).step, 'done');
  const fresh = connectFlowReducer(s, { type: 'reset' });
  assert.deepEqual(fresh, initialConnectFlow());
  const atLogin = connectFlowReducer(s, { type: 'reset', step: 'login' });
  assert.deepEqual(atLogin, { ...initialConnectFlow(), step: 'login' });
});

test('the answer to «Next» (inspected) lands while the request runs', () => {
  let s = connectFlowReducer(initialConnectFlow(), { type: 'submit' });
  assert.equal(s.busy, true);
  s = connectFlowReducer(s, { type: 'inspected', kind: 'setup', url: account.url, code: 'clowder:setup:1:x' });
  assert.deepEqual({ step: s.step, busy: s.busy, url: s.url }, { step: 'register', busy: false, url: account.url });
});

test('a registration the server applied but this device did not keep still shows the recovery code', () => {
  let s = connectFlowReducer(initialConnectFlow(), { type: 'inspected', kind: 'setup', url: account.url, code: 'clowder:setup:1:x' });
  s = connectFlowReducer(s, { type: 'submit' });
  s = connectFlowReducer(s, { type: 'failed', error: { code: 'store_write' }, recoveryCode: 'ABCD-EFGH', applied: 'yes' });
  assert.deepEqual(
    { step: s.step, code: s.recoveryCode, applied: s.applied, origin: s.origin, error: s.error?.code, account: s.account },
    { step: 'recovery', code: 'ABCD-EFGH', applied: 'yes', origin: 'register', error: 'store_write', account: undefined },
  );
  assert.equal(canCloseConnectFlow(s), false);
  s = connectFlowReducer(s, { type: 'savedRecoveryCode', saved: true });
  s = connectFlowReducer(s, { type: 'finish' });
  assert.equal(s.step, 'done');
  assert.equal(s.recoveryCode, undefined);

  // A recovery whose answer was lost: maybe applied.
  let r = connectFlowReducer(initialConnectFlow(), { type: 'choose', step: 'recover' });
  r = connectFlowReducer(r, { type: 'submit' });
  r = connectFlowReducer(r, { type: 'failed', error: { code: 'network' }, recoveryCode: 'NEWC-ODE', applied: 'maybe' });
  assert.deepEqual({ step: r.step, applied: r.applied, origin: r.origin }, { step: 'recovery', applied: 'maybe', origin: 'recover' });
});

test('B5: an invite to a server this device has an account on → «Вступить в проект» for that account, then done with the project', () => {
  let s = connectFlowReducer(initialConnectFlow(), { type: 'inspected', kind: 'invite', url: account.url, code: 'clowder:srv:1:x', serverId: account.serverId });
  assert.deepEqual({ step: s.step, serverId: s.serverId, code: s.code }, { step: 'accept', serverId: account.serverId, code: 'clowder:srv:1:x' });
  s = connectFlowReducer(s, { type: 'submit' });
  s = connectFlowReducer(s, { type: 'failed', error: { code: 'invite_invalid' } });
  assert.deepEqual({ step: s.step, busy: s.busy, error: s.error?.code }, { step: 'accept', busy: false, error: 'invite_invalid' });
  s = connectFlowReducer(s, { type: 'submit' });
  s = connectFlowReducer(s, { type: 'accepted', projectId: 'pabcdefghijklmno', name: 'Проект 2' });
  assert.deepEqual({ step: s.step, joined: s.joinedProject }, { step: 'done', joined: { projectId: 'pabcdefghijklmno', name: 'Проект 2' } });
  // A setup code for that server still registers a new account.
  const setup = connectFlowReducer(initialConnectFlow(), { type: 'inspected', kind: 'setup', url: account.url, code: 'clowder:setup:1:x', serverId: account.serverId });
  assert.equal(setup.step, 'register');
});

test('UI-8: accepted keeps keyUpload flag so the dialog warns when key upload is pending', () => {
  let s = connectFlowReducer(initialConnectFlow(), { type: 'inspected', kind: 'invite', url: account.url, code: 'clowder:srv:1:x', serverId: account.serverId });
  s = connectFlowReducer(s, { type: 'submit' });
  s = connectFlowReducer(s, { type: 'accepted', projectId: 'pabcdefghijklmno', name: 'Проект 2', keyUpload: true });
  assert.deepEqual(s.joinedProject, { projectId: 'pabcdefghijklmno', name: 'Проект 2', keyUpload: true });
});

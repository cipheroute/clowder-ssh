/**
 * Fork (clowder server): renderer-side helpers of server accounts
 * (server-design.md 5.1, 9). Pure functions.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import {
  CLOWDER_SERVER_ERROR_CODES,
  checkNewServerPassword,
  defaultServerDeviceName,
  isValidServerUsername,
  looksLikeServerCode,
  serverErrorMessageKey,
  serverHost,
} from './accounts.ts';

const require = createRequire(import.meta.url);

test('username: the server rule (3–32, a-z 0-9 . _ -), case and spaces forgiven', () => {
  for (const ok of ['ivan', 'Ivan', ' ivan.petrov ', 'a_b-c.d', 'abc']) assert.equal(isValidServerUsername(ok), true, ok);
  for (const bad of ['ab', '-ivan', 'иван', 'ivan petrov', 'a'.repeat(33), '']) assert.equal(isValidServerUsername(bad), false, bad);
});

test('new password: at least 12 characters (code points), both fields the same', () => {
  assert.equal(checkNewServerPassword('correct horse', 'correct horse'), 'ok');
  assert.equal(checkNewServerPassword('short', 'short'), 'tooShort');
  assert.equal(checkNewServerPassword('😀'.repeat(11), '😀'.repeat(11)), 'tooShort');
  assert.equal(checkNewServerPassword('correct horse', 'correct horse!'), 'mismatch');
});

test('device name: the system only, never the computer name', () => {
  assert.equal(defaultServerDeviceName('darwin'), 'Clowder · macOS');
  assert.equal(defaultServerDeviceName('win32'), 'Clowder · Windows');
  assert.equal(defaultServerDeviceName('linux'), 'Clowder · Linux');
  assert.equal(defaultServerDeviceName('freebsd'), 'Clowder');
});

test('server codes are told from bucket invites the same way main does', () => {
  const main = require('../../electron/bridges/clowderServer/codes.cjs') as { looksLikeServerCode: (t: string) => boolean };
  for (const text of ['clowder:srv:1:abc', ' clowder:setup:1:x', 'clowder-invite:v1:abc', '', 'clowder:other']) {
    assert.equal(looksLikeServerCode(text), main.looksLikeServerCode(text), text);
  }
});

test('every error code the bridge or the server can give has its own text key', () => {
  for (const code of ['invalid_credentials', 'username_taken', 'code_invalid', 'invite_invalid', 'rate_limited', 'network',
    'client_too_old', 'kdf_profile', 'account_keys', 'session_ended', 'app_locked', 'secure_storage_unavailable', 'weak_password',
    'other_account', 'recovery_code', 'recovery_expired', 'account_disabled', 'project_key_changed', 'project_key_unverified']) {
    assert.ok(CLOWDER_SERVER_ERROR_CODES.includes(code), code);
    assert.equal(serverErrorMessageKey(code), `clowderServer.error.${code}`);
  }
  assert.equal(serverErrorMessageKey('something_new'), 'clowderServer.error.unknown');
});

test('serverHost shows the host (and port) of an origin', () => {
  assert.equal(serverHost('https://clowder.example.com'), 'clowder.example.com');
  assert.equal(serverHost('http://127.0.0.1:8787'), '127.0.0.1:8787');
  assert.equal(serverHost('nonsense'), 'nonsense');
});

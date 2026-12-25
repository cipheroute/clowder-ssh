/**
 * Fork (clowder server): the presentational parts of «Серверы Clowder»
 * (server-design.md 5.1, 5.3, 5.5): the account card, the recovery code
 * panel and the invite outcome, rendered with the real ru/en strings.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import en from '../application/i18n/locales/en.ts';
import ru from '../application/i18n/locales/ru.ts';
import { JoinedNotice, RecoveryCodePanel, ServerAccountCard } from './clowderServer/ServerAccountViews.tsx';

const translate = (messages: Record<string, string>) => (key: string, values?: Record<string, string | number>) =>
  (messages[key] ?? key).replace(/\{(\w+)\}/g, (_m, name) => String(values?.[name] ?? `{${name}}`));
const tRu = translate(ru);
const tEn = translate(en);

const account = {
  serverId: 'sabcdefghijklmno', url: 'https://clowder.example.com', accountId: 'a'.repeat(32), username: 'ivan', displayName: 'Иван',
  serverRole: 'admin' as const, canCreateProjects: true, instanceId: 'i'.repeat(32), serverVersion: '0.3.0',
  deviceName: 'Clowder · macOS', addedAt: 1, needsLogin: false, pendingKeys: 0,
  recoveryUnconfirmed: false, rejoinNeeded: 0,
};
const noop = () => {};

test('account card: host, who, role, this device and the actions', () => {
  const html = renderToStaticMarkup(<ServerAccountCard t={tRu} account={account} onLogin={noop} onDevices={noop} onPassword={noop} onLogout={noop} />);
  for (const text of ['clowder.example.com', 'Вы: Иван (ivan)', 'Админ сервера', 'Это устройство: Clowder · macOS', 'Устройства', 'Сменить пароль', 'Выйти']) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(!html.includes('Нужно войти снова'));
  assert.ok(!html.includes('>Войти<'));
});

test('account card when the session ended: «Log in again», no device or password actions', () => {
  const html = renderToStaticMarkup(
    <ServerAccountCard t={tEn} account={{ ...account, needsLogin: true, pendingKeys: 2, serverRole: 'user' }} onLogin={noop} onDevices={noop} onPassword={noop} onLogout={noop} />,
  );
  assert.ok(html.includes('Log in again'));
  assert.ok(html.includes('Project keys waiting to reach the server: 2'));
  assert.ok(html.includes('Member'));
  assert.ok(html.includes('>Log in<'));
  assert.ok(!html.includes('Change password'));
  assert.ok(!html.includes('>Devices<'));
});

test('recovery code panel: the code, copy, and «Done» only after «I saved it»', () => {
  const before = renderToStaticMarkup(<RecoveryCodePanel t={tRu} code="ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ" saved={false} onSavedChange={noop} onCopy={noop} onDone={noop} />);
  assert.ok(before.includes('ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ'));
  assert.ok(before.includes('Я сохранил код восстановления'));
  assert.ok(before.includes('показывается один раз'));
  assert.match(before, /<button[^>]*disabled=""[^>]*>Готово<\/button>/);
  const after = renderToStaticMarkup(<RecoveryCodePanel t={tRu} code="ABCD" saved onSavedChange={noop} onCopy={noop} onDone={noop} />);
  assert.doesNotMatch(after, /<button[^>]*disabled=""[^>]*>Готово<\/button>/);
});

test('invite outcome: joined with the role, or what went wrong', () => {
  const ok = renderToStaticMarkup(<JoinedNotice t={tRu} joined={{ projectId: 'p'.repeat(32), role: 'viewer', keyVersion: 1, invitedBy: 'x', meta: { name: 'Проект 2' } }} />);
  assert.ok(ok.includes('Вы вступили в проект «Проект 2» (только просмотр) по приглашению.'));
  const bad = renderToStaticMarkup(<JoinedNotice t={tRu} joined={{ projectId: 'p'.repeat(32), role: 'editor', keyVersion: 1, invitedBy: 'x', keyError: 'invite_key' }} />);
  assert.ok(bad.includes('ключ проекта из приглашения не открылся'));
  const later = renderToStaticMarkup(<JoinedNotice t={tEn} joined={{ projectId: 'p'.repeat(32), role: 'editor', keyVersion: 1, invitedBy: 'x', keyError: 'key_upload' }} />);
  assert.ok(later.includes('&quot;unnamed&quot;'), later);
});

test('invite key that did not open and the newcomer could not leave: ask the owner to remove and re-invite', () => {
  const html = renderToStaticMarkup(<JoinedNotice t={tRu} joined={{ projectId: 'p'.repeat(32), role: 'viewer', keyVersion: 1, invitedBy: 'x', keyError: 'invite_key_member' }} />);
  assert.ok(html.includes('удалить вас из участников'), html);
});

test('recovery code shown after a failure: what happened and what to do', () => {
  const yes = renderToStaticMarkup(<RecoveryCodePanel t={tRu} code="ABCD" saved={false} notice="registerApplied" onSavedChange={noop} onCopy={noop} onDone={noop} />);
  assert.ok(yes.includes('Учётка на сервере создана'), yes);
  const maybe = renderToStaticMarkup(<RecoveryCodePanel t={tEn} code="ABCD" saved={false} notice="recoverMaybe" onSavedChange={noop} onCopy={noop} onDone={noop} />);
  assert.ok(maybe.includes('did not answer'), maybe);
});

test('account card: an unconfirmed recovery code and projects left after a key change say so', () => {
  const html = renderToStaticMarkup(
    <ServerAccountCard t={tRu} account={{ ...account, recoveryUnconfirmed: true, rejoinNeeded: 1 }} onLogin={noop} onDevices={noop} onPassword={noop} onLogout={noop} onShowRecovery={noop} onDismissRejoin={noop} />,
  );
  for (const text of ['Код восстановления не подтверждён', '>Показать<', 'Попросите владельца прислать новое приглашение', '>Понятно<']) {
    assert.ok(html.includes(text), text);
  }
  const plain = renderToStaticMarkup(<ServerAccountCard t={tRu} account={account} onLogin={noop} onDevices={noop} onPassword={noop} onLogout={noop} />);
  assert.ok(!plain.includes('не подтверждён') && !plain.includes('новое приглашение'));
});

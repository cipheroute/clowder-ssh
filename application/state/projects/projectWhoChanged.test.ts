/**
 * «Кто что изменил» — the texts (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.6, 7.7, 7.4; 10.2 A6, Clowder 1.2):
 * WHO-5 (the conflict texts of 7.7), WHO-2 (a record for another content),
 * the names of members, «Последние изменения» and «Участники». The real
 * Russian and English strings.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ruTeamSyncMessages } from '../../i18n/locales/ru/teamSync.ts';
import { enTeamSyncMessages } from '../../i18n/locales/en/teamSync.ts';
import {
  describeEditConflict,
  describeProjectItemAuthors,
  describeProjectMember,
  describeProjectMembers,
  describeRecentChanges,
  describeReplacedEdit,
  PROJECT_RECENT_CHANGES_SHOWN,
  type WhoTranslate,
} from './projectWhoChanged.ts';
import type { ProjectWhoChanged } from './projectMeta.ts';

const translator = (messages: Record<string, string>): WhoTranslate => (key, values) => {
  const template = messages[key];
  assert.ok(template !== undefined, `missing text ${key}`);
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(values?.[name] ?? `{${name}}`));
};
const ru = translator(ruTeamSyncMessages);
const en = translator(enTeamSyncMessages);

const at = (day: number, hours: number, minutes: number) => new Date(2026, 9, day, hours, minutes).getTime();
const OWNER = 'device-owner-0000';
const IVAN = 'device-ivan-0000a1f3';
const IVAN_LAPTOP = 'device-ivan-0000b7c2';
const ME = 'device-me-00009e01';
const members = {
  [OWNER]: { name: 'Владелец', seenAt: at(15, 14, 5) },
  [IVAN]: { name: 'Иван', seenAt: at(15, 14, 2) },
  [ME]: { name: 'Анна', seenAt: at(15, 14, 9) },
};
const who = (extra: Partial<ProjectWhoChanged>): ProjectWhoChanged => ({
  members, authors: {}, stale: new Set<string>(), changes: [], ...extra,
});

test('WHO-5 conflict texts of 7.7', () => {
  // The round that sent: both sides changed the host, this version stayed.
  assert.equal(
    describeEditConflict(ru, { kind: 'hosts', id: 'h1', label: 'db-1', at: at(15, 14, 5), theirs: { by: IVAN, at: at(15, 14, 2) } }, members, OWNER),
    'Хост «db-1» меняли вы и Иван. Оставлена ваша версия, правка участника от 15.10\u00a014:02 заменена.',
  );
  // Ivan at his next pull: his edit was replaced by the owner's.
  assert.equal(
    describeReplacedEdit(ru, { kind: 'hosts', id: 'h1', label: 'db-1', ownAt: at(15, 14, 2), by: OWNER, at: at(15, 14, 5), hash: 'x' }, members, IVAN),
    'Ваша правка «db-1» от 15.10\u00a014:02 заменена правкой участника Владелец от 15.10\u00a014:05.',
  );
  // A key, and a version a member on an older version wrote (no record names them).
  assert.equal(
    describeEditConflict(ru, { kind: 'keys', id: 'k', label: 'deploy', at: 1, theirs: {} }, members, OWNER),
    'Ключ «deploy» меняли вы и другой участник. Оставлена ваша версия, другая заменена.',
  );
  assert.equal(
    describeReplacedEdit(ru, { kind: 'hosts', id: 'h1', label: 'db-1', hash: 'x' }, members, IVAN),
    'Ваша правка «db-1» заменена правкой другого участника.',
  );
  // Two devices of one person, no label: the device is named by the tail of its id — the time
  // has a clause of its own, never «(устройство …a1f3) (15.10 14:02)».
  const twoDevices = { ...members, [IVAN_LAPTOP]: { name: 'Иван', seenAt: 1 } };
  const tailed = describeEditConflict(ru, { kind: 'proxyProfiles', id: 'p', label: 'office', at: 1, theirs: { by: IVAN, at: at(15, 14, 2) } }, twoDevices, OWNER);
  assert.equal(tailed, 'Прокси «office» меняли вы и Иван (устройство …a1f3). Оставлена ваша версия, правка участника от 15.10\u00a014:02 заменена.');
  const labelled = describeEditConflict(
    en,
    { kind: 'hosts', id: 'h1', label: 'db-1', at: 1, theirs: { by: IVAN, at: at(15, 14, 2) } },
    { ...members, [IVAN]: { name: 'Иван', deviceLabel: 'ноутбук', seenAt: 1 } },
    OWNER,
  );
  assert.equal(labelled, 'Host «db-1» was changed by you and Иван (ноутбук). Your version was kept; their edit from 15.10\u00a014:02 was replaced.');
  for (const text of [tailed, labelled]) assert.doesNotMatch(text, /\)\s*\(/, 'no double parentheses');
  // English.
  assert.equal(
    describeEditConflict(en, { kind: 'hosts', id: 'h1', label: 'db-1', at: 1, theirs: { by: IVAN, at: at(15, 14, 2) } }, members, OWNER),
    'Host «db-1» was changed by you and Иван. Your version was kept; their edit from 15.10\u00a014:02 was replaced.',
  );
});

test('WHO-2 record with another hash → «author unknown»', () => {
  const record = { addedBy: IVAN, addedAt: at(14, 12, 3), changedBy: OWNER, changedAt: at(15, 9, 12), hash: 'v2' };
  // The record belongs to the content of the file: who added and who changed it.
  assert.equal(
    describeProjectItemAuthors(ru, who({ authors: { 'hosts:h1': record } }), 'hosts:h1', ME),
    'Добавил: Иван, 14.10\u00a012:03. Изменил: Владелец, 15.10\u00a009:12.',
  );
  // A member on an older version changed it since (the record is for another hash).
  assert.equal(
    describeProjectItemAuthors(ru, who({ authors: { 'hosts:h1': record }, stale: new Set(['hosts:h1']) }), 'hosts:h1', ME),
    'Добавил: Иван, 14.10\u00a012:03. Автор последней правки неизвестен (участник на старой версии).',
  );
  assert.equal(
    describeProjectItemAuthors(ru, who({ authors: { 'hosts:h1': { changedBy: OWNER, changedAt: 1, hash: 'v' } }, stale: new Set(['hosts:h1']) }), 'hosts:h1', ME),
    'Автор последней правки неизвестен (участник на старой версии).',
  );
  assert.equal(describeProjectItemAuthors(ru, who({}), 'hosts:h1', ME), null, 'no record: nothing is shown');
  // This device is named by its entered name in a mark, «вы» without one.
  assert.equal(
    describeProjectItemAuthors(ru, who({ authors: { 'keys:k': { addedBy: ME, addedAt: at(14, 12, 3), hash: 'k' } } }), 'keys:k', ME),
    'Добавил: Анна, 14.10\u00a012:03.',
  );
  assert.equal(describeProjectMember(ru, { [ME]: { name: '', seenAt: 1 } }, ME, ME), 'вы');
});

test('A6 7.4 / 7.6: «Участники» (the newest first, a label, this device) and «Последние изменения» (50 rows: who, what, action, when)', () => {
  const rows = describeProjectMembers(ru, { ...members, [IVAN_LAPTOP]: { name: 'Иван', deviceLabel: 'ноутбук', seenAt: at(15, 15, 0) } }, ME);
  assert.deepEqual(rows.map((row) => [row.name, row.self, row.seen]), [
    ['Иван (ноутбук)', false, '15.10\u00a015:00'],
    ['Анна', true, '15.10\u00a014:09'],
    ['Владелец', false, '15.10\u00a014:05'],
    ['Иван (устройство …a1f3)', false, '15.10\u00a014:02'], // the other device of that name has a label, this one not
  ]);
  const changes = Array.from({ length: 80 }, (_, index) => ({
    at: at(15, 10, 0) + index * 60_000, by: index % 2 ? IVAN : OWNER, kind: index % 3 ? 'hosts' : 'keys', id: `x${index}`,
    label: `item-${index}`, action: (['added', 'changed', 'removed'] as const)[index % 3],
  }));
  const recent = describeRecentChanges(ru, who({ changes }), ME);
  assert.equal(recent.length, PROJECT_RECENT_CHANGES_SHOWN);
  assert.deepEqual(
    { who: recent[0].who, what: recent[0].what, action: recent[0].action, when: recent[0].when },
    { who: 'Иван', what: 'хост «item-79»', action: 'изменил', when: '15.10\u00a011:19' },
    'the newest first',
  );
  assert.equal(recent.at(-1)?.what, 'ключ «item-30»', 'the 50th newest');
  assert.equal(recent.find((row) => row.what === 'ключ «item-78»')?.action, 'добавил');
});

/**
 * The block «С другого вашего устройства» (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.22, 7.9, 10.2 A2e) and the cat button's
 * tooltip line: texts, buttons, and which answers are offered.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';

import { ruTeamSyncMessages } from '../application/i18n/locales/ru/teamSync';
import type { OtherDeviceProjectSummary, OtherDeviceSummaryItem } from '../application/state/projects/projectOtherDevice';
import {
  describeOtherDeviceChanges,
  describeOtherDeviceTooltip,
  OtherDeviceChangesCard,
} from './projects/OtherDeviceChanges';

const messages = ruTeamSyncMessages as Record<string, string>;
const t = (key: string, values: Record<string, string | number> = {}): string =>
  (messages[key] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => String(values[name] ?? `{${name}}`));

/** One shown item as the summary carries it (the mark's what, hash and time: the answer names them). */
const item = (kind: OtherDeviceSummaryItem['kind'], id: string, label: string, what: OtherDeviceSummaryItem['what']): OtherDeviceSummaryItem =>
  ({ kind, id, label, what, hash: 'a'.repeat(64), at: 1 });

const summary = (overrides: Partial<OtherDeviceProjectSummary> = {}): OtherDeviceProjectSummary => ({
  projectId: 'pinfrastructure2',
  name: 'Проект 2',
  changed: [item('hosts', 'h1', 'db-1', 'changed'), item('hosts', 'h2', 'web-1', 'changed')],
  added: [item('hosts', 'h3', 'test-3', 'added')],
  removed: [item('proxyProfiles', 'p1', 'office', 'removed')],
  needsAnswer: true,
  ...overrides,
});

test('A2e 7.9 block: what came, the explanation and the three answers', () => {
  assert.equal(
    describeOtherDeviceChanges(t, summary()),
    'С другого вашего устройства пришли изменения «Проект 2»: изменены хосты: db-1, web-1; новые хосты: test-3; удалены прокси: office.',
  );
  const markup = renderToStaticMarkup(
    <OtherDeviceChangesCard t={t} summary={summary()} onAnswer={() => {}} />,
  );
  assert.match(markup, /data-clowder-other-device="pinfrastructure2"/);
  assert.match(markup, /Удалённое у участников не удалится и вернётся из проекта\. Изменения и новое уйдут в проект только по вашему ответу\./);
  for (const label of ['Отправить в проект', 'Взять версию проекта', 'Вынести новое в «Личные»']) {
    assert.ok(markup.includes(`>${label}</button>`), label);
  }
});

test('A2e 7.9 block: only the answers that fit; removed items alone need no answer', () => {
  const changedOnly = renderToStaticMarkup(
    <OtherDeviceChangesCard t={t} summary={summary({ added: [], removed: [] })} onAnswer={() => {}} />,
  );
  assert.ok(changedOnly.includes('>Взять версию проекта</button>'));
  assert.ok(!changedOnly.includes('Вынести новое'), 'nothing new: no «Вынести»');
  const removedOnly = renderToStaticMarkup(
    <OtherDeviceChangesCard t={t} summary={summary({ changed: [], added: [], needsAnswer: false })} onAnswer={() => {}} />,
  );
  assert.ok(!removedOnly.includes('<button'), 'no question for what only went missing');
  assert.match(removedOnly, /Удалённое у участников не удалится и вернётся из проекта\./);
  assert.doesNotMatch(removedOnly, /по вашему ответу/);
  // Many names are cut to five, with the rest counted.
  const many = summary({
    changed: Array.from({ length: 7 }, (_item, index) => item('hosts', `h${index}`, `h${index}`, 'changed')),
    added: [],
    removed: [],
  });
  assert.match(describeOtherDeviceChanges(t, many), /изменены хосты: h0, h1, h2, h3, h4 и ещё 2\./);
});

test('A2e 3.22 п. 3: the cat button tooltip counts what waits for an answer', () => {
  assert.equal(
    describeOtherDeviceTooltip(t, summary({ added: [item('keys', 'k', 'deploy', 'added')] })),
    // 1.1.1 k4: no-break spaces around the dash keep «ключей — 1» on one line in the tooltip.
    'С другого вашего устройства пришли изменения «Проект 2»: хостов\u00a0—\u00a02, ключей\u00a0—\u00a01',
  );
});

test('A2e 7.9 block (PSYNC-2): the proxy a round already took back is named next to the hosts that wait', async () => {
  const { summarizeOtherDeviceMarks } = await import('../application/state/projects/projectOtherDevice');
  const mark = (kind: 'hosts' | 'proxyProfiles', id: string, what: 'changed' | 'removed', label: string) =>
    ({ kind, id, what, hash: 'a'.repeat(64), at: 1, label });
  const waiting = [mark('hosts', 'h1', 'changed', 'db-1'), mark('hosts', 'h2', 'changed', 'web-1')];
  const shown = summarizeOtherDeviceMarks('pinfrastructure2', 'Проект 2', waiting, [mark('proxyProfiles', 'p1', 'removed', 'office')]);
  assert.ok(shown);
  const markup = renderToStaticMarkup(<OtherDeviceChangesCard t={t} summary={shown} onAnswer={() => {}} />);
  assert.ok(markup.includes(
    'С другого вашего устройства пришли изменения «Проект 2»: изменены хосты: db-1, web-1; удалены прокси: office.',
  ), markup);
  assert.ok(markup.includes('>Отправить в проект</button>') && markup.includes('>Взять версию проекта</button>'));
  // Without a question the list is not shown (only what still comes back from the file).
  const removedOnly = summarizeOtherDeviceMarks('pinfrastructure2', 'Проект 2', [mark('hosts', 'h9', 'removed', 'old-1')], [mark('proxyProfiles', 'p1', 'removed', 'office')]);
  assert.deepEqual(removedOnly?.removed.map((item) => item.label), ['old-1']);
  // A taken-back item that has a mark again is listed once, by its mark.
  const again = summarizeOtherDeviceMarks('pinfrastructure2', 'Проект 2', [...waiting, mark('proxyProfiles', 'p1', 'changed', 'office')], [mark('proxyProfiles', 'p1', 'removed', 'office')]);
  assert.deepEqual({ changed: again?.changed.map((item) => item.id), removed: again?.removed }, { changed: ['h1', 'h2', 'p1'], removed: [] });
});

test('concurrency-1 (3.22 п. 3, 7.9): an answer names exactly the marks the block showed (kind, id, what, hash, time)', async () => {
  const { shownOtherDeviceMarks, summarizeOtherDeviceMarks } = await import('../application/state/projects/projectOtherDevice');
  const mark = (id: string, what: 'changed' | 'added' | 'removed', hash: string, at: number) =>
    ({ kind: 'hosts' as const, id, what, hash: hash.repeat(64), at, label: id });
  const shown = summarizeOtherDeviceMarks('team', 'Freedom', [mark('f1', 'changed', 'a', 5), mark('n1', 'added', 'b', 6), mark('f2', 'removed', 'c', 7)]);
  assert.ok(shown);
  assert.deepEqual(shownOtherDeviceMarks(shown), [
    { kind: 'hosts', id: 'f1', what: 'changed', hash: 'a'.repeat(64), at: 5 },
    { kind: 'hosts', id: 'n1', what: 'added', hash: 'b'.repeat(64), at: 6 },
  ], 'the changed and new items it shows; a removed one needs no answer');
  // Each button of the card hands the summary it shows to the answer.
  type Element = { props: { children: unknown } };
  const seen: Array<[string, boolean]> = [];
  const card = OtherDeviceChangesCard({ t, summary: shown, onAnswer: (action, given) => seen.push([action, given === shown]) }) as unknown as Element;
  const buttons = ((card.props.children as Element[])[1].props.children as Array<{ props: { onClick: () => void } } | null>);
  for (const button of buttons) button?.props.onClick();
  assert.deepEqual(seen, [['send', true], ['take', true], ['moveOut', true]]);
});

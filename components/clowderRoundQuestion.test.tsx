/**
 * Fork fix live-2 (Clowder projects, docs/clowder/projects-design.md
 * 3.6 п. 6, 6.1 M1, 7.4): a project round stopped at a question — also an
 * automatic one in the main window — keeps the cat button marked «answer
 * needed» until it is answered, names the question in its tooltip, and the
 * Команда tab shows it with its answers without a manual round.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  pretendToBeVisual: true,
  url: 'http://localhost',
});
const { window } = dom;
const installGlobal = (key: string, value: unknown) => {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
};
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
installGlobal('window', window);
installGlobal('document', window.document);
installGlobal('navigator', window.navigator);
installGlobal('localStorage', window.localStorage);
for (const name of ['DocumentFragment', 'HTMLDivElement', 'HTMLSpanElement', 'Text', 'Range', 'Selection', 'HTMLElement', 'HTMLButtonElement', 'Element', 'SVGElement', 'Node',
  'NodeFilter', 'MutationObserver', 'CustomEvent', 'DOMRect', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'PointerEvent']) {
  installGlobal(name, (window as unknown as Record<string, unknown>)[name] ?? (window as unknown as Record<string, unknown>).Event);
}
installGlobal('getComputedStyle', window.getComputedStyle.bind(window));
installGlobal('requestAnimationFrame', window.requestAnimationFrame.bind(window));
installGlobal('cancelAnimationFrame', window.cancelAnimationFrame.bind(window));
installGlobal('ResizeObserver', ResizeObserverStub);
installGlobal('IS_REACT_ACT_ENVIRONMENT', true);
// The adapter tells this window about its writes on globalThis (in the app: the window).
installGlobal('addEventListener', window.addEventListener.bind(window));
installGlobal('removeEventListener', window.removeEventListener.bind(window));
installGlobal('dispatchEvent', window.dispatchEvent.bind(window));

const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('../application/i18n/I18nProvider.tsx');
const { TooltipProvider } = await import('./ui/tooltip.tsx');
const { TeamSyncButton, describeRoundQuestionTooltip } = await import('./top-tabs/TeamSyncButton.tsx');
const { TeamSyncStatusCard } = await import('./cloud-sync/TeamSyncSections.tsx');
const { reportTeamSyncState } = await import('../application/state/teamSyncButton.ts');
const { TeamSyncSkippedError } = await import('../application/state/teamSyncRound.ts');
const questions = await import('../application/state/projects/projectRoundQuestion.ts');
const { default: enMessages } = await import('../application/i18n/locales/en.ts');
const { default: ruMessages } = await import('../application/i18n/locales/ru.ts');

const FOREIGN = [{
  sourceKind: 'host', sourceId: 'f1', sourceLabel: 'db-1', field: 'identityFileId',
  targetKind: 'keys', targetId: 'k-personal', targetLabel: 'deploy', actions: ['addToProject', 'unlink'],
}];
const freedomConfig = () => ({ groupPath: 'Freedom', joinDisabled: false });

/** What an automatic round of Freedom leaves when it stops at «Добавить в проект». */
async function automaticRoundStopsAtForeign() {
  await questions.withProjectRoundQuestion('team', { readConfig: freedomConfig } as never, async (env) => {
    env.noteSkipped?.(new TeamSyncSkippedError('foreignCredentials', { foreignReferences: FOREIGN as never }));
    return { status: 'skipped', reason: 'foreignCredentials' };
  });
}

/** The adapter's change events go out on a timer: let them reach the hooks. */
const flush = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 5));
});

const mountedViews = new Set<{ unmount: () => Promise<void> }>();
test.afterEach(async () => {
  for (const view of [...mountedViews]) await view.unmount();
  window.localStorage.clear();
});

async function mount(element: React.ReactElement) {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider locale="en">
        <TooltipProvider>{element}</TooltipProvider>
      </I18nProvider>,
    );
  });
  const view = {
    container,
    unmount: async () => {
      if (!mountedViews.delete(view)) return;
      await act(async () => root.unmount());
      container.remove();
    },
  };
  mountedViews.add(view);
  return view;
}

const buttonOf = (container: HTMLElement) => container.querySelector('[data-clowder-team-button]') as HTMLButtonElement;

test('live-2: after an automatic round stopped at a question the cat stays marked «answer needed» and names it; a click through it opens Settings → Команда; the answer clears it', async () => {
  window.localStorage.setItem('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: 'Freedom', joinDisabled: false }));
  let opened = 0;
  const view = await mount(<TeamSyncButton onOpenSettings={() => { opened += 1; }} />);
  const button = buttonOf(view.container);
  assert.equal(button.getAttribute('data-attention'), null, 'nothing to answer yet');
  // A failed manual round without a question only flashes.
  await act(async () => reportTeamSyncState({ phase: 'error', reason: 'busy' }));
  assert.equal(opened, 0);

  await automaticRoundStopsAtForeign();
  await flush();
  assert.equal(button.getAttribute('data-attention'), 'answer', 'a lasting mark, not a 1 s flash');
  assert.ok(view.container.querySelector('[data-clowder-team-attention]'), 'the dot');
  assert.match(button.getAttribute('aria-label') ?? '', /answer needed/);
  const [question] = questions.readProjectRoundQuestions();
  const t = (key: string, values?: Record<string, string | number>) => `${key}${values ? JSON.stringify(values) : ''}`;
  const line = describeRoundQuestionTooltip(t, question);
  assert.match(line, /^projects\.roundQuestion\.tooltip/);
  assert.match(line, /"project":"Freedom"/);
  assert.match(line, /teamSync\.error\.foreignCredentials/, 'the tooltip names the question');
  for (const messages of [enMessages, ruMessages] as unknown as Array<Record<string, string>>) {
    assert.match(messages['projects.roundQuestion.tooltip'], /\{project\}.*\{message\}/);
    assert.ok(messages['projects.roundQuestion.needsAnswer']);
  }

  // The cat's own round stops at it again: the answers are in Settings → Команда.
  await act(async () => reportTeamSyncState({ phase: 'error', reason: 'foreignCredentials' }));
  assert.equal(opened, 1);

  // Answered in the tab (a manual round that completes): the mark goes.
  await questions.withProjectRoundQuestion('team', { readConfig: freedomConfig } as never, async () => ({ status: 'pulled', pushedAfterPull: true }));
  await flush();
  assert.equal(button.getAttribute('data-attention'), null);
  assert.equal(view.container.querySelector('[data-clowder-team-attention]'), null);
});

test('live-2: the Команда tab shows the stored question with its answers (no manual round needed)', async () => {
  window.localStorage.setItem('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: 'Freedom', joinDisabled: false }));
  await automaticRoundStopsAtForeign();
  const stored = questions.readProjectRoundQuestion('team');
  assert.ok(stored);
  const answers: unknown[] = [];
  const view = await mount(
    <TeamSyncStatusCard
      t={((key: string) => key) as never}
      providerName="S3"
      groupPath="Freedom"
      groupMissing={false}
      disabledReason={null}
      running={false}
      onSyncNow={() => {}}
      runError={stored.view}
      lastResult={null}
      managerError={null}
      onSwitchGroup={() => {}}
      onResolveForeign={(answer) => { answers.push(answer); }}
    />,
  );
  const alert = view.container.querySelector('[role="alert"]');
  assert.ok(alert, 'the question is shown');
  assert.match(alert.textContent ?? '', /teamSync\.error\.foreignCredentials/);
  const buttons = [...view.container.querySelectorAll('button')].map((item) => item.textContent);
  assert.ok(buttons.includes('teamSync.foreign.addToProject'));
  assert.ok(buttons.includes('teamSync.foreign.unlink'));
  const unlink = [...view.container.querySelectorAll('button')].find((item) => item.textContent === 'teamSync.foreign.unlink')!;
  await act(async () => unlink.click());
  assert.deepEqual(answers, [{ action: 'unlink' }]);

  // The tab: its own run's question first, else the stored one (hidden while it runs); header and status follow it.
  const source = readFileSync(new URL('./cloud-sync/TeamSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(source, /const roundQuestion = useProjectRoundQuestion\('team'\);/);
  assert.match(source, /const storedQuestion = running \? null : roundQuestion\?\.view \?\? null;/);
  assert.match(source, /runError=\{shownError\}/);
  assert.match(source, /questionPending: shownError\?\.kind === 'joinConfirm'/);
  assert.match(source, /: shownError \|\| groupMissing\n/);
});

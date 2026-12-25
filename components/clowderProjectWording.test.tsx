/**
 * The 1.1.0 text pass (fork: Clowder projects, docs/clowder/projects-design.md
 * 7.4, 10.2 A8): a `p…` project's page and its questions speak of the
 * project («Синхронизация проекта», «Мастер-ключ проекта», «Взять версию
 * проекта», «В файле проекта…»), Freedom keeps its 1.0.0 team wording, the
 * errors that send you to the settings name the «Проекты» tab, and the
 * restore window names every project the restore resets (P4f, 5.2).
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
for (const name of ['DocumentFragment', 'HTMLDivElement', 'HTMLSpanElement', 'HTMLInputElement', 'Text', 'Range', 'Selection', 'HTMLElement', 'HTMLButtonElement', 'Element', 'SVGElement', 'Node',
  'NodeFilter', 'MutationObserver', 'CustomEvent', 'DOMRect', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'PointerEvent', 'InputEvent']) {
  installGlobal(name, (window as unknown as Record<string, unknown>)[name] ?? (window as unknown as Record<string, unknown>).Event);
}
installGlobal('getComputedStyle', window.getComputedStyle.bind(window));
installGlobal('requestAnimationFrame', window.requestAnimationFrame.bind(window));
installGlobal('cancelAnimationFrame', window.cancelAnimationFrame.bind(window));
installGlobal('ResizeObserver', ResizeObserverStub);
installGlobal('IS_REACT_ACT_ENVIRONMENT', true);
installGlobal('addEventListener', window.addEventListener.bind(window));
installGlobal('removeEventListener', window.removeEventListener.bind(window));
installGlobal('dispatchEvent', window.dispatchEvent.bind(window));

const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('../application/i18n/I18nProvider.tsx');
const { TooltipProvider } = await import('./ui/tooltip.tsx');
const { ProjectsTab } = await import('./projects/ProjectsTab.tsx');
const { ProjectsRestoreNote } = await import('./projects/ProjectsRestoreNote.tsx');
const { projectWordingKey, withProjectWording } = await import('./projects/projectWording.ts');
const { describeRoundQuestionTooltip } = await import('./top-tabs/TeamSyncButton.tsx');
const { describeTeamSyncError } = await import('../application/state/teamSyncView.ts');
const { TeamSyncSkippedError } = await import('../application/state/teamSyncRound.ts');
const { default: en } = await import('../application/i18n/locales/en.ts');
const { default: ru } = await import('../application/i18n/locales/ru.ts');

const messages = { en, ru } as unknown as Record<'en' | 'ru', Record<string, string>>;

const P2 = 'pinfrastructure2';
const P3 = 'pnogroupyet3333';
const REGISTRY = {
  v: 1,
  projects: [
    { id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 },
    { id: P2, uid: P2, type: 'bucket', name: 'Проект 2', fileName: `clowder-project-${P2}.json`, createdAt: 2 },
  ],
};
const host = (id: string, group: string) => ({ id, label: id, hostname: `${id}.x`, port: 22, username: 'root', group, tags: [], os: 'linux' });
const VAULT = {
  hosts: [host('f1', 'Freedom'), host('i1', 'Infra'), host('h1', 'Home')],
  keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: ['Freedom', 'Infra', 'Home'], snippetPackages: [], groupConfigs: [],
  knownHosts: [],
};

function setUp(registry: unknown = REGISTRY) {
  window.localStorage.clear();
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify(registry));
  window.localStorage.setItem('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: 'Freedom', joinDisabled: false }));
  window.localStorage.setItem(`clowder_project_local_v1:${P2}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
}

const flush = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 5));
});

const mountedViews = new Set<{ unmount: () => Promise<void> }>();
test.afterEach(async () => {
  for (const view of [...mountedViews]) await view.unmount();
  window.localStorage.clear();
});

async function mount(element: React.ReactElement, locale: 'en' | 'ru') {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider locale={locale}>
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

const tab = () => (
  <ProjectsTab
    vault={VAULT as never}
    importDataFromString={() => {}}
    onBuildLocalPayload={() => ({}) as never}
    vaultReady
  />
);

const buttons = (root: ParentNode, label: string) => [...root.querySelectorAll('button')].filter((item) => item.textContent?.trim() === label);
const click = (element: Element) => act(async () => {
  (element as HTMLElement).click();
});

/** What the I18nProvider does, for one locale. */
const translator = (locale: 'en' | 'ru') => (key: string, values?: Record<string, string | number>) =>
  (messages[locale][key] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => (values?.[name] === undefined ? '' : String(values[name])));

/**
 * teamSync.* strings a `p…` page never shows (each has its reason): they
 * keep the 1.0.0 team wording.
 */
const FREEDOM_ONLY = new Set([
  'teamSync.section.team', // the 1.0.0 name of the tab («Проекты» now: teamSync.section.projects)
  'teamSync.search.label', 'teamSync.search.desc', // the settings search entry of the tab
  'teamSync.badge.tooltip', // Freedom's group badge (useTeamGroupPath)
  'teamSync.about.title', 'teamSync.about.shared', 'teamSync.about.separate', // the about card of Freedom's page
  'teamSync.providers.desc', // names Freedom's file; a `p…` page has projects.page.providersDesc
  'teamSync.backup.reason', 'teamSync.backup.panelNote', // the backups panel (every project's restore points)
  'teamSync.isolation.freedomBanner', 'teamSync.isolation.freedomBannerWebdav', // Freedom's 3.24 banner
]);
/** A restore point is named by its label in the backups list, whatever page names it. */
const stripped = (locale: 'en' | 'ru', text: string) =>
  text.split(messages[locale]['teamSync.backup.reason']).join('').replace(/\{\w+\}/g, '');
const TEAM_WORD = { en: /\bteam/i, ru: /команд/i } as const;
const teamWorded = (locale: 'en' | 'ru', text: string) => TEAM_WORD[locale].test(stripped(locale, text));
const placeholders = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

test('A8 text: every team-worded teamSync.* string a p… page can show has its project wording (en, ru): same placeholders, no team words', () => {
  const teamKeys = Object.keys(en).filter((key) => key.startsWith('teamSync.'));
  const worded = teamKeys.filter((key) => !FREEDOM_ONLY.has(key)
    && (teamWorded('en', messages.en[key]) || teamWorded('ru', messages.ru[key])));
  assert.ok(worded.length > 50, 'the page and its questions');
  for (const key of worded) {
    const wording = projectWordingKey(key);
    assert.notEqual(wording, key, `${key} has no project wording`);
    for (const locale of ['en', 'ru'] as const) {
      const text = messages[locale][wording];
      assert.equal(typeof text, 'string', `${locale} lacks ${wording}`);
      assert.ok(!teamWorded(locale, text), `${locale} ${wording} still speaks of the team: ${text}`);
      assert.deepEqual(placeholders(text), placeholders(messages[locale][key]), `${locale} ${wording}: placeholders differ from ${key}`);
    }
  }
  // Every project wording replaces a teamSync.* string, in both locales.
  const wordingKeys = (locale: 'en' | 'ru') => Object.keys(messages[locale]).filter((key) => key.startsWith('projects.wording.')).sort();
  assert.deepEqual(wordingKeys('ru'), wordingKeys('en'));
  for (const key of wordingKeys('en')) {
    const original = `teamSync.${key.slice('projects.wording.'.length)}`;
    assert.equal(typeof messages.en[original], 'string', `${key} replaces no teamSync.* string`);
    assert.equal(projectWordingKey(original), key);
  }
  // Freedom-only and neutral keys are not touched; «Взять версию проекта» names the restore point by its label.
  assert.equal(projectWordingKey('teamSync.about.title'), 'teamSync.about.title');
  assert.equal(projectWordingKey('teamSync.status.syncNow'), 'teamSync.status.syncNow');
  assert.equal(projectWordingKey('projects.list.title'), 'projects.list.title');
  for (const locale of ['en', 'ru'] as const) {
    assert.ok(messages[locale]['projects.wording.join.changedChoices'].includes(messages[locale]['teamSync.backup.reason']));
  }
  const t = withProjectWording(translator('ru'));
  assert.equal(t('teamSync.key.title'), 'Мастер-ключ проекта');
  assert.equal(t('teamSync.join.takeTeam'), 'Взять версию проекта');
  assert.equal(t('teamSync.header.title'), 'Синхронизация проекта');
  assert.match(t('teamSync.join.found', { group: 'Infra', hosts: 2 }), /^В файле проекта группа «Infra»/);
});

test('A8 text: a p… page speaks of the project (ru, en); Freedom\'s page keeps its team wording', async () => {
  for (const locale of ['ru', 'en'] as const) {
    setUp();
    const view = await mount(tab(), locale);
    await flush();
    await click(buttons(view.container.querySelector(`[data-project-id="${P2}"]`)!, messages[locale]['projects.list.open'])[0]);
    await flush();
    const text = view.container.textContent ?? '';
    assert.match(text, /Проект 2/, 'the page of P2');
    assert.ok(!TEAM_WORD[locale].test(text), `${locale}: the page of P2 speaks of the team: ${text.match(new RegExp(`.{0,60}${TEAM_WORD[locale].source}.{0,60}`, 'i'))?.[0]}`);
    assert.ok(text.includes(messages[locale]['projects.wording.key.title']), 'the master key of the project');
    assert.ok(text.includes(messages[locale]['projects.wording.providers.title']), 'the cloud of the project');
    assert.ok(text.includes(messages[locale]['projects.wording.group.label']), 'the group of the project');
    // No master key yet: the header, «Sync now» and the setup of the key.
    for (const key of ['header.noKey', 'status.needKey', 'key.setup.title', 'key.setup.desc', 'key.setup.warning', 'key.setup.submit', 'providers.needKey']) {
      assert.ok(text.includes(messages[locale][`projects.wording.${key}`]), `${locale}: projects.wording.${key}`);
    }
    await view.unmount();
  }
  // Freedom's page: the 1.0.0 team page.
  setUp();
  const view = await mount(tab(), 'ru');
  await flush();
  await click(buttons(view.container.querySelector('[data-project-id="team"]')!, ru['projects.list.open'])[0]);
  await flush();
  const freedom = view.container.textContent ?? '';
  assert.ok(freedom.includes(ru['teamSync.header.title']), 'Синхронизация команды');
  assert.ok(freedom.includes(ru['teamSync.key.title']), 'Мастер-ключ команды');
});

test('A8 text: the errors that send you to the settings name the «Проекты» tab (Freedom and p… projects)', () => {
  for (const key of ['joinNeedsConfirmation', 'credentialsUnavailable', 'copiesNeedConfirmation']) {
    for (const prefix of ['teamSync.error.', 'projects.wording.error.']) {
      assert.match(ru[`${prefix}${key}`], /Настройки → Синхронизация и облако → Проекты/, `ru ${prefix}${key}`);
      assert.doesNotMatch(ru[`${prefix}${key}`], /→ Команда/, `ru ${prefix}${key}`);
      assert.match(en[`${prefix}${key}`], /Settings → Sync & Cloud → Projects/, `en ${prefix}${key}`);
      assert.doesNotMatch(en[`${prefix}${key}`], /→ Team/, `en ${prefix}${key}`);
    }
    // The tab is named as the tab names itself.
    assert.ok(ru[`teamSync.error.${key}`].includes(`${ru['settings.tab.syncCloud']} → ${ru['teamSync.section.projects']}`));
  }
});

test('A8 text: the cat\'s tooltip words a p… project\'s question for the project, Freedom\'s for the team', () => {
  const view = describeTeamSyncError(new TeamSyncSkippedError('credentialsUnavailable'));
  const t = translator('ru');
  const p2 = describeRoundQuestionTooltip(t, { projectId: P2, name: 'Проект 2', at: 1, view } as never);
  assert.match(p2, /^«Проект 2» не синхронизируется/);
  assert.match(p2, /Обновления проекта приостановлены: .*группы проекта\. Откройте Настройки → Синхронизация и облако → Проекты/);
  assert.doesNotMatch(p2, /команд/i);
  const freedom = describeRoundQuestionTooltip(t, { projectId: 'team', name: 'Freedom', at: 1, view } as never);
  assert.match(freedom, /Обновления команды приостановлены: .*Откройте Настройки → Синхронизация и облако → Проекты/);
});

test('A8 text: the restore window names every project with a group — the restore resets each of them (P4f, 5.2)', async () => {
  setUp({ ...REGISTRY, projects: [...REGISTRY.projects, { id: P3, uid: P3, type: 'bucket', name: 'Проект 3', fileName: `clowder-project-${P3}.json`, createdAt: 3 }] });
  const ruView = await mount(<p data-note><ProjectsRestoreNote /></p>, 'ru');
  await flush();
  const note = ruView.container.querySelector('[data-note]')?.textContent ?? '';
  assert.match(note, /«Freedom» \(группа «Freedom»\)/);
  assert.match(note, /«Проект 2» \(группа «Infra»\)/);
  assert.doesNotMatch(note, /Проект 3/, 'no group: nothing to reset');
  assert.match(note, /сбрасывается/);
  // The note follows the projects (here: P2 picks no group any more).
  await act(async () => {
    window.localStorage.setItem(`clowder_project_local_v1:${P2}::team_sync_config_v1`, JSON.stringify({ groupPath: null, joinDisabled: false }));
    window.dispatchEvent(new window.StorageEvent('storage'));
  });
  await flush();
  assert.doesNotMatch(ruView.container.textContent ?? '', /Проект 2/);
  // No project with a group: no note.
  await act(async () => {
    window.localStorage.setItem('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: null, joinDisabled: true }));
    window.dispatchEvent(new window.StorageEvent('storage'));
  });
  await flush();
  assert.equal(ruView.container.textContent, '');
  await ruView.unmount();
  setUp();
  const enView = await mount(<p data-note><ProjectsRestoreNote /></p>, 'en');
  await flush();
  assert.match(enView.container.textContent ?? '', /"Freedom" \(group "Freedom"\), "Проект 2" \(group "Infra"\)/);
  // The window of the backups panel shows it.
  const panel = readFileSync(new URL('./cloud-sync/CloudSyncLocalBackupsPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /\{t\('cloudSync\.localBackups\.restoreConfirmDesc'\)\}[\s\S]{0,300}<ProjectsRestoreNote \/>/);
  assert.doesNotMatch(panel, /teamSync\.backup\.restoreNote/);
});

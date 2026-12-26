/**
 * Settings → Sync & Cloud → «Проекты» (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.4, 3.17, 7.4, 7.5, 10.2 A4): the list
 * with its cards, the page of a project, «Покинуть проект», «Войти
 * вручную» refusing before anything is stored, «Отделить копию для «B»»,
 * and the wiring of the tab.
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
const { TeamSyncStatusCard } = await import('./cloud-sync/TeamSyncSections.tsx');
const { describeTeamSyncError } = await import('../application/state/teamSyncView.ts');
const { TeamSyncSkippedError } = await import('../application/state/teamSyncRound.ts');
const questions = await import('../application/state/projects/projectRoundQuestion.ts');
const { default: en } = await import('../application/i18n/locales/en.ts');

const P2 = 'pinfrastructure2';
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

function setUp() {
  window.localStorage.clear();
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify(REGISTRY));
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

async function mount(element: React.ReactElement, locale: 'en' | 'ru' = 'en') {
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
const typeInto = (input: HTMLInputElement, value: string) => act(async () => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
});

test('A4 (7.4): the list — a card per project in registry order: name, «Облако (бакет)», group, «Нужен ответ»', async () => {
  setUp();
  await questions.withProjectRoundQuestion(P2, { readConfig: () => ({ groupPath: 'Infra', joinDisabled: false }) } as never, async (env) => {
    env.noteSkipped?.(new TeamSyncSkippedError('idInOtherProject', { projectName: 'Проект 2' }));
    return { status: 'skipped', reason: 'idInOtherProject' };
  });
  const view = await mount(tab());
  await flush();
  const cards = [...view.container.querySelectorAll('[data-project-id]')];
  assert.deepEqual(cards.map((card) => card.getAttribute('data-project-id')), ['team', P2]);
  assert.match(cards[0].textContent ?? '', /Freedom/);
  assert.match(cards[1].textContent ?? '', /Проект 2/);
  for (const card of cards) assert.match(card.textContent ?? '', new RegExp(en['projects.list.type.bucket'].replace(/[()]/g, '\\$&')));
  assert.match(cards[0].textContent ?? '', /GroupFreedom/);
  assert.match(cards[1].textContent ?? '', /GroupInfra/);
  assert.doesNotMatch(cards[0].textContent ?? '', /answer needed/);
  assert.match(cards[1].textContent ?? '', /answer needed/, 'the question of P2 shows on its card');
  assert.equal(buttons(view.container, en['projects.list.create']).length, 1);
  assert.equal(buttons(view.container, en['projects.list.join']).length, 1);
  assert.equal(view.container.querySelector('[data-settings-anchor="sync-team"]') !== null, true, 'the search target of the tab');
});

test('A4 (7.4, 3.17): the page of a project — back to the list; your name; «Покинуть проект» confirmed with the 3.17 text erases it here', async () => {
  setUp();
  window.localStorage.setItem(`clowder_project_local_v1:${P2}::space_members_v1`, JSON.stringify({ v: 1, keys: ['k1'], identities: [], proxyProfiles: [] }));
  window.localStorage.setItem(`clowder_project_v1:${P2}::netcatty_master_key_config_v1`, JSON.stringify({ salt: 's' }));
  const view = await mount(tab());
  await flush();
  const card = view.container.querySelector(`[data-project-id="${P2}"]`)!;
  await click(buttons(card, en['projects.list.open'])[0]);
  await flush();
  assert.equal(view.container.querySelector('[data-project-id]'), null, 'the list is replaced by the page');
  assert.equal(buttons(view.container, en['projects.page.back']).length, 1);
  assert.match(view.container.textContent ?? '', /Проект 2/);
  // Your name: kept on this device only.
  const name = view.container.querySelector(`input[placeholder="${en['projects.member.namePlaceholder']}"]`) as HTMLInputElement;
  await typeInto(name, '  Anna  ');
  await act(async () => {
    name.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }));
  });
  assert.equal(window.localStorage.getItem(`clowder_project_local_v1:${P2}::member_name_v1`), JSON.stringify('Anna'));
  // «Покинуть проект»: the window first, with 3.17.
  await click(buttons(view.container, en['projects.leave.action'])[0]);
  await flush();
  const dialogText = window.document.body.textContent ?? '';
  assert.match(dialogText, /The project stays on your other devices: to leave it everywhere, leave it on each of them\./);
  assert.ok(window.localStorage.getItem(`clowder_project_local_v1:${P2}::space_members_v1`), 'nothing erased before the answer');
  const confirm = buttons(window.document.body, en['projects.leave.action']).at(-1)!;
  await click(confirm);
  await flush();
  const registry = JSON.parse(window.localStorage.getItem('clowder_projects_v1')!);
  assert.deepEqual(registry.left, [P2]);
  assert.deepEqual(registry.projects.map((entry: { id: string }) => entry.id), ['team']);
  assert.equal(window.localStorage.getItem(`clowder_project_local_v1:${P2}::space_members_v1`), null);
  assert.equal(window.localStorage.getItem(`clowder_project_local_v1:${P2}::member_name_v1`), null);
  assert.equal(window.localStorage.getItem(`clowder_project_v1:${P2}::netcatty_master_key_config_v1`), null);
  assert.ok(window.localStorage.getItem('netcatty_team_sync_config_v1'), 'Freedom untouched');
  await flush();
  assert.deepEqual([...view.container.querySelectorAll('[data-project-id]')].map((item) => item.getAttribute('data-project-id')), ['team'], 'back to the list, without it');
});

/** Catches what the page throws, as the settings window's boundary («This settings tab could not load»). */
class Boundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    return this.state.error ? <div data-boundary-error>{String(this.state.error.message)}</div> : this.props.children;
  }
}

test('A8 live4-3: «Покинуть проект» from the page of a project whose manager is unlocked — the list comes back, the page never throws (unknownProject)', async () => {
  setUp();
  const { getCloudSyncManager } = await import('../infrastructure/services/CloudSyncManager.ts');
  const consoleError = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  try {
    const view = await mount(<Boundary>{tab()}</Boundary>);
    await flush();
    await click(buttons(view.container.querySelector(`[data-project-id="${P2}"]`)!, en['projects.list.open'])[0]);
    await flush();
    // The page's manager is unlocked (the session password of the project): leaving locks it.
    const manager = getCloudSyncManager(P2 as never) as unknown as { decryptionReady: Promise<void>; setupMasterKey: (password: string) => Promise<void>; getState: () => { securityState: string } };
    await act(async () => {
      await manager.decryptionReady;
      await manager.setupMasterKey('project-pass-1');
    });
    await flush();
    assert.equal(manager.getState().securityState, 'UNLOCKED');
    assert.equal(buttons(view.container, en['projects.leave.action']).length, 1, 'the page');
    await click(buttons(view.container, en['projects.leave.action'])[0]);
    await flush();
    await click(buttons(window.document.body, en['projects.leave.action']).at(-1)!);
    await flush();
    await flush();
    assert.deepEqual(JSON.parse(window.localStorage.getItem('clowder_projects_v1')!).left, [P2], 'left');
    assert.equal(view.container.querySelector('[data-boundary-error]')?.textContent ?? null, null, 'the page never threw');
    assert.deepEqual([...view.container.querySelectorAll('[data-project-id]')].map((item) => item.getAttribute('data-project-id')), ['team'], 'back to the list, without it');
    assert.equal(errors.filter((line) => /Unknown sync vault|flushSync/.test(line)).length, 0, errors.join('\n'));
  } finally {
    console.error = consoleError;
  }
});

test('A4 (7.4): Freedom\'s page is its 1.0.0 page, with «Покинуть проект» below once it is a project here', async () => {
  setUp();
  const view = await mount(tab());
  await flush();
  const card = view.container.querySelector('[data-project-id="team"]')!;
  await click(buttons(card, en['projects.list.open'])[0]);
  await flush();
  assert.ok(view.container.querySelector('[data-settings-anchor="sync-team"]'), 'Freedom\'s page (its header)');
  assert.match(view.container.textContent ?? '', new RegExp(en['teamSync.header.title']));
  assert.equal(buttons(view.container, en['projects.leave.action']).length, 1);
});

test('A4 (7.5): «Войти вручную» — the file name follows the id; a missing cloud refuses before anything is stored', async () => {
  setUp();
  const before = new Map(Object.entries({ ...window.localStorage }));
  const view = await mount(tab());
  await flush();
  await click(buttons(view.container, en['projects.list.join'])[0]);
  await flush();
  const body = window.document.body;
  const inputs = () => [...body.querySelectorAll('[role="dialog"] input')] as HTMLInputElement[];
  const [uid, fileName] = inputs();
  await typeInto(uid, 'paaaaaaaaaaaaaaa');
  await flush();
  assert.equal(fileName.value, 'clowder-project-paaaaaaaaaaaaaaa.json');
  await typeInto(uid, 'team');
  await flush();
  assert.equal(fileName.value, 'netcatty-team-vault.json', 'a team of Clowder 1.0.0');
  // The last secret field of the dialog: the master key (the S3 secrets come before it).
  const masterKey = inputs().filter((input) => input.type === 'password').at(-1)!;
  await typeInto(masterKey, 'a-master-key');
  await click(buttons(body, en['projects.join.submit'])[0]);
  await flush();
  assert.match(body.textContent ?? '', new RegExp(en['projects.cloud.form.s3Required'].replace(/[.()]/g, '\\$&')));
  assert.deepEqual(new Map(Object.entries({ ...window.localStorage })), before, 'nothing stored');
});

test('A4 (3.4): «Отделить копию для «B»» answers idInOtherProject; not offered when the copy cannot be made', async () => {
  const split: string[] = [];
  const statusProps = (runError: unknown) => ({
    t: (key: string, values?: Record<string, string | number>) => (values ? `${key}(${Object.entries(values).map(([name, value]) => `${name}=${value}`).join(',')})` : key),
    providerName: 'S3', groupPath: 'Infra', groupMissing: false, disabledReason: null, running: false,
    onSyncNow: () => {}, runError: runError as never, lastResult: null, managerError: null, onSwitchGroup: () => {},
    onSplitCopies: () => split.push('split'),
  });
  const items = [{ kind: 'keys', id: 'k-free', label: 'deploy', projectId: 'team', projectName: 'Freedom' }];
  const conflict = describeTeamSyncError(new TeamSyncSkippedError('idInOtherProject', { projectName: 'Проект 2', projectItems: items as never }));
  const view = await mount(<TeamSyncStatusCard {...statusProps(conflict)} />);
  assert.match(view.container.textContent ?? '', /teamSync\.otherProject\.keys\(label=deploy,file=Проект 2,project=Freedom\)/);
  const button = buttons(view.container, 'teamSync.split.action(project=Проект 2)');
  assert.equal(button.length, 1);
  await click(button[0]);
  assert.deepEqual(split, ['split']);
  await view.unmount();
  const cannot = describeTeamSyncError(new TeamSyncSkippedError('idInOtherProject', {
    projectName: 'Проект 2', projectItems: items as never, splitPlan: { status: 'unreadableSecret', kind: 'keys', id: 'k-free', label: 'deploy' } as never,
  }));
  const refused = await mount(<TeamSyncStatusCard {...statusProps(cannot)} />);
  assert.match(refused.container.textContent ?? '', /teamSync\.error\.idInOtherProjectCannotSplit\(item=deploy/);
  assert.equal(buttons(refused.container, 'teamSync.split.action(project=Проект 2)').length, 0);
});

test('A4 (7.4, 10.3): wiring — the tab is «Проекты» (id "team"), the restore apply reaches Freedom\'s page, both pages answer 3.4', () => {
  const sync = readFileSync(new URL('./settings/tabs/SettingsSyncTab.tsx', import.meta.url), 'utf8');
  assert.match(sync, /<TabsTrigger value="team"[\s\S]{0,200}teamSync\.section\.projects/);
  assert.match(sync, /<ProjectsTab[\s\S]*?onRestoreBackupPayload=\{onApplyLocalPayload\}/);
  const tabSource = readFileSync(new URL('./projects/ProjectsTab.tsx', import.meta.url), 'utf8');
  assert.match(tabSource, /<TeamSyncSettings\s+\{\.\.\.props\}/, 'Freedom\'s page gets every prop of the tab (the restore apply too)');
  assert.match(tabSource, /<ProjectSyncSettings\s+key=\{opened\.id\}/, 'a project page is mounted with key={projectId}');
  const freedom = readFileSync(new URL('./cloud-sync/TeamSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(freedom, /void handleSyncNow\(\{ teamSplitCopies: \{ groupPath \} \}\)/);
  assert.match(freedom, /onSplitCopies=\{splitCopies\}/);
  const page = readFileSync(new URL('./projects/ProjectSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(page, /void handleSyncNow\(\{ teamSplitCopies: \{ groupPath \} \}\)/);
  assert.match(page, /onSplitCopies=\{splitCopies\}/);
  assert.match(page, /useCloudSyncConnectFlows\(guardedSync, t, \{ vaultId: projectId \}\)/, '3.24 on the page\'s cloud too');
  assert.match(page, /useProjectRoundQuestion\(projectId\)/);
});

test('A8 live4-2, a8b g8-3: wiring — both pages run every answer through the chain of N5 and 3.4а answers, tied to the vault the round that asked saw', () => {
  for (const file of ['./projects/ProjectSyncSettings.tsx', './cloud-sync/TeamSyncSettings.tsx']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(source, /const askedOn = localDataRef\.current;\s+const answers = withChainedRoundAnswers\(answerChainRef\.current, options, askedOn\);\s+answerChainRef\.current = null;/, `${file}: the answer carries the chain while the vault is the one it was asked on`);
    assert.match(source, /catch \(error\) \{\s+answerChainRef\.current = nextProjectRoundAnswerChain\(answers, error, askedOn\);/, `${file}: a round that stopped at N5 / 3.4а keeps its answers and the vault it saw`);
    assert.match(source, /syncNow\(\(\) => localDataRef\.current, applyResult, \{\s+\.\.\.answers,/, `${file}: the round gets the composed answers`);
  }
});

const withMigrationBackups = (backups: Array<{ id: string; reason: string; createdAt: number }>, interruptedBy?: string) => {
  (window as unknown as { netcatty?: unknown }).netcatty = { listVaultBackups: async () => backups };
  if (interruptedBy) {
    window.localStorage.setItem('netcatty_vault_apply_in_progress_v1', JSON.stringify({ startedAt: 5, protectiveBackupId: interruptedBy }));
  }
};
const occurrences = (text: string, part: string) => text.split(part).length - 1;

test('A4 (6.2, 7.4): an interrupted move to projects shows on the list, above the cards, with «Восстановить копию «Перед переходом на проекты»»; Freedom\'s page shows it once', async () => {
  setUp();
  withMigrationBackups([{ id: 'b-mig', reason: 'before_project_migration', createdAt: 1 }], 'b-mig');
  const restored: unknown[] = [];
  try {
    const view = await mount(
      <ProjectsTab
        vault={VAULT as never}
        importDataFromString={() => {}}
        onBuildLocalPayload={() => ({}) as never}
        onRestoreBackupPayload={(payload) => {
          restored.push(payload);
        }}
        vaultReady
      />,
    );
    await flush();
    await flush();
    assert.ok(view.container.querySelector('[data-project-id="team"]'), 'on the list');
    const banner = view.container.querySelector('[data-clowder-migration="interrupted"]');
    assert.ok(banner, 'the list says the move was interrupted');
    assert.equal(banner.closest('[data-project-id]'), null, 'above the cards, not inside one');
    assert.match(banner.textContent ?? '', new RegExp(en['teamSync.migration.interruptedTitle']));
    assert.equal(view.container.querySelector('[data-clowder-migration="pending"]'), null, 'the hint gives way to it');
    const restore = buttons(view.container, en['teamSync.migration.restoreAction']);
    assert.equal(restore.length, 1);
    (window as unknown as { netcatty: Record<string, unknown> }).netcatty.readVaultBackup = async ({ id }: { id: string }) => (
      id === 'b-mig' ? { id, payload: { hosts: [{ id: 'h-before' }], keys: [] } } : null
    );
    await click(restore[0]);
    await flush();
    await flush();
    assert.equal(restored.length, 1, 'the restore of the list applies the backup through the window\'s apply');
    assert.deepEqual((restored[0] as { hosts: unknown[] }).hosts, [{ id: 'h-before' }]);
    await view.unmount();

    const page = await mount(tab());
    await flush();
    await click(buttons(page.container.querySelector('[data-project-id="team"]')!, en['projects.list.open'])[0]);
    await flush();
    await flush();
    assert.equal(occurrences(page.container.textContent ?? '', en['teamSync.migration.interruptedTitle']), 1, 'the page: once (the list is not shown with it)');
  } finally {
    delete (window as unknown as { netcatty?: unknown }).netcatty;
  }
});

test('A4 (6.1, 7.4): while M1 waits, the hint «Answer the question…» is on the list; after the move, none', async () => {
  setUp();
  withMigrationBackups([]);
  try {
    const view = await mount(tab());
    await flush();
    await flush();
    const hint = view.container.querySelector('[data-clowder-migration="pending"]');
    assert.ok(hint, 'the 6.1 hint on the list');
    assert.equal(hint.closest('[data-project-id]'), null);
    assert.equal(view.container.querySelector('[data-clowder-migration="interrupted"]'), null, 'another backup interrupted nothing');
    await view.unmount();
    window.localStorage.setItem('clowder_project_local_v1:team::migration_v1', JSON.stringify({ at: 1 }));
    const after = await mount(tab());
    await flush();
    assert.equal(after.container.querySelector('[data-clowder-migration]'), null, 'migrated: nothing to say');
  } finally {
    delete (window as unknown as { netcatty?: unknown }).netcatty;
  }
});

// ---------------------------------------------------------------------------
// 1.2 «Новая группа…» in «Создать проект» (7.4, 7.5 step 2, 3.2)
// ---------------------------------------------------------------------------

const { CreateProjectDialog } = await import('./projects/ProjectCloudDialogs.tsx');
const { checkGroupForProject } = await import('../application/state/projects/projectGroupChecks.ts');
const { default: ru } = await import('../application/i18n/locales/ru.ts');
// The group picker is a Radix select: what it calls on its items.
(window.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
(window.HTMLElement.prototype as unknown as { hasPointerCapture: () => boolean }).hasPointerCapture = () => false;
(window.HTMLElement.prototype as unknown as { releasePointerCapture: () => void }).releasePointerCapture = () => {};

/**
 * Freedom nested under «Corp» (it keeps its path, 3.2), «Проект 2» on Infra; the free top-level group is Home.
 * Personal snippets: the package «Deploy», and one in «Ops/Deploy» (no package entry of its own).
 */
const NEW_GROUP_VAULT = {
  ...VAULT,
  hosts: [host('f1', 'Corp/Freedom'), host('c1', 'Corp/Other'), host('i1', 'Infra/db'), host('h1', 'Home/sub')],
  customGroups: ['Corp', 'Corp/Freedom', 'Infra', 'Home'],
  snippetPackages: ['Deploy'],
  snippets: [{ id: 's1', label: 's1', command: 'uptime', package: 'Ops/Deploy' }],
};
function setUpNewGroup() {
  setUp();
  window.localStorage.setItem('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: 'Corp/Freedom', joinDisabled: false }));
}

async function mountIn(locale: 'en' | 'ru', element: React.ReactElement) {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<I18nProvider locale={locale}><TooltipProvider>{element}</TooltipProvider></I18nProvider>);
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

const dialogRoot = () => window.document.querySelector('[role="dialog"]') as HTMLElement;
const pickerOptions = async () => {
  await click(dialogRoot().querySelector('[data-project-group-picker]')!);
  await flush();
  return [...window.document.querySelectorAll<HTMLElement>('[role="option"]')];
};
async function chooseGroup(label: string) {
  const option = (await pickerOptions()).find((item) => item.textContent?.trim() === label);
  assert.ok(option, `the option ${label}`);
  await click(option);
  await flush();
}
const newGroupInput = () => dialogRoot().querySelector<HTMLInputElement>('[data-project-new-group] input');
const newGroupAlert = () => dialogRoot().querySelector('[data-project-new-group] [role="alert"]')?.textContent ?? null;
const submitButton = (messages: Record<string, string>) => buttons(dialogRoot(), messages['projects.create.submit'])[0] as HTMLButtonElement;
async function fillProject(name: string) {
  const inputs = [...dialogRoot().querySelectorAll<HTMLInputElement>('input')].filter((input) => !input.closest('[data-project-new-group]'));
  // The name, then the S3 fields: endpoint, region, bucket, prefix, key id, secret.
  const [projectName, endpoint, region, bucket, , keyId, secret] = inputs;
  await typeInto(projectName, name);
  await typeInto(endpoint, 'https://s3.lab.example.com');
  await typeInto(region, 'eu-1');
  await typeInto(bucket, 'lab-bucket');
  await typeInto(keyId, 'lab-key');
  await typeInto(secret, 'lab-secret');
  await flush();
}

test('1.2 Новая группа: the picker lists only top-level groups no other project takes, and «Новая группа…»', async () => {
  setUpNewGroup();
  const created: string[] = [];
  const view = await mount(
    <ProjectsTab vault={NEW_GROUP_VAULT as never} importDataFromString={() => {}} onBuildLocalPayload={() => ({}) as never} vaultReady onCreateGroup={(path) => created.push(path)} />,
  );
  await flush();
  await click(buttons(view.container, en['projects.list.create'])[0]);
  await flush();
  const options = await pickerOptions();
  assert.deepEqual(options.map((item) => item.textContent?.trim()), [en['projects.create.groupChoose'], 'Home', en['projects.create.newGroup']],
    'no subgroup, not Infra (Проект 2), not Corp (holds Freedom\'s group, 3.2), not Freedom\'s group; then «New group…»');
  await click(options.at(-1)!);
  await flush();
  assert.ok(newGroupInput(), 'choosing it shows the name field');
  assert.match(dialogRoot().textContent ?? '', new RegExp(en['projects.create.newGroupHint'].replace(/[.«»]/g, '.')));
  assert.equal(created.length, 0, 'nothing created by choosing');
  // Without the vault's adder (another mount of the dialog) there is no «New group…»: only the existing groups, as before.
  await click(buttons(dialogRoot(), en['common.cancel'])[0]);
  await flush();
  await view.unmount();
  await mount(<CreateProjectDialog open onOpenChange={() => {}} groupPaths={['Home']} onCreated={() => {}} />);
  await flush();
  assert.deepEqual((await pickerOptions()).map((item) => item.textContent?.trim()), [en['projects.create.groupChoose'], 'Home']);
});

test('1.2 Новая группа: the name is checked as typed — empty, «/», an existing group; trimmed (en, ru)', async () => {
  for (const [locale, messages] of [['en', en], ['ru', ru]] as const) {
    setUpNewGroup();
    const view = await mountIn(locale, (
      <ProjectsTab vault={NEW_GROUP_VAULT as never} importDataFromString={() => {}} onBuildLocalPayload={() => ({}) as never} vaultReady onCreateGroup={() => {}} />
    ));
    await flush();
    await click(buttons(view.container, messages['projects.list.create'])[0]);
    await flush();
    await fillProject('Lab project');
    await chooseGroup(messages['projects.create.newGroup']);
    assert.equal(newGroupAlert(), null, `${locale}: no error before typing`);
    assert.equal(submitButton(messages).disabled, true, `${locale}: no name yet: «Create» is off`);
    const cases: Array<[string, string]> = [
      ['Lab/db', messages['projects.create.newGroup.slash']],
      ['Lab\\db', messages['projects.create.newGroup.slash']],
      ['  Home  ', messages['projects.create.newGroup.exists'].replace('{group}', 'Home')],
      ['Corp', messages['projects.create.newGroup.exists'].replace('{group}', 'Corp')],
      ['Infra', messages['projects.create.newGroup.exists'].replace('{group}', 'Infra')],
      // A personal snippet package (or its parent): the project would take its snippets (3.1).
      ['Deploy', messages['projects.create.newGroup.scripts'].replace('{group}', 'Deploy')],
      [' Ops ', messages['projects.create.newGroup.scripts'].replace('{group}', 'Ops')],
      ['   ', messages['projects.create.newGroup.empty']],
    ];
    for (const [typed, error] of cases) {
      await typeInto(newGroupInput()!, typed);
      await flush();
      assert.equal(newGroupAlert(), error, `${locale}: «${typed}»`);
      assert.equal(submitButton(messages).disabled, true, `${locale}: «${typed}» — «Create» is off`);
    }
    await typeInto(newGroupInput()!, '  Lab  ');
    await flush();
    assert.equal(newGroupAlert(), null, `${locale}: a free name`);
    assert.equal(submitButton(messages).disabled, false, `${locale}: «Create» is on`);
    await click(buttons(dialogRoot(), messages['common.cancel'])[0]);
    await flush();
    await view.unmount();
  }
});

test('1.2 Новая группа: the group is created only with the project — «Отмена» and a refusal leave nothing, then the project is created on it', async () => {
  setUpNewGroup();
  const calls: string[] = [];
  /** A device whose projects are Freedom (Corp/Freedom) and one more on «Lab» (its group gone from this vault). */
  const fakeEnvironment = (others: Array<{ id: string; groupPath: string }>) => () => ({
    storage: window.localStorage,
    registry: {
      readString: (key: string) => window.localStorage.getItem(key),
      writeString: (key: string, value: string) => {
        window.localStorage.setItem(key, value);
        return true;
      },
    },
    personalClouds: () => [],
    projectClouds: () => [],
    checkGroup: (groupPath: string, options: { projectId?: string; requireTopLevel?: boolean }) => checkGroupForProject(groupPath, options, others.map((other) => ({ ...other, uid: other.id, members: {} })) as never),
    fetchProjectFile: async () => null,
    decryptProjectFile: async () => ({}) as never,
    manager: (projectId: string) => ({
      setupMasterKey: async () => { calls.push(`masterKey:${projectId}`); },
      connectConfigProvider: async (provider: string) => { calls.push(`connect:${projectId}:${provider}`); },
    }),
    resetManager: () => {},
    writeConfig: (projectId: string, groupPath: string | null) => { calls.push(`config:${projectId}:${groupPath}`); },
    resetFreedomAfterLeave: () => {},
    setSessionPassword: async () => {},
    clearSessionPassword: async () => {},
    now: () => 10,
  }) as never;
  const opened: string[] = [];
  const dialog = (createEnvironment: () => never) => (
    <CreateProjectDialog
      open
      onOpenChange={(open) => calls.push(`open:${open}`)}
      groupPaths={['Home']}
      existingGroupPaths={['Corp', 'Corp/Freedom', 'Home', 'Infra']}
      onCreated={(projectId) => {
        opened.push(projectId);
        calls.push('created');
      }}
      onCreateGroup={(path) => calls.push(`group:${path}`)}
      createEnvironment={createEnvironment}
    />
  );
  const registryBefore = window.localStorage.getItem('clowder_projects_v1');

  // «Отмена»: nothing.
  let view = await mount(dialog(fakeEnvironment([{ id: 'team', groupPath: 'Corp/Freedom' }])));
  await flush();
  await fillProject('Lab project');
  await chooseGroup(en['projects.create.newGroup']);
  await typeInto(newGroupInput()!, 'Lab');
  await click(buttons(dialogRoot(), en['common.cancel'])[0]);
  await flush();
  assert.deepEqual(calls, ['open:false'], '«Cancel» creates no group and no project');
  assert.equal(window.localStorage.getItem('clowder_projects_v1'), registryBefore);
  await view.unmount();
  calls.length = 0;

  // A refusal (3.2: «Lab» is another project's group on this device): no group, no project.
  view = await mount(dialog(fakeEnvironment([{ id: 'team', groupPath: 'Corp/Freedom' }, { id: 'potherprojectaaa', groupPath: 'Lab' }])));
  await flush();
  await fillProject('Lab project');
  await chooseGroup(en['projects.create.newGroup']);
  await typeInto(newGroupInput()!, 'Lab');
  await flush();
  await click(submitButton(en));
  await flush();
  assert.ok(dialogRoot().querySelector('p[role="alert"].text-sm'), 'the refusal is shown');
  assert.deepEqual(calls, [], 'refused: no group, nothing stored');
  assert.equal(window.localStorage.getItem('clowder_projects_v1'), registryBefore);
  await view.unmount();

  // Created: the project on the new group, then the group in the vault, then its page.
  view = await mount(dialog(fakeEnvironment([{ id: 'team', groupPath: 'Corp/Freedom' }])));
  await flush();
  await fillProject('Lab project');
  await chooseGroup(en['projects.create.newGroup']);
  await typeInto(newGroupInput()!, '  Lab  ');
  await flush();
  await click(submitButton(en));
  await flush();
  assert.equal(opened.length, 1, 'the project is created');
  const id = opened[0];
  assert.deepEqual(calls, [`masterKey:${id}`, `connect:${id}:s3`, `config:${id}:Lab`, 'group:Lab', 'created'],
    'stored as today on the trimmed name, the group added once it exists, before its page opens');
  const registry = JSON.parse(window.localStorage.getItem('clowder_projects_v1')!);
  assert.ok(registry.projects.some((entry: { id: string; name: string }) => entry.id === id && entry.name === 'Lab project'));
});

test('1.2 Новая группа: the field takes the focus, one hint, and a long name never pushes the window past its edge (k4)', async () => {
  setUpNewGroup();
  const view = await mount(
    <ProjectsTab vault={NEW_GROUP_VAULT as never} importDataFromString={() => {}} onBuildLocalPayload={() => ({}) as never} vaultReady onCreateGroup={() => {}} />,
  );
  await flush();
  await click(buttons(view.container, en['projects.list.create'])[0]);
  await flush();
  // The dialog's grid track never grows with a one-line value (the picked group, an error): minmax(0, 1fr).
  assert.match(dialogRoot().className, /(^| )grid-cols-\[minmax\(0,1fr\)\]( |$)/, '«Создать проект»');
  const text = () => dialogRoot().textContent ?? '';
  assert.ok(text().includes(en['projects.create.groupHintNew']), 'the picker\'s hint before the choice');

  await chooseGroup(en['projects.create.newGroup']);
  // (Compared as a boolean: a failing assert would print two jsdom elements.)
  assert.ok(window.document.activeElement === newGroupInput(), 'the name field has the focus, not the picker');
  assert.ok(!text().includes(en['projects.create.groupHintNew']), '«None fits? Choose «New group…»» is gone once chosen');
  assert.ok(text().includes(en['projects.create.newGroupHint']), 'the new group\'s own hint');

  const long = `Group${'x'.repeat(90)}`;
  await typeInto(newGroupInput()!, 'Home');
  await flush();
  const alert = dialogRoot().querySelector<HTMLElement>('[data-project-new-group] [role="alert"]')!;
  assert.match(alert.className, /\[overflow-wrap:anywhere\]/, 'a long name without spaces wraps anywhere');
  assert.doesNotMatch(alert.className, /\bbreak-words\b/);
  await typeInto(newGroupInput()!, long);
  await flush();
  assert.equal(newGroupAlert(), null);

  // Another choice: the picker keeps its focus as upstream, the hint comes back.
  await chooseGroup('Home');
  assert.ok(newGroupInput() === null);
  assert.ok(window.document.activeElement === dialogRoot().querySelector('[data-project-group-picker]'), 'the picker has the focus back');
  assert.ok(text().includes(en['projects.create.groupHintNew']));
  await click(buttons(dialogRoot(), en['common.cancel'])[0]);
  await flush();

  await click(buttons(view.container, en['projects.list.join'])[0]);
  await flush();
  assert.match(dialogRoot().className, /(^| )grid-cols-\[minmax\(0,1fr\)\]( |$)/, '«Войти вручную» too');
});

test('1.2 Новая группа: not offered before this window\'s vault has loaded — the empty vault would let any name through', async () => {
  setUpNewGroup();
  const created: string[] = [];
  let load: (vault: typeof NEW_GROUP_VAULT) => void = () => {};
  /** The settings window: an empty vault until useVaultState has loaded it, then the vault and vaultReady. */
  function SettingsWindow() {
    const [vault, setVault] = React.useState<typeof NEW_GROUP_VAULT | null>(null);
    load = setVault;
    return (
      <ProjectsTab
        vault={(vault ?? { ...VAULT, hosts: [], customGroups: [], snippets: [], snippetPackages: [] }) as never}
        importDataFromString={() => {}}
        onBuildLocalPayload={() => ({}) as never}
        vaultReady={vault !== null}
        onCreateGroup={(path) => created.push(path)}
      />
    );
  }
  const view = await mount(<SettingsWindow />);
  await flush();
  await click(buttons(view.container, en['projects.list.create'])[0]);
  await flush();
  await fillProject('Lab project');
  // (Compared as a boolean: a failing assert would print a jsdom element.)
  assert.ok(dialogRoot().querySelector('[data-project-group-picker]') === null, 'no picker: no group, no «New group…»');
  assert.ok((dialogRoot().textContent ?? '').includes(en['projects.create.noGroups']), 'the upstream hint');
  assert.equal(submitButton(en).disabled, true, '«Create» is off, as before 1.2');

  // Loaded: «New group…» is there, and the vault's groups are checked.
  await act(async () => load(NEW_GROUP_VAULT));
  await flush();
  const loaded = await pickerOptions();
  assert.deepEqual(loaded.map((item) => item.textContent?.trim()), [en['projects.create.groupChoose'], 'Home', en['projects.create.newGroup']]);
  await click(loaded.at(-1)!);
  await flush();
  await typeInto(newGroupInput()!, 'Home');
  await flush();
  assert.equal(newGroupAlert(), en['projects.create.newGroup.exists'].replace('{group}', 'Home'));
  assert.equal(submitButton(en).disabled, true);
  assert.deepEqual(created, []);
  await click(buttons(dialogRoot(), en['common.cancel'])[0]);
  await flush();
  await view.unmount();

  // A vault with groups but not loaded yet (vaultReady off): only the existing groups, as before 1.2.
  setUpNewGroup();
  await mount(
    <ProjectsTab vault={NEW_GROUP_VAULT as never} importDataFromString={() => {}} onBuildLocalPayload={() => ({}) as never} vaultReady={false} onCreateGroup={(path) => created.push(path)} />,
  );
  await flush();
  await click(buttons(window.document.body, en['projects.list.create'])[0]);
  await flush();
  assert.deepEqual((await pickerOptions()).map((item) => item.textContent?.trim()), [en['projects.create.groupChoose'], 'Home'], 'no «New group…»');
  assert.ok(!(dialogRoot().textContent ?? '').includes(en['projects.create.groupHintNew']));
});

test('1.2 Новая группа: a group or a snippet package of that name that comes while the cloud is checked → refused, nothing stored, no group added', async () => {
  for (const arrives of ['group', 'package'] as const) {
    setUpNewGroup();
    const calls: string[] = [];
    let probeDone: (result: { status: 'denied' }) => void = () => {};
    const probeStarted: string[] = [];
    const environment = () => ({
      storage: window.localStorage,
      registry: {
        readString: (key: string) => window.localStorage.getItem(key),
        writeString: (key: string, value: string) => {
          window.localStorage.setItem(key, value);
          return true;
        },
      },
      // A personal S3 here: the probe of 3.24 runs (the network wait).
      personalClouds: () => [{
        target: { provider: 's3', endpoint: 'https://s3.home.example.com', bucket: 'home-bucket', prefix: 'vault', accessKeyId: 'home-key', fileName: 'netcatty-vault.json' },
        s3: { endpoint: 'https://s3.home.example.com', region: 'eu-1', bucket: 'home-bucket', prefix: 'vault' },
      }],
      projectClouds: () => [],
      checkGroup: (groupPath: string, options: { projectId?: string; requireTopLevel?: boolean }) => checkGroupForProject(groupPath, options, [{ id: 'team', uid: 'team', groupPath: 'Corp/Freedom', members: {} }] as never),
      probe: () => new Promise((resolve) => {
        probeStarted.push('probe');
        probeDone = resolve;
      }),
      fetchProjectFile: async () => null,
      decryptProjectFile: async () => ({}) as never,
      manager: (projectId: string) => ({
        setupMasterKey: async () => { calls.push(`masterKey:${projectId}`); },
        connectConfigProvider: async () => { calls.push(`connect:${projectId}`); },
      }),
      resetManager: () => {},
      writeConfig: (projectId: string, groupPath: string | null) => { calls.push(`config:${projectId}:${groupPath}`); },
      resetFreedomAfterLeave: () => {},
      setSessionPassword: async () => {},
      clearSessionPassword: async () => {},
      now: () => 10,
    }) as never;
    let setVaultPaths: (paths: { groups: string[]; scripts: string[] }) => void = () => {};
    /** The dialog as the Projects tab feeds it: the vault's paths follow the vault (storage events of other windows). */
    function LiveDialog() {
      const [paths, setPaths] = React.useState({ groups: ['Corp', 'Corp/Freedom', 'Home', 'Infra'], scripts: ['Deploy'] });
      setVaultPaths = setPaths;
      return (
        <CreateProjectDialog
          open
          onOpenChange={(open) => calls.push(`open:${open}`)}
          groupPaths={['Home']}
          existingGroupPaths={paths.groups}
          existingScriptPaths={paths.scripts}
          onCreated={() => calls.push('created')}
          onCreateGroup={(path) => calls.push(`group:${path}`)}
          createEnvironment={environment}
        />
      );
    }
    const registryBefore = window.localStorage.getItem('clowder_projects_v1');
    const view = await mount(<LiveDialog />);
    await flush();
    await fillProject('Lab project');
    await chooseGroup(en['projects.create.newGroup']);
    await typeInto(newGroupInput()!, 'Lab');
    await flush();
    assert.equal(newGroupAlert(), null, `${arrives}: free when typed`);
    await click(submitButton(en));
    await flush();
    assert.deepEqual(probeStarted, ['probe'], `${arrives}: the cloud check waits`);
    // Meanwhile another window (or a personal pull) brings «Lab».
    await act(async () => setVaultPaths(arrives === 'group'
      ? { groups: ['Corp', 'Corp/Freedom', 'Home', 'Infra', 'Lab'], scripts: ['Deploy'] }
      : { groups: ['Corp', 'Corp/Freedom', 'Home', 'Infra'], scripts: ['Deploy', 'Lab'] }));
    await flush();
    await act(async () => probeDone({ status: 'denied' }));
    await flush();
    const expected = arrives === 'group'
      ? en['projects.create.newGroup.exists'].replace('{group}', 'Lab')
      : en['projects.create.newGroup.scripts'].replace('{group}', 'Lab');
    assert.equal(dialogRoot().querySelector('p[role="alert"].text-sm')?.textContent, expected, `${arrives}: the refusal`);
    assert.deepEqual(calls, [], `${arrives}: no group added, nothing stored, no page`);
    assert.equal(window.localStorage.getItem('clowder_projects_v1'), registryBefore, `${arrives}: the registry as before`);
    await view.unmount();
  }
});

test('1.2 Новая группа: wiring — the settings window adds the group only once its vault has loaded', () => {
  const settings = readFileSync(new URL('./SettingsPage.tsx', import.meta.url), 'utf8');
  assert.match(settings, /const addCustomGroup = useCallback\(\(groupPath: string\) => \{\s+if \(!isInitialized\) return;[^\n]*\n\s+updateCustomGroups\(/,
    'not before the vault has loaded: updateCustomGroups would write the stored groups over with only the new one');
  assert.match(settings, /vaultReady=\{isInitialized\}\s+onCreateGroup=\{addCustomGroup\}/);
  const sync = readFileSync(new URL('./settings/tabs/SettingsSyncTab.tsx', import.meta.url), 'utf8');
  assert.match(sync, /<ProjectsTab[\s\S]*?onCreateGroup=\{props\.onCreateGroup\}/);
});

test('1.2 project page: shows project ID and file name with Copy button (ru + en, k4, wiring)', async () => {
  const copied: string[] = [];
  const originalClipboard = window.navigator.clipboard;
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied.push(text);
      },
    },
  });

  try {
    for (const [locale, expectedCopy, expectedCopied, dict] of [
      ['ru', 'Скопировать', 'Скопировано', ru],
      ['en', 'Copy', 'Copied', en],
    ] as const) {
      for (const [projectId, expectedFile] of [
        ['team', 'netcatty-team-vault.json'],
        [P2, `clowder-project-${P2}.json`],
      ] as const) {
        copied.length = 0;
        const view = await mount(
          <TeamSyncStatusCard
            t={(key) => dict[key as keyof typeof dict] ?? key}
            providerName="S3"
            groupPath="Infra"
            groupMissing={false}
            disabledReason={null}
            running={false}
            onSyncNow={() => {}}
            runError={null}
            lastResult={null}
            managerError={null}
            onSwitchGroup={() => {}}
            projectId={projectId}
          />,
          locale,
        );
        const idValue = view.container.querySelector('[data-project-copy-value="projectId"]');
        const fileValue = view.container.querySelector('[data-project-copy-value="projectFile"]');
        const idBtn = view.container.querySelector('[data-project-copy-button="projectId"]') as HTMLButtonElement | null;
        const fileBtn = view.container.querySelector('[data-project-copy-button="projectFile"]') as HTMLButtonElement | null;
        assert.equal(idValue?.textContent, projectId);
        assert.equal(fileValue?.textContent, expectedFile);
        assert.ok(idBtn && fileBtn, 'copy buttons must render for both project ID and file name');
        assert.equal(idBtn.textContent?.trim(), expectedCopy);
        assert.equal(fileBtn.textContent?.trim(), expectedCopy);

        // k4 layout invariants: wrapping and min-w-0
        assert.match(fileValue?.className ?? '', /min-w-0/);
        assert.match(fileValue?.className ?? '', /\[overflow-wrap:anywhere\]/);
        assert.match(fileBtn.parentElement?.className ?? '', /flex-wrap/);
        assert.match(fileBtn.className, /h-auto/);
        assert.match(fileBtn.className, /whitespace-normal/);

        await act(async () => {
          idBtn.click();
        });
        await flush();
        assert.equal(idBtn.textContent?.trim(), expectedCopied);

        await act(async () => {
          fileBtn.click();
        });
        await flush();
        assert.equal(fileBtn.textContent?.trim(), expectedCopied);
        assert.deepEqual(copied, [projectId, expectedFile]);
        await view.unmount();
      }
    }
  } finally {
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
  }

  const projectPage = readFileSync(new URL('./projects/ProjectSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(projectPage, /projectUid=\{channelIdentity\.uid\}/);
  assert.match(projectPage, /projectFileName=\{channelIdentity\.fileName\}/);
  const freedomPage = readFileSync(new URL('./cloud-sync/TeamSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(freedomPage, /projectId=\{FREEDOM_PROJECT_ID\}/);
  assert.match(freedomPage, /projectUid=\{FREEDOM_PROJECT_ID\}/);
  assert.match(freedomPage, /projectFileName=\{FREEDOM_PROJECT_FILE_NAME\}/);
});

test('P1/P2: GitHubProjectCard disconnected status when unsynced, hideMembers on personal repo, and k4 layout hygiene', async () => {
  const GH_PERS = 'pgithubpers22222';
  window.localStorage.clear();
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({
    v: 1,
    projects: [{
      id: GH_PERS,
      uid: GH_PERS,
      type: 'github_repo',
      kind: 'github_repo',
      name: 'Personal Vault',
      createdAt: 1,
      owner: 'alice',
      repo: 'clowder-personal-vault',
      branch: 'main',
      githubLogin: 'alice',
      role: 'admin',
      keyVersion: 1,
      projectId: 'personal',
      isPersonal: true,
    }],
  }));

  // 1. Before any sync (lastSyncAt === null): card dot MUST be disconnected (neutral, not green)
  const viewUnsynced = await mount(tab());
  await flush();
  const cardUnsynced = viewUnsynced.container.querySelector(`[data-project-id="${GH_PERS}"]`);
  assert.ok(cardUnsynced, 'GitHub personal card renders');
  assert.equal(cardUnsynced!.innerHTML.includes('bg-green-500'), false, 'unsynced card does not show green connected dot');
  assert.ok(cardUnsynced!.innerHTML.includes('bg-muted-foreground/50'), 'unsynced card shows disconnected neutral dot');
  await viewUnsynced.unmount();

  // 2. After sync timestamp is stored: card dot switches to connected (green)
  window.localStorage.setItem(`clowder_github_last_sync_v1:${GH_PERS}`, String(Date.now()));
  const viewSynced = await mount(tab());
  await flush();
  const cardSynced = viewSynced.container.querySelector(`[data-project-id="${GH_PERS}"]`);
  assert.ok(cardSynced!.innerHTML.includes('bg-green-500'), 'synced card shows green connected dot');
  await viewSynced.unmount();

  // 3. Personal GitHub settings hides members section & k4 layout invariants on ServerProjectMembers / ProjectMembershipSection
  const tabSource = readFileSync(new URL('./projects/ProjectsTab.tsx', import.meta.url), 'utf8');
  assert.match(tabSource, /hideMembers=\{Boolean\(project\.isPersonal\)\}/);
  const serverMembersSource = readFileSync(new URL('./projects/ServerProjectMembers.tsx', import.meta.url), 'utf8');
  assert.match(serverMembersSource, /DialogContent className="grid-cols-\[minmax\(0,1fr\)\][^"]*overflow-y-auto/);
  assert.match(serverMembersSource, /w-\[150px\] max-w-full/);
  assert.match(serverMembersSource, /w-\[170px\] max-w-full/);
  const membershipSource = readFileSync(new URL('./projects/ProjectMembershipSection.tsx', import.meta.url), 'utf8');
  assert.match(membershipSource, /w-56 max-w-full/);
});

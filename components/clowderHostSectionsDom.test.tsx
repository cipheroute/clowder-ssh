/**
 * The host sections by space in a live DOM (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.1 R5, 10.2 A5): keyboard focus skips the
 * headers (SEC-3) and a drop on a header goes nowhere (SEC-4), in the Vault
 * list («Группы» and «Хосты»), the host tree and the terminal side panel;
 * SEC-1 for the side panel with its own search and tags. The markup tests
 * (SEC-1, SEC-2, SEC-5, SEC-6) are in clowderHostSections.test.tsx.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true, url: 'http://localhost' });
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
for (const name of ['DocumentFragment', 'HTMLDivElement', 'HTMLSpanElement', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'Text', 'Range', 'Selection',
  'Element', 'SVGElement', 'Node', 'NodeFilter', 'MutationObserver', 'CustomEvent', 'DOMRect', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'PointerEvent', 'StorageEvent']) {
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
// The virtual lists render what fits their scroll element: give every element a size.
(window.HTMLElement.prototype as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => ({
  x: 0, y: 0, top: 0, left: 0, width: 1000, height: 3000, right: 1000, bottom: 3000, toJSON: () => ({}),
}) as DOMRect;
for (const [name, value] of [['clientHeight', 3000], ['offsetHeight', 3000], ['offsetWidth', 1000]] as const) {
  Object.defineProperty(window.HTMLElement.prototype, name, { configurable: true, get: () => value });
}
(window.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};

const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const scenarios = await import('./clowderHostSections.scenarios.tsx');
const { readTeamSyncConfig } = await import('../infrastructure/services/teamSyncConfig.ts');
const { clowderProjectLocalStorageKey } = await import('../domain/clowderProjects.ts');
const { vaultHostTreeActionsStore } = await import('../application/state/vaultHostTreeActionsStore.ts');

const { HostListScenario, SidebarScenario, wrapScenario } = scenarios;
const P2 = 'pinfrastructure2';
const P3 = 'pemptyprojectaaa';

function setProjects() {
  window.localStorage.clear();
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({
    v: 1,
    projects: [
      { id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 },
      { id: P2, uid: P2, type: 'bucket', name: 'Проект 2', fileName: `clowder-project-${P2}.json`, createdAt: 2 },
      { id: P3, uid: P3, type: 'bucket', name: 'Пустой', fileName: `clowder-project-${P3}.json`, createdAt: 3 },
    ],
  }));
  window.localStorage.setItem('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: 'Freedom', joinDisabled: false }));
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'migration_v1'), JSON.stringify({ v: 1, at: 1, copies: 0, skipped: 0 }));
  window.localStorage.setItem(`clowder_project_local_v1:${P2}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
  window.localStorage.setItem(`clowder_project_local_v1:${P3}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Empty', joinDisabled: false }));
  window.localStorage.setItem('netcatty_vault_hosts_tree_expanded', JSON.stringify(['Freedom']));
  readTeamSyncConfig();
}

const flush = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 5));
});

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => {
  for (const unmount of [...mounted]) await unmount();
  vaultHostTreeActionsStore.setActions(null);
});

async function mount(element: React.ReactElement) {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(wrapScenario(element));
  });
  await flush();
  const unmount = async () => {
    if (!mounted.delete(unmount)) return;
    await act(async () => root.unmount());
    container.remove();
  };
  mounted.add(unmount);
  return container;
}

const active = () => window.document.activeElement as HTMLElement | null;

async function press(element: Element | null | undefined, key: string, what: string) {
  assert.ok(element, what);
  await act(async () => {
    (element as HTMLElement).focus();
  });
  await act(async () => {
    element.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
  await flush();
}

/** A drop with `data` (host-id / group-path) on `element`. */
async function drop(element: Element | null | undefined, data: Record<string, string>, what: string) {
  assert.ok(element, what);
  const dataTransfer = {
    types: Object.keys(data),
    getData: (type: string) => data[type] ?? '',
    setData: () => {},
    dropEffect: 'move',
    effectAllowed: 'all',
  };
  for (const type of ['dragenter', 'dragover', 'drop']) {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
    Object.defineProperty(event, 'clientX', { value: 10 });
    Object.defineProperty(event, 'clientY', { value: 10 });
    await act(async () => {
      element.dispatchEvent(event);
    });
  }
  await flush();
}

const header = (root: ParentNode, space: string, block?: string) => root.querySelector<HTMLElement>(
  block ? `[data-host-space-header="${space}"][data-host-space-block="${block}"]` : `[data-host-space-header="${space}"]`,
);

const typeInto = (input: HTMLInputElement, value: string) => act(async () => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
});
const click = async (element: Element | null | undefined, what: string) => {
  assert.ok(element, what);
  await act(async () => {
    (element as HTMLElement).click();
  });
  await flush();
};

/** The terminal side panel's parts in order: each header («label · N») with the host and group rows under it. */
function sidebarParts(root: ParentNode): Array<{ header: string; count: number; hosts: string[]; groups: string[] }> {
  const parts: Array<{ header: string; count: number; hosts: string[]; groups: string[] }> = [];
  for (const row of root.querySelectorAll<HTMLElement>('[data-section="terminal-host-tree-sidebar-content"] [data-row-type]')) {
    if (row.dataset.rowType === 'space') {
      const text = row.textContent ?? '';
      parts.push({ header: text, count: Number(/ · (\d+)$/.exec(text)?.[1]), hosts: [], groups: [] });
      continue;
    }
    const part = parts.at(-1);
    assert.ok(part, 'no row before the first header');
    if (row.dataset.rowType === 'host') part.hosts.push(row.dataset.hostId!);
    if (row.dataset.rowType === 'group') part.groups.push(row.dataset.groupPath!);
  }
  return parts;
}

// ---------------------------------------------------------------------------
// The named tests (10.2 A5)
// ---------------------------------------------------------------------------

test('1.2 A5 SEC-3 keyboard navigation skips headers', async () => {
  setProjects();
  // The list: «Хосты» is Personal (home-web, solo), Freedom (freedom-db, freedom-deep), Проект 2 (infra-1), Пустой (none).
  const list = await mount(<HostListScenario viewMode="list" />);
  const card = (area: string, id: string) => list.querySelector<HTMLElement>(`[data-vault-grid-item="${area}:${id}"]`);
  for (const item of list.querySelectorAll<HTMLElement>('[data-host-space-header]')) {
    assert.equal(item.getAttribute('tabindex'), null, 'a header is not focusable');
    assert.equal(item.querySelector('[tabindex]'), null);
  }
  await press(card('main', 'solo'), 'ArrowDown', 'the last personal host');
  assert.equal(active()?.getAttribute('data-vault-grid-item'), 'main:freedom-db', 'down from the last personal host: the first of Freedom, past its header');
  await press(card('main', 'freedom-db'), 'ArrowUp', 'the first host of Freedom');
  assert.equal(active()?.getAttribute('data-vault-grid-item'), 'main:solo', 'and back up');
  await press(card('main', 'freedom-deep'), 'ArrowDown', 'the last host of Freedom');
  assert.equal(active()?.getAttribute('data-vault-grid-item'), 'main:infra-1', 'into «Проект 2»');
  await press(list.querySelector('[data-vault-grid-item="group:Home"]'), 'ArrowDown', 'the personal group');
  assert.equal(active()?.getAttribute('data-group-path'), 'Freedom', '«Группы»: from Personal into Freedom');

  // «По группам» with a project's empty header first (no personal host shown, Freedom has none): Tab lands on
  // the first card shown (zz of «Проект 2»), not on the a–z first host (aa of «Пустой», a later section).
  const byGroup = await mount(<HostListScenario viewMode="list" sortMode="group" hosts={[scenarios.scenarioHost('zz', 'Infra'), scenarios.scenarioHost('aa', 'Empty')]} />);
  const groupedCards = [...byGroup.querySelectorAll<HTMLElement>('[data-vault-grid-item^="grouped:"]')];
  assert.deepEqual(groupedCards.map((item) => item.getAttribute('data-vault-grid-item')), ['grouped:Infra:zz', 'grouped:Empty:aa'], 'Freedom (0), Проект 2, Пустой');
  assert.deepEqual(groupedCards.filter((item) => item.getAttribute('tabindex') === '0').map((item) => item.getAttribute('data-vault-grid-item')), ['grouped:Infra:zz'],
    'the one Tab stop is the first card shown');

  // The tree: a header row before each part; Home and End land on rows, never on a header.
  const tree = await mount(<HostListScenario viewMode="tree" />);
  const row = (key: string) => tree.querySelector<HTMLElement>(`[data-tree-item-key="${key}"]`);
  for (const item of tree.querySelectorAll<HTMLElement>('[data-host-space-header]')) {
    assert.equal(item.getAttribute('tabindex'), null);
    assert.notEqual(item.getAttribute('role'), 'treeitem', 'a header is not a tree item');
  }
  assert.equal(row('group:Home')?.getAttribute('tabindex'), '0', 'the first row, not the header, takes Tab');
  await press(row('host:solo-recent'), 'ArrowDown', 'the last personal row');
  assert.equal(active()?.dataset.treeItemKey, 'group:Freedom', 'past the Freedom header');
  await press(row('group:Freedom'), 'ArrowUp', 'the Freedom group');
  assert.equal(active()?.dataset.treeItemKey, 'host:solo-recent');
  await press(row('host:solo'), 'Home', 'any row');
  assert.equal(active()?.dataset.treeItemKey, 'group:Home', 'Home: the first row');
  await press(row('host:solo'), 'End', 'any row');
  assert.equal(active()?.dataset.treeItemKey, 'group:Empty', 'End: the last row');
  await press(row('group:Home'), 'ArrowUp', 'the first row');
  assert.equal(active()?.dataset.treeItemKey, 'group:Home', 'nothing above but a header: focus stays');

  // The terminal side panel: the header rows are not in the Tab order.
  const sidebar = await mount(<SidebarScenario />);
  const sidebarHeaders = [...sidebar.querySelectorAll<HTMLElement>('[data-host-space-header]')];
  assert.deepEqual(sidebarHeaders.map((item) => item.textContent), ['Personal · 4', 'Freedom · 4', 'Проект 2 · 1', 'Пустой · 0']);
  for (const item of sidebarHeaders) {
    assert.equal(item.getAttribute('tabindex'), null);
    assert.notEqual(item.getAttribute('role'), 'button');
  }
});

test('1.2 A5 SEC-1 counters follow search and tag filter — the terminal side panel with its own search and tags', async () => {
  setProjects();
  const sidebar = await mount(<SidebarScenario />);
  const search = sidebar.querySelector<HTMLInputElement>('input[placeholder="Search hosts..."]');
  assert.ok(search, 'the side panel\'s search field');
  /** Each header and what is under it; with a filter every group is open, so its count is the host rows of its part. */
  const shown = () => {
    const parts = sidebarParts(sidebar);
    for (const part of parts) assert.equal(part.count, part.hosts.length, `${part.header}: the count is the host rows under it`);
    return parts.map(({ header: text, hosts, groups }) => ({ header: text, hosts, groups }));
  };
  // No filter: the whole vault counted (the groups closed).
  assert.deepEqual(sidebarParts(sidebar).map((part) => part.header), ['Personal · 4', 'Freedom · 4', 'Проект 2 · 1', 'Пустой · 0']);

  await click(sidebar.querySelector('button[aria-label="Search"]'), 'the toolbar\'s Search');
  await typeInto(search, 'freedom');
  await flush();
  assert.deepEqual(shown(), [
    { header: 'Personal · 0', hosts: [], groups: [] },
    { header: 'Freedom · 4', hosts: ['freedom-db', 'freedom-pinned', 'freedom-recent', 'freedom-deep'], groups: ['Freedom', 'Freedom/db'] },
    { header: 'Проект 2 · 0', hosts: [], groups: [] },
    { header: 'Пустой · 0', hosts: [], groups: [] },
  ], '«freedom»');
  await typeInto(search, 'db');
  await flush();
  assert.deepEqual(shown().map((part) => [part.header, part.hosts]), [
    ['Personal · 0', []], ['Freedom · 2', ['freedom-db', 'freedom-deep']], ['Проект 2 · 0', []], ['Пустой · 0', []],
  ], '«db»');
  await typeInto(search, 'home');
  await flush();
  assert.deepEqual(shown().map((part) => [part.header, part.hosts]), [
    ['Personal · 2', ['home-web', 'home-pinned']], ['Freedom · 0', []], ['Проект 2 · 0', []], ['Пустой · 0', []],
  ], '«home»');
  // Nothing found: the upstream empty state, no headers of 0.
  await typeInto(search, 'zzz');
  await flush();
  assert.deepEqual(shown(), []);
  assert.ok(sidebar.querySelector('[data-host-space-header]') === null, 'no header');
  assert.match(sidebar.textContent ?? '', /No hosts found/);
  await typeInto(search, '');
  await flush();

  // The tag «web»: one personal host and one of Freedom; the groups without a match are not shown (as upstream).
  await click(sidebar.querySelector('button[aria-label="Filter by tags"]'), 'the toolbar\'s tag filter');
  await click([...sidebar.querySelectorAll('button')].find((item) => item.textContent === 'web'), 'the tag «web»');
  assert.deepEqual(shown(), [
    { header: 'Personal · 1', hosts: ['home-web'], groups: ['Home'] },
    { header: 'Freedom · 1', hosts: ['freedom-db'], groups: ['Freedom'] },
    { header: 'Проект 2 · 0', hosts: [], groups: [] },
    { header: 'Пустой · 0', hosts: [], groups: [] },
  ], 'the tag «web»');
  // The tag and a search together.
  await typeInto(search, 'home');
  await flush();
  assert.deepEqual(shown().map((part) => [part.header, part.hosts]), [
    ['Personal · 1', ['home-web']], ['Freedom · 0', []], ['Проект 2 · 0', []], ['Пустой · 0', []],
  ], 'the tag «web» and «home»');
});

test('1.2 A5 SEC-4 drop on a header is ignored', async () => {
  setProjects();
  const moves: string[] = [];
  const ctx = {
    moveHostToGroup: (hostId: string, target: string | null) => moves.push(`host ${hostId} → ${target}`),
    moveGroup: (path: string, target: string | null) => moves.push(`group ${path} → ${target}`),
    reorderHost: (id: string, target: string) => moves.push(`reorder ${id} ${target}`),
    reorderGroup: (path: string, target: string) => {
      moves.push(`reorder ${path} ${target}`);
      return true;
    },
  };
  const list = await mount(<HostListScenario viewMode="list" ctx={ctx} />);
  for (const block of ['groups', 'hosts']) {
    for (const space of ['personal', 'team', P2, P3]) {
      await drop(header(list, space, block), { 'host-id': 'freedom-db' }, `the ${space} header of ${block}`);
      await drop(header(list, space, block), { 'group-path': 'Home' }, `the ${space} header of ${block}`);
    }
  }
  const grid = await mount(<HostListScenario viewMode="grid" ctx={ctx} />);
  await drop(header(grid, 'team', 'groups'), { 'host-id': 'solo' }, 'the grid header');
  // The rest of the header row too: the cell around the header (its padding) and the row itself.
  for (const [view, root] of [['list', list], ['grid', grid]] as const) {
    for (const block of ['groups', 'hosts']) {
      for (const space of ['personal', 'team', P2, P3]) {
        const cell = header(root, space, block)?.parentElement;
        assert.ok(cell && cell !== header(root, space, block) && !cell.hasAttribute('data-host-space-header'), `${view}: the cell of ${space} in ${block}`);
        const row = cell.closest('[data-vault-virtual-row]');
        for (const target of [cell, row]) {
          await drop(target, { 'host-id': 'freedom-db' }, `${view}: around the ${space} header of ${block}`);
          await drop(target, { 'group-path': 'Home' }, `${view}: around the ${space} header of ${block}`);
        }
      }
    }
  }
  // A drop beside the cards («Группы» at the root) still moves the host to the root, as upstream.
  await drop(list.querySelector('[data-vault-virtual-grouped-collection="list"][aria-label="vault.groups.title"]'), { 'host-id': 'freedom-db' }, '«Группы» itself');
  assert.deepEqual(moves, ['host freedom-db → null'], 'only the drop beside the cards moved anything');
  moves.length = 0;

  const tree = await mount(<HostListScenario viewMode="tree" ctx={ctx} />);
  for (const space of ['personal', 'team', P2, P3]) {
    await drop(header(tree, space), { 'host-id': 'solo' }, `the tree header ${space}`);
    await drop(header(tree, space), { 'group-path': 'Home' }, `the tree header ${space}`);
  }
  assert.deepEqual(moves, [], 'the tree: nothing moved');

  // The terminal side panel: a drop on its free space moves to the root; on a header, nothing.
  vaultHostTreeActionsStore.setActions({
    onDeleteHost: () => {}, onDuplicateHost: () => {}, onCopyCredentials: () => {}, onRenameHost: () => {}, onNewGroup: () => {},
    onRenameGroup: () => {}, onDeleteGroup: () => {}, commitInlineGroupRename: () => {}, cancelInlineGroupEdit: () => {},
    commitInlineHostRename: () => {}, cancelInlineHostEdit: () => {},
    moveHostToGroup: ctx.moveHostToGroup, moveGroup: ctx.moveGroup, reorderHost: ctx.reorderHost, reorderGroup: ctx.reorderGroup,
  });
  const sidebar = await mount(<SidebarScenario />);
  for (const space of ['personal', 'team', P2, P3]) {
    await drop(header(sidebar, space), { 'host-id': 'freedom-db' }, `the side panel header ${space}`);
    await drop(header(sidebar, space), { 'group-path': 'Home' }, `the side panel header ${space}`);
  }
  assert.deepEqual(moves, [], 'the side panel: nothing moved');
  await drop(sidebar.querySelector('[data-section="terminal-host-tree-sidebar-content"]'), { 'host-id': 'freedom-db' }, 'the side panel itself');
  assert.deepEqual(moves, ['host freedom-db → null'], 'its free space still takes the drop, as upstream');
});

test('1.2 A5: the sections come with the first project list in force and go with the last (no restart)', async () => {
  window.localStorage.clear();
  readTeamSyncConfig();
  const { localStorageAdapter } = await import('../infrastructure/persistence/localStorageAdapter.ts');
  const sidebar = await mount(<SidebarScenario />);
  const list = await mount(<HostListScenario viewMode="list" />);
  assert.equal(sidebar.querySelector('[data-host-space-header]'), null, 'no projects: as upstream');
  assert.equal(list.querySelector('[data-host-space-header]'), null);
  // Freedom moves to projects in this window (the registry, its group, its migration mark).
  await act(async () => {
    localStorageAdapter.write('clowder_projects_v1', { v: 1, projects: [{ id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 }] });
    localStorageAdapter.write('netcatty_team_sync_config_v1', { groupPath: 'Freedom', joinDisabled: false });
    localStorageAdapter.write(clowderProjectLocalStorageKey('team', 'migration_v1'), { v: 1, at: 1, copies: 0, skipped: 0 });
  });
  await flush();
  await flush();
  assert.deepEqual([...sidebar.querySelectorAll('[data-host-space-header]')].map((item) => item.textContent), ['Personal · 5', 'Freedom · 4']);
  assert.deepEqual([...list.querySelectorAll('[data-host-space-block="hosts"]')].map((item) => item.textContent), ['Personal · 3', 'Freedom · 2']);
  // Its mark goes away from storage (left): back to upstream.
  await act(async () => {
    localStorageAdapter.remove(clowderProjectLocalStorageKey('team', 'migration_v1'));
  });
  await flush();
  await flush();
  assert.equal(sidebar.querySelector('[data-host-space-header]'), null, 'no list in force any more: as upstream');
});

/**
 * The host sections by space (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.1 R5, 10.2 A5), rendered as the app
 * renders them on first paint (server markup, no DOM): the Vault hosts view
 * through the real `useVaultHostCollections`, the host tree and the terminal
 * side panel. SEC-3 and SEC-4 (keyboard, drop) and SEC-1 for the side
 * panel's own search and tags are in clowderHostSectionsDom.test.tsx.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const map = new Map<string, string>();
const storage: Storage = {
  get length() { return map.size; },
  clear: () => map.clear(),
  getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
  key: (index: number) => [...map.keys()][index] ?? null,
  removeItem: (key: string) => { map.delete(key); },
  setItem: (key: string, value: string) => { map.set(key, String(value)); },
};
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });

const { default: React } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const scenarios = await import('./clowderHostSections.scenarios.tsx');
const { readTeamSyncConfig } = await import('../infrastructure/services/teamSyncConfig.ts');
const { clowderProjectLocalStorageKey } = await import('../domain/clowderProjects.ts');
const sections = await import('./projects/hostSpaceSections.ts');
const { useShownGroupPaths } = await import('./projects/ProjectHostSections.tsx');
const { useVaultHostCollections } = await import('./vault/useVaultHostCollections.tsx');

const { HostListScenario, SCENARIO_HOSTS, SidebarScenario, wrapScenario } = scenarios;

const P2 = 'pinfrastructure2';
const P3 = 'pemptyprojectaaa';
const LONG = 'Очень длинное название проекта для проверки переноса';

/** Freedom after its move to projects (on Freedom, or `freedomGroup`), «Проект 2» on Infra, an empty project on Empty. */
function setProjects(options: { longName?: boolean; freedomGroup?: string } = {}) {
  storage.clear();
  storage.setItem('clowder_projects_v1', JSON.stringify({
    v: 1,
    projects: [
      { id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 },
      { id: P2, uid: P2, type: 'bucket', name: 'Проект 2', fileName: `clowder-project-${P2}.json`, createdAt: 2 },
      { id: P3, uid: P3, type: 'bucket', name: options.longName ? LONG : 'Пустой', fileName: `clowder-project-${P3}.json`, createdAt: 3 },
    ],
  }));
  storage.setItem('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: options.freedomGroup ?? 'Freedom', joinDisabled: false }));
  storage.setItem(clowderProjectLocalStorageKey('team', 'migration_v1'), JSON.stringify({ v: 1, at: 1, copies: 0, skipped: 0 }));
  storage.setItem(`clowder_project_local_v1:${P2}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
  storage.setItem(`clowder_project_local_v1:${P3}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Empty', joinDisabled: false }));
  readTeamSyncConfig();
}

const render = (element: React.ReactElement) => renderToStaticMarkup(wrapScenario(element));

/** The headers of a markup: `${space} ${block?}` → «label · count», in order. */
function headers(markup: string): Array<{ space: string; block: string | null; text: string; title: string }> {
  const found: Array<{ space: string; block: string | null; text: string; title: string }> = [];
  const pattern = /<div([^>]*) data-host-space-header="([^"]+)"([^>]*)><span class="([^"]*)">([^<]*)<\/span><span class="([^"]*)">([^<]*)<\/span><\/div>/g;
  for (const match of markup.matchAll(pattern)) {
    const attributes = `${match[1]} ${match[3]}`;
    const title = /\btitle="([^"]*)"/.exec(attributes)?.[1] ?? '';
    const text = `${match[5]}${match[7]}`;
    assert.match(match[4], /\bmin-w-0\b/, 'a header never pushes its container (k4)');
    assert.match(match[4], /\btruncate\b/, 'a long name is cut, with its title');
    assert.match(match[6], /\bshrink-0\b/, 'the count is never cut (k4): its own span');
    assert.match(match[7], /^ · \d+$/, 'the count span: « · N»');
    assert.equal(title, text, 'the whole text in the row\'s title');
    found.push({ space: match[2], block: /data-host-space-block="([^"]+)"/.exec(attributes)?.[1] ?? null, text, title });
  }
  assert.equal(found.length, (markup.match(/data-host-space-header=/g) ?? []).length, 'every header read');
  return found;
}
const texts = (markup: string, block?: string) => headers(markup)
  .filter((header) => block === undefined || header.block === block)
  .map((header) => header.text);

/** The host ids of the cards of one header's part (between it and the next header or the block's end). */
function hostsUnder(markup: string, block: 'groups' | 'hosts', space: string, attribute = 'data-host-id'): string[] {
  const at = markup.indexOf(`data-host-space-header="${space}" data-host-space-block="${block}"`);
  assert.ok(at >= 0, `the header ${space} in ${block}`);
  const next = markup.slice(at + 1).search(/data-host-space-header=|data-vault-virtual-grouped-collection=|<\/section>/);
  const part = next < 0 ? markup.slice(at) : markup.slice(at, at + 1 + next);
  return [...part.matchAll(new RegExp(`${attribute}="([^"]+)"`, 'g'))].map((match) => match[1]);
}

// ---------------------------------------------------------------------------
// The named tests (10.2 A5)
// ---------------------------------------------------------------------------

test('1.2 A5 SEC-1 counters follow search and tag filter', () => {
  setProjects();
  // No filter: «Хосты» without the pinned and recent ones (shown above), «Группы» the top-level groups.
  const plain = render(<HostListScenario viewMode="list" />);
  assert.deepEqual(texts(plain, 'groups'), ['Personal · 1', 'Freedom · 1', 'Проект 2 · 1', 'Пустой · 1']);
  assert.deepEqual(texts(plain, 'hosts'), ['Personal · 2', 'Freedom · 2', 'Проект 2 · 1', 'Пустой · 0']);
  assert.deepEqual(hostsUnder(plain, 'hosts', 'personal'), ['home-web', 'solo']);
  assert.deepEqual(hostsUnder(plain, 'hosts', 'team'), ['freedom-db', 'freedom-deep']);
  assert.deepEqual(hostsUnder(plain, 'groups', 'team', 'data-group-path'), ['Freedom']);

  // The tag «web»: one personal host, one of Freedom; the groups are the groups of what matches.
  const tagged = render(<HostListScenario viewMode="list" selectedTags={['web']} />);
  assert.deepEqual(texts(tagged, 'groups'), ['Personal · 1', 'Freedom · 1', 'Проект 2 · 0', 'Пустой · 0']);
  assert.deepEqual(texts(tagged, 'hosts'), ['Personal · 1', 'Freedom · 1', 'Проект 2 · 0', 'Пустой · 0']);
  assert.deepEqual(hostsUnder(tagged, 'hosts', 'personal'), ['home-web']);
  assert.deepEqual(hostsUnder(tagged, 'hosts', 'team'), ['freedom-db']);

  // A search: only «Проект 2» has a match; the grid counts the same.
  for (const viewMode of ['list', 'grid'] as const) {
    const searched = render(<HostListScenario viewMode={viewMode} search="infra" />);
    assert.deepEqual(texts(searched, 'groups'), ['Personal · 0', 'Freedom · 0', 'Проект 2 · 1', 'Пустой · 0'], viewMode);
    assert.deepEqual(texts(searched, 'hosts'), ['Personal · 0', 'Freedom · 0', 'Проект 2 · 1', 'Пустой · 0'], viewMode);
  }

  // The tree counts the hosts of each part as filtered.
  assert.deepEqual(texts(render(<HostListScenario viewMode="tree" />)), ['Personal · 4', 'Freedom · 4', 'Проект 2 · 1', 'Пустой · 0']);
  assert.deepEqual(texts(render(<HostListScenario viewMode="tree" search="freedom" />)), ['Personal · 0', 'Freedom · 4', 'Проект 2 · 0', 'Пустой · 0']);
  assert.deepEqual(texts(render(<HostListScenario viewMode="tree" selectedTags={['web']} />)), ['Personal · 1', 'Freedom · 1', 'Проект 2 · 0', 'Пустой · 0']);
  // The terminal side panel (its own filters start empty; with its search and tags: clowderHostSectionsDom.test.tsx).
  assert.deepEqual(texts(render(<SidebarScenario />)), ['Personal · 4', 'Freedom · 4', 'Проект 2 · 1', 'Пустой · 0']);
});

test('1.2 A5 SEC-2 empty project shows 0', () => {
  setProjects();
  const list = render(<HostListScenario viewMode="list" />);
  assert.ok(texts(list, 'hosts').includes('Пустой · 0'), '«Хосты»: the empty project with 0');
  assert.deepEqual(hostsUnder(list, 'hosts', P3), []);
  const grid = render(<HostListScenario viewMode="grid" />);
  assert.ok(texts(grid, 'hosts').includes('Пустой · 0'), 'the grid too');
  assert.ok(texts(render(<HostListScenario viewMode="tree" />)).includes('Пустой · 0'), 'the tree');
  assert.ok(texts(render(<SidebarScenario />)).includes('Пустой · 0'), 'the terminal side panel');

  // «По группам»: the headers sorted by space, the empty project one header with 0 and its mark.
  const byGroup = render(<HostListScenario viewMode="list" sortMode="group" />);
  const order = [...byGroup.matchAll(/data-vault-grid-item="grouped:([^:]+):/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(order)], ['__ungrouped__', 'Home', 'Freedom', 'Freedom/db', 'Infra'], 'personal groups first, then Freedom, then «Проект 2»');
  const groupHeader = (name: string) => `font-medium text-muted-foreground">${name}</span>`;
  const empty = byGroup.indexOf(groupHeader('Empty'));
  assert.ok(empty > byGroup.indexOf(groupHeader('Infra')) && byGroup.indexOf(groupHeader('Infra')) > 0, 'the empty project last, as in the registry');
  const emptyHeader = byGroup.slice(empty, byGroup.indexOf('</div>', empty));
  assert.match(emptyHeader, /aria-label="Project «Пустой»"/);
  assert.match(emptyHeader, />\(0\)<\/span>$/);
  // Nothing found at all: the upstream empty state, no headers of 0.
  const none = render(<HostListScenario viewMode="list" sortMode="group" search="no-such-host" />);
  assert.equal(none.indexOf(groupHeader('Empty')), -1);
  assert.match(none, /vault\.hosts\.empty\.title/);

  // The list and the grid, a search that finds nothing or an empty vault: «Хосты» shows nothing,
  // so no «Личные · 0», «Freedom · 0», …: the markup is upstream's (no project list in force).
  const empties = (['list', 'grid'] as const).flatMap((viewMode) => [
    { what: `${viewMode}, nothing found`, element: () => <HostListScenario viewMode={viewMode} search="no-such-host" /> },
    { what: `${viewMode}, nothing found (manual order)`, element: () => <HostListScenario viewMode={viewMode} sortMode="manual" search="no-such-host" /> },
    { what: `${viewMode}, an empty vault`, element: () => <HostListScenario viewMode={viewMode} hosts={[]} customGroups={[]} /> },
  ]);
  for (const { what, element } of empties) {
    setProjects();
    const withProjects = render(element());
    assert.deepEqual(headers(withProjects), [], `${what}: no headers`);
    assert.match(withProjects, /vault\.hosts\.empty\.title/, `${what}: the upstream empty state`);
    storage.clear();
    readTeamSyncConfig();
    assert.equal(withProjects, render(element()), `${what}: as upstream`);
  }
  // Groups but no host in «Хосты» (every host in a group, «only hosts without group at root»): headers in «Группы» only.
  setProjects();
  const groupsOnly = render(<HostListScenario viewMode="list" hosts={SCENARIO_HOSTS.filter((host) => host.group)} showOnlyUngroupedHostsInRoot />);
  assert.deepEqual(texts(groupsOnly, 'hosts'), []);
  assert.deepEqual(texts(groupsOnly, 'groups'), ['Personal · 1', 'Freedom · 1', 'Проект 2 · 1', 'Пустой · 1']);
});

test('1.2 A5 SEC-2: a project whose list is in force but has no group yet (joined, before its first round) shows 0', () => {
  setProjects();
  const P4 = 'pnogroupyetaaaab';
  const registry = JSON.parse(storage.getItem('clowder_projects_v1') ?? '{}');
  registry.projects.push({ id: P4, uid: P4, type: 'bucket', name: 'Без группы', fileName: `clowder-project-${P4}.json`, createdAt: 4 });
  storage.setItem('clowder_projects_v1', JSON.stringify(registry));
  readTeamSyncConfig();
  const list = render(<HostListScenario viewMode="list" />);
  assert.ok(texts(list, 'groups').includes('Без группы · 0'), '«Группы»: the project without a group, with 0');
  assert.ok(texts(list, 'hosts').includes('Без группы · 0'), '«Хосты»: the same');
  assert.deepEqual(hostsUnder(list, 'hosts', P4), []);
  assert.ok(texts(render(<HostListScenario viewMode="tree" />)).includes('Без группы · 0'), 'the tree');
  assert.ok(texts(render(<SidebarScenario />)).includes('Без группы · 0'), 'the terminal side panel');
  // «По группам»: no group, so no header of its own.
  const byGroup = render(<HostListScenario viewMode="list" sortMode="group" />);
  assert.equal(byGroup.indexOf('Project «Без группы»'), -1);
});

test('1.2 A5 SEC-5 no projects → render equals upstream', () => {
  // The markup of the upstream files (1.1.1, before A5) in both states without a project list in force.
  const upstream = JSON.parse(readFileSync(new URL('./clowderHostSections.upstream.json', import.meta.url), 'utf8')) as Record<string, { sha256: string; length: number }>;
  const rendered = scenarios.renderUpstreamScenarios(storage, () => { readTeamSyncConfig(); });
  assert.deepEqual(Object.keys(rendered), Object.keys(upstream), 'the same scenarios');
  for (const [name, html] of Object.entries(rendered)) {
    assert.equal(html.length, upstream[name].length, `${name}: the length of the upstream markup`);
    assert.equal(createHash('sha256').update(html).digest('hex'), upstream[name].sha256, `${name}: the upstream markup`);
    assert.doesNotMatch(html, /data-host-space-header/, `${name}: no section header`);
  }
});

test('1.2 A5 SEC-6 «only hosts without group at root» → no project headers in Hosts', () => {
  setProjects();
  const markup = render(<HostListScenario viewMode="list" showOnlyUngroupedHostsInRoot />);
  assert.deepEqual(texts(markup, 'hosts'), ['Personal · 1'], '«Хосты» holds only hosts without a group: no project headers');
  assert.deepEqual(hostsUnder(markup, 'hosts', 'personal'), ['solo']);
  assert.deepEqual(texts(markup, 'groups'), ['Personal · 1', 'Freedom · 1', 'Проект 2 · 1', 'Пустой · 1'], '«Группы» keeps every section');
  // «По группам» with it: no header of 0 for the projects either.
  const byGroup = render(<HostListScenario viewMode="list" sortMode="group" showOnlyUngroupedHostsInRoot />);
  assert.equal(byGroup.indexOf('font-medium text-muted-foreground">Empty</span>'), -1);
  assert.doesNotMatch(byGroup, /data-vault-grid-item="grouped:(Freedom|Infra)/);
  // A search lists every match at the root (upstream): the project headers come back with them.
  const searched = render(<HostListScenario viewMode="list" showOnlyUngroupedHostsInRoot search="freedom" />);
  assert.deepEqual(texts(searched, 'hosts'), ['Personal · 0', 'Freedom · 2', 'Проект 2 · 0', 'Пустой · 0']);
});

test('1.2 A5: pinned and recent stay shared with a project mark; inside a group no headers, a mark in the breadcrumbs', () => {
  setProjects();
  const root = render(<HostListScenario viewMode="grid" />);
  const card = (id: string, area: string) => {
    const at = root.indexOf(`data-vault-grid-item="${area}:${id}"`);
    assert.ok(at >= 0, `${area}:${id}`);
    const next = root.indexOf('data-vault-grid-item=', at + 10);
    return root.slice(at, next < 0 ? undefined : next);
  };
  assert.match(card('freedom-pinned', 'pinned'), /aria-label="Project «Freedom»"/);
  assert.doesNotMatch(card('home-pinned', 'pinned'), /data-team-group-badge/, 'a personal host has no mark');
  assert.match(card('freedom-recent', 'recent'), /aria-label="Project «Freedom»"/);
  assert.doesNotMatch(card('solo-recent', 'recent'), /data-team-group-badge/);

  // Each project's group card has the mark with its name (Freedom's too), a personal one none.
  const groupCard = (path: string) => {
    const at = root.indexOf(`data-vault-grid-item="group:${path}"`);
    return root.slice(at, root.indexOf('data-vault-grid-item=', at + 10));
  };
  assert.match(groupCard('Freedom'), /aria-label="Project «Freedom»"/);
  assert.match(groupCard('Infra'), /aria-label="Project «Проект 2»"/);
  assert.doesNotMatch(groupCard('Home'), /data-team-group-badge/);

  const inside = render(<HostListScenario viewMode="list" selectedGroupPath="Freedom/db" />);
  assert.deepEqual(headers(inside), [], 'one space inside a group: no headers');
  const crumbs = inside.slice(0, inside.indexOf('</section>'));
  assert.match(crumbs, />Freedom<\/button><span role="img" aria-label="Project «Freedom»"/, 'the mark beside the project group in the breadcrumbs');
  assert.equal((crumbs.match(/data-team-group-badge/g) ?? []).length, 1, 'only beside the project root');
});

test('1.2 A5: a long project name is cut with its title, never pushes the view (k4)', () => {
  setProjects({ longName: true });
  for (const markup of [render(<HostListScenario viewMode="list" />), render(<HostListScenario viewMode="tree" />), render(<SidebarScenario />)]) {
    const long = headers(markup).filter((header) => header.space === P3);
    assert.ok(long.length > 0, 'the header of the long name');
    for (const header of long) assert.match(header.title, new RegExp(`^${LONG} · \\d+$`));
  }
});

test('1.2 A5: a project group nested under a personal group is lifted into its part', () => {
  const host = scenarios.scenarioHost;
  const nested = [host('c-1', 'Clients'), host('f-1', 'Clients/Freedom'), host('f-2', 'Clients/Freedom/db')];
  const spaceOf = (path: string) => (path === 'Clients/Freedom' || path.startsWith('Clients/Freedom/') ? 'team' : 'personal') as never;
  const tree = {
    name: 'Clients', path: 'Clients', hosts: [nested[0]], totalHostCount: 3,
    children: {
      Freedom: { name: 'Freedom', path: 'Clients/Freedom', hosts: [nested[1]], totalHostCount: 2, children: {
        db: { name: 'db', path: 'Clients/Freedom/db', hosts: [nested[2]], totalHostCount: 1, children: {} },
      } },
    },
  };
  const list = [{ space: 'personal', label: 'Personal', groupPath: '' }, { space: 'team', label: 'Freedom', groupPath: 'Clients/Freedom' }] as never;
  const parts = sections.splitGroupNodesBySpace([tree], spaceOf, list);
  assert.deepEqual(parts.map((part) => part.items.map((node) => [node.path, node.totalHostCount])), [
    [['Clients', 1]],
    [['Clients/Freedom', 2]],
  ]);
  assert.equal(parts[1].items[0], tree.children.Freedom, 'the lifted group is the same node');
  assert.equal(tree.totalHostCount, 3, 'the vault tree itself is not changed');
  const rows = sections.withSpaceHeaderRows([tree], [], spaceOf, list, (nodes) => nodes.map((node) => ({ kind: 'group', key: node.path })));
  assert.deepEqual(rows.map((row) => (row.kind === 'space' ? `${(row as { label: string }).label} · ${(row as { count: number }).count}` : row.key)), [
    'Personal · 1', 'Clients', 'Freedom · 2', 'Clients/Freedom',
  ]);
  // Keyboard focus skips header rows (SEC-3 in the pure part).
  assert.equal(sections.focusableRowIndex(rows, 2, 1, 1), 3);
  assert.equal(sections.focusableRowIndex(rows, 2, -1, 3), 1);
  assert.equal(sections.focusableRowIndex(rows, 0, -1, 1), 1, 'nothing before: focus stays');
});

test('1.2 A5: the tree and the side panel name the project in the mark of Freedom\'s group, as the list does', () => {
  const mark = (markup: string) => [...markup.matchAll(/data-team-group-badge="true"/g)].length > 0
    ? [...markup.matchAll(/<span role="img" aria-label="([^"]+)" data-team-group-badge="true"/g)].map((match) => match[1])
    : [];
  setProjects();
  assert.deepEqual(mark(render(<HostListScenario viewMode="tree" />)), ['Project «Freedom»'], 'the Vault tree');
  assert.deepEqual(mark(render(<SidebarScenario />)), ['Project «Freedom»'], 'the terminal side panel');
  // Freedom before its move (no project list in force): the upstream text (SEC-5 holds the whole markup).
  scenarios.setUpstreamState(storage, 'Freedom before migration', () => { readTeamSyncConfig(); });
  assert.deepEqual(mark(render(<HostListScenario viewMode="tree" />)), ['Shared with team']);
  assert.deepEqual(mark(render(<SidebarScenario />)), ['Shared with team']);
});

/** The group card paths the multi-select works with (VaultViewLayout), from the collections the view gets. */
function ShownGroupPaths({ hosts, customGroups }: { hosts: ReturnType<typeof scenarios.scenarioHost>[]; customGroups: string[] }) {
  const collections = useVaultHostCollections({
    customGroups, groupConfigs: [], hosts, knownHosts: [], onConvertKnownHost: () => {}, onUpdateHosts: () => {}, onUpdateKnownHosts: () => {},
    search: '', selectedGroupPath: null, selectedTags: [], showOnlyUngroupedHostsInRoot: false, showRecentHosts: true, sortMode: 'az', viewMode: 'list',
  });
  return <pre data-shown-group-paths>{JSON.stringify(useShownGroupPaths(collections.displayedGroups, null, 'list'))}</pre>;
}

test('1.2 A5: Freedom nested under a personal group is a card of its own at the root — selectable, and in «select all»', () => {
  const host = scenarios.scenarioHost;
  const hosts = [host('corp-1', 'Corp'), host('f-1', 'Corp/Freedom'), host('f-2', 'Corp/Freedom/db'), host('home-1', 'Home'), host('infra-1', 'Infra')];
  const customGroups = ['Corp', 'Corp/Freedom', 'Corp/Freedom/db', 'Home', 'Infra', 'Empty'];
  const shown = () => JSON.parse(/data-shown-group-paths="[^"]*">([^<]*)</.exec(render(<ShownGroupPaths hosts={hosts} customGroups={customGroups} />))![1].replace(/&quot;/g, '"')) as string[];
  setProjects({ freedomGroup: 'Corp/Freedom' });
  const list = render(<HostListScenario viewMode="list" hosts={hosts} customGroups={customGroups} />);
  const cards = [...list.matchAll(/data-vault-grid-item="group:([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(cards, ['Corp', 'Home', 'Corp/Freedom', 'Infra', 'Empty'], 'Corp without Freedom, Freedom in its section');
  assert.deepEqual(hostsUnder(list, 'groups', 'team', 'data-group-path'), ['Corp/Freedom']);
  assert.deepEqual(shown(), cards, 'the selectable cards are the cards shown, the lifted one included');
  // No project list in force: as upstream (the root groups only).
  storage.clear();
  readTeamSyncConfig();
  assert.deepEqual(shown(), ['Corp', 'Empty', 'Home', 'Infra']);
  // VaultViewLayout keeps and selects all of these, not the upstream root groups.
  const layout = readFileSync(new URL('./vault/VaultViewLayout.tsx', import.meta.url), 'utf8');
  assert.match(layout, /const displayedGroupPaths = useShownGroupPaths\(displayedGroups, selectedGroupPath, viewMode\);/);
  assert.match(layout, /\? visibleTreeGroupPaths\s*: displayedGroupPaths,/, 'what stays selected');
  assert.match(layout, /collectVaultGroupPathsForSelectAll\(\{[^}]*displayedGroupPaths, \/\/ Fork/, '«select all»');
  assert.doesNotMatch(layout, /displayedGroups\.map\(\(group[^)]*\) => group\.path\)/);
});

test('P1 #5: 1-click Personal GitHub Sync preserves zero-project Vault parity without phantom sections', () => {
  storage.clear();
  storage.setItem('clowder_projects_v1', JSON.stringify({
    v: 1,
    projects: [{
      id: 'pgithubpers22222',
      uid: 'pgithubpers22222',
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
  readTeamSyncConfig();
  const markup = render(<HostListScenario viewMode="list" />);
  assert.deepEqual(headers(markup), [], 'no phantom project section header rendered for Personal GitHub Sync');
  assert.equal(markup.includes('Personal Vault · 0'), false);
});

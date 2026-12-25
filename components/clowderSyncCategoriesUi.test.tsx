/**
 * Component & policy tests for Clowder v2 per-project sync categories UI,
 * reusable Personal / Project entity space sections (Scripts, Notes,
 * Port Forwarding, SFTP Bookmarks), Stage 4 Shared Project Scripts (ВС-1..ВС-5),
 * and zero-project upstream parity.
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
for (const name of [
  'DocumentFragment',
  'HTMLDivElement',
  'HTMLSpanElement',
  'HTMLInputElement',
  'Text',
  'Range',
  'Selection',
  'HTMLElement',
  'HTMLButtonElement',
  'Element',
  'SVGElement',
  'Node',
  'NodeFilter',
  'MutationObserver',
  'CustomEvent',
  'DOMRect',
  'Event',
  'KeyboardEvent',
  'MouseEvent',
  'FocusEvent',
  'PointerEvent',
  'InputEvent',
]) {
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
const { renderToStaticMarkup } = await import('react-dom/server');
const { I18nProvider } = await import('../application/i18n/I18nProvider.tsx');
const { TooltipProvider } = await import('./ui/tooltip.tsx');
const {
  DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
  LEGACY_PROJECT_SYNC_CATEGORIES,
  PROJECT_SYNC_CATEGORY_KEYS,
  PROJECT_SYNC_OPTIONAL_CATEGORY_KEYS,
} = await import('../domain/projectSyncScope.ts');
const {
  MINIMAL_PROJECT_SYNC_CATEGORIES,
  ProjectSyncCategoriesPanel,
} = await import('./projects/ProjectSyncCategoriesPanel.tsx');
const {
  EntityMoveSpaceDialog,
  EntityMoveSpaceMenuItems,
  EntityWhereToStoreField,
  ProjectEntitySpaceSections,
  ProjectNotesSpaceHeaderStrip,
  readProjectEntitySpaces,
  resolveEntityMoveTargetPath,
  spaceOfNote,
  spaceOfPortForwardingRule,
  spaceOfSftpBookmark,
  spaceOfSnippet,
  useProjectNoteSpaceController,
} = await import('./projects/ProjectEntitySpaceSections.tsx');
const {
  ProjectHostScriptPickerList,
  ProjectScriptWhereToStoreCard,
  ProjectScriptsSpaceView,
  buildMovedSnippetForSpace,
  countPersonalHostTargets,
  formatAiProjectScriptCreatedNotice,
  getScopedRunnableHostsForProjectScript,
  orderScriptsForHost,
  useProjectScriptMoveController,
} = await import('./projects/ProjectScriptsSpaceView.tsx');
const { default: SnippetsManager } = await import('./SnippetsManager.tsx');
const { NotesManager } = await import('./notes/NotesManager.tsx');

import type { Host, PortForwardingRule, SftpBookmark, Snippet, VaultNote } from '../domain/models.ts';
import type { ProjectSyncCategories } from '../domain/projectSyncScope.ts';
import type { ProjectEntitySpaceDescriptor } from './projects/ProjectEntitySpaceSections.tsx';

const P_INFRA = 'pinfrastructure2' as const;
const P_VIEWER = 'pviewerreadonly3' as const;

const SPACES: ProjectEntitySpaceDescriptor[] = [
  {
    id: P_INFRA,
    name: 'Infra',
    groupPath: 'Infra',
    providerKind: 'github_repo',
    readOnly: false,
    syncCategories: { ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES },
    listInForce: true,
  },
  {
    id: P_VIEWER,
    name: 'Ops Readonly',
    groupPath: 'Ops',
    providerKind: 'server',
    readOnly: true,
    syncCategories: { ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES, notes: false, sftpBookmarks: false },
    listInForce: true,
  },
];

const mkHost = (id: string, group?: string, protocol: Host['protocol'] = 'ssh'): Host => ({
  id,
  label: id,
  hostname: `${id}.example.com`,
  port: 22,
  username: 'root',
  group,
  tags: [],
  os: 'linux',
  protocol,
});

const mkSnippet = (id: string, label: string, pkg = '', extra: Partial<Snippet> = {}): Snippet => ({
  id,
  label,
  command: `echo ${id}`,
  package: pkg,
  tags: [],
  targets: [],
  ...extra,
});

const mkNote = (id: string, title: string, group?: string): VaultNote => ({
  id,
  title,
  content: `# ${title}`,
  group,
  createdAt: 1,
  updatedAt: 1,
});

const mkRule = (id: string, label: string, hostId?: string): PortForwardingRule => ({
  id,
  label,
  type: 'local',
  localPort: 8080,
  bindAddress: '127.0.0.1',
  remoteHost: '127.0.0.1',
  remotePort: 5432,
  hostId,
  status: 'inactive',
  createdAt: 1,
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

const click = (element: Element) => act(async () => {
  (element as HTMLElement).click();
});

function installRegistryInStorage() {
  window.localStorage.setItem(
    'clowder_projects_v1',
    JSON.stringify({
      v: 1,
      projects: [
        {
          id: P_INFRA,
          uid: P_INFRA,
          type: 'github_repo',
          kind: 'github_repo',
          name: 'Infra',
          createdAt: 1,
          owner: 'acme',
          repo: 'infra-vault',
          branch: 'main',
          githubLogin: 'alice',
          role: 'admin',
          keyVersion: 1,
          syncCategories: { ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES },
        },
        {
          id: P_VIEWER,
          uid: P_VIEWER,
          type: 'bucket',
          name: 'Freedom',
          fileName: `clowder-project-${P_VIEWER}.json`,
          createdAt: 2,
          syncCategories: { ...LEGACY_PROJECT_SYNC_CATEGORIES },
        },
      ],
    }),
  );
  window.localStorage.setItem(
    `clowder_project_local_v1:${P_INFRA}::team_sync_config_v1`,
    JSON.stringify({ groupPath: 'Infra', joinDisabled: false }),
  );
  window.localStorage.setItem(
    `clowder_project_local_v1:${P_VIEWER}::team_sync_config_v1`,
    JSON.stringify({ groupPath: 'Freedom', joinDisabled: false }),
  );
}

// ===========================================================================
// 1. ProjectSyncCategoriesPanel tests
// ===========================================================================

test('ProjectSyncCategoriesPanel renders all 8 categories, locked hosts badge, AI key safety note, and no-deletion reassurance', async () => {
  const changes: ProjectSyncCategories[] = [];
  const view = await mount(
    <ProjectSyncCategoriesPanel
      projectId={P_INFRA}
      providerKind="github_repo"
      categories={DEFAULT_NEW_PROJECT_SYNC_CATEGORIES}
      onChange={(next) => changes.push(next)}
    />,
  );

  const rows = [...view.container.querySelectorAll('[data-sync-category]')];
  assert.deepEqual(
    rows.map((row) => row.getAttribute('data-sync-category')),
    [...PROJECT_SYNC_CATEGORY_KEYS],
    'all 8 categories render in canonical order',
  );

  // Hosts row: locked badge, no toggle switch
  const hostsRow = view.container.querySelector('[data-sync-category="hosts"]')!;
  assert.equal(hostsRow.getAttribute('data-sync-category-enabled'), 'true');
  assert.ok(hostsRow.querySelector('[data-sync-category-locked="hosts"]'), 'hosts has locked badge');
  assert.equal(hostsRow.querySelector('[role="switch"]'), null, 'hosts cannot be toggled off');
  assert.match(hostsRow.textContent ?? '', /Always on/);

  // 7 optional switches
  const toggles = [...view.container.querySelectorAll('[data-sync-category-toggle]')];
  assert.deepEqual(
    toggles.map((el) => el.getAttribute('data-sync-category-toggle')),
    [...PROJECT_SYNC_OPTIONAL_CATEGORY_KEYS],
  );
  for (const toggle of toggles) {
    assert.equal(toggle.getAttribute('role'), 'switch');
    assert.equal(toggle.getAttribute('aria-checked'), 'true');
  }

  // AI key safety notice
  const aiSafety = view.container.querySelector('[data-sync-category-ai-safety="true"]');
  assert.ok(aiSafety, 'AI safety notice is visible');
  assert.match(aiSafety.textContent ?? '', /Command blocklist & quick prompts only; personal AI API keys are NEVER synced/i);

  // Plain-language no-deletion reassurance notice
  const noDelete = view.container.querySelector('[data-sync-categories-no-delete-notice="true"]');
  assert.ok(noDelete, 'no-deletion reassurance notice is visible');
  assert.match(noDelete.textContent ?? '', /stops syncing that category on this device and never deletes items for teammates/i);

  // Enabled counter
  assert.match(view.container.querySelector('[data-sync-categories-count]')?.textContent ?? '', /8 of 8 enabled/);
  assert.equal(changes.length, 0);
});

test('ProjectSyncCategoriesPanel toggles individual categories and quick presets accurately', async () => {
  let state: ProjectSyncCategories = { ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES };
  const Harness: React.FC = () => {
    const [categories, setCategories] = React.useState<ProjectSyncCategories>(state);
    return (
      <ProjectSyncCategoriesPanel
        projectId={P_INFRA}
        categories={categories}
        onChange={(next) => {
          state = next;
          setCategories(next);
        }}
      />
    );
  };

  const view = await mount(<Harness />);

  // Toggle notes OFF
  const notesSwitch = view.container.querySelector('[data-sync-category-toggle="notes"]')!;
  await click(notesSwitch);
  assert.equal(state.notes, false);
  assert.equal(state.hosts, true);
  assert.equal(state.aiRules, true);
  assert.equal(notesSwitch.getAttribute('aria-checked'), 'false');
  assert.match(view.container.querySelector('[data-sync-categories-count]')?.textContent ?? '', /7 of 8 enabled/);

  // Toggle aiRules OFF
  const aiSwitch = view.container.querySelector('[data-sync-category-toggle="aiRules"]')!;
  await click(aiSwitch);
  assert.equal(state.aiRules, false);

  // Click Minimal preset -> hosts + credentials only
  const minimalBtn = view.container.querySelector('[data-sync-categories-preset="minimal"]') as HTMLButtonElement;
  assert.equal(minimalBtn.disabled, false);
  await click(minimalBtn);
  assert.deepEqual(state, MINIMAL_PROJECT_SYNC_CATEGORIES);
  assert.equal(minimalBtn.disabled, true, 'minimal preset disables once active');
  assert.match(view.container.querySelector('[data-sync-categories-count]')?.textContent ?? '', /2 of 8 enabled/);

  // Click Enable all preset -> all 8 enabled
  const allBtn = view.container.querySelector('[data-sync-categories-preset="all"]') as HTMLButtonElement;
  assert.equal(allBtn.disabled, false);
  await click(allBtn);
  assert.deepEqual(state, DEFAULT_NEW_PROJECT_SYNC_CATEGORIES);
  assert.equal(allBtn.disabled, true, 'enable all preset disables once active');
});

test('ProjectSyncCategoriesPanel readOnly viewer still allows toggling local pull categories and shows clear viewer note', async () => {
  const received: ProjectSyncCategories[] = [];
  const view = await mount(
    <ProjectSyncCategoriesPanel
      projectId={P_VIEWER}
      categories={DEFAULT_NEW_PROJECT_SYNC_CATEGORIES}
      readOnly
      onChange={(next) => received.push(next)}
    />,
  );

  const note = view.container.querySelector('[data-sync-categories-readonly-note="true"]');
  assert.ok(note, 'read-only note renders for viewers');
  assert.match(note.textContent ?? '', /View-only access.*pull to this device/i);

  const toggle = view.container.querySelector('[data-sync-category-toggle="sftpBookmarks"]') as HTMLButtonElement;
  assert.equal(toggle.disabled, false, 'viewer toggles remain interactive for local pull filtering');
  await click(toggle);
  assert.equal(received.length, 1);
  assert.equal(received[0].sftpBookmarks, false);
});

test('ProjectSyncCategoriesPanel honors legacy Freedom fallback and k4 wrapping classes', async () => {
  const view = await mount(
    <ProjectSyncCategoriesPanel
      projectId="team"
      providerKind="bucket"
      categories={undefined}
      disabled
      onChange={() => {}}
    />,
  );

  assert.match(view.container.querySelector('[data-sync-categories-count]')?.textContent ?? '', /3 of 8 enabled/);
  assert.equal(view.container.querySelector('[data-sync-category="notes"]')?.getAttribute('data-sync-category-enabled'), 'false');
  assert.equal(view.container.querySelector('[data-sync-category="snippets"]')?.getAttribute('data-sync-category-enabled'), 'true');
  assert.equal((view.container.querySelector('[data-sync-category-toggle="notes"]') as HTMLButtonElement).disabled, true);

  // k4 wrapping / overflow rules
  const html = view.container.innerHTML;
  assert.match(html, /min-w-0/);
  assert.match(html, /\[overflow-wrap:anywhere\]/);
  assert.match(html, /whitespace-normal/);
  assert.match(html, /flex-wrap/);
});

// ===========================================================================
// 2. ProjectEntitySpaceSections, WhereToStore & Move Dialog tests
// ===========================================================================

test('Zero-project upstream parity: sections render plain upstream container and pickers/menus/strips return null', async () => {
  window.localStorage.clear();
  const items = [mkSnippet('s1', 'Ping')];
  const view = await mount(
    <div>
      <ProjectEntitySpaceSections
        kind="snippets"
        items={items}
        spaceOf={() => 'personal'}
        className="upstream-grid"
        renderItems={(list) => list.map((item) => <span key={item.id} data-item={item.id}>{item.label}</span>)}
      />
      <EntityWhereToStoreField kind="notes" projectId={null} onChange={() => {}} />
      <EntityMoveSpaceMenuItems
        kind="notes"
        mode="button"
        currentSpace="personal"
        onRequestMoveToProject={() => {}}
        onRequestMakePersonal={() => {}}
      />
      <ProjectScriptWhereToStoreCard packagePath="" onSelectPackage={() => {}} />
      <ProjectNotesSpaceHeaderStrip notes={[]} onCreatePersonal={() => {}} onCreateInProject={() => {}} />
    </div>,
  );

  assert.equal(view.container.querySelector('[data-entity-space-sections]'), null);
  assert.equal(view.container.querySelector('[data-entity-space-header]'), null);
  assert.equal(view.container.querySelector('[data-entity-where-to-store]'), null);
  assert.equal(view.container.querySelector('[data-entity-move-to-project]'), null);
  assert.equal(view.container.querySelector('[data-notes-space-strip]'), null);
  assert.ok(view.container.querySelector('.upstream-grid [data-item="s1"]'), 'plain upstream container preserved');
});

test('ProjectEntitySpaceSections groups items across Personal and Projects with "+" actions, readOnly badge, and sync-off badge for all 4 kinds', async () => {
  const hosts = [mkHost('h-personal', 'Home'), mkHost('h-infra', 'Infra/web'), mkHost('h-ops', 'Ops')];
  const hostById = new Map(hosts.map((h) => [h.id, h]));

  // Verify pure space resolution across all 4 entity kinds
  assert.equal(spaceOfSnippet(mkSnippet('s1', 'A', 'Infra/deploy'), SPACES), P_INFRA);
  assert.equal(spaceOfSnippet(mkSnippet('s2', 'B', ''), SPACES), 'personal');
  assert.equal(spaceOfNote(mkNote('n1', 'Runbook', 'Ops/db'), SPACES), P_VIEWER);
  assert.equal(spaceOfNote(mkNote('n2', 'Scratch'), SPACES), 'personal');
  assert.equal(spaceOfPortForwardingRule(mkRule('r1', 'PG', 'h-infra'), hostById, SPACES), P_INFRA);
  assert.equal(spaceOfPortForwardingRule(mkRule('r2', 'Local', 'h-personal'), hostById, SPACES), 'personal');
  const hostBookmark: SftpBookmark = { id: 'b1', path: '/var/log', label: 'Logs' };
  const globalBookmark: SftpBookmark = { id: 'b2', path: '/etc', label: 'Etc', global: true };
  assert.equal(spaceOfSftpBookmark(hostBookmark, hosts[1], SPACES), P_INFRA);
  assert.equal(spaceOfSftpBookmark(globalBookmark, hosts[1], SPACES), 'personal');

  const createdIn: string[] = [];
  const notes = [mkNote('n1', 'Personal note'), mkNote('n2', 'Infra runbook', 'Infra')];
  const view = await mount(
    <ProjectEntitySpaceSections
      kind="notes"
      items={notes}
      spaceOf={(n) => spaceOfNote(n, SPACES)}
      spacesOverride={SPACES}
      onCreatePersonal={() => createdIn.push('personal')}
      onCreateInProject={(pid, groupPath) => createdIn.push(`${pid}:${groupPath}`)}
      renderItems={(list) => list.map((n) => <div key={n.id} data-note={n.id}>{n.title}</div>)}
    />,
  );

  const headers = [...view.container.querySelectorAll('[data-entity-space-header]')];
  assert.deepEqual(
    headers.map((h) => h.getAttribute('data-entity-space-header')),
    ['personal', P_INFRA, P_VIEWER],
  );
  assert.match(headers[0].textContent ?? '', /Personal\s*·\s*1/);
  assert.match(headers[1].textContent ?? '', /Infra\s*·\s*1/);
  assert.match(headers[2].textContent ?? '', /Ops Readonly\s*·\s*0/);

  // Read-only project shows View only badge, Sync off locally badge (notes=false on P_VIEWER), and NO "+" button
  assert.ok(view.container.querySelector(`[data-entity-space-readonly="${P_VIEWER}"]`));
  assert.ok(view.container.querySelector(`[data-entity-space-sync-off="${P_VIEWER}"]`));
  assert.equal(view.container.querySelector(`[data-entity-space-create="${P_VIEWER}"]`), null);

  // Clicking "+" on Personal and Infra fires callbacks
  await click(view.container.querySelector('[data-entity-space-create="personal"]')!);
  await click(view.container.querySelector(`[data-entity-space-create="${P_INFRA}"]`)!);
  assert.deepEqual(createdIn, ['personal', `${P_INFRA}:Infra`]);
});

test('EntityWhereToStoreField renders per-kind hints, ВС-1 all-hosts scope notice, ВС-3 AI notice, and ВС-4 AI warning', async () => {
  const view = await mount(
    <EntityWhereToStoreField
      kind="snippets"
      projectId={P_INFRA}
      targetsAllHosts
      createdByAi
      spacesOverride={SPACES}
      onChange={() => {}}
    />,
  );

  assert.equal(view.container.querySelector('[data-entity-where-to-store]')?.getAttribute('data-entity-where-to-store'), P_INFRA);
  assert.match(view.container.textContent ?? '', /Every member of «Infra» will see this script/i);
  assert.match(view.container.querySelector('[data-script-ai-warning="true"]')?.textContent ?? '', /AI assistants can read project scripts/i);
  assert.match(view.container.querySelector('[data-script-all-hosts-scope-notice="true"]')?.textContent ?? '', /runs only on hosts in project «Infra»/i);
  assert.match(view.container.querySelector('[data-script-ai-created-notice="true"]')?.textContent ?? '', /Created in project «Infra» — visible to all project members/i);

  // SFTP bookmarks with sync category off locally (P_VIEWER has sftpBookmarks: false)
  const sftpView = await mount(
    <EntityWhereToStoreField
      kind="sftpBookmarks"
      projectId={P_VIEWER}
      spacesOverride={SPACES}
      onChange={() => {}}
    />,
  );
  assert.match(sftpView.container.textContent ?? '', /Every member of «Ops Readonly» will see this SFTP bookmark/i);
  assert.ok(sftpView.container.querySelector('[data-entity-sync-off-hint="true"]'));
});

test('EntityMoveSpaceMenuItems enforces ВС-5 two-step move and 12.x.11 read-only restriction', async () => {
  const actions: string[] = [];

  // Personal item -> shows "Move to project «Infra»…" only (skips readOnly P_VIEWER)
  const personalView = await mount(
    <EntityMoveSpaceMenuItems
      kind="snippets"
      mode="button"
      currentSpace="personal"
      spacesOverride={SPACES}
      onRequestMoveToProject={(p) => actions.push(`move:${p.id}`)}
      onRequestMakePersonal={(p) => actions.push(`personal:${p.id}`)}
    />,
  );
  const moveButtons = [...personalView.container.querySelectorAll('[data-entity-move-to-project]')];
  assert.deepEqual(moveButtons.map((b) => b.getAttribute('data-entity-move-to-project')), [P_INFRA]);
  assert.equal(personalView.container.querySelector('[data-entity-make-personal]'), null);
  await click(moveButtons[0]);
  assert.deepEqual(actions, [`move:${P_INFRA}`]);

  // Project item in writable P_INFRA -> shows ONLY "Make personal" (no direct Project A -> Project B per ВС-5)
  const projectView = await mount(
    <EntityMoveSpaceMenuItems
      kind="snippets"
      mode="button"
      currentSpace={P_INFRA}
      spacesOverride={SPACES}
      onRequestMoveToProject={(p) => actions.push(`move:${p.id}`)}
      onRequestMakePersonal={(p) => actions.push(`personal:${p.id}`)}
    />,
  );
  assert.equal(projectView.container.querySelector('[data-entity-move-to-project]'), null, 'ВС-5 forbids direct project-to-project move');
  const makePersonalBtn = projectView.container.querySelector(`[data-entity-make-personal="${P_INFRA}"]`)!;
  assert.ok(makePersonalBtn);
  await click(makePersonalBtn);
  assert.deepEqual(actions, [`move:${P_INFRA}`, `personal:${P_INFRA}`]);

  // Project item in read-only P_VIEWER -> no destructive move-out action (12.x.11)
  const readOnlyView = await mount(
    <EntityMoveSpaceMenuItems
      kind="snippets"
      mode="button"
      currentSpace={P_VIEWER}
      spacesOverride={SPACES}
      onRequestMoveToProject={() => {}}
      onRequestMakePersonal={() => {}}
    />,
  );
  assert.equal(readOnlyView.container.textContent, '');
});

test('EntityMoveSpaceDialog shows secret warning, ВС-4 AI warning, ВС-1 all-hosts scope, ВС-2 personal host notice, and ВС-5 two-step hint', async () => {
  let confirmed = 0;
  let cancelled = 0;

  const toProjectView = await mount(
    <EntityMoveSpaceDialog
      open
      kind="snippets"
      direction="toProject"
      itemLabel="Deploy prod"
      targetProject={SPACES[0]}
      targetsAllHosts
      usedOnPersonalHostsCount={2}
      onConfirm={() => { confirmed += 1; }}
      onCancel={() => { cancelled += 1; }}
    />,
  );

  const dialog = window.document.body.querySelector('[data-entity-move-dialog="toProject"]')!;
  assert.ok(dialog);
  assert.match(dialog.querySelector('[data-move-secret-warning="true"]')?.textContent ?? '', /Remove any personal passwords, API keys, or tokens/i);
  assert.match(dialog.querySelector('[data-move-ai-warning="true"]')?.textContent ?? '', /AI assistants can read project scripts/i);
  assert.match(dialog.querySelector('[data-move-all-hosts-notice="true"]')?.textContent ?? '', /runs only on hosts in project «Infra»/i);
  assert.match(dialog.querySelector('[data-move-personal-host-notice="true"]')?.textContent ?? '', /Assigned to 2 personal host\(s\)/i);

  await click(dialog.querySelector('[data-answer="confirm"]')!);
  assert.equal(confirmed, 1);
  await toProjectView.unmount();

  const toPersonalView = await mount(
    <EntityMoveSpaceDialog
      open
      kind="snippets"
      direction="toPersonal"
      itemLabel="Deploy prod"
      sourceProject={SPACES[0]}
      showTwoStepProjectHint
      onConfirm={() => { confirmed += 1; }}
      onCancel={() => { cancelled += 1; }}
    />,
  );
  const personalDialog = window.document.body.querySelector('[data-entity-move-dialog="toPersonal"]')!;
  assert.ok(personalDialog);
  assert.match(personalDialog.querySelector('[data-move-two-step-hint="true"]')?.textContent ?? '', /make it personal first, then choose/i);
  await click(personalDialog.querySelector('[data-answer="cancel"]')!);
  assert.equal(cancelled, 1);
  await toPersonalView.unmount();
});

// ===========================================================================
// 3. Stage 4 Shared Project Scripts policies & UI (ВС-1..ВС-5)
// ===========================================================================

test('Stage 4 ВС-1: targetsAllHosts on a project script runs ONLY on that project hosts, never personal or other project hosts', () => {
  const hosts = [
    mkHost('h-personal', 'Home'),
    mkHost('h-infra-1', 'Infra'),
    mkHost('h-infra-2', 'Infra/db'),
    mkHost('h-infra-serial', 'Infra', 'serial'),
    mkHost('h-ops', 'Ops'),
  ];

  const infraAllHosts = mkSnippet('s-infra', 'Health check', 'Infra/ops', { targetsAllHosts: true });
  const infraTargets = getScopedRunnableHostsForProjectScript(infraAllHosts, hosts, SPACES);
  assert.deepEqual(infraTargets.map((h) => h.id), ['h-infra-1', 'h-infra-2']);

  const personalAllHosts = mkSnippet('s-personal', 'Uptime', '', { targetsAllHosts: true });
  const personalTargets = getScopedRunnableHostsForProjectScript(personalAllHosts, hosts, SPACES);
  assert.deepEqual(personalTargets.map((h) => h.id), ['h-personal', 'h-infra-1', 'h-infra-2', 'h-ops']);

  assert.equal(countPersonalHostTargets(mkSnippet('s3', 'Mix', '', { targets: ['h-personal', 'h-infra-1'] }), hosts, SPACES), 1);
  assert.equal(resolveEntityMoveTargetPath('ops/db', SPACES[0], null), 'Infra/ops/db');
  assert.equal(resolveEntityMoveTargetPath('Infra/ops/db', null, SPACES[0]), 'ops/db');
  assert.equal(buildMovedSnippetForSpace(infraAllHosts, null, SPACES[0]).package, 'ops');
});

test('Stage 4 ВС-2 & ВС-3: orderScriptsForHost puts project scripts first for project host and warns on personal host', async () => {
  const snippets = [
    mkSnippet('s-pers', 'Personal backup', ''),
    mkSnippet('s-infra', 'Infra restart', 'Infra'),
    mkSnippet('s-ops', 'Ops audit', 'Ops'),
  ];

  // Project host -> project's scripts first
  const forInfraHost = orderScriptsForHost(snippets, mkHost('h1', 'Infra/web'), SPACES, 'Personal');
  assert.deepEqual(forInfraHost.primary.map((s) => s.id), ['s-infra']);
  assert.deepEqual(forInfraHost.all.map((s) => s.id), ['s-infra', 's-pers', 's-ops']);
  assert.equal(forInfraHost.showPersonalHostProjectScriptWarning, false);

  // Personal host -> personal scripts first, then divider + project scripts with ВС-2 warning
  const forPersonalHost = orderScriptsForHost(snippets, mkHost('h2', 'Home'), SPACES, 'Personal');
  assert.deepEqual(forPersonalHost.primary.map((s) => s.id), ['s-pers']);
  assert.deepEqual(forPersonalHost.all.map((s) => s.id), ['s-pers', 's-infra', 's-ops']);
  assert.equal(forPersonalHost.showPersonalHostProjectScriptWarning, true);

  const pickerView = await mount(
    <ProjectHostScriptPickerList
      host={mkHost('h2', 'Home')}
      snippets={snippets}
      spacesOverride={SPACES}
      renderSnippet={(s) => <div key={s.id} data-script={s.id}>{s.label}</div>}
    />,
  );
  assert.ok(pickerView.container.querySelector('[data-host-script-bc2-warning="true"]'));
  const orderedIds = [...pickerView.container.querySelectorAll('[data-script]')].map((el) => el.getAttribute('data-script'));
  assert.deepEqual(orderedIds, ['s-pers', 's-infra', 's-ops']);

  // ВС-3 AI created notice helper
  const aiNotice = formatAiProjectScriptCreatedNotice((key) => key, 'Infra');
  assert.match(aiNotice, /Created in project «Infra» — visible to all project members/);
});

test('ProjectScriptsSpaceView & readProjectEntitySpaces work seamlessly with GitHub repo + bucket registry entries', async () => {
  installRegistryInStorage();
  const spaces = readProjectEntitySpaces();
  assert.ok(spaces.some((s) => s.id === P_INFRA && s.providerKind === 'github_repo' && s.groupPath === 'Infra'));
  assert.ok(spaces.some((s) => s.id === P_VIEWER && s.providerKind === 'bucket' && s.groupPath === 'Freedom'));

  const created: string[] = [];
  const view = await mount(
    <ProjectScriptsSpaceView
      snippets={[mkSnippet('p1', 'Local'), mkSnippet('i1', 'Deploy', 'Infra')]}
      onCreateInProject={(pid, groupPath) => created.push(`${pid}:${groupPath}`)}
      renderSnippet={(s) => <div key={s.id} data-snippet-card={s.id}>{s.label}</div>}
    />,
  );
  assert.ok(view.container.querySelector('[data-entity-space-header="personal"]'));
  assert.ok(view.container.querySelector(`[data-entity-space-header="${P_INFRA}"]`));
  await click(view.container.querySelector(`[data-entity-space-create="${P_INFRA}"]`)!);
  assert.deepEqual(created, [`${P_INFRA}:Infra`]);
});

// ===========================================================================
// 4. Upstream view integration + zero-project parity (Snippets & Notes)
// ===========================================================================

test('SnippetsManager and NotesManager preserve zero-project parity and surface space sections when projects exist', () => {
  const noop = () => {};

  // Zero-project mode: zero Clowder entity space headers or strips
  window.localStorage.clear();
  const snippetsZeroMarkup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <SnippetsManager
        snippets={[mkSnippet('s1', 'Uptime', '')]}
        packages={['ops']}
        hosts={[]}
        hotkeyScheme="mac"
        keyBindings={[]}
        onSave={noop}
        onBulkSave={noop}
        onDelete={noop}
        onPackagesChange={noop}
      />
    </I18nProvider>,
  );
  assert.doesNotMatch(snippetsZeroMarkup, /data-entity-space-header/);

  const notesZeroMarkup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <TooltipProvider>
        <NotesManager
          notes={[mkNote('n1', 'Local note', 'Ops')]}
          noteGroups={['Ops']}
          hosts={[]}
          onUpdateNotes={noop}
          onUpdateNoteGroups={noop}
        />
      </TooltipProvider>
    </I18nProvider>,
  );
  assert.doesNotMatch(notesZeroMarkup, /data-notes-space-strip/);

  // Active projects mode: sections render in both SnippetsManager and NotesManager
  installRegistryInStorage();
  const snippetsProjectsMarkup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <SnippetsManager
        snippets={[mkSnippet('s1', 'Uptime', ''), mkSnippet('s2', 'Deploy', 'Infra')]}
        packages={['Infra', 'ops']}
        hosts={[]}
        hotkeyScheme="mac"
        keyBindings={[]}
        onSave={noop}
        onBulkSave={noop}
        onDelete={noop}
        onPackagesChange={noop}
      />
    </I18nProvider>,
  );
  assert.match(snippetsProjectsMarkup, /data-entity-space-header="personal"/);
  assert.match(snippetsProjectsMarkup, new RegExp(`data-entity-space-header="${P_INFRA}"`));

  const notesProjectsMarkup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <TooltipProvider>
        <NotesManager
          notes={[mkNote('n1', 'Local note'), mkNote('n2', 'Infra doc', 'Infra')]}
          noteGroups={['Infra']}
          hosts={[]}
          onUpdateNotes={noop}
          onUpdateNoteGroups={noop}
        />
      </TooltipProvider>
    </I18nProvider>,
  );
  assert.match(notesProjectsMarkup, /data-notes-space-strip/);
  assert.match(notesProjectsMarkup, new RegExp(`data-entity-space-header="${P_INFRA}"`));
});

test('useProjectScriptMoveController & useProjectNoteSpaceController complete end-to-end confirm flows', async () => {
  const savedSnippets: Snippet[] = [];
  const savedPackages: string[][] = [];
  const movedNotes: Array<{ id: string; group: string | null }> = [];
  const ensuredGroups: string[] = [];

  const ScriptMoveHarness: React.FC = () => {
    const ctrl = useProjectScriptMoveController({
      hosts: [mkHost('h-pers', 'Home'), mkHost('h-infra', 'Infra')],
      packages: [],
      onPackagesChange: (next) => savedPackages.push(next),
      onSave: (s) => savedSnippets.push(s),
      spacesOverride: SPACES,
    });
    const snippet = mkSnippet('s-move', 'Rotate keys', 'ops', {
      targetsAllHosts: true,
      targets: ['h-pers'],
    });
    return (
      <div>
        <button
          type="button"
          data-trigger-move=""
          onClick={() => ctrl.requestMoveToProject(snippet, SPACES[0])}
        >
          Move
        </button>
        {ctrl.dialog}
      </div>
    );
  };

  const scriptView = await mount(<ScriptMoveHarness />);
  await click(scriptView.container.querySelector('[data-trigger-move]')!);
  const scriptDialog = window.document.body.querySelector('[data-entity-move-dialog="toProject"]')!;
  assert.ok(scriptDialog);
  assert.ok(scriptDialog.querySelector('[data-move-secret-warning="true"]'));
  assert.ok(scriptDialog.querySelector('[data-move-ai-warning="true"]'));
  assert.ok(scriptDialog.querySelector('[data-move-all-hosts-notice="true"]'));
  await click(scriptDialog.querySelector('[data-answer="confirm"]')!);
  assert.equal(savedSnippets.length, 1);
  assert.equal(savedSnippets[0].package, 'Infra/ops');
  assert.deepEqual(savedPackages, [['Infra/ops']]);
  await scriptView.unmount();

  const NoteMoveHarness: React.FC = () => {
    const ctrl = useProjectNoteSpaceController({
      onMoveNoteToGroup: (id, group) => movedNotes.push({ id, group }),
      onEnsureNoteGroup: (g) => ensuredGroups.push(g),
      spacesOverride: SPACES,
    });
    const note = mkNote('n-move', 'Prod runbook', 'Infra/db');
    return (
      <div>
        <button
          type="button"
          data-trigger-personal=""
          onClick={() => ctrl.requestMakePersonal(note, SPACES[0])}
        >
          Make personal
        </button>
        {ctrl.dialog}
      </div>
    );
  };

  const noteView = await mount(<NoteMoveHarness />);
  await click(noteView.container.querySelector('[data-trigger-personal]')!);
  const noteDialog = window.document.body.querySelector('[data-entity-move-dialog="toPersonal"]')!;
  assert.ok(noteDialog);
  await click(noteDialog.querySelector('[data-answer="confirm"]')!);
  assert.deepEqual(movedNotes, [{ id: 'n-move', group: 'db' }]);
  assert.deepEqual(ensuredGroups, ['db']);
  await noteView.unmount();
});

test('ProjectScriptWhereToStoreCard & SnippetsRightPanel hook preserve zero-project parity and surface ВС-1/ВС-3/ВС-4 notices', async () => {
  const rightPanelSource = readFileSync(new URL('./SnippetsRightPanel.tsx', import.meta.url), 'utf8');
  assert.match(rightPanelSource, /ProjectScriptWhereToStoreCard/);
  assert.match(rightPanelSource, /targetsAllHosts=\{Boolean\(editingSnippet\.targetsAllHosts\)\}/);

  const pfSource = readFileSync(new URL('./PortForwardingNew.tsx', import.meta.url), 'utf8');
  assert.match(pfSource, /ProjectEntitySpaceSections/);
  assert.match(pfSource, /spaceOfPortForwardingRule/);

  window.localStorage.clear();
  const zeroView = await mount(
    <ProjectScriptWhereToStoreCard
      packagePath="Infra"
      targetsAllHosts
      onSelectPackage={() => {}}
    />,
  );
  assert.equal(zeroView.container.querySelector('[data-entity-where-to-store]'), null);
  await zeroView.unmount();

  installRegistryInStorage();
  const activeView = await mount(
    <ProjectScriptWhereToStoreCard
      packagePath="Infra/deploy"
      targetsAllHosts
      createdByAi
      onSelectPackage={() => {}}
    />,
  );
  assert.equal(
    activeView.container.querySelector('[data-entity-where-to-store]')?.getAttribute('data-entity-where-to-store'),
    P_INFRA,
  );
  assert.ok(activeView.container.querySelector('[data-script-ai-warning="true"]'));
  assert.ok(activeView.container.querySelector('[data-script-all-hosts-scope-notice="true"]'));
  assert.ok(activeView.container.querySelector('[data-script-ai-created-notice="true"]'));
  await activeView.unmount();
});

test('ProjectEntitySpaceSections groups Port Forwarding rules and SFTP Bookmarks cleanly', async () => {
  const hosts = [mkHost('h-pers', 'Home'), mkHost('h-infra', 'Infra')];
  const hostById = new Map(hosts.map((h) => [h.id, h]));

  const rules = [mkRule('r-pers', 'Local 8080', 'h-pers'), mkRule('r-infra', 'Prod DB', 'h-infra')];
  const pfView = await mount(
    <ProjectEntitySpaceSections
      kind="portForwarding"
      items={rules}
      spaceOf={(r) => spaceOfPortForwardingRule(r, hostById, SPACES)}
      spacesOverride={SPACES}
      renderItems={(list) => list.map((r) => <div key={r.id} data-pf-rule={r.id}>{r.label}</div>)}
    />,
  );
  assert.match(pfView.container.querySelector('[data-entity-space-header="personal"]')?.textContent ?? '', /Personal\s*·\s*1/);
  assert.match(pfView.container.querySelector(`[data-entity-space-header="${P_INFRA}"]`)?.textContent ?? '', /Infra\s*·\s*1/);

  const bookmarks: Array<{ bookmark: SftpBookmark; host?: Host }> = [
    { bookmark: { id: 'b-global', path: '/tmp', label: 'Temp', global: true }, host: hosts[1] },
    { bookmark: { id: 'b-infra', path: '/srv/app', label: 'App' }, host: hosts[1] },
  ];
  const sftpView = await mount(
    <ProjectEntitySpaceSections
      kind="sftpBookmarks"
      items={bookmarks}
      spaceOf={(entry) => spaceOfSftpBookmark(entry.bookmark, entry.host, SPACES)}
      spacesOverride={SPACES}
      renderItems={(list) => list.map((entry) => <div key={entry.bookmark.id} data-bm={entry.bookmark.id}>{entry.bookmark.label}</div>)}
    />,
  );
  assert.match(sftpView.container.querySelector('[data-entity-space-header="personal"]')?.textContent ?? '', /Personal\s*·\s*1/);
  assert.match(sftpView.container.querySelector(`[data-entity-space-header="${P_INFRA}"]`)?.textContent ?? '', /Infra\s*·\s*1/);
});

/**
 * Moves into and out of a project through the real editors (fork: Clowder
 * projects, docs/clowder/projects-design.md 3.1, 3.6, 3.7, 3.15): the group
 * editor's «Parent Group» and name (P4a), a group drag, the serial host editor. Freedom
 * after migration_v1 lists one key and one identity; the vault also has
 * personal ones.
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
for (const name of ['DocumentFragment', 'HTMLDivElement', 'HTMLSpanElement', 'HTMLSelectElement', 'Text', 'Range', 'Selection', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'HTMLTextAreaElement', 'Element', 'SVGElement', 'Node',
  'NodeFilter', 'MutationObserver', 'CustomEvent', 'DOMRect', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'PointerEvent']) {
  installGlobal(name, (window as unknown as Record<string, unknown>)[name] ?? (window as unknown as Record<string, unknown>).Event);
}
installGlobal('getComputedStyle', window.getComputedStyle.bind(window));
installGlobal('requestAnimationFrame', window.requestAnimationFrame.bind(window));
installGlobal('cancelAnimationFrame', window.cancelAnimationFrame.bind(window));
installGlobal('ResizeObserver', ResizeObserverStub);
installGlobal('IS_REACT_ACT_ENVIRONMENT', true);
(window.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
(window.HTMLElement.prototype as unknown as { hasPointerCapture: () => boolean }).hasPointerCapture = () => false;
(window.HTMLElement.prototype as unknown as { releasePointerCapture: () => void }).releasePointerCapture = () => {};
if (!(window as unknown as { matchMedia?: unknown }).matchMedia) {
  (window as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
}
// The virtualized group list measures its viewport: give every element a size (jsdom has no layout).
for (const [prop, value] of [['offsetWidth', 1200], ['offsetHeight', 800], ['clientWidth', 1200], ['clientHeight', 800]] as const) {
  Object.defineProperty(window.HTMLElement.prototype, prop, { configurable: true, get: () => value });
}
(window.HTMLElement.prototype as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({
  x: 0, y: 0, top: 0, left: 0, right: 1200, bottom: 800, width: 1200, height: 800, toJSON: () => ({}),
});

const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('../application/i18n/I18nProvider.tsx');
const { TooltipProvider } = await import('./ui/tooltip.tsx');
const { ProjectSpaceDialogHost } = await import('./projects/ProjectSpaceDialogs.tsx');
const { getPendingProjectSpaceDialog } = await import('./projects/projectSpaceDialogStore.ts');
const vaultStore = await import('../application/state/vaultSnapshotStore.ts');
const { vaultHostTreeActionsStore } = await import('../application/state/vaultHostTreeActionsStore.ts');
const { CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, clowderProjectLocalStorageKey } = await import('../domain/clowderProjects.ts');
const { STORAGE_KEY_TEAM_SYNC_CONFIG } = await import('../infrastructure/config/storageKeys.ts');
const spaces = await import('../domain/projectSpaces.ts');
const { VaultView } = await import('./VaultView.tsx');
const { default: SerialHostDetailsPanel } = await import('./SerialHostDetailsPanel.tsx');
const { useProjectSpaceGuard: useGuard } = await import('./projects/useProjectSpaceGuard.tsx');
const { findForeignScriptTargets } = await import('../application/state/projects/projectSpaceGuard.ts');
const { readProjectSpaces } = await import('../application/state/projects/projectSpaceState.ts');
const { TeamSyncStatusCard } = await import('./cloud-sync/TeamSyncSections.tsx');
const { describeTeamSyncError } = await import('../application/state/teamSyncView.ts');
const { TeamSyncSkippedError } = await import('../application/state/teamSyncRound.ts');
const { enTeamSyncMessages } = await import('../application/i18n/locales/en/teamSync.ts');
const guardModule = await import('../application/state/projects/projectSpaceGuard.ts');
const { createWindowGuardEnvironment } = await import('./projects/useProjectSpaceGuard.tsx');

import type { GroupConfig, Host, Identity, Snippet, SSHKey } from '../domain/models.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const key = (id: string, extra: Partial<SSHKey> = {}): SSHKey => ({
  id, label: id, type: 'ED25519', privateKey: `PRIVATE-${id}`, source: 'imported', category: 'key', created: 1, ...extra,
});
const identity = (id: string, extra: Partial<Identity> = {}): Identity => ({
  id, label: id, username: `${id}-user`, authMethod: 'password', created: 1, ...extra,
} as Identity);
const host = (id: string, group: string, extra: Partial<Host> = {}): Host => ({
  id, label: id, hostname: `${id}.example`, username: 'root', tags: [], os: 'linux', group, port: 22, protocol: 'ssh', ...extra,
});

interface Vault { hosts: Host[]; keys: SSHKey[]; identities: Identity[]; snippets?: Snippet[] }
let vault: Vault;

function publish() {
  vaultStore.publishVaultSnapshot({
    ...vaultStore.EMPTY_VAULT_SNAPSHOT,
    isVaultInitialized: true,
    hosts: vault.hosts,
    keys: vault.keys,
    identities: vault.identities,
    snippets: vault.snippets ?? [],
    customGroups: ['Freedom', 'Lab', 'Private'],
  });
}

function setUp(extra: Partial<Vault> = {}, freedomPath = 'Freedom') {
  window.localStorage.clear();
  window.localStorage.setItem(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, JSON.stringify({
    v: 1,
    projects: [{ id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 }],
  }));
  window.localStorage.setItem(STORAGE_KEY_TEAM_SYNC_CONFIG, JSON.stringify({ groupPath: freedomPath, joinDisabled: false }));
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'migration_v1'), JSON.stringify({ v: 1, at: 1, copies: 0, skipped: 0 }));
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'space_members_v1'), JSON.stringify({
    v: 1, keys: ['k-project'], identities: ['i-project'], proxyProfiles: [],
  }));
  vault = {
    hosts: [host('h-project', 'Freedom')],
    keys: [key('k-project', { label: 'project key' }), key('k-personal', { label: 'my key' })],
    identities: [identity('i-project', { label: 'project login' }), identity('i-personal', { label: 'my login' })],
    ...extra,
  };
  publish();
  vaultStore.registerVaultSnapshotActions({
    updateKeys: (next: SSHKey[]) => { vault.keys = next; publish(); },
    updateIdentities: (next: Identity[]) => { vault.identities = next; publish(); },
    updateProxyProfiles: () => {},
    updateSnippets: () => {},
    updateSnippetPackages: () => {},
    updateHosts: (next: Host[]) => { vault.hosts = next; publish(); },
  } as never);
}

const listed = (kind: 'keys' | 'identities') =>
  (JSON.parse(window.localStorage.getItem(clowderProjectLocalStorageKey('team', 'space_members_v1')) ?? '{}')[kind] ?? []) as string[];

const mountedViews = new Set<{ unmount: () => Promise<void> }>();
test.afterEach(async () => {
  for (const view of [...mountedViews]) await view.unmount();
});

async function mount(element: React.ReactElement) {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider locale="en">
        <TooltipProvider>
          {element}
          <ProjectSpaceDialogHost />
        </TooltipProvider>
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

const flush = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const dialogText = () => window.document.querySelector('[data-project-space-dialog]')?.textContent ?? '';

async function answerDialog(answer: string) {
  const button = window.document.querySelector<HTMLElement>(`[data-project-space-dialog] [data-answer="${answer}"]`);
  assert.ok(button, `the dialog has the answer ${answer}`);
  await act(async () => {
    button.click();
  });
  await flush();
  await flush();
}

const keyCopy = () => spaces.projectCopyId('team', 'k-personal', spaces.projectItemHash('keys', key('k-personal', { label: 'my key' })));

// ---------------------------------------------------------------------------
// The real VaultView with a group-mutation store
// ---------------------------------------------------------------------------

interface MutationState { groups: string[]; configs: GroupConfig[]; hosts: Host[]; managedSources: never[]; snippets: never[] }

async function mountVault(state: MutationState) {
  const commits: MutationState[] = [];
  const hostUpdates: Host[][] = [];
  const noop = () => {};
  const Harness = () => {
    const [current, setCurrent] = React.useState(state);
    return React.createElement(VaultView as never, {
      hosts: current.hosts, keys: vault.keys, identities: vault.identities, proxyProfiles: [], snippets: [], snippetPackages: [],
      customGroups: current.groups, knownHosts: [], managedSources: [], sessionCount: 0, hotkeyScheme: 'mac', keyBindings: [],
      terminalThemeId: 'default', terminalFontSize: 14,
      onOpenSettings: noop, onOpenQuickSwitcher: noop, onCreateLocalTerminal: noop, onDeleteHost: noop, onConnect: noop,
      onUpdateHosts: (next: Host[]) => { hostUpdates.push(next); setCurrent((prev) => ({ ...prev, hosts: next })); return { status: 'persisted' }; },
      onUpdateKeys: noop, onImportOrReuseKey: () => vault.keys[0], onUpdateIdentities: (next: Identity[]) => { vault.identities = next; publish(); }, onUpdateProxyProfiles: noop,
      onUpdateSnippets: noop, onUpdateSnippetPackages: noop, onUpdateCustomGroups: noop, onUpdateKnownHosts: noop,
      onUpdateManagedSources: noop,
      onReadPersistedHosts: async () => current.hosts, onReadPersistedManagedSources: () => [],
      onCommitPluginImporterData: async () => 0,
      onCommitVaultImportTransaction: async () => ({ status: 'persisted', groups: [], sources: [], groupConfigs: [] }),
      onCommitVaultGroupMutation: async (mutate: (s: MutationState) => { ok: boolean; state?: MutationState }) => {
        const result = mutate(current);
        if (result.ok && result.state) {
          commits.push(result.state);
          vault.hosts = result.state.hosts;
          publish();
          setCurrent(result.state);
        }
        return result;
      },
      onConvertKnownHost: noop, onOpenLogView: noop,
      groupConfigs: current.configs,
      onUpdateGroupConfigs: (configs: GroupConfig[]) => setCurrent((prev) => ({ ...prev, configs })),
      showRecentHosts: false, showOnlyUngroupedHostsInRoot: false,
    });
  };
  const view = await mount(React.createElement(Harness));
  await flush();
  return { view, commits, hostUpdates };
}

/** Wait for a lazy-loaded DOM element (e.g. GroupDetailsPanel) to mount. */
async function waitForSelector<T extends Element>(selector: string, timeoutMs = 3000): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = window.document.querySelector<T>(selector);
    if (found) return found;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }
  return window.document.querySelector<T>(selector);
}

/** The group editor of `groupPath`: «Parent Group» = `parent`, then the check button. */
async function reparentInGroupSettings(groupPath: string, parent: string) {
  const edit = window.document.querySelector<HTMLElement>(`[data-vault-group-edit-button="${groupPath}"]`);
  assert.ok(edit, `the edit button of the group «${groupPath}»`);
  await act(async () => { edit.click(); });
  const input = await waitForSelector<HTMLInputElement>('input[placeholder="Parent Group"]');
  assert.ok(input, 'the parent group picker of the group settings');
  await act(async () => {
    input.focus();
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(input, parent);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await flush();
  const option = [...window.document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"], [role="listbox"] button')]
    .find((item) => (item.textContent ?? '').trim() === parent);
  assert.ok(option, `the option ${parent}`);
  await act(async () => { option.click(); });
  await flush();
  await clickGroupSave();
}

/** The check button of the open group editor. */
async function clickGroupSave() {
  const panel = window.document.querySelector('[data-section="group-details-panel"]');
  const saveButton = [...(panel ?? window.document).querySelectorAll<HTMLButtonElement>('button')].find((button) => button.querySelector('svg.lucide-check'));
  assert.ok(saveButton, 'the save button');
  await act(async () => { saveButton.click(); });
  await flush();
  await flush();
}

/** A drop of group `groupPath` into `parent` in the sidebar tree. */
async function dragGroup(groupPath: string, parent: string | null) {
  const actions = vaultHostTreeActionsStore.getActions();
  assert.ok(actions, 'VaultView registered its tree actions');
  let done: Promise<unknown> | undefined;
  await act(async () => { done = Promise.resolve(actions.moveGroup(groupPath, parent)); });
  await flush();
  await flush();
  return () => done;
}

const labConfig = (extra: Partial<GroupConfig> = {}): GroupConfig => ({
  path: 'Lab', protocol: 'ssh', username: 'admin', password: 'GROUP-SECRET', environmentVariables: [{ name: 'TOKEN', value: 'ENV-SECRET' }], ...extra,
} as GroupConfig);

const labState = (options: { host?: Partial<Host> | null; config?: GroupConfig | null; groups?: string[] } = {}): MutationState => {
  const hosts = [host('h-project', 'Freedom')];
  if (options.host !== null) hosts.push(host('h-lab', 'Lab', { password: 'HOST-SECRET', notes: 'HOST-NOTES', ...(options.host ?? {}) }));
  setUp({ hosts });
  return {
    groups: options.groups ?? ['Freedom', 'Lab'],
    configs: options.config === null ? [] : [options.config ?? labConfig()],
    hosts: vault.hosts,
    managedSources: [],
    snippets: [],
  };
};

// ---------------------------------------------------------------------------
// leak-1: «Parent Group» in the group editor
// ---------------------------------------------------------------------------

test('group editor: re-parenting a personal group under Freedom shows the 3.15 window before anything moves; confirm moves hosts and settings', async () => {
  const { commits } = await mountVault(labState());
  await reparentInGroupSettings('Lab', 'Freedom');
  assert.equal(commits.length, 0, 'nothing is moved into Freedom before the window is answered');
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move');
  assert.match(dialogText(), /The host becomes visible to the members of «Freedom».*«h-lab»/);
  assert.match(dialogText(), /The group settings become visible to the members of «Freedom».*«Lab»/);
  await answerDialog('confirm');
  const after = commits.at(-1);
  assert.equal(after?.hosts.find((item) => item.id === 'h-lab')?.group, 'Freedom/Lab');
  assert.equal(after?.configs.find((config) => config.path === 'Freedom/Lab')?.password, 'GROUP-SECRET');
});

test('group editor: «Cancel» in the 3.15 window moves nothing', async () => {
  const { commits } = await mountVault(labState());
  await reparentInGroupSettings('Lab', 'Freedom');
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move');
  await answerDialog('cancel');
  assert.equal(commits.length, 0, 'the group, its hosts and settings stay personal');
  assert.equal(vault.hosts.find((item) => item.id === 'h-lab')?.group, 'Lab');
});

test('group editor: personal items of the moved host and of the edited settings are in one window; confirm copies them, cancel lists nothing', async () => {
  const state = labState({ host: { identityFileId: 'k-personal', authMethod: 'key' }, config: labConfig({ identityId: 'i-personal' }) });
  const { commits } = await mountVault(state);
  await reparentInGroupSettings('Lab', 'Freedom');
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move', 'one window: the move, with the items of the settings');
  assert.match(dialogText(), /Add to project and move/);
  assert.match(dialogText(), /«my key»/);
  assert.match(dialogText(), /«my login»/);
  await answerDialog('cancel');
  assert.equal(commits.length, 0);
  assert.deepEqual(listed('keys'), ['k-project'], 'cancelled: no copy is listed in the project');
  assert.deepEqual(listed('identities'), ['i-project']);
  // The editor stays open with the new parent: saving again asks again.
  await clickGroupSave();
  await answerDialog('confirm');
  const after = commits.at(-1);
  const moved = after?.hosts.find((item) => item.id === 'h-lab');
  assert.equal(moved?.group, 'Freedom/Lab');
  assert.equal(moved?.identityFileId, keyCopy(), 'the moved host uses the project copy of the key');
  const config = after?.configs.find((item) => item.path === 'Freedom/Lab');
  assert.ok(config?.identityId && config.identityId !== 'i-personal' && listed('identities').includes(config.identityId),
    `the moved settings use the project copy of the identity (${config?.identityId})`);
  assert.ok(listed('keys').includes(keyCopy()));
});

test('group editor: re-parenting within the personal space asks nothing', async () => {
  const { commits } = await mountVault(labState({ groups: ['Freedom', 'Lab', 'Private'] }));
  await reparentInGroupSettings('Lab', 'Private');
  assert.equal(getPendingProjectSpaceDialog(), null);
  assert.equal(commits.at(-1)?.hosts.find((item) => item.id === 'h-lab')?.group, 'Private/Lab');
});

// ---------------------------------------------------------------------------
// P4a: the project's group (or a group that holds it) renamed in the group editor
// ---------------------------------------------------------------------------

/** The group editor of `groupPath`: the name field = `name`, then the check button. */
async function renameInGroupSettings(groupPath: string, name: string) {
  const edit = window.document.querySelector<HTMLElement>(`[data-vault-group-edit-button="${groupPath}"]`);
  assert.ok(edit, `the edit button of the group «${groupPath}»`);
  await act(async () => { edit.click(); });
  const panel = (await waitForSelector('[data-section="group-details-panel"]')) ?? window.document;
  const input = [...panel.querySelectorAll<HTMLInputElement>('input')].find((item) => item.value === groupPath.split('/').pop());
  assert.ok(input, 'the name field of the group settings');
  await act(async () => {
    input.focus();
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(input, name);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await flush();
  await clickGroupSave();
}

/** Freedom at `freedomPath`: its host on the project key, its settings on the project identity. */
async function mountFreedomGroup(freedomPath: string, groups: string[], config: Partial<GroupConfig> = { identityId: 'i-project' }) {
  setUp({ hosts: [host('h-project', freedomPath, { identityFileId: 'k-project', authMethod: 'key' })] }, freedomPath);
  const mounted = await mountVault({
    groups, configs: [{ path: freedomPath, ...config } as GroupConfig], hosts: vault.hosts, managedSources: [], snippets: [],
  });
  return { ...mounted, keys: vault.keys.map((item) => item.id), identities: vault.identities.map((item) => item.id) };
}

/** No window, no copy; the moved host and settings keep the project's items. */
function assertKeptInProject(
  mounted: { commits: MutationState[]; keys: string[]; identities: string[] },
  hostGroup: string,
  configPath: string,
) {
  assert.equal(getPendingProjectSpaceDialog(), null, 'no window: the group stays in its project');
  const after = mounted.commits.at(-1);
  const moved = after?.hosts.find((item) => item.id === 'h-project');
  assert.equal(moved?.group, hostGroup);
  assert.equal(moved?.identityFileId, 'k-project', 'the project host keeps the project key');
  assert.equal(after?.configs.find((item) => item.path === configPath)?.identityId, 'i-project', 'the settings keep the project identity');
  assert.deepEqual(vault.keys.map((item) => item.id), mounted.keys, 'no personal copy of a key');
  assert.deepEqual(vault.identities.map((item) => item.id), mounted.identities, 'no personal copy of an identity');
  assert.deepEqual(listed('keys'), ['k-project']);
}

test('group editor: renaming the Freedom group (P4a) keeps the project\'s keys and settings — no copy, no window', async () => {
  const mounted = await mountFreedomGroup('Freedom', ['Freedom', 'Lab']);
  await renameInGroupSettings('Freedom', 'Freedom2');
  assertKeptInProject(mounted, 'Freedom2', 'Freedom2');
});

test('group editor: renaming a group that holds the Freedom group keeps the project\'s keys and settings — no copy, no window', async () => {
  const mounted = await mountFreedomGroup('Infra/Freedom', ['Infra', 'Infra/Freedom', 'Lab']);
  await renameInGroupSettings('Infra', 'Infra2');
  assertKeptInProject(mounted, 'Infra2/Freedom', 'Infra2/Freedom');
});

test('group editor: a new parent for the Freedom group itself (the project follows, P4a) makes no copy', async () => {
  const mounted = await mountFreedomGroup('Freedom', ['Freedom', 'Lab', 'Private']);
  await reparentInGroupSettings('Freedom', 'Private');
  assertKeptInProject(mounted, 'Private/Freedom', 'Private/Freedom');
});

test('group editor: a rename still checks the settings against the group\'s own space (3.6 п. 2) — a personal key on Freedom\'s settings asks', async () => {
  const mounted = await mountFreedomGroup('Freedom', ['Freedom', 'Lab'], { identityFileId: 'k-personal' });
  await renameInGroupSettings('Freedom', 'Freedom2');
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addAll', 'the settings of Freedom ask «Add to project»');
  assert.match(dialogText(), /«my key»/);
  await answerDialog('cancel');
  assert.equal(mounted.commits.length, 0, 'cancelled: nothing renamed');
  assert.deepEqual(vault.keys.map((item) => item.id), mounted.keys);
});

// ---------------------------------------------------------------------------
// leak-2: a group with settings and no hosts
// ---------------------------------------------------------------------------

test('group drag: a personal group with settings but no hosts into Freedom → the window names the settings; cancel keeps it, confirm moves it', async () => {
  const { commits } = await mountVault(labState({ host: null }));
  let done = await dragGroup('Lab', 'Freedom');
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move');
  assert.equal(commits.length, 0, 'nothing committed before the answer');
  assert.match(dialogText(), /The group settings become visible to the members of «Freedom».*«Lab»/);
  assert.doesNotMatch(dialogText(), /The host becomes visible/, 'no host line when no host moves');
  await answerDialog('cancel');
  await done();
  assert.equal(commits.length, 0, 'cancel: the settings stay personal');
  done = await dragGroup('Lab', 'Freedom');
  await answerDialog('confirm');
  await done();
  assert.equal(commits.at(-1)?.configs.find((config) => config.path === 'Freedom/Lab')?.password, 'GROUP-SECRET');
});

test('group drag: a group whose config has no settings moves without a window', async () => {
  const { commits } = await mountVault(labState({ host: null, config: { path: 'Lab' } as GroupConfig }));
  const done = await dragGroup('Lab', 'Freedom');
  await done();
  assert.equal(getPendingProjectSpaceDialog(), null);
  assert.equal(commits.length, 1);
});

test('group drag: settings that use a personal key → «Add to project and move», the moved settings use the copy', async () => {
  const { commits } = await mountVault(labState({ host: null, config: labConfig({ identityFileId: 'k-personal' }) }));
  const done = await dragGroup('Lab', 'Freedom');
  assert.match(dialogText(), /Add to project and move/);
  assert.match(dialogText(), /«my key»/);
  await answerDialog('confirm');
  await done();
  assert.equal(commits.at(-1)?.configs.find((config) => config.path === 'Freedom/Lab')?.identityFileId, keyCopy());
});

test('group drag: settings moved out of Freedom get personal copies of the project\'s items (3.7), no window', async () => {
  setUp({ hosts: [host('h-project', 'Freedom')] });
  const state: MutationState = {
    groups: ['Freedom', 'Freedom/Ops', 'Private'],
    configs: [{ path: 'Freedom/Ops', username: 'ops', identityFileId: 'k-project' } as GroupConfig],
    hosts: vault.hosts, managedSources: [], snippets: [],
  };
  const { commits } = await mountVault(state);
  const done = await dragGroup('Freedom/Ops', 'Private');
  await done();
  assert.equal(getPendingProjectSpaceDialog(), null);
  const moved = commits.at(-1)?.configs.find((config) => config.path === 'Private/Ops');
  assert.equal(moved?.identityFileId, spaces.copyId('personal', 'k-project'), 'the personal settings use the personal copy');
});

// ---------------------------------------------------------------------------
// guards-3: the serial host editor
// ---------------------------------------------------------------------------

async function pickGroup(container: HTMLElement, from: string, to: string) {
  const input = [...container.querySelectorAll<HTMLInputElement>('input[role="combobox"]')].find((item) => item.value === from);
  assert.ok(input, `the group picker showing ${from}`);
  await act(async () => {
    input.focus();
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(input, to);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await flush();
  const option = [...window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === to);
  assert.ok(option, `the option ${to}`);
  await act(async () => {
    option.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
    option.click();
  });
  await flush();
}

async function clickSave() {
  const save = [...window.document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === 'Save');
  assert.ok(save, 'the Save button');
  assert.equal(save.disabled, false, 'Save is enabled');
  await act(async () => { save.click(); });
  await flush();
}

const serialHost = (group: string) => host('h-serial', group, {
  label: 'lab console', protocol: 'serial', hostname: '/dev/ttyUSB0', port: 115200, notes: 'lab root pw: hunter2',
  serialConfig: { path: '/dev/ttyUSB0', baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' } as never,
});

test('serial host editor: a group change from personal into Freedom shows the 3.15 window; cancel saves nothing', async () => {
  setUp({ hosts: [host('h-project', 'Freedom'), serialHost('Private')] });
  const saved: Host[] = [];
  const panel = (initialData: Host) => React.createElement(SerialHostDetailsPanel, {
    initialData, groups: ['Freedom', 'Private'], onSave: (item: Host) => saved.push(item), onCancel: () => {},
  });
  const view = await mount(panel(vault.hosts[1]));
  await pickGroup(view.container, 'Private', 'Freedom');
  await clickSave();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move');
  assert.match(dialogText(), /becomes visible to the members of «Freedom».*«lab console»/);
  assert.equal(saved.length, 0, 'nothing saved before the answer');
  await answerDialog('cancel');
  assert.equal(saved.length, 0, 'cancel: not saved');
  await clickSave();
  await answerDialog('confirm');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].group, 'Freedom');
  await view.unmount();
  // Within one space: saved at once.
  setUp({ hosts: [serialHost('Private')] });
  saved.length = 0;
  const same = await mount(panel(vault.hosts[0]));
  await clickSave();
  assert.equal(getPendingProjectSpaceDialog(), null);
  assert.equal(saved.length, 1);
  await same.unmount();
});

// ---------------------------------------------------------------------------
// guards-4: the snippet editor's targets (3.12)
// ---------------------------------------------------------------------------

const script = (id: string, extra: Partial<Snippet> = {}): Snippet => ({
  id, label: id, command: `echo ${id}-TOKEN`, kind: 'script', trigger: 'onConnect', targets: [], ...extra,
} as unknown as Snippet);

function refusesThroughGuard(saved: Snippet, next: Snippet[]): boolean {
  let refused: boolean | null = null;
  const Probe = () => {
    const guard = useGuard();
    React.useEffect(() => { refused = guard.refusesScriptTargets(saved, next); }, [guard]);
    return null;
  };
  const container = window.document.createElement('div');
  const root = createRoot(container);
  act(() => {
    root.render(<I18nProvider locale="en"><Probe /></I18nProvider>);
  });
  act(() => root.unmount());
  return refused as unknown as boolean;
}

test('snippet editor: a personal on-connect script newly targeted at a Freedom host is refused before saving (3.12)', () => {
  const personal = script('s-personal', { label: 'my token script' });
  const project = script('s-project', { package: 'Freedom' });
  setUp({ hosts: [host('h-project', 'Freedom'), host('h-own', 'Private')], snippets: [personal, project] });
  const save = (item: Snippet) => [personal, project].map((entry) => (entry.id === item.id ? item : entry));
  // A personal script on the project host: refused.
  const onProject = { ...personal, targets: ['h-project'] };
  assert.equal(refusesThroughGuard(onProject, save(onProject)), true);
  const foreign = findForeignScriptTargets({ hosts: vault.hosts, keys: [], snippets: save(onProject) } as never, readProjectSpaces(), onProject, personal);
  assert.deepEqual(foreign.map(({ host: item, space }) => [item.id, space]), [['h-project', 'team']]);
  // A new personal script with the project host as a target: refused too.
  const fresh = script('s-new', { targets: ['h-project'] });
  assert.equal(refusesThroughGuard(fresh, [personal, project, fresh]), true);
  // Fine: the project's script on its host, a personal script on a personal host, a host that already runs it.
  const projectOnHost = { ...project, targets: ['h-project'] };
  assert.equal(refusesThroughGuard(projectOnHost, save(projectOnHost)), false);
  const onOwn = { ...personal, targets: ['h-own'] };
  assert.equal(refusesThroughGuard(onOwn, save(onOwn)), false);
  setUp({ hosts: [host('h-project', 'Freedom', { connectScriptIds: ['s-personal'] })], snippets: [{ ...personal, targets: ['h-project'] }] });
  const edited = { ...personal, targets: ['h-project'], command: 'echo changed' };
  assert.equal(refusesThroughGuard(edited, [edited]), false, 'an inherited reference (1.0.0) stays allowed');
  // The editor asks before it saves anything (both save buttons).
  const source = readFileSync(new URL('./SnippetsManager.tsx', import.meta.url), 'utf8');
  const guarded = source.match(/if \(spaceGuard\.refusesScriptTargets\(savedSnippet, nextSnippets\)\) return;\n\s+onSave\(savedSnippet\);/g) ?? [];
  assert.equal(guarded.length, 2, 'handleSave and handleSaveAndRun check before onSave');
});

// ---------------------------------------------------------------------------
// live-5: «Добавить в проект» of the round's foreign references (7.2)
// ---------------------------------------------------------------------------

test('foreign references panel: «Add to project» first names what the members will see (with the secrets); cancel answers nothing', async () => {
  setUp();
  const answers: unknown[] = [];
  const t = (keyName: string, values?: Record<string, unknown>) => (values ? `${keyName}${JSON.stringify(values)}` : keyName);
  const runError = describeTeamSyncError(new TeamSyncSkippedError('foreignCredentials', {
    foreignReferences: [
      { sourceKind: 'hosts', sourceId: 'h-project', sourceLabel: 'h-project', field: 'identityFileId', targetKind: 'keys', targetId: 'k-personal', targetLabel: 'my key', verdict: 'foreign', targetSpace: 'personal', actions: ['addToProject', 'unlink'] },
    ],
  }));
  assert.equal(runError.kind, 'foreign');
  const view = await mount(React.createElement(TeamSyncStatusCard, {
    t, providerName: 'S3', groupPath: 'Freedom', groupMissing: false, disabledReason: null, running: false,
    onSyncNow: () => {}, runError, lastResult: null, managerError: null, onSwitchGroup: () => {},
    onResolveForeign: (answer: unknown) => answers.push(answer),
  }));
  const button = (text: string) => [...view.container.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === text);
  const add = button('teamSync.foreign.addToProject');
  assert.ok(add, 'the action «Добавить в проект»');
  await act(async () => { add.click(); });
  assert.deepEqual(answers, [], 'nothing is copied before the confirmation');
  assert.match(view.container.textContent ?? '', /teamSync\.foreign\.addConfirm\{"items":"«my key»","project":"Freedom"\}/);
  assert.match(enTeamSyncMessages['teamSync.foreign.addConfirm'], /with their secrets/);
  await act(async () => { view.container.querySelector<HTMLButtonElement>('[data-answer="cancel"]')!.click(); });
  assert.deepEqual(answers, [], 'cancel: no answer, nothing listed or sent');
  await act(async () => { button('teamSync.foreign.addToProject')!.click(); });
  await act(async () => { view.container.querySelector<HTMLButtonElement>('[data-answer="confirm"]')!.click(); });
  assert.deepEqual(answers, [{ action: 'addToProject' }]);
  // «Снять ссылку» needs no confirmation: nothing is shared.
  await act(async () => { button('teamSync.foreign.unlink')!.click(); });
  assert.deepEqual(answers.at(-1), { action: 'unlink' });
  await view.unmount();
});

// ---------------------------------------------------------------------------
// live-3: a personal host picks the project's copy of my own key
// ---------------------------------------------------------------------------

test('personal pick of the project\'s unchanged copy of my key uses my key, no third key (3.7, 3.5 No. 52)', async () => {
  const mine = key('k-personal', { label: 'my key' });
  const copy = keyCopy();
  setUp({ keys: [key('k-project', { label: 'project key' }), mine, { ...mine, id: copy }] });
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'space_members_v1'), JSON.stringify({
    v: 1, keys: ['k-project', copy], identities: ['i-project'], proxyProfiles: [],
  }));
  const env = createWindowGuardEnvironment((keyName: string) => keyName);
  const picked = await guardModule.guardPick(env, { space: 'personal', kind: 'keys', id: copy });
  assert.equal(picked, 'k-personal', 'my own key, not a personal copy of its project copy');
  assert.equal(vault.keys.length, 3, 'no new key');
  // Moving a host on the copy out of Freedom gives it my key back too.
  const moved = await guardModule.guardMove(env, { hosts: [host('h-out', 'Freedom', { identityFileId: copy })], targetGroupPath: 'Private' });
  assert.equal(moved?.(host('h-out', 'Private', { identityFileId: copy })).identityFileId, 'k-personal');
  assert.equal(vault.keys.length, 3);
  // The project's copy was changed since (another label): a personal copy of the project's version, as before.
  setUp({ keys: [key('k-project', { label: 'project key' }), mine, { ...mine, id: copy, label: 'renamed by Ivan' }] });
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'space_members_v1'), JSON.stringify({
    v: 1, keys: ['k-project', copy], identities: ['i-project'], proxyProfiles: [],
  }));
  const changed = await guardModule.guardPick(createWindowGuardEnvironment((keyName: string) => keyName), { space: 'personal', kind: 'keys', id: copy });
  assert.equal(changed, spaces.copyId('personal', copy));
  assert.equal(vault.keys.find((item) => item.id === changed)?.label, 'renamed by Ivan');
});

// ---------------------------------------------------------------------------
// a2-tail 1: the tree's inline rename and the rename dialog (3.15, P4a)
// ---------------------------------------------------------------------------

const { hostTreeInlineGroupEditStore } = await import('../application/state/hostTreeInlineGroupEditStore.ts');
const { toast } = await import('./ui/toast.tsx');

/** The error toasts shown until the returned `stop()`. */
function captureErrorToasts() {
  const errors: string[] = [];
  const original = toast.error;
  toast.error = (message: string) => { errors.push(message); };
  return { errors, stop: () => { toast.error = original; } };
}

/** The tree's inline rename of `groupPath` («Rename» of the context menu, then Enter with `name`): the commit, unawaited. */
async function renameInline(groupPath: string, name: string) {
  const actions = vaultHostTreeActionsStore.getActions();
  assert.ok(actions, 'VaultView registered its tree actions');
  await act(async () => { actions.onRenameGroup(groupPath); });
  assert.equal(hostTreeInlineGroupEditStore.getEdit()?.groupPath, groupPath, 'the inline edit is open');
  let done: Promise<unknown> | undefined;
  await act(async () => { done = Promise.resolve(actions.commitInlineGroupRename(name)); });
  await flush();
  await flush();
  return () => done;
}

/**
 * Freedom only through its hosts (after migration_v1): no «Freedom» among the custom groups, no config —
 * the Team picker offers such a group, host saves never add it. `withFreedomHost: false`: no Freedom here at all.
 */
const implicitFreedomState = (withFreedomHost = true): MutationState => {
  setUp({
    hosts: [
      ...(withFreedomHost ? [host('h-project', 'Freedom', { identityFileId: 'k-project', authMethod: 'key' })] : []),
      host('h-lab', 'Lab', { password: 'HOST-SECRET', notes: 'HOST-NOTES' }),
    ],
  });
  return { groups: ['Lab'], configs: [], hosts: vault.hosts, managedSources: [], snippets: [] };
};

for (const [label, withFreedomHost] of [['Freedom only through its hosts', true], ['no Freedom group here at all', false]] as const) {
  test(`inline rename (3.15): a personal group renamed onto Freedom (${label}) shows the window before anything is renamed; «Cancel» renames nothing, quietly`, async () => {
    const toasts = captureErrorToasts();
    try {
      const { commits } = await mountVault(implicitFreedomState(withFreedomHost));
      const done = await renameInline('Lab', 'Freedom');
      assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move', 'the 3.15 window');
      assert.match(dialogText(), /The host becomes visible to the members of «Freedom».*«h-lab»/);
      assert.equal(commits.length, 0, 'nothing is renamed before the window is answered');
      await answerDialog('cancel');
      assert.equal(await done(), true, 'the inline edit closes, like Escape');
      assert.equal(commits.length, 0, 'cancel: nothing renamed');
      assert.equal(vault.hosts.find((item) => item.id === 'h-lab')?.group, 'Lab', 'the host stays in the personal group');
      assert.equal(hostTreeInlineGroupEditStore.getEdit(), null);
      assert.deepEqual(toasts.errors, [], 'no error toast for a cancel');
    } finally {
      toasts.stop();
    }
  });

  test(`inline rename (3.15): «Move» in the window renames the personal group onto Freedom (${label}) — its hosts join the project`, async () => {
    const { commits } = await mountVault(implicitFreedomState(withFreedomHost));
    const done = await renameInline('Lab', 'Freedom');
    assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move');
    await answerDialog('confirm');
    assert.equal(await done(), true);
    const moved = commits.at(-1)?.hosts.find((item) => item.id === 'h-lab');
    assert.equal(moved?.group, 'Freedom', 'confirmed: the host is in the project\'s group');
    assert.equal(moved?.password, 'HOST-SECRET');
    assert.equal(hostTreeInlineGroupEditStore.getEdit(), null);
  });
}

test('inline rename (3.15): the window lists the personal key of a renamed host — «Add to project and move»; cancel lists nothing', async () => {
  setUp({ hosts: [host('h-project', 'Freedom'), host('h-lab', 'Lab', { identityFileId: 'k-personal', authMethod: 'key' })] });
  const { commits } = await mountVault({ groups: ['Lab'], configs: [], hosts: vault.hosts, managedSources: [], snippets: [] });
  const done = await renameInline('Lab', 'Freedom');
  assert.match(dialogText(), /Add to project and move/);
  assert.match(dialogText(), /«my key»/);
  await answerDialog('cancel');
  await done();
  assert.equal(commits.length, 0);
  assert.deepEqual(listed('keys'), ['k-project'], 'cancelled: no copy is listed in the project');
  assert.deepEqual(vault.keys.map((item) => item.id), ['k-project', 'k-personal'], 'no copy made');
});

test('inline rename (P4a): renaming the Freedom group keeps the project\'s keys and settings — no copy, no window', async () => {
  const mounted = await mountFreedomGroup('Freedom', ['Freedom', 'Lab']);
  const done = await renameInline('Freedom', 'Freedom2');
  assert.equal(await done(), true);
  assertKeptInProject(mounted, 'Freedom2', 'Freedom2');
});

test('inline rename (P4a): renaming a group that holds the Freedom group keeps the project\'s keys and settings — no copy, no window', async () => {
  const mounted = await mountFreedomGroup('Infra/Freedom', ['Infra', 'Infra/Freedom', 'Lab']);
  const done = await renameInline('Infra', 'Infra2');
  assert.equal(await done(), true);
  assertKeptInProject(mounted, 'Infra2/Freedom', 'Infra2/Freedom');
});

test('inline rename: a personal group renamed within the personal space asks nothing', async () => {
  const { commits } = await mountVault(labState({ groups: ['Freedom', 'Lab'] }));
  const done = await renameInline('Lab', 'Lab2');
  assert.equal(await done(), true);
  assert.equal(getPendingProjectSpaceDialog(), null);
  assert.equal(commits.at(-1)?.hosts.find((item) => item.id === 'h-lab')?.group, 'Lab2');
  assert.equal(commits.at(-1)?.configs.find((config) => config.path === 'Lab2')?.password, 'GROUP-SECRET');
});

test('VaultView wiring (3.15): every path change of a group asks the space guard first — the inline rename, the rename dialog, the sidebar drag and the group editor', () => {
  const source = readFileSync(new URL('./VaultView.tsx', import.meta.url), 'utf8');
  // The guard, then the commit — the one helper of the inline rename, the rename dialog and the drag.
  assert.match(source, /const guardedGroupPathChange = useCallback\(async \(sourcePath: string, nextPath: string\) => \{\n\s+const inTargetSpace = await spaceGuard\.moveGroup\(/);
  assert.match(source, /onCommitGroupPathChange: guardedGroupPathChange,/, 'the inline rename');
  assert.match(source, /const submitRenameGroup = async \(\) => \{[\s\S]*?await guardedGroupPathChange\(renameTargetPath, nextPath\);[\s\S]*?if \("cancelled" in result\) return;/, 'the rename dialog');
  assert.match(source, /const moveGroup = async \(sourcePath: string, targetParent: string \| null\) => \{[\s\S]*?await guardedGroupPathChange\(sourcePath, newPath\);\n\s+if \("cancelled" in result\) return;/, 'the drag');
  // commitGroupPathChange runs only after a guard: in the helper and in the group editor (after its moveGroup).
  const commits = source.match(/commitGroupPathChange\((?!\s*\))/g) ?? [];
  assert.equal(commits.length, 2, 'two calls of commitGroupPathChange');
  assert.match(source, /const inTargetSpace = await spaceGuard\.moveGroup\(\{\n\s+fromPath: oldPath,[\s\S]*?if \(!inTargetSpace\) return false;\n\s+if \(beforeCommit && !\(await beforeCommit\(\)\)\) return false;\n\s+const result = await commitGroupPathChange\(oldPath, newPath, config, inTargetSpace\);/, 'the group editor');
});

// ---------------------------------------------------------------------------
// a2-tail 2: the sidebar drag of the project's group (P4a)
// ---------------------------------------------------------------------------

test('group drag (P4a): the Freedom group itself under Private keeps the project\'s keys and settings — no copy, no window', async () => {
  const mounted = await mountFreedomGroup('Freedom', ['Freedom', 'Lab', 'Private']);
  const done = await dragGroup('Freedom', 'Private');
  await done();
  assertKeptInProject(mounted, 'Private/Freedom', 'Private/Freedom');
});

test('group drag (P4a): a group that holds the Freedom group under Private keeps the project\'s keys and settings — no copy, no window', async () => {
  const mounted = await mountFreedomGroup('Infra/Freedom', ['Infra', 'Infra/Freedom', 'Lab', 'Private']);
  const done = await dragGroup('Infra', 'Private');
  await done();
  assertKeptInProject(mounted, 'Private/Infra/Freedom', 'Private/Infra/Freedom');
});

test('group drag (3.15): a personal group with hosts into Freedom → the window first; cancel moves nothing, confirm moves the hosts', async () => {
  const { commits } = await mountVault(labState());
  let done = await dragGroup('Lab', 'Freedom');
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move');
  assert.match(dialogText(), /The host becomes visible to the members of «Freedom».*«h-lab»/);
  assert.equal(commits.length, 0);
  await answerDialog('cancel');
  await done();
  assert.equal(commits.length, 0, 'cancel: nothing moved');
  done = await dragGroup('Lab', 'Freedom');
  await answerDialog('confirm');
  await done();
  assert.equal(commits.at(-1)?.hosts.find((item) => item.id === 'h-lab')?.group, 'Freedom/Lab');
});

test('group drag (3.7): a group of Freedom with a host on the project key dragged out → the host gets the personal copy, no window', async () => {
  setUp({ hosts: [host('h-project', 'Freedom'), host('h-ops', 'Freedom/Ops', { identityFileId: 'k-project', authMethod: 'key' })] });
  const { commits } = await mountVault({ groups: ['Freedom', 'Freedom/Ops', 'Private'], configs: [], hosts: vault.hosts, managedSources: [], snippets: [] });
  const done = await dragGroup('Freedom/Ops', 'Private');
  await done();
  assert.equal(getPendingProjectSpaceDialog(), null);
  const moved = commits.at(-1)?.hosts.find((item) => item.id === 'h-ops');
  assert.equal(moved?.group, 'Private/Ops');
  assert.equal(moved?.identityFileId, spaces.copyId('personal', 'k-project'), 'the personal host uses the personal copy');
});

// ---------------------------------------------------------------------------
// a2-tail: part of a moved subtree lands in a nested Freedom group (3.15 «группа целиком»)
// ---------------------------------------------------------------------------

/**
 * Freedom at «Infra/Freedom» (a nested path stays as it is, 3.2), only through its hosts; a personal group
 * «Lab» with a host in its implicit subgroup «Lab/Freedom» (a password, my key) and one directly in «Lab».
 */
const nestedFreedomState = (personal: { root: string; nested: string } = { root: 'Lab', nested: 'Lab/Freedom' }, groups = ['Infra/Freedom', 'Lab']): MutationState => {
  setUp({
    hosts: [
      host('h-project', 'Infra/Freedom', { identityFileId: 'k-project', authMethod: 'key' }),
      host('h-nested', personal.nested, { password: 'NESTED-SECRET', identityFileId: 'k-personal', authMethod: 'key' }),
      host('h-lab', personal.root, { identityFileId: 'k-personal', authMethod: 'key' }),
    ],
  }, 'Infra/Freedom');
  return { groups, configs: [], hosts: vault.hosts, managedSources: [], snippets: [] };
};

const nestedEntryPoints: Array<[string, () => Promise<() => Promise<unknown> | undefined>, () => MutationState, { nested: string; root: string }]> = [
  ['the tree\'s inline rename «Lab» → «Infra»', () => renameInline('Lab', 'Infra'), () => nestedFreedomState(), { nested: 'Infra/Freedom', root: 'Infra' }],
  ['a sidebar drag of «Old/Infra» to the top level', () => dragGroup('Old/Infra', null), () => nestedFreedomState({ root: 'Old/Infra', nested: 'Old/Infra/Freedom' }, ['Infra/Freedom', 'Old', 'Old/Infra']), { nested: 'Infra/Freedom', root: 'Infra' }],
];

test('nested Freedom (3.15): GroupDetailsPanel rejects renaming «Lab» onto existing ancestor «Infra» before any move or copy occurs', async () => {
  const { commits } = await mountVault(nestedFreedomState());
  await renameInGroupSettings('Lab', 'Infra');
  assert.equal(getPendingProjectSpaceDialog(), null, 'duplicate ancestor path blocked inside GroupDetailsPanel');
  assert.equal(commits.length, 0, 'nothing renamed or moved');
  assert.deepEqual(listed('keys'), ['k-project'], 'nothing listed');
  assert.match(window.document.body.textContent ?? '', /already exists|duplicate/i);
});

for (const [label, change, makeState, after] of nestedEntryPoints) {
  test(`nested Freedom (3.15): ${label} — the hosts landing in Freedom get the window first; cancel renames nothing; confirm moves them with the project copy, the rest stays personal`, async () => {
    const { commits } = await mountVault(makeState());
    let done = await change();
    assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move', 'the 3.15 window for the subgroup landing in Freedom');
    assert.match(dialogText(), /The host becomes visible to the members of «Freedom».*«h-nested»/);
    assert.doesNotMatch(dialogText(), /«h-lab»/, 'the host that stays personal is not named');
    assert.match(dialogText(), /Add to project and move/);
    assert.match(dialogText(), /«my key»/);
    await answerDialog('cancel');
    await done();
    assert.equal(commits.length, 0, 'cancel: nothing renamed or moved');
    assert.deepEqual(listed('keys'), ['k-project'], 'cancel: nothing listed');
    if (label.includes('group editor')) await clickGroupSave();
    else done = await change();
    await answerDialog('confirm');
    await done();
    const state = commits.at(-1);
    const nested = state?.hosts.find((item) => item.id === 'h-nested');
    assert.equal(nested?.group, after.nested, 'confirmed: the host is in Freedom');
    assert.equal(nested?.identityFileId, keyCopy(), 'it uses the project copy of my key');
    const lab = state?.hosts.find((item) => item.id === 'h-lab');
    assert.equal(lab?.group, after.root);
    assert.equal(lab?.identityFileId, 'k-personal', 'the host that stays personal keeps my key');
    assert.ok(listed('keys').includes(keyCopy()));
  });
}

// ---------------------------------------------------------------------------
// A8 live4-1: a host at the vault root (no group) dropped next to a project host
// ---------------------------------------------------------------------------

test('live4-1: a root host (no group) dragged onto a Freedom host never crosses spaces via reorderHost, and moveHostToGroup shows the 3.15 window', async () => {
  const { group: _none, ...rootHost } = host('h-root', '', { identityFileId: 'k-personal', authMethod: 'key' });
  setUp({ hosts: [host('h-project', 'Freedom'), rootHost as Host] });
  const { hostUpdates } = await mountVault({ groups: ['Freedom'], configs: [], hosts: vault.hosts, managedSources: [], snippets: [] });
  const actions = vaultHostTreeActionsStore.getActions();
  assert.ok(actions, 'VaultView registered its tree actions');
  // In v1.2.4, card-to-card reorderHost is strictly same-group only (canReorderVaultHosts).
  await act(async () => { actions.reorderHost('h-root', 'h-project', 'after'); });
  await flush();
  assert.equal(getPendingProjectSpaceDialog(), null, 'cross-group reorderHost is a no-op');
  assert.equal(hostUpdates.length, 0, 'reorderHost moved nothing across groups');
  assert.deepEqual(listed('keys'), ['k-project'], 'nothing listed');
  // Cross-group drop uses moveHostToGroup, which goes through the 3.15 space guard window.
  await act(async () => { actions.moveHostToGroup('h-root', 'Freedom'); });
  await flush();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move', 'the 3.15 window');
  assert.match(dialogText(), /The host becomes visible to the members of «Freedom».*«h-root»/);
  assert.match(dialogText(), /«my key»/);
  await answerDialog('cancel');
  assert.equal(hostUpdates.length, 0, 'cancel: nothing moved');
  assert.deepEqual(listed('keys'), ['k-project'], 'cancel: nothing listed');
  await act(async () => { vaultHostTreeActionsStore.getActions()!.moveHostToGroup('h-root', 'Freedom'); });
  await flush();
  await answerDialog('confirm');
  const moved = hostUpdates.at(-1)?.find((item) => item.id === 'h-root');
  assert.equal(moved?.group, 'Freedom');
  assert.equal(moved?.identityFileId, keyCopy(), 'the project host uses the project copy of my key');
});

test('group editor cross-space move with manual RDP password draft: cancel creates zero orphaned identities; confirm creates and lists identity in target project', async () => {
  const state = labState({ config: { path: 'Lab', rdpConfig: { enabled: true } } as GroupConfig });
  const { commits } = await mountVault(state);
  const initialIdentityIds = vault.identities.map((item) => item.id);

  // Open GroupDetailsPanel for personal group Lab
  const edit = window.document.querySelector<HTMLElement>('[data-vault-group-edit-button="Lab"]');
  assert.ok(edit, 'edit button for Lab');
  await act(async () => { edit.click(); });
  const parentInput = await waitForSelector<HTMLInputElement>('input[placeholder="Parent Group"]');
  assert.ok(parentInput, 'parent group picker');

  // Reparent Lab under Freedom (cross-space move: personal -> team)
  await act(async () => {
    parentInput.focus();
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(parentInput, 'Freedom');
    parentInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await flush();
  const option = [...window.document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"], [role="listbox"] button')]
    .find((item) => (item.textContent ?? '').trim() === 'Freedom');
  assert.ok(option, 'Freedom option');
  await act(async () => { option.click(); });
  await flush();

  // Enter manual RDP username & password draft
  const panel = window.document.querySelector('[data-section="group-details-panel"]')!;
  const rdpUserInput = [...panel.querySelectorAll<HTMLInputElement>('input')].find(
    (input) => /DOMAIN|username/i.test(input.placeholder),
  );
  const rdpPasswordInput = panel.querySelector<HTMLInputElement>('input[type="password"]');
  assert.ok(rdpUserInput && rdpPasswordInput, 'RDP username and password inputs');
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(rdpUserInput, 'winadmin');
    rdpUserInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    setValue.call(rdpPasswordInput, 'rdp-draft-secret');
    rdpPasswordInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await flush();

  // Save -> triggers 3.15 move dialog; before answering, NO identity is created or listed!
  await clickGroupSave();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move');
  assert.deepEqual(vault.identities.map((item) => item.id), initialIdentityIds, 'no identity created while move dialog is open');
  assert.deepEqual(listed('identities'), ['i-project'], 'nothing listed while move dialog is open');

  // Cancel -> zero orphaned personal identities, zero commits!
  await answerDialog('cancel');
  assert.equal(commits.length, 0, 'cancel commits nothing');
  assert.deepEqual(vault.identities.map((item) => item.id), initialIdentityIds, 'cancel leaves zero orphaned personal identities');
  assert.deepEqual(listed('identities'), ['i-project'], 'cancel lists nothing');

  // Save again and Confirm -> creates the identity post-confirmation, lists it in Freedom, and commits Freedom/Lab!
  await clickGroupSave();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move');
  await answerDialog('confirm');
  const after = commits.at(-1);
  const movedConfig = after?.configs.find((cfg) => cfg.path === 'Freedom/Lab');
  const createdId = movedConfig?.rdpConfig?.identityId;
  assert.ok(createdId, 'moved Freedom/Lab references the created RDP identity');
  assert.ok(vault.identities.some((item) => item.id === createdId && item.password === 'rdp-draft-secret'), 'created identity exists in vault');
  assert.ok(listed('identities').includes(createdId), 'created identity is listed in Freedom');
  assert.equal(vault.identities.length, initialIdentityIds.length + 1, 'exactly one identity created (no personal orphan/duplicate)');
});

/**
 * The interface of the key spaces (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.2, 3.6, 3.15, 3.4a, 10.2 A2d: the
 * component tests). Freedom after migration_v1 lists one key and one
 * identity; the vault also has personal ones.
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

const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('../application/i18n/I18nProvider.tsx');
const { TooltipProvider } = await import('./ui/tooltip.tsx');
const { ProjectSpaceDialogHost } = await import('./projects/ProjectSpaceDialogs.tsx');
const { getPendingProjectSpaceDialog } = await import('./projects/projectSpaceDialogStore.ts');
const { default: HostDetailsPanel } = await import('./HostDetailsPanel.tsx');
const { default: GroupDetailsPanel } = await import('./GroupDetailsPanel.tsx');
const { IdentityPanel } = await import('./keychain/IdentityPanel.tsx');
const { KeyboardInteractiveModal } = await import('./KeyboardInteractiveModal.tsx');
const { useVaultGroupDragHandlers } = await import('./vault/useVaultGroupDragHandlers.ts');
const { TeamSyncStatusCard } = await import('./cloud-sync/TeamSyncSections.tsx');
const vaultStore = await import('../application/state/vaultSnapshotStore.ts');
const { CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, clowderProjectLocalStorageKey } = await import('../domain/clowderProjects.ts');
const { STORAGE_KEY_TEAM_SYNC_CONFIG } = await import('../infrastructure/config/storageKeys.ts');
const spaces = await import('../domain/projectSpaces.ts');
const { readProjectSpaces } = await import('../application/state/projects/projectSpaceState.ts');
const { handleVaultAgentOp } = await import('../infrastructure/ai/vaultAgentBridgeClient.ts');
const { describeTeamSyncError } = await import('../application/state/teamSyncView.ts');
const { TeamSyncSkippedError } = await import('../application/state/teamSyncRound.ts');
const { useProjectSpaceGuard: useGuard } = await import('./projects/useProjectSpaceGuard.tsx');
const { ProxyProfilesManager } = await import('./ProxyProfilesManager.tsx');

import type { Host, Identity, SSHKey } from '../domain/models.ts';
import type { VaultAgentApiDeps } from '../infrastructure/ai/vaultAgentBridgeClient.ts';

// ---------------------------------------------------------------------------
// Fixtures: Freedom after migration_v1, a personal key and identity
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

interface Vault {
  hosts: Host[];
  keys: SSHKey[];
  identities: Identity[];
}
let vault: Vault;

function publish() {
  vaultStore.publishVaultSnapshot({
    ...vaultStore.EMPTY_VAULT_SNAPSHOT,
    isVaultInitialized: true,
    hosts: vault.hosts,
    keys: vault.keys,
    identities: vault.identities,
    customGroups: ['Freedom', 'Private'],
  });
}

function setUp(extra: Partial<Vault> = {}) {
  window.localStorage.clear();
  window.localStorage.setItem(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, JSON.stringify({
    v: 1,
    projects: [{ id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 }],
  }));
  window.localStorage.setItem(STORAGE_KEY_TEAM_SYNC_CONFIG, JSON.stringify({ groupPath: 'Freedom', joinDisabled: false }));
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'migration_v1'), JSON.stringify({ v: 1, at: 1, copies: 0, skipped: 0 }));
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'space_members_v1'), JSON.stringify({
    v: 1, keys: ['k-project'], identities: ['i-project'], proxyProfiles: [],
  }));
  vault = {
    hosts: [host('h-project', 'Freedom'), host('h-personal', 'Private')],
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

const listedKeys = () => JSON.parse(window.localStorage.getItem(clowderProjectLocalStorageKey('team', 'space_members_v1')) ?? '{}').keys as string[];

/** Views still mounted when a test ends (a failed assertion): unmounted after it, so the file never hangs. */
const mountedViews = new Set<{ unmount: () => Promise<void> }>();
test.afterEach(async () => {
  for (const view of [...mountedViews]) await view.unmount();
});

async function mount(element: React.ReactElement) {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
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
  } catch (error) {
    if (process.env.DEBUG_MOUNT) console.log('MOUNT', (error as AggregateError).errors?.map((item: Error) => item?.stack ?? String(item)));
    throw error;
  }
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
}

const hostPanel = (initialData: Host, onSave: (host: Host) => void) => React.createElement(HostDetailsPanel, {
  initialData,
  availableKeys: vault.keys,
  identities: vault.identities,
  proxyProfiles: [],
  groups: ['Freedom', 'Private'],
  managedSources: [],
  allTags: [],
  allHosts: vault.hosts,
  terminalThemeId: 'default',
  terminalFontSize: 14,
  onSave,
  onCancel: () => {},
});

// ---------------------------------------------------------------------------
// The named tests (10.2 A2d)
// ---------------------------------------------------------------------------

test('host editor picker: project keys first, personal under divider, picking personal opens dialog', async () => {
  setUp();
  const saved: Host[] = [];
  const view = await mount(hostPanel(host('h-project', 'Freedom', { username: '' }), (item) => saved.push(item)));
  // The identity suggestions of the username field.
  const username = view.container.querySelector<HTMLInputElement>('input[placeholder="Username"]')
    ?? [...view.container.querySelectorAll<HTMLInputElement>('input')].find((input) => /user/i.test(input.placeholder));
  assert.ok(username, 'the username field');
  await act(async () => {
    username.focus();
    username.dispatchEvent(new window.FocusEvent('focus', { bubbles: true }));
    username.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
  });
  await flush();
  const list = window.document.body.textContent ?? '';
  const projectAt = list.indexOf('project login');
  const dividerAt = list.indexOf('Personal — add to project');
  const personalAt = list.indexOf('my login');
  assert.ok(projectAt >= 0 && dividerAt >= 0 && personalAt >= 0, `the list shows both and the divider (${list.slice(0, 400)})`);
  assert.ok(projectAt < dividerAt && dividerAt < personalAt, 'the project\'s identity first, the personal one under the divider');
  // The key picker orders the same way (the guard the editor uses).
  const order = orderThroughGuard('team', 'keys', vault.keys);
  assert.deepEqual(order.items.map((item: SSHKey) => item.id), ['k-project', 'k-personal']);
  assert.equal(order.foreignFrom, 1);
  assert.deepEqual(order.labels, [null, 'Personal — add to project']);
  // Picking the personal identity opens the window 7.2; nothing is assigned before the answer.
  const personalButton = [...window.document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.includes('my login'));
  assert.ok(personalButton);
  await act(async () => {
    personalButton.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  });
  await flush();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne');
  assert.match(dialogText(), /Not from this project/);
  assert.match(dialogText(), /«my login» is personal/);
  assert.match(dialogText(), /Add to project and assign/);
  assert.deepEqual(saved, []);
  // «Добавить в проект и назначить»: the copy is made and listed.
  await answerDialog('confirm');
  const copy = spaces.projectCopyId('team', 'i-personal', spaces.projectItemHash('identities', identity('i-personal', { label: 'my login' })));
  assert.ok(vault.identities.some((item) => item.id === copy), 'the copy is in the vault');
  const listedIdentities = JSON.parse(window.localStorage.getItem(clowderProjectLocalStorageKey('team', 'space_members_v1')) ?? '{}').identities;
  assert.ok(listedIdentities.includes(copy), 'and listed in the project');
  await view.unmount();

  // The key picker of the editor itself: the personal key comes first in the vault, the list puts the project's first.
  setUp({ keys: [key('k-personal', { label: 'my key' }), key('k-project', { label: 'project key' })] });
  const keySaved: Host[] = [];
  // The panel gets the vault's keys as the app passes them (they change when the copy is added).
  const LivePanel = () => {
    const snapshot = vaultStore.useVaultSnapshot();
    return React.createElement(HostDetailsPanel, {
      ...hostPanel(host('h-project', 'Freedom'), (item) => keySaved.push(item)).props,
      availableKeys: snapshot.keys as SSHKey[],
      identities: snapshot.identities as Identity[],
    });
  };
  const keyView = await mount(React.createElement(LivePanel));
  const clickButton = async (text: string) => {
    const button = [...window.document.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === text);
    assert.ok(button, `the button «${text}»`);
    await act(async () => {
      button.click();
    });
    await flush();
  };
  await clickButton('Key, Certificate, Local Key File');
  await clickButton('Key');
  const search = window.document.querySelector<HTMLInputElement>('input[placeholder="Search keys..."]');
  assert.ok(search, 'the key picker');
  await act(async () => {
    search.focus();
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(search, 'key');
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await flush();
  const options = [...window.document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"], [role="listbox"] button')]
    .map((item) => item.textContent ?? '');
  const projectKeyAt = options.findIndex((text) => text.includes('project key'));
  const personalKeyAt = options.findIndex((text) => text.includes('my key'));
  assert.ok(projectKeyAt >= 0 && personalKeyAt >= 0, `the picker lists both keys (${JSON.stringify(options)})`);
  assert.ok(projectKeyAt < personalKeyAt, 'the project\'s key first');
  assert.match(options[personalKeyAt], /Personal — add to project/, 'the personal key is under the divider');
  assert.doesNotMatch(options[projectKeyAt], /Personal — add to project/);
  // Picking the personal key (the second option) opens the window; nothing is assigned before the answer.
  for (const keyName of ['ArrowDown', 'ArrowDown', 'Enter']) {
    await act(async () => {
      search.dispatchEvent(new window.KeyboardEvent('keydown', { key: keyName, bubbles: true }));
    });
  }
  await flush();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne');
  assert.match(dialogText(), /«my key» is personal/);
  assert.ok(window.document.querySelector('input[placeholder="Search keys..."]'), 'the picker is still open: no key assigned yet');
  await answerDialog('cancel');
  assert.ok(window.document.querySelector('input[placeholder="Search keys..."]'), 'cancelled: still no key');
  assert.ok(!listedKeys().some((id) => id !== 'k-project'), 'cancelled: nothing listed');
  // Once more, «Добавить в проект и назначить»: the copy is assigned, the personal key is not.
  const again = window.document.querySelector<HTMLInputElement>('input[placeholder="Search keys..."]')!;
  await act(async () => {
    again.focus();
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(again, 'my key');
    again.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await flush();
  for (const keyName of ['ArrowDown', 'Enter']) {
    await act(async () => {
      again.dispatchEvent(new window.KeyboardEvent('keydown', { key: keyName, bubbles: true }));
    });
  }
  await flush();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne');
  await answerDialog('confirm');
  const keyCopy = spaces.projectCopyId('team', 'k-personal', spaces.projectItemHash('keys', key('k-personal', { label: 'my key' })));
  assert.ok(listedKeys().includes(keyCopy), 'the copy is listed');
  await clickButton('Save');
  assert.equal(keySaved.length, 1);
  assert.equal(keySaved[0].identityFileId, keyCopy, 'the host uses the copy, never the personal key');
  await keyView.unmount();
});

/** The order the editor's guard gives (through the hook). */
function orderThroughGuard(space: string, kind: 'keys' | 'identities', items: Array<{ id: string }>) {
  let result: { items: Array<{ id: string }>; foreignFrom: number; labels: Array<string | null> } | null = null;
  const Probe = () => {
    const guard = useGuard();
    result = guard.order(space as never, kind, items);
    return null;
  };
  const container = window.document.createElement('div');
  const root = createRoot(container);
  act(() => {
    root.render(<I18nProvider locale="en"><Probe /></I18nProvider>);
  });
  act(() => root.unmount());
  return result as unknown as { items: SSHKey[]; foreignFrom: number; labels: Array<string | null> };
}

test('save blocked while foreign refs exist', async () => {
  setUp();
  const saved: Host[] = [];
  const view = await mount(hostPanel(host('h-project', 'Freedom', { identityFileId: 'k-personal', authMethod: 'key' }), (item) => saved.push(item)));
  const save = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === 'Save');
  assert.ok(save, 'the save button');
  await act(async () => {
    save.click();
  });
  await flush();
  assert.deepEqual(saved, [], 'not saved while the host uses a personal key');
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addAll');
  assert.match(dialogText(), /uses items that are not the project's: «my key»/);
  assert.match(dialogText(), /Add all to project/);
  // Cancel: still nothing saved.
  await answerDialog('cancel');
  assert.deepEqual(saved, []);
  // «Добавить всё в проект»: saved with the copy.
  await act(async () => {
    save.click();
  });
  await flush();
  await answerDialog('confirm');
  const copy = spaces.projectCopyId('team', 'k-personal', spaces.projectItemHash('keys', key('k-personal', { label: 'my key' })));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].identityFileId, copy, 'the host uses the copy');
  assert.ok(listedKeys().includes(copy));
  assert.ok(vault.keys.some((item) => item.id === 'k-personal'), 'the personal key stays');
  await view.unmount();
});

test('host editor: a key file added for a project host is listed only once the save windows are confirmed (3.3.1)', async () => {
  setUp();
  const saved: Host[] = [];
  const imported: SSHKey[] = [];
  const onImportKey = (draft: Partial<SSHKey>) => {
    const made = { ...key('k-file'), ...draft, id: 'k-file' } as SSHKey;
    imported.push(made);
    vault.keys = [...vault.keys, made];
    publish();
    return made;
  };
  // The host also uses a personal telnet identity: saving asks «Добавить всё в проект».
  const view = await mount(React.createElement(HostDetailsPanel, {
    ...hostPanel(host('h-project', 'Freedom', { telnetIdentityId: 'i-personal' }), (item) => saved.push(item)).props,
    onImportKey,
  }));
  const clickButton = async (text: string) => {
    const button = [...window.document.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === text);
    assert.ok(button, `the button «${text}»`);
    await act(async () => {
      button.click();
    });
    await flush();
  };
  await clickButton('Key, Certificate, Local Key File');
  await clickButton('Local Key File');
  const path = window.document.querySelector<HTMLInputElement>('input[placeholder="~/.ssh/id_ed25519"]');
  assert.ok(path, 'the key file field');
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(path, '/home/owner/.ssh/id_project');
    path.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    path.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await flush();
  assert.match(window.document.body.textContent ?? '', /will be added to the project «Freedom»/);
  await clickButton('Save');
  assert.equal(imported.length, 1, 'the editor made the key');
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addAll');
  const model = getPendingProjectSpaceDialog()?.model as { items: Array<{ id: string }> };
  assert.deepEqual(model.items.map((item) => item.id), ['i-personal'], 'the new key counts as the project\'s: it is not in the window');
  assert.equal(listedKeys().includes('k-file'), false, 'not listed while the window is open');
  // Cancel: not saved, and the key is not listed (it stays personal: nothing goes out).
  await answerDialog('cancel');
  assert.deepEqual(saved, []);
  assert.equal(listedKeys().includes('k-file'), false);
  // Save again and confirm: listed, saved on the key.
  await clickButton('Save');
  await answerDialog('confirm');
  assert.ok(listedKeys().includes('k-file'), 'listed after the confirmation');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].identityFileId, 'k-file');
  await view.unmount();
});

test('group and identity editors list their space first, the others under the divider (3.6 п. 1)', async () => {
  // The personal items come first in the vault.
  setUp({
    keys: [key('k-personal', { label: 'my key' }), key('k-project', { label: 'project key' })],
    identities: [identity('i-personal', { label: 'my login' }), identity('i-project', { label: 'project login' })],
  });
  const typeInto = async (placeholder: string, text: string) => {
    const input = window.document.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`);
    assert.ok(input, `the picker «${placeholder}»`);
    await act(async () => {
      input.focus();
      const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      setValue.call(input, text);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await flush();
    return [...window.document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"], [role="listbox"] button')]
      .map((item) => item.textContent ?? '');
  };
  const assertOrder = (options: string[], own: string, other: string) => {
    const ownAt = options.findIndex((text) => text.includes(own));
    const otherAt = options.findIndex((text) => text.includes(other));
    assert.ok(ownAt >= 0 && otherAt > ownAt, `«${own}» before «${other}» (${JSON.stringify(options)})`);
    assert.match(options[otherAt], /Personal — add to project/);
    assert.doesNotMatch(options[ownAt], /Personal — add to project/);
  };
  // The group editor of the project group: its identities (in v1.2.4, unified IdentitySuggestInput with space dividers).
  const group = await mount(React.createElement(GroupDetailsPanel, {
    groupPath: 'Freedom',
    config: { path: 'Freedom', protocol: 'ssh' },
    availableKeys: vault.keys,
    identities: vault.identities,
    proxyProfiles: [],
    allHosts: vault.hosts,
    groups: ['Freedom', 'Private'],
    terminalThemeId: 'default',
    terminalFontSize: 14,
    onSave: () => {},
    onCancel: () => {},
  }));
  const groupUsername = window.document.querySelector<HTMLInputElement>('input[placeholder="Username"]');
  assert.ok(groupUsername, 'the username / identity suggest input of GroupDetailsPanel');
  await act(async () => {
    groupUsername.focus();
    groupUsername.dispatchEvent(new window.FocusEvent('focus', { bubbles: true }));
    groupUsername.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
  });
  await flush();
  const groupText = window.document.body.textContent ?? '';
  const groupHeadings = [...window.document.querySelectorAll<HTMLElement>('[data-space-divider]')].map((item) => item.textContent ?? '');
  assert.deepEqual(groupHeadings, ['Personal — add to project']);
  assert.ok(
    groupText.indexOf('project login') >= 0
      && groupText.indexOf('project login') < groupText.indexOf('Personal — add to project')
      && groupText.indexOf('Personal — add to project') < groupText.indexOf('my login'),
    'GroupDetailsPanel lists project identity first, then personal identity under divider',
  );
  await group.unmount();
  // The identity editor of a new identity made in the project: its keys.
  let draft: Partial<Identity> = { label: 'new', username: 'deploy', authMethod: 'key' };
  const Panel = () => {
    const [state, setState] = React.useState(draft);
    draft = state;
    return React.createElement(IdentityPanel, {
      draftIdentity: state,
      setDraftIdentity: setState,
      keys: vault.keys,
      showPassphrase: false,
      setShowPassphrase: () => {},
      isNew: true,
      onSave: () => {},
      spaceId: 'team',
    });
  };
  const panel = await mount(React.createElement(Panel));
  const click = async (text: string) => {
    const button = [...window.document.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === text);
    assert.ok(button, `the button «${text}»`);
    await act(async () => {
      button.click();
    });
    await flush();
  };
  await click('Key, Certificate, Local Key File');
  await click('Key');
  assertOrder(await typeInto('Search keys...', 'key'), 'project key', 'my key');
  await panel.unmount();
  // A personal identity: the personal key first, the project's under «Проект «Freedom» — скопировать сюда».
  const order = orderThroughGuard('personal', 'keys', [key('k-project'), key('k-personal')]);
  assert.deepEqual(order.items.map((item: SSHKey) => item.id), ['k-personal', 'k-project']);
  assert.equal(order.labels[0], null);
  assert.match(order.labels[1] ?? '', /Freedom/);
});

test('moving a personal host into a project always shows the dialog', async () => {
  setUp({ hosts: [host('h-plain', 'Private'), host('h-keyed', 'Private', { identityFileId: 'k-personal' })] });
  const updates: Host[][] = [];
  let move: ((hostId: string, group: string | null) => void) | null = null;
  const Harness = () => {
    const snapshot = vaultStore.useVaultSnapshot();
    const handlers = useVaultGroupDragHandlers({
      hosts: snapshot.hosts as Host[],
      managedSources: [],
      onUpdateHosts: (next: Host[]) => { updates.push(next); vault.hosts = next; publish(); },
      onUpdateManagedSources: () => {},
      t: (keyName: string) => keyName,
    });
    move = handlers.moveHostToGroup;
    return null;
  };
  const view = await mount(React.createElement(Harness));
  // A host with nothing personal: the window all the same («станет виден участникам»).
  await act(async () => {
    move!('h-plain', 'Freedom');
  });
  await flush();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move');
  assert.match(dialogText(), /becomes visible to the members of «Freedom»/);
  assert.match(dialogText(), /Move/);
  assert.equal(updates.length, 0, 'nothing moved before the answer');
  await answerDialog('confirm');
  assert.equal(updates.at(-1)?.find((item) => item.id === 'h-plain')?.group, 'Freedom');
  // With a personal key: «Добавить в проект и переместить», the key is copied.
  await act(async () => {
    move!('h-keyed', 'Freedom');
  });
  await flush();
  assert.match(dialogText(), /Add to project and move/);
  assert.match(dialogText(), /«my key»/);
  await answerDialog('confirm');
  const moved = updates.at(-1)?.find((item) => item.id === 'h-keyed');
  assert.equal(moved?.group, 'Freedom');
  const copy = spaces.projectCopyId('team', 'k-personal', spaces.projectItemHash('keys', key('k-personal', { label: 'my key' })));
  assert.equal(moved?.identityFileId, copy);
  // Cancel: not moved.
  const count = updates.length;
  await act(async () => {
    vault.hosts = [...vault.hosts, host('h-other', 'Private')];
    publish();
  });
  await act(async () => {
    move!('h-other', 'Freedom');
  });
  await flush();
  await answerDialog('cancel');
  assert.equal(updates.length, count);
  await view.unmount();
});

// ---------------------------------------------------------------------------
// A8 live4-1: a host at the vault root (no group) moved into a project
// ---------------------------------------------------------------------------

/** A host at the vault root, as the editor creates it (no `group` at all). */
const rootHost = (id: string, extra: Partial<Host> = {}): Host => {
  const { group: _none, ...made } = host(id, '', extra);
  return made as Host;
};

test('live4-1: a root host (no group) dragged into a project shows the 3.15 window; cancel moves nothing, confirm moves it with the project copy', async () => {
  setUp({ hosts: [host('h-project', 'Freedom'), rootHost('h-root', { identityFileId: 'k-personal' })] });
  assert.equal('group' in vault.hosts[1], false, 'the host has no group field');
  const updates: Host[][] = [];
  let move: ((hostId: string, group: string | null) => void) | null = null;
  const Harness = () => {
    const snapshot = vaultStore.useVaultSnapshot();
    const handlers = useVaultGroupDragHandlers({
      hosts: snapshot.hosts as Host[],
      managedSources: [],
      onUpdateHosts: (next: Host[]) => { updates.push(next); vault.hosts = next; publish(); },
      onUpdateManagedSources: () => {},
      t: (keyName: string) => keyName,
    });
    move = handlers.moveHostToGroup;
    return null;
  };
  const view = await mount(React.createElement(Harness));
  await act(async () => {
    move!('h-root', 'Freedom');
  });
  await flush();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move', 'the 3.15 window');
  assert.match(dialogText(), /becomes visible to the members of «Freedom»/);
  assert.match(dialogText(), /«my key»/);
  await answerDialog('cancel');
  assert.equal(updates.length, 0, 'cancel: nothing moved');
  assert.deepEqual(listedKeys(), ['k-project'], 'cancel: nothing listed');
  await act(async () => {
    move!('h-root', 'Freedom');
  });
  await flush();
  await answerDialog('confirm');
  const moved = updates.at(-1)?.find((item) => item.id === 'h-root');
  assert.equal(moved?.group, 'Freedom');
  const copy = spaces.projectCopyId('team', 'k-personal', spaces.projectItemHash('keys', key('k-personal', { label: 'my key' })));
  assert.equal(moved?.identityFileId, copy, 'the project host uses the copy, never the personal key');
  await view.unmount();
});

test('live4-1: the host editor — «Parent Group» of a root host set to a project group shows the 3.15 window; cancel saves nothing', async () => {
  setUp({ hosts: [host('h-project', 'Freedom'), rootHost('h-root')] });
  const saved: Host[] = [];
  const view = await mount(hostPanel(vault.hosts[1], (item) => saved.push(item)));
  const input = window.document.querySelector<HTMLInputElement>('input[placeholder="Parent Group"]');
  assert.ok(input, `the group picker (${[...window.document.querySelectorAll('input')].map((item) => item.placeholder).join('|')})`);
  await act(async () => {
    input.focus();
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(input, 'Freedom');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await flush();
  const option = [...window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === 'Freedom');
  assert.ok(option, 'the option Freedom');
  await act(async () => {
    option.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
    option.click();
  });
  await flush();
  const clickSave = async () => {
    const save = [...window.document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === 'Save');
    assert.ok(save, 'the Save button');
    await act(async () => { save.click(); });
    await flush();
  };
  await clickSave();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'move', 'the 3.15 window');
  assert.match(dialogText(), /becomes visible to the members of «Freedom».*«h-root»/);
  await answerDialog('cancel');
  assert.deepEqual(saved, [], 'cancel: not saved');
  await clickSave();
  await answerDialog('confirm');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].group, 'Freedom');
  await view.unmount();
});

test('keyboard-interactive save is off by default for a project host', async () => {
  setUp();
  const request = {
    requestId: 'r1',
    sessionId: 's1',
    hostId: 'h-project',
    name: 'login',
    instructions: '',
    prompts: [{ prompt: 'Password:', echo: false }],
  };
  const view = await mount(React.createElement(KeyboardInteractiveModal, {
    request,
    onSubmit: () => true,
    onCancel: () => true,
  }));
  const checkbox = window.document.querySelector<HTMLInputElement>('input[type="checkbox"]');
  assert.ok(checkbox, 'the save option');
  assert.equal(checkbox.checked, false, 'off by default');
  assert.match(window.document.body.textContent ?? '', /Save to the project host «Freedom» — the members will see it/);
  await view.unmount();
  // A personal host: the upstream text.
  const personal = await mount(React.createElement(KeyboardInteractiveModal, {
    request: { ...request, requestId: 'r2', hostId: 'h-personal' },
    onSubmit: () => true,
    onCancel: () => true,
  }));
  assert.doesNotMatch(window.document.body.textContent ?? '', /project host/);
  assert.equal(window.document.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked, false);
  await personal.unmount();
});

test('AI host.update with a personal identity on a project host → refusal text', async () => {
  setUp();
  let hosts = vault.hosts.map((item) => ({ ...item }));
  const data = () => ({ ...vault, hosts, snippets: [], customGroups: ['Freedom', 'Private'], proxyProfiles: [], groupConfigs: [] });
  const deps = {
    getHosts: () => hosts,
    getNotes: () => [],
    getCustomGroups: () => ['Freedom', 'Private'],
    getGroupConfigs: () => [],
    getPortForwardingRules: () => [],
    getManagedSources: () => [],
    snippets: [],
    keys: vault.keys,
    identities: vault.identities,
    knownHosts: [],
    proxyProfiles: [],
    resolveEffectiveHost: (item: Host) => item,
    updateHostNotes: () => {},
    updateCustomGroups: () => {},
    updateGroupConfigs: () => {},
    updatePortForwardingRules: () => {},
    updateManagedSources: () => {},
    updateHosts: (next: Host[]) => { hosts = next; },
    commitVaultGroupMutation: async () => ({ ok: false as const, error: 'unused' }),
    saveKeyPassphrase: async () => {},
    resolveKeyPassphraseAliases: async (path: string) => [path],
    readKeyPassphrases: async () => ({ values: [], unreadable: false }),
    removeKeyPassphrases: () => {},
    updateNotes: () => {},
    updateSnippets: () => {},
    startTunnel: async () => ({ success: true }),
    stopTunnel: async () => ({ success: true }),
    stopRuleTunnels: async () => ({ success: true }),
    // As useVaultAgentBridge wires it.
    checkProjectSpaces: (item: Host, sourceKind: 'hosts', before?: Host | null) =>
      spaces.checkAgentCrossSpaceReferences(item, sourceKind, data(), readProjectSpaces(), before),
  } as unknown as VaultAgentApiDeps;
  const refused = await handleVaultAgentOp('host.update', { hostId: 'h-project', identityId: 'i-personal' }, deps) as { ok: boolean; error?: string };
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? '', /ключ из другого пространства — добавьте его в проект в интерфейсе/);
  assert.match(refused.error ?? '', /«my login»/);
  assert.equal(hosts.find((item) => item.id === 'h-project')?.identityId, undefined, 'the host was not changed');
  // The project's own identity is fine; a personal host may use the personal one.
  assert.equal((await handleVaultAgentOp('host.update', { hostId: 'h-project', identityId: 'i-project' }, deps) as { ok: boolean }).ok, true);
  assert.equal((await handleVaultAgentOp('host.update', { hostId: 'h-personal', identityId: 'i-personal' }, deps) as { ok: boolean }).ok, true);
  // The agent bridge passes the domain check (useVaultAgentBridge.ts).
  const bridge = readFileSync(new URL('../application/state/useVaultAgentBridge.ts', import.meta.url), 'utf8');
  assert.match(bridge, /checkProjectSpaces: \(item, sourceKind, before, snippets\) => checkAgentCrossSpaceReferences\(/);
  assert.match(bridge, /snippets: snippets \?\? vaultSnapshotRef\.current\.snippets/, 'a script the same call creates is checked too');
});

test('idCollision action keeps the local key as a personal copy', async () => {
  setUp();
  const answers: string[] = [];
  const t = (keyName: string) => keyName;
  const runError = describeTeamSyncError(new TeamSyncSkippedError('idCollision', {
    projectItems: [{ kind: 'keys', id: 'k-personal', label: 'my key' }],
  }));
  assert.equal(runError.kind, 'collision');
  const view = await mount(React.createElement(TeamSyncStatusCard, {
    t,
    providerName: 'S3',
    groupPath: 'Freedom',
    groupMissing: false,
    disabledReason: null,
    running: false,
    onSyncNow: () => {},
    runError,
    lastResult: null,
    managerError: null,
    onSwitchGroup: () => {},
    onKeepCollisions: () => answers.push('keep'),
  }));
  const button = [...view.container.querySelectorAll<HTMLButtonElement>('button')]
    .find((item) => item.textContent === 'teamSync.collision.keepPersonal');
  assert.ok(button, 'the action «Взять версию проекта, мой — личной копией»');
  await act(async () => {
    button.click();
  });
  assert.deepEqual(answers, ['keep']);
  await view.unmount();
  // What the answer does (the round applies it, teamSyncRound.test.ts): the local key is kept as a personal copy.
  const local = { ...vault, snippets: [], customGroups: [], hosts: [host('mine', 'Private', { identityFileId: 'k-personal' })] };
  const file = { keys: [key('k-personal', { label: 'the project\'s', privateKey: 'PROJECT' })] };
  const kept = spaces.keepLocalAsPersonalCopy(local, [{ kind: 'keys', id: 'k-personal' }], file as never, readProjectSpaces());
  assert.equal(kept.status, 'ok');
  const personal = spaces.copyId('personal', 'k-personal');
  const keys = (kept as { data: { keys: SSHKey[]; hosts: Host[] } }).data.keys;
  assert.equal(keys.find((item) => item.id === personal)?.privateKey, 'PRIVATE-k-personal', 'mine is the personal copy');
  assert.equal(keys.find((item) => item.id === 'k-personal')?.privateKey, 'PROJECT', 'the id takes the project version');
  assert.equal((kept as { data: { hosts: Host[] } }).data.hosts[0].identityFileId, personal, 'the personal host uses the copy');
  assert.deepEqual((kept as { addMembers: { keys: string[] } }).addMembers.keys, ['k-personal']);
});

// ---------------------------------------------------------------------------
// A2d: more of the interface (sections, the re-login form, 3.4a, «+»)
// ---------------------------------------------------------------------------

const { ProjectSpaceSections } = await import('./projects/ProjectSpaceSections.tsx');
const { createWindowGuardEnvironment, guardConnectionSaveKey } = await import('./projects/useProjectSpaceGuard.tsx');
const guardModule = await import('../application/state/projects/projectSpaceGuard.ts');

test('A2d keychain sections: one container per section with the upstream class, «+» in a project, the 3.7 warning; no list in force → upstream', async () => {
  const ENC = 'enc:v1:djEwQVDWRdug3rd4g+FQA0GciphertextOfAnotherDevice==';
  setUp({
    hosts: [host('h-project', 'Freedom'), host('h-personal', 'Private', { identityFileId: 'k-project' })],
    keys: [key('k-project', { label: 'project key', privateKey: ENC }), key('k-personal', { label: 'my key' })],
  });
  const created: string[] = [];
  const render = () => React.createElement(ProjectSpaceSections, {
    kind: 'keys',
    items: vault.keys,
    className: 'upstream-grid',
    onCreateInProject: (projectId: string) => created.push(projectId),
    renderItems: (items: SSHKey[]) => items.map((item) => React.createElement('div', { key: item.id, 'data-card': item.id }, item.label)),
  });
  const view = await mount(render());
  const text = view.container.textContent ?? '';
  assert.match(text, /Personal · 1/);
  assert.match(text, /Freedom · 1/);
  const grids = [...view.container.querySelectorAll('.upstream-grid')];
  assert.equal(grids.length, 2, 'each section has its own container (the grid is not one cell of another grid)');
  assert.deepEqual(grids.map((grid) => [...grid.querySelectorAll('[data-card]')].map((card) => card.getAttribute('data-card'))),
    [['k-personal'], ['k-project']]);
  assert.match(text, /Personal hosts \(1\) use the project item «project key»; a personal copy cannot be made/);
  const plus = view.container.querySelector<HTMLElement>('[data-space-create="team"]');
  assert.ok(plus, 'the «+» of the project section');
  assert.equal(view.container.querySelector('[data-space-create="personal"]'), null, 'no «+» for personal (the upstream buttons)');
  await act(async () => {
    plus.click();
  });
  assert.deepEqual(created, ['team']);
  await view.unmount();
  // Freedom before migration_v1: no sections, the upstream container as it is.
  window.localStorage.removeItem(clowderProjectLocalStorageKey('team', 'migration_v1'));
  const upstream = await mount(render());
  assert.equal(upstream.container.querySelectorAll('.upstream-grid').length, 1);
  assert.doesNotMatch(upstream.container.textContent ?? '', /Personal ·/);
  await upstream.unmount();
});

test('A2d re-login form (3.6 п. 4): saving a personal key into a project host asks «Add the key to the project» / «Connect without saving»', async () => {
  setUp();
  const projectHost = vault.hosts.find((item) => item.id === 'h-project')!;
  // «Подключиться без сохранения»: null, nothing copied.
  const keysBefore = vault.keys.length;
  const withoutSaving = guardConnectionSaveKey((keyName: string) => keyName === 'projects.space.connectWithoutSave' ? 'Connect without saving' : keyName, projectHost, 'k-personal');
  await flush();
  const view = await mount(React.createElement('div'));
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne');
  assert.match(dialogText(), /Add the key to the project/);
  assert.match(dialogText(), /Connect without saving/);
  await answerDialog('cancel');
  assert.equal(await withoutSaving, null);
  assert.equal(vault.keys.length, keysBefore);
  // «Добавить ключ в проект»: the copy is made, listed, and its id is saved.
  const adding = guardConnectionSaveKey((keyName: string) => keyName, projectHost, 'k-personal');
  await flush();
  await answerDialog('confirm');
  const copy = spaces.projectCopyId('team', 'k-personal', spaces.projectItemHash('keys', key('k-personal', { label: 'my key' })));
  assert.equal(await adding, copy);
  assert.ok(listedKeys().includes(copy));
  // The project's own key and a personal host with a personal key: as they are, no window.
  assert.equal(await guardConnectionSaveKey((keyName: string) => keyName, projectHost, 'k-project'), 'k-project');
  assert.equal(await guardConnectionSaveKey((keyName: string) => keyName, vault.hosts.find((item) => item.id === 'h-personal')!, 'k-personal'), 'k-personal');
  // A personal host and the project's key: its personal copy, silently (3.7).
  assert.equal(await guardConnectionSaveKey((keyName: string) => keyName, vault.hosts.find((item) => item.id === 'h-personal')!, 'k-project'),
    spaces.copyId('personal', 'k-project'));
  assert.equal(getPendingProjectSpaceDialog(), null);
  // The hook passes the guard's id into the saved host (useTerminalAuthState.ts).
  const hook = readFileSync(new URL('./terminal/hooks/useTerminalAuthState.ts', import.meta.url), 'utf8');
  assert.match(hook, /guardConnectionSaveKey\(t, host, keyId\)/);
  await view.unmount();
});

test('A2d (3.4a): an answer that cannot keep the local item says why; «+» lists only while the list is in force', async () => {
  const view = describeTeamSyncError(new TeamSyncSkippedError('idCollision', {
    projectItems: [{ kind: 'keys', id: 'k-personal', label: 'my key' }],
    collisionPlan: { status: 'unreadableSecret', kind: 'keys', id: 'k-personal', label: 'my key' },
  }));
  assert.equal(view.kind, 'collision');
  assert.equal(view.message.key, 'teamSync.error.idCollisionCannotKeep');
  assert.deepEqual(view.message.valueLists?.reason, [{ key: 'projects.space.notice.unreadableSecret', values: { item: 'my key' } }]);
  // «+» of a section: listed at once (P4-K), but not for Freedom before migration_v1 (1.0.0 shares by reference).
  setUp();
  const env = createEnv();
  assert.equal(await guardModule.listCreatedInProject(env, { projectId: 'team', kind: 'keys', id: 'k-new' }), true);
  assert.ok(listedKeys().includes('k-new'));
  window.localStorage.removeItem(clowderProjectLocalStorageKey('team', 'migration_v1'));
  assert.equal(await guardModule.listCreatedInProject(createEnv(), { projectId: 'team', kind: 'keys', id: 'k-other' }), true);
  assert.equal(listedKeys().includes('k-other'), false, 'nothing is listed before migration_v1');
});

/** The guard's environment of this window (the hook's, without React). */
function createEnv() {
  return createWindowGuardEnvironment((keyName: string) => keyName);
}

// ---------------------------------------------------------------------------
// 1.1.1 (k1, k2): found in the owner's use of 1.1.0
// ---------------------------------------------------------------------------

const { teamSliceRulesForChannel } = await import('../application/state/projects/teamSliceRules.ts');
const { resolveLocalSyncVaultChannel } = await import('../application/state/projects/projectSyncChannels.ts');

/**
 * In the renderer the global object is the window: the storage adapter
 * announces this window's writes there. Installed for one test (the other
 * tests of this file run as before).
 */
async function withWindowAsGlobalTarget(run: () => Promise<void>) {
  const target = globalThis as unknown as Record<string, unknown>;
  const names = ['addEventListener', 'removeEventListener', 'dispatchEvent'] as const;
  const before = names.map((name) => Object.getOwnPropertyDescriptor(target, name));
  for (const name of names) installGlobal(name, (window as unknown as Record<string, (...args: unknown[]) => unknown>)[name].bind(window));
  try {
    await run();
  } finally {
    for (const view of [...mountedViews]) await view.unmount();
    names.forEach((name, index) => {
      const descriptor = before[index];
      if (descriptor) Object.defineProperty(target, name, descriptor);
      else delete target[name];
    });
  }
}

test('1.1.1 k1: a round that lists a received key moves it into the project section and the host editor picker without remount', async () => {
  await withWindowAsGlobalTarget(async () => {
    setUp();
    const LiveSections = () => {
      const snapshot = vaultStore.useVaultSnapshot();
      return React.createElement(ProjectSpaceSections, {
        kind: 'keys',
        items: snapshot.keys as SSHKey[],
        className: 'upstream-grid',
        renderItems: (items: SSHKey[]) => items.map((item) => React.createElement('div', { key: item.id, 'data-card': item.id }, item.label)),
      });
    };
    const LiveHostPanel = () => {
      const snapshot = vaultStore.useVaultSnapshot();
      return React.createElement(HostDetailsPanel, {
        ...hostPanel(host('h-project', 'Freedom'), () => {}).props,
        availableKeys: snapshot.keys as SSHKey[],
        identities: snapshot.identities as Identity[],
      });
    };
    const sections = await mount(React.createElement(LiveSections));
    const panel = await mount(React.createElement(LiveHostPanel));
    const sectionCards = () => [...sections.container.querySelectorAll('[data-space-section]')].map((section) => [
      section.getAttribute('data-space-section'),
      [...section.querySelectorAll('[data-card]')].map((card) => card.getAttribute('data-card')),
    ]);
    assert.deepEqual(sectionCards(), [['personal', ['k-personal']], ['team', ['k-project']]]);

    // The round: its vault apply brings the teammate's key first, then it lists the key (commitMembers).
    const jopa = key('k-jopa', { label: 'jopa' });
    vault.keys = [...vault.keys, jopa];
    await act(async () => {
      publish();
    });
    await flush();
    const rules = teamSliceRulesForChannel(resolveLocalSyncVaultChannel('team'));
    rules.commitMembers({ ...vaultStore.getVaultSnapshot(), hosts: vault.hosts, keys: vault.keys, identities: vault.identities } as never, {
      keys: [vault.keys[0], jopa], identities: [], proxyProfiles: [],
    } as never);
    assert.ok(listedKeys().includes('k-jopa'), 'the round listed the key');
    await flush();
    await flush();
    assert.deepEqual(sectionCards(), [['personal', ['k-personal']], ['team', ['k-project', 'k-jopa']]],
      'the received key is under the project, not under «Personal», without a restart');
    assert.match(sections.container.textContent ?? '', /Personal · 1/);
    assert.match(sections.container.textContent ?? '', /Freedom · 2/);

    // The host editor (mounted before the round): its key picker shows the key as the project's.
    const clickButton = async (text: string) => {
      const button = [...panel.container.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === text)
        ?? [...window.document.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === text);
      assert.ok(button, `the button «${text}»`);
      await act(async () => {
        button.click();
      });
      await flush();
    };
    await clickButton('Key, Certificate, Local Key File');
    await clickButton('Key');
    const search = window.document.querySelector<HTMLInputElement>('input[placeholder="Search keys..."]');
    assert.ok(search, 'the key picker');
    await act(async () => {
      search.focus();
      const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      setValue.call(search, 'jopa');
      search.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await flush();
    const options = [...window.document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"], [role="listbox"] button')]
      .map((item) => item.textContent ?? '');
    const jopaAt = options.findIndex((text) => text.includes('jopa'));
    assert.ok(jopaAt >= 0, `the picker lists the key (${JSON.stringify(options)})`);
    assert.doesNotMatch(options[jopaAt], /Personal — add to project/, 'the received key is not under the personal divider');
    // Picking it assigns it with no window (it is the project's).
    for (const keyName of ['ArrowDown', 'Enter']) {
      await act(async () => {
        search.dispatchEvent(new window.KeyboardEvent('keydown', { key: keyName, bubbles: true }));
      });
    }
    await flush();
    assert.equal(getPendingProjectSpaceDialog(), null, 'no window for the project\'s own key');
  });
  // The keys that make the views read the spaces again (and a round's other state, which does not).
  const { isProjectSpacesStorageKey } = await import('../application/state/projects/projectSpaceState.ts');
  for (const name of ['space_members_v1', 'migration_v1', 'copies_v1'] as const) {
    assert.equal(isProjectSpacesStorageKey(clowderProjectLocalStorageKey('team', name)), true, name);
  }
  assert.equal(isProjectSpacesStorageKey(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY), true);
  assert.equal(isProjectSpacesStorageKey(STORAGE_KEY_TEAM_SYNC_CONFIG), true);
  assert.equal(isProjectSpacesStorageKey('clowder_project_local_v1:pabcdefghijk2345::team_sync_config_v1'), true);
  assert.equal(isProjectSpacesStorageKey(clowderProjectLocalStorageKey('team', 'round_question_v1')), false);
  assert.equal(isProjectSpacesStorageKey(clowderProjectLocalStorageKey('team', 'meta_cache_v1')), false);
  assert.equal(isProjectSpacesStorageKey(null), false);
});

const { KeychainExportPanel } = await import('./KeychainExportPanel.tsx');
const { ToastProvider } = await import('./ui/toast.tsx');
const { useI18n } = await import('../application/i18n/I18nProvider.tsx');

// 1.1.1 (k5): «Экспорт ключа на хост» asks before the public key is uploaded (owner's decision 17-10).

type ExportResult = { code: number; stdout: string; stderr: string };

/**
 * «Экспорт ключа на хост» as KeychainManager mounts it (its `t`, the vault's lists), in a toast provider.
 * `exec`: what the server does while the public key is on the wire (default: it is added).
 */
async function mountExportPanel(input: {
  keyId: string;
  host: Host;
  onSaveHost: (host: Host) => void;
  onSaveIdentity: (identity: Identity) => void;
  exec?: () => ExportResult | Promise<ExportResult>;
}) {
  const commands: string[] = [];
  /** At each SSH command: the window then open and what was written by then. */
  const atExec: Array<{ dialog: string | null; state: string }> = [];
  let closed = 0;
  const Panel = () => {
    const { t } = useI18n();
    const snapshot = vaultStore.useVaultSnapshot();
    const exportedKey = (snapshot.keys as SSHKey[]).find((item) => item.id === input.keyId)!;
    return React.createElement(KeychainExportPanel, {
      panel: { type: 'export', key: exportedKey },
      t,
      getKeyIcon: () => null,
      getKeyTypeDisplay: () => 'ED25519',
      setShowHostSelector: () => {},
      exportHost: input.host,
      exportLocation: '.ssh',
      setExportLocation: () => {},
      exportFilename: 'authorized_keys',
      setExportFilename: () => {},
      exportAdvancedOpen: false,
      setExportAdvancedOpen: () => {},
      exportScript: 'echo $3 >> $1/$2',
      setExportScript: () => {},
      isExporting: false,
      setIsExporting: () => {},
      keys: snapshot.keys,
      identities: snapshot.identities,
      groupConfigs: [],
      execCommand: async (request: { command: string }) => {
        commands.push(request.command);
        atExec.push({ dialog: getPendingProjectSpaceDialog()?.model.kind ?? null, state: writtenState() });
        return input.exec ? input.exec() : { code: 0, stdout: '', stderr: '' };
      },
      onSaveIdentity: input.onSaveIdentity,
      onSaveHost: input.onSaveHost,
      closePanel: () => { closed += 1; },
    });
  };
  const view = await mount(React.createElement(ToastProvider, null, React.createElement(Panel)));
  const exportButton = async () => {
    const button = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === 'Export and Attach');
    assert.ok(button, 'the «Export and Attach» button');
    await act(async () => {
      button.click();
    });
    await flush();
  };
  return { view, commands, atExec, exportButton, closed: () => closed };
}

/** Everything the guard could write: the vault and every stored entry (the project lists, `copies_v1`). */
function writtenState(): string {
  const stored: Record<string, string | null> = {};
  for (let index = 0; index < window.localStorage.length; index += 1) {
    const name = window.localStorage.key(index)!;
    stored[name] = window.localStorage.getItem(name);
  }
  return JSON.stringify({ vault, stored });
}

const pageText = () => window.document.body.textContent ?? '';
const dialogButton = (answer: string) => window.document.querySelector<HTMLElement>(`[data-project-space-dialog] [data-answer="${answer}"]`)?.textContent?.trim();

/** A project host and a personal key with a public key; the host logs in with a password (the export needs a login). */
function setUpExport(extra: Partial<Vault> = {}) {
  setUp({
    hosts: [
      host('h-project', 'Freedom', { authMethod: 'password', password: 'pw' }),
      host('h-personal', 'Private', { authMethod: 'password', password: 'pw' }),
    ],
    keys: [
      key('k-project', { label: 'project key', publicKey: 'ssh-ed25519 AAAAproject' }),
      key('k-personal', { label: 'jopa', publicKey: 'ssh-ed25519 AAAAjopa' }),
    ],
    ...extra,
  });
}

const personalKeyCopy = () => spaces.projectCopyId('team', 'k-personal', spaces.projectItemHash('keys', vault.keys.find((item) => item.id === 'k-personal')!));

test('1.1.1 k5: «Export key to host» on a project host with a personal key asks 7.2 before the SSH command; «Cancel», closing and Esc do nothing at all', async () => {
  setUpExport();
  const savedHosts: Host[] = [];
  const projectHost = vault.hosts.find((item) => item.id === 'h-project')!;
  const panel = await mountExportPanel({ keyId: 'k-personal', host: projectHost, onSaveHost: (item) => savedHosts.push(item), onSaveIdentity: () => assert.fail('no identity') });
  const before = writtenState();
  await panel.exportButton();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne', 'the window 7.2 opens on the click');
  assert.deepEqual(panel.commands, [], 'asked before the public key goes to the host');
  assert.match(dialogText(), /«jopa» is personal/);
  assert.equal(dialogButton('cancel'), 'Cancel');
  assert.equal(dialogButton('exportOnly'), 'Export only, do not assign');
  assert.equal(dialogButton('confirm'), 'Add the key to the project and assign');
  assert.equal(writtenState(), before, 'nothing written while the window is open');

  // «Отмена»: no SSH command, nothing written, the panel stays open, no toast.
  await answerDialog('cancel');
  assert.deepEqual(panel.commands, []);
  assert.equal(writtenState(), before, 'the vault and the project lists are as they were');
  assert.deepEqual(savedHosts, []);
  assert.equal(panel.closed(), 0, 'the export panel stays open');
  assert.doesNotMatch(pageText(), /Public key exported|Export Failed/);

  // Closing the window (its ×) is «Отмена».
  await panel.exportButton();
  const close = window.document.querySelector<HTMLElement>('[data-project-space-dialog] button[data-dialog-close]:not([aria-hidden])');
  assert.ok(close, 'the window\'s close button');
  await act(async () => {
    close.click();
  });
  await flush();
  assert.equal(getPendingProjectSpaceDialog(), null);
  // Esc too.
  await panel.exportButton();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne');
  await act(async () => {
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await flush();
  assert.equal(getPendingProjectSpaceDialog(), null, 'Esc closed it');
  assert.deepEqual(panel.commands, [], 'never exported');
  assert.equal(writtenState(), before);
  assert.deepEqual(savedHosts, []);
  assert.equal(panel.closed(), 0);
});

test('1.1.1 k5: «Export only, do not assign» exports and writes nothing; the toast says the key was not assigned', async () => {
  setUpExport();
  const savedHosts: Host[] = [];
  const panel = await mountExportPanel({ keyId: 'k-personal', host: vault.hosts.find((item) => item.id === 'h-project')!, onSaveHost: (item) => savedHosts.push(item), onSaveIdentity: () => assert.fail('no identity') });
  const before = writtenState();
  await panel.exportButton();
  await answerDialog('exportOnly');
  assert.equal(panel.commands.length, 1, 'the public key went to the host (authorized_keys)');
  assert.deepEqual(panel.atExec, [{ dialog: null, state: before }], 'after the answer, with nothing written');
  assert.equal(writtenState(), before, 'no copy, nothing listed');
  assert.deepEqual(savedHosts, [], 'the project host never references the personal key');
  assert.match(pageText(), /Public key exported to h-project\. The key was not assigned to it\./);
  assert.equal(panel.closed(), 1);
});

test('1.1.1 k5: confirm exports first, then lists the copy in the project and assigns it to the host — or to the identity the host logs in with', async () => {
  setUpExport();
  const savedHosts: Host[] = [];
  const panel = await mountExportPanel({ keyId: 'k-personal', host: vault.hosts.find((item) => item.id === 'h-project')!, onSaveHost: (item) => savedHosts.push(item), onSaveIdentity: () => assert.fail('no identity') });
  const before = writtenState();
  await panel.exportButton();
  assert.deepEqual(panel.commands, []);
  await answerDialog('confirm');
  assert.equal(panel.commands.length, 1);
  assert.deepEqual(panel.atExec, [{ dialog: null, state: before }], 'the export ran before anything was written');
  const copy = personalKeyCopy();
  assert.ok(vault.keys.some((item) => item.id === copy), 'the copy is in the vault');
  assert.ok(listedKeys().includes(copy), 'and listed in the project');
  assert.equal(savedHosts.length, 1);
  assert.equal(savedHosts[0].id, 'h-project');
  assert.equal(savedHosts[0].identityFileId, copy, 'the host uses the project copy, never the personal key');
  assert.equal(savedHosts[0].authMethod, 'key');
  assert.match(pageText(), /Public key exported and attached to h-project/);
  assert.equal(getPendingProjectSpaceDialog(), null, 'no window after the export');
  await panel.view.unmount();

  // Through the project identity of a host: the identity gets the copy.
  setUp({
    hosts: [host('h-project', 'Freedom', { identityId: 'i-project' })],
    keys: [key('k-project', { label: 'project key' }), key('k-personal', { label: 'jopa', publicKey: 'ssh-ed25519 AAAAjopa' })],
    identities: [identity('i-project', { label: 'project login', password: 'pw' }), identity('i-personal', { label: 'my login' })],
  });
  const savedIdentities: Identity[] = [];
  const viaIdentity = await mountExportPanel({
    keyId: 'k-personal',
    host: vault.hosts[0],
    onSaveHost: () => assert.fail('the identity is updated, not the host'),
    onSaveIdentity: (item) => savedIdentities.push(item),
  });
  const identityBefore = writtenState();
  await viaIdentity.exportButton();
  assert.deepEqual(viaIdentity.commands, []);
  assert.match(dialogText(), /«jopa» is personal\. «project login» is in the project «Freedom»/);
  // «Export only, do not assign»: exported, the project identity never gets the personal key.
  await answerDialog('exportOnly');
  assert.equal(viaIdentity.commands.length, 1, 'exported');
  assert.deepEqual(savedIdentities, [], 'the project identity never references the personal key');
  assert.equal(writtenState(), identityBefore, 'no copy, nothing listed');
  assert.match(pageText(), /Public key exported to h-project\. The key was not assigned to it\./);
  // «Cancel»: nothing at all.
  await viaIdentity.exportButton();
  await answerDialog('cancel');
  assert.equal(viaIdentity.commands.length, 1, '«Cancel»: not exported again');
  assert.deepEqual(savedIdentities, []);
  assert.equal(writtenState(), identityBefore);
  // Confirm: the copy, after the export.
  await viaIdentity.exportButton();
  await answerDialog('confirm');
  assert.equal(viaIdentity.commands.length, 2);
  assert.deepEqual(viaIdentity.atExec[1], { dialog: null, state: identityBefore });
  const identityCopy = personalKeyCopy();
  assert.equal(savedIdentities.length, 1);
  assert.equal(savedIdentities[0].id, 'i-project');
  assert.equal(savedIdentities[0].keyId, identityCopy);
  assert.equal(savedIdentities[0].authMethod, 'key');
  assert.ok(listedKeys().includes(identityCopy));
});

test('1.1.1 k5: confirm and the export fails → nothing is written (no copy, no list change)', async () => {
  setUpExport();
  const savedHosts: Host[] = [];
  const panel = await mountExportPanel({
    keyId: 'k-personal',
    host: vault.hosts.find((item) => item.id === 'h-project')!,
    onSaveHost: (item) => savedHosts.push(item),
    onSaveIdentity: () => assert.fail('no identity'),
    exec: () => ({ code: 1, stdout: '', stderr: 'Permission denied' }),
  });
  const before = writtenState();
  await panel.exportButton();
  await answerDialog('confirm');
  assert.equal(panel.commands.length, 1);
  assert.equal(writtenState(), before, 'no copy in the vault, nothing listed');
  assert.equal(vault.keys.some((item) => item.id === personalKeyCopy()), false);
  assert.deepEqual(savedHosts, []);
  assert.match(pageText(), /Failed to export key: Permission denied/);
  assert.equal(panel.closed(), 0, 'the panel stays open to try again');

  // The SSH command throws (no connection): the same.
  const thrown = await mountExportPanel({
    keyId: 'k-personal',
    host: vault.hosts.find((item) => item.id === 'h-project')!,
    onSaveHost: (item) => savedHosts.push(item),
    onSaveIdentity: () => assert.fail('no identity'),
    exec: () => { throw new Error('connect ETIMEDOUT'); },
  });
  await thrown.exportButton();
  await answerDialog('confirm');
  assert.equal(writtenState(), before);
  assert.deepEqual(savedHosts, []);
  assert.match(pageText(), /Export failed: connect ETIMEDOUT/);
});

const P2 = 'pinfrastructure2';

test('1.1.1 k5: another project\'s key — both confirmations come before the SSH command; the copy is made after it', async () => {
  setUpExport({
    keys: [
      key('k-project', { label: 'project key', publicKey: 'ssh-ed25519 AAAAproject' }),
      key('k-infra', { label: 'infra deploy', publicKey: 'ssh-ed25519 AAAAinfra' }),
    ],
  });
  window.localStorage.setItem(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, JSON.stringify({
    v: 1,
    projects: [
      { id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 },
      { id: P2, uid: P2, type: 'bucket', name: 'Infra', fileName: `clowder-project-${P2}.json`, createdAt: 2 },
    ],
  }));
  window.localStorage.setItem(`clowder_project_local_v1:${P2}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
  window.localStorage.setItem(clowderProjectLocalStorageKey(P2, 'space_members_v1'), JSON.stringify({ v: 1, keys: ['k-infra'], identities: [], proxyProfiles: [] }));
  assert.equal(guardModule.isItemOfSpace(vaultStore.getVaultSnapshot() as never, readProjectSpaces(), P2 as never, 'keys', 'k-infra'), true, 'the key is Infra\'s');
  const savedHosts: Host[] = [];
  const panel = await mountExportPanel({ keyId: 'k-infra', host: vault.hosts.find((item) => item.id === 'h-project')!, onSaveHost: (item) => savedHosts.push(item), onSaveIdentity: () => assert.fail('no identity') });
  const before = writtenState();
  await panel.exportButton();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne');
  assert.match(dialogText(), /«infra deploy» is from the project «Infra»/);
  await answerDialog('confirm');
  const second = getPendingProjectSpaceDialog()?.model;
  assert.ok(second?.kind === 'addOne' && second.step === 'otherProject', 'the second confirmation (3.5, No. 53)');
  assert.match(dialogText(), /Yes, show it to the members of «Freedom»/);
  assert.deepEqual(panel.commands, [], 'still nothing exported');
  // «Отмена» of the second confirmation: nothing at all.
  await answerDialog('cancel');
  assert.deepEqual(panel.commands, []);
  assert.equal(writtenState(), before);
  assert.equal(panel.closed(), 0);

  await panel.exportButton();
  await answerDialog('confirm');
  await answerDialog('confirm');
  assert.equal(panel.commands.length, 1);
  assert.deepEqual(panel.atExec, [{ dialog: null, state: before }], 'both answered before the export, nothing written by then');
  const copy = spaces.projectCopyId('team', 'k-infra', spaces.projectItemHash('keys', vault.keys.find((item) => item.id === 'k-infra')!));
  assert.ok(listedKeys().includes(copy), 'the copy is listed in Freedom');
  assert.equal(savedHosts.length, 1);
  assert.equal(savedHosts[0].identityFileId, copy);
  assert.equal(getPendingProjectSpaceDialog(), null, 'nothing asked again after the export');
});

test('1.1.1 k5: an older copy in the project — «A copy is there already» comes before the SSH command and its answer is used after it', async () => {
  setUpExport();
  // An earlier version of «jopa» was added to Freedom (copies_v1); the key changed since, so its new copy would get another id.
  const older = key('k-jopa-old', { label: 'jopa (old)', publicKey: 'ssh-ed25519 AAAAold' });
  vault.keys = [...vault.keys, older];
  publish();
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'space_members_v1'), JSON.stringify({
    v: 1, keys: ['k-project', 'k-jopa-old'], identities: ['i-project'], proxyProfiles: [],
  }));
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'copies_v1'), JSON.stringify({ 'k-personal': ['k-jopa-old'] }));
  const savedHosts: Host[] = [];
  const panel = await mountExportPanel({ keyId: 'k-personal', host: vault.hosts.find((item) => item.id === 'h-project')!, onSaveHost: (item) => savedHosts.push(item), onSaveIdentity: () => assert.fail('no identity') });
  const before = writtenState();
  await panel.exportButton();
  await answerDialog('confirm');
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'olderCopy', 'asked before the export');
  assert.match(dialogText(), /already has a copy of «jopa»: «jopa \(old\)»/);
  assert.deepEqual(panel.commands, []);
  // Its «Отмена»: nothing at all.
  await answerDialog('cancel');
  assert.deepEqual(panel.commands, []);
  assert.equal(writtenState(), before);

  // «Use it»: after the export the host gets that copy, nothing new is made and nothing asked again.
  await panel.exportButton();
  await answerDialog('confirm');
  await answerDialog('useOlder');
  assert.equal(panel.commands.length, 1);
  assert.deepEqual(panel.atExec, [{ dialog: null, state: before }]);
  assert.equal(getPendingProjectSpaceDialog(), null, 'the answer given before is used');
  assert.equal(savedHosts.length, 1);
  assert.equal(savedHosts[0].identityFileId, 'k-jopa-old');
  assert.equal(vault.keys.some((item) => item.id === personalKeyCopy()), false, 'no new copy');
  assert.equal(writtenState(), before, 'nothing written: the copy was the project\'s already');
  await panel.view.unmount();

  // «Make a new one»: the new copy, made after the export.
  const again = await mountExportPanel({ keyId: 'k-personal', host: vault.hosts.find((item) => item.id === 'h-project')!, onSaveHost: (item) => savedHosts.push(item), onSaveIdentity: () => assert.fail('no identity') });
  await again.exportButton();
  await answerDialog('confirm');
  await answerDialog('newCopy');
  assert.deepEqual(again.atExec, [{ dialog: null, state: before }]);
  assert.equal(getPendingProjectSpaceDialog(), null);
  const copy = personalKeyCopy();
  assert.ok(listedKeys().includes(copy));
  assert.equal(savedHosts[1].identityFileId, copy);
});

test('1.1.1 k5: a question that did not come up before the export (an older copy arrived meanwhile) is asked after it; its «Cancel» reads «Do not assign»', async () => {
  setUpExport();
  const savedHosts: Host[] = [];
  const panel = await mountExportPanel({
    keyId: 'k-personal',
    host: vault.hosts.find((item) => item.id === 'h-project')!,
    onSaveHost: (item) => savedHosts.push(item),
    onSaveIdentity: () => assert.fail('no identity'),
    // Another device of the owner added an earlier version of «jopa» to Freedom; the round brought it during the export.
    exec: () => {
      vault.keys = [...vault.keys, key('k-jopa-old', { label: 'jopa (old)' })];
      publish();
      window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'space_members_v1'), JSON.stringify({
        v: 1, keys: ['k-project', 'k-jopa-old'], identities: ['i-project'], proxyProfiles: [],
      }));
      window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'copies_v1'), JSON.stringify({ 'k-personal': ['k-jopa-old'] }));
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  await panel.exportButton();
  await answerDialog('confirm');
  assert.equal(panel.commands.length, 1, 'exported');
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'olderCopy', 'the new question, after the export');
  assert.equal(dialogButton('exportOnly'), undefined);
  assert.equal(dialogButton('cancel'), 'Do not assign', 'the key is on the host already');
  assert.deepEqual(savedHosts, []);
  await answerDialog('useOlder');
  assert.equal(savedHosts.length, 1);
  assert.equal(savedHosts[0].identityFileId, 'k-jopa-old', 'the answer is used');
  assert.equal(vault.keys.some((item) => item.id === personalKeyCopy()), false);
});

const AT_REMOVED = new Date(2026, 9, 15, 12).getTime();

test('1.1.1 k5: a key removed in the project — «Removed in the project» before the SSH command; its confirm «Export only, do not assign» only exports, «Cancel» does nothing', async () => {
  setUpExport();
  // Ivan removed «jopa» (the id is personal here) in the project; this device read it (meta_cache_v1).
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'meta_cache_v1'), JSON.stringify({
    v: 1,
    meta: {
      format: 2, projectId: 'team', members: { 'device-ivan': { name: 'Иван', seenAt: 1 } }, authors: {}, changes: [],
      removed: [{ kind: 'keys', id: 'k-personal', at: AT_REMOVED, by: 'device-ivan', hash: 'a'.repeat(64) }],
    },
  }));
  const savedHosts: Host[] = [];
  const panel = await mountExportPanel({ keyId: 'k-personal', host: vault.hosts.find((item) => item.id === 'h-project')!, onSaveHost: (item) => savedHosts.push(item), onSaveIdentity: () => assert.fail('no identity') });
  const before = writtenState();
  await panel.exportButton();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'removedInProject');
  assert.match(dialogText(), /«jopa» was removed in the project «Freedom» \(Иван, 15\.10\)/);
  assert.equal(dialogButton('confirm'), 'Export only, do not assign', 'not «Remove the reference»: the host has none');
  assert.equal(dialogButton('cancel'), 'Cancel');
  assert.deepEqual(panel.commands, []);
  await answerDialog('cancel');
  assert.deepEqual(panel.commands, [], '«Cancel»: nothing exported');
  assert.equal(writtenState(), before);
  assert.equal(panel.closed(), 0);

  await panel.exportButton();
  await answerDialog('confirm');
  assert.equal(panel.commands.length, 1, 'exported');
  assert.equal(writtenState(), before, 'never added to the project again, nothing written');
  assert.deepEqual(savedHosts, []);
  assert.match(pageText(), /The key was not assigned to it/);
});

test('1.1.1 k5: no copy can be made (the secret cannot be read here) — the notice comes before the SSH command; the key is not exported, nothing written; «Export only» still exports', async () => {
  setUpExport({
    keys: [
      key('k-project', { label: 'project key', publicKey: 'ssh-ed25519 AAAAproject' }),
      // «jopa» came from another device: its private key is sealed for that device (enc:v1), its public key is readable.
      key('k-personal', { label: 'jopa', publicKey: 'ssh-ed25519 AAAAjopa', privateKey: 'enc:v1:djEwQVDWRdug3rd4g+FQA0GciphertextOfAnotherDevice==' }),
    ],
  });
  const savedHosts: Host[] = [];
  const panel = await mountExportPanel({ keyId: 'k-personal', host: vault.hosts.find((item) => item.id === 'h-project')!, onSaveHost: (item) => savedHosts.push(item), onSaveIdentity: () => assert.fail('no identity') });
  const before = writtenState();
  await panel.exportButton();
  await answerDialog('confirm');
  const notice = getPendingProjectSpaceDialog()?.model;
  assert.ok(notice?.kind === 'notice' && notice.reason === 'unreadableSecret', 'the notice says why no copy can be made');
  assert.match(dialogText(), /The secret of «jopa» cannot be read on this device: no copy was made\./);
  assert.deepEqual(panel.commands, [], 'shown before the public key goes to the host');
  await answerDialog('cancel');
  assert.equal(getPendingProjectSpaceDialog(), null);
  assert.deepEqual(panel.commands, [], 'not exported after «no copy was made»');
  assert.equal(writtenState(), before, 'nothing written');
  assert.deepEqual(savedHosts, []);
  assert.equal(panel.closed(), 0, 'the export panel stays open');
  assert.doesNotMatch(pageText(), /Public key exported|Export Failed/);

  // The way out: «Export only, do not assign».
  await panel.exportButton();
  await answerDialog('exportOnly');
  assert.equal(panel.commands.length, 1);
  assert.equal(writtenState(), before);
  assert.deepEqual(savedHosts, []);
  assert.match(pageText(), /Public key exported to h-project\. The key was not assigned to it\./);
});

test('1.1.1 k5: a personal host and a project key — no window; its personal copy only after a successful export, none after a failed one', async () => {
  setUpExport();
  const savedHosts: Host[] = [];
  let fail = true;
  const panel = await mountExportPanel({
    keyId: 'k-project',
    host: vault.hosts.find((item) => item.id === 'h-personal')!,
    onSaveHost: (item) => savedHosts.push(item),
    onSaveIdentity: () => assert.fail('no identity'),
    exec: () => (fail ? { code: 1, stdout: '', stderr: 'denied' } : { code: 0, stdout: '', stderr: '' }),
  });
  const before = writtenState();
  await panel.exportButton();
  assert.equal(getPendingProjectSpaceDialog(), null, 'no window (3.7)');
  assert.equal(panel.commands.length, 1);
  assert.equal(writtenState(), before, 'a failed export: no personal copy');
  assert.deepEqual(savedHosts, []);

  fail = false;
  await panel.exportButton();
  assert.equal(panel.commands.length, 2);
  assert.equal(panel.atExec[1].state, before, 'nothing written before the export');
  const personal = spaces.copyId('personal', 'k-project');
  assert.ok(vault.keys.some((item) => item.id === personal), 'the personal copy is made after it');
  assert.equal(listedKeys().includes(personal), false, 'and stays personal');
  assert.equal(savedHosts.length, 1);
  assert.equal(savedHosts[0].identityFileId, personal);
  assert.match(pageText(), /A personal copy of «project key» was made/);
});

test('1.1.1 k5: no project list in force (Freedom before migration_v1) — upstream: no window, the key as it is after the export; the project\'s own key — no window either', async () => {
  setUpExport();
  window.localStorage.removeItem(clowderProjectLocalStorageKey('team', 'migration_v1'));
  const legacySaved: Host[] = [];
  const projectHost = vault.hosts.find((item) => item.id === 'h-project')!;
  const legacy = await mountExportPanel({ keyId: 'k-personal', host: projectHost, onSaveHost: (item) => legacySaved.push(item), onSaveIdentity: () => {} });
  await legacy.exportButton();
  assert.equal(getPendingProjectSpaceDialog(), null);
  assert.equal(legacy.commands.length, 1);
  assert.deepEqual(legacySaved, [{ ...projectHost, identityFileId: 'k-personal', authMethod: 'key' }], 'exactly what upstream saves');
  assert.match(pageText(), /Public key exported and attached to h-project/);
  await legacy.view.unmount();

  // The list in force and the project's own key: no window, assigned after the export.
  setUpExport();
  const ownSaved: Host[] = [];
  const own = await mountExportPanel({ keyId: 'k-project', host: vault.hosts.find((item) => item.id === 'h-project')!, onSaveHost: (item) => ownSaved.push(item), onSaveIdentity: () => {} });
  const before = writtenState();
  await own.exportButton();
  assert.equal(getPendingProjectSpaceDialog(), null);
  assert.equal(own.commands.length, 1);
  assert.equal(ownSaved.length, 1);
  assert.equal(ownSaved[0].identityFileId, 'k-project');
  assert.equal(writtenState(), before);
  await own.view.unmount();

  // A personal host and a personal key: no window, the key as it is.
  setUpExport();
  const personalSaved: Host[] = [];
  const personal = await mountExportPanel({ keyId: 'k-personal', host: vault.hosts.find((item) => item.id === 'h-personal')!, onSaveHost: (item) => personalSaved.push(item), onSaveIdentity: () => {} });
  const personalBefore = writtenState();
  await personal.exportButton();
  assert.equal(getPendingProjectSpaceDialog(), null);
  assert.equal(personal.commands.length, 1);
  assert.equal(personalSaved.length, 1);
  assert.equal(personalSaved[0].identityFileId, 'k-personal');
  assert.equal(writtenState(), personalBefore, 'no copy');
});

test('1.1.1 k5: the host moved to another space or deleted while the export ran → nothing assigned, no copy', async () => {
  for (const change of ['moved', 'deleted'] as const) {
    setUpExport();
    const savedHosts: Host[] = [];
    const projectHost = vault.hosts.find((item) => item.id === 'h-project')!;
    const panel = await mountExportPanel({
      keyId: 'k-personal',
      host: projectHost,
      onSaveHost: (item) => savedHosts.push(item),
      onSaveIdentity: () => assert.fail('no identity'),
      // A round (or another window) changes the host while the key is on the wire.
      exec: () => {
        vault.hosts = change === 'moved'
          ? vault.hosts.map((item) => (item.id === 'h-project' ? { ...item, group: 'Private' } : item))
          : vault.hosts.filter((item) => item.id !== 'h-project');
        publish();
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await panel.exportButton();
    await answerDialog('confirm');
    assert.equal(panel.commands.length, 1, change);
    assert.deepEqual(savedHosts, [], `${change}: nothing assigned (never brought back)`);
    assert.equal(vault.keys.some((item) => item.id === personalKeyCopy()), false, `${change}: no copy`);
    assert.deepEqual(listedKeys(), ['k-project'], `${change}: nothing listed`);
    assert.match(pageText(), /The key was not assigned to it/);
    assert.equal(getPendingProjectSpaceDialog(), null);
    await panel.view.unmount();
  }
});

// 1.1.1 (k5) fixes: what changes during the upload is asked after it (or tells), never applied silently.

/** A removal of `id` in Freedom by Ivan, as this device read it from the project file (meta_cache_v1). */
const writeRemoval = (id: string) => window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'meta_cache_v1'), JSON.stringify({
  v: 1,
  meta: {
    format: 2, projectId: 'team', members: { 'device-ivan': { name: 'Иван', seenAt: 1 } }, authors: {}, changes: [],
    removed: [{ kind: 'keys', id, at: AT_REMOVED, by: 'device-ivan', hash: 'a'.repeat(64) }],
  },
}));

test('1.1.1 k5: no list in force at the click, and a round brings one in force during the export (Freedom\'s migration) — the window 7.2 after it, never the personal key as it is', async () => {
  for (const answer of ['cancel', 'confirm'] as const) {
    setUpExport();
    window.localStorage.removeItem(clowderProjectLocalStorageKey('team', 'migration_v1'));
    const savedHosts: Host[] = [];
    const panel = await mountExportPanel({
      keyId: 'k-personal',
      host: vault.hosts.find((item) => item.id === 'h-project')!,
      onSaveHost: (item) => savedHosts.push(item),
      onSaveIdentity: () => assert.fail('no identity'),
      exec: () => {
        window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'migration_v1'), JSON.stringify({ v: 1, at: 1, copies: 0, skipped: 0 }));
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await panel.exportButton();
    assert.deepEqual(panel.atExec.map((entry) => entry.dialog), [null], 'nothing asked before: no list was in force (upstream)');
    assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne', `${answer}: asked after the export`);
    assert.deepEqual(savedHosts, [], 'not assigned while the window is open');
    assert.equal(dialogButton('exportOnly'), undefined, 'the key is on the host already');
    assert.equal(dialogButton('confirm'), 'Add to project and assign');
    assert.equal(dialogButton('cancel'), 'Do not assign');
    await answerDialog(answer);
    if (answer === 'cancel') {
      assert.deepEqual(savedHosts, [], 'the project host never gets the personal key');
      assert.deepEqual(listedKeys(), ['k-project']);
      assert.match(pageText(), /The key was not assigned to it/);
    } else {
      assert.equal(savedHosts.length, 1);
      assert.equal(savedHosts[0].identityFileId, personalKeyCopy(), 'the project copy, made after the answer');
      assert.ok(listedKeys().includes(personalKeyCopy()));
    }
    await panel.view.unmount();
  }
});

test('1.1.1 k5: «Use it» answered before the export, and the older copy went during it — never a new copy on that answer: the window 7.2 again, after the export', async () => {
  for (const change of ['gone', 'removed'] as const) {
    for (const answer of ['cancel', 'confirm'] as const) {
      setUpExport();
      vault.keys = [...vault.keys, key('k-jopa-old', { label: 'jopa (old)', publicKey: 'ssh-ed25519 AAAAold' })];
      publish();
      window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'space_members_v1'), JSON.stringify({ v: 1, keys: ['k-project', 'k-jopa-old'], identities: ['i-project'], proxyProfiles: [] }));
      window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'copies_v1'), JSON.stringify({ 'k-personal': ['k-jopa-old'] }));
      const savedHosts: Host[] = [];
      const panel = await mountExportPanel({
        keyId: 'k-personal',
        host: vault.hosts.find((item) => item.id === 'h-project')!,
        onSaveHost: (item) => savedHosts.push(item),
        onSaveIdentity: () => assert.fail('no identity'),
        // A round takes the older copy away while the key is on the wire: deleted in the project, or removed by Ivan (A3b).
        exec: () => {
          vault.keys = vault.keys.filter((item) => item.id !== 'k-jopa-old');
          publish();
          window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'space_members_v1'), JSON.stringify({ v: 1, keys: ['k-project'], identities: ['i-project'], proxyProfiles: [] }));
          if (change === 'removed') writeRemoval('k-jopa-old');
          return { code: 0, stdout: '', stderr: '' };
        },
      });
      await panel.exportButton();
      await answerDialog('confirm');
      await answerDialog('useOlder');
      assert.equal(panel.commands.length, 1, `${change}: exported`);
      const label = `${change}, ${answer}`;
      assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne', `${label}: asked again`);
      assert.equal(dialogButton('exportOnly'), undefined, label);
      assert.equal(dialogButton('confirm'), 'Add to project and assign', label);
      assert.equal(dialogButton('cancel'), 'Do not assign', label);
      assert.equal(listedKeys().includes(personalKeyCopy()), false, `${label}: nothing listed while the window is open`);
      await answerDialog(answer);
      if (answer === 'cancel') {
        assert.deepEqual(savedHosts, [], label);
        assert.equal(vault.keys.some((item) => item.id === personalKeyCopy()), false, `${label}: no new copy`);
        assert.deepEqual(listedKeys(), ['k-project'], label);
        assert.match(pageText(), /The key was not assigned to it/);
      } else {
        assert.equal(savedHosts.length, 1, label);
        assert.equal(savedHosts[0].identityFileId, personalKeyCopy(), `${label}: the new copy, on the new answer`);
        assert.ok(listedKeys().includes(personalKeyCopy()), label);
      }
      assert.equal(getPendingProjectSpaceDialog(), null, label);
      await panel.view.unmount();
    }
  }
});

test('1.1.1 k5: the project\'s own key leaves the list during the export — the first window comes after it without «Export only»; «Do not assign» assigns nothing', async () => {
  setUpExport();
  const savedHosts: Host[] = [];
  const panel = await mountExportPanel({
    keyId: 'k-project',
    host: vault.hosts.find((item) => item.id === 'h-project')!,
    onSaveHost: (item) => savedHosts.push(item),
    onSaveIdentity: () => assert.fail('no identity'),
    exec: () => {
      window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'space_members_v1'), JSON.stringify({ v: 1, keys: [], identities: ['i-project'], proxyProfiles: [] }));
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  await panel.exportButton();
  assert.deepEqual(panel.atExec.map((entry) => entry.dialog), [null], 'no window before: the key was the project\'s');
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne');
  assert.equal(dialogButton('exportOnly'), undefined, 'no «Export only»: the key is on the host already');
  assert.equal(dialogButton('confirm'), 'Add to project and assign');
  assert.equal(dialogButton('cancel'), 'Do not assign', 'the key is on the host already');
  await answerDialog('cancel');
  assert.deepEqual(savedHosts, []);
  assert.deepEqual(listedKeys(), []);
  assert.match(pageText(), /The key was not assigned to it/);
});

test('1.1.1 k5: a removal that arrives during the export — «Removed in the project» after it only tells («OK»); nothing assigned', async () => {
  setUpExport();
  const savedHosts: Host[] = [];
  const panel = await mountExportPanel({
    keyId: 'k-personal',
    host: vault.hosts.find((item) => item.id === 'h-project')!,
    onSaveHost: (item) => savedHosts.push(item),
    onSaveIdentity: () => assert.fail('no identity'),
    exec: () => {
      writeRemoval('k-personal');
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  await panel.exportButton();
  await answerDialog('confirm');
  assert.equal(panel.commands.length, 1);
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'removedInProject', 'after the export');
  assert.match(dialogText(), /«jopa» was removed in the project «Freedom» \(Иван, 15\.10\)\. It cannot be added to the project again or assigned\./);
  assert.doesNotMatch(dialogText(), /reference/, 'the host has no reference to remove');
  assert.equal(dialogButton('confirm'), undefined, 'no «Remove the reference»');
  assert.equal(dialogButton('exportOnly'), undefined);
  assert.equal(dialogButton('cancel'), 'OK');
  await answerDialog('cancel');
  assert.deepEqual(savedHosts, []);
  assert.deepEqual(listedKeys(), ['k-project']);
  assert.match(pageText(), /The key was not assigned to it/);
});

test('1.1.1 k5: a removal that arrives while the first window is open — «Removed in the project» before the SSH command; its confirm only exports', async () => {
  setUpExport();
  const savedHosts: Host[] = [];
  const panel = await mountExportPanel({ keyId: 'k-personal', host: vault.hosts.find((item) => item.id === 'h-project')!, onSaveHost: (item) => savedHosts.push(item), onSaveIdentity: () => assert.fail('no identity') });
  await panel.exportButton();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne');
  // A round of another window reads Ivan's removal while the window is open.
  writeRemoval('k-personal');
  const before = writtenState();
  await answerDialog('confirm');
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'removedInProject', 'found by the plan, still before the export');
  assert.deepEqual(panel.commands, []);
  assert.match(dialogText(), /It cannot be added to the project again or assigned\./);
  assert.equal(dialogButton('confirm'), 'Export only, do not assign');
  await answerDialog('confirm');
  assert.equal(panel.commands.length, 1, 'exported');
  assert.equal(writtenState(), before, 'never added to the project, nothing written');
  assert.deepEqual(savedHosts, []);
  assert.match(pageText(), /The key was not assigned to it/);
});

test('1.1.1 k5: a question asked after the export, and the host deleted while it is open — nothing assigned', async () => {
  setUpExport();
  const savedHosts: Host[] = [];
  const panel = await mountExportPanel({
    keyId: 'k-personal',
    host: vault.hosts.find((item) => item.id === 'h-project')!,
    onSaveHost: (item) => savedHosts.push(item),
    onSaveIdentity: () => assert.fail('no identity'),
    // An earlier version of «jopa» arrives in Freedom during the export: «A copy is there already» after it.
    exec: () => {
      vault.keys = [...vault.keys, key('k-jopa-old', { label: 'jopa (old)' })];
      publish();
      window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'space_members_v1'), JSON.stringify({ v: 1, keys: ['k-project', 'k-jopa-old'], identities: ['i-project'], proxyProfiles: [] }));
      window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'copies_v1'), JSON.stringify({ 'k-personal': ['k-jopa-old'] }));
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  await panel.exportButton();
  await answerDialog('confirm');
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'olderCopy');
  // A round deletes the host while the window is open.
  vault.hosts = vault.hosts.filter((item) => item.id !== 'h-project');
  publish();
  await answerDialog('useOlder');
  assert.deepEqual(savedHosts, [], 'never brought back');
  assert.match(pageText(), /The key was not assigned to it/);
});

test('1.1.1 k5: the copy fails to be written after the export — the toast says the key was exported and not assigned, not that the export failed', async () => {
  setUpExport();
  vaultStore.registerVaultSnapshotActions({
    updateKeys: () => { throw new Error('vault write failed'); },
    updateIdentities: () => {},
    updateProxyProfiles: () => {},
    updateSnippets: () => {},
    updateSnippetPackages: () => {},
    updateHosts: () => {},
  } as never);
  const savedHosts: Host[] = [];
  const panel = await mountExportPanel({ keyId: 'k-personal', host: vault.hosts.find((item) => item.id === 'h-project')!, onSaveHost: (item) => savedHosts.push(item), onSaveIdentity: () => assert.fail('no identity') });
  const errors: unknown[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    await panel.exportButton();
    await answerDialog('confirm');
  } finally {
    console.error = originalError;
  }
  assert.equal(panel.commands.length, 1);
  assert.deepEqual(savedHosts, []);
  assert.match(pageText(), /Public key exported to h-project\. The key was not assigned to it\./);
  assert.doesNotMatch(pageText(), /Export failed/);
  assert.ok(errors.length > 0, 'the failure is logged');
  assert.equal(panel.closed(), 1);
});

// ---------------------------------------------------------------------------
// 1.1.1 (k3): «Где хранить» in «Сгенерировать ключ», «Импорт» and «Новая учётка»
// ---------------------------------------------------------------------------

const { default: KeychainManager } = await import('./KeychainManager.tsx');

/** The keychain as the vault view mounts it: this window's vault, the saves write it. */
async function mountKeychain() {
  const Live = () => {
    const snapshot = vaultStore.useVaultSnapshot();
    return React.createElement(KeychainManager, {
      keys: snapshot.keys as SSHKey[],
      identities: snapshot.identities as Identity[],
      hosts: snapshot.hosts as Host[],
      onSave: (item: SSHKey) => { vault.keys = [...vault.keys, item]; publish(); },
      onUpdate: () => {},
      onDelete: () => {},
      onSaveIdentity: (item: Identity) => { vault.identities = [...vault.identities.filter((entry) => entry.id !== item.id), item]; publish(); },
    });
  };
  const view = await mount(React.createElement(Live));
  const buttonByText = (text: string) => [...window.document.querySelectorAll<HTMLButtonElement>('button')]
    .find((item) => item.textContent?.trim() === text);
  const click = async (element: HTMLElement | null | undefined, what: string) => {
    assert.ok(element, what);
    await act(async () => {
      element.click();
    });
    await flush();
  };
  const type = async (element: HTMLInputElement | HTMLTextAreaElement | null | undefined, value: string, what: string) => {
    assert.ok(element, what);
    const proto = element instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value);
      element.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  };
  const field = () => window.document.querySelector<HTMLElement>('[data-where-to-store]');
  return {
    view,
    click,
    type,
    buttonByText,
    field,
    /** The space «Где хранить» shows (null: no field). */
    shown: () => field()?.getAttribute('data-where-to-store') ?? null,
    choose: async (label: string) => {
      await click(field()?.querySelector<HTMLElement>('[role="combobox"]'), 'the «Where to store» select');
      const options = [...window.document.querySelectorAll<HTMLElement>('[role="option"]')];
      assert.deepEqual(options.map((item) => item.textContent?.trim()), ['Personal', 'Freedom'], 'Personal and each project here');
      await click(options.find((item) => item.textContent?.trim() === label), `the option ${label}`);
    },
  };
}

test('1.1.1 k3: «Where to store» in «New Key»: Personal by default, a project lists the imported key there; the next dialog starts at Personal again', async () => {
  setUp();
  const ui = await mountKeychain();
  await ui.click(ui.buttonByText('New Key'), 'the «New Key» button');
  assert.equal(ui.shown(), 'personal', 'the header button creates a personal key unless a project is chosen');
  assert.match(ui.field()?.textContent ?? '', /Where to store/);
  await ui.choose('Freedom');
  assert.equal(ui.shown(), 'team');
  assert.match(ui.field()?.textContent ?? '', /Every member of the project «Freedom» will see the key/);
  await ui.type(window.document.querySelector<HTMLInputElement>('input[placeholder="Key label"]'), 'team deploy', 'the label');
  await ui.type(window.document.querySelector<HTMLTextAreaElement>('textarea[placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"]'), 'PRIVATE-team-deploy', 'the private key');
  await ui.click(ui.buttonByText('Save Key'), 'the «Save Key» button');
  const teamKey = vault.keys.find((item) => item.label === 'team deploy');
  assert.ok(teamKey, 'the key is saved');
  assert.ok(listedKeys().includes(teamKey.id), 'and listed in Freedom');
  assert.equal(getPendingProjectSpaceDialog(), null, 'created in the project: no window (as the section «+»)');

  // The next «New Key» starts at Personal: a personal key stays personal.
  await ui.click(ui.buttonByText('New Key'), 'the «New Key» button');
  assert.equal(ui.shown(), 'personal');
  await ui.type(window.document.querySelector<HTMLInputElement>('input[placeholder="Key label"]'), 'mine', 'the label');
  await ui.type(window.document.querySelector<HTMLTextAreaElement>('textarea[placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"]'), 'PRIVATE-mine', 'the private key');
  await ui.click(ui.buttonByText('Save Key'), 'the «Save Key» button');
  const mine = vault.keys.find((item) => item.label === 'mine');
  assert.ok(mine);
  assert.equal(listedKeys().includes(mine.id), false, 'the personal key is never listed in the project');
  // Chosen and then closed: the project is not kept for the next dialog.
  await ui.click(ui.buttonByText('New Key'), 'the «New Key» button');
  await ui.choose('Freedom');
  await ui.click(window.document.querySelector<HTMLElement>('svg.lucide-x')?.closest('button'), 'the panel\'s close button');
  assert.equal(ui.field(), null, 'the panel is closed');
  await ui.click(ui.buttonByText('New Key'), 'the «New Key» button');
  assert.equal(ui.shown(), 'personal', 'a closed dialog\'s choice is gone');
  await ui.view.unmount();
});

test('1.1.1 k3: «Generate Key» from a project\'s «+» starts at that project; switching to Personal keeps the key personal', async () => {
  setUp();
  let generated = 0;
  installGlobal('netcatty', {
    generateKeyPair: async () => {
      generated += 1;
      return { success: true, privateKey: `PRIVATE-generated-${generated}`, publicKey: `ssh-ed25519 AAAA${generated}` };
    },
  });
  (window as unknown as Record<string, unknown>).netcatty = (globalThis as unknown as Record<string, unknown>).netcatty;
  try {
    const ui = await mountKeychain();
    const plus = () => window.document.querySelector<HTMLElement>('[data-section="keychain-keys"] [data-space-create="team"]');
    await ui.click(plus(), 'the «+» of Freedom\'s keys');
    assert.equal(ui.shown(), 'team', 'the «+» opened the dialog: its project is chosen');
    await ui.choose('Personal');
    assert.equal(ui.shown(), 'personal');
    assert.doesNotMatch(ui.field()?.textContent ?? '', /will see/);
    await ui.type(window.document.querySelector<HTMLInputElement>('input[placeholder="Key label"]'), 'personal generated', 'the label');
    await ui.click(ui.buttonByText('Generate & Save'), 'the «Generate & Save» button');
    await flush();
    const personal = vault.keys.find((item) => item.label === 'personal generated');
    assert.ok(personal, 'the key is generated and saved');
    assert.equal(listedKeys().includes(personal.id), false, 'Personal chosen: not listed, though the «+» was the project\'s');

    await ui.click(plus(), 'the «+» of Freedom\'s keys');
    assert.equal(ui.shown(), 'team');
    await ui.type(window.document.querySelector<HTMLInputElement>('input[placeholder="Key label"]'), 'team generated', 'the label');
    await ui.click(ui.buttonByText('Generate & Save'), 'the «Generate & Save» button');
    await flush();
    const teamKey = vault.keys.find((item) => item.label === 'team generated');
    assert.ok(teamKey);
    assert.ok(listedKeys().includes(teamKey.id), 'the project kept: listed as by the «+»');
    await ui.view.unmount();
  } finally {
    delete (globalThis as unknown as Record<string, unknown>).netcatty;
    delete (window as unknown as Record<string, unknown>).netcatty;
  }
});

test('1.1.1 k3: «Where to store» in «New Identity» lists it in the chosen project; no project list in force → no field (upstream)', async () => {
  setUp();
  const ui = await mountKeychain();
  await ui.click(ui.buttonByText('New Identity'), 'the «New Identity» button');
  assert.equal(ui.shown(), 'personal');
  await ui.choose('Freedom');
  assert.match(ui.field()?.textContent ?? '', /Every member of the project «Freedom» will see the identity/);
  await ui.type(window.document.querySelector<HTMLInputElement>('input[placeholder="Label"]'), 'team login', 'the label');
  await ui.type(window.document.querySelector<HTMLInputElement>('input[placeholder="Username"]'), 'deploy', 'the username');
  await ui.click(ui.buttonByText('Save'), 'the «Save» button');
  await flush();
  const saved = vault.identities.find((item) => item.label === 'team login');
  assert.ok(saved, 'the identity is saved');
  const listedIdentities = JSON.parse(window.localStorage.getItem(clowderProjectLocalStorageKey('team', 'space_members_v1')) ?? '{}').identities as string[];
  assert.ok(listedIdentities.includes(saved.id), 'and listed in Freedom');
  // Editing an identity has no field (its space is where it is).
  const card = [...window.document.querySelectorAll<HTMLElement>('[data-identity-id]')].find((item) => item.textContent?.includes('my login'));
  await ui.click(card, 'the personal identity\'s card');
  assert.equal(ui.field(), null, 'no «Where to store» when editing');
  await ui.view.unmount();

  // Freedom before migration_v1 (1.0.0): the dialogs as upstream.
  window.localStorage.removeItem(clowderProjectLocalStorageKey('team', 'migration_v1'));
  const legacy = await mountKeychain();
  await legacy.click(legacy.buttonByText('New Key'), 'the «New Key» button');
  assert.equal(legacy.field(), null, 'no «Where to store» before the list is in force');
  await legacy.click(legacy.buttonByText('New Identity'), 'the «New Identity» button');
  assert.equal(legacy.field(), null);
  await legacy.view.unmount();
});

// ---------------------------------------------------------------------------
// 1.1.1 k4: a picker names the space of each item, not the first other one's
// ---------------------------------------------------------------------------

/**
 * Freedom and «Infra» both in force; the vault puts an Infra key between two
 * of Freedom's, and has a personal key and identity.
 */
function setUpTwoProjectSpaces() {
  setUp({
    keys: [
      key('k-fr-1', { label: 'fr-key-1' }),
      key('k-infra', { label: 'infra-key' }),
      key('k-personal', { label: 'my-key' }),
      key('k-fr-2', { label: 'fr-key-2' }),
    ],
    identities: [
      identity('i-project', { label: 'project login' }),
      identity('i-infra', { label: 'infra login' }),
      identity('i-personal', { label: 'my login' }),
    ],
  });
  window.localStorage.setItem(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, JSON.stringify({
    v: 1,
    projects: [
      { id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 },
      { id: P2, uid: P2, type: 'bucket', name: 'Infra', fileName: `clowder-project-${P2}.json`, createdAt: 2 },
    ],
  }));
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'space_members_v1'), JSON.stringify({
    v: 1, keys: ['k-fr-1', 'k-fr-2'], identities: ['i-project'], proxyProfiles: [],
  }));
  window.localStorage.setItem(`clowder_project_local_v1:${P2}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
  window.localStorage.setItem(clowderProjectLocalStorageKey(P2, 'space_members_v1'), JSON.stringify({
    v: 1, keys: ['k-infra'], identities: ['i-infra'], proxyProfiles: [],
  }));
}

/** The options of the open picker whose search field is `placeholder`, after typing `text`. */
async function pickerOptions(placeholder: string, text: string): Promise<string[]> {
  const input = window.document.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`);
  assert.ok(input, `the picker «${placeholder}»`);
  await act(async () => {
    input.focus();
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(input, text);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await flush();
  return [...window.document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"], [role="listbox"] button')]
    .map((item) => item.textContent ?? '');
}

const optionOf = (options: string[], label: string) => {
  const found = options.find((text) => text.startsWith(label));
  assert.ok(found !== undefined, `the option «${label}» (${JSON.stringify(options)})`);
  return found;
};

async function clickByText(text: string) {
  const button = [...window.document.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === text);
  assert.ok(button, `the button «${text}»`);
  await act(async () => {
    button.click();
  });
  await flush();
}

/** The host editor's username suggestions: the text of the list and its divider headings. */
async function identitySuggestions() {
  const username = [...window.document.querySelectorAll<HTMLInputElement>('input')].find((input) => /user/i.test(input.placeholder));
  assert.ok(username, 'the username field');
  await act(async () => {
    username.focus();
    username.dispatchEvent(new window.FocusEvent('focus', { bubbles: true }));
    username.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
  });
  await flush();
  return {
    text: window.document.body.textContent ?? '',
    headings: [...window.document.querySelectorAll<HTMLElement>('[data-space-divider]')].map((item) => item.textContent ?? ''),
  };
}

const ofFreedom = 'Project «Freedom» — a personal copy is made';
const ofInfra = 'Project «Infra» — a personal copy is made';

test('1.1.1 k4: a personal host\'s pickers — keys and identities of two projects each name their own project, grouped by project', async () => {
  setUpTwoProjectSpaces();
  const view = await mount(hostPanel(host('h-personal', 'Private', { username: '' }), () => {}));
  // The username suggestions: a heading per project, each above its own identity.
  const list = await identitySuggestions();
  assert.deepEqual(list.headings, [ofFreedom, ofInfra], 'one heading per project, each naming it');
  const at = (text: string) => list.text.indexOf(text);
  assert.ok(at('my login') >= 0 && at('my login') < at(ofFreedom), 'the personal identity first');
  assert.ok(at(ofFreedom) < at('project login') && at('project login') < at(ofInfra) && at(ofInfra) < at('infra login'),
    `Freedom's identity under «${ofFreedom}», Infra's under «${ofInfra}» (${list.text.slice(0, 400)})`);
  await view.unmount();

  // The key picker: every key of another project says which project it is from.
  const keyView = await mount(hostPanel(host('h-personal', 'Private'), () => {}));
  await clickByText('Key, Certificate, Local Key File');
  await clickByText('Key');
  const options = await pickerOptions('Search keys...', 'key');
  assert.deepEqual(options.map((text) => text.split(/Project|ED25519/)[0]), ['my-key', 'fr-key-1', 'fr-key-2', 'infra-key'],
    'the personal key first, then Freedom\'s, then Infra\'s');
  assert.doesNotMatch(optionOf(options, 'my-key'), /Project/);
  assert.match(optionOf(options, 'fr-key-1'), new RegExp(ofFreedom));
  assert.match(optionOf(options, 'fr-key-2'), new RegExp(ofFreedom));
  assert.match(optionOf(options, 'infra-key'), new RegExp(ofInfra), 'Infra\'s key names Infra');
  assert.doesNotMatch(optionOf(options, 'infra-key'), /Freedom/, 'not the first other key\'s project');
  await keyView.unmount();

  // A personal identity's key picker (the keychain) labels the same way.
  let draft: Partial<Identity> = { label: 'new', username: 'deploy', authMethod: 'key' };
  const Panel = () => {
    const [state, setState] = React.useState(draft);
    draft = state;
    return React.createElement(IdentityPanel, {
      draftIdentity: state, setDraftIdentity: setState, keys: vault.keys, showPassphrase: false, setShowPassphrase: () => {}, isNew: true, onSave: () => {}, spaceId: 'personal',
    });
  };
  const panel = await mount(React.createElement(Panel));
  await clickByText('Key, Certificate, Local Key File');
  await clickByText('Key');
  const identityKeys = await pickerOptions('Search keys...', 'key');
  assert.match(optionOf(identityKeys, 'fr-key-2'), new RegExp(ofFreedom));
  assert.match(optionOf(identityKeys, 'infra-key'), new RegExp(ofInfra));
  await panel.unmount();

  // The guard: one label per item, aligned with the items.
  const order = orderThroughGuard('personal', 'keys', vault.keys);
  assert.deepEqual(order.items.map((item: SSHKey) => item.id), ['k-personal', 'k-fr-1', 'k-fr-2', 'k-infra']);
  assert.equal(order.foreignFrom, 1);
  assert.deepEqual(order.labels, [null, ofFreedom, ofFreedom, ofInfra]);
});

test('1.1.1 k4: a project host\'s pickers — a personal key and another project\'s key get two different labels', async () => {
  setUpTwoProjectSpaces();
  const view = await mount(hostPanel(host('h-project', 'Freedom', { username: '' }), () => {}));
  const list = await identitySuggestions();
  assert.deepEqual(list.headings, ['Project «Infra» — copy here', 'Personal — add to project'], 'a heading per space');
  const at = (text: string) => list.text.indexOf(text);
  assert.ok(at('project login') < at('Project «Infra» — copy here') && at('Project «Infra» — copy here') < at('infra login')
    && at('infra login') < at('Personal — add to project') && at('Personal — add to project') < at('my login'),
  `each identity under the heading of its own space (${list.text.slice(0, 400)})`);
  await view.unmount();

  const keyView = await mount(hostPanel(host('h-project', 'Freedom'), () => {}));
  await clickByText('Key, Certificate, Local Key File');
  await clickByText('Key');
  const options = await pickerOptions('Search keys...', 'key');
  assert.deepEqual(options.map((text) => text.split(/Project|Personal|ED25519/)[0]), ['fr-key-1', 'fr-key-2', 'infra-key', 'my-key'],
    'Freedom\'s keys first, then the others grouped by space');
  assert.doesNotMatch(optionOf(options, 'fr-key-1'), /Project «|Personal —/);
  assert.match(optionOf(options, 'infra-key'), /Project «Infra» — copy here/);
  assert.match(optionOf(options, 'my-key'), /Personal — add to project/);
  assert.doesNotMatch(optionOf(options, 'my-key'), /Infra/, 'the personal key is not labelled with Infra');
  await keyView.unmount();

  // The group editor of Freedom: its identity suggest picker (in v1.2.4, IdentitySuggestInput with per-space dividers).
  const group = await mount(React.createElement(GroupDetailsPanel, {
    groupPath: 'Freedom',
    config: { path: 'Freedom', protocol: 'ssh' },
    availableKeys: vault.keys,
    identities: vault.identities,
    proxyProfiles: [],
    allHosts: vault.hosts,
    groups: ['Freedom', 'Private'],
    terminalThemeId: 'default',
    terminalFontSize: 14,
    onSave: () => {},
    onCancel: () => {},
  }));
  const groupList = await identitySuggestions();
  assert.deepEqual(groupList.headings, ['Project «Infra» — copy here', 'Personal — add to project'], 'a heading per space in group editor');
  const groupAt = (text: string) => groupList.text.indexOf(text);
  assert.ok(
    groupAt('project login') < groupAt('Project «Infra» — copy here')
      && groupAt('Project «Infra» — copy here') < groupAt('infra login')
      && groupAt('infra login') < groupAt('Personal — add to project')
      && groupAt('Personal — add to project') < groupAt('my login'),
    `group editor lists each identity under its own space heading (${groupList.text.slice(0, 400)})`,
  );
  await group.unmount();

  // A proxy profile of Freedom: its identity select.
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'space_members_v1'), JSON.stringify({
    v: 1, keys: ['k-fr-1', 'k-fr-2'], identities: ['i-project'], proxyProfiles: ['px-fr'],
  }));
  const proxies = await mount(React.createElement(ProxyProfilesManager, {
    proxyProfiles: [{ id: 'px-fr', label: 'fr-proxy', config: { type: 'http', host: 'proxy.example', port: 3128 }, createdAt: 1 }],
    hosts: [],
    groupConfigs: [],
    identities: vault.identities,
    onUpdateProxyProfiles: () => {},
    onUpdateHosts: () => {},
    onUpdateGroupConfigs: () => {},
  }));
  const card = [...window.document.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.getAttribute('aria-label')?.startsWith('fr-proxy'));
  assert.ok(card, 'the proxy profile card');
  await act(async () => {
    card.click();
  });
  await flush();
  const select = window.document.querySelector<HTMLElement>('[role="combobox"][aria-label="Keychain identity"]');
  assert.ok(select, 'the identity select of the profile');
  await act(async () => {
    select.click();
  });
  await flush();
  const proxyOptions = [...window.document.querySelectorAll<HTMLElement>('[role="option"]')].map((item) => item.textContent?.trim() ?? '');
  assert.equal(optionOf(proxyOptions, 'project login'), 'project login');
  assert.equal(optionOf(proxyOptions, 'infra login'), 'infra login · Project «Infra» — copy here');
  assert.equal(optionOf(proxyOptions, 'my login'), 'my login · Personal — add to project');
  await proxies.unmount();

  const order = orderThroughGuard('team', 'keys', vault.keys);
  assert.deepEqual(order.items.map((item: SSHKey) => item.id), ['k-fr-1', 'k-fr-2', 'k-infra', 'k-personal']);
  assert.equal(order.foreignFrom, 2);
  assert.deepEqual(order.labels, [null, null, 'Project «Infra» — copy here', 'Personal — add to project']);
});

test('companion RDP/VNC picker orders project identities first, guards cross-space pick, and rolls back on cancel', async () => {
  setUp({
    identities: [
      identity('i-personal', { label: 'my login', password: 'pw-personal', domain: 'HOME' }),
      identity('i-project', { label: 'project login', password: 'pw-project', domain: 'CORP' }),
    ],
  });
  const saved: Host[] = [];
  const LiveHostPanel = () => {
    const snapshot = vaultStore.useVaultSnapshot();
    return React.createElement(HostDetailsPanel, {
      ...hostPanel(host('h-project', 'Freedom', {
        rdpConfig: { enabled: true, port: 3389, useHostCredentials: false },
      }), (item) => saved.push(item)).props,
      availableKeys: snapshot.keys as SSHKey[],
      identities: snapshot.identities as Identity[],
    });
  };
  const view = await mount(React.createElement(LiveHostPanel));

  // Switch to companion RDP tab
  const rdpTab = view.container.querySelector<HTMLButtonElement>('button[data-primary-protocol="rdp"]');
  assert.ok(rdpTab, 'RDP tab');
  await act(async () => { rdpTab.click(); });
  await flush();

  // Enter manual RDP username & password draft before picking a foreign identity
  const rdpUser = [...view.container.querySelectorAll<HTMLInputElement>('input')].find(
    (input) => /DOMAIN|user/i.test(input.placeholder),
  );
  const rdpPassword = view.container.querySelector<HTMLInputElement>('input[type="password"]');
  const rdpDomain = [...view.container.querySelectorAll<HTMLInputElement>('input')].find(
    (input) => /CORP|domain/i.test(input.placeholder),
  );
  assert.ok(rdpUser && rdpPassword && rdpDomain, 'companion RDP credential fields');
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(rdpPassword, 'draft-secret');
    rdpPassword.dispatchEvent(new window.Event('input', { bubbles: true }));
    rdpUser.focus();
    rdpUser.dispatchEvent(new window.FocusEvent('focus', { bubbles: true }));
    rdpUser.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
  });
  await flush();

  // Ordered: project login first, then personal divider (with [overflow-wrap:anywhere]), then my login
  const divider = window.document.querySelector<HTMLElement>('[data-space-divider]');
  assert.ok(divider, 'space divider rendered in companion RDP picker');
  assert.match(divider.className, /\[overflow-wrap:anywhere\]/);
  const bodyText = window.document.body.textContent ?? '';
  assert.ok(
    bodyText.indexOf('project login') >= 0
      && bodyText.indexOf('project login') < bodyText.indexOf('Personal — add to project')
      && bodyText.indexOf('Personal — add to project') < bodyText.indexOf('my login'),
    'project identity listed before personal divider in companion RDP picker',
  );

  // Pick personal identity -> opens addOne dialog; cancel must preserve draft and leave domain empty!
  const personalBtn = [...window.document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.includes('my login'),
  );
  assert.ok(personalBtn);
  await act(async () => {
    personalBtn.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  });
  await flush();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne');
  await answerDialog('cancel');
  assert.equal(rdpPassword.value, 'draft-secret', 'cancel preserves manual RDP password draft');
  assert.equal(rdpDomain.value, '', 'cancel does not mutate RDP domain');

  // Pick personal identity again and confirm -> assigns project copy & sets domain
  await act(async () => {
    rdpUser.focus();
    rdpUser.dispatchEvent(new window.FocusEvent('focus', { bubbles: true }));
    rdpUser.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
  });
  await flush();
  const personalBtnAgain = [...window.document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.includes('my login'),
  );
  assert.ok(personalBtnAgain);
  await act(async () => {
    personalBtnAgain.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  });
  await flush();
  await answerDialog('confirm');

  const saveBtn = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Save');
  assert.ok(saveBtn);
  await act(async () => { saveBtn.click(); });
  await flush();
  const expectedCopy = spaces.projectCopyId(
    'team',
    'i-personal',
    spaces.projectItemHash('identities', identity('i-personal', { label: 'my login', password: 'pw-personal', domain: 'HOME' })),
  );
  assert.equal(saved.length, 1);
  assert.equal(saved[0].rdpConfig?.identityId, expectedCopy, 'companion RDP uses project copy, never personal identity');
  assert.equal(saved[0].rdpConfig?.domain, 'HOME');
  await view.unmount();
});

test('standalone RDP identity pick does not mutate form.rdpConfig.domain when cross-space dialog is cancelled', async () => {
  setUp({
    identities: [
      identity('i-personal', { label: 'my rdp', password: 'pw', domain: 'HOME' }),
      identity('i-project', { label: 'proj rdp', password: 'pw', domain: 'CORP' }),
    ],
  });
  const view = await mount(hostPanel(host('h-rdp', 'Freedom', { protocol: 'rdp', port: 3389, username: '' }), () => {}));
  const userInput = [...view.container.querySelectorAll<HTMLInputElement>('input')].find(
    (input) => /DOMAIN|user/i.test(input.placeholder),
  );
  const domainInput = [...view.container.querySelectorAll<HTMLInputElement>('input')].find(
    (input) => /CORP|domain/i.test(input.placeholder),
  );
  assert.ok(userInput && domainInput, 'standalone RDP username and domain inputs');
  await act(async () => {
    userInput.focus();
    userInput.dispatchEvent(new window.FocusEvent('focus', { bubbles: true }));
    userInput.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
  });
  await flush();
  const personalBtn = [...window.document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.includes('my rdp'),
  );
  assert.ok(personalBtn);
  await act(async () => {
    personalBtn.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  });
  await flush();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne');
  assert.equal(domainInput.value, '', 'domain stays empty while dialog is open');
  await answerDialog('cancel');
  assert.equal(domainInput.value, '', 'domain remains unchanged after cancel');
  await view.unmount();
});

test('host editor manual companion RDP draft creates identity only after spaceGuard confirms and respects listCreated failure', async () => {
  setUp();
  const saved: Host[] = [];
  const created: Identity[] = [];
  const onCreateIdentity = (item: Identity) => {
    created.push(item);
    vault.identities = [...vault.identities, item];
    publish();
  };
  // Project host has a foreign telnetIdentityId so spaceGuard.save opens addAll dialog!
  const view = await mount(React.createElement(HostDetailsPanel, {
    ...hostPanel(host('h-project', 'Freedom', {
      telnetIdentityId: 'i-personal',
      rdpConfig: { enabled: true, port: 3389, useHostCredentials: false },
    }), (item) => saved.push(item)).props,
    onCreateIdentity,
  }));
  const rdpTab = view.container.querySelector<HTMLButtonElement>('button[data-primary-protocol="rdp"]');
  assert.ok(rdpTab);
  await act(async () => { rdpTab.click(); });
  await flush();
  const rdpPassword = view.container.querySelector<HTMLInputElement>('input[type="password"]');
  assert.ok(rdpPassword);
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(rdpPassword, 'companion-rdp-secret');
    rdpPassword.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await flush();

  const clickSaveBtn = async () => {
    const saveBtn = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Save');
    assert.ok(saveBtn);
    await act(async () => { saveBtn.click(); });
    await flush();
  };

  await clickSaveBtn();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addAll');
  const model = getPendingProjectSpaceDialog()?.model as { items: Array<{ id: string }> };
  assert.deepEqual(model.items.map((i) => i.id), ['i-personal'], 'new companion identity is not flagged as foreign');
  assert.equal(created.length, 0, 'no personal identity created before confirmation');

  // Cancel -> zero orphaned identities!
  await answerDialog('cancel');
  assert.equal(created.length, 0, 'cancel leaves zero created identities');
  assert.equal(saved.length, 0, 'cancel does not save host');

  // Confirm -> identity is listed in Freedom and created post-confirmation!
  await clickSaveBtn();
  await answerDialog('confirm');
  assert.equal(created.length, 1);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].rdpConfig?.identityId, created[0].id);
  const listedIds = JSON.parse(window.localStorage.getItem(clowderProjectLocalStorageKey('team', 'space_members_v1')) ?? '{}').identities as string[];
  assert.ok(listedIds.includes(created[0].id), 'companion identity is listed in Freedom');
  await view.unmount();

  // Storage-full failure on listCreated must abort cleanly (no identity created, no onSave)!
  setUp();
  const savedOnFull: Host[] = [];
  const createdOnFull: Identity[] = [];
  const fullView = await mount(React.createElement(HostDetailsPanel, {
    ...hostPanel(host('h-project', 'Freedom', {
      rdpConfig: { enabled: true, port: 3389, useHostCredentials: false },
    }), (item) => savedOnFull.push(item)).props,
    onCreateIdentity: (item: Identity) => { createdOnFull.push(item); },
  }));
  const fullRdpTab = fullView.container.querySelector<HTMLButtonElement>('button[data-primary-protocol="rdp"]');
  assert.ok(fullRdpTab);
  await act(async () => { fullRdpTab.click(); });
  await flush();
  const fullRdpPassword = fullView.container.querySelector<HTMLInputElement>('input[type="password"]');
  assert.ok(fullRdpPassword);
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(fullRdpPassword, 'storage-full-secret');
    fullRdpPassword.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await flush();
  const origSetItem = window.Storage.prototype.setItem;
  window.Storage.prototype.setItem = () => { throw new DOMException('Storage full', 'QuotaExceededError'); };
  try {
    const saveBtn = [...fullView.container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Save');
    assert.ok(saveBtn);
    await act(async () => { saveBtn.click(); });
    await flush();
    assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'notice');
    await answerDialog('cancel');
  } finally {
    window.Storage.prototype.setItem = origSetItem;
  }
  assert.equal(createdOnFull.length, 0, 'storageFull aborts before creating identity');
  assert.equal(savedOnFull.length, 0, 'storageFull aborts before saving host');
  await fullView.unmount();
});

test('group editor: cancel rollback preserves SSH authMethod/picker & RDP manual draft, and defers manual RDP identity until spaceGuard confirms', async () => {
  setUp({
    keys: [key('k-project', { label: 'project key' }), key('k-personal', { label: 'my key' })],
    identities: [
      identity('i-project', { label: 'project login', password: 'pw1' }),
      identity('i-personal', { label: 'my login', password: 'pw2', domain: 'HOME' }),
    ],
  });
  const saved: Array<{ authMethod?: string; rdpConfig?: { identityId?: string } }> = [];
  const created: Identity[] = [];
  const view = await mount(React.createElement(GroupDetailsPanel, {
    groupPath: 'Freedom',
    config: { path: 'Freedom', protocol: 'ssh', identityFileId: undefined, telnetIdentityId: 'i-personal', rdpConfig: { enabled: true } },
    availableKeys: vault.keys,
    identities: vault.identities,
    onCreateIdentity: (item: Identity) => {
      created.push(item);
      vault.identities = [...vault.identities, item];
      publish();
    },
    proxyProfiles: [],
    allHosts: vault.hosts,
    groups: ['Freedom', 'Private'],
    terminalThemeId: 'default',
    terminalFontSize: 14,
    onSave: (cfg) => { saved.push(cfg as never); },
    onCancel: () => {},
  }));

  // 1. Cancel cross-space SSH key pick -> picker stays open & authMethod stays auto (not mutated to key)!
  const clickBtn = async (text: string) => {
    const btn = [...window.document.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === text);
    assert.ok(btn, `button «${text}»`);
    await act(async () => { btn.click(); });
    await flush();
  };
  await clickBtn('Key, Certificate, Local Key File');
  await clickBtn('Key');
  const search = window.document.querySelector<HTMLInputElement>('input[placeholder="Search keys..."]');
  assert.ok(search, 'group key picker');
  await act(async () => {
    search.focus();
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(search, 'my key');
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await flush();
  for (const keyName of ['ArrowDown', 'Enter']) {
    await act(async () => {
      search.dispatchEvent(new window.KeyboardEvent('keydown', { key: keyName, bubbles: true }));
    });
  }
  await flush();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne');
  assert.ok(window.document.querySelector('input[placeholder="Search keys..."]'), 'key picker stays open while dialog is pending');
  await answerDialog('cancel');
  assert.ok(window.document.querySelector('input[placeholder="Search keys..."]'), 'key picker stays open after cancel');
  const authCombobox = view.container.querySelector<HTMLElement>('[role="combobox"][aria-label="Login method"]');
  assert.match(authCombobox?.textContent ?? '', /Automatic/, 'authMethod was not mutated to Key on cancel');

  // 2. Switch to RDP tab, enter manual password draft, pick personal identity -> cancel keeps manual draft!
  const rdpTab = view.container.querySelector<HTMLButtonElement>('button[data-group-protocol="rdp"]');
  assert.ok(rdpTab);
  await act(async () => { rdpTab.click(); });
  await flush();
  const rdpUser = [...view.container.querySelectorAll<HTMLInputElement>('input')].find(
    (input) => /DOMAIN|user/i.test(input.placeholder),
  );
  const rdpPassword = view.container.querySelector<HTMLInputElement>('input[type="password"]');
  assert.ok(rdpUser && rdpPassword);
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(rdpPassword, 'group-rdp-secret');
    rdpPassword.dispatchEvent(new window.Event('input', { bubbles: true }));
    rdpUser.focus();
    rdpUser.dispatchEvent(new window.FocusEvent('focus', { bubbles: true }));
    rdpUser.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
  });
  await flush();
  const personalIdentityBtn = [...window.document.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.includes('my login'),
  );
  assert.ok(personalIdentityBtn);
  await act(async () => {
    personalIdentityBtn.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  });
  await flush();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addOne');
  await answerDialog('cancel');
  assert.equal(rdpPassword.value, 'group-rdp-secret', 'cancel preserves group manual RDP password draft');

  // 3. Save group -> addAll dialog opens (for telnetIdentityId: i-personal); cancel creates zero identities, confirm lists & creates post-confirmation!
  const clickSave = async () => {
    const btn = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Save');
    assert.ok(btn);
    await act(async () => { btn.click(); });
    await flush();
  };
  await clickSave();
  assert.equal(getPendingProjectSpaceDialog()?.model.kind, 'addAll');
  assert.equal(created.length, 0, 'no identity created before save confirmation');
  await answerDialog('cancel');
  assert.equal(created.length, 0, 'cancel creates zero identities');
  assert.equal(saved.length, 0);

  await clickSave();
  await answerDialog('confirm');
  assert.equal(created.length, 1);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].authMethod, undefined, 'cancelled SSH key pick never leaked authMethod into saved config');
  assert.equal(saved[0].rdpConfig?.identityId, created[0].id);
  const listedIds = JSON.parse(window.localStorage.getItem(clowderProjectLocalStorageKey('team', 'space_members_v1')) ?? '{}').identities as string[];
  assert.ok(listedIds.includes(created[0].id), 'created group RDP identity is listed in Freedom');
  await view.unmount();
});

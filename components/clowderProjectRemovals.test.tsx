/**
 * The interface of the removal in the project (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.13, 7.2, 7.3, 10.2 A3b): the window
 * «Удалить у всех» with its cascade and journal entry (the real window
 * environment and dialog host), the window «Ключ удалён в проекте» (only
 * «Снять ссылку»), the notices of a round, the N5 line of the join
 * question, and the keychain / proxy profiles «Удалить» routed to it.
 * Freedom after migration_v1 lists one key and one identity; the vault
 * also has personal ones.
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
installGlobal('dispatchEvent', window.dispatchEvent.bind(window));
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
const { I18nProvider, useI18n } = await import('../application/i18n/I18nProvider.tsx');
const { TooltipProvider } = await import('./ui/tooltip.tsx');
const { toast } = await import('./ui/toast.tsx');
const { ProjectSpaceDialogHost, describeRemovalNotice, describeSpaceDialog, useProjectRemovalNoticeToasts } = await import('./projects/ProjectSpaceDialogs.tsx');
const { createWindowGuardEnvironment } = await import('./projects/useProjectSpaceGuard.tsx');
const { TeamSyncStatusCard } = await import('./cloud-sync/TeamSyncSections.tsx');
const vaultStore = await import('../application/state/vaultSnapshotStore.ts');
const guardModule = await import('../application/state/projects/projectSpaceGuard.ts');
const removals = await import('../application/state/projects/projectRemovals.ts');
const { describeTeamSyncError } = await import('../application/state/teamSyncView.ts');
const { TeamSyncSkippedError } = await import('../application/state/teamSyncRound.ts');
const { CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, clowderProjectLocalStorageKey } = await import('../domain/clowderProjects.ts');
const storageKeys = await import('../infrastructure/config/storageKeys.ts');
const spaces = await import('../domain/projectSpaces.ts');

import type { GroupConfig, Host, Identity, ProxyProfile, SSHKey } from '../domain/models.ts';

type Translate = (key: string, values?: Record<string, string | number>) => string;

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
  proxyProfiles: ProxyProfile[];
  groupConfigs: GroupConfig[];
}
let vault: Vault;
/** False: the next writes do not reach the storage (it is full). */
let storageWorks = true;

function publish() {
  vaultStore.publishVaultSnapshot({
    ...vaultStore.EMPTY_VAULT_SNAPSHOT,
    isVaultInitialized: true,
    hosts: vault.hosts,
    keys: vault.keys,
    identities: vault.identities,
    proxyProfiles: vault.proxyProfiles,
    groupConfigs: vault.groupConfigs,
    customGroups: ['Freedom', 'Private'],
  });
}
const persist = (storageKey: string, value: unknown) => {
  if (storageWorks) window.localStorage.setItem(storageKey, JSON.stringify(value));
};

const AT = new Date(2026, 9, 15, 12).getTime();

function setUp(extra: Partial<Vault> = {}) {
  window.localStorage.clear();
  storageWorks = true;
  window.localStorage.setItem(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, JSON.stringify({
    v: 1,
    projects: [{ id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 }],
  }));
  window.localStorage.setItem(storageKeys.STORAGE_KEY_TEAM_SYNC_CONFIG, JSON.stringify({ groupPath: 'Freedom', joinDisabled: false }));
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'migration_v1'), JSON.stringify({ v: 1, at: 1, copies: 0, skipped: 0 }));
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'space_members_v1'), JSON.stringify({
    v: 1, keys: ['k-project'], identities: ['i-project'], proxyProfiles: [],
  }));
  vault = {
    hosts: [
      host('h-project', 'Freedom', { identityFileId: 'k-project' }),
      host('h-other', 'Freedom'),
      host('h-personal', 'Private', { identityFileId: 'k-project' }),
    ],
    keys: [key('k-project', { label: 'project key' }), key('k-personal', { label: 'my key' })],
    identities: [identity('i-project', { label: 'project login' }), identity('i-personal', { label: 'my login' })],
    proxyProfiles: [],
    groupConfigs: [],
    ...extra,
  };
  for (const [storageKey, value] of [[storageKeys.STORAGE_KEY_KEYS, vault.keys], [storageKeys.STORAGE_KEY_IDENTITIES, vault.identities],
    [storageKeys.STORAGE_KEY_PROXY_PROFILES, vault.proxyProfiles]] as const) {
    window.localStorage.setItem(storageKey, JSON.stringify(value));
  }
  publish();
  vaultStore.registerVaultSnapshotActions({
    updateKeys: (next: SSHKey[]) => { vault.keys = next; persist(storageKeys.STORAGE_KEY_KEYS, next); publish(); },
    updateIdentities: (next: Identity[]) => { vault.identities = next; persist(storageKeys.STORAGE_KEY_IDENTITIES, next); publish(); },
    updateProxyProfiles: (next: ProxyProfile[]) => { vault.proxyProfiles = next; persist(storageKeys.STORAGE_KEY_PROXY_PROFILES, next); publish(); },
    updateGroupConfigs: (next: GroupConfig[]) => { vault.groupConfigs = next; publish(); },
    updateSnippets: () => {},
    updateSnippetPackages: () => {},
    updateHosts: (next: Host[]) => { vault.hosts = next; publish(); },
  } as never);
}

const mountedViews = new Set<{ unmount: () => Promise<void> }>();
test.afterEach(async () => {
  for (const view of [...mountedViews]) await view.unmount();
});

let liveT: Translate = (name) => name;
const Probe: React.FC = () => {
  const { t } = useI18n();
  liveT = t as Translate;
  return null;
};

async function mount(element: React.ReactElement | null = null) {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider locale="en">
        <TooltipProvider>
          <Probe />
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
}
const journal = () => removals.readProjectRemovals('team').entries;

// ---------------------------------------------------------------------------

test('A3b 7.3: «Удалить» of a project key — the window names the project and its hosts; «Отмена» changes nothing; «Удалить у всех» removes it with the cascade, then writes the journal entry', async () => {
  setUp();
  await mount();
  const env = createWindowGuardEnvironment((name) => name);
  const removedVersion = vault.keys[0];

  // Cancel.
  let outcome = guardModule.guardDeleteFromProject(env, { kind: 'keys', id: 'k-project' });
  await flush();
  assert.match(dialogText(), /Remove the key «project key» from the project «Freedom»\?/);
  assert.match(dialogText(), /It is removed for every member of the project unless someone changed it meanwhile/);
  assert.match(dialogText(), /Project hosts that use it: 1 \(h-project\)/, 'only the project\'s hosts are named');
  assert.match(dialogText(), /If the key leaked, change it on the servers/);
  assert.match(dialogText(), /Remove for everyone/);
  await answerDialog('cancel');
  assert.equal(await outcome, 'cancelled');
  assert.deepEqual(vault.keys.map((item) => item.id), ['k-project', 'k-personal']);
  assert.deepEqual(journal(), []);

  // Confirm.
  outcome = guardModule.guardDeleteFromProject(env, { kind: 'keys', id: 'k-project' });
  await flush();
  assert.equal(removals.isProjectRemovalInFlight(), false, 'the window asks first; nothing is written yet');
  await answerDialog('confirm');
  assert.equal(await outcome, 'deleted');
  const personal = spaces.copyId('personal', 'k-project');
  assert.deepEqual(vault.keys.map((item) => item.id).sort(), ['k-personal', personal].sort(), 'gone; the personal host got its personal copy first');
  assert.equal(vault.hosts.find((item) => item.id === 'h-project')?.identityFileId, undefined, 'the project host lost the key');
  assert.equal(vault.hosts.find((item) => item.id === 'h-personal')?.identityFileId, personal);
  const stored = JSON.parse(window.localStorage.getItem(storageKeys.STORAGE_KEY_KEYS) ?? '[]') as SSHKey[];
  assert.equal(stored.some((item) => item.id === 'k-project'), false, 'the vault write landed');
  assert.deepEqual(journal().map((entry) => [entry.kind, entry.id, entry.hash, entry.pushed, entry.label]),
    [['keys', 'k-project', spaces.projectItemHash('keys', removedVersion), false, 'project key']], 'then the journal entry');
  assert.equal(removals.isProjectRemovalInFlight(), false);

  // A personal key: not the project's — the upstream deletion goes on.
  assert.equal(await guardModule.guardDeleteFromProject(env, { kind: 'keys', id: 'k-personal' }), 'notProject');
});

test('A3b (3.13 п. 1, R4-8): the vault write does not land (storage full) → a notice, no journal entry', async () => {
  setUp();
  await mount();
  const env = createWindowGuardEnvironment((name) => name);
  const outcome = guardModule.guardDeleteFromProject(env, { kind: 'identities', id: 'i-project' });
  await flush();
  assert.match(dialogText(), /Remove the identity «project login» from the project «Freedom»\?/);
  storageWorks = false;
  await answerDialog('confirm');
  await flush();
  assert.match(dialogText(), /Not enough space in the app storage/, 'the notice says why');
  await answerDialog('cancel');
  assert.equal(await outcome, 'failed');
  assert.deepEqual(journal(), [], 'nothing is removed for anyone');
});

test('A3b 7.2: an item removed in the project (the cached record) is never shared again — picking it and saving a project host with it offer only «Снять ссылку»', async () => {
  setUp();
  // Ivan removed «my key» (the id is personal here) in the project; this device read it (meta_cache_v1).
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'meta_cache_v1'), JSON.stringify({
    v: 1,
    meta: {
      format: 2, projectId: 'team', members: { 'device-ivan': { name: 'Иван', seenAt: 1 } }, authors: {}, changes: [],
      removed: [{ kind: 'keys', id: 'k-personal', at: AT, by: 'device-ivan', hash: 'a'.repeat(64) }],
    },
  }));
  await mount();
  const env = createWindowGuardEnvironment((name) => name);
  assert.equal(removals.readKnownProjectRemovals('team').get('keys:k-personal')?.byName, 'Иван');

  const picked = guardModule.guardPick(env, { space: 'team', kind: 'keys', id: 'k-personal' });
  await flush();
  assert.match(dialogText(), /Removed in the project/);
  assert.match(dialogText(), /«my key» was removed in the project «Freedom» \(Иван, 15\.10\)/);
  assert.match(dialogText(), /only the reference can be removed/);
  assert.equal(window.document.querySelector('[data-project-space-dialog] [data-answer="useOlder"]'), null);
  await answerDialog('confirm');
  assert.equal(await picked, null, 'never assigned');
  assert.deepEqual(JSON.parse(window.localStorage.getItem(clowderProjectLocalStorageKey('team', 'space_members_v1')) ?? '{}').keys, ['k-project'],
    'never listed');

  // Saving a project host that references it: «Снять ссылку» unlinks it, «Отмена» keeps the editor open.
  const edited = host('h-other', 'Freedom', { identityFileId: 'k-personal' });
  let saved = guardModule.guardSave(env, { space: 'team', sourceKind: 'hosts', item: edited, before: host('h-other', 'Freedom') });
  await flush();
  assert.match(dialogText(), /«my key» was removed in the project/);
  await answerDialog('cancel');
  assert.equal(await saved, null);
  saved = guardModule.guardSave(env, { space: 'team', sourceKind: 'hosts', item: edited, before: host('h-other', 'Freedom') });
  await flush();
  await answerDialog('confirm');
  const unlinked = await saved;
  assert.ok(unlinked);
  assert.equal((unlinked as Host).identityFileId, undefined, 'the reference is removed');
  assert.ok(vault.keys.some((item) => item.id === 'k-personal'), 'the personal key itself stays (R4-11)');
});

test('A3b (3.13 п. 3, п. 5, п. 8): the notices of a round — returned (by whom), kept as personal; shown as toasts in the window', async () => {
  setUp();
  await mount();
  const t = liveT;
  assert.equal(describeRemovalNotice(t, { what: 'returned', kind: 'keys', id: 'k', label: 'deploy' }),
    '«deploy», which you removed, was changed in the project — it is back.');
  assert.equal(describeRemovalNotice(t, { what: 'returned', kind: 'keys', id: 'k', label: 'deploy', byName: 'Иван' }),
    'Иван changed «deploy», which you removed — it is back.');
  assert.match(describeRemovalNotice(t, { what: 'keptPersonal', kind: 'keys', id: 'k', label: 'deploy' }), /It stays here as a personal item/);

  const shown: Array<[string, string]> = [];
  const { info, warning } = toast;
  toast.info = ((message: string) => { shown.push(['info', message]); }) as typeof toast.info;
  toast.warning = ((message: string) => { shown.push(['warning', message]); }) as typeof toast.warning;
  try {
    await act(async () => {
      removals.dispatchProjectRemovalNotices('team', [
        { what: 'returned', kind: 'keys', id: 'k', label: 'deploy', byName: 'Иван' },
        { what: 'keptPersonal', kind: 'identities', id: 'i', label: 'ops' },
      ]);
    });
  } finally {
    toast.info = info;
    toast.warning = warning;
  }
  assert.deepEqual(shown.map(([level]) => level), ['info', 'warning']);
  assert.match(shown[0][1], /Иван changed «deploy»/);
  assert.match(shown[1][1], /«ops» was removed in the project/);

  // The window texts themselves (describeSpaceDialog), with more than three hosts.
  const many = describeSpaceDialog(t, {
    kind: 'deleteInProject', projectName: 'Freedom', itemKind: 'proxyProfiles', label: 'office', hosts: ['a', 'b', 'c', 'd'],
  });
  assert.equal(many.title, 'Remove the proxy profile «office» from the project «Freedom»?');
  assert.ok(many.lines.includes('Project hosts that use it: 4 (a, b, c, …) — they lose the proxy.'));
  assert.equal(many.confirm, 'Remove for everyone');
  const none = describeSpaceDialog(t, { kind: 'deleteInProject', projectName: 'Freedom', itemKind: 'keys', label: 'k', hosts: [] });
  assert.equal(none.lines.some((line) => line.startsWith('Project hosts')), false, 'no hosts: no line');
});

test('A3b (3.13 п. 6, N5): the join question names what was removed in the project while this device has another version', async () => {
  setUp();
  await mount();
  const runError = describeTeamSyncError(new TeamSyncSkippedError('joinNeedsConfirmation', {
    joinConflict: {
      groupPath: 'Freedom', hosts: 0, snippets: 0, changed: 1,
      removedInProject: [
        { kind: 'keys', id: 'k1', label: 'deploy', at: AT, byName: 'Иван' },
        { kind: 'identities', id: 'i1', label: 'ops', at: AT },
      ],
    } as never,
  }));
  assert.equal(runError.kind, 'joinConfirm');
  assert.ok((runError as { removedNote?: unknown }).removedNote);
  const view = await mount(React.createElement(TeamSyncStatusCard, {
    t: liveT,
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
    onMergeIntoTeam: () => {},
    onTakeTeamVersion: () => {},
  }));
  const text = view.container.textContent ?? '';
  assert.match(text, /Removed in the project while you have another version: the key «deploy» \(Иван, 15\.10\), the identity «ops» \(15\.10\)/);
  assert.match(text, /«Take the project version» removes them here/);
  // Without such items the line is absent.
  const plain = describeTeamSyncError(new TeamSyncSkippedError('joinNeedsConfirmation', {
    joinConflict: { groupPath: 'Freedom', hosts: 0, snippets: 0, changed: 1 } as never,
  }));
  assert.equal((plain as { removedNote?: unknown }).removedNote, undefined);
});

test('A3b: «Удалить» in the keychain and the proxy profiles goes to the project window for a project\'s item; personal items as upstream', () => {
  const keychain = readFileSync(new URL('./KeychainManager.tsx', import.meta.url), 'utf8');
  assert.match(keychain, /const handleDelete = useCallback\(\s*\(id: string\) => \{\s*if \(deleteFromProject\("keys", id\)\) return;/);
  assert.match(keychain, /const _handleDeleteIdentity = useCallback\(\s*\(id: string\) => \{\s*if \(deleteFromProject\("identities", id\)\) return;/);
  assert.match(keychain, /spaceGuard\.spaceOfItem\(kind, id\) === "personal"\) return false;/);
  assert.match(keychain, /if \(outcome === "notProject"\) \{\s*setDeleteTarget/);
  const proxies = readFileSync(new URL('./ProxyProfilesManager.tsx', import.meta.url), 'utf8');
  assert.match(proxies, /onDelete=\{\(\) => deleteProfile\(profile\)\}/);
  assert.match(proxies, /spaceGuard\.spaceOfItem\("proxyProfiles", profile\.id\) === "personal"\) \{\s*setDeleteTarget\(profile\);/);
  assert.match(proxies, /if \(outcome === "notProject"\) setDeleteTarget\(profile\);/);
});

// ---------------------------------------------------------------------------
// A3b fix (verification of A3b)
// ---------------------------------------------------------------------------

test('A3b fix (3.13 п. 1): the removed key\'s write does not land → the cascade is not written either; a cascade write that fails puts the key back', async () => {
  setUp();
  await mount();
  const env = createWindowGuardEnvironment((name) => name);
  const hostsBefore = vault.hosts;

  // The keys do not reach the storage (it is full): the hosts are never written.
  let hostWrites = 0;
  const actions = vaultStore.getVaultSnapshotActions() as unknown as Record<string, (...args: unknown[]) => unknown>;
  vaultStore.registerVaultSnapshotActions({
    ...actions,
    updateHosts: (next: Host[]) => { hostWrites += 1; return actions.updateHosts(next); },
  } as never);
  let outcome = guardModule.guardDeleteFromProject(env, { kind: 'keys', id: 'k-project' });
  await flush();
  storageWorks = false;
  await answerDialog('confirm');
  await flush();
  assert.match(dialogText(), /Not enough space in the app storage/);
  await answerDialog('cancel');
  assert.equal(await outcome, 'failed');
  storageWorks = true;
  assert.equal(hostWrites, 0, 'no cascade write');
  assert.equal(vault.hosts, hostsBefore, 'the project host keeps the key');
  assert.equal(vault.hosts.find((item) => item.id === 'h-project')?.identityFileId, 'k-project');
  assert.ok(vault.keys.some((item) => item.id === 'k-project'), 'the key is back in the window');
  assert.deepEqual(journal(), []);

  // The key lands, the hosts' write fails: everything is put back.
  vaultStore.registerVaultSnapshotActions({
    ...actions,
    updateHosts: (next: Host[]) => {
      hostWrites += 1;
      if (hostWrites === 1) return Promise.resolve('failed');
      actions.updateHosts(next);
      return Promise.resolve('written');
    },
  } as never);
  outcome = guardModule.guardDeleteFromProject(env, { kind: 'keys', id: 'k-project' });
  await flush();
  await answerDialog('confirm');
  await flush();
  assert.match(dialogText(), /Not enough space in the app storage/);
  await answerDialog('cancel');
  assert.equal(await outcome, 'failed');
  const stored = JSON.parse(window.localStorage.getItem(storageKeys.STORAGE_KEY_KEYS) ?? '[]') as SSHKey[];
  assert.ok(stored.some((item) => item.id === 'k-project'), 'the key is stored again');
  assert.equal(stored.some((item) => item.id === spaces.copyId('personal', 'k-project')), false, 'no personal copy left behind');
  assert.equal(vault.hosts.find((item) => item.id === 'h-project')?.identityFileId, 'k-project');
  assert.equal(vault.hosts.find((item) => item.id === 'h-personal')?.identityFileId, 'k-project');
  assert.deepEqual(journal(), [], 'nothing is removed for anyone');
});

test('A3b fix (3.13 п. 3, п. 8): a round of the settings window tells about removals there too — once per round, however many listeners', async () => {
  setUp();
  const NoticesOnly: React.FC = () => {
    useProjectRemovalNoticeToasts();
    return null;
  };
  const shown: string[] = [];
  const { info, warning } = toast;
  toast.info = ((message: string) => { shown.push(message); }) as typeof toast.info;
  toast.warning = ((message: string) => { shown.push(message); }) as typeof toast.warning;
  try {
    // The settings window: no dialog host, only the «Команда» tab's listener.
    const container = window.document.createElement('div');
    window.document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<I18nProvider locale="en"><NoticesOnly /></I18nProvider>);
    });
    await act(async () => {
      removals.dispatchProjectRemovalNotices('team', [{ what: 'returned', kind: 'keys', id: 'k', label: 'deploy', byName: 'Иван' }]);
    });
    assert.deepEqual(shown, ['Иван changed «deploy», which you removed — it is back.']);
    await act(async () => root.unmount());
    container.remove();

    // The main window with the tab open as well: still once.
    shown.length = 0;
    await mount(<NoticesOnly />);
    await act(async () => {
      removals.dispatchProjectRemovalNotices('team', [{ what: 'keptPersonal', kind: 'identities', id: 'i', label: 'ops' }]);
    });
    assert.equal(shown.length, 1);
    assert.match(shown[0], /«ops» was removed in the project/);
  } finally {
    toast.info = info;
    toast.warning = warning;
  }
  const settings = readFileSync(new URL('./cloud-sync/TeamSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(settings, /const team = useTeamSync\(vault\);\s*useProjectRemovalNoticeToasts\(\);/, 'the «Команда» tab listens');
});

test('A3b fix r2 (3.13, 3.6 п. 6, 7.2): a mixed question — «Добавить в проект» names the removed item too and its answer removes that reference in the same step; a question without removed items answers as before', async () => {
  setUp();
  await mount();
  const reference = (targetId: string, targetLabel: string, removed: boolean) => ({
    sourceKind: 'hosts', sourceId: `h-${targetId}`, sourceLabel: `h-${targetId}`, field: 'identityFileId', targetKind: 'keys', targetId, targetLabel,
    verdict: 'foreign', targetSpace: 'personal', removed, actions: removed ? ['unlink'] : ['addToProject', 'unlink'],
  });
  const mixed = describeTeamSyncError(new TeamSyncSkippedError('foreignCredentials', {
    foreignReferences: [reference('k-gone', 'deploy', true), reference('k-mine', 'my key', false)],
  } as never));
  assert.equal(mixed.kind, 'foreign');
  assert.deepEqual((mixed as { removedLabels?: string[] }).removedLabels, ['«deploy»']);
  assert.deepEqual((mixed as { addLabels?: string[] }).addLabels, ['«my key»'], 'only the addable one is copied');
  const answers: unknown[] = [];
  const card = (runError: ReturnType<typeof describeTeamSyncError>) => React.createElement(TeamSyncStatusCard, {
    t: liveT, providerName: 'S3', groupPath: 'Freedom', groupMissing: false, disabledReason: null, running: false,
    onSyncNow: () => {}, runError, lastResult: null, managerError: null, onSwitchGroup: () => {},
    onResolveForeign: (answer: unknown) => answers.push(answer),
  });
  let view = await mount(card(mixed));
  const button = (text: string) => [...view.container.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === text);
  await act(async () => { button('Add to project')!.click(); });
  assert.deepEqual(answers, [], 'nothing before the confirmation');
  const text = view.container.textContent ?? '';
  assert.match(text, /makes copies of «my key»/);
  assert.match(text, /Removed in the project «Freedom» and never added again: «deploy»\. Their references will be removed in the same step\./);
  await act(async () => { view.container.querySelector<HTMLButtonElement>('[data-answer="confirm"]')!.click(); });
  assert.deepEqual(answers, [{ action: 'addToProject', unlinkRemoved: true }]);
  await view.unmount();

  // Only removed items: no «Добавить в проект» at all; no removed items: the answer as before.
  const onlyRemoved = describeTeamSyncError(new TeamSyncSkippedError('foreignCredentials', {
    foreignReferences: [reference('k-gone', 'deploy', true)],
  } as never));
  assert.equal((onlyRemoved as { canAdd?: boolean }).canAdd, false);
  assert.equal((onlyRemoved as { removedLabels?: string[] }).removedLabels, undefined);
  const plain = describeTeamSyncError(new TeamSyncSkippedError('foreignCredentials', {
    foreignReferences: [reference('k-mine', 'my key', false)],
  } as never));
  assert.equal((plain as { removedLabels?: string[] }).removedLabels, undefined);
  answers.length = 0;
  view = await mount(card(plain));
  await act(async () => { button('Add to project')!.click(); });
  assert.doesNotMatch(view.container.textContent ?? '', /never added again/);
  await act(async () => { view.container.querySelector<HTMLButtonElement>('[data-answer="confirm"]')!.click(); });
  assert.deepEqual(answers, [{ action: 'addToProject' }]);
  await view.unmount();
});

test('A3b fix r3 (7.2, 3.13 п. 7): a personal identity that brings a key removed in the project — the window names the removed key, offers only «Снять ссылку»; the round question names it too', async () => {
  setUp({
    identities: [
      identity('i-project', { label: 'project login' }),
      identity('i-personal', { label: 'my login' }),
      identity('i-on-key', { label: 'my key login', authMethod: 'key', keyId: 'k-personal' }),
    ],
  });
  // Ivan removed «my key» (the id is personal here) in the project; this device read it (meta_cache_v1).
  window.localStorage.setItem(clowderProjectLocalStorageKey('team', 'meta_cache_v1'), JSON.stringify({
    v: 1,
    meta: {
      format: 2, projectId: 'team', members: { 'device-ivan': { name: 'Иван', seenAt: 1 } }, authors: {}, changes: [],
      removed: [{ kind: 'keys', id: 'k-personal', at: AT, by: 'device-ivan', hash: 'a'.repeat(64) }],
    },
  }));
  await mount();
  const env = createWindowGuardEnvironment((name) => name);
  const keysBefore = vault.keys.map((item) => item.id);
  const picked = guardModule.guardPick(env, { space: 'team', kind: 'identities', id: 'i-on-key' });
  await flush();
  assert.match(dialogText(), /Removed in the project/);
  assert.match(dialogText(), /«my key login» uses «my key», which was removed in the project «Freedom» \(Иван, 15\.10\)/);
  assert.equal(window.document.querySelector('[data-project-space-dialog] [data-answer="useOlder"]'), null);
  await answerDialog('confirm');
  assert.equal(await picked, null, 'never assigned');
  assert.deepEqual(vault.keys.map((item) => item.id), keysBefore, 'no copy of the removed key');
  assert.equal(vault.identities.length, 3, 'no copy of the identity');
  assert.deepEqual(JSON.parse(window.localStorage.getItem(clowderProjectLocalStorageKey('team', 'space_members_v1')) ?? '{}').identities, ['i-project'],
    'never listed');

  // The text of the window without the author, and of the round's question.
  const plain = describeSpaceDialog(liveT, {
    kind: 'removedInProject', projectName: 'Freedom', items: [{ kind: 'identities', label: 'my key login', at: AT, via: 'my key' }],
  });
  assert.match(plain.lines.join(' '), /«my key login» uses «my key», which was removed in the project «Freedom» \(15\.10\)/);
  const question = describeTeamSyncError(new TeamSyncSkippedError('foreignCredentials', {
    foreignReferences: [{
      sourceKind: 'hosts', sourceId: 'h-other', sourceLabel: 'h-other', field: 'identityId', targetKind: 'identities', targetId: 'i-on-key',
      targetLabel: 'my key login', verdict: 'foreign', targetSpace: 'personal', removed: true, removedVia: 'my key', actions: ['unlink'],
    }],
  } as never));
  assert.equal((question as { canAdd?: boolean }).canAdd, false, 'no «Добавить в проект»');
  const items = (question as { message: { valueLists?: { items?: Array<{ key: string; values?: Record<string, string> }> } } }).message.valueLists?.items ?? [];
  assert.deepEqual(items.map((item) => item.key), ['teamSync.foreign.itemRemovedVia']);
  assert.equal(liveT(items[0].key, items[0].values), '«h-other» → «my key login» (uses «my key», removed in the project: only «Remove the reference»)');
});

/**
 * «Кто что изменил» in the windows (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.6, 7.4, 7.7; 10.2 A6, Clowder 1.2):
 * the mark on the cards of a project's host, key, identity and proxy (and
 * none for a personal one), the line under an editor's title, the project
 * page («Подпись этого устройства», «Участники», «Последние изменения»),
 * the toasts of 7.7, and long names that never push a card wider (k4).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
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
  'NodeFilter', 'MutationObserver', 'CustomEvent', 'DOMRect', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'PointerEvent', 'InputEvent', 'StorageEvent']) {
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
const who = await import('./projects/ProjectWhoChanged.tsx');
const { ProjectMembershipSection } = await import('./projects/ProjectMembershipSection.tsx');
const { KeyCard } = await import('./keychain/KeyCard.tsx');
const { IdentityCard } = await import('./keychain/IdentityCard.tsx');
const { dispatchProjectWhoNotices } = await import('../application/state/projects/projectWhoChanged.ts');
const { readFileSync } = await import('node:fs');
const { default: en } = await import('../application/i18n/locales/en.ts');

const ME = 'device-me-00009e01';
const IVAN = 'device-ivan-0000a1f3';
const at = (day: number, hours: number, minutes: number) => new Date(2026, 9, day, hours, minutes).getTime();
const REGISTRY = {
  v: 1,
  projects: [{ id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 }],
};

function setUp(changes = 3) {
  window.localStorage.clear();
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify(REGISTRY));
  window.localStorage.setItem('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: 'Freedom', joinDisabled: false }));
  window.localStorage.setItem('clowder_project_local_v1:team::migration_v1', JSON.stringify({ v: 1, at: 1, copies: 0, skipped: 0 }));
  window.localStorage.setItem('clowder_project_local_v1:team::space_members_v1', JSON.stringify({ v: 1, keys: ['k1'], identities: ['i1'], proxyProfiles: [] }));
  window.localStorage.setItem('netcatty_device_id_v1', JSON.stringify(ME));
  window.localStorage.setItem('clowder_project_local_v1:team::meta_cache_v1', JSON.stringify({
    v: 1,
    meta: {
      format: 2,
      projectId: 'team',
      members: { [ME]: { name: 'Anna', seenAt: at(15, 14, 9) }, [IVAN]: { name: 'Ivan', seenAt: at(15, 14, 2) } },
      authors: {
        'hosts:f1': { addedBy: IVAN, addedAt: at(14, 12, 3), changedBy: ME, changedAt: at(15, 9, 12), hash: 'h' },
        'hosts:f2': { addedBy: IVAN, addedAt: at(14, 12, 3), hash: 'old' },
        'hosts:p1': { addedBy: IVAN, addedAt: 1, hash: 'h' },
        'keys:k1': { addedBy: IVAN, addedAt: at(14, 12, 3), hash: 'k' },
        'identities:i1': { addedBy: ME, addedAt: at(14, 12, 4), hash: 'i' },
      },
      changes: Array.from({ length: changes }, (_, index) => ({
        at: at(15, 10, 0) + index * 60_000, by: index % 2 ? IVAN : ME, kind: 'hosts', id: `x${index}`, label: `item-${index}`, action: 'changed',
      })),
      removed: [],
    },
    stale: ['hosts:f2'],
  }));
}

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

const Line: React.FC<{ target: Parameters<typeof who.useProjectAuthorLine>[0] }> = ({ target }) => {
  const line = who.useProjectAuthorLine(target);
  return <span data-line="true">{line ?? '∅'}</span>;
};

test('A6 7.6: the line of an editor — who added and changed it; another hash: the author of the last edit is unknown; personal: nothing', async () => {
  setUp();
  const view = await mount(
    <>
      <Line target={{ kind: 'hosts', id: 'f1', group: 'Freedom' }} />
      <Line target={{ kind: 'hosts', id: 'f2', group: 'Freedom/db' }} />
      <Line target={{ kind: 'hosts', id: 'p1', group: 'Home' }} />
      <Line target={{ kind: 'keys', id: 'k1' }} />
      <Line target={{ kind: 'keys', id: 'k-personal' }} />
      <Line target={null} />
    </>,
  );
  await flush();
  const lines = [...view.container.querySelectorAll('[data-line]')].map((node) => node.textContent);
  assert.deepEqual(lines, [
    'Added: Ivan, 14.10\u00a012:03. Changed: Anna, 15.10\u00a009:12.',
    'Added: Ivan, 14.10\u00a012:03. The author of the last edit is unknown (a member on an older version).',
    '∅',
    'Added: Ivan, 14.10\u00a012:03.',
    '∅',
    '∅',
  ]);
  // A round writes the cache: the line follows (one store, read again on the write).
  const cache = JSON.parse(window.localStorage.getItem('clowder_project_local_v1:team::meta_cache_v1')!);
  cache.stale = [];
  await act(async () => {
    window.localStorage.setItem('clowder_project_local_v1:team::meta_cache_v1', JSON.stringify(cache));
    window.dispatchEvent(new window.StorageEvent('storage', { key: 'clowder_project_local_v1:team::meta_cache_v1' }));
  });
  await flush();
  assert.equal(view.container.querySelectorAll('[data-line]')[1].textContent, 'Added: Ivan, 14.10\u00a012:03.');
});

test('A6 7.6: the mark on a key and an identity card of the project — none on a personal one; a long name truncates, the mark stays (k4)', async () => {
  setUp();
  const longLabel = 'k'.repeat(400);
  const noop = () => {};
  const view = await mount(
    <div style={{ width: '200px' }}>
      <KeyCard keyItem={{ id: 'k1', label: longLabel, type: 'ED25519', privateKey: 'x', source: 'imported', category: 'key', created: 1 } as never}
        viewMode="grid" isSelected={false} isMac={false} onClick={noop} onEdit={noop} onExport={noop} onCopyPublicKey={noop} onDelete={noop} />
      <KeyCard keyItem={{ id: 'k-personal', label: 'mine', type: 'ED25519', privateKey: 'x', source: 'imported', category: 'key', created: 1 } as never}
        viewMode="grid" isSelected={false} isMac={false} onClick={noop} onEdit={noop} onExport={noop} onCopyPublicKey={noop} onDelete={noop} />
      <IdentityCard identity={{ id: 'i1', label: 'deploy', username: 'root', created: 1 } as never} viewMode="list" isSelected={false} onClick={noop} />
    </div>,
  );
  await flush();
  const badges = [...view.container.querySelectorAll('[data-project-author-badge]')];
  assert.equal(badges.length, 2, 'the project key and the project identity');
  assert.equal(badges[0].getAttribute('aria-label'), en['projects.who.badgeAria']);
  // k4: the name truncates inside a row that never grows, the mark does not shrink.
  const name = [...view.container.querySelectorAll('div')].find((node) => node.textContent === longLabel && node.children.length === 0)!;
  assert.match(name.className, /\bmax-w-full\b/);
  assert.match(name.className, /\btruncate\b/);
  assert.match(name.parentElement!.className, /\bmin-w-0\b/);
  // Without a mark the name is exactly as upstream renders it.
  const personal = [...view.container.querySelectorAll('div')].find((node) => node.textContent === 'mine' && node.children.length === 0)!;
  assert.equal(personal.className, 'block max-w-full truncate text-sm font-semibold');
  assert.match(personal.parentElement!.className, /min-w-0 flex-1 basis-0 overflow-hidden/);
  assert.match(badges[0].className, /\bshrink-0\b/);
});

test('A6 7.4: the project page — «Подпись этого устройства» (stored for every project, cleared when empty), «Участники», «Последние изменения» (the newest 50)', async () => {
  setUp(70);
  const view = await mount(<ProjectMembershipSection projectId="team" projectName="Freedom" onLeft={() => {}} />);
  await flush();
  const text = view.container.textContent ?? '';
  assert.match(text, new RegExp(en['projects.member.deviceLabel']));
  assert.match(text, new RegExp(en['projects.members.title']));
  assert.match(text, new RegExp(en['projects.changes.title']));
  // Members: the newest first, this device marked.
  const members = [...view.container.querySelectorAll('[data-project-members] li')].map((node) => node.textContent);
  assert.equal(members.length, 2);
  assert.match(members[0] ?? '', /^Anna· this deviceLast seen: 15\.10\u00a014:09$/);
  assert.match(members[1] ?? '', /^IvanLast seen: 15\.10\u00a014:02$/);
  // Both cards have room above and below their text (padded).
  for (const list of ['[data-project-members]', '[data-project-changes]']) {
    assert.match(view.container.querySelector(list)!.parentElement!.className, /\bp-4\b/);
  }
  // Changes: 50 rows of four cells under the header.
  const cells = [...view.container.querySelectorAll('[data-project-changes] > div > span')];
  assert.equal(cells.length, 4 + 50 * 4);
  assert.deepEqual(cells.slice(4, 8).map((cell) => cell.textContent), ['Ivan', 'host «item-69»', 'changed', '15.10\u00a011:09']);
  assert.equal(cells[4].getAttribute('title'), 'Ivan');
  // The device label: typed, saved on leaving the field, trimmed; empty removes it.
  const input = view.container.querySelector('[data-device-label-input]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  const type = (value: string) => act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  const leave = () => act(async () => {
    input.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }));
  });
  await type('  laptop ');
  await leave();
  assert.equal(window.localStorage.getItem('clowder_device_label_v1'), JSON.stringify('laptop'));
  await type('');
  await leave();
  assert.equal(window.localStorage.getItem('clowder_device_label_v1'), null);
});

test('A6 (s2 fix) 7.6: the editor line wraps and keeps its whole text; the mark takes the keyboard focus; «Кто» keeps the device in view', async () => {
  setUp();
  // Ivan has a second device without a label.
  const cache = JSON.parse(window.localStorage.getItem('clowder_project_local_v1:team::meta_cache_v1')!);
  cache.meta.members['device-ivan-laptop-7b2e'] = { name: 'Ivan', seenAt: 1 };
  window.localStorage.setItem('clowder_project_local_v1:team::meta_cache_v1', JSON.stringify(cache));
  const { AsidePanel } = await import('./ui/aside-panel.tsx');
  const line = 'Added: Konstantin (laptop), 14.10\u00a012:03. Changed: Anna, 15.10\u00a010:01. The author of the last edit is unknown (a member on an older version).';
  const view = await mount(
    <div style={{ width: '300px' }}>
      <AsidePanel open onClose={() => {}} title="Host details" subtitle={line} subtitleWraps><div /></AsidePanel>
      <AsidePanel open onClose={() => {}} title="Other" subtitle="upstream"><div /></AsidePanel>
    </div>,
  );
  await flush();
  const [wrapped, upstream] = [...view.container.querySelectorAll('h3 + p')] as HTMLElement[];
  assert.equal(wrapped.textContent, line);
  assert.doesNotMatch(wrapped.className, /\btruncate\b/, 'never cut to one line');
  assert.match(wrapped.className, /\bwhitespace-normal\b/);
  assert.equal(wrapped.getAttribute('title'), line, 'the whole text, also past the line clamp');
  assert.match(upstream.className, /\btruncate\b/, 'other panels as upstream');
  assert.equal(upstream.getAttribute('title'), null);
  // The mark: reachable by the keyboard; Enter on it is not the card's.
  const cardKeys: string[] = [];
  const keyView = await mount(
    <div onKeyDown={(event) => { cardKeys.push(event.key); }}>
      <KeyCard keyItem={{ id: 'k1', label: 'deploy', type: 'ED25519', privateKey: 'x', source: 'imported', category: 'key', created: 1 } as never}
        viewMode="grid" isSelected={false} isMac={false} onClick={() => {}} onEdit={() => {}} onExport={() => {}} onCopyPublicKey={() => {}} onDelete={() => {}} />
    </div>,
  );
  await flush();
  const badge = keyView.container.querySelector('[data-project-author-badge]') as HTMLElement;
  assert.equal(badge.tabIndex, 0);
  await act(async () => {
    badge.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    badge.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
  });
  assert.deepEqual(cardKeys, ['Tab'], 'Enter on the mark is not the card\'s; other keys go on as usual');
  // «Последние изменения»: two devices of one name — the name truncates, «(device …a1f3)» stays.
  const page = await mount(<ProjectMembershipSection projectId="team" projectName="Freedom" onLeft={() => {}} />);
  await flush();
  const who = ([...page.container.querySelectorAll('[data-project-changes] [data-member-name]')] as HTMLElement[])
    .find((node) => node.getAttribute('title')?.startsWith('Ivan'))!;
  assert.equal(who.getAttribute('title'), 'Ivan (device …a1f3)');
  const [name, suffix] = [...who.children] as HTMLElement[];
  assert.equal(name.textContent, 'Ivan');
  assert.match(name.className, /\btruncate\b/);
  assert.equal(suffix.textContent, '\u00a0(device …a1f3)');
  assert.match(suffix.className, /\bshrink-0\b/);
});

test('A6 (r2) 7.4: a device label is cut before the name — «Участники» and «Кто» keep the name, the label has its own «…»', async () => {
  setUp();
  const cache = JSON.parse(window.localStorage.getItem('clowder_project_local_v1:team::meta_cache_v1')!);
  cache.meta.members[IVAN] = { name: 'Ivan', deviceLabel: 'рабочий ноутбук Lenovo', seenAt: at(15, 14, 2) };
  cache.meta.members['device-ivan-laptop-7b2e'] = { name: 'Ivan', seenAt: 1 };
  cache.meta.changes.push({ at: at(15, 11, 0), by: 'device-ivan-laptop-7b2e', kind: 'hosts', id: 'x9', label: 'item-9', action: 'changed' });
  window.localStorage.setItem('clowder_project_local_v1:team::meta_cache_v1', JSON.stringify(cache));
  const page = await mount(<ProjectMembershipSection projectId="team" projectName="Freedom" onLeft={() => {}} />);
  await flush();
  const names = [...page.container.querySelectorAll('[data-member-name]')] as HTMLElement[];
  const labelled = names.filter((node) => node.getAttribute('title') === 'Ivan (рабочий ноутбук Lenovo)');
  assert.ok(labelled.some((node) => node.closest('[data-project-members]')), '«Участники»');
  assert.ok(labelled.some((node) => node.closest('[data-project-changes]')), '«Кто»');
  for (const node of labelled) {
    const [name, suffix] = [...node.children] as HTMLElement[];
    assert.equal(name.textContent, 'Ivan');
    // The name keeps its width (at most the row less 4em); the label shrinks and draws its own ellipsis.
    assert.match(name.className, /\bshrink-0\b/);
    assert.match(name.className, /\bmax-w-\[calc\(100%_-_4em\)\]/);
    assert.equal(suffix.getAttribute('data-member-suffix-kind'), 'label');
    assert.match(suffix.className, /\bmin-w-0\b/);
    assert.match(suffix.className, /\btruncate\b/);
    assert.doesNotMatch(suffix.className, /\bshrink-0\b/, 'a label never pushes the name out');
  }
  // «(device …7b2e)» is short: it stays whole, the name truncates (s2 fix).
  const tail = names.find((node) => node.getAttribute('title') === 'Ivan (device …7b2e)')!;
  const [tailName, tailSuffix] = [...tail.children] as HTMLElement[];
  assert.match(tailName.className, /\btruncate\b/);
  assert.doesNotMatch(tailName.className, /\bshrink-0\b/);
  assert.equal(tailSuffix.getAttribute('data-member-suffix-kind'), 'device');
  assert.match(tailSuffix.className, /\bshrink-0\b/);
});

test('A6 7.7: the notices of a round become toasts once per window', async () => {
  setUp();
  const shown: string[] = [];
  const toastModule = await import('./ui/toast.tsx');
  const original = toastModule.toast.info;
  (toastModule.toast as { info: (message: string) => void }).info = (message: string) => { shown.push(message); };
  try {
    const Host: React.FC = () => {
      who.useProjectWhoNoticeToasts();
      who.useProjectWhoNoticeToasts(); // mounted twice: still once
      return null;
    };
    await mount(<Host />);
    await act(async () => {
      dispatchProjectWhoNotices('team', {
        editConflicts: [{ kind: 'hosts', id: 'f1', label: 'db-1', at: 1, theirs: { by: IVAN, at: at(15, 14, 2) } }],
        replacedEdits: [{ kind: 'keys', id: 'k1', label: 'deploy', ownAt: at(15, 14, 2), by: IVAN, at: at(15, 14, 5), hash: 'k' }],
      });
    });
    assert.deepEqual(shown, [
      'Host «db-1» was changed by you and Ivan. Your version was kept; their edit from 15.10\u00a014:02 was replaced.',
      'Your edit of «deploy» from 15.10\u00a014:02 was replaced by the edit of Ivan from 15.10\u00a014:05.',
    ]);
  } finally {
    (toastModule.toast as { info: typeof original }).info = original;
  }
});

test('A6 7.6: the cards that carry the mark — the hosts of the Vault (list, grid, tree), keys, identities, proxies; not the terminal side panel', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  // In v1.2.4 all 4 Vault host card sections (pinned, recent, grouped, main) render via VaultHostCard.
  assert.match(read('./vault/VaultHostCard.tsx'), /<ProjectAuthorBadge target=\{\{ kind: "hosts"/);
  const hostList = read('./vault/VaultHostListSection.tsx');
  assert.match(hostList, /<VaultHostCard\b/);
  for (const section of ['"pinned"', '"recent"', '"grouped"', '"main"']) {
    assert.ok(hostList.includes(`renderHostCard(host, ${section}`), `VaultHostListSection renders ${section} via VaultHostCard`);
  }
  assert.match(read('./HostTreeView.tsx'), /<ProjectAuthorBadge target=\{\{ kind: 'hosts'/);
  assert.match(read('./keychain/KeyCard.tsx'), /<ProjectAuthorTitle target=\{\{ kind: 'keys'/);
  assert.match(read('./keychain/IdentityCard.tsx'), /<ProjectAuthorTitle target=\{\{ kind: 'identities'/);
  assert.match(read('./ProxyProfilesManager.tsx'), /<ProjectAuthorBadge target=\{\{ kind: "proxyProfiles"/);
  assert.doesNotMatch(read('./terminalLayer/TerminalHostTreeSidebar.tsx'), /ProjectAuthorBadge/);
  // The editors: one line under the title, that wraps (the whole text is read, never cut to one line).
  assert.match(read('./HostDetailsPanel.tsx'), /subtitle=\{authorLine[^\n]*\n\s*subtitleWraps\n/);
  assert.match(read('./KeychainManager.tsx'), /subtitle=\{panelAuthorLine[^\n]*\n\s*subtitleWraps\n/);
  assert.match(read('./ProxyProfilesManager.tsx'), /subtitle=\{draftAuthorLine[^\n]*\n\s*subtitleWraps\n/);
});

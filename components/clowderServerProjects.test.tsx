/**
 * Fork (clowder server, B4): server projects in «Проекты»
 * (docs/clowder/projects-design.md 5.4; server-design.md 6.2, 9, 11): the
 * account card lists the projects on the server and connects one; a server
 * project has its own card (no cloud) and page — its kept rule K versions
 * with their answers, and the С1 answers.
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
const { serverAccountsStore } = await import('../application/state/clowderServer/serverAccountsStore.ts');
const { default: en } = await import('../application/i18n/locales/en.ts');

const SPACE = 'pspacespacespace';
const SERVER_ID = 'sabcdefghijklmno';
const PROJECT_ID = 'a'.repeat(32);
const account = {
  serverId: SERVER_ID, url: 'https://clowder.example.com', accountId: 'b'.repeat(32), username: 'ivan', displayName: 'Ivan',
  serverRole: 'user', canCreateProjects: true, instanceId: 'i'.repeat(32), serverVersion: '0.3.0', deviceName: 'Mac',
  addedAt: 1, needsLogin: false, pendingKeys: 0, recoveryUnconfirmed: false, rejoinNeeded: 0,
};
const VAULT = {
  hosts: [{ id: 'h1', label: 'web', hostname: 'web.x', port: 22, username: 'root', group: 'Infra', tags: [], os: 'linux' }],
  keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: ['Infra'], snippetPackages: [], groupConfigs: [], knownHosts: [],
};

const flush = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 5));
});
const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => {
  for (const unmount of [...mounted]) await unmount();
  window.localStorage.clear();
  delete (window as unknown as { netcatty?: unknown }).netcatty;
});

async function mountTab(bridge: Record<string, unknown>) {
  (window as unknown as { netcatty?: unknown }).netcatty = bridge;
  await serverAccountsStore.refresh();
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider locale="en">
        <TooltipProvider>
          <ProjectsTab vault={VAULT as never} importDataFromString={() => {}} onBuildLocalPayload={() => ({}) as never} vaultReady />
        </TooltipProvider>
      </I18nProvider>,
    );
  });
  await flush();
  const unmount = async () => {
    mounted.delete(unmount);
    await act(async () => root.unmount());
    container.remove();
  };
  mounted.add(unmount);
  return container;
}

const buttons = (root: ParentNode, label: string) => [...root.querySelectorAll('button')].filter((item) => item.textContent?.trim() === label);
const click = async (element: Element) => {
  await act(async () => {
    (element as HTMLElement).click();
  });
  await flush();
};

const serverEntry = {
  id: SPACE, uid: SPACE, type: 'server', name: 'Проект 2', createdAt: 1,
  server: { serverId: SERVER_ID, projectId: PROJECT_ID, role: 'editor' },
};

test('the account card lists its projects on the server; «Connect» puts one into «Проекты» and opens its page', async () => {
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [] }));
  const container = await mountTab({
    clowderServerList: async () => ({ ok: true, accounts: [account] }),
    clowderServerProjects: async () => ({ ok: true, projects: [{ projectId: PROJECT_ID, name: 'Проект 2', spaceId: SPACE, role: 'editor', keyVersion: 1 }] }),
    clowderServerProjectPull: async () => ({ ok: false, error: { code: 'network' } }),
  });
  const panel = container.querySelector(`[data-server-projects="${SERVER_ID}"]`);
  assert.ok(panel, 'the projects of the account');
  assert.match(panel!.textContent ?? '', /Проект 2/);
  assert.equal(buttons(panel!, en['clowderServer.projects.create']).length, 1, 'the account may create projects');
  await click(buttons(panel!, en['clowderServer.projects.connect'])[0]);
  const registry = JSON.parse(window.localStorage.getItem('clowder_projects_v1')!);
  assert.deepEqual(registry.projects.map((p: { id: string; type: string }) => [p.id, p.type]), [[SPACE, 'server']]);
  assert.ok(container.querySelector('[data-server-forgot]') === null);
  assert.match(container.textContent ?? '', new RegExp(en['clowderServer.projectPage.subtitle'].replace('{host}', 'clowder.example.com').replace('{role}', en['clowderServer.role.editor'])));
});

test('a server project\'s card has no cloud; its page shows the kept rule K versions with their answers, and the С1 answers', async () => {
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [serverEntry] }));
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::server_conflicts_v1`, JSON.stringify({ v: 1, items: [{
    collection: 'hosts', key: 'h1', fields: ['username'], at: 1,
    base: { id: 'h1', label: 'web', username: 'root' }, local: { id: 'h1', label: 'web', username: 'mine' }, remote: { id: 'h1', label: 'web', username: 'theirs' },
  }] }));
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::round_question_v1`, JSON.stringify({
    v: 1, at: 5, groupPath: 'Infra',
    view: { kind: 'skipped', reason: 'serverForgotProject', message: { key: 'teamSync.error.serverForgotProject' } },
  }));
  const container = await mountTab({
    clowderServerList: async () => ({ ok: true, accounts: [account] }),
    clowderServerProjects: async () => ({ ok: true, projects: [] }),
  });
  const card = container.querySelector(`[data-project-id="${SPACE}"]`)!;
  assert.equal(card.getAttribute('data-project-type'), 'server');
  assert.match(card.textContent ?? '', new RegExp(en['clowderServer.projects.type']));
  assert.match(card.textContent ?? '', /clowder\.example\.com · ivan/);
  assert.match(card.textContent ?? '', /answer needed/);

  await click(buttons(card, en['projects.list.open'])[0]);
  const conflict = container.querySelector('[data-server-conflict="hosts:h1"]');
  assert.ok(conflict, 'the kept version of h1');
  assert.match(conflict!.textContent ?? '', /username/);
  assert.ok(container.querySelector('[data-server-forgot]'), 'С1: the two answers');
  assert.equal(buttons(container, en['clowderServer.forgot.uploadMine']).length, 1);
  assert.match(container.textContent ?? '', new RegExp(en['teamSync.error.serverForgotProject'].slice(0, 40)));

  // «Take the server's version»: the vault has it already; the kept version goes.
  await click(buttons(conflict!, en['clowderServer.conflicts.takeServer'])[0]);
  await flush();
  assert.equal(window.localStorage.getItem(`clowder_project_local_v1:${SPACE}::server_conflicts_v1`), null);
  assert.equal(container.querySelector('[data-server-conflict="hosts:h1"]'), null);
});

test('CRY-4: a pull stuck before a change that did not open shows on the card — not a green dot', async () => {
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [serverEntry] }));
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::server_problem_v1`, JSON.stringify({ v: 1, itemId: 'h9', revision: 3, seq: 7, reason: 'decrypt', at: 1 }));
  const container = await mountTab({
    clowderServerList: async () => ({ ok: true, accounts: [account] }),
    clowderServerProjects: async () => ({ ok: true, projects: [] }),
  });
  const card = container.querySelector(`[data-project-id="${SPACE}"]`)!;
  assert.equal(card.querySelector('.bg-green-500'), null, 'not shown as synced');
  assert.ok(card.querySelector('.bg-red-500'), 'shown as a problem');
  assert.ok(card.querySelector('[data-server-problem]'), 'the card names it');
});

test('F3: a project whose key this account did not put there (an early build) — «key not verified», no «Connect»; its page says what to do', async () => {
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [serverEntry] }));
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::server_problem_v1`, JSON.stringify({ v: 1, itemId: '', revision: 0, seq: 0, reason: 'project_key_unverified', at: 1 }));
  const OTHER = 'c'.repeat(32);
  const container = await mountTab({
    clowderServerList: async () => ({ ok: true, accounts: [account] }),
    clowderServerProjects: async () => ({ ok: true, projects: [
      { projectId: OTHER, name: '', spaceId: '', role: 'owner', keyVersion: 1, keyMissing: true },
    ] }),
  });
  const row = container.querySelector(`[data-server-project="${OTHER}"]`)!;
  assert.ok(row, 'the project is listed');
  assert.match(row.textContent ?? '', new RegExp(en['clowderServer.projects.keyUnverified']));
  assert.match(row.textContent ?? '', /cccccccc/, 'named by its id');
  assert.equal(buttons(row, en['clowderServer.projects.connect']).length, 0, 'nothing to connect');

  const card = container.querySelector(`[data-project-id="${SPACE}"]`)!;
  await click(buttons(card, en['projects.list.open'])[0]);
  const notice = container.querySelector('[data-server-problem]')!;
  assert.equal(notice.textContent, en['clowderServer.problem.keyUnverified']);
});

// --- B5: members, invites, the key change -------------------------------------------------

const OWNER_ID = 'b'.repeat(32);
const MEMBER_ID = 'd'.repeat(32);
const membersView = (over: Record<string, unknown> = {}) => ({
  ok: true, role: 'owner', owners: [OWNER_ID], keyVersion: 1, membersEpoch: 3, rotationPending: false, rotationSuggested: false,
  members: [
    { accountId: OWNER_ID, username: 'ivan', displayName: 'Ivan', role: 'owner', addedAt: 1, hasCurrentKey: true, bound: true, fingerprint: 'aaaa bbbb', me: true },
    { accountId: MEMBER_ID, username: 'petya', displayName: 'Petya', role: 'editor', addedAt: 2, hasCurrentKey: true, bound: true, fingerprint: 'cccc dddd', me: false },
  ],
  ...over,
});
const ownerEntry = { ...serverEntry, server: { ...serverEntry.server, role: 'owner' } };

async function openServerPage(bridge: Record<string, unknown>, entry: Record<string, unknown> = ownerEntry) {
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [entry] }));
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
  const container = await mountTab({
    clowderServerList: async () => ({ ok: true, accounts: [account] }),
    clowderServerProjects: async () => ({ ok: true, projects: [] }),
    clowderServerInvites: async () => ({ ok: true, invites: [] }),
    ...bridge,
  });
  await click(buttons(container.querySelector(`[data-project-id="${SPACE}"]`)!, en['projects.list.open'])[0]);
  await flush();
  return container;
}

test('B5: an owner sees the members, removes one — the dialog names who gets the new key — and then «Смените секреты»', async () => {
  const calls: Array<[string, unknown]> = [];
  const container = await openServerPage({
    clowderServerMembers: async () => membersView(),
    clowderServerMemberRemove: async (input: unknown) => {
      calls.push(['remove', input]);
      return { ok: true, rotated: { keyVersion: 2, recipients: [], skipped: [] } };
    },
  });
  const list = container.querySelector('[data-server-members]')!;
  assert.ok(list, 'the members');
  assert.match(list.textContent ?? '', /Ivan.*@ivan.*Petya.*@petya/s);
  const petya = container.querySelector(`[data-server-member="${MEMBER_ID}"]`)!;
  await click(buttons(petya, en['clowderServer.members.remove'])[0]);
  const dialog = window.document.querySelector('[role="dialog"]')!;
  assert.match(dialog.textContent ?? '', new RegExp(en['clowderServer.rotation.onlyYou']), 'the new key goes to the owner only');
  await click(buttons(dialog, en['clowderServer.members.remove'])[0]);
  assert.deepEqual(calls, [['remove', { serverId: SERVER_ID, projectId: PROJECT_ID, accountId: MEMBER_ID, confirmed: [] }]]);
  const secrets = container.querySelector('[data-server-secrets]');
  assert.ok(secrets, '«Смените секреты» after the removal');
  assert.match(secrets!.textContent ?? '', /Petya/);
  await click(buttons(secrets!, en['clowderServer.secrets.done'])[0]);
  assert.equal(container.querySelector('[data-server-secrets]'), null);
  assert.equal(window.localStorage.getItem(`clowder_project_local_v1:${SPACE}::secrets_to_change_v1`), null);
});

test('B5: an invite code is shown once; a pending key change shows who gets the key; the last owner cannot leave', async () => {
  let rotated = 0;
  const container = await openServerPage({
    clowderServerMembers: async () => membersView({ rotationPending: true }),
    clowderServerInviteCreate: async () => ({ ok: true, code: 'clowder:srv:1:CODE:https://clowder.example.com', invite: { id: 'e'.repeat(32), role: 'editor', keyVersion: 1, expiresAt: 1 } }),
    clowderServerRotate: async () => {
      rotated += 1;
      return { ok: true, rotated: { keyVersion: 2, recipients: [{ accountId: MEMBER_ID, username: 'petya', displayName: 'Petya' }], skipped: [] } };
    },
  });
  const rotation = container.querySelector('[data-server-rotation]')!;
  assert.match(rotation.textContent ?? '', /Petya/);
  await click(buttons(rotation, en['clowderServer.rotation.rotate'])[0]);
  assert.equal(rotated, 1);
  await click(buttons(container.querySelector('[data-server-invites]')!, en['clowderServer.invites.create'])[0]);
  const code = window.document.querySelector('[data-server-invite-code]') as HTMLTextAreaElement;
  assert.equal(code.value, 'clowder:srv:1:CODE:https://clowder.example.com');
  const leave = buttons(container, en['clowderServer.leave.button'])[0] as HTMLButtonElement;
  assert.equal(leave.disabled, true);
  assert.match(container.textContent ?? '', new RegExp(en['clowderServer.leave.lastOwner'].slice(0, 30)));
});

test('B5: a viewer sees «Только просмотр», no member controls; «Оставить мою» is off', async () => {
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::server_conflicts_v1`, JSON.stringify({ v: 1, items: [{
    collection: 'hosts', key: 'h1', fields: ['label'], at: 1, base: { id: 'h1', label: 'a' }, local: { id: 'h1', label: 'b' }, remote: { id: 'h1', label: 'c' },
  }] }));
  const viewerEntry = { ...serverEntry, server: { ...serverEntry.server, role: 'viewer' } };
  const container = await openServerPage({
    clowderServerMembers: async () => membersView({
      role: 'viewer',
      members: membersView().members.map((m) => ({ ...m, me: m.accountId === MEMBER_ID, role: m.accountId === MEMBER_ID ? 'viewer' : m.role })),
    }),
  }, viewerEntry);
  assert.ok(container.querySelector('[data-server-viewer]'), 'the viewer notice');
  assert.equal(buttons(container, en['clowderServer.members.remove']).length, 0);
  assert.equal(container.querySelector('[data-server-invites]'), null);
  const keep = buttons(container.querySelector('[data-server-conflict="hosts:h1"]')!, en['clowderServer.conflicts.keepMine'])[0] as HTMLButtonElement;
  assert.equal(keep.disabled, true);
});

test('F3 + B5: a project of an early build can be removed from this device from its page (everything stays personal)', async () => {
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::server_problem_v1`, JSON.stringify({ v: 1, itemId: '', revision: 0, seq: 0, reason: 'project_key_unverified', at: 1 }));
  const container = await openServerPage({ clowderServerMembers: async () => ({ ok: false, error: { code: 'project_key_unverified' } }) });
  await click(buttons(container, en['clowderServer.problem.letGo'])[0]);
  // B5 review (U3): asked first.
  const confirm = window.document.querySelector('[role="dialog"]')!;
  assert.match(confirm.textContent ?? '', new RegExp(en['clowderServer.problem.letGoDesc'].slice(0, 40)));
  assert.equal(JSON.parse(window.localStorage.getItem('clowder_projects_v1')!).projects.length, 1, 'nothing before the answer');
  await click(buttons(confirm, en['clowderServer.problem.letGo'])[0]);
  await flush();
  const registry = JSON.parse(window.localStorage.getItem('clowder_projects_v1')!);
  assert.deepEqual([registry.projects, registry.left], [[], [SPACE]]);
  assert.equal(window.localStorage.getItem(`clowder_project_local_v1:${SPACE}::server_problem_v1`), null, 'the project\'s state here went');
  assert.equal(container.querySelector(`[data-project-id="${SPACE}"]`), null, 'back to the list, without it');
});

// --- B5 review (independent check of 47055d1) -----------------------------------------------------

test('B5 review W2/U1 + recheck T2: an owner by role the key does not name is named on purpose («Name in the key»); a key still naming a former owner offers the key change', async () => {
  const calls: Array<[string, unknown]> = [];
  const container = await openServerPage({
    clowderServerMembers: async () => membersView({
      owners: [OWNER_ID],
      members: membersView().members.map((m) => (m.accountId === MEMBER_ID ? { ...m, role: 'owner' } : m)),
    }),
    clowderServerMemberRole: async (input: unknown) => {
      calls.push(['role', input]);
      return { ok: true, rotated: { keyVersion: 2, recipients: [{ accountId: MEMBER_ID, username: 'petya', displayName: 'Petya' }], skipped: [] } };
    },
  });
  assert.equal(container.querySelector('[data-server-rotation]'), null, 'no key change that would name a role the server reports');
  const petya = container.querySelector(`[data-server-member="${MEMBER_ID}"]`)!;
  assert.match(petya.textContent ?? '', new RegExp(en['clowderServer.members.notInKey']));
  await click(buttons(petya, en['clowderServer.members.nameInKey'])[0]);
  const dialog = window.document.querySelector('[role="dialog"]')!;
  assert.ok(dialog, 'UI-1: naming an owner in the key asks for confirmation');
  await click(buttons(dialog, en['clowderServer.members.roleConfirmSubmit'])[0]);
  assert.deepEqual(calls, [['role', { serverId: SERVER_ID, projectId: PROJECT_ID, accountId: MEMBER_ID, role: 'owner', confirmed: [{ accountId: MEMBER_ID, fingerprint: 'cccc dddd' }] }]]);
});

test('B5 review W2/U1: the key still names an owner who is an editor now — «Change the project key» (it names no one new)', async () => {
  const calls: unknown[] = [];
  const container = await openServerPage({
    clowderServerMembers: async () => membersView({ owners: [OWNER_ID, MEMBER_ID] }),
    clowderServerRotate: async (input: unknown) => {
      calls.push(input);
      return { ok: true, rotated: { keyVersion: 2, recipients: [{ accountId: MEMBER_ID, username: 'petya', displayName: 'Petya' }], skipped: [] } };
    },
  });
  const notice = container.querySelector('[data-server-rotation]')!;
  assert.ok(notice, 'no server flag, still offered');
  assert.match(notice.textContent ?? '', /Petya/);
  await click(buttons(notice, en['clowderServer.rotation.rotate'])[0]);
  assert.deepEqual(calls, [{ serverId: SERVER_ID, projectId: PROJECT_ID, confirmed: [{ accountId: MEMBER_ID, fingerprint: 'cccc dddd' }] }]);
});

test('B5 recheck U5: an owner the key does not name sees who manages the key, and no removal or invite controls', async () => {
  const container = await openServerPage({
    clowderServerMembers: async () => membersView({ owners: [MEMBER_ID] }),
  });
  assert.ok(container.querySelector('[data-server-not-key-owner]')?.textContent?.includes('Petya'));
  assert.equal(buttons(container, en['clowderServer.members.remove']).length, 0);
  assert.equal(container.querySelector('[data-server-invites]'), null);
});

test('B5 review W1/U2: «Покинуть проект» names the edits waiting for an answer that go with the project', async () => {
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::server_conflicts_v1`, JSON.stringify({ v: 1, items: [{
    collection: 'hosts', key: 'h1', fields: ['label'], at: 1, base: { id: 'h1', label: 'a' }, local: { id: 'h1', label: 'b' }, remote: { id: 'h1', label: 'c' },
  }] }));
  const left: unknown[] = [];
  const container = await openServerPage({
    clowderServerMembers: async () => membersView({ role: 'editor', members: membersView().members.map((m) => ({ ...m, me: m.accountId === MEMBER_ID, role: m.accountId === MEMBER_ID ? 'editor' : m.role })) }),
    clowderServerLeave: async (input: unknown) => {
      left.push(input);
      return { ok: true };
    },
  }, serverEntry);
  await click(buttons(container, en['clowderServer.leave.button'])[0]);
  const dialog = window.document.querySelector('[role="dialog"]')!;
  assert.match(dialog.textContent ?? '', new RegExp(en['clowderServer.leave.keptVersions'].replace('{count}', '1').slice(0, 50).replace(/[()]/g, '.')));
  await click(buttons(dialog, en['clowderServer.leave.button'])[0]);
  assert.deepEqual(left, [{ serverId: SERVER_ID, projectId: PROJECT_ID }], 'left after the person confirmed');
});

test('B5 review U4: a removal met by a round of the Settings window is told there too («hosts and keys stayed personal»)', async () => {
  const { ToastProvider } = await import('./ui/toast.tsx');
  const { SERVER_PROJECT_REMOVED_EVENT } = await import('../domain/clowderServer/members.ts');
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [] }));
  (window as unknown as { netcatty?: unknown }).netcatty = {
    clowderServerList: async () => ({ ok: true, accounts: [account] }),
    clowderServerProjects: async () => ({ ok: true, projects: [] }),
  };
  await serverAccountsStore.refresh();
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider locale="en">
        <ToastProvider>
          <TooltipProvider>
            <ProjectsTab vault={VAULT as never} importDataFromString={() => {}} onBuildLocalPayload={() => ({}) as never} vaultReady />
          </TooltipProvider>
        </ToastProvider>
      </I18nProvider>,
    );
  });
  await flush();
  await act(async () => {
    window.dispatchEvent(new window.CustomEvent(SERVER_PROJECT_REMOVED_EVENT, { detail: { projectId: SPACE, name: 'Проект 2' } }));
  });
  await flush();
  assert.match(window.document.body.textContent ?? '', new RegExp(en['clowderServer.removed.toast'].replace('{project}', 'Проект 2').slice(0, 40)));
  await act(async () => root.unmount());
  container.remove();
});

test('CR-1: member fingerprints, new/changed badges in rotation & remove dialogs, own fingerprint, and explicit accept-new-key confirmation', async () => {
  const myFp = '0000 1111 2222 3333 4444 5555 6666 7777';
  const newFp = 'aaaa bbbb cccc dddd eeee ffff 0000 1111';
  const oldFp = '1111 2222 3333 4444 5555 6666 7777 8888';
  const changedFp = '9999 aaaa bbbb cccc dddd eeee ffff 0000';
  const trustedCalls: unknown[] = [];
  const container = await openServerPage({
    clowderServerMembers: async () => ({
      ok: true,
      role: 'owner',
      owners: [OWNER_ID],
      keyVersion: 1,
      membersEpoch: 1,
      rotationPending: true,
      rotationSuggested: false,
      members: [
        { accountId: OWNER_ID, username: 'alice', displayName: 'Alice', role: 'owner', addedAt: 1, hasCurrentKey: true, bound: true, fingerprint: myFp, pinStatus: 'pinned', me: true },
        { accountId: 'd'.repeat(32), username: 'bob', displayName: 'Bob', role: 'editor', addedAt: 1, hasCurrentKey: true, bound: true, fingerprint: newFp, pinStatus: 'new', me: false },
        { accountId: 'e'.repeat(32), username: 'carl', displayName: 'Carl', role: 'editor', addedAt: 1, hasCurrentKey: true, bound: true, fingerprint: changedFp, pinStatus: 'changed', pinnedFingerprint: oldFp, me: false },
      ],
    }),
    clowderServerTrustMemberKey: async (input: unknown) => {
      trustedCalls.push(input);
      return { ok: true };
    },
  });

  const myEl = container.querySelector('[data-server-my-fingerprint]');
  assert.ok(myEl?.textContent?.includes(myFp), 'own fingerprint is shown in member UI');

  const rotationEl = container.querySelector('[data-server-rotation]');
  assert.ok(rotationEl?.textContent?.includes(newFp), 'rotation notice shows recipient fingerprint');
  assert.ok(rotationEl?.textContent?.includes(changedFp), 'rotation notice shows changed recipient fingerprint');
  assert.ok(rotationEl?.querySelector('[data-pin-status="new"]'), 'rotation notice marks new member');
  assert.ok(rotationEl?.querySelector('[data-pin-status="changed"]'), 'rotation notice marks changed member');

  // Remove dialog shows recipient fingerprints and new/changed badges.
  await click(buttons(container.querySelector(`[data-server-member="${'d'.repeat(32)}"]`)!, en['clowderServer.members.remove'])[0]);
  const removeDialog = window.document.querySelector('[role="dialog"]')!;
  assert.ok(removeDialog.textContent?.includes(changedFp), 'remove dialog shows recipient fingerprint');
  assert.ok(removeDialog.textContent?.includes(en['clowderServer.members.pinChanged']), 'remove dialog marks changed fingerprint');
  await click(buttons(removeDialog, en['common.cancel'])[0]);

  // Explicit accept-new-key confirmation dialog shows both fingerprints and calls clowderServerTrustMemberKey.
  const carlRow = container.querySelector(`[data-server-member="${'e'.repeat(32)}"]`)!;
  await click(buttons(carlRow, en['clowderServer.members.trustKey'])[0]);
  const trustDialog = window.document.querySelector('[role="dialog"]')!;
  assert.ok(trustDialog.textContent?.includes(oldFp), 'trust dialog warns with pinned fingerprint');
  assert.ok(trustDialog.textContent?.includes(changedFp), 'trust dialog warns with new fingerprint');
  await click(buttons(trustDialog, en['clowderServer.members.trustKey'])[0]);
  assert.deepEqual(trustedCalls, [{ serverId: SERVER_ID, projectId: PROJECT_ID, accountId: 'e'.repeat(32), fingerprint: changedFp }]);
});

test('RD-1 + UI-10 + UI-2: rotationOwed shows rotation notice and unrotated secrets warning even when rotationPending is false; failedAfterRemove vs failedAfterPromote', async () => {
  let removeCalls = 0;
  const container = await openServerPage({
    clowderServerMembers: async () => ({ ...membersView({ rotationPending: false }), rotationOwed: true }),
    clowderServerMemberRemove: async () => {
      removeCalls += 1;
      return { ok: true, rotated: null, rotateError: { code: 'internal' } };
    },
  });
  assert.ok(container.querySelector('[data-server-rotation]'), 'rotation notice shown via local rotationOwed');

  const petya = container.querySelector(`[data-server-member="${MEMBER_ID}"]`)!;
  await click(buttons(petya, en['clowderServer.members.remove'])[0]);
  const dialog = window.document.querySelector('[role="dialog"]')!;
  await click(buttons(dialog, en['clowderServer.members.remove'])[0]);
  assert.equal(removeCalls, 1);
  assert.ok(container.querySelector('[data-server-secrets-unrotated]'), 'secrets block warns that key has not changed yet');
  assert.ok(en['clowderServer.rotation.failedAfterRemove'].includes('new edits stay on this device'));
  assert.ok(en['clowderServer.rotation.failedAfterPromote'].includes('Name in the key'));
});

test('MB-10 + MB-5: sole member removing project from this device saves kept rule K versions as personal copies', async () => {
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::team_sync_config_v1`, JSON.stringify({ groupPath: 'Infra', joinDisabled: false }));
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::server_conflicts_v1`, JSON.stringify({
    v: 1,
    items: [{
      collection: 'hosts',
      key: 'h1',
      fields: ['port'],
      at: 1,
      base: { id: 'h1', label: 'web', hostname: '10.0.0.1', port: 22, group: 'Infra' },
      local: { id: 'h1', label: 'web', hostname: '10.0.0.1', port: 2202, group: 'Infra' },
      remote: { id: 'h1', label: 'web', hostname: '10.0.0.1', port: 22, group: 'Infra' },
    }],
  }));
  const applied: unknown[] = [];
  const vaultWithHost = {
    ...VAULT,
    hosts: [{ id: 'h1', label: 'web', hostname: '10.0.0.1', port: 22, group: 'Infra' }],
  };
  const { ToastProvider } = await import('./ui/toast.tsx');
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [serverEntry] }));
  (window as unknown as { netcatty?: unknown }).netcatty = {
    clowderServerList: async () => ({ ok: true, accounts: [account] }),
    clowderServerProjects: async () => ({ ok: true, projects: [] }),
    clowderServerMembers: async () => membersView({
      members: [membersView().members[0]],
    }),
    clowderServerInvites: async () => ({ ok: true, invites: [] }),
  };
  await serverAccountsStore.refresh();
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider locale="en">
        <ToastProvider>
          <TooltipProvider>
            <ProjectsTab
              vault={vaultWithHost as never}
              importDataFromString={(raw) => { applied.push(JSON.parse(raw)); }}
              onBuildLocalPayload={() => ({}) as never}
              vaultReady
            />
          </TooltipProvider>
        </ToastProvider>
      </I18nProvider>,
    );
  });
  await flush();
  await click(buttons(container.querySelector(`[data-project-id="${SPACE}"]`)!, en['projects.list.open'])[0]);
  await click(buttons(container, en['clowderServer.leave.removeHereButton'])[0]);
  const dialog = window.document.querySelector('[role="dialog"]')!;
  assert.match(dialog.textContent ?? '', /personal copies/);
  await click(buttons(dialog, en['clowderServer.leave.removeHereButton'])[0]);
  await flush();
  assert.equal(applied.length, 1, 'kept rule K version was saved as a personal copy');
  const hosts = (applied[0] as { hosts: Array<{ group: string; port: number }> }).hosts;
  assert.ok(hosts.some((h) => h.group === 'Infra_mine' && h.port === 2202), 'personal copy has kept port in Infra_mine');
  await act(async () => root.unmount());
  container.remove();
});

/**
 * Fork (clowder server, B3): «Серверы Clowder» under the projects list
 * (docs/clowder/server-design.md 5.1, 5.3, 5.5) against a fake bridge: connect
 * with a setup code and keep the dialog until the recovery code is saved, log
 * in again from a card, devices (end / lost), change the password, log out.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// A fixed userAgent: jsdom's default names the host (darwin, linux), and the
// default device name follows it (B3 review 3.11).
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  pretendToBeVisual: true,
  url: 'http://localhost',
  resources: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Clowder/1.1.1' },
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
for (const name of ['DocumentFragment', 'HTMLDivElement', 'HTMLSpanElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Text', 'Range', 'Selection', 'HTMLElement', 'HTMLButtonElement', 'Element', 'SVGElement', 'Node',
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
const { ServerAccountsSection } = await import('./clowderServer/ServerAccountsSection.tsx');
const { UnconfirmedRecoveryHost } = await import('./clowderServer/ServerRecoveryCodeDialog.tsx');
const { serverAccountsStore } = await import('../application/state/clowderServer/serverAccountsStore.ts');
const { default: en } = await import('../application/i18n/locales/en.ts');

const URL_ = 'https://clowder.example.com';
const account = (over: Record<string, unknown> = {}) => ({
  serverId: 'sabcdefghijklmno', url: URL_, accountId: 'a'.repeat(32), username: 'ivan', displayName: 'Ivan',
  serverRole: 'admin', canCreateProjects: true, instanceId: 'i'.repeat(32), serverVersion: '0.3.0',
  deviceName: 'Clowder · macOS', addedAt: 1, needsLogin: false, pendingKeys: 0, recoveryUnconfirmed: false, rejoinNeeded: 0, ...over,
});

type Call = { name: string; input: unknown };
function fakeBridge(state: { accounts: unknown[] }, answers: Record<string, (input: never) => unknown> = {}) {
  const calls: Call[] = [];
  const method = (name: string, fallback: (input: never) => unknown) => async (input: never) => {
    calls.push({ name, input });
    return (answers[name] ?? fallback)(input);
  };
  const bridge = {
    clowderServerList: method('list', () => ({ ok: true, accounts: state.accounts })),
    clowderServerInspectCode: method('inspect', () => ({ ok: true, kind: 'setup', url: URL_ })),
    clowderServerRegister: method('register', () => {
      state.accounts = [account()];
      return { ok: true, account: account(), recoveryCode: 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ', joined: null };
    }),
    clowderServerLogin: method('login', () => {
      state.accounts = [account()];
      return { ok: true, account: account() };
    }),
    clowderServerRecover: method('recover', () => ({ ok: true, account: account(), recoveryCode: 'NEWC-ODE' })),
    clowderServerChangePassword: method('changePassword', () => ({ ok: true })),
    clowderServerDevices: method('devices', () => ({
      ok: true,
      devices: [
        { id: 'd1', deviceName: 'Clowder · macOS', createdAt: 1, lastSeenAt: 2, expiresAt: 3, current: true },
        { id: 'd2', deviceName: 'Old laptop', createdAt: 1, lastSeenAt: 1_700_000_000_000, expiresAt: 3, current: false },
      ],
    })),
    clowderServerRevokeDevice: method('revokeDevice', () => ({ ok: true })),
    clowderServerLogout: method('logout', () => {
      state.accounts = [];
      return { ok: true, serverLoggedOut: false };
    }),
    clowderServerRecoveryCode: method('recoveryCode', () => ({ ok: true, recoveryCode: 'KEPT-CODE-AAAA-BBBB-CCCC-DDDD-EE' })),
    clowderServerConfirmRecovery: method('confirmRecovery', () => {
      state.accounts = state.accounts.map((a) => ({ ...(a as object), recoveryUnconfirmed: false }));
      return { ok: true };
    }),
  };
  return { bridge, calls };
}

const flush = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 5));
});

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => {
  for (const unmount of [...mounted]) await unmount();
  delete (window as unknown as { netcatty?: unknown }).netcatty;
});

async function mount(bridge: unknown, view: React.ReactNode = <ServerAccountsSection />) {
  (window as unknown as { netcatty?: unknown }).netcatty = bridge;
  await serverAccountsStore.refresh();
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider locale="en">
        <TooltipProvider>{view}</TooltipProvider>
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

const body = () => window.document.body;
const button = (label: string) => {
  const found = [...body().querySelectorAll('button')].filter((b) => b.textContent?.trim() === label);
  assert.equal(found.length > 0, true, `button «${label}»`);
  return found[found.length - 1] as HTMLButtonElement;
};
const click = async (element: Element) => {
  await act(async () => {
    (element as HTMLElement).click();
  });
  await flush();
};
const typeInto = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  const proto = element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value);
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
});
const dialog = () => body().querySelector('[role="dialog"]');
const fieldByLabel = (label: string) => {
  const node = [...body().querySelectorAll('[role="dialog"] label')].find((l) => l.textContent?.trim() === label);
  assert.ok(node, `field «${label}»`);
  return node!.parentElement!.querySelector('input, textarea') as HTMLInputElement;
};
const escape = () => act(async () => {
  window.document.activeElement?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
});

test('without the bridge (a browser build) the section is not shown', async () => {
  const container = await mount(undefined);
  assert.equal(container.textContent?.includes(en['clowderServer.section.title']), false);
  assert.equal(container.textContent?.includes(en['clowderServer.error.bridge_unavailable']), false);
});

test('connect with a setup code: register, then the recovery code holds the dialog until «I saved it»', async () => {
  const state = { accounts: [] as unknown[] };
  const { bridge, calls } = fakeBridge(state);
  const container = await mount(bridge);
  assert.ok(container.textContent?.includes(en['clowderServer.section.empty']));

  await click(button(en['clowderServer.section.connect']));
  await typeInto(fieldByLabel(en['clowderServer.connect.codeLabel']), '  clowder:setup:1:abc  ');
  await click(button(en['clowderServer.connect.next']));
  assert.deepEqual(calls.at(-1), { name: 'inspect', input: { text: '  clowder:setup:1:abc  ' } });
  assert.ok(dialog()?.textContent?.includes('clowder.example.com'));

  await typeInto(fieldByLabel(en['clowderServer.form.username']), 'Ivan');
  await typeInto(fieldByLabel(en['clowderServer.form.displayName']), 'Ivan P.');
  await typeInto(fieldByLabel(en['clowderServer.form.password']), 'short');
  await typeInto(fieldByLabel(en['clowderServer.form.passwordRepeat']), 'short');
  await click(button(en['clowderServer.register.submit']));
  assert.ok(dialog()?.textContent?.includes(en['clowderServer.form.tooShort']));
  assert.equal(calls.some((c) => c.name === 'register'), false, 'a short password never leaves the form');

  await typeInto(fieldByLabel(en['clowderServer.form.password']), 'correct horse battery');
  await typeInto(fieldByLabel(en['clowderServer.form.passwordRepeat']), 'correct horse battery');
  await click(button(en['clowderServer.register.submit']));
  assert.deepEqual(calls.find((c) => c.name === 'register')?.input, {
    code: 'clowder:setup:1:abc', username: 'Ivan', displayName: 'Ivan P.', password: 'correct horse battery', deviceName: 'Clowder · macOS',
  });
  assert.ok(dialog()?.textContent?.includes('ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ'));

  await escape();
  await flush();
  assert.ok(dialog(), 'Escape does not close over an unsaved recovery code');
  assert.equal(button(en['clowderServer.recovery.done']).disabled, true);

  await click([...body().querySelectorAll('[role="dialog"] input[type="checkbox"]')][0]);
  await click(button(en['clowderServer.recovery.done']));
  assert.equal(dialog(), null);
  assert.ok(container.querySelector('[data-server-id="sabcdefghijklmno"]'), 'the new account is listed');
  // «Done» tells main the code is saved: it leaves this device (3.3).
  assert.deepEqual(calls.filter((c) => c.name === 'confirmRecovery').map((c) => c.input), [{ serverId: 'sabcdefghijklmno' }]);
});

test('a card whose session ended: «Log in» opens the login form for that server and user', async () => {
  const state = { accounts: [account({ needsLogin: true })] as unknown[] };
  const { bridge, calls } = fakeBridge(state);
  await mount(bridge);
  await click(button(en['clowderServer.card.login']));
  assert.equal(fieldByLabel(en['clowderServer.form.server']).value, URL_);
  assert.equal(fieldByLabel(en['clowderServer.form.username']).value, 'ivan');
  await typeInto(fieldByLabel(en['clowderServer.form.password']), 'correct horse battery');
  await click(button(en['clowderServer.login.submit']));
  assert.deepEqual(calls.find((c) => c.name === 'login')?.input, {
    url: URL_, username: 'ivan', password: 'correct horse battery', deviceName: 'Clowder · macOS',
  });
  assert.equal(dialog(), null);
  // Opened again from «Connect server»: back at the code, not at «done».
  await click(button(en['clowderServer.section.connect']));
  assert.ok(fieldByLabel(en['clowderServer.connect.codeLabel']));
});

test('devices: end a session, or mark a device lost after a confirmation', async () => {
  const { bridge, calls } = fakeBridge({ accounts: [account()] });
  await mount(bridge);
  await click(button(en['clowderServer.card.devices']));
  assert.ok(dialog()?.textContent?.includes('Old laptop'));
  assert.ok(dialog()?.textContent?.includes(en['clowderServer.devices.current']));
  await click(button(en['clowderServer.devices.end']));
  assert.deepEqual(calls.filter((c) => c.name === 'revokeDevice').map((c) => c.input), [{ serverId: 'sabcdefghijklmno', deviceId: 'd2', lost: false }]);
  await click(button(en['clowderServer.devices.lost']));
  assert.equal(calls.filter((c) => c.name === 'revokeDevice').length, 1, 'nothing before the confirmation');
  await click(button(en['clowderServer.devices.lost']));
  assert.deepEqual(calls.filter((c) => c.name === 'revokeDevice').at(-1)?.input, { serverId: 'sabcdefghijklmno', deviceId: 'd2', lost: true });
});

test('change the password: the repeat must match; other sessions end by default', async () => {
  const { bridge, calls } = fakeBridge({ accounts: [account()] });
  await mount(bridge);
  await click(button(en['clowderServer.card.password']));
  await typeInto(fieldByLabel(en['clowderServer.form.currentPassword']), 'old password 12');
  await typeInto(fieldByLabel(en['clowderServer.form.newPassword']), 'new password 1234');
  await typeInto(fieldByLabel(en['clowderServer.form.passwordRepeat']), 'new password 12345');
  await click(button(en['clowderServer.password.submit']));
  assert.ok(dialog()?.textContent?.includes(en['clowderServer.form.mismatch']));
  assert.equal(calls.some((c) => c.name === 'changePassword'), false);
  await typeInto(fieldByLabel(en['clowderServer.form.passwordRepeat']), 'new password 1234');
  await click(button(en['clowderServer.password.submit']));
  assert.deepEqual(calls.find((c) => c.name === 'changePassword')?.input, {
    serverId: 'sabcdefghijklmno', currentPassword: 'old password 12', newPassword: 'new password 1234', revokeOtherSessions: true,
  });
  assert.equal(dialog(), null);
});

test('log out after a confirmation; the account leaves the list', async () => {
  const { bridge, calls } = fakeBridge({ accounts: [account()] });
  const container = await mount(bridge);
  await click(button(en['clowderServer.card.logout']));
  assert.equal(calls.some((c) => c.name === 'logout'), false);
  assert.ok(dialog()?.textContent?.includes('clowder.example.com'));
  await click(button(en['clowderServer.logout.confirm']));
  assert.deepEqual(calls.find((c) => c.name === 'logout')?.input, { serverId: 'sabcdefghijklmno' });
  assert.equal(container.querySelector('[data-server-id]'), null);
  assert.ok(container.textContent?.includes(en['clowderServer.section.empty']));
});

test('a registration the server applied but this device could not keep: the code is shown with what to do', async () => {
  const state = { accounts: [] as unknown[] };
  const { bridge } = fakeBridge(state, {
    register: () => ({ ok: false, error: { code: 'store_write' }, recoveryCode: 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ', applied: 'yes' }),
  });
  await mount(bridge);
  await click(button(en['clowderServer.section.connect']));
  await typeInto(fieldByLabel(en['clowderServer.connect.codeLabel']), 'clowder:setup:1:abc');
  await click(button(en['clowderServer.connect.next']));
  await typeInto(fieldByLabel(en['clowderServer.form.username']), 'ivan');
  await typeInto(fieldByLabel(en['clowderServer.form.displayName']), 'Ivan');
  await typeInto(fieldByLabel(en['clowderServer.form.password']), 'correct horse battery');
  await typeInto(fieldByLabel(en['clowderServer.form.passwordRepeat']), 'correct horse battery');
  await click(button(en['clowderServer.register.submit']));
  const text = dialog()?.textContent ?? '';
  assert.ok(text.includes('ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ'));
  assert.ok(text.includes(en['clowderServer.recovery.notice.registerApplied']));
  assert.ok(text.includes(en['clowderServer.error.store_write']));
  await click([...body().querySelectorAll('[role="dialog"] input[type="checkbox"]')][0]);
  await click(button(en['clowderServer.recovery.done']));
  assert.equal(dialog(), null, '«Done» closes it though no account was kept');
});

test('log out with project keys the server has not taken: a second confirmation, then forced', async () => {
  const { bridge, calls } = fakeBridge({ accounts: [account({ pendingKeys: 1 })] }, {
    logout: (input: { force?: boolean }) => (input.force ? { ok: true, serverLoggedOut: true } : { ok: false, error: { code: 'pending_keys' } }),
  });
  await mount(bridge);
  await click(button(en['clowderServer.card.logout']));
  await click(button(en['clowderServer.logout.confirm']));
  assert.ok(dialog()?.textContent?.includes(en['clowderServer.logout.pendingTitle']));
  await click(button(en['clowderServer.logout.pendingConfirm']));
  assert.deepEqual(calls.filter((c) => c.name === 'logout').map((c) => c.input), [
    { serverId: 'sabcdefghijklmno' },
    { serverId: 'sabcdefghijklmno', force: true },
  ]);
  assert.equal(dialog(), null);
});

// B3 review 3.3: a code that was never confirmed (the window closed, the app
// crashed on that step) is kept by main: the card says so and shows it.
test('a card with an unconfirmed recovery code: «Show» brings the kept code; «Done» confirms it', async () => {
  const { bridge, calls } = fakeBridge({ accounts: [account({ recoveryUnconfirmed: true })] });
  const container = await mount(bridge);
  assert.ok(container.textContent?.includes(en['clowderServer.card.recoveryUnconfirmed']));
  await click(button(en['clowderServer.card.showRecovery']));
  assert.deepEqual(calls.find((c) => c.name === 'recoveryCode')?.input, { serverId: 'sabcdefghijklmno' });
  assert.ok(dialog()?.textContent?.includes('KEPT-CODE-AAAA-BBBB-CCCC-DDDD-EE'));
  assert.equal(button(en['clowderServer.recovery.done']).disabled, true);
  await click([...body().querySelectorAll('[role="dialog"] input[type="checkbox"]')][0]);
  await click(button(en['clowderServer.recovery.done']));
  assert.deepEqual(calls.filter((c) => c.name === 'confirmRecovery').map((c) => c.input), [{ serverId: 'sabcdefghijklmno' }]);
  assert.equal(dialog(), null);
  assert.equal(container.textContent?.includes(en['clowderServer.card.recoveryUnconfirmed']), false);
});

test('at start, a kept unconfirmed recovery code is shown again; «Later» keeps it for the next start', async () => {
  const { bridge, calls } = fakeBridge({ accounts: [account({ recoveryUnconfirmed: true })] });
  await mount(bridge, <UnconfirmedRecoveryHost />);
  assert.ok(dialog()?.textContent?.includes('KEPT-CODE-AAAA-BBBB-CCCC-DDDD-EE'));
  assert.ok(dialog()?.textContent?.includes('clowder.example.com'));
  await click(button(en['clowderServer.recoveryAgain.later']));
  assert.equal(dialog(), null);
  assert.equal(calls.some((c) => c.name === 'confirmRecovery'), false);

  const confirmed = fakeBridge({ accounts: [account()] });
  await mount(confirmed.bridge, <UnconfirmedRecoveryHost />);
  assert.equal(dialog(), null, 'nothing to show');
  assert.equal(confirmed.calls.some((c) => c.name === 'recoveryCode'), false);
});

// Independent review of the B3 fixes, C4: logging out over an unconfirmed
// recovery code shows the code first instead of erasing it.
test('log out with an unconfirmed recovery code: the code is shown, nothing is erased', async () => {
  const { bridge, calls } = fakeBridge({ accounts: [account({ recoveryUnconfirmed: true })] }, {
    logout: () => ({ ok: false, error: { code: 'recovery_unconfirmed' } }),
  });
  await mount(bridge);
  await click(button(en['clowderServer.card.logout']));
  await click(button(en['clowderServer.logout.confirm']));
  assert.deepEqual(calls.filter((c) => c.name === 'logout').map((c) => c.input), [{ serverId: 'sabcdefghijklmno' }]);
  assert.ok(dialog()?.textContent?.includes('KEPT-CODE-AAAA-BBBB-CCCC-DDDD-EE'), 'the code is not shown');
});

test('B5: an invite to a server this device has an account on: «Join the project» takes it into that account and opens the project', async () => {
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [] }));
  const state = { accounts: [account()] as unknown[] };
  const opened: string[] = [];
  const { bridge, calls } = fakeBridge(state, {
    inspect: () => ({ ok: true, kind: 'invite', url: URL_, serverId: 'sabcdefghijklmno' }),
  });
  const withAccept = {
    ...bridge,
    clowderServerProjects: async () => ({ ok: true, projects: [] }),
    clowderServerInviteAccept: async (input: unknown) => {
      calls.push({ name: 'inviteAccept', input });
      return { ok: true, joined: { projectId: 'c'.repeat(32), role: 'editor', keyVersion: 2, invitedBy: 'b'.repeat(32), name: 'Проект 2', spaceId: 'pspacespacespace' } };
    },
  };
  await mount(withAccept, <ServerAccountsSection onOpenProject={(id) => opened.push(id)} />);
  await click(button(en['clowderServer.section.connect']));
  await typeInto(fieldByLabel(en['clowderServer.connect.codeLabel']), 'clowder:srv:1:abc:https://clowder.example.com');
  await click(button(en['clowderServer.connect.next']));
  assert.ok(body().querySelector('[data-server-accept]')?.textContent?.includes('ivan'), 'the account the invite goes into');
  assert.equal([...body().querySelectorAll('[role="dialog"] label')].some((l) => l.textContent?.trim() === en['clowderServer.form.password']), false, 'no new account');
  await click(button(en['clowderServer.invites.accept']));
  assert.deepEqual(calls.find((c) => c.name === 'inviteAccept')?.input, { serverId: 'sabcdefghijklmno', code: 'clowder:srv:1:abc:https://clowder.example.com' });
  assert.equal(dialog(), null);
  assert.deepEqual(opened, ['pspacespacespace']);
  const registry = JSON.parse(window.localStorage.getItem('clowder_projects_v1')!);
  assert.deepEqual(registry.projects.map((p: { id: string; type: string; server: { projectId: string; role: string } }) => [p.id, p.type, p.server.projectId, p.server.role]),
    [['pspacespacespace', 'server', 'c'.repeat(32), 'editor']]);
});

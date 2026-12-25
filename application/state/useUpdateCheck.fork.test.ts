// Fork (Clowder team sync): the fork never checks for updates (FORK_AUTO_UPDATE_ENABLED
// is false). "Check for updates" must say so and point to the fork's Releases
// page instead of silently doing nothing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import en from '../i18n/locales/en.ts';
import ru from '../i18n/locales/ru.ts';
import {
  FORK_AUTO_UPDATE_ENABLED,
  FORK_RELEASES_API_URL,
  FORK_RELEASES_URL,
} from '../../infrastructure/config/forkInfo.ts';
import {
  UPDATE_RELEASES_API_URL,
  UPDATE_RELEASES_PAGE_URL,
  getReleaseUrl,
  getReleasesUrl,
} from '../../infrastructure/services/updateService.ts';

type Hook = ReturnType<typeof import('./useUpdateCheck.ts')['useUpdateCheck']>;

function installGlobals(context: TestContext) {
  const store = new Map<string, string>();
  const fakeStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
  };
  const opened: string[] = [];
  const bridgeCalls: string[] = [];
  const fetchCalls: string[] = [];
  const record = (name: string, value: unknown = undefined) => async () => {
    bridgeCalls.push(name);
    return value;
  };
  const fakeWindow = Object.assign(new EventTarget(), {
    netcatty: {
      openExternal: async (url: string) => {
        opened.push(url);
      },
      getAppInfo: record('getAppInfo', { name: 'Netcatty', version: '1.0.0', platform: 'darwin' }),
      getUpdateStatus: record('getUpdateStatus', { status: 'idle' }),
      checkForUpdate: record('checkForUpdate', { available: false, supported: false }),
      downloadUpdate: record('downloadUpdate', { success: false }),
      installUpdate: record('installUpdate'),
    },
    open: (url: string) => {
      opened.push(`window.open:${url}`);
    },
  });
  const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = {
    act: globals.IS_REACT_ACT_ENVIRONMENT,
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    fetch: Object.getOwnPropertyDescriptor(globalThis, 'fetch'),
  };
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, 'localStorage', { value: fakeStorage, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'fetch', {
    value: async (url: string) => {
      fetchCalls.push(String(url));
      throw new Error('no network in tests');
    },
    configurable: true,
    writable: true,
  });
  context.after(() => {
    globals.IS_REACT_ACT_ENVIRONMENT = previous.act;
    for (const key of ['localStorage', 'window', 'fetch'] as const) {
      const descriptor = previous[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  return { opened, bridgeCalls, fetchCalls };
}

async function mountHook(context: TestContext, options?: { enabled?: boolean }) {
  const { useUpdateCheck } = await import('./useUpdateCheck.ts');
  const current: { hook: Hook | null } = { hook: null };
  const Probe = () => {
    current.hook = useUpdateCheck(options);
    return null;
  };
  let renderer: ReactTestRenderer | null = null;
  await act(async () => {
    renderer = create(React.createElement(Probe));
  });
  context.after(async () => {
    await act(async () => renderer?.unmount());
  });
  return current;
}

test('fork build: "Check for updates" reports that update checks are off', async (context) => {
  assert.equal(FORK_AUTO_UPDATE_ENABLED, false);
  const calls = installGlobals(context);
  const current = await mountHook(context);
  assert.equal(current.hook!.updateState.manualCheckStatus, 'idle');

  let result: unknown = 'not called';
  await act(async () => {
    result = await current.hook!.checkNow();
  });

  assert.equal(result, null);
  assert.equal(current.hook!.updateState.manualCheckStatus, 'disabled');
  assert.equal(current.hook!.updateState.hasUpdate, false);
  // Still no update traffic of any kind.
  assert.deepEqual(calls.bridgeCalls, []);
  assert.deepEqual(calls.fetchCalls, []);
});

test('fork build: the releases link opens the fork\'s Releases page', async (context) => {
  const calls = installGlobals(context);
  const current = await mountHook(context);

  await act(async () => {
    await current.hook!.openReleasePage();
  });

  assert.deepEqual(calls.opened, [FORK_RELEASES_URL]);
  assert.match(FORK_RELEASES_URL, /^https:\/\/github\.com\/cipheroute\/clowder-ssh\/releases$/);
  assert.equal(FORK_RELEASES_API_URL, 'https://api.github.com/repos/cipheroute/clowder-ssh/releases/latest');
  assert.equal(UPDATE_RELEASES_API_URL, FORK_RELEASES_API_URL);
  assert.equal(UPDATE_RELEASES_PAGE_URL, FORK_RELEASES_URL);
  assert.equal(getReleaseUrl(), FORK_RELEASES_URL);
  assert.equal(getReleaseUrl('2.0.0'), 'https://github.com/cipheroute/clowder-ssh/releases/tag/v2.0.0');
  assert.equal(getReleasesUrl('2.0.0'), 'https://github.com/cipheroute/clowder-ssh/releases/tag/v2.0.0');
  assert.equal(getReleasesUrl(), 'https://github.com/cipheroute/clowder-ssh/releases/latest');
});

test('a hook switched off by its caller stays silent', async (context) => {
  installGlobals(context);
  const current = await mountHook(context, { enabled: false });

  await act(async () => {
    await current.hook!.checkNow();
  });

  assert.equal(current.hook!.updateState.manualCheckStatus, 'idle');
});

test('both settings tabs show the note and the releases link for the disabled status', () => {
  const systemTab = readFileSync(new URL('../../components/settings/tabs/SettingsSystemTab.tsx', import.meta.url), 'utf8');
  assert.match(
    systemTab,
    /manualCheckStatus === 'disabled' && \(\s*<p className="text-sm text-muted-foreground">\s*\{t\('settings\.update\.disabledInBuild'\)\}/,
  );
  assert.match(systemTab, /manualCheckStatus === 'error' \|\| updateState\.manualCheckStatus === 'disabled' \|\|[^\n]*\) && \(\s*<Button variant="ghost" size="sm" onClick=\{openReleasePage\}>/);

  const applicationTab = readFileSync(new URL('../../components/SettingsApplicationTab.tsx', import.meta.url), 'utf8');
  assert.match(
    applicationTab,
    /manualCheckStatus === 'disabled' && \([\s\S]{0,200}\{t\("settings\.update\.disabledInBuild"\)\}[\s\S]{0,200}onClick=\{\(\) => void openReleasePage\(\)\}/,
  );
});

test('the disabled-update note exists in en and ru', () => {
  for (const [name, messages] of [['en', en], ['ru', ru]] as const) {
    const note = messages['settings.update.disabledInBuild'];
    assert.ok(note && note.trim().length > 0, `${name} needs settings.update.disabledInBuild`);
    assert.match(note, /Releases/);
  }
  assert.notEqual(ru['settings.update.disabledInBuild'], en['settings.update.disabledInBuild']);
});

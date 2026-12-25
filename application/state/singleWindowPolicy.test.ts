import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);

test('createAppWindowOpenHandler routes OAuth and external URLs to system browser without spawning in-app popup windows', () => {
  const { createExternalWindowApi } = require('../../electron/bridges/windowManager/externalWindows.cjs');
  const openedExternal: string[] = [];
  const api = createExternalWindowApi({
    mainWindow: null,
    currentTheme: 'dark',
    THEME_COLORS: { dark: { background: '#09090b' }, light: { background: '#ffffff' } },
  });

  const handler = api.createAppWindowOpenHandler(
    {
      openExternal: async (url: string) => {
        openedExternal.push(url);
      },
    },
    { backgroundColor: '#09090b' },
  );

  const googleResult = handler({ url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test' });
  const msResult = handler({ url: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize' });
  const docsResult = handler({ url: 'https://github.com/cipheroute/clowder-ssh' });

  assert.deepEqual(googleResult, { action: 'deny' });
  assert.deepEqual(msResult, { action: 'deny' });
  assert.deepEqual(docsResult, { action: 'deny' });
  assert.deepEqual(openedExternal, [
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=test',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    'https://github.com/cipheroute/clowder-ssh',
  ]);
});

test('single-window policy keeps settings, system manager terminals, tabs, and tray clicks in one window', () => {
  const registerBridges = readFileSync(new URL('../../electron/main/registerBridges.cjs', import.meta.url), 'utf8');
  const trayBridge = readFileSync(new URL('../../electron/bridges/globalShortcutBridge.cjs', import.meta.url), 'utf8');
  const tabMenu = readFileSync(new URL('../../components/top-tabs/SessionTabContextMenuContent.tsx', import.meta.url), 'utf8');
  const sysBackend = readFileSync(new URL('./useSystemManagerBackend.ts', import.meta.url), 'utf8');

  // IPC netcatty:settings:open routes into the live main window
  assert.match(registerBridges, /netcatty:settings:open-in-window/);
  // System Manager interactive terminals open as tabs in the main window
  assert.match(sysBackend, /sessionRuntime\?\.createSessionFromCloneSource/);
  // Session tab context menu does not offer Copy Tab to New Window
  assert.doesNotMatch(tabMenu, /tabs\.copyTabToNewWindow/);
  // Tray icon click opens/focuses main window instead of toggling floating trayPanelWindow
  const trayClickBlock = trayBridge.slice(
    trayBridge.indexOf('tray = new Tray('),
    trayBridge.indexOf('System tray created'),
  );
  assert.doesNotMatch(trayClickBlock, /toggleTrayPanel\(/);
  assert.match(trayClickBlock, /openMainWindow\(\)/);
});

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

  // IPC netcatty:settings:open routes into the live main window without spawning a settings BrowserWindow
  assert.match(registerBridges, /netcatty:settings:open-in-window/);
  assert.match(registerBridges, /showAndFocusMainWindow/);
  const settingsOpenBlock = registerBridges.slice(
    registerBridges.indexOf('ipcMain.handle("netcatty:settings:open"'),
    registerBridges.indexOf('ipcMain.handle("netcatty:window:openSession"'),
  );
  assert.doesNotMatch(settingsOpenBlock, /openSettingsWindow\(/);
  assert.match(settingsOpenBlock, /ensureMainWindow\(/);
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
  // Tray context menu is attached across all platforms (not Linux-only)
  const updateTrayMenuBlock = trayBridge.slice(
    trayBridge.indexOf('function updateTrayMenu()'),
    trayBridge.indexOf('function setTrayMenuData('),
  );
  assert.match(updateTrayMenuBlock, /tray\.setContextMenu\(menu\)/);
  assert.doesNotMatch(updateTrayMenuBlock, /tray\.setContextMenu\(null\)/);
});

test('in-window settings isolates focus, underlying inert surfaces, SFTP, plugin views, and branding', () => {
  const settingsLayer = readFileSync(new URL('../app/InWindowSettingsLayer.tsx', import.meta.url), 'utf8');
  const appView = readFileSync(new URL('../app/AppView.tsx', import.meta.url), 'utf8');
  const sftpShortcuts = readFileSync(new URL('../../components/sftp/hooks/useSftpKeyboardShortcuts.ts', import.meta.url), 'utf8');
  const pluginLifecycle = readFileSync(new URL('./usePluginViewLifecycle.ts', import.meta.url), 'utf8');
  const settingsPage = readFileSync(new URL('../../components/SettingsPage.tsx', import.meta.url), 'utf8');
  const systemTab = readFileSync(new URL('../../components/settings/tabs/SettingsSystemTab.tsx', import.meta.url), 'utf8');
  const syncStatusButton = readFileSync(new URL('../../components/SyncStatusButton.tsx', import.meta.url), 'utf8');
  const aiSidePanel = readFileSync(new URL('../../components/AIChatSidePanel.tsx', import.meta.url), 'utf8');
  const oauthBridge = readFileSync(new URL('../../electron/bridges/oauthBridge.cjs', import.meta.url), 'utf8');
  const trayPanel = readFileSync(new URL('../../components/TrayPanel.tsx', import.meta.url), 'utf8');

  assert.match(settingsLayer, /tabIndex=\{-1\}/);
  assert.match(settingsLayer, /isAppLockOverlayActive\(\)/);
  assert.match(appView, /inert=\{isInWindowSettingsOpen \? true : undefined\}/);
  assert.match(appView, /aria-hidden=\{isInWindowSettingsOpen \|\| undefined\}/);
  assert.match(sftpShortcuts, /isInWindowSettingsOpen\(\)/);
  assert.match(pluginLifecycle, /useInWindowSettingsOpen\(\)/);
  assert.match(pluginLifecycle, /setViewVisibility\(instance\.id, false\)/);
  assert.doesNotMatch(settingsPage, /<div className="hidden sm:block">\s*<SettingsSearchControl/);
  assert.match(systemTab, /setIsHotkeyRecording/);
  assert.match(syncStatusButton, /queueSettingsFocus\(\{ tab: 'sync', syncSubTab: 'personal'/);
  assert.match(aiSidePanel, /queueSettingsFocus\(\{ tab: 'ai'/);
  assert.doesNotMatch(oauthBridge, /Netcatty/);
  assert.doesNotMatch(trayPanel, />Netcatty</);
});

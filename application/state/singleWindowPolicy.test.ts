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
  // Session tab context menu does not offer Copy/Move Tab to New Window
  assert.doesNotMatch(tabMenu, /tabs\.copyTabToNewWindow/);
  assert.doesNotMatch(tabMenu, /tabs\.moveTabToNewWindow/);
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
  assert.match(pluginLifecycle, /isInWindowSettingsOpen\(\)/);
  assert.doesNotMatch(settingsPage, /<div className="hidden sm:block">\s*<SettingsSearchControl/);
  assert.match(systemTab, /setIsHotkeyRecording/);
  assert.match(syncStatusButton, /queueSettingsFocus\(\{ tab: 'sync', syncSubTab: 'personal'/);
  assert.match(aiSidePanel, /queueSettingsFocus\(\{ tab: 'ai'/);
  assert.doesNotMatch(oauthBridge, /Netcatty/);
  assert.doesNotMatch(trayPanel, />Netcatty</);
});

test('single-window policy disables EditorWindow and Remote Desktop extra-window pop-outs and uses Clowder branding', () => {
  const appView = readFileSync(new URL('../app/AppView.tsx', import.meta.url), 'utf8');
  const topTabItems = readFileSync(new URL('../../components/top-tabs/TopTabItems.tsx', import.meta.url), 'utf8');
  const textEditorPane = readFileSync(new URL('../../components/editor/TextEditorPane.tsx', import.meta.url), 'utf8');
  const textEditorTabView = readFileSync(new URL('../../components/editor/TextEditorTabView.tsx', import.meta.url), 'utf8');
  const textEditorModal = readFileSync(new URL('../../components/TextEditorModal.tsx', import.meta.url), 'utf8');
  const sftpOverlays = readFileSync(new URL('../../components/sftp/SftpOverlays.tsx', import.meta.url), 'utf8');
  const sftpPaneCallbacks = readFileSync(new URL('../../components/sftp/hooks/useSftpViewPaneCallbacks.ts', import.meta.url), 'utf8');
  const sftpFileOps = readFileSync(new URL('../../components/sftp/hooks/useSftpViewFileOps.ts', import.meta.url), 'utf8');
  const sftpSidePanel = readFileSync(new URL('../../components/SftpSidePanel.tsx', import.meta.url), 'utf8');
  const terminalLayerSupport = readFileSync(new URL('../../components/terminalLayer/TerminalLayerSupport.tsx', import.meta.url), 'utf8');
  const remoteDesktopPane = readFileSync(new URL('../../components/remoteDesktop/RemoteDesktopPane.tsx', import.meta.url), 'utf8');
  const remoteDesktopToolbar = readFileSync(new URL('../../components/remoteDesktop/RemoteDesktopToolbar.tsx', import.meta.url), 'utf8');

  // EditorWindow pop-out controls & wiring are disabled in single-window mode
  assert.doesNotMatch(appView, /popOutEditorTab/);
  assert.doesNotMatch(appView, /onPopOutEditorTab=/);
  assert.doesNotMatch(appView, /<LazyTextEditorTabView[\s\S]*?onPopOut=/);
  assert.doesNotMatch(topTabItems, /sftp\.editor\.popOut/);
  assert.doesNotMatch(textEditorPane, /sftp\.editor\.popOut/);
  assert.doesNotMatch(textEditorTabView, /onPopOut=\{/);
  assert.doesNotMatch(textEditorModal, /onPopOut=\{/);
  assert.doesNotMatch(sftpOverlays, /onPopOut=\{/);
  assert.match(sftpPaneCallbacks, /onPopOut:\s*undefined/);
  assert.doesNotMatch(sftpFileOps, /popOutEditorTab/);
  assert.doesNotMatch(sftpSidePanel, /onPopOut=\{/);

  // Remote Desktop extra-window pop-out controls & wiring are disabled
  assert.doesNotMatch(appView, /<TerminalLayerMount[\s\S]*?onCopySessionToNewWindow=/);
  assert.doesNotMatch(terminalLayerSupport, /<LazyRemoteDesktopPane[\s\S]*?onPopOut=/);
  assert.doesNotMatch(remoteDesktopPane, /<RemoteDesktopToolbar[\s\S]*?onPopOut=/);
  assert.doesNotMatch(remoteDesktopToolbar, /remoteDesktop\.toolbar\.popOut/);

  // Remote Desktop user-visible strings use Clowder branding
  assert.doesNotMatch(remoteDesktopPane, /Netcatty runs full desktop mode/);
  assert.match(remoteDesktopPane, /Clowder runs full desktop mode/);
  assert.doesNotMatch(remoteDesktopToolbar, /on Netcatty/);
  assert.match(remoteDesktopToolbar, /on Clowder/);
});

test('Remote Desktop keyboard grab, PluginViewPopover, and background window keydown handlers yield to InWindowSettingsLayer and AppLockOverlay', () => {
  const remoteDesktopPane = readFileSync(new URL('../../components/remoteDesktop/RemoteDesktopPane.tsx', import.meta.url), 'utf8');
  const snipOverlay = readFileSync(new URL('../../components/remoteDesktop/RemoteDesktopSnipOverlay.tsx', import.meta.url), 'utf8');
  const aiOverlay = readFileSync(new URL('../../components/remoteDesktop/RemoteDesktopAiOverlay.tsx', import.meta.url), 'utf8');
  const pluginPopover = readFileSync(new URL('../../components/plugins/PluginViewPopover.tsx', import.meta.url), 'utf8');
  const pluginRemoteSurface = readFileSync(new URL('../../components/plugins/PluginRemoteSurface.tsx', import.meta.url), 'utf8');
  const snippetsManager = readFileSync(new URL('../../components/SnippetsManager.tsx', import.meta.url), 'utf8');
  const globalAiManager = readFileSync(new URL('../../components/ai/GlobalAIChatSessionManager.tsx', import.meta.url), 'utf8');

  // Remote Desktop releases keyboard grab when Settings or AppLock opens
  assert.match(remoteDesktopPane, /useInWindowSettingsOpen\(\)/);
  assert.match(remoteDesktopPane, /useAppLockChrome\(\)/);
  assert.match(remoteDesktopPane, /isInWindowSettingsOpen\(\)/);
  assert.match(remoteDesktopPane, /isAppLockOverlayActive\(\)/);

  // PluginViewPopover stays below Settings, auto-dismisses when Settings opens, and never swallows Escape behind Settings
  assert.match(pluginPopover, /useInWindowSettingsOpen\(\)/);
  assert.match(pluginPopover, /isInWindowSettingsOpen\(\)/);
  assert.match(pluginPopover, /data-in-window-settings-layer="true"/);
  assert.match(pluginPopover, /!inWindowSettingsOpen/);
  assert.doesNotMatch(pluginPopover, /z-\[45\]/);

  // Background window keydown handlers guard against InWindowSettingsLayer (and inert subtrees)
  assert.match(snipOverlay, /isInWindowSettingsOpen\(\)/);
  assert.match(snipOverlay, /closest\('\[inert\]'\)/);
  assert.match(aiOverlay, /isInWindowSettingsOpen\(\)/);
  assert.match(aiOverlay, /closest\('\[inert\]'\)/);
  assert.match(pluginRemoteSurface, /isInWindowSettingsOpen\(\)/);
  assert.match(pluginRemoteSurface, /closest\('\[inert\]'\)/);
  assert.match(snippetsManager, /isInWindowSettingsOpen\(\)/);
  assert.match(globalAiManager, /isInWindowSettingsOpen\(\)/);
  assert.match(globalAiManager, /closest\('\[inert\]'\)/);
});

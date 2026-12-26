import assert from 'node:assert/strict';
import test from 'node:test';

Object.defineProperty(globalThis, 'requestAnimationFrame', {
  configurable: true,
  value: (callback: (time: number) => void) => setTimeout(() => callback(Date.now()), 0) as unknown as number,
});

import { activeTabStore } from './activeTabStore.ts';
import {
  closeInWindowSettings,
  isInWindowSettingsHostMounted,
  isInWindowSettingsOpen,
  openInWindowSettings,
  registerInWindowSettingsHost,
  resetInWindowSettingsStoreForTest,
  subscribeInWindowSettings,
  toggleInWindowSettings,
} from './inWindowSettingsStore.ts';
import { resolveWindowCommandCloseIntent } from './windowCommandClose.ts';
import {
  executeHotkeyActionImpl,
  handleEscapeKeyDownImpl,
  handleGlobalHotkeyKeyDownImpl,
} from '../app/AppHandlers.ts';
import {
  buildClonedSessionFromSource,
  resolveCloneInsertAfterTabId,
} from './useSessionState.ts';
import { matchesKeyBinding } from '../../domain/models.ts';
import { DEFAULT_KEY_BINDINGS } from '../../domain/models/keyBindings.ts';

test('inWindowSettingsStore opens, closes, toggles, and notifies listeners once per state change', () => {
  resetInWindowSettingsStoreForTest();
  let notifications = 0;
  const unsubscribe = subscribeInWindowSettings(() => {
    notifications += 1;
  });

  try {
    assert.equal(isInWindowSettingsOpen(), false);

    openInWindowSettings();
    assert.equal(isInWindowSettingsOpen(), true);
    assert.equal(notifications, 1);

    openInWindowSettings();
    assert.equal(notifications, 1);

    toggleInWindowSettings();
    assert.equal(isInWindowSettingsOpen(), false);
    assert.equal(notifications, 2);

    closeInWindowSettings();
    assert.equal(notifications, 2);

    toggleInWindowSettings();
    assert.equal(isInWindowSettingsOpen(), true);
    assert.equal(notifications, 3);

    closeInWindowSettings();
    assert.equal(isInWindowSettingsOpen(), false);
    assert.equal(notifications, 4);
  } finally {
    unsubscribe();
    resetInWindowSettingsStoreForTest();
  }
});

test('registerInWindowSettingsHost is ref-counted and closes open settings when last host unmounts', () => {
  resetInWindowSettingsStoreForTest();
  assert.equal(isInWindowSettingsHostMounted(), false);

  const release1 = registerInWindowSettingsHost();
  const release2 = registerInWindowSettingsHost();
  assert.equal(isInWindowSettingsHostMounted(), true);

  openInWindowSettings();
  assert.equal(isInWindowSettingsOpen(), true);

  // StrictMode simulated unmount of first copy keeps host registered and open.
  release1();
  release1(); // idempotent
  assert.equal(isInWindowSettingsHostMounted(), true);
  assert.equal(isInWindowSettingsOpen(), true);

  // Last host unmounting resets open state.
  release2();
  assert.equal(isInWindowSettingsHostMounted(), false);
  assert.equal(isInWindowSettingsOpen(), false);
});

test('activeTabStore.subscribeSelect fires even when re-selecting the active tab, unless preserveInWindowSettings is set', () => {
  const prev = activeTabStore.getActiveTabId();
  activeTabStore.setActiveTabId('vault', { recordPrevious: false, preserveInWindowSettings: true });
  const selected: string[] = [];
  const unsubscribe = activeTabStore.subscribeSelect((id) => selected.push(id));

  try {
    activeTabStore.setActiveTabId('vault');
    activeTabStore.setActiveTabId('sftp');
    activeTabStore.setActiveTabId('vault', { preserveInWindowSettings: true });

    assert.deepEqual(selected, ['vault', 'sftp']);
  } finally {
    unsubscribe();
    activeTabStore.setActiveTabId(prev, { recordPrevious: false, preserveInWindowSettings: true });
  }
});

test('resolveWindowCommandCloseIntent closes in-window settings after dialogs and before active tabs', () => {
  assert.deepEqual(
    resolveWindowCommandCloseIntent({
      activeTabId: 's1',
      editorTabIds: [],
      sessionIds: ['s1'],
      workspaceIds: [],
      logViewIds: [],
      hasInWindowSettingsOpen: true,
    }),
    { kind: 'closeInWindowSettings' },
  );

  assert.deepEqual(
    resolveWindowCommandCloseIntent({
      activeTabId: 's1',
      editorTabIds: [],
      sessionIds: ['s1'],
      workspaceIds: [],
      logViewIds: [],
      hasOpenDialog: true,
      hasInWindowSettingsOpen: true,
    }),
    { kind: 'closeDialog' },
  );

  assert.deepEqual(
    resolveWindowCommandCloseIntent({
      activeTabId: 'vault',
      editorTabIds: [],
      sessionIds: [],
      workspaceIds: [],
      logViewIds: [],
      hasInWindowSettingsOpen: true,
    }),
    { kind: 'closeInWindowSettings' },
  );
});

test('in-window settings suppresses hidden-tab terminal and workspace hotkeys while preserving closeTab and openSettings', () => {
  resetInWindowSettingsStoreForTest();
  openInWindowSettings();

  const fired: string[] = [];
  const noop = () => {};
  const ctx = {
    IS_DEV: false,
    MOVE_FOCUS_DEBOUNCE_MS: 0,
    activeTabStore: { getActiveTabId: () => 'ws-1' },
    addConnectionLogRef: { current: noop },
    canUseGlobalBroadcast: true,
    closePluginViewTab: noop,
    closeSession: () => fired.push('closeSession'),
    closeTabInFlightRef: { current: false },
    closeWorkspace: () => fired.push('closeWorkspace'),
    collectSessionIds: () => ['s1'],
    confirmIfBusyLocalTerminal: async () => true,
    createLocalTerminalWithCurrentShell: () => {
      fired.push('newTab');
      return 'local-1';
    },
    editorTabs: [],
    fromEditorTabId: () => null,
    handleOpenSettingsRef: { current: () => fired.push('openSettings') },
    handleRequestCloseEditorTabRef: { current: noop },
    isEditorTabId: () => false,
    isPluginViewTabId: () => false,
    isQuickSwitcherOpen: false,
    lastMoveFocusTimeRef: { current: 0 },
    moveFocusInWorkspace: () => {
      fired.push('moveFocus');
      return true;
    },
    orderedTabs: ['ws-1'],
    resolveCloseIntent: () => ({ kind: 'noop' }),
    resolveSnippetsShortcutIntent: () => ({ kind: 'noop' }),
    sessions: [{ id: 's1', workspaceId: 'ws-1' }],
    setActiveTabId: (id: string) => fired.push(`active:${id}`),
    setAddToWorkspaceDialog: () => fired.push('newWorkspace'),
    setIsQuickSwitcherOpen: () => fired.push('quickSwitch'),
    setNavigateToSection: noop,
    settings: { showSftpTab: true, shellOnlyTabNumberShortcuts: false },
    sftpPaneMagnificationRef: { current: null },
    splitSessionWithCurrentShell: () => fired.push('split'),
    systemInfoRef: { current: { username: 'user', hostname: 'host' } },
    terminalPaneMagnificationRef: {
      current: {
        getState: () => 'focusable' as const,
        focus: () => false,
        restore: () => {
          fired.push('restoreZoom');
          return true;
        },
        toggle: () => {
          fired.push('togglePaneZoom');
          return true;
        },
      },
    },
    toEditorTabId: (id: string) => `editor:${id}`,
    toggleBroadcast: () => fired.push('broadcast'),
    toggleGlobalBroadcast: () => fired.push('globalBroadcast'),
    toggleScriptsSidePanelRef: { current: () => fired.push('scripts') },
    toggleSidePanelRef: { current: () => fired.push('toggleSidePanel') },
    workspaces: [{ id: 'ws-1', focusedSessionId: 's1', root: { id: 'p1', type: 'pane', sessionId: 's1' } }],
  };

  try {
    const blockedActions = [
      'closeSession',
      'splitHorizontal',
      'splitVertical',
      'broadcast',
      'togglePaneZoom',
      'moveFocus',
      'toggleSidePanel',
      'quickSwitch',
      'commandPalette',
      'newWorkspace',
      'snippets',
      'newTab',
    ];
    for (const action of blockedActions) {
      executeHotkeyActionImpl(() => ctx, action, { key: 'ArrowRight' } as KeyboardEvent);
    }
    assert.deepEqual(fired, []);

    // Global keydown listener also lets Ctrl+F and blocked shortcuts pass without invoking executeHotkeyAction
    const handledGlobal: string[] = [];
    const fakeTarget = { tagName: 'DIV', isContentEditable: false, closest: () => null };
    const makeEvent = (init: Partial<KeyboardEvent>) => {
      let prevented = false;
      const evt = {
        key: '',
        code: '',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: fakeTarget,
        composedPath: () => [fakeTarget],
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {},
        ...init,
      } as unknown as KeyboardEvent;
      return { evt, isPrevented: () => prevented };
    };

    const ctrlF = makeEvent({ key: 'f', code: 'KeyF', ctrlKey: true });
    const altM = makeEvent({ key: 'm', code: 'KeyM', altKey: true });
    const ctrlComma = makeEvent({ key: ',', code: 'Comma', ctrlKey: true });
    for (const item of [ctrlF, altM, ctrlComma]) {
      handleGlobalHotkeyKeyDownImpl(
        () => ({
          HOTKEY_DEBUG: false,
          closeTabKeyStr: 'Ctrl + W',
          executeHotkeyAction: (action: string) => handledGlobal.push(action),
          hotkeyScheme: 'pc',
          keyBindings: DEFAULT_KEY_BINDINGS,
          matchesKeyBinding,
        }),
        item.evt,
      );
    }
    assert.equal(ctrlF.isPrevented(), false, 'Ctrl+F must not be swallowed before SettingsPage search');
    assert.equal(altM.isPrevented(), false, 'Alt+M must not trigger hidden pane zoom behind Settings');
    assert.deepEqual(handledGlobal, ['openSettings']);

    // Escape must not un-magnify a hidden pane behind Settings, and QuickSwitcher Escape prevents default.
    let quickSwitcherOpen = false;
    let escPrevented = false;
    handleEscapeKeyDownImpl(
      () => ({
        isQuickSwitcherOpen: false,
        setIsQuickSwitcherOpen: (next: boolean) => {
          quickSwitcherOpen = next;
        },
        sftpPaneMagnificationRef: { current: null },
        terminalPaneMagnificationRef: ctx.terminalPaneMagnificationRef,
      }),
      {
        key: 'Escape',
        defaultPrevented: false,
        preventDefault: () => {
          escPrevented = true;
        },
        stopPropagation: () => {},
      } as unknown as KeyboardEvent,
    );
    assert.equal(escPrevented, false);
    assert.deepEqual(fired, []);

    quickSwitcherOpen = true;
    let qsPrevented = false;
    let qsStopped = false;
    handleEscapeKeyDownImpl(
      () => ({
        isQuickSwitcherOpen: true,
        setIsQuickSwitcherOpen: (next: boolean) => {
          quickSwitcherOpen = next;
        },
        sftpPaneMagnificationRef: { current: null },
        terminalPaneMagnificationRef: ctx.terminalPaneMagnificationRef,
      }),
      {
        key: 'Escape',
        defaultPrevented: false,
        preventDefault: () => {
          qsPrevented = true;
        },
        stopPropagation: () => {
          qsStopped = true;
        },
      } as unknown as KeyboardEvent,
    );
    assert.equal(quickSwitcherOpen, false);
    assert.equal(qsPrevented, true);
    assert.equal(qsStopped, true);

    // closeTab closes Settings cleanly
    executeHotkeyActionImpl(() => ctx, 'closeTab', { key: 'w', ctrlKey: true } as KeyboardEvent);
    assert.equal(isInWindowSettingsOpen(), false);
  } finally {
    resetInWindowSettingsStoreForTest();
  }
});

test('buildClonedSessionFromSource preserves explicit undefined reuseConnectionFromSessionId and resolves workspace insertAfterTabId', () => {
  const moshStrippedSource = {
    id: 'mosh-pane-1',
    hostId: 'h1',
    hostLabel: 'Prod',
    hostname: 'prod.example.com',
    username: 'root',
    status: 'connected' as const,
    protocol: 'ssh' as const,
    port: 22,
    moshEnabled: false,
    etEnabled: false,
    workspaceId: 'ws-1',
    startupCommand: 'docker exec -it app sh',
    reuseConnectionFromSessionId: undefined,
  };
  const clonedMosh = buildClonedSessionFromSource(moshStrippedSource, {
    id: 'clone-1',
    customName: 'Prod · docker',
    startupCommand: 'docker exec -it app sh',
  });
  assert.equal(clonedMosh.reuseConnectionFromSessionId, undefined);
  assert.equal(clonedMosh.workspaceId, undefined);
  assert.equal(clonedMosh.customName, 'Prod · docker');
  assert.equal(clonedMosh.startupCommand, 'docker exec -it app sh');

  const sshReuseSource = {
    ...moshStrippedSource,
    id: 'ssh-pane-1',
    reuseConnectionFromSessionId: 'ssh-pane-1',
  };
  const clonedSsh = buildClonedSessionFromSource(sshReuseSource, {
    id: 'clone-2',
    startupCommand: 'docker logs -f app',
  });
  assert.equal(clonedSsh.reuseConnectionFromSessionId, 'ssh-pane-1');

  assert.equal(
    resolveCloneInsertAfterTabId('mosh-pane-1', [{ id: 'mosh-pane-1', workspaceId: 'ws-1' }]),
    'ws-1',
  );
  assert.equal(
    resolveCloneInsertAfterTabId('mosh-pane-1', [], moshStrippedSource),
    'ws-1',
  );
  assert.equal(
    resolveCloneInsertAfterTabId('solo-1', [{ id: 'solo-1' }]),
    'solo-1',
  );
});

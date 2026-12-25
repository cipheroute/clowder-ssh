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

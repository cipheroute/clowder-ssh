// Fork (Clowder team sync): the protective backup of a team pull is labelled
// 'before_team_sync' (its own small cap in the bridge, BK1); every other
// protected apply keeps 'before_restore'.
import assert from 'node:assert/strict';
import test from 'node:test';

import type { SyncPayload } from '../domain/sync.ts';

const localStorageValues = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => localStorageValues.get(key) ?? null,
    setItem: (key: string, value: string) => localStorageValues.set(key, value),
    removeItem: (key: string) => localStorageValues.delete(key),
    clear: () => localStorageValues.clear(),
  },
});

const backups: Array<{ reason: string; maxCount?: number }> = [];
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    addEventListener: () => {},
    removeEventListener: () => {},
    netcatty: {
      createVaultBackup: async (input: { reason: string; maxCount?: number }) => {
        backups.push({ reason: input.reason, maxCount: input.maxCount });
        return { created: true, backup: { id: `b${backups.length}`, reason: input.reason } };
      },
    },
  },
});

const {
  applyProtectedSyncPayload,
  formatProtectiveBackupFailureMessage,
} = await import('./localVaultBackups.ts');
const { applyTeamSyncResult } = await import('./state/teamSyncApply.ts');
const { enTerminalMessages } = await import('./i18n/locales/en/terminal.ts');
const { ruTerminalMessages } = await import('./i18n/locales/ru/terminal.ts');
const { enTeamSyncMessages } = await import('./i18n/locales/en/teamSync.ts');
const { ruTeamSyncMessages } = await import('./i18n/locales/ru/teamSync.ts');

const meaningful = (): SyncPayload => ({
  hosts: [{ id: 'h1', label: 'h1', hostname: 'h1', username: 'root', port: 22, os: 'linux', tags: [] }],
  keys: [],
  snippets: [],
  customGroups: [],
  syncedAt: 1,
} as unknown as SyncPayload);

test('BK1: a team apply takes its protective backup as before_team_sync; other applies stay before_restore', async () => {
  backups.length = 0;
  await applyProtectedSyncPayload({
    buildPreApplyPayload: meaningful,
    applyPayload: () => {},
    translateProtectiveBackupFailure: (message) => message,
  });
  let imported = '';
  await applyTeamSyncResult({
    hosts: [], keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: [], snippetPackages: [], groupConfigs: [],
  }, {
    buildPreApplyPayload: meaningful,
    importVaultData: (data) => { imported = data; },
    currentHosts: [],
    translateProtectiveBackupFailure: (message) => message,
  });
  assert.deepEqual(backups.map((item) => item.reason), ['before_restore', 'before_team_sync']);
  assert.equal(backups[1].maxCount, 20, 'the personal retention setting is passed unchanged');
  assert.ok(imported.length > 0);
});

test('formatProtectiveBackupFailureMessage explains Linux Secret Service setup without keychain wording in en and ru', () => {
  const format = (dict: Record<string, string>) => (key: string, params?: Record<string, unknown>) => {
    const template = dict[key] ?? key;
    return template.replace(/\{(\w+)\}/g, (_, k) => String(params?.[k] ?? ''));
  };
  const raw = 'VaultBackupEncryptionUnavailableError: Secure storage is unavailable on this platform.';

  for (const [lang, dict, retryDict] of [
    ['en', enTerminalMessages, enTeamSyncMessages],
    ['ru', ruTerminalMessages, ruTeamSyncMessages],
  ] as const) {
    const linuxMsg = formatProtectiveBackupFailureMessage(format(dict), raw, { isLinux: true });
    assert.match(linuxMsg, /gnome-keyring/);
    assert.match(linuxMsg, /KWallet/);
    assert.match(linuxMsg, /KeePassXC/);
    assert.match(linuxMsg, /--password-store=gnome-libsecret/);
    assert.match(linuxMsg, /kwallet6/);
    assert.doesNotMatch(linuxMsg, /keychain|связк/i, `${lang} Linux message must not mention keychain`);
    assert.ok(retryDict['teamSync.status.retry'], `${lang} must define teamSync.status.retry`);
  }

  const nonLinuxMsg = formatProtectiveBackupFailureMessage(format(enTerminalMessages), raw, { isLinux: false });
  assert.match(nonLinuxMsg, /keychain access/);
});

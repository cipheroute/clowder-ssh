import test from 'node:test';
import assert from 'node:assert/strict';

import type { GroupConfig, Host, Identity, SSHKey } from '../../domain/models.ts';
import type { SyncPayload } from '../../domain/sync.ts';
import type { TeamSyncApplyResult } from '../../domain/teamSync.ts';
import type { TeamSyncApplyImplementation } from './teamSyncApply.ts';

// The default implementation pulls in modules that read localStorage at load.
if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      clear: () => store.clear(),
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
  });
}
const { applyTeamSyncResult, buildTeamVaultImport } = await import('./teamSyncApply.ts');

const host = (id: string, group?: string, extra: Partial<Host> = {}): Host => ({
  id,
  label: id,
  hostname: `${id}.example.com`,
  port: 22,
  username: 'root',
  group,
  tags: [],
  os: 'linux',
  ...extra,
} as Host);

const teamResult = (): TeamSyncApplyResult => ({
  hosts: [host('a', 'Freedom'), host('b')],
  keys: [],
  identities: [],
  proxyProfiles: [],
  snippets: [],
  customGroups: ['Freedom'],
  snippetPackages: [],
  groupConfigs: [],
});

/** Runs the protected apply inline, like applyProtectedSyncPayload without I/O. */
const inlineProtection = (calls: string[]): TeamSyncApplyImplementation => ({
  applyProtectedSyncPayload: async (options) => {
    calls.push('protect');
    await options.buildPreApplyPayload();
    await options.applyPayload?.();
  },
});

test('team results are applied behind a protective backup through the vault importer only', async () => {
  const calls: string[] = [];
  let protectedOptions: Parameters<TeamSyncApplyImplementation['applyProtectedSyncPayload']>[0] | null = null;
  let imported: Record<string, unknown> | null = null;

  const prePayload = { hosts: [], keys: [], snippets: [], customGroups: [], syncedAt: 1 } as unknown as SyncPayload;
  const implementation: TeamSyncApplyImplementation = {
    applyProtectedSyncPayload: async (options) => {
      protectedOptions = options;
      calls.push('protect');
      assert.equal(await options.buildPreApplyPayload(), prePayload);
      await options.applyPayload?.();
    },
  };

  const result = teamResult();
  await applyTeamSyncResult(result, {
    buildPreApplyPayload: () => prePayload,
    importVaultData: (data) => {
      calls.push('importVaultData');
      imported = JSON.parse(data);
    },
    currentHosts: [host('a', 'Freedom')],
    translateProtectiveBackupFailure: (message) => `translated:${message}`,
  }, implementation);

  assert.deepEqual(calls, ['protect', 'importVaultData']);
  assert.ok(protectedOptions);
  assert.equal(
    (protectedOptions as NonNullable<typeof protectedOptions>).translateProtectiveBackupFailure('x'),
    'translated:x',
  );
  assert.deepEqual(imported, JSON.parse(JSON.stringify(result)));
  // Never settings, notes, known hosts, port forwarding or plugin data.
  for (const key of ['settings', 'notes', 'noteGroups', 'knownHosts', 'portForwardingRules', 'pluginSidecars', 'syncedAt']) {
    assert.equal(key in (imported as unknown as Record<string, unknown>), false, key);
  }
});

test('DS-1: a team apply keeps every local enc:v1 secret (personal and team) byte for byte', async () => {
  // This session could not decrypt these secrets, so the vault keeps them as
  // ciphertext. The team apply returns the whole vault (personal entities
  // included) and must hand it to the importer unchanged.
  const ENC = 'enc:v1:djEwQVDWRdug3rd4g+FQA0GciphertextThatThisSessionCannotRead==';
  const result: TeamSyncApplyResult = {
    ...teamResult(),
    hosts: [
      host('personal-1', 'Private', { password: ENC, telnetPassword: ENC, proxyConfig: { type: 'http', host: 'p', port: 1, password: ENC } as Host['proxyConfig'] }),
      host('team-1', 'Freedom', { password: ENC }),
    ],
    keys: [
      { id: 'k-personal', label: 'k', type: 'ED25519', privateKey: ENC, passphrase: ENC, source: 'imported', category: 'key', created: 1 } as SSHKey,
    ],
    identities: [{ id: 'id-personal', label: 'i', username: 'me', authMethod: 'password', password: ENC, created: 1 } as Identity],
    groupConfigs: [{ path: 'Private', password: ENC } as GroupConfig],
  };
  let imported: TeamSyncApplyResult | null = null;
  await applyTeamSyncResult(result, {
    buildPreApplyPayload: () => ({}) as SyncPayload,
    importVaultData: (data) => {
      imported = JSON.parse(data);
    },
    currentHosts: [],
    translateProtectiveBackupFailure: (message) => message,
  }, inlineProtection([]));

  assert.ok(imported);
  const out = imported as TeamSyncApplyResult;
  assert.equal(out.hosts[0].password, ENC);
  assert.equal(out.hosts[0].telnetPassword, ENC);
  assert.equal(out.hosts[0].proxyConfig?.password, ENC);
  assert.equal(out.hosts[1].password, ENC);
  assert.equal(out.keys[0].privateKey, ENC);
  assert.equal(out.keys[0].passphrase, ENC);
  assert.equal(out.identities[0].password, ENC);
  assert.equal(out.groupConfigs[0].password, ENC);
});

test('this device keeps its Recently Connected timestamps (same bookkeeping as a cloud apply)', () => {
  const vaultImport = buildTeamVaultImport(
    { ...teamResult(), hosts: [host('a', 'Freedom'), host('b', undefined, { lastConnectedAt: 5 })] },
    [host('a', 'Freedom', { lastConnectedAt: 99 }), host('b', undefined, { lastConnectedAt: 1 })],
  );
  assert.equal(vaultImport.hosts[0].lastConnectedAt, 99);
  assert.equal(vaultImport.hosts[1].lastConnectedAt, 5, 'an incoming timestamp still wins');
});

test('a failed protective backup aborts the apply', async () => {
  let applied = false;
  await assert.rejects(
    applyTeamSyncResult(teamResult(), {
      buildPreApplyPayload: () => ({}) as SyncPayload,
      importVaultData: () => {
        applied = true;
      },
      currentHosts: [],
      translateProtectiveBackupFailure: (message) => message,
    }, {
      applyProtectedSyncPayload: async () => {
        throw new Error('backup unavailable');
      },
    }),
    /backup unavailable/,
  );
  assert.equal(applied, false);
});

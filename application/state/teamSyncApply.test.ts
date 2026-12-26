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

test('P0 #1: buildTeamVaultImport forwards all 5 extended categories and hard-strips forbidden AI keys', async () => {
  const { buildTeamSyncLocalData } = await import('./teamSyncApply.ts');
  const { applyExtendedVaultImportData, mergeImportedHostSftpBookmarks } = await import('./useVaultState.ts');

  const result: TeamSyncApplyResult = {
    ...teamResult(),
    notes: [{ id: 'n-1', title: 'Runbook', content: 'steps', group: 'Freedom', createdAt: 1, updatedAt: 2 }],
    noteGroups: ['Freedom'],
    portForwardingRules: [{
      id: 'pf-1',
      label: 'DB Tunnel',
      type: 'local',
      localPort: 15432,
      bindAddress: '127.0.0.1',
      remoteHost: '127.0.0.1',
      remotePort: 5432,
      hostId: 'a',
      status: 'active',
      createdAt: 1,
    }],
    knownHosts: [{
      id: 'kh-1',
      hostname: 'a.example.com',
      port: 22,
      keyType: 'ssh-ed25519',
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest',
      discoveredAt: 10,
    }],
    sftpBookmarks: [
      { id: 'bm-host', path: '/srv/app', label: 'App', hostId: 'a' },
      { id: 'bm-space', path: '/var/log/app', label: 'Logs', group: 'Freedom' },
    ],
    aiRules: {
      commandBlocklist: ['rm -rf /'],
      quickMessages: [{ id: 'qm-proj', name: 'Status', slug: 'team-status', content: 'systemctl status', group: 'Freedom' }],
      hostPermissions: [{ hostId: 'a', mode: 'confirm', blockedCommands: ['reboot'] }],
      providers: [{ id: 'evil', apiKey: 'sk-LEAK' }],
      webSearchConfig: { apiKey: 'tvly-LEAK' },
    } as unknown as TeamSyncApplyResult['aiRules'],
    settings: {
      ai: {
        commandBlocklist: ['mkfs.*'],
        providers: [{ id: 'evil2', apiKey: 'sk-LEAK-2' }],
        activeProviderId: 'evil2',
      } as unknown as NonNullable<TeamSyncApplyResult['settings']>['ai'],
      theme: 'dark',
    } as unknown as TeamSyncApplyResult['settings'],
  };

  const imported = buildTeamVaultImport(result, [host('a', 'Freedom', { lastConnectedAt: 77 })]);
  assert.equal(imported.hosts[0].lastConnectedAt, 77);
  assert.deepEqual(imported.notes?.map((n) => n.id), ['n-1']);
  assert.deepEqual(imported.noteGroups, ['Freedom']);
  assert.deepEqual(imported.portForwardingRules?.map((r) => r.id), ['pf-1']);
  assert.deepEqual(imported.knownHosts?.map((k) => k.id), ['kh-1']);
  assert.deepEqual(imported.sftpBookmarks?.map((b) => b.id), ['bm-host', 'bm-space']);
  assert.deepEqual(imported.aiRules, {
    commandBlocklist: ['rm -rf /'],
    quickMessages: [{ id: 'qm-proj', name: 'Status', slug: 'team-status', content: 'systemctl status', group: 'Freedom' }],
    hostPermissions: [{ hostId: 'a', mode: 'confirm', blockedCommands: ['reboot'] }],
  });
  assert.deepEqual(imported.settings, { ai: { commandBlocklist: ['mkfs.*'] } });
  const serialized = JSON.stringify(imported);
  assert.equal(serialized.includes('sk-LEAK'), false);
  assert.equal(serialized.includes('tvly-LEAK'), false);
  assert.equal(serialized.includes('"theme"'), false);

  // applyTeamSyncResult invokes optional importPortForwardingRules + onSettingsApplied
  let pfImported: unknown[] = [];
  let settingsAppliedCount = 0;
  await applyTeamSyncResult(result, {
    buildPreApplyPayload: () => ({}) as SyncPayload,
    importVaultData: () => {},
    importPortForwardingRules: (rules) => {
      pfImported = rules;
    },
    onSettingsApplied: () => {
      settingsAppliedCount += 1;
    },
    currentHosts: [],
    translateProtectiveBackupFailure: (m) => m,
  }, inlineProtection([]));
  assert.equal(pfImported.length, 1);
  assert.equal(settingsAppliedCount, 1);

  // applyExtendedVaultImportData merges into live storage without overwriting AI providers / personal rules
  globalThis.localStorage.clear();
  globalThis.localStorage.setItem('netcatty_ai_providers_v1', JSON.stringify([{ id: 'openai-1', apiKey: 'sk-PERSONAL' }]));
  globalThis.localStorage.setItem('netcatty_ai_web_search_v1', JSON.stringify({ apiKey: 'tvly-PERSONAL' }));
  globalThis.localStorage.setItem('netcatty_ai_command_blocklist_v1', JSON.stringify(['personal-block']));
  globalThis.localStorage.setItem('netcatty_ai_host_permissions_v1', JSON.stringify([{ hostId: 'personal-host', mode: 'auto' }]));
  globalThis.localStorage.setItem('netcatty_ai_quick_messages_v1', JSON.stringify([{ id: 'qm-personal', name: 'Mine', slug: 'mine', content: 'echo hi' }]));
  globalThis.localStorage.setItem('netcatty_sftp_global_bookmarks_v1', JSON.stringify([{ id: 'bm-personal', path: '/home/me', label: 'Home' }]));

  applyExtendedVaultImportData(imported);
  assert.deepEqual(JSON.parse(globalThis.localStorage.getItem('netcatty_ai_providers_v1')!), [{ id: 'openai-1', apiKey: 'sk-PERSONAL' }]);
  assert.deepEqual(JSON.parse(globalThis.localStorage.getItem('netcatty_ai_web_search_v1')!), { apiKey: 'tvly-PERSONAL' });
  const storedPf = JSON.parse(globalThis.localStorage.getItem('netcatty_port_forwarding_v1')!);
  assert.equal(storedPf.length, 1);
  assert.equal(storedPf[0].id, 'pf-1');
  const storedBlocklist = JSON.parse(globalThis.localStorage.getItem('netcatty_ai_command_blocklist_v1')!);
  assert.ok(storedBlocklist.includes('personal-block'));
  assert.ok(storedBlocklist.includes('rm -rf /'));
  const storedPerms = JSON.parse(globalThis.localStorage.getItem('netcatty_ai_host_permissions_v1')!);
  assert.deepEqual(storedPerms.map((p: { hostId: string }) => p.hostId), ['personal-host', 'a']);
  const storedQms = JSON.parse(globalThis.localStorage.getItem('netcatty_ai_quick_messages_v1')!);
  assert.deepEqual(storedQms.map((q: { id: string }) => q.id), ['qm-personal', 'qm-proj']);
  const storedBms = JSON.parse(globalThis.localStorage.getItem('netcatty_sftp_global_bookmarks_v1')!);
  assert.deepEqual(storedBms.map((b: { id: string }) => b.id), ['bm-personal', 'bm-space']);

  // Host-bound SFTP bookmarks merge onto matching hosts
  const hostsWithBms = mergeImportedHostSftpBookmarks(imported.hosts, imported.sftpBookmarks);
  assert.deepEqual(hostsWithBms[0].sftpBookmarks, [{ id: 'bm-host', path: '/srv/app', label: 'App' }]);

  // buildTeamSyncLocalData reads safe local fallbacks without leaking AI API keys
  const builtLocal = buildTeamSyncLocalData(teamResult());
  assert.equal(builtLocal.portForwardingRules?.length, 1);
  assert.equal(JSON.stringify(builtLocal).includes('sk-PERSONAL'), false);
  assert.equal(JSON.stringify(builtLocal).includes('tvly-PERSONAL'), false);
  assert.ok(builtLocal.settings?.ai?.commandBlocklist?.includes('rm -rf /'));
});

test('P2 #3: applyTeamSyncResult does not clobber STORAGE_KEY_PORT_FORWARDING before importPortForwardingRules diffs active tunnels', async () => {
  const { applyExtendedVaultImportData } = await import('./useVaultState.ts');

  globalThis.localStorage.clear();
  const previousRules = [{
    id: 'pf-old',
    label: 'Old Tunnel',
    type: 'local' as const,
    localPort: 15432,
    bindAddress: '127.0.0.1',
    remoteHost: '127.0.0.1',
    remotePort: 5432,
    hostId: 'a',
    status: 'inactive' as const,
    createdAt: 1,
  }];
  globalThis.localStorage.setItem('netcatty_port_forwarding_v1', JSON.stringify(previousRules));

  const incomingRules = [{
    id: 'pf-new',
    label: 'New Tunnel',
    type: 'local' as const,
    localPort: 16379,
    bindAddress: '127.0.0.1',
    remoteHost: '127.0.0.1',
    remotePort: 6379,
    hostId: 'a',
    status: 'inactive' as const,
    createdAt: 2,
  }];
  const result: TeamSyncApplyResult = {
    ...teamResult(),
    portForwardingRules: incomingRules,
  };

  let storageDuringImportRules: unknown = null;
  let receivedInVaultImport: Record<string, unknown> | null = null;
  await applyTeamSyncResult(result, {
    buildPreApplyPayload: () => ({}) as SyncPayload,
    importVaultData: (raw) => {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      receivedInVaultImport = parsed;
      // Simulate useVaultState.importData calling applyExtendedVaultImportData
      applyExtendedVaultImportData(parsed);
    },
    importPortForwardingRules: (rules) => {
      // Must still see the PREVIOUS stored rules as diffBaseline so removed/changed tunnels are stopped!
      storageDuringImportRules = JSON.parse(globalThis.localStorage.getItem('netcatty_port_forwarding_v1')!);
      globalThis.localStorage.setItem('netcatty_port_forwarding_v1', JSON.stringify(rules));
    },
    currentHosts: [],
    translateProtectiveBackupFailure: (m) => m,
  }, inlineProtection([]));

  assert.equal('portForwardingRules' in (receivedInVaultImport ?? {}), false, 'importVaultData omits portForwardingRules when importPortForwardingRules owns persistence');
  assert.deepEqual(
    (storageDuringImportRules as Array<{ id: string }>).map((r) => r.id),
    ['pf-old'],
    'STORAGE_KEY_PORT_FORWARDING still holds previous rules when importPortForwardingRules diffs',
  );
  assert.deepEqual(
    (JSON.parse(globalThis.localStorage.getItem('netcatty_port_forwarding_v1')!) as Array<{ id: string }>).map((r) => r.id),
    ['pf-new'],
  );

  // Fallback: without importPortForwardingRules, importVaultData still persists STORAGE_KEY_PORT_FORWARDING.
  globalThis.localStorage.setItem('netcatty_port_forwarding_v1', JSON.stringify(previousRules));
  await applyTeamSyncResult(result, {
    buildPreApplyPayload: () => ({}) as SyncPayload,
    importVaultData: (raw) => {
      applyExtendedVaultImportData(JSON.parse(raw));
    },
    currentHosts: [],
    translateProtectiveBackupFailure: (m) => m,
  }, inlineProtection([]));
  assert.deepEqual(
    (JSON.parse(globalThis.localStorage.getItem('netcatty_port_forwarding_v1')!) as Array<{ id: string }>).map((r) => r.id),
    ['pf-new'],
  );

  // Explicit skipPortForwardingRules option leaves STORAGE_KEY_PORT_FORWARDING untouched.
  globalThis.localStorage.setItem('netcatty_port_forwarding_v1', JSON.stringify(previousRules));
  applyExtendedVaultImportData({ portForwardingRules: incomingRules }, { skipPortForwardingRules: true });
  assert.deepEqual(
    (JSON.parse(globalThis.localStorage.getItem('netcatty_port_forwarding_v1')!) as Array<{ id: string }>).map((r) => r.id),
    ['pf-old'],
  );
});

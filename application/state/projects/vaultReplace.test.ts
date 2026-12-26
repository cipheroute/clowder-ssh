/**
 * Full vault replacement: one lock and "compare and set" (fork: Clowder
 * projects, docs/clowder/projects-design.md 3.23, 10.2 A1d). A project
 * round's apply never overwrites a vault that changed after the round read
 * it, and never overlaps a personal sync apply.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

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
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  },
});

import type { Host } from '../../../domain/models.ts';
import type { CloudProvider, SyncPayload, SyncResult } from '../../../domain/sync.ts';
import type { TeamSyncAgreement, TeamSyncApplyResult, TeamSyncLocalData } from '../../../domain/teamSync.ts';
import type { TeamSyncApplyImplementation } from '../teamSyncApply.ts';
import type {
  TeamSyncApplyContext,
  TeamSyncRoundEnvironment,
  TeamSyncRunResult,
  TeamSyncTrigger,
} from '../teamSyncRound.ts';

const teamSync = await import('../../../domain/teamSync.ts');
const { resolveSyncVault } = await import('../../../domain/syncVault.ts');
const { applyTeamSyncResult } = await import('../teamSyncApply.ts');
const { runTeamSyncWith, TeamSyncSkippedError } = await import('../teamSyncRound.ts');
const { withProjectApplyContext } = await import('./projectSyncEnvironment.ts');
const vaultReplace = await import('./vaultReplace.ts');
const {
  VAULT_REPLACE_LOCK_NAME,
  vaultFingerprint,
  withVaultReplaceLock,
} = vaultReplace;

const TEAM = 'Freedom';
const P_A = 'paaaaaaaaaaaaaaa';

const host = (id: string, group: string | undefined, extra: Partial<Host> = {}): Host => ({
  id,
  label: id,
  hostname: `${id}.example`,
  username: 'root',
  tags: [],
  os: 'linux',
  ...(group !== undefined ? { group } : {}),
  ...extra,
} as Host);

const vault = (overrides: Partial<TeamSyncLocalData> = {}): TeamSyncLocalData => ({
  hosts: [],
  keys: [],
  identities: [],
  proxyProfiles: [],
  snippets: [],
  customGroups: [],
  snippetPackages: [],
  groupConfigs: [],
  ...overrides,
});

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const hostIds = (data: { hosts: Host[] }) => data.hosts.map((item) => item.id).sort();

interface Cloud {
  version: number;
  file: SyncPayload | null;
}

/** One device with a fake team manager, the real round and the real apply. */
class Device {
  base: SyncPayload | null = null;
  anchor = 0;
  agreement: TeamSyncAgreement = teamSync.VOID_TEAM_SYNC_AGREEMENT;
  config = { groupPath: TEAM as string | null, joinDisabled: false };
  imports = 0;
  commits = 0;
  backupScopes: Array<string | undefined> = [];
  /** Runs inside the protective backup: between computing the result and the import. */
  interfere: (() => void) | null = null;
  /** Runs right before the upload lands (a teammate's upload races ours). */
  beforeUpload: (() => void) | null = null;
  readonly env: TeamSyncRoundEnvironment;

  constructor(readonly cloud: Cloud, public vault: TeamSyncLocalData, readonly channelId: 'team' | typeof P_A = 'team') {
    const device = this;
    this.env = {
      manager: {
        getState: () => ({ providers: { s3: { status: 'connected', config: { bucket: 'b' } } }, syncState: 'IDLE', securityState: 'UNLOCKED' }),
        loadSyncBase: async () => clone(device.base),
        inspectProviderRemote: async () => (cloud.file
          ? {
              remoteChanged: cloud.version !== device.anchor,
              remoteFile: { meta: { version: cloud.version, updatedAt: cloud.version } } as never,
              payload: clone(cloud.file),
            }
          : { remoteChanged: false, remoteFile: null, payload: null }),
        commitRemoteInspection: async (_provider, remoteFile, payload) => {
          device.commits += 1;
          device.base = clone(payload);
          device.anchor = (remoteFile as unknown as { meta: { version: number } }).meta.version;
        },
        syncAllProviders: async (payload) => {
          device.beforeUpload?.();
          device.beforeUpload = null;
          let out = clone(payload);
          const merged = Boolean(cloud.file) && cloud.version !== device.anchor;
          if (merged) {
            // A minimal manager merge: the teammate's items this upload lacks are kept.
            const ids = new Set(out.hosts.map((item) => item.id));
            out = { ...out, hosts: [...out.hosts, ...cloud.file!.hosts.filter((item) => !ids.has(item.id))] };
          }
          cloud.version += 1;
          cloud.file = clone(out);
          device.anchor = cloud.version;
          device.base = clone(out);
          const results = new Map<CloudProvider, SyncResult>();
          results.set('s3', {
            success: true, provider: 's3', action: merged ? 'merge' : 'upload', ...(merged ? { mergedPayload: clone(out) } : {}),
          } as SyncResult);
          return results;
        },
      },
      isRestoreInProgress: () => false,
      hasInterruptedApply: () => false,
      ensureUnlocked: async () => true,
      readConfig: () => ({ ...device.config }),
      adoptGroupPath: (groupPath) => {
        device.config = { groupPath, joinDisabled: false };
        return groupPath;
      },
      hasPersistedHosts: () => device.vault.hosts.length > 0,
      readAgreement: () => clone(device.agreement),
      writeAgreement: (next) => {
        device.agreement = teamSync.normalizeTeamSyncAgreement(clone(next));
      },
      readRestoreEpoch: () => 0,
    };
  }

  private readonly inline: TeamSyncApplyImplementation = {
    applyProtectedSyncPayload: async (options) => {
      this.backupScopes.push(options.backupScope);
      const apply = options.prepareApply ? await options.prepareApply() : options.applyPayload!;
      await options.buildPreApplyPayload();
      await apply();
    },
  };

  /** The apply of AppSideEffects / TeamSyncSettings: applyTeamSyncResult with the round's context. */
  applyResult = (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => applyTeamSyncResult(result, {
    buildPreApplyPayload: () => {
      const interfere = this.interfere;
      this.interfere = null;
      interfere?.();
      return {} as SyncPayload;
    },
    importVaultData: (json) => {
      this.imports += 1;
      this.vault = JSON.parse(json);
    },
    currentHosts: this.vault.hosts,
    translateProtectiveBackupFailure: (message) => message,
    context,
  }, this.inline);

  round(trigger: TeamSyncTrigger = 'auto'): Promise<TeamSyncRunResult> {
    const registry = { v: 1 as const, projects: [{ id: P_A, uid: P_A, type: 'bucket', name: 'P', fileName: `clowder-project-${P_A}.json`, createdAt: 1 }] };
    const channel = resolveSyncVault(this.channelId, registry);
    return runTeamSyncWith(withProjectApplyContext({
      trigger,
      getLocalData: () => this.vault,
      applyResult: this.applyResult,
    }, channel), this.env);
  }
}

/** A team file with these Freedom hosts, as a teammate uploaded it. */
const teamFile = (...hosts: Host[]): SyncPayload =>
  teamSync.buildTeamPayload(vault({ hosts, customGroups: [TEAM] }), TEAM) as SyncPayload;

test('CAS-1 local data changed between compute and import → importVaultData not called, result staleData', async () => {
  const cloud: Cloud = { version: 1, file: teamFile(host('t1', TEAM)) };
  // A fresh device: the round pulls the team file into the group.
  const device = new Device(cloud, vault({ hosts: [host('p1', undefined)] }));
  // A personal sync apply lands after the round computed its result.
  device.interfere = () => {
    device.vault = { ...device.vault, hosts: [...device.vault.hosts, host('p2', 'Work')] };
  };
  const result = await device.round('auto');
  assert.deepEqual(result, { status: 'skipped', reason: 'staleData' });
  assert.equal(device.imports, 0, 'importVaultData not called');
  assert.equal(device.commits, 0, 'the download is not recorded');
  assert.equal(device.agreement.agreed, false, 'nothing agreed');
  assert.deepEqual(hostIds(device.vault), ['p1', 'p2'], "the personal apply's data is intact");

  // Manual: the same refusal, thrown like every skip.
  device.interfere = () => {
    device.vault = { ...device.vault, keys: [{ id: 'k1', label: 'k1', type: 'ED25519', privateKey: 'K', source: 'imported', category: 'key', created: 1 } as never] };
  };
  await assert.rejects(device.round('manual'), (error: unknown) =>
    error instanceof TeamSyncSkippedError && error.reason === 'staleData');
  assert.equal(device.imports, 0);

  // The repeat computes from the new data and keeps it.
  const again = await device.round('auto');
  assert.equal(again.status, 'pulled');
  assert.equal(device.imports, 1);
  assert.deepEqual(hostIds(device.vault), ['p1', 'p2', 't1']);
  assert.deepEqual(device.vault.keys.map((item) => item.id), ['k1']);
  assert.equal(device.agreement.agreed, true);
});

test('CAS-1b another window wrote the stored vault while this window shows the old data → staleData', async () => {
  store.clear();
  const cloud: Cloud = { version: 1, file: teamFile(host('t1', TEAM)) };
  const device = new Device(cloud, vault({ hosts: [host('p1', undefined)] }));
  // This window's state has not caught up yet; only the stored strings moved.
  device.interfere = () => {
    store.set('netcatty_hosts_v1', JSON.stringify([{ id: 'written-by-the-settings-window' }]));
  };
  assert.deepEqual(await device.round('auto'), { status: 'skipped', reason: 'staleData' });
  assert.equal(device.imports, 0);
  assert.equal((await device.round('auto')).status, 'pulled', 'stamped again on the repeat');
  store.clear();
});

test('CAS-2 personal apply and project apply never overlap', async () => {
  const runBoth = async (lockManager: Parameters<typeof withVaultReplaceLock>[1]) => {
    const events: string[] = [];
    let release!: () => void;
    const backupStarted = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finishBackup!: () => void;
    const backupDone = new Promise<void>((resolve) => {
      finishBackup = resolve;
    });
    const project = applyTeamSyncResult(vault({ hosts: [host('t1', TEAM)] }) as TeamSyncApplyResult, {
      buildPreApplyPayload: async () => {
        events.push('project:backup');
        release();
        await backupDone;
        return {} as SyncPayload;
      },
      importVaultData: () => {
        events.push('project:import');
      },
      currentHosts: [],
      translateProtectiveBackupFailure: (message) => message,
    }, {
      applyProtectedSyncPayload: async (options) => {
        events.push('project:start');
        await options.buildPreApplyPayload();
        await options.applyPayload!();
        events.push('project:end');
      },
      withVaultReplaceLock: (task) => withVaultReplaceLock(task, lockManager),
    });
    await backupStarted;
    // A personal sync apply comes in while the project apply holds the lock.
    const personal = withVaultReplaceLock(async () => {
      events.push('personal:start');
      events.push('personal:end');
    }, lockManager);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ['project:start', 'project:backup'], 'the personal apply waits for the lock');
    finishBackup();
    await Promise.all([project, personal]);
    return events;
  };
  const expected = ['project:start', 'project:backup', 'project:import', 'project:end', 'personal:start', 'personal:end'];
  // Without the Web Locks API (one window): the in-window queue.
  assert.deepEqual(await runBoth(null), expected);
  // With Web Locks (shared by the windows): one exclusive lock by name.
  const names: string[] = [];
  const queues = new Map<string, Promise<unknown>>();
  const webLocks = {
    request<T>(name: string, _options: { mode: 'exclusive' }, callback: (lock: unknown) => Promise<T>): Promise<T> {
      names.push(name);
      const previous = queues.get(name) ?? Promise.resolve();
      const run = previous.then(() => callback({ name }));
      queues.set(name, run.catch(() => undefined));
      return run;
    },
  };
  assert.deepEqual(await runBoth(webLocks), expected);
  assert.deepEqual(names, [VAULT_REPLACE_LOCK_NAME, VAULT_REPLACE_LOCK_NAME]);
  assert.equal(VAULT_REPLACE_LOCK_NAME, 'clowder-vault-replace');
});

test('CAS-2 wiring: every personal sync apply of AppSideEffects and SettingsSyncTab takes the vault replace lock; behaviour inside is unchanged', async () => {
  // A2e (3.22 п. 6, 3.23): the lock is taken by the same hook that writes the
  // marks «с другого устройства» — `withPersonalApplyMarks`, around the
  // protective apply, exactly where `withVaultReplaceLock` stood.
  const app = readFileSync(new URL('../../app/AppSideEffects.tsx', import.meta.url), 'utf8');
  for (const name of ['handleApplySyncPayload', 'handleApplyConvergentSyncPayload']) {
    const body = new RegExp(`const ${name} = useCallback\\(([\\s\\S]*?)\\n  \\);`).exec(app)?.[1] ?? '';
    assert.match(body, /withPersonalApplyMarks\(\{ payload, readVault: readPersonalApplyVault \}, \(\) => applyProtectedSyncPayload\(\{/, name);
  }
  // A2e fix (3.22): the vault the marks compare with, once the window shows the last writes.
  assert.match(app, /const readPersonalApplyVault = usePersonalApplyVault\(isVaultInitialized\s*\? \{ hosts, keys, identities, proxyProfiles, snippets, customGroups, snippetPackages, groupConfigs \}\s*: null\);/);
  const tab = readFileSync(new URL('../../../components/settings/tabs/SettingsSyncTab.tsx', import.meta.url), 'utf8');
  assert.match(tab, /const readPersonalApplyVault = usePersonalApplyVault\(vaultReady \? vault : null\);/);
  // Migration prepares first and returns an apply closure wrapped in withPersonalApplyMarks;
  // the two other personal applies run applyProtectedSyncPayload inside withPersonalApplyMarks.
  assert.match(tab, /const onPrepareMigrationPayload = useCallback\(\s*async \(payload: SyncPayload, aiSessionBaseline\?: AiSessionSyncBaseline\) => \{\s*const applyPreparedPayload = await prepareSyncPayloadApply\(payload, \{[\s\S]*?\}, \{ currentHosts: vault\.hosts, aiSessionBaseline \}\);\s*return \(\) => withPersonalApplyMarks\(\{ payload, readVault: readPersonalApplyVault \}, applyPreparedPayload\);/);
  assert.match(tab, /const applyPersonalPayload = useCallback\(\s*\(\s*payload: SyncPayload,\s*aiSessionBaseline\?: AiSessionSyncBaseline,\s*commitReplica\?: \(\) => Promise<void>,\s*\) =>\s*withPersonalApplyMarks\(\{ payload, readVault: readPersonalApplyVault \}, \(\) =>\s*applyProtectedSyncPayload\(\{\s*buildPreApplyPayload: onBuildLocalPayload,\s*prepareApply: async \(\) => \{\s*const applyPreparedPayload = await prepareSyncPayloadApply\(payload, \{[\s\S]*?\}, \{ currentHosts: vault\.hosts, aiSessionBaseline \}\);\s*return async \(\) => \{\s*await applyPreparedPayload\(\);\s*await commitReplica\?\.\(\);/);
  assert.match(tab, /const onApplyPayload = useCallback\(\s*\(payload: SyncPayload, aiSessionBaseline\?: AiSessionSyncBaseline\) =>\s*applyPersonalPayload\(payload, aiSessionBaseline\),/);
  assert.match(tab, /const onApplyConvergentPayload = useCallback\(\s*\(\s*payload: SyncPayload,\s*commitReplica: \(\) => Promise<void>,\s*aiSessionBaseline\?: AiSessionSyncBaseline,\s*\) => applyPersonalPayload\(payload, aiSessionBaseline, commitReplica\),/);
  // Every prepareSyncPayloadApply call in SettingsSyncTab runs behind withPersonalApplyMarks.
  assert.equal((tab.match(/prepareSyncPayloadApply\(/g) ?? []).length, 2);
  assert.equal((tab.match(/applyPersonalPayload\(payload/g) ?? []).length, 2);
  // The hook holds `clowder-vault-replace`: a personal apply waits for a project apply that holds it.
  const { withPersonalApplyMarks } = await import('./projectOtherDevice.ts');
  let release!: () => void;
  const held = vaultReplace.withVaultReplaceLock(() => new Promise<void>((resolve) => {
    release = resolve;
  }));
  let applied = false;
  const personal = withPersonalApplyMarks({ payload: { hosts: [], keys: [], snippets: [], customGroups: [], syncedAt: 1 } as SyncPayload, readVault: () => null }, () => {
    applied = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(applied, false, 'waits for the lock');
  release();
  await held;
  await personal;
  assert.equal(applied, true);
});

test('CAS-3 a change of a personal host alone also aborts the project apply', async () => {
  const cloud: Cloud = { version: 1, file: teamFile(host('t1', TEAM)) };
  const device = new Device(cloud, vault({ hosts: [host('p1', 'Work', { label: 'old' })], customGroups: ['Work'] }));
  // Only a personal host outside every project changes (its label).
  device.interfere = () => {
    device.vault = { ...device.vault, hosts: device.vault.hosts.map((item) => ({ ...item, label: 'new' })) };
  };
  assert.deepEqual(await device.round('auto'), { status: 'skipped', reason: 'staleData' });
  assert.equal(device.imports, 0);
  assert.equal(device.vault.hosts.find((item) => item.id === 'p1')?.label, 'new');
  // The fingerprint covers the whole vault, not the project's slice.
  const before = vault({ hosts: [host('p1', 'Work', { label: 'old' }), host('t1', TEAM)] });
  const after = { ...before, hosts: before.hosts.map((item) => (item.id === 'p1' ? { ...item, label: 'new' } : item)) };
  assert.equal(teamSync.getTeamPayloadHash(teamSync.buildTeamPayload(before, TEAM)), teamSync.getTeamPayloadHash(teamSync.buildTeamPayload(after, TEAM)));
  assert.notEqual(vaultFingerprint(before), vaultFingerprint(after));
  // Key order is not a change; anything else is, an order change too.
  assert.equal(vaultFingerprint(before), vaultFingerprint(clone(before)));
  assert.equal(vaultFingerprint({ ...before, hosts: before.hosts.map((item) => Object.fromEntries(Object.entries(item).reverse()) as Host) }), vaultFingerprint(before));
  assert.notEqual(vaultFingerprint({ ...before, hosts: [...before.hosts].reverse() }), vaultFingerprint(before));

  assert.equal((await device.round('auto')).status, 'pulled');
  assert.deepEqual(hostIds(device.vault), ['p1', 't1']);
  assert.equal(device.vault.hosts.find((item) => item.id === 'p1')?.label, 'new');
});

test('CAS-4 an apply refused after the upload leaves the record unagreed: the next round takes nothing for a deletion', async () => {
  // Agreed with the team file (t1); this device adds n1.
  const cloud: Cloud = { version: 1, file: teamFile(host('t1', TEAM)) };
  const device = new Device(cloud, vault({ hosts: [host('t1', TEAM), host('n1', TEAM)], customGroups: [TEAM] }));
  device.base = clone(cloud.file);
  device.anchor = 1;
  device.agreement = { groupPath: TEAM, agreed: true, privateIds: { hosts: [], snippets: [] }, renamedFrom: null };
  // A teammate adds t2 between our check and our upload: the manager merges it in.
  device.beforeUpload = () => {
    cloud.version += 1;
    cloud.file = teamFile(host('t1', TEAM), host('t2', TEAM));
  };
  // And a personal sync apply lands before the merge is applied here.
  device.interfere = () => {
    device.vault = { ...device.vault, hosts: [...device.vault.hosts, host('p1', undefined)] };
  };
  assert.deepEqual(await device.round('auto'), { status: 'skipped', reason: 'staleData' });
  assert.equal(device.imports, 0);
  assert.deepEqual(hostIds(cloud.file!), ['n1', 't1', 't2'], 'the upload went out (merged)');
  // The stored base now holds t2, which this device does not: no longer agreed (still confirmed).
  assert.equal(device.agreement.agreed, false);
  assert.equal(device.agreement.mergeConfirmed, true);

  // The next round is a union: t2 comes in and stays in the team file.
  const next = await device.round('auto');
  assert.equal(next.status, 'pulled');
  assert.deepEqual(hostIds(device.vault), ['n1', 'p1', 't1', 't2']);
  assert.deepEqual(hostIds(cloud.file!), ['n1', 't1', 't2'], 'nothing removed from the team file');
  assert.equal(device.agreement.agreed, true);
});

test('backup scope: a p… project apply takes its backup with its scope; Freedom without one', async () => {
  const cloud: Cloud = { version: 1, file: teamFile(host('t1', TEAM)) };
  const freedom = new Device(cloud, vault({ hosts: [host('p1', undefined)] }));
  assert.equal((await freedom.round()).status, 'pulled');
  assert.deepEqual(freedom.backupScopes, [undefined]);
  const projectCloud: Cloud = { version: 1, file: teamFile(host('t1', TEAM)) };
  const project = new Device(projectCloud, vault({ hosts: [host('p1', undefined)] }), P_A);
  assert.equal((await project.round()).status, 'pulled');
  assert.deepEqual(project.backupScopes, [P_A]);
});

test('the vault replace lock queues tasks in one window and frees itself after a failure', async () => {
  const order: string[] = [];
  const first = withVaultReplaceLock(async () => {
    order.push('first');
    throw new Error('import failed');
  }, null);
  const second = withVaultReplaceLock(async () => {
    order.push('second');
    return 2;
  }, null);
  await assert.rejects(first, /import failed/);
  assert.equal(await second, 2);
  assert.deepEqual(order, ['first', 'second']);
});

test('CAS-5 (fix concurrency-2): another window\'s write that landed before the round handed out its data, while this window still lags, is refused (staleData); after the catch-up the round keeps it', async () => {
  store.clear();
  const registry = { v: 1 as const, projects: [] };
  const channel = resolveSyncVault('team', registry as never);
  const scenario = async (withWindowCheck: boolean) => {
    const cloud: Cloud = { version: 1, file: teamFile(host('t1', TEAM)) };
    const device = new Device(cloud, vault({ hosts: [host('p1', undefined)] }));
    const lag = vaultReplace.createWindowVaultLag();
    lag.note(device.vault);
    // The settings window applied a personal download first: the stored
    // hosts have p-new, this window is still decrypting its storage event.
    store.set('netcatty_hosts_v1', JSON.stringify([...device.vault.hosts, host('p-new', 'Work')]));
    lag.noteStorageWrite('netcatty_hosts_v1');
    const round = () => runTeamSyncWith(withProjectApplyContext({
      trigger: 'auto',
      getLocalData: () => device.vault,
      applyResult: (result, context) => device.applyResult(result, withWindowCheck ? vaultReplace.withWindowVaultLagCheck(context, lag) : context),
    }, channel), device.env);
    return { device, lag, round };
  };
  // Without the window check the stamp (taken after the write) cannot tell: the import erases p-new.
  const control = await scenario(false);
  assert.equal((await control.round()).status, 'pulled');
  assert.deepEqual(hostIds(control.device.vault), ['p1', 't1'], 'p-new erased by the import');
  store.clear();

  const fixed = await scenario(true);
  assert.deepEqual(await fixed.round(), { status: 'skipped', reason: 'staleData' });
  assert.equal(fixed.device.imports, 0, 'nothing written over the other window\'s apply');
  // The window catches up (the decrypted hosts are committed), the repeat keeps p-new.
  fixed.device.vault = { ...fixed.device.vault, hosts: JSON.parse(store.get('netcatty_hosts_v1') as string) as Host[] };
  fixed.lag.note(fixed.device.vault);
  assert.equal((await fixed.round()).status, 'pulled');
  assert.deepEqual(hostIds(fixed.device.vault), ['p-new', 'p1', 't1']);
  store.clear();
});

test('CAS-5 (fix concurrency-0/-2): createWindowVaultLag — another window\'s writes until a commit shows that collection, this window\'s personal applies until a commit after them, each at most 2 s', async () => {
  let clock = 0;
  let activity = { inFlight: 0, landed: 0, landedAt: 0 };
  const lag = vaultReplace.createWindowVaultLag({ now: () => clock, maxLagMs: 2_000, personalApplies: () => activity });
  const a = vault({ hosts: [host('h', undefined)] });
  lag.note(a);
  assert.equal(lag.isBehind(), false);
  lag.noteStorageWrite('netcatty_settings_v1');
  lag.noteStorageWrite(null);
  assert.equal(lag.isBehind(), false, 'not a vault key');
  lag.noteStorageWrite('netcatty_hosts_v1');
  assert.equal(lag.isBehind(), true);
  lag.note({ ...a });
  assert.equal(lag.isBehind(), true, 'same collections: not the catch-up');
  lag.note({ ...a, keys: [] });
  assert.equal(lag.isBehind(), true, 'another collection changed');
  const b = { ...a, keys: [], hosts: [host('h2', undefined)] };
  lag.note(b);
  assert.equal(lag.isBehind(), false, 'hosts shown');
  lag.noteStorageWrite('netcatty_snippets_v1');
  clock = 1_999;
  assert.equal(lag.isBehind(), true);
  clock = 2_000;
  assert.equal(lag.isBehind(), false, 'a write that never shows stops holding back after 2 s');
  // A personal apply of this window: behind while it runs and until a commit after it.
  activity = { ...activity, inFlight: 1 };
  assert.equal(lag.isBehind(), true);
  lag.note({ ...b, hosts: [] });
  assert.equal(lag.isBehind(), true, 'a commit while it runs is not its import');
  activity = { inFlight: 0, landed: 1, landedAt: clock };
  assert.equal(lag.isBehind(), true, 'landed, not shown yet');
  const c = { ...b, hosts: [host('h3', undefined)] };
  lag.note(c);
  assert.equal(lag.isBehind(), false, 'its import is shown');
  activity = { inFlight: 0, landed: 2, landedAt: clock };
  clock += 2_000;
  assert.equal(lag.isBehind(), false, 'an import that never shows stops holding back after 2 s');
  // The real counter: trackPersonalApply around each personal apply.
  const before = vaultReplace.personalApplyActivity().landed;
  let during = -1;
  await vaultReplace.trackPersonalApply(() => {
    during = vaultReplace.personalApplyActivity().inFlight;
  });
  assert.equal(during, 1);
  assert.deepEqual({ ...vaultReplace.personalApplyActivity(), landedAt: 0 }, { inFlight: 0, landed: before + 1, landedAt: 0 });
  await assert.rejects(vaultReplace.trackPersonalApply(() => {
    throw new Error('apply failed');
  }));
  assert.equal(vaultReplace.personalApplyActivity().inFlight, 0, 'a failed apply does not leave the window behind for good');
  // withWindowVaultLagCheck: no compare-and-set → the context as it is.
  assert.equal(vaultReplace.withWindowVaultLagCheck(undefined, lag), undefined);
  const plain = { backupScope: 'x' };
  assert.equal(vaultReplace.withWindowVaultLagCheck(plain as never, lag), plain);
});

test('CAS-5 wiring (fix concurrency-0/-2): the main window\'s runner (rounds, M5) and the settings window\'s rounds use the window check; every personal apply is tracked', () => {
  const auto = readFileSync(new URL('./useProjectsAutoSync.ts', import.meta.url), 'utf8');
  assert.equal(auto.match(/applyRef\.current\(result, withWindowVaultLagCheck\(context, windowLag\)\)/g)?.length, 3);
  assert.match(auto, /isLocalDataBehind: \(\) => windowLag\.isBehind\(\)/);
  assert.match(auto, /localDataRef\.current = localData;\s*windowLag\.note\(localData\);/);
  assert.match(auto, /subscribeWindowVaultLag\(windowLag\)/);
  const settings = readFileSync(new URL('../../../components/cloud-sync/TeamSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(settings, /localDataRef\.current = vault;\s*windowLag\.note\(vault\);/);
  assert.match(settings, /context: withWindowVaultLagCheck\(context, windowLag\)/);
  assert.match(settings, /subscribeWindowVaultLag\(windowLag\)/);
  assert.equal(settings.match(/syncNow\(\(\) => localDataRef\.current, applyResult, \{[^}]*isLocalDataBehind/g)?.length, 3);
  assert.match(settings, /rotateKeyPush\(\(\) => localDataRef\.current, applyResult, isLocalDataBehind\)/);
  const hook = readFileSync(new URL('./projectOtherDevice.ts', import.meta.url), 'utf8');
  assert.match(hook, /return trackPersonalApply\(apply\);\s*\}\);\s*\}/);
});

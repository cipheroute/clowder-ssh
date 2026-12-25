/**
 * 3.24 with the window environment (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.24, 7.5, 10.2 A4): the real
 * `checkWindowProjectCloud` / `createWindowProjectLifecycleEnvironment` over
 * the real personal CloudSyncManager of this window, after a real failed
 * personal sync (the adapter throws a network error). Personal sync still
 * uses that bucket ('error' with its config), so it still counts as the
 * personal cloud: the settings check refuses the personal key, the probe
 * runs for any other key (MP-8).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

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

const probes: unknown[] = [];
// The main process probe: the project key here reads the personal bucket.
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    addEventListener() {},
    removeEventListener() {},
    netcatty: {
      clowderProbePersonalBucket: async (input: unknown) => {
        probes.push(input);
        return { status: 'readable' };
      },
    },
  },
});

const P_X = 'pxxxxxxxxxxxxxxx';
store.set('clowder_projects_v1', JSON.stringify({
  v: 1,
  projects: [{ id: P_X, uid: P_X, type: 'bucket', name: 'X', fileName: `clowder-project-${P_X}.json`, createdAt: 2 }],
}));

const { getCloudSyncManager } = await import('../../../infrastructure/services/CloudSyncManager.ts');
const { isProviderReadyForSync } = await import('../../../domain/sync.ts');
const envModule = await import('./projectLifecycleEnvironment.ts');
const lifecycle = await import('./projectLifecycle.ts');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const PERSONAL = {
  endpoint: 'https://s3.eu-central-003.backblazeb2.com',
  region: 'eu-central-003',
  bucket: 'owner-bucket',
  prefix: 'vault',
  accessKeyId: 'owner-key',
  secretAccessKey: 'owner-secret',
};
// Another key id, another bucket: the settings checks pass; only the probe can tell.
const PROJECT_KEY_READS_PERSONAL = { ...PERSONAL, bucket: 'team-bucket', prefix: '', accessKeyId: 'master-app-key', secretAccessKey: 's' };

test('MP-8 (3.24, window env): after a failed personal sync (status «error») the personal S3 is still checked and probed; «Создать проект» with its key is refused', async () => {
  const personal: Any = getCloudSyncManager('personal');
  await personal.decryptionReady;
  personal.state.providers.s3 = { ...personal.state.providers.s3, provider: 's3', status: 'connected', config: PERSONAL };
  personal.providerDecrypted = { ...(personal.providerDecrypted ?? {}), s3: true };
  await personal.setupMasterKey('personal-pass-1');

  // While 'connected': the probe runs and refuses.
  probes.length = 0;
  assert.deepEqual(
    await envModule.checkWindowProjectCloud(P_X as Any, { provider: 's3', config: PROJECT_KEY_READS_PERSONAL }),
    { status: 'refused', refusals: ['s3ProbeReadable'] },
  );
  assert.equal(probes.length, 1);

  // A real personal sync that fails (network).
  personal.getConnectedAdapter = async () => ({
    isAuthenticated: true,
    accountInfo: null,
    resourceId: 'res-personal',
    signOut() {},
    async initializeSync() {
      return 'res-personal';
    },
    async upload() {
      throw new Error('getaddrinfo ENOTFOUND s3.eu-central-003.backblazeb2.com');
    },
    async download() {
      throw new Error('getaddrinfo ENOTFOUND s3.eu-central-003.backblazeb2.com');
    },
    async deleteSync() {},
    getTokens() {
      return null;
    },
  });
  const result: Any = await personal.syncToProvider('s3', { hosts: [], keys: [], identities: [], snippets: [], customGroups: [] });
  assert.equal(result.success, false, 'the personal sync failed');
  const connection = personal.getState().providers.s3;
  assert.equal(connection.status, 'error');
  assert.equal(isProviderReadyForSync(connection), true, 'personal sync still uses this bucket');

  // The same checks now: still the personal cloud.
  probes.length = 0;
  assert.deepEqual(
    await envModule.checkWindowProjectCloud(P_X as Any, { provider: 's3', config: PROJECT_KEY_READS_PERSONAL }),
    { status: 'refused', refusals: ['s3ProbeReadable'] },
    'another key that reads the personal bucket: the probe runs and refuses',
  );
  assert.equal(probes.length, 1);
  assert.deepEqual(
    await envModule.checkWindowProjectCloud(P_X as Any, { provider: 's3', config: { ...PERSONAL } }),
    { status: 'refused', refusals: ['s3OverlappingPrefix', 's3SameAccessKey'] },
    'the personal key itself',
  );
  // «Создать проект» with the window env (only the manager writes are faked: no network).
  const registryBefore = store.get('clowder_projects_v1');
  const env = {
    ...envModule.createWindowProjectLifecycleEnvironment(),
    manager: () => ({ setupMasterKey: async () => {}, connectConfigProvider: async () => {} }),
    setSessionPassword: async () => {},
    clearSessionPassword: async () => {},
    writeConfig: () => {},
    checkGroup: () => null,
  };
  const created = await lifecycle.createProject(env as Any, {
    name: 'Leak', groupPath: 'Infra', cloud: { provider: 's3', config: { ...PERSONAL } }, masterKey: 'correct horse battery',
  });
  assert.deepEqual(created, {
    status: 'refused',
    refusal: { reason: 'cloud', check: { status: 'refused', refusals: ['s3OverlappingPrefix', 's3SameAccessKey'] } },
  });
  assert.equal(store.get('clowder_projects_v1'), registryBefore, 'nothing stored');
});

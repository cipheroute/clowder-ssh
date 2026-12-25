/**
 * The 3.24 banner of Freedom with the probe (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.24, table row 38 «Ключ проекта может
 * читать личный бакет (проба 200) … Для Freedom — баннер»): once Freedom
 * moved to projects, a Freedom B2 key that differs from the personal one in
 * every setting but still opens the personal bucket shows the banner; a
 * denied or failed probe shows nothing (a banner, never a refusal); before
 * the move nothing is probed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';

const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  },
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { clowderProjectLocalStorageKey } = await import('../domain/clowderProjects.ts');
const { getCloudSyncManager } = await import('../infrastructure/services/CloudSyncManager.ts');
const { FreedomProjectNotices } = await import('./projects/ProjectNotices.tsx');
const { ruTeamSyncMessages } = await import('../application/i18n/locales/ru/teamSync.ts');
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

const messages = ruTeamSyncMessages as Record<string, string>;
const t = (key: string, values: Record<string, string | number> = {}): string =>
  (messages[key] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => String(values[name] ?? `{${name}}`));

const BANNER = 'Ключ «Freedom» открывает ваш личный файл. Сделайте для команды отдельный ключ B2.';
const MIGRATED = clowderProjectLocalStorageKey('team', 'migration_v1');
const endpoint = 'https://s3.us-west-004.backblazeb2.com';
const PERSONAL = { endpoint, region: 'us-west-004', bucket: 'owner-personal', prefix: '', accessKeyId: 'PERSONAL', secretAccessKey: 'personal-secret' };
const FREEDOM = { endpoint, region: 'us-west-004', bucket: 'freedom-team', prefix: '', accessKeyId: 'TEAMALLBUCKETS', secretAccessKey: 'team-secret' };

// The personal pipeline of this device: S3 `owner-personal` with its own key.
const personal = getCloudSyncManager('personal') as unknown as {
  getState: () => unknown;
  subscribeToStateChanges: (callback: () => void) => () => void;
};
const personalState = { providers: { s3: { provider: 's3', status: 'connected', config: PERSONAL } } };
personal.getState = () => personalState;
personal.subscribeToStateChanges = () => () => {};

type ProbeAnswer = { status: 'readable' } | { status: 'denied' } | { status: 'error'; message?: string };

async function renderNotices(input: { migrated: boolean; answer: ProbeAnswer | Error; freedom?: Record<string, unknown> }) {
  if (input.migrated) store.set(MIGRATED, JSON.stringify({ at: 1 }));
  else store.delete(MIGRATED);
  const probes: unknown[] = [];
  (globalThis as { window?: unknown }).window = {
    netcatty: {
      clowderProbePersonalBucket: async (request: unknown) => {
        probes.push(request);
        if (input.answer instanceof Error) throw input.answer;
        return input.answer;
      },
    },
  };
  const providers = { s3: { provider: 's3', status: 'connected', config: { ...FREEDOM, ...input.freedom } } } as never;
  let renderer!: ReturnType<typeof TestRenderer.create>;
  await act(async () => {
    renderer = TestRenderer.create(
      React.createElement(FreedomProjectNotices, { t, projectName: 'Freedom', groupPath: 'Freedom', providers }),
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  const markup = JSON.stringify(renderer.toJSON());
  await act(async () => renderer.unmount());
  return { probes, markup };
}

test.afterEach(() => {
  store.clear();
  delete (globalThis as { window?: unknown }).window;
});

test('3.24 row 38: migrated Freedom whose B2 key opens the personal bucket (probe 200) shows the banner — asked once, with Freedom\'s key, on the personal bucket', async () => {
  const { probes, markup } = await renderNotices({ migrated: true, answer: { status: 'readable' } });
  assert.equal(probes.length, 1, 'the probe runs once for Freedom');
  assert.deepEqual(probes[0], {
    project: FREEDOM,
    personal: { endpoint, region: 'us-west-004', bucket: 'owner-personal', prefix: '', forcePathStyle: undefined, allowInsecure: undefined },
    fileName: 'netcatty-vault.json',
  });
  assert.ok(markup.includes(BANNER), markup);
  assert.ok(markup.includes('"data-clowder-isolation":"s3ProbeReadable"'), markup);
  assert.ok(!markup.includes('"type":"button"') && !markup.includes('повторите'), 'a banner, never a refusal');
});

test('3.24: the same access key id is caught by the settings — the banner, no probe', async () => {
  const { probes, markup } = await renderNotices({ migrated: true, answer: { status: 'readable' }, freedom: { accessKeyId: 'PERSONAL' } });
  assert.equal(probes.length, 0);
  assert.ok(markup.includes(BANNER));
  assert.ok(markup.includes('"data-clowder-isolation":"s3SameAccessKey"'), markup);
});

for (const [label, answer] of [
  ['denied (403): the key does not reach the personal file — no banner', { status: 'denied' }],
  ['not checked (network): no banner and no «повторите»', { status: 'error', message: 'ETIMEDOUT' }],
  ['the probe throws: no banner', new Error('IPC gone')],
] as const) {
  test(`3.24 probe ${label}`, async () => {
    const { probes, markup } = await renderNotices({ migrated: true, answer: answer as ProbeAnswer | Error });
    assert.equal(probes.length, 1);
    assert.ok(!markup.includes(BANNER), markup);
    assert.ok(!markup.includes('data-clowder-isolation'), markup);
  });
}

test('3.24: before the move to projects (no migration_v1) nothing is probed and no banner shows', async () => {
  const { probes, markup } = await renderNotices({ migrated: false, answer: { status: 'readable' } });
  assert.equal(probes.length, 0);
  assert.ok(!markup.includes(BANNER));
});

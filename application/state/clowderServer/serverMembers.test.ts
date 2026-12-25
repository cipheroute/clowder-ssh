import test from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
    setItem: (key: string, value: string) => {
      storage.set(key, String(value));
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => storage.clear(),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  },
});

const bridgeHolder: { current: Record<string, unknown> } = { current: {} };
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    addEventListener: () => {},
    removeEventListener: () => {},
    get netcatty() {
      return bridgeHolder.current;
    },
  },
});

const { connectServerProject } = await import('./serverProjects.ts');
const { removeServerMember, readSecretsToChange } = await import('./serverMembers.ts');
const { resolveLocalSyncVaultChannel } = await import('../projects/projectSyncChannels.ts');
const { projectTeamSyncStateFor } = await import('../projects/projectTeamSyncState.ts');

const SERVER_ID = 'sabcdefghijklmno';
const PROJECT_ID = 'a'.repeat(32);
const SPACE = 'pspacespacespace' as const;
const MEMBER = { accountId: 'b'.repeat(32), label: 'Ваня' };

const VAULT = {
  hosts: [{ id: 'h1', label: 'Local Host', group: 'Infra', password: 'pw1' }],
  keys: [],
  identities: [],
  proxyProfiles: [],
  snippets: [],
  groupConfigs: [],
};

test.beforeEach(() => {
  storage.clear();
  storage.set('clowder_projects_v1', JSON.stringify({ v: 1, projects: [] }));
  connectServerProject({ serverId: SERVER_ID }, { projectId: PROJECT_ID, name: 'Инфра', spaceId: SPACE, role: 'owner' });
  projectTeamSyncStateFor(resolveLocalSyncVaultChannel(SPACE)).setGroupPath('Infra');
  bridgeHolder.current = {};
});

test('MB-3: removeServerMember merges server secret items with the window slice and marks incomplete when needed', async () => {
  bridgeHolder.current = {
    clowderServerMemberRemove: async () => ({
      ok: true,
      secrets: { items: [{ kind: 'hosts', id: 'h9', label: 'Server Host' }], complete: true },
      rotated: { keyVersion: 2, recipients: [], skipped: [] },
    }),
  };

  const res = await removeServerMember(SPACE, MEMBER, VAULT as never, []);
  assert.equal(res.ok, true);
  const secrets = readSecretsToChange(SPACE);
  assert.deepEqual(secrets?.removed, ['Ваня']);
  assert.deepEqual(secrets?.items.map((i) => i.id).sort(), ['h1', 'h9']);
  assert.equal(secrets?.incomplete, undefined);

  // When server pull is incomplete or null, the list is marked incomplete without duplicating removed names.
  bridgeHolder.current = {
    clowderServerMemberRemove: async () => ({
      ok: true,
      secrets: { items: [], complete: false },
      rotated: null,
    }),
  };
  await removeServerMember(SPACE, { accountId: 'c'.repeat(32), label: 'Петя' }, VAULT as never, []);
  const after = readSecretsToChange(SPACE);
  assert.deepEqual(after?.removed, ['Ваня', 'Петя']);
  assert.equal(after?.incomplete, true);
});

test('MB-4: removeServerMember keeps secrets list when the answer is lost after server removal, and restores previous state on refusal', async () => {
  // 1. Answer lost (network), member is gone on the server -> list stays recorded (and marked incomplete).
  bridgeHolder.current = {
    clowderServerMemberRemove: async () => ({ ok: false, error: { code: 'network' } }),
    clowderServerMembers: async () => ({
      ok: true,
      role: 'owner',
      keyVersion: 1,
      owners: [],
      rotationPending: false,
      rotationSuggested: false,
      members: [],
    }),
  };
  const lost = await removeServerMember(SPACE, MEMBER, VAULT as never, []);
  assert.equal(lost.ok, false);
  const kept = readSecretsToChange(SPACE);
  assert.deepEqual(kept?.removed, ['Ваня']);
  assert.deepEqual(kept?.items.map((i) => i.id), ['h1']);
  assert.equal(kept?.incomplete, true);

  // 2. Definite refusal -> restores previous list (does not add 'Петя' or wipe 'Ваня').
  bridgeHolder.current = {
    clowderServerMemberRemove: async () => ({ ok: false, error: { code: 'forbidden_role' } }),
  };
  const refused = await removeServerMember(SPACE, { accountId: 'c'.repeat(32), label: 'Петя' }, VAULT as never, []);
  assert.equal(refused.ok, false);
  assert.deepEqual(readSecretsToChange(SPACE)?.removed, ['Ваня']);

  // 3. Uncertain error while member is still listed -> restores previous list (or deletes if none).
  storage.clear();
  storage.set('clowder_projects_v1', JSON.stringify({ v: 1, projects: [] }));
  connectServerProject({ serverId: SERVER_ID }, { projectId: PROJECT_ID, name: 'Инфра', spaceId: SPACE, role: 'owner' });
  projectTeamSyncStateFor(resolveLocalSyncVaultChannel(SPACE)).setGroupPath('Infra');
  bridgeHolder.current = {
    clowderServerMemberRemove: async () => ({ ok: false, error: { code: 'timeout' } }),
    clowderServerMembers: async () => ({
      ok: true,
      role: 'owner',
      keyVersion: 1,
      owners: [],
      rotationPending: false,
      rotationSuggested: false,
      members: [{ accountId: MEMBER.accountId, username: 'vanya', displayName: 'Ваня', role: 'editor', bound: true, me: false, fingerprint: 'fp' }],
    }),
  };
  const stillThere = await removeServerMember(SPACE, MEMBER, VAULT as never, []);
  assert.equal(stillThere.ok, false);
  assert.equal(readSecretsToChange(SPACE), null);
});

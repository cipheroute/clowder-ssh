/**
 * Live runtime wiring tests for Clowder v2 GitHub Private Repo E2E sync (#67):
 * - `resolveSyncVault` + `CloudSyncManager` guard (`githubRepoProject`)
 * - `useProjectsAutoSync` cat-button (`TEAM_SYNC_NOW_EVENT`) for team & personal GitHub vaults,
 *   conflict/error reporting (`github_problem_v1` + `readToolbarSyncSummary`)
 * - `ProjectsTab` (`DefaultGitHubProjectView`): live "Sync Now", `syncOnOpen`, and
 *   history preview -> "Restore" invoking `GitHubRepoManager.restoreRevision` and
 *   applying restored data via `importDataFromString`.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  pretendToBeVisual: true,
  url: 'http://localhost',
});
const { window } = dom;
const installGlobal = (key: string, value: unknown) => {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
};
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
installGlobal('window', window);
installGlobal('document', window.document);
installGlobal('navigator', window.navigator);
installGlobal('localStorage', window.localStorage);
for (const name of [
  'DocumentFragment',
  'HTMLDivElement',
  'HTMLSpanElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'Text',
  'Range',
  'Selection',
  'HTMLElement',
  'HTMLButtonElement',
  'Element',
  'SVGElement',
  'Node',
  'NodeFilter',
  'MutationObserver',
  'CustomEvent',
  'DOMRect',
  'Event',
  'KeyboardEvent',
  'MouseEvent',
  'FocusEvent',
  'PointerEvent',
  'InputEvent',
  'StorageEvent',
]) {
  installGlobal(name, (window as unknown as Record<string, unknown>)[name] ?? (window as unknown as Record<string, unknown>).Event);
}
installGlobal('getComputedStyle', window.getComputedStyle.bind(window));
installGlobal('requestAnimationFrame', window.requestAnimationFrame.bind(window));
installGlobal('cancelAnimationFrame', window.cancelAnimationFrame.bind(window));
installGlobal('ResizeObserver', ResizeObserverStub);
installGlobal('IS_REACT_ACT_ENVIRONMENT', true);
installGlobal('addEventListener', window.addEventListener.bind(window));
installGlobal('removeEventListener', window.removeEventListener.bind(window));
installGlobal('dispatchEvent', window.dispatchEvent.bind(window));
(window.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
(window.HTMLElement.prototype as unknown as { hasPointerCapture: () => boolean }).hasPointerCapture = () => false;
(window.HTMLElement.prototype as unknown as { releasePointerCapture: () => void }).releasePointerCapture = () => {};

const { default: React, act, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('../../i18n/I18nProvider.tsx');
const { TooltipProvider } = await import('../../../components/ui/tooltip.tsx');
const { ProjectsTab } = await import('../../../components/projects/ProjectsTab.tsx');
const { readToolbarSyncSummary } = await import('../../../components/top-tabs/TeamSyncButton.tsx');
const {
  clowderProjectLocalStorageKey,
  clowderProjectLocalStoragePrefix,
} = await import('../../../domain/clowderProjects.ts');
const {
  buildGitHubItemAad,
  buildGitHubMetaAad,
  buildGitHubTombstoneAad,
  decodeBase64Url,
  encodeBase64Url,
  GITHUB_AEAD_ALG,
  GITHUB_CRYPTO_VERSION,
  GITHUB_REPO_META_PATH,
  GITHUB_REPO_PERSONAL_DEFAULT_NAME,
  githubItemPath,
  githubRoleToClowderRole,
} = await import('../../../domain/githubRepoContract.ts');
const {
  isSameSyncVaultChannel,
  resolveSyncVault,
  SyncVaultResolveError,
} = await import('../../../domain/syncVault.ts');
const { getCloudSyncManager } = await import('../../../infrastructure/services/CloudSyncManager.ts');
const {
  requestTeamSyncNow,
  TEAM_SYNC_STATE_EVENT,
} = await import('../teamSyncButton.ts');
const {
  GitHubRepoManager,
  noteGitHubProjectProblem,
  readGitHubLastSyncAt,
  resetGitHubRepoManager,
  setGitHubRepoManagerForTests,
} = await import('./githubRepoManager.ts');
const { encodeGitHubItemId } = await import('./githubRepoSyncRound.ts');
const { useProjectsAutoSync } = await import('./useProjectsAutoSync.ts');
const { default: en } = await import('../../i18n/locales/en.ts');

import type { GitHubProjectRecord, GitHubRole, ItemEnvelope, ItemPlaintext, MetaEnvelope, MetaPayload, TombstoneEnvelope } from '../../../domain/githubRepoContract';
import type { Host } from '../../../domain/models';
import type { TeamSyncApplyResult, TeamSyncLocalData } from '../../../domain/teamSync';
import type {
  GitHubRepoCommitSummary,
  GitHubRepoErrorCode,
  GitHubRepoTreeEntry,
  NetcattyGitHubRepoBridge,
} from '../../../types/global/netcatty-bridge-github-repo';
import type { TeamSyncButtonState } from '../teamSyncButton';

// ---------------------------------------------------------------------------
// Real AES-256-GCM in-memory mock GitHub bridge (commit history + CAS)
// ---------------------------------------------------------------------------

function sha1Hex(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

function gcmSeal(key: Buffer, aad: Uint8Array, plaintextJson: string): { iv: string; ciphertext: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(plaintextJson, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: encodeBase64Url(iv),
    ciphertext: encodeBase64Url(Buffer.concat([ct, tag])),
  };
}

function gcmOpen(key: Buffer, aad: Uint8Array, ivB64u: string, ciphertextB64u: string): string {
  const iv = decodeBase64Url(ivB64u);
  const raw = decodeBase64Url(ciphertextB64u);
  if (!iv || !raw || iv.length !== 12 || raw.length < 16) throw new Error('Malformed GCM envelope');
  const ct = raw.subarray(0, raw.length - 16);
  const tag = raw.subarray(raw.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(tag));
  return Buffer.concat([decipher.update(Buffer.from(ct)), decipher.final()]).toString('utf8');
}

interface MockRepoState {
  owner: string;
  repo: string;
  branch: string;
  projectId: string;
  role: GitHubRole;
  key: Buffer;
  keyVersion: number;
  files: Map<string, { sha: string; content: string }>;
  commits: Array<{
    sha: string;
    message: string;
    authorLogin: string;
    committedAt: string;
    snapshot: Map<string, { sha: string; content: string }>;
  }>;
  failNextErrorCode: GitHubRepoErrorCode | null;
}

function createInMemoryGitHubBridge(input: {
  owner: string;
  repo: string;
  projectId: string;
  login?: string;
  role?: GitHubRole;
  branch?: string;
}): {
  bridge: NetcattyGitHubRepoBridge;
  state: MockRepoState;
  seedMeta: (meta: MetaPayload) => string;
  seedItem: (opts: {
    kind: ItemPlaintext['kind'];
    entityId: string;
    category: ItemPlaintext['category'];
    data: unknown;
    revision: number;
    updatedBy?: string;
    updatedAt?: number;
    message?: string;
  }) => { itemId: string; sha: string; commitSha: string };
} {
  const login = input.login ?? 'alice';
  const branch = input.branch ?? 'main';
  const key = crypto.randomBytes(32);
  let commitSeq = 0;

  const state: MockRepoState = {
    owner: input.owner,
    repo: input.repo,
    branch,
    projectId: input.projectId,
    role: input.role ?? 'admin',
    key,
    keyVersion: 1,
    files: new Map(),
    commits: [],
    failNextErrorCode: null,
  };

  const recordCommit = (message: string, authorLogin = login): string => {
    commitSeq += 1;
    const sha = sha1Hex(`${state.owner}/${state.repo}#${commitSeq}:${message}`).padEnd(40, '0');
    const snapshot = new Map<string, { sha: string; content: string }>();
    for (const [k, v] of state.files) snapshot.set(k, { ...v });
    state.commits.unshift({
      sha,
      message,
      authorLogin,
      committedAt: new Date(1_700_000_000_000 + commitSeq * 1000).toISOString(),
      snapshot,
    });
    return sha;
  };

  const seedMeta = (meta: MetaPayload): string => {
    const aad = buildGitHubMetaAad({ projectId: state.projectId, keyVersion: state.keyVersion });
    const sealed = gcmSeal(state.key, aad, JSON.stringify(meta));
    const envelope: MetaEnvelope = {
      v: GITHUB_CRYPTO_VERSION,
      projectId: state.projectId,
      revision: state.keyVersion,
      keyVersion: state.keyVersion,
      alg: GITHUB_AEAD_ALG,
      iv: sealed.iv,
      ciphertext: sealed.ciphertext,
      updatedBy: meta.updatedBy,
      updatedAt: meta.updatedAt,
    };
    const content = JSON.stringify(envelope);
    const sha = sha1Hex(content);
    state.files.set(GITHUB_REPO_META_PATH, { sha, content });
    return recordCommit('clowder: init meta', meta.updatedBy);
  };

  const seedItem: ReturnType<typeof createInMemoryGitHubBridge>['seedItem'] = (opts) => {
    const itemId = encodeGitHubItemId(opts.kind, opts.entityId);
    const updatedBy = opts.updatedBy ?? login;
    const updatedAt = opts.updatedAt ?? Date.now();
    const plaintext: ItemPlaintext = {
      v: GITHUB_CRYPTO_VERSION,
      kind: opts.kind,
      entityId: opts.entityId,
      category: opts.category,
      data: opts.data,
      updatedBy,
      updatedAt,
    };
    const aad = buildGitHubItemAad({
      projectId: state.projectId,
      itemId,
      revision: opts.revision,
      keyVersion: state.keyVersion,
    });
    const sealed = gcmSeal(state.key, aad, JSON.stringify(plaintext));
    const envelope: ItemEnvelope = {
      v: GITHUB_CRYPTO_VERSION,
      projectId: state.projectId,
      itemId,
      kind: opts.kind,
      revision: opts.revision,
      keyVersion: state.keyVersion,
      alg: GITHUB_AEAD_ALG,
      iv: sealed.iv,
      ciphertext: sealed.ciphertext,
      updatedBy,
      updatedAt,
    };
    const path = githubItemPath(itemId);
    const content = JSON.stringify(envelope);
    const sha = sha1Hex(content);
    state.files.set(path, { sha, content });
    const commitSha = recordCommit(opts.message ?? `clowder: seed ${itemId} r${opts.revision}`, updatedBy);
    return { itemId, sha, commitSha };
  };

  const checkInjectedError = () => {
    if (!state.failNextErrorCode) return null;
    const code = state.failNextErrorCode;
    return {
      ok: false as const,
      error: {
        code,
        status: code === 'auth_expired' ? 401 : code === 'forbidden' ? 403 : 500,
        message: `Injected error: ${code}`,
      },
    };
  };

  const bridge: NetcattyGitHubRepoBridge = {
    startDeviceAuth: async () => ({ ok: false, error: { code: 'unknown' } }),
    pollDeviceAuth: async () => ({ ok: false, error: { code: 'unknown' } }),
    cancelDeviceAuth: async () => ({ ok: true, cancelled: true }),
    getAuthStatus: async () => ({
      ok: true,
      authenticated: true,
      account: { id: 1, login, name: login },
    }),
    signOut: async () => ({ ok: true, signedOut: true }),
    createPrivateRepo: async ({ name }) => ({
      ok: true,
      repo: {
        id: 1,
        owner: state.owner,
        repo: name,
        fullName: `${state.owner}/${name}`,
        private: true,
        defaultBranch: state.branch,
        htmlUrl: `https://github.com/${state.owner}/${name}`,
        role: state.role,
        clowderRole: githubRoleToClowderRole(state.role),
      },
    }),
    ensurePersonalRepo: async ({ repoName } = {}) => ({
      ok: true,
      created: false,
      repo: {
        id: 2,
        owner: state.owner,
        repo: repoName ?? GITHUB_REPO_PERSONAL_DEFAULT_NAME,
        fullName: `${state.owner}/${repoName ?? GITHUB_REPO_PERSONAL_DEFAULT_NAME}`,
        private: true,
        defaultBranch: state.branch,
        htmlUrl: `https://github.com/${state.owner}/${repoName ?? GITHUB_REPO_PERSONAL_DEFAULT_NAME}`,
        role: 'admin',
        clowderRole: 'owner',
      },
    }),
    listRepos: async () => ({ ok: true, repos: [] }),
    getRepoInfo: async ({ owner, repo }) => {
      const injected = checkInjectedError();
      if (injected) return injected;
      return {
        ok: true,
        repo: {
          id: 1,
          owner,
          repo,
          fullName: `${owner}/${repo}`,
          private: true,
          defaultBranch: state.branch,
          htmlUrl: `https://github.com/${owner}/${repo}`,
          role: state.role,
          clowderRole: githubRoleToClowderRole(state.role),
        },
      };
    },
    getTree: async () => {
      const injected = checkInjectedError();
      if (injected) return injected;
      const entries: GitHubRepoTreeEntry[] = [...state.files.entries()].map(([path, file]) => ({
        path,
        sha: file.sha,
        type: 'blob',
        mode: '100644',
        size: file.content.length,
      }));
      return {
        ok: true,
        commitSha: state.commits[0]?.sha ?? sha1Hex('empty').padEnd(40, '0'),
        treeSha: sha1Hex(JSON.stringify(entries)),
        branch: state.branch,
        truncated: false,
        entries,
      };
    },
    getFile: async ({ path, ref }) => {
      const injected = checkInjectedError();
      if (injected) return injected;
      const source = ref ? state.commits.find((c) => c.sha === ref)?.snapshot : state.files;
      const found = source?.get(path);
      if (!found) return { ok: true, exists: false, path };
      return {
        ok: true,
        exists: true,
        path,
        sha: found.sha,
        content: found.content,
        encoding: 'utf8',
        size: found.content.length,
      };
    },
    putFile: async ({ path, content, message, sha }) => {
      const injected = checkInjectedError();
      if (injected) return injected;
      if (state.role === 'read') {
        return { ok: false, error: { code: 'read_only_forbidden', status: 403, message: 'Read-only' } };
      }
      const existing = state.files.get(path);
      if (existing && sha !== existing.sha) {
        return { ok: false, error: { code: 'conflict', status: 409, message: 'SHA mismatch' } };
      }
      const nextSha = sha1Hex(content);
      state.files.set(path, { sha: nextSha, content });
      const commitSha = recordCommit(message);
      return { ok: true, path, sha: nextSha, commitSha };
    },
    deleteFile: async ({ path, sha, message }) => {
      const injected = checkInjectedError();
      if (injected) return injected;
      const existing = state.files.get(path);
      if (!existing) return { ok: false, error: { code: 'not_found', status: 404, message: 'Not found' } };
      if (existing.sha !== sha) return { ok: false, error: { code: 'conflict', status: 409, message: 'SHA mismatch' } };
      state.files.delete(path);
      const commitSha = recordCommit(message);
      return { ok: true, path, commitSha };
    },
    listCommits: async ({ limit }) => {
      const commits: GitHubRepoCommitSummary[] = state.commits.slice(0, limit ?? 50).map((c) => ({
        sha: c.sha,
        message: c.message,
        authorLogin: c.authorLogin,
        authorName: c.authorLogin,
        committedAt: c.committedAt,
        parents: [],
      }));
      return { ok: true, commits };
    },
    getCommitSnapshot: async ({ sha, pathPrefix }) => {
      const commit = state.commits.find((c) => c.sha === sha);
      if (!commit) return { ok: false, error: { code: 'not_found', status: 404, message: 'Commit not found' } };
      const files: Array<{ path: string; sha: string; content: string }> = [];
      for (const [path, file] of commit.snapshot) {
        if (pathPrefix && !path.startsWith(pathPrefix)) continue;
        files.push({ path, sha: file.sha, content: file.content });
      }
      return { ok: true, sha: commit.sha, committedAt: commit.committedAt, files };
    },
    listCollaborators: async () => ({
      ok: true,
      collaborators: [{ id: 1, login, role: state.role, clowderRole: githubRoleToClowderRole(state.role) }],
      pendingInvitations: [],
    }),
    setCollaboratorRole: async ({ role }) => ({ ok: true, invited: false, role }),
    removeCollaborator: async () => ({ ok: true, removed: true }),
    encryptItem: async ({ projectId, itemId, revision, keyVersion, plaintext, updatedBy, updatedAt, isTombstone }) => {
      const kv = keyVersion ?? state.keyVersion;
      const ts = updatedAt ?? Date.now();
      const aad = isTombstone
        ? buildGitHubTombstoneAad({ projectId, itemId, revision, keyVersion: kv })
        : buildGitHubItemAad({ projectId, itemId, revision, keyVersion: kv });
      const sealed = gcmSeal(state.key, aad, JSON.stringify(plaintext));
      if (isTombstone) {
        const env: TombstoneEnvelope = {
          v: GITHUB_CRYPTO_VERSION,
          projectId,
          itemId,
          kind: plaintext.kind,
          revision,
          keyVersion: kv,
          alg: GITHUB_AEAD_ALG,
          iv: sealed.iv,
          ciphertext: sealed.ciphertext,
          deletedBy: updatedBy,
          deletedAt: ts,
        };
        return { ok: true, envelope: env, keyVersion: kv };
      }
      const env: ItemEnvelope = {
        v: GITHUB_CRYPTO_VERSION,
        projectId,
        itemId,
        kind: plaintext.kind,
        revision,
        keyVersion: kv,
        alg: GITHUB_AEAD_ALG,
        iv: sealed.iv,
        ciphertext: sealed.ciphertext,
        updatedBy,
        updatedAt: ts,
      };
      return { ok: true, envelope: env, keyVersion: kv };
    },
    decryptItem: async ({ projectId, envelope, isTombstone }) => {
      const aad = isTombstone
        ? buildGitHubTombstoneAad({ projectId, itemId: envelope.itemId, revision: envelope.revision, keyVersion: envelope.keyVersion })
        : buildGitHubItemAad({ projectId, itemId: envelope.itemId, revision: envelope.revision, keyVersion: envelope.keyVersion });
      const plaintext = JSON.parse(gcmOpen(state.key, aad, envelope.iv, envelope.ciphertext)) as ItemPlaintext;
      return { ok: true, plaintext, keyVersion: envelope.keyVersion };
    },
    encryptMeta: async ({ projectId, revision, keyVersion, meta, updatedBy, updatedAt }) => {
      const kv = keyVersion ?? state.keyVersion;
      const rev = revision ?? kv;
      const aad = buildGitHubMetaAad({ projectId, keyVersion: kv });
      const sealed = gcmSeal(state.key, aad, JSON.stringify(meta));
      const envelope: MetaEnvelope = {
        v: GITHUB_CRYPTO_VERSION,
        projectId,
        revision: rev,
        keyVersion: kv,
        alg: GITHUB_AEAD_ALG,
        iv: sealed.iv,
        ciphertext: sealed.ciphertext,
        updatedBy,
        updatedAt: updatedAt ?? Date.now(),
      };
      return { ok: true, envelope, keyVersion: kv };
    },
    decryptMeta: async ({ projectId, envelope }) => {
      const aad = buildGitHubMetaAad({ projectId, keyVersion: envelope.keyVersion });
      const meta = JSON.parse(gcmOpen(state.key, aad, envelope.iv, envelope.ciphertext)) as MetaPayload;
      return { ok: true, meta, keyVersion: envelope.keyVersion };
    },
    createInvite: async () => ({ ok: false, error: { code: 'unknown' } }),
    acceptInvite: async () => ({ ok: false, error: { code: 'unknown' } }),
    rotateProjectKey: async () => ({ ok: false, error: { code: 'unknown' } }),
    getPins: async () => ({ ok: true, pin: null }),
    verifyPin: async () => ({ ok: true, status: 'verified', pinnedKeyVersion: state.keyVersion }),
  };

  return { bridge, state, seedMeta, seedItem };
}

const makeHost = (id: string, group: string, label = id, port = 22): Host => ({
  id,
  label,
  hostname: `${id}.internal`,
  port,
  username: 'root',
  group,
  tags: [],
  os: 'linux',
});

const emptyVault = (hosts: Host[], customGroups: string[]): TeamSyncLocalData => ({
  hosts,
  keys: [],
  identities: [],
  proxyProfiles: [],
  snippets: [],
  customGroups,
  snippetPackages: [],
  groupConfigs: [],
});

const flush = (ms = 20) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

const click = (element: Element) =>
  act(async () => {
    (element as HTMLElement).click();
  });

const mountedViews = new Set<{ unmount: () => Promise<void> }>();

async function mount(element: React.ReactElement) {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      React.createElement(I18nProvider, {
        locale: 'en',
        children: React.createElement(TooltipProvider, { children: element }),
      }),
    );
  });
  const view = {
    container,
    unmount: async () => {
      if (!mountedViews.delete(view)) return;
      await act(async () => root.unmount());
      container.remove();
    },
  };
  mountedViews.add(view);
  return view;
}

test.afterEach(async () => {
  for (const view of [...mountedViews]) await view.unmount();
  resetGitHubRepoManager();
  window.localStorage.clear();
  delete (window as unknown as { netcatty?: unknown }).netcatty;
});

// ---------------------------------------------------------------------------
// 1. resolveSyncVault + CloudSyncManager guard for github_repo
// ---------------------------------------------------------------------------

test('resolveSyncVault resolves github_repo channels cleanly and CloudSyncManager rejects them with githubRepoProject', () => {
  const GH_TEAM = 'pgithubteam22222';
  const GH_PERS = 'pgithubpers33333';
  const teamRecord: GitHubProjectRecord = {
    id: GH_TEAM,
    uid: GH_TEAM,
    type: 'github_repo',
    kind: 'github_repo',
    name: 'Ops Team',
    createdAt: 1,
    owner: 'acme',
    repo: 'clowder-ops',
    branch: 'main',
    githubLogin: 'alice',
    role: 'admin',
    keyVersion: 1,
    projectId: GH_TEAM,
    isPersonal: false,
  };
  const personalRecord: GitHubProjectRecord = {
    id: GH_PERS,
    uid: GH_PERS,
    type: 'github_repo',
    kind: 'github_repo',
    name: 'Personal Vault',
    createdAt: 2,
    owner: 'alice',
    repo: GITHUB_REPO_PERSONAL_DEFAULT_NAME,
    branch: 'main',
    githubLogin: 'alice',
    role: 'admin',
    keyVersion: 1,
    projectId: GH_PERS,
    isPersonal: true,
  };
  const registry = { v: 1 as const, projects: [teamRecord, personalRecord] };

  const teamChannel = resolveSyncVault(GH_TEAM, registry);
  assert.equal(teamChannel.kind, 'project');
  assert.equal(teamChannel.id, GH_TEAM);
  assert.equal(teamChannel.uid, GH_TEAM);
  assert.equal(teamChannel.isFreedom, false);
  assert.deepEqual([...teamChannel.builtinProviders], []);
  assert.deepEqual({ ...teamChannel.githubRepo }, {
    owner: 'acme',
    repo: 'clowder-ops',
    branch: 'main',
    projectId: GH_TEAM,
    isPersonal: false,
  });
  assert.equal(teamChannel.teamSyncConfigStorageKey, `${clowderProjectLocalStoragePrefix(GH_TEAM)}team_sync_config_v1`);

  const personalChannel = resolveSyncVault(GH_PERS, registry);
  assert.equal(personalChannel.githubRepo?.isPersonal, true);
  assert.equal(isSameSyncVaultChannel(teamChannel, personalChannel), false);
  assert.equal(
    isSameSyncVaultChannel(
      teamChannel,
      resolveSyncVault(GH_TEAM, { v: 1, projects: [{ ...teamRecord, branch: 'dev' }] }),
    ),
    false,
  );
  // Freedom and personal channels carry no githubRepo link (G1 untouched).
  assert.equal('githubRepo' in resolveSyncVault('team', null), false);
  assert.equal('githubRepo' in resolveSyncVault('personal', registry), false);

  window.localStorage.setItem('clowder_projects_v1', JSON.stringify(registry));
  assert.throws(
    () => getCloudSyncManager(GH_TEAM),
    (err: unknown) => err instanceof SyncVaultResolveError && err.reason === 'githubRepoProject',
  );
});

// ---------------------------------------------------------------------------
// 2. Cat button (TEAM_SYNC_NOW_EVENT) via useProjectsAutoSync -> team GitHub repo
// ---------------------------------------------------------------------------

test('useProjectsAutoSync wires TEAM_SYNC_NOW_EVENT (cat button) to live GitHubRepoManager team sync', async () => {
  const GH_ID = 'pgithubcatlive22';
  const mock = createInMemoryGitHubBridge({ owner: 'acme', repo: 'clowder-infra', projectId: GH_ID });
  mock.seedMeta({
    v: GITHUB_CRYPTO_VERSION,
    projectId: GH_ID,
    spaceId: GH_ID,
    projectName: 'Infra Team',
    groupPath: 'Infra',
    keyVersion: 1,
    owners: [{ githubLogin: 'alice', signPub: 'pub' }],
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'alice',
    mode: 'team',
  });
  mock.seedItem({
    kind: 'hosts',
    entityId: 'h-remote',
    category: 'hosts',
    data: makeHost('h-remote', 'Infra', 'remote-db', 5432),
    revision: 1,
  });

  setGitHubRepoManagerForTests(new GitHubRepoManager({ bridge: mock.bridge }));

  const record: GitHubProjectRecord = {
    id: GH_ID,
    uid: GH_ID,
    type: 'github_repo',
    kind: 'github_repo',
    name: 'Infra Team',
    createdAt: 1,
    owner: 'acme',
    repo: 'clowder-infra',
    branch: 'main',
    githubLogin: 'alice',
    role: 'admin',
    keyVersion: 1,
    projectId: GH_ID,
    isPersonal: false,
  };
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [record] }));
  window.localStorage.setItem(
    `${clowderProjectLocalStoragePrefix(GH_ID)}team_sync_config_v1`,
    JSON.stringify({ groupPath: 'Infra', joinDisabled: false }),
  );

  const states: TeamSyncButtonState[] = [];
  const onState = (event: Event) => {
    states.push((event as CustomEvent<TeamSyncButtonState>).detail);
  };
  window.addEventListener(TEAM_SYNC_STATE_EVENT, onState);

  let latestVault: TeamSyncLocalData = emptyVault(
    [makeHost('h-local', 'Infra', 'local-web'), makeHost('h-personal', 'Home', 'my-nas')],
    ['Infra', 'Home'],
  );

  const Harness: React.FC = () => {
    const [vault, setVault] = useState<TeamSyncLocalData>(latestVault);
    useProjectsAutoSync({
      enabled: true,
      localData: vault,
      onApplyTeamResult: (result: TeamSyncApplyResult) => {
        latestVault = { ...vault, ...result };
        setVault(latestVault);
      },
    });
    return React.createElement('div', { 'data-host-count': vault.hosts.length });
  };

  try {
    await mount(React.createElement(Harness));
    await flush(30);

    await act(async () => {
      requestTeamSyncNow(window);
    });
    await flush(80);

    assert.deepEqual(
      states.map((s) => s.phase),
      ['syncing', 'ok'],
      `expected syncing -> ok, got ${JSON.stringify(states)}`,
    );

    const hostIds = latestVault.hosts.map((h) => h.id).sort();
    assert.deepEqual(hostIds, ['h-local', 'h-personal', 'h-remote'], 'pulled remote team host while keeping personal host');
    assert.ok(mock.state.files.has(githubItemPath(encodeGitHubItemId('hosts', 'h-local'))), 'local team host pushed to GitHub');
    assert.equal(mock.state.files.has(githubItemPath(encodeGitHubItemId('hosts', 'h-personal'))), false, 'personal host never leaked to team repo');
    assert.ok(readGitHubLastSyncAt(GH_ID) !== null, 'recorded lastSyncAt under project id');
  } finally {
    window.removeEventListener(TEAM_SYNC_STATE_EVENT, onState);
  }
});

// ---------------------------------------------------------------------------
// 3. Cat button (TEAM_SYNC_NOW_EVENT) via useProjectsAutoSync -> personal GitHub vault
// ---------------------------------------------------------------------------

test('useProjectsAutoSync runs syncPersonalGitHubVault on cat button click and reports error / clears github_problem_v1', async () => {
  const GH_PERS = 'pgithubperslive2';
  const mock = createInMemoryGitHubBridge({
    owner: 'alice',
    repo: GITHUB_REPO_PERSONAL_DEFAULT_NAME,
    projectId: GH_PERS,
  });
  mock.seedMeta({
    v: GITHUB_CRYPTO_VERSION,
    projectId: GH_PERS,
    spaceId: GH_PERS,
    projectName: 'Personal Vault',
    keyVersion: 1,
    owners: [{ githubLogin: 'alice', signPub: 'pub' }],
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'alice',
    mode: 'personal',
  });
  mock.seedItem({
    kind: 'hosts',
    entityId: 'p-remote',
    category: 'hosts',
    data: makeHost('p-remote', 'Work', 'laptop-ssh'),
    revision: 1,
  });

  setGitHubRepoManagerForTests(new GitHubRepoManager({ bridge: mock.bridge }));

  const record: GitHubProjectRecord = {
    id: GH_PERS,
    uid: GH_PERS,
    type: 'github_repo',
    kind: 'github_repo',
    name: 'Personal Vault',
    createdAt: 1,
    owner: 'alice',
    repo: GITHUB_REPO_PERSONAL_DEFAULT_NAME,
    branch: 'main',
    githubLogin: 'alice',
    role: 'admin',
    keyVersion: 1,
    projectId: GH_PERS,
    isPersonal: true,
  };
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [record] }));

  const states: TeamSyncButtonState[] = [];
  const onState = (event: Event) => {
    states.push((event as CustomEvent<TeamSyncButtonState>).detail);
  };
  window.addEventListener(TEAM_SYNC_STATE_EVENT, onState);

  let latestVault: TeamSyncLocalData = emptyVault([makeHost('p-local', 'Home', 'home-box')], ['Home']);
  const Harness: React.FC = () => {
    const [vault, setVault] = useState<TeamSyncLocalData>(latestVault);
    useProjectsAutoSync({
      enabled: true,
      localData: vault,
      onApplyTeamResult: (result: TeamSyncApplyResult) => {
        latestVault = { ...vault, ...result };
        setVault(latestVault);
      },
    });
    return React.createElement('div', { 'data-personal-hosts': vault.hosts.length });
  };

  try {
    await mount(React.createElement(Harness));
    await flush(30);

    // 1. Inject auth_expired -> cat button flashes error and github_problem_v1 is recorded.
    mock.state.failNextErrorCode = 'auth_expired';
    await act(async () => {
      requestTeamSyncNow(window, GH_PERS);
    });
    await flush(60);

    assert.equal(states[0]?.phase, 'syncing');
    assert.equal(states[1]?.phase, 'error');
    assert.equal((states[1] as { reason?: string }).reason, 'auth_expired');
    assert.equal(readToolbarSyncSummary().find((item) => item.id === GH_PERS)?.hasProblem, true);

    // 2. Recover auth -> cat button runs syncPersonalGitHubVault, pulls p-remote, pushes p-local, clears problem.
    mock.state.failNextErrorCode = null;
    states.length = 0;
    await act(async () => {
      requestTeamSyncNow(window, GH_PERS);
    });
    await flush(80);

    assert.deepEqual(states.map((s) => s.phase), ['syncing', 'ok']);
    assert.deepEqual(latestVault.hosts.map((h) => h.id).sort(), ['p-local', 'p-remote']);
    assert.ok(mock.state.files.has(githubItemPath(encodeGitHubItemId('hosts', 'p-local'))));
    assert.equal(window.localStorage.getItem(clowderProjectLocalStorageKey(GH_PERS, 'github_problem_v1')), null);
    assert.equal(readToolbarSyncSummary().find((item) => item.id === GH_PERS)?.hasProblem, false);
  } finally {
    window.removeEventListener(TEAM_SYNC_STATE_EVENT, onState);
  }
});

// ---------------------------------------------------------------------------
// 4. ProjectsTab (DefaultGitHubProjectView): live Sync Now + History Restore
// ---------------------------------------------------------------------------

test('ProjectsTab DefaultGitHubProjectView executes live Sync Now and History Restore via GitHubRepoManager', async () => {
  const GH_ID = 'pgithubuiwire333';
  const mock = createInMemoryGitHubBridge({ owner: 'acme', repo: 'clowder-ui-test', projectId: GH_ID });
  mock.seedMeta({
    v: GITHUB_CRYPTO_VERSION,
    projectId: GH_ID,
    spaceId: GH_ID,
    projectName: 'UI Wired Repo',
    groupPath: 'Infra',
    keyVersion: 1,
    owners: [{ githubLogin: 'alice', signPub: 'pub' }],
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'alice',
    mode: 'team',
  });
  const firstSeed = mock.seedItem({
    kind: 'hosts',
    entityId: 'h-srv',
    category: 'hosts',
    data: makeHost('h-srv', 'Infra', 'app-v1', 2201),
    revision: 1,
    message: 'clowder: initial app-v1 host',
  });
  // Push a newer revision v2 so history has both v1 (restorable) and v2 (current)
  mock.seedItem({
    kind: 'hosts',
    entityId: 'h-srv',
    category: 'hosts',
    data: makeHost('h-srv', 'Infra', 'app-v2', 2202),
    revision: 2,
    message: 'clowder: update host to app-v2',
  });

  const record: GitHubProjectRecord = {
    id: GH_ID,
    uid: GH_ID,
    type: 'github_repo',
    kind: 'github_repo',
    name: 'UI Wired Repo',
    createdAt: 1,
    owner: 'acme',
    repo: 'clowder-ui-test',
    branch: 'main',
    githubLogin: 'alice',
    role: 'admin',
    keyVersion: 1,
    projectId: GH_ID,
    isPersonal: false,
  };
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [record] }));
  window.localStorage.setItem(
    `${clowderProjectLocalStoragePrefix(GH_ID)}team_sync_config_v1`,
    JSON.stringify({ groupPath: 'Infra', joinDisabled: false }),
  );
  // Seed a stale problem to confirm live sync clears it too.
  noteGitHubProjectProblem(GH_ID, { reason: 'network', message: 'Old offline notice', at: 100 });

  const importedSnapshots: TeamSyncApplyResult[] = [];
  let latestVault: TeamSyncLocalData = emptyVault(
    [makeHost('h-personal', 'Home', 'keep-me')],
    ['Infra', 'Home'],
  );

  const TabsHarness: React.FC = () => {
    const [vault, setVault] = useState<TeamSyncLocalData>(latestVault);
    return React.createElement(ProjectsTab, {
      vault: { ...vault, knownHosts: [] } as never,
      importDataFromString: (raw: string) => {
        const parsed = JSON.parse(raw) as TeamSyncApplyResult;
        importedSnapshots.push(parsed);
        latestVault = { ...vault, ...parsed };
        setVault(latestVault);
      },
      onBuildLocalPayload: () => ({}) as never,
      vaultReady: true,
      githubBridge: mock.bridge,
    });
  };

  const view = await mount(React.createElement(TabsHarness));
  await flush(30);

  // Open via the card's "Sync" button (syncOnOpen: true) -> mounts DefaultGitHubProjectView and runs live sync automatically!
  const card = view.container.querySelector(`[data-project-id="${GH_ID}"]`)!;
  const cardSyncBtn = [...card.querySelectorAll('button')].find((b) => b.textContent?.trim() === en['projects.list.sync'])!;
  await click(cardSyncBtn);
  await flush(80);

  const page = view.container.querySelector(`[data-github-project-page="${GH_ID}"]`)!;
  assert.ok(page, 'DefaultGitHubProjectView mounted');
  assert.ok(importedSnapshots.length >= 1, 'syncOnOpen ran live GitHubRepoManager.syncGitHubProject automatically');
  assert.equal(importedSnapshots.at(-1)?.hosts.find((h) => h.id === 'h-srv')?.label, 'app-v2');
  assert.ok(importedSnapshots.at(-1)?.hosts.some((h) => h.id === 'h-personal'), 'personal host preserved on syncOnOpen');
  assert.equal(page.querySelector('[data-github-sync-status]')?.getAttribute('data-github-sync-status'), 'connected');

  // 1. Seed a newer remote host h-extra and click "Sync Now" -> live sync pulls h-extra & clears problem.
  mock.seedItem({
    kind: 'hosts',
    entityId: 'h-extra',
    category: 'hosts',
    data: makeHost('h-extra', 'Infra', 'extra-node', 2222),
    revision: 1,
    message: 'clowder: add extra-node',
  });
  const syncBtn = page.querySelector('[data-github-sync-now]') as HTMLButtonElement;
  assert.ok(syncBtn, 'Sync Now button rendered');
  await click(syncBtn);
  await flush(80);

  const afterSync = importedSnapshots.at(-1)!;
  assert.equal(afterSync.hosts.find((h) => h.id === 'h-srv')?.label, 'app-v2');
  assert.equal(afterSync.hosts.find((h) => h.id === 'h-extra')?.label, 'extra-node');
  assert.ok(afterSync.hosts.some((h) => h.id === 'h-personal'), 'personal host preserved on team sync apply');
  assert.equal(window.localStorage.getItem(clowderProjectLocalStorageKey(GH_ID, 'github_problem_v1')), null);
  assert.ok(readGitHubLastSyncAt(GH_ID) !== null, 'lastSyncAt persisted after Sync Now');

  // 2. Preview historical commit (app-v1) and click "Restore" -> executes GitHubRepoManager.restoreRevision.
  const commitsBeforeRestore = mock.state.commits.length;
  const previewBtn = page.querySelector(`[data-github-commit-preview="${firstSeed.commitSha}"]`) as HTMLButtonElement;
  assert.ok(previewBtn, 'historical commit preview button rendered');
  await click(previewBtn);
  await flush(50);

  const confirmRestoreBtn = window.document.querySelector('[data-github-confirm-restore]') as HTMLButtonElement;
  assert.ok(confirmRestoreBtn, 'restore confirmation button rendered inside preview dialog');
  await click(confirmRestoreBtn);
  await flush(80);

  assert.ok(mock.state.commits.length > commitsBeforeRestore, 'restoreRevision pushed a forward-only commit');
  const afterRestore = importedSnapshots.at(-1)!;
  assert.equal(afterRestore.hosts.find((h) => h.id === 'h-srv')?.label, 'app-v1', 'restored historical host v1 applied to local vault');
  assert.equal(afterRestore.hosts.find((h) => h.id === 'h-srv')?.port, 2201);
  assert.ok(afterRestore.hosts.some((h) => h.id === 'h-personal'), 'personal host preserved on restore apply');
});

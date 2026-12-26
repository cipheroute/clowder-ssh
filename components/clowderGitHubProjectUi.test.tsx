/**
 * Component tests for Clowder v2 GitHub Private Repo project UI:
 * - GitHubProjectSettings (Lead / Editor / View Only, header, repo link, key version,
 *   Sync Now, View Only banner, categoriesSection slot, Leave/Disconnect flow)
 * - GitHubProjectMembers (collaborators + pending invitations, Lead Add Member +
 *   one-time clowder:gh:1:... invite code copy, 1-click role change dropdown,
 *   Remove Member confirmation -> removeCollaborator + rotateProjectKey ->
 *   "Secrets to rotate on your servers" checklist + retry rotation, non-Lead view)
 * - GitHubProjectHistory (listCommits rendering, pagination, Lead/Editor preview &
 *   restore via getCommitSnapshot + onRestoreSnapshot, View Only disabled restore)
 * - Clowder k4 layout wrapping classes (min-w-0, [overflow-wrap:anywhere],
 *   h-auto whitespace-normal buttons, flex-wrap footers)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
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

// Polyfills required by Radix UI Select in JSDOM
if (!window.Element.prototype.hasPointerCapture) {
  window.Element.prototype.hasPointerCapture = () => false;
}
if (!window.Element.prototype.setPointerCapture) {
  window.Element.prototype.setPointerCapture = () => {};
}
if (!window.Element.prototype.releasePointerCapture) {
  window.Element.prototype.releasePointerCapture = () => {};
}
if (!window.HTMLElement.prototype.scrollIntoView) {
  window.HTMLElement.prototype.scrollIntoView = () => {};
}

const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('../application/i18n/I18nProvider.tsx');
const { ToastProvider } = await import('./ui/toast.tsx');
const { TooltipProvider } = await import('./ui/tooltip.tsx');
const { GitHubProjectSettings } = await import('./projects/GitHubProjectSettings.tsx');
const { GitHubProjectMembers } = await import('./projects/GitHubProjectMembers.tsx');
const { GitHubProjectHistory } = await import('./projects/GitHubProjectHistory.tsx');
const { encodeBase64Url, encodeGitHubInviteCode, GITHUB_REPO_MEMBERS_PATH } = await import('../domain/githubRepoContract.ts');

import type { GitHubProjectRecord, GitHubRole } from '../domain/githubRepoContract';
import type {
  GitHubRepoCollaborator,
  GitHubRepoCommitSummary,
  GitHubRepoPendingInvitation,
  NetcattyGitHubRepoBridge,
} from '../types/global/netcatty-bridge-github-repo';
import type { GitHubCommitSnapshotData } from './projects/GitHubProjectHistory';

const PROJECT_LOCAL_ID = 'pghprojectabcdef' as const;
const REMOTE_PROJECT_ID = 'proj-gh-alpha-01';

const B64_KEY_A = encodeBase64Url(new Uint8Array(32).fill(1));
const B64_KEY_B = encodeBase64Url(new Uint8Array(32).fill(2));
const B64_KEY_C = encodeBase64Url(new Uint8Array(32).fill(3));
const B64_KEY_D = encodeBase64Url(new Uint8Array(32).fill(4));
const SAMPLE_INVITE_CODE = encodeGitHubInviteCode({
  owner: 'acme-ops',
  repo: 'infra-vault',
  projectId: REMOTE_PROJECT_ID,
  keyVersion: 3,
  inviteSecret: encodeBase64Url(new Uint8Array(24).fill(9)),
  invitedLogin: 'charlie',
  role: 'write',
});

function makeProject(overrides: Partial<GitHubProjectRecord> = {}): GitHubProjectRecord {
  return {
    id: PROJECT_LOCAL_ID,
    uid: PROJECT_LOCAL_ID,
    type: 'github_repo',
    kind: 'github_repo',
    name: 'Acme Production',
    createdAt: 1_700_000_000_000,
    owner: 'acme-ops',
    repo: 'infra-vault',
    branch: 'main',
    githubLogin: 'alice',
    role: 'admin',
    keyVersion: 3,
    projectId: REMOTE_PROJECT_ID,
    ...overrides,
  };
}

const DEFAULT_COLLABORATORS: GitHubRepoCollaborator[] = [
  { id: 1, login: 'alice', role: 'admin', clowderRole: 'owner' },
  { id: 2, login: 'bob', role: 'write', clowderRole: 'editor' },
  { id: 3, login: 'diana', role: 'read', clowderRole: 'viewer' },
];

const DEFAULT_PENDING: GitHubRepoPendingInvitation[] = [
  {
    id: 99,
    inviteeLogin: 'eve-pending',
    role: 'read',
    clowderRole: 'viewer',
    createdAt: '2026-12-20T10:15:00Z',
  },
];

const DEFAULT_MEMBERS_JSON = JSON.stringify({
  v: 1,
  projectId: REMOTE_PROJECT_ID,
  keyVersion: 3,
  updatedAt: 1_700_000_000_000,
  updatedBy: 'alice',
  members: [
    {
      githubLogin: 'alice',
      role: 'admin',
      boxPub: B64_KEY_A,
      signPub: B64_KEY_B,
      fingerprint: 'aaaa bbbb cccc dddd',
      addedAt: 1_700_000_000_000,
      keyVersion: 3,
    },
    {
      githubLogin: 'bob',
      role: 'write',
      boxPub: B64_KEY_C,
      signPub: B64_KEY_D,
      fingerprint: '1111 2222 3333 4444',
      addedAt: 1_700_000_000_000,
      keyVersion: 3,
    },
    {
      githubLogin: 'diana',
      role: 'read',
      boxPub: B64_KEY_B,
      signPub: B64_KEY_C,
      fingerprint: '5555 6666 7777 8888',
      addedAt: 1_700_000_000_000,
      keyVersion: 3,
    },
  ],
});

const DEFAULT_COMMITS: GitHubRepoCommitSummary[] = [
  {
    sha: '1234567890abcdef1234567890abcdef12345678',
    message: 'sync: update production bastion host',
    authorLogin: 'alice',
    authorName: 'Alice Lead',
    committedAt: '2026-12-24T12:30:00Z',
    parents: ['abcdef0123456789abcdef0123456789abcdef01'],
  },
  {
    sha: 'abcdef0123456789abcdef0123456789abcdef01',
    message: 'sync: add db-primary credentials',
    authorLogin: 'bob',
    authorName: 'Bob Editor',
    committedAt: '2026-12-23T09:00:00Z',
    parents: [],
  },
];

const SAMPLE_VAULT = {
  hosts: [
    {
      id: 'h-prod',
      label: 'prod-web-01',
      hostname: '10.0.1.10',
      port: 22,
      username: 'deploy',
      password: 'secret-host-password',
      group: 'Infra',
      tags: [],
      os: 'linux',
      identityFileId: 'k-prod',
      identityId: 'id-prod',
    },
    {
      id: 'h-personal',
      label: 'personal-lab-box',
      hostname: '192.168.1.50',
      port: 22,
      username: 'me',
      password: 'personal-only-password',
      group: 'Personal',
      tags: [],
      os: 'linux',
    },
  ],
  keys: [
    {
      id: 'k-prod',
      label: 'prod-ed25519',
      privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----',
      publicKey: 'ssh-ed25519 AAAA',
    },
    {
      id: 'k-personal',
      label: 'personal-key',
      privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----',
      publicKey: 'ssh-ed25519 BBBB',
    },
  ],
  identities: [
    {
      id: 'id-prod',
      label: 'prod-root-identity',
      username: 'root',
      authMethod: 'password',
      password: 'identity-secret-password',
    },
  ],
  proxyProfiles: [],
  snippets: [],
  customGroups: ['Infra', 'Personal'],
  snippetPackages: [],
  groupConfigs: [],
  knownHosts: [],
};

function createMockBridge(overrides: Partial<NetcattyGitHubRepoBridge> = {}): NetcattyGitHubRepoBridge {
  const notImplemented = async () => ({ ok: false as const, error: { code: 'unknown', message: 'not mocked' } });
  const encodeJson = (obj: unknown) => encodeBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
  const decodeJson = (b64: string) => JSON.parse(new TextDecoder().decode(Buffer.from(b64, 'base64url')));
  const ivStub = encodeBase64Url(new Uint8Array(12).fill(7));
  const sigStub = encodeBase64Url(new Uint8Array(64).fill(9));

  const initialMeta = {
    v: 1,
    projectId: REMOTE_PROJECT_ID,
    spaceId: PROJECT_LOCAL_ID,
    projectName: 'Acme Production',
    keyVersion: 3,
    owners: [{ githubLogin: 'alice', signPub: B64_KEY_B }],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    updatedBy: 'alice',
  };
  const initialMetaEnv = {
    v: 1,
    projectId: REMOTE_PROJECT_ID,
    keyVersion: 3,
    alg: 'AES-256-GCM',
    iv: ivStub,
    ciphertext: encodeJson(initialMeta),
    updatedBy: 'alice',
    updatedAt: 1_700_000_000_000,
  };
  const initialHostPlain = {
    v: 1,
    kind: 'hosts',
    entityId: 'h-prod',
    category: 'hosts',
    data: SAMPLE_VAULT.hosts[0],
    updatedBy: 'alice',
    updatedAt: 1_700_000_000_000,
  };
  const initialHostEnv = {
    v: 1,
    projectId: REMOTE_PROJECT_ID,
    itemId: 'hosts__h-prod',
    kind: 'hosts',
    revision: 1,
    keyVersion: 3,
    alg: 'AES-256-GCM',
    iv: ivStub,
    ciphertext: encodeJson(initialHostPlain),
    updatedBy: 'alice',
    updatedAt: 1_700_000_000_000,
  };

  let liveCollaborators = DEFAULT_COLLABORATORS.map((c) => ({ ...c }));
  let shaCounter = 1;
  const files = new Map<string, { sha: string; content: string }>([
    [GITHUB_REPO_MEMBERS_PATH, { sha: 'memsha1234567', content: DEFAULT_MEMBERS_JSON }],
    ['.clowder/meta.enc', { sha: 'metasha1234567', content: JSON.stringify(initialMetaEnv) }],
    ['.clowder/items/hosts__h-prod.enc', { sha: 'itemsha1234567', content: JSON.stringify(initialHostEnv) }],
    ['.clowder/key_wraps/alice.enc', { sha: 'wrapsha-alice', content: '{}' }],
    ['.clowder/key_wraps/bob.enc', { sha: 'wrapsha-bob', content: '{}' }],
    ['.clowder/key_wraps/diana.enc', { sha: 'wrapsha-diana', content: '{}' }],
  ]);

  return {
    startDeviceAuth: notImplemented,
    pollDeviceAuth: notImplemented,
    cancelDeviceAuth: async () => ({ ok: true, cancelled: true }),
    getAuthStatus: async () => ({ ok: true, authenticated: true, account: { id: 1, login: 'alice' } }),
    signOut: async () => ({ ok: true, signedOut: true }),
    createPrivateRepo: notImplemented,
    listRepos: async () => ({ ok: true, repos: [] }),
    getRepoInfo: async ({ owner, repo }) => ({
      ok: true,
      repo: {
        id: 101,
        owner,
        repo,
        fullName: `${owner}/${repo}`,
        private: true,
        defaultBranch: 'main',
        htmlUrl: `https://github.com/${owner}/${repo}`,
        role: 'admin',
      },
    }),
    ensurePersonalRepo: notImplemented,
    getTree: async ({ branch }) => ({
      ok: true,
      commitSha: `commit-${shaCounter}`,
      treeSha: `tree-${shaCounter}`,
      branch: branch ?? 'main',
      truncated: false,
      entries: [...files.entries()].map(([path, entry]) => ({
        path,
        sha: entry.sha,
        type: 'blob' as const,
        mode: '100644',
        size: entry.content.length,
      })),
    }),
    getFile: async ({ path }) => {
      const hit = files.get(path);
      if (!hit) return { ok: true, exists: false, path };
      return {
        ok: true,
        exists: true,
        path,
        sha: hit.sha,
        content: hit.content,
        encoding: 'utf8',
        size: hit.content.length,
      };
    },
    putFile: async ({ path, content }) => {
      const nextSha = `sha-${shaCounter++}`;
      files.set(path, { sha: nextSha, content });
      return { ok: true, path, sha: nextSha, commitSha: `commit-${shaCounter}` };
    },
    deleteFile: async ({ path }) => {
      files.delete(path);
      return { ok: true, path, commitSha: `commit-${shaCounter++}` };
    },
    listCommits: async () => ({ ok: true, commits: DEFAULT_COMMITS, hasMore: false }),
    getCommitSnapshot: async ({ sha }) => ({
      ok: true,
      sha,
      committedAt: '2026-12-24T12:30:00Z',
      files: [
        { path: '.clowder/meta.enc', sha: '1111111111111111', content: '{}' },
        { path: '.clowder/members.json', sha: '2222222222222222', content: '{}' },
        { path: '.clowder/items/host-prod-web-01.enc', sha: '3333333333333333', content: '{}' },
        { path: '.clowder/tombstones/host-old.enc', sha: '4444444444444444', content: '{}' },
      ],
    }),
    listCollaborators: async () => ({
      ok: true,
      collaborators: liveCollaborators,
      pendingInvitations: DEFAULT_PENDING,
    }),
    setCollaboratorRole: async ({ username, role }) => {
      liveCollaborators = liveCollaborators.map((c) => (c.login === username ? { ...c, role } : c));
      return { ok: true, invited: true, role };
    },
    removeCollaborator: async ({ username }) => {
      liveCollaborators = liveCollaborators.filter((c) => c.login !== username);
      return { ok: true, removed: true };
    },
    encryptItem: async ({ projectId, itemId, revision, keyVersion, plaintext, updatedBy, updatedAt, isTombstone }) => {
      const kv = keyVersion ?? 4;
      const ts = updatedAt ?? Date.now();
      return {
        ok: true,
        keyVersion: kv,
        envelope: isTombstone
          ? {
              v: 1,
              projectId,
              itemId,
              kind: plaintext.kind,
              revision,
              keyVersion: kv,
              alg: 'AES-256-GCM',
              iv: ivStub,
              ciphertext: encodeJson(plaintext),
              deletedBy: updatedBy,
              deletedAt: ts,
            }
          : {
              v: 1,
              projectId,
              itemId,
              kind: plaintext.kind,
              revision,
              keyVersion: kv,
              alg: 'AES-256-GCM',
              iv: ivStub,
              ciphertext: encodeJson(plaintext),
              updatedBy,
              updatedAt: ts,
            },
      };
    },
    decryptItem: async ({ envelope }) => ({
      ok: true,
      keyVersion: envelope.keyVersion,
      plaintext: decodeJson(envelope.ciphertext),
    }),
    encryptMeta: async ({ projectId, keyVersion, meta, updatedBy, updatedAt }) => ({
      ok: true,
      keyVersion: keyVersion ?? meta.keyVersion,
      envelope: {
        v: 1,
        projectId,
        keyVersion: keyVersion ?? meta.keyVersion,
        alg: 'AES-256-GCM',
        iv: ivStub,
        ciphertext: encodeJson(meta),
        updatedBy: updatedBy ?? meta.updatedBy,
        updatedAt: updatedAt ?? meta.updatedAt,
      },
    }),
    decryptMeta: async ({ envelope }) => ({
      ok: true,
      keyVersion: envelope.keyVersion,
      meta: decodeJson(envelope.ciphertext),
    }),
    getDevicePublicKeys: async () => ({
      ok: true,
      boxPub: B64_KEY_A,
      signPub: B64_KEY_B,
      fingerprint: 'aaaa bbbb cccc dddd',
    }),
    createInvite: async ({ owner, repo, projectId, role, invitedLogin }) => ({
      ok: true,
      inviteCode: SAMPLE_INVITE_CODE,
      payload: {
        owner,
        repo,
        projectId,
        keyVersion: 3,
        inviteSecret: encodeBase64Url(new Uint8Array(24).fill(9)),
        invitedLogin,
        role,
      },
      keyVersion: 3,
    }),
    acceptInvite: notImplemented,
    rotateProjectKey: async ({ projectId, recipients, removedLogin }) => {
      const removed = removedLogin?.toLowerCase();
      const wraps: Record<string, {
        v: 1;
        projectId: string;
        keyVersion: number;
        recipientLogin: string;
        ephemeralPub: string;
        alg: 'X25519-HKDF-SHA256-AES-256-GCM';
        iv: string;
        ciphertext: string;
        signerLogin: string;
        signature: string;
        createdAt: number;
      }> = {};
      const owners: Array<{ githubLogin: string; signPub: string }> = [];
      for (const r of recipients) {
        if (removed && r.githubLogin.toLowerCase() === removed) continue;
        wraps[r.githubLogin.toLowerCase()] = {
          v: 1,
          projectId,
          keyVersion: 4,
          recipientLogin: r.githubLogin.toLowerCase(),
          ephemeralPub: B64_KEY_A,
          alg: 'X25519-HKDF-SHA256-AES-256-GCM',
          iv: ivStub,
          ciphertext: encodeJson({ wrappedFor: r.githubLogin, kv: 4 }),
          signerLogin: 'alice',
          signature: sigStub,
          createdAt: Date.now(),
        };
        if (r.role === 'admin' && r.signPub) {
          owners.push({ githubLogin: r.githubLogin.toLowerCase(), signPub: r.signPub });
        }
      }
      return {
        ok: true,
        keyVersion: 4,
        previousKeyVersion: 3,
        keyPin: 'f'.repeat(64),
        keyWraps: wraps,
        owners: owners.length > 0 ? owners : [{ githubLogin: 'alice', signPub: B64_KEY_B }],
      };
    },
    getPins: async () => ({ ok: true, pin: null }),
    verifyPin: async () => ({ ok: true, status: 'verified' }),
    ...overrides,
  };
}

const flush = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 10));
});

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => {
  for (const unmount of [...mounted]) await unmount();
  window.localStorage.clear();
  delete (window as unknown as { netcatty?: unknown }).netcatty;
});

async function mount(node: React.ReactElement) {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider locale="en">
        <ToastProvider>
          <TooltipProvider>{node}</TooltipProvider>
        </ToastProvider>
      </I18nProvider>,
    );
  });
  await flush();
  const unmount = async () => {
    mounted.delete(unmount);
    await act(async () => root.unmount());
    container.remove();
  };
  mounted.add(unmount);
  return container;
}

const click = async (element: Element | null) => {
  assert.ok(element, 'Expected clickable element to exist');
  await act(async () => {
    (element as HTMLElement).click();
  });
  await flush();
};

const setInputValue = async (input: HTMLInputElement, value: string) => {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
  await act(async () => {
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  await flush();
};

const selectRadixOption = async (trigger: Element | null, optionLabel: string) => {
  assert.ok(trigger, 'Expected Radix Select trigger to exist');
  await act(async () => {
    trigger.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  });
  await flush();
  const options = [...window.document.querySelectorAll('[role="option"]')];
  const target = options.find((el) => el.textContent?.trim() === optionLabel);
  assert.ok(target, `Expected Select option "${optionLabel}" in [${options.map((o) => o.textContent?.trim()).join(', ')}]`);
  await act(async () => {
    target.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }));
    target.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true }));
    (target as HTMLElement).click();
  });
  await flush();
};

// ---------------------------------------------------------------------------
// 1. GitHubProjectSettings: Lead vs Editor vs View Only + slot + Sync Now + Leave
// ---------------------------------------------------------------------------

test('GitHubProjectSettings renders Lead header, repo link, key version, categories slot, and Sync Now', async () => {
  const openedUrls: string[] = [];
  let syncCalls = 0;
  const bridge = createMockBridge();

  const container = await mount(
    <GitHubProjectSettings
      project={makeProject({ role: 'admin', keyVersion: 3 })}
      lastSyncAt={Date.now() - 10_000}
      onSyncNow={async () => {
        syncCalls += 1;
      }}
      onOpenExternal={(url) => {
        openedUrls.push(url);
      }}
      categoriesSection={<div data-test-categories-panel>Categories Panel Mounted</div>}
      bridge={bridge}
    />,
  );

  assert.equal(container.querySelector('[data-github-project-name]')?.textContent, 'Acme Production');
  assert.equal(container.querySelector('[data-github-role-badge="admin"]')?.textContent?.trim(), 'Lead / Admin');
  assert.match(container.querySelector('[data-github-key-version="3"]')?.textContent ?? '', /Key v3/);
  assert.equal(container.querySelector('[data-github-viewer-banner]'), null, 'Lead does not see View Only banner');
  assert.equal(container.querySelector('[data-github-categories-slot] [data-test-categories-panel]')?.textContent, 'Categories Panel Mounted');

  const repoLink = container.querySelector('[data-github-repo-link]');
  assert.match(repoLink?.textContent ?? '', /acme-ops\/infra-vault/);
  await click(repoLink);
  assert.deepEqual(openedUrls, ['https://github.com/acme-ops/infra-vault']);

  await click(container.querySelector('[data-github-sync-now]'));
  assert.equal(syncCalls, 1);

  // Lead sees add member form and enabled history restore button
  assert.ok(container.querySelector('[data-github-add-member-form]'), 'Lead sees Add Member form');
  const firstPreviewBtn = container.querySelector('[data-github-commit-preview]') as HTMLButtonElement | null;
  assert.ok(firstPreviewBtn);
  assert.equal(firstPreviewBtn.disabled, false);
});

test('GitHubProjectSettings Editor view shows Editor badge, read-only members with Lead explanation, and enabled history restore', async () => {
  const bridge = createMockBridge();
  const container = await mount(
    <GitHubProjectSettings
      project={makeProject({ githubLogin: 'bob', role: 'write', keyVersion: 3 })}
      bridge={bridge}
    />,
  );

  assert.equal(container.querySelector('[data-github-role-badge="write"]')?.textContent?.trim(), 'Editor');
  assert.equal(container.querySelector('[data-github-viewer-banner]'), null, 'Editor does not see View Only banner');
  assert.equal(container.querySelector('[data-github-add-member-form]'), null, 'Editor cannot add members');
  assert.equal(container.querySelector('[data-github-remove-member]'), null, 'Editor cannot remove members');

  const leadNote = container.querySelector('[data-github-lead-explanation]');
  assert.ok(leadNote, 'Editor sees explanation of who the Lead is');
  assert.match(leadNote.textContent ?? '', /@alice/);

  const previewBtn = container.querySelector('[data-github-commit-preview]') as HTMLButtonElement | null;
  assert.ok(previewBtn);
  assert.equal(previewBtn.disabled, false, 'Editor can preview/restore commits');
});

test('GitHubProjectSettings View Only view shows clear View Only banner, read-only members, and disabled history restore', async () => {
  let snapshotCalled = false;
  const bridge = createMockBridge({
    getCommitSnapshot: async () => {
      snapshotCalled = true;
      return { ok: true, sha: '1234567', files: [] };
    },
  });

  const container = await mount(
    <GitHubProjectSettings
      project={makeProject({ githubLogin: 'diana', role: 'read', keyVersion: 3 })}
      bridge={bridge}
    />,
  );

  assert.equal(container.querySelector('[data-github-role-badge="read"]')?.textContent?.trim(), 'View Only');
  const banner = container.querySelector('[data-github-viewer-banner]');
  assert.ok(banner, 'View Only banner is shown');
  assert.match(banner.textContent ?? '', /connect to shared hosts/i);
  assert.match(banner.textContent ?? '', /cannot modify shared project items/i);

  assert.equal(container.querySelector('[data-github-add-member-form]'), null);
  assert.match(container.querySelector('[data-github-lead-explanation]')?.textContent ?? '', /@alice/);

  assert.ok(container.querySelector('[data-github-history-readonly-note]'), 'View Only note in history');
  const previewButtons = [...container.querySelectorAll('[data-github-commit-preview]')] as HTMLButtonElement[];
  assert.equal(previewButtons.length, 2);
  for (const btn of previewButtons) {
    assert.equal(btn.disabled, true, 'Preview & Restore is disabled for View Only');
  }
  await click(previewButtons[0]);
  assert.equal(snapshotCalled, false);
});

test('GitHubProjectSettings Leave / Disconnect Project confirms and safely disconnects local registry entry', async () => {
  const project = makeProject();
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [project] }));
  window.localStorage.setItem(`clowder_project_local_v1:${PROJECT_LOCAL_ID}::github_mirror_v1`, '{"v":1}');
  window.localStorage.setItem(`clowder_github_last_sync_v1:${PROJECT_LOCAL_ID}`, '1700000000000');
  window.localStorage.setItem(`clowder_github_last_sync_v1:${REMOTE_PROJECT_ID}`, '1700000000000');

  let leftCalled = 0;
  const bridge = createMockBridge();
  const container = await mount(
    <GitHubProjectSettings
      project={project}
      onLeft={() => {
        leftCalled += 1;
      }}
      bridge={bridge}
    />,
  );

  await click(container.querySelector('[data-github-leave-trigger]'));
  const dialog = window.document.querySelector('[role="dialog"]');
  assert.ok(dialog, 'Leave confirmation dialog opens');
  assert.match(dialog.textContent ?? '', /personal items/i);
  assert.match(dialog.textContent ?? '', /Nothing is deleted in the GitHub repository/i);

  const confirmBtn = [...dialog.querySelectorAll('button')].find(
    (btn) => btn.textContent?.trim() === 'Leave / Disconnect',
  );
  await click(confirmBtn ?? null);

  assert.ok(leftCalled >= 1, 'onLeft callback fired');
  const registry = JSON.parse(window.localStorage.getItem('clowder_projects_v1') ?? '{}');
  assert.deepEqual(registry.projects, []);
  assert.deepEqual(registry.left, [PROJECT_LOCAL_ID]);
  assert.equal(window.localStorage.getItem(`clowder_project_local_v1:${PROJECT_LOCAL_ID}::github_mirror_v1`), null);
  assert.equal(window.localStorage.getItem(`clowder_github_last_sync_v1:${PROJECT_LOCAL_ID}`), null);
  assert.equal(window.localStorage.getItem(`clowder_github_last_sync_v1:${REMOTE_PROJECT_ID}`), null);
});

// ---------------------------------------------------------------------------
// 2. GitHubProjectMembers: Add Member + Invite Code Copy + Role Change + Remove
// ---------------------------------------------------------------------------

test('GitHubProjectMembers Lead adds member, calls setCollaboratorRole + createInvite, and copies one-time clowder:gh:1:... invite code', async () => {
  const roleCalls: Array<{ owner: string; repo: string; username: string; role: GitHubRole }> = [];
  const inviteCalls: Array<{ owner: string; repo: string; projectId: string; role: GitHubRole; invitedLogin?: string }> = [];
  const copiedTexts: string[] = [];
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copiedTexts.push(text);
      },
    },
  });

  const bridge = createMockBridge({
    setCollaboratorRole: async (input) => {
      roleCalls.push(input);
      return { ok: true, invited: true, role: input.role };
    },
    createInvite: async (input) => {
      inviteCalls.push(input);
      return {
        ok: true,
        inviteCode: SAMPLE_INVITE_CODE,
        payload: {
          owner: input.owner,
          repo: input.repo,
          projectId: input.projectId,
          keyVersion: 3,
          inviteSecret: encodeBase64Url(new Uint8Array(24).fill(9)),
          invitedLogin: input.invitedLogin,
          role: input.role,
        },
        keyVersion: 3,
      };
    },
  });

  const container = await mount(
    <GitHubProjectMembers
      localProjectId={PROJECT_LOCAL_ID}
      remoteProjectId={REMOTE_PROJECT_ID}
      projectName="Acme Production"
      owner="acme-ops"
      repo="infra-vault"
      branch="main"
      currentUserLogin="alice"
      role="admin"
      keyVersion={3}
      bridge={bridge}
    />,
  );

  // Collaborators & pending invitations are rendered with role badges
  assert.ok(container.querySelector('[data-github-member="alice"] [data-github-member-role="admin"]'));
  assert.ok(container.querySelector('[data-github-member="bob"] [data-github-member-role="write"]'));
  assert.ok(container.querySelector('[data-github-pending-invitations] [data-github-pending-invite="99"]'));
  assert.match(container.querySelector('[data-github-pending-invitations]')?.textContent ?? '', /@eve-pending/);

  // Invalid username is rejected before calling bridge
  const usernameInput = container.querySelector('[data-github-add-username]') as HTMLInputElement;
  await setInputValue(usernameInput, 'bad user!');
  await click(container.querySelector('[data-github-add-submit]'));
  assert.ok(container.querySelector('[data-github-add-error]'), 'Shows validation error for invalid GitHub username');
  assert.equal(roleCalls.length, 0);

  // Valid username with leading @ + View Only role
  await setInputValue(usernameInput, '@charlie');
  await selectRadixOption(container.querySelector('[data-github-add-role]'), 'View Only');
  await click(container.querySelector('[data-github-add-submit]'));

  assert.deepEqual(roleCalls, [{ owner: 'acme-ops', repo: 'infra-vault', username: 'charlie', role: 'read' }]);
  assert.deepEqual(inviteCalls, [{
    owner: 'acme-ops',
    repo: 'infra-vault',
    projectId: REMOTE_PROJECT_ID,
    role: 'read',
    invitedLogin: 'charlie',
  }]);

  // One-time invite code dialog opens with instruction + copy button
  const dialog = window.document.querySelector('[data-github-invite-dialog]');
  assert.ok(dialog, 'Invite code dialog opens');
  assert.match(dialog.textContent ?? '', /Send this code to your teammate; GitHub never sees the encryption key/i);
  const codeBox = window.document.querySelector('[data-github-invite-code]') as HTMLTextAreaElement;
  assert.equal(codeBox.value, SAMPLE_INVITE_CODE);
  assert.ok(codeBox.value.startsWith('clowder:gh:1:'));

  await click(window.document.querySelector('[data-github-copy-invite]'));
  assert.deepEqual(copiedTexts, [SAMPLE_INVITE_CODE]);
  assert.match(window.document.querySelector('[data-github-copy-invite]')?.textContent ?? '', /Copied/);
});

test('GitHubProjectMembers Lead changes collaborator role in 1 click via dropdown', async () => {
  const roleCalls: Array<{ owner: string; repo: string; username: string; role: GitHubRole }> = [];
  let collaborators = [...DEFAULT_COLLABORATORS];
  const bridge = createMockBridge({
    listCollaborators: async () => ({ ok: true, collaborators, pendingInvitations: [] }),
    setCollaboratorRole: async (input) => {
      roleCalls.push(input);
      collaborators = collaborators.map((c) => (c.login === input.username ? { ...c, role: input.role } : c));
      return { ok: true, invited: false, role: input.role };
    },
  });

  const container = await mount(
    <GitHubProjectMembers
      localProjectId={PROJECT_LOCAL_ID}
      remoteProjectId={REMOTE_PROJECT_ID}
      projectName="Acme Production"
      owner="acme-ops"
      repo="infra-vault"
      branch="main"
      currentUserLogin="alice"
      role="admin"
      keyVersion={3}
      bridge={bridge}
    />,
  );

  await selectRadixOption(container.querySelector('[data-github-role-select="bob"]'), 'View Only');
  assert.deepEqual(roleCalls, [{ owner: 'acme-ops', repo: 'infra-vault', username: 'bob', role: 'read' }]);
  assert.ok(container.querySelector('[data-github-member="bob"] [data-github-member-role="read"]'));
});

test('GitHubProjectMembers Lead removes member -> removeCollaborator + rotateProjectKey -> shows scoped Secrets to rotate checklist and updates header key version', async () => {
  const removedUsers: string[] = [];
  const writtenPaths: string[] = [];
  const deletedPaths: string[] = [];
  const rotateCalls: Array<{
    projectId: string;
    owner: string;
    repo: string;
    recipients: Array<{ githubLogin: string; boxPub: string; signPub: string; role: GitHubRole }>;
    removedLogin?: string;
  }> = [];
  let collaborators = [...DEFAULT_COLLABORATORS];
  const baseBridge = createMockBridge();

  const bridge = createMockBridge({
    listCollaborators: async () => ({ ok: true, collaborators, pendingInvitations: [] }),
    removeCollaborator: async ({ username }) => {
      removedUsers.push(username);
      collaborators = collaborators.filter((c) => c.login !== username);
      return { ok: true, removed: true };
    },
    putFile: async (input) => {
      writtenPaths.push(input.path);
      return baseBridge.putFile(input);
    },
    deleteFile: async (input) => {
      deletedPaths.push(input.path);
      return baseBridge.deleteFile(input);
    },
    getTree: (input) => baseBridge.getTree(input),
    getFile: (input) => baseBridge.getFile(input),
    rotateProjectKey: async (input) => {
      rotateCalls.push(input);
      return baseBridge.rotateProjectKey(input);
    },
  });

  let rotatedVersion = 0;
  const container = await mount(
    <GitHubProjectSettings
      project={makeProject({ role: 'admin', keyVersion: 3 })}
      vault={SAMPLE_VAULT as never}
      groupPath="Infra"
      onKeyRotated={(res) => {
        rotatedVersion = res.keyVersion;
      }}
      bridge={bridge}
    />,
  );

  await click(container.querySelector('[data-github-remove-member="bob"]'));
  const dialog = window.document.querySelector('[role="dialog"]');
  assert.ok(dialog, 'Remove confirmation dialog opens');
  assert.match(dialog.textContent ?? '', /@bob/);
  assert.match(dialog.textContent ?? '', /v4/);

  const confirmBtn = [...dialog.querySelectorAll('button')].find(
    (btn) => btn.textContent?.trim() === 'Remove & rotate key',
  );
  await click(confirmBtn ?? null);

  assert.deepEqual(removedUsers, ['bob']);
  assert.equal(rotateCalls.length, 1);
  assert.equal(rotateCalls[0].removedLogin, 'bob');
  assert.deepEqual(
    rotateCalls[0].recipients.map((r) => r.githubLogin).sort(),
    ['alice', 'diana'],
    'rotateProjectKey receives remaining members excluding removed user',
  );
  assert.ok(deletedPaths.includes('.clowder/key_wraps/bob.enc'), 'deletes removed member key wrap from repo');
  assert.ok(writtenPaths.includes('.clowder/key_wraps/alice.enc'), 'uploads rotated key wrap for alice');
  assert.ok(writtenPaths.includes('.clowder/key_wraps/diana.enc'), 'uploads rotated key wrap for diana');
  assert.ok(writtenPaths.includes('.clowder/items/hosts__h-prod.enc'), 're-encrypts active items under new key');
  assert.ok(writtenPaths.includes('.clowder/meta.enc'), 're-encrypts meta.enc under new key');
  assert.ok(writtenPaths.includes(GITHUB_REPO_MEMBERS_PATH), 'updates .clowder/members.json removing bob');
  assert.equal(rotatedVersion, 4);
  assert.match(container.querySelector('[data-github-key-version="4"]')?.textContent ?? '', /Key v4/);

  // Secrets to rotate checklist lists ONLY Infra host, key, & identity — NOT personal host/key
  const checklist = container.querySelector('[data-github-secrets-checklist]');
  assert.ok(checklist, 'Secrets to rotate checklist is displayed');
  assert.match(checklist.textContent ?? '', /Secrets to rotate on your servers/i);
  assert.match(checklist.textContent ?? '', /@bob/);
  assert.ok(checklist.querySelector('[data-github-secret-item="hosts:h-prod"]'), 'Project host secret listed');
  assert.ok(checklist.querySelector('[data-github-secret-item="keys:k-prod"]'), 'Project SSH key secret listed');
  assert.ok(checklist.querySelector('[data-github-secret-item="identities:id-prod"]'), 'Project identity secret listed');
  assert.equal(checklist.querySelector('[data-github-secret-item="hosts:h-personal"]'), null, 'Personal host excluded');
  assert.equal(checklist.querySelector('[data-github-secret-item="keys:k-personal"]'), null, 'Personal key excluded');

  // Interactive checkbox + dismiss clears localStorage
  const checkbox = checklist.querySelector('[data-github-secret-item="hosts:h-prod"] input[type="checkbox"]') as HTMLInputElement;
  await click(checkbox);
  assert.match(checklist.textContent ?? '', /1 of 3 marked rotated/);

  await click(checklist.querySelector('[data-github-secrets-done]'));
  assert.equal(container.querySelector('[data-github-secrets-checklist]'), null);
  assert.equal(window.localStorage.getItem(`clowder_project_local_v1:${PROJECT_LOCAL_ID}::secrets_to_change_v1`), null);
});

test('GitHubProjectMembers shows retry key rotation action when rotateProjectKey fails after removal', async () => {
  let rotateAttempt = 0;
  const bridge = createMockBridge({
    rotateProjectKey: async () => {
      rotateAttempt += 1;
      if (rotateAttempt === 1) {
        return { ok: false, error: { code: 'network', message: 'GitHub unreachable' } };
      }
      return {
        ok: true,
        keyVersion: 4,
        previousKeyVersion: 3,
        keyPin: 'b'.repeat(64),
        keyWraps: {},
        owners: [{ githubLogin: 'alice', signPub: B64_KEY_B }],
      };
    },
  });

  const container = await mount(
    <GitHubProjectMembers
      localProjectId={PROJECT_LOCAL_ID}
      remoteProjectId={REMOTE_PROJECT_ID}
      projectName="Acme Production"
      owner="acme-ops"
      repo="infra-vault"
      branch="main"
      currentUserLogin="alice"
      role="admin"
      keyVersion={3}
      secretItems={[{ kind: 'hosts', id: 'h-1', label: 'bastion-01' }]}
      bridge={bridge}
    />,
  );

  await click(container.querySelector('[data-github-remove-member="bob"]'));
  const dialog = window.document.querySelector('[role="dialog"]')!;
  const confirmBtn = [...dialog.querySelectorAll('button')].find(
    (btn) => btn.textContent?.trim() === 'Remove & rotate key',
  );
  await click(confirmBtn ?? null);

  assert.ok(container.querySelector('[data-github-secrets-rotate-failed]'), 'Shows rotation failure warning');
  await click(container.querySelector('[data-github-retry-rotate]'));
  assert.equal(rotateAttempt, 2);
  assert.equal(container.querySelector('[data-github-secrets-rotate-failed]'), null, 'Warning clears after successful retry');
});

test('GitHubProjectMembers falls back cleanly to .clowder/members.json without red error banner when listCollaborators returns 403 forbidden', async () => {
  const bridge = createMockBridge({
    listCollaborators: async () => ({
      ok: false,
      error: { code: 'forbidden', status: 403, message: 'Must have push access to view repository collaborators.' },
    }),
  });

  const container = await mount(
    <GitHubProjectMembers
      localProjectId={PROJECT_LOCAL_ID}
      remoteProjectId={REMOTE_PROJECT_ID}
      projectName="Acme Production"
      owner="acme-ops"
      repo="infra-vault"
      branch="main"
      currentUserLogin="diana"
      role="read"
      keyVersion={3}
      bridge={bridge}
    />,
  );

  assert.equal(container.querySelector('[data-github-members-error]'), null, 'must NOT show red error banner on 403');
  assert.ok(container.querySelector('[data-github-member="alice"] [data-github-member-role="admin"]'));
  assert.ok(container.querySelector('[data-github-member="bob"] [data-github-member-role="write"]'));
  assert.ok(container.querySelector('[data-github-member="diana"] [data-github-member-role="read"]'));
});

test('GitHubProjectMembers promoting member to Lead triggers key rotation and k4 dialog/select classes are present', async () => {
  let rotateCalls = 0;
  let rotatedTo = 0;
  const baseBridge = createMockBridge();
  const bridge = createMockBridge({
    putFile: (input) => baseBridge.putFile(input),
    getFile: (input) => baseBridge.getFile(input),
    getTree: (input) => baseBridge.getTree(input),
    listCollaborators: () => baseBridge.listCollaborators({ owner: 'acme-ops', repo: 'infra-vault' }),
    setCollaboratorRole: (input) => baseBridge.setCollaboratorRole(input),
    rotateProjectKey: async (input) => {
      rotateCalls += 1;
      return baseBridge.rotateProjectKey(input);
    },
  });

  const container = await mount(
    <GitHubProjectMembers
      localProjectId={PROJECT_LOCAL_ID}
      remoteProjectId={REMOTE_PROJECT_ID}
      projectName="Acme Production"
      owner="acme-ops"
      repo="infra-vault"
      branch="main"
      currentUserLogin="alice"
      role="admin"
      keyVersion={3}
      onKeyRotated={(res) => {
        rotatedTo = res.keyVersion;
      }}
      bridge={bridge}
    />,
  );

  const bobSelect = container.querySelector('[data-github-role-select="bob"]')!;
  const addRoleSelect = container.querySelector('[data-github-add-role]')!;
  assert.match(bobSelect.className, /\bmax-w-full\b/);
  assert.match(addRoleSelect.className, /\bmax-w-full\b/);

  await selectRadixOption(bobSelect, 'Lead / Admin');
  assert.equal(rotateCalls, 1, 'promoting member to admin triggers owner-endorsed key rotation');
  assert.equal(rotatedTo, 4);
});

// ---------------------------------------------------------------------------
// 3. GitHubProjectHistory: Commit list, pagination, Preview & Restore
// ---------------------------------------------------------------------------

test('GitHubProjectHistory renders commits with short SHA, author, timestamp, pagination, and restores snapshot', async () => {
  const snapshotRequests: string[] = [];
  const restoredSnapshots: GitHubCommitSnapshotData[] = [];
  const pageTwoCommit: GitHubRepoCommitSummary = {
    sha: '9999888877776666555544443333222211110000',
    message: 'sync: initial project setup',
    authorName: 'Initial Committer',
    committedAt: '2026-12-20T08:00:00Z',
    parents: [],
  };

  const bridge = createMockBridge({
    listCommits: async ({ page = 1 }) => (
      page === 1
        ? { ok: true, commits: DEFAULT_COMMITS, hasMore: true }
        : { ok: true, commits: [pageTwoCommit], hasMore: false }
    ),
    getCommitSnapshot: async ({ sha }) => {
      snapshotRequests.push(sha);
      return {
        ok: true,
        sha,
        committedAt: '2026-12-24T12:30:00Z',
        files: [
          { path: '.clowder/meta.enc', sha: 'aaaa1111', content: '{"v":1}' },
          { path: '.clowder/items/host-prod-web-01.enc', sha: 'bbbb2222', content: '{"v":1}' },
        ],
      };
    },
  });

  const container = await mount(
    <GitHubProjectHistory
      owner="acme-ops"
      repo="infra-vault"
      branch="main"
      role="write"
      projectName="Acme Production"
      onRestoreSnapshot={async (snapshot) => {
        restoredSnapshots.push(snapshot);
      }}
      bridge={bridge}
    />,
  );

  const firstRow = container.querySelector(`[data-github-commit="${DEFAULT_COMMITS[0].sha}"]`);
  assert.ok(firstRow);
  assert.equal(firstRow.querySelector('[data-github-commit-sha="1234567"]')?.textContent?.trim(), '1234567');
  assert.equal(firstRow.querySelector('[data-github-commit-author]')?.textContent?.trim(), '@alice');
  assert.match(firstRow.querySelector('[data-github-commit-message]')?.textContent ?? '', /update production bastion host/);
  assert.ok((firstRow.querySelector('[data-github-commit-time]')?.textContent ?? '').length > 0);

  // Pagination loads older commits
  await click(container.querySelector('[data-github-history-load-more]'));
  assert.ok(container.querySelector(`[data-github-commit="${pageTwoCommit.sha}"]`), 'Page 2 commit appended');
  assert.equal(
    container.querySelector(`[data-github-commit="${pageTwoCommit.sha}"] [data-github-commit-author]`)?.textContent?.trim(),
    'Initial Committer',
  );

  // Preview & Restore opens dialog and invokes onRestoreSnapshot on confirmation
  await click(container.querySelector(`[data-github-commit-preview="${DEFAULT_COMMITS[0].sha}"]`));
  assert.deepEqual(snapshotRequests, [DEFAULT_COMMITS[0].sha]);

  const snapshotDialog = window.document.querySelector('[data-github-snapshot-dialog]');
  assert.ok(snapshotDialog, 'Snapshot preview dialog opens');
  assert.match(snapshotDialog.textContent ?? '', /1234567/);
  assert.match(snapshotDialog.textContent ?? '', /1 encrypted item/);
  assert.match(snapshotDialog.textContent ?? '', /\.clowder\/items\/host-prod-web-01\.enc/);

  await click(window.document.querySelector('[data-github-confirm-restore]'));
  assert.equal(restoredSnapshots.length, 1);
  assert.equal(restoredSnapshots[0].sha, DEFAULT_COMMITS[0].sha);
  assert.equal(restoredSnapshots[0].files.length, 2);
  assert.equal(window.document.querySelector('[data-github-snapshot-dialog]'), null, 'Dialog closes after restore');
});

// ---------------------------------------------------------------------------
// 4. Clowder k4 Layout Wrapping Rule Compliance
// ---------------------------------------------------------------------------

test('k4 layout rules: long identifiers, buttons, flex containers, and dialog footers carry wrapping classes', async () => {
  const longOwner = 'very-long-enterprise-organization-name-that-could-overflow-820px';
  const longRepo = 'super-long-encrypted-production-infrastructure-vault-repository-name';
  const longMessage = 'sync: updated_extremely_long_unbroken_hostname_prod_eu_central_01_primary_gateway_without_spaces';

  const bridge = createMockBridge({
    listCommits: async () => ({
      ok: true,
      commits: [{
        sha: 'fedcba9876543210fedcba9876543210fedcba98',
        message: longMessage,
        authorLogin: 'extremely-long-github-username-01234567',
        authorName: 'Long User',
        committedAt: '2026-12-24T12:30:00Z',
        parents: [],
      }],
      hasMore: false,
    }),
  });

  const container = await mount(
    <GitHubProjectSettings
      project={makeProject({
        name: 'ExtremelyLongProjectTitleWithoutAnyNaturalBreakPointsAtAllFor820pxWidthCheck',
        owner: longOwner,
        repo: longRepo,
        role: 'admin',
      })}
      bridge={bridge}
    />,
  );

  // Header & long identifiers enforce min-w-0 and [overflow-wrap:anywhere]
  const nameEl = container.querySelector('[data-github-project-name]')!;
  assert.match(nameEl.className, /min-w-0/);
  assert.match(nameEl.className, /\[overflow-wrap:anywhere\]/);

  const repoLinkEl = container.querySelector('[data-github-repo-link]')!;
  assert.match(repoLinkEl.className, /min-w-0/);
  assert.match(repoLinkEl.className, /\[overflow-wrap:anywhere\]/);

  const commitMsgEl = container.querySelector('[data-github-commit-message]')!;
  assert.match(commitMsgEl.className, /min-w-0/);
  assert.match(commitMsgEl.className, /\[overflow-wrap:anywhere\]/);

  // Action buttons enforce h-auto and whitespace-normal
  for (const selector of [
    '[data-github-sync-now]',
    '[data-github-members-refresh]',
    '[data-github-add-submit]',
    '[data-github-remove-member="bob"]',
    '[data-github-history-refresh]',
    '[data-github-commit-preview]',
    '[data-github-leave-trigger]',
  ]) {
    const btn = container.querySelector(selector);
    assert.ok(btn, `Expected button ${selector}`);
    assert.match(btn.className, /\bh-auto\b/, `${selector} must have h-auto`);
    assert.match(btn.className, /\bwhitespace-normal\b/, `${selector} must have whitespace-normal`);
  }

  // Open snapshot preview dialog and verify dialog footer has flex-wrap and buttons wrap
  await click(container.querySelector('[data-github-commit-preview]'));
  const dialog = window.document.querySelector('[data-github-snapshot-dialog]')!;
  assert.ok(dialog);
  const confirmRestoreBtn = dialog.querySelector('[data-github-confirm-restore]')!;
  assert.match(confirmRestoreBtn.className, /\bh-auto\b/);
  assert.match(confirmRestoreBtn.className, /\bwhitespace-normal\b/);
  assert.match(confirmRestoreBtn.parentElement?.className ?? '', /\bflex-wrap\b/, 'Dialog footer must have flex-wrap');
});

test('GitHubProjectMembers Lead can reissue invite code for a pending GitHub invitation', async () => {
  const inviteCalls: Array<{ invitedLogin?: string; role: GitHubRole }> = [];
  const bridge = createMockBridge({
    createInvite: async (input) => {
      inviteCalls.push({ invitedLogin: input.invitedLogin, role: input.role });
      return {
        ok: true,
        inviteCode: SAMPLE_INVITE_CODE,
        payload: {
          owner: input.owner,
          repo: input.repo,
          projectId: input.projectId,
          keyVersion: 3,
          inviteSecret: encodeBase64Url(new Uint8Array(24).fill(9)),
          invitedLogin: input.invitedLogin,
          role: input.role,
        },
        keyVersion: 3,
      };
    },
  });

  const container = await mount(
    <GitHubProjectMembers
      localProjectId={PROJECT_LOCAL_ID}
      remoteProjectId={REMOTE_PROJECT_ID}
      projectName="Acme Production"
      owner="acme-ops"
      repo="infra-vault"
      branch="main"
      currentUserLogin="alice"
      role="admin"
      keyVersion={3}
      bridge={bridge}
    />,
  );

  await click(container.querySelector('[data-github-reissue-invite="eve-pending"]'));
  assert.deepEqual(inviteCalls, [{ invitedLogin: 'eve-pending', role: 'read' }]);
  assert.ok(window.document.querySelector('[data-github-invite-dialog]'));
});

test('GitHubProjectHistory and GitHubProjectMembers surface bridge errors cleanly with retry', async () => {
  let commitsCalls = 0;
  let collabCalls = 0;
  const bridge = createMockBridge({
    listCommits: async () => {
      commitsCalls += 1;
      if (commitsCalls === 1) return { ok: false, error: { code: 'rate_limited' } };
      return { ok: true, commits: DEFAULT_COMMITS, hasMore: false };
    },
    listCollaborators: async () => {
      collabCalls += 1;
      if (collabCalls === 1) return { ok: false, error: { code: 'auth_expired' } };
      return { ok: true, collaborators: DEFAULT_COLLABORATORS, pendingInvitations: [] };
    },
  });

  const container = await mount(
    <GitHubProjectSettings
      project={makeProject({ role: 'admin' })}
      bridge={bridge}
    />,
  );

  assert.match(container.querySelector('[data-github-members-error]')?.textContent ?? '', /session expired/i);
  assert.match(container.querySelector('[data-github-history-error]')?.textContent ?? '', /rate limit/i);

  const memberRetryBtn = container.querySelector('[data-github-members-error] button');
  await click(memberRetryBtn);
  assert.equal(collabCalls, 2);
  assert.equal(container.querySelector('[data-github-members-error]'), null);
  assert.ok(container.querySelector('[data-github-members]'));

  const historyRetryBtn = container.querySelector('[data-github-history-error] button');
  await click(historyRetryBtn);
  assert.equal(commitsCalls, 2);
  assert.equal(container.querySelector('[data-github-history-error]'), null);
  assert.ok(container.querySelector('[data-github-history-list]'));
});

test('GitHubProjectSettings resolves window.netcatty.githubRepo by default and calls custom onLeave handler', async () => {
  const bridge = createMockBridge();
  (window as unknown as { netcatty?: unknown }).netcatty = { githubRepo: bridge };
  const leftProjectIds: string[] = [];
  let onLeftCount = 0;

  const container = await mount(
    <GitHubProjectSettings
      project={makeProject({ role: 'admin', keyVersion: 3 })}
      onLeave={async (projectId) => {
        leftProjectIds.push(projectId);
      }}
      onLeft={() => {
        onLeftCount += 1;
      }}
    />,
  );

  // Loaded members & commits from window.netcatty.githubRepo without explicit bridge prop
  assert.ok(container.querySelector('[data-github-member="alice"]'));
  assert.ok(container.querySelector(`[data-github-commit="${DEFAULT_COMMITS[0].sha}"]`));

  await click(container.querySelector('[data-github-leave-trigger]'));
  const dialog = window.document.querySelector('[role="dialog"]')!;
  const confirmBtn = [...dialog.querySelectorAll('button')].find(
    (btn) => btn.textContent?.trim() === 'Leave / Disconnect',
  );
  await click(confirmBtn ?? null);

  assert.deepEqual(leftProjectIds, [PROJECT_LOCAL_ID]);
  assert.equal(onLeftCount, 1);
});

/**
 * Clowder v2 Wave 2 (#9 ui-sync-onboarding): comprehensive component tests for
 * - SyncSetupWizard (3-tier hierarchy: GitHub #1, VPS Server #2, Other Clouds #3 collapsed)
 * - GitHubQuickSetupCard (Device Flow OAuth, copy/open/polling/cancel/errors, create repo,
 *   enable personal sync, join via clowder:gh:1:... invite)
 * - ProjectsTab (3-tier entry, GitHub project cards, GitHubProjectSettings/VpsDeployWizard/
 *   categories slots, fallback view, legacy bucket/server parity)
 * - TeamSyncButton (cat toolbar button across all 3 project types, tooltip status/role,
 *   empty-state direct jump to Settings -> Projects 3-tier wizard)
 * - k4 layout hygiene invariants (min-w-0, [overflow-wrap:anywhere], h-auto whitespace-normal,
 *   flex-wrap footers/actions, grid-cols-[minmax(0,1fr)] dialogs)
 */
import assert from 'node:assert/strict';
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

const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('../application/i18n/I18nProvider.tsx');
const { TooltipProvider } = await import('./ui/tooltip.tsx');
const { SyncSetupWizard } = await import('./projects/SyncSetupWizard.tsx');
const { GitHubQuickSetupCard, parseGitHubRepoTarget, slugifyGitHubRepoName } = await import('./projects/GitHubQuickSetupCard.tsx');
const { ProjectsTab } = await import('./projects/ProjectsTab.tsx');
const {
  TeamSyncButton,
  readToolbarSyncSummary,
  describeToolbarProjectTooltip,
} = await import('./top-tabs/TeamSyncButton.tsx');
const { TEAM_SYNC_NOW_EVENT, reportTeamSyncState } = await import('../application/state/teamSyncButton.ts');
const { takePendingSettingsFocus } = await import('./settings/settingsFocus.ts');
const { encodeBase64Url, encodeGitHubInviteCode, GITHUB_REPO_PERSONAL_DEFAULT_NAME } = await import('../domain/githubRepoContract.ts');
const { PROJECT_SYNC_PROVIDER_PRIORITY } = await import('../domain/projectSyncScope.ts');
const { default: en } = await import('../application/i18n/locales/en.ts');

import type { NetcattyGitHubRepoBridge } from '../types/global/netcatty-bridge-github-repo';

const flush = (ms = 10) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

const mountedViews = new Set<{ unmount: () => Promise<void> }>();
test.afterEach(async () => {
  for (const view of [...mountedViews]) await view.unmount();
  window.localStorage.clear();
  delete (window as unknown as { netcatty?: unknown }).netcatty;
});

async function mount(element: React.ReactElement, locale: 'en' | 'ru' = 'en') {
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider locale={locale}>
        <TooltipProvider>{element}</TooltipProvider>
      </I18nProvider>,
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

const click = (element: Element) =>
  act(async () => {
    (element as HTMLElement).click();
  });

const typeInto = (input: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  act(async () => {
    const proto = input instanceof window.HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });

const VAULT = {
  hosts: [{ id: 'h1', label: 'prod-web', hostname: '10.0.0.10', port: 22, username: 'root', group: 'Infra', tags: [], os: 'linux' }],
  keys: [],
  identities: [],
  proxyProfiles: [],
  snippets: [],
  customGroups: ['Infra', 'Ops'],
  snippetPackages: [],
  groupConfigs: [],
  knownHosts: [],
};

function createFakeGitHubBridge(
  overrides: Partial<NetcattyGitHubRepoBridge> = {},
  fileStore: Map<string, { sha: string; content: string }> = new Map(),
): NetcattyGitHubRepoBridge {
  const b64Encode = (obj: unknown) => encodeBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
  const b64Decode = (b64: string) => JSON.parse(new TextDecoder().decode(Buffer.from(b64, 'base64url')));
  const ivStub = encodeBase64Url(new Uint8Array(12).fill(5));
  const pubA = encodeBase64Url(new Uint8Array(32).fill(1));
  const pubB = encodeBase64Url(new Uint8Array(32).fill(2));
  const fileKey = (owner: string, repo: string, filePath: string) => `${owner}/${repo}:${filePath}`;
  let shaSeq = 1;
  return {
    startDeviceAuth: async () => ({
      ok: true,
      deviceCode: 'dev-code-1',
      userCode: 'ABCD-1234',
      verificationUri: 'https://github.com/login/device',
      verificationUriComplete: 'https://github.com/login/device?user_code=ABCD-1234',
      expiresAt: Date.now() + 600_000,
      interval: 5,
      pollId: 'poll-1',
    }),
    pollDeviceAuth: async () => ({
      ok: true,
      status: 'authorized',
      account: { id: 42, login: 'alice', name: 'Alice Dev' },
    }),
    cancelDeviceAuth: async () => ({ ok: true, cancelled: true }),
    signInWithToken: async () => ({
      ok: true,
      account: { id: 42, login: 'alice', name: 'Alice Dev' },
      authMethod: 'pat',
    }),
    getAuthStatus: async () => ({
      ok: true,
      authenticated: false,
      account: null,
    }),
    signOut: async () => ({ ok: true, signedOut: true }),
    createPrivateRepo: async ({ name }) => ({
      ok: true,
      repo: {
        id: 1001,
        owner: 'alice',
        repo: name,
        fullName: `alice/${name}`,
        private: true,
        defaultBranch: 'main',
        htmlUrl: `https://github.com/alice/${name}`,
        role: 'admin',
        clowderRole: 'owner',
      },
    }),
    listRepos: async () => ({ ok: true, repos: [] }),
    getRepoInfo: async ({ owner, repo }) => ({
      ok: true,
      repo: {
        id: 1002,
        owner,
        repo,
        fullName: `${owner}/${repo}`,
        private: true,
        defaultBranch: 'main',
        htmlUrl: `https://github.com/${owner}/${repo}`,
        role: 'write',
        clowderRole: 'editor',
      },
    }),
    ensurePersonalRepo: async (input) => {
      const repoName = input?.repoName || GITHUB_REPO_PERSONAL_DEFAULT_NAME;
      return {
        ok: true,
        created: true,
        repo: {
          id: 1003,
          owner: 'alice',
          repo: repoName,
          fullName: `alice/${repoName}`,
          private: true,
          defaultBranch: 'main',
          htmlUrl: `https://github.com/alice/${repoName}`,
          role: 'admin',
          clowderRole: 'owner',
        },
      };
    },
    getTree: async ({ owner, repo }) => {
      const prefix = `${owner}/${repo}:`;
      const entries = [];
      for (const [key, f] of fileStore.entries()) {
        if (!key.startsWith(prefix)) continue;
        entries.push({
          path: key.slice(prefix.length),
          sha: f.sha,
          type: 'blob' as const,
          mode: '100644',
          size: f.content.length,
        });
      }
      return {
        ok: true,
        commitSha: 'abc',
        treeSha: 'def',
        branch: 'main',
        truncated: false,
        entries,
      };
    },
    getFile: async ({ owner, repo, path }) => {
      const hit = fileStore.get(fileKey(owner, repo, path)) ?? fileStore.get(path);
      if (!hit) return { ok: true, exists: false, path };
      return { ok: true, exists: true, path, sha: hit.sha, content: hit.content, encoding: 'utf8', size: hit.content.length };
    },
    putFile: async ({ owner, repo, path, content }) => {
      const sha = `sha-${shaSeq++}`;
      fileStore.set(fileKey(owner, repo, path), { sha, content });
      return { ok: true, path, sha, commitSha: `c-${shaSeq}` };
    },
    deleteFile: async ({ owner, repo, path }) => {
      fileStore.delete(fileKey(owner, repo, path));
      fileStore.delete(path);
      return { ok: true, path, commitSha: `c-${shaSeq++}` };
    },
    listCommits: async () => ({ ok: true, commits: [] }),
    getCommitSnapshot: async ({ sha }) => ({ ok: true, sha, files: [] }),
    listCollaborators: async () => ({ ok: true, collaborators: [] }),
    setCollaboratorRole: async ({ role }) => ({ ok: true, invited: true, role }),
    removeCollaborator: async () => ({ ok: true, removed: true }),
    encryptItem: async ({ projectId, itemId, revision, keyVersion, plaintext, updatedBy, updatedAt }) => ({
      ok: true,
      keyVersion: keyVersion ?? 1,
      envelope: {
        v: 1,
        projectId,
        itemId,
        kind: plaintext.kind,
        revision,
        keyVersion: keyVersion ?? 1,
        alg: 'AES-256-GCM',
        iv: ivStub,
        ciphertext: b64Encode(plaintext),
        updatedBy,
        updatedAt: updatedAt ?? Date.now(),
      },
    }),
    decryptItem: async ({ envelope }) => ({
      ok: true,
      keyVersion: envelope.keyVersion,
      plaintext: b64Decode(envelope.ciphertext),
    }),
    encryptMeta: async ({ projectId, keyVersion, meta, updatedBy, updatedAt }) => ({
      ok: true,
      keyVersion: keyVersion ?? meta.keyVersion ?? 1,
      envelope: {
        v: 1,
        projectId,
        keyVersion: keyVersion ?? meta.keyVersion ?? 1,
        alg: 'AES-256-GCM',
        iv: ivStub,
        ciphertext: b64Encode(meta),
        updatedBy: updatedBy ?? meta.updatedBy,
        updatedAt: updatedAt ?? meta.updatedAt,
      },
    }),
    decryptMeta: async ({ envelope }) => ({
      ok: true,
      keyVersion: envelope.keyVersion,
      meta: b64Decode(envelope.ciphertext),
    }),
    getDevicePublicKeys: async () => ({
      ok: true,
      boxPub: pubA,
      signPub: pubB,
      fingerprint: 'aaaa bbbb cccc dddd',
    }),
    createInvite: async () => ({ ok: false, error: { code: 'unknown' } }),
    acceptInvite: async () => ({
      ok: true,
      projectId: 'pjoinedprojectaa',
      owner: 'team-org',
      repo: 'ops-vault',
      role: 'write',
      keyVersion: 2,
      keyPin: 'deadbeef',
      memberRecord: {
        githubLogin: 'alice',
        role: 'write',
        boxPub: pubA,
        signPub: pubB,
        fingerprint: '1111 2222',
        addedAt: Date.now(),
        keyVersion: 2,
      },
    }),
    rotateProjectKey: async () => ({ ok: false, error: { code: 'unknown' } }),
    getPins: async () => ({ ok: true, pin: null }),
    verifyPin: async () => ({ ok: true, status: 'verified' }),
    initProjectKey: async ({ projectId }) => ({
      ok: true,
      keyVersion: 1,
      keyPin: 'pin1',
      memberRecord: {
        githubLogin: 'alice',
        role: 'admin',
        boxPub: pubA,
        signPub: pubB,
        fingerprint: 'aaaa bbbb',
        addedAt: Date.now(),
        keyVersion: 1,
      },
      keyWrap: {
        v: 1,
        projectId,
        keyVersion: 1,
        recipientLogin: 'alice',
        ephemeralPub: pubA,
        alg: 'X25519-HKDF-SHA256-AES-256-GCM',
        iv: ivStub,
        ciphertext: b64Encode({ k: 'wrap' }),
        signerLogin: 'alice',
        signature: encodeBase64Url(new Uint8Array(64).fill(3)),
        createdAt: Date.now(),
      },
    }),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. SyncSetupWizard: 3-tier hierarchy & disclosure
// ---------------------------------------------------------------------------

test('SyncSetupWizard renders 3-tier hierarchy in exact provider priority order with Tier 3 collapsed by default', async () => {
  const clicks: string[] = [];
  const bridge = createFakeGitHubBridge();
  const view = await mount(
    <SyncSetupWizard
      groupPaths={['Infra']}
      githubBridge={bridge}
      onOpenVpsDeploy={() => clicks.push('vps')}
      onConnectServer={() => clicks.push('connect-server')}
      onCreateBucketProject={() => clicks.push('bucket-create')}
      onJoinBucketProject={() => clicks.push('bucket-join')}
      vpsDeploySlot={<div data-custom-vps-slot="true">Custom VPS Slot</div>}
    />,
  );
  await flush();

  // Exact tier order matches PROJECT_SYNC_PROVIDER_PRIORITY.
  const tiers = [...view.container.querySelectorAll('[data-sync-tier]')].map((el) => el.getAttribute('data-sync-tier'));
  assert.deepEqual(tiers, [...PROJECT_SYNC_PROVIDER_PRIORITY]);

  // Tier 1: GitHub recommended badge + sign-in CTA.
  const tier1 = view.container.querySelector('[data-sync-tier="github_repo"]')!;
  assert.ok(tier1.querySelector('[data-recommended-badge]'), 'Tier 1 carries Recommended badge');
  assert.ok(tier1.querySelector('[data-github-signin-btn]'), 'Tier 1 displays Sign in with GitHub button');

  // Tier 2: VPS deploy CTA + Connect to server + slot.
  const tier2 = view.container.querySelector('[data-sync-tier="server"]')!;
  assert.ok(tier2.querySelector('[data-custom-vps-slot="true"]'), 'renders custom vpsDeploySlot');
  await click(tier2.querySelector('[data-sync-action="deploy-vps"]')!);
  await click(tier2.querySelector('[data-sync-action="connect-server"]')!);
  assert.deepEqual(clicks, ['vps', 'connect-server']);

  // Tier 3: Other Clouds accordion starts collapsed.
  const toggle = view.container.querySelector('[data-sync-tier-toggle="bucket"]') as HTMLButtonElement;
  const panel = view.container.querySelector('[data-sync-tier-content="bucket"]') as HTMLElement;
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(panel.getAttribute('data-state'), 'closed');
  assert.equal(panel.hidden, true);
  assert.match(toggle.textContent ?? '', /S3 \/ Backblaze B2 \/ WebDAV \/ Google Drive \/ OneDrive/);

  // Expanding Tier 3 reveals bucket create & join buttons.
  await click(toggle);
  await flush();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(panel.getAttribute('data-state'), 'open');
  assert.equal(panel.hidden, false);

  const panelButtons = [...panel.querySelectorAll('button')];
  const createBtn = panelButtons.find((b) => b.textContent?.trim() === en['projects.list.create'])!;
  const joinBtn = panelButtons.find((b) => b.textContent?.trim() === en['projects.list.join'])!;
  assert.ok(createBtn && joinBtn);
  await click(createBtn);
  await click(joinBtn);
  assert.deepEqual(clicks, ['vps', 'connect-server', 'bucket-create', 'bucket-join']);
});

// ---------------------------------------------------------------------------
// 2. GitHubQuickSetupCard: Device Flow OAuth lifecycle
// ---------------------------------------------------------------------------

test('GitHubQuickSetupCard: Device Flow shows user_code, copy button, Open GitHub link, live polling, and completes sign-in', async () => {
  const copied: string[] = [];
  const openedUrls: string[] = [];
  const originalClipboard = window.navigator.clipboard;
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied.push(text);
      },
    },
  });

  let pollCalls = 0;
  const bridge = createFakeGitHubBridge({
    pollDeviceAuth: async () => {
      pollCalls += 1;
      if (pollCalls === 1) return { ok: true, status: 'pending' };
      if (pollCalls === 2) return { ok: true, status: 'slow_down', interval: 10 };
      return { ok: true, status: 'authorized', account: { id: 7, login: 'alice', name: 'Alice' } };
    },
  });

  try {
    const view = await mount(
      <GitHubQuickSetupCard
        bridge={bridge}
        pollIntervalOverrideMs={20}
        onOpenExternal={(url) => {
          openedUrls.push(url);
        }}
      />,
    );
    await flush();

    // Start Device Flow.
    await click(view.container.querySelector('[data-github-signin-btn]')!);
    await flush(5);

    const codeEl = view.container.querySelector('[data-github-user-code]');
    assert.equal(codeEl?.textContent, 'ABCD-1234');
    assert.ok(view.container.querySelector('[data-github-polling]'), 'live polling indicator visible');

    // Copy code button.
    const copyBtn = view.container.querySelector('[data-github-copy-code]') as HTMLButtonElement;
    await click(copyBtn);
    await flush(5);
    assert.deepEqual(copied, ['ABCD-1234']);
    assert.match(copyBtn.textContent ?? '', /Copied/);

    // Open GitHub button.
    const openBtn = view.container.querySelector('[data-github-open-url]') as HTMLButtonElement;
    await click(openBtn);
    assert.deepEqual(openedUrls, ['https://github.com/login/device?user_code=ABCD-1234']);

    // Wait for pending -> slow_down -> authorized polling to finish.
    await flush(120);
    assert.ok(pollCalls >= 3, `expected >= 3 polls, got ${pollCalls}`);
    assert.equal(view.container.querySelector('[data-github-device-flow]'), null, 'device flow closed after auth');
    assert.ok(view.container.querySelector('[data-github-account="alice"]'), 'signed-in badge shown');
    assert.ok(view.container.querySelector('[data-github-action="create-project"]'));
    assert.ok(view.container.querySelector('[data-github-action="enable-personal"]'));
    assert.ok(view.container.querySelector('[data-github-action="join-invite"]'));
  } finally {
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
  }
});

test('GitHubQuickSetupCard: Device Flow handles denial, cancellation, and sign-out cleanly', async () => {
  const bridge = createFakeGitHubBridge({
    pollDeviceAuth: async () => ({ ok: true, status: 'denied' }),
  });
  const view = await mount(<GitHubQuickSetupCard bridge={bridge} pollIntervalOverrideMs={15} />);
  await flush();

  await click(view.container.querySelector('[data-github-signin-btn]')!);
  await flush(60);

  const errEl = view.container.querySelector('[data-github-error]');
  assert.ok(errEl, 'denied error alert shown');
  assert.match(errEl.textContent ?? '', /denied/i);
  assert.equal(view.container.querySelector('[data-github-polling]'), null);

  // Cancel while pending.
  const pendingBridge = createFakeGitHubBridge({
    pollDeviceAuth: async () => ({ ok: true, status: 'pending' }),
  });
  await view.unmount();
  const view2 = await mount(<GitHubQuickSetupCard bridge={pendingBridge} pollIntervalOverrideMs={50} />);
  await flush();
  await click(view2.container.querySelector('[data-github-signin-btn]')!);
  await flush(5);
  assert.ok(view2.container.querySelector('[data-github-device-flow]'));
  await click(view2.container.querySelector('[data-github-cancel-auth]')!);
  await flush(10);
  assert.equal(view2.container.querySelector('[data-github-device-flow]'), null);
  assert.ok(view2.container.querySelector('[data-github-signin-btn]'), 'back to Sign in button');
});

// ---------------------------------------------------------------------------
// 3. GitHubQuickSetupCard: Create Private Repo, Personal Sync, Join Invite
// ---------------------------------------------------------------------------

test('GitHubQuickSetupCard: signed-in 1-click Create Private Project Repo, Enable Personal Sync, and Join Invite', async () => {
  const createdIds: string[] = [];
  const personalIds: string[] = [];
  const bridge = createFakeGitHubBridge({
    getAuthStatus: async () => ({
      ok: true,
      authenticated: true,
      account: { id: 1, login: 'alice', name: 'Alice' },
    }),
  });

  const view = await mount(
    <GitHubQuickSetupCard
      bridge={bridge}
      groupPaths={['Infra', 'Ops']}
      onProjectCreated={(id) => createdIds.push(id)}
      onPersonalSyncEnabled={(id) => personalIds.push(id)}
    />,
  );
  await flush();

  // A. Create Private Project Repo
  await click(view.container.querySelector('[data-github-action="create-project"]')!);
  await flush();
  const nameInput = view.container.querySelector('#clowder-gh-project-name') as HTMLInputElement;
  const repoInput = view.container.querySelector('#clowder-gh-repo-name') as HTMLInputElement;
  await typeInto(nameInput, 'Prod Infra');
  await flush();
  assert.equal(repoInput.value, 'prod-infra', 'auto-slugifies repo name from project name');
  await click(view.container.querySelector('[data-github-create-submit]')!);
  await flush();
  assert.equal(createdIds.length, 1);

  const registryAfterCreate = JSON.parse(window.localStorage.getItem('clowder_projects_v1')!);
  assert.equal(registryAfterCreate.projects.length, 1);
  assert.equal(registryAfterCreate.projects[0].type, 'github_repo');
  assert.equal(registryAfterCreate.projects[0].owner, 'alice');
  assert.equal(registryAfterCreate.projects[0].repo, 'prod-infra');

  // B. Enable Personal GitHub Sync (1-click, idempotent on second click)
  await click(view.container.querySelector('[data-github-action="enable-personal"]')!);
  await flush();
  assert.equal(personalIds.length, 1);
  await click(view.container.querySelector('[data-github-action="enable-personal"]')!);
  await flush();
  assert.equal(personalIds.length, 2);
  assert.equal(personalIds[0], personalIds[1], 'second click reuses existing personal repo entry');

  // C. Join with clowder:gh:1:... invite code
  await click(view.container.querySelector('[data-github-action="join-invite"]')!);
  await flush();
  const inviteField = view.container.querySelector('#clowder-gh-invite-code') as HTMLTextAreaElement;
  const validInvite = encodeGitHubInviteCode({
    owner: 'team-org',
    repo: 'ops-vault',
    projectId: 'pjoinedprojectaa',
    keyVersion: 2,
    inviteSecret: encodeBase64Url(new Uint8Array(24).fill(9)),
    role: 'write',
  });
  await typeInto(inviteField, 'clowder:gh:1:not-valid');
  await flush();
  assert.equal((view.container.querySelector('[data-github-invite-submit]') as HTMLButtonElement).disabled, true);

  await typeInto(inviteField, validInvite);
  await flush();
  const preview = view.container.querySelector('[data-github-invite-preview]');
  assert.ok(preview, 'valid invite preview rendered');
  assert.match(preview.textContent ?? '', /team-org\/ops-vault/);
  assert.match(preview.textContent ?? '', /Editor/);
  await click(view.container.querySelector('[data-github-invite-submit]')!);
  await flush();
  assert.equal(createdIds.length, 2, 'joined project emitted via onProjectCreated');

  const finalRegistry = JSON.parse(window.localStorage.getItem('clowder_projects_v1')!);
  assert.equal(finalRegistry.projects.length, 3);
  assert.equal(slugifyGitHubRepoName('My Team / Prod 2026!'), 'my-team-prod-2026');
});

test('GitHubQuickSetupCard degrades cleanly when githubRepo bridge is unavailable', async () => {
  const view = await mount(<GitHubQuickSetupCard bridge={null} />);
  await flush();
  assert.ok(view.container.querySelector('[data-github-unavailable="true"]'));
});

// ---------------------------------------------------------------------------
// 4. ProjectsTab: 3-tier onboarding, GitHub project cards & worker slots
// ---------------------------------------------------------------------------

test('ProjectsTab renders 3-tier onboarding first on fresh install and wires VPS deploy slot', async () => {
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [] }));
  const bridge = createFakeGitHubBridge();
  let deployedTriggered = false;
  const view = await mount(
    <ProjectsTab
      vault={VAULT as never}
      importDataFromString={() => {}}
      onBuildLocalPayload={() => ({}) as never}
      vaultReady
      githubBridge={bridge}
      renderVpsDeployWizard={({ open, onDeployed }) =>
        open ? (
          <div data-mock-vps-wizard="true">
            <button
              type="button"
              data-mock-vps-finish="true"
              onClick={() => {
                deployedTriggered = true;
                onDeployed?.();
              }}
            >
              Finish VPS
            </button>
          </div>
        ) : null
      }
    />,
  );
  await flush();

  assert.ok(view.container.querySelector('[data-sync-setup-wizard="true"]'), 'wizard shown on fresh install');
  // Tier 3 collapsed on first screen (no bucket clutter).
  const tier3Panel = view.container.querySelector('[data-sync-tier-content="bucket"]') as HTMLElement;
  assert.equal(tier3Panel.hidden, true);
  // Click Tier 2 VPS deploy -> opens worker #11 slot.
  await click(view.container.querySelector('[data-sync-action="deploy-vps"]')!);
  await flush();
  assert.ok(view.container.querySelector('[data-mock-vps-wizard="true"]'));
  await click(view.container.querySelector('[data-mock-vps-finish="true"]')!);
  await flush();
  assert.equal(deployedTriggered, true);
  assert.equal(view.container.querySelector('[data-mock-vps-wizard="true"]'), null);
});

test('ProjectsTab renders GitHub, Server, and Bucket project cards and mounts GitHubProjectSettings & categories slots', async () => {
  const GH_ID = 'pgithubproject22';
  const SRV_ID = 'pserverproject33';
  const BKT_ID = 'pbucketproject44';
  window.localStorage.setItem(
    'clowder_projects_v1',
    JSON.stringify({
      v: 1,
      projects: [
        {
          id: GH_ID,
          uid: GH_ID,
          type: 'github_repo',
          kind: 'github_repo',
          name: 'Ops GitHub Vault',
          createdAt: 1,
          owner: 'acme-corp',
          repo: 'clowder-ops',
          branch: 'main',
          githubLogin: 'alice',
          role: 'read',
          keyVersion: 3,
          projectId: GH_ID,
          isPersonal: false,
        },
        {
          id: SRV_ID,
          uid: SRV_ID,
          type: 'server',
          name: 'VPS Team',
          createdAt: 2,
          server: { serverId: 'sabcdefghijklmno', projectId: 'a'.repeat(32), role: 'editor' },
        },
        {
          id: BKT_ID,
          uid: BKT_ID,
          type: 'bucket',
          name: 'Legacy B2',
          fileName: `clowder-project-${BKT_ID}.json`,
          createdAt: 3,
        },
      ],
    }),
  );
  window.localStorage.setItem(
    `clowder_project_local_v1:${GH_ID}::github_problem_v1`,
    JSON.stringify({ reason: 'decrypt_failed', at: 1 }),
  );

  const slotCalls: Array<{ id: string; syncOnOpen: boolean; hasCategories: boolean }> = [];
  const view = await mount(
    <ProjectsTab
      vault={VAULT as never}
      importDataFromString={() => {}}
      onBuildLocalPayload={() => ({}) as never}
      vaultReady
      githubBridge={createFakeGitHubBridge()}
      renderProjectCategories={(project) => <div data-mock-categories={project.id}>Categories</div>}
      renderGitHubProjectSettings={(slotProps) => {
        slotCalls.push({
          id: slotProps.projectId,
          syncOnOpen: slotProps.syncOnOpen,
          hasCategories: Boolean(slotProps.categoriesSection),
        });
        return (
          <div data-mock-gh-settings={slotProps.projectId}>
            {slotProps.project.owner}/{slotProps.project.repo}
            {slotProps.categoriesSection}
          </div>
        );
      }}
    />,
  );
  await flush();

  const cards = [...view.container.querySelectorAll('[data-project-id]')];
  assert.deepEqual(
    cards.map((c) => [c.getAttribute('data-project-id'), c.getAttribute('data-project-type')]),
    [
      [GH_ID, 'github_repo'],
      [SRV_ID, 'server'],
      [BKT_ID, 'bucket'],
    ],
  );
  const ghCard = cards[0];
  assert.match(ghCard.textContent ?? '', /acme-corp\/clowder-ops/);
  assert.match(ghCard.textContent ?? '', /View Only/);
  assert.ok(ghCard.querySelector('[data-github-problem]'), 'shows GitHub problem indicator');

  // Open GitHub project -> mounts worker #10 slot + worker #12 categoriesSection.
  const openBtn = [...ghCard.querySelectorAll('button')].find((b) => b.textContent?.trim() === en['projects.list.open'])!;
  await click(openBtn);
  await flush();
  assert.ok(view.container.querySelector(`[data-mock-gh-settings="${GH_ID}"]`));
  assert.ok(view.container.querySelector(`[data-mock-categories="${GH_ID}"]`));
  assert.deepEqual(slotCalls.at(-1), { id: GH_ID, syncOnOpen: false, hasCategories: true });

  // Back button returns to list.
  const backBtn = [...view.container.querySelectorAll('button')].find((b) => b.textContent?.trim() === en['projects.page.back'])!;
  await click(backBtn);
  await flush();
  assert.equal(view.container.querySelectorAll('[data-project-id]').length, 3);
});

test('ProjectsTab default GitHubProjectSettings wires View Only banner, ProjectSyncCategoriesPanel persistence, Leave confirmation, and default VpsDeployWizard modal', async () => {
  const GH_ID = 'pgithubviewer555';
  window.localStorage.setItem(
    'clowder_projects_v1',
    JSON.stringify({
      v: 1,
      projects: [
        {
          id: GH_ID,
          uid: GH_ID,
          type: 'github_repo',
          kind: 'github_repo',
          name: 'Read-Only Repo',
          createdAt: 1,
          owner: 'acme',
          repo: 'readonly-vault',
          branch: 'main',
          githubLogin: 'bob',
          role: 'read',
          keyVersion: 1,
          projectId: GH_ID,
        },
      ],
    }),
  );

  const view = await mount(
    <ProjectsTab
      vault={VAULT as never}
      importDataFromString={() => {}}
      onBuildLocalPayload={() => ({}) as never}
      vaultReady
      githubBridge={createFakeGitHubBridge()}
    />,
  );
  await flush();

  // Clicking Tier 2 deploy button opens the default VpsDeployWizard modal.
  await click(view.container.querySelector('[data-sync-action="deploy-vps"]')!);
  await flush();
  const vpsDialog = window.document.querySelector('[role="dialog"]');
  assert.ok(vpsDialog, 'default VpsDeployWizard modal opens');
  assert.match(vpsDialog.textContent ?? '', /Deploy Clowder Server on a VPS/);
  const closeVpsBtn = [...vpsDialog.querySelectorAll('button')].find((b) => /Cancel/.test(b.textContent ?? ''));
  if (closeVpsBtn) {
    await click(closeVpsBtn);
    await flush();
  }

  // Open GitHub project -> mounts real GitHubProjectSettings + ProjectSyncCategoriesPanel by default.
  const ghCard = view.container.querySelector(`[data-project-id="${GH_ID}"]`)!;
  const openBtn = [...ghCard.querySelectorAll('button')].find((b) => b.textContent?.trim() === en['projects.list.open'])!;
  await click(openBtn);
  await flush();

  const page = view.container.querySelector(`[data-github-project-page="${GH_ID}"]`)!;
  assert.ok(page);
  assert.ok(page.querySelector(`[data-github-project-settings="${GH_ID}"]`), 'default GitHubProjectSettings mounted');
  assert.ok(page.querySelector('[data-github-viewer-banner]'), 'View Only banner rendered');
  assert.match(page.textContent ?? '', /View Only/);

  // ProjectSyncCategoriesPanel is wired to withClowderProjectSyncCategories and persists toggles.
  const catPanel = page.querySelector('[data-project-sync-categories-panel]');
  assert.ok(catPanel, 'default ProjectSyncCategoriesPanel mounted');
  const notesSwitch = catPanel.querySelector('[data-sync-category-toggle="notes"]') as HTMLButtonElement;
  assert.ok(notesSwitch, 'notes toggle rendered');
  await click(notesSwitch);
  await flush();
  const afterToggle = JSON.parse(window.localStorage.getItem('clowder_projects_v1')!);
  assert.equal(afterToggle.projects[0].syncCategories.notes, false, 'category toggle persisted to registry');

  // Leave / Disconnect Project opens confirmation dialog and disconnects safely on confirm.
  const leaveTrigger = page.querySelector('[data-github-leave-trigger]') as HTMLButtonElement;
  assert.ok(leaveTrigger);
  await click(leaveTrigger);
  await flush();
  const confirmDialog = window.document.querySelector('[role="dialog"]')!;
  assert.ok(confirmDialog, 'leave confirmation dialog opened');
  const confirmBtn = [...confirmDialog.querySelectorAll('button')].find((b) => /Leave \/ Disconnect/.test(b.textContent ?? ''))!;
  await click(confirmBtn);
  await flush();
  const registry = JSON.parse(window.localStorage.getItem('clowder_projects_v1')!);
  assert.deepEqual(registry.left, [GH_ID]);
  assert.equal(registry.projects.length, 0);
});

// ---------------------------------------------------------------------------
// 5. TeamSyncButton: 3 project types, tooltip, and unconfigured wizard jump
// ---------------------------------------------------------------------------

test('TeamSyncButton opens Settings -> Projects directly to 3-tier wizard when nothing is configured', async () => {
  let settingsOpened = 0;
  let syncRequests = 0;
  const onSync = () => {
    syncRequests += 1;
  };
  window.addEventListener(TEAM_SYNC_NOW_EVENT, onSync);
  try {
    const view = await mount(<TeamSyncButton onOpenSettings={() => { settingsOpened += 1; }} />);
    await flush();
    const btn = view.container.querySelector('[data-clowder-team-button]') as HTMLButtonElement;
    assert.equal(btn.getAttribute('data-configured'), 'false');
    assert.equal(btn.getAttribute('data-provider-kinds'), '');
    assert.match(btn.getAttribute('aria-label') ?? '', /Set up Sync/);

    await click(btn);
    await flush();
    assert.equal(settingsOpened, 1, 'opens Settings directly');
    assert.equal(syncRequests, 0, 'does not trigger failing sync round when nothing is configured');
    const focus = takePendingSettingsFocus(window.localStorage);
    assert.deepEqual(focus, { tab: 'sync', syncSubTab: 'team', anchorId: 'sync-team' });
  } finally {
    window.removeEventListener(TEAM_SYNC_NOW_EVENT, onSync);
  }
});

test('TeamSyncButton reflects & triggers sync across all 3 project types with status/role summary and GitHub attention mark', async () => {
  const GH_ID = 'pgithubcat222222';
  const SRV_ID = 'pservercat333333';
  const BKT_ID = 'pbucketcat444444';
  window.localStorage.setItem(
    'clowder_projects_v1',
    JSON.stringify({
      v: 1,
      projects: [
        { id: BKT_ID, uid: BKT_ID, type: 'bucket', name: 'Bucket Proj', fileName: `clowder-project-${BKT_ID}.json`, createdAt: 1 },
        { id: SRV_ID, uid: SRV_ID, type: 'server', name: 'Server Proj', createdAt: 2, server: { serverId: 'sabcdefghijklmno', projectId: 'b'.repeat(32), role: 'editor' } },
        {
          id: GH_ID,
          uid: GH_ID,
          type: 'github_repo',
          kind: 'github_repo',
          name: 'GitHub Proj',
          createdAt: 3,
          owner: 'alice',
          repo: 'clowder-team',
          branch: 'main',
          githubLogin: 'alice',
          role: 'admin',
          keyVersion: 1,
        },
      ],
    }),
  );

  // Summary sorts by provider priority: github_repo -> server -> bucket.
  const summary = readToolbarSyncSummary();
  assert.deepEqual(
    summary.map((s) => [s.id, s.provider, s.role]),
    [
      [GH_ID, 'github_repo', 'owner'],
      [SRV_ID, 'server', 'editor'],
      [BKT_ID, 'bucket', undefined],
    ],
  );

  const dummyT = (key: string) => key;
  assert.equal(describeToolbarProjectTooltip(dummyT, summary[0]), 'GitHub Proj · GitHub · Lead');
  assert.equal(describeToolbarProjectTooltip(dummyT, summary[1]), 'Server Proj · VPS Server · Editor');
  assert.equal(describeToolbarProjectTooltip(dummyT, summary[2]), 'Bucket Proj · Cloud Bucket');

  let settingsOpened = 0;
  let syncRequests = 0;
  const onSync = () => {
    syncRequests += 1;
  };
  window.addEventListener(TEAM_SYNC_NOW_EVENT, onSync);
  try {
    const view = await mount(<TeamSyncButton onOpenSettings={() => { settingsOpened += 1; }} />);
    await flush();
    const btn = view.container.querySelector('[data-clowder-team-button]') as HTMLButtonElement;
    assert.equal(btn.getAttribute('data-configured'), 'true');
    assert.equal(btn.getAttribute('data-provider-kinds'), 'github_repo,server,bucket');
    assert.equal(btn.getAttribute('data-attention'), null);

    // Click triggers sync across all configured project types.
    await click(btn);
    assert.equal(syncRequests, 1);
    assert.equal(settingsOpened, 0);

    // Syncing -> ok state transitions.
    await act(async () => reportTeamSyncState({ phase: 'syncing' }));
    assert.equal(btn.getAttribute('data-state'), 'syncing');
    await act(async () => reportTeamSyncState({ phase: 'ok' }));
    assert.equal(btn.getAttribute('data-state'), 'ok');

    // A GitHub project problem turns on the amber attention indicator.
    window.localStorage.setItem(
      `clowder_project_local_v1:${GH_ID}::github_problem_v1`,
      JSON.stringify({ reason: 'project_key_changed', at: 1 }),
    );
    await act(async () => {
      window.dispatchEvent(new window.StorageEvent('storage'));
    });
    await flush();
    assert.equal(btn.getAttribute('data-attention'), 'answer');
    assert.ok(view.container.querySelector('[data-clowder-team-attention="true"]'));
  } finally {
    window.removeEventListener(TEAM_SYNC_NOW_EVENT, onSync);
  }
});

// ---------------------------------------------------------------------------
// 6. Clowder k4 layout invariants (820px / 1100px narrow-pane safety)
// ---------------------------------------------------------------------------

test('k4 layout invariants: long names wrap cleanly and all onboarding action buttons use h-auto whitespace-normal inside flex-wrap', async () => {
  const longName = `UltraLongProjectName_${'x'.repeat(85)}`;
  const longRepo = `ultra-long-repository-${'y'.repeat(60)}`;
  const GH_ID = 'pgithubkfour7777';
  window.localStorage.setItem(
    'clowder_projects_v1',
    JSON.stringify({
      v: 1,
      projects: [
        {
          id: GH_ID,
          uid: GH_ID,
          type: 'github_repo',
          kind: 'github_repo',
          name: longName,
          createdAt: 1,
          owner: 'organization-with-a-very-long-name',
          repo: longRepo,
          branch: 'main',
          githubLogin: 'alice-long-username',
          role: 'admin',
          keyVersion: 1,
        },
      ],
    }),
  );

  const view = await mount(
    <ProjectsTab
      vault={VAULT as never}
      importDataFromString={() => {}}
      onBuildLocalPayload={() => ({}) as never}
      vaultReady
      githubBridge={createFakeGitHubBridge()}
    />,
  );
  await flush();

  const card = view.container.querySelector(`[data-project-id="${GH_ID}"]`)!;
  const titleSpan = card.querySelector(`[title="${longName}"]`)!;
  assert.match(titleSpan.className, /\[overflow-wrap:anywhere\]/);
  assert.match(titleSpan.className, /\bmin-w-0\b/);

  const repoDd = [...card.querySelectorAll('dd')].find((el) => el.textContent?.includes(longRepo))!;
  assert.match(repoDd.className, /\[overflow-wrap:anywhere\]/);
  assert.match(repoDd.className, /\bmin-w-0\b/);

  // Every button inside the 3-tier SyncSetupWizard obeys h-auto + whitespace-normal.
  const wizard = view.container.querySelector('[data-sync-setup-wizard="true"]')!;
  const wizardButtons = [...wizard.querySelectorAll('button')];
  assert.ok(wizardButtons.length >= 4);
  for (const button of wizardButtons) {
    assert.match(button.className, /\bh-auto\b/, `button "${button.textContent}" missing h-auto`);
    assert.match(button.className, /\bwhitespace-normal\b/, `button "${button.textContent}" missing whitespace-normal`);
  }

  // No deprecated break-words in the wizard markup.
  assert.doesNotMatch(wizard.innerHTML, /\bbreak-words\b/);
});

test('GitHubQuickSetupCard: shows OAuth scope transparency note and supports Fine-grained PAT + 1-repo connect', async () => {
  assert.deepEqual(parseGitHubRepoTarget('alice/my-vault'), { owner: 'alice', repo: 'my-vault' });
  assert.deepEqual(parseGitHubRepoTarget('https://github.com/alice/my-vault.git'), { owner: 'alice', repo: 'my-vault' });
  assert.deepEqual(parseGitHubRepoTarget('my-vault', 'alice'), { owner: 'alice', repo: 'my-vault' });
  assert.equal(parseGitHubRepoTarget('bad/repo/extra'), null);

  let receivedToken = '';
  let createdRecord: { owner: string; repo: string } | null = null;
  const bridge = createFakeGitHubBridge({
    signInWithToken: async ({ token }) => {
      receivedToken = token;
      return {
        ok: true,
        account: { id: 42, login: 'alice', name: 'Alice Dev' },
        authMethod: 'pat',
      };
    },
  });

  const view = await mount(
    <GitHubQuickSetupCard
      bridge={bridge}
      onProjectCreated={(_id, record) => {
        createdRecord = { owner: record.owner, repo: record.repo };
      }}
    />,
  );
  await flush();

  const note = view.container.querySelector('[data-github-oauth-note="true"]');
  assert.ok(note?.textContent?.includes('Fine-grained PAT'));

  await click(view.container.querySelector('[data-github-pat-toggle="true"]')!);
  const tokenInput = view.container.querySelector<HTMLInputElement>('[data-github-pat-input="true"]')!;
  const repoInput = view.container.querySelector<HTMLInputElement>('[data-github-pat-repo-input="true"]')!;
  assert.equal(tokenInput.type, 'password');

  await typeInto(tokenInput, 'github_pat_single_repo_secret');
  await typeInto(repoInput, 'alice/only-clowder');
  await click(view.container.querySelector('[data-github-pat-submit="true"]')!);
  await flush();

  assert.equal(receivedToken, 'github_pat_single_repo_secret');
  assert.deepEqual(createdRecord, { owner: 'alice', repo: 'only-clowder' });
  const accountBadge = view.container.querySelector('[data-github-account="alice"]');
  assert.equal(accountBadge?.getAttribute('data-github-auth-method'), 'pat');
});

test('GitHubQuickSetupCard: Connect Existing Private Repo refuses public repos and already-initialized vaults', async () => {
  const publicBridge = createFakeGitHubBridge({
    getAuthStatus: async () => ({
      ok: true,
      authenticated: true,
      account: { id: 42, login: 'alice' },
      authMethod: 'pat',
    }),
    getRepoInfo: async ({ owner, repo }) => ({
      ok: true,
      repo: {
        id: 2001,
        owner,
        repo,
        fullName: `${owner}/${repo}`,
        private: false,
        defaultBranch: 'main',
        htmlUrl: `https://github.com/${owner}/${repo}`,
        role: 'admin',
        clowderRole: 'owner',
      },
    }),
  });

  const view1 = await mount(<GitHubQuickSetupCard bridge={publicBridge} />);
  await flush();
  await click(view1.container.querySelector('[data-github-action="connect-existing"]')!);
  await typeInto(view1.container.querySelector<HTMLInputElement>('[data-github-existing-repo-input="true"]')!, 'alice/public-repo');
  await click(view1.container.querySelector('[data-github-existing-submit="true"]')!);
  await flush();
  assert.match(view1.container.querySelector('[data-github-error="true"]')?.textContent ?? '', /public/i);

  const existingVaultBridge = createFakeGitHubBridge({
    getAuthStatus: async () => ({
      ok: true,
      authenticated: true,
      account: { id: 42, login: 'alice' },
      authMethod: 'pat',
    }),
    getFile: async ({ path }) => ({
      ok: true,
      exists: path === '.clowder/meta.enc',
      path,
      sha: 'abc1234',
      content: '{}',
      encoding: 'utf8',
      size: 2,
    }),
  });

  const view2 = await mount(<GitHubQuickSetupCard bridge={existingVaultBridge} />);
  await flush();
  await click(view2.container.querySelector('[data-github-action="connect-existing"]')!);
  await typeInto(view2.container.querySelector<HTMLInputElement>('[data-github-existing-repo-input="true"]')!, 'alice/already-encrypted');
  await click(view2.container.querySelector('[data-github-existing-submit="true"]')!);
  await flush();
  assert.match(view2.container.querySelector('[data-github-error="true"]')?.textContent ?? '', /invite code/i);
});

test('GitHubQuickSetupCard: bootstraps meta/members/key_wrap, passes ref:branch, fails closed on metaCheck error, promotes Connect Existing for PAT, and joins existing personal vault on 2nd device', async () => {
  // 1. PAT sign-in promotes Connect Existing Private Repo as primary and demotes Create Private Project Repo
  const getFileCalls: Array<Record<string, unknown>> = [];
  let initCalledOnError = 0;
  const failClosedBridge = createFakeGitHubBridge({
    getAuthStatus: async () => ({
      ok: true,
      authenticated: true,
      account: { id: 42, login: 'alice', name: 'Alice Dev' },
      authMethod: 'pat',
    }),
    getRepoInfo: async ({ owner, repo }) => ({
      ok: true,
      repo: {
        id: 3001,
        owner,
        repo,
        fullName: `${owner}/${repo}`,
        private: true,
        defaultBranch: 'trunk',
        htmlUrl: `https://github.com/${owner}/${repo}`,
        role: 'admin',
      },
    }),
    getFile: async (input) => {
      getFileCalls.push({ ...input });
      return { ok: false, error: { code: 'forbidden', status: 403, message: 'PAT lacks contents scope' } };
    },
    initProjectKey: async () => {
      initCalledOnError += 1;
      return { ok: false, error: { code: 'unknown' } };
    },
  });

  const viewPat = await mount(<GitHubQuickSetupCard bridge={failClosedBridge} />);
  await flush();

  const createBtn = viewPat.container.querySelector('[data-github-action="create-project"]') as HTMLButtonElement;
  const connectBtn = viewPat.container.querySelector('[data-github-action="connect-existing"]') as HTMLButtonElement;
  assert.match(connectBtn.className, /\bbg-primary\b/, 'PAT promotes Connect Existing to primary variant');
  assert.doesNotMatch(createBtn.className, /\bbg-primary\b/, 'PAT demotes Create Private Repo from primary variant');

  // Connect Existing passes ref: "trunk" and fails closed on metaCheck.ok === false (never calls initProjectKey!)
  await click(connectBtn);
  await typeInto(viewPat.container.querySelector<HTMLInputElement>('[data-github-existing-repo-input="true"]')!, 'alice/pat-repo');
  await click(viewPat.container.querySelector('[data-github-existing-submit="true"]')!);
  await flush();

  assert.equal(getFileCalls.length, 1);
  assert.equal(getFileCalls[0].ref, 'trunk', 'must pass ref: branch instead of branch');
  assert.equal('branch' in getFileCalls[0], false);
  assert.equal(initCalledOnError, 0, 'must fail closed and NOT call initProjectKey when metaCheck fails');
  assert.match(viewPat.container.querySelector('[data-github-error="true"]')?.textContent ?? '', /PAT lacks contents scope/);
  await viewPat.unmount();

  // 2. Successful Connect Existing bootstraps .clowder/meta.enc (with valid ownerSignPub), .clowder/members.json, and .clowder/key_wraps/alice.enc
  const files = new Map<string, { sha: string; content: string }>();
  const bootstrapBridge = createFakeGitHubBridge(
    {
      getAuthStatus: async () => ({
        ok: true,
        authenticated: true,
        account: { id: 42, login: 'alice', name: 'Alice Dev' },
        authMethod: 'pat',
      }),
    },
    files,
  );
  const viewBoot = await mount(<GitHubQuickSetupCard bridge={bootstrapBridge} />);
  await flush();
  await click(viewBoot.container.querySelector('[data-github-action="connect-existing"]')!);
  await typeInto(viewBoot.container.querySelector<HTMLInputElement>('[data-github-existing-repo-input="true"]')!, 'alice/fresh-pat-vault');
  await click(viewBoot.container.querySelector('[data-github-existing-submit="true"]')!);
  await flush();

  assert.ok(files.has('alice/fresh-pat-vault:.clowder/meta.enc'), 'meta.enc must be bootstrapped');
  assert.ok(files.has('alice/fresh-pat-vault:.clowder/members.json'), 'members.json must be bootstrapped');
  assert.ok(files.has('alice/fresh-pat-vault:.clowder/key_wraps/alice.enc'), 'key wrap for owner must be bootstrapped');
  const metaEnv = JSON.parse(files.get('alice/fresh-pat-vault:.clowder/meta.enc')!.content);
  const metaPlain = JSON.parse(Buffer.from(metaEnv.ciphertext, 'base64url').toString('utf8'));
  assert.ok(metaPlain.owners?.[0]?.signPub && metaPlain.owners[0].signPub.length > 0, 'ownerSignPub must be non-empty');
  await viewBoot.unmount();
  window.localStorage.clear();

  // 3. Enable Personal Sync on 2nd device detects existing .clowder/meta.enc, adopts spaceId & keyVersion, uses projectId='personal', and skips initProjectKey
  const EXISTING_SPACE_ID = 'ppersonalspaceaa';
  const personalMetaPlain = {
    v: 1,
    projectId: 'personal',
    spaceId: EXISTING_SPACE_ID,
    projectName: 'Alice Personal Vault',
    keyVersion: 3,
    owners: [{ githubLogin: 'alice', signPub: encodeBase64Url(new Uint8Array(32).fill(2)) }],
    createdAt: 1,
    updatedAt: 2,
    updatedBy: 'alice',
    mode: 'personal',
  };
  const personalMetaEnv = {
    v: 1,
    projectId: 'personal',
    keyVersion: 3,
    alg: 'AES-256-GCM',
    iv: encodeBase64Url(new Uint8Array(12).fill(7)),
    ciphertext: encodeBase64Url(new TextEncoder().encode(JSON.stringify(personalMetaPlain))),
    updatedBy: 'alice',
    updatedAt: 2,
  };
  const secondDeviceFiles = new Map<string, { sha: string; content: string }>([
    ['.clowder/meta.enc', { sha: 'existing-meta-sha', content: JSON.stringify(personalMetaEnv) }],
  ]);
  let personalInitCalls = 0;
  let joinedPersonalRecord: { id: string; projectId?: string; keyVersion: number } | null = null;
  const secondDeviceBridge = createFakeGitHubBridge(
    {
      getAuthStatus: async () => ({
        ok: true,
        authenticated: true,
        account: { id: 42, login: 'alice', name: 'Alice Dev' },
      }),
      initProjectKey: async () => {
        personalInitCalls += 1;
        return { ok: false, error: { code: 'unknown' } };
      },
    },
    secondDeviceFiles,
  );

  const view2nd = await mount(
    <GitHubQuickSetupCard
      bridge={secondDeviceBridge}
      onPersonalSyncEnabled={(_id, rec) => {
        joinedPersonalRecord = { id: rec.id, projectId: rec.projectId, keyVersion: rec.keyVersion };
      }}
    />,
  );
  await flush();
  await click(view2nd.container.querySelector('[data-github-action="enable-personal"]')!);
  await flush();

  assert.equal(personalInitCalls, 0, '2nd-device personal join must NOT call initProjectKey');
  assert.deepEqual(joinedPersonalRecord, { id: EXISTING_SPACE_ID, projectId: 'personal', keyVersion: 3 });
});

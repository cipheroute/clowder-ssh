/**
 * Clowder v2 (Wave 2): component & unit tests for VpsDeployWizard and the
 * ServerProjectSettings trigger hook.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  pretendToBeVisual: true,
  url: 'http://localhost',
  resources: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Clowder/2.0.0' },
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
  'DocumentFragment', 'HTMLDivElement', 'HTMLSpanElement', 'HTMLInputElement',
  'HTMLTextAreaElement', 'HTMLSelectElement', 'Text', 'Range', 'Selection',
  'HTMLElement', 'HTMLButtonElement', 'Element', 'SVGElement', 'Node',
  'NodeFilter', 'MutationObserver', 'CustomEvent', 'DOMRect', 'Event',
  'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'PointerEvent', 'InputEvent',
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

const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('../application/i18n/I18nProvider.tsx');
const { TooltipProvider } = await import('./ui/tooltip.tsx');
const { ToastProvider } = await import('./ui/toast.tsx');
const { serverAccountsStore } = await import('../application/state/clowderServer/serverAccountsStore.ts');
const {
  VpsDeployWizard,
  VpsDeployWizardPanel,
  VPS_DEPLOY_I18N_FALLBACKS,
  computeSslipPreview,
  isPrivateIpv4,
  isSshDeployableHost,
  isValidCustomDomain,
  resolveVaultHostTarget,
} = await import('./projects/VpsDeployWizard.tsx');
const { ServerProjectSettings } = await import('./projects/ServerProjectSettings.tsx');

import type { Host, Identity, SSHKey } from '../domain/models';
import type {
  NetcattyVpsDeployBridge,
  VpsDeployCompleteInfo,
  VpsDeployConfig,
  VpsDeployDoctorInfo,
  VpsDeployEvent,
  VpsDeployPreflightInfo,
  VpsDeployResult,
  VpsDeployTarget,
} from '../types/global/netcatty-bridge-vps-deploy';

const SAMPLE_HOSTS: Host[] = [
  {
    id: 'host-eu-1',
    label: 'Hetzner EU VPS',
    hostname: '203.0.113.42',
    port: 2222,
    username: 'root',
    group: 'Infra',
    tags: [],
    os: 'linux',
    authMethod: 'key',
    identityFileId: 'key-1',
  },
  {
    id: 'host-us-2',
    label: 'DigitalOcean Ubuntu',
    hostname: '198.51.100.7',
    port: 22,
    username: 'ubuntu',
    group: 'Team',
    tags: [],
    os: 'linux',
    identityId: 'id-1',
  },
  {
    id: 'host-serial-ignore',
    label: 'USB Serial',
    hostname: '/dev/ttyUSB0',
    username: '',
    tags: [],
    os: 'linux',
    protocol: 'serial',
  },
];

const SAMPLE_KEYS: SSHKey[] = [
  {
    id: 'key-1',
    label: 'Prod ed25519',
    type: 'ED25519',
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nTESTKEY\n-----END OPENSSH PRIVATE KEY-----',
    passphrase: 'secret-passphrase',
    source: 'imported',
    category: 'key',
    created: 1,
  },
];

const SAMPLE_IDENTITIES: Identity[] = [
  {
    id: 'id-1',
    label: 'Ubuntu sudo user',
    username: 'deploy',
    authMethod: 'password',
    password: 'ssh-password-123',
    created: 1,
  },
];

const BASE_PREFLIGHT: VpsDeployPreflightInfo = {
  reachable: true,
  osId: 'ubuntu',
  osVersion: '24.04',
  osPrettyName: 'Ubuntu 24.04.1 LTS',
  osSupported: true,
  arch: 'amd64',
  archSupported: true,
  hasSystemd: true,
  isRoot: true,
  hasSudo: true,
  sudoRequiresPassword: false,
  publicIp: '203.0.113.42',
  suggestedSslipDomain: '203-0-113-42.sslip.io',
  ports: {
    http80: { port: 80, inUse: false },
    https443: { port: 443, inUse: false },
  },
  alreadyInstalled: false,
  warnings: [],
  blockers: [],
};

const flush = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 10));
});

const mounted = new Set<() => Promise<void>>();
const copiedTexts: string[] = [];

test.beforeEach(() => {
  copiedTexts.length = 0;
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copiedTexts.push(text);
      },
    },
  });
});

test.afterEach(async () => {
  for (const unmount of [...mounted]) await unmount();
  window.localStorage.clear();
  delete (window as unknown as { netcatty?: unknown }).netcatty;
});

function createFakeVpsBridge(overrides?: Partial<{
  preflight: (target: VpsDeployTarget) => Promise<VpsDeployResult<VpsDeployPreflightInfo>>;
  deploy: (config: VpsDeployConfig) => Promise<VpsDeployResult<VpsDeployCompleteInfo>>;
  cancel: (deployId: string) => Promise<VpsDeployResult<{ cancelled: boolean }>>;
  doctor: (target: VpsDeployTarget) => Promise<VpsDeployResult<VpsDeployDoctorInfo>>;
}>) {
  const preflightCalls: VpsDeployTarget[] = [];
  const deployCalls: VpsDeployConfig[] = [];
  const cancelCalls: string[] = [];
  const doctorCalls: VpsDeployTarget[] = [];
  const listeners = new Set<(event: VpsDeployEvent) => void>();

  const vpsDeploy: NetcattyVpsDeployBridge = {
    preflight: async (target) => {
      preflightCalls.push(target);
      if (overrides?.preflight) return overrides.preflight(target);
      return { ok: true, ...BASE_PREFLIGHT };
    },
    deploy: async (config) => {
      deployCalls.push(config);
      if (overrides?.deploy) return overrides.deploy(config);
      return {
        ok: true,
        deployId: config.deployId ?? 'd1',
        alreadyInstalled: false,
        serverUrl: 'https://203-0-113-42.sslip.io',
        domain: '203-0-113-42.sslip.io',
        version: '0.4.0',
        setupCode: 'SetupTokenAbcDef1234567890',
      };
    },
    cancel: async (deployId) => {
      cancelCalls.push(deployId);
      if (overrides?.cancel) return overrides.cancel(deployId);
      return { ok: true, cancelled: true };
    },
    status: async () => ({
      ok: true,
      installed: false,
      version: null,
      domain: null,
      url: null,
      listen: null,
      healthy: false,
      setupCodeReady: false,
    }),
    doctor: async (target) => {
      doctorCalls.push(target);
      if (overrides?.doctor) return overrides.doctor(target);
      return {
        ok: true,
        installed: true,
        healthy: true,
        version: '0.4.0',
        domain: '203-0-113-42.sslip.io',
        url: 'https://203-0-113-42.sslip.io',
        listen: '127.0.0.1:8787',
        setupCodeReady: false,
        summary: { ok: 4, warn: 1, fail: 0, skip: 0 },
        checks: [
          { check: 'systemd', level: 'ok', message: 'clowder-server.service is active' },
          { check: 'https', level: 'ok', message: 'TLS certificate valid for 82 days' },
          { check: 'firewall', level: 'warn', message: 'ufw status could not be checked without root' },
        ],
      };
    },
    onProgress: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };

  const emitProgress = async (event: VpsDeployEvent) => {
    await act(async () => {
      for (const listener of [...listeners]) listener(event);
    });
    await flush();
  };

  return { vpsDeploy, preflightCalls, deployCalls, cancelCalls, doctorCalls, listeners, emitProgress };
}

async function mountNode(bridge: Record<string, unknown> | undefined, element: React.ReactNode) {
  if (bridge !== undefined) {
    (window as unknown as { netcatty?: unknown }).netcatty = bridge;
  } else {
    delete (window as unknown as { netcatty?: unknown }).netcatty;
  }
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nProvider locale="en">
        <ToastProvider>
          <TooltipProvider>{element}</TooltipProvider>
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
  return { container, unmount };
}

const click = async (el: Element | null) => {
  assert.ok(el, 'expected element to click');
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
};

const typeInto = async (el: Element | null, value: string) => {
  assert.ok(el, 'expected input element');
  const input = el as HTMLInputElement | HTMLTextAreaElement;
  await act(async () => {
    const proto = input.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  await flush();
};

// --- 1. Pure helpers --------------------------------------------------------

test('pure helpers validate SSH hosts, sslip preview, private IPv4, custom domains, and vault targets', () => {
  assert.equal(isSshDeployableHost(SAMPLE_HOSTS[0]), true);
  assert.equal(isSshDeployableHost(SAMPLE_HOSTS[2]), false, 'serial host excluded');

  assert.equal(computeSslipPreview('203.0.113.42'), '203-0-113-42.sslip.io');
  assert.equal(computeSslipPreview('203.0.113.42', 'custom-1-2-3-4.sslip.io'), 'custom-1-2-3-4.sslip.io');
  assert.equal(computeSslipPreview('vps.example.com'), null);

  assert.equal(isPrivateIpv4('10.0.0.5'), true);
  assert.equal(isPrivateIpv4('192.168.1.10'), true);
  assert.equal(isPrivateIpv4('172.16.0.1'), true);
  assert.equal(isPrivateIpv4('127.0.0.1'), true);
  assert.equal(isPrivateIpv4('100.64.1.2'), true);
  assert.equal(isPrivateIpv4('203.0.113.42'), false);
  assert.equal(isPrivateIpv4('172.32.0.1'), false);

  assert.equal(isValidCustomDomain('sync.example.com'), true);
  assert.equal(isValidCustomDomain('sub.a-1.example.co.uk'), true);
  assert.equal(isValidCustomDomain('https://sync.example.com'), false);
  assert.equal(isValidCustomDomain('localhost'), false);
  assert.equal(isValidCustomDomain('-bad.example.com'), false);
  assert.equal(isValidCustomDomain('bad host.com'), false);

  const keyTarget = resolveVaultHostTarget(SAMPLE_HOSTS[0], { keys: SAMPLE_KEYS, identities: SAMPLE_IDENTITIES });
  assert.deepEqual(keyTarget, {
    mode: 'vault_host',
    hostId: 'host-eu-1',
    host: '203.0.113.42',
    port: 2222,
    username: 'root',
    authMethod: 'key',
    privateKey: SAMPLE_KEYS[0].privateKey,
    passphrase: 'secret-passphrase',
  });

  const identityTarget = resolveVaultHostTarget(SAMPLE_HOSTS[1], {
    keys: SAMPLE_KEYS,
    identities: SAMPLE_IDENTITIES,
    sudoPassword: 'sudo-secret',
  });
  assert.equal(identityTarget.username, 'deploy');
  assert.equal(identityTarget.authMethod, 'password');
  assert.equal(identityTarget.password, 'ssh-password-123');
  assert.equal(identityTarget.sudoPassword, 'sudo-secret');
});

// --- 2. Vault host pick vs Manual VPS target --------------------------------

test('vault host pick resolves SSH target & sslip preview; switching to manual target sends direct SSH config', async () => {
  const { vpsDeploy, preflightCalls, deployCalls } = createFakeVpsBridge();
  const { container } = await mountNode(
    { vpsDeploy },
    <VpsDeployWizardPanel hosts={SAMPLE_HOSTS} keys={SAMPLE_KEYS} identities={SAMPLE_IDENTITIES} />,
  );

  // Only the 2 SSH hosts are shown (serial host excluded)
  assert.equal(container.querySelectorAll('[data-vps-vault-host]').length, 2);
  assert.match(container.querySelector('[data-vps-sslip-preview]')?.textContent ?? '', /203-0-113-42\.sslip\.io/);

  // Pick second vault host (non-root identity -> reveals sudo password input)
  await click(container.querySelector('[data-vps-vault-host="host-us-2"]'));
  assert.match(container.querySelector('[data-vps-sslip-preview]')?.textContent ?? '', /198-51-100-7\.sslip\.io/);
  assert.ok(container.querySelector('[data-vps-input="sudoPassword"]'), 'sudo password shown for non-root vault host');
  await typeInto(container.querySelector('[data-vps-input="sudoPassword"]'), 'my-sudo-pw');
  await click(container.querySelector('[data-vps-check-btn]'));

  assert.equal(preflightCalls.length, 1);
  assert.deepEqual(preflightCalls[0], {
    mode: 'vault_host',
    hostId: 'host-us-2',
    host: '198.51.100.7',
    port: 22,
    username: 'deploy',
    authMethod: 'password',
    password: 'ssh-password-123',
    sudoPassword: 'my-sudo-pw',
  });

  // Switch to manual mode and deploy using SSH key
  await click(container.querySelector('[data-vps-target-mode="manual"]'));
  assert.ok(container.querySelector('[data-vps-manual-form]'));
  assert.equal((container.querySelector('[data-vps-input="port"]') as HTMLInputElement).value, '22');
  assert.equal((container.querySelector('[data-vps-input="username"]') as HTMLInputElement).value, 'root');

  await typeInto(container.querySelector('[data-vps-input="host"]'), '198.51.100.99');
  await typeInto(container.querySelector('[data-vps-input="port"]'), '2200');
  await click(container.querySelector('[data-vps-auth-method="key"]'));
  await typeInto(container.querySelector('[data-vps-input="privateKey"]'), '-----BEGIN OPENSSH PRIVATE KEY-----\nMANUAL');
  await click(container.querySelector('[data-vps-deploy-btn]'));

  assert.equal(deployCalls.length, 1);
  assert.equal(deployCalls[0].domainMode, 'sslip');
  assert.deepEqual(deployCalls[0].target, {
    mode: 'direct',
    host: '198.51.100.99',
    port: 2200,
    username: 'root',
    authMethod: 'key',
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nMANUAL',
  });
  assert.equal('sudoPassword' in deployCalls[0].target, false, 'stale sudoPassword must be cleared when switching to root target');
});

// --- 3. sslip auto-domain vs Custom domain + private IP warning -------------

test('sslip default warns on private IPv4; custom domain validates RFC hostname and sends domain + optional email', async () => {
  const { vpsDeploy, deployCalls } = createFakeVpsBridge();
  const { container } = await mountNode(
    { vpsDeploy },
    <VpsDeployWizardPanel hosts={[]} />,
  );

  // Empty vault defaults straight to manual mode
  assert.ok(container.querySelector('[data-vps-manual-form]'));
  await typeInto(container.querySelector('[data-vps-input="host"]'), '192.168.1.50');
  await typeInto(container.querySelector('[data-vps-input="password"]'), 'rootpass');
  assert.ok(container.querySelector('[data-vps-private-ip-warning]'), 'shows private IP warning for sslip');

  // Switch to custom domain -> private IP warning disappears, invalid domain blocks deploy
  await click(container.querySelector('[data-vps-domain-mode="custom"]'));
  assert.equal(container.querySelector('[data-vps-private-ip-warning]'), null);
  await typeInto(container.querySelector('[data-vps-input="customDomain"]'), 'https://invalid domain');
  await click(container.querySelector('[data-vps-deploy-btn]'));
  assert.equal(deployCalls.length, 0, 'invalid custom domain must block deploy');
  assert.match(container.textContent ?? '', /sync\.example\.com/);

  // Fix custom domain + add email -> deploys with custom domain config
  await typeInto(container.querySelector('[data-vps-input="customDomain"]'), 'sync.example.com');
  await typeInto(container.querySelector('[data-vps-input="email"]'), 'ops@example.com');
  await click(container.querySelector('[data-vps-deploy-btn]'));

  assert.equal(deployCalls.length, 1);
  assert.equal(deployCalls[0].domainMode, 'custom');
  assert.equal(deployCalls[0].customDomain, 'sync.example.com');
  assert.equal(deployCalls[0].email, 'ops@example.com');
});

// --- 4. Already-installed VPS branch + Run Diagnostics (Doctor) -------------

test('preflight detecting alreadyInstalled offers Connect to existing server and Run Diagnostics instead of reinstalling', async () => {
  const connectedExisting: Array<{ serverUrl: string; domain: string; version?: string }> = [];
  const { vpsDeploy, doctorCalls } = createFakeVpsBridge({
    preflight: async () => ({
      ok: true,
      ...BASE_PREFLIGHT,
      alreadyInstalled: true,
      existingDomain: 'sync.myteam.dev',
      existingVersion: '0.4.2',
      existingHealthy: true,
      ports: {
        http80: { port: 80, inUse: true, process: 'caddy' },
        https443: { port: 443, inUse: true, process: 'caddy' },
      },
    }),
  });

  const { container } = await mountNode(
    { vpsDeploy },
    <VpsDeployWizardPanel
      hosts={SAMPLE_HOSTS}
      keys={SAMPLE_KEYS}
      onConnectExistingServer={(info) => connectedExisting.push(info)}
    />,
  );

  await click(container.querySelector('[data-vps-check-btn]'));

  const preflightEl = container.querySelector('[data-vps-preflight]');
  assert.ok(preflightEl, 'preflight summary rendered');
  assert.match(preflightEl!.textContent ?? '', /Ubuntu 24\.04\.1 LTS/);
  assert.match(preflightEl!.textContent ?? '', /amd64/);
  assert.match(preflightEl!.textContent ?? '', /caddy/);
  assert.match(preflightEl!.textContent ?? '', /Root access/);

  const alreadyEl = container.querySelector('[data-vps-already-installed]');
  assert.ok(alreadyEl, 'already-installed branch shown');
  assert.match(alreadyEl!.textContent ?? '', /https:\/\/sync\.myteam\.dev/);
  assert.match(alreadyEl!.textContent ?? '', /0\.4\.2/);
  assert.equal(container.querySelector('[data-vps-deploy-btn]'), null, 'reinstall Deploy button hidden when already installed');

  // Run Diagnostics (Doctor)
  await click(container.querySelector('[data-vps-run-doctor]'));
  assert.equal(doctorCalls.length, 1);
  const doctorEl = container.querySelector('[data-vps-doctor]');
  assert.ok(doctorEl, 'doctor output rendered');
  assert.match(doctorEl!.textContent ?? '', /clowder-server\.service is active/);
  assert.match(doctorEl!.textContent ?? '', /TLS certificate valid for 82 days/);
  assert.ok(doctorEl!.querySelector('[data-vps-doctor-check="firewall"]'));

  // Connect to existing server callback
  await click(container.querySelector('[data-vps-connect-existing]'));
  assert.deepEqual(connectedExisting, [
    { serverUrl: 'https://sync.myteam.dev', domain: 'sync.myteam.dev', version: '0.4.2' },
  ]);
});

// --- 5. Live 5-step progress + collapsible technical log + cancellation -----

test('live 5-step progress updates from onProgress, toggles collapsible log, and cancels via vpsDeploy.cancel(deployId)', async () => {
  let resolveDeploy!: (res: VpsDeployResult<VpsDeployCompleteInfo>) => void;
  const { vpsDeploy, deployCalls, cancelCalls, emitProgress } = createFakeVpsBridge({
    deploy: () => new Promise((resolve) => {
      resolveDeploy = resolve;
    }),
  });

  const { container } = await mountNode(
    { vpsDeploy },
    <VpsDeployWizardPanel hosts={SAMPLE_HOSTS} keys={SAMPLE_KEYS} />,
  );

  await click(container.querySelector('[data-vps-deploy-btn]'));
  assert.equal(deployCalls.length, 1);
  const deployId = deployCalls[0].deployId!;
  assert.ok(deployId);

  // All 5 steps rendered in order
  const steps = [...container.querySelectorAll('[data-vps-step]')].map((el) => el.getAttribute('data-vps-step'));
  assert.deepEqual(steps, ['preflight', 'install', 'https', 'register', 'ready']);
  assert.equal(container.querySelector('[data-vps-step="preflight"]')?.getAttribute('data-vps-step-state'), 'running');

  // Stream progress events
  await emitProgress({
    deployId,
    step: 'preflight',
    state: 'completed',
    progress: 20,
    message: 'Ubuntu 24.04 amd64 verified',
    logLine: '[CLOWDER_STEP:preflight] ok',
    timestamp: Date.now(),
  });
  await emitProgress({
    deployId,
    step: 'install',
    state: 'running',
    progress: 45,
    message: 'Downloading clowder-server binary…',
    logLine: 'Verified sha256 checksum',
    timestamp: Date.now(),
  });
  await emitProgress({
    deployId,
    step: 'https',
    state: 'running',
    progress: 70,
    message: 'Requesting TLS certificate for 203-0-113-42.sslip.io',
    logLine: 'Caddy enabled on :443',
    timestamp: Date.now(),
  });

  assert.equal(container.querySelector('[data-vps-step="preflight"]')?.getAttribute('data-vps-step-state'), 'completed');
  assert.equal(container.querySelector('[data-vps-step="install"]')?.getAttribute('data-vps-step-state'), 'completed');
  assert.equal(container.querySelector('[data-vps-step="https"]')?.getAttribute('data-vps-step-state'), 'running');
  assert.equal(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow'), '70');

  // Technical log starts collapsed, expands on click
  const logToggle = container.querySelector('[data-vps-log-toggle]')!;
  assert.equal(logToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(container.querySelector('[data-vps-technical-log]'), null);
  await click(logToggle);
  assert.equal(logToggle.getAttribute('aria-expanded'), 'true');
  const logPre = container.querySelector('[data-vps-technical-log]')!;
  assert.match(logPre.textContent ?? '', /\[CLOWDER_STEP:preflight\] ok/);
  assert.match(logPre.textContent ?? '', /Verified sha256 checksum/);
  assert.match(logPre.textContent ?? '', /Caddy enabled on :443/);

  // Cancel deployment calls bridge.cancel(deployId)
  await click(container.querySelector('[data-vps-cancel-btn]'));
  assert.deepEqual(cancelCalls, [deployId]);

  // Simulate backend resolving cancelled
  await act(async () => {
    resolveDeploy({ ok: false, error: { code: 'cancelled', message: 'Cancelled by user', step: 'https' } });
  });
  await flush();

  assert.ok(container.querySelector('[data-vps-deploy-cancelled]'), 'cancelled notice rendered');
  assert.ok(container.querySelector('[data-vps-retry-btn]'), 'Retry button offered after cancel');
  assert.ok(container.querySelector('[data-vps-back-btn]'), 'Back to settings button offered after cancel');
});

// --- 6. Actionable error states + Retry -------------------------------------

test('actionable error states cover unsupported_os, port_in_use, no_sudo, private_ip_sslip and Retry recovers cleanly', async () => {
  const errorCases: Array<{ code: string; expectedTitle: string; expectedHint: RegExp }> = [
    {
      code: 'unsupported_os',
      expectedTitle: VPS_DEPLOY_I18N_FALLBACKS['vpsDeploy.error.unsupported_os.title'],
      expectedHint: /Ubuntu.*Debian/i,
    },
    {
      code: 'port_in_use',
      expectedTitle: VPS_DEPLOY_I18N_FALLBACKS['vpsDeploy.error.port_in_use.title'],
      expectedHint: /80\/443/,
    },
    {
      code: 'no_sudo',
      expectedTitle: VPS_DEPLOY_I18N_FALLBACKS['vpsDeploy.error.no_sudo.title'],
      expectedHint: /sudo/i,
    },
    {
      code: 'private_ip_sslip',
      expectedTitle: VPS_DEPLOY_I18N_FALLBACKS['vpsDeploy.error.private_ip_sslip.title'],
      expectedHint: /public IPv4/i,
    },
  ];

  let attempt = 0;
  const { vpsDeploy, deployCalls } = createFakeVpsBridge({
    deploy: async (config) => {
      attempt += 1;
      if (attempt <= errorCases.length) {
        const current = errorCases[attempt - 1];
        return { ok: false, error: { code: current.code, message: `raw ${current.code}`, step: 'preflight' } };
      }
      return {
        ok: true,
        deployId: config.deployId ?? 'retry-ok',
        alreadyInstalled: false,
        serverUrl: 'https://203-0-113-42.sslip.io',
        domain: '203-0-113-42.sslip.io',
        setupCode: 'SetupTokenRetrySuccess123456',
      };
    },
  });

  const { container } = await mountNode(
    { vpsDeploy },
    <VpsDeployWizardPanel hosts={SAMPLE_HOSTS} keys={SAMPLE_KEYS} />,
  );

  await click(container.querySelector('[data-vps-deploy-btn]'));

  for (const testCase of errorCases) {
    const errBox = container.querySelector('[data-vps-deploy-error]');
    assert.ok(errBox, `error box rendered for ${testCase.code}`);
    assert.equal(errBox!.getAttribute('data-vps-error-code'), testCase.code);
    assert.match(errBox!.textContent ?? '', new RegExp(testCase.expectedTitle));
    assert.match(errBox!.textContent ?? '', testCase.expectedHint);
    await click(container.querySelector('[data-vps-retry-btn]'));
  }

  // 5th attempt succeeded and transitioned to Step 3A (owner account form)
  assert.equal(deployCalls.length, errorCases.length + 1);
  assert.ok(container.querySelector('[data-vps-step-view="owner"]'), 'succeeded on retry and moved to owner registration');
});

// --- 7. Step 3: Owner account registration & mandatory recovery confirmation -

test('Step 3 registers owner via clowderServerRegister, blocks close & finish until recovery code checkbox is ticked', async () => {
  const registerCalls: unknown[] = [];
  const confirmCalls: unknown[] = [];
  const completedPayloads: unknown[] = [];
  let openState = true;

  const { vpsDeploy } = createFakeVpsBridge({
    deploy: async (config) => ({
      ok: true,
      deployId: config.deployId ?? 'd-reg',
      alreadyInstalled: false,
      serverUrl: 'https://203-0-113-42.sslip.io',
      domain: '203-0-113-42.sslip.io',
      version: '0.4.0',
      setupCode: 'SetupCodeToken1234567890abcd',
    }),
  });

  const createdAccount = {
    serverId: 'snewserverabcdef',
    url: 'https://203-0-113-42.sslip.io',
    accountId: 'a'.repeat(32),
    username: 'alice',
    displayName: 'Alice Admin',
    serverRole: 'admin' as const,
    canCreateProjects: true,
    instanceId: 'i'.repeat(32),
    serverVersion: '0.4.0',
    deviceName: 'Clowder · Linux',
    addedAt: 1,
    needsLogin: false,
    pendingKeys: 0,
    recoveryUnconfirmed: true,
    rejoinNeeded: 0,
  };

  await mountNode(
    {
      vpsDeploy,
      clowderServerList: async () => ({ ok: true, accounts: [createdAccount] }),
      clowderServerRegister: async (input: unknown) => {
        registerCalls.push(input);
        return {
          ok: true,
          account: createdAccount,
          recoveryCode: 'R128-ABCD-EFGH-IJKL-MNOP-QRST-UVWX',
          joined: null,
        };
      },
      clowderServerConfirmRecovery: async (input: unknown) => {
        confirmCalls.push(input);
        return { ok: true };
      },
    },
    <VpsDeployWizard
      open={openState}
      onOpenChange={(next) => { openState = next; }}
      hosts={SAMPLE_HOSTS}
      keys={SAMPLE_KEYS}
      onComplete={(payload) => completedPayloads.push(payload)}
    />,
  );

  const dialog = () => window.document.body.querySelector('[role="dialog"]')!;
  await click(dialog().querySelector('[data-vps-deploy-btn]'));
  assert.ok(dialog().querySelector('[data-vps-step-view="owner"]'));

  // Validation: short password rejected before IPC call
  await typeInto(dialog().querySelector('[data-vps-owner-input="username"]'), 'alice');
  await typeInto(dialog().querySelector('[data-vps-owner-input="displayName"]'), 'Alice Admin');
  await typeInto(dialog().querySelector('[data-vps-owner-input="password"]'), 'short');
  await typeInto(dialog().querySelector('[data-vps-owner-input="passwordRepeat"]'), 'short');
  await click(dialog().querySelector('[data-vps-register-btn]'));
  assert.equal(registerCalls.length, 0, 'short password never leaves form');

  // Valid password -> registers owner
  await typeInto(dialog().querySelector('[data-vps-owner-input="password"]'), 'correct-horse-battery-staple');
  await typeInto(dialog().querySelector('[data-vps-owner-input="passwordRepeat"]'), 'correct-horse-battery-staple');
  await click(dialog().querySelector('[data-vps-register-btn]'));

  assert.deepEqual(registerCalls, [{
    url: 'https://203-0-113-42.sslip.io',
    setupCode: 'SetupCodeToken1234567890abcd',
    username: 'alice',
    displayName: 'Alice Admin',
    password: 'correct-horse-battery-staple',
    deviceName: 'Clowder · Linux',
  }]);

  // Step 3B: 128-bit Recovery Code displayed
  assert.ok(dialog().querySelector('[data-vps-step-view="recovery"]'));
  assert.equal(dialog().querySelector('[data-vps-recovery-code]')?.textContent, 'R128-ABCD-EFGH-IJKL-MNOP-QRST-UVWX');

  // Copy button copies recovery code
  await click(dialog().querySelector('[data-vps-copy-recovery]'));
  assert.deepEqual(copiedTexts, ['R128-ABCD-EFGH-IJKL-MNOP-QRST-UVWX']);

  // Mandatory checkbox blocks Finish & Escape close
  const finishBtn = dialog().querySelector('[data-vps-finish-btn]') as HTMLButtonElement;
  assert.equal(finishBtn.disabled, true, 'Finish disabled before recovery checkbox is ticked');
  await act(async () => {
    dialog().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await flush();
  assert.equal(openState, true, 'Escape cannot close modal while recovery code is unconfirmed');

  // Tick checkbox -> Finish enabled -> confirms recovery & completes
  await click(dialog().querySelector('[data-vps-recovery-checkbox]'));
  assert.equal((dialog().querySelector('[data-vps-finish-btn]') as HTMLButtonElement).disabled, false);
  await click(dialog().querySelector('[data-vps-finish-btn]'));

  assert.deepEqual(confirmCalls, [{ serverId: 'snewserverabcdef' }]);
  assert.equal(completedPayloads.length, 1);
  assert.equal((completedPayloads[0] as { serverUrl: string }).serverUrl, 'https://203-0-113-42.sslip.io');
  assert.equal(openState, false, 'modal closed after confirmation');
});

test('Step 3 handles pre-registered deploy result (registeredAccount) directly into Recovery Code confirmation', async () => {
  const confirmCalls: unknown[] = [];
  const { vpsDeploy } = createFakeVpsBridge({
    deploy: async (config) => ({
      ok: true,
      deployId: config.deployId ?? 'd-pre',
      alreadyInstalled: false,
      serverUrl: 'https://sync.example.com',
      domain: 'sync.example.com',
      registeredAccount: {
        serverId: 'spregabcdefghijk',
        accountId: 'b'.repeat(32),
        username: 'ops',
        recoveryCode: 'PREG-1111-2222-3333-4444-5555-6666',
      },
    }),
  });

  const { container } = await mountNode(
    {
      vpsDeploy,
      clowderServerList: async () => ({ ok: true, accounts: [] }),
      clowderServerConfirmRecovery: async (input: unknown) => {
        confirmCalls.push(input);
        return { ok: true };
      },
    },
    <VpsDeployWizardPanel
      hosts={SAMPLE_HOSTS}
      keys={SAMPLE_KEYS}
      defaultOwnerAccount={{ username: 'ops', password: 'super-secret-long-password' }}
      autoRegisterOwner
    />,
  );

  await click(container.querySelector('[data-vps-deploy-btn]'));
  assert.ok(container.querySelector('[data-vps-step-view="recovery"]'), 'jumps directly to recovery code step');
  assert.equal(container.querySelector('[data-vps-recovery-code]')?.textContent, 'PREG-1111-2222-3333-4444-5555-6666');
  assert.equal((container.querySelector('[data-vps-finish-btn]') as HTMLButtonElement).disabled, true);

  await click(container.querySelector('[data-vps-recovery-checkbox]'));
  await click(container.querySelector('[data-vps-finish-btn]'));
  assert.deepEqual(confirmCalls, [{ serverId: 'spregabcdefghijk' }]);
});

// --- 8. ServerProjectSettings trigger hook + k4 classes ---------------------

test('ServerProjectSettings exposes k4-safe VPS deploy trigger (delegating to external hook or built-in modal)', async () => {
  const SPACE = 'pspacespacespace';
  const SERVER_ID = 'sabcdefghijklmno';
  const PROJECT_ID = 'a'.repeat(32);
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({
    v: 1,
    projects: [{
      id: SPACE,
      uid: SPACE,
      type: 'server',
      name: 'Infra Server',
      createdAt: 1,
      server: { serverId: SERVER_ID, projectId: PROJECT_ID, role: 'owner' },
    }],
  }));
  window.localStorage.setItem(`clowder_project_local_v1:${SPACE}::team_sync_config_v1`, JSON.stringify({
    groupPath: 'Infra',
    joinDisabled: false,
  }));

  const { vpsDeploy } = createFakeVpsBridge();
  const baseBridge = {
    vpsDeploy,
    clowderServerList: async () => ({
      ok: true,
      accounts: [{
        serverId: SERVER_ID,
        url: 'https://clowder.example.com',
        accountId: 'b'.repeat(32),
        username: 'ivan',
        displayName: 'Ivan',
        serverRole: 'admin',
        canCreateProjects: true,
        instanceId: 'i'.repeat(32),
        serverVersion: '0.4.0',
        deviceName: 'Clowder · Linux',
        addedAt: 1,
        needsLogin: false,
        pendingKeys: 0,
        recoveryUnconfirmed: false,
        rejoinNeeded: 0,
      }],
    }),
    clowderServerMembers: async () => ({
      ok: true,
      role: 'owner',
      owners: ['b'.repeat(32)],
      keyVersion: 1,
      membersEpoch: 1,
      rotationPending: false,
      rotationSuggested: false,
      members: [{
        accountId: 'b'.repeat(32),
        username: 'ivan',
        displayName: 'Ivan',
        role: 'owner',
        addedAt: 1,
        hasCurrentKey: true,
        bound: true,
        fingerprint: 'aaaa bbbb',
        me: true,
      }],
    }),
    clowderServerInvites: async () => ({ ok: true, invites: [] }),
  };

  (window as unknown as { netcatty?: unknown }).netcatty = baseBridge;
  await serverAccountsStore.refresh();

  const vault = {
    hosts: SAMPLE_HOSTS,
    keys: SAMPLE_KEYS,
    identities: SAMPLE_IDENTITIES,
    proxyProfiles: [],
    snippets: [],
    customGroups: ['Infra'],
    snippetPackages: [],
    groupConfigs: [],
    knownHosts: [],
  };

  // 1) With external onOpenVpsDeploy callback
  let externalOpened = 0;
  const first = await mountNode(
    baseBridge,
    <ServerProjectSettings
      projectId={SPACE}
      projectName="Infra Server"
      vault={vault as never}
      importDataFromString={() => {}}
      onBuildLocalPayload={() => ({}) as never}
      vaultReady
      onOpenVpsDeploy={() => { externalOpened += 1; }}
    />,
  );
  const triggerBtn = first.container.querySelector('[data-vps-deploy-trigger]') as HTMLButtonElement;
  assert.ok(triggerBtn, 'trigger button rendered in ServerProjectSettings');
  assert.match(triggerBtn.className, /whitespace-normal/);
  assert.match(triggerBtn.className, /\[overflow-wrap:anywhere\]/);
  await click(triggerBtn);
  assert.equal(externalOpened, 1);
  await first.unmount();

  // 2) Without external callback -> opens built-in VpsDeployWizard modal directly
  const second = await mountNode(
    baseBridge,
    <ServerProjectSettings
      projectId={SPACE}
      projectName="Infra Server"
      vault={vault as never}
      importDataFromString={() => {}}
      onBuildLocalPayload={() => ({}) as never}
      vaultReady
    />,
  );
  await click(second.container.querySelector('[data-vps-deploy-trigger]'));
  const dialog = window.document.body.querySelector('[role="dialog"]');
  assert.ok(dialog, 'built-in VpsDeployWizard dialog opened');
  assert.ok(dialog!.querySelector('[data-vps-deploy-wizard]'));
});

test('handles bridge unavailable, clowder:setup: code format, inline existing-server sign-in, and initial project creation', async () => {
  // 1) Bridge unavailable renders notice and disables Check VPS / Deploy
  const missing = await mountNode(undefined, <VpsDeployWizardPanel hosts={SAMPLE_HOSTS} />);
  assert.match(missing.container.textContent ?? '', /desktop app/i);
  assert.equal((missing.container.querySelector('[data-vps-check-btn]') as HTMLButtonElement).disabled, true);
  assert.equal((missing.container.querySelector('[data-vps-deploy-btn]') as HTMLButtonElement).disabled, true);
  await missing.unmount();

  // 2) Inline existing-server sign-in when onConnectExistingServer is omitted
  const loginCalls: unknown[] = [];
  const existingCompleted: unknown[] = [];
  const { vpsDeploy: existingBridge } = createFakeVpsBridge({
    preflight: async () => ({
      ok: true,
      ...BASE_PREFLIGHT,
      alreadyInstalled: true,
      existingDomain: 'existing.example.com',
      existingVersion: '0.4.0',
      existingHealthy: true,
    }),
  });
  const inlineExisting = await mountNode(
    {
      vpsDeploy: existingBridge,
      clowderServerList: async () => ({ ok: true, accounts: [] }),
      clowderServerLogin: async (input: unknown) => {
        loginCalls.push(input);
        return {
          ok: true,
          account: {
            serverId: 'sexistingabcdefg',
            url: 'https://existing.example.com',
            accountId: 'c'.repeat(32),
            username: 'bob',
            displayName: 'Bob',
            serverRole: 'admin',
            canCreateProjects: true,
            instanceId: 'i'.repeat(32),
            serverVersion: '0.4.0',
            deviceName: 'Clowder · Linux',
            addedAt: 1,
            needsLogin: false,
            pendingKeys: 0,
            recoveryUnconfirmed: false,
            rejoinNeeded: 0,
          },
        };
      },
    },
    <VpsDeployWizardPanel
      hosts={SAMPLE_HOSTS}
      keys={SAMPLE_KEYS}
      onComplete={(payload) => existingCompleted.push(payload)}
    />,
  );
  await click(inlineExisting.container.querySelector('[data-vps-check-btn]'));
  await click(inlineExisting.container.querySelector('[data-vps-connect-existing]'));
  assert.ok(inlineExisting.container.querySelector('[data-vps-step-view="connect_existing"]'));
  await typeInto(inlineExisting.container.querySelector('[data-vps-existing-input="username"]'), 'bob');
  await typeInto(inlineExisting.container.querySelector('[data-vps-existing-input="password"]'), 'bob-password-123');
  await click(inlineExisting.container.querySelector('[data-vps-existing-submit]'));
  assert.equal(loginCalls.length, 1);
  assert.equal((loginCalls[0] as { url: string }).url, 'https://existing.example.com');
  assert.equal((existingCompleted[0] as { alreadyInstalled?: boolean }).alreadyInstalled, true);
  await inlineExisting.unmount();

  // 3) clowder:setup: code format passes { code } + optional initial project creation opens new project
  window.localStorage.setItem('clowder_projects_v1', JSON.stringify({ v: 1, projects: [] }));
  const regCalls: unknown[] = [];
  const createProjCalls: unknown[] = [];
  const openedProjects: string[] = [];
  const { vpsDeploy: setupCodeBridge } = createFakeVpsBridge({
    deploy: async (config) => ({
      ok: true,
      deployId: config.deployId ?? 'd-code',
      alreadyInstalled: false,
      serverUrl: 'https://203-0-113-42.sslip.io',
      domain: '203-0-113-42.sslip.io',
      setupCode: 'clowder:setup:1:TOKEN:https://203-0-113-42.sslip.io',
    }),
  });
  const withProject = await mountNode(
    {
      vpsDeploy: setupCodeBridge,
      clowderServerList: async () => ({ ok: true, accounts: [] }),
      clowderServerRegister: async (input: unknown) => {
        regCalls.push(input);
        return {
          ok: true,
          account: {
            serverId: 'sprojabcdefghijk',
            url: 'https://203-0-113-42.sslip.io',
            accountId: 'd'.repeat(32),
            username: 'owner1',
            displayName: 'owner1',
            serverRole: 'admin',
            canCreateProjects: true,
            instanceId: 'i'.repeat(32),
            serverVersion: '0.4.0',
            deviceName: 'Clowder · Linux',
            addedAt: 1,
            needsLogin: false,
            pendingKeys: 0,
            recoveryUnconfirmed: true,
            rejoinNeeded: 0,
          },
          recoveryCode: 'PROJ-AAAA-BBBB-CCCC-DDDD-EEEE-FFFF',
          joined: null,
        };
      },
      clowderServerConfirmRecovery: async () => ({ ok: true }),
      clowderServerProjectCreate: async (input: unknown) => {
        createProjCalls.push(input);
        return { ok: true, project: { projectId: 'e'.repeat(32), keyVersion: 1 } };
      },
    },
    <VpsDeployWizardPanel
      hosts={SAMPLE_HOSTS}
      keys={SAMPLE_KEYS}
      groupPaths={['Production']}
      onOpenProject={(id) => openedProjects.push(id)}
    />,
  );
  await click(withProject.container.querySelector('[data-vps-deploy-btn]'));
  await typeInto(withProject.container.querySelector('[data-vps-owner-input="username"]'), 'owner1');
  await typeInto(withProject.container.querySelector('[data-vps-owner-input="password"]'), 'very-strong-password-123');
  await typeInto(withProject.container.querySelector('[data-vps-owner-input="passwordRepeat"]'), 'very-strong-password-123');
  await typeInto(withProject.container.querySelector('[data-vps-owner-input="projectName"]'), 'Prod Sync');
  const groupSelect = withProject.container.querySelector('[data-vps-owner-input="groupPath"]') as HTMLSelectElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!.call(groupSelect, 'Production');
    groupSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  await flush();
  await click(withProject.container.querySelector('[data-vps-register-btn]'));

  assert.equal((regCalls[0] as { code?: string }).code, 'clowder:setup:1:TOKEN:https://203-0-113-42.sslip.io');
  assert.equal((regCalls[0] as { displayName: string }).displayName, 'owner1', 'displayName defaults to username when left blank');

  await click(withProject.container.querySelector('[data-vps-recovery-checkbox]'));
  await click(withProject.container.querySelector('[data-vps-finish-btn]'));
  assert.equal(createProjCalls.length, 1);
  assert.equal(openedProjects.length, 1);
  await withProject.unmount();
});

test('SSH agent auth sets useSshAgent: true in vault and manual modes; Caddy-held 80/443 are not blockers; DialogContent uses minmax grid', async () => {
  const agentVaultHost: Host = {
    id: 'host-agent-1',
    label: 'Agent VPS',
    hostname: '203.0.113.77',
    port: 22,
    username: 'root',
    group: 'Infra',
    tags: [],
    os: 'linux',
    useSshAgent: true,
  };
  const resolvedAgent = resolveVaultHostTarget(agentVaultHost);
  assert.equal(resolvedAgent.authMethod, 'agent');
  assert.equal(resolvedAgent.useSshAgent, true);

  // Manual mode agent auth + Caddy on ports 80/443 (non-blocking)
  const { vpsDeploy, preflightCalls, deployCalls } = createFakeVpsBridge({
    preflight: async () => ({
      ok: true,
      ...BASE_PREFLIGHT,
      ports: {
        http80: { port: 80, inUse: true, process: 'caddy' },
        https443: { port: 443, inUse: true, process: 'caddy' },
      },
      blockers: [],
    }),
  });

  const { container } = await mountNode(
    { vpsDeploy },
    <VpsDeployWizard
      open
      onOpenChange={() => {}}
      hosts={[]}
    />,
  );
  const dialog = window.document.body.querySelector('[role="dialog"]')!;
  assert.ok(dialog, 'dialog mounted');
  assert.match(dialog.className, /grid-cols-\[minmax\(0,1fr\)\]/, 'DialogContent prevents horizontal overflow');

  await typeInto(dialog.querySelector('[data-vps-input="host"]'), '203.0.113.88');
  await click(dialog.querySelector('[data-vps-auth-method="agent"]'));
  await click(dialog.querySelector('[data-vps-check-btn]'));

  assert.equal(preflightCalls.length, 1);
  assert.equal(preflightCalls[0].authMethod, 'agent');
  assert.equal((preflightCalls[0] as VpsDeployTarget & { useSshAgent?: boolean }).useSshAgent, true);

  const preflightEl = dialog.querySelector('[data-vps-preflight]')!;
  assert.ok(preflightEl, 'preflight card shown');
  assert.match(preflightEl.textContent ?? '', /Ready/);
  assert.doesNotMatch(preflightEl.textContent ?? '', /Action needed/);
  assert.equal(preflightEl.querySelector('[data-vps-port-status="80"]')?.getAttribute('data-vps-port-blocking'), 'false');
  assert.equal(preflightEl.querySelector('[data-vps-port-status="443"]')?.getAttribute('data-vps-port-blocking'), 'false');

  await click(dialog.querySelector('[data-vps-deploy-btn]'));
  assert.equal(deployCalls.length, 1);
  assert.equal(deployCalls[0].target.authMethod, 'agent');
  assert.equal((deployCalls[0].target as VpsDeployTarget & { useSshAgent?: boolean }).useSshAgent, true);
  assert.ok(container);
});


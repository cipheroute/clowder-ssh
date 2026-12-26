/**
 * Clowder v2 (Wave 2): 1-click VPS auto-deploy wizard for clowder-server over SSH.
 *
 * Three-step jargon-free flow:
 *   1. Target & Domain — pick a saved SSH host or enter VPS details manually,
 *      choose Automatic free domain (<ip>.sslip.io) or custom domain, optionally
 *      run Check VPS (preflight) or Run Diagnostics (doctor) on already-installed servers.
 *   2. Deploying — live 5-step progress via `window.netcatty.vpsDeploy.onProgress`,
 *      collapsible sanitized technical log, Cancel, and actionable errors with Retry.
 *   3. Owner Account & Recovery Code — register owner via `clowderServerRegister`
 *      (or use pre-registered result), then require explicit confirmation of the
 *      128-bit Recovery Code before finishing.
 */
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  Globe,
  KeyRound,
  Loader2,
  MinusCircle,
  Plug,
  RefreshCw,
  Rocket,
  Server,
  ShieldAlert,
  ShieldCheck,
  Stethoscope,
  Terminal,
  XCircle,
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { serverAccountsStore } from '../../application/state/clowderServer/serverAccountsStore';
import { createWindowServerProject } from '../../application/state/clowderServer/serverProjects';
import type { SyncableVaultData } from '../../application/syncPayload';
import type { ClowderProjectId } from '../../domain/clowderProjects';
import {
  checkNewServerPassword,
  defaultServerDeviceName,
  isValidServerUsername,
  serverErrorMessageKey,
  serverHost,
  type ClowderServerAccount,
} from '../../domain/clowderServer/accounts';
import type { Host, Identity, SSHKey } from '../../domain/models';
import type {
  NetcattyVpsDeployBridge,
  VpsDeployAuthMethod,
  VpsDeployCompleteInfo,
  VpsDeployConfig,
  VpsDeployDoctorInfo,
  VpsDeployDomainMode,
  VpsDeployError,
  VpsDeployEvent,
  VpsDeployPreflightInfo,
  VpsDeployResult,
  VpsDeployStep,
  VpsDeployStepState,
  VpsDeployTarget,
  VpsDeployVaultHostTarget,
} from '../../types/global/netcatty-bridge-vps-deploy';
import { detectPlatform } from '../clowderServer/ConnectServerDialog';
import { describeServerProjectsError } from '../clowderServer/ServerProjectsPanel';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Textarea } from '../ui/textarea';
import { toast } from '../ui/toast';

export const VPS_DEPLOY_STEPS: readonly VpsDeployStep[] = [
  'preflight',
  'install',
  'https',
  'register',
  'ready',
] as const;

/**
 * English fallbacks for all `vpsDeploy.*` keys until locale bundles are updated.
 * Exported so i18n tooling and tests share one canonical source of truth.
 */
export const VPS_DEPLOY_I18N_FALLBACKS: Readonly<Record<string, string>> = {
  'vpsDeploy.trigger': 'Deploy new server on VPS (SSH)',
  'vpsDeploy.title': 'Deploy Clowder Server on a VPS',
  'vpsDeploy.subtitle': 'Set up your own private sync server over SSH in one step — automatic HTTPS included.',
  'vpsDeploy.bridgeUnavailable': 'VPS auto-deployment is available only in the Clowder desktop app.',

  'vpsDeploy.wizardStep.configure': '1. Server & Domain',
  'vpsDeploy.wizardStep.deploying': '2. Deploying',
  'vpsDeploy.wizardStep.owner': '3. Owner Account',

  'vpsDeploy.target.heading': 'Choose your VPS',
  'vpsDeploy.target.mode.vault': 'Saved SSH host',
  'vpsDeploy.target.mode.manual': 'Enter VPS manually',
  'vpsDeploy.target.vaultEmpty': 'No SSH hosts saved in Clowder yet. Enter your VPS details manually below.',
  'vpsDeploy.target.hostLabel': 'VPS IP address or hostname',
  'vpsDeploy.target.hostPlaceholder': '203.0.113.10',
  'vpsDeploy.target.portLabel': 'SSH port',
  'vpsDeploy.target.usernameLabel': 'SSH username',
  'vpsDeploy.target.authLabel': 'SSH authentication',
  'vpsDeploy.target.auth.password': 'Password',
  'vpsDeploy.target.auth.key': 'SSH key',
  'vpsDeploy.target.auth.agent': 'SSH agent',
  'vpsDeploy.target.auth.auto': 'Auto',
  'vpsDeploy.target.passwordLabel': 'SSH password',
  'vpsDeploy.target.passwordPlaceholder': 'Enter SSH password',
  'vpsDeploy.target.privateKeyLabel': 'Private SSH key (OpenSSH / PEM)',
  'vpsDeploy.target.privateKeyPlaceholder': '-----BEGIN OPENSSH PRIVATE KEY-----',
  'vpsDeploy.target.passphraseLabel': 'Key passphrase (optional)',
  'vpsDeploy.target.agentHint': 'Uses SSH keys currently loaded in your local SSH agent.',
  'vpsDeploy.target.sudoPasswordLabel': 'Sudo password (if required)',
  'vpsDeploy.target.sudoPasswordPlaceholder': 'Leave blank for passwordless sudo',
  'vpsDeploy.target.sudoPasswordHint': 'Needed only when your SSH user is not root and sudo prompts for a password.',
  'vpsDeploy.target.badHost': 'Enter a valid IP address or hostname.',
  'vpsDeploy.target.badPort': 'Enter a valid port number between 1 and 65535.',
  'vpsDeploy.target.badUsername': 'Enter an SSH username.',
  'vpsDeploy.target.missingPassword': 'Enter the SSH password.',
  'vpsDeploy.target.missingKey': 'Paste a private SSH key or switch authentication method.',

  'vpsDeploy.domain.heading': 'Domain & HTTPS',
  'vpsDeploy.domain.sslip.title': 'Automatic free domain',
  'vpsDeploy.domain.sslip.desc': '{domain} — no domain needed',
  'vpsDeploy.domain.sslip.fallback': '<ip>.sslip.io — no domain needed',
  'vpsDeploy.domain.sslip.privateIpWarning': 'This looks like a private/local IP address. Automatic sslip.io HTTPS requires a public VPS IP.',
  'vpsDeploy.domain.custom.title': 'My own domain',
  'vpsDeploy.domain.custom.desc': 'Point your domain DNS A record to this VPS before deploying.',
  'vpsDeploy.domain.custom.label': 'Domain name',
  'vpsDeploy.domain.custom.placeholder': 'sync.example.com',
  'vpsDeploy.domain.custom.invalid': 'Enter a valid domain name such as sync.example.com (without https://).',
  'vpsDeploy.domain.email.label': "Email for Let's Encrypt (optional)",
  'vpsDeploy.domain.email.placeholder': 'admin@example.com',
  'vpsDeploy.domain.email.hint': 'Used only for HTTPS certificate expiry notices.',

  'vpsDeploy.actions.checkVps': 'Check VPS',
  'vpsDeploy.actions.checkingVps': 'Checking VPS…',
  'vpsDeploy.actions.deploy': 'Deploy Server',
  'vpsDeploy.actions.cancel': 'Cancel',
  'vpsDeploy.actions.cancelDeploy': 'Cancel deployment',
  'vpsDeploy.actions.cancelling': 'Cancelling…',
  'vpsDeploy.actions.retry': 'Retry',
  'vpsDeploy.actions.back': 'Back to settings',
  'vpsDeploy.actions.connectExisting': 'Connect to existing server',
  'vpsDeploy.actions.runDoctor': 'Run Diagnostics (Doctor)',
  'vpsDeploy.actions.runningDoctor': 'Running diagnostics…',

  'vpsDeploy.preflight.title': 'VPS check results',
  'vpsDeploy.preflight.ready': 'Ready to deploy',
  'vpsDeploy.preflight.issues': 'Action needed',
  'vpsDeploy.preflight.os': 'Operating system',
  'vpsDeploy.preflight.arch': 'Architecture',
  'vpsDeploy.preflight.ports': 'Ports 80 & 443',
  'vpsDeploy.preflight.sudo': 'Privileges',
  'vpsDeploy.preflight.supported': 'Supported',
  'vpsDeploy.preflight.unsupported': 'Unsupported',
  'vpsDeploy.preflight.portFree': 'Free',
  'vpsDeploy.preflight.portBusy': 'In use',
  'vpsDeploy.preflight.portBusyBy': 'In use ({process})',
  'vpsDeploy.preflight.sudoRoot': 'Root access',
  'vpsDeploy.preflight.sudoReady': 'sudo ready',
  'vpsDeploy.preflight.sudoPassword': 'sudo needs password',
  'vpsDeploy.preflight.sudoMissing': 'No sudo access',
  'vpsDeploy.preflight.noSystemd': 'systemd was not detected on this VPS.',

  'vpsDeploy.alreadyInstalled.title': 'Clowder Server is already installed on this VPS',
  'vpsDeploy.alreadyInstalled.desc': 'Connect directly to the existing installation or run diagnostics instead of reinstalling.',
  'vpsDeploy.alreadyInstalled.domain': 'Address: {url}',
  'vpsDeploy.alreadyInstalled.version': 'Version: {version}',
  'vpsDeploy.alreadyInstalled.healthy': 'Healthy',
  'vpsDeploy.alreadyInstalled.unhealthy': 'Needs attention',

  'vpsDeploy.doctor.title': 'Server diagnostics',
  'vpsDeploy.doctor.healthy': 'All checks healthy',
  'vpsDeploy.doctor.unhealthy': 'Issues detected',
  'vpsDeploy.doctor.summary': '{ok} passed · {warn} warnings · {fail} failed',
  'vpsDeploy.doctor.level.ok': 'OK',
  'vpsDeploy.doctor.level.warn': 'Warn',
  'vpsDeploy.doctor.level.fail': 'Fail',
  'vpsDeploy.doctor.level.skip': 'Skip',

  'vpsDeploy.connectExisting.title': 'Connect to existing server',
  'vpsDeploy.connectExisting.desc': 'Sign in with your account on {url}.',
  'vpsDeploy.connectExisting.submit': 'Sign in & Connect',
  'vpsDeploy.connectExisting.done': 'Connected to {host}.',

  'vpsDeploy.progress.heading': 'Deploying your Clowder Server',
  'vpsDeploy.progress.subtitle': 'Target: {target} · Domain: {domain}',
  'vpsDeploy.progress.step.preflight': 'Checking server',
  'vpsDeploy.progress.step.install': 'Installing clowder-server',
  'vpsDeploy.progress.step.https': 'Setting up HTTPS',
  'vpsDeploy.progress.step.register': 'Creating owner account',
  'vpsDeploy.progress.step.ready': 'Ready',
  'vpsDeploy.progress.logToggle': 'Technical log ({count})',
  'vpsDeploy.progress.logEmpty': 'Waiting for sanitized server output…',
  'vpsDeploy.progress.cancelledTitle': 'Deployment cancelled',
  'vpsDeploy.progress.cancelledHint': 'You can adjust settings or retry deployment at any time.',

  'vpsDeploy.error.unsupported_os.title': 'Unsupported Linux distribution',
  'vpsDeploy.error.unsupported_os.hint': 'Use a fresh Ubuntu (22.04/24.04) or Debian (12) server.',
  'vpsDeploy.error.unsupported_arch.title': 'Unsupported CPU architecture',
  'vpsDeploy.error.unsupported_arch.hint': 'Clowder Server requires a 64-bit x86_64 (amd64) or ARM64 VPS.',
  'vpsDeploy.error.no_systemd.title': 'systemd is not available',
  'vpsDeploy.error.no_systemd.hint': 'Use a standard VPS with systemd instead of a minimal container.',
  'vpsDeploy.error.no_sudo.title': 'Administrator privileges required',
  'vpsDeploy.error.no_sudo.hint': 'Connect as root or as a user with sudo permissions (enter sudo password if required).',
  'vpsDeploy.error.port_in_use.title': 'Ports 80 or 443 are already busy',
  'vpsDeploy.error.port_in_use.hint': 'Stop the web server currently using ports 80/443 (such as nginx or apache) and retry.',
  'vpsDeploy.error.already_installed.title': 'Clowder Server is already installed',
  'vpsDeploy.error.already_installed.hint': 'Connect to your existing server or run diagnostics instead of reinstalling.',
  'vpsDeploy.error.private_ip_sslip.title': 'Private IP cannot use automatic sslip.io HTTPS',
  'vpsDeploy.error.private_ip_sslip.hint': 'Use a VPS with a public IPv4 address, or switch to your own domain.',
  'vpsDeploy.error.domain_invalid.title': 'Invalid domain name',
  'vpsDeploy.error.domain_invalid.hint': 'Enter a valid domain name such as sync.example.com without https://.',
  'vpsDeploy.error.dns_mismatch.title': 'Domain DNS does not point to this VPS yet',
  'vpsDeploy.error.dns_mismatch.hint': 'Update your DNS A record to point to the VPS IP, wait for propagation, and retry.',
  'vpsDeploy.error.ssh_connect_failed.title': 'Could not connect over SSH',
  'vpsDeploy.error.ssh_connect_failed.hint': 'Check the IP/hostname, SSH port, and VPS firewall rules.',
  'vpsDeploy.error.ssh_auth_failed.title': 'SSH authentication failed',
  'vpsDeploy.error.ssh_auth_failed.hint': 'Double-check your SSH username, password, or private key.',
  'vpsDeploy.error.ssh_timeout.title': 'SSH connection timed out',
  'vpsDeploy.error.ssh_timeout.hint': 'Verify the server is online and accepting connections on the chosen SSH port.',
  'vpsDeploy.error.https_failed.title': 'Automatic HTTPS setup failed',
  'vpsDeploy.error.https_failed.hint': 'Ensure ports 80 and 443 are open in your VPS firewall and DNS resolves to this server.',
  'vpsDeploy.error.install_failed.title': 'Server installation failed',
  'vpsDeploy.error.install_failed.hint': 'Expand the technical log for details, fix the issue, and click Retry.',
  'vpsDeploy.error.register_failed.title': 'Could not create owner account',
  'vpsDeploy.error.register_failed.hint': 'Your server is installed, but owner registration did not finish. Retry or check your credentials.',
  'vpsDeploy.error.cancelled.title': 'Deployment cancelled',
  'vpsDeploy.error.cancelled.hint': 'The deployment was stopped before completion.',
  'vpsDeploy.error.bridge_unavailable.title': 'Desktop deploy bridge unavailable',
  'vpsDeploy.error.bridge_unavailable.hint': 'VPS auto-deployment requires the Clowder desktop app.',
  'vpsDeploy.error.network.title': 'Network error',
  'vpsDeploy.error.network.hint': 'Check your internet connection and retry.',
  'vpsDeploy.error.bad_input.title': 'Invalid deployment settings',
  'vpsDeploy.error.bad_input.hint': 'Review your VPS address, credentials, and domain settings.',
  'vpsDeploy.error.app_locked.title': 'Clowder is locked',
  'vpsDeploy.error.app_locked.hint': 'Unlock Clowder first, then retry deployment.',
  'vpsDeploy.error.unknown.title': 'Deployment failed',
  'vpsDeploy.error.unknown.hint': 'Check the technical log and retry.',

  'vpsDeploy.owner.banner': 'Your Clowder Server is live at {url}',
  'vpsDeploy.owner.title': 'Create your owner account',
  'vpsDeploy.owner.desc': 'Set a username and strong password for your new server. Your password stays encrypted end-to-end.',
  'vpsDeploy.owner.usernameLabel': 'Owner username',
  'vpsDeploy.owner.usernameHint': '3–32 characters: lowercase letters, numbers, dots, underscores, or hyphens.',
  'vpsDeploy.owner.displayNameLabel': 'Display name (optional)',
  'vpsDeploy.owner.displayNamePlaceholder': 'Your name',
  'vpsDeploy.owner.passwordLabel': 'Password',
  'vpsDeploy.owner.passwordHint': 'At least 12 characters.',
  'vpsDeploy.owner.passwordRepeatLabel': 'Confirm password',
  'vpsDeploy.owner.deviceLabel': 'This device name',
  'vpsDeploy.owner.initialProjectLabel': 'First project name (optional)',
  'vpsDeploy.owner.initialProjectPlaceholder': 'e.g. Production Infrastructure',
  'vpsDeploy.owner.initialGroupLabel': 'Host group to sync (optional)',
  'vpsDeploy.owner.initialGroupNone': 'Skip for now',
  'vpsDeploy.owner.submit': 'Create Owner Account',
  'vpsDeploy.owner.submitting': 'Creating account…',
  'vpsDeploy.owner.badUsername': 'Use 3–32 characters (letters, numbers, ".", "_", "-"), starting with a letter or number.',
  'vpsDeploy.owner.passwordTooShort': 'Password must be at least 12 characters.',
  'vpsDeploy.owner.passwordMismatch': 'Passwords do not match.',

  'vpsDeploy.recovery.title': 'Save your 128-bit Recovery Code',
  'vpsDeploy.recovery.desc': 'This code is shown once. Save it in a password manager — it is the only way to recover your account if you lose your password.',
  'vpsDeploy.recovery.serverSummary': 'Server: {url} · Owner: @{username}',
  'vpsDeploy.recovery.copy': 'Copy',
  'vpsDeploy.recovery.copied': 'Copied',
  'vpsDeploy.recovery.confirmLabel': 'I saved the recovery code',
  'vpsDeploy.recovery.finish': 'Finish & Open Project',
  'vpsDeploy.recovery.finishing': 'Finishing…',
  'vpsDeploy.recovery.partialWarning': 'The account may already exist on the server. Save this recovery code before closing.',
};

type TranslateFn = (
  key: string,
  values?: Record<string, string | number | boolean | null | undefined>,
) => string;

function tx(
  t: TranslateFn,
  key: string,
  values?: Record<string, string | number | boolean | null | undefined>,
): string {
  const translated = t(key, values);
  if (translated !== key) return translated;
  const fallback = VPS_DEPLOY_I18N_FALLBACKS[key] ?? key;
  if (!values) return fallback;
  return fallback
    .replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
      const value = values[name];
      return value === null || value === undefined ? match : String(value);
    })
    .replace(/\{(\w+)\}/g, (_match, name: string) => {
      const value = values[name];
      return value === null || value === undefined ? '' : String(value);
    });
}

const WRAP_BUTTON = 'h-auto min-h-9 max-w-full whitespace-normal py-1.5 text-center [overflow-wrap:anywhere]';
const WRAP_SM_BUTTON = 'h-auto min-h-8 max-w-full whitespace-normal py-1 text-center [overflow-wrap:anywhere]';
const MAX_LOG_LINES = 500;

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function parseIpv4Octets(value?: string): [number, number, number, number] | null {
  const trimmed = value?.trim() ?? '';
  const match = IPV4_RE.exec(trimmed);
  if (!match) return null;
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets as [number, number, number, number];
}

export function isPrivateIpv4(hostOrIp?: string): boolean {
  const octets = parseIpv4Octets(hostOrIp);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function computeSslipPreview(hostOrIp?: string, suggested?: string): string | null {
  const cleanSuggested = suggested?.trim();
  if (cleanSuggested) return cleanSuggested;
  const octets = parseIpv4Octets(hostOrIp);
  if (!octets) return null;
  return `${octets.join('-')}.sslip.io`;
}

export function isValidCustomDomain(raw: string): boolean {
  const domain = raw.trim().replace(/\.$/, '');
  if (!domain || domain.length > 253) return false;
  if (domain.includes('://') || domain.includes('/') || domain.includes(':') || /\s/.test(domain)) {
    return false;
  }
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  return labels.every((label) => DOMAIN_LABEL_RE.test(label));
}

export function isSshDeployableHost(host: Host): boolean {
  if (!host.hostname?.trim()) return false;
  return !host.protocol || host.protocol === 'ssh';
}

type VpsDeployVaultHostTargetWithAgent = VpsDeployVaultHostTarget & { useSshAgent?: boolean };
type VpsDeployTargetWithAgent = VpsDeployTarget & { useSshAgent?: boolean };

function isBlockingPortUse(portCheck: { inUse: boolean; process?: string } | undefined): boolean {
  return Boolean(portCheck?.inUse && portCheck.process?.trim().toLowerCase() !== 'caddy');
}

export function resolveVaultHostTarget(
  host: Host,
  options?: {
    keys?: readonly SSHKey[];
    identities?: readonly Identity[];
    sudoPassword?: string;
  },
): VpsDeployVaultHostTargetWithAgent {
  const identity = host.identityId
    ? options?.identities?.find((item) => item.id === host.identityId)
    : undefined;
  const keyId = host.identityFileId ?? identity?.keyId;
  const sshKey = keyId ? options?.keys?.find((item) => item.id === keyId) : undefined;
  const username = identity?.username?.trim() || host.username?.trim() || 'root';
  const port = Number.isInteger(host.port) && (host.port ?? 0) > 0 ? host.port : 22;
  const password = host.password || identity?.password;
  const privateKey = sshKey?.privateKey;
  const passphrase = sshKey?.passphrase;

  let authMethod: VpsDeployAuthMethod = 'auto';
  if (host.useSshAgent) {
    authMethod = 'agent';
  } else if (privateKey || host.authMethod === 'key' || identity?.authMethod === 'key') {
    authMethod = 'key';
  } else if (password || host.authMethod === 'password' || identity?.authMethod === 'password') {
    authMethod = 'password';
  }

  return {
    mode: 'vault_host',
    hostId: host.id,
    host: host.hostname.trim(),
    port,
    username,
    authMethod,
    ...(authMethod === 'agent' ? { useSshAgent: true } : {}),
    ...(password ? { password } : {}),
    ...(privateKey ? { privateKey } : {}),
    ...(passphrase ? { passphrase } : {}),
    ...(options?.sudoPassword ? { sudoPassword: options.sudoPassword } : {}),
  };
}

export function describeVpsDeployError(
  t: TranslateFn,
  error: VpsDeployError,
): { title: string; hint: string; detail?: string } {
  const knownCodes = new Set([
    'unsupported_os',
    'unsupported_arch',
    'no_systemd',
    'no_sudo',
    'port_in_use',
    'already_installed',
    'private_ip_sslip',
    'domain_invalid',
    'dns_mismatch',
    'ssh_connect_failed',
    'ssh_auth_failed',
    'ssh_timeout',
    'https_failed',
    'install_failed',
    'register_failed',
    'cancelled',
    'bridge_unavailable',
    'network',
    'bad_input',
    'app_locked',
  ]);
  const code = knownCodes.has(error.code) ? error.code : 'unknown';
  const title = tx(t, `vpsDeploy.error.${code}.title`);
  const hint = tx(t, `vpsDeploy.error.${code}.hint`);
  const rawDetail = (error.details || error.message || '').trim();
  const detail = rawDetail && rawDetail !== title && rawDetail !== hint ? rawDetail : undefined;
  return { title, hint, detail };
}

function isVpsFailure<T extends object>(
  res: VpsDeployResult<T>,
): res is { ok: false; error: VpsDeployError } {
  return res.ok === false || 'error' in res;
}

function getVpsDeployBridge(): NetcattyVpsDeployBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { netcatty?: NetcattyBridge }).netcatty?.vpsDeploy;
}

function initialStepStates(): Record<VpsDeployStep, VpsDeployStepState> {
  return {
    preflight: 'pending',
    install: 'pending',
    https: 'pending',
    register: 'pending',
    ready: 'pending',
  };
}

function estimateProgressFromSteps(states: Record<VpsDeployStep, VpsDeployStepState>): number {
  let score = 0;
  for (const step of VPS_DEPLOY_STEPS) {
    const s = states[step];
    if (s === 'completed' || s === 'skipped') score += 20;
    else if (s === 'running') score += 10;
  }
  return Math.min(100, Math.max(5, score));
}

function normalizeServerUrlFromDomain(domainOrUrl?: string): string {
  const clean = (domainOrUrl ?? '').trim();
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) return clean.replace(/\/+$/, '');
  return `https://${clean.replace(/\/+$/, '')}`;
}

export interface VpsDeployCompletedPayload {
  deployId: string;
  serverUrl: string;
  domain: string;
  account?: ClowderServerAccount;
  projectId?: ClowderProjectId;
  alreadyInstalled?: boolean;
}

export interface VpsDeployWizardPanelProps {
  /** Saved vault hosts for 1-click SSH target selection. */
  hosts?: readonly Host[];
  /** Optional SSH keys & identities used to resolve vault host auth. */
  keys?: readonly SSHKey[];
  identities?: readonly Identity[];
  /** Optional vault object convenience alias for hosts/keys/identities. */
  vault?: Pick<SyncableVaultData, 'hosts' | 'keys' | 'identities'>;
  /** Optional free top-level groups to optionally create an initial project after setup. */
  groupPaths?: readonly string[];
  /** Optional pre-filled owner account credentials. */
  defaultOwnerAccount?: {
    username: string;
    displayName?: string;
    password?: string;
  };
  /** When true and valid defaultOwnerAccount is provided, pass registerAccount to deploy(). */
  autoRegisterOwner?: boolean;
  /** Called when the user finishes setup (after confirming the recovery code) or connects to an existing server. */
  onComplete?: (result: VpsDeployCompletedPayload) => void;
  /** Called when an already-installed VPS is detected and user clicks "Connect to existing server". */
  onConnectExistingServer?: (info: { serverUrl: string; domain: string; version?: string }) => void;
  /** Called if an initial project was created during finish. */
  onOpenProject?: (projectId: ClowderProjectId) => void;
  /** Optional explicit bridge override (defaults to `window.netcatty.vpsDeploy`). */
  vpsDeployBridge?: NetcattyVpsDeployBridge;
  /** Called to close a surrounding modal/drawer. */
  onClose?: () => void;
  /** Notifies a surrounding modal when closing must be locked (during deploy or unconfirmed recovery code). */
  onLockCloseChange?: (locked: boolean) => void;
}

export interface VpsDeployWizardProps extends Omit<VpsDeployWizardPanelProps, 'onClose' | 'onLockCloseChange'> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

type WizardPhase = 'configure' | 'connect_existing' | 'deploying' | 'owner' | 'recovery';
type TargetInputMode = 'vault' | 'manual';
type DeployRunStatus = 'idle' | 'running' | 'succeeded' | 'failed' | 'cancelled';

const Field: React.FC<{
  label: string;
  htmlFor?: string;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}> = ({ label, htmlFor, hint, error, children }) => (
  <div className="min-w-0 space-y-1">
    <Label htmlFor={htmlFor} className="block text-xs font-medium [overflow-wrap:anywhere]">
      {label}
    </Label>
    {children}
    {error ? (
      <p className="text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere]" role="alert">
        {error}
      </p>
    ) : hint ? (
      <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{hint}</p>
    ) : null}
  </div>
);

const StepIcon: React.FC<{ state: VpsDeployStepState }> = ({ state }) => {
  switch (state) {
    case 'completed':
      return <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400" />;
    case 'running':
      return <Loader2 size={16} className="mt-0.5 shrink-0 animate-spin text-primary" />;
    case 'failed':
      return <XCircle size={16} className="mt-0.5 shrink-0 text-red-600 dark:text-red-400" />;
    case 'skipped':
      return <MinusCircle size={16} className="mt-0.5 shrink-0 text-muted-foreground" />;
    default:
      return <Circle size={16} className="mt-0.5 shrink-0 text-muted-foreground/50" />;
  }
};

export const VpsDeployWizardPanel: React.FC<VpsDeployWizardPanelProps> = ({
  hosts,
  keys,
  identities,
  vault,
  groupPaths = [],
  defaultOwnerAccount,
  autoRegisterOwner = false,
  onComplete,
  onConnectExistingServer,
  onOpenProject,
  vpsDeployBridge,
  onClose,
  onLockCloseChange,
}) => {
  const { t } = useI18n();
  const bridge = vpsDeployBridge ?? getVpsDeployBridge();

  const resolvedHosts = useMemo(() => hosts ?? vault?.hosts ?? [], [hosts, vault?.hosts]);
  const resolvedKeys = useMemo(() => keys ?? vault?.keys ?? [], [keys, vault?.keys]);
  const resolvedIdentities = useMemo(() => identities ?? vault?.identities ?? [], [identities, vault?.identities]);
  const sshHosts = useMemo(() => resolvedHosts.filter(isSshDeployableHost), [resolvedHosts]);

  const [phase, setPhase] = useState<WizardPhase>('configure');

  // Step 1: target & domain state
  const [targetMode, setTargetMode] = useState<TargetInputMode>(() => (sshHosts.length > 0 ? 'vault' : 'manual'));
  const [selectedHostId, setSelectedHostId] = useState<string>(() => sshHosts[0]?.id ?? '');
  const [manualHost, setManualHost] = useState('');
  const [manualPort, setManualPort] = useState('22');
  const [manualUsername, setManualUsername] = useState('root');
  const [manualAuthMethod, setManualAuthMethod] = useState<Exclude<VpsDeployAuthMethod, 'auto'>>('password');
  const [manualPassword, setManualPassword] = useState('');
  const [manualPrivateKey, setManualPrivateKey] = useState('');
  const [manualPassphrase, setManualPassphrase] = useState('');
  const [sudoPassword, setSudoPassword] = useState('');

  const [domainMode, setDomainMode] = useState<VpsDeployDomainMode>('sslip');
  const [customDomain, setCustomDomain] = useState('');
  const [email, setEmail] = useState('');
  const [step1Touched, setStep1Touched] = useState(false);

  // Preflight & doctor state
  const [checkingVps, setCheckingVps] = useState(false);
  const [preflight, setPreflight] = useState<VpsDeployPreflightInfo | null>(null);
  const [preflightError, setPreflightError] = useState<VpsDeployError | null>(null);
  const [runningDoctor, setRunningDoctor] = useState(false);
  const [doctor, setDoctor] = useState<VpsDeployDoctorInfo | null>(null);
  const [doctorError, setDoctorError] = useState<VpsDeployError | null>(null);

  // Connect existing server inline form state
  const [existingServerInfo, setExistingServerInfo] = useState<{ serverUrl: string; domain: string; version?: string } | null>(null);
  const [existingUsername, setExistingUsername] = useState('');
  const [existingPassword, setExistingPassword] = useState('');
  const [existingConnecting, setExistingConnecting] = useState(false);
  const [existingError, setExistingError] = useState<string | null>(null);

  // Step 2: deploy progress state
  const [deployStatus, setDeployStatus] = useState<DeployRunStatus>('idle');
  const [stepStates, setStepStates] = useState<Record<VpsDeployStep, VpsDeployStepState>>(initialStepStates);
  const [stepMessages, setStepMessages] = useState<Partial<Record<VpsDeployStep, string>>>({});
  const [progressPct, setProgressPct] = useState(0);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [logOpen, setLogOpen] = useState(false);
  const [deployError, setDeployError] = useState<VpsDeployError | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [deployComplete, setDeployComplete] = useState<VpsDeployCompleteInfo | null>(null);

  const activeDeployIdRef = useRef<string | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);

  // Step 3: owner account & recovery code state
  const [ownerUsername, setOwnerUsername] = useState(() => defaultOwnerAccount?.username ?? '');
  const [ownerDisplayName, setOwnerDisplayName] = useState(() => defaultOwnerAccount?.displayName ?? '');
  const [ownerPassword, setOwnerPassword] = useState(() => defaultOwnerAccount?.password ?? '');
  const [ownerPasswordRepeat, setOwnerPasswordRepeat] = useState(() => defaultOwnerAccount?.password ?? '');
  const [ownerDeviceName, setOwnerDeviceName] = useState(() => defaultServerDeviceName(detectPlatform()));
  const [initialProjectName, setInitialProjectName] = useState('');
  const [initialGroupPath, setInitialGroupPath] = useState('');
  const [ownerTouched, setOwnerTouched] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [registerError, setRegisterError] = useState<string | null>(null);

  const [registeredAccount, setRegisteredAccount] = useState<ClowderServerAccount | null>(null);
  const [registeredServerId, setRegisteredServerId] = useState<string | null>(null);
  const [registeredUsername, setRegisteredUsername] = useState<string>('');
  const [recoveryCode, setRecoveryCode] = useState<string>('');
  const [recoveryPartialWarning, setRecoveryPartialWarning] = useState(false);
  const [recoveryCopied, setRecoveryCopied] = useState(false);
  const [recoverySaved, setRecoverySaved] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const recoveryConfirmedRef = useRef(false);

  // Keep selectedHostId synced if vault hosts change
  useEffect(() => {
    if (sshHosts.length === 0) {
      if (targetMode === 'vault') setTargetMode('manual');
      return;
    }
    if (!sshHosts.some((h) => h.id === selectedHostId)) {
      setSelectedHostId(sshHosts[0].id);
    }
  }, [selectedHostId, sshHosts, targetMode]);

  // Cleanup active progress subscription on unmount
  useEffect(() => () => {
    unsubscribeRef.current?.();
    unsubscribeRef.current = null;
    activeDeployIdRef.current = null;
  }, []);

  const closeLocked =
    (phase === 'deploying' && deployStatus === 'running')
    || (phase === 'owner' && registering)
    || (phase === 'recovery' && !recoverySaved)
    || finishing;

  useEffect(() => {
    onLockCloseChange?.(closeLocked);
  }, [closeLocked, onLockCloseChange]);

  const selectedHost = useMemo(
    () => sshHosts.find((h) => h.id === selectedHostId) ?? null,
    [selectedHostId, sshHosts],
  );

  const clearInspection = useCallback(() => {
    setPreflight(null);
    setPreflightError(null);
    setDoctor(null);
    setDoctorError(null);
    setSudoPassword('');
  }, []);

  const currentHostAddress = targetMode === 'vault'
    ? (selectedHost?.hostname?.trim() ?? '')
    : manualHost.trim();

  const currentUsername = targetMode === 'vault'
    ? (selectedHost
      ? (resolvedIdentities.find((i) => i.id === selectedHost.identityId)?.username || selectedHost.username || 'root')
      : 'root')
    : (manualUsername.trim() || 'root');

  const showSudoPasswordField = currentUsername !== 'root' || Boolean(preflight?.sudoRequiresPassword);

  const sslipPreview = useMemo(
    () => computeSslipPreview(preflight?.publicIp || currentHostAddress, preflight?.suggestedSslipDomain),
    [currentHostAddress, preflight?.publicIp, preflight?.suggestedSslipDomain],
  );

  const privateIpWarning = domainMode === 'sslip' && !preflight?.publicIp && isPrivateIpv4(currentHostAddress);

  // Target validation
  const portNumber = Number(manualPort);
  const manualHostError = step1Touched && targetMode === 'manual' && !manualHost.trim()
    ? tx(t, 'vpsDeploy.target.badHost')
    : undefined;
  const manualPortError = step1Touched && targetMode === 'manual'
    && (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535)
    ? tx(t, 'vpsDeploy.target.badPort')
    : undefined;
  const manualUserError = step1Touched && targetMode === 'manual' && !manualUsername.trim()
    ? tx(t, 'vpsDeploy.target.badUsername')
    : undefined;
  const manualPasswordError = step1Touched && targetMode === 'manual'
    && manualAuthMethod === 'password' && !manualPassword
    ? tx(t, 'vpsDeploy.target.missingPassword')
    : undefined;
  const manualKeyError = step1Touched && targetMode === 'manual'
    && manualAuthMethod === 'key' && !manualPrivateKey.trim()
    ? tx(t, 'vpsDeploy.target.missingKey')
    : undefined;
  const customDomainError = step1Touched && domainMode === 'custom' && !isValidCustomDomain(customDomain)
    ? tx(t, 'vpsDeploy.domain.custom.invalid')
    : undefined;

  const buildTarget = useCallback((): VpsDeployTargetWithAgent | null => {
    const effectiveSudoPassword = showSudoPasswordField && sudoPassword ? sudoPassword : undefined;
    if (targetMode === 'vault') {
      if (!selectedHost) return null;
      return resolveVaultHostTarget(selectedHost, {
        keys: resolvedKeys,
        identities: resolvedIdentities,
        sudoPassword: effectiveSudoPassword,
      });
    }
    const host = manualHost.trim();
    const username = manualUsername.trim();
    const port = Number(manualPort);
    if (!host || !username || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (manualAuthMethod === 'password' && !manualPassword) return null;
    if (manualAuthMethod === 'key' && !manualPrivateKey.trim()) return null;
    return {
      mode: 'direct',
      host,
      port,
      username,
      authMethod: manualAuthMethod,
      ...(manualAuthMethod === 'agent' ? { useSshAgent: true } : {}),
      ...(manualAuthMethod === 'password' ? { password: manualPassword } : {}),
      ...(manualAuthMethod === 'key'
        ? {
            privateKey: manualPrivateKey.trim(),
            ...(manualPassphrase ? { passphrase: manualPassphrase } : {}),
          }
        : {}),
      ...(effectiveSudoPassword ? { sudoPassword: effectiveSudoPassword } : {}),
    };
  }, [
    manualAuthMethod,
    manualHost,
    manualPassphrase,
    manualPassword,
    manualPort,
    manualPrivateKey,
    manualUsername,
    resolvedIdentities,
    resolvedKeys,
    selectedHost,
    showSudoPasswordField,
    sudoPassword,
    targetMode,
  ]);

  const handleCheckVps = useCallback(async () => {
    setStep1Touched(true);
    const target = buildTarget();
    if (!target || !bridge) return;
    setCheckingVps(true);
    setPreflightError(null);
    setDoctor(null);
    setDoctorError(null);
    try {
      const res = await bridge.preflight(target);
      if (isVpsFailure(res)) {
        setPreflight(null);
        setPreflightError(res.error);
      } else {
        setPreflight(res);
      }
    } catch {
      setPreflight(null);
      setPreflightError({ code: 'unknown', message: tx(t, 'vpsDeploy.error.unknown.title') });
    } finally {
      setCheckingVps(false);
    }
  }, [bridge, buildTarget, t]);

  const handleRunDoctor = useCallback(async () => {
    const target = buildTarget();
    if (!target || !bridge) return;
    setRunningDoctor(true);
    setDoctorError(null);
    try {
      const res = await bridge.doctor(target);
      if (isVpsFailure(res)) {
        setDoctor(null);
        setDoctorError(res.error);
      } else {
        setDoctor(res);
      }
    } catch {
      setDoctor(null);
      setDoctorError({ code: 'unknown', message: tx(t, 'vpsDeploy.error.unknown.title') });
    } finally {
      setRunningDoctor(false);
    }
  }, [bridge, buildTarget, t]);

  const openExistingServerFlow = useCallback((info: { serverUrl: string; domain: string; version?: string }) => {
    if (onConnectExistingServer) {
      onConnectExistingServer(info);
      return;
    }
    setExistingServerInfo(info);
    setExistingUsername('');
    setExistingPassword('');
    setExistingError(null);
    setPhase('connect_existing');
  }, [onConnectExistingServer]);

  const handleExistingSignIn = useCallback(async () => {
    if (!existingServerInfo) return;
    setExistingConnecting(true);
    setExistingError(null);
    const res = await serverAccountsStore.call('clowderServerLogin', {
      url: existingServerInfo.serverUrl,
      username: existingUsername.trim(),
      password: existingPassword,
      deviceName: ownerDeviceName.trim() || defaultServerDeviceName(detectPlatform()),
    });
    setExistingPassword('');
    setExistingConnecting(false);
    if ('error' in res) {
      setExistingError(t(serverErrorMessageKey(res.error.code)));
      return;
    }
    await serverAccountsStore.refresh();
    toast.success(tx(t, 'vpsDeploy.connectExisting.done', { host: serverHost(res.account.url) }));
    onComplete?.({
      deployId: '',
      serverUrl: res.account.url,
      domain: existingServerInfo.domain,
      account: res.account,
      alreadyInstalled: true,
    });
    onClose?.();
  }, [existingPassword, existingServerInfo, existingUsername, onClose, onComplete, ownerDeviceName, t]);

  const handleRegisterOwner = useCallback(async (override?: {
    serverUrl: string;
    setupCode: string;
    username: string;
    displayName: string;
    password: string;
    deviceName: string;
  }) => {
    const serverUrl = override?.serverUrl ?? deployComplete?.serverUrl ?? '';
    const setupCode = override?.setupCode ?? deployComplete?.setupCode ?? '';
    const cleanUsername = (override?.username ?? ownerUsername).trim();
    const cleanDisplayName = (override?.displayName ?? ownerDisplayName).trim() || cleanUsername;
    const cleanPassword = override?.password ?? ownerPassword;
    const cleanDeviceName = (override?.deviceName ?? ownerDeviceName).trim() || defaultServerDeviceName(detectPlatform());

    if (!override) {
      setOwnerTouched(true);
      const pwCheck = checkNewServerPassword(ownerPassword, ownerPasswordRepeat);
      if (!isValidServerUsername(cleanUsername) || pwCheck !== 'ok') return;
    }
    if (!serverUrl || !setupCode.trim()) return;

    setRegistering(true);
    setRegisterError(null);
    const trimmedCode = setupCode.trim();
    const payload = trimmedCode.startsWith('clowder:setup:')
      ? {
          code: trimmedCode,
          username: cleanUsername,
          displayName: cleanDisplayName,
          password: cleanPassword,
          deviceName: cleanDeviceName,
        }
      : {
          url: serverUrl,
          setupCode: trimmedCode,
          username: cleanUsername,
          displayName: cleanDisplayName,
          password: cleanPassword,
          deviceName: cleanDeviceName,
        };

    const res = await serverAccountsStore.call('clowderServerRegister', payload);
    setOwnerPassword('');
    setOwnerPasswordRepeat('');
    setRegistering(false);

    if ('error' in res) {
      if (res.recoveryCode) {
        setRegisteredAccount(null);
        setRegisteredServerId(null);
        setRegisteredUsername(cleanUsername);
        setRecoveryCode(res.recoveryCode);
        setRecoveryPartialWarning(true);
        setRecoverySaved(false);
        setRecoveryCopied(false);
        setPhase('recovery');
        return;
      }
      setRegisterError(t(serverErrorMessageKey(res.error.code)));
      return;
    }

    setRegisteredAccount(res.account);
    setRegisteredServerId(res.account.serverId);
    setRegisteredUsername(res.account.username);
    setRecoveryCode(res.recoveryCode);
    setRecoveryPartialWarning(false);
    setRecoverySaved(false);
    setRecoveryCopied(false);
    setPhase('recovery');
  }, [deployComplete, ownerDeviceName, ownerDisplayName, ownerPassword, ownerPasswordRepeat, ownerUsername, t]);

  const startDeploy = useCallback(async () => {
    setStep1Touched(true);
    const target = buildTarget();
    if (!target || !bridge) return;
    if (domainMode === 'custom' && !isValidCustomDomain(customDomain)) return;

    unsubscribeRef.current?.();
    unsubscribeRef.current = null;

    const deployId = `vps_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    activeDeployIdRef.current = deployId;

    const startStates: Record<VpsDeployStep, VpsDeployStepState> = {
      preflight: 'running',
      install: 'pending',
      https: 'pending',
      register: 'pending',
      ready: 'pending',
    };
    setStepStates(startStates);
    setStepMessages({});
    setProgressPct(5);
    setLogLines([]);
    setDeployError(null);
    setDeployComplete(null);
    setCancelling(false);
    setDeployStatus('running');
    setPhase('deploying');

    const handleProgressEvent = (event: VpsDeployEvent) => {
      if (activeDeployIdRef.current !== event.deployId) return;
      setStepStates((prev) => {
        const next = { ...prev, [event.step]: event.state };
        const stepIdx = VPS_DEPLOY_STEPS.indexOf(event.step);
        if (stepIdx > 0 && (event.state === 'running' || event.state === 'completed')) {
          for (let i = 0; i < stepIdx; i += 1) {
            const earlier = VPS_DEPLOY_STEPS[i];
            if (next[earlier] === 'pending' || next[earlier] === 'running') {
              next[earlier] = 'completed';
            }
          }
        }
        if (typeof event.progress !== 'number') {
          setProgressPct(estimateProgressFromSteps(next));
        }
        return next;
      });
      if (typeof event.progress === 'number') {
        setProgressPct(Math.max(0, Math.min(100, Math.round(event.progress))));
      }
      if (event.message) {
        setStepMessages((prev) => ({ ...prev, [event.step]: event.message }));
      }
      if (event.logLine) {
        const cleanLine = event.logLine.replace(/\r$/, '');
        if (cleanLine) {
          setLogLines((prev) => {
            const appended = [...prev, cleanLine];
            return appended.length > MAX_LOG_LINES ? appended.slice(appended.length - MAX_LOG_LINES) : appended;
          });
        }
      }
      if (event.state === 'failed' && event.error) {
        setDeployError(event.error);
      }
    };

    unsubscribeRef.current = bridge.onProgress(handleProgressEvent);

    const canAutoRegister = Boolean(
      autoRegisterOwner
      && defaultOwnerAccount?.username
      && defaultOwnerAccount?.password
      && isValidServerUsername(defaultOwnerAccount.username)
      && checkNewServerPassword(defaultOwnerAccount.password, defaultOwnerAccount.password) === 'ok',
    );

    const config: VpsDeployConfig = {
      deployId,
      target,
      domainMode,
      ...(domainMode === 'custom'
        ? {
            customDomain: customDomain.trim().replace(/\.$/, ''),
            ...(email.trim() ? { email: email.trim() } : {}),
          }
        : {}),
      ...(canAutoRegister && defaultOwnerAccount
        ? {
            registerAccount: {
              username: defaultOwnerAccount.username.trim(),
              displayName: defaultOwnerAccount.displayName?.trim() || defaultOwnerAccount.username.trim(),
              password: defaultOwnerAccount.password!,
              deviceName: ownerDeviceName.trim() || defaultServerDeviceName(detectPlatform()),
            },
          }
        : {}),
    };

    try {
      const res = await bridge.deploy(config);
      if (activeDeployIdRef.current !== deployId) return;
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      setCancelling(false);

      if (isVpsFailure(res)) {
        setStepStates((prev) => {
          const failedStep = res.error.step
            ?? VPS_DEPLOY_STEPS.find((step) => prev[step] === 'running')
            ?? 'preflight';
          return { ...prev, [failedStep]: 'failed' };
        });
        setDeployError(res.error);
        setDeployStatus(res.error.code === 'cancelled' ? 'cancelled' : 'failed');
        return;
      }

      setDeployComplete(res);
      setDeployStatus('succeeded');
      setProgressPct(100);
      setStepStates({
        preflight: 'completed',
        install: 'completed',
        https: 'completed',
        register: res.registeredAccount ? 'completed' : 'skipped',
        ready: 'completed',
      });

      if (res.registeredAccount) {
        setRegisteredAccount(null);
        setRegisteredServerId(res.registeredAccount.serverId);
        setRegisteredUsername(res.registeredAccount.username);
        setRecoveryCode(res.registeredAccount.recoveryCode);
        setRecoveryPartialWarning(false);
        setRecoverySaved(false);
        setRecoveryCopied(false);
        void serverAccountsStore.refresh();
        setPhase('recovery');
        return;
      }

      if (res.setupCode) {
        if (canAutoRegister && defaultOwnerAccount?.password) {
          setPhase('owner');
          await handleRegisterOwner({
            serverUrl: res.serverUrl,
            setupCode: res.setupCode,
            username: defaultOwnerAccount.username.trim(),
            displayName: defaultOwnerAccount.displayName?.trim() || defaultOwnerAccount.username.trim(),
            password: defaultOwnerAccount.password,
            deviceName: ownerDeviceName.trim() || defaultServerDeviceName(detectPlatform()),
          });
          return;
        }
        setOwnerTouched(false);
        setRegisterError(null);
        setPhase('owner');
        return;
      }

      // Already installed or setup completed without a setup code
      openExistingServerFlow({
        serverUrl: res.serverUrl,
        domain: res.domain,
        version: res.version,
      });
    } catch {
      if (activeDeployIdRef.current !== deployId) return;
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      setCancelling(false);
      setStepStates((prev) => {
        const running = VPS_DEPLOY_STEPS.find((step) => prev[step] === 'running') ?? 'preflight';
        return { ...prev, [running]: 'failed' };
      });
      setDeployError({ code: 'unknown', message: tx(t, 'vpsDeploy.error.unknown.title') });
      setDeployStatus('failed');
    }
  }, [
    autoRegisterOwner,
    bridge,
    buildTarget,
    customDomain,
    defaultOwnerAccount,
    domainMode,
    email,
    handleRegisterOwner,
    openExistingServerFlow,
    ownerDeviceName,
    t,
  ]);

  const handleCancelDeploy = useCallback(async () => {
    const deployId = activeDeployIdRef.current;
    if (!deployId || !bridge || cancelling) return;
    setCancelling(true);
    try {
      await bridge.cancel(deployId);
    } catch {
      // Let deploy() resolve or allow retry if cancel IPC failed.
      setCancelling(false);
    }
  }, [bridge, cancelling]);

  const handleCopyRecovery = useCallback(async () => {
    if (!recoveryCode) return;
    try {
      await navigator.clipboard?.writeText(recoveryCode);
      setRecoveryCopied(true);
      toast.success(tx(t, 'vpsDeploy.recovery.copied'));
    } catch {
      toast.error(t('clowderServer.error.unknown'));
    }
  }, [recoveryCode, t]);

  const handleFinish = useCallback(async () => {
    if (!recoverySaved || finishing) return;
    setFinishing(true);
    setFinishError(null);

    if (registeredServerId && !recoveryConfirmedRef.current) {
      const confirmRes = await serverAccountsStore.call('clowderServerConfirmRecovery', { serverId: registeredServerId });
      if (!('error' in confirmRes)) {
        recoveryConfirmedRef.current = true;
      }
    }
    await serverAccountsStore.refresh();

    let createdProjectId: ClowderProjectId | undefined;
    if (registeredServerId && initialProjectName.trim() && initialGroupPath) {
      const created = await createWindowServerProject(
        { serverId: registeredServerId },
        { name: initialProjectName.trim(), groupPath: initialGroupPath },
      );
      if (created.ok === false) {
        setFinishing(false);
        setFinishError(describeServerProjectsError(t, created.error));
        return;
      }
      createdProjectId = created.projectId;
      onOpenProject?.(created.projectId);
    }

    const payload: VpsDeployCompletedPayload = {
      deployId: deployComplete?.deployId ?? activeDeployIdRef.current ?? '',
      serverUrl: deployComplete?.serverUrl ?? registeredAccount?.url ?? '',
      domain: deployComplete?.domain ?? (registeredAccount ? serverHost(registeredAccount.url) : ''),
      ...(registeredAccount ? { account: registeredAccount } : {}),
      ...(createdProjectId ? { projectId: createdProjectId } : {}),
    };

    // Clear sensitive material from component state before finishing.
    setRecoveryCode('');
    setManualPassword('');
    setManualPrivateKey('');
    setManualPassphrase('');
    setSudoPassword('');
    setFinishing(false);

    onComplete?.(payload);
    onClose?.();
  }, [
    deployComplete,
    finishing,
    initialGroupPath,
    initialProjectName,
    onClose,
    onComplete,
    onOpenProject,
    recoverySaved,
    registeredAccount,
    registeredServerId,
    t,
  ]);

  const ownerPwCheck = checkNewServerPassword(ownerPassword, ownerPasswordRepeat);
  const ownerUsernameError = ownerTouched && !isValidServerUsername(ownerUsername)
    ? tx(t, 'vpsDeploy.owner.badUsername')
    : undefined;
  const ownerPasswordError = ownerTouched && ownerPwCheck !== 'ok'
    ? tx(t, ownerPwCheck === 'tooShort' ? 'vpsDeploy.owner.passwordTooShort' : 'vpsDeploy.owner.passwordMismatch')
    : undefined;

  const activeStepNumber = phase === 'configure' || phase === 'connect_existing'
    ? 1
    : phase === 'deploying'
      ? 2
      : 3;

  const targetDisplayLabel = targetMode === 'vault' && selectedHost
    ? `${selectedHost.label || selectedHost.hostname} (${selectedHost.hostname})`
    : `${manualUsername.trim() || 'root'}@${manualHost.trim() || 'vps'}`;

  const domainDisplayLabel = domainMode === 'custom'
    ? customDomain.trim()
    : (sslipPreview ?? tx(t, 'vpsDeploy.domain.sslip.fallback'));

  const preflightHasBlockers = Boolean(
    preflight && (
      !preflight.osSupported
      || !preflight.archSupported
      || !preflight.hasSystemd
      || (!preflight.isRoot && !preflight.hasSudo)
      || isBlockingPortUse(preflight.ports.http80)
      || isBlockingPortUse(preflight.ports.https443)
      || preflight.blockers.length > 0
    ),
  );

  const existingPreflightUrl = preflight?.existingDomain
    ? normalizeServerUrlFromDomain(preflight.existingDomain)
    : currentHostAddress
      ? normalizeServerUrlFromDomain(sslipPreview || currentHostAddress)
      : '';

  const preflightErrorView = preflightError ? describeVpsDeployError(t, preflightError) : null;
  const doctorErrorView = doctorError ? describeVpsDeployError(t, doctorError) : null;
  const deployErrorView = deployError ? describeVpsDeployError(t, deployError) : null;

  return (
    <div className="min-w-0 space-y-4" data-vps-deploy-wizard data-vps-phase={phase}>
      {/* Step indicator */}
      <div className="flex flex-wrap items-center gap-2 text-xs" aria-label="Deployment progress">
        {[
          { num: 1, label: tx(t, 'vpsDeploy.wizardStep.configure') },
          { num: 2, label: tx(t, 'vpsDeploy.wizardStep.deploying') },
          { num: 3, label: tx(t, 'vpsDeploy.wizardStep.owner') },
        ].map((item) => {
          const isCurrent = activeStepNumber === item.num;
          const isDone = activeStepNumber > item.num;
          return (
            <span
              key={item.num}
              className={`inline-flex min-w-0 items-center gap-1 rounded-full border px-2.5 py-0.5 font-medium [overflow-wrap:anywhere] ${
                isCurrent
                  ? 'border-primary bg-primary/10 text-primary'
                  : isDone
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-border bg-muted/40 text-muted-foreground'
              }`}
            >
              {isDone ? <Check size={12} className="shrink-0" /> : null}
              {item.label}
            </span>
          );
        })}
      </div>

      {!bridge ? (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-200">
          <AlertTriangle size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{tx(t, 'vpsDeploy.bridgeUnavailable')}</span>
        </div>
      ) : null}

      {/* STEP 1: TARGET & DOMAIN */}
      {phase === 'configure' ? (
        <div className="min-w-0 space-y-4" data-vps-step-view="configure">
          {/* Target selection */}
          <div className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2 font-medium text-sm">
                <Server size={15} className="shrink-0 text-muted-foreground" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{tx(t, 'vpsDeploy.target.heading')}</span>
              </div>
              <div className="flex flex-wrap gap-1.5" role="tablist">
                <Button
                  type="button"
                  size="sm"
                  variant={targetMode === 'vault' ? 'default' : 'outline'}
                  className={WRAP_SM_BUTTON}
                  data-vps-target-mode="vault"
                  disabled={sshHosts.length === 0 || checkingVps}
                  onClick={() => {
                    setTargetMode('vault');
                    setStep1Touched(false);
                    clearInspection();
                  }}
                >
                  {tx(t, 'vpsDeploy.target.mode.vault')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={targetMode === 'manual' ? 'default' : 'outline'}
                  className={WRAP_SM_BUTTON}
                  data-vps-target-mode="manual"
                  disabled={checkingVps}
                  onClick={() => {
                    setTargetMode('manual');
                    setStep1Touched(false);
                    clearInspection();
                  }}
                >
                  {tx(t, 'vpsDeploy.target.mode.manual')}
                </Button>
              </div>
            </div>

            {targetMode === 'vault' ? (
              sshHosts.length > 0 ? (
                <div className="max-h-48 space-y-1.5 overflow-y-auto pr-1" role="radiogroup" aria-label={tx(t, 'vpsDeploy.target.mode.vault')}>
                  {sshHosts.map((host) => {
                    const isSelected = host.id === selectedHostId;
                    const resolved = resolveVaultHostTarget(host, { keys: resolvedKeys, identities: resolvedIdentities });
                    return (
                      <button
                        key={host.id}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        data-vps-vault-host={host.id}
                        disabled={checkingVps}
                        onClick={() => {
                          setSelectedHostId(host.id);
                          clearInspection();
                        }}
                        className={`flex w-full min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border p-2.5 text-left text-sm transition-colors ${
                          isSelected
                            ? 'border-primary bg-primary/5'
                            : 'border-border bg-background hover:bg-muted/40'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="font-medium [overflow-wrap:anywhere]">{host.label || host.hostname}</div>
                          <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            {resolved.username}@{host.hostname}:{resolved.port ?? 22}
                          </div>
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          {host.group ? (
                            <Badge variant="outline" className="max-w-full [overflow-wrap:anywhere]">
                              {host.group}
                            </Badge>
                          ) : null}
                          <Badge variant="secondary">
                            {tx(t, `vpsDeploy.target.auth.${resolved.authMethod ?? 'auto'}`)}
                          </Badge>
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {tx(t, 'vpsDeploy.target.vaultEmpty')}
                </p>
              )
            ) : (
              <div className="min-w-0 space-y-3" data-vps-manual-form>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_110px]">
                  <Field
                    label={tx(t, 'vpsDeploy.target.hostLabel')}
                    htmlFor="vps-manual-host"
                    error={manualHostError}
                  >
                    <Input
                      id="vps-manual-host"
                      data-vps-input="host"
                      value={manualHost}
                      placeholder={tx(t, 'vpsDeploy.target.hostPlaceholder')}
                      disabled={checkingVps}
                      spellCheck={false}
                      onChange={(e) => {
                        setManualHost(e.target.value);
                        clearInspection();
                      }}
                    />
                  </Field>
                  <Field
                    label={tx(t, 'vpsDeploy.target.portLabel')}
                    htmlFor="vps-manual-port"
                    error={manualPortError}
                  >
                    <Input
                      id="vps-manual-port"
                      data-vps-input="port"
                      type="number"
                      min={1}
                      max={65535}
                      value={manualPort}
                      disabled={checkingVps}
                      onChange={(e) => {
                        setManualPort(e.target.value);
                        clearInspection();
                      }}
                    />
                  </Field>
                </div>

                <Field
                  label={tx(t, 'vpsDeploy.target.usernameLabel')}
                  htmlFor="vps-manual-username"
                  error={manualUserError}
                >
                  <Input
                    id="vps-manual-username"
                    data-vps-input="username"
                    value={manualUsername}
                    disabled={checkingVps}
                    spellCheck={false}
                    onChange={(e) => {
                      setManualUsername(e.target.value);
                      clearInspection();
                    }}
                  />
                </Field>

                <div className="min-w-0 space-y-1.5">
                  <Label className="block text-xs font-medium">{tx(t, 'vpsDeploy.target.authLabel')}</Label>
                  <div className="flex flex-wrap gap-1.5">
                    {(['password', 'key', 'agent'] as const).map((method) => (
                      <Button
                        key={method}
                        type="button"
                        size="sm"
                        variant={manualAuthMethod === method ? 'default' : 'outline'}
                        className={WRAP_SM_BUTTON}
                        data-vps-auth-method={method}
                        disabled={checkingVps}
                        onClick={() => {
                          setManualAuthMethod(method);
                          clearInspection();
                        }}
                      >
                        {tx(t, `vpsDeploy.target.auth.${method}`)}
                      </Button>
                    ))}
                  </div>
                </div>

                {manualAuthMethod === 'password' ? (
                  <Field
                    label={tx(t, 'vpsDeploy.target.passwordLabel')}
                    htmlFor="vps-manual-password"
                    error={manualPasswordError}
                  >
                    <Input
                      id="vps-manual-password"
                      data-vps-input="password"
                      type="password"
                      autoComplete="off"
                      value={manualPassword}
                      placeholder={tx(t, 'vpsDeploy.target.passwordPlaceholder')}
                      disabled={checkingVps}
                      onChange={(e) => setManualPassword(e.target.value)}
                    />
                  </Field>
                ) : manualAuthMethod === 'key' ? (
                  <div className="space-y-2.5">
                    <Field
                      label={tx(t, 'vpsDeploy.target.privateKeyLabel')}
                      htmlFor="vps-manual-key"
                      error={manualKeyError}
                    >
                      <Textarea
                        id="vps-manual-key"
                        data-vps-input="privateKey"
                        rows={3}
                        value={manualPrivateKey}
                        placeholder={tx(t, 'vpsDeploy.target.privateKeyPlaceholder')}
                        disabled={checkingVps}
                        spellCheck={false}
                        className="font-mono text-xs"
                        onChange={(e) => setManualPrivateKey(e.target.value)}
                      />
                    </Field>
                    <Field
                      label={tx(t, 'vpsDeploy.target.passphraseLabel')}
                      htmlFor="vps-manual-passphrase"
                    >
                      <Input
                        id="vps-manual-passphrase"
                        data-vps-input="passphrase"
                        type="password"
                        autoComplete="off"
                        value={manualPassphrase}
                        disabled={checkingVps}
                        onChange={(e) => setManualPassphrase(e.target.value)}
                      />
                    </Field>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {tx(t, 'vpsDeploy.target.agentHint')}
                  </p>
                )}
              </div>
            )}

            {showSudoPasswordField ? (
              <Field
                label={tx(t, 'vpsDeploy.target.sudoPasswordLabel')}
                htmlFor="vps-sudo-password"
                hint={tx(t, 'vpsDeploy.target.sudoPasswordHint')}
              >
                <Input
                  id="vps-sudo-password"
                  data-vps-input="sudoPassword"
                  type="password"
                  autoComplete="off"
                  value={sudoPassword}
                  placeholder={tx(t, 'vpsDeploy.target.sudoPasswordPlaceholder')}
                  disabled={checkingVps}
                  onChange={(e) => setSudoPassword(e.target.value)}
                />
              </Field>
            ) : null}
          </div>

          {/* Domain choice */}
          <div className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-4">
            <div className="flex min-w-0 items-center gap-2 font-medium text-sm">
              <Globe size={15} className="shrink-0 text-muted-foreground" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{tx(t, 'vpsDeploy.domain.heading')}</span>
            </div>

            <div className="grid grid-cols-1 gap-2" role="radiogroup" aria-label={tx(t, 'vpsDeploy.domain.heading')}>
              <button
                type="button"
                role="radio"
                aria-checked={domainMode === 'sslip'}
                data-vps-domain-mode="sslip"
                disabled={checkingVps}
                onClick={() => setDomainMode('sslip')}
                className={`flex w-full min-w-0 items-start gap-2.5 rounded-md border p-3 text-left transition-colors ${
                  domainMode === 'sslip'
                    ? 'border-primary bg-primary/5'
                    : 'border-border bg-background hover:bg-muted/40'
                }`}
              >
                <span className={`mt-1 h-3.5 w-3.5 shrink-0 rounded-full border ${
                  domainMode === 'sslip' ? 'border-4 border-primary' : 'border-muted-foreground/50'
                }`} />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium [overflow-wrap:anywhere]">
                    {tx(t, 'vpsDeploy.domain.sslip.title')}
                  </div>
                  <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]" data-vps-sslip-preview>
                    {sslipPreview
                      ? tx(t, 'vpsDeploy.domain.sslip.desc', { domain: sslipPreview })
                      : tx(t, 'vpsDeploy.domain.sslip.fallback')}
                  </div>
                </div>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={domainMode === 'custom'}
                data-vps-domain-mode="custom"
                disabled={checkingVps}
                onClick={() => setDomainMode('custom')}
                className={`flex w-full min-w-0 items-start gap-2.5 rounded-md border p-3 text-left transition-colors ${
                  domainMode === 'custom'
                    ? 'border-primary bg-primary/5'
                    : 'border-border bg-background hover:bg-muted/40'
                }`}
              >
                <span className={`mt-1 h-3.5 w-3.5 shrink-0 rounded-full border ${
                  domainMode === 'custom' ? 'border-4 border-primary' : 'border-muted-foreground/50'
                }`} />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium [overflow-wrap:anywhere]">
                    {tx(t, 'vpsDeploy.domain.custom.title')}
                  </div>
                  <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {tx(t, 'vpsDeploy.domain.custom.desc')}
                  </div>
                </div>
              </button>
            </div>

            {privateIpWarning ? (
              <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-200" data-vps-private-ip-warning>
                <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{tx(t, 'vpsDeploy.domain.sslip.privateIpWarning')}</span>
              </div>
            ) : null}

            {domainMode === 'custom' ? (
              <div className="min-w-0 space-y-2.5 pt-1" data-vps-custom-domain-fields>
                <Field
                  label={tx(t, 'vpsDeploy.domain.custom.label')}
                  htmlFor="vps-custom-domain"
                  error={customDomainError}
                >
                  <Input
                    id="vps-custom-domain"
                    data-vps-input="customDomain"
                    value={customDomain}
                    placeholder={tx(t, 'vpsDeploy.domain.custom.placeholder')}
                    disabled={checkingVps}
                    spellCheck={false}
                    onChange={(e) => setCustomDomain(e.target.value)}
                  />
                </Field>
                <Field
                  label={tx(t, 'vpsDeploy.domain.email.label')}
                  htmlFor="vps-acme-email"
                  hint={tx(t, 'vpsDeploy.domain.email.hint')}
                >
                  <Input
                    id="vps-acme-email"
                    data-vps-input="email"
                    type="email"
                    value={email}
                    placeholder={tx(t, 'vpsDeploy.domain.email.placeholder')}
                    disabled={checkingVps}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </Field>
              </div>
            ) : null}
          </div>

          {/* Preflight error */}
          {preflightErrorView ? (
            <div role="alert" className="min-w-0 space-y-1 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm" data-vps-preflight-error>
              <div className="flex items-start gap-2 font-medium text-red-700 dark:text-red-300">
                <XCircle size={16} className="mt-0.5 shrink-0" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{preflightErrorView.title}</span>
              </div>
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{preflightErrorView.hint}</p>
              {preflightErrorView.detail ? (
                <p className="font-mono text-xs text-red-700/90 dark:text-red-300/90 [overflow-wrap:anywhere]">
                  {preflightErrorView.detail}
                </p>
              ) : null}
            </div>
          ) : null}

          {/* Preflight results */}
          {preflight ? (
            <div className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-4" data-vps-preflight>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">{tx(t, 'vpsDeploy.preflight.title')}</span>
                <Badge variant={preflight.alreadyInstalled || preflightHasBlockers ? 'outline' : 'secondary'}>
                  {preflight.alreadyInstalled
                    ? tx(t, 'vpsDeploy.alreadyInstalled.title')
                    : preflightHasBlockers
                      ? tx(t, 'vpsDeploy.preflight.issues')
                      : tx(t, 'vpsDeploy.preflight.ready')}
                </Badge>
              </div>

              <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                <div className="min-w-0 rounded-md border border-border/70 bg-muted/20 p-2">
                  <dt className="text-muted-foreground">{tx(t, 'vpsDeploy.preflight.os')}</dt>
                  <dd className="mt-0.5 flex items-center gap-1.5 font-medium [overflow-wrap:anywhere]">
                    {preflight.osSupported
                      ? <CheckCircle2 size={13} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
                      : <XCircle size={13} className="shrink-0 text-red-600 dark:text-red-400" />}
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {preflight.osPrettyName || `${preflight.osId} ${preflight.osVersion}`.trim()}
                    </span>
                  </dd>
                </div>

                <div className="min-w-0 rounded-md border border-border/70 bg-muted/20 p-2">
                  <dt className="text-muted-foreground">{tx(t, 'vpsDeploy.preflight.arch')}</dt>
                  <dd className="mt-0.5 flex items-center gap-1.5 font-medium [overflow-wrap:anywhere]">
                    {preflight.archSupported
                      ? <CheckCircle2 size={13} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
                      : <XCircle size={13} className="shrink-0 text-red-600 dark:text-red-400" />}
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {preflight.arch} · {tx(t, preflight.archSupported ? 'vpsDeploy.preflight.supported' : 'vpsDeploy.preflight.unsupported')}
                    </span>
                  </dd>
                </div>

                <div className="min-w-0 rounded-md border border-border/70 bg-muted/20 p-2">
                  <dt className="text-muted-foreground">{tx(t, 'vpsDeploy.preflight.ports')}</dt>
                  <dd className="mt-0.5 space-y-0.5 font-medium [overflow-wrap:anywhere]">
                    <div className="flex items-center gap-1.5" data-vps-port-status="80" data-vps-port-blocking={String(isBlockingPortUse(preflight.ports.http80))}>
                      {!isBlockingPortUse(preflight.ports.http80)
                        ? <CheckCircle2 size={13} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
                        : <XCircle size={13} className="shrink-0 text-red-600 dark:text-red-400" />}
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        80:{' '}
                        {!preflight.ports.http80.inUse
                          ? tx(t, 'vpsDeploy.preflight.portFree')
                          : preflight.ports.http80.process
                            ? tx(t, 'vpsDeploy.preflight.portBusyBy', { process: preflight.ports.http80.process })
                            : tx(t, 'vpsDeploy.preflight.portBusy')}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5" data-vps-port-status="443" data-vps-port-blocking={String(isBlockingPortUse(preflight.ports.https443))}>
                      {!isBlockingPortUse(preflight.ports.https443)
                        ? <CheckCircle2 size={13} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
                        : <XCircle size={13} className="shrink-0 text-red-600 dark:text-red-400" />}
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        443:{' '}
                        {!preflight.ports.https443.inUse
                          ? tx(t, 'vpsDeploy.preflight.portFree')
                          : preflight.ports.https443.process
                            ? tx(t, 'vpsDeploy.preflight.portBusyBy', { process: preflight.ports.https443.process })
                            : tx(t, 'vpsDeploy.preflight.portBusy')}
                      </span>
                    </div>
                  </dd>
                </div>

                <div className="min-w-0 rounded-md border border-border/70 bg-muted/20 p-2">
                  <dt className="text-muted-foreground">{tx(t, 'vpsDeploy.preflight.sudo')}</dt>
                  <dd className="mt-0.5 flex items-center gap-1.5 font-medium [overflow-wrap:anywhere]">
                    {preflight.isRoot || preflight.hasSudo
                      ? <CheckCircle2 size={13} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
                      : <XCircle size={13} className="shrink-0 text-red-600 dark:text-red-400" />}
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {preflight.isRoot
                        ? tx(t, 'vpsDeploy.preflight.sudoRoot')
                        : preflight.hasSudo
                          ? tx(t, preflight.sudoRequiresPassword ? 'vpsDeploy.preflight.sudoPassword' : 'vpsDeploy.preflight.sudoReady')
                          : tx(t, 'vpsDeploy.preflight.sudoMissing')}
                    </span>
                  </dd>
                </div>
              </dl>

              {!preflight.hasSystemd ? (
                <p className="text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere]">
                  {tx(t, 'vpsDeploy.preflight.noSystemd')}
                </p>
              ) : null}

              {preflight.warnings.length > 0 ? (
                <ul className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-200">
                  {preflight.warnings.map((warning, idx) => (
                    <li key={idx} className="[overflow-wrap:anywhere]">{warning}</li>
                  ))}
                </ul>
              ) : null}

              {!preflight.alreadyInstalled && preflight.blockers.length > 0 ? (
                <ul className="space-y-1 rounded-md border border-red-500/40 bg-red-500/10 p-2.5 text-xs text-red-700 dark:text-red-300" role="alert">
                  {preflight.blockers.map((blocker, idx) => {
                    const mapped = describeVpsDeployError(t, blocker);
                    return (
                      <li key={idx} className="[overflow-wrap:anywhere]">
                        <span className="font-medium">{mapped.title}:</span> {mapped.hint}
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {/* Already installed branch */}
              {preflight.alreadyInstalled ? (
                <div className="min-w-0 space-y-3 rounded-md border border-primary/40 bg-primary/5 p-3" data-vps-already-installed>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5 text-sm font-medium">
                        <ShieldCheck size={15} className="shrink-0 text-primary" />
                        <span className="min-w-0 [overflow-wrap:anywhere]">{tx(t, 'vpsDeploy.alreadyInstalled.title')}</span>
                      </div>
                      <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        {tx(t, 'vpsDeploy.alreadyInstalled.desc')}
                      </p>
                    </div>
                    {preflight.existingHealthy !== undefined ? (
                      <Badge variant={preflight.existingHealthy ? 'secondary' : 'destructive'}>
                        {tx(t, preflight.existingHealthy ? 'vpsDeploy.alreadyInstalled.healthy' : 'vpsDeploy.alreadyInstalled.unhealthy')}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    {existingPreflightUrl ? (
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {tx(t, 'vpsDeploy.alreadyInstalled.domain', { url: existingPreflightUrl })}
                      </span>
                    ) : null}
                    {preflight.existingVersion ? (
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {tx(t, 'vpsDeploy.alreadyInstalled.version', { version: preflight.existingVersion })}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      className={`${WRAP_SM_BUTTON} gap-1.5`}
                      data-vps-connect-existing
                      onClick={() => openExistingServerFlow({
                        serverUrl: existingPreflightUrl,
                        domain: preflight.existingDomain ?? serverHost(existingPreflightUrl),
                        version: preflight.existingVersion,
                      })}
                    >
                      <Plug size={14} className="shrink-0" />
                      {tx(t, 'vpsDeploy.actions.connectExisting')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={`${WRAP_SM_BUTTON} gap-1.5`}
                      data-vps-run-doctor
                      disabled={runningDoctor}
                      onClick={() => void handleRunDoctor()}
                    >
                      {runningDoctor ? <Loader2 size={14} className="shrink-0 animate-spin" /> : <Stethoscope size={14} className="shrink-0" />}
                      {tx(t, runningDoctor ? 'vpsDeploy.actions.runningDoctor' : 'vpsDeploy.actions.runDoctor')}
                    </Button>
                  </div>
                </div>
              ) : null}

              {/* Doctor diagnostics output */}
              {doctorErrorView ? (
                <div role="alert" className="rounded-md border border-red-500/40 bg-red-500/10 p-2.5 text-xs text-red-700 dark:text-red-300 [overflow-wrap:anywhere]">
                  {doctorErrorView.title}: {doctorErrorView.hint}
                </div>
              ) : null}

              {doctor ? (
                <div className="min-w-0 space-y-2 rounded-md border border-border bg-muted/30 p-3" data-vps-doctor>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium">{tx(t, 'vpsDeploy.doctor.title')}</span>
                    <Badge variant={doctor.healthy ? 'secondary' : 'destructive'}>
                      {tx(t, doctor.healthy ? 'vpsDeploy.doctor.healthy' : 'vpsDeploy.doctor.unhealthy')}
                    </Badge>
                  </div>
                  {doctor.summary ? (
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {tx(t, 'vpsDeploy.doctor.summary', {
                        ok: doctor.summary.ok,
                        warn: doctor.summary.warn,
                        fail: doctor.summary.fail,
                      })}
                    </p>
                  ) : null}
                  <ul className="space-y-1.5 text-xs">
                    {doctor.checks.map((item, idx) => (
                      <li key={`${item.check}-${idx}`} className="flex items-start gap-2" data-vps-doctor-check={item.check}>
                        <Badge
                          variant={item.level === 'fail' ? 'destructive' : item.level === 'warn' ? 'outline' : 'secondary'}
                          className="shrink-0 px-1.5 py-0 text-[10px]"
                        >
                          {tx(t, `vpsDeploy.doctor.level.${item.level}`)}
                        </Badge>
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          <span className="font-medium">{item.check}:</span> {item.message}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Step 1 Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div>
              {onClose ? (
                <Button type="button" variant="ghost" size="sm" className={WRAP_SM_BUTTON} disabled={checkingVps} onClick={onClose}>
                  {tx(t, 'vpsDeploy.actions.cancel')}
                </Button>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                className={`${WRAP_BUTTON} gap-1.5`}
                data-vps-check-btn
                disabled={!bridge || checkingVps}
                onClick={() => void handleCheckVps()}
              >
                {checkingVps ? <Loader2 size={14} className="shrink-0 animate-spin" /> : <Stethoscope size={14} className="shrink-0" />}
                {tx(t, checkingVps ? 'vpsDeploy.actions.checkingVps' : 'vpsDeploy.actions.checkVps')}
              </Button>
              {!preflight?.alreadyInstalled ? (
                <Button
                  type="button"
                  className={`${WRAP_BUTTON} gap-1.5`}
                  data-vps-deploy-btn
                  disabled={!bridge || checkingVps}
                  onClick={() => void startDeploy()}
                >
                  <Rocket size={14} className="shrink-0" />
                  {tx(t, 'vpsDeploy.actions.deploy')}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {/* INLINE CONNECT TO EXISTING SERVER VIEW */}
      {phase === 'connect_existing' && existingServerInfo ? (
        <div className="min-w-0 space-y-4 rounded-lg border border-border bg-card p-4" data-vps-step-view="connect_existing">
          <div className="min-w-0 space-y-1">
            <h3 className="text-sm font-medium [overflow-wrap:anywhere]">{tx(t, 'vpsDeploy.connectExisting.title')}</h3>
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {tx(t, 'vpsDeploy.connectExisting.desc', { url: existingServerInfo.serverUrl })}
            </p>
          </div>
          <Field label={t('clowderServer.form.username')} htmlFor="vps-existing-username">
            <Input
              id="vps-existing-username"
              data-vps-existing-input="username"
              value={existingUsername}
              disabled={existingConnecting}
              onChange={(e) => setExistingUsername(e.target.value)}
            />
          </Field>
          <Field label={t('clowderServer.form.password')} htmlFor="vps-existing-password">
            <Input
              id="vps-existing-password"
              data-vps-existing-input="password"
              type="password"
              autoComplete="current-password"
              value={existingPassword}
              disabled={existingConnecting}
              onChange={(e) => setExistingPassword(e.target.value)}
            />
          </Field>
          {existingError ? (
            <p role="alert" className="text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere]">
              {existingError}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={`${WRAP_SM_BUTTON} gap-1`}
              disabled={existingConnecting}
              onClick={() => setPhase('configure')}
            >
              <ArrowLeft size={14} className="shrink-0" />
              {tx(t, 'vpsDeploy.actions.back')}
            </Button>
            <Button
              type="button"
              className={`${WRAP_BUTTON} gap-1.5`}
              data-vps-existing-submit
              disabled={existingConnecting || !existingUsername.trim() || !existingPassword}
              onClick={() => void handleExistingSignIn()}
            >
              {existingConnecting ? <Loader2 size={14} className="shrink-0 animate-spin" /> : <Plug size={14} className="shrink-0" />}
              {tx(t, 'vpsDeploy.connectExisting.submit')}
            </Button>
          </div>
        </div>
      ) : null}

      {/* STEP 2: DEPLOYING — LIVE PROGRESS */}
      {phase === 'deploying' ? (
        <div className="min-w-0 space-y-4" data-vps-step-view="deploying">
          <div className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-4">
            <div className="min-w-0 space-y-0.5">
              <div className="text-sm font-medium [overflow-wrap:anywhere]">{tx(t, 'vpsDeploy.progress.heading')}</div>
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {tx(t, 'vpsDeploy.progress.subtitle', { target: targetDisplayLabel, domain: domainDisplayLabel })}
              </p>
            </div>

            {/* Progress bar */}
            <div className="space-y-1">
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progressPct}
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
              >
                <div
                  className={`h-full transition-all duration-300 ${
                    deployStatus === 'failed'
                      ? 'bg-red-500'
                      : deployStatus === 'cancelled'
                        ? 'bg-amber-500'
                        : 'bg-primary'
                  }`}
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>

            {/* 5-step progress checklist */}
            <ol className="space-y-2" data-vps-steps>
              {VPS_DEPLOY_STEPS.map((step, index) => {
                const state = stepStates[step];
                const message = stepMessages[step];
                return (
                  <li
                    key={step}
                    data-vps-step={step}
                    data-vps-step-state={state}
                    className="flex min-w-0 items-start gap-2.5 text-sm"
                  >
                    <StepIcon state={state} />
                    <div className="min-w-0 flex-1">
                      <div className={`font-medium [overflow-wrap:anywhere] ${
                        state === 'pending' ? 'text-muted-foreground' : 'text-foreground'
                      }`}>
                        {index + 1}. {tx(t, `vpsDeploy.progress.step.${step}`)}
                      </div>
                      {message ? (
                        <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{message}</div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>

            {/* Collapsible sanitized technical log */}
            <div className="min-w-0 border-t border-border pt-3">
              <button
                type="button"
                aria-expanded={logOpen}
                data-vps-log-toggle
                onClick={() => setLogOpen((open) => !open)}
                className="flex w-full min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
              >
                {logOpen ? <ChevronDown size={14} className="shrink-0" /> : <ChevronRight size={14} className="shrink-0" />}
                <Terminal size={13} className="shrink-0" />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {tx(t, 'vpsDeploy.progress.logToggle', { count: logLines.length })}
                </span>
              </button>
              {logOpen ? (
                <pre
                  data-vps-technical-log
                  className="mt-2 max-h-52 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/60 p-3 font-mono text-xs text-foreground [overflow-wrap:anywhere]"
                >
                  {logLines.length > 0 ? logLines.join('\n') : tx(t, 'vpsDeploy.progress.logEmpty')}
                </pre>
              ) : null}
            </div>
          </div>

          {/* Actionable error / cancellation notice */}
          {deployStatus === 'failed' && deployErrorView ? (
            <div role="alert" className="min-w-0 space-y-2 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm" data-vps-deploy-error data-vps-error-code={deployError?.code}>
              <div className="flex items-start gap-2 font-medium text-red-700 dark:text-red-300">
                <ShieldAlert size={16} className="mt-0.5 shrink-0" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{deployErrorView.title}</span>
              </div>
              <p className="text-xs text-foreground/90 [overflow-wrap:anywhere]">{deployErrorView.hint}</p>
              {deployErrorView.detail ? (
                <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{deployErrorView.detail}</p>
              ) : null}
              {deployError?.code === 'already_installed' ? (
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    className={`${WRAP_SM_BUTTON} gap-1.5`}
                    data-vps-connect-existing
                    onClick={() => openExistingServerFlow({
                      serverUrl: existingPreflightUrl || normalizeServerUrlFromDomain(domainDisplayLabel),
                      domain: preflight?.existingDomain ?? domainDisplayLabel,
                      version: preflight?.existingVersion,
                    })}
                  >
                    <Plug size={14} className="shrink-0" />
                    {tx(t, 'vpsDeploy.actions.connectExisting')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={`${WRAP_SM_BUTTON} gap-1.5`}
                    onClick={() => {
                      setPhase('configure');
                      void handleRunDoctor();
                    }}
                  >
                    <Stethoscope size={14} className="shrink-0" />
                    {tx(t, 'vpsDeploy.actions.runDoctor')}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}

          {deployStatus === 'cancelled' ? (
            <div role="status" className="min-w-0 space-y-1 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm" data-vps-deploy-cancelled>
              <div className="font-medium text-amber-800 dark:text-amber-200 [overflow-wrap:anywhere]">
                {tx(t, 'vpsDeploy.progress.cancelledTitle')}
              </div>
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {tx(t, 'vpsDeploy.progress.cancelledHint')}
              </p>
            </div>
          ) : null}

          {/* Step 2 Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            {deployStatus === 'running' ? (
              <div className="flex w-full flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className={WRAP_BUTTON}
                  data-vps-cancel-btn
                  disabled={cancelling}
                  onClick={() => void handleCancelDeploy()}
                >
                  {cancelling ? <Loader2 size={14} className="mr-1.5 shrink-0 animate-spin" /> : null}
                  {tx(t, cancelling ? 'vpsDeploy.actions.cancelling' : 'vpsDeploy.actions.cancelDeploy')}
                </Button>
              </div>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  className={`${WRAP_BUTTON} gap-1.5`}
                  data-vps-back-btn
                  onClick={() => setPhase('configure')}
                >
                  <ArrowLeft size={14} className="shrink-0" />
                  {tx(t, 'vpsDeploy.actions.back')}
                </Button>
                <Button
                  type="button"
                  className={`${WRAP_BUTTON} gap-1.5`}
                  data-vps-retry-btn
                  onClick={() => void startDeploy()}
                >
                  <RefreshCw size={14} className="shrink-0" />
                  {tx(t, 'vpsDeploy.actions.retry')}
                </Button>
              </>
            )}
          </div>
        </div>
      ) : null}

      {/* STEP 3A: OWNER ACCOUNT REGISTRATION */}
      {phase === 'owner' && deployComplete ? (
        <div className="min-w-0 space-y-4" data-vps-step-view="owner">
          <div className="flex items-start gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm text-emerald-800 dark:text-emerald-200">
            <CheckCircle2 size={16} className="mt-0.5 shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {tx(t, 'vpsDeploy.owner.banner', { url: deployComplete.serverUrl })}
            </span>
          </div>

          <div className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-4">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-1.5 text-sm font-medium">
                <KeyRound size={15} className="shrink-0 text-muted-foreground" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{tx(t, 'vpsDeploy.owner.title')}</span>
              </div>
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {tx(t, 'vpsDeploy.owner.desc')}
              </p>
            </div>

            <Field
              label={tx(t, 'vpsDeploy.owner.usernameLabel')}
              htmlFor="vps-owner-username"
              hint={tx(t, 'vpsDeploy.owner.usernameHint')}
              error={ownerUsernameError}
            >
              <Input
                id="vps-owner-username"
                data-vps-owner-input="username"
                autoComplete="username"
                maxLength={32}
                value={ownerUsername}
                disabled={registering}
                onChange={(e) => setOwnerUsername(e.target.value)}
              />
            </Field>

            <Field
              label={tx(t, 'vpsDeploy.owner.displayNameLabel')}
              htmlFor="vps-owner-display-name"
            >
              <Input
                id="vps-owner-display-name"
                data-vps-owner-input="displayName"
                maxLength={64}
                placeholder={tx(t, 'vpsDeploy.owner.displayNamePlaceholder')}
                value={ownerDisplayName}
                disabled={registering}
                onChange={(e) => setOwnerDisplayName(e.target.value)}
              />
            </Field>

            <Field
              label={tx(t, 'vpsDeploy.owner.passwordLabel')}
              htmlFor="vps-owner-password"
              hint={tx(t, 'vpsDeploy.owner.passwordHint')}
              error={ownerPasswordError}
            >
              <Input
                id="vps-owner-password"
                data-vps-owner-input="password"
                type="password"
                autoComplete="new-password"
                value={ownerPassword}
                disabled={registering}
                onChange={(e) => setOwnerPassword(e.target.value)}
              />
            </Field>

            <Field
              label={tx(t, 'vpsDeploy.owner.passwordRepeatLabel')}
              htmlFor="vps-owner-password-repeat"
            >
              <Input
                id="vps-owner-password-repeat"
                data-vps-owner-input="passwordRepeat"
                type="password"
                autoComplete="new-password"
                value={ownerPasswordRepeat}
                disabled={registering}
                onChange={(e) => setOwnerPasswordRepeat(e.target.value)}
              />
            </Field>

            <Field
              label={tx(t, 'vpsDeploy.owner.deviceLabel')}
              htmlFor="vps-owner-device"
            >
              <Input
                id="vps-owner-device"
                data-vps-owner-input="deviceName"
                maxLength={64}
                value={ownerDeviceName}
                disabled={registering}
                onChange={(e) => setOwnerDeviceName(e.target.value)}
              />
            </Field>

            {groupPaths.length > 0 ? (
              <div className="grid grid-cols-1 gap-2.5 border-t border-border pt-3 sm:grid-cols-2">
                <Field
                  label={tx(t, 'vpsDeploy.owner.initialProjectLabel')}
                  htmlFor="vps-initial-project-name"
                >
                  <Input
                    id="vps-initial-project-name"
                    data-vps-owner-input="projectName"
                    value={initialProjectName}
                    placeholder={tx(t, 'vpsDeploy.owner.initialProjectPlaceholder')}
                    disabled={registering}
                    onChange={(e) => setInitialProjectName(e.target.value)}
                  />
                </Field>
                <Field
                  label={tx(t, 'vpsDeploy.owner.initialGroupLabel')}
                  htmlFor="vps-initial-group"
                >
                  <select
                    id="vps-initial-group"
                    data-vps-owner-input="groupPath"
                    value={initialGroupPath}
                    disabled={registering}
                    onChange={(e) => setInitialGroupPath(e.target.value)}
                    className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  >
                    <option value="">{tx(t, 'vpsDeploy.owner.initialGroupNone')}</option>
                    {groupPaths.map((group) => (
                      <option key={group} value={group}>{group}</option>
                    ))}
                  </select>
                </Field>
              </div>
            ) : null}

            {registerError ? (
              <p role="alert" className="text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere]" data-vps-register-error>
                {registerError}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              className={`${WRAP_BUTTON} gap-1.5`}
              data-vps-register-btn
              disabled={registering}
              onClick={() => void handleRegisterOwner()}
            >
              {registering ? <Loader2 size={14} className="shrink-0 animate-spin" /> : <KeyRound size={14} className="shrink-0" />}
              {tx(t, registering ? 'vpsDeploy.owner.submitting' : 'vpsDeploy.owner.submit')}
            </Button>
          </div>
        </div>
      ) : null}

      {/* STEP 3B: 128-BIT RECOVERY CODE & MANDATORY CONFIRMATION */}
      {phase === 'recovery' ? (
        <div className="min-w-0 space-y-4" data-vps-step-view="recovery">
          <div className="min-w-0 space-y-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4">
            <div className="flex items-start gap-2">
              <ShieldAlert size={18} className="mt-0.5 shrink-0 text-amber-700 dark:text-amber-300" />
              <div className="min-w-0 space-y-1">
                <h3 className="text-sm font-semibold text-amber-900 dark:text-amber-100 [overflow-wrap:anywhere]">
                  {tx(t, 'vpsDeploy.recovery.title')}
                </h3>
                <p className="text-xs text-amber-800/90 dark:text-amber-200/90 [overflow-wrap:anywhere]">
                  {tx(t, 'vpsDeploy.recovery.desc')}
                </p>
              </div>
            </div>

            {recoveryPartialWarning ? (
              <p className="rounded-md bg-amber-500/20 px-2.5 py-1.5 text-xs text-amber-900 dark:text-amber-100 [overflow-wrap:anywhere]">
                {tx(t, 'vpsDeploy.recovery.partialWarning')}
              </p>
            ) : null}

            {(deployComplete?.serverUrl || registeredAccount?.url) ? (
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {tx(t, 'vpsDeploy.recovery.serverSummary', {
                  url: deployComplete?.serverUrl || registeredAccount?.url || '',
                  username: registeredUsername,
                })}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              <code
                data-vps-recovery-code
                className="min-w-0 flex-1 select-all break-all rounded-md border border-border bg-background px-3 py-2 font-mono text-sm tracking-wide"
              >
                {recoveryCode}
              </code>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={`${WRAP_SM_BUTTON} shrink-0 gap-1.5`}
                data-vps-copy-recovery
                onClick={() => void handleCopyRecovery()}
              >
                {recoveryCopied ? <Check size={14} className="shrink-0" /> : <Copy size={14} className="shrink-0" />}
                {tx(t, recoveryCopied ? 'vpsDeploy.recovery.copied' : 'vpsDeploy.recovery.copy')}
              </Button>
            </div>

            <label className="flex cursor-pointer items-start gap-2 pt-1 text-sm">
              <input
                type="checkbox"
                data-vps-recovery-checkbox
                className="mt-1 shrink-0"
                checked={recoverySaved}
                disabled={finishing}
                onChange={(e) => setRecoverySaved(e.target.checked)}
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {tx(t, 'vpsDeploy.recovery.confirmLabel')}
              </span>
            </label>
          </div>

          {finishError ? (
            <p role="alert" className="text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere]">
              {finishError}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              className={`${WRAP_BUTTON} gap-1.5`}
              data-vps-finish-btn
              disabled={!recoverySaved || finishing}
              onClick={() => void handleFinish()}
            >
              {finishing ? <Loader2 size={14} className="shrink-0 animate-spin" /> : <CheckCircle2 size={14} className="shrink-0" />}
              {tx(t, finishing ? 'vpsDeploy.recovery.finishing' : 'vpsDeploy.recovery.finish')}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
};

export const VpsDeployWizard: React.FC<VpsDeployWizardProps> = ({
  open,
  onOpenChange,
  ...panelProps
}) => {
  const { t } = useI18n();
  const [closeLocked, setCloseLocked] = useState(false);
  const [sessionKey, setSessionKey] = useState(0);

  useEffect(() => {
    if (open) {
      setCloseLocked(false);
      setSessionKey((k) => k + 1);
    }
  }, [open]);

  const handleOpenChange = useCallback((next: boolean) => {
    if (!next && closeLocked) return;
    onOpenChange(next);
  }, [closeLocked, onOpenChange]);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="grid-cols-[minmax(0,1fr)] max-h-[85vh] overflow-y-auto sm:max-w-[580px]"
        hideCloseButton={closeLocked}
        onEscapeKeyDown={(event) => {
          if (closeLocked) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (closeLocked) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (closeLocked) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">{tx(t, 'vpsDeploy.title')}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">{tx(t, 'vpsDeploy.subtitle')}</DialogDescription>
        </DialogHeader>
        {open ? (
          <VpsDeployWizardPanel
            key={sessionKey}
            {...panelProps}
            onClose={() => onOpenChange(false)}
            onLockCloseChange={setCloseLocked}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
};

export default VpsDeployWizard;

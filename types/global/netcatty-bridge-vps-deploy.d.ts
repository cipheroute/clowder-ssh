// Clowder Wave 0 contract: IPC bridge for automated clowder-server VPS
// deployment over SSH (`window.netcatty.vpsDeploy`).

export type VpsDeployAuthMethod = "password" | "key" | "agent" | "auto";

/** Deploy target referencing an existing host saved in the local vault. */
export interface VpsDeployVaultHostTarget {
  mode?: "vault_host";
  hostId: string;
  /** Optional resolved SSH connection parameters supplied by renderer. */
  host?: string;
  port?: number;
  username?: string;
  authMethod?: VpsDeployAuthMethod;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  sudoPassword?: string;
}

/** Direct SSH target without a pre-existing vault host record. */
export interface VpsDeployDirectTarget {
  mode?: "direct";
  hostId?: undefined;
  host: string;
  port: number;
  username: string;
  authMethod: VpsDeployAuthMethod;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  sudoPassword?: string;
}

export type VpsDeployTarget = VpsDeployVaultHostTarget | VpsDeployDirectTarget;

export type VpsDeployDomainMode = "sslip" | "custom";

/** Ordered streaming deployment stages. */
export type VpsDeployStep = "preflight" | "install" | "https" | "register" | "ready";

export type VpsDeployStepState = "pending" | "running" | "completed" | "skipped" | "failed";

export type VpsDeployErrorCode =
  | "bridge_unavailable"
  | "bad_input"
  | "ssh_connect_failed"
  | "ssh_auth_failed"
  | "ssh_timeout"
  | "unsupported_os"
  | "unsupported_arch"
  | "no_systemd"
  | "no_sudo"
  | "port_in_use"
  | "already_installed"
  | "domain_invalid"
  | "private_ip_sslip"
  | "dns_mismatch"
  | "https_failed"
  | "install_failed"
  | "register_failed"
  | "cancelled"
  | "network"
  | "unknown";

export interface VpsDeployError {
  code: VpsDeployErrorCode | string;
  message: string;
  step?: VpsDeployStep;
  details?: string;
  exitCode?: number | null;
}

export type VpsDeployResult<T extends object = Record<never, never>> =
  | ({ ok: true } & T)
  | { ok: false; error: VpsDeployError };

export interface VpsDeployConfig {
  /** Optional client-generated deployId for correlating progress events. */
  deployId?: string;
  target: VpsDeployTarget;
  domainMode: VpsDeployDomainMode;
  /** Required when `domainMode === "custom"` (strict RFC hostname). */
  customDomain?: string;
  /** Optional ACME / Let's Encrypt contact email. */
  email?: string;
  /** Optional release or binary override (primarily for custom builds / sandboxes). */
  releaseUrl?: string;
  releaseSha256?: string;
  binaryPath?: string;
  installScriptPath?: string;
  /** Optional initial admin account registration performed during the `register` step. */
  registerAccount?: {
    username: string;
    displayName: string;
    password: string;
    deviceName?: string;
  };
  /** Optional project name to create immediately after registration. */
  initialProjectName?: string;
  timeoutMs?: number;
}

export interface VpsDeployEvent {
  deployId: string;
  step: VpsDeployStep;
  state: VpsDeployStepState;
  /** Overall completion estimate in [0, 100]. */
  progress?: number;
  message?: string;
  messageCode?: string;
  /** Sanitized log line (passwords, private keys, and setup codes are always redacted). */
  logLine?: string;
  timestamp: number;
  error?: VpsDeployError;
}

export interface VpsDeployPortCheck {
  port: number;
  inUse: boolean;
  process?: string;
}

export interface VpsDeployPreflightInfo {
  reachable: boolean;
  osId: string;
  osVersion: string;
  osPrettyName: string;
  osSupported: boolean;
  arch: "amd64" | "arm64" | string;
  archSupported: boolean;
  hasSystemd: boolean;
  isRoot: boolean;
  hasSudo: boolean;
  sudoRequiresPassword: boolean;
  publicIp?: string;
  suggestedSslipDomain?: string;
  ports: {
    http80: VpsDeployPortCheck;
    https443: VpsDeployPortCheck;
    clowder8787?: VpsDeployPortCheck;
  };
  alreadyInstalled: boolean;
  existingVersion?: string;
  existingDomain?: string;
  existingHealthy?: boolean;
  warnings: string[];
  blockers: Array<{ code: VpsDeployErrorCode | string; message: string }>;
}

/** Machine-readable status matching `install.sh status --json` / `clowder-server status --json`. */
export interface VpsDeployStatusInfo {
  installed: boolean;
  installIncomplete?: boolean;
  version: string | null;
  domain: string | null;
  url: string | null;
  listen: string | null;
  healthy: boolean;
  localHealthy?: boolean;
  httpsHealthy?: boolean;
  serviceActive?: boolean;
  caddyActive?: boolean;
  setupCodeReady: boolean;
  raw?: Record<string, unknown>;
}

export interface VpsDeployDoctorCheck {
  check: string;
  level: "ok" | "skip" | "warn" | "fail";
  message: string;
}

/** Machine-readable diagnostics matching `install.sh doctor --json` / `clowder-server doctor --json`. */
export interface VpsDeployDoctorInfo {
  installed: boolean;
  healthy: boolean;
  version: string | null;
  domain: string | null;
  url?: string | null;
  listen: string | null;
  setupCodeReady: boolean;
  summary?: {
    ok: number;
    warn: number;
    fail: number;
    skip: number;
  };
  checks: VpsDeployDoctorCheck[];
  rawOutput?: string;
}

export interface VpsDeployCompleteInfo {
  deployId: string;
  alreadyInstalled: boolean;
  serverUrl: string;
  domain: string;
  version?: string;
  fingerprint?: string;
  /** One-time setup code retrieved securely when server setup is not yet completed. */
  setupCode?: string;
  /** Present when `registerAccount` was supplied and registration succeeded in `register`. */
  registeredAccount?: {
    serverId: string;
    accountId: string;
    username: string;
    recoveryCode: string;
  };
}

export interface NetcattyVpsDeployBridge {
  preflight(target: VpsDeployTarget): Promise<VpsDeployResult<VpsDeployPreflightInfo>>;

  deploy(config: VpsDeployConfig): Promise<VpsDeployResult<VpsDeployCompleteInfo>>;

  cancel(deployId: string): Promise<VpsDeployResult<{ cancelled: boolean }>>;

  status(target: VpsDeployTarget): Promise<VpsDeployResult<VpsDeployStatusInfo>>;

  doctor(target: VpsDeployTarget): Promise<VpsDeployResult<VpsDeployDoctorInfo>>;

  /** Subscribe to streaming deployment step events (`preflight -> install -> https -> register -> ready`). */
  onProgress(callback: (event: VpsDeployEvent) => void): () => void;
}

declare global {
  interface NetcattyBridge {
    vpsDeploy?: NetcattyVpsDeployBridge;
  }
}

export {};

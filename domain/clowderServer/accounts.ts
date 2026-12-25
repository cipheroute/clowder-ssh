/**
 * Fork (clowder server): what the renderer knows about server accounts
 * (docs/clowder/server-design.md 5.1, 9). The main process keeps tokens and
 * keys (electron/bridges/clowderServerBridge.cjs); here are the public shapes
 * and pure helpers for the forms.
 */

export type ClowderServerRole = 'admin' | 'user';
export type ClowderServerProjectRole = 'owner' | 'editor' | 'viewer';

/** One server account of this device (no secrets). */
export interface ClowderServerAccount {
  serverId: string;
  url: string;
  accountId: string;
  username: string;
  displayName: string;
  serverRole: ClowderServerRole;
  canCreateProjects: boolean;
  instanceId: string;
  serverVersion: string;
  deviceName: string;
  addedAt: number;
  /** The server ended this device's session: log in again. */
  needsLogin: boolean;
  /** Project keys the server has not taken yet (kept under safeStorage). */
  pendingKeys: number;
  /** A new recovery code waits (under safeStorage) for «Я сохранил». */
  recoveryUnconfirmed: boolean;
  /** Projects this account left because their key changed before ours reached the server: ask for a new invite. */
  rejoinNeeded: number;
}

export interface ClowderServerDevice {
  id: string;
  deviceName: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  current: boolean;
}

/** The project joined by a registration with an invite. */
export interface ClowderServerJoined {
  projectId: string;
  role: ClowderServerProjectRole;
  keyVersion: number;
  invitedBy: string;
  meta?: { name?: string; spaceId?: string };
  /**
   * invite_key: the code's key did not open (we left the project, a new invite works);
   * invite_key_member: the same, but leaving failed; key_upload: our wrap waits for a retry.
   */
  keyError?: 'invite_key' | 'invite_key_member' | 'key_upload';
}

export interface ClowderServerError {
  code: string;
  status?: number;
  retryAfter?: number;
  /** B5 review (T1): removed_still_listed — the members a key change would not reach. */
  accountIds?: string[];
  /** CR-1: member_key_changed — the member and both key fingerprints (pinned vs server). */
  member?: string;
  expectedFingerprint?: string;
  actualFingerprint?: string;
  /** IPC-2: invite_refused_member — why the invite was refused before leaving failed. */
  refusedAs?: string;
}

export interface ClowderServerFailure {
  ok: false;
  error: ClowderServerError;
  /** B5 review (T6): the project an invite was refused for. */
  projectId?: string;
  /** The server applied a registration or a recovery ("yes") or may have ("maybe"): show this code. */
  recoveryCode?: string;
  applied?: 'yes' | 'maybe';
}

export type ClowderServerResult<T extends object = Record<never, never>> = ({ ok: true } & T) | ClowderServerFailure;

/** The server's username rule (accounts are case-insensitive). */
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;

export const normalizeServerUsername = (value: string): string => value.trim().toLowerCase();

export const isValidServerUsername = (value: string): boolean => USERNAME_RE.test(normalizeServerUsername(value));

/** The main process refuses shorter new passwords too (weak_password). */
export const CLOWDER_SERVER_MIN_PASSWORD = 12;

export function checkNewServerPassword(password: string, repeat: string): 'ok' | 'tooShort' | 'mismatch' {
  if ([...password].length < CLOWDER_SERVER_MIN_PASSWORD) return 'tooShort';
  if (password !== repeat) return 'mismatch';
  return 'ok';
}

/** The default label of this device on the server: the system, never the computer's name. */
export function defaultServerDeviceName(platform: string): string {
  const system = platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : platform === 'linux' ? 'Linux' : '';
  return system ? `Clowder · ${system}` : 'Clowder';
}

/** A server code (setup code or server invite), not a bucket invite; main parses it. */
export function looksLikeServerCode(text: string): boolean {
  const t = typeof text === 'string' ? text.trim() : '';
  return t.startsWith('clowder:setup:') || t.startsWith('clowder:srv:');
}

/** Error codes with their own text (clowderServer.error.<code>). */
export const CLOWDER_SERVER_ERROR_CODES: readonly string[] = [
  // the bridge and the client
  'bridge_unavailable', 'app_locked', 'bad_input', 'bad_url', 'code_format', 'weak_password', 'other_account', 'needs_login', 'session_ended',
  'secure_storage_unavailable', 'store_unreadable', 'store_write', 'pending_keys', 'no_recovery_code',
  'secret_unreadable', 'pending_keys_login', 'invite_existing_account', 'password_maybe', 'recovery_unconfirmed', 'recovery_code_void', 'device_name', 'recovery_code', 'kdf_profile', 'account_key',
  'account_keys', 'network', 'timeout', 'redirect', 'bad_response', 'not_clowder_server', 'api_version', 'client_too_old',
  // the server
  'invalid_credentials', 'username_taken', 'code_invalid', 'invite_invalid', 'invite_stale', 'already_member',
  'account_disabled', 'recovery_expired', 'rate_limited', 'unauthorized', 'not_found', 'bad_request', 'internal', 'busy',
  // B4: projects
  'forbidden', 'forbidden_role', 'removed', 'bad_project', 'bad_space', 'conflict', 'key_rotated', 'project_key',
  'item_too_large', 'item_id_collision',
  // B4 review CRY-1 (fix F3): a project key this device cannot trust
  'project_key_changed', 'project_key_unverified',
  // B5: members, invites, the key change
  'last_owner', 'members_changed', 'rotation_blocked', 'other_server', 'owners', 'not_key_owner', 'not_a_member', 'leave_here',
  'invite_key', 'invite_key_member', 'invite_refused_member', 'project_key_missing',
  // B5 review
  'recipients_changed', 'removed_still_listed', 'invite_owner', 'invite_known_project', 'kept_versions', 'last_key_owner',
  'invite_unknown_signer', 'invite_unsigned',
  // B5 review (recheck 3)
  'project_key_owner_unknown',
  // CR-1
  'member_key_changed',
  // B5 review (RD-1)
  'rotation_needed',
];

export function serverErrorMessageKey(code: string): string {
  return CLOWDER_SERVER_ERROR_CODES.includes(code) ? `clowderServer.error.${code}` : 'clowderServer.error.unknown';
}

/** host[:port] of a server origin, for cards and titles. */
export function serverHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

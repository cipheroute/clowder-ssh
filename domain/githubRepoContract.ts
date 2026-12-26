/**
 * GitHub Private Repo E2E sync wire format, layout, invite codes, roles,
 * AAD framing, and registry record contract (Wave 0).
 *
 * Pure domain module (zero Node/Electron/localStorage dependencies).
 */

import type { ClowderProjectId } from './clowderProjects';
import {
  categoryForSyncEntityKey,
  isProjectSyncCategoryKey,
  isValidProjectSyncCategoriesRecord,
  type ProjectSyncCategories,
  type ProjectSyncCategoryKey,
} from './projectSyncScope';

// ---------------------------------------------------------------------------
// Roles & permissions mapping
// ---------------------------------------------------------------------------

export const GITHUB_ROLES = ['admin', 'write', 'read'] as const;
export type GitHubRole = (typeof GITHUB_ROLES)[number];

export const CLOWDER_ROLES = ['owner', 'editor', 'viewer'] as const;
export type ClowderRole = (typeof CLOWDER_ROLES)[number];

export const GITHUB_ROLE_TO_CLOWDER_ROLE: Readonly<Record<GitHubRole, ClowderRole>> = Object.freeze({
  admin: 'owner',
  write: 'editor',
  read: 'viewer',
});

export const CLOWDER_ROLE_TO_GITHUB_ROLE: Readonly<Record<ClowderRole, GitHubRole>> = Object.freeze({
  owner: 'admin',
  editor: 'write',
  viewer: 'read',
});

export const isGitHubRole = (value: unknown): value is GitHubRole =>
  typeof value === 'string' && (GITHUB_ROLES as readonly string[]).includes(value);

export const isClowderRole = (value: unknown): value is ClowderRole =>
  typeof value === 'string' && (CLOWDER_ROLES as readonly string[]).includes(value);

export const githubRoleToClowderRole = (role: GitHubRole): ClowderRole =>
  GITHUB_ROLE_TO_CLOWDER_ROLE[role];

export const clowderRoleToGitHubRole = (role: ClowderRole): GitHubRole =>
  CLOWDER_ROLE_TO_GITHUB_ROLE[role];

/** Map GitHub REST collaborator permission string (`admin`/`push`/`maintain`/`pull`/`triage`) to `GitHubRole`. */
export function normalizeGitHubPermissionToRole(permission: unknown): GitHubRole | null {
  if (typeof permission !== 'string') return null;
  switch (permission.trim().toLowerCase()) {
    case 'admin':
      return 'admin';
    case 'write':
    case 'push':
    case 'maintain':
      return 'write';
    case 'read':
    case 'pull':
    case 'triage':
      return 'read';
    default:
      return null;
  }
}

/** Map canonical `GitHubRole` to the permission string expected by GitHub's collaborator PUT API. */
export function githubRoleToApiPermission(role: GitHubRole): 'admin' | 'push' | 'pull' {
  if (role === 'admin') return 'admin';
  if (role === 'write') return 'push';
  return 'pull';
}

export const canGitHubRoleWrite = (role: GitHubRole): boolean => role === 'admin' || role === 'write';
export const canGitHubRoleManageMembers = (role: GitHubRole): boolean => role === 'admin';

// ---------------------------------------------------------------------------
// Repo layout constants & path validators
// ---------------------------------------------------------------------------

export const GITHUB_REPO_CLOWDER_DIR = '.clowder' as const;
export const GITHUB_REPO_META_PATH = '.clowder/meta.enc' as const;
export const GITHUB_REPO_MEMBERS_PATH = '.clowder/members.json' as const;
export const GITHUB_REPO_KEY_WRAPS_DIR = '.clowder/key_wraps' as const;
export const GITHUB_REPO_ITEMS_DIR = '.clowder/items' as const;
export const GITHUB_REPO_TOMBSTONES_DIR = '.clowder/tombstones' as const;
export const GITHUB_REPO_DEFAULT_BRANCH = 'main' as const;
export const GITHUB_REPO_PERSONAL_DEFAULT_NAME = 'clowder-personal-vault' as const;

/** GitHub username / org login: 1–39 chars, alnum or single internal hyphens. */
export const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
/** GitHub repository name: 1–100 chars of [A-Za-z0-9._-], excluding `.` and `..`. */
export const GITHUB_REPO_NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
/** Cross-OS filename-safe item id (alnum or `_` start; no leading `-`, trailing `.`, `..`, `/`, `\`, `:`, spaces, control chars, or Windows reserved names). */
export const GITHUB_ITEM_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
/** Windows reserved device names (case-insensitive, bare or with extension). */
const WINDOWS_RESERVED_ITEM_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
/** Logical project id for GitHub repos: `p` + 15 base32, 32-hex, or safe 4–64 char identifier. */
export const GITHUB_PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{3,63}$/;
/** Space uid pattern matching `clowderProjects.ts` (`p` + 15 base32, never `team`). */
const CLOWDER_NON_TEAM_SPACE_ID_PATTERN = /^p[a-z2-7]{15}$/;

export const isValidGitHubLogin = (value: unknown): value is string =>
  typeof value === 'string' && GITHUB_LOGIN_PATTERN.test(value);

export const isValidGitHubOwner = isValidGitHubLogin;

export const normalizeGitHubLogin = (login: string): string => login.trim().toLowerCase();

export function isValidGitHubRepoName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!GITHUB_REPO_NAME_PATTERN.test(value)) return false;
  if (value === '.' || value === '..' || value.includes('..')) return false;
  return true;
}

export function isValidGitHubBranchName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 255) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.startsWith('.') || value.endsWith('.')) return false;
  if (value.includes('..') || value.includes('//') || value.includes('@{') || value.endsWith('.lock')) return false;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f || '~^:?*[\\'.includes(ch)) return false;
  }
  return true;
}

export function isValidGitHubItemId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
  if (!GITHUB_ITEM_ID_PATTERN.test(value)) return false;
  if (value.startsWith('.') || value.endsWith('.') || value.includes('..')) return false;
  if (WINDOWS_RESERVED_ITEM_NAME_PATTERN.test(value)) return false;
  return true;
}

export function isValidGitHubProjectId(value: unknown): value is string {
  return typeof value === 'string' && GITHUB_PROJECT_ID_PATTERN.test(value);
}

/** `.clowder/key_wraps/<githubLogin>.enc` (normalized lowercase login, rejects traversal). */
export function githubKeyWrapPath(githubLogin: string): string {
  if (!isValidGitHubLogin(githubLogin)) {
    throw new TypeError(`Invalid GitHub login for key wrap path: ${JSON.stringify(githubLogin)}`);
  }
  return `${GITHUB_REPO_KEY_WRAPS_DIR}/${normalizeGitHubLogin(githubLogin)}.enc`;
}

/** `.clowder/items/<itemId>.enc` (rejects path traversal and Windows-unsafe characters). */
export function githubItemPath(itemId: string): string {
  if (!isValidGitHubItemId(itemId)) {
    throw new TypeError(`Invalid GitHub item id: ${JSON.stringify(itemId)}`);
  }
  return `${GITHUB_REPO_ITEMS_DIR}/${itemId}.enc`;
}

/** `.clowder/tombstones/<itemId>.enc` (rejects path traversal and Windows-unsafe characters). */
export function githubTombstonePath(itemId: string): string {
  if (!isValidGitHubItemId(itemId)) {
    throw new TypeError(`Invalid GitHub tombstone item id: ${JSON.stringify(itemId)}`);
  }
  return `${GITHUB_REPO_TOMBSTONES_DIR}/${itemId}.enc`;
}

const GITHUB_INVITE_BLOB_PREFIX = 'invite-';
const GITHUB_INVITE_ID_PATTERN = /^[0-9a-f]{32}$/;

export type GitHubRepoParsedPath =
  | { kind: 'meta' }
  | { kind: 'members' }
  | { kind: 'key_wrap'; githubLogin: string }
  | { kind: 'invite_blob'; inviteId: string }
  | { kind: 'item'; itemId: string }
  | { kind: 'tombstone'; itemId: string }
  | { kind: 'other' };

export function parseGitHubRepoPath(repoPath: string): GitHubRepoParsedPath {
  if (typeof repoPath !== 'string' || !repoPath) return { kind: 'other' };
  if (repoPath === GITHUB_REPO_META_PATH) return { kind: 'meta' };
  if (repoPath === GITHUB_REPO_MEMBERS_PATH) return { kind: 'members' };

  const keyWrapPrefix = `${GITHUB_REPO_KEY_WRAPS_DIR}/`;
  if (repoPath.startsWith(keyWrapPrefix) && repoPath.endsWith('.enc')) {
    const stem = repoPath.slice(keyWrapPrefix.length, -4);
    if (!stem || stem.includes('/')) return { kind: 'other' };
    if (stem.startsWith(GITHUB_INVITE_BLOB_PREFIX)) {
      const inviteId = stem.slice(GITHUB_INVITE_BLOB_PREFIX.length);
      if (GITHUB_INVITE_ID_PATTERN.test(inviteId)) {
        return { kind: 'invite_blob', inviteId };
      }
      return { kind: 'other' };
    }
    if (stem !== stem.toLowerCase() || !isValidGitHubLogin(stem)) {
      return { kind: 'other' };
    }
    return { kind: 'key_wrap', githubLogin: stem };
  }

  const itemPrefix = `${GITHUB_REPO_ITEMS_DIR}/`;
  if (repoPath.startsWith(itemPrefix) && repoPath.endsWith('.enc')) {
    const itemId = repoPath.slice(itemPrefix.length, -4);
    if (!itemId.includes('/') && isValidGitHubItemId(itemId)) {
      return { kind: 'item', itemId };
    }
    return { kind: 'other' };
  }

  const tombstonePrefix = `${GITHUB_REPO_TOMBSTONES_DIR}/`;
  if (repoPath.startsWith(tombstonePrefix) && repoPath.endsWith('.enc')) {
    const itemId = repoPath.slice(tombstonePrefix.length, -4);
    if (!itemId.includes('/') && isValidGitHubItemId(itemId)) {
      return { kind: 'tombstone', itemId };
    }
    return { kind: 'other' };
  }

  return { kind: 'other' };
}

// ---------------------------------------------------------------------------
// Strict canonical Base64URL (pure, browser + Node compatible)
// ---------------------------------------------------------------------------

const B64U_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64U_RE = /^[A-Za-z0-9_-]*$/;
const B64U_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64U_ALPHABET.length; i += 1) {
    table[B64U_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

export function encodeBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64U_ALPHABET[(triple >>> 18) & 63];
    out += B64U_ALPHABET[(triple >>> 12) & 63];
    if (has1) out += B64U_ALPHABET[(triple >>> 6) & 63];
    if (has2) out += B64U_ALPHABET[triple & 63];
  }
  return out;
}

/** Strict canonical unpadded base64url decoder (matches `clowderServer/crypto.cjs` `fromB64u`). */
export function decodeBase64Url(text: string): Uint8Array | null {
  if (typeof text !== 'string' || !B64U_RE.test(text) || text.length % 4 === 1) return null;
  const fullGroups = Math.floor(text.length / 4);
  const rem = text.length % 4;
  const byteLen = fullGroups * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  const out = new Uint8Array(byteLen);
  let outIdx = 0;

  for (let i = 0; i < fullGroups * 4; i += 4) {
    const c0 = B64U_LOOKUP[text.charCodeAt(i)];
    const c1 = B64U_LOOKUP[text.charCodeAt(i + 1)];
    const c2 = B64U_LOOKUP[text.charCodeAt(i + 2)];
    const c3 = B64U_LOOKUP[text.charCodeAt(i + 3)];
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[outIdx++] = (triple >>> 16) & 0xff;
    out[outIdx++] = (triple >>> 8) & 0xff;
    out[outIdx++] = triple & 0xff;
  }

  if (rem === 2) {
    const c0 = B64U_LOOKUP[text.charCodeAt(fullGroups * 4)];
    const c1 = B64U_LOOKUP[text.charCodeAt(fullGroups * 4 + 1)];
    if ((c1 & 0x0f) !== 0) return null;
    out[outIdx++] = ((c0 << 2) | (c1 >>> 4)) & 0xff;
  } else if (rem === 3) {
    const c0 = B64U_LOOKUP[text.charCodeAt(fullGroups * 4)];
    const c1 = B64U_LOOKUP[text.charCodeAt(fullGroups * 4 + 1)];
    const c2 = B64U_LOOKUP[text.charCodeAt(fullGroups * 4 + 2)];
    if ((c2 & 0x03) !== 0) return null;
    out[outIdx++] = ((c0 << 2) | (c1 >>> 4)) & 0xff;
    out[outIdx++] = (((c1 & 0x0f) << 4) | (c2 >>> 2)) & 0xff;
  }

  return encodeBase64Url(out) === text ? out : null;
}

// ---------------------------------------------------------------------------
// Invite code wire format: clowder:gh:1:<base64url JSON>
// ---------------------------------------------------------------------------

export const GITHUB_INVITE_CODE_SCHEME = 'clowder:gh:' as const;
export const GITHUB_INVITE_CODE_VERSION = 1 as const;
export const GITHUB_INVITE_CODE_PREFIX = 'clowder:gh:1:' as const;
export const GITHUB_INVITE_SECRET_MIN_BYTES = 16;
export const GITHUB_INVITE_SECRET_MAX_BYTES = 64;

export interface GitHubInvitePayload {
  owner: string;
  repo: string;
  projectId: string;
  keyVersion: number;
  /** Canonical base64url random invite secret (16–64 bytes; never uploaded to GitHub). */
  inviteSecret: string;
  invitedLogin?: string;
  role: GitHubRole;
}

export type GitHubInviteInvalidReason =
  | 'invalidPrefix'
  | 'unsupportedVersion'
  | 'invalidEncoding'
  | 'invalidJson'
  | 'notAnObject'
  | 'invalidOwner'
  | 'invalidRepo'
  | 'invalidProjectId'
  | 'invalidKeyVersion'
  | 'invalidInviteSecret'
  | 'invalidInvitedLogin'
  | 'invalidRole';

export type GitHubInviteValidationResult =
  | { ok: true; payload: GitHubInvitePayload }
  | { ok: false; reason: GitHubInviteInvalidReason; message: string };

export type GitHubInviteDecodeResult =
  | { ok: true; version: typeof GITHUB_INVITE_CODE_VERSION; payload: GitHubInvitePayload }
  | { ok: false; reason: GitHubInviteInvalidReason; message: string };

export function looksLikeGitHubInviteCode(text: string): boolean {
  return typeof text === 'string' && text.trim().startsWith(GITHUB_INVITE_CODE_SCHEME);
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isPositiveSafeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

export function validateGitHubInvitePayload(value: unknown): GitHubInviteValidationResult {
  if (!isPlainRecord(value)) {
    return { ok: false, reason: 'notAnObject', message: 'Invite payload must be a JSON object' };
  }
  const { owner, repo, projectId, keyVersion, inviteSecret, invitedLogin, role } = value;
  if (!isValidGitHubOwner(owner)) {
    return { ok: false, reason: 'invalidOwner', message: 'Invalid GitHub repository owner' };
  }
  if (!isValidGitHubRepoName(repo)) {
    return { ok: false, reason: 'invalidRepo', message: 'Invalid GitHub repository name' };
  }
  if (!isValidGitHubProjectId(projectId)) {
    return { ok: false, reason: 'invalidProjectId', message: 'Invalid projectId' };
  }
  if (!isPositiveSafeInt(keyVersion)) {
    return { ok: false, reason: 'invalidKeyVersion', message: 'keyVersion must be an integer >= 1' };
  }
  if (typeof inviteSecret !== 'string') {
    return { ok: false, reason: 'invalidInviteSecret', message: 'inviteSecret must be a base64url string' };
  }
  const secretBytes = decodeBase64Url(inviteSecret);
  if (
    !secretBytes
    || secretBytes.length < GITHUB_INVITE_SECRET_MIN_BYTES
    || secretBytes.length > GITHUB_INVITE_SECRET_MAX_BYTES
  ) {
    return {
      ok: false,
      reason: 'invalidInviteSecret',
      message: `inviteSecret must decode to ${GITHUB_INVITE_SECRET_MIN_BYTES}–${GITHUB_INVITE_SECRET_MAX_BYTES} bytes`,
    };
  }
  let normalizedInvitedLogin: string | undefined;
  if (invitedLogin !== undefined) {
    if (!isValidGitHubLogin(invitedLogin)) {
      return { ok: false, reason: 'invalidInvitedLogin', message: 'Invalid invitedLogin' };
    }
    normalizedInvitedLogin = normalizeGitHubLogin(invitedLogin);
  }
  if (!isGitHubRole(role)) {
    return { ok: false, reason: 'invalidRole', message: 'role must be admin, write, or read' };
  }

  const normalized: GitHubInvitePayload = {
    owner,
    repo,
    projectId,
    keyVersion,
    inviteSecret,
    ...(normalizedInvitedLogin !== undefined ? { invitedLogin: normalizedInvitedLogin } : {}),
    role,
  };
  return { ok: true, payload: normalized };
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export function encodeGitHubInviteCode(payload: GitHubInvitePayload): string {
  const checked = validateGitHubInvitePayload(payload);
  if (checked.ok === false) {
    throw new TypeError(`Invalid GitHub invite payload (${checked.reason}): ${checked.message}`);
  }
  const json = JSON.stringify(checked.payload);
  return `${GITHUB_INVITE_CODE_PREFIX}${encodeBase64Url(utf8Encoder.encode(json))}`;
}

export function decodeGitHubInviteCode(code: string): GitHubInviteDecodeResult {
  if (typeof code !== 'string') {
    return { ok: false, reason: 'invalidPrefix', message: 'Invite code must be a string' };
  }
  const trimmed = code.trim();
  if (!trimmed.startsWith(GITHUB_INVITE_CODE_SCHEME)) {
    return { ok: false, reason: 'invalidPrefix', message: 'Invite code must start with clowder:gh:' };
  }
  const rest = trimmed.slice(GITHUB_INVITE_CODE_SCHEME.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) {
    return { ok: false, reason: 'invalidPrefix', message: 'Invite code is missing version segment' };
  }
  const versionStr = rest.slice(0, sep);
  if (versionStr !== String(GITHUB_INVITE_CODE_VERSION)) {
    return { ok: false, reason: 'unsupportedVersion', message: `Unsupported GitHub invite version: ${versionStr}` };
  }
  const encoded = rest.slice(sep + 1);
  if (!encoded) {
    return { ok: false, reason: 'invalidEncoding', message: 'Empty invite payload' };
  }
  const bytes = decodeBase64Url(encoded);
  if (!bytes) {
    return { ok: false, reason: 'invalidEncoding', message: 'Invite payload is not canonical base64url' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decoder.decode(bytes));
  } catch {
    return { ok: false, reason: 'invalidJson', message: 'Invite payload is not valid UTF-8 JSON' };
  }
  const validated = validateGitHubInvitePayload(parsed);
  if (validated.ok === false) return validated;
  return { ok: true, version: GITHUB_INVITE_CODE_VERSION, payload: validated.payload };
}

// ---------------------------------------------------------------------------
// Crypto wire format, AAD framing & envelopes
// ---------------------------------------------------------------------------

export const GITHUB_CRYPTO_VERSION = 1 as const;
export const GITHUB_AEAD_ALG = 'AES-256-GCM' as const;
export const GITHUB_KEY_WRAP_ALG = 'X25519-HKDF-SHA256-AES-256-GCM' as const;
export const GITHUB_GCM_NONCE_BYTES = 12;
export const GITHUB_GCM_TAG_BYTES = 16;

export const GITHUB_AAD_DOMAIN_ITEM = 'clowder/gh/item/v1' as const;
export const GITHUB_AAD_DOMAIN_TOMBSTONE = 'clowder/gh/tombstone/v1' as const;
export const GITHUB_AAD_DOMAIN_META = 'clowder/gh/meta/v1' as const;
export const GITHUB_AAD_DOMAIN_KEY_WRAP = 'clowder/gh/key-wrap/v1' as const;
export const GITHUB_AAD_DOMAIN_INVITE = 'clowder/gh/invite/v1' as const;
export const GITHUB_AAD_DOMAIN_KEY_PIN = 'clowder/gh/key-pin/v1' as const;

/**
 * Unambiguous length-prefixed framing matching `electron/bridges/clowderServer/crypto.cjs` `frame(...)`:
 * for each part, `uint32 BE byteLength | UTF-8 bytes` (integers encoded in base-10).
 */
export function encodeAadFrame(...parts: ReadonlyArray<string | number>): Uint8Array {
  const encodedParts: Uint8Array[] = [];
  let totalBytes = 0;
  for (const part of parts) {
    let bytes: Uint8Array;
    if (typeof part === 'string') {
      bytes = utf8Encoder.encode(part);
    } else if (typeof part === 'number' && Number.isSafeInteger(part) && part >= 0) {
      bytes = utf8Encoder.encode(String(part));
    } else {
      throw new TypeError('AAD frame parts must be strings or non-negative safe integers');
    }
    encodedParts.push(bytes);
    totalBytes += 4 + bytes.length;
  }
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const bytes of encodedParts) {
    view.setUint32(offset, bytes.length, false);
    offset += 4;
    out.set(bytes, offset);
    offset += bytes.length;
  }
  return out;
}

/** AAD = "clowder/gh/item/v1" | projectId | itemId | revision | keyVersion */
export function buildGitHubItemAad(params: {
  projectId: string;
  itemId: string;
  revision: number;
  keyVersion: number;
}): Uint8Array {
  if (!isValidGitHubProjectId(params.projectId)) throw new TypeError('Invalid projectId for item AAD');
  if (!isValidGitHubItemId(params.itemId)) throw new TypeError('Invalid itemId for item AAD');
  if (!isPositiveSafeInt(params.revision)) throw new TypeError('revision must be an integer >= 1');
  if (!isPositiveSafeInt(params.keyVersion)) throw new TypeError('keyVersion must be an integer >= 1');
  return encodeAadFrame(
    GITHUB_AAD_DOMAIN_ITEM,
    params.projectId,
    params.itemId,
    params.revision,
    params.keyVersion,
  );
}

/** AAD = "clowder/gh/tombstone/v1" | projectId | itemId | revision | keyVersion */
export function buildGitHubTombstoneAad(params: {
  projectId: string;
  itemId: string;
  revision: number;
  keyVersion: number;
}): Uint8Array {
  if (!isValidGitHubProjectId(params.projectId)) throw new TypeError('Invalid projectId for tombstone AAD');
  if (!isValidGitHubItemId(params.itemId)) throw new TypeError('Invalid itemId for tombstone AAD');
  if (!isPositiveSafeInt(params.revision)) throw new TypeError('revision must be an integer >= 1');
  if (!isPositiveSafeInt(params.keyVersion)) throw new TypeError('keyVersion must be an integer >= 1');
  return encodeAadFrame(
    GITHUB_AAD_DOMAIN_TOMBSTONE,
    params.projectId,
    params.itemId,
    params.revision,
    params.keyVersion,
  );
}

/** AAD = "clowder/gh/meta/v1" | projectId | keyVersion */
export function buildGitHubMetaAad(params: {
  projectId: string;
  keyVersion: number;
}): Uint8Array {
  if (!isValidGitHubProjectId(params.projectId)) throw new TypeError('Invalid projectId for meta AAD');
  if (!isPositiveSafeInt(params.keyVersion)) throw new TypeError('keyVersion must be an integer >= 1');
  return encodeAadFrame(GITHUB_AAD_DOMAIN_META, params.projectId, params.keyVersion);
}

/** AAD = "clowder/gh/key-wrap/v1" | projectId | keyVersion | normalizedGithubLogin */
export function buildGitHubKeyWrapAad(params: {
  projectId: string;
  keyVersion: number;
  githubLogin: string;
}): Uint8Array {
  if (!isValidGitHubProjectId(params.projectId)) throw new TypeError('Invalid projectId for key wrap AAD');
  if (!isPositiveSafeInt(params.keyVersion)) throw new TypeError('keyVersion must be an integer >= 1');
  if (!isValidGitHubLogin(params.githubLogin)) throw new TypeError('Invalid githubLogin for key wrap AAD');
  return encodeAadFrame(
    GITHUB_AAD_DOMAIN_KEY_WRAP,
    params.projectId,
    params.keyVersion,
    normalizeGitHubLogin(params.githubLogin),
  );
}

export const GITHUB_ITEM_KINDS = [
  'hosts',
  'keys',
  'identities',
  'proxyProfiles',
  'snippets',
  'groupConfigs',
  'paths',
  'notes',
  'noteGroups',
  'portForwardingRules',
  'knownHosts',
  'sftpBookmarks',
  'aiRules',
] as const;

export type GitHubItemKind = (typeof GITHUB_ITEM_KINDS)[number];

export const isGitHubItemKind = (value: unknown): value is GitHubItemKind =>
  typeof value === 'string' && (GITHUB_ITEM_KINDS as readonly string[]).includes(value);

export function categoryForGitHubItemKind(kind: GitHubItemKind): ProjectSyncCategoryKey {
  return categoryForSyncEntityKey(kind) ?? 'hosts';
}

/** Encrypted per-item file stored at `.clowder/items/<itemId>.enc`. */
export interface ItemEnvelope {
  v: typeof GITHUB_CRYPTO_VERSION;
  projectId: string;
  itemId: string;
  kind?: GitHubItemKind;
  revision: number;
  keyVersion: number;
  alg: typeof GITHUB_AEAD_ALG;
  /** 12-byte GCM nonce, canonical base64url. */
  iv: string;
  /** AES-256-GCM ciphertext concatenated with 16-byte auth tag, canonical base64url. */
  ciphertext: string;
  updatedBy: string;
  updatedAt: number;
  signature?: string;
}

/** Decrypted content inside `ItemEnvelope`. */
export interface ItemPlaintext<TData = unknown> {
  v: typeof GITHUB_CRYPTO_VERSION;
  kind: GitHubItemKind;
  entityId: string;
  category: ProjectSyncCategoryKey;
  data: TData;
  contentHash?: string;
  updatedBy: string;
  updatedAt: number;
}

/** Encrypted tombstone file stored at `.clowder/tombstones/<itemId>.enc`. */
export interface TombstoneEnvelope {
  v: typeof GITHUB_CRYPTO_VERSION;
  projectId: string;
  itemId: string;
  kind?: GitHubItemKind;
  revision: number;
  keyVersion: number;
  alg: typeof GITHUB_AEAD_ALG;
  iv: string;
  ciphertext: string;
  deletedBy: string;
  deletedAt: number;
  signature?: string;
}

/** Decrypted content inside `TombstoneEnvelope`. */
export interface TombstonePlaintext {
  v: typeof GITHUB_CRYPTO_VERSION;
  kind: GitHubItemKind;
  entityId: string;
  category: ProjectSyncCategoryKey;
  deletedHash?: string;
  deletedBy: string;
  deletedAt: number;
}

/** Encrypted project metadata envelope stored at `.clowder/meta.enc`. */
export interface MetaEnvelope {
  v: typeof GITHUB_CRYPTO_VERSION;
  projectId: string;
  revision?: number;
  keyVersion: number;
  alg: typeof GITHUB_AEAD_ALG;
  iv: string;
  ciphertext: string;
  updatedBy: string;
  updatedAt: number;
  signature?: string;
}

export interface GitHubMetaOwner {
  githubLogin: string;
  /** Base64url 32-byte raw Ed25519 public key. */
  signPub: string;
}

export interface GitHubMetaMemberBinding {
  githubLogin: string;
  /** Base64url 32-byte raw X25519 public key. */
  boxPub: string;
  /** Base64url 32-byte raw Ed25519 public key. */
  signPub: string;
  boundAt: number;
}

/** Secret rotation checklist hint (names/kinds only — NEVER plaintext secrets). */
export interface GitHubCompromisedSecretHint {
  kind: string;
  id: string;
  label: string;
  removedMember: string;
  rotatedAt: number;
  keyVersion: number;
}

/** Decrypted payload inside `.clowder/meta.enc`. */
export interface MetaPayload {
  v: typeof GITHUB_CRYPTO_VERSION;
  projectId: string;
  spaceId: ClowderProjectId;
  projectName: string;
  groupPath?: string;
  keyVersion: number;
  syncCategories?: ProjectSyncCategories;
  owners: GitHubMetaOwner[];
  memberBindings?: Record<string, GitHubMetaMemberBinding>;
  rotatedAt?: number;
  compromisedHints?: GitHubCompromisedSecretHint[];
  createdAt: number;
  updatedAt: number;
  updatedBy: string;
  [unknown: string]: unknown;
}

/** Public member entry stored in `.clowder/members.json` (no secrets). */
export interface GitHubRepoMemberRecord {
  githubLogin: string;
  githubUserId?: number;
  displayName?: string;
  role: GitHubRole;
  boxPub: string;
  signPub: string;
  fingerprint: string;
  addedAt: number;
  addedBy?: string;
  keyVersion: number;
}

/** Public directory stored at `.clowder/members.json`. */
export interface GitHubMembersFile {
  v: typeof GITHUB_CRYPTO_VERSION;
  projectId: string;
  keyVersion: number;
  updatedAt: number;
  updatedBy: string;
  members: GitHubRepoMemberRecord[];
}

/** Per-member wrapped project key stored at `.clowder/key_wraps/<githubLogin>.enc`. */
export interface GitHubKeyWrapEnvelope {
  v: typeof GITHUB_CRYPTO_VERSION;
  projectId: string;
  keyVersion: number;
  recipientLogin: string;
  /** Base64url 32-byte raw ephemeral X25519 public key. */
  ephemeralPub: string;
  alg: typeof GITHUB_KEY_WRAP_ALG;
  /** 12-byte GCM nonce, canonical base64url. */
  iv: string;
  /** Wrapped project key + tag, canonical base64url. */
  ciphertext: string;
  /** Admin login whose Ed25519 key signed this wrap. */
  signerLogin: string;
  /** Base64url 64-byte Ed25519 signature over rotation/endorsement message. */
  signature: string;
  /** Hex pin of previous key version when `keyVersion > 1`. */
  prevKeyPin?: string;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// Envelope pure validators
// ---------------------------------------------------------------------------

function isCanonicalB64uWithMinBytes(value: unknown, minBytes: number, exactBytes?: number): boolean {
  if (typeof value !== 'string') return false;
  const decoded = decodeBase64Url(value);
  if (!decoded) return false;
  if (exactBytes !== undefined) return decoded.length === exactBytes;
  return decoded.length >= minBytes;
}

export function validateItemEnvelope(value: unknown): value is ItemEnvelope {
  if (!isPlainRecord(value)) return false;
  if (value.v !== GITHUB_CRYPTO_VERSION) return false;
  if (!isValidGitHubProjectId(value.projectId)) return false;
  if (!isValidGitHubItemId(value.itemId)) return false;
  if (value.kind !== undefined && !isGitHubItemKind(value.kind)) return false;
  if (!isPositiveSafeInt(value.revision)) return false;
  if (!isPositiveSafeInt(value.keyVersion)) return false;
  if (value.alg !== GITHUB_AEAD_ALG) return false;
  if (!isCanonicalB64uWithMinBytes(value.iv, GITHUB_GCM_NONCE_BYTES, GITHUB_GCM_NONCE_BYTES)) return false;
  if (!isCanonicalB64uWithMinBytes(value.ciphertext, GITHUB_GCM_TAG_BYTES)) return false;
  if (!isValidGitHubLogin(value.updatedBy)) return false;
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return false;
  if (value.signature !== undefined && !isCanonicalB64uWithMinBytes(value.signature, 64, 64)) return false;
  return true;
}

export function validateTombstoneEnvelope(value: unknown): value is TombstoneEnvelope {
  if (!isPlainRecord(value)) return false;
  if (value.v !== GITHUB_CRYPTO_VERSION) return false;
  if (!isValidGitHubProjectId(value.projectId)) return false;
  if (!isValidGitHubItemId(value.itemId)) return false;
  if (value.kind !== undefined && !isGitHubItemKind(value.kind)) return false;
  if (!isPositiveSafeInt(value.revision)) return false;
  if (!isPositiveSafeInt(value.keyVersion)) return false;
  if (value.alg !== GITHUB_AEAD_ALG) return false;
  if (!isCanonicalB64uWithMinBytes(value.iv, GITHUB_GCM_NONCE_BYTES, GITHUB_GCM_NONCE_BYTES)) return false;
  if (!isCanonicalB64uWithMinBytes(value.ciphertext, GITHUB_GCM_TAG_BYTES)) return false;
  if (!isValidGitHubLogin(value.deletedBy)) return false;
  if (typeof value.deletedAt !== 'number' || !Number.isFinite(value.deletedAt)) return false;
  if (value.signature !== undefined && !isCanonicalB64uWithMinBytes(value.signature, 64, 64)) return false;
  return true;
}

export function validateMetaEnvelope(value: unknown): value is MetaEnvelope {
  if (!isPlainRecord(value)) return false;
  if (value.v !== GITHUB_CRYPTO_VERSION) return false;
  if (!isValidGitHubProjectId(value.projectId)) return false;
  if (value.revision !== undefined && !isPositiveSafeInt(value.revision)) return false;
  if (!isPositiveSafeInt(value.keyVersion)) return false;
  if (value.alg !== GITHUB_AEAD_ALG) return false;
  if (!isCanonicalB64uWithMinBytes(value.iv, GITHUB_GCM_NONCE_BYTES, GITHUB_GCM_NONCE_BYTES)) return false;
  if (!isCanonicalB64uWithMinBytes(value.ciphertext, GITHUB_GCM_TAG_BYTES)) return false;
  if (!isValidGitHubLogin(value.updatedBy)) return false;
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return false;
  if (value.signature !== undefined && !isCanonicalB64uWithMinBytes(value.signature, 64, 64)) return false;
  return true;
}

export function validateMetaPayload(value: unknown): value is MetaPayload {
  if (!isPlainRecord(value)) return false;
  if (value.v !== GITHUB_CRYPTO_VERSION) return false;
  if (!isValidGitHubProjectId(value.projectId)) return false;
  if (typeof value.spaceId !== 'string' || !CLOWDER_NON_TEAM_SPACE_ID_PATTERN.test(value.spaceId)) return false;
  if (typeof value.projectName !== 'string' || value.projectName.trim().length < 1) return false;
  if (value.groupPath !== undefined && typeof value.groupPath !== 'string') return false;
  if (!isPositiveSafeInt(value.keyVersion)) return false;
  if (value.syncCategories !== undefined && !isValidProjectSyncCategoriesRecord(value.syncCategories)) return false;
  if (!Array.isArray(value.owners) || value.owners.length < 1) return false;
  for (const owner of value.owners) {
    if (!isPlainRecord(owner)) return false;
    if (!isValidGitHubLogin(owner.githubLogin)) return false;
    if (!isCanonicalB64uWithMinBytes(owner.signPub, 32, 32)) return false;
  }
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return false;
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return false;
  if (!isValidGitHubLogin(value.updatedBy)) return false;
  return true;
}

export function validateGitHubKeyWrapEnvelope(value: unknown): value is GitHubKeyWrapEnvelope {
  if (!isPlainRecord(value)) return false;
  if (value.v !== GITHUB_CRYPTO_VERSION) return false;
  if (!isValidGitHubProjectId(value.projectId)) return false;
  if (!isPositiveSafeInt(value.keyVersion)) return false;
  if (!isValidGitHubLogin(value.recipientLogin)) return false;
  if (!isCanonicalB64uWithMinBytes(value.ephemeralPub, 32, 32)) return false;
  if (value.alg !== GITHUB_KEY_WRAP_ALG) return false;
  if (!isCanonicalB64uWithMinBytes(value.iv, GITHUB_GCM_NONCE_BYTES, GITHUB_GCM_NONCE_BYTES)) return false;
  if (!isCanonicalB64uWithMinBytes(value.ciphertext, 32 + GITHUB_GCM_TAG_BYTES)) return false;
  if (!isValidGitHubLogin(value.signerLogin)) return false;
  if (!isCanonicalB64uWithMinBytes(value.signature, 64, 64)) return false;
  if (value.prevKeyPin !== undefined && (typeof value.prevKeyPin !== 'string' || !/^[0-9a-f]{64}$/.test(value.prevKeyPin))) {
    return false;
  }
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return false;
  return true;
}

export function validateGitHubMembersFile(value: unknown): value is GitHubMembersFile {
  if (!isPlainRecord(value)) return false;
  if (value.v !== GITHUB_CRYPTO_VERSION) return false;
  if (!isValidGitHubProjectId(value.projectId)) return false;
  if (!isPositiveSafeInt(value.keyVersion)) return false;
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return false;
  if (!isValidGitHubLogin(value.updatedBy)) return false;
  if (!Array.isArray(value.members)) return false;
  for (const member of value.members) {
    if (!isPlainRecord(member)) return false;
    if (!isValidGitHubLogin(member.githubLogin)) return false;
    if (!isGitHubRole(member.role)) return false;
    if (!isCanonicalB64uWithMinBytes(member.boxPub, 32, 32)) return false;
    if (!isCanonicalB64uWithMinBytes(member.signPub, 32, 32)) return false;
    if (typeof member.fingerprint !== 'string' || member.fingerprint.trim().length < 8) return false;
    if (typeof member.addedAt !== 'number' || !Number.isFinite(member.addedAt)) return false;
    if (!isPositiveSafeInt(member.keyVersion)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Registry record extension for domain/clowderProjects.ts
// ---------------------------------------------------------------------------

/**
 * Registry record for a GitHub Private Repo E2E project (`clowder_projects_v1`).
 * Carries both `type: 'github_repo'` (registry discriminator) and `kind: 'github_repo'`.
 */
export interface GitHubProjectRecord {
  id: ClowderProjectId;
  uid: ClowderProjectId;
  type: 'github_repo';
  kind: 'github_repo';
  name: string;
  createdAt: number;
  owner: string;
  repo: string;
  branch: string;
  githubLogin: string;
  role: GitHubRole;
  keyVersion: number;
  /** Optional remote repo projectId when distinct from local `uid`. */
  projectId?: string;
  /** True for the 1-click personal vault repository (single user). */
  isPersonal?: boolean;
  /** User-selectable per-project sync categories (defaults to all enabled on new GitHub projects). */
  syncCategories?: ProjectSyncCategories;
  /** Unknown fields are preserved when the registry is rewritten. */
  [unknown: string]: unknown;
}

export function isValidGitHubProjectRecord(value: unknown): value is GitHubProjectRecord {
  if (!isPlainRecord(value)) return false;
  if (typeof value.id !== 'string' || !CLOWDER_NON_TEAM_SPACE_ID_PATTERN.test(value.id)) return false;
  if (typeof value.uid !== 'string' || !CLOWDER_NON_TEAM_SPACE_ID_PATTERN.test(value.uid)) return false;
  if (value.type !== 'github_repo' && !(value.type === undefined && value.kind === 'github_repo')) return false;
  if (value.kind !== undefined && value.kind !== 'github_repo') return false;
  if (typeof value.name !== 'string') return false;
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return false;
  if (!isValidGitHubOwner(value.owner)) return false;
  if (!isValidGitHubRepoName(value.repo)) return false;
  if (!isValidGitHubBranchName(value.branch)) return false;
  if (!isValidGitHubLogin(value.githubLogin)) return false;
  if (!isGitHubRole(value.role)) return false;
  if (!isPositiveSafeInt(value.keyVersion)) return false;
  if (value.projectId !== undefined && !isValidGitHubProjectId(value.projectId)) return false;
  if (value.isPersonal !== undefined && typeof value.isPersonal !== 'boolean') return false;
  if (value.syncCategories !== undefined && !isValidProjectSyncCategoriesRecord(value.syncCategories)) return false;
  return true;
}

export function validateItemPlaintext(value: unknown): value is ItemPlaintext {
  if (!isPlainRecord(value)) return false;
  if (value.v !== GITHUB_CRYPTO_VERSION) return false;
  if (!isGitHubItemKind(value.kind)) return false;
  if (typeof value.entityId !== 'string' || value.entityId.length < 1) return false;
  if (!isProjectSyncCategoryKey(value.category)) return false;
  if (!isValidGitHubLogin(value.updatedBy)) return false;
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return false;
  return true;
}

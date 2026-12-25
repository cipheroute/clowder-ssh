/**
 * Pure format, strict path-sanitization, and role-mapping helpers for Clowder
 * GitHub Private Repo E2E sync.
 *
 * Aligns with `domain/githubRepoContract.ts` (Wave 0) while adding strict
 * traversal/Windows-reserved-name sanitization, invite blob paths, and
 * GitHub API permissions object mapping. Zero Node-only imports.
 */

import {
  CLOWDER_ROLES,
  CLOWDER_ROLE_TO_GITHUB_ROLE,
  GITHUB_ROLES,
  GITHUB_ROLE_TO_CLOWDER_ROLE,
  GITHUB_REPO_CLOWDER_DIR,
  GITHUB_REPO_DEFAULT_BRANCH,
  GITHUB_REPO_ITEMS_DIR,
  GITHUB_REPO_KEY_WRAPS_DIR,
  GITHUB_REPO_MEMBERS_PATH,
  GITHUB_REPO_META_PATH,
  GITHUB_REPO_PERSONAL_DEFAULT_NAME,
  GITHUB_REPO_TOMBSTONES_DIR,
  canGitHubRoleManageMembers,
  canGitHubRoleWrite,
  clowderRoleToGitHubRole,
  githubRoleToApiPermission,
  githubRoleToClowderRole,
  isClowderRole,
  isGitHubRole,
  normalizeGitHubPermissionToRole,
  type ClowderRole,
  type GitHubRole,
} from './githubRepoContract';

export {
  CLOWDER_ROLES,
  CLOWDER_ROLE_TO_GITHUB_ROLE,
  GITHUB_ROLES,
  GITHUB_ROLE_TO_CLOWDER_ROLE,
  GITHUB_REPO_CLOWDER_DIR,
  GITHUB_REPO_DEFAULT_BRANCH,
  GITHUB_REPO_ITEMS_DIR,
  GITHUB_REPO_KEY_WRAPS_DIR,
  GITHUB_REPO_MEMBERS_PATH,
  GITHUB_REPO_META_PATH,
  GITHUB_REPO_PERSONAL_DEFAULT_NAME,
  GITHUB_REPO_TOMBSTONES_DIR,
  canGitHubRoleManageMembers,
  canGitHubRoleWrite,
  clowderRoleToGitHubRole,
  githubRoleToApiPermission,
  githubRoleToClowderRole,
  isClowderRole,
  isGitHubRole,
  normalizeGitHubPermissionToRole,
  type ClowderRole,
  type GitHubRole,
};

export const GITHUB_REPO_ROOT_DIR = GITHUB_REPO_CLOWDER_DIR;
export const GITHUB_INVITE_BLOB_PREFIX = 'invite-' as const;
export const GITHUB_ENC_EXTENSION = '.enc' as const;

export type GitHubRepoRole = GitHubRole;
export type ClowderGitHubProjectRole = ClowderRole;

export interface GitHubApiPermissions {
  admin?: boolean;
  maintain?: boolean;
  push?: boolean;
  triage?: boolean;
  pull?: boolean;
}

export type ParsedGitHubRepoPath =
  | { kind: 'meta'; path: typeof GITHUB_REPO_META_PATH }
  | { kind: 'members'; path: typeof GITHUB_REPO_MEMBERS_PATH }
  | { kind: 'key_wrap'; githubLogin: string; path: string }
  | { kind: 'invite_blob'; inviteId: string; path: string }
  | { kind: 'item'; itemId: string; path: string }
  | { kind: 'tombstone'; itemId: string; path: string };

export class GitHubRepoFormatError extends Error {
  readonly code: string;

  constructor(code: string, message?: string) {
    super(message || code);
    this.name = 'GitHubRepoFormatError';
    this.code = code;
  }
}

// Strict safe item ID: ASCII alphanumeric or '_' start, followed by [A-Za-z0-9._-],
// max 128 chars, never containing '..', never ending with '.', never a Windows
// reserved device name, and zero path separators / percent-encoding / control chars.
const SAFE_ITEM_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

// GitHub username: 1..39 chars, lowercase alphanumeric + single internal hyphens.
const SAFE_GITHUB_LOGIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;

// GitHub repository name: 1..100 chars, ASCII letters, digits, '.', '_', '-'.
const SAFE_GITHUB_REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

// 16-byte hex invite id (32 lowercase hex chars).
const SAFE_INVITE_ID_RE = /^[0-9a-f]{32}$/;

// Windows reserved device names (case-insensitive, with or without extension).
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

// Slashes, backslashes, percent-encoding, colons, and filesystem-unsafe punctuation.
const UNSAFE_PATH_CHARS_RE = /[/\\:%?*"<>|]/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasTraversalSegment(value: string): boolean {
  return value.includes('..') || value.startsWith('.') || value.endsWith('.');
}

/**
 * Validates an item ID for use in `.clowder/items/<id>.enc` and
 * `.clowder/tombstones/<id>.enc`. Rejects path traversal, separators,
 * percent-encoding, control characters, and Windows reserved names.
 */
export function isSafeGitHubItemId(itemId: unknown): itemId is string {
  if (typeof itemId !== 'string' || itemId.length === 0 || itemId.length > 128) return false;
  if (hasControlChars(itemId) || UNSAFE_PATH_CHARS_RE.test(itemId)) return false;
  if (hasTraversalSegment(itemId)) return false;
  if (!SAFE_ITEM_ID_RE.test(itemId)) return false;
  if (WINDOWS_RESERVED_NAME_RE.test(itemId)) return false;
  return true;
}

/**
 * Returns the validated item ID or throws `GitHubRepoFormatError('path_traversal' | 'invalid_item_id')`.
 * Never silently strips `../` (silent stripping risks path-aliasing collisions).
 */
export function sanitizeGitHubItemId(itemId: unknown): string {
  if (typeof itemId !== 'string') {
    throw new GitHubRepoFormatError('invalid_item_id', 'item id must be a non-empty string');
  }
  if (
    itemId.includes('..') ||
    itemId.includes('/') ||
    itemId.includes('\\') ||
    itemId.includes('\0') ||
    /%2e|%2f|%5c/i.test(itemId)
  ) {
    throw new GitHubRepoFormatError('path_traversal', 'item id contains forbidden path traversal characters');
  }
  if (!isSafeGitHubItemId(itemId)) {
    throw new GitHubRepoFormatError('invalid_item_id', 'item id contains disallowed characters or format');
  }
  return itemId;
}

/**
 * Normalizes and strictly validates a GitHub login (case-insensitive on GitHub).
 */
export function normalizeGitHubLogin(login: unknown): string {
  if (typeof login !== 'string') {
    throw new GitHubRepoFormatError('invalid_github_login', 'github login must be a string');
  }
  const trimmed = login.trim();
  if (
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    /%2e|%2f|%5c/i.test(trimmed)
  ) {
    throw new GitHubRepoFormatError('path_traversal', 'github login contains forbidden path characters');
  }
  const normalized = trimmed.toLowerCase();
  if (!SAFE_GITHUB_LOGIN_RE.test(normalized) || normalized.includes('--')) {
    throw new GitHubRepoFormatError('invalid_github_login', 'invalid github login format');
  }
  return normalized;
}

export function isValidGitHubLogin(login: unknown): boolean {
  try {
    normalizeGitHubLogin(login);
    return true;
  } catch {
    return false;
  }
}

export function assertSafeGitHubRepoName(repo: unknown): string {
  if (typeof repo !== 'string') {
    throw new GitHubRepoFormatError('invalid_repo_name', 'repository name must be a string');
  }
  const trimmed = repo.trim();
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    trimmed.endsWith('.git') ||
    !SAFE_GITHUB_REPO_NAME_RE.test(trimmed)
  ) {
    throw new GitHubRepoFormatError('invalid_repo_name', 'invalid github repository name');
  }
  return trimmed;
}

export function assertSafeInviteId(inviteId: unknown): string {
  if (typeof inviteId !== 'string' || !SAFE_INVITE_ID_RE.test(inviteId)) {
    throw new GitHubRepoFormatError('invalid_invite_id', 'invite id must be 32 lowercase hex chars');
  }
  return inviteId;
}

// ---------------------------------------------------------------------------
// Repo path builders
// ---------------------------------------------------------------------------

export function githubRepoMetaPath(): typeof GITHUB_REPO_META_PATH {
  return GITHUB_REPO_META_PATH;
}

export function githubRepoMembersPath(): typeof GITHUB_REPO_MEMBERS_PATH {
  return GITHUB_REPO_MEMBERS_PATH;
}

export function githubRepoKeyWrapPath(githubLogin: string): string {
  const normalized = normalizeGitHubLogin(githubLogin);
  return `${GITHUB_REPO_KEY_WRAPS_DIR}/${normalized}${GITHUB_ENC_EXTENSION}`;
}

export function githubRepoInviteBlobPath(inviteId: string): string {
  const safeId = assertSafeInviteId(inviteId);
  return `${GITHUB_REPO_KEY_WRAPS_DIR}/${GITHUB_INVITE_BLOB_PREFIX}${safeId}${GITHUB_ENC_EXTENSION}`;
}

export function githubRepoItemPath(itemId: string): string {
  const safeId = sanitizeGitHubItemId(itemId);
  return `${GITHUB_REPO_ITEMS_DIR}/${safeId}${GITHUB_ENC_EXTENSION}`;
}

export function githubRepoTombstonePath(itemId: string): string {
  const safeId = sanitizeGitHubItemId(itemId);
  return `${GITHUB_REPO_TOMBSTONES_DIR}/${safeId}${GITHUB_ENC_EXTENSION}`;
}

/**
 * Validates and classifies a path returned by GitHub's Git Tree API.
 * Rejects traversal, absolute paths, backslashes, duplicate slashes, nested
 * subdirectories, or files outside the `.clowder/` schema by returning `null`.
 */
export function parseGitHubRepoPath(repoPath: unknown): ParsedGitHubRepoPath | null {
  if (typeof repoPath !== 'string' || repoPath.length === 0 || repoPath.length > 256) return null;
  if (
    repoPath.startsWith('/') ||
    repoPath.endsWith('/') ||
    repoPath.includes('\\') ||
    repoPath.includes('//') ||
    repoPath.includes('\0') ||
    repoPath.includes('..') ||
    hasControlChars(repoPath)
  ) {
    return null;
  }

  if (repoPath === GITHUB_REPO_META_PATH) {
    return { kind: 'meta', path: GITHUB_REPO_META_PATH };
  }
  if (repoPath === GITHUB_REPO_MEMBERS_PATH) {
    return { kind: 'members', path: GITHUB_REPO_MEMBERS_PATH };
  }

  const segments = repoPath.split('/');
  if (segments.length !== 3 || segments[0] !== GITHUB_REPO_ROOT_DIR) return null;

  const [, dir, filename] = segments;
  if (!filename.endsWith(GITHUB_ENC_EXTENSION)) return null;
  const stem = filename.slice(0, -GITHUB_ENC_EXTENSION.length);
  if (!stem) return null;

  if (dir === 'items') {
    if (!isSafeGitHubItemId(stem)) return null;
    return { kind: 'item', itemId: stem, path: repoPath };
  }

  if (dir === 'tombstones') {
    if (!isSafeGitHubItemId(stem)) return null;
    return { kind: 'tombstone', itemId: stem, path: repoPath };
  }

  if (dir === 'key_wraps') {
    if (stem.startsWith(GITHUB_INVITE_BLOB_PREFIX)) {
      const inviteId = stem.slice(GITHUB_INVITE_BLOB_PREFIX.length);
      if (!SAFE_INVITE_ID_RE.test(inviteId)) return null;
      return { kind: 'invite_blob', inviteId, path: repoPath };
    }
    // Require exact canonical lowercase filename so Alice.enc and alice.enc never alias.
    if (stem !== stem.toLowerCase() || !isValidGitHubLogin(stem)) return null;
    return { kind: 'key_wrap', githubLogin: stem, path: repoPath };
  }

  return null;
}

export function isSafeGitHubRepoPath(repoPath: unknown): boolean {
  return parseGitHubRepoPath(repoPath) !== null;
}

// ---------------------------------------------------------------------------
// Role mapping ('admin' -> 'owner', 'write' -> 'editor', 'read' -> 'viewer')
// ---------------------------------------------------------------------------

export function isGitHubRepoRole(value: unknown): value is GitHubRepoRole {
  return isGitHubRole(value);
}

export function isClowderGitHubProjectRole(value: unknown): value is ClowderGitHubProjectRole {
  return isClowderRole(value);
}

export function mapGitHubRoleToClowderRole(role: GitHubRepoRole): ClowderGitHubProjectRole {
  if (!isGitHubRole(role)) {
    throw new GitHubRepoFormatError('invalid_role', `unsupported GitHub role: ${String(role)}`);
  }
  return githubRoleToClowderRole(role);
}

export function mapClowderRoleToGitHubRole(role: ClowderGitHubProjectRole): GitHubRepoRole {
  if (!isClowderRole(role)) {
    throw new GitHubRepoFormatError('invalid_role', `unsupported Clowder role: ${String(role)}`);
  }
  return clowderRoleToGitHubRole(role);
}

/**
 * Maps GitHub REST API repository permissions object (`{ admin, maintain, push, triage, pull }`)
 * to a canonical `GitHubRepoRole`. Returns `null` if no access is granted.
 */
export function mapGitHubPermissionsToRole(permissions: GitHubApiPermissions | null | undefined): GitHubRepoRole | null {
  if (!permissions || typeof permissions !== 'object') return null;
  if (permissions.admin === true) return 'admin';
  if (permissions.push === true || permissions.maintain === true) return 'write';
  if (permissions.pull === true || permissions.triage === true) return 'read';
  return null;
}

export function canWriteWithGitHubRole(role: GitHubRepoRole): boolean {
  return canGitHubRoleWrite(role);
}

export function canManageWithGitHubRole(role: GitHubRepoRole): boolean {
  return canGitHubRoleManageMembers(role);
}

export function isReadOnlyGitHubRole(role: GitHubRepoRole): boolean {
  return role === 'read';
}

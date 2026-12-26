/**
 * GitHub Private Repo E2E Sync Adapter (Clowder v2).
 *
 * Clean client adapter talking to `window.netcatty.githubRepo` (via
 * `netcattyBridge.get()`) or an injectable `NetcattyGitHubRepoBridge` for tests.
 *
 * Supports BOTH:
 * - Team project repositories (`.clowder/meta.enc`, `.clowder/members.json`,
 *   `.clowder/key_wraps/<login>.enc`, `.clowder/items/<id>.enc`,
 *   `.clowder/tombstones/<id>.enc`)
 * - 1-click personal vault repository (`clowder-personal-vault`) using the
 *   exact same encrypted per-item layout.
 */

import {
  canGitHubRoleManageMembers,
  canGitHubRoleWrite,
  clowderRoleToGitHubRole,
  decodeGitHubInviteCode,
  encodeGitHubInviteCode,
  GITHUB_CRYPTO_VERSION,
  GITHUB_REPO_DEFAULT_BRANCH,
  GITHUB_REPO_MEMBERS_PATH,
  GITHUB_REPO_META_PATH,
  GITHUB_REPO_PERSONAL_DEFAULT_NAME,
  githubItemPath,
  githubKeyWrapPath,
  githubRoleToClowderRole,
  githubTombstonePath,
  isValidGitHubItemId,
  isValidGitHubLogin,
  normalizeGitHubLogin,
  parseGitHubRepoPath,
  type ClowderRole,
  type GitHubInvitePayload,
  type GitHubKeyWrapEnvelope,
  type GitHubMembersFile,
  type GitHubRepoMemberRecord,
  type GitHubRole,
  type ItemEnvelope,
  type ItemPlaintext,
  type MetaEnvelope,
  type MetaPayload,
  type TombstoneEnvelope,
  type TombstonePlaintext,
} from '../../../domain/githubRepoContract';
import type {
  GitHubRepoAuthStatus,
  GitHubRepoCollaborator,
  GitHubRepoCommitSummary,
  GitHubRepoDeviceAuthPoll,
  GitHubRepoDeviceAuthStart,
  GitHubRepoError as GitHubRepoBridgeError,
  GitHubRepoErrorCode,
  GitHubRepoInfo,
  GitHubRepoPendingInvitation,
  GitHubRepoPinVerification,
  GitHubRepoProjectPin,
  GitHubRepoResult,
  GitHubRepoTreeEntry,
  NetcattyGitHubRepoBridge,
} from '../../../types/global/netcatty-bridge-github-repo';
import { netcattyBridge } from '../netcattyBridge';

export {
  canGitHubRoleManageMembers,
  canGitHubRoleWrite,
  clowderRoleToGitHubRole,
  decodeGitHubInviteCode,
  encodeGitHubInviteCode,
  GITHUB_CRYPTO_VERSION,
  GITHUB_REPO_DEFAULT_BRANCH,
  GITHUB_REPO_MEMBERS_PATH,
  GITHUB_REPO_META_PATH,
  GITHUB_REPO_PERSONAL_DEFAULT_NAME,
  githubItemPath,
  githubKeyWrapPath,
  githubRoleToClowderRole,
  githubTombstonePath,
  isValidGitHubItemId,
  isValidGitHubLogin,
  normalizeGitHubLogin,
  parseGitHubRepoPath,
};

export type {
  ClowderRole,
  GitHubInvitePayload,
  GitHubKeyWrapEnvelope,
  GitHubMembersFile,
  GitHubRepoAuthStatus,
  GitHubRepoBridgeError,
  GitHubRepoCollaborator,
  GitHubRepoCommitSummary,
  GitHubRepoDeviceAuthPoll,
  GitHubRepoDeviceAuthStart,
  GitHubRepoErrorCode,
  GitHubRepoInfo,
  GitHubRepoMemberRecord,
  GitHubRepoPendingInvitation,
  GitHubRepoPinVerification,
  GitHubRepoProjectPin,
  GitHubRepoResult,
  GitHubRepoTreeEntry,
  GitHubRole,
  ItemEnvelope,
  ItemPlaintext,
  MetaEnvelope,
  MetaPayload,
  NetcattyGitHubRepoBridge,
  TombstoneEnvelope,
  TombstonePlaintext,
};

// ---------------------------------------------------------------------------
// Target & Tree Index Types
// ---------------------------------------------------------------------------

export type GitHubRepoMode = 'team' | 'personal';

export interface GitHubRepoTarget {
  mode: GitHubRepoMode;
  owner: string;
  repo: string;
  branch: string;
  projectId: string;
}

export interface GitHubClowderTreeIndex {
  commitSha: string;
  treeSha: string;
  branch: string;
  truncated: boolean;
  meta: GitHubRepoTreeEntry | null;
  members: GitHubRepoTreeEntry | null;
  keyWraps: Map<string, GitHubRepoTreeEntry>;
  items: Map<string, GitHubRepoTreeEntry>;
  tombstones: Map<string, GitHubRepoTreeEntry>;
}

export interface GitHubDecodedFile {
  path: string;
  sha: string;
  text: string;
  size: number;
}

export interface GitHubCommitSnapshotResult {
  sha: string;
  committedAt?: string;
  files: Array<{ path: string; sha: string; content: string }>;
}

// ---------------------------------------------------------------------------
// Client Error Class & Normalization
// ---------------------------------------------------------------------------

export type GitHubClientErrorCode =
  | GitHubRepoErrorCode
  | 'removed'
  | 'last_owner'
  | 'forbidden_role'
  | 'app_locked'
  | 'invite_wrong_user'
  | 'store_unreadable'
  | 'token_unreadable';

export class GitHubRepoClientError extends Error {
  readonly code: GitHubClientErrorCode;
  readonly reason: GitHubClientErrorCode;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly rateLimitResetAt?: number;

  constructor(
    code: GitHubClientErrorCode,
    message: string,
    opts?: { status?: number; retryAfterMs?: number; rateLimitResetAt?: number },
  ) {
    super(message);
    this.name = 'GitHubRepoClientError';
    this.code = code;
    this.reason = code;
    if (opts?.status !== undefined) this.status = opts.status;
    if (opts?.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts?.rateLimitResetAt !== undefined) this.rateLimitResetAt = opts.rateLimitResetAt;
  }
}

export function isGitHubRepoClientError(error: unknown): error is GitHubRepoClientError {
  return error instanceof GitHubRepoClientError
    || (Boolean(error) && typeof error === 'object' && (error as { name?: unknown }).name === 'GitHubRepoClientError');
}

const KNOWN_ERROR_CODES = new Set<string>([
  'bridge_unavailable',
  'not_authenticated',
  'auth_expired',
  'auth_pending',
  'auth_slow_down',
  'auth_denied',
  'auth_cancelled',
  'forbidden',
  'read_only_forbidden',
  'not_found',
  'conflict',
  'rate_limited',
  'network',
  'timeout',
  'bad_input',
  'bad_response',
  'repo_not_private',
  'repo_exists',
  'decrypt_failed',
  'invalid_invite',
  'project_key_rollback',
  'project_key_changed',
  'key_missing',
  'signature_invalid',
  'secure_storage_unavailable',
  'app_locked',
  'invite_wrong_user',
  'store_unreadable',
  'token_unreadable',
  'removed',
  'last_owner',
  'forbidden_role',
  'unknown',
]);

export function mapBridgeError(
  err: Partial<GitHubRepoBridgeError> | undefined,
  context?: { isWrite?: boolean },
): GitHubRepoClientError {
  const rawCode = typeof err?.code === 'string' ? err.code : '';
  const status = typeof err?.status === 'number' ? err.status : undefined;
  let code: GitHubClientErrorCode = 'unknown';

  if (KNOWN_ERROR_CODES.has(rawCode)) {
    if (rawCode === 'forbidden' && context?.isWrite) {
      code = 'read_only_forbidden';
    } else {
      code = rawCode as GitHubClientErrorCode;
    }
  } else if (status === 409) {
    code = 'conflict';
  } else if (status === 429) {
    code = 'rate_limited';
  } else if (status === 403) {
    code = context?.isWrite ? 'read_only_forbidden' : 'forbidden';
  } else if (status === 404) {
    code = 'not_found';
  } else if (status === 401) {
    code = 'auth_expired';
  }

  return new GitHubRepoClientError(
    code,
    err?.message || `GitHub repo error: ${rawCode || code}`,
    {
      status,
      retryAfterMs: typeof err?.retryAfter === 'number' ? err.retryAfter * 1000 : undefined,
      rateLimitResetAt: err?.rateLimitResetAt,
    },
  );
}

// ---------------------------------------------------------------------------
// UTF-8 <-> Base64 helpers (browser & Node safe)
// ---------------------------------------------------------------------------

export function base64ToUtf8(base64: string): string {
  const cleaned = base64.replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function decodeRepoFileText(content: string, encoding: 'utf8' | 'base64' = 'utf8'): string {
  return encoding === 'base64' ? base64ToUtf8(content) : content;
}

export function emptyClowderTreeIndex(
  commitSha = '',
  treeSha = '',
  branch: string = GITHUB_REPO_DEFAULT_BRANCH,
  truncated = false,
): GitHubClowderTreeIndex {
  return {
    commitSha,
    treeSha,
    branch,
    truncated,
    meta: null,
    members: null,
    keyWraps: new Map(),
    items: new Map(),
    tombstones: new Map(),
  };
}

// ---------------------------------------------------------------------------
// GitHubRepoAdapter
// ---------------------------------------------------------------------------

export class GitHubRepoAdapter {
  private readonly injectedBridge?: NetcattyGitHubRepoBridge;
  private readonly emptyRepos = new Set<string>();

  constructor(bridge?: NetcattyGitHubRepoBridge) {
    this.injectedBridge = bridge;
  }

  private repoBranchKey(owner: string, repo: string, branch?: string): string {
    return `${owner.toLowerCase()}/${repo.toLowerCase()}@${branch || GITHUB_REPO_DEFAULT_BRANCH}`;
  }

  private requireBridge(): NetcattyGitHubRepoBridge {
    const bridge = this.injectedBridge ?? netcattyBridge.get()?.githubRepo;
    if (!bridge) {
      throw new GitHubRepoClientError('bridge_unavailable', 'GitHub Repo IPC bridge is unavailable');
    }
    return bridge;
  }

  private unwrap<T extends object>(
    res: GitHubRepoResult<T> | undefined,
    context?: { isWrite?: boolean },
  ): T {
    if (!res) {
      throw new GitHubRepoClientError('bridge_unavailable', 'GitHub Repo IPC bridge returned no result');
    }
    if (res.ok === false) {
      throw mapBridgeError(res.error, context);
    }
    return res;
  }

  // ---- Device Flow OAuth ----

  async startDeviceAuth(options?: { clientId?: string; scope?: string }): Promise<GitHubRepoDeviceAuthStart> {
    const bridge = this.requireBridge();
    return this.unwrap(await bridge.startDeviceAuth(options));
  }

  async pollDeviceAuth(input: {
    deviceCode: string;
    pollId?: string;
    clientId?: string;
  }): Promise<GitHubRepoDeviceAuthPoll> {
    const bridge = this.requireBridge();
    return this.unwrap(await bridge.pollDeviceAuth(input));
  }

  async getAuthStatus(): Promise<GitHubRepoAuthStatus> {
    const bridge = this.requireBridge();
    return this.unwrap(await bridge.getAuthStatus());
  }

  async signOut(): Promise<boolean> {
    const bridge = this.requireBridge();
    const res = this.unwrap(await bridge.signOut());
    return res.signedOut;
  }

  // ---- Repo Management (Team & Personal) ----

  async createPrivateRepo(input: {
    name: string;
    description?: string;
    org?: string;
    autoInit?: boolean;
  }): Promise<GitHubRepoInfo> {
    const bridge = this.requireBridge();
    const res = this.unwrap(await bridge.createPrivateRepo(input), { isWrite: true });
    if (!res.repo.private) {
      throw new GitHubRepoClientError('repo_not_private', 'Refusing to sync to a non-private repository');
    }
    if (input.autoInit === false) {
      this.emptyRepos.add(this.repoBranchKey(res.repo.owner, res.repo.repo, res.repo.defaultBranch));
    }
    return res.repo;
  }

  async listRepos(input?: {
    affiliation?: 'owner' | 'collaborator' | 'organization_member' | 'all';
    onlyClowder?: boolean;
    page?: number;
    perPage?: number;
  }): Promise<{ repos: GitHubRepoInfo[]; hasMore?: boolean }> {
    const bridge = this.requireBridge();
    return this.unwrap(await bridge.listRepos(input));
  }

  async getRepoInfo(owner: string, repo: string): Promise<GitHubRepoInfo> {
    const bridge = this.requireBridge();
    const res = this.unwrap(await bridge.getRepoInfo({ owner, repo }));
    return res.repo;
  }

  async ensurePersonalRepo(input?: {
    repoName?: string;
    description?: string;
  }): Promise<{ repo: GitHubRepoInfo; created: boolean }> {
    const bridge = this.requireBridge();
    const res = this.unwrap(
      await bridge.ensurePersonalRepo({
        repoName: input?.repoName ?? GITHUB_REPO_PERSONAL_DEFAULT_NAME,
        description: input?.description ?? 'Clowder Personal Encrypted Vault (DO NOT EDIT MANUALLY)',
      }),
      { isWrite: true },
    );
    if (!res.repo.private) {
      throw new GitHubRepoClientError('repo_not_private', 'Personal vault repository must be private');
    }
    return res;
  }

  createTeamTarget(input: {
    owner: string;
    repo: string;
    projectId: string;
    branch?: string;
  }): GitHubRepoTarget {
    return {
      mode: 'team',
      owner: input.owner,
      repo: input.repo,
      branch: input.branch || GITHUB_REPO_DEFAULT_BRANCH,
      projectId: input.projectId,
    };
  }

  createPersonalTarget(
    owner: string,
    projectId: string = 'personal',
    repo: string = GITHUB_REPO_PERSONAL_DEFAULT_NAME,
    branch: string = GITHUB_REPO_DEFAULT_BRANCH,
  ): GitHubRepoTarget {
    return {
      mode: 'personal',
      owner,
      repo,
      branch: branch || GITHUB_REPO_DEFAULT_BRANCH,
      projectId,
    };
  }

  // ---- Tree & File CAS Ops ----

  async getClowderTree(target: GitHubRepoTarget): Promise<GitHubClowderTreeIndex> {
    const bridge = this.requireBridge();
    let tree: {
      commitSha: string;
      treeSha: string;
      branch: string;
      truncated: boolean;
      entries: GitHubRepoTreeEntry[];
    };
    const repoKey = this.repoBranchKey(target.owner, target.repo, target.branch);
    try {
      tree = this.unwrap(await bridge.getTree({
        owner: target.owner,
        repo: target.repo,
        branch: target.branch,
        recursive: true,
      }));
    } catch (error) {
      // Brand new / empty Git repositories return 404/409 until the first commit lands.
      if (
        isGitHubRepoClientError(error)
        && (error.code === 'not_found' || error.code === 'conflict' || error.status === 409)
        && error.message.toLowerCase().includes('empty')
      ) {
        this.emptyRepos.add(repoKey);
        return emptyClowderTreeIndex('', '', target.branch, false);
      }
      throw error;
    }

    if (!tree.commitSha) {
      this.emptyRepos.add(repoKey);
    } else {
      this.emptyRepos.delete(repoKey);
    }

    const index = emptyClowderTreeIndex(tree.commitSha, tree.treeSha, tree.branch || target.branch, Boolean(tree.truncated));
    for (const entry of tree.entries) {
      if (entry.type !== 'blob') continue;
      const parsed = parseGitHubRepoPath(entry.path);
      switch (parsed.kind) {
        case 'meta':
          index.meta = entry;
          break;
        case 'members':
          index.members = entry;
          break;
        case 'key_wrap':
          index.keyWraps.set(parsed.githubLogin, entry);
          break;
        case 'item':
          index.items.set(parsed.itemId, entry);
          break;
        case 'tombstone':
          index.tombstones.set(parsed.itemId, entry);
          break;
        default:
          break;
      }
    }
    return index;
  }

  async getFileText(target: GitHubRepoTarget, path: string, ref?: string): Promise<GitHubDecodedFile | null> {
    const bridge = this.requireBridge();
    try {
      const raw = await bridge.getFile({
        owner: target.owner,
        repo: target.repo,
        path,
        ...(ref ? { ref } : {}),
      });
      if (!raw) throw new GitHubRepoClientError('bridge_unavailable', 'GitHub Repo IPC bridge returned no result');
      if (raw.ok === false) throw mapBridgeError(raw.error);
      if (!raw.exists) return null;
      return {
        path: raw.path,
        sha: raw.sha,
        text: decodeRepoFileText(raw.content, raw.encoding),
        size: raw.size,
      };
    } catch (error) {
      if (isGitHubRepoClientError(error) && error.code === 'not_found') return null;
      throw error;
    }
  }

  async putFileText(
    target: GitHubRepoTarget,
    input: { path: string; text: string; message: string; sha?: string },
  ): Promise<{ path: string; sha: string; commitSha: string }> {
    const bridge = this.requireBridge();
    const repoKey = this.repoBranchKey(target.owner, target.repo, target.branch);
    const omitBranch = !input.sha && this.emptyRepos.has(repoKey);
    const buildPayload = (includeBranch: boolean) => ({
      owner: target.owner,
      repo: target.repo,
      path: input.path,
      content: input.text,
      encoding: 'utf8' as const,
      message: input.message,
      ...(includeBranch ? { branch: target.branch } : {}),
      ...(input.sha ? { sha: input.sha } : {}),
    });

    try {
      const result = this.unwrap(await bridge.putFile(buildPayload(!omitBranch)), { isWrite: true });
      this.emptyRepos.delete(repoKey);
      return result;
    } catch (error) {
      if (
        !input.sha
        && !omitBranch
        && isGitHubRepoClientError(error)
        && error.code === 'not_found'
        && /branch\b.*not found/i.test(error.message)
      ) {
        const retried = this.unwrap(await bridge.putFile(buildPayload(false)), { isWrite: true });
        this.emptyRepos.delete(repoKey);
        return retried;
      }
      throw error;
    }
  }

  async deleteFile(
    target: GitHubRepoTarget,
    input: { path: string; sha: string; message: string },
  ): Promise<{ path: string; commitSha: string }> {
    const bridge = this.requireBridge();
    return this.unwrap(
      await bridge.deleteFile({
        owner: target.owner,
        repo: target.repo,
        path: input.path,
        sha: input.sha,
        message: input.message,
        branch: target.branch,
      }),
      { isWrite: true },
    );
  }

  // ---- Encrypted Meta / Items / Tombstones ----

  async initProjectKey(input: {
    target: GitHubRepoTarget;
    githubLogin: string;
    displayName?: string;
  }): Promise<{
    keyVersion: number;
    keyPin: string;
    memberRecord?: GitHubRepoMemberRecord;
    keyWrap?: GitHubKeyWrapEnvelope;
  }> {
    const bridge = this.requireBridge();
    if (!bridge.initProjectKey) {
      return { keyVersion: 1, keyPin: '' };
    }
    const initPayload: Parameters<NonNullable<NetcattyGitHubRepoBridge['initProjectKey']>>[0] & { branch?: string } = {
      projectId: input.target.projectId,
      owner: input.target.owner,
      repo: input.target.repo,
      branch: input.target.branch,
      githubLogin: input.githubLogin,
      ...(input.displayName ? { displayName: input.displayName } : {}),
    };
    return this.unwrap(
      await bridge.initProjectKey(initPayload),
      { isWrite: true },
    );
  }

  async readMeta(
    target: GitHubRepoTarget,
    opts?: { ref?: string; verifyPin?: boolean },
  ): Promise<{ meta: MetaPayload; envelope: MetaEnvelope; sha: string; keyVersion: number } | null> {
    const file = await this.getFileText(target, GITHUB_REPO_META_PATH, opts?.ref);
    if (!file) return null;
    const envelope = this.parseJsonEnvelope<MetaEnvelope>(file.text, GITHUB_REPO_META_PATH);
    if (envelope.projectId !== target.projectId) {
      throw new GitHubRepoClientError(
        'project_key_changed',
        `Meta envelope projectId mismatch: expected ${target.projectId}, got ${envelope.projectId}`,
      );
    }

    // Pre-decrypt pin check: reject hard mismatches (rollback, repo_mismatch,
    // or same-version key tamper) immediately before decrypting, while letting a keyVersion
    // upgrade (`kv > pinnedKeyVersion`, awaiting owner-endorsed `.clowder/key_wraps/<login>.enc`
    // unwrap) proceed into `decryptMetaEnvelope()` which verifies the Ed25519 endorsement and
    // advances the local pin. Do NOT pass outer `envelope.updatedBy` as `signerLogin`:
    // editors can legitimately update `meta.enc` and owner trust is verified via endorsements.
    if (opts?.verifyPin !== false) {
      const preCheck = await this.verifyPin({
        projectId: target.projectId,
        owner: target.owner,
        repo: target.repo,
        keyVersion: envelope.keyVersion,
      });
      if (preCheck.status === 'project_key_rollback') {
        throw new GitHubRepoClientError(
          'project_key_rollback',
          preCheck.reason || `Key rollback rejected (got kv${envelope.keyVersion}, pinned kv${preCheck.pinnedKeyVersion ?? '?'})`,
        );
      }
      if (preCheck.status === 'repo_mismatch' || preCheck.status === 'unknown_owner') {
        throw new GitHubRepoClientError(
          'project_key_changed',
          preCheck.reason || `Project key pin verification failed (${preCheck.status})`,
        );
      }
      if (
        preCheck.status === 'project_key_changed'
        && typeof preCheck.pinnedKeyVersion === 'number'
        && envelope.keyVersion <= preCheck.pinnedKeyVersion
      ) {
        throw new GitHubRepoClientError(
          'project_key_changed',
          preCheck.reason || `Project key pin verification failed (${preCheck.status})`,
        );
      }
    }

    const decrypted = await this.decryptMetaEnvelope(target.projectId, envelope, target.branch);
    if (decrypted.meta.projectId !== target.projectId) {
      throw new GitHubRepoClientError(
        'project_key_changed',
        `Decrypted meta projectId mismatch: expected ${target.projectId}, got ${decrypted.meta.projectId}`,
      );
    }
    if (
      envelope.updatedBy
      && decrypted.meta.updatedBy
      && normalizeGitHubLogin(envelope.updatedBy) !== normalizeGitHubLogin(decrypted.meta.updatedBy)
    ) {
      throw new GitHubRepoClientError(
        'decrypt_failed',
        'Meta envelope updatedBy does not match decrypted payload updatedBy',
      );
    }

    // Post-decrypt pin check: by now `decryptMeta` has unwrapped any owner-endorsed
    // key rotation (vN -> vN+1) and committed the upgraded pin; any remaining mismatch
    // (including unendorsed key changes) fails closed.
    if (opts?.verifyPin !== false) {
      await this.assertPinValid({
        projectId: target.projectId,
        owner: target.owner,
        repo: target.repo,
        keyVersion: decrypted.keyVersion,
      });
    }
    return {
      meta: decrypted.meta,
      envelope,
      sha: file.sha,
      keyVersion: decrypted.keyVersion,
    };
  }

  async decryptMetaEnvelope(
    projectId: string,
    envelope: MetaEnvelope,
    branch?: string,
  ): Promise<{ meta: MetaPayload; keyVersion: number }> {
    const bridge = this.requireBridge();
    if (bridge.decryptMeta) {
      const payload: Parameters<NonNullable<NetcattyGitHubRepoBridge['decryptMeta']>>[0] & { branch?: string } = {
        projectId,
        envelope,
        ...(branch ? { branch } : {}),
      };
      return this.unwrap(await bridge.decryptMeta(payload));
    }
    // Fallback when a test/minimal bridge only exposes `decryptItem`
    const fallbackPayload: Parameters<NetcattyGitHubRepoBridge['decryptItem']>[0] & { branch?: string } = {
      projectId,
      envelope: {
        ...envelope,
        itemId: '__meta__',
        revision: envelope.revision ?? envelope.keyVersion,
      } as ItemEnvelope,
      isTombstone: false,
      ...(branch ? { branch } : {}),
    };
    const res = this.unwrap(await bridge.decryptItem(fallbackPayload));
    const plaintext = res.plaintext as ItemPlaintext<MetaPayload>;
    return {
      meta: plaintext.data,
      keyVersion: res.keyVersion,
    };
  }

  async writeMeta(
    target: GitHubRepoTarget,
    meta: MetaPayload,
    opts: { updatedBy: string; updatedAt?: number; revision?: number; sha?: string; message?: string },
  ): Promise<{ path: string; sha: string; commitSha: string; envelope: MetaEnvelope }> {
    const bridge = this.requireBridge();
    let envelope: MetaEnvelope;
    if (bridge.encryptMeta) {
      const enc = this.unwrap(
        await bridge.encryptMeta({
          projectId: target.projectId,
          revision: opts.revision,
          keyVersion: meta.keyVersion,
          meta,
          updatedBy: opts.updatedBy,
          updatedAt: opts.updatedAt ?? meta.updatedAt,
        }),
        { isWrite: true },
      );
      envelope = enc.envelope;
    } else {
      const enc = this.unwrap(
        await bridge.encryptItem({
          projectId: target.projectId,
          itemId: '__meta__',
          revision: opts.revision ?? meta.keyVersion,
          keyVersion: meta.keyVersion,
          plaintext: {
            v: GITHUB_CRYPTO_VERSION,
            kind: 'paths',
            entityId: '__meta__',
            category: 'hosts',
            data: meta,
            updatedBy: opts.updatedBy,
            updatedAt: opts.updatedAt ?? meta.updatedAt,
          },
          updatedBy: opts.updatedBy,
          updatedAt: opts.updatedAt ?? meta.updatedAt,
          isTombstone: false,
        }),
        { isWrite: true },
      );
      envelope = enc.envelope as unknown as MetaEnvelope;
    }

    const put = await this.putFileText(target, {
      path: GITHUB_REPO_META_PATH,
      text: JSON.stringify(envelope, null, 2),
      message: opts.message ?? `clowder: update project meta (kv${meta.keyVersion})`,
      ...(opts.sha ? { sha: opts.sha } : {}),
    });
    return { ...put, envelope };
  }

  async readEncryptedItem<TData = unknown>(
    target: GitHubRepoTarget,
    itemId: string,
    opts?: { ref?: string },
  ): Promise<{ plaintext: ItemPlaintext<TData>; envelope: ItemEnvelope; sha: string; keyVersion: number } | null> {
    const path = this.safeItemPath(itemId);
    const file = await this.getFileText(target, path, opts?.ref);
    if (!file) return null;
    const envelope = this.parseJsonEnvelope<ItemEnvelope>(file.text, path);
    if (envelope.projectId !== target.projectId || envelope.itemId !== itemId) {
      throw new GitHubRepoClientError(
        'decrypt_failed',
        `Envelope binding mismatch for ${itemId} (got project=${envelope.projectId}, item=${envelope.itemId})`,
      );
    }
    const decrypted = await this.decryptItemEnvelope<TData>(target.projectId, envelope, target.branch);
    return { ...decrypted, envelope, sha: file.sha };
  }

  async decryptItemEnvelope<TData = unknown>(
    projectId: string,
    envelope: ItemEnvelope,
    branch?: string,
  ): Promise<{ plaintext: ItemPlaintext<TData>; keyVersion: number }> {
    const bridge = this.requireBridge();
    const payload: Parameters<NetcattyGitHubRepoBridge['decryptItem']>[0] & { branch?: string } = {
      projectId,
      envelope,
      isTombstone: false,
      ...(branch ? { branch } : {}),
    };
    const res = this.unwrap(await bridge.decryptItem(payload));
    return {
      plaintext: res.plaintext as ItemPlaintext<TData>,
      keyVersion: res.keyVersion,
    };
  }

  async writeEncryptedItem<TData = unknown>(
    target: GitHubRepoTarget,
    input: {
      itemId: string;
      revision: number;
      keyVersion?: number;
      plaintext: ItemPlaintext<TData>;
      updatedBy: string;
      updatedAt?: number;
      sha?: string;
      message?: string;
    },
  ): Promise<{ path: string; sha: string; commitSha: string; envelope: ItemEnvelope; keyVersion: number }> {
    const path = this.safeItemPath(input.itemId);
    const bridge = this.requireBridge();
    const enc = this.unwrap(
      await bridge.encryptItem({
        projectId: target.projectId,
        itemId: input.itemId,
        revision: input.revision,
        ...(input.keyVersion !== undefined ? { keyVersion: input.keyVersion } : {}),
        plaintext: input.plaintext,
        updatedBy: input.updatedBy,
        updatedAt: input.updatedAt ?? input.plaintext.updatedAt,
        isTombstone: false,
      }),
      { isWrite: true },
    );
    const envelope = enc.envelope as ItemEnvelope;
    const put = await this.putFileText(target, {
      path,
      text: JSON.stringify(envelope),
      message: input.message ?? `clowder: sync ${input.itemId} r${input.revision}`,
      ...(input.sha ? { sha: input.sha } : {}),
    });
    return { ...put, envelope, keyVersion: enc.keyVersion };
  }

  async readEncryptedTombstone(
    target: GitHubRepoTarget,
    itemId: string,
    opts?: { ref?: string },
  ): Promise<{ plaintext: TombstonePlaintext; envelope: TombstoneEnvelope; sha: string; keyVersion: number } | null> {
    const path = this.safeTombstonePath(itemId);
    const file = await this.getFileText(target, path, opts?.ref);
    if (!file) return null;
    const envelope = this.parseJsonEnvelope<TombstoneEnvelope>(file.text, path);
    if (envelope.projectId !== target.projectId || envelope.itemId !== itemId) {
      throw new GitHubRepoClientError(
        'decrypt_failed',
        `Tombstone envelope binding mismatch for ${itemId}`,
      );
    }
    const bridge = this.requireBridge();
    const tombPayload: Parameters<NetcattyGitHubRepoBridge['decryptItem']>[0] & { branch?: string } = {
      projectId: target.projectId,
      envelope,
      isTombstone: true,
      ...(target.branch ? { branch: target.branch } : {}),
    };
    const res = this.unwrap(await bridge.decryptItem(tombPayload));
    return {
      plaintext: res.plaintext as TombstonePlaintext,
      envelope,
      sha: file.sha,
      keyVersion: res.keyVersion,
    };
  }

  async writeEncryptedTombstone(
    target: GitHubRepoTarget,
    input: {
      itemId: string;
      revision: number;
      keyVersion?: number;
      plaintext: TombstonePlaintext;
      deletedBy: string;
      deletedAt?: number;
      sha?: string;
      message?: string;
    },
  ): Promise<{ path: string; sha: string; commitSha: string; envelope: TombstoneEnvelope; keyVersion: number }> {
    const path = this.safeTombstonePath(input.itemId);
    const bridge = this.requireBridge();
    const enc = this.unwrap(
      await bridge.encryptItem({
        projectId: target.projectId,
        itemId: input.itemId,
        revision: input.revision,
        ...(input.keyVersion !== undefined ? { keyVersion: input.keyVersion } : {}),
        plaintext: input.plaintext,
        updatedBy: input.deletedBy,
        updatedAt: input.deletedAt ?? input.plaintext.deletedAt,
        isTombstone: true,
      }),
      { isWrite: true },
    );
    const envelope = enc.envelope as TombstoneEnvelope;
    const put = await this.putFileText(target, {
      path,
      text: JSON.stringify(envelope),
      message: input.message ?? `clowder: delete ${input.itemId} r${input.revision}`,
      ...(input.sha ? { sha: input.sha } : {}),
    });
    return { ...put, envelope, keyVersion: enc.keyVersion };
  }

  // ---- Members Manifest & Key Wraps ----

  async readMembersFile(target: GitHubRepoTarget, ref?: string): Promise<{ file: GitHubMembersFile; sha: string } | null> {
    const raw = await this.getFileText(target, GITHUB_REPO_MEMBERS_PATH, ref);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw.text) as GitHubMembersFile;
      return { file: parsed, sha: raw.sha };
    } catch {
      throw new GitHubRepoClientError('bad_response', 'Malformed .clowder/members.json');
    }
  }

  async writeMembersFile(
    target: GitHubRepoTarget,
    membersFile: GitHubMembersFile,
    opts?: { sha?: string; message?: string },
  ): Promise<{ path: string; sha: string; commitSha: string }> {
    return this.putFileText(target, {
      path: GITHUB_REPO_MEMBERS_PATH,
      text: JSON.stringify(membersFile, null, 2),
      message: opts?.message ?? 'clowder: update members directory',
      ...(opts?.sha ? { sha: opts.sha } : {}),
    });
  }

  async writeKeyWrap(
    target: GitHubRepoTarget,
    githubLogin: string,
    envelope: GitHubKeyWrapEnvelope,
    opts?: { sha?: string; message?: string },
  ): Promise<{ path: string; sha: string; commitSha: string }> {
    const path = this.safeKeyWrapPath(githubLogin);
    return this.putFileText(target, {
      path,
      text: JSON.stringify(envelope, null, 2),
      message: opts?.message ?? `clowder: update key wrap for ${normalizeGitHubLogin(githubLogin)}`,
      ...(opts?.sha ? { sha: opts.sha } : {}),
    });
  }

  async deleteKeyWrap(target: GitHubRepoTarget, githubLogin: string, sha: string): Promise<{ path: string; commitSha: string }> {
    return this.deleteFile(target, {
      path: this.safeKeyWrapPath(githubLogin),
      sha,
      message: `clowder: revoke key wrap for ${normalizeGitHubLogin(githubLogin)}`,
    });
  }

  // ---- Collaborators ----

  async listCollaborators(target: GitHubRepoTarget): Promise<{
    collaborators: GitHubRepoCollaborator[];
    pendingInvitations: GitHubRepoPendingInvitation[];
  }> {
    const bridge = this.requireBridge();
    const res = this.unwrap(await bridge.listCollaborators({ owner: target.owner, repo: target.repo }));
    return {
      collaborators: res.collaborators,
      pendingInvitations: res.pendingInvitations ?? [],
    };
  }

  async setCollaboratorRole(
    target: GitHubRepoTarget,
    username: string,
    role: GitHubRole,
  ): Promise<{ invited: boolean; role: GitHubRole; invitationId?: number }> {
    if (!isValidGitHubLogin(username)) {
      throw new GitHubRepoClientError('bad_input', `Invalid GitHub username: ${username}`);
    }
    const bridge = this.requireBridge();
    return this.unwrap(
      await bridge.setCollaboratorRole({
        owner: target.owner,
        repo: target.repo,
        username,
        role,
      }),
      { isWrite: true },
    );
  }

  async removeCollaborator(target: GitHubRepoTarget, username: string): Promise<boolean> {
    if (!isValidGitHubLogin(username)) {
      throw new GitHubRepoClientError('bad_input', `Invalid GitHub username: ${username}`);
    }
    const bridge = this.requireBridge();
    const res = this.unwrap(
      await bridge.removeCollaborator({
        owner: target.owner,
        repo: target.repo,
        username,
      }),
      { isWrite: true },
    );
    return res.removed;
  }

  // ---- History & Snapshots ----

  async listCommits(
    target: GitHubRepoTarget,
    opts?: { path?: string; limit?: number; page?: number; perPage?: number },
  ): Promise<{ commits: GitHubRepoCommitSummary[]; hasMore?: boolean }> {
    const bridge = this.requireBridge();
    return this.unwrap(await bridge.listCommits({
      owner: target.owner,
      repo: target.repo,
      branch: target.branch,
      ...(opts?.path ? { path: opts.path } : {}),
      ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts?.perPage !== undefined ? { perPage: opts.perPage } : {}),
      ...(opts?.page !== undefined ? { page: opts.page } : {}),
    }));
  }

  async getCommitSnapshot(
    target: GitHubRepoTarget,
    sha: string,
    pathPrefix: string = '.clowder/',
  ): Promise<GitHubCommitSnapshotResult> {
    const bridge = this.requireBridge();
    return this.unwrap(await bridge.getCommitSnapshot({
      owner: target.owner,
      repo: target.repo,
      sha,
      pathPrefix,
    }));
  }

  // ---- Invites, Key Rotation & Pins ----

  async createInvite(input: {
    target: GitHubRepoTarget;
    role: GitHubRole;
    invitedLogin?: string;
  }): Promise<{
    inviteCode: string;
    payload: GitHubInvitePayload;
    keyVersion: number;
    wrappedInviteKey?: string;
  }> {
    const bridge = this.requireBridge();
    const invitePayload: Parameters<NetcattyGitHubRepoBridge['createInvite']>[0] & { branch?: string } = {
      owner: input.target.owner,
      repo: input.target.repo,
      branch: input.target.branch,
      projectId: input.target.projectId,
      role: input.role,
      ...(input.invitedLogin ? { invitedLogin: input.invitedLogin } : {}),
    };
    return this.unwrap(
      await bridge.createInvite(invitePayload),
      { isWrite: true },
    );
  }

  async acceptInvite(input: {
    inviteCode: string;
    githubLogin?: string;
    expectedOwner?: string;
    expectedRepo?: string;
    branch?: string;
  }): Promise<{
    projectId: string;
    owner: string;
    repo: string;
    role: GitHubRole;
    keyVersion: number;
    keyPin: string;
    memberRecord: GitHubRepoMemberRecord;
  }> {
    const decoded = decodeGitHubInviteCode(input.inviteCode);
    if (decoded.ok === false) {
      throw new GitHubRepoClientError('invalid_invite', decoded.message);
    }
    const bridge = this.requireBridge();
    const acceptPayload: Parameters<NetcattyGitHubRepoBridge['acceptInvite']>[0] & { branch?: string } = {
      inviteCode: input.inviteCode,
      ...(input.githubLogin ? { githubLogin: input.githubLogin } : {}),
      ...(input.expectedOwner ? { expectedOwner: input.expectedOwner } : {}),
      ...(input.expectedRepo ? { expectedRepo: input.expectedRepo } : {}),
      ...(input.branch ? { branch: input.branch } : {}),
    };
    return this.unwrap(await bridge.acceptInvite(acceptPayload));
  }

  async rotateProjectKey(input: {
    target: GitHubRepoTarget;
    recipients: Array<{
      githubLogin: string;
      boxPub: string;
      signPub: string;
      role: GitHubRole;
    }>;
    removedLogin?: string;
  }): Promise<{
    keyVersion: number;
    previousKeyVersion: number;
    keyPin: string;
    keyWraps: Record<string, GitHubKeyWrapEnvelope>;
    owners: Array<{ githubLogin: string; signPub: string }>;
  }> {
    const bridge = this.requireBridge();
    const rotatePayload: Parameters<NetcattyGitHubRepoBridge['rotateProjectKey']>[0] & { branch?: string } = {
      projectId: input.target.projectId,
      owner: input.target.owner,
      repo: input.target.repo,
      branch: input.target.branch,
      recipients: input.recipients,
      ...(input.removedLogin ? { removedLogin: input.removedLogin } : {}),
    };
    return this.unwrap(
      await bridge.rotateProjectKey(rotatePayload),
      { isWrite: true },
    );
  }

  async getPin(projectId: string): Promise<GitHubRepoProjectPin | null> {
    const bridge = this.requireBridge();
    const res = this.unwrap(await bridge.getPins({ projectId }));
    return res.pin;
  }

  async verifyPin(input: {
    projectId: string;
    keyVersion: number;
    keyPin?: string;
    owner?: string;
    repo?: string;
    signerLogin?: string;
    signerSignPub?: string;
  }): Promise<GitHubRepoPinVerification> {
    const bridge = this.requireBridge();
    return this.unwrap(await bridge.verifyPin(input));
  }

  /**
   * Verify key pin and fail closed on any rollback, key mismatch, unknown owner,
   * or repo binding mismatch. Both `'verified'` and `'unpinned'` (first contact)
   * are permitted.
   */
  async assertPinValid(input: {
    projectId: string;
    keyVersion: number;
    keyPin?: string;
    owner?: string;
    repo?: string;
    signerLogin?: string;
    signerSignPub?: string;
  }): Promise<GitHubRepoPinVerification> {
    const verdict = await this.verifyPin(input);
    if (verdict.status === 'verified' || verdict.status === 'unpinned') {
      return verdict;
    }
    if (verdict.status === 'project_key_rollback') {
      throw new GitHubRepoClientError(
        'project_key_rollback',
        verdict.reason || `Key rollback rejected (got kv${input.keyVersion}, pinned kv${verdict.pinnedKeyVersion ?? '?'})`,
      );
    }
    throw new GitHubRepoClientError(
      'project_key_changed',
      verdict.reason || `Project key pin verification failed (${verdict.status})`,
    );
  }

  async getDevicePublicKeys(): Promise<{ boxPub: string; signPub: string; fingerprint: string } | null> {
    const bridge = this.requireBridge();
    if (!bridge.getDevicePublicKeys) return null;
    return this.unwrap(await bridge.getDevicePublicKeys());
  }

  // ---- Internal helpers ----

  private safeItemPath(itemId: string): string {
    try {
      return githubItemPath(itemId);
    } catch (error) {
      throw new GitHubRepoClientError('bad_input', error instanceof Error ? error.message : 'Invalid item id');
    }
  }

  private safeTombstonePath(itemId: string): string {
    try {
      return githubTombstonePath(itemId);
    } catch (error) {
      throw new GitHubRepoClientError('bad_input', error instanceof Error ? error.message : 'Invalid tombstone id');
    }
  }

  private safeKeyWrapPath(login: string): string {
    try {
      return githubKeyWrapPath(login);
    } catch (error) {
      throw new GitHubRepoClientError('bad_input', error instanceof Error ? error.message : 'Invalid GitHub login');
    }
  }

  private parseJsonEnvelope<T>(text: string, path: string): T {
    try {
      const parsed = JSON.parse(text) as T;
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Envelope is not an object');
      }
      return parsed;
    } catch {
      throw new GitHubRepoClientError('decrypt_failed', `Malformed encrypted envelope at ${path}`);
    }
  }
}

export default GitHubRepoAdapter;

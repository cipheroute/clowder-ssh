// Clowder Wave 0 contract: IPC bridge for GitHub Private Repo E2E sync
// (`window.netcatty.githubRepo`). Main process holds OAuth tokens (safeStorage),
// project keys, X25519/Ed25519 key pairs, and anti-rollback pins; renderer
// exchanges only public metadata, invite codes, and decrypted/encrypted items.

import type {
  ClowderRole,
  GitHubInvitePayload,
  GitHubKeyWrapEnvelope,
  GitHubRepoMemberRecord,
  GitHubRole,
  ItemEnvelope,
  ItemPlaintext,
  MetaEnvelope,
  MetaPayload,
  TombstoneEnvelope,
  TombstonePlaintext,
} from "../../domain/githubRepoContract";

export type GitHubRepoErrorCode =
  | "bridge_unavailable"
  | "not_authenticated"
  | "auth_expired"
  | "auth_pending"
  | "auth_slow_down"
  | "auth_denied"
  | "auth_cancelled"
  | "forbidden"
  | "read_only_forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "network"
  | "timeout"
  | "bad_input"
  | "bad_response"
  | "repo_not_private"
  | "repo_exists"
  | "decrypt_failed"
  | "invalid_invite"
  | "project_key_rollback"
  | "project_key_changed"
  | "key_missing"
  | "signature_invalid"
  | "secure_storage_unavailable"
  | "unknown";

export interface GitHubRepoError {
  code: GitHubRepoErrorCode | string;
  message?: string;
  status?: number;
  retryAfter?: number;
  rateLimitResetAt?: number;
}

export type GitHubRepoResult<T extends object = Record<never, never>> =
  | ({ ok: true } & T)
  | { ok: false; error: GitHubRepoError };

export interface GitHubRepoAccount {
  id: number;
  login: string;
  name?: string;
  avatarUrl?: string;
  email?: string;
}

export interface GitHubRepoDeviceAuthStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresAt: number;
  interval: number;
  pollId: string;
}

export interface GitHubRepoDeviceAuthPoll {
  status: "pending" | "slow_down" | "authorized" | "expired" | "denied" | "cancelled";
  interval?: number;
  account?: GitHubRepoAccount;
}

export interface GitHubRepoAuthStatus {
  authenticated: boolean;
  account: GitHubRepoAccount | null;
  scopes?: string[];
  authMethod?: "oauth" | "pat";
  storageBackend?: string;
}

export interface GitHubRepoInfo {
  id: number;
  owner: string;
  repo: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string;
  description?: string | null;
  role: GitHubRole;
  clowderRole?: ClowderRole;
  permissions?: {
    admin: boolean;
    maintain?: boolean;
    push: boolean;
    triage?: boolean;
    pull: boolean;
  };
  updatedAt?: string;
  hasClowderMeta?: boolean;
}

export interface GitHubRepoTreeEntry {
  path: string;
  sha: string;
  size?: number;
  type: "blob" | "tree";
  mode: string;
}

export type GitHubRepoGetFileResult =
  | {
      exists: true;
      path: string;
      sha: string;
      content: string;
      encoding: "utf8" | "base64";
      size: number;
    }
  | {
      exists: false;
      path: string;
    };

export interface GitHubRepoCommitSummary {
  sha: string;
  message: string;
  authorLogin?: string;
  authorName: string;
  committedAt: string;
  parents: string[];
}

export interface GitHubRepoCollaborator {
  id: number;
  login: string;
  avatarUrl?: string;
  role: GitHubRole;
  clowderRole: ClowderRole;
  siteAdmin?: boolean;
}

export interface GitHubRepoPendingInvitation {
  id: number;
  inviteeLogin: string;
  inviteeAvatarUrl?: string;
  role: GitHubRole;
  clowderRole: ClowderRole;
  createdAt: string;
  expired?: boolean;
}

export interface GitHubRepoProjectPin {
  projectId: string;
  owner: string;
  repo: string;
  keyVersion: number;
  keyPin: string;
  owners: Array<{ githubLogin: string; signPub: string }>;
  memberFingerprints: Record<string, string>;
  updatedAt: number;
}

export interface GitHubRepoPinVerification {
  status:
    | "verified"
    | "unpinned"
    | "project_key_rollback"
    | "project_key_changed"
    | "unknown_owner"
    | "repo_mismatch";
  pinnedKeyVersion?: number;
  pinnedKeyPin?: string;
  reason?: string;
}

export interface NetcattyGitHubRepoBridge {
  // --- Device Flow OAuth ---
  startDeviceAuth(options?: {
    clientId?: string;
    scope?: string;
  }): Promise<GitHubRepoResult<GitHubRepoDeviceAuthStart>>;

  pollDeviceAuth(input: {
    deviceCode: string;
    pollId?: string;
    clientId?: string;
  }): Promise<GitHubRepoResult<GitHubRepoDeviceAuthPoll>>;

  cancelDeviceAuth(input?: {
    pollId?: string;
    deviceCode?: string;
  }): Promise<GitHubRepoResult<{ cancelled: boolean }>>;

  signInWithToken?(input: {
    token: string;
  }): Promise<GitHubRepoResult<{ account: GitHubRepoAccount; authMethod?: "oauth" | "pat" }>>;

  getAuthStatus(): Promise<GitHubRepoResult<GitHubRepoAuthStatus>>;

  signOut(): Promise<GitHubRepoResult<{ signedOut: boolean }>>;

  // --- Repo management ---
  createPrivateRepo(input: {
    name: string;
    description?: string;
    org?: string;
    autoInit?: boolean;
  }): Promise<GitHubRepoResult<{ repo: GitHubRepoInfo }>>;

  listRepos(input?: {
    affiliation?: "owner" | "collaborator" | "organization_member" | "all";
    onlyClowder?: boolean;
    page?: number;
    perPage?: number;
  }): Promise<GitHubRepoResult<{ repos: GitHubRepoInfo[]; hasMore?: boolean }>>;

  getRepoInfo(input: {
    owner: string;
    repo: string;
  }): Promise<GitHubRepoResult<{ repo: GitHubRepoInfo }>>;

  ensurePersonalRepo(input?: {
    repoName?: string;
    description?: string;
  }): Promise<GitHubRepoResult<{ repo: GitHubRepoInfo; created: boolean }>>;

  // --- Tree / File CAS ops ---
  getTree(input: {
    owner: string;
    repo: string;
    branch?: string;
    recursive?: boolean;
  }): Promise<
    GitHubRepoResult<{
      commitSha: string;
      treeSha: string;
      branch: string;
      truncated: boolean;
      entries: GitHubRepoTreeEntry[];
    }>
  >;

  getFile(input: {
    owner: string;
    repo: string;
    path: string;
    ref?: string;
  }): Promise<GitHubRepoResult<GitHubRepoGetFileResult>>;

  putFile(input: {
    owner: string;
    repo: string;
    path: string;
    content: string;
    message: string;
    branch?: string;
    /** Expected blob SHA for CAS update; omit only when creating a new file. */
    sha?: string;
    encoding?: "utf8" | "base64";
  }): Promise<GitHubRepoResult<{ path: string; sha: string; commitSha: string }>>;

  deleteFile(input: {
    owner: string;
    repo: string;
    path: string;
    sha: string;
    message: string;
    branch?: string;
  }): Promise<GitHubRepoResult<{ path: string; commitSha: string }>>;

  listCommits(input: {
    owner: string;
    repo: string;
    branch?: string;
    path?: string;
    limit?: number;
    perPage?: number;
    page?: number;
  }): Promise<GitHubRepoResult<{ commits: GitHubRepoCommitSummary[]; hasMore?: boolean }>>;

  getCommitSnapshot(input: {
    owner: string;
    repo: string;
    sha: string;
    pathPrefix?: string;
  }): Promise<
    GitHubRepoResult<{
      sha: string;
      committedAt?: string;
      files: Array<{ path: string; sha: string; content: string }>;
    }>
  >;

  // --- Collaborators ---
  listCollaborators(input: {
    owner: string;
    repo: string;
  }): Promise<
    GitHubRepoResult<{
      collaborators: GitHubRepoCollaborator[];
      pendingInvitations?: GitHubRepoPendingInvitation[];
    }>
  >;

  setCollaboratorRole(input: {
    owner: string;
    repo: string;
    username: string;
    role: GitHubRole;
  }): Promise<GitHubRepoResult<{ invited: boolean; role: GitHubRole; invitationId?: number }>>;

  removeCollaborator(input: {
    owner: string;
    repo: string;
    username: string;
  }): Promise<GitHubRepoResult<{ removed: boolean }>>;

  // --- Crypto / Pins (keys never leave main process) ---
  encryptItem(input: {
    projectId: string;
    itemId: string;
    revision: number;
    keyVersion?: number;
    plaintext: ItemPlaintext | TombstonePlaintext;
    updatedBy: string;
    updatedAt?: number;
    isTombstone?: boolean;
  }): Promise<GitHubRepoResult<{ envelope: ItemEnvelope | TombstoneEnvelope; keyVersion: number }>>;

  decryptItem(input: {
    projectId: string;
    envelope: ItemEnvelope | TombstoneEnvelope;
    isTombstone?: boolean;
  }): Promise<GitHubRepoResult<{ plaintext: ItemPlaintext | TombstonePlaintext; keyVersion: number }>>;

  createInvite(input: {
    owner: string;
    repo: string;
    projectId: string;
    role: GitHubRole;
    invitedLogin?: string;
  }): Promise<
    GitHubRepoResult<{
      inviteCode: string;
      payload: GitHubInvitePayload;
      keyVersion: number;
      wrappedInviteKey?: string;
    }>
  >;

  acceptInvite(input: {
    inviteCode: string;
    githubLogin?: string;
    expectedOwner?: string;
    expectedRepo?: string;
  }): Promise<
    GitHubRepoResult<{
      projectId: string;
      owner: string;
      repo: string;
      role: GitHubRole;
      keyVersion: number;
      keyPin: string;
      memberRecord: GitHubRepoMemberRecord;
    }>
  >;

  rotateProjectKey(input: {
    projectId: string;
    owner: string;
    repo: string;
    recipients: Array<{
      githubLogin: string;
      boxPub: string;
      signPub: string;
      role: GitHubRole;
    }>;
    removedLogin?: string;
  }): Promise<
    GitHubRepoResult<{
      keyVersion: number;
      previousKeyVersion: number;
      keyPin: string;
      keyWraps: Record<string, GitHubKeyWrapEnvelope>;
      owners: Array<{ githubLogin: string; signPub: string }>;
    }>
  >;

  getPins(input: {
    projectId: string;
  }): Promise<GitHubRepoResult<{ pin: GitHubRepoProjectPin | null }>>;

  verifyPin(input: {
    projectId: string;
    keyVersion: number;
    keyPin?: string;
    owner?: string;
    repo?: string;
    signerLogin?: string;
    signerSignPub?: string;
  }): Promise<GitHubRepoResult<GitHubRepoPinVerification>>;

  // --- Optional main-process helpers for project init & meta encryption ---
  initProjectKey?(input: {
    projectId: string;
    owner: string;
    repo: string;
    githubLogin: string;
    displayName?: string;
  }): Promise<
    GitHubRepoResult<{
      keyVersion: number;
      keyPin: string;
      memberRecord: GitHubRepoMemberRecord;
      keyWrap: GitHubKeyWrapEnvelope;
    }>
  >;

  encryptMeta?(input: {
    projectId: string;
    revision?: number;
    keyVersion?: number;
    meta: MetaPayload;
    updatedBy: string;
    updatedAt?: number;
  }): Promise<GitHubRepoResult<{ envelope: MetaEnvelope; keyVersion: number }>>;

  decryptMeta?(input: {
    projectId: string;
    envelope: MetaEnvelope;
  }): Promise<GitHubRepoResult<{ meta: MetaPayload; keyVersion: number }>>;

  getDevicePublicKeys?(): Promise<
    GitHubRepoResult<{ boxPub: string; signPub: string; fingerprint: string }>
  >;
}

declare global {
  interface NetcattyBridge {
    githubRepo?: NetcattyGitHubRepoBridge;
  }
}

export {};

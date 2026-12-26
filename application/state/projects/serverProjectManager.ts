/**
 * Fork (clowder server, B4): the round manager of a server project
 * (docs/clowder/projects-design.md 5.4; server-design.md 6.1–6.3, 11).
 *
 * A server project runs the same round as a bucket project
 * (`runTeamSyncRound`) through this implementation of
 * `TeamSyncRoundManager`; it never goes through `CloudSyncManager`.
 *
 * - The mirror (`clowder_project_v1:<id>::server_mirror_v1`, encrypted at
 *   rest like the vault's secret fields) is what this device agreed with
 *   the server: every item at its revision, the cursor, the instance id.
 *   The round's stored base is the project file built from it.
 * - inspect: the changes after the cursor (`/changes`), checked by С1 (the
 *   server forgot the project: another instance id, a sequence below the
 *   cursor, the project gone — a question, nothing removed) and С2 (an
 *   older revision than this device has — an alarm, nothing applied). The
 *   mirror after them waits in memory until the round committed its apply.
 * - upload: the round's slice through the same last line as a bucket
 *   upload (only the project's own items leave, С3), turned into put /
 *   delete operations against the mirror, each with its base revision;
 *   more than 10 removals or more than half of the project (at least 3)
 *   wait for «Всё равно отправить» (С5). A 409 takes the server's newer
 *   changes, merges by rule K (pushMerge.ts) and tries once more; the merge
 *   is handed back to the round to apply, and a field changed on both sides
 *   is kept for the person's answer (С4).
 * - A viewer's round never writes (B4: the round stops with a reason).
 *
 * B4 review: a pull's numbers are whole (CRY-3) and only a whole pull counts
 * as a sync (CRY-4); after a 409 the mirror of the retry is written only by
 * `commitRemoteInspection`, once the round applied the merge (DL-1), and the
 * kept versions are stored before the retry goes (DL-5); the project's group
 * goes in the first batch (DL-6); «Оставить мою» passes the round's checks
 * (LEAK-2, DL-4); a project key this device cannot trust stops the project
 * (CRY-1).
 */

import {
  findClowderProjectEntry,
  withClowderServerProjectRole,
  writeClowderProjectsRegistry,
  isClowderServerProjectRole,
  type ClowderServerProjectRole,
} from '../../../domain/clowderProjects';
import {
  applyServerPull,
  applyServerPushResults,
  emptyServerMirror,
  normalizeServerMirror,
  planServerPush,
  sameServerItemData,
  serverItemCategory,
  serverItemSlot,
  serverItemsOfPayload,
  serverProjectFile,
  type ServerItemKind,
  PATHS_ITEM_KEY,
  type ServerMirror,
  type ServerPathsData,
  type ServerPulledItem,
  type ServerPushOp,
  type ServerPushPlan,
} from '../../../domain/clowderServer/projectItems';
import { mergeServerUpload } from '../../../domain/clowderServer/pushMerge';
import type { ItemFieldConflict } from '../../../domain/clowderServer/ruleK';
import type { ProjectCategoryPayload, ProjectCategoryScope } from '../../../domain/projectCategories';
import {
  isSyncCategoryEnabled,
  normalizeProjectSyncCategories,
  usesLegacyBucketPayloadFormat,
  type ProjectSyncCategories,
  type ProjectSyncCategoriesInput,
} from '../../../domain/projectSyncScope';
import {
  credentialIdsOf,
  isProjectForeignItemError,
  minusCredentialIds,
  otherProjectsMembers,
  projectOutgoingPayload,
  unionCredentialIds,
  withoutRemovedItems,
  type CredentialIdLists,
} from '../../../domain/projectSpaces';
import type { CloudProvider, SyncedFile, SyncPayload, SyncResult } from '../../../domain/sync';
import type { ShrinkFinding } from '../../../domain/syncGuards';
import type { SyncVaultChannel } from '../../../domain/syncVault';
import {
  normalizeTeamGroupPath,
  readTeamGroupPathFromPayload,
  TeamSyncGroupChangedError,
  type TeamSyncPayload,
} from '../../../domain/teamSync';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';
import { netcattyBridge } from '../../../infrastructure/services/netcattyBridge';
import {
  TeamSyncSkippedError,
  type TeamSyncRoundManager,
  type TeamUploadRemovals,
} from '../teamSyncRound';
import { localClowderProjectsStorage } from './clowderProjectsStartup';
import { noteInspectedProjectFile } from './projectMeta';
import { mergeProjectCategoryPayloads } from './projectCategoryApply';
import { attachProjectCategoriesToTeamPayload, type ProjectCategoryLocalVault } from './projectCategorySlice';
import { projectScopeFor, readProjectSpaceSnapshot, readProjectSyncCategories, type ProjectSpaceSnapshot } from './projectSpaceState';
import { readLocalClowderProjectsRegistry, readProjectTeamSyncConfig } from './projectSyncChannels';
import { addServerProjectConflicts, noteServerProjectProblem } from './serverProjectConflicts';
import { ProjectStateWriteError } from './teamSliceRules';

/** The provider id a server project's round goes by (never a cloud). */
export const SERVER_ROUND_PROVIDER = 'clowder-server' as CloudProvider;

/** Rule С5: more removals than this need «Всё равно отправить». */
export const SERVER_SHRINK_LIMIT = 10;
/** Rule С5: removing more than half of the project — from this many items on — too. */
export const SERVER_SHRINK_RATIO_FLOOR = 3;

/** The main process takes at most this many operations in one batch. */
const SERVER_BATCH_LIMIT = 500;

/** The mirror's name under the channel's manager prefix. */
export const SERVER_MIRROR_STORAGE_NAME = 'server_mirror_v1';
/** When this device last went through a pull (and its upload) with the server, under the same prefix. */
export const SERVER_LAST_SYNC_STORAGE_NAME = 'server_last_sync_v1';

// ---------------------------------------------------------------------------
// The transport (IPC clowder:server:projectPull / projectPush)
// ---------------------------------------------------------------------------

export interface ServerFailure {
  ok: false;
  error: { code: string; status?: number };
  conflicts?: Array<{ kind: string; key: string; revision: number }>;
}

const failed = (res: { ok: boolean }): res is ServerFailure => res.ok !== true;

export interface ServerProjectPullOk {
  ok: true;
  instanceId: string;
  role: string;
  keyVersion: number;
  items: ServerPulledItem[];
  next: number;
  projectSeq: number;
  complete: boolean;
  problem?: { itemId: string; revision: number; seq: number; reason: string };
}

export interface ServerProjectPushOk {
  ok: true;
  seq: number;
  results: Array<{ kind: ServerItemKind; key: string; revision: number; seq?: number }>;
}

export interface ServerProjectTransport {
  pull(input: { serverId: string; projectId: string; since: number }): Promise<ServerProjectPullOk | ServerFailure>;
  push(input: { serverId: string; projectId: string; ops: ServerPushOp[] }): Promise<ServerProjectPushOk | ServerFailure>;
}

/** The mirror as stored on this device. */
export interface ServerMirrorStore {
  read(): Promise<ServerMirror | null>;
  /** Throws when it could not be stored. */
  write(mirror: ServerMirror): Promise<void>;
}

export interface ServerProjectManagerDependencies {
  channel: SyncVaultChannel;
  transport: ServerProjectTransport;
  store: ServerMirrorStore;
  /** The role the registry has for this project (null: unknown). */
  readRole(): ClowderServerProjectRole | null;
  /** The server named this role in a pull. */
  noteRole(role: ClowderServerProjectRole): void;
  /** This project's group here (its config). */
  readGroupPath(): string | null;
  /** The project's space (its list) while in force. */
  readSpace(): ProjectSpaceSnapshot | null;
  /** Fork (clowder v2): user-selectable sync categories from `clowder_projects_v1`. */
  readSyncCategories?(): ProjectSyncCategories | ProjectSyncCategoriesInput | null;
  /** Rule K left these items at the server's version: keep this device's for the answer (rejects when not stored). */
  keepConflicts(conflicts: ItemFieldConflict[]): Promise<void>;
  /** A change after the cursor did not open (or null: the last pull was whole). */
  noteProblem(problem: ServerProjectPullOk['problem'] | null): void;
  /** The inspected project file (its `removed` records go into the device cache). */
  noteInspected?(file: TeamSyncPayload): void;
  /** A pull, or an upload, went through. */
  noteSynced?(at: number): void;
  now?(): number;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const hasContent = (mirror: ServerMirror): boolean => mirror.cursor > 0 || Object.keys(mirror.items).length > 0;

const liveData = (mirror: ServerMirror, kind: ServerItemKind, key: string): unknown => {
  const item = mirror.items[serverItemSlot(kind, key)];
  return item && !item.deleted ? item.data : undefined;
};

/** The stand-in for a remote file: the round only needs one to exist (and hands it back on commit). */
function syncedFileOf(mirror: ServerMirror, at: number): SyncedFile {
  return {
    meta: {
      version: mirror.cursor,
      updatedAt: at,
      deviceId: 'clowder-server',
      appVersion: '',
      iv: '',
      salt: '',
      algorithm: 'AES-256-GCM',
      kdf: 'Argon2id',
    },
    payload: '',
  };
}

/** Rule С5 for a plan; null when it may go without asking. */
export function serverShrinkFinding(plan: ServerPushPlan): Extract<ShrinkFinding, { suspicious: true }> | null {
  const { removes, live } = plan;
  if (removes <= SERVER_SHRINK_LIMIT && !(removes >= SERVER_SHRINK_RATIO_FLOOR && removes * 2 > live)) return null;
  const byKind = new Map<string, number>();
  for (const op of plan.ops) if (op.op === 'delete') byKind.set(op.kind, (byKind.get(op.kind) ?? 0) + 1);
  const [entityType] = [...byKind].sort((a, b) => b[1] - a[1])[0] ?? ['hosts'];
  return {
    suspicious: true,
    reason: removes > SERVER_SHRINK_LIMIT ? 'large-shrink' : 'bulk-shrink',
    entityType: entityType as Extract<ShrinkFinding, { suspicious: true }>['entityType'],
    baseCount: live,
    outgoingCount: Math.max(0, live - removes),
    lost: removes,
  };
}

/** A project key this device cannot trust (the main process, CRY-1): the project stops, its problem says why. */
const KEY_PROBLEMS = new Set(['project_key_changed', 'project_key_unverified', 'project_key_owner_unknown']);

/** Why a pull or push failed, for the round: a question where the person acts, else a plain error (nothing removed). */
function serverError(error: { code: string; status?: number }): Error {
  if (error.code === 'project_key_unverified') return new TeamSyncSkippedError('serverProjectKeyUnverified'); // fix F3
  if (error.code === 'project_key_owner_unknown') return new TeamSyncSkippedError('serverProjectKeyOwnerUnknown'); // B5 recheck 3
  if (KEY_PROBLEMS.has(error.code)) return new TeamSyncSkippedError('serverProjectKeyChanged');
  switch (error.code) {
    case 'not_found':
      return new TeamSyncSkippedError('serverProjectGone');
    case 'removed':
      return new TeamSyncSkippedError('serverProjectRemoved');
    case 'needs_login':
    case 'session_ended':
    case 'unauthorized':
      return new TeamSyncSkippedError('serverNeedsLogin');
    case 'app_locked':
      return new TeamSyncSkippedError('locked');
    case 'forbidden_role':
      return new TeamSyncSkippedError('serverReadOnly');
    case 'rotation_needed':
      return new TeamSyncSkippedError('serverRotationNeeded');
    default:
      return new Error(`Clowder server: ${error.code}`);
  }
}

const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * B4 review (CRY-3): the numbers the mirror keeps are whole — a key version
 * of 1.5 would leave a mirror that never reads back (and reads as «not
 * synced yet»). The main process checks the same; this side does not rely
 * on it.
 */
function checkPull(res: ServerProjectPullOk): void {
  const whole = Number.isSafeInteger(res.keyVersion) && res.keyVersion >= 1 && isCount(res.projectSeq) && isCount(res.next)
    && Array.isArray(res.items) && res.items.every((item) => isCount(item?.revision) && isCount(item?.seq));
  if (!whole) throw new Error('Clowder server: bad_response');
}

/** The operations in the order they go (B4 review DL-6): the project's group first, so no batch moves hosts out of it. */
const inSendingOrder = (ops: readonly ServerPushOp[]): ServerPushOp[] =>
  [...ops.filter((op) => op.kind === 'paths'), ...ops.filter((op) => op.kind !== 'paths')];

/** What «Оставить мою» did (see `sendKeptFields`). */
export type KeptFieldsOutcome = 'sent' | 'dropped' | 'changed' | 'refused';

/** The item as this device's project slice holds it now, and the round's check of its references (3.6 п. 6). */
export interface KeptFieldsContext {
  /** null: gone from the project here. */
  current: unknown;
  /** True when this version would carry a reference outside the project (`foreignCredentials`). */
  foreign?(item: unknown): boolean;
}

const fieldOf = (item: unknown, field: string): unknown =>
  (item && typeof item === 'object' ? (item as Record<string, unknown>)[field] : undefined);

// ---------------------------------------------------------------------------
// The manager
// ---------------------------------------------------------------------------

export class ServerProjectManager implements TeamSyncRoundManager {
  readonly channel: SyncVaultChannel;
  private readonly deps: ServerProjectManagerDependencies;
  private readonly serverId: string;
  private readonly projectId: string;
  private syncing = false;
  /** The mirror the round started from (read again by every round). */
  private committed: ServerMirror = emptyServerMirror();
  /** The mirror after this round's pull (or its merged upload), until committed. */
  private pending: ServerMirror | null = null;
  /** The last pull of this round took every change (CRY-4: only then is it a sync). */
  private pulledWhole = false;
  private readonly listeners = new Set<() => void>();

  constructor(deps: ServerProjectManagerDependencies) {
    if (!deps.channel.server || !deps.channel.uid) throw new Error('Not a server project');
    this.deps = deps;
    this.channel = deps.channel;
    this.serverId = deps.channel.server.serverId;
    this.projectId = deps.channel.server.projectId;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private readCategories(): ProjectSyncCategories | undefined {
    if (!this.deps.readSyncCategories) return undefined;
    return normalizeProjectSyncCategories(this.deps.readSyncCategories(), 'legacy');
  }

  private fileOf(mirror: ServerMirror, base?: ServerMirror): TeamSyncPayload | null {
    const categories = this.readCategories();
    return serverProjectFile(mirror, {
      uid: this.channel.uid as string,
      ...(base && hasContent(base) ? { baseSyncedAt: Math.max(1, base.cursor) } : {}),
      ...(categories ? { syncCategories: categories } : {}),
    });
  }

  getState(): { providers: Record<string, unknown>; syncState: string; securityState: string } {
    return { providers: {}, syncState: this.syncing ? 'SYNCING' : 'IDLE', securityState: 'UNLOCKED' };
  }

  roundProvider(): CloudProvider {
    return SERVER_ROUND_PROVIDER;
  }

  /** MB-6: true when this account only reads the project (viewer). */
  isReadOnly(): boolean {
    return this.deps.readRole() === 'viewer';
  }

  subscribeToStateChanges(callback: () => void): () => void {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  private setSyncing(value: boolean): void {
    if (this.syncing === value) return;
    this.syncing = value;
    for (const listener of [...this.listeners]) listener();
  }

  async loadSyncBase(): Promise<SyncPayload | null> {
    this.committed = (await this.deps.store.read()) ?? emptyServerMirror();
    this.pending = null;
    this.pulledWhole = false;
    return this.fileOf(this.committed);
  }

  /** A failed call as the round sees it; a project key this device cannot trust is the project's problem too (CRY-1). */
  private failure(error: ServerFailure['error']): Error {
    if (KEY_PROBLEMS.has(error.code)) this.deps.noteProblem({ itemId: '', revision: 0, seq: 0, reason: error.code });
    return serverError(error);
  }

  /** The changes after `from`'s cursor, checked by С1 and С2. */
  private async pullAfter(from: ServerMirror): Promise<{ mirror: ServerMirror; changed: boolean; complete: boolean }> {
    const res = await this.deps.transport.pull({ serverId: this.serverId, projectId: this.projectId, since: from.cursor });
    if (failed(res)) throw this.failure(res.error);
    checkPull(res);
    // С1: the server forgot the project (restored or replaced): ask, remove nothing. The
    // instance id is known after the first pull (a first upload into an empty project comes before it).
    if ((from.instanceId && res.instanceId !== from.instanceId) || res.projectSeq < from.cursor) {
      throw new TeamSyncSkippedError('serverForgotProject');
    }
    this.deps.noteProblem(res.complete ? null : res.problem ?? null);
    const applied = applyServerPull(from, { items: res.items, next: res.next, instanceId: res.instanceId, keyVersion: res.keyVersion });
    // С2: never back: an older revision than this device has is not applied.
    if (applied.wentBack.length > 0) throw new TeamSyncSkippedError('serverWentBack');
    if (isClowderServerProjectRole(res.role)) this.deps.noteRole(res.role);
    const changed = res.items.some((item) => {
      const had = from.items[serverItemSlot(item.kind, item.key)];
      return !had || had.revision !== item.revision || had.deleted !== item.deleted;
    });
    return { mirror: applied.mirror, changed, complete: res.complete };
  }

  async inspectProviderRemote(): Promise<{ remoteChanged: boolean; remoteFile: SyncedFile | null; payload: SyncPayload | null }> {
    const { mirror, changed, complete } = await this.pullAfter(this.committed);
    this.pulledWhole = complete;
    if (!changed && mirror.cursor !== this.committed.cursor) {
      // Only this device's own changes came back: the same content, a later cursor.
      await this.deps.store.write(mirror);
      this.committed = mirror;
    }
    this.pending = mirror;
    const file = this.fileOf(mirror, this.committed);
    if (file) this.deps.noteInspected?.(file);
    // CRY-4: a pull that stopped before a change that did not open is no sync.
    if (complete) this.deps.noteSynced?.(this.now());
    return { remoteChanged: changed, remoteFile: file ? syncedFileOf(mirror, this.now()) : null, payload: file };
  }

  async commitRemoteInspection(): Promise<void> {
    if (!this.pending) return;
    await this.deps.store.write(this.pending);
    this.committed = this.pending;
  }

  /** The same last line as a bucket upload (CloudSyncManager.decorateOutgoingPayload): only the project's own items. */
  private lastLine(
    payload: SyncPayload,
    groupPath: string,
    opts: { refuseMergedIds?: CredentialIdLists; removals?: TeamUploadRemovals } | undefined,
    file: TeamSyncPayload | null,
    categories?: ProjectSyncCategories,
  ): TeamSyncPayload {
    const space = this.deps.readSpace();
    if (!space) throw new Error('The project list is not in force');
    const scope = projectScopeFor(space, groupPath);
    const otherListed = otherProjectsMembers(space.project.id, space.projects);
    const refuse = unionCredentialIds(opts?.refuseMergedIds, otherListed);
    const base = this.fileOf(this.committed);
    const view = projectOutgoingPayload(payload, scope, [
      minusCredentialIds(space.project.members, otherListed),
      minusCredentialIds(credentialIdsOf(base), refuse),
      minusCredentialIds(credentialIdsOf(file), refuse),
    ], [base, file].filter(Boolean));
    const exclude = opts?.removals?.exclude;
    const cleaned = exclude?.length ? withoutRemovedItems(view, exclude, scope) : view;
    if (!categories || usesLegacyBucketPayloadFormat(this.channel.id, categories)) {
      return cleaned;
    }
    const payloadExt = payload as SyncPayload & ProjectCategoryPayload;
    const catScope: ProjectCategoryScope = {
      groupPath: scope.groupPath,
      otherGroupPaths: scope.otherGroupPaths,
      projectId: space.project.uid,
      projectHosts: cleaned.hosts,
    };
    const attached = attachProjectCategoriesToTeamPayload(
      cleaned,
      {
        hosts: cleaned.hosts,
        snippets: cleaned.snippets,
        snippetPackages: cleaned.snippetPackages,
        notes: payloadExt.notes,
        noteGroups: payloadExt.noteGroups,
        portForwardingRules: payloadExt.portForwardingRules,
        knownHosts: payloadExt.knownHosts,
        sftpBookmarks: payloadExt.sftpBookmarks,
        aiRules: payloadExt.aiRules,
        settings: payloadExt.settings,
      } as ProjectCategoryLocalVault,
      catScope,
      categories,
    );
    // Keep absent extended arrays absent if not provided on the outgoing payload.
    const out: TeamSyncPayload = { ...attached };
    if (!Array.isArray(payloadExt.notes) && !Array.isArray(payloadExt.noteGroups)) {
      delete out.notes;
      delete out.noteGroups;
    }
    if (!Array.isArray(payloadExt.portForwardingRules)) delete out.portForwardingRules;
    if (!Array.isArray(payloadExt.knownHosts)) delete out.knownHosts;
    if (!Array.isArray(payloadExt.sftpBookmarks)) delete out.sftpBookmarks;
    if (payloadExt.aiRules === undefined && payloadExt.settings?.ai === undefined) delete out.aiRules;
    return out;
  }

  /**
   * Send a plan in batches (the project's group first, DL-6); the mirror
   * after each, or the conflict of the batch that met one. `persist`: each
   * batch's mirror is written right away — only when the vault already holds
   * what went (a plain upload); the retry of a 409 sends a merge the vault
   * gets only when the round applies it, so its mirror waits for
   * `commitRemoteInspection` (DL-1).
   */
  private async pushPlan(
    plan: readonly ServerPushOp[],
    from: ServerMirror,
    { persist }: { persist: boolean },
  ): Promise<{ mirror: ServerMirror; conflict: boolean }> {
    const ops = inSendingOrder(plan);
    let mirror = from;
    for (let start = 0; start < ops.length; start += SERVER_BATCH_LIMIT) {
      const batch = ops.slice(start, start + SERVER_BATCH_LIMIT);
      const res = await this.deps.transport.push({ serverId: this.serverId, projectId: this.projectId, ops: batch });
      if (failed(res)) {
        if (res.error.code === 'conflict') return { mirror, conflict: true };
        throw this.failure(res.error);
      }
      mirror = applyServerPushResults(mirror, batch, res.results, { accountId: '', at: this.now() });
      if (persist) {
        await this.deps.store.write(mirror);
        this.committed = mirror;
      }
    }
    return { mirror, conflict: false };
  }

  async syncAllProviders(
    payload: SyncPayload,
    opts?: { overrideShrink?: boolean; conflictActionOverride?: 'upload-local'; refuseMergedIds?: CredentialIdLists; removals?: TeamUploadRemovals },
  ): Promise<Map<CloudProvider, SyncResult>> {
    const provider = SERVER_ROUND_PROVIDER;
    const done = (result: Omit<SyncResult, 'provider'>) => new Map<CloudProvider, SyncResult>([[provider, { provider, ...result }]]);
    if (this.deps.readRole() === 'viewer') throw new TeamSyncSkippedError('serverReadOnly');
    const groupPath = this.deps.readGroupPath();
    if (!groupPath) throw new Error('Team group is not configured');
    const slicedFor = readTeamGroupPathFromPayload(payload);
    if (slicedFor && slicedFor !== groupPath) throw new TeamSyncGroupChangedError(slicedFor, groupPath);
    this.setSyncing(true);
    try {
      const base = this.committed;
      const categories = this.readCategories();
      const view = this.lastLine(payload, groupPath, opts, this.pending ? this.fileOf(this.pending) : null, categories);
      const removals = opts?.removals?.outgoing ?? [];
      const plan = planServerPush(view, base, removals, categories);
      if (plan.ops.length === 0) return done({ success: true, action: 'none' });
      const finding = serverShrinkFinding(plan);
      if (finding && !opts?.overrideShrink) return done({ success: false, action: 'none', shrinkBlocked: true, finding });
      const first = await this.pushPlan(plan.ops, base, { persist: true });
      if (!first.conflict) {
        this.pending = null;
        if (this.pulledWhole) this.deps.noteSynced?.(this.now());
        return done({ success: true, action: 'upload' });
      }
      // 409: the server's newer changes, rule K, one more try (server-design 6.2).
      const { mirror: remote } = await this.pullAfter(first.mirror);
      // The project's group changed on the server meanwhile (renamed, switched): a retry
      // sliced by this device's group would remove the project there. Nothing more is
      // sent; the next round sees the new group and asks.
      const remoteGroup = normalizeTeamGroupPath((liveData(remote, 'paths', PATHS_ITEM_KEY) as Partial<ServerPathsData> | undefined)?.teamGroupPath);
      if (remoteGroup && remoteGroup !== normalizeTeamGroupPath(groupPath)) throw new TeamSyncGroupChangedError(groupPath, remoteGroup);
      const merged = mergeServerUpload({ outgoing: view, base: first.mirror, remote, removals, uid: this.channel.uid as string });
      const mergedPayload: TeamSyncPayload = { ...merged.payload };
      if (categories && !usesLegacyBucketPayloadFormat(this.channel.id, categories)) {
        const space = this.deps.readSpace();
        const remoteFile = this.fileOf(remote);
        const firstFile = this.fileOf(first.mirror);
        const catScope: ProjectCategoryScope = {
          groupPath,
          otherGroupPaths: space ? projectScopeFor(space, groupPath).otherGroupPaths : undefined,
          projectId: this.channel.uid as string,
          projectHosts: mergedPayload.hosts,
        };
        const mergedCats = mergeProjectCategoryPayloads(
          view as ProjectCategoryPayload,
          (remoteFile ?? {}) as ProjectCategoryPayload,
          catScope,
          { base: (firstFile ?? null) as ProjectCategoryPayload | null, syncCategories: categories },
        );
        if (categories.notes && (Array.isArray(view.notes) || Array.isArray(remoteFile?.notes))) {
          mergedPayload.notes = mergedCats.notes ?? [];
          mergedPayload.noteGroups = mergedCats.noteGroups ?? [];
        }
        if (categories.portForwarding && (Array.isArray(view.portForwardingRules) || Array.isArray(remoteFile?.portForwardingRules))) {
          mergedPayload.portForwardingRules = mergedCats.portForwardingRules ?? [];
        }
        if (categories.knownHosts && (Array.isArray(view.knownHosts) || Array.isArray(remoteFile?.knownHosts))) {
          mergedPayload.knownHosts = mergedCats.knownHosts ?? [];
        }
        if (categories.sftpBookmarks && (Array.isArray(view.sftpBookmarks) || Array.isArray(remoteFile?.sftpBookmarks))) {
          mergedPayload.sftpBookmarks = mergedCats.sftpBookmarks ?? [];
        }
        if (categories.aiRules && mergedCats.aiRules) {
          mergedPayload.aiRules = mergedCats.aiRules;
        }
      }
      const retryView = this.lastLine(mergedPayload, groupPath, opts, this.fileOf(remote), categories);
      const retry = planServerPush(retryView, remote, removals, categories);
      // С5 for the retry as for the first plan.
      const retryFinding = serverShrinkFinding(retry);
      if (retryFinding && !opts?.overrideShrink) return done({ success: false, action: 'none', shrinkBlocked: true, finding: retryFinding });
      // DL-5: this device's versions of the clashing fields are stored before anything more goes.
      if (merged.conflicts.length > 0) await this.deps.keepConflicts(merged.conflicts);
      // DL-1: the mirror after the retry waits for the round's apply of the merge (commitRemoteInspection).
      const second = await this.pushPlan(retry.ops, remote, { persist: false });
      if (second.conflict) throw new Error('Clowder server: the project changed again during the upload');
      this.pending = second.mirror;
      if (this.pulledWhole) this.deps.noteSynced?.(this.now());
      return done({
        success: true,
        action: 'merge',
        mergedPayload: this.fileOf(second.mirror, base) as SyncPayload,
        remoteFile: syncedFileOf(second.mirror, this.now()),
      });
    } finally {
      this.setSyncing(false);
    }
  }

  clearShrinkBlockedState(): void {
    // Nothing is held: a blocked plan is made again by the next round.
  }

  /**
   * Rule С1, the person's answer: the server's whole current state becomes
   * this device's mirror (its instance id and sequence too). The caller sets
   * the agreement: void («Взять версию сервера»: the next round is a union,
   * nothing removed here) or agreed («Загрузить мою копию»: what differs here
   * is sent as this device's change).
   */
  async adoptServerState(): Promise<void> {
    const res = await this.deps.transport.pull({ serverId: this.serverId, projectId: this.projectId, since: 0 });
    if (failed(res)) throw this.failure(res.error);
    checkPull(res);
    this.deps.noteProblem(res.complete ? null : res.problem ?? null);
    const { mirror } = applyServerPull(emptyServerMirror(), {
      items: res.items, next: res.next, instanceId: res.instanceId, keyVersion: res.keyVersion,
    });
    await this.deps.store.write(mirror);
    this.committed = mirror;
    this.pending = null;
  }

  /**
   * Rule K, «Оставить мою» (B4 review LEAK-2, DL-4): this device's values of
   * the clashing fields go to the server over its current version (its other
   * fields stay) — or, removed on the server since, over this device's
   * current item (the edit wins, 3.13). `here.current` is the item as the
   * project's slice here has it now (null: gone from the project here; the
   * caller checked the removal journal and the marks 3.22 first). Nothing is
   * sent, and:
   * - 'dropped': gone here, or changed here since the conflict — or since
   *   the server's newer version came here (that newer edit goes by the
   *   round; the card goes);
   * - 'changed': the server changed those fields since — never written over
   *   unseen (asked again against `serverVersion`);
   * - 'refused': this version would not pass the round's last line (С3:
   *   outside the project's group or not the project's) or would carry a
   *   reference outside the project (3.6 п. 6).
   * The mirror is not moved: the next round pulls the item as a server
   * change and the vault takes it.
   */
  async sendKeptFields(
    conflict: Pick<ItemFieldConflict, 'collection' | 'key' | 'local' | 'remote' | 'fields'>,
    here: KeptFieldsContext,
  ): Promise<KeptFieldsOutcome> {
    if (this.deps.readRole() === 'viewer') throw new TeamSyncSkippedError('serverReadOnly');
    const groupPath = this.deps.readGroupPath();
    if (!groupPath) throw new Error('Team group is not configured');
    const current = here.current && typeof here.current === 'object' ? here.current : null;
    if (!current) return 'dropped';
    const kind = conflict.collection as ServerItemKind;
    const categories = this.readCategories();
    if (categories && !isSyncCategoryEnabled(categories, serverItemCategory(kind))) return 'refused';
    const slot = serverItemSlot(kind, conflict.key);
    const mirror = (await this.deps.store.read()) ?? emptyServerMirror();
    const known = mirror.items[slot];
    const live = known && !known.deleted && known.data && typeof known.data === 'object' ? known.data as Record<string, unknown> : null;
    const differs = (item: unknown, from: unknown) =>
      conflict.fields.some((field) => !sameServerItemData(fieldOf(item, field), fieldOf(from, field)));
    if (live && differs(live, conflict.remote)) return differs(current, live) ? 'dropped' : 'changed';
    if (differs(current, conflict.remote)) return 'dropped';
    const local = (conflict.local ?? {}) as Record<string, unknown>;
    const data: Record<string, unknown> = { ...(live ?? (current as Record<string, unknown>)) };
    for (const field of conflict.fields) {
      if (field in local) data[field] = local[field];
      else delete data[field];
    }
    if (live && sameServerItemData(data, live)) return 'sent';
    // The same last line as the round's upload (С3), on the project with this version in it.
    const file = this.fileOf(mirror);
    const outgoing = this.fileOf({
      ...mirror,
      items: { ...mirror.items, [slot]: { kind, key: conflict.key, revision: known?.revision ?? 0, deleted: false, data, authorId: '', updatedAt: 0 } },
    });
    let view: TeamSyncPayload;
    try {
      view = this.lastLine(outgoing as SyncPayload, groupPath, undefined, file, categories);
    } catch (error) {
      if (isProjectForeignItemError(error)) return 'refused';
      throw error;
    }
    const passed = serverItemsOfPayload(view, categories).find((item) => item.kind === kind && item.key === conflict.key);
    if (!passed || conflict.fields.some((field) => !sameServerItemData(fieldOf(passed.data, field), fieldOf(data, field)))) return 'refused';
    if (here.foreign?.(passed.data)) return 'refused';
    const res = await this.deps.transport.push({
      serverId: this.serverId,
      projectId: this.projectId,
      ops: [{ op: 'put', kind, key: conflict.key, baseRevision: known?.revision ?? 0, data: passed.data }],
    });
    if (failed(res)) {
      if (res.error.code === 'conflict') return 'changed';
      throw this.failure(res.error);
    }
    return 'sent';
  }

  /** The server's version of an item as this device last pulled it (null: none, or removed there). */
  async serverVersion(collection: string, key: string): Promise<unknown> {
    const mirror = (await this.deps.store.read()) ?? emptyServerMirror();
    const known = mirror.items[serverItemSlot(collection as ServerItemKind, key)];
    return known && !known.deleted ? known.data ?? null : null;
  }
}

// ---------------------------------------------------------------------------
// This window
// ---------------------------------------------------------------------------

/** The mirror under the channel's manager prefix, encrypted like the vault's secret fields. */
export function createWindowServerMirrorStore(channel: SyncVaultChannel): ServerMirrorStore {
  const key = `${channel.managerStoragePrefix}${SERVER_MIRROR_STORAGE_NAME}`;
  return {
    read: async () => {
      const stored = localStorageAdapter.readString(key);
      if (!stored) return null;
      const bridge = netcattyBridge.get();
      const text = stored.startsWith('enc:v1:') ? await bridge?.credentialsDecrypt?.(stored) : stored;
      if (!text || text.startsWith('enc:v1:')) throw new Error('The server project mirror cannot be read on this device');
      let mirror: ServerMirror | null = null;
      try {
        mirror = normalizeServerMirror(JSON.parse(text));
      } catch {
        mirror = null;
      }
      // CRY-3: a stored mirror that does not parse is no «not synced yet»: the round stops, nothing is written over it.
      if (!mirror) throw new Error('The server project mirror cannot be read on this device; it is not written over');
      return mirror;
    },
    write: async (mirror) => {
      const text = JSON.stringify(mirror);
      const sealed = (await netcattyBridge.get()?.credentialsEncrypt?.(text)) ?? text;
      if (!localStorageAdapter.writeString(key, sealed)) throw new ProjectStateWriteError('server mirror');
    },
  };
}

function windowTransport(): ServerProjectTransport {
  const unavailable = { ok: false as const, error: { code: 'unavailable' } };
  return {
    pull: async (input) => (await netcattyBridge.get()?.clowderServerProjectPull?.(input)) ?? unavailable,
    push: async (input) => (await netcattyBridge.get()?.clowderServerProjectPush?.(input)) ?? unavailable,
  };
}

function readRegistryRole(channel: SyncVaultChannel): ClowderServerProjectRole | null {
  const entry = findClowderProjectEntry(readLocalClowderProjectsRegistry(), channel.id);
  return entry?.status === 'server' ? entry.project.server.role : null;
}

function noteRegistryRole(channel: SyncVaultChannel, role: ClowderServerProjectRole): void {
  const next = withClowderServerProjectRole(readLocalClowderProjectsRegistry(), channel.id, role);
  if (next && !writeClowderProjectsRegistry(localClowderProjectsStorage, next)) {
    console.warn('[Clowder server] Could not store the project role');
  }
}

const managers = new Map<string, ServerProjectManager>();

const sameServer = (a: SyncVaultChannel, b: SyncVaultChannel): boolean =>
  a.uid === b.uid && a.server?.serverId === b.server?.serverId && a.server?.projectId === b.server?.projectId;

/** The manager of a server project channel in this window (one per local id). */
export function getServerProjectManager(channel: SyncVaultChannel): ServerProjectManager {
  const existing = managers.get(channel.id);
  if (existing && sameServer(existing.channel, channel)) return existing;
  const manager = new ServerProjectManager({
    channel,
    transport: windowTransport(),
    store: createWindowServerMirrorStore(channel),
    readRole: () => readRegistryRole(channel),
    noteRole: (role) => noteRegistryRole(channel, role),
    readGroupPath: () => readProjectTeamSyncConfig(channel).groupPath,
    readSpace: () => readProjectSpaceSnapshot(channel),
    readSyncCategories: () => readProjectSyncCategories(channel.id),
    keepConflicts: (conflicts) => addServerProjectConflicts(channel.id, conflicts),
    noteProblem: (problem) => noteServerProjectProblem(channel.id, problem),
    noteInspected: (file) => noteInspectedProjectFile(channel, file, {}),
    noteSynced: (at) => {
      localStorageAdapter.write(`${channel.managerStoragePrefix}${SERVER_LAST_SYNC_STORAGE_NAME}`, at);
    },
  });
  managers.set(channel.id, manager);
  return manager;
}

/** Forget the manager of a local id (the project left or changed). */
export function resetServerProjectManager(id?: string): void {
  if (id) managers.delete(id);
  else managers.clear();
}

/**
 * Fork (clowder server, B5): the members of a server project from this
 * window (docs/clowder/server-design.md 5.3, 5.4, 7; projects-design 3.17).
 *
 * - Members, roles, removal, invites and the key change go to the main
 *   process (it checks every binding and signs the key hand-overs).
 * - «Покинуть проект» and a removal by an owner (403 `removed`) let the
 *   project go on this device as 3.17 does: everything stays as personal,
 *   the project's state here goes. A malicious server could say «removed»
 *   too — nothing is deleted. Kept rule K versions (this device's edits
 *   waiting for an answer) would go with it: then the person decides
 *   (B5 review W1/U2: also when leaving).
 * - «Смените секреты»: after a member left the project, the items with
 *   passwords and keys that member saw — names only, until «Готово».
 */
import {
  clowderProjectLocalStorageKey,
  findClowderProjectEntry,
  listClowderProjectEntries,
  type ClowderProjectId,
} from '../../../domain/clowderProjects';
import type { ClowderServerFailure, ClowderServerProjectRole } from '../../../domain/clowderServer/accounts';
import type { ClowderServerInviteView, ClowderServerMembersView, ClowderServerRotation } from '../../../domain/clowderServer/members';
import { SERVER_PROJECT_REMOVED_EVENT, secretItemsOf, type SecretItem } from '../../../domain/clowderServer/members';
import type { TeamSyncApplyResult, TeamSyncLocalData } from '../../../domain/teamSync';
import type { TeamSyncApplyContext } from '../teamSyncRound';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';
import { keepRuleKAsPersonalCopies } from '../projects/projectKeptCopies';
import { leaveProject } from '../projects/projectLifecycle';
import { createWindowProjectLifecycleEnvironment } from '../projects/projectLifecycleEnvironment';
import { readProjectRemovals } from '../projects/projectRemovals';
import { readProjectSpaces } from '../projects/projectSpaceState';
import { readLocalClowderProjectsRegistry, resolveLocalSyncVaultChannel } from '../projects/projectSyncChannels';
import { projectTeamSyncStateFor } from '../projects/projectTeamSyncState';
import { readServerProjectConflicts, type ServerProjectConflict } from '../projects/serverProjectConflicts';
import { teamSliceRulesForChannel } from '../projects/teamSliceRules';
import { createVaultReplaceTracker, isVaultDataChangedError } from '../projects/vaultReplace';
import { connectServerProject, type ServerProjectsError } from './serverProjects';
import { serverAccountsStore } from './serverAccountsStore';

type Failure = ClowderServerFailure['error'];
type Result<T> = ({ ok: true } & T) | { ok: false; error: Failure };

/** The server and project ids of a server project here (null: not one). */
export function serverProjectRef(projectId: ClowderProjectId): { serverId: string; projectId: string; role: ClowderServerProjectRole } | null {
  const entry = findClowderProjectEntry(readLocalClowderProjectsRegistry(), projectId);
  return entry?.status === 'server' ? { ...entry.project.server } : null;
}

const noProject: { ok: false; error: Failure } = { ok: false, error: { code: 'not_found' } };

async function callFor<T>(
  projectId: ClowderProjectId,
  run: (ref: { serverId: string; projectId: string }) => Promise<({ ok: true } & T) | ClowderServerFailure>,
): Promise<Result<T>> {
  const ref = serverProjectRef(projectId);
  if (!ref) return noProject;
  const res = await run({ serverId: ref.serverId, projectId: ref.projectId });
  return 'error' in res ? { ok: false, error: res.error } : res;
}

export function loadServerMembers(projectId: ClowderProjectId, fresh = false): Promise<Result<ClowderServerMembersView>> {
  return callFor(projectId, (ref) => serverAccountsStore.call('clowderServerMembers', { ...ref, ...(fresh ? { fresh } : {}) }));
}

export type MembersChange = { rotated: ClowderServerRotation | null; rotateError?: Failure };

/** The recipients of the next key the person saw (B5 review T1/W3). */
export type ConfirmedRecipients = Array<{ accountId: string; fingerprint: string }>;

/** A new role; a change of who is an owner changes the key too, to `confirmed` only. */
export function changeServerMemberRole(
  projectId: ClowderProjectId,
  accountId: string,
  role: ClowderServerProjectRole,
  confirmed: ConfirmedRecipients,
): Promise<Result<MembersChange>> {
  return callFor(projectId, (ref) => serverAccountsStore.call('clowderServerMemberRole', { ...ref, accountId, role, confirmed }));
}

/**
 * Remove a member (an owner): access ends at once on the server, then the
 * key changes. The items with secrets of the project are noted for
 * «Смените секреты» (`vault`: this window's).
 */
export async function removeServerMember(
  projectId: ClowderProjectId,
  member: { accountId: string; label: string },
  vault: TeamSyncLocalData,
  confirmed: ConfirmedRecipients,
): Promise<Result<MembersChange>> {
  if (!serverProjectRef(projectId)) return noProject;
  // MB-4: note before the call — the removal may go through even if the answer is lost or the app quits.
  const beforeRaw = localStorageAdapter.read<unknown>(secretsKey(projectId));
  const before = readSecretsToChange(projectId);
  noteSecretsToChange(projectId, member.label, vault);
  const res = await callFor<MembersChange>(projectId, (ref) =>
    serverAccountsStore.call('clowderServerMemberRemove', { ...ref, accountId: member.accountId, confirmed }));
  if (res.ok === false) {
    // Definite refusal, or uncertain answer while the server still lists them: restore the previous list as it was.
    const uncertain = res.error.code === 'network' || res.error.code === 'timeout' || res.error.code === 'unknown';
    const stillListed = uncertain
      ? await loadServerMembers(projectId, true).then((v) => (v.ok ? v.members.some((m) => m.accountId === member.accountId) : false))
      : true;
    if (stillListed) {
      if (beforeRaw == null) localStorageAdapter.remove(secretsKey(projectId));
      else localStorageAdapter.write(secretsKey(projectId), beforeRaw);
    } else {
      writeSecretsToChange(projectId, before, member.label, vault, Date.now(), [], true);
    }
  } else {
    // MB-3: merge the server's current secret items (pulled right after the cut) with this window's slice.
    const seen = (res as { secrets?: { items: SecretItem[]; complete: boolean } | null }).secrets;
    const incomplete = !seen || seen.complete !== true;
    writeSecretsToChange(projectId, before, member.label, vault, Date.now(), seen?.items ?? [], incomplete);
  }
  return res;
}

/** «Сменить ключ проекта» to `confirmed` (it names no new owner: «Назвать в ключе» does). */
export function rotateServerProjectKey(
  projectId: ClowderProjectId,
  confirmed: ConfirmedRecipients,
): Promise<Result<{ rotated: ClowderServerRotation }>> {
  return callFor(projectId, (ref) => serverAccountsStore.call('clowderServerRotate', { ...ref, confirmed }));
}

/** B5 review (T1): «Они приглашены снова» — a member removed from this device may get keys again. */
export function letRemovedMemberBack(projectId: ClowderProjectId, accountId: string): Promise<Result<Record<never, never>>> {
  return callFor(projectId, (ref) => serverAccountsStore.call('clowderServerLetRemovedBack', { ...ref, accountId }));
}

/** CR-1: an owner explicitly accepts a member's changed key fingerprint after out-of-band check. */
export function trustServerMemberKey(projectId: ClowderProjectId, accountId: string, fingerprint: string): Promise<Result<Record<never, never>>> {
  return callFor(projectId, (ref) => serverAccountsStore.call('clowderServerTrustMemberKey', { ...ref, accountId, fingerprint }));
}

/** B5 review (T6, N1): what this device knew of a project goes; the next invite into it is a first contact. */
export async function forgetServerProjectHere(serverId: string, projectId: string): Promise<boolean> {
  const res = await serverAccountsStore.call('clowderServerForgetProject', { serverId, projectId });
  return !('error' in res);
}

/**
 * B5 review (recheck 3, P1): the server project is connected on this device. An invite into it refused
 * there offers no «Забыть проект»: the project here stands, whatever the server lists.
 */
export function serverProjectConnectedHere(serverId: string, projectId: string): boolean {
  return listClowderProjectEntries(readLocalClowderProjectsRegistry()).some((entry) => entry.status === 'server'
    && entry.project.server.serverId === serverId && entry.project.server.projectId === projectId);
}

/**
 * B5 review (recheck 3, P2): «Забыть проект на этом устройстве» for a connected project whose key an owner
 * this device never knew confirmed (another device of the account took the invite): its pins go, the next
 * round opens the project as a first contact.
 */
export function forgetServerProjectKeyHere(projectId: ClowderProjectId): Promise<Result<Record<never, never>>> {
  return callFor(projectId, (ref) => serverAccountsStore.call('clowderServerForgetProject', ref));
}

export function listServerInvites(projectId: ClowderProjectId): Promise<Result<{ invites: ClowderServerInviteView[] }>> {
  return callFor(projectId, (ref) => serverAccountsStore.call('clowderServerInvites', ref));
}

export function createServerInvite(projectId: ClowderProjectId, role: ClowderServerProjectRole): Promise<Result<{ code: string; invite: { id: string; role: string; keyVersion: number; expiresAt: number } }>> {
  return callFor(projectId, (ref) => serverAccountsStore.call('clowderServerInviteCreate', { ...ref, role }));
}

export function revokeServerInvite(projectId: ClowderProjectId, inviteId: string): Promise<Result<Record<never, never>>> {
  return callFor(projectId, (ref) => serverAccountsStore.call('clowderServerInviteRevoke', { ...ref, inviteId }));
}

/**
 * An invite to a server this device has an account on: the account joins
 * the project, the project joins «Проекты» here (its first round takes the
 * group, as «Подключить» does).
 */
export async function acceptServerInvite(
  serverId: string,
  code: string,
): Promise<
  | { ok: true; projectId: ClowderProjectId; name: string; keyUpload?: boolean }
  | { ok: false; error: ServerProjectsError | { code: 'server'; error: Failure }; projectId?: string }
> {
  const res = await serverAccountsStore.call('clowderServerInviteAccept', { serverId, code });
  if ('error' in res) return { ok: false, error: { code: 'server', error: res.error }, ...(res.projectId ? { projectId: res.projectId } : {}) };
  const { joined } = res;
  if (joined.keyError === 'invite_key' || joined.keyError === 'invite_key_member') {
    return { ok: false, error: { code: 'server', error: { code: joined.keyError } } };
  }
  const keyUpload = joined.keyError === 'key_upload' ? { keyUpload: true } : {};
  const connected = connectServerProject({ serverId }, { projectId: joined.projectId, name: joined.name, spaceId: joined.spaceId, role: joined.role });
  if (connected.ok === false) {
    // MB-7: accepting a new invite while the removed project entry is still on this device succeeds if it is the same server+project.
    if (connected.error.code === 'alreadyHere') {
      const existing = serverProjectRef(joined.spaceId as ClowderProjectId);
      if (existing && existing.serverId === serverId && existing.projectId === joined.projectId) {
        return { ok: true, projectId: joined.spaceId as ClowderProjectId, name: joined.name, ...keyUpload };
      }
    }
    return { ok: false, error: connected.error };
  }
  return { ok: true, projectId: connected.projectId, name: joined.name, ...keyUpload };
}

// ---------------------------------------------------------------------------
// Leaving here
// ---------------------------------------------------------------------------

export type LeaveHereResult = { ok: true } | { ok: false; reason: 'busy' | 'storage' | 'keptVersions' };

export interface LeaveProjectVaultAccess {
  getLocalData: () => TeamSyncLocalData;
  applyResult: (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => void | Promise<void>;
}

/** MB-5: keep rule K versions as personal copies before `leaveProject` erases the cards. */
async function saveKeptVersionsAsPersonal(
  projectId: ClowderProjectId,
  conflicts: readonly ServerProjectConflict[],
  vaultAccess?: LeaveProjectVaultAccess,
): Promise<'ok' | 'stale' | 'storage'> {
  if (conflicts.length === 0 || !vaultAccess) return 'ok';
  const channel = resolveLocalSyncVaultChannel(projectId);
  const groupPath = projectTeamSyncStateFor(channel).readConfig().groupPath;
  if (!groupPath) return 'ok';
  const tracker = createVaultReplaceTracker({ getLocalData: vaultAccess.getLocalData });
  const data = tracker.getLocalData();
  const slice = teamSliceRulesForChannel(channel).slice(data, groupPath);
  const removals = readProjectRemovals(channel.id);
  const kept = keepRuleKAsPersonalCopies({
    data,
    conflicts,
    slice,
    removals: removals.entries,
    scope: { groupPath },
    projects: readProjectSpaces(),
  });
  if (!kept) return 'ok';
  try {
    await Promise.resolve(vaultAccess.applyResult({
      hosts: kept.data.hosts,
      keys: kept.data.keys ?? [],
      identities: kept.data.identities ?? [],
      proxyProfiles: kept.data.proxyProfiles ?? [],
      snippets: kept.data.snippets,
      customGroups: kept.data.customGroups,
      snippetPackages: kept.data.snippetPackages ?? [],
      groupConfigs: kept.data.groupConfigs ?? [],
    }, {
      basedOn: data,
      compareAndSet: tracker.compareAndSetFor(data),
    }));
    return 'ok';
  } catch (error) {
    return isVaultDataChangedError(error) ? 'stale' : 'storage';
  }
}

/**
 * The project goes from this device as 3.17 says (everything stays as
 * personal; the mirror, the kept versions, the marks and the agreement go).
 * `force: false`: refused while this device keeps rule K versions of it.
 */
export async function leaveServerProjectHere(
  projectId: ClowderProjectId,
  { force = false, vault }: { force?: boolean; vault?: LeaveProjectVaultAccess } = {},
): Promise<LeaveHereResult> {
  // RD-5 + MB-5: check, save kept rule K versions as personal copies, and erase under one round lock.
  const { withRoundLock, ...env } = createWindowProjectLifecycleEnvironment();
  const now = async (): Promise<LeaveHereResult> => {
    const conflicts = await readServerProjectConflicts(projectId);
    if (!force && conflicts.length > 0) return { ok: false, reason: 'keptVersions' };
    if (conflicts.length > 0 && vault) {
      const saved = await saveKeptVersionsAsPersonal(projectId, conflicts, vault);
      if (saved !== 'ok') return { ok: false, reason: 'storage' };
    }
    const result = await leaveProject(env, projectId);
    if (result.status === 'ok') return { ok: true };
    return { ok: false, reason: result.reason === 'busy' ? 'busy' : 'storage' };
  };
  return withRoundLock ? withRoundLock(now, () => ({ ok: false, reason: 'busy' })) : now();
}

/**
 * «Покинуть проект»: the account leaves on the server, then the project goes
 * here. RD-5: `dropKept` = how many kept versions the dialog named (0: none),
 * checked under the same round lock before calling the server; MB-5: kept
 * versions are saved as personal copies before leaving.
 */
export async function leaveServerProject(
  projectId: ClowderProjectId,
  { dropKept = 0, vault }: { dropKept?: number; vault?: LeaveProjectVaultAccess } = {},
): Promise<Result<Record<never, never>> | { ok: false; error: Failure; here: LeaveHereResult }> {
  const { withRoundLock, ...env } = createWindowProjectLifecycleEnvironment();
  const now = async (): Promise<Result<Record<never, never>> | { ok: false; error: Failure; here: LeaveHereResult }> => {
    const conflicts = await readServerProjectConflicts(projectId);
    if (conflicts.length > dropKept) return { ok: false, error: { code: 'kept_versions' } };
    if (conflicts.length > 0 && vault) {
      const saved = await saveKeptVersionsAsPersonal(projectId, conflicts, vault);
      if (saved !== 'ok') return { ok: false, error: { code: 'leave_here' }, here: { ok: false, reason: 'storage' } };
    }
    const res = await callFor<Record<never, never>>(projectId, (ref) => serverAccountsStore.call('clowderServerLeave', ref));
    if (res.ok === false) return res;
    const result = await leaveProject(env, projectId);
    if (result.status === 'ok') return { ok: true };
    const here: LeaveHereResult = { ok: false, reason: result.reason === 'busy' ? 'busy' : 'storage' };
    return { ok: false, error: { code: 'leave_here' }, here };
  };
  return withRoundLock
    ? withRoundLock(now, () => ({ ok: false, error: { code: 'leave_here' }, here: { ok: false, reason: 'busy' } }))
    : now();
}

/**
 * 403 `removed` (5.4 п. 5): the project goes here like «Покинуть проект» —
 * unless this device keeps rule K versions of it (the person decides on the
 * page). The main window tells it (`SERVER_PROJECT_REMOVED_EVENT`).
 */
export async function letRemovedServerProjectGo(projectId: ClowderProjectId, name: string): Promise<LeaveHereResult> {
  const result = await leaveServerProjectHere(projectId);
  if (result.ok) {
    const target = globalThis as typeof globalThis & { dispatchEvent?: (event: Event) => boolean };
    if (typeof target.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      target.dispatchEvent(new CustomEvent(SERVER_PROJECT_REMOVED_EVENT, { detail: { projectId, name } }));
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// «Смените секреты» (5.4 п. 4)
// ---------------------------------------------------------------------------

export interface SecretsToChange {
  /** Who left (names), latest last. */
  removed: string[];
  items: SecretItem[];
  at: number;
  incomplete?: boolean;
}

const secretsKey = (projectId: ClowderProjectId) => clowderProjectLocalStorageKey(projectId, 'secrets_to_change_v1');

export function readSecretsToChange(projectId: ClowderProjectId): SecretsToChange | null {
  const value = localStorageAdapter.read<Partial<SecretsToChange> & { v?: unknown }>(secretsKey(projectId));
  if (!value || value.v !== 1 || !Array.isArray(value.items) || !Array.isArray(value.removed)) return null;
  return {
    removed: value.removed.filter((name): name is string => typeof name === 'string'),
    items: value.items as SecretItem[],
    at: Number(value.at) || 0,
    ...(value.incomplete === true ? { incomplete: true } : {}),
  };
}

/** MB-8: the project's items with passwords or keys as this window holds them now. */
export function projectSecretItems(projectId: ClowderProjectId, vault: TeamSyncLocalData): SecretItem[] {
  try {
    const channel = resolveLocalSyncVaultChannel(projectId);
    const groupPath = projectTeamSyncStateFor(channel).readConfig().groupPath;
    if (!groupPath) return [];
    return secretItemsOf(teamSliceRulesForChannel(channel).slice(vault, groupPath));
  } catch {
    return [];
  }
}

function writeSecretsToChange(
  projectId: ClowderProjectId,
  before: SecretsToChange | null,
  removed: string,
  vault: TeamSyncLocalData,
  now: number,
  fromServer: SecretItem[],
  incomplete: boolean,
): void {
  try {
    const channel = resolveLocalSyncVaultChannel(projectId);
    const groupPath = projectTeamSyncStateFor(channel).readConfig().groupPath;
    if (!groupPath) return;
    const items = [...fromServer, ...secretItemsOf(teamSliceRulesForChannel(channel).slice(vault, groupPath))];
    const byKey = new Map([...(before?.items ?? []), ...items].map((item) => [`${item.kind}:${item.id}`, item]));
    const isIncomplete = incomplete || before?.incomplete === true;
    localStorageAdapter.write(secretsKey(projectId), {
      v: 1,
      removed: [...(before?.removed ?? []), removed],
      items: [...byKey.values()],
      at: now,
      ...(isIncomplete ? { incomplete: true } : {}),
    });
  } catch (error) {
    console.warn('[Clowder server] Could not note the secrets to change:', error);
  }
}

/** The project's items with passwords or keys as this window holds them now, noted for the owner. */
export function noteSecretsToChange(
  projectId: ClowderProjectId,
  removed: string,
  vault: TeamSyncLocalData,
  now: number = Date.now(),
  fromServer: SecretItem[] = [],
  incomplete: boolean = false,
): void {
  writeSecretsToChange(projectId, readSecretsToChange(projectId), removed, vault, now, fromServer, incomplete);
}

/** «Готово»: the list goes. */
export function dismissSecretsToChange(projectId: ClowderProjectId): void {
  localStorageAdapter.remove(secretsKey(projectId));
}

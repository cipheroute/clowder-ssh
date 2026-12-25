/**
 * Fork (clowder server, B4): the projects of a server account here
 * (docs/clowder/projects-design.md 5.4; server-design.md 9).
 *
 * - The server lists the account's projects (name and space id come from
 *   the project meta only members can open).
 * - «Подключить»: the project joins the registry as `type: 'server'`; its
 *   local id is its space id (the same on every device). No group yet: the
 *   first round takes it from the project (the `paths` item), as a join
 *   from a project file does.
 * - «Создать проект»: a new space id here, the project on the server, then
 *   the registry entry with the chosen group; the first round uploads it.
 */

import {
  addClowderServerProject,
  findClowderProjectEntry,
  generateClowderProjectId,
  isClowderProjectId,
  isClowderServerProjectRole,
  listClowderSyncProjects,
  readClowderProjectsRegistry,
  withReboundOrphanServerProjects,
  writeClowderProjectsRegistry,
  type ClowderProjectId,
  type ClowderProjectsStoragePort,
  type ClowderServerProject,
  type ClowderServerProjectRole,
} from '../../../domain/clowderProjects';
import type { ClowderServerAccount, ClowderServerFailure } from '../../../domain/clowderServer/accounts';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';
import { netcattyBridge } from '../../../infrastructure/services/netcattyBridge';
import { localClowderProjectsStorage } from '../projects/clowderProjectsStartup';
import { checkGroupForProject, type ProjectGroupRefusal } from '../projects/projectGroupChecks';
import { resolveLocalSyncVaultChannel } from '../projects/projectSyncChannels';
import { projectTeamSyncStateFor } from '../projects/projectTeamSyncState';

/** A project of the account on its server, and whether it is here. */
export interface ServerProjectListing {
  projectId: string;
  name: string;
  spaceId: string;
  role: ClowderServerProjectRole;
  /** The local id when this device takes part (the registry has it). */
  hereAs: ClowderProjectId | null;
  /**
   * Fix F3: this account's own wrap of the project key is not there (another
   * account's, or a project of an early build): no name, nothing to connect.
   */
  keyMissing: boolean;
}

/** What the IPC answers with (a subset of the bridge's types). */
export interface ServerProjectsBridge {
  clowderServerProjects?(input: { serverId: string }): Promise<{ ok: true; projects: Array<{ projectId: string; name: string; spaceId: string; role: string; keyMissing?: boolean }> } | ClowderServerFailure>;
  clowderServerProjectCreate?(input: { serverId: string; name: string; spaceId: string }): Promise<{ ok: true; project: { projectId: string } } | ClowderServerFailure>;
}

export type ServerProjectsError =
  | { code: 'server'; error: ClowderServerFailure['error'] }
  | { code: 'registry' }
  | { code: 'alreadyHere' }
  | { code: 'badProject' }
  | { code: 'keyUnverified' }
  | { code: 'group'; refusal: ProjectGroupRefusal };

const failed = (res: { ok: boolean }): res is ClowderServerFailure => res.ok !== true;

/** The account's projects on its server, with what is here. */
export async function listServerProjects(
  bridge: ServerProjectsBridge | undefined,
  account: Pick<ClowderServerAccount, 'serverId'>,
  storage: ClowderProjectsStoragePort = localClowderProjectsStorage,
): Promise<{ ok: true; projects: ServerProjectListing[] } | { ok: false; error: ServerProjectsError }> {
  const res = bridge?.clowderServerProjects
    ? await bridge.clowderServerProjects({ serverId: account.serverId })
    : ({ ok: false, error: { code: 'bridge_unavailable' } } as ClowderServerFailure);
  if (failed(res)) return { ok: false, error: { code: 'server', error: res.error } };
  const read = readClowderProjectsRegistry(storage);
  const here = read.status === 'ok' ? listClowderSyncProjects(read.registry) : [];
  const projects = res.projects.flatMap((project): ServerProjectListing[] => {
    if (!isClowderServerProjectRole(project.role)) return [];
    const entry = here.find((candidate) => candidate.type === 'server'
      && (candidate as ClowderServerProject).server.serverId === account.serverId
      && (candidate as ClowderServerProject).server.projectId === project.projectId);
    return [{
      projectId: project.projectId,
      name: project.name,
      spaceId: project.spaceId,
      role: project.role,
      hereAs: entry ? entry.id : null,
      keyMissing: project.keyMissing === true,
    }];
  });
  return { ok: true, projects };
}

function addEntry(
  storage: ClowderProjectsStoragePort,
  entry: ClowderServerProject,
): { ok: true } | { ok: false; error: ServerProjectsError } {
  const read = readClowderProjectsRegistry(storage);
  if (read.status === 'unreadable') return { ok: false, error: { code: 'registry' } };
  const registry = read.status === 'ok' ? read.registry : null;
  if (findClowderProjectEntry(registry, entry.id)) return { ok: false, error: { code: 'alreadyHere' } };
  let next;
  try {
    next = addClowderServerProject(registry, entry);
  } catch {
    return { ok: false, error: { code: 'alreadyHere' } };
  }
  return writeClowderProjectsRegistry(storage, next) ? { ok: true } : { ok: false, error: { code: 'registry' } };
}

/** «Подключить»: the listed project joins this device; the first round takes its group. */
export function connectServerProject(
  account: Pick<ClowderServerAccount, 'serverId'>,
  listing: Pick<ServerProjectListing, 'projectId' | 'name' | 'spaceId' | 'role'> & { keyMissing?: boolean },
  now: number = Date.now(),
  storage: ClowderProjectsStoragePort = localClowderProjectsStorage,
): { ok: true; projectId: ClowderProjectId } | { ok: false; error: ServerProjectsError } {
  if (listing.keyMissing) return { ok: false, error: { code: 'keyUnverified' } };
  if (!isClowderProjectId(listing.spaceId) || listing.spaceId === 'team') return { ok: false, error: { code: 'badProject' } };
  const id = listing.spaceId;
  const added = addEntry(storage, {
    id, uid: id, type: 'server', name: listing.name.trim() || id, createdAt: now,
    server: { serverId: account.serverId, projectId: listing.projectId, role: listing.role },
  });
  if (added.ok === false) return { ok: false, error: added.error };
  // No group yet, and not «Не выбрана»: the first round takes it from the project.
  const channel = resolveLocalSyncVaultChannel(id);
  localStorageAdapter.write(channel.teamSyncConfigStorageKey as string, { groupPath: null, joinDisabled: false });
  return { ok: true, projectId: id };
}

/** «Создать проект» on the server: the chosen top-level group is the project's from the start. */
export async function createServerProject(
  bridge: ServerProjectsBridge | undefined,
  account: Pick<ClowderServerAccount, 'serverId'>,
  input: { name: string; groupPath: string },
  now: number = Date.now(),
  storage: ClowderProjectsStoragePort = localClowderProjectsStorage,
): Promise<{ ok: true; projectId: ClowderProjectId } | { ok: false; error: ServerProjectsError }> {
  const refusal = checkGroupForProject(input.groupPath, { requireTopLevel: true });
  if (refusal) return { ok: false, error: { code: 'group', refusal } };
  const spaceId = generateClowderProjectId();
  const name = input.name.trim();
  const res = bridge?.clowderServerProjectCreate
    ? await bridge.clowderServerProjectCreate({ serverId: account.serverId, name, spaceId })
    : ({ ok: false, error: { code: 'bridge_unavailable' } } as ClowderServerFailure);
  if (failed(res)) return { ok: false, error: { code: 'server', error: res.error } };
  const added = addEntry(storage, {
    id: spaceId, uid: spaceId, type: 'server', name, createdAt: now,
    server: { serverId: account.serverId, projectId: res.project.projectId, role: 'owner' },
  });
  if (added.ok === false) return { ok: false, error: added.error };
  projectTeamSyncStateFor(resolveLocalSyncVaultChannel(spaceId)).setGroupPath(input.groupPath);
  return { ok: true, projectId: spaceId };
}

/** The account's projects through this window's bridge. */
export const listWindowServerProjects = (account: Pick<ClowderServerAccount, 'serverId'>) =>
  listServerProjects(netcattyBridge.get() as ServerProjectsBridge | undefined, account);

/** «Создать проект» through this window's bridge. */
export const createWindowServerProject = (account: Pick<ClowderServerAccount, 'serverId'>, input: { name: string; groupPath: string }) =>
  createServerProject(netcattyBridge.get() as ServerProjectsBridge | undefined, account, input);

/**
 * MB-1: rebind any server project entry from an older build whose `serverId`
 * has no account here, when this account's pins slot holds its `projectId`.
 */
export function rebindOrphanServerProjects(
  serverId: string,
  pinnedProjectIds: readonly string[] | undefined,
  accounts: ReadonlyArray<Pick<ClowderServerAccount, 'serverId'>>,
  storage: ClowderProjectsStoragePort = localClowderProjectsStorage,
): boolean {
  if (!pinnedProjectIds || pinnedProjectIds.length === 0) return false;
  const read = readClowderProjectsRegistry(storage);
  if (read.status !== 'ok') return false;
  const knownServerIds = new Set(accounts.map((account) => account.serverId));
  knownServerIds.add(serverId);
  const next = withReboundOrphanServerProjects(read.registry, {
    serverId,
    knownServerIds,
    pinnedProjectIds: new Set(pinnedProjectIds),
  });
  return next ? writeClowderProjectsRegistry(storage, next) : false;
}

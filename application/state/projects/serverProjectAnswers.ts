/**
 * Fork (clowder server, B4): the person's answers about a server project
 * (server-design.md 6.2, 11 С1, С4). Each runs under the round lock (no
 * round of any project meanwhile); the caller runs a manual round after it.
 */

import type { ClowderProjectId } from '../../../domain/clowderProjects';
import { sameServerItemData, serverPayloadItem } from '../../../domain/clowderServer/projectItems';
import type { ItemFieldConflict } from '../../../domain/clowderServer/ruleK';
import type { SyncVaultChannel } from '../../../domain/syncVault';
import { normalizeTeamGroupPath, type TeamSyncLocalData, type TeamSyncPayload } from '../../../domain/teamSync';
import { TeamSyncSkippedError } from '../teamSyncRound';
import { withProjectRoundLock } from './projectLifecycle';
import { createProjectMarksAccess } from './projectOtherDevice';
import { readReleasedHeldItems } from './projectOtherDeviceMarks';
import { readProjectRemovals, writeProjectRemovals, type PendingRemovalNotice } from './projectRemovals';
import { resolveLocalSyncVaultChannel } from './projectSyncChannels';
import { projectTeamSyncStateFor } from './projectTeamSyncState';
import {
  addServerProjectConflicts,
  readServerProjectConflicts,
  removeServerProjectConflict,
  type ServerProjectConflict,
  waitsForOtherDeviceAnswer,
} from './serverProjectConflicts';
import { getServerProjectManager } from './serverProjectManager';
import { ProjectStateWriteError, teamSliceRulesForChannel } from './teamSliceRules';

const busy = (): never => {
  throw new TeamSyncSkippedError('busy');
};

function serverChannel(projectId: ClowderProjectId) {
  const channel = resolveLocalSyncVaultChannel(projectId);
  if (!channel.server) throw new Error('Not a server project');
  return channel;
}

/**
 * С1: the server forgot this project. Its current state becomes this
 * device's mirror and the next round is a union — nothing is removed on
 * either side. «Взять версию сервера» (`takeServer`): this device's own items
 * are asked about (N5), as on a first sync. «Загрузить мою копию»
 * (`uploadMine`, B4 review DL-3): sharing them is confirmed — this device's
 * versions go up over the server's, what only the server has comes here,
 * and only what this device removed itself (its journal, 3.13) is removed
 * on the server.
 */
export function answerServerForgotProject(projectId: ClowderProjectId, choice: 'takeServer' | 'uploadMine'): Promise<void> {
  const channel = serverChannel(projectId);
  return withProjectRoundLock(async () => {
    await getServerProjectManager(channel).adoptServerState();
    const state = projectTeamSyncStateFor(channel);
    const groupPath = state.readConfig().groupPath;
    const current = state.readAgreement();
    state.writeAgreement({
      groupPath,
      agreed: false,
      ...(choice === 'uploadMine' && groupPath ? { mergeConfirmed: true } : {}),
      privateIds: current.groupPath === groupPath ? current.privateIds : { hosts: [], snippets: [] },
      renamedFrom: null,
    });
  }, busy);
}

/**
 * B5, «Только просмотр» — «Вернуть версию сервера»: this device's edits of
 * the project cannot go to the server (the role is the server's). The
 * agreement stops being agreed (and confirmed), so the next round — run with
 * «Взять версию проекта» (`teamTake`) — puts the server's version over the
 * changed items here; nothing is removed, a new item of this device stays
 * and is named (N5).
 */
export function letServerVersionStandHere(projectId: ClowderProjectId): Promise<void> {
  const channel = serverChannel(projectId);
  return withProjectRoundLock(async () => {
    const state = projectTeamSyncStateFor(channel);
    const current = state.readAgreement();
    if (!current.groupPath) return;
    // RD-4: this device's removals in the project (3.13) that never reached the server cannot go
    // either: they leave the journal, and the undo of their cascade is taken back by the round;
    // the server's version comes back.
    const removals = readProjectRemovals(channel.id);
    if (!removals.writable) throw new ProjectStateWriteError('journal');
    const unsent = removals.entries.filter((entry) => !entry.pushed);
    if (unsent.length > 0) {
      const credential = new Set(['keys', 'identities', 'proxyProfiles']);
      const notices: PendingRemovalNotice[] = [
        ...removals.notices,
        ...unsent.filter((entry) => credential.has(entry.kind)).map((entry) => ({
          what: 'returnedReadOnly' as const,
          kind: entry.kind as PendingRemovalNotice['kind'],
          id: entry.id,
          label: entry.label ?? entry.id,
          ...(Array.isArray(entry.unlinked) && entry.unlinked.length > 0 ? { unlinked: entry.unlinked as PendingRemovalNotice['unlinked'] } : {}),
        })),
      ];
      if (!writeProjectRemovals(channel.id, removals.entries.filter((entry) => entry.pushed), Date.now(), notices)) {
        throw new ProjectStateWriteError('journal');
      }
    }
    state.writeAgreement({ ...current, agreed: false, mergeConfirmed: false });
  }, busy);
}

/**
 * What «Оставить мою» / «Взять версию сервера» did: 'held', 'heldClosed' and
 * 'refused' send nothing and keep the card. 'heldClosed' (B5 review M2): the
 * version came from another device of yours and its question 3.22 closed by
 * itself (a stale personal merge undone) — the person types the value here,
 * or takes the server's version.
 */
export type ServerConflictAnswer = 'done' | 'changed' | 'held' | 'heldClosed' | 'refused';

const ENTITY_COLLECTIONS = new Set(['hosts', 'keys', 'identities', 'proxyProfiles', 'snippets']);

/** The slice with `item` in place of the item (collection, key). */
function withItemIn(slice: TeamSyncPayload, collection: string, key: string, item: unknown): TeamSyncPayload {
  if (collection === 'groupConfigs') {
    return { ...slice, groupConfigs: slice.groupConfigs.map((config) => (normalizeTeamGroupPath(config.path) === key ? item as typeof config : config)) };
  }
  if (!ENTITY_COLLECTIONS.has(collection)) return slice;
  const items = (slice[collection as keyof TeamSyncPayload] ?? []) as Array<{ id?: unknown }>;
  return { ...slice, [collection]: items.map((entry) => (entry?.id === key ? item : entry)) } as TeamSyncPayload;
}

const fieldOf = (item: unknown, field: string): unknown =>
  (item && typeof item === 'object' ? (item as Record<string, unknown>)[field] : undefined);

/**
 * «Оставить мою» through the round's own checks (B4 review LEAK-2, DL-4):
 * the item as the project's slice here has it now (gone, or removed in the
 * project by this device — 3.13: nothing goes, the card goes), held by a
 * mark 3.22 or kept from an item one held and not answered yet (that answer
 * first, fix F1), its references (3.6 п. 6), then the manager's last line
 * and the server's current version.
 */
async function keepMine(channel: SyncVaultChannel, conflict: ItemFieldConflict, data: TeamSyncLocalData): Promise<ServerConflictAnswer> {
  const groupPath = projectTeamSyncStateFor(channel).readConfig().groupPath;
  if (!groupPath) throw new Error('Team group is not configured');
  const rules = teamSliceRulesForChannel(channel);
  const slice = rules.slice(data, groupPath);
    const current = serverPayloadItem(slice, conflict.collection, conflict.key);
    const same = (entry: { kind: string; id: string }) => entry.kind === conflict.collection && entry.id === conflict.key;
    if (readProjectRemovals(channel.id).entries.some(same)) return 'done';
    const removedInProject = Boolean((conflict as ServerProjectConflict).removedInProject);
    if (current === undefined && (!removedInProject || conflict.held)) return 'done';
    const marks = createProjectMarksAccess(channel.id as ClowderProjectId).read();
    if (!marks.writable) throw new ProjectStateWriteError('marks');
    if (marks.marks.some((mark) => mark.what !== 'removed' && same(mark))) return 'held';
    // Fix (clowder server, F1): as stored now (a round may have let it go since the card was shown).
    const stored = (await readServerProjectConflicts(channel.id)).find((item) => same({ kind: item.collection, id: item.key }) && Boolean(item.held) === Boolean(conflict.held));
    if (waitsForOtherDeviceAnswer(stored ?? conflict, readReleasedHeldItems(channel.id).get(`${conflict.collection}:${conflict.key}`))) return 'heldClosed';
    const foreign = (item: unknown): boolean => {
      const nextSlice = current === undefined
        ? { ...slice, [conflict.collection]: [...((slice[conflict.collection as keyof TeamSyncPayload] ?? []) as unknown[]), item] } as TeamSyncPayload
        : withItemIn(slice, conflict.collection, conflict.key, item);
      const references = rules.crossSpace(nextSlice, data);
      return Boolean(references && references.foreign.length + references.recognizedCopies.length > 0);
    };
    const manager = getServerProjectManager(channel);
    const outcome = await manager.sendKeptFields(conflict, { current: current ?? conflict.remote, foreign });
  if (outcome === 'sent' || outcome === 'dropped') return 'done';
  if (outcome === 'refused') return 'refused';
  // 'changed': asked again against the server's version as this device last pulled it.
  const server = await manager.serverVersion(conflict.collection, conflict.key);
  if (!server) return 'changed';
  const fields = conflict.fields.filter((field) => !sameServerItemData(fieldOf(conflict.local, field), fieldOf(server, field)));
  if (fields.length === 0) return 'done';
  // B5 review (recheck 3, P1): asked again in its own slot — a card of the other device's version stays one
  // (never over this device's own card of the item), and keeps the time it was kept: its question 3.22 is
  // answered already, it does not wait again.
  const asked = (stored ?? conflict) as ItemFieldConflict & { at?: number; heldEpoch?: number };
  const again = { ...conflict, remote: server, fields, ...(asked.held && typeof asked.heldEpoch === 'number' ? { heldEpoch: asked.heldEpoch } : {}) };
  await addServerProjectConflicts(channel.id, [again], asked.held ? asked.at ?? Date.now() : Date.now(), { replacing: conflict });
  return 'changed';
}

/**
 * Rule K: «Оставить мою» sends this device's values of the clashing fields
 * (the next round brings them into the vault); «Взять версию сервера»
 * keeps what the vault already has. Either way the kept version goes —
 * unless the item changed on the server again ('changed': answer again),
 * a mark 3.22 holds it ('held') or the version may not go to the project
 * ('refused'). `getLocalData`: this window's vault.
 */
export function answerServerConflict(
  projectId: ClowderProjectId,
  conflict: ItemFieldConflict,
  choice: 'keepMine' | 'takeServer',
  getLocalData: () => TeamSyncLocalData,
): Promise<ServerConflictAnswer> {
  const channel = serverChannel(projectId);
  return withProjectRoundLock(async () => {
    // RD-3: the answer is about the card as shown — a round since may have merged a newer clash into
    // the slot or replaced it; then nothing is sent or removed and the person answers the stored card.
    const stored = (await readServerProjectConflicts(projectId)).find((item) =>
      item.collection === conflict.collection && item.key === conflict.key && Boolean(item.held) === Boolean(conflict.held));
    if (!stored) return 'done';
    const sameFields = stored.fields.length === conflict.fields.length && stored.fields.every((field) => conflict.fields.includes(field));
    if (!sameFields || !sameServerItemData(stored.local, conflict.local) || !sameServerItemData(stored.remote, conflict.remote)) return 'changed';
    if (choice === 'keepMine') {
      const outcome = await keepMine(channel, stored, getLocalData());
      if (outcome !== 'done') return outcome;
    }
    await removeServerProjectConflict(projectId, stored);
    return 'done';
  }, busy);
}

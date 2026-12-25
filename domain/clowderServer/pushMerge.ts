/**
 * Fork (clowder server, B4): an upload the server refused with 409 (a base
 * revision went stale), merged with the server's newer state before the one
 * retry (docs/clowder/server-design.md 6.2, 11). Pure.
 *
 * For every item, against the mirror the upload was planned on (the base):
 * - changed only here: this device's version;
 * - changed only on the server: the server's;
 * - changed on both sides: rule K by fields (ruleK.ts) — a field changed
 *   differently on both sides is a conflict: that field stands at the
 *   server's value (the other fields merged) and this device's version is
 *   handed over to be kept until the person answers;
 * - removed on one side, changed on the other: the edit wins (stage A, 3.13);
 * - a key, identity or proxy profile missing here without its removal is
 *   not a change here (it is never removed by missing);
 * - the empty groups and packages (`paths`): added on either side are kept,
 *   removed on either side go; the project's group itself by rule K.
 */

import type { TeamSyncPayload } from '../teamSync';
import {
  sameServerItemData,
  serverItemsOfPayload,
  serverItemSlot,
  serverProjectFile,
  type ServerItemKind,
  type ServerMirror,
  type ServerMirrorItem,
  type ServerPathsData,
  type ServerRemovalRecord,
} from './projectItems';
import { mergeItemFields, type ItemFieldConflict } from './ruleK';

const CREDENTIAL_KINDS = new Set<ServerItemKind>(['keys', 'identities', 'proxyProfiles']);

const liveData = (item: ServerMirrorItem | undefined): unknown => (item && !item.deleted ? item.data : undefined);

/** Three-way merge of a path list: what either side added stays, what either side removed goes. */
function mergePathList(base: readonly string[], local: readonly string[], remote: readonly string[]): string[] {
  const b = new Set(base);
  const l = new Set(local);
  const r = new Set(remote);
  const out = new Set<string>();
  for (const path of [...l, ...r]) {
    const removedHere = b.has(path) && !l.has(path);
    const removedThere = b.has(path) && !r.has(path);
    if (!removedHere && !removedThere) out.add(path);
  }
  return [...out].sort();
}

function mergePaths(base: ServerPathsData | undefined, local: ServerPathsData, remote: ServerPathsData): ServerPathsData | null {
  if (local.teamGroupPath !== remote.teamGroupPath
    && local.teamGroupPath !== base?.teamGroupPath && remote.teamGroupPath !== base?.teamGroupPath) {
    return null;
  }
  return {
    teamGroupPath: local.teamGroupPath === base?.teamGroupPath ? remote.teamGroupPath : local.teamGroupPath,
    customGroups: mergePathList(base?.customGroups ?? [], local.customGroups, remote.customGroups),
    snippetPackages: mergePathList(base?.snippetPackages ?? [], local.snippetPackages, remote.snippetPackages),
  };
}

export interface ServerUploadMerge {
  /** What this device uploads now, as a project file (the retry's plan is made from it against `remote`). */
  payload: TeamSyncPayload;
  /** Items left at the server's version until the person answers (rule K). */
  conflicts: ItemFieldConflict[];
}

export function mergeServerUpload(input: {
  outgoing: TeamSyncPayload;
  base: ServerMirror;
  remote: ServerMirror;
  removals?: readonly ServerRemovalRecord[];
  uid?: string;
}): ServerUploadMerge {
  const { base, remote } = input;
  const local = new Map(serverItemsOfPayload(input.outgoing).map((item) => [serverItemSlot(item.kind, item.key), item]));
  const removing = new Set((input.removals ?? []).map((record) => serverItemSlot(record.kind as ServerItemKind, record.id)));
  const conflicts: ItemFieldConflict[] = [];
  const merged: Record<string, ServerMirrorItem> = {};
  const slots = new Set([...local.keys(), ...Object.keys(base.items), ...Object.keys(remote.items)]);
  for (const slot of slots) {
    const known = remote.items[slot] ?? base.items[slot];
    const kind = (local.get(slot)?.kind ?? known?.kind) as ServerItemKind;
    const key = local.get(slot)?.key ?? known?.key ?? '';
    const b = liveData(base.items[slot]);
    const r = liveData(remote.items[slot]);
    let l = local.get(slot)?.data;
    if (l === undefined && CREDENTIAL_KINDS.has(kind) && !removing.has(slot)) l = b;
    const changedHere = !sameServerItemData(l, b);
    const changedThere = !sameServerItemData(r, b);
    let value: unknown;
    if (!changedHere) value = r;
    else if (!changedThere) value = l;
    else if (l === undefined) value = r; // removed here, changed there: the edit wins
    else if (r === undefined) value = l; // changed here, removed there: the edit wins
    else if (kind === 'paths') {
      const paths = mergePaths(b as ServerPathsData | undefined, l as ServerPathsData, r as ServerPathsData);
      if (paths) value = paths;
      else {
        conflicts.push({ collection: kind, key, base: b, local: l, remote: r, fields: ['teamGroupPath'] });
        value = r;
      }
    } else {
      const fields = mergeItemFields((b ?? {}) as object, l as object, r as object);
      if (fields.status === 'conflict') conflicts.push({ collection: kind, key, base: b, local: l, remote: r, fields: fields.fields });
      value = fields.item;
    }
    if (value !== undefined) {
      merged[slot] = { kind, key, revision: remote.items[slot]?.revision ?? 0, deleted: false, data: value, authorId: '', updatedAt: 0 };
    } else if (remote.items[slot]?.deleted) {
      merged[slot] = remote.items[slot];
    }
  }
  const payload = serverProjectFile({ ...remote, items: merged }, { uid: input.uid ?? '' });
  return {
    payload: payload ?? { ...input.outgoing, hosts: [], keys: [], identities: [], proxyProfiles: [], snippets: [], groupConfigs: [], customGroups: [], snippetPackages: [] },
    conflicts,
  };
}

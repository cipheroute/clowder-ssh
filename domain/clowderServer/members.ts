/**
 * Fork (clowder server, B5): the members, invites and key changes of a
 * server project as the renderer sees them (docs/clowder/server-design.md
 * 5.3, 5.4, 7). The main process checks every member's binding and signs
 * the key hand-overs; here are the public shapes and pure helpers.
 */
import type { ClowderServerProjectRole } from './accounts';

/** A member of a server project (no public keys). */
export interface ClowderServerMemberView {
  accountId: string;
  username: string;
  displayName: string;
  role: ClowderServerProjectRole;
  addedAt: number;
  hasCurrentKey: boolean;
  /** The member's binding names the keys the server lists: the next key reaches them. */
  bound: boolean;
  /** Of the member's public keys, compared by people (5.2). */
  fingerprint: string;
  /** CR-1: this device's pin state for this member's keys. */
  pinStatus?: 'new' | 'pinned' | 'changed' | 'unbound';
  /** CR-1: when `pinStatus === 'changed'`, the fingerprint this device previously pinned. */
  pinnedFingerprint?: string;
  me: boolean;
}

export interface ClowderServerMembersView {
  /** This account's role. */
  role: ClowderServerProjectRole;
  /** The owners of the current key as this device trusts them (account ids). */
  owners: string[];
  members: ClowderServerMemberView[];
  keyVersion: number;
  membersEpoch: number;
  /** A member left or was removed: the key must change (an owner does it). */
  rotationPending: boolean;
  /** A member lost a device or recovered the account: a key change is offered. */
  rotationSuggested: boolean;
  /** Local flag (RD-1): this device removed a member and the key has not changed above that version yet. */
  rotationOwed?: boolean;
}

export interface ClowderServerInviteView {
  id: string;
  role: ClowderServerProjectRole;
  createdBy: string;
  keyVersion: number;
  createdAt: number;
  expiresAt: number;
  /** pending, used, expired, revoked, stale (made under an older key). */
  status: string;
  usedBy: string;
}

/** A key change: who got key N+1, and who did not (no binding that checks). */
export interface ClowderServerRotation {
  keyVersion: number;
  recipients: Array<{ accountId: string; username: string; displayName: string }>;
  skipped: Array<{ accountId: string; username: string; displayName: string }>;
}

/** The window event of a project this device let go because the server removed this account (detail: projectId, name). */
export const SERVER_PROJECT_REMOVED_EVENT = 'clowder:server-project-removed';

/** The name a person sees for a member. */
export const memberLabel = (member: Pick<ClowderServerMemberView, 'displayName' | 'username'>): string =>
  member.displayName.trim() || member.username;

/** The members who get the next key (their binding checks), this account aside. */
export const nextKeyRecipients = (members: readonly ClowderServerMemberView[], removing?: string): ClowderServerMemberView[] =>
  members.filter((member) => !member.me && member.bound && member.accountId !== removing);

/** What the person confirms for a key change (B5 review T1/W3): the recipients as the page shows them. */
export const confirmedRecipients = (members: readonly ClowderServerMemberView[], removing?: string): Array<{ accountId: string; fingerprint: string }> =>
  nextKeyRecipients(members, removing).map((member) => ({ accountId: member.accountId, fingerprint: member.fingerprint }));

/** True when the current key names this account an owner: only such an owner changes the key (and removes members). */
export const keyNamesMe = (view: Pick<ClowderServerMembersView, 'members' | 'owners'>): boolean =>
  view.members.some((member) => member.me && view.owners.includes(member.accountId));

/**
 * B5 review (W2/U1): owners the current key still names who are no owners by
 * role any more (a key change after their demotion failed) — the next key
 * change leaves them out.
 */
export const keyOwnersNoMore = (view: Pick<ClowderServerMembersView, 'members' | 'owners'>): string[] =>
  view.owners.filter((id) => !view.members.some((member) => member.accountId === id && member.role === 'owner'));

/**
 * Owners by role the current key does not name (a key change after their
 * promotion failed, or a role only the server claims, B5 review T2): the
 * person names them in the key on purpose («Назвать в ключе»), one by one.
 */
export const ownersNotInKey = (view: Pick<ClowderServerMembersView, 'members' | 'owners'>): ClowderServerMemberView[] =>
  view.owners.length === 0 ? [] : view.members.filter((member) => !member.me && member.role === 'owner' && !view.owners.includes(member.accountId));

/**
 * True when this account may leave: not the last owner (the server refuses
 * that: last_owner), nor — with other members — the last owner the key
 * names (B5 review U5: no one could change the key after it).
 */
export function mayLeaveServerProject(view: Pick<ClowderServerMembersView, 'role' | 'members' | 'owners'>): boolean {
  if (view.role !== 'owner') return true;
  if (view.members.filter((member) => member.role === 'owner').length < 2) return false;
  if (!keyNamesMe(view)) return true;
  return view.members.some((member) => !member.me && member.role === 'owner' && view.owners.includes(member.accountId));
}

/** MB-10: sole member of a project — no one else is on the server, so they may remove the project from this device. */
export const isSoleMember = (view: Pick<ClowderServerMembersView, 'members'>): boolean =>
  view.members.length === 1 && view.members[0]?.me === true;

/** UI-1: true when changing `member`'s role to `role` changes the key's owners (same condition as `clowderServerBridge.cjs`). */
export function roleChangeChangesKey(
  view: Pick<ClowderServerMembersView, 'owners'>,
  member: Pick<ClowderServerMemberView, 'accountId' | 'role'>,
  role: ClowderServerProjectRole,
): boolean {
  const unnamed = role === 'owner' && !view.owners.includes(member.accountId);
  return (member.role === 'owner') !== (role === 'owner') || unnamed;
}

/** UI-1: the owners the next key will name after changing `memberId`'s role to `role`. */
export function nextKeyOwners(
  view: Pick<ClowderServerMembersView, 'members' | 'owners'>,
  memberId: string,
  role: ClowderServerProjectRole,
): ClowderServerMemberView[] {
  return view.members.filter((m) => (
    m.accountId === memberId ? role === 'owner' : (m.role === 'owner' && view.owners.includes(m.accountId))
  ));
}

/** An item of the project that carries a password or a key (5.4 п. 4), by name. */
export interface SecretItem {
  kind: 'hosts' | 'keys' | 'identities' | 'proxyProfiles' | 'groupConfigs';
  id: string;
  label: string;
}

const filled = (value: unknown): boolean => typeof value === 'string' && value.length > 0;
const record = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
const listOf = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.map(record) : []);
const labelOf = (item: Record<string, unknown>, fallback: string): string => {
  for (const field of ['label', 'name', 'hostname', 'path', 'username']) {
    if (filled(item[field])) return String(item[field]);
  }
  return fallback;
};

/**
 * The items of a project slice with a secret a member who saw them may still
 * know: a host's or a group's password (SSH or Telnet, also of its proxy), a key's private
 * key or passphrase, an identity's password, a proxy profile's password.
 * «Смените секреты»: these are to be changed on the servers themselves.
 */
export function secretItemsOf(slice: {
  hosts?: unknown; keys?: unknown; identities?: unknown; proxyProfiles?: unknown; groupConfigs?: unknown;
}): SecretItem[] {
  const out: SecretItem[] = [];
  const add = (kind: SecretItem['kind'], item: Record<string, unknown>, id: unknown) => {
    if (typeof id === 'string' && id) out.push({ kind, id, label: labelOf(item, id) });
  };
  for (const host of listOf(slice.hosts)) {
    if (filled(host.password) || filled(host.telnetPassword) || filled(record(host.proxyConfig).password)) add('hosts', host, host.id);
  }
  for (const key of listOf(slice.keys)) {
    if (filled(key.privateKey) || filled(key.passphrase)) add('keys', key, key.id);
  }
  for (const identity of listOf(slice.identities)) {
    if (filled(identity.password)) add('identities', identity, identity.id);
  }
  for (const profile of listOf(slice.proxyProfiles)) {
    if (filled(record(profile.config).password)) add('proxyProfiles', profile, profile.id);
  }
  for (const config of listOf(slice.groupConfigs)) {
    if (filled(config.password) || filled(config.telnetPassword) || filled(record(config.proxyConfig).password)) add('groupConfigs', config, config.path);
  }
  return out;
}

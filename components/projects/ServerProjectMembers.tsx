/**
 * Fork (clowder server, B5): who is in a server project and what an owner
 * does about it (docs/clowder/server-design.md 5.3, 5.4, 7) — under the
 * project's page (`ServerProjectSettings`).
 *
 * - «Участники»: name, role, the fingerprint of their keys; whether they hold
 *   the current key and whether the next one reaches them (their binding
 *   checks). An owner changes roles and removes members: access ends at once
 *   on the server, then the key changes («Новый ключ получат: …»).
 * - «Сменить ключ проекта»: a member left (the server marks the project) or
 *   lost a device (the server suggests it).
 * - «Смените секреты»: after a removal, the project's items with passwords
 *   and keys — what the member saw is theirs; only a change on the servers
 *   themselves closes it.
 * - «Пригласить»: an owner makes a code (shown once) for a role; the open
 *   invites, with «Отозвать».
 * - «Покинуть проект»: everything stays here as personal (3.17).
 */
import { Copy, KeyRound, LogOut, Trash2, UserPlus } from 'lucide-react';
import React, { useCallback, useEffect, useState } from 'react';

import type { SyncableVaultData } from '../../application/syncPayload';
import {
  changeServerMemberRole,
  createServerInvite,
  dismissSecretsToChange,
  leaveServerProject,
  type LeaveProjectVaultAccess,
  leaveServerProjectHere,
  letRemovedMemberBack,
  listServerInvites,
  loadServerMembers,
  projectSecretItems,
  readSecretsToChange,
  removeServerMember,
  revokeServerInvite,
  rotateServerProjectKey,
  trustServerMemberKey,
  type MembersChange,
  type SecretsToChange,
} from '../../application/state/clowderServer/serverMembers';
import type { ClowderProjectId } from '../../domain/clowderProjects';
import { serverErrorMessageKey, type ClowderServerError, type ClowderServerProjectRole } from '../../domain/clowderServer/accounts';
import {
  confirmedRecipients,
  isSoleMember,
  keyNamesMe,
  keyOwnersNoMore,
  mayLeaveServerProject,
  memberLabel,
  nextKeyOwners,
  nextKeyRecipients,
  ownersNotInKey,
  roleChangeChangesKey,
  type ClowderServerInviteView,
  type ClowderServerMembersView,
  type ClowderServerMemberView,
  type ClowderServerRotation,
  type SecretItem,
} from '../../domain/clowderServer/members';
import type { TeamSyncLocalData } from '../../domain/teamSync';
import type { Translate } from '../cloud-sync/TeamSyncSections';
import { SettingsSection } from '../settings/settings-ui';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Textarea } from '../ui/textarea';
import { toast } from '../ui/toast';

const ROLES: ClowderServerProjectRole[] = ['owner', 'editor', 'viewer'];
/** B5 review (U5): an owner comes only by «владелец» in the list of members — that changes the key to name them. */
const INVITE_ROLES: ClowderServerProjectRole[] = ['editor', 'viewer'];
const WRAP_SM_BUTTON = 'h-auto min-h-8 max-w-full whitespace-normal py-1 text-center [overflow-wrap:anywhere]';

const names = (list: ReadonlyArray<{ displayName: string; username: string }>): string =>
  list.map((member) => memberLabel(member)).join(', ');

/** What a key change did, in words (toast). */
function rotationMessage(t: Translate, rotated: ClowderServerRotation): string {
  const got = rotated.recipients.length > 0 ? names(rotated.recipients) : t('clowderServer.rotation.onlyYou');
  return rotated.skipped.length > 0
    ? t('clowderServer.rotation.doneSkipped', { recipients: got, skipped: names(rotated.skipped) })
    : t('clowderServer.rotation.done', { recipients: got });
}

const errorParams = (error?: ClowderServerError) => (
  error?.member ? {
    member: error.member,
    expected: error.expectedFingerprint ?? '',
    actual: error.actualFingerprint ?? '',
  } : undefined
);

const pinBadgeText = (t: Translate, member: Pick<ClowderServerMemberView, 'pinStatus'>): string =>
  member.pinStatus === 'new' ? t('clowderServer.members.pinNew')
    : member.pinStatus === 'changed' ? t('clowderServer.members.pinChanged')
      : '';

const recipientLines = (t: Translate, list: readonly ClowderServerMemberView[]): string =>
  list.map((member) => {
    const note = pinBadgeText(t, member);
    return `${memberLabel(member)} — ${member.fingerprint}${note ? ` (${note})` : ''}`;
  }).join('\n');

/** A change of the members and the key change after it (UI-10, UI-2). */
function tellMembersChange(
  t: Translate,
  change: MembersChange,
  opts: { after: 'remove' | 'promote' | 'demote'; noticeShown: boolean },
): void {
  if (change.rotated) {
    toast.success(rotationMessage(t, change.rotated));
    return;
  }
  if (!change.rotateError) return;
  const reason = t(serverErrorMessageKey(change.rotateError.code), errorParams(change.rotateError));
  if (opts.after === 'remove') {
    toast.warning(t(opts.noticeShown ? 'clowderServer.rotation.failedAfterRemoved' : 'clowderServer.rotation.failedAfterRemovedNoBtn', { reason }));
  } else if (opts.after === 'promote') {
    toast.warning(t('clowderServer.rotation.failedAfterPromote', { reason }));
  } else {
    toast.warning(t(opts.noticeShown ? 'clowderServer.rotation.failedAfter' : 'clowderServer.rotation.failedAfterNoBtn', { reason }));
  }
}

const labelsOf = (view: ClowderServerMembersView, ids: readonly string[]): string =>
  view.members.filter((member) => ids.includes(member.accountId)).map((member) => memberLabel(member)).join(', ');

/** «Сменить ключ проекта»: why, and who gets the new key (with fingerprints and pin badges). */
export const ServerRotationNotice: React.FC<{
  t: Translate;
  view: ClowderServerMembersView;
  busy: boolean;
  pendingSecrets?: readonly SecretItem[];
  onRotate: () => void;
}> = ({ t, view, busy, pendingSecrets, onRotate }) => {
  const recipients = nextKeyRecipients(view.members);
  const skipped = view.members.filter((member) => !member.me && !member.bound);
  const noMore = keyOwnersNoMore(view);
  const why = (view.rotationPending || view.rotationOwed) ? 'clowderServer.rotation.pending' : view.rotationSuggested ? 'clowderServer.rotation.suggested' : 'clowderServer.rotation.owners';
  return (
    <div role="status" className="min-w-0 space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm [overflow-wrap:anywhere]" data-server-rotation>
      <p className="min-w-0 [overflow-wrap:anywhere]">{t(why, { owners: labelsOf(view, noMore) })}</p>
      <div className="min-w-0 space-y-1 text-xs text-muted-foreground">
        <p className="min-w-0 [overflow-wrap:anywhere]">{t('clowderServer.rotation.recipients', { recipients: recipients.length > 0 ? names(recipients) : t('clowderServer.rotation.onlyYou') })}</p>
        {recipients.length > 0 ? (
          <ul className="space-y-0.5 pl-3">
            {recipients.map((member) => {
              const badge = pinBadgeText(t, member);
              return (
                <li key={member.accountId} className="min-w-0 [overflow-wrap:anywhere]">
                  <span>{memberLabel(member)}</span>
                  {' · '}
                  <span className="font-mono">{member.fingerprint}</span>
                  {badge ? (
                    <span
                      data-pin-status={member.pinStatus}
                      className={member.pinStatus === 'changed' ? 'ml-1.5 font-medium text-red-600 dark:text-red-400' : 'ml-1.5 text-amber-700 dark:text-amber-300'}
                    >
                      {badge}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
        {skipped.length > 0 ? <p className="min-w-0 [overflow-wrap:anywhere]">{t('clowderServer.rotation.skipped', { skipped: names(skipped) })}</p> : null}
      </div>
      {view.rotationPending && pendingSecrets && pendingSecrets.length > 0 ? (
        <div className="space-y-1 text-xs">
          <div className="font-medium">{t('clowderServer.rotation.pendingSecretsTitle')}</div>
          <ul className="list-disc space-y-0.5 pl-5">
            {pendingSecrets.map((item) => (
              <li key={`${item.kind}:${item.id}`} className="min-w-0 [overflow-wrap:anywhere]">
                {item.label}
                <span className="ml-2 text-muted-foreground">{t(`clowderServer.conflicts.kind.${item.kind}`)}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <Button size="sm" variant="outline" className={`gap-1.5 ${WRAP_SM_BUTTON}`} disabled={busy} onClick={onRotate}>
        <KeyRound size={14} className="shrink-0" />
        {t('clowderServer.rotation.rotate')}
      </Button>
    </div>
  );
};

/** «Смените секреты»: the project's items with passwords and keys a removed member saw. */
export const ServerSecretsToChange: React.FC<{ t: Translate; secrets: SecretsToChange; keyNotRotated?: boolean; rotateFailed?: boolean; onDone: () => void }> = ({ t, secrets, keyNotRotated, rotateFailed, onDone }) => (
  <div className="min-w-0 space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm" data-server-secrets>
    <div className="font-medium [overflow-wrap:anywhere]">{t('clowderServer.secrets.title')}</div>
    <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">{t('clowderServer.secrets.desc', { members: secrets.removed.join(', ') })}</p>
    {keyNotRotated ? (
      <p className="min-w-0 text-xs text-amber-700 dark:text-amber-300 [overflow-wrap:anywhere]" data-server-secrets-unrotated>
        {t('clowderServer.secrets.keyNotRotated')}
      </p>
    ) : rotateFailed ? (
      <p className="min-w-0 text-xs font-medium text-amber-800 dark:text-amber-200 [overflow-wrap:anywhere]">{t('clowderServer.secrets.keyNotChanged')}</p>
    ) : null}
    {secrets.incomplete ? (
      <p className="min-w-0 text-xs text-amber-700 dark:text-amber-300 [overflow-wrap:anywhere]" data-server-secrets-incomplete>
        {t('clowderServer.secrets.incomplete')}
      </p>
    ) : null}
    {secrets.items.length > 0 ? (
      <ul className="list-disc space-y-0.5 pl-5">
        {secrets.items.map((item) => (
          <li key={`${item.kind}:${item.id}`} className="min-w-0 [overflow-wrap:anywhere]" data-secret-item={`${item.kind}:${item.id}`}>
            {item.label}
            <span className="ml-2 text-xs text-muted-foreground">{t(`clowderServer.conflicts.kind.${item.kind}`)}</span>
          </li>
        ))}
      </ul>
    ) : (
      <p className="text-xs [overflow-wrap:anywhere]">{t('clowderServer.secrets.none')}</p>
    )}
    <Button size="sm" variant="outline" className={WRAP_SM_BUTTON} onClick={onDone}>{t('clowderServer.secrets.done')}</Button>
  </div>
);

/**
 * One member: name, role (an owner the key names changes it), keys;
 * «Удалить»; an owner by role the key does not name — «Назвать в ключе».
 */
const MemberRow: React.FC<{
  t: Translate;
  member: ClowderServerMemberView;
  owner: boolean;
  /** An owner by role the current key does not name (B5 review T2). */
  notInKey: boolean;
  busy: boolean;
  onRole: (role: ClowderServerProjectRole) => void;
  onRemove: () => void;
  onTrustKey: () => void;
}> = ({ t, member, owner, notInKey, busy, onRole, onRemove, onTrustKey }) => {
  const badge = pinBadgeText(t, member);
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2 text-sm" data-server-member={member.accountId}>
      <div className="min-w-0 flex-1">
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <span className="font-medium">{memberLabel(member)}</span>
          <span className="ml-1 text-xs text-muted-foreground">@{member.username}</span>
          {member.me ? <span className="ml-2 text-xs text-muted-foreground">{t('clowderServer.members.you')}</span> : null}
        </div>
        <div className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
          <span className="font-mono">{member.fingerprint}</span>
          {badge ? (
            <span
              data-pin-status={member.pinStatus}
              className={member.pinStatus === 'changed' ? 'ml-2 font-medium text-red-600 dark:text-red-400' : 'ml-2 text-amber-700 dark:text-amber-300'}
            >
              {badge}
            </span>
          ) : null}
          {member.pinStatus === 'changed' && member.pinnedFingerprint ? (
            <span className="ml-2 font-mono text-red-600 dark:text-red-400">
              {t('clowderServer.members.pinnedFingerprint', { fingerprint: member.pinnedFingerprint })}
            </span>
          ) : null}
          {!member.hasCurrentKey ? <span className="ml-2 text-amber-700 dark:text-amber-300">{t('clowderServer.members.noKey')}</span> : null}
          {member.hasCurrentKey && !member.bound && !member.me ? (
            <span className="ml-2 text-amber-700 dark:text-amber-300">{t('clowderServer.members.unbound')}</span>
          ) : null}
          {notInKey ? <span className="ml-2 text-amber-700 dark:text-amber-300">{t('clowderServer.members.notInKey')}</span> : null}
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {owner && !member.me && member.pinStatus === 'changed' && member.fingerprint ? (
          <Button size="sm" variant="outline" className={WRAP_SM_BUTTON} disabled={busy} onClick={onTrustKey}>
            {t('clowderServer.members.trustKey')}
          </Button>
        ) : null}
        {owner && notInKey && member.bound ? (
          <Button size="sm" variant="outline" className={WRAP_SM_BUTTON} disabled={busy} onClick={() => onRole('owner')}>
            {t('clowderServer.members.nameInKey')}
          </Button>
        ) : null}
        {owner && !member.me ? (
          <>
            <Select value={member.role} disabled={busy} onValueChange={(value) => onRole(value as ClowderServerProjectRole)}>
              <SelectTrigger className="h-8 w-[150px] max-w-full" aria-label={t('clowderServer.members.role')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ROLES.map((role) => <SelectItem key={role} value={role}>{t(`clowderServer.role.${role}`)}</SelectItem>)}
              </SelectContent>
            </Select>
            <Button size="sm" variant="ghost" className={`${WRAP_SM_BUTTON} gap-1 text-red-600 dark:text-red-400`} disabled={busy} onClick={onRemove}>
              <Trash2 size={14} className="shrink-0" />
              {t('clowderServer.members.remove')}
            </Button>
          </>
        ) : (
          <span className="text-xs text-muted-foreground">{t(`clowderServer.role.${member.role}`)}</span>
        )}
      </div>
    </li>
  );
};

/** The code of a new invite, shown once. */
const InviteCodeDialog: React.FC<{ t: Translate; code: string | null; onClose: () => void }> = ({ t, code, onClose }) => {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code ?? '');
      toast.success(t('clowderServer.invites.copied'));
    } catch {
      toast.error(t('clowderServer.error.unknown'));
    }
  };
  return (
    <Dialog open={code !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] max-h-[85vh] overflow-y-auto sm:max-w-[520px] z-[70]">
        <DialogHeader className="min-w-0">
          <DialogTitle className="[overflow-wrap:anywhere]">{t('clowderServer.invites.codeTitle')}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">{t('clowderServer.invites.codeDesc')}</DialogDescription>
        </DialogHeader>
        <Textarea readOnly rows={4} value={code ?? ''} spellCheck={false} className="min-w-0 font-mono text-xs" data-server-invite-code />
        <DialogFooter className="flex-wrap gap-2">
          <Button variant="outline" className={`gap-1.5 ${WRAP_SM_BUTTON}`} onClick={() => void copy()}>
            <Copy size={14} className="shrink-0" />
            {t('clowderServer.invites.copy')}
          </Button>
          <Button className={WRAP_SM_BUTTON} onClick={onClose}>{t('clowderServer.invites.close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

/** Invites of the project (an owner): a new one for a role, the open ones with «Отозвать». */
const InvitesSection: React.FC<{
  t: Translate;
  invites: readonly ClowderServerInviteView[];
  busy: boolean;
  onCreate: (role: ClowderServerProjectRole) => void;
  onRevoke: (invite: ClowderServerInviteView) => void;
}> = ({ t, invites, busy, onCreate, onRevoke }) => {
  const [role, setRole] = useState<ClowderServerProjectRole>('editor');
  const shown = invites.filter((invite) => invite.status === 'pending' || invite.status === 'used');
  return (
    <div className="space-y-2" data-server-invites>
      <div className="text-xs font-medium">{t('clowderServer.invites.title')}</div>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={role} disabled={busy} onValueChange={(value) => setRole(value as ClowderServerProjectRole)}>
          <SelectTrigger className="h-8 w-[170px] max-w-full" aria-label={t('clowderServer.members.role')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {INVITE_ROLES.map((item) => <SelectItem key={item} value={item}>{t(`clowderServer.role.${item}`)}</SelectItem>)}
          </SelectContent>
        </Select>
        <Button size="sm" className={`gap-1.5 ${WRAP_SM_BUTTON}`} disabled={busy} onClick={() => onCreate(role)}>
          <UserPlus size={14} className="shrink-0" />
          {t('clowderServer.invites.create')}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t('clowderServer.invites.hint')}</p>
      {shown.length > 0 ? (
        <ul className="space-y-1">
          {shown.map((invite) => (
            <li key={invite.id} className="flex flex-wrap items-center justify-between gap-2 text-xs" data-server-invite={invite.id}>
              <span>
                {t(`clowderServer.role.${invite.role}`)}
                {' · '}
                {invite.status === 'used'
                  ? t('clowderServer.invites.used')
                  : t('clowderServer.invites.until', { time: new Date(invite.expiresAt).toLocaleString() })}
              </span>
              {invite.status === 'pending' ? (
                <Button size="sm" variant="ghost" className="h-auto min-h-7 max-w-full whitespace-normal py-0.5 text-center [overflow-wrap:anywhere]" disabled={busy} onClick={() => onRevoke(invite)}>
                  {t('clowderServer.invites.revoke')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
};

export interface ServerProjectMembersProps {
  t: Translate;
  projectId: ClowderProjectId;
  projectName: string;
  vault: SyncableVaultData;
  /** A round runs, or no session: nothing here goes to the server. */
  disabled: boolean;
  /** This device's edits of the project kept by rule K (they stay as personal copies on «Покинуть проект»). */
  keptCount?: number;
  /** Latest vault read and protected apply for saving kept rule K copies on leave. */
  vaultAccess?: LeaveProjectVaultAccess;
  /** The project left this device. */
  onLeft: () => void;
}

export const ServerProjectMembers: React.FC<ServerProjectMembersProps> = ({ t, projectId, projectName, vault, disabled, keptCount = 0, vaultAccess, onLeft }) => {
  const [view, setView] = useState<ClowderServerMembersView | null>(null);
  const [invites, setInvites] = useState<ClowderServerInviteView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [secrets, setSecrets] = useState<SecretsToChange | null>(() => readSecretsToChange(projectId));
  const [secretsRotateFailed, setSecretsRotateFailed] = useState(false);
  const [removing, setRemoving] = useState<ClowderServerMemberView | null>(null);
  const [trusting, setTrusting] = useState<ClowderServerMemberView | null>(null);
  const [roleConfirm, setRoleConfirm] = useState<{ member: ClowderServerMemberView; role: ClowderServerProjectRole } | null>(null);
  const [revoking, setRevoking] = useState<ClowderServerInviteView | null>(null);
  const [revokedSuggestRotate, setRevokedSuggestRotate] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [removingHere, setRemovingHere] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  // B5 review (T1): removed from this device, listed again by the server — the person says whether they were invited again.
  const [stillListed, setStillListed] = useState<string[]>([]);
  // B5 review (U5): members are managed by an owner the current key names — the key changes after it.
  const owner = view?.role === 'owner' && keyNamesMe(view);

  const load = useCallback(async (fresh = false) => {
    const res = await loadServerMembers(projectId, fresh);
    if (res.ok === false) {
      setError(t(serverErrorMessageKey(res.error.code)));
      return;
    }
    setError(null);
    setView(res);
    if (res.role === 'owner') {
      const listed = await listServerInvites(projectId);
      if (listed.ok) setInvites(listed.invites);
    }
  }, [projectId, t]);
  useEffect(() => {
    if (!disabled) void load();
  }, [disabled, load]);

  const run = useCallback(async (task: () => Promise<void>) => {
    setBusy(true);
    try {
      await task();
    } finally {
      setBusy(false);
    }
    await load(true);
  }, [load]);
  const fail = (error: ClowderServerError | string, accountIds?: string[]): void => {
    const err = typeof error === 'string' ? { code: error } : error;
    if (err.code === 'removed_still_listed' && (err.accountIds?.length || accountIds?.length)) {
      setStillListed(err.accountIds ?? accountIds ?? []);
    }
    toast.error(t(serverErrorMessageKey(err.code), errorParams(err)), t('teamSync.toast.errorTitle'));
  };
  const tell = (change: MembersChange, after: 'remove' | 'promote' | 'demote'): void => {
    if (change.rotateError?.code === 'removed_still_listed' && change.rotateError.accountIds?.length) setStillListed(change.rotateError.accountIds);
    const noticeShown = Boolean(owner && view && (view.rotationPending || view.rotationOwed || view.rotationSuggested || keyOwnersNoMore(view).length > 0 || after === 'remove' || after === 'demote'));
    tellMembersChange(t, change, { after, noticeShown });
  };

  const changeRole = (member: ClowderServerMemberView, role: ClowderServerProjectRole) => run(async () => {
    setRoleConfirm(null);
    if (!view) return;
    const res = await changeServerMemberRole(projectId, member.accountId, role, confirmedRecipients(view.members));
    if (res.ok === false) return fail(res.error);
    toast.success(t('clowderServer.members.roleChanged', { member: memberLabel(member), role: t(`clowderServer.role.${role}`) }));
    tell(res, role === 'owner' ? 'promote' : 'demote');
  });
  const requestRoleChange = (member: ClowderServerMemberView, role: ClowderServerProjectRole) => {
    if (view && roleChangeChangesKey(view, member, role)) setRoleConfirm({ member, role });
    else void changeRole(member, role);
  };
  const remove = (member: ClowderServerMemberView) => run(async () => {
    setRemoving(null);
    if (!view) return;
    const res = await removeServerMember(
      projectId, { accountId: member.accountId, label: memberLabel(member) }, vault as unknown as TeamSyncLocalData,
      confirmedRecipients(view.members, member.accountId),
    );
    setSecrets(readSecretsToChange(projectId));
    if (res.ok === false) return fail(res.error);
    toast.success(t('clowderServer.members.removed', { member: memberLabel(member) }));
    setSecretsRotateFailed(Boolean(res.rotateError));
    tell(res, 'remove');
  });
  const rotate = () => run(async () => {
    if (!view) return;
    const res = await rotateServerProjectKey(projectId, confirmedRecipients(view.members));
    if (res.ok === false) return fail(res.error, res.error.accountIds);
    setStillListed([]);
    setSecretsRotateFailed(false);
    setRevokedSuggestRotate(false);
    toast.success(rotationMessage(t, res.rotated));
  });
  const trustKey = (member: ClowderServerMemberView) => run(async () => {
    setTrusting(null);
    const res = await trustServerMemberKey(projectId, member.accountId, member.fingerprint);
    if (res.ok === false) return fail(res.error);
    toast.success(t('clowderServer.members.keyTrusted', { member: memberLabel(member) }));
  });
  const createInvite = (role: ClowderServerProjectRole) => run(async () => {
    const res = await createServerInvite(projectId, role);
    if (res.ok === false) return fail(res.error);
    setCode(res.code);
  });
  const revoke = (invite: ClowderServerInviteView) => run(async () => {
    setRevoking(null);
    const res = await revokeServerInvite(projectId, invite.id);
    if (res.ok === false) return fail(res.error);
    setRevokedSuggestRotate(true);
  });
  const letBack = () => run(async () => {
    for (const accountId of stillListed) {
      const res = await letRemovedMemberBack(projectId, accountId);
      if (res.ok === false) return fail(res.error);
    }
    setStillListed([]);
  });
  const leave = async () => {
    setBusy(true);
    const res = await leaveServerProject(projectId, { dropKept: keptCount, vault: vaultAccess });
    setBusy(false);
    setLeaving(false);
    if (res.ok === false) return fail(res.error);
    toast.success(t('clowderServer.leave.done', { project: projectName }));
    onLeft();
  };
  const removeHere = async () => {
    setBusy(true);
    const res = await leaveServerProjectHere(projectId, { force: true, vault: vaultAccess });
    setBusy(false);
    setRemovingHere(false);
    if (res.ok === false) {
      toast.error(t(res.reason === 'busy' ? 'clowderServer.removed.busy' : 'clowderServer.removed.failed'), t('teamSync.toast.errorTitle'));
      return;
    }
    toast.success(t('clowderServer.leave.removedHereDone', { project: projectName }));
    onLeft();
  };

  const locked = disabled || busy;
  const recipients = removing && view ? nextKeyRecipients(view.members, removing.accountId) : [];
  const me = view?.members.find((member) => member.me);
  const roleRecipients = roleConfirm && view ? nextKeyRecipients(view.members) : [];
  const roleSkipped = roleConfirm && view ? view.members.filter((m) => !m.me && !m.bound) : [];
  const roleOwners = roleConfirm && view ? nextKeyOwners(view, roleConfirm.member.accountId, roleConfirm.role) : [];
  const rotationShown = Boolean(owner && view && (view.rotationPending || view.rotationOwed || view.rotationSuggested || keyOwnersNoMore(view).length > 0));
  const pendingSecrets = (view?.rotationPending || view?.rotationOwed) && !secrets ? projectSecretItems(projectId, vault as unknown as TeamSyncLocalData) : undefined;
  const soleMember = view ? isSoleMember(view) : false;
  return (
    <SettingsSection title={t('clowderServer.members.title')}>
      {error ? <p className="text-xs text-red-600 dark:text-red-400">{error}</p> : null}
      {secrets ? (
        <ServerSecretsToChange
          t={t}
          secrets={secrets}
          keyNotRotated={Boolean(view?.rotationPending || view?.rotationOwed)}
          rotateFailed={secretsRotateFailed}
          onDone={() => {
            dismissSecretsToChange(projectId);
            setSecrets(null);
            setSecretsRotateFailed(false);
          }}
        />
      ) : null}
      {owner && view && stillListed.length > 0 ? (
        <div role="alert" className="space-y-2 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm" data-server-still-listed>
          <p className="min-w-0 [overflow-wrap:anywhere]">{t('clowderServer.members.stillListed', { members: labelsOf(view, stillListed) || stillListed.join(', ') })}</p>
          <Button size="sm" variant="outline" className={WRAP_SM_BUTTON} disabled={locked} onClick={() => void letBack()}>{t('clowderServer.members.invitedAgain')}</Button>
        </div>
      ) : null}
      {rotationShown && view ? (
        <ServerRotationNotice t={t} view={view} busy={locked} pendingSecrets={pendingSecrets} onRotate={() => void rotate()} />
      ) : null}
      {owner && view && revokedSuggestRotate ? (
        <div role="status" className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm" data-server-revoke-rotate>
          <p className="min-w-0 [overflow-wrap:anywhere]">{t('clowderServer.invites.revokedRotateHint')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" className={`gap-1.5 ${WRAP_SM_BUTTON}`} disabled={locked} onClick={() => void rotate()}>
              <KeyRound size={14} className="shrink-0" />
              {t('clowderServer.rotation.rotate')}
            </Button>
            <Button size="sm" variant="ghost" className={WRAP_SM_BUTTON} onClick={() => setRevokedSuggestRotate(false)}>
              {t('clowderServer.invites.close')}
            </Button>
          </div>
        </div>
      ) : null}
      {view?.role === 'owner' && !keyNamesMe(view) && view.owners.length > 0 ? (
        <p className="text-xs text-muted-foreground" data-server-not-key-owner>
          {t('clowderServer.members.notKeyOwner', { owners: labelsOf(view, view.owners) })}
        </p>
      ) : null}
      {me?.fingerprint ? (
        <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]" data-server-my-fingerprint>
          {t('clowderServer.members.myFingerprint', { fingerprint: me.fingerprint })}
        </p>
      ) : null}
      {view ? (
        <ul className="space-y-1.5" data-server-members>
          {view.members.map((member) => (
            <MemberRow
              key={member.accountId}
              t={t}
              member={member}
              owner={owner}
              notInKey={ownersNotInKey(view).includes(member)}
              busy={locked}
              onRole={(role) => requestRoleChange(member, role)}
              onRemove={() => setRemoving(member)}
              onTrustKey={() => setTrusting(member)}
            />
          ))}
        </ul>
      ) : null}
      {view?.role === 'owner' && view.owners.length > 0 && keyNamesMe(view) ? <InvitesSection t={t} invites={invites} busy={locked} onCreate={(role) => void createInvite(role)} onRevoke={(invite) => setRevoking(invite)} /> : null}
      {view ? (
        <div className="space-y-1">
          {soleMember ? (
            <Button size="sm" variant="outline" className={`gap-1.5 ${WRAP_SM_BUTTON}`} disabled={locked} onClick={() => setRemovingHere(true)}>
              <LogOut size={14} className="shrink-0" />
              {t('clowderServer.leave.removeHereButton')}
            </Button>
          ) : (
            <>
              <Button size="sm" variant="outline" className={`gap-1.5 ${WRAP_SM_BUTTON}`} disabled={locked || !mayLeaveServerProject(view)} onClick={() => setLeaving(true)}>
                <LogOut size={14} className="shrink-0" />
                {t('clowderServer.leave.button')}
              </Button>
              {!mayLeaveServerProject(view) ? (
                <p className="text-xs text-muted-foreground">
                  {t(view.members.filter((member) => member.role === 'owner').length < 2 ? 'clowderServer.leave.lastOwner' : 'clowderServer.leave.lastKeyOwner')}
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      <ConfirmDialog
        open={roleConfirm !== null}
        title={roleConfirm ? t('clowderServer.members.roleConfirmTitle', {
          member: memberLabel(roleConfirm.member),
          role: t(`clowderServer.role.${roleConfirm.role}`),
        }) : ''}
        message={roleConfirm ? [
          t('clowderServer.members.roleConfirmDesc', {
            member: memberLabel(roleConfirm.member),
            role: t(`clowderServer.role.${roleConfirm.role}`),
            recipients: roleRecipients.length > 0 ? names(roleRecipients) : t('clowderServer.rotation.onlyYou'),
            owners: roleOwners.length > 0 ? names(roleOwners) : t('clowderServer.rotation.onlyYou'),
          }),
          roleSkipped.length > 0 ? t('clowderServer.rotation.skipped', { skipped: names(roleSkipped) }) : '',
        ].filter(Boolean).join('\n') : undefined}
        confirmLabel={t('clowderServer.members.roleConfirmSubmit')}
        busy={busy}
        onOpenChange={(open) => !open && setRoleConfirm(null)}
        onConfirm={() => roleConfirm && void changeRole(roleConfirm.member, roleConfirm.role)}
      />
      <ConfirmDialog
        open={revoking !== null}
        title={t('clowderServer.invites.revokeTitle')}
        message={t('clowderServer.invites.revokeDesc')}
        confirmLabel={t('clowderServer.invites.revoke')}
        destructive
        busy={busy}
        onOpenChange={(open) => !open && setRevoking(null)}
        onConfirm={() => revoking && void revoke(revoking)}
      />
      <ConfirmDialog
        open={removing !== null}
        title={t('clowderServer.members.removeTitle', { member: removing ? memberLabel(removing) : '' })}
        message={removing ? t('clowderServer.members.removeDesc', {
          member: memberLabel(removing),
          recipients: recipients.length > 0 ? `\n${recipientLines(t, recipients)}` : t('clowderServer.rotation.onlyYou'),
        }) : undefined}
        confirmLabel={t('clowderServer.members.remove')}
        destructive
        busy={busy}
        onOpenChange={(open) => !open && setRemoving(null)}
        onConfirm={() => removing && void remove(removing)}
      />
      <ConfirmDialog
        open={trusting !== null}
        title={t('clowderServer.members.trustKeyTitle', { member: trusting ? memberLabel(trusting) : '' })}
        message={trusting ? t('clowderServer.members.trustKeyDesc', {
          member: memberLabel(trusting),
          expected: trusting.pinnedFingerprint ?? '',
          actual: trusting.fingerprint,
        }) : undefined}
        confirmLabel={t('clowderServer.members.trustKey')}
        busy={busy}
        onOpenChange={(open) => !open && setTrusting(null)}
        onConfirm={() => trusting && void trustKey(trusting)}
      />
      <ConfirmDialog
        open={leaving}
        title={t('clowderServer.leave.title', { project: projectName })}
        message={keptCount > 0 ? `${t('clowderServer.leave.desc')}\n${t('clowderServer.leave.keptVersions', { count: keptCount })}` : t('clowderServer.leave.desc')}
        confirmLabel={t('clowderServer.leave.button')}
        destructive
        busy={busy}
        onOpenChange={setLeaving}
        onConfirm={() => void leave()}
      />
      <ConfirmDialog
        open={removingHere}
        title={t('clowderServer.leave.removeHereTitle', { project: projectName })}
        message={keptCount > 0 ? `${t('clowderServer.leave.removeHereDesc')}\n${t('clowderServer.leave.keptVersions', { count: keptCount })}` : t('clowderServer.leave.removeHereDesc')}
        confirmLabel={t('clowderServer.leave.removeHereButton')}
        destructive
        busy={busy}
        onOpenChange={setRemovingHere}
        onConfirm={() => void removeHere()}
      />
      <InviteCodeDialog t={t} code={code} onClose={() => setCode(null)} />
    </SettingsSection>
  );
};

export default ServerProjectMembers;

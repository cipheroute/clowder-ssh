/**
 * Fork (clowder server): presentational parts of «Серверы Clowder»
 * (docs/clowder/server-design.md 5.1, 5.3, 5.5). No state, no bridge: the
 * containers in ServerAccountsSection / ConnectServerDialog pass data in.
 */
import { Copy, KeyRound, LogIn, LogOut, MonitorSmartphone, Server } from 'lucide-react';
import React from 'react';

import {
  serverHost,
  type ClowderServerAccount,
  type ClowderServerJoined,
} from '../../domain/clowderServer/accounts';
import type { Translate } from '../cloud-sync/TeamSyncSections';
import { Button } from '../ui/button';

export const ServerAccountCard: React.FC<{
  t: Translate;
  account: ClowderServerAccount;
  onLogin: () => void;
  onDevices: () => void;
  onPassword: () => void;
  onLogout: () => void;
  /** The kept recovery code that was never confirmed (3.3). */
  onShowRecovery?: () => void;
  /** «Понятно» on the note about projects left after a key change (3.4). */
  onDismissRejoin?: () => void;
  /** B4: the account's projects on the server. */
  footer?: React.ReactNode;
}> = ({ t, account, onLogin, onDevices, onPassword, onLogout, onShowRecovery, onDismissRejoin, footer }) => (
  <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4" data-server-id={account.serverId}>
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <Server size={14} className="shrink-0 text-muted-foreground" />
          <span className="truncate font-medium" title={account.url}>{serverHost(account.url)}</span>
          {account.needsLogin ? (
            <span className="shrink-0 whitespace-nowrap rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-300">
              {t('clowderServer.card.needsLogin')}
            </span>
          ) : null}
        </div>
        <span className="block truncate text-xs text-muted-foreground">
          {t('clowderServer.card.you', { name: account.displayName, username: account.username })}
          {' · '}
          {t(account.serverRole === 'admin' ? 'clowderServer.card.role.admin' : 'clowderServer.card.role.user')}
        </span>
        {account.deviceName ? (
          <span className="block truncate text-xs text-muted-foreground">{t('clowderServer.card.device', { name: account.deviceName })}</span>
        ) : null}
        {account.pendingKeys > 0 ? (
          <span className="block text-xs text-amber-700 dark:text-amber-300">{t('clowderServer.card.pendingKeys', { count: account.pendingKeys })}</span>
        ) : null}
        {account.rejoinNeeded > 0 ? (
          <span className="block text-xs text-amber-700 dark:text-amber-300">
            {t('clowderServer.card.rejoinNeeded', { count: account.rejoinNeeded })}
            {onDismissRejoin ? (
              <Button size="sm" variant="link" className="ml-2 h-auto p-0 text-xs" onClick={onDismissRejoin}>
                {t('clowderServer.card.rejoinDismiss')}
              </Button>
            ) : null}
          </span>
        ) : null}
        {account.recoveryUnconfirmed ? (
          <span className="flex items-center gap-2 text-xs text-amber-700 dark:text-amber-300">
            {t('clowderServer.card.recoveryUnconfirmed')}
            {onShowRecovery ? (
              <Button size="sm" variant="link" className="h-auto p-0 text-xs" onClick={onShowRecovery}>
                {t('clowderServer.card.showRecovery')}
              </Button>
            ) : null}
          </span>
        ) : null}
      </div>
    </div>
    <div className="flex flex-wrap gap-2">
      {account.needsLogin ? (
        <Button size="sm" className="gap-1.5" onClick={onLogin}>
          <LogIn size={14} />
          {t('clowderServer.card.login')}
        </Button>
      ) : (
        <>
          <Button size="sm" variant="outline" className="gap-1.5" onClick={onDevices}>
            <MonitorSmartphone size={14} />
            {t('clowderServer.card.devices')}
          </Button>
          <Button size="sm" variant="outline" className="gap-1.5" onClick={onPassword}>
            <KeyRound size={14} />
            {t('clowderServer.card.password')}
          </Button>
        </>
      )}
      <Button size="sm" variant="ghost" className="gap-1.5" onClick={onLogout}>
        <LogOut size={14} />
        {t('clowderServer.card.logout')}
      </Button>
    </div>
    {footer}
  </div>
);

/** Why the code is shown after a failure: what the server did, what to do next. */
export type RecoveryNotice = 'registerApplied' | 'registerMaybe' | 'recoverApplied' | 'recoverMaybe';

/** The recovery code, shown once; «Готово» only after «Я сохранил код восстановления». */
export const RecoveryCodePanel: React.FC<{
  t: Translate;
  code: string;
  saved: boolean;
  notice?: RecoveryNotice;
  onSavedChange: (saved: boolean) => void;
  onCopy: () => void;
  onDone: () => void;
}> = ({ t, code, saved, notice, onSavedChange, onCopy, onDone }) => (
  <div className="space-y-4">
    {notice ? (
      <p className="rounded-md bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200">{t(`clowderServer.recovery.notice.${notice}`)}</p>
    ) : null}
    <p className="text-sm text-muted-foreground">{t('clowderServer.recovery.desc')}</p>
    <div className="flex items-center gap-2">
      <code className="flex-1 select-all break-all rounded-md border border-border bg-muted px-3 py-2 font-mono text-base tracking-wide">
        {code}
      </code>
      <Button type="button" size="sm" variant="outline" className="shrink-0 gap-1.5" onClick={onCopy}>
        <Copy size={14} />
        {t('clowderServer.recovery.copy')}
      </Button>
    </div>
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={saved} onChange={(event) => onSavedChange(event.target.checked)} />
      {t('clowderServer.recovery.saved')}
    </label>
    <div className="flex justify-end">
      <Button type="button" disabled={!saved} onClick={onDone}>
        {t('clowderServer.recovery.done')}
      </Button>
    </div>
  </div>
);

/** What a registration with an invite did to the project. */
export const JoinedNotice: React.FC<{ t: Translate; joined: ClowderServerJoined }> = ({ t, joined }) => {
  const name = joined.meta?.name || t('clowderServer.joined.unnamed');
  const role = t(`clowderServer.role.${joined.role}`);
  if (joined.keyError === 'invite_key' || joined.keyError === 'invite_key_member') {
    const key = joined.keyError === 'invite_key' ? 'clowderServer.joined.inviteKey' : 'clowderServer.joined.inviteKeyMember';
    return <p className="rounded-md bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200">{t(key)}</p>;
  }
  if (joined.keyError === 'key_upload') {
    return <p className="rounded-md bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-200">{t('clowderServer.joined.keyUpload', { name })}</p>;
  }
  return <p className="rounded-md bg-emerald-500/10 px-3 py-2 text-sm">{t('clowderServer.joined.ok', { name, role })}</p>;
};

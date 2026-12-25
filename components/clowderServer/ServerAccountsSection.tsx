/**
 * Fork (clowder server): «Серверы Clowder» under the projects list
 * (docs/clowder/server-design.md 5.1, 5.3, 9 B3): the accounts of this device
 * on Clowder servers — connect (code, invite, login, recovery), devices,
 * password, log out. B4: under each card the account's projects on the
 * server («Подключить», «Создать проект»).
 */
import { Plus } from 'lucide-react';
import React, { useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { serverAccountsStore, useServerAccounts } from '../../application/state/clowderServer/serverAccountsStore';
import type { ClowderProjectId } from '../../domain/clowderProjects';
import { serverErrorMessageKey, serverHost, type ClowderServerAccount } from '../../domain/clowderServer/accounts';
import { SettingsAnchor, SettingsSection } from '../settings/settings-ui';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { toast } from '../ui/toast';
import { ChangeServerPasswordDialog } from './ChangeServerPasswordDialog';
import { ConnectServerDialog } from './ConnectServerDialog';
import { ServerAccountCard } from './ServerAccountViews';
import { ServerDevicesDialog } from './ServerDevicesDialog';
import { CreateServerProjectDialog, ServerProjectsPanel } from './ServerProjectsPanel';
import { ServerRecoveryCodeDialog } from './ServerRecoveryCodeDialog';

export const ServerAccountsSection: React.FC<{
  /** B4: the top-level groups no project takes (a new server project's group). */
  groupPaths?: readonly string[];
  /** B4: a server project connected or created here, or «Открыть». */
  onOpenProject?: (projectId: ClowderProjectId) => void;
}> = ({ groupPaths = [], onOpenProject }) => {
  const { t } = useI18n();
  const [createIn, setCreateIn] = useState<ClowderServerAccount | null>(null);
  const { accounts, loaded, error } = useServerAccounts();
  const [connect, setConnect] = useState<{ login?: { url: string; username: string } } | null>(null);
  const [devicesOf, setDevicesOf] = useState<ClowderServerAccount | null>(null);
  const [passwordOf, setPasswordOf] = useState<ClowderServerAccount | null>(null);
  const [logoutOf, setLogoutOf] = useState<ClowderServerAccount | null>(null);
  const [recoveryOf, setRecoveryOf] = useState<ClowderServerAccount | null>(null);
  // Project keys the server has not taken would be lost: a second «are you sure».
  const [pendingOf, setPendingOf] = useState<ClowderServerAccount | null>(null);
  // Why the keys wait: the server, an ended session (log in again, 3.7) or a
  // key store this device cannot open (C9).
  const [pendingWhy, setPendingWhy] = useState<'server' | 'login' | 'unreadable'>('server');
  const [loggingOut, setLoggingOut] = useState(false);

  const logout = async (target: ClowderServerAccount, force: boolean) => {
    setLoggingOut(true);
    const res = await serverAccountsStore.call('clowderServerLogout', force ? { serverId: target.serverId, force } : { serverId: target.serverId });
    setLoggingOut(false);
    setLogoutOf(null);
    setPendingOf(null);
    if ('error' in res) {
      const why = { pending_keys: 'server', pending_keys_login: 'login', secret_unreadable: 'unreadable' } as const;
      const code = res.error.code as keyof typeof why;
      if (why[code] && !force) {
        setPendingWhy(why[code]);
        setPendingOf(target);
      } else if (res.error.code === 'recovery_unconfirmed') {
        // The code first: logging out would erase it (C4).
        toast.warning(t('clowderServer.logout.recoveryFirst'));
        setRecoveryOf(target);
      }
      else toast.error(t(serverErrorMessageKey(res.error.code)));
    } else if (res.noSession) {
      toast.warning(t('clowderServer.logout.noSession'));
    } else if (!res.serverLoggedOut) {
      toast.warning(t('clowderServer.logout.offline'));
    }
    await serverAccountsStore.refresh();
  };

  // A build without the Electron bridge has no server mode at all.
  if (error?.code === 'bridge_unavailable') return null;

  return (
    <>
      <SettingsAnchor anchorId="sync-clowder-servers" className="rounded-md">
        <div className="font-medium">{t('clowderServer.section.title')}</div>
        <p className="text-xs text-muted-foreground">{t('clowderServer.section.desc')}</p>
      </SettingsAnchor>
      <SettingsSection>
        {error ? <p className="text-sm text-red-600 dark:text-red-400">{t(serverErrorMessageKey(error.code))}</p> : null}
        {accounts.length > 0 ? (
          <div className="space-y-3">
            {accounts.map((account) => (
              <ServerAccountCard
                key={account.serverId}
                t={t}
                account={account}
                onLogin={() => setConnect({ login: { url: account.url, username: account.username } })}
                onDevices={() => setDevicesOf(account)}
                onPassword={() => setPasswordOf(account)}
                onLogout={() => setLogoutOf(account)}
                onShowRecovery={() => setRecoveryOf(account)}
                onDismissRejoin={() => void serverAccountsStore.call('clowderServerDismissRejoin', { serverId: account.serverId }).then(() => serverAccountsStore.refresh())}
                footer={!account.needsLogin && onOpenProject ? (
                  <ServerProjectsPanel account={account} onCreate={() => setCreateIn(account)} onOpenProject={onOpenProject} />
                ) : undefined}
                />
            ))}
          </div>
        ) : loaded && !error ? (
          <p className="text-sm text-muted-foreground">{t('clowderServer.section.empty')}</p>
        ) : null}
        <div className="flex flex-wrap gap-2 pt-2">
          <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setConnect({})}>
            <Plus size={14} />
            {t('clowderServer.section.connect')}
          </Button>
        </div>
      </SettingsSection>
      <ConnectServerDialog
        open={connect !== null}
        login={connect?.login}
        onOpenChange={(open) => { if (!open) setConnect(null); }}
        onJoinedProject={(projectId) => onOpenProject?.(projectId as ClowderProjectId)}
      />
      <ServerDevicesDialog account={devicesOf} onOpenChange={(open) => { if (!open) setDevicesOf(null); }} />
      <ChangeServerPasswordDialog account={passwordOf} onOpenChange={(open) => { if (!open) setPasswordOf(null); }} />
      <ServerRecoveryCodeDialog account={recoveryOf} onOpenChange={(open) => { if (!open) setRecoveryOf(null); }} />
      <CreateServerProjectDialog
        account={createIn}
        groupPaths={groupPaths}
        onOpenChange={(open) => { if (!open) setCreateIn(null); }}
        onCreated={(projectId) => {
          setCreateIn(null);
          onOpenProject?.(projectId);
        }}
      />
      <ConfirmDialog
        open={logoutOf !== null}
        title={t('clowderServer.logout.title')}
        message={logoutOf ? t('clowderServer.logout.desc', { host: serverHost(logoutOf.url) }) : undefined}
        confirmLabel={t('clowderServer.logout.confirm')}
        destructive
        busy={loggingOut}
        onOpenChange={(open) => { if (!open && !loggingOut) setLogoutOf(null); }}
        onConfirm={() => { if (logoutOf) void logout(logoutOf, false); }}
      />
      <ConfirmDialog
        open={pendingOf !== null}
        title={t('clowderServer.logout.pendingTitle')}
        message={t(pendingWhy === 'login' ? 'clowderServer.logout.pendingLoginDesc'
          : pendingWhy === 'unreadable' ? 'clowderServer.logout.pendingUnreadableDesc' : 'clowderServer.logout.pendingDesc')}
        confirmLabel={t('clowderServer.logout.pendingConfirm')}
        destructive
        busy={loggingOut}
        onOpenChange={(open) => { if (!open && !loggingOut) setPendingOf(null); }}
        onConfirm={() => { if (pendingOf) void logout(pendingOf, true); }}
      />
    </>
  );
};

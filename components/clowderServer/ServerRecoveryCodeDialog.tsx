/**
 * Fork (clowder server): a recovery code that was never confirmed as saved
 * (docs/clowder/server-design.md 5.1, 5.5; B3 review 3.3). Main keeps it
 * under safeStorage until «Я сохранил» → «Готово»: shown again from the
 * account card and at the next start, so a closed window or a crash on that
 * step loses nothing.
 */
import { Loader2 } from 'lucide-react';
import React, { useEffect, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { serverAccountsStore } from '../../application/state/clowderServer/serverAccountsStore';
import { serverErrorMessageKey, serverHost, type ClowderServerAccount } from '../../domain/clowderServer/accounts';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { toast } from '../ui/toast';
import { RecoveryCodePanel } from './ServerAccountViews';

export const ServerRecoveryCodeDialog: React.FC<{
  account: ClowderServerAccount | null;
  onOpenChange: (open: boolean) => void;
}> = ({ account, onOpenChange }) => {
  const { t } = useI18n();
  const [code, setCode] = useState<string | null>(null);
  const [unchecked, setUnchecked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const serverId = account?.serverId;

  useEffect(() => {
    setCode(null);
    setUnchecked(false);
    setError(null);
    setSaved(false);
    if (!serverId) return;
    let live = true;
    void serverAccountsStore.call('clowderServerRecoveryCode', { serverId }).then((res) => {
      if (!live) return;
      if ('error' in res) {
        setError(t(serverErrorMessageKey(res.error.code)));
        // A void code was dropped: the card stops offering it.
        if (res.error.code === 'recovery_code_void') void serverAccountsStore.refresh();
      } else {
        setCode(res.recoveryCode);
        setUnchecked(res.unchecked === true);
      }
    });
    return () => {
      live = false;
      setCode(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t changes with the locale only
  }, [serverId]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code ?? '');
      toast.success(t('clowderServer.recovery.copied'));
    } catch {
      toast.error(t('clowderServer.error.unknown'));
    }
  };

  const confirm = async () => {
    if (!serverId) return;
    setBusy(true);
    const res = await serverAccountsStore.call('clowderServerConfirmRecovery', { serverId });
    setBusy(false);
    if ('error' in res) {
      toast.error(t(serverErrorMessageKey(res.error.code)));
      return;
    }
    await serverAccountsStore.refresh();
    onOpenChange(false);
  };

  return (
    <Dialog open={account !== null} onOpenChange={(open) => { if (!busy) onOpenChange(open); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('clowderServer.recoveryAgain.title', { host: account ? serverHost(account.url) : '' })}</DialogTitle>
          <DialogDescription>{t('clowderServer.recoveryAgain.desc')}</DialogDescription>
        </DialogHeader>
        {code ? (
          <>
            {unchecked ? <p className="text-xs text-muted-foreground">{t('clowderServer.recoveryAgain.unchecked')}</p> : null}
            <RecoveryCodePanel t={t} code={code} saved={saved} onSavedChange={setSaved} onCopy={() => void copy()} onDone={() => void confirm()} />
          </>
        ) : error ? (
          <p className="text-sm text-red-600 dark:text-red-400" role="alert">{error}</p>
        ) : (
          <Loader2 size={16} className="animate-spin text-muted-foreground" />
        )}
        <div className="flex justify-start">
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
            {t('clowderServer.recoveryAgain.later')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};

/**
 * At the start of the main window: the accounts whose recovery code still
 * waits for «Готово», one after another. «Позже» leaves it for the next start.
 */
export const UnconfirmedRecoveryHost: React.FC = () => {
  const [queue, setQueue] = useState<ClowderServerAccount[]>([]);

  useEffect(() => {
    let live = true;
    void serverAccountsStore.call('clowderServerList').then((res) => {
      if (live && !('error' in res)) setQueue(res.accounts.filter((a) => a.recoveryUnconfirmed));
    });
    return () => {
      live = false;
    };
  }, []);

  return (
    <ServerRecoveryCodeDialog
      account={queue[0] ?? null}
      onOpenChange={(open) => {
        if (!open) setQueue((q) => q.slice(1));
      }}
    />
  );
};

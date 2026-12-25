/**
 * Fork (clowder server): «Сменить пароль» (docs/clowder/server-design.md 5.3).
 * The current password opens the account key on this device; the new one
 * wraps it again. Other sessions end by default.
 */
import { Loader2 } from 'lucide-react';
import React, { useEffect, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { serverAccountsStore } from '../../application/state/clowderServer/serverAccountsStore';
import { checkNewServerPassword, serverErrorMessageKey, type ClowderServerAccount } from '../../domain/clowderServer/accounts';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { toast } from '../ui/toast';

export const ChangeServerPasswordDialog: React.FC<{
  account: ClowderServerAccount | null;
  onOpenChange: (open: boolean) => void;
}> = ({ account, onOpenChange }) => {
  const { t } = useI18n();
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [revokeOthers, setRevokeOthers] = useState(true);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setCurrent('');
    setPassword('');
    setRepeat('');
    setRevokeOthers(true);
    setTouched(false);
    setError(null);
  }, [account?.serverId]);

  const check = checkNewServerPassword(password, repeat);
  const checkText = touched && check !== 'ok'
    ? t(check === 'tooShort' ? 'clowderServer.form.tooShort' : 'clowderServer.form.mismatch')
    : null;

  const submit = async () => {
    setTouched(true);
    if (!account || !current || check !== 'ok') return;
    setBusy(true);
    setError(null);
    const res = await serverAccountsStore.call('clowderServerChangePassword', {
      serverId: account.serverId, currentPassword: current, newPassword: password, revokeOtherSessions: revokeOthers,
    });
    setBusy(false);
    setCurrent('');
    if ('error' in res) {
      setError(t(serverErrorMessageKey(res.error.code)));
      if (res.error.code === 'session_ended') void serverAccountsStore.refresh();
      return;
    }
    toast.success(t('clowderServer.password.done'));
    onOpenChange(false);
  };

  return (
    <Dialog open={account !== null} onOpenChange={(open) => { if (!busy) onOpenChange(open); }}>
      <DialogContent className="sm:max-w-[440px]" hideCloseButton={busy}>
        <DialogHeader>
          <DialogTitle>{t('clowderServer.password.title')}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label>{t('clowderServer.form.currentPassword')}</Label>
            <Input type="password" autoComplete="current-password" value={current} disabled={busy} onChange={(e) => setCurrent(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label>{t('clowderServer.form.newPassword')}</Label>
            <Input type="password" autoComplete="new-password" value={password} disabled={busy} onChange={(e) => setPassword(e.target.value)} />
            {checkText ? <p className="text-xs text-red-600 dark:text-red-400">{checkText}</p> : <p className="text-xs text-muted-foreground">{t('clowderServer.form.passwordHint')}</p>}
          </div>
          <div className="space-y-1">
            <Label>{t('clowderServer.form.passwordRepeat')}</Label>
            <Input type="password" autoComplete="new-password" value={repeat} disabled={busy} onChange={(e) => setRepeat(e.target.value)} />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={revokeOthers} disabled={busy} onChange={(e) => setRevokeOthers(e.target.checked)} />
            {t('clowderServer.password.revokeOthers')}
          </label>
        </div>
        {error ? <p className="text-sm text-red-600 dark:text-red-400" role="alert">{error}</p> : null}
        <DialogFooter>
          <Button type="button" disabled={busy || !current || !password} onClick={() => void submit()}>
            {busy ? <Loader2 size={14} className="animate-spin" /> : null}
            {t('clowderServer.password.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

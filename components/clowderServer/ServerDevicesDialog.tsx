/**
 * Fork (clowder server): «Устройства учётки» (docs/clowder/server-design.md
 * 5.3). The sessions of this account on the server: end one, or mark a device
 * lost (?lost=1 — owners of the account's projects are then asked to rotate).
 */
import { Loader2 } from 'lucide-react';
import React, { useCallback, useEffect, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { serverAccountsStore } from '../../application/state/clowderServer/serverAccountsStore';
import {
  serverErrorMessageKey,
  serverHost,
  type ClowderServerAccount,
  type ClowderServerDevice,
} from '../../domain/clowderServer/accounts';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { toast } from '../ui/toast';

export const ServerDevicesDialog: React.FC<{
  account: ClowderServerAccount | null;
  onOpenChange: (open: boolean) => void;
}> = ({ account, onOpenChange }) => {
  const { t, resolvedLocale } = useI18n();
  const [devices, setDevices] = useState<ClowderServerDevice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [lostDevice, setLostDevice] = useState<ClowderServerDevice | null>(null);
  const serverId = account?.serverId;

  const load = useCallback(async () => {
    if (!serverId) return;
    setError(null);
    const res = await serverAccountsStore.call('clowderServerDevices', { serverId });
    if ('error' in res) {
      setError(t(serverErrorMessageKey(res.error.code)));
      if (res.error.code === 'session_ended' || res.error.code === 'needs_login') void serverAccountsStore.refresh();
    } else {
      setDevices(res.devices);
    }
  }, [serverId, t]);

  useEffect(() => {
    setDevices(null);
    setLostDevice(null);
    void load();
  }, [load]);

  const revoke = async (device: ClowderServerDevice, lost: boolean) => {
    if (!serverId) return;
    setBusyId(device.id);
    const res = await serverAccountsStore.call('clowderServerRevokeDevice', { serverId, deviceId: device.id, lost });
    setBusyId(null);
    setLostDevice(null);
    if ('error' in res) toast.error(t(serverErrorMessageKey(res.error.code)));
    await load();
  };

  const when = (ms: number) => (ms > 0 ? new Date(ms).toLocaleString(resolvedLocale || undefined) : '—');
  const others = devices?.filter((d) => !d.current) ?? [];
  const current = devices?.find((d) => d.current);

  return (
    <>
      <Dialog open={account !== null} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-[520px]">
          <DialogHeader>
            <DialogTitle>{t('clowderServer.devices.title')}</DialogTitle>
            {account ? <DialogDescription>{t('clowderServer.devices.desc', { host: serverHost(account.url) })}</DialogDescription> : null}
          </DialogHeader>
          {error ? <p className="text-sm text-red-600 dark:text-red-400" role="alert">{error}</p> : null}
          {devices === null && !error ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 size={14} className="animate-spin" />
              {t('clowderServer.devices.loading')}
            </p>
          ) : null}
          {devices ? (
            <ul className="max-h-[50vh] space-y-2 overflow-y-auto">
              {[...(current ? [current] : []), ...others].map((device) => (
                <li key={device.id} className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
                  <div className="min-w-0">
                    <span className="block truncate text-sm font-medium" title={device.deviceName}>{device.deviceName}</span>
                    <span className="block text-xs text-muted-foreground">
                      {device.current ? t('clowderServer.devices.current') : t('clowderServer.devices.lastSeen', { time: when(device.lastSeenAt) })}
                    </span>
                  </div>
                  {device.current ? null : (
                    <div className="flex shrink-0 gap-2">
                      <Button size="sm" variant="outline" disabled={busyId !== null} onClick={() => void revoke(device, false)}>
                        {busyId === device.id ? <Loader2 size={14} className="animate-spin" /> : null}
                        {t('clowderServer.devices.end')}
                      </Button>
                      <Button size="sm" variant="ghost" className="text-red-600 dark:text-red-400" disabled={busyId !== null} onClick={() => setLostDevice(device)}>
                        {t('clowderServer.devices.lost')}
                      </Button>
                    </div>
                  )}
                </li>
              ))}
              {others.length === 0 ? <li className="text-sm text-muted-foreground">{t('clowderServer.devices.empty')}</li> : null}
            </ul>
          ) : null}
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={lostDevice !== null}
        title={t('clowderServer.devices.lostConfirmTitle', { name: lostDevice?.deviceName ?? '' })}
        message={t('clowderServer.devices.lostConfirm')}
        confirmLabel={t('clowderServer.devices.lost')}
        destructive
        busy={busyId !== null}
        onOpenChange={(open) => { if (!open) setLostDevice(null); }}
        onConfirm={() => { if (lostDevice) void revoke(lostDevice, true); }}
      />
    </>
  );
};

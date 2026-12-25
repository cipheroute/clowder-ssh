/**
 * Fork (clowder server): «Подключить сервер Clowder» (docs/clowder/server-design.md
 * 5.1, 5.3, 5.5). Paste a setup code or a server invite → create an account;
 * or log in; or recover with the recovery code. A new account or a recovery
 * shows the recovery code once; the dialog stays until «Я сохранил код».
 * Steps: application/state/clowderServer/connectServerFlow.ts.
 */
import { Loader2 } from 'lucide-react';
import React, { useEffect, useReducer, useRef, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { canCloseConnectFlow, connectFlowReducer, initialConnectFlow } from '../../application/state/clowderServer/connectServerFlow';
import { acceptServerInvite, forgetServerProjectHere, serverProjectConnectedHere } from '../../application/state/clowderServer/serverMembers';
import { rebindOrphanServerProjects } from '../../application/state/clowderServer/serverProjects';
import { serverAccountsStore, useServerAccounts } from '../../application/state/clowderServer/serverAccountsStore';
import { describeServerProjectsError } from './ServerProjectsPanel';
import {
  checkNewServerPassword,
  defaultServerDeviceName,
  isValidServerUsername,
  serverErrorMessageKey,
  serverHost,
} from '../../domain/clowderServer/accounts';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Textarea } from '../ui/textarea';
import { toast } from '../ui/toast';
import { JoinedNotice, RecoveryCodePanel, type RecoveryNotice } from './ServerAccountViews';

/** The system of this computer, for the default device name (never its name). */
export function detectPlatform(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/Mac/i.test(ua)) return 'darwin';
  if (/Windows/i.test(ua)) return 'win32';
  if (/Linux/i.test(ua)) return 'linux';
  return '';
}

export interface ConnectServerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** «Войти» on an account card: start at the login form with these filled in. */
  login?: { url: string; username: string };
  /** B5: an invite taken into an account here joined this project: open its page. */
  onJoinedProject?: (projectId: string) => void;
}

const Field: React.FC<{ label: string; hint?: string; error?: string; children: React.ReactNode }> = ({ label, hint, error, children }) => (
  <div className="space-y-1">
    <Label>{label}</Label>
    {children}
    {error ? <p className="text-xs text-red-600 dark:text-red-400">{error}</p> : hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
  </div>
);

export const ConnectServerDialog: React.FC<ConnectServerDialogProps> = ({ open, onOpenChange, login, onJoinedProject }) => {
  const { t } = useI18n();
  const { accounts } = useServerAccounts();
  const [acceptError, setAcceptError] = useState<string | null>(null);
  // B5 review (T6, N1): an invite signed by an owner this device does not know — the person may forget the project here.
  // UI-9: bound to the refused invite's server and project; cleared on open, on a new code, on «Назад» and on a new try.
  const [forgettable, setForgettable] = useState<{ serverId: string; projectId: string } | null>(null);
  const [confirmingForget, setConfirmingForget] = useState(false);
  const [flow, dispatch] = useReducer(connectFlowReducer, undefined, initialConnectFlow);
  const [codeText, setCodeText] = useState('');
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [deviceName, setDeviceName] = useState(() => defaultServerDeviceName(detectPlatform()));
  const [touched, setTouched] = useState(false);

  // A fresh dialog each time it opens; passwords never outlive it.
  useEffect(() => {
    setAcceptError(null);
    setForgettable(null);
    setConfirmingForget(false);
    if (!open) {
      setCodeText('');
      setPassword('');
      setRepeat('');
      setRecoveryCode('');
      return;
    }
    dispatch(login ? { type: 'reset', step: 'login' } : { type: 'reset' });
    setCodeText('');
    setUrl(login?.url ?? '');
    setUsername(login?.username ?? '');
    setDisplayName('');
    setPassword('');
    setRepeat('');
    setRecoveryCode('');
    setTouched(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the card's url/username, not the object
  }, [open, login?.url, login?.username]);

  // Done: close (with a word when logged in), once (the parent's callback is new each render).
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const onJoinedRef = useRef(onJoinedProject);
  onJoinedRef.current = onJoinedProject;
  useEffect(() => {
    if (flow.step !== 'done') return;
    void serverAccountsStore.refresh();
    if (flow.account) toast.success(t('clowderServer.login.done', { host: serverHost(flow.account.url) }));
    if (flow.joinedProject) {
      if (flow.joinedProject.keyUpload) toast.warning(t('clowderServer.joined.keyUpload', { name: flow.joinedProject.name }));
      else toast.success(t('clowderServer.invites.joined', { project: flow.joinedProject.name }));
      onJoinedRef.current?.(flow.joinedProject.projectId);
    }
    onOpenChangeRef.current(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- t changes with the locale only
  }, [flow.step, flow.account]);

  const close = (next: boolean) => {
    if (!next && !canCloseConnectFlow(flow)) return;
    onOpenChange(next);
  };

  const errorText = flow.error?.code === 'accept' ? acceptError : flow.error ? t(serverErrorMessageKey(flow.error.code)) : null;
  const newPasswordCheck = checkNewServerPassword(password, repeat);
  const passwordError = touched && newPasswordCheck !== 'ok'
    ? t(newPasswordCheck === 'tooShort' ? 'clowderServer.form.tooShort' : 'clowderServer.form.mismatch')
    : undefined;
  const usernameError = touched && !isValidServerUsername(username) ? t('clowderServer.form.badUsername') : undefined;
  const displayNameError = touched && !displayName.trim() ? t('clowderServer.error.bad_input') : undefined;

  const inspect = async () => {
    setAcceptError(null);
    setForgettable(null);
    setConfirmingForget(false);
    dispatch({ type: 'submit' });
    const res = await serverAccountsStore.call('clowderServerInspectCode', { text: codeText });
    if ('error' in res) dispatch({ type: 'failed', error: res.error });
    else dispatch({ type: 'inspected', kind: res.kind, url: res.url, code: codeText.trim(), ...(res.serverId ? { serverId: res.serverId } : {}) });
  };

  // B5: the invite goes into the account this device has on that server.
  const accept = async () => {
    if (!flow.serverId) return;
    setAcceptError(null);
    setForgettable(null);
    setConfirmingForget(false);
    dispatch({ type: 'submit' });
    const res = await acceptServerInvite(flow.serverId, flow.code ?? '');
    if (res.ok === false) {
      const text = describeServerProjectsError(t, res.error);
      setAcceptError(text);
      // IPC-2: if leaving failed (`invite_refused_member`), still offer «Забыть» when `refusedAs === 'invite_unknown_signer'`.
      const refusedCode = res.error.code === 'server'
        ? (res.error.error.code === 'invite_refused_member' ? res.error.error.refusedAs : res.error.error.code)
        : null;
      const refused = refusedCode === 'invite_unknown_signer' && res.projectId ? res.projectId : null;
      // B5 review (recheck 3, P1): a project connected here is never forgotten from an invite's refusal.
      if (refused && serverProjectConnectedHere(flow.serverId, refused)) setAcceptError(`${text} ${t('clowderServer.invites.knownHere')}`);
      setForgettable(refused && !serverProjectConnectedHere(flow.serverId, refused) ? { serverId: flow.serverId, projectId: refused } : null);
      dispatch({ type: 'failed', error: { code: 'accept' } });
      return;
    }
    dispatch({ type: 'accepted', projectId: res.projectId, name: res.name, ...(res.keyUpload ? { keyUpload: true } : {}) });
  };
  const acceptingAs = flow.serverId ? accounts.find((account) => account.serverId === flow.serverId) : undefined;

  const register = async () => {
    setTouched(true);
    if (!isValidServerUsername(username) || newPasswordCheck !== 'ok' || !displayName.trim()) return;
    dispatch({ type: 'submit' });
    const res = await serverAccountsStore.call('clowderServerRegister', {
      code: flow.code ?? '', username: username.trim(), displayName: displayName.trim(), password, deviceName: deviceName.trim(),
    });
    setPassword('');
    setRepeat('');
    if ('error' in res) dispatch({ type: 'failed', error: res.error, recoveryCode: res.recoveryCode, applied: res.applied });
    else dispatch({ type: 'registered', account: res.account, recoveryCode: res.recoveryCode, joined: res.joined });
  };

  const doLogin = async () => {
    dispatch({ type: 'submit' });
    const res = await serverAccountsStore.call('clowderServerLogin', { url: url.trim(), username: username.trim(), password, deviceName: deviceName.trim() });
    setPassword('');
    if ('error' in res) dispatch({ type: 'failed', error: res.error });
    else {
      rebindOrphanServerProjects(res.account.serverId, res.pinnedProjectIds, accounts);
      dispatch({ type: 'loggedIn', account: res.account });
    }
  };

  const recover = async () => {
    setTouched(true);
    if (newPasswordCheck !== 'ok') return;
    dispatch({ type: 'submit' });
    const res = await serverAccountsStore.call('clowderServerRecover', {
      url: url.trim(), username: username.trim(), recoveryCode, newPassword: password, deviceName: deviceName.trim(),
    });
    setPassword('');
    setRepeat('');
    if ('error' in res) {
      if (res.recoveryCode) setRecoveryCode('');
      dispatch({ type: 'failed', error: res.error, recoveryCode: res.recoveryCode, applied: res.applied });
    } else {
      setRecoveryCode('');
      rebindOrphanServerProjects(res.account.serverId, res.pinnedProjectIds, accounts);
      dispatch({ type: 'recovered', account: res.account, recoveryCode: res.recoveryCode });
    }
  };

  // «Готово»: main may forget the code it kept until now (3.3); if that
  // fails, the card keeps offering it.
  const finishRecovery = async () => {
    if (flow.account) await serverAccountsStore.call('clowderServerConfirmRecovery', { serverId: flow.account.serverId });
    dispatch({ type: 'finish' });
  };

  const copyRecoveryCode = async () => {
    try {
      await navigator.clipboard.writeText(flow.recoveryCode ?? '');
      toast.success(t('clowderServer.recovery.copied'));
    } catch {
      toast.error(t('clowderServer.error.unknown'));
    }
  };

  const busy = flow.busy;
  const title =
    flow.step === 'recovery' ? t('clowderServer.recovery.title')
      : flow.step === 'login' ? t('clowderServer.login.title')
        : flow.step === 'recover' ? t('clowderServer.recover.title')
          : t('clowderServer.connect.title');

  const deviceField = (
    <Field label={t('clowderServer.form.device')} hint={t('clowderServer.form.deviceHint')}>
      <Input value={deviceName} maxLength={64} disabled={busy} onChange={(e) => setDeviceName(e.target.value)} />
    </Field>
  );
  const newPasswordFields = (labelKey: string) => (
    <>
      <Field label={t(labelKey)} hint={t('clowderServer.form.passwordHint')} error={passwordError}>
        <Input type="password" autoComplete="new-password" value={password} disabled={busy} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      <Field label={t('clowderServer.form.passwordRepeat')}>
        <Input type="password" autoComplete="new-password" value={repeat} disabled={busy} onChange={(e) => setRepeat(e.target.value)} />
      </Field>
    </>
  );

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-[480px]" hideCloseButton={!canCloseConnectFlow(flow)}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {flow.step === 'register' && flow.url ? (
            <DialogDescription>
              {t(flow.kind === 'invite' ? 'clowderServer.connect.kind.invite' : 'clowderServer.connect.kind.setup', { host: serverHost(flow.url) })}
            </DialogDescription>
          ) : flow.step === 'recover' ? (
            <DialogDescription>{t('clowderServer.recover.desc')}</DialogDescription>
          ) : null}
        </DialogHeader>

        {flow.step === 'code' ? (
          <div className="space-y-3">
            <Field label={t('clowderServer.connect.codeLabel')} hint={t('clowderServer.connect.codeHint')}>
              <Textarea rows={3} value={codeText} disabled={busy} spellCheck={false} onChange={(e) => setCodeText(e.target.value)} />
            </Field>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              <button type="button" className="text-primary underline-offset-2 hover:underline" disabled={busy} onClick={() => dispatch({ type: 'choose', step: 'login' })}>
                {t('clowderServer.connect.haveAccount')}
              </button>
              <button type="button" className="text-primary underline-offset-2 hover:underline" disabled={busy} onClick={() => dispatch({ type: 'choose', step: 'recover' })}>
                {t('clowderServer.connect.forgot')}
              </button>
            </div>
          </div>
        ) : null}

        {flow.step === 'accept' && flow.url ? (
          <p className="text-sm" data-server-accept>
            {t('clowderServer.invites.acceptDesc', { host: serverHost(flow.url), username: acceptingAs?.username ?? '' })}
          </p>
        ) : null}

        {flow.step === 'register' ? (
          <div className="space-y-3">
            <Field label={t('clowderServer.form.username')} hint={t('clowderServer.form.usernameHint')} error={usernameError}>
              <Input value={username} autoComplete="username" maxLength={32} disabled={busy} onChange={(e) => setUsername(e.target.value)} />
            </Field>
            <Field label={t('clowderServer.form.displayName')} error={displayNameError}>
              <Input value={displayName} maxLength={64} disabled={busy} onChange={(e) => setDisplayName(e.target.value)} />
            </Field>
            {newPasswordFields('clowderServer.form.password')}
            {deviceField}
          </div>
        ) : null}

        {flow.step === 'login' || flow.step === 'recover' ? (
          <div className="space-y-3">
            <Field label={t('clowderServer.form.server')}>
              <Input value={url} placeholder="https://clowder.example.com" disabled={busy} onChange={(e) => setUrl(e.target.value)} />
            </Field>
            <Field label={t('clowderServer.form.username')}>
              <Input value={username} autoComplete="username" maxLength={64} disabled={busy} onChange={(e) => setUsername(e.target.value)} />
            </Field>
            {flow.step === 'login' ? (
              <Field label={t('clowderServer.form.password')}>
                <Input type="password" autoComplete="current-password" value={password} disabled={busy} onChange={(e) => setPassword(e.target.value)} />
              </Field>
            ) : (
              <>
                <Field label={t('clowderServer.form.recoveryCode')}>
                  <Input value={recoveryCode} spellCheck={false} autoComplete="off" disabled={busy} className="font-mono" onChange={(e) => setRecoveryCode(e.target.value)} />
                </Field>
                {newPasswordFields('clowderServer.form.newPassword')}
              </>
            )}
            {deviceField}
          </div>
        ) : null}

        {flow.step === 'recovery' && flow.recoveryCode ? (
          <div className="space-y-4">
            {flow.joined ? <JoinedNotice t={t} joined={flow.joined} /> : null}
            <RecoveryCodePanel
              t={t}
              code={flow.recoveryCode}
              saved={flow.savedRecoveryCode}
              notice={flow.applied ? `${flow.origin ?? 'register'}${flow.applied === 'yes' ? 'Applied' : 'Maybe'}` as RecoveryNotice : undefined}
              onSavedChange={(saved) => dispatch({ type: 'savedRecoveryCode', saved })}
              onCopy={() => void copyRecoveryCode()}
              onDone={() => void finishRecovery()}
            />
          </div>
        ) : null}

        {errorText ? <p className="text-sm text-red-600 dark:text-red-400" role="alert">{errorText}</p> : null}
        {flow.step === 'accept' && forgettable && flow.serverId ? (
          <p className="text-xs text-muted-foreground">{t('clowderServer.invites.forgetHint')}</p>
        ) : null}
        {flow.step === 'accept' && forgettable && flow.serverId ? (
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirmingForget(true)}>
            {t('clowderServer.invites.forgetProject')}
          </Button>
        ) : null}
        <ConfirmDialog
          open={confirmingForget && forgettable !== null && flow.serverId !== undefined}
          title={t('clowderServer.invites.forgetTitle')}
          message={t('clowderServer.invites.forgetConfirmDesc')}
          confirmLabel={t('clowderServer.invites.forgetProject')}
          destructive
          busy={busy}
          onOpenChange={setConfirmingForget}
          onConfirm={() => {
            const target = forgettable;
            setConfirmingForget(false);
            if (!target || target.serverId !== flow.serverId || serverProjectConnectedHere(target.serverId, target.projectId)) {
              setForgettable(null);
              return;
            }
            void forgetServerProjectHere(target.serverId, target.projectId).then((done) => {
              setForgettable(null);
              if (done) toast.success(t('clowderServer.invites.forgotten'));
              else toast.error(t('clowderServer.error.unknown'));
            });
          }}
        />
        {busy ? (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 size={14} className="animate-spin" />
            {t('clowderServer.connect.busy')}
          </p>
        ) : null}

        {flow.step === 'code' || flow.step === 'register' || flow.step === 'accept' || flow.step === 'login' || flow.step === 'recover' ? (
          <DialogFooter>
            {flow.step !== 'code' && !login ? (
              <Button type="button" variant="outline" disabled={busy} onClick={() => { setForgettable(null); setAcceptError(null); setConfirmingForget(false); dispatch({ type: 'back' }); }}>
                {t('clowderServer.connect.back')}
              </Button>
            ) : null}
            {flow.step === 'code' ? (
              <Button type="button" disabled={busy || !codeText.trim()} onClick={() => void inspect()}>{t('clowderServer.connect.next')}</Button>
            ) : flow.step === 'register' ? (
              <Button type="button" disabled={busy} onClick={() => void register()}>{t('clowderServer.register.submit')}</Button>
            ) : flow.step === 'accept' ? (
              <Button type="button" disabled={busy} onClick={() => void accept()}>{t('clowderServer.invites.accept')}</Button>
            ) : flow.step === 'login' ? (
              <Button type="button" disabled={busy || !url.trim() || !username.trim() || !password} onClick={() => void doLogin()}>
                {t('clowderServer.login.submit')}
              </Button>
            ) : (
              <Button type="button" disabled={busy || !url.trim() || !username.trim() || !recoveryCode.trim()} onClick={() => void recover()}>
                {t('clowderServer.recover.submit')}
              </Button>
            )}
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
};

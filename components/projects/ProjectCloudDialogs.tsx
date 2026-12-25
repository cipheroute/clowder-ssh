/**
 * «Создать проект» and «Войти вручную» (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.5, 10.2 A4). The rules live in
 * projectLifecycle.ts (name, group 3.2, cloud 3.24 with the probe, master
 * key, the project file); these dialogs only collect the fields and show
 * the refusal. Nothing is stored on a refusal.
 *
 * «Вставить приглашение» comes with A7 (1.2).
 *
 * 1.2: «Новая группа…» in the group picker of «Создать проект» (7.4, 7.5
 * step 2): a name field, checked as typed (`checkNewProjectGroupName`) and
 * again in `createProject` against the vault as it is then (before and
 * after the cloud check); the group is added to the vault only once the
 * project is created — «Отмена» or a refusal leaves nothing behind.
 */
import { Cloud, Loader2, RefreshCw } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import {
  EMPTY_PROJECT_CLOUD_DRAFT,
  generateProjectMasterKey,
  projectFileNameForId,
  readProjectCloudDraft,
  type ProjectCloudDraft,
} from '../../application/state/projects/projectCloudForm';
import { checkNewProjectGroupName } from '../../application/state/projects/projectGroupChecks';
import {
  createProject,
  joinProject,
  type ProjectLifecycleEnvironment,
  type ProjectLifecycleResult,
} from '../../application/state/projects/projectLifecycle';
import { createWindowProjectLifecycleEnvironment } from '../../application/state/projects/projectLifecycleEnvironment';
import { describeProjectCloudWarnings, describeProjectLifecycleRefusal } from '../../application/state/projects/projectLifecycleView';
import type { ClowderProjectId } from '../../domain/clowderProjects';
import type { WebDAVAuthType } from '../../domain/sync';
import { formatTeamMessage, type Translate } from '../cloud-sync/TeamSyncSections';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { toast } from '../ui/toast';

const NEW_GROUP_NONE = '__clowder_no_group__';
/** 1.2: «Новая группа…» in the group picker. */
const NEW_GROUP_NEW = '__clowder_new_group__';

/** The cloud fields: S3/B2 or WebDAV (stage A). */
const ProjectCloudFields: React.FC<{
  t: Translate;
  draft: ProjectCloudDraft;
  onChange: (draft: ProjectCloudDraft) => void;
  disabled: boolean;
}> = ({ t, draft, onChange, disabled }) => {
  const [showSecret, setShowSecret] = useState(false);
  const s3 = (patch: Partial<ProjectCloudDraft['s3']>) => onChange({ ...draft, s3: { ...draft.s3, ...patch } });
  const webdav = (patch: Partial<ProjectCloudDraft['webdav']>) => onChange({ ...draft, webdav: { ...draft.webdav, ...patch } });
  const secretType = showSecret ? 'text' : 'password';
  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <Label>{t('projects.cloud.form.provider')}</Label>
        <Select
          value={draft.provider}
          disabled={disabled}
          onValueChange={(value) => onChange({ ...draft, provider: value === 'webdav' ? 'webdav' : 's3' })}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="s3">{t('cloudSync.provider.s3')}</SelectItem>
            <SelectItem value="webdav">{t('cloudSync.provider.webdav')}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {draft.provider === 's3' ? (
        <>
          <div className="space-y-2">
            <Label>{t('cloudSync.s3.endpoint')}</Label>
            <Input value={draft.s3.endpoint} disabled={disabled} onChange={(event) => s3({ endpoint: event.target.value })} placeholder="https://s3.eu-central-003.backblazeb2.com" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-2">
              <Label>{t('cloudSync.s3.region')}</Label>
              <Input value={draft.s3.region} disabled={disabled} onChange={(event) => s3({ region: event.target.value })} placeholder="eu-central-003" />
            </div>
            <div className="space-y-2">
              <Label>{t('cloudSync.s3.bucket')}</Label>
              <Input value={draft.s3.bucket} disabled={disabled} onChange={(event) => s3({ bucket: event.target.value })} />
            </div>
          </div>
          <div className="space-y-2">
            <Label>{t('cloudSync.s3.prefix')}</Label>
            <Input value={draft.s3.prefix} disabled={disabled} onChange={(event) => s3({ prefix: event.target.value })} />
          </div>
          <div className="space-y-2">
            <Label>{t('cloudSync.s3.accessKeyId')}</Label>
            <Input value={draft.s3.accessKeyId} disabled={disabled} autoComplete="off" onChange={(event) => s3({ accessKeyId: event.target.value })} />
          </div>
          <div className="space-y-2">
            <Label>{t('cloudSync.s3.secretAccessKey')}</Label>
            <Input type={secretType} value={draft.s3.secretAccessKey} disabled={disabled} autoComplete="off" onChange={(event) => s3({ secretAccessKey: event.target.value })} />
          </div>
          <div className="space-y-2">
            <Label>{t('cloudSync.s3.sessionToken')}</Label>
            <Input type={secretType} value={draft.s3.sessionToken} disabled={disabled} autoComplete="off" onChange={(event) => s3({ sessionToken: event.target.value })} />
          </div>
          <label className="flex items-center gap-2 text-sm text-muted-foreground select-none">
            <input type="checkbox" className="accent-primary" checked={draft.s3.forcePathStyle} disabled={disabled} onChange={(event) => s3({ forcePathStyle: event.target.checked })} />
            {t('cloudSync.s3.forcePathStyle')}
          </label>
          <label className="flex items-center gap-2 text-sm text-muted-foreground select-none">
            <input type="checkbox" className="accent-primary" checked={draft.s3.allowInsecure} disabled={disabled} onChange={(event) => s3({ allowInsecure: event.target.checked })} />
            {t('cloudSync.s3.allowInsecure')}
          </label>
        </>
      ) : (
        <>
          <div className="space-y-2">
            <Label>{t('cloudSync.webdav.endpoint')}</Label>
            <Input value={draft.webdav.endpoint} disabled={disabled} onChange={(event) => webdav({ endpoint: event.target.value })} placeholder="https://dav.example.com/remote.php/webdav/" />
          </div>
          <div className="space-y-2">
            <Label>{t('cloudSync.webdav.authType')}</Label>
            <Select value={draft.webdav.authType} disabled={disabled} onValueChange={(value) => webdav({ authType: value as WebDAVAuthType })}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="basic">{t('cloudSync.webdav.auth.basic')}</SelectItem>
                <SelectItem value="digest">{t('cloudSync.webdav.auth.digest')}</SelectItem>
                <SelectItem value="token">{t('cloudSync.webdav.auth.token')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {draft.webdav.authType === 'token' ? (
            <div className="space-y-2">
              <Label>{t('cloudSync.webdav.token')}</Label>
              <Input type={secretType} value={draft.webdav.token} disabled={disabled} onChange={(event) => webdav({ token: event.target.value })} />
            </div>
          ) : (
            <>
              <div className="space-y-2">
                <Label>{t('cloudSync.webdav.username')}</Label>
                <Input value={draft.webdav.username} disabled={disabled} autoComplete="off" onChange={(event) => webdav({ username: event.target.value })} />
              </div>
              <div className="space-y-2">
                <Label>{t('cloudSync.webdav.password')}</Label>
                <Input type={secretType} value={draft.webdav.password} disabled={disabled} autoComplete="off" onChange={(event) => webdav({ password: event.target.value })} />
              </div>
            </>
          )}
          <label className="flex items-center gap-2 text-sm text-muted-foreground select-none">
            <input type="checkbox" className="accent-primary" checked={draft.webdav.allowInsecure} disabled={disabled} onChange={(event) => webdav({ allowInsecure: event.target.checked })} />
            {t('cloudSync.webdav.allowInsecure')}
          </label>
          <p className="text-xs text-amber-600 dark:text-amber-400">{t('projects.cloud.form.webdavWarning')}</p>
        </>
      )}
      <label className="flex items-center gap-2 text-sm text-muted-foreground select-none">
        <input type="checkbox" className="accent-primary" checked={showSecret} onChange={(event) => setShowSecret(event.target.checked)} />
        {t('cloudSync.s3.showSecret')}
      </label>
      <p className="text-xs text-muted-foreground">{t('projects.cloud.form.isolationHint')}</p>
    </div>
  );
};

/** The outcome of a create or join: the refusal text, else the warnings as toasts. */
function useLifecycleOutcome(t: Translate) {
  const [error, setError] = useState<string | null>(null);
  const settle = useCallback((result: ProjectLifecycleResult): ClowderProjectId | null => {
    if (result.status === 'refused') {
      setError(formatTeamMessage(t, describeProjectLifecycleRefusal(result.refusal)));
      return null;
    }
    for (const warning of describeProjectCloudWarnings(result.warnings)) toast.warning(formatTeamMessage(t, warning));
    setError(null);
    return result.projectId;
  }, [t]);
  return { error, setError, settle };
}

export interface CreateProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The top-level groups of the vault no project takes (3.2, № 10). */
  groupPaths: readonly string[];
  onCreated: (projectId: ClowderProjectId, name: string) => void;
  /**
   * 1.2: adds a new top-level group to the vault — called once the project
   * is created on it. Absent: no «Новая группа…» (only existing groups);
   * the Projects tab passes it only once this window's vault has loaded.
   */
  onCreateGroup?: (groupPath: string) => void;
  /** 1.2: every group path of the vault (a new group's name must be none of them). */
  existingGroupPaths?: readonly string[];
  /** 1.2: every snippet package path of the vault with its parents (the project would take their snippets, 3.1). */
  existingScriptPaths?: readonly string[];
  /** The lifecycle's environment (this window's by default; tests pass a fake one). */
  createEnvironment?: () => ProjectLifecycleEnvironment;
}

export const CreateProjectDialog: React.FC<CreateProjectDialogProps> = ({
  open, onOpenChange, groupPaths, onCreated, onCreateGroup, existingGroupPaths = [], existingScriptPaths = [],
  createEnvironment = createWindowProjectLifecycleEnvironment,
}) => {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [groupPath, setGroupPath] = useState('');
  // 1.2 «Новая группа…»: the picker's choice and the typed name (shown once typed).
  const [newGroup, setNewGroup] = useState<{ chosen: boolean; name: string; touched: boolean }>({ chosen: false, name: '', touched: false });
  // The picker gives focus back to itself on close: once «Новая группа…» is chosen, the name field takes it.
  const newGroupInputRef = useRef<HTMLInputElement>(null);
  const focusNewGroupRef = useRef(false);
  // The vault as it is now: another window or a personal pull may bring a group or a package while the cloud is checked.
  const vaultPathsRef = useRef({ groups: existingGroupPaths, scripts: existingScriptPaths });
  useEffect(() => {
    vaultPathsRef.current = { groups: existingGroupPaths, scripts: existingScriptPaths };
  }, [existingGroupPaths, existingScriptPaths]);
  const [draft, setDraft] = useState<ProjectCloudDraft>(EMPTY_PROJECT_CLOUD_DRAFT);
  const [masterKey, setMasterKey] = useState('');
  const [memberName, setMemberName] = useState('');
  const [busy, setBusy] = useState(false);
  const { error, setError, settle } = useLifecycleOutcome(t);
  useEffect(() => {
    if (!open) return;
    setName('');
    setGroupPath('');
    setNewGroup({ chosen: false, name: '', touched: false });
    setDraft(EMPTY_PROJECT_CLOUD_DRAFT);
    setMasterKey(generateProjectMasterKey());
    setMemberName('');
    setError(null);
  }, [open, setError]);
  const groupOptions = useMemo(() => [...groupPaths], [groupPaths]);
  const canCreateGroup = Boolean(onCreateGroup);
  const creatingGroup = canCreateGroup && newGroup.chosen;
  const newGroupCheck = useMemo(
    () => (creatingGroup ? checkNewProjectGroupName(newGroup.name, existingGroupPaths, existingScriptPaths) : null),
    [creatingGroup, existingGroupPaths, existingScriptPaths, newGroup.name],
  );
  const newGroupError = newGroupCheck && newGroupCheck.ok === false && newGroup.touched
    ? t(`projects.create.newGroup.${newGroupCheck.reason}`, { group: newGroupCheck.groupPath })
    : null;
  /** The group the project takes: the picked one, or the new one once its name is fine. */
  const chosenGroupPath = creatingGroup ? (newGroupCheck?.ok ? newGroupCheck.groupPath : '') : groupPath;
  const submit = useCallback(async () => {
    const cloud = readProjectCloudDraft(draft);
    if (cloud.status === 'invalid') {
      setError(t(cloud.key));
      return;
    }
    if (!chosenGroupPath) return;
    setBusy(true);
    setError(null);
    try {
      const result = await createProject(createEnvironment(), {
        name, groupPath: chosenGroupPath, cloud: cloud.cloud, masterKey, memberName,
        // 1.2: the new group's name once more, against the vault as it is then (before and after the cloud check).
        checkNewGroup: creatingGroup
          ? () => checkNewProjectGroupName(chosenGroupPath, vaultPathsRef.current.groups, vaultPathsRef.current.scripts)
          : undefined,
      });
      const projectId = settle(result);
      if (projectId) {
        // 1.2: the new group comes into the vault with the project, before its page opens (first upload).
        if (creatingGroup) onCreateGroup?.(chosenGroupPath);
        toast.success(t('projects.create.done', { project: name.trim() }));
        onCreated(projectId, name.trim());
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }, [chosenGroupPath, createEnvironment, creatingGroup, draft, masterKey, memberName, name, onCreateGroup, onCreated, setError, settle, t]);

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="sm:max-w-[520px] max-h-[85vh] overflow-y-auto z-[70] grid-cols-[minmax(0,1fr)]">
        <DialogHeader>
          <DialogTitle>{t('projects.create.title')}</DialogTitle>
          <DialogDescription>{t('projects.create.desc')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label>{t('projects.create.name')}</Label>
            <Input value={name} maxLength={100} disabled={busy} onChange={(event) => setName(event.target.value)} />
          </div>
          <div className="space-y-2">
            <Label>{t('projects.create.group')}</Label>
            {groupOptions.length > 0 || canCreateGroup ? (
              <Select
                value={creatingGroup ? NEW_GROUP_NEW : groupPath || NEW_GROUP_NONE}
                disabled={busy}
                onValueChange={(value) => {
                  focusNewGroupRef.current = value === NEW_GROUP_NEW;
                  setNewGroup((current) => ({ ...current, chosen: value === NEW_GROUP_NEW }));
                  setGroupPath(value === NEW_GROUP_NONE || value === NEW_GROUP_NEW ? '' : value);
                }}
              >
                <SelectTrigger className="min-w-0" data-project-group-picker>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent
                  // 1.2: a long group name wraps inside the window instead of pushing the list past its edge (k4 rule).
                  className="max-w-[min(var(--radix-select-content-available-width),calc(100vw-2rem))]"
                  onCloseAutoFocus={(event) => {
                    if (!focusNewGroupRef.current) return;
                    focusNewGroupRef.current = false;
                    event.preventDefault();
                    newGroupInputRef.current?.focus();
                  }}
                >
                  <SelectItem value={NEW_GROUP_NONE}>{t('projects.create.groupChoose')}</SelectItem>
                  {groupOptions.map((path) => <SelectItem key={path} value={path} className="whitespace-normal [overflow-wrap:anywhere]">{path}</SelectItem>)}
                  {canCreateGroup ? <SelectItem value={NEW_GROUP_NEW}>{t('projects.create.newGroup')}</SelectItem> : null}
                </SelectContent>
              </Select>
            ) : null}
            {creatingGroup ? (
              <div className="space-y-1.5" data-project-new-group>
                <Input
                  ref={newGroupInputRef}
                  value={newGroup.name}
                  maxLength={100}
                  disabled={busy}
                  aria-label={t('projects.create.newGroupName')}
                  placeholder={t('projects.create.newGroupName')}
                  aria-invalid={newGroupError ? true : undefined}
                  onChange={(event) => {
                    const value = event.target.value;
                    setNewGroup((current) => ({ ...current, name: value, touched: true }));
                  }}
                />
                {newGroupError ? <p role="alert" className="text-xs text-red-500 [overflow-wrap:anywhere]">{newGroupError}</p> : null}
                <p className="text-xs text-muted-foreground">{t('projects.create.newGroupHint')}</p>
              </div>
            ) : null}
            {/* With «Новая группа…» chosen, its own hint under the field says it all. */}
            {creatingGroup ? null : (
              <p className="text-xs text-muted-foreground">
                {canCreateGroup
                  ? t('projects.create.groupHintNew')
                  : groupOptions.length > 0 ? t('projects.create.groupHint') : t('projects.create.noGroups')}
              </p>
            )}
          </div>
          <ProjectCloudFields t={t} draft={draft} onChange={setDraft} disabled={busy} />
          <div className="space-y-2">
            <Label>{t('projects.create.masterKey')}</Label>
            <div className="flex gap-2">
              <Input value={masterKey} disabled={busy} autoComplete="off" onChange={(event) => setMasterKey(event.target.value)} />
              <Button type="button" variant="outline" size="sm" className="gap-1.5" disabled={busy} onClick={() => setMasterKey(generateProjectMasterKey())}>
                <RefreshCw size={14} />
                {t('projects.create.generate')}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">{t('projects.create.masterKeyHint')}</p>
          </div>
          <div className="space-y-2">
            <Label>{t('projects.member.name')}</Label>
            <Input value={memberName} maxLength={100} disabled={busy} placeholder={t('projects.member.namePlaceholder')} onChange={(event) => setMemberName(event.target.value)} />
          </div>
          {error ? <p role="alert" className="text-sm text-red-500 break-words">{error}</p> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
          <Button className="gap-2" disabled={busy || !chosenGroupPath || !name.trim()} onClick={() => void submit()}>
            {busy ? <Loader2 size={16} className="animate-spin" /> : <Cloud size={16} />}
            {busy ? t('projects.create.checking') : t('projects.create.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export interface JoinProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onJoined: (projectId: ClowderProjectId, name: string) => void;
}

export const JoinProjectDialog: React.FC<JoinProjectDialogProps> = ({ open, onOpenChange, onJoined }) => {
  const { t } = useI18n();
  const [uid, setUid] = useState('');
  const [fileName, setFileName] = useState('');
  const [fileNameEdited, setFileNameEdited] = useState(false);
  const [name, setName] = useState('');
  const [draft, setDraft] = useState<ProjectCloudDraft>(EMPTY_PROJECT_CLOUD_DRAFT);
  const [masterKey, setMasterKey] = useState('');
  const [memberName, setMemberName] = useState('');
  const [busy, setBusy] = useState(false);
  const { error, setError, settle } = useLifecycleOutcome(t);
  useEffect(() => {
    if (!open) return;
    setUid('');
    setFileName('');
    setFileNameEdited(false);
    setName('');
    setDraft(EMPTY_PROJECT_CLOUD_DRAFT);
    setMasterKey('');
    setMemberName('');
    setError(null);
  }, [open, setError]);
  useEffect(() => {
    if (!fileNameEdited) setFileName(projectFileNameForId(uid));
  }, [fileNameEdited, uid]);
  const submit = useCallback(async () => {
    const cloud = readProjectCloudDraft(draft);
    if (cloud.status === 'invalid') {
      setError(t(cloud.key));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await joinProject(createWindowProjectLifecycleEnvironment(), {
        uid, fileName, cloud: cloud.cloud, masterKey, ...(name.trim() ? { name: name.trim() } : {}), memberName,
      });
      const projectId = settle(result);
      if (projectId) {
        toast.success(t('projects.join.done'));
        onJoined(projectId, name.trim());
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }, [draft, fileName, masterKey, memberName, name, onJoined, setError, settle, t, uid]);

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="sm:max-w-[520px] max-h-[85vh] overflow-y-auto z-[70] grid-cols-[minmax(0,1fr)]">
        <DialogHeader>
          <DialogTitle>{t('projects.join.title')}</DialogTitle>
          <DialogDescription>{t('projects.join.desc')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-2">
              <Label>{t('projects.join.uid')}</Label>
              <Input value={uid} disabled={busy} autoComplete="off" placeholder="p…" onChange={(event) => setUid(event.target.value.trim().toLowerCase())} />
            </div>
            <div className="space-y-2">
              <Label>{t('projects.join.fileName')}</Label>
              <Input value={fileName} disabled={busy} autoComplete="off" onChange={(event) => {
                setFileNameEdited(true);
                setFileName(event.target.value);
              }} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">{t('projects.join.idHint')}</p>
          <div className="space-y-2">
            <Label>{t('projects.join.name')}</Label>
            <Input value={name} maxLength={100} disabled={busy} onChange={(event) => setName(event.target.value)} />
          </div>
          <ProjectCloudFields t={t} draft={draft} onChange={setDraft} disabled={busy} />
          <div className="space-y-2">
            <Label>{t('projects.create.masterKey')}</Label>
            <Input type="password" value={masterKey} disabled={busy} autoComplete="off" onChange={(event) => setMasterKey(event.target.value)} />
          </div>
          <div className="space-y-2">
            <Label>{t('projects.member.name')}</Label>
            <Input value={memberName} maxLength={100} disabled={busy} placeholder={t('projects.member.namePlaceholder')} onChange={(event) => setMemberName(event.target.value)} />
          </div>
          {error ? <p role="alert" className="text-sm text-red-500 break-words">{error}</p> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
          <Button className="gap-2" disabled={busy || !uid || !fileName || !masterKey} onClick={() => void submit()}>
            {busy ? <Loader2 size={16} className="animate-spin" /> : <Cloud size={16} />}
            {busy ? t('projects.create.checking') : t('projects.join.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

/**
 * Fork (clowder server, B4): the projects of an account on its server, under
 * its card (docs/clowder/server-design.md 9): each with its role and
 * «Подключить» (it joins «Проекты» here; the first round takes its group
 * from the project) or «Открыть» when it is here; «Создать проект» when the
 * account may create projects (a new project for one of the free top-level
 * groups). Invites and members come with B5.
 */
import { FolderPlus, Loader2, Plug, RefreshCw } from 'lucide-react';
import React, { useCallback, useEffect, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { serverAccountsStore } from '../../application/state/clowderServer/serverAccountsStore';
import {
  connectServerProject,
  createWindowServerProject,
  listWindowServerProjects,
  type ServerProjectListing,
  type ServerProjectsError,
} from '../../application/state/clowderServer/serverProjects';
import { describeProjectGroupRefusal } from '../../application/state/projects/projectLifecycleView';
import type { ClowderProjectId } from '../../domain/clowderProjects';
import { serverErrorMessageKey, type ClowderServerAccount } from '../../domain/clowderServer/accounts';
import { formatTeamMessage, type Translate } from '../cloud-sync/TeamSyncSections';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { toast } from '../ui/toast';

const NO_GROUP = '__clowder_server_no_group__';

export function describeServerProjectsError(t: Translate, error: ServerProjectsError): string {
  switch (error.code) {
    case 'server':
      return t(serverErrorMessageKey(error.error.code));
    case 'group':
      return formatTeamMessage(t, describeProjectGroupRefusal(error.refusal));
    default:
      return t(`clowderServer.projects.error.${error.code}`);
  }
}

/** The list itself: no state, no bridge. */
export const ServerProjectsList: React.FC<{
  t: Translate;
  projects: readonly ServerProjectListing[];
  busy: boolean;
  onConnect: (listing: ServerProjectListing) => void;
  onOpen: (projectId: ClowderProjectId) => void;
  onLeave?: (listing: ServerProjectListing) => void;
}> = ({ t, projects, busy, onConnect, onOpen, onLeave }) => (
  projects.length > 0 ? (
    <ul className="space-y-1.5">
      {projects.map((project) => (
        <li key={project.projectId} className="flex flex-wrap items-center justify-between gap-2 text-sm" data-server-project={project.projectId}>
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {project.name || t('clowderServer.projects.unnamed', { id: project.projectId.slice(0, 8) })}
            <span className="ml-2 text-xs text-muted-foreground">{t(`clowderServer.role.${project.role}`)}</span>
            {project.keyMissing ? (
              <span className="ml-2 text-xs text-amber-700 dark:text-amber-300" title={t('clowderServer.problem.keyUnverified')}>
                {t('clowderServer.projects.keyUnverified')}
              </span>
            ) : null}
          </span>
          {project.keyMissing && !project.hereAs ? (
            onLeave ? (
              <Button size="sm" variant="outline" className="h-auto min-h-7 shrink-0 whitespace-normal py-1 [overflow-wrap:anywhere]" disabled={busy} onClick={() => onLeave(project)}>
                {t('clowderServer.leave.button')}
              </Button>
            ) : null
          ) : project.hereAs ? (
            <Button size="sm" variant="ghost" className="h-7 shrink-0" onClick={() => onOpen(project.hereAs as ClowderProjectId)}>
              {t('projects.list.open')}
            </Button>
          ) : (
            <Button size="sm" variant="outline" className="h-7 shrink-0 gap-1.5" disabled={busy} onClick={() => onConnect(project)}>
              <Plug size={13} />
              {t('clowderServer.projects.connect')}
            </Button>
          )}
        </li>
      ))}
    </ul>
  ) : (
    <p className="text-xs text-muted-foreground">{t('clowderServer.projects.empty')}</p>
  )
);

export const CreateServerProjectDialog: React.FC<{
  account: ClowderServerAccount | null;
  groupPaths: readonly string[];
  onOpenChange: (open: boolean) => void;
  onCreated: (projectId: ClowderProjectId) => void;
}> = ({ account, groupPaths, onOpenChange, onCreated }) => {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [groupPath, setGroupPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!account) return;
    setName('');
    setGroupPath('');
    setError(null);
  }, [account]);
  const submit = async () => {
    if (!account) return;
    setBusy(true);
    setError(null);
    const result = await createWindowServerProject(account, { name, groupPath });
    setBusy(false);
    if (result.ok === false) {
      setError(describeServerProjectsError(t, result.error));
      return;
    }
    toast.success(t('clowderServer.projects.created', { project: name.trim() }));
    onCreated(result.projectId);
  };
  return (
    <Dialog open={account !== null} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="sm:max-w-[480px] z-[70]">
        <DialogHeader>
          <DialogTitle>{t('clowderServer.projects.createTitle')}</DialogTitle>
          <DialogDescription>{t('clowderServer.projects.createDesc')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label>{t('projects.create.name')}</Label>
            <Input value={name} maxLength={64} disabled={busy} onChange={(event) => setName(event.target.value)} />
          </div>
          <div className="space-y-2">
            <Label>{t('projects.create.group')}</Label>
            {groupPaths.length > 0 ? (
              <Select value={groupPath || NO_GROUP} disabled={busy} onValueChange={(value) => setGroupPath(value === NO_GROUP ? '' : value)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_GROUP}>{t('projects.create.groupChoose')}</SelectItem>
                  {groupPaths.map((path) => <SelectItem key={path} value={path}>{path}</SelectItem>)}
                </SelectContent>
              </Select>
            ) : null}
            <p className="text-xs text-muted-foreground">
              {groupPaths.length > 0 ? t('projects.create.groupHint') : t('projects.create.noGroups')}
            </p>
          </div>
          {error ? <p role="alert" className="text-sm text-red-500 break-words">{error}</p> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
          <Button className="gap-2" disabled={busy || !groupPath || !name.trim()} onClick={() => void submit()}>
            {busy ? <Loader2 size={16} className="animate-spin" /> : <FolderPlus size={16} />}
            {t('clowderServer.projects.createSubmit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

/** The container under an account card. */
export const ServerProjectsPanel: React.FC<{
  account: ClowderServerAccount;
  onCreate: () => void;
  onOpenProject: (projectId: ClowderProjectId) => void;
}> = ({ account, onCreate, onOpenProject }) => {
  const { t } = useI18n();
  const [projects, setProjects] = useState<ServerProjectListing[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const result = await listWindowServerProjects(account);
    if (result.ok === false) {
      setError(describeServerProjectsError(t, result.error));
      return;
    }
    setError(null);
    setProjects(result.projects);
  }, [account, t]);
  useEffect(() => {
    void load();
  }, [load]);
  const connect = async (listing: ServerProjectListing) => {
    setBusy(true);
    const result = connectServerProject(account, listing);
    setBusy(false);
    if (result.ok === false) {
      toast.error(describeServerProjectsError(t, result.error));
      return;
    }
    toast.success(t('clowderServer.projects.connected', { project: listing.name }));
    await load();
    onOpenProject(result.projectId);
  };
  const leaveUnkeyed = async (listing: ServerProjectListing) => {
    setBusy(true);
    const result = await serverAccountsStore.call('clowderServerLeave', { serverId: account.serverId, projectId: listing.projectId });
    setBusy(false);
    if ('error' in result) {
      toast.error(t(serverErrorMessageKey(result.error.code)));
      return;
    }
    toast.success(t('clowderServer.leave.done', { project: listing.name || listing.projectId.slice(0, 8) }));
    await load();
  };
  return (
    <div className="space-y-2 border-t border-border pt-3" data-server-projects={account.serverId}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">{t('clowderServer.projects.title')}</span>
        <Button size="sm" variant="ghost" className="h-7 w-7 p-0" aria-label={t('clowderServer.projects.refresh')} onClick={() => void load()}>
          <RefreshCw size={13} />
        </Button>
      </div>
      {error ? <p className="text-xs text-red-600 dark:text-red-400">{error}</p> : null}
      {projects ? <ServerProjectsList t={t} projects={projects} busy={busy} onConnect={(listing) => void connect(listing)} onOpen={onOpenProject} onLeave={(listing) => void leaveUnkeyed(listing)} /> : null}
      {account.canCreateProjects ? (
        <Button size="sm" variant="outline" className="gap-1.5" onClick={onCreate}>
          <FolderPlus size={14} />
          {t('clowderServer.projects.create')}
        </Button>
      ) : null}
    </div>
  );
};

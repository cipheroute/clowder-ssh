/**
 * The windows of the key spaces (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.2, 3.5, 3.15, 10.2 A2d): «Ключ не из
 * этого проекта», «Добавить всё в проект», the move into a project, the
 * older copy (3.5, No. 52) and the second confirmation for another
 * project's item (No. 53). Mounted once in the main window.
 */

import React, { useEffect } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import type { SpaceDialogItem, SpaceDialogModel } from '../../application/state/projects/projectSpaceGuard';
// Fork (clowder projects, A3b, 3.13): what a round of this window tells about removals.
import {
  PROJECT_REMOVAL_NOTICES_EVENT,
  type ProjectRemovalNotice,
} from '../../application/state/projects/projectRemovals';
import { SERVER_PROJECT_REMOVED_EVENT } from '../../domain/clowderServer/members';
import { toast } from '../ui/toast';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { usePendingProjectSpaceDialog, type PendingSpaceDialog } from './projectSpaceDialogStore';
import { useProjectWhoNoticeToasts } from './ProjectWhoChanged'; // 1.2 A6 (7.7)

type Translate = (key: string, values?: Record<string, string | number>) => string;

const quoteList = (items: readonly SpaceDialogItem[]) => items.map((item) => `«${item.label}»`).join(', ');

/** «15.10» (A3b, 7.2: when an item was removed in the project). */
const shortDate = (at: number): string => {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return '';
  const two = (value: number) => String(value).padStart(2, '0');
  return `${two(date.getDate())}.${two(date.getMonth() + 1)}`;
};

/** How many host names the window 7.3 lists before «…». */
const DELETE_HOSTS_SHOWN = 3;

/** The lines and the buttons of one window. */
export function describeSpaceDialog(t: Translate, model: SpaceDialogModel): {
  title: string;
  lines: string[];
  confirm?: string;
  extra?: { label: string; answer: 'useOlder' | 'newCopy' | 'exportOnly' };
  cancel: string;
} {
  const cancel = t('common.cancel');
  switch (model.kind) {
    case 'addOne': {
      const { item } = model;
      const values = { item: item.label, project: model.projectName, for: model.forLabel ?? '', source: item.sourceProjectName ?? '' };
      // 1.1.1 (k5): asked only after the upload of a key — it is on the host, «Отмена» only does not assign.
      const addCancel = model.exported ? t('projects.space.dontAssign') : cancel;
      if (model.step === 'otherProject') {
        return {
          title: t('projects.space.addOne.title'),
          lines: [t('projects.space.addOne.otherProject', values)],
          confirm: t('projects.space.otherProject.confirm', values),
          cancel: addCancel,
        };
      }
      // 3.6 п. 4: a connection form; 1.1.1 (k2, k5): «Экспорт ключа на хост», asked before the upload —
      // «Отмена» does nothing, «Только экспортировать, не назначать» is the extra answer.
      const exporting = model.cancelAs === 'exportWithoutAssign';
      const pickCancel = model.cancelAs === 'connectWithoutSave' ? t('projects.space.connectWithoutSave') : addCancel;
      const pickConfirm = model.cancelAs === 'connectWithoutSave'
        ? t('projects.space.addOne.confirmKey')
        : exporting ? t('projects.space.addOne.confirmKeyAssign')
          // 1.1.1: «Добавить в проект…» from a card menu assigns nothing — say only what happens.
          : !model.forLabel && !item.sourceProjectName ? t('projects.space.addOne.confirmNoTarget') : t('projects.space.addOne.confirm');
      const lines = [
        item.sourceProjectName
          ? t('projects.space.addOne.otherProject', values)
          : model.forLabel
            ? t('projects.space.addOne.personal', values)
            : t('projects.space.addOne.personalNoTarget', values),
        t('projects.space.addOne.copy', values),
      ];
      if (item.path) lines.push(t('projects.space.addOne.path', { path: item.path }));
      if (item.kind === 'identities') lines.push(t('projects.space.addOne.identity'));
      return {
        title: t('projects.space.addOne.title'),
        lines,
        confirm: pickConfirm,
        ...(exporting ? { extra: { label: t('projects.space.exportWithoutAssign'), answer: 'exportOnly' as const } } : {}),
        cancel: pickCancel,
      };
    }
    case 'addAll': {
      const values = { for: model.forLabel ?? '', project: model.projectName, items: quoteList(model.items) };
      if (model.step === 'otherProject') {
        const other = model.items.find((item) => item.sourceProjectName);
        return {
          title: t('projects.space.addAll.title'),
          lines: [t('projects.space.addOne.otherProject', {
            item: other?.label ?? '', source: other?.sourceProjectName ?? '', project: model.projectName,
          })],
          confirm: t('projects.space.otherProject.confirm', { project: model.projectName }),
          cancel,
        };
      }
      const lines = [t('projects.space.addAll.message', values)];
      for (const item of model.items) if (item.path) lines.push(t('projects.space.addOne.path', { path: item.path }));
      return { title: t('projects.space.addAll.title'), lines, confirm: t('projects.space.addAll.confirm'), cancel };
    }
    case 'move': {
      const values = { project: model.projectName, hosts: model.hosts.map((host) => `«${host}»`).join(', ') };
      if (model.step === 'otherProject') {
        const other = model.items.find((item) => item.sourceProjectName);
        return {
          title: t('projects.space.move.title', values),
          lines: [t('projects.space.addOne.otherProject', {
            item: other?.label ?? '', source: other?.sourceProjectName ?? '', project: model.projectName,
          })],
          confirm: t('projects.space.otherProject.confirm', { project: model.projectName }),
          cancel,
        };
      }
      const lines = model.hosts.length > 0 ? [t('projects.space.move.message', values)] : [];
      if (model.groups && model.groups.length > 0) {
        lines.push(t('projects.space.move.groupSettings', { project: model.projectName, groups: model.groups.map((group) => `«${group}»`).join(', ') }));
      }
      if (model.fromProjectName) lines.push(t('projects.space.move.fromProject', { from: model.fromProjectName }));
      if (model.items.length > 0) lines.push(t('projects.space.move.items', { items: quoteList(model.items) }));
      return {
        title: t('projects.space.move.title', values),
        lines,
        confirm: model.items.length > 0 ? t('projects.space.move.confirmAdd') : t('projects.space.move.confirm'),
        cancel,
      };
    }
    case 'olderCopy':
      return {
        title: t('projects.space.olderCopy.title'),
        lines: [t('projects.space.olderCopy.message', {
          project: model.projectName, item: model.label, copies: model.copies.map((copy) => `«${copy.label}»`).join(', '),
        })],
        confirm: t('projects.space.olderCopy.use'),
        extra: { label: t('projects.space.olderCopy.new'), answer: 'newCopy' },
        // 1.1.1 (k5): asked only after the upload of a key.
        cancel: model.exported ? t('projects.space.dontAssign') : cancel,
      };
    case 'deleteInProject': {
      // A3b, 7.3: «Удалить ключ «deploy» из проекта «Freedom»?».
      const values = { item: model.label, project: model.projectName };
      const lines = [t(`projects.space.delete.${model.itemKind}.message`, values)];
      if (model.hosts.length > 0) {
        const shown = model.hosts.slice(0, DELETE_HOSTS_SHOWN).join(', ');
        lines.push(t(`projects.space.delete.${model.itemKind}.hosts`, {
          count: model.hosts.length,
          hosts: model.hosts.length > DELETE_HOSTS_SHOWN ? `${shown}, …` : shown,
        }));
      }
      lines.push(t(`projects.space.delete.${model.itemKind}.leak`));
      return {
        title: t(`projects.space.delete.${model.itemKind}.title`, values),
        lines,
        confirm: t('projects.space.delete.confirm'),
        cancel,
      };
    }
    case 'removedInProject': {
      // A3b, 7.2: «Ключ «deploy» удалён в проекте «Freedom» (Иван, 15.10)» — only «Снять ссылку».
      // 1.1.1 (k5): «Экспорт ключа на хост» — nothing to unlink: «…не добавить и не назначить». Before the
      // upload the confirm only exports; after it (the key is on the host) only «Понятно».
      const tail = model.exportOnly || model.exported ? 'Export' : '';
      return {
        title: t('projects.space.removed.title'),
        // A3b fix r3: «Учётка «X» использует ключ «Y», удалённый в проекте…» — the removed item it would bring along.
        lines: model.items.map((item) => {
          const values = { item: item.label, project: model.projectName, date: shortDate(item.at), ...(item.via ? { via: item.via } : {}) };
          const text = item.via ? 'projects.space.removed.itemVia' : 'projects.space.removed.item';
          return item.byName ? t(`${text}By${tail}`, { ...values, by: item.byName }) : t(`${text}${tail}`, values);
        }),
        ...(model.exported ? {} : { confirm: t(model.exportOnly ? 'projects.space.exportWithoutAssign' : 'projects.space.removed.unlink') }),
        cancel: model.exported ? t('projects.space.notice.ok') : cancel,
      };
    }
    case 'groupRefused':
      // A4 (3.2): «Группа «Infra» уже занята проектом «P3»…» — refused, nothing changed.
      return {
        title: t('projects.space.groupRefused.title'),
        lines: [t(`projects.space.groupRefused.${model.reason}`, {
          project: model.projectName,
          group: model.groupPath,
          next: model.newGroupPath,
          other: model.otherProjectName ?? '',
          otherGroup: model.otherGroupPath ?? '',
        })],
        cancel: t('projects.space.notice.ok'),
      };
    case 'notice':
    default:
      return {
        title: t('projects.space.notice.title'),
        lines: [t(`projects.space.notice.${model.reason}`, { item: model.label ?? '' })],
        cancel: t('projects.space.notice.ok'),
      };
  }
}

/** A button whose label may be longer than the window: it wraps instead of overflowing. */
const WRAP_BUTTON = 'h-auto min-h-10 max-w-full whitespace-normal text-center [overflow-wrap:anywhere]';

/** One window, as `describeSpaceDialog` says. */
export const ProjectSpaceDialog: React.FC<{ pending: PendingSpaceDialog }> = ({ pending }) => {
  const { t } = useI18n();
  const view = describeSpaceDialog(t, pending.model);
  const confirmAnswer = pending.model.kind === 'olderCopy' ? 'useOlder' : 'confirm';
  return (
    <Dialog open onOpenChange={(open) => { if (!open) pending.answer('cancel'); }}>
      {/* 1.1.1 k4: one shrinkable column and wrapping buttons — long labels («Добавить ключ в проект и назначить») pushed the window past its edge. */}
      <DialogContent className="max-w-[calc(100vw-2rem)] grid-cols-[minmax(0,1fr)] sm:max-w-[460px]" data-project-space-dialog={pending.model.kind}>
        <DialogHeader className="min-w-0 pr-6">
          <DialogTitle>{view.title}</DialogTitle>
        </DialogHeader>
        <div className="space-y-2">
          {view.lines.map((line) => (
            <p key={line} className="whitespace-pre-wrap break-words text-sm text-muted-foreground [overflow-wrap:anywhere]">{line}</p>
          ))}
        </div>
        <DialogFooter className="gap-2 sm:flex-wrap sm:space-x-0">
          <Button type="button" variant="outline" className={WRAP_BUTTON} data-answer="cancel" onClick={() => pending.answer('cancel')}>
            {view.cancel}
          </Button>
          {view.extra ? (
            <Button type="button" variant="outline" className={WRAP_BUTTON} data-answer={view.extra.answer} onClick={() => pending.answer(view.extra!.answer)}>
              {view.extra.label}
            </Button>
          ) : null}
          {view.confirm ? (
            <Button type="button" className={WRAP_BUTTON} data-answer={confirmAnswer} onClick={() => pending.answer(confirmAnswer)}>
              {view.confirm}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

/** A3b (3.13 п. 3, п. 5, п. 8): the text of a round's notice about a removal. */
export function describeRemovalNotice(t: Translate, notice: ProjectRemovalNotice): string {
  if (notice.what === 'keptPersonal') return t('projects.removal.keptPersonal', { item: notice.label });
  if (notice.what === 'returnedReadOnly') return t('projects.removal.returnedReadOnly', { item: notice.label });
  return notice.byName
    ? t('projects.removal.returnedBy', { item: notice.label, by: notice.byName })
    : t('projects.removal.returned', { item: notice.label });
}

/**
 * A3b (3.13 п. 3, п. 5, п. 8): the notices of this window's rounds about
 * removals, as toasts — in the main window (`ProjectSpaceDialogHost`) and in
 * the settings window (the «Команда» tab runs rounds there too). Each round's
 * notices are shown once in a window, however many listeners are mounted.
 */
export function useProjectRemovalNoticeToasts(): void {
  const { t } = useI18n();
  useProjectWhoNoticeToasts(); // 1.2 A6 (7.7): and the notices about who changed what
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onNotices = (event: Event) => {
      const detail = (event as CustomEvent<{ notices?: ProjectRemovalNotice[]; shown?: boolean } | null>).detail;
      if (!detail || detail.shown) return;
      detail.shown = true;
      for (const notice of detail.notices ?? []) {
        const text = describeRemovalNotice(t as Translate, notice);
        if (notice.what === 'keptPersonal') toast.warning(text);
        else toast.info(text);
      }
    };
    window.addEventListener(PROJECT_REMOVAL_NOTICES_EVENT, onNotices);
    return () => window.removeEventListener(PROJECT_REMOVAL_NOTICES_EVENT, onNotices);
  }, [t]);
}

/** Fork (clowder server, B5, 5.4 п. 5): a server project this window let go because this account was removed. */
export function useServerProjectRemovedToasts(): void {
  const { t } = useI18n();
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onRemoved = (event: Event) => {
      const detail = (event as CustomEvent<{ name?: string } | null>).detail;
      toast.warning(t('clowderServer.removed.toast', { project: detail?.name ?? '' }));
    };
    window.addEventListener(SERVER_PROJECT_REMOVED_EVENT, onRemoved);
    return () => window.removeEventListener(SERVER_PROJECT_REMOVED_EVENT, onRemoved);
  }, [t]);
}

/** Shows the pending window of the spaces, if any (mount once). */
export const ProjectSpaceDialogHost: React.FC = () => {
  const pending = usePendingProjectSpaceDialog();
  useProjectRemovalNoticeToasts(); // A3b: the notices of this window's rounds about removals.
  useServerProjectRemovedToasts(); // Fork (clowder server, B5)
  return pending ? <ProjectSpaceDialog key={pending.id} pending={pending} /> : null;
};

export default ProjectSpaceDialogHost;

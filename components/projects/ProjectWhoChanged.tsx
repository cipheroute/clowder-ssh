/**
 * «Кто что изменил» in the windows (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.6, 7.7, 7.4; 10.2 A6 — Clowder 1.2).
 *
 * - `ProjectAuthorBadge`: the small mark next to the notes icon of a host,
 *   key, identity or proxy card of a project — its tooltip «Добавил: Иван,
 *   14.10 12:03. Изменил: Владелец, 15.10 09:12.» (none in the terminal side
 *   panel: it is not used there).
 * - `useProjectAuthorLine`: the same as one line under an editor's title.
 * - `ProjectWhoSections`: «Участники» and «Последние изменения» (50 rows) of
 *   a project page.
 * - `useProjectWhoNoticeToasts`: the notices of 7.7 of this window's rounds.
 *
 * Everything reads the device cache of the projects (`meta_cache_v1`) through
 * one store: one storage subscription for every card, read again only when a
 * cache, a project list or the device id changes.
 */
import { History } from 'lucide-react';
import React, { useEffect, useMemo, useSyncExternalStore } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { readOwnDeviceId, readProjectWhoChanged, type ProjectWhoChanged } from '../../application/state/projects/projectMeta';
import { readProjectSpaces } from '../../application/state/projects/projectSpaceState';
import {
  describeEditConflict,
  describeProjectItemAuthors,
  describeProjectMembers,
  describeRecentChanges,
  describeReplacedEdit,
  PROJECT_WHO_NOTICES_EVENT,
  subscribeProjectWhoStorage,
  type ProjectMemberParts,
  type ProjectWhoNotices,
  type WhoTranslate,
} from '../../application/state/projects/projectWhoChanged';
import { clowderMetaItemKey, type ClowderProjectId } from '../../domain/clowderProjects';
import {
  PERSONAL_SPACE_ID,
  spaceOfCredentialHere,
  spaceOfGroupPath,
  type ProjectCredentialKind,
  type ProjectSpace,
} from '../../domain/projectSpaces';
import { cn } from '../../lib/utils';
import { SettingCard, SettingsSection } from '../settings/settings-ui';
import { toast } from '../ui/toast';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';
import { subscribeProjectSpaces } from './useProjectSpaceGuard';

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

interface WhoSnapshot {
  projects: ProjectSpace[];
  /** Local project id → what its cache knows. */
  who: Map<string, ProjectWhoChanged>;
  ownDeviceId: string;
}

let version = 0;
let snapshot: { version: number; value: WhoSnapshot } | null = null;
const listeners = new Set<() => void>();
let unsubscribeSources: (() => void) | null = null;

const bump = () => {
  version += 1;
  for (const listener of [...listeners]) listener();
};

function subscribeWho(listener: () => void): () => void {
  listeners.add(listener);
  if (!unsubscribeSources && typeof window !== 'undefined') {
    const offStorage = subscribeProjectWhoStorage(bump);
    const offSpaces = subscribeProjectSpaces(bump);
    unsubscribeSources = () => {
      offStorage();
      offSpaces();
    };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && unsubscribeSources) {
      unsubscribeSources();
      unsubscribeSources = null;
      // Nothing follows the storage now: the next reader reads it again.
      snapshot = null;
    }
  };
}

function readWhoSnapshot(): WhoSnapshot {
  if (snapshot && snapshot.version === version) return snapshot.value;
  let value: WhoSnapshot;
  try {
    const projects = readProjectSpaces();
    const who = new Map<string, ProjectWhoChanged>();
    for (const project of projects) who.set(project.id, readProjectWhoChanged(project.id as ClowderProjectId, project.uid as ClowderProjectId));
    value = { projects, who, ownDeviceId: readOwnDeviceId() };
  } catch {
    value = { projects: [], who: new Map(), ownDeviceId: '' };
  }
  snapshot = { version, value };
  return value;
}

const useWhoSnapshot = (): WhoSnapshot => useSyncExternalStore(subscribeWho, readWhoSnapshot, readWhoSnapshot);

/** An item of a project as the marks name it: a host by its group, a key, identity or proxy by the lists. */
export type ProjectAuthorTarget =
  | { kind: 'hosts'; id: string; group?: string | null }
  | { kind: ProjectCredentialKind; id: string };

/** The text about an item, or null: a personal item, or no record. */
function authorTextOf(t: WhoTranslate, value: WhoSnapshot, target: ProjectAuthorTarget | null): string | null {
  if (!target?.id) return null;
  const space = target.kind === 'hosts'
    ? spaceOfGroupPath(target.group ?? '', value.projects)
    : spaceOfCredentialHere(target.kind, target.id, value.projects);
  if (space === PERSONAL_SPACE_ID) return null;
  const who = value.who.get(space);
  if (!who) return null;
  return describeProjectItemAuthors(t, who, clowderMetaItemKey(target.kind, target.id), value.ownDeviceId);
}

/** 7.6: the line under an editor's title (undefined: nothing to say). */
export function useProjectAuthorLine(target: ProjectAuthorTarget | null): string | undefined {
  const { t } = useI18n();
  const value = useWhoSnapshot();
  const kind = target?.kind;
  const id = target?.id;
  const group = target && target.kind === 'hosts' ? target.group ?? '' : null;
  return useMemo(() => {
    if (!kind || !id) return undefined;
    const exact: ProjectAuthorTarget = kind === 'hosts' ? { kind, id, group } : { kind, id };
    return authorTextOf(t as WhoTranslate, value, exact) ?? undefined;
  }, [group, id, kind, t, value]);
}

/** 7.6: the mark next to the notes icon of a card of a project's item; nothing for a personal item or without a record. */
export const ProjectAuthorBadge: React.FC<{ target: ProjectAuthorTarget; className?: string }> = ({ target, className }) => {
  const { t } = useI18n();
  const text = useProjectAuthorLine(target);
  if (!text) return null;
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          {/* Focusable: the keyboard opens the tooltip too; a key pressed on it is not the card's. */}
          <span
            role="img"
            tabIndex={0}
            aria-label={t('projects.who.badgeAria')}
            data-project-author-badge="true"
            className={cn(
              'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground',
              'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
              className,
            )}
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
            }}
          >
            <History size={12} aria-hidden />
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-[320px] whitespace-normal break-words">{text}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
};

/**
 * A card's name with the mark after it (keys, identities): the name as it
 * is while there is no mark (the upstream markup), else in a row that never
 * grows — the name truncates, the mark keeps its size (k4).
 */
export const ProjectAuthorTitle: React.FC<{ target: ProjectAuthorTarget; children: React.ReactNode }> = ({ target, children }) => {
  const text = useProjectAuthorLine(target);
  if (!text) return <>{children}</>;
  return (
    <div className="flex min-w-0 max-w-full items-center gap-1.5">
      {children}
      <ProjectAuthorBadge target={target} />
    </div>
  );
};

// ---------------------------------------------------------------------------
// The project page (7.4, 7.6)
// ---------------------------------------------------------------------------

/**
 * A member in a narrow row, the whole text in the title (k4):
 * - «(устройство …a1f3)» is short: it stays whole, the name truncates;
 * - a device label can be any length: it is cut first, with its own «…»,
 *   and the name keeps its place (it truncates only past the row less 4em
 *   left for the label).
 */
const MemberName: React.FC<{ full: string; parts: ProjectMemberParts; className?: string }> = ({ full, parts, className }) => {
  const label = parts.suffixKind === 'label';
  return (
    <span className={cn('flex min-w-0 max-w-full items-baseline overflow-hidden', className)} title={full} data-member-name="true">
      <span className={label ? 'max-w-[calc(100%_-_4em)] shrink-0 truncate' : 'min-w-[1.5em] truncate'}>{parts.name}</span>
      {/* A non-breaking space: a plain one at the start of the part would collapse. */}
      {parts.suffix ? (
        <span
          className={label ? 'min-w-0 truncate' : 'max-w-full shrink-0 truncate'}
          data-member-suffix="true"
          data-member-suffix-kind={parts.suffixKind ?? undefined}
        >
          {`\u00a0${parts.suffix}`}
        </span>
      ) : null}
    </span>
  );
};

/** «Участники» and «Последние изменения» of a project page. */
export const ProjectWhoSections: React.FC<{ projectId: ClowderProjectId }> = ({ projectId }) => {
  const { t } = useI18n();
  const value = useWhoSnapshot();
  const who = value.who.get(projectId) ?? null;
  const members = useMemo(
    () => (who ? describeProjectMembers(t as WhoTranslate, who.members, value.ownDeviceId) : []),
    [t, value.ownDeviceId, who],
  );
  const changes = useMemo(
    () => (who ? describeRecentChanges(t as WhoTranslate, who, value.ownDeviceId) : []),
    [t, value.ownDeviceId, who],
  );
  return (
    <>
      <SettingsSection title={t('projects.members.title')}>
        <SettingCard padded className="space-y-2">
          <p className="text-xs text-muted-foreground">{t('projects.members.desc')}</p>
          {members.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-project-members-empty="true">{t('projects.members.empty')}</p>
          ) : (
            <ul className="min-w-0 space-y-1" data-project-members="true">
              {members.map((member) => (
                <li key={member.deviceId} className="flex min-w-0 items-center gap-2 text-sm">
                  <MemberName full={member.name} parts={member.nameParts} />
                  {member.self ? (
                    <span className="shrink-0 text-xs text-muted-foreground">· {t('projects.members.self')}</span>
                  ) : null}
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">{t('projects.members.seen', { time: member.seen })}</span>
                </li>
              ))}
            </ul>
          )}
        </SettingCard>
      </SettingsSection>

      <SettingsSection title={t('projects.changes.title')}>
        <SettingCard padded className="space-y-2">
          <p className="text-xs text-muted-foreground">{t('projects.changes.desc')}</p>
          {changes.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-project-changes-empty="true">{t('projects.changes.empty')}</p>
          ) : (
            <div className="min-w-0 overflow-hidden" data-project-changes="true">
              <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto] gap-x-3 gap-y-1 text-xs">
                <span className="font-medium text-muted-foreground">{t('projects.changes.col.who')}</span>
                <span className="font-medium text-muted-foreground">{t('projects.changes.col.what')}</span>
                <span className="font-medium text-muted-foreground">{t('projects.changes.col.action')}</span>
                <span className="font-medium text-muted-foreground">{t('projects.changes.col.when')}</span>
                {changes.map((row) => (
                  <React.Fragment key={row.key}>
                    <MemberName full={row.who} parts={row.whoParts} />
                    <span className="min-w-0 truncate" title={row.what}>{row.what}</span>
                    <span className="whitespace-nowrap">{row.action}</span>
                    <span className="whitespace-nowrap text-muted-foreground">{row.when}</span>
                  </React.Fragment>
                ))}
              </div>
            </div>
          )}
        </SettingCard>
      </SettingsSection>
    </>
  );
};

// ---------------------------------------------------------------------------
// The notices of a round (7.7)
// ---------------------------------------------------------------------------

/**
 * The notices of 7.7 of this window's rounds, as toasts — in the main window
 * and in the settings window (each round's notices once per window).
 */
export function useProjectWhoNoticeToasts(): void {
  const { t } = useI18n();
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onNotices = (event: Event) => {
      const detail = (event as CustomEvent<(ProjectWhoNotices & { shown?: boolean }) | null>).detail;
      if (!detail || detail.shown) return;
      detail.shown = true;
      // Read now (the round has just written the cache): the names of the members.
      const project = readProjectSpaces().find((entry) => entry.id === detail.projectId);
      const members = project
        ? readProjectWhoChanged(project.id as ClowderProjectId, project.uid as ClowderProjectId).members
        : {};
      const own = readOwnDeviceId();
      for (const conflict of detail.conflicts) {
        toast.info(describeEditConflict(t as WhoTranslate, conflict, members, own));
      }
      for (const edit of detail.replaced) {
        toast.info(describeReplacedEdit(t as WhoTranslate, edit, members, own));
      }
    };
    window.addEventListener(PROJECT_WHO_NOTICES_EVENT, onNotices);
    return () => window.removeEventListener(PROJECT_WHO_NOTICES_EVENT, onNotices);
  }, [t]);
}

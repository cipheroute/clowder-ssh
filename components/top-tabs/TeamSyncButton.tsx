/**
 * Clowder (fork): the Team button in the top bar — the cat.
 *
 * Click:
 * - When one or more sync projects (GitHub repo, VPS server, or bucket) are configured,
 *   runs sync across all configured project types via TEAM_SYNC_NOW_EVENT.
 * - While running, a green ring spins around the cat; ends with green (ok) or red (error) flash.
 * - When nothing is configured on this device, opens Settings → Sync & Cloud → Projects
 *   directly to the 3-tier sync setup wizard.
 * - When a round waits for an answer, another device has pending changes, or a project
 *   reports sync conflicts/problems, shows an amber indicator and details in the tooltip.
 * Styles: index.css, `.clowder-team-*`.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
// Fork (clowder projects, A2e, 3.22 п. 3): «Нужен ответ» — changes from another device of yours.
import { useOtherDeviceSummary } from '../../application/state/projects/projectOtherDevice';
// Fork fix (live-2): the question a project round stopped at (also an automatic one).
import {
  readProjectRoundQuestions,
  useProjectRoundQuestions,
  type ProjectRoundQuestion,
} from '../../application/state/projects/projectRoundQuestion';
import { readLocalClowderProjectsRegistry } from '../../application/state/projects/projectSyncChannels';
import {
  requestTeamSyncNow,
  TEAM_SYNC_STATE_EVENT,
  type TeamSyncButtonState,
} from '../../application/state/teamSyncButton';
import {
  clowderProjectLocalStorageKey,
  FREEDOM_PROJECT_ID,
  getClowderProjectProviderKind,
  hasClowderProjectEntry,
  isClowderProjectLeft,
  listClowderSyncProjects,
  type ClowderProjectId,
  type ClowderServerProject,
  type GitHubProjectRecord,
} from '../../domain/clowderProjects';
import { githubRoleToClowderRole, type ClowderRole } from '../../domain/githubRepoContract';
import {
  compareProjectSyncProviderPriority,
  type ProjectSyncProviderKind,
} from '../../domain/projectSyncScope';
import { STORAGE_KEY_TEAM_SYNC_CONFIG } from '../../infrastructure/config/storageKeys';
import { cn } from '../../lib/utils';
import { formatTeamMessage, type Translate } from '../cloud-sync/TeamSyncSections';
import { ClowderCatIcon } from '../icons/ClowderIcons';
import { describeOtherDeviceTooltip } from '../projects/OtherDeviceChanges';
import { translateForProject } from '../projects/projectWording';
import { queueSettingsFocus } from '../settings/settingsFocus';
import { Button } from '../ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';

type Flash = 'ok' | 'error' | null;
type TranslateValues = Record<string, string | number | boolean | null | undefined>;
type TranslateFn = (key: string, values?: TranslateValues) => string;

/** How long the green/red fade lasts (matches the CSS animation). */
const FLASH_MS = 1100;
const MAX_TOOLTIP_PROJECTS = 6;
const LOCAL_STORAGE_CHANGED_EVENT = 'netcatty:local-storage-adapter-changed';

function readJsonStorage<T>(key: string): T | null {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function tr(t: TranslateFn, key: string, fallback: string, values?: TranslateValues): string {
  const resolved = t(key, values);
  if (resolved !== key) return resolved;
  if (!values) return fallback;
  return fallback.replace(/\{\{(\w+)\}\}|\{(\w+)\}/g, (_match, k1, k2) => {
    const val = values[k1 ?? k2];
    return val === null || val === undefined ? '' : String(val);
  });
}

function providerShortLabel(t: TranslateFn, provider: ProjectSyncProviderKind): string {
  if (provider === 'github_repo') return tr(t, 'teamSync.button.provider.github_repo', 'GitHub');
  if (provider === 'server') return tr(t, 'teamSync.button.provider.server', 'VPS Server');
  return tr(t, 'teamSync.button.provider.bucket', 'Cloud Bucket');
}

function roleShortLabel(t: TranslateFn, role: ClowderRole): string {
  if (role === 'owner') return tr(t, 'syncWizard.role.owner', 'Lead');
  if (role === 'editor') return tr(t, 'syncWizard.role.editor', 'Editor');
  return tr(t, 'syncWizard.role.viewer', 'View Only');
}

export interface ToolbarProjectSummary {
  id: ClowderProjectId;
  name: string;
  provider: ProjectSyncProviderKind;
  role?: ClowderRole;
  repoSlug?: string;
  isPersonal?: boolean;
  hasProblem: boolean;
  conflictCount: number;
}

function readConflictCount(key: string): number {
  const raw = readJsonStorage<{ items?: unknown[] } | unknown[]>(key);
  if (Array.isArray(raw)) return raw.length;
  if (raw && typeof raw === 'object' && Array.isArray(raw.items)) return raw.items.length;
  return 0;
}

/** Read a unified summary across all 3 sync project types (GitHub repo, VPS server, bucket). */
export function readToolbarSyncSummary(): ToolbarProjectSummary[] {
  if (typeof globalThis.localStorage === 'undefined') return [];
  try {
    const registry = readLocalClowderProjectsRegistry();
    const out: ToolbarProjectSummary[] = [];

    for (const project of listClowderSyncProjects(registry)) {
      const provider = getClowderProjectProviderKind(project);
      if (provider === 'github_repo') {
        const gh = project as GitHubProjectRecord;
        const hasProblem = Boolean(readJsonStorage<unknown>(clowderProjectLocalStorageKey(gh.id, 'github_problem_v1')));
        const conflictCount = readConflictCount(clowderProjectLocalStorageKey(gh.id, 'github_conflicts_v1'));
        out.push({
          id: gh.id,
          name: gh.name || `${gh.owner}/${gh.repo}`,
          provider,
          role: githubRoleToClowderRole(gh.role),
          repoSlug: `${gh.owner}/${gh.repo}`,
          isPersonal: Boolean(gh.isPersonal),
          hasProblem,
          conflictCount,
        });
      } else if (provider === 'server') {
        const srv = project as ClowderServerProject;
        const hasProblem = Boolean(readJsonStorage<unknown>(clowderProjectLocalStorageKey(srv.id, 'server_problem_v1')));
        const conflictCount = readConflictCount(clowderProjectLocalStorageKey(srv.id, 'server_conflicts_v1'));
        out.push({
          id: srv.id,
          name: srv.name || srv.id,
          provider,
          role: srv.server.role,
          hasProblem,
          conflictCount,
        });
      } else {
        out.push({
          id: project.id,
          name: project.name || project.id,
          provider: 'bucket',
          hasProblem: false,
          conflictCount: 0,
        });
      }
    }

    // Pre-M0 Freedom: configured via netcatty_team_sync_config_v1 before appearing in registry.
    if (!hasClowderProjectEntry(registry, FREEDOM_PROJECT_ID) && !isClowderProjectLeft(registry, FREEDOM_PROJECT_ID)) {
      const cfg = readJsonStorage<{ groupPath?: unknown }>(STORAGE_KEY_TEAM_SYNC_CONFIG);
      const groupPath = typeof cfg?.groupPath === 'string' ? cfg.groupPath.trim() : '';
      if (groupPath) {
        out.push({
          id: FREEDOM_PROJECT_ID,
          name: groupPath,
          provider: 'bucket',
          hasProblem: false,
          conflictCount: 0,
        });
      }
    }

    return out.sort((a, b) => compareProjectSyncProviderPriority(a.provider, b.provider));
  } catch {
    return [];
  }
}

const subscribeStorage = (listener: () => void) => {
  window.addEventListener('storage', listener);
  window.addEventListener(LOCAL_STORAGE_CHANGED_EVENT, listener);
  return () => {
    window.removeEventListener('storage', listener);
    window.removeEventListener(LOCAL_STORAGE_CHANGED_EVENT, listener);
  };
};

const readToolbarSummarySnapshot = (): string => JSON.stringify(readToolbarSyncSummary());

function useToolbarSyncSummary(): ToolbarProjectSummary[] {
  const raw = useSyncExternalStore(subscribeStorage, readToolbarSummarySnapshot, readToolbarSummarySnapshot);
  return useMemo(() => JSON.parse(raw) as ToolbarProjectSummary[], [raw]);
}

/** Fork fix (live-2): the tooltip line of a project whose round waits for an answer. */
export function describeRoundQuestionTooltip(t: Translate, question: ProjectRoundQuestion): string {
  return t('projects.roundQuestion.tooltip', {
    project: question.name,
    // Fork (clowder projects, A8, 7.4): a `p…` project's question in project wording.
    message: formatTeamMessage(translateForProject(t, question.projectId), question.view.message),
  });
}

/** Format one concise tooltip line for a configured project (name, provider, role). */
export function describeToolbarProjectTooltip(t: TranslateFn, item: ToolbarProjectSummary): string {
  const parts = [providerShortLabel(t, item.provider)];
  if (item.role) parts.push(roleShortLabel(t, item.role));
  if (item.hasProblem || item.conflictCount > 0) parts.push(t('projects.roundQuestion.needsAnswer'));
  return `${item.name} · ${parts.join(' · ')}`;
}

export const TeamSyncButton: React.FC<{ onOpenSettings: () => void }> = ({ onOpenSettings }) => {
  const { t } = useI18n();
  const [syncing, setSyncing] = useState(false);
  const [flash, setFlash] = useState<Flash>(null);
  // A new flash must restart the animation even if the previous one has the same colour.
  const [flashKey, setFlashKey] = useState(0);
  const flashTimer = useRef<number | null>(null);
  const openSettingsRef = useRef(onOpenSettings);
  openSettingsRef.current = onOpenSettings;

  const projects = useToolbarSyncSummary();
  const isConfigured = projects.length > 0;
  const providerKinds = useMemo(
    () => Array.from(new Set(projects.map((item) => item.provider))),
    [projects],
  );

  const openProjectsWizard = useCallback(() => {
    queueSettingsFocus({ tab: 'sync', syncSubTab: 'team', anchorId: 'sync-team' });
    openSettingsRef.current();
  }, []);

  const showFlash = useCallback((kind: Exclude<Flash, null>) => {
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    setFlash(kind);
    setFlashKey((key) => key + 1);
    flashTimer.current = window.setTimeout(() => {
      setFlash(null);
      flashTimer.current = null;
    }, FLASH_MS);
  }, []);

  useEffect(() => {
    const onState = (event: Event) => {
      const state = (event as CustomEvent<TeamSyncButtonState>).detail;
      if (!state) return;
      if (state.phase === 'syncing') {
        setSyncing(true);
        return;
      }
      setSyncing(false);
      if (state.phase === 'ok') {
        showFlash('ok');
        return;
      }
      showFlash('error');
      // Fork fix (live-2): a round that stopped at a question — its answers are in Settings → Projects.
      if (state.phase === 'notReady' || readProjectRoundQuestions().length > 0) {
        openProjectsWizard();
      }
    };
    window.addEventListener(TEAM_SYNC_STATE_EVENT, onState);
    return () => {
      window.removeEventListener(TEAM_SYNC_STATE_EVENT, onState);
      if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    };
  }, [openProjectsWizard, showFlash]);

  const waiting = useOtherDeviceSummary().filter((summary) => summary.needsAnswer);
  const questions = useProjectRoundQuestions(); // Fork fix (live-2)
  const hasProjectAttention = projects.some((item) => item.hasProblem || item.conflictCount > 0);
  const attention = questions.length > 0 || waiting.length > 0 || hasProjectAttention;

  // Fork (clowder projects, A4, 7.4; v2 3-tier): clear status/role label.
  const label = syncing
    ? t('teamSync.status.syncing')
    : !isConfigured
      ? tr(t, 'teamSync.button.setupPrompt', 'Set up Sync')
      : attention
        ? `${t('teamSync.section.projects')} — ${t('projects.roundQuestion.needsAnswer')}`
        : t('teamSync.section.projects');

  const visibleProjects = projects.slice(0, MAX_TOOLTIP_PROJECTS);
  const overflowCount = Math.max(0, projects.length - visibleProjects.length);

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          aria-busy={syncing}
          data-clowder-team-button="true"
          data-state={syncing ? 'syncing' : flash ?? 'idle'}
          data-attention={attention ? 'answer' : undefined}
          data-configured={isConfigured ? 'true' : 'false'}
          data-provider-kinds={providerKinds.join(',')}
          className="relative h-7 w-7 shrink-0 app-no-drag top-tab-utility-btn"
          style={{ color: 'var(--top-tabs-muted, hsl(var(--muted-foreground)))' }}
          onClick={() => {
            if (syncing) return;
            if (!isConfigured) {
              openProjectsWizard();
              return;
            }
            requestTeamSyncNow();
          }}
        >
          {syncing && (
            <svg className="clowder-team-ring" viewBox="0 0 28 28" aria-hidden="true">
              <circle cx="14" cy="14" r="12.5" />
            </svg>
          )}
          <span
            key={flashKey}
            className={cn(
              'inline-flex',
              flash === 'ok' && 'clowder-team-flash-ok',
              flash === 'error' && 'clowder-team-flash-error',
            )}
          >
            <ClowderCatIcon size={17} />
          </span>
          {attention && !syncing ? (
            <span
              aria-hidden="true"
              data-clowder-team-attention="true"
              className="pointer-events-none absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-amber-500"
            />
          ) : null}
        </Button>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs space-y-1">
        <div className="font-medium [overflow-wrap:anywhere]">{label}</div>
        {!isConfigured ? (
          <div className="text-xs opacity-85 [overflow-wrap:anywhere]">
            {tr(
              t,
              'teamSync.button.setupHint',
              'Click to open the 3-tier sync setup wizard (GitHub, VPS, or Cloud)',
            )}
          </div>
        ) : (
          <>
            <div className="space-y-0.5">
              {visibleProjects.map((item) => (
                <div
                  key={item.id}
                  data-toolbar-project={item.id}
                  className="text-xs opacity-90 [overflow-wrap:anywhere]"
                >
                  {describeToolbarProjectTooltip(t, item)}
                </div>
              ))}
              {overflowCount > 0 ? (
                <div className="text-xs opacity-75">
                  {tr(t, 'teamSync.button.moreProjects', '+{count} more', { count: overflowCount })}
                </div>
              ) : null}
            </div>
            {!syncing ? (
              <div className="text-[11px] opacity-75 [overflow-wrap:anywhere]">
                {tr(t, 'teamSync.button.clickToSync', 'Click to sync all configured projects')}
              </div>
            ) : null}
          </>
        )}
        {questions.map((question) => (
          <div key={`question-${question.projectId}`} className="max-w-xs text-xs [overflow-wrap:anywhere]">
            {describeRoundQuestionTooltip(t as Translate, question)}
          </div>
        ))}
        {waiting.map((summary) => (
          <div key={summary.projectId} className="max-w-xs text-xs [overflow-wrap:anywhere]">
            {describeOtherDeviceTooltip(t as Translate, summary)}
          </div>
        ))}
      </TooltipContent>
    </Tooltip>
  );
};

export default TeamSyncButton;

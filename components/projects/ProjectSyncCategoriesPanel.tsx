import {
  Bookmark,
  FileText,
  Fingerprint,
  Info,
  KeyRound,
  Lock,
  Network,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import React, { useMemo } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import {
  DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
  PROJECT_SYNC_CATEGORY_KEYS,
  areProjectSyncCategoriesEqual,
  enabledSyncCategories,
  resolveProjectSyncCategories,
  setProjectSyncCategory,
  type ProjectSyncCategories,
  type ProjectSyncCategoriesInput,
  type ProjectSyncCategoryKey,
  type ProjectSyncProviderKind,
} from '../../domain/projectSyncScope';
import { cn } from '../../lib/utils';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';

type Translate = (key: string, values?: Record<string, string | number | boolean | null | undefined>) => string;

const translateWithFallback = (
  t: Translate,
  key: string,
  fallback: string,
  values?: Record<string, string | number | boolean | null | undefined>,
): string => {
  const translated = t(key, values);
  if (translated !== key) return translated;
  if (!values) return fallback;
  return fallback
    .replace(/\{\{(\w+)\}\}/g, (match, token) => (values[token] == null ? match : String(values[token])))
    .replace(/\{(\w+)\}/g, (_match, token) => (values[token] == null ? '' : String(values[token])));
};

export const MINIMAL_PROJECT_SYNC_CATEGORIES: Readonly<ProjectSyncCategories> = Object.freeze({
  hosts: true,
  credentials: true,
  snippets: false,
  notes: false,
  portForwarding: false,
  knownHosts: false,
  sftpBookmarks: false,
  aiRules: false,
});

export const areAllProjectSyncCategoriesEnabled = (categories: ProjectSyncCategories): boolean =>
  areProjectSyncCategoriesEqual(categories, DEFAULT_NEW_PROJECT_SYNC_CATEGORIES);

export const isMinimalProjectSyncCategories = (categories: ProjectSyncCategories): boolean =>
  areProjectSyncCategoriesEqual(categories, MINIMAL_PROJECT_SYNC_CATEGORIES);

const WRAP_BUTTON = 'h-auto min-h-8 max-w-full whitespace-normal text-center [overflow-wrap:anywhere]';

interface CategoryDescriptor {
  key: ProjectSyncCategoryKey;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  labelKey: string;
  labelFallback: string;
  descKey: string;
  descFallback: string;
}

const CATEGORY_DESCRIPTORS: readonly CategoryDescriptor[] = [
  {
    key: 'hosts',
    icon: Server,
    labelKey: 'projects.syncCategories.item.hosts.label',
    labelFallback: 'Hosts & subgroups',
    descKey: 'projects.syncCategories.item.hosts.desc',
    descFallback: 'Core project inventory: hosts, subgroups, and shared group settings.',
  },
  {
    key: 'credentials',
    icon: KeyRound,
    labelKey: 'projects.syncCategories.item.credentials.label',
    labelFallback: 'Keys, identities & proxy profiles',
    descKey: 'projects.syncCategories.item.credentials.desc',
    descFallback: 'SSH keys, saved identities, and proxy profiles belonging to this project.',
  },
  {
    key: 'snippets',
    icon: Terminal,
    labelKey: 'projects.syncCategories.item.snippets.label',
    labelFallback: 'Shared scripts / snippets',
    descKey: 'projects.syncCategories.item.snippets.desc',
    descFallback: 'Snippet packages and automation scripts stored in this project.',
  },
  {
    key: 'notes',
    icon: FileText,
    labelKey: 'projects.syncCategories.item.notes.label',
    labelFallback: 'Project notes',
    descKey: 'projects.syncCategories.item.notes.desc',
    descFallback: 'Markdown notes and note folders in this project.',
  },
  {
    key: 'portForwarding',
    icon: Network,
    labelKey: 'projects.syncCategories.item.portForwarding.label',
    labelFallback: 'Port forwarding rules',
    descKey: 'projects.syncCategories.item.portForwarding.desc',
    descFallback: "Local, remote, and SOCKS tunnels attached to this project's hosts.",
  },
  {
    key: 'knownHosts',
    icon: Fingerprint,
    labelKey: 'projects.syncCategories.item.knownHosts.label',
    labelFallback: 'Known hosts fingerprints',
    descKey: 'projects.syncCategories.item.knownHosts.desc',
    descFallback: "SSH host key fingerprints for this project's server addresses.",
  },
  {
    key: 'sftpBookmarks',
    icon: Bookmark,
    labelKey: 'projects.syncCategories.item.sftpBookmarks.label',
    labelFallback: 'SFTP bookmarks',
    descKey: 'projects.syncCategories.item.sftpBookmarks.desc',
    descFallback: "Bookmarked remote directories on this project's hosts.",
  },
  {
    key: 'aiRules',
    icon: ShieldCheck,
    labelKey: 'projects.syncCategories.item.aiRules.label',
    labelFallback: 'AI safety rules',
    descKey: 'projects.syncCategories.item.aiRules.desc',
    descFallback: 'Shared command blocklist, quick prompts, and per-host AI permissions.',
  },
];

export interface ProjectSyncCategoriesPanelProps {
  /** Current per-project sync categories (normalized via domain/projectSyncScope). */
  categories: ProjectSyncCategories | ProjectSyncCategoriesInput | null | undefined;
  /** Optional project id used for legacy fallback normalization and DOM data attributes. */
  projectId?: string;
  /** Optional provider kind ('github_repo' | 'server' | 'bucket') used when `categories` is omitted. */
  providerKind?: ProjectSyncProviderKind;
  /** Called with the complete normalized `ProjectSyncCategories` after any toggle or preset click. */
  onChange: (next: ProjectSyncCategories) => void;
  /** View-only member role: toggles stay enabled so the viewer chooses what to pull locally. */
  readOnly?: boolean;
  /** Disables toggles and preset buttons temporarily (e.g., while saving or syncing). */
  disabled?: boolean;
  /** Omit outer section title/description when embedded inside a parent card that already provides one. */
  embedded?: boolean;
  /** Use A8 project-member wording (without "team/teammates") on `p…` project pages. */
  projectWording?: boolean;
  className?: string;
}

export const ProjectSyncCategoriesPanel: React.FC<ProjectSyncCategoriesPanelProps> = ({
  categories,
  projectId,
  providerKind,
  onChange,
  readOnly = false,
  disabled = false,
  embedded = false,
  projectWording = false,
  className,
}) => {
  const { t } = useI18n();

  const resolved = useMemo(
    () => resolveProjectSyncCategories({ id: projectId, kind: providerKind, syncCategories: categories }),
    [categories, projectId, providerKind],
  );

  const enabledCount = enabledSyncCategories(resolved).length;
  const totalCount = PROJECT_SYNC_CATEGORY_KEYS.length;
  const allEnabled = areAllProjectSyncCategoriesEnabled(resolved);
  const minimalEnabled = isMinimalProjectSyncCategories(resolved);

  const handleToggle = (key: ProjectSyncCategoryKey, nextEnabled: boolean) => {
    if (disabled || key === 'hosts') return;
    onChange(setProjectSyncCategory(resolved, key, nextEnabled));
  };

  const handleEnableAll = () => {
    if (disabled || allEnabled) return;
    onChange({ ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES });
  };

  const handleMinimal = () => {
    if (disabled || minimalEnabled) return;
    onChange({ ...MINIMAL_PROJECT_SYNC_CATEGORIES });
  };

  return (
    <section
      className={cn('min-w-0 w-full max-w-full space-y-3', className)}
      data-project-sync-categories-panel=""
      data-categories-project-id={projectId}
      data-read-only={readOnly ? 'true' : 'false'}
    >
      {!embedded ? (
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-0.5">
            <h3 className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
              {translateWithFallback(t, 'projects.syncCategories.title', 'What to sync in this project')}
            </h3>
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {translateWithFallback(
                t,
                'projects.syncCategories.desc',
                'Choose which categories sync on this device for this project.',
              )}
            </p>
          </div>
          <Badge
            variant="secondary"
            className="h-auto max-w-full shrink-0 whitespace-normal text-center [overflow-wrap:anywhere]"
            data-sync-categories-count=""
          >
            {translateWithFallback(
              t,
              'projects.syncCategories.enabledCount',
              '{enabled} of {total} enabled',
              { enabled: enabledCount, total: totalCount },
            )}
          </Badge>
        </div>
      ) : null}

      {readOnly ? (
        <div
          role="status"
          data-sync-categories-readonly-note="true"
          className="flex min-w-0 items-start gap-2 rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground"
        >
          <Info size={14} className="mt-0.5 shrink-0 text-foreground/70" />
          <p className="min-w-0 flex-1 leading-relaxed [overflow-wrap:anywhere]">
            {translateWithFallback(
              t,
              'projects.syncCategories.readOnlyNote',
              'View-only access: you can still choose which categories to pull to this device. These toggles only control local sync and never modify the project.',
            )}
          </p>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-wrap items-center gap-2" data-sync-categories-presets="">
        <Button
          type="button"
          size="sm"
          variant={allEnabled ? 'secondary' : 'outline'}
          className={WRAP_BUTTON}
          disabled={disabled || allEnabled}
          data-sync-categories-preset="all"
          onClick={handleEnableAll}
        >
          {translateWithFallback(t, 'projects.syncCategories.preset.all', 'Enable all')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={minimalEnabled ? 'secondary' : 'outline'}
          className={WRAP_BUTTON}
          disabled={disabled || minimalEnabled}
          data-sync-categories-preset="minimal"
          onClick={handleMinimal}
        >
          {translateWithFallback(
            t,
            'projects.syncCategories.preset.minimal',
            'Minimal (hosts & credentials only)',
          )}
        </Button>
      </div>

      <div className="min-w-0 divide-y divide-border rounded-lg border bg-card px-4">
        {CATEGORY_DESCRIPTORS.map((item) => {
          const Icon = item.icon;
          const isHosts = item.key === 'hosts';
          const isChecked = isHosts ? true : resolved[item.key];
          const label = translateWithFallback(t, item.labelKey, item.labelFallback);
          const description = translateWithFallback(t, item.descKey, item.descFallback);

          return (
            <div
              key={item.key}
              data-sync-category={item.key}
              data-sync-category-enabled={isChecked ? 'true' : 'false'}
              className="flex min-w-0 flex-wrap items-start justify-between gap-3 py-3 sm:flex-nowrap sm:items-center"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <Icon size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                    {label}
                  </div>
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {description}
                  </p>
                  {item.key === 'aiRules' ? (
                    <p
                      data-sync-category-ai-safety="true"
                      className="mt-1 flex min-w-0 items-start gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400"
                    >
                      <ShieldAlert size={13} className="mt-0.5 shrink-0" />
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        {translateWithFallback(
                          t,
                          'projects.syncCategories.aiKeySafetyNote',
                          'Command blocklist & quick prompts only; personal AI API keys are NEVER synced.',
                        )}
                      </span>
                    </p>
                  ) : null}
                </div>
              </div>

              <div className="shrink-0 self-center">
                {isHosts ? (
                  <Badge
                    variant="secondary"
                    data-sync-category-locked="hosts"
                    className="h-auto max-w-full gap-1 whitespace-normal py-1 text-center text-[11px] [overflow-wrap:anywhere]"
                  >
                    <Lock size={11} className="shrink-0" />
                    <span>
                      {translateWithFallback(
                        t,
                        'projects.syncCategories.alwaysOn',
                        'Always on · Project core',
                      )}
                    </span>
                  </Badge>
                ) : (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={isChecked}
                    aria-label={label}
                    disabled={disabled}
                    data-sync-category-toggle={item.key}
                    onClick={() => handleToggle(item.key, !isChecked)}
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
                      isChecked ? 'bg-primary' : 'bg-input',
                    )}
                  >
                    <span
                      className={cn(
                        'pointer-events-none block h-4 w-4 rounded-full bg-background shadow-lg ring-0 transition-transform',
                        isChecked ? 'translate-x-4' : 'translate-x-0',
                      )}
                    />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div
        role="note"
        data-sync-categories-no-delete-notice="true"
        className="flex min-w-0 items-start gap-2 rounded-lg border border-border/70 bg-muted/30 p-3 text-xs text-muted-foreground"
      >
        <ShieldCheck size={14} className="mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
        <p className="min-w-0 flex-1 leading-relaxed [overflow-wrap:anywhere]">
          {projectWording
            ? translateWithFallback(
              t,
              'projects.syncCategories.noDeleteNoticeProject',
              'Turning a toggle off stops syncing that category on this device and never deletes items for other project members.',
            )
            : translateWithFallback(
              t,
              'projects.syncCategories.noDeleteNotice',
              'Turning a toggle off stops syncing that category on this device and never deletes items for teammates.',
            )}
        </p>
      </div>
    </section>
  );
};

export default ProjectSyncCategoriesPanel;

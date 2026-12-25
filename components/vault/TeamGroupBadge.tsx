/**
 * Small "shared with team" marker for the team group row (fork: clowder team
 * sync). Rendered next to the group name only for the exact configured team
 * group path; the path is read once by the list/tree parent
 * (useTeamGroupPath) and passed down, so rows do not subscribe themselves.
 */
import React from 'react';

import { ClowderTeamIcon } from '../icons/ClowderIcons';

import { useI18n } from '../../application/i18n/I18nProvider';
import { normalizeTeamGroupPath } from '../../domain/teamSync';
import { cn } from '../../lib/utils';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';

/** True when `path` is exactly the configured team group (not a subgroup). */
export function isTeamGroupPath(path: string | null | undefined, teamGroupPath: string | null | undefined): boolean {
  if (!teamGroupPath) return false;
  const normalized = normalizeTeamGroupPath(path);
  return Boolean(normalized) && normalized === normalizeTeamGroupPath(teamGroupPath);
}

/**
 * Fork (clowder projects, 1.2 A5): the tooltip a tree gives the team group's
 * mark (the project's name while a project list is in force); none: the
 * team text.
 */
export const TeamGroupBadgeLabelContext = React.createContext<string | undefined>(undefined);

export const TeamGroupBadge: React.FC<{
  className?: string;
  size?: number;
  style?: React.CSSProperties;
  /** Fork (clowder projects, 1.2 A5): the tooltip of a project's mark (its name); the team text by default. */
  label?: string;
}> = ({ className, size = 14, style, label: projectLabel }) => {
  const { t } = useI18n();
  const treeLabel = React.useContext(TeamGroupBadgeLabelContext);
  const label = projectLabel ?? treeLabel ?? t('teamSync.badge.tooltip');
  return (
    // Own provider: the badge also renders in trees outside the app-level one.
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            role="img"
            aria-label={label}
            data-team-group-badge="true"
            // Clowder: the team mark is always green, whatever the theme accent.
            className={cn('inline-flex shrink-0 items-center text-[#22c55e]', className)}
            style={style}
          >
            <ClowderTeamIcon size={size} />
          </span>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
};

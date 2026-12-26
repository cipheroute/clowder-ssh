/**
 * GitHub Private Repo E2E sync — commit history & snapshot restore UI.
 *
 * Lists encrypted project commits from `window.netcatty.githubRepo.listCommits`
 * (timestamp, author login, commit message, short SHA) and provides a
 * Preview & Restore dialog using `getCommitSnapshot` + `onRestoreSnapshot`.
 * View Only members (`role === 'read'`) can browse history, while preview/restore
 * is disabled with a clear explanation.
 */
import {
  AlertTriangle,
  Eye,
  FileLock2,
  GitCommitHorizontal,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import {
  canGitHubRoleWrite,
  GITHUB_REPO_CLOWDER_DIR,
  parseGitHubRepoPath,
  type GitHubRole,
} from '../../domain/githubRepoContract';
import type {
  GitHubRepoCommitSummary,
  GitHubRepoError,
  NetcattyGitHubRepoBridge,
} from '../../types/global/netcatty-bridge-github-repo';
import type { Translate } from '../cloud-sync/TeamSyncSections';
import { SettingCard, SettingsSection } from '../settings/settings-ui';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { toast } from '../ui/toast';

const WRAP_SM_BUTTON = 'h-auto min-h-8 max-w-full whitespace-normal py-1 text-center [overflow-wrap:anywhere]';
const WRAP_BUTTON = 'h-auto min-h-9 max-w-full whitespace-normal py-1.5 text-center [overflow-wrap:anywhere]';
const DEFAULT_COMMIT_LIMIT = 20;

function getDefaultGitHubRepoBridge(): NetcattyGitHubRepoBridge | undefined {
  const scope = (typeof window !== 'undefined' ? window : globalThis) as {
    netcatty?: NetcattyBridge;
  };
  return scope.netcatty?.githubRepo;
}

function interpolate(template: string, values?: Record<string, string | number>): string {
  if (!values) return template;
  return template
    .replace(/\{\{(\w+)\}\}/g, (match, key) => (values[key] === undefined ? match : String(values[key])))
    .replace(/\{(\w+)\}/g, (_match, key) => (values[key] === undefined ? '' : String(values[key])));
}

function tx(
  t: Translate,
  key: string,
  fallback: string,
  values?: Record<string, string | number>,
): string {
  const translated = t(key, values);
  return translated !== key ? translated : interpolate(fallback, values);
}

function formatCommitTimestamp(iso: string, locale?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return date.toLocaleString(locale || undefined);
  } catch {
    return date.toLocaleString();
  }
}

function describeHistoryError(t: Translate, error?: GitHubRepoError | null): string {
  if (!error) return tx(t, 'githubProject.error.unknown', 'Something went wrong while contacting GitHub.');
  switch (error.code) {
    case 'bridge_unavailable':
      return tx(t, 'githubProject.error.bridgeUnavailable', 'GitHub sync bridge is unavailable in this window.');
    case 'not_authenticated':
    case 'auth_expired':
      return tx(t, 'githubProject.error.notAuthenticated', 'Your GitHub session expired. Sign in again to continue.');
    case 'forbidden':
    case 'read_only_forbidden':
      return tx(t, 'githubProject.error.forbidden', 'You do not have permission for this action on GitHub.');
    case 'not_found':
      return tx(t, 'githubProject.error.notFound', 'The GitHub repository or commit could not be found.');
    case 'rate_limited':
      return tx(t, 'githubProject.error.rateLimited', 'GitHub API rate limit reached. Try again in a moment.');
    case 'network':
    case 'timeout':
      return tx(t, 'githubProject.error.network', 'Could not reach GitHub. Check your connection and try again.');
    default:
      return error.message?.trim()
        || tx(t, 'githubProject.error.unknown', 'Something went wrong while contacting GitHub.');
  }
}

export interface GitHubCommitSnapshotData {
  commit: GitHubRepoCommitSummary;
  sha: string;
  committedAt?: string;
  files: Array<{ path: string; sha: string; content: string }>;
}

export interface GitHubProjectHistoryProps {
  owner: string;
  repo: string;
  branch: string;
  role: GitHubRole;
  projectName?: string;
  limit?: number;
  pathFilter?: string;
  disabled?: boolean;
  onRestoreSnapshot?: (snapshot: GitHubCommitSnapshotData) => void | Promise<void>;
  bridge?: NetcattyGitHubRepoBridge;
}

interface SnapshotSummary {
  items: number;
  tombstones: number;
  hasMeta: boolean;
  hasMembers: boolean;
  keyWraps: number;
  other: number;
}

function summarizeSnapshotFiles(files: ReadonlyArray<{ path: string }>): SnapshotSummary {
  const summary: SnapshotSummary = {
    items: 0,
    tombstones: 0,
    hasMeta: false,
    hasMembers: false,
    keyWraps: 0,
    other: 0,
  };
  for (const file of files) {
    const parsed = parseGitHubRepoPath(file.path);
    switch (parsed.kind) {
      case 'item':
        summary.items += 1;
        break;
      case 'tombstone':
        summary.tombstones += 1;
        break;
      case 'meta':
        summary.hasMeta = true;
        break;
      case 'members':
        summary.hasMembers = true;
        break;
      case 'key_wrap':
        summary.keyWraps += 1;
        break;
      default:
        summary.other += 1;
        break;
    }
  }
  return summary;
}

export const GitHubProjectHistory: React.FC<GitHubProjectHistoryProps> = ({
  owner,
  repo,
  branch,
  role,
  projectName,
  limit = DEFAULT_COMMIT_LIMIT,
  pathFilter = GITHUB_REPO_CLOWDER_DIR,
  disabled = false,
  onRestoreSnapshot,
  bridge: bridgeProp,
}) => {
  const { t: rawT, resolvedLocale } = useI18n();
  const t = rawT as Translate;
  const bridge = bridgeProp ?? getDefaultGitHubRepoBridge();
  const canWrite = canGitHubRoleWrite(role);

  const [commits, setCommits] = useState<GitHubRepoCommitSummary[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [loadingSha, setLoadingSha] = useState<string | null>(null);
  const [previewSnapshot, setPreviewSnapshot] = useState<GitHubCommitSnapshotData | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const fetchCommits = useCallback(async (targetPage: number, append: boolean) => {
    if (!bridge) {
      setError(tx(t, 'githubProject.error.bridgeUnavailable', 'GitHub sync bridge is unavailable in this window.'));
      return;
    }
    if (append) setLoadingMore(true);
    else setLoading(true);
    setError(null);
    try {
      const res = await bridge.listCommits({
        owner,
        repo,
        branch,
        path: pathFilter,
        limit,
        perPage: limit,
        page: targetPage,
      });
      if (res.ok === false) {
        setError(describeHistoryError(t, res.error));
        return;
      }
      setPage(targetPage);
      setHasMore(Boolean(res.hasMore));
      setCommits((prev) => {
        if (!append) return res.commits;
        const seen = new Set(prev.map((item) => item.sha));
        return [...prev, ...res.commits.filter((item) => !seen.has(item.sha))];
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : tx(t, 'githubProject.error.unknown', 'Something went wrong while contacting GitHub.'));
    } finally {
      if (append) setLoadingMore(false);
      else setLoading(false);
    }
  }, [branch, bridge, limit, owner, pathFilter, repo, t]);

  useEffect(() => {
    void fetchCommits(1, false);
  }, [fetchCommits]);

  const handlePreviewCommit = useCallback(async (commit: GitHubRepoCommitSummary) => {
    if (!canWrite || disabled || !bridge) return;
    setLoadingSha(commit.sha);
    setRestoreError(null);
    try {
      const res = await bridge.getCommitSnapshot({
        owner,
        repo,
        sha: commit.sha,
        pathPrefix: GITHUB_REPO_CLOWDER_DIR,
      });
      if (res.ok === false) {
        const message = describeHistoryError(t, res.error);
        toast.error(message, tx(t, 'githubProject.history.snapshotFailedTitle', 'Could not load snapshot'));
        return;
      }
      setPreviewSnapshot({
        commit,
        sha: res.sha || commit.sha,
        committedAt: res.committedAt ?? commit.committedAt,
        files: res.files,
      });
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : tx(t, 'githubProject.error.unknown', 'Something went wrong while contacting GitHub.'),
        tx(t, 'githubProject.history.snapshotFailedTitle', 'Could not load snapshot'),
      );
    } finally {
      setLoadingSha(null);
    }
  }, [bridge, canWrite, disabled, owner, repo, t]);

  const handleConfirmRestore = useCallback(async () => {
    if (!previewSnapshot || !canWrite || !onRestoreSnapshot || restoring) return;
    setRestoring(true);
    setRestoreError(null);
    try {
      await onRestoreSnapshot(previewSnapshot);
      const shortSha = previewSnapshot.sha.slice(0, 7);
      toast.success(
        tx(t, 'githubProject.history.restoredToast', 'Restored snapshot {sha}.', { sha: shortSha }),
        projectName,
      );
      setPreviewSnapshot(null);
    } catch (err) {
      const message = err instanceof Error
        ? err.message
        : tx(t, 'githubProject.history.restoreFailed', 'Failed to restore this snapshot.');
      setRestoreError(message);
      toast.error(message, tx(t, 'githubProject.history.restoreFailedTitle', 'Restore failed'));
    } finally {
      setRestoring(false);
    }
  }, [canWrite, onRestoreSnapshot, previewSnapshot, projectName, restoring, t]);

  const snapshotSummary = useMemo(
    () => (previewSnapshot ? summarizeSnapshotFiles(previewSnapshot.files) : null),
    [previewSnapshot],
  );

  return (
    <SettingsSection
      title={tx(t, 'githubProject.history.title', 'Sync history')}
      leading={<History size={16} className="shrink-0 text-muted-foreground" />}
      actions={(
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={`gap-1.5 ${WRAP_SM_BUTTON}`}
          disabled={disabled || loading || loadingMore}
          data-github-history-refresh
          onClick={() => void fetchCommits(1, false)}
        >
          {loading ? <Loader2 size={14} className="shrink-0 animate-spin" /> : <RefreshCw size={14} className="shrink-0" />}
          {tx(t, 'githubProject.history.refresh', 'Refresh')}
        </Button>
      )}
    >
      <SettingCard padded className="min-w-0 space-y-3" data-github-history>
        <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {tx(
            t,
            'githubProject.history.desc',
            'Every encrypted sync creates a GitHub commit on {owner}/{repo} ({branch}).',
            { owner, repo, branch },
          )}
        </p>

        {!canWrite ? (
          <div
            role="status"
            data-github-history-readonly-note
            className="flex min-w-0 items-start gap-2 rounded-md border border-border bg-muted/40 p-2.5 text-xs text-muted-foreground"
          >
            <Eye size={14} className="mt-0.5 shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {tx(
                t,
                'githubProject.history.readOnlyNote',
                'View Only mode: you can review sync history, but restoring snapshots requires Editor or Lead access.',
              )}
            </span>
          </div>
        ) : null}

        {error ? (
          <div
            role="alert"
            data-github-history-error
            className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-700 dark:text-red-300"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{error}</span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={WRAP_SM_BUTTON}
              disabled={loading}
              onClick={() => void fetchCommits(1, false)}
            >
              {tx(t, 'githubProject.history.retry', 'Retry')}
            </Button>
          </div>
        ) : null}

        {loading && commits.length === 0 ? (
          <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground" data-github-history-loading>
            <Loader2 size={14} className="shrink-0 animate-spin" />
            <span>{tx(t, 'githubProject.history.loading', 'Loading commit history...')}</span>
          </div>
        ) : commits.length === 0 && !error ? (
          <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]" data-github-history-empty>
            {tx(t, 'githubProject.history.empty', 'No sync commits found yet.')}
          </p>
        ) : (
          <ul className="min-w-0 space-y-2" data-github-history-list>
            {commits.map((commit) => {
              const shortSha = commit.sha.slice(0, 7);
              const firstLine = commit.message.split(/\r?\n/)[0]?.trim() || commit.message;
              const authorLabel = commit.authorLogin ? `@${commit.authorLogin}` : commit.authorName;
              const isFetchingThis = loadingSha === commit.sha;
              return (
                <li
                  key={commit.sha}
                  data-github-commit={commit.sha}
                  className="flex min-w-0 flex-wrap items-start justify-between gap-2 rounded-md border border-border p-2.5 text-sm"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div
                      className="min-w-0 font-medium leading-snug [overflow-wrap:anywhere]"
                      data-github-commit-message
                    >
                      {firstLine}
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      <span
                        data-github-commit-sha={shortSha}
                        className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                      >
                        <GitCommitHorizontal size={12} className="shrink-0" />
                        {shortSha}
                      </span>
                      <span className="min-w-0 [overflow-wrap:anywhere]" data-github-commit-author>
                        {authorLabel}
                      </span>
                      <span aria-hidden>·</span>
                      <span className="min-w-0 [overflow-wrap:anywhere]" data-github-commit-time>
                        {formatCommitTimestamp(commit.committedAt, resolvedLocale)}
                      </span>
                    </div>
                  </div>
                  <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={`gap-1.5 ${WRAP_SM_BUTTON}`}
                      disabled={disabled || !canWrite || loadingSha !== null}
                      title={!canWrite ? tx(t, 'githubProject.history.restoreDisabledReadOnly', 'View Only members cannot restore snapshots') : undefined}
                      data-github-commit-preview={commit.sha}
                      onClick={() => void handlePreviewCommit(commit)}
                    >
                      {isFetchingThis
                        ? <Loader2 size={14} className="shrink-0 animate-spin" />
                        : <RotateCcw size={14} className="shrink-0" />}
                      {tx(t, 'githubProject.history.previewRestore', 'Preview & Restore')}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {hasMore ? (
          <div className="flex flex-wrap pt-1">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={`gap-1.5 ${WRAP_SM_BUTTON}`}
              disabled={disabled || loadingMore}
              data-github-history-load-more
              onClick={() => void fetchCommits(page + 1, true)}
            >
              {loadingMore ? <Loader2 size={14} className="shrink-0 animate-spin" /> : null}
              {tx(t, 'githubProject.history.loadMore', 'Load older commits')}
            </Button>
          </div>
        ) : null}
      </SettingCard>

      <Dialog
        open={previewSnapshot !== null}
        onOpenChange={(open) => {
          if (!open && !restoring) {
            setPreviewSnapshot(null);
            setRestoreError(null);
          }
        }}
      >
        <DialogContent
          className="max-w-[calc(100vw-2rem)] grid-cols-[minmax(0,1fr)] overflow-hidden sm:max-w-[540px] z-[70]"
          data-github-snapshot-dialog
        >
          <DialogHeader className="min-w-0 pr-6">
            <DialogTitle className="min-w-0 whitespace-normal break-words [overflow-wrap:anywhere]">
              {tx(t, 'githubProject.history.snapshotTitle', 'Snapshot preview ({sha})', {
                sha: previewSnapshot?.sha.slice(0, 7) ?? '',
              })}
            </DialogTitle>
            <DialogDescription className="min-w-0 whitespace-normal break-words [overflow-wrap:anywhere]">
              {previewSnapshot ? tx(
                t,
                'githubProject.history.snapshotSubtitle',
                '{author} · {time}',
                {
                  author: previewSnapshot.commit.authorLogin
                    ? `@${previewSnapshot.commit.authorLogin}`
                    : previewSnapshot.commit.authorName,
                  time: formatCommitTimestamp(previewSnapshot.committedAt ?? previewSnapshot.commit.committedAt, resolvedLocale),
                },
              ) : ''}
            </DialogDescription>
          </DialogHeader>

          {previewSnapshot ? (
            <div className="min-w-0 space-y-3 text-sm">
              <div className="min-w-0 rounded-md border border-border bg-muted/30 p-2.5 text-xs [overflow-wrap:anywhere]">
                {previewSnapshot.commit.message}
              </div>

              {snapshotSummary ? (
                <div className="flex min-w-0 flex-wrap gap-1.5" data-github-snapshot-summary>
                  <Badge variant="secondary">
                    {tx(t, 'githubProject.history.snapshotItemsCount', '{count} encrypted item(s)', {
                      count: snapshotSummary.items,
                    })}
                  </Badge>
                  {snapshotSummary.tombstones > 0 ? (
                    <Badge variant="outline">
                      {tx(t, 'githubProject.history.snapshotTombstonesCount', '{count} tombstone(s)', {
                        count: snapshotSummary.tombstones,
                      })}
                    </Badge>
                  ) : null}
                  {snapshotSummary.hasMeta ? (
                    <Badge variant="outline">
                      {tx(t, 'githubProject.history.snapshotHasMeta', 'Project metadata')}
                    </Badge>
                  ) : null}
                  {snapshotSummary.hasMembers ? (
                    <Badge variant="outline">
                      {tx(t, 'githubProject.history.snapshotHasMembers', 'Member directory')}
                    </Badge>
                  ) : null}
                </div>
              ) : null}

              <div className="min-w-0 space-y-1">
                <div className="text-xs font-medium text-muted-foreground">
                  {tx(t, 'githubProject.history.snapshotFilesHeading', 'Encrypted files in snapshot ({count})', {
                    count: previewSnapshot.files.length,
                  })}
                </div>
                {previewSnapshot.files.length > 0 ? (
                  <ul
                    data-github-snapshot-files
                    className="max-h-48 min-w-0 space-y-1 overflow-y-auto rounded-md border border-border p-2 text-xs"
                  >
                    {previewSnapshot.files.map((file) => (
                      <li
                        key={file.path}
                        className="flex min-w-0 flex-wrap items-center justify-between gap-2 font-mono"
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-1.5 [overflow-wrap:anywhere]">
                          <FileLock2 size={12} className="shrink-0 text-muted-foreground" />
                          {file.path}
                        </span>
                        <span className="shrink-0 text-[11px] text-muted-foreground">
                          {file.sha.slice(0, 7)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {tx(t, 'githubProject.history.snapshotEmptyFiles', 'No encrypted project files were present in this commit.')}
                  </p>
                )}
              </div>

              <div className="flex min-w-0 items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs">
                <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {tx(
                    t,
                    'githubProject.history.restoreWarning',
                    'Restoring applies this snapshot as a new commit so teammates receive the restored project state on their next sync.',
                  )}
                </span>
              </div>

              {restoreError ? (
                <p className="min-w-0 text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere]" role="alert">
                  {restoreError}
                </p>
              ) : null}

              {!onRestoreSnapshot ? (
                <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {tx(t, 'githubProject.history.restoreUnavailable', 'Snapshot restore is not wired in this view.')}
                </p>
              ) : null}
            </div>
          ) : null}

          <DialogFooter className="flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              className={WRAP_BUTTON}
              disabled={restoring}
              onClick={() => {
                setPreviewSnapshot(null);
                setRestoreError(null);
              }}
            >
              {tx(t, 'common.cancel', 'Cancel')}
            </Button>
            <Button
              type="button"
              className={`gap-1.5 ${WRAP_BUTTON}`}
              disabled={!canWrite || !onRestoreSnapshot || restoring}
              data-github-confirm-restore
              onClick={() => void handleConfirmRestore()}
            >
              {restoring ? <Loader2 size={14} className="shrink-0 animate-spin" /> : <RotateCcw size={14} className="shrink-0" />}
              {tx(t, 'githubProject.history.confirmRestore', 'Restore snapshot')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
};

export default GitHubProjectHistory;

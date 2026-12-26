/**
 * CloudSyncSettings - End-to-End Encrypted Cloud Sync UI
 * 
 * Handles:
 * - Master key setup (gatekeeper screen)
 * - Provider connections (GitHub, Google, OneDrive)
 * - Sync status and conflict resolution
 */

import React, { useState, useCallback, useEffect, useRef } from 'react';
import {
    Key,
    ShieldCheck,
} from 'lucide-react';
import { useCloudSync } from '../application/state/useCloudSync';
import { collectAiSessionsForSync, type AiSessionSyncBaseline } from '../application/syncPayload';
import {
    formatProtectiveBackupFailureMessage,
    withRestoreBarrier,
} from '../application/localVaultBackups';
import { useI18n } from '../application/i18n/I18nProvider';
// Fork (Clowder team sync): a restore voids the team agreement first (fix6, R4).
import { withTeamSyncRestoreGuard } from '../application/state/teamSyncRestore';
import { useOptionalSettingsFocus } from './settings/SettingsFocusContext';
import {
    findSyncPayloadEncryptedCredentialPaths,
    stripSyncPayloadEncryptedCredentials,
} from '../domain/credentials';
import {
    type CloudProvider,
    type ConvergentMigrationPreview,
    type SyncPayload,
    type SyncResult,
} from '../domain/sync';
import {
    initializePreparedConvergentMigration,
    prepareConvergentSyncMigration,
    resolvePreparedConvergentMigrationConflict,
    type PreparedConvergentMigration,
} from '../application/convergentSyncMigration';
import type { ShrinkFinding } from '../domain/syncGuards';
import { SyncBlockedBanner } from './sync/SyncBlockedBanner';
import { Button } from './ui/button';
import { toast } from './ui/toast';

// ============================================================================
import { GatekeeperScreen, StatusDot } from './cloud-sync/CloudSyncControls';
import { LocalBackupsPanel } from './cloud-sync/CloudSyncLocalBackupsPanel';
import { CloudSyncDialogs } from './cloud-sync/CloudSyncDialogs';
import { CloudSyncDashboardTabs } from './cloud-sync/CloudSyncDashboardTabs';
import { useCloudSyncConnectFlows } from './cloud-sync/useCloudSyncConnectFlows';
interface SyncDashboardProps {
    onBuildPayload: () => SyncPayload | Promise<SyncPayload>;
    onBuildLocalPayload: () => SyncPayload;
    onPrepareMigrationPayload: (payload: SyncPayload, aiSessionBaseline?: AiSessionSyncBaseline) => Promise<() => Promise<void>>;
    onApplyPayload: (payload: SyncPayload, aiSessionBaseline?: AiSessionSyncBaseline) => void | Promise<void>;
    onApplyConvergentPayload: (
        payload: SyncPayload,
        commitReplica: () => Promise<void>,
        aiSessionBaseline?: AiSessionSyncBaseline,
    ) => Promise<void>;
    onApplyLocalPayload?: (payload: SyncPayload) => void | Promise<void>;
    onClearLocalData?: () => void;
}

const SyncDashboard: React.FC<SyncDashboardProps> = ({
    onBuildPayload,
    onBuildLocalPayload,
    onPrepareMigrationPayload,
    onApplyPayload,
    onApplyConvergentPayload,
    onApplyLocalPayload,
    onClearLocalData,
}) => {
    const { t, resolvedLocale } = useI18n();
    const sync = useCloudSync();

    // Fork (Clowder team sync): provider connect flows and master-key dialog
    // state live in useCloudSyncConnectFlows (shared with the Team tab).
    const {
        disconnectOtherProviders,
        showGitHubModal, setShowGitHubModal, gitHubUserCode, gitHubVerificationUri, isPollingGitHub, setIsPollingGitHub, activeGitHubAttemptIdRef,
        isConnectDisabled, endPendingConnect,
        showChangeKeyDialog, setShowChangeKeyDialog, currentMasterKey, setCurrentMasterKey, newMasterKey, setNewMasterKey, confirmNewMasterKey, setConfirmNewMasterKey, showMasterKey, setShowMasterKey, isChangingKey, setIsChangingKey, changeKeyError, setChangeKeyError,
        showUnlockDialog, setShowUnlockDialog, unlockMasterKey, setUnlockMasterKey, showUnlockMasterKey, setShowUnlockMasterKey, isUnlocking, setIsUnlocking, unlockError, setUnlockError,
        showWebdavDialog, setShowWebdavDialog, webdavEndpoint, setWebdavEndpoint, webdavAuthType, setWebdavAuthType, webdavUsername, setWebdavUsername, webdavPassword, setWebdavPassword, webdavToken, setWebdavToken, showWebdavSecret, setShowWebdavSecret, webdavAllowInsecure, setWebdavAllowInsecure, webdavError, webdavErrorDetail, isSavingWebdav,
        showS3Dialog, setShowS3Dialog, s3Endpoint, setS3Endpoint, s3Region, setS3Region, s3Bucket, setS3Bucket, s3AccessKeyId, setS3AccessKeyId, s3SecretAccessKey, setS3SecretAccessKey, s3SessionToken, setS3SessionToken, s3Prefix, setS3Prefix, s3ForcePathStyle, setS3ForcePathStyle, s3AllowInsecure, setS3AllowInsecure, showS3Secret, setShowS3Secret, s3Error, s3ErrorDetail, isSavingS3,
        handleConnectGitHub, handleConnectGoogle, handleConnectOneDrive, openWebdavDialog, openS3Dialog, handleSaveWebdav, handleSaveS3,
    } = useCloudSyncConnectFlows(sync, t);

    // Conflict modal
    const [showConflictModal, setShowConflictModal] = useState(false);

    // Gist revision history (#679)
    const [showHistoryModal, setShowHistoryModal] = useState(false);
    const [historyRevisions, setHistoryRevisions] = useState<Array<{ version: string; date: Date }>>([]);
    const [historyLoading, setHistoryLoading] = useState(false);
    const [historyPreview, setHistoryPreview] = useState<{
      sha: string;
      payload: SyncPayload;
      preview: { hostCount: number; keyCount: number; snippetCount: number; noteCount: number; identityCount: number; portForwardingRuleCount: number };
      deviceName?: string;
      version?: number;
    } | null>(null);
    const [historyPreviewLoading, setHistoryPreviewLoading] = useState(false);
    const [historyError, setHistoryError] = useState<string | null>(null);

    // Clear local data dialog
    const [showClearLocalDialog, setShowClearLocalDialog] = useState(false);

    // Sync-blocked banner (Task 7) + force-push confirmation modal (Task 8)
    const [blockedFinding, setBlockedFinding] = useState<Extract<ShrinkFinding, { suspicious: true }> | null>(null);
    const [showForcePushConfirm, setShowForcePushConfirm] = useState(false);

    // Ref for scrolling to LocalBackupsPanel when the banner's Restore button is clicked
    const localBackupsRef = useRef<HTMLDivElement>(null);

    // Active tab state — lets the banner's "Restore" button switch to the
    // local-backups tab without a separate DOM query.
    const [activeTab, setActiveTab] = useState<'providers' | 'status'>('providers');
    const settingsFocus = useOptionalSettingsFocus();

    useEffect(() => {
        const request = settingsFocus?.request;
        if (request?.tab !== 'sync' || !request.syncSubTab) return;
        if (request.syncSubTab === 'providers' || request.syncSubTab === 'status') {
            setActiveTab(request.syncSubTab);
        }
    }, [settingsFocus?.request]);

    const [preparedConvergentMigration, setPreparedConvergentMigration] = useState<PreparedConvergentMigration | null>(null);
    const [convergentPreview, setConvergentPreview] = useState<ConvergentMigrationPreview | null>(null);
    const [convergentBusy, setConvergentBusy] = useState(false);
    const [convergentError, setConvergentError] = useState<string | null>(null);

    const ensureSyncablePayload = useCallback(
        (payload: SyncPayload): boolean => {
            const encryptedCredentialPaths = findSyncPayloadEncryptedCredentialPaths(payload);
            if (encryptedCredentialPaths.length === 0) return true;

            toast.error(t('sync.credentialsUnavailable'), t('sync.toast.errorTitle'));
            return false;
        },
        [t],
    );

    const handleToggleConvergent = useCallback(async (enabled: boolean) => {
        setConvergentError(null);
        if (!enabled) {
            sync.setConvergentSyncEnabled(false);
            setPreparedConvergentMigration(null);
            setConvergentPreview(null);
            return;
        }
        if (sync.convergentSyncConfig.initialized) {
            sync.setConvergentSyncEnabled(true);
            return;
        }
        setConvergentBusy(true);
        setActiveTab('status');
        try {
            const localPayload = await onBuildPayload();
            if (!ensureSyncablePayload(localPayload)) return;
            const prepared = await prepareConvergentSyncMigration(localPayload);
            setPreparedConvergentMigration(prepared);
            setConvergentPreview(prepared.plan.preview);
        } catch (error) {
            setConvergentError(error instanceof Error ? error.message : t('common.unknownError'));
        } finally {
            setConvergentBusy(false);
        }
    }, [ensureSyncablePayload, onBuildPayload, sync, t]);

    const handleConfirmConvergentMigration = useCallback(async () => {
        if (!preparedConvergentMigration) return;
        setConvergentBusy(true);
        setConvergentError(null);
        try {
            await initializePreparedConvergentMigration({
                prepared: preparedConvergentMigration,
                buildCurrentPayload: onBuildPayload,
                buildPreApplyPayload: onBuildLocalPayload,
                preparePayloadApply: onPrepareMigrationPayload,
                translateProtectiveBackupFailure: (message) =>
                    formatProtectiveBackupFailureMessage(t, message),
            });
            sync.refreshConvergentSyncConfig();
            setPreparedConvergentMigration(null);
            setConvergentPreview(null);
            toast.success(t('cloudSync.convergent.enabled'));
        } catch (error) {
            setConvergentError(error instanceof Error ? error.message : t('common.unknownError'));
        } finally {
            setConvergentBusy(false);
        }
    }, [onPrepareMigrationPayload, onBuildLocalPayload, onBuildPayload, preparedConvergentMigration, sync, t]);

    const handleResolveConvergentConflict = useCallback(async (
        addressKey: string,
        candidateDot: string,
    ) => {
        setConvergentBusy(true);
        setConvergentError(null);
        try {
            if (preparedConvergentMigration && !sync.convergentSyncConfig.initialized) {
                const prepared = resolvePreparedConvergentMigrationConflict(
                    preparedConvergentMigration, addressKey, candidateDot,
                );
                setPreparedConvergentMigration(prepared);
                setConvergentPreview(prepared.plan.preview);
                toast.success(t('cloudSync.convergent.conflict.resolved'));
                return;
            }
            const aiSessionBaseline = collectAiSessionsForSync() ?? [];
            const { results } = await sync.resolveConvergentConflict(
                addressKey,
                candidateDot,
                (result, commitReplica) => onApplyConvergentPayload(result, commitReplica, aiSessionBaseline),
            );
            const failed = [...results.values()].find((result) => !result.success);
            if (failed) throw new Error(failed.error || t('sync.autoSync.syncFailed'));
            toast.success(t('cloudSync.convergent.conflict.resolved'));
        } catch (error) {
            setConvergentError(error instanceof Error ? error.message : t('common.unknownError'));
        } finally {
            setConvergentBusy(false);
        }
    }, [onApplyConvergentPayload, preparedConvergentMigration, sync, t]);

    const handleDowngradeConvergent = useCallback(async () => {
        if (!window.confirm(t('cloudSync.convergent.downgrade.confirm'))) return;
        setConvergentBusy(true);
        setConvergentError(null);
        try {
            let aiSessionBaseline: AiSessionSyncBaseline = [];
            const results = await sync.downgradeConvergentSync(
                true,
                async () => {
                    const localPayload = await onBuildPayload();
                    if (!ensureSyncablePayload(localPayload)) {
                        throw new Error(t('sync.credentialsUnavailable'));
                    }
                    aiSessionBaseline = localPayload.aiSessions ?? [];
                    return localPayload;
                },
                (result, commitReplica) => onApplyConvergentPayload(result, commitReplica, aiSessionBaseline),
            );
            const failed = [...results.values()].find((result) => !result.success);
            if (failed) throw new Error(failed.error || t('sync.autoSync.syncFailed'));
            sync.refreshConvergentSyncConfig();
            setPreparedConvergentMigration(null);
            setConvergentPreview(null);
            toast.success(t('cloudSync.convergent.downgrade.done'));
        } catch (error) {
            setConvergentError(error instanceof Error ? error.message : t('common.unknownError'));
        } finally {
            setConvergentBusy(false);
        }
    }, [ensureSyncablePayload, onApplyConvergentPayload, onBuildPayload, sync, t]);

    // Handle conflict detection
    useEffect(() => {
        if (sync.currentConflict) {
            setShowConflictModal(true);
        }
    }, [sync.currentConflict]);

    // Subscribe to sync events to show/clear the blocked-shrink banner.
    // Destructure the stable useCallback reference so the effect runs once on
    // mount rather than re-subscribing on every render when `sync` object ref changes.
    const { subscribeToEvents, getShrinkBlockedFinding } = sync;

    // Hydrate from current manager state in case a shrink-block happened
    // before this component mounted (e.g., auto-sync ran while the user
    // was on a different tab). Without this, the banner only shows
    // blocks that occur after Settings is open.
    useEffect(() => {
        const existing = getShrinkBlockedFinding();
        if (existing) {
            setBlockedFinding(existing);
        }
    }, [getShrinkBlockedFinding]);

    useEffect(() => {
        const unsub = subscribeToEvents((event) => {
            if (event.type === 'SYNC_BLOCKED_SHRINK') {
                if (event.finding.suspicious) {
                    setBlockedFinding(event.finding);
                }
            } else if (event.type === 'SYNC_BLOCKED_CLEARED') {
                setBlockedFinding(null);
            }
        });
        return unsub;
    }, [subscribeToEvents]);

    // Sync to provider
    const handleSync = async (provider: CloudProvider) => {
        try {
            const payload = await onBuildPayload();
            if (!ensureSyncablePayload(payload)) return;
            const result = await sync.syncToProvider(provider, payload, {
                applyConvergentPayload: (result, commitReplica) =>
                    onApplyConvergentPayload(result, commitReplica, payload.aiSessions ?? []),
                // A per-provider button must sync only that provider: skip the
                // convergent fan-out even when convergent mode is active.
                // Auto-sync / top-bar Sync Now still use syncAllProviders.
                forceSingleProvider: true,
            });

            // The selected provider may still carry a newer joined replica
            // (e.g. written by another device); apply it locally before
            // reporting the result. This is per-provider only now.
            if (result.mergedPayload && !result.mergedPayloadApplied && onApplyPayload) {
                const portableMerged = stripSyncPayloadEncryptedCredentials(result.mergedPayload);
                // Fork (Clowder team sync): a cloud-wins download replaces the whole
                // vault, the team group included: void the team agreement first (fix7, V6-R4u).
                const applyMerged = () => Promise.resolve(onApplyPayload(portableMerged, payload.aiSessions ?? []));
                await (result.action === 'download' ? withTeamSyncRestoreGuard(applyMerged) : applyMerged());
                if (result.remoteFile) {
                    await sync.commitRemoteInspection(result.provider, result.remoteFile, portableMerged, {
                        recordDownload: true,
                    });
                }
            }

            if (result.success) {
                toast.success(t('cloudSync.sync.success', { provider }));
            } else if (result.conflictDetected) {
                // Conflict modal will show automatically
            } else {
                toast.error(result.error || t('cloudSync.sync.failed'), t('cloudSync.sync.failedTitle'));
            }
        } catch (error) {
            toast.error(error instanceof Error ? error.message : t('common.unknownError'), t('cloudSync.sync.errorTitle'));
        }
    };

    // Resolve conflict
    const handleResolveConflict = async (resolution: 'USE_LOCAL' | 'USE_REMOTE') => {
        try {
            const aiSessionBaseline = collectAiSessionsForSync() ?? [];
            const remoteResult = await sync.resolveConflict(resolution);
            if (remoteResult && resolution === 'USE_REMOTE') {
                // USE_REMOTE applies cloud data over local — same data-loss
                // shape as a local backup restore, so gate auto-sync in
                // every other window the same way.
                const portableRemote = stripSyncPayloadEncryptedCredentials(remoteResult.payload);
                await withRestoreBarrier(async () => {
                    // Fork (Clowder team sync): the cloud copy replaces the whole vault, the
                    // team group included: void the team agreement first (fix7, V6-R4u).
                    await withTeamSyncRestoreGuard(() => Promise.resolve(onApplyPayload(portableRemote, aiSessionBaseline)));
                });
                await sync.commitRemoteInspection(
                    remoteResult.provider,
                    remoteResult.remoteFile,
                    portableRemote,
                    { recordDownload: true },
                );
                toast.success(t('cloudSync.resolve.downloaded'));
            } else if (resolution === 'USE_LOCAL') {
                // Re-sync with local data. Hold the same cross-window
                // restore barrier that USE_REMOTE uses: without it, a
                // concurrent auto-sync tick in another window can slip
                // between our conflict resolution and the upload,
                // producing a second upload path with stale state that
                // races against this push. USE_LOCAL doesn't mutate the
                // renderer's in-memory state (no onApplyPayload call), so
                // the barrier is belt-and-suspenders against the other
                // window's push, not ours.
                const localPayload = await onBuildPayload();
                if (!ensureSyncablePayload(localPayload)) return;

                let results: Map<CloudProvider, SyncResult> | null = null;
                await withRestoreBarrier(async () => {
                    // Explicit keep-local must not re-enter smart-merge: after a
                    // reinstall with a new master password the cloud ciphertext
                    // is undecryptable, and merge failure returns conflictDetected
                    // without an error string (UI shows "unknown error"). Force
                    // upload-local so we encrypt with the current password and
                    // overwrite remote without reading the old backup.
                    results = await sync.syncNow(localPayload, {
                        overrideShrink: true,
                        conflictActionOverride: 'upload-local',
                        applyConvergentPayload: (result, commitReplica) =>
                            onApplyConvergentPayload(result, commitReplica, localPayload.aiSessions ?? []),
                    });
                });

                if (results) {
                    // Apply any merged payload BEFORE closing the modal so local state
                    // reflects what's now on cloud (in case remote changed during the merge).
                    for (const result of (results as Map<CloudProvider, SyncResult>).values()) {
                        if (result.mergedPayload && !result.mergedPayloadApplied) {
                            const portableMerged = stripSyncPayloadEncryptedCredentials(result.mergedPayload);
                            await Promise.resolve(onApplyPayload(portableMerged, localPayload.aiSessions ?? []));
                            if (result.remoteFile) {
                                await sync.commitRemoteInspection(result.provider, result.remoteFile, portableMerged, {
                                    recordDownload: true,
                                });
                            }
                            break;
                        }
                    }
                    const allOk = Array.from((results as Map<CloudProvider, SyncResult>).values()).every((r) => r.success);
                    if (!allOk) {
                        const firstError = Array.from((results as Map<CloudProvider, SyncResult>).values())
                            .find((r) => !r.success)?.error
                            ?? t('common.unknownError');
                        toast.error(firstError, t('cloudSync.resolve.failedTitle'));
                        return; // KEEP the modal open so user can retry / pick USE_REMOTE
                    }
                }
                toast.success(t('cloudSync.resolve.uploaded'));
            }
            setShowConflictModal(false);
        } catch (error) {
            toast.error(
                error instanceof Error ? error.message : t('common.unknownError'),
                t('cloudSync.resolve.failedTitle'),
            );
        }
    };

    // -- Gist revision history handlers --

    const handleOpenHistory = async () => {
        setShowHistoryModal(true);
        setHistoryLoading(true);
        setHistoryError(null);
        setHistoryPreview(null);
        setHistoryRevisions([]);
        try {
            const revisions = await sync.getGistRevisionHistory();
            setHistoryRevisions(revisions);
        } catch (err) {
            setHistoryError(err instanceof Error ? err.message : t('common.unknownError'));
        } finally {
            setHistoryLoading(false);
        }
    };

    const handlePreviewRevision = async (sha: string) => {
        setHistoryPreviewLoading(true);
        setHistoryError(null);
        try {
            const result = await sync.downloadGistRevision(sha);
            if (result) {
                setHistoryPreview({
                    sha,
                    payload: result.payload,
                    preview: result.preview,
                    deviceName: result.meta.deviceName,
                    version: result.meta.version,
                });
            } else {
                setHistoryError(t('cloudSync.revisionHistory.revisionNotFound'));
            }
        } catch {
            // Decrypt failures can manifest as various error types:
            // "Decryption failed", OperationError, "unable to authenticate
            // data", AES-GCM tag mismatch, etc. Show the friendly message
            // for any error originating from the decrypt step; network
            // errors would have been caught by the fetch layer already.
            setHistoryError(t('cloudSync.revisionHistory.decryptFailed'));
        } finally {
            setHistoryPreviewLoading(false);
        }
    };

    const handleRestoreRevision = async () => {
        if (!historyPreview) return;
        // Gist revision restore is a destructive "replace local with cloud
        // snapshot" op — same shape as a local backup restore, same
        // cross-window race to block.
        await withRestoreBarrier(async () => {
            // Fork (Clowder team sync): the team agreement is voided before the
            // restored vault can be uploaded (fix6, R4).
            await withTeamSyncRestoreGuard(() => Promise.resolve(onApplyPayload(historyPreview.payload, collectAiSessionsForSync() ?? [])));
        });
        toast.success(t('cloudSync.revisionHistory.restored'));
        setShowHistoryModal(false);
        setHistoryPreview(null);
    };

    return (
        <div className="space-y-6">
            {/* Header with status */}
            <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-full bg-green-500/10 flex items-center justify-center">
                        <ShieldCheck className="w-5 h-5 text-green-500" />
                    </div>
                    <div>
                        <div className="flex items-center gap-2">
                            <span className="font-medium">
                                {sync.isUnlocked ? t('cloudSync.header.vaultReady') : t('cloudSync.header.preparingVault')}
                            </span>
                            <StatusDot status={sync.isUnlocked ? 'connected' : 'connecting'} />
                        </div>
                        <span className="text-xs text-muted-foreground">
                            {t('cloudSync.header.providersConnected', { count: sync.connectedProviderCount })}
                        </span>
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    <Button
                        variant="ghost"
                        size="sm"
                        className="gap-1"
                        onClick={() => {
                            setChangeKeyError(null);
                            setCurrentMasterKey('');
                            setNewMasterKey('');
                            setConfirmNewMasterKey('');
                            setShowMasterKey(false);
                            setShowChangeKeyDialog(true);
                        }}
                    >
                        <Key size={14} />
                        {t('cloudSync.changeKey')}
                    </Button>
                </div>
            </div>

            {blockedFinding && (
                <SyncBlockedBanner
                    finding={blockedFinding}
                    onRestore={() => {
                        setActiveTab('status');
                        requestAnimationFrame(() => {
                            localBackupsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                        });
                    }}
                    onForcePush={() => setShowForcePushConfirm(true)}
                />
            )}

            <CloudSyncDashboardTabs
                activeTab={activeTab}
                setActiveTab={setActiveTab}
                t={t}
                sync={sync}
                resolvedLocale={resolvedLocale}
                localBackupsRef={localBackupsRef}
                isConnectDisabled={isConnectDisabled}
                handleConnectGitHub={handleConnectGitHub}
                handleConnectGoogle={handleConnectGoogle}
                handleConnectOneDrive={handleConnectOneDrive}
                openWebdavDialog={openWebdavDialog}
                openS3Dialog={openS3Dialog}
                handleOpenHistory={handleOpenHistory}
                handleSync={handleSync}
                onApplyPayload={onApplyPayload}
                onApplyLocalPayload={onApplyLocalPayload}
                setShowClearLocalDialog={setShowClearLocalDialog}
                convergentConfig={sync.convergentSyncConfig}
                convergentPreview={convergentPreview}
                convergentBusy={convergentBusy}
                convergentError={convergentError}
                convergentConflicts={sync.convergentConflicts}
                onToggleConvergent={handleToggleConvergent}
                onConfirmConvergentMigration={handleConfirmConvergentMigration}
                onCancelConvergentMigration={() => {
                    setPreparedConvergentMigration(null);
                    setConvergentPreview(null);
                    setConvergentError(null);
                }}
                onResolveConvergentConflict={handleResolveConvergentConflict}
                onDowngradeConvergent={handleDowngradeConvergent}
                disconnectOtherProviders={disconnectOtherProviders}
            />

            <CloudSyncDialogs
                t={t}
                sync={sync}
                showGitHubModal={showGitHubModal}
                gitHubUserCode={gitHubUserCode}
                gitHubVerificationUri={gitHubVerificationUri}
                isPollingGitHub={isPollingGitHub}
                activeGitHubAttemptIdRef={activeGitHubAttemptIdRef}
                setShowGitHubModal={setShowGitHubModal}
                setIsPollingGitHub={setIsPollingGitHub}
                endPendingConnect={endPendingConnect}
                showConflictModal={showConflictModal}
                setShowConflictModal={setShowConflictModal}
                handleResolveConflict={handleResolveConflict}
                showHistoryModal={showHistoryModal}
                setShowHistoryModal={setShowHistoryModal}
                historyError={historyError}
                historyLoading={historyLoading}
                historyPreview={historyPreview}
                setHistoryPreview={setHistoryPreview}
                historyPreviewLoading={historyPreviewLoading}
                historyRevisions={historyRevisions}
                handlePreviewRevision={handlePreviewRevision}
                handleRestoreRevision={handleRestoreRevision}
                showWebdavDialog={showWebdavDialog}
                setShowWebdavDialog={setShowWebdavDialog}
                webdavEndpoint={webdavEndpoint}
                setWebdavEndpoint={setWebdavEndpoint}
                webdavAuthType={webdavAuthType}
                setWebdavAuthType={setWebdavAuthType}
                webdavUsername={webdavUsername}
                setWebdavUsername={setWebdavUsername}
                webdavPassword={webdavPassword}
                setWebdavPassword={setWebdavPassword}
                webdavToken={webdavToken}
                setWebdavToken={setWebdavToken}
                showWebdavSecret={showWebdavSecret}
                setShowWebdavSecret={setShowWebdavSecret}
                webdavAllowInsecure={webdavAllowInsecure}
                setWebdavAllowInsecure={setWebdavAllowInsecure}
                webdavError={webdavError}
                webdavErrorDetail={webdavErrorDetail}
                isSavingWebdav={isSavingWebdav}
                handleSaveWebdav={handleSaveWebdav}
                showS3Dialog={showS3Dialog}
                setShowS3Dialog={setShowS3Dialog}
                s3Endpoint={s3Endpoint}
                setS3Endpoint={setS3Endpoint}
                s3Region={s3Region}
                setS3Region={setS3Region}
                s3Bucket={s3Bucket}
                setS3Bucket={setS3Bucket}
                s3AccessKeyId={s3AccessKeyId}
                setS3AccessKeyId={setS3AccessKeyId}
                s3SecretAccessKey={s3SecretAccessKey}
                setS3SecretAccessKey={setS3SecretAccessKey}
                s3SessionToken={s3SessionToken}
                setS3SessionToken={setS3SessionToken}
                s3Prefix={s3Prefix}
                setS3Prefix={setS3Prefix}
                s3ForcePathStyle={s3ForcePathStyle}
                setS3ForcePathStyle={setS3ForcePathStyle}
                s3AllowInsecure={s3AllowInsecure}
                setS3AllowInsecure={setS3AllowInsecure}
                showS3Secret={showS3Secret}
                setShowS3Secret={setShowS3Secret}
                s3Error={s3Error}
                s3ErrorDetail={s3ErrorDetail}
                isSavingS3={isSavingS3}
                handleSaveS3={handleSaveS3}
                showChangeKeyDialog={showChangeKeyDialog}
                setShowChangeKeyDialog={setShowChangeKeyDialog}
                currentMasterKey={currentMasterKey}
                setCurrentMasterKey={setCurrentMasterKey}
                newMasterKey={newMasterKey}
                setNewMasterKey={setNewMasterKey}
                confirmNewMasterKey={confirmNewMasterKey}
                setConfirmNewMasterKey={setConfirmNewMasterKey}
                showMasterKey={showMasterKey}
                setShowMasterKey={setShowMasterKey}
                changeKeyError={changeKeyError}
                setChangeKeyError={setChangeKeyError}
                isChangingKey={isChangingKey}
                setIsChangingKey={setIsChangingKey}
                showUnlockDialog={showUnlockDialog}
                setShowUnlockDialog={setShowUnlockDialog}
                unlockMasterKey={unlockMasterKey}
                setUnlockMasterKey={setUnlockMasterKey}
                showUnlockMasterKey={showUnlockMasterKey}
                setShowUnlockMasterKey={setShowUnlockMasterKey}
                unlockError={unlockError}
                setUnlockError={setUnlockError}
                isUnlocking={isUnlocking}
                setIsUnlocking={setIsUnlocking}
                showClearLocalDialog={showClearLocalDialog}
                setShowClearLocalDialog={setShowClearLocalDialog}
                onBuildPayload={onBuildPayload}
                onApplyPayload={onApplyPayload}
                onApplyConvergentPayload={onApplyConvergentPayload}
                onClearLocalData={onClearLocalData}
                ensureSyncablePayload={ensureSyncablePayload}
                showForcePushConfirm={showForcePushConfirm}
                setShowForcePushConfirm={setShowForcePushConfirm}
                blockedFinding={blockedFinding}
                setBlockedFinding={setBlockedFinding}
            />
        </div>
    );
};

// ============================================================================
// Main Export - CloudSyncSettings
// ============================================================================

interface CloudSyncSettingsProps {
    onBuildPayload: () => SyncPayload | Promise<SyncPayload>;
    onBuildLocalPayload: () => SyncPayload;
    onPrepareMigrationPayload: (payload: SyncPayload, aiSessionBaseline?: AiSessionSyncBaseline) => Promise<() => Promise<void>>;
    onApplyPayload: (payload: SyncPayload, aiSessionBaseline?: AiSessionSyncBaseline) => void | Promise<void>;
    onApplyConvergentPayload: (
        payload: SyncPayload,
        commitReplica: () => Promise<void>,
        aiSessionBaseline?: AiSessionSyncBaseline,
    ) => Promise<void>;
    onApplyLocalPayload?: (payload: SyncPayload) => void | Promise<void>;
    onClearLocalData?: () => void;
}

export const CloudSyncSettings: React.FC<CloudSyncSettingsProps> = (props) => {
    const { securityState } = useCloudSync();

    // Simplified UX: once a master key is configured, we auto-unlock via safeStorage
    // so users don't have to manage a separate LOCKED screen.
    if (securityState === 'NO_KEY') {
        return (
            <GatekeeperScreen>
                {/* The master key is not configured yet. Expose the backup
                    history for diagnostic purposes but refuse restores: the
                    vault encryption layer can't re-protect the restored
                    credentials until the user finishes master-key setup (I3). */}
                <LocalBackupsPanel
                    inDialog
                    onApplyPayload={props.onApplyPayload}
                    restoreDisabledReason="no-master-key"
                />
            </GatekeeperScreen>
        );
    }

    return <SyncDashboard {...props} />;
};

export default CloudSyncSettings;

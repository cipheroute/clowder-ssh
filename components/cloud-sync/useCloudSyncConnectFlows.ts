/**
 * Provider connect flows and master-key dialog state for one sync vault.
 *
 * Fork (Clowder team sync): moved verbatim out of SyncDashboard
 * (components/CloudSyncSettings.tsx) so the personal dashboard and the Team
 * tab share the GitHub device flow, Google/OneDrive browser sign-in, WebDAV
 * and S3 dialogs, change-key and unlock dialogs. Everything runs against the
 * `sync` controller passed in (useCloudSync() or useCloudSync('team')), so
 * the personal screen behaves exactly as upstream. When merging upstream
 * changes to these handlers, port them here (`git diff --color-moved`).
 */
import { useEffect, useRef, useState } from 'react';
import {
    getPendingBrowserAuthVaultId,
    type CloudSyncHook,
} from '../../application/state/useCloudSync';
import {
    isProviderReadyForSync,
    type CloudProvider,
    type S3Config,
    type WebDAVAuthType,
    type WebDAVConfig,
} from '../../domain/sync';
import type { SyncVaultChannelId, SyncVaultId } from '../../domain/syncVault';
import { toast } from '../ui/toast';

type Translate = (key: string, values?: Record<string, string | number>) => string;

export function useCloudSyncConnectFlows(
    sync: CloudSyncHook,
    t: Translate,
    options: { vaultId?: SyncVaultId | SyncVaultChannelId } = {}, // Fork (clowder projects, A4): a `p…` project too
) {
    const vaultId = options.vaultId ?? 'personal';

    const normalizeEndpoint = (value: string): string => {
        const trimmed = value.trim();
        if (!trimmed) return trimmed;
        if (!/^https?:\/\//i.test(trimmed)) {
            return `https://${trimmed}`;
        }
        return trimmed;
    };

    const buildErrorDetails = (
        error: unknown,
        context: Record<string, string | number | boolean | null | undefined>,
    ): string | null => {
        const lines: string[] = [];
        Object.entries(context).forEach(([key, value]) => {
            if (value === undefined || value === null || value === '') return;
            lines.push(`${key}: ${value}`);
        });

        if (error instanceof Error) {
            const err = error as Error & {
                cause?: unknown;
                code?: unknown;
                status?: unknown;
                statusText?: unknown;
            };
            if (err.code) lines.push(`code: ${String(err.code)}`);
            if (err.status) lines.push(`status: ${String(err.status)}`);
            if (err.statusText) lines.push(`statusText: ${String(err.statusText)}`);
            if (err.cause) {
                if (typeof err.cause === 'object') {
                    try {
                        lines.push(`cause: ${JSON.stringify(err.cause, null, 2)}`);
                    } catch {
                        lines.push(`cause: ${String(err.cause)}`);
                    }
                } else {
                    lines.push(`cause: ${String(err.cause)}`);
                }
            }
            if (!lines.length && err.stack) lines.push(err.stack);
        } else if (error) {
            lines.push(`error: ${String(error)}`);
        }

        return lines.length ? lines.join('\n') : null;
    };

    const getNetworkErrorMessage = (error: unknown, fallback: string): string => {
        if (!(error instanceof Error)) return fallback;
        const message = error.message || fallback;
        if (message.includes('UND_ERR_CONNECT_TIMEOUT') || message.includes('Connect Timeout')) {
            return t('cloudSync.connect.github.timeout');
        }
        if (message.toLowerCase().includes('fetch failed')) {
            return t('cloudSync.connect.github.networkError');
        }
        return message;
    };

    const disconnectOtherProviders = async (current: CloudProvider) => {
        if (sync.pendingBrowserAuthProvider && sync.pendingBrowserAuthProvider !== current) {
            toast.info(t('cloudSync.connect.browserCancelled'));
        }
        sync.cancelOAuthConnect();
        if (sync.convergentSyncConfig.initialized) return;
        const providers = new Set<CloudProvider>(['github', 'google', 'onedrive', 'webdav', 's3']);
        for (const id of Object.keys(sync.providers)) {
            providers.add(id as CloudProvider);
        }
        for (const provider of providers) {
            if (provider === current) continue;
            const conn = sync.providers[provider];
            if (conn && isProviderReadyForSync(conn)) {
                await sync.disconnectProvider(provider);
            }
        }
    };

    // Fork (Clowder team sync): main runs one browser (loopback) sign-in at a
    // time, so starting Google/OneDrive here cancels the other vault's one.
    const notifyOtherVaultBrowserAuthCancelled = () => {
        const pendingVaultId = getPendingBrowserAuthVaultId();
        if (pendingVaultId && pendingVaultId !== vaultId) {
            toast.info(t('teamSync.oauth.otherChannelCancelled'));
        }
    };

    // GitHub Device Flow state
    const [showGitHubModal, setShowGitHubModal] = useState(false);
    const [gitHubUserCode, setGitHubUserCode] = useState('');
    const [gitHubVerificationUri, setGitHubVerificationUri] = useState('');
    const [isPollingGitHub, setIsPollingGitHub] = useState(false);
    const activeGitHubAttemptIdRef = useRef<number | null>(null);

    const [pendingConnectProvider, setPendingConnectProvider] = useState<CloudProvider | null>(null);
    const pendingConnectProviderRef = useRef<CloudProvider | null>(null);

    const hasConnectingProvider = (Object.values(sync.providers) as Array<{ status: string }>).some(
        (provider) => provider.status === 'connecting'
    );

    const isConnectDisabled = (provider: CloudProvider): boolean => {
        const connection = sync.providers[provider];
        if (pendingConnectProvider && pendingConnectProvider !== provider) {
            return true;
        }
        if (pendingConnectProvider === provider) {
            return true;
        }
        if (hasConnectingProvider && connection?.status !== 'connecting') {
            return true;
        }
        // Never-connected plugin providers still honor the single-provider gate.
        if (!connection) {
            return !sync.convergentSyncConfig.initialized && sync.hasAnyConnectedProvider;
        }
        return !sync.convergentSyncConfig.initialized
            && sync.hasAnyConnectedProvider
            && !isProviderReadyForSync(connection);
    };

    const beginPendingConnect = (provider: CloudProvider): boolean => {
        if (pendingConnectProviderRef.current) {
            return false;
        }
        pendingConnectProviderRef.current = provider;
        setPendingConnectProvider(provider);
        return true;
    };

    const endPendingConnect = (provider: CloudProvider) => {
        if (pendingConnectProviderRef.current !== provider) return;
        pendingConnectProviderRef.current = null;
        setPendingConnectProvider((current) => (current === provider ? null : current));
    };

    // Change master key dialog
    const [showChangeKeyDialog, setShowChangeKeyDialog] = useState(false);
    const [currentMasterKey, setCurrentMasterKey] = useState('');
    const [newMasterKey, setNewMasterKey] = useState('');
    const [confirmNewMasterKey, setConfirmNewMasterKey] = useState('');
    const [showMasterKey, setShowMasterKey] = useState(false);
    const [isChangingKey, setIsChangingKey] = useState(false);
    const [changeKeyError, setChangeKeyError] = useState<string | null>(null);

    // One-time unlock prompt (for existing users before password is persisted)
    const [showUnlockDialog, setShowUnlockDialog] = useState(false);
    const [unlockMasterKey, setUnlockMasterKey] = useState('');
    const [showUnlockMasterKey, setShowUnlockMasterKey] = useState(false);
    const [isUnlocking, setIsUnlocking] = useState(false);
    const [unlockError, setUnlockError] = useState<string | null>(null);

    // WebDAV dialog state
    const [showWebdavDialog, setShowWebdavDialog] = useState(false);
    const [webdavEndpoint, setWebdavEndpoint] = useState('');
    const [webdavAuthType, setWebdavAuthType] = useState<WebDAVAuthType>('basic');
    const [webdavUsername, setWebdavUsername] = useState('');
    const [webdavPassword, setWebdavPassword] = useState('');
    const [webdavToken, setWebdavToken] = useState('');
    const [showWebdavSecret, setShowWebdavSecret] = useState(false);
    const [webdavAllowInsecure, setWebdavAllowInsecure] = useState(false);
    const [webdavError, setWebdavError] = useState<string | null>(null);
    const [webdavErrorDetail, setWebdavErrorDetail] = useState<string | null>(null);
    const [isSavingWebdav, setIsSavingWebdav] = useState(false);

    // S3 dialog state
    const [showS3Dialog, setShowS3Dialog] = useState(false);
    const [s3Endpoint, setS3Endpoint] = useState('');
    const [s3Region, setS3Region] = useState('');
    const [s3Bucket, setS3Bucket] = useState('');
    const [s3AccessKeyId, setS3AccessKeyId] = useState('');
    const [s3SecretAccessKey, setS3SecretAccessKey] = useState('');
    const [s3SessionToken, setS3SessionToken] = useState('');
    const [s3Prefix, setS3Prefix] = useState('');
    const [s3ForcePathStyle, setS3ForcePathStyle] = useState(true);
    const [s3AllowInsecure, setS3AllowInsecure] = useState(false);
    const [showS3Secret, setShowS3Secret] = useState(false);
    const [s3Error, setS3Error] = useState<string | null>(null);
    const [s3ErrorDetail, setS3ErrorDetail] = useState<string | null>(null);
    const [isSavingS3, setIsSavingS3] = useState(false);

    // If we have a master key but we're still locked (e.g. older installs),
    // prompt once and persist the password via safeStorage.
    useEffect(() => {
        if (sync.securityState !== 'LOCKED') {
            setShowUnlockDialog(false);
            return;
        }
        if (!sync.hasAnyConnectedProvider && !sync.autoSyncEnabled) {
            return;
        }

        const t = setTimeout(() => setShowUnlockDialog(true), 500);
        return () => clearTimeout(t);
    }, [sync.securityState, sync.hasAnyConnectedProvider, sync.autoSyncEnabled]);

    // Connect GitHub (disconnect others first - single provider only)
    const handleConnectGitHub = async () => {
        if (!beginPendingConnect('github')) return;
        const cancelController = new AbortController();
        let authAttemptId: number | null = null;
        try {
            await disconnectOtherProviders('github');
            const deviceFlow = await sync.connectGitHub();
            authAttemptId = deviceFlow.authAttemptId ?? null;
            activeGitHubAttemptIdRef.current = authAttemptId;
            setGitHubUserCode(deviceFlow.userCode);
            setGitHubVerificationUri(deviceFlow.verificationUri);
            setShowGitHubModal(true);
            setIsPollingGitHub(true);

            await sync.completeGitHubAuth(
                deviceFlow.deviceCode,
                deviceFlow.interval,
                deviceFlow.expiresAt,
                () => { }, // onPending callback
                cancelController.signal,
                authAttemptId ?? undefined
            );

            if (activeGitHubAttemptIdRef.current === authAttemptId) {
                activeGitHubAttemptIdRef.current = null;
                setIsPollingGitHub(false);
                setShowGitHubModal(false);
            }
            toast.success(t('cloudSync.connect.github.success'));
        } catch (error) {
            if (activeGitHubAttemptIdRef.current === authAttemptId) {
                activeGitHubAttemptIdRef.current = null;
                setIsPollingGitHub(false);
                setShowGitHubModal(false);
            }
            const message = getNetworkErrorMessage(error, t('common.unknownError'));
            if (!message.toLowerCase().includes('cancelled')) {
                toast.error(message, t('cloudSync.connect.github.failedTitle'));
            }
        } finally {
            cancelController.abort();
            if (activeGitHubAttemptIdRef.current == null) {
                endPendingConnect('github');
            }
        }
    };

    // Connect Google (disconnect others first - single provider only)
    const handleConnectGoogle = async () => {
        if (!beginPendingConnect('google')) return;
        try {
            notifyOtherVaultBrowserAuthCancelled();
            await disconnectOtherProviders('google');
            await sync.connectGoogle();
            // Note: Auth flow is handled automatically by oauthBridge
            toast.info(t('cloudSync.connect.browserContinue'));
        } catch (error) {
            const msg = error instanceof Error ? error.message : t('common.unknownError');
            // Don't show toast for user-initiated cancellation (popup closed)
            if (!msg.includes('cancelled')) {
                toast.error(msg, t('cloudSync.connect.google.failedTitle'));
            }
        } finally {
            endPendingConnect('google');
        }
    };

    // Connect OneDrive (disconnect others first - single provider only)
    const handleConnectOneDrive = async () => {
        if (!beginPendingConnect('onedrive')) return;
        try {
            notifyOtherVaultBrowserAuthCancelled();
            await disconnectOtherProviders('onedrive');
            await sync.connectOneDrive();
            // Note: Auth flow is handled automatically by oauthBridge
            toast.info(t('cloudSync.connect.browserContinue'));
        } catch (error) {
            const msg = error instanceof Error ? error.message : t('common.unknownError');
            // Don't show toast for user-initiated cancellation (popup closed)
            if (!msg.includes('cancelled')) {
                toast.error(msg, t('cloudSync.connect.onedrive.failedTitle'));
            }
        } finally {
            endPendingConnect('onedrive');
        }
    };

    const openWebdavDialog = () => {
        if (sync.pendingBrowserAuthProvider) {
            toast.info(t('cloudSync.connect.browserCancelled'));
        }
        sync.cancelOAuthConnect();
        const config = sync.providers.webdav.config as WebDAVConfig | undefined;
        setWebdavEndpoint(config?.endpoint || '');
        setWebdavAuthType(config?.authType || 'basic');
        setWebdavUsername(config?.username || '');
        setWebdavPassword(config?.password || '');
        setWebdavToken(config?.token || '');
        setWebdavAllowInsecure(config?.allowInsecure || false);
        setShowWebdavSecret(false);
        setWebdavError(null);
        setWebdavErrorDetail(null);
        setShowWebdavDialog(true);
    };

    const openS3Dialog = () => {
        if (sync.pendingBrowserAuthProvider) {
            toast.info(t('cloudSync.connect.browserCancelled'));
        }
        sync.cancelOAuthConnect();
        const config = sync.providers.s3.config as S3Config | undefined;
        setS3Endpoint(config?.endpoint || '');
        setS3Region(config?.region || '');
        setS3Bucket(config?.bucket || '');
        setS3AccessKeyId(config?.accessKeyId || '');
        setS3SecretAccessKey(config?.secretAccessKey || '');
        setS3SessionToken(config?.sessionToken || '');
        setS3Prefix(config?.prefix || '');
        setS3ForcePathStyle(config?.forcePathStyle ?? true);
        setS3AllowInsecure(config?.allowInsecure || false);
        setShowS3Secret(false);
        setS3Error(null);
        setS3ErrorDetail(null);
        setShowS3Dialog(true);
    };

    const handleSaveWebdav = async () => {
        const endpoint = normalizeEndpoint(webdavEndpoint);
        if (!endpoint) {
            setWebdavError(t('cloudSync.webdav.validation.endpoint'));
            setWebdavErrorDetail(null);
            return;
        }

        if (webdavAuthType === 'token') {
            if (!webdavToken.trim()) {
                setWebdavError(t('cloudSync.webdav.validation.token'));
                setWebdavErrorDetail(null);
                return;
            }
        } else {
            if (!webdavUsername.trim() || !webdavPassword) {
                setWebdavError(t('cloudSync.webdav.validation.credentials'));
                setWebdavErrorDetail(null);
                return;
            }
        }

        const config: WebDAVConfig = {
            endpoint,
            authType: webdavAuthType,
            username: webdavAuthType === 'token' ? undefined : webdavUsername.trim(),
            password: webdavAuthType === 'token' ? undefined : webdavPassword,
            token: webdavAuthType === 'token' ? webdavToken.trim() : undefined,
            allowInsecure: webdavAllowInsecure ? true : undefined,
        };

        setIsSavingWebdav(true);
        setWebdavError(null);
        setWebdavErrorDetail(null);
        try {
            await disconnectOtherProviders('webdav');
            await sync.connectWebDAV(config);
            toast.success(t('cloudSync.connect.webdav.success'));
            setShowWebdavDialog(false);
        } catch (error) {
            const message = error instanceof Error ? error.message : t('common.unknownError');
            setWebdavError(message);
            setWebdavErrorDetail(buildErrorDetails(error, { endpoint, authType: webdavAuthType }));
            toast.error(message, t('cloudSync.connect.webdav.failedTitle'));
        } finally {
            setIsSavingWebdav(false);
        }
    };

    const handleSaveS3 = async () => {
        const endpoint = normalizeEndpoint(s3Endpoint);
        if (!endpoint || !s3Region.trim() || !s3Bucket.trim() || !s3AccessKeyId.trim() || !s3SecretAccessKey) {
            setS3Error(t('cloudSync.s3.validation.required'));
            setS3ErrorDetail(null);
            return;
        }

        const config: S3Config = {
            endpoint,
            region: s3Region.trim(),
            bucket: s3Bucket.trim(),
            accessKeyId: s3AccessKeyId.trim(),
            secretAccessKey: s3SecretAccessKey,
            sessionToken: s3SessionToken.trim() ? s3SessionToken.trim() : undefined,
            prefix: s3Prefix.trim() ? s3Prefix.trim() : undefined,
            forcePathStyle: s3ForcePathStyle,
            allowInsecure: s3AllowInsecure ? true : undefined,
        };

        setIsSavingS3(true);
        setS3Error(null);
        setS3ErrorDetail(null);
        try {
            await disconnectOtherProviders('s3');
            await sync.connectS3(config);
            toast.success(t('cloudSync.connect.s3.success'));
            setShowS3Dialog(false);
        } catch (error) {
            const message = error instanceof Error ? error.message : t('common.unknownError');
            setS3Error(message);
            setS3ErrorDetail(
                buildErrorDetails(error, {
                    endpoint,
                    region: s3Region.trim(),
                    bucket: s3Bucket.trim(),
                    forcePathStyle: s3ForcePathStyle,
                    allowInsecure: s3AllowInsecure,
                }),
            );
            toast.error(message, t('cloudSync.connect.s3.failedTitle'));
        } finally {
            setIsSavingS3(false);
        }
    };

    return {
        disconnectOtherProviders,
        showGitHubModal, setShowGitHubModal, gitHubUserCode, gitHubVerificationUri, isPollingGitHub, setIsPollingGitHub, activeGitHubAttemptIdRef,
        pendingConnectProvider, isConnectDisabled, beginPendingConnect, endPendingConnect,
        showChangeKeyDialog, setShowChangeKeyDialog, currentMasterKey, setCurrentMasterKey, newMasterKey, setNewMasterKey, confirmNewMasterKey, setConfirmNewMasterKey, showMasterKey, setShowMasterKey, isChangingKey, setIsChangingKey, changeKeyError, setChangeKeyError,
        showUnlockDialog, setShowUnlockDialog, unlockMasterKey, setUnlockMasterKey, showUnlockMasterKey, setShowUnlockMasterKey, isUnlocking, setIsUnlocking, unlockError, setUnlockError,
        showWebdavDialog, setShowWebdavDialog, webdavEndpoint, setWebdavEndpoint, webdavAuthType, setWebdavAuthType, webdavUsername, setWebdavUsername, webdavPassword, setWebdavPassword, webdavToken, setWebdavToken, showWebdavSecret, setShowWebdavSecret, webdavAllowInsecure, setWebdavAllowInsecure, webdavError, webdavErrorDetail, isSavingWebdav,
        showS3Dialog, setShowS3Dialog, s3Endpoint, setS3Endpoint, s3Region, setS3Region, s3Bucket, setS3Bucket, s3AccessKeyId, setS3AccessKeyId, s3SecretAccessKey, setS3SecretAccessKey, s3SessionToken, setS3SessionToken, s3Prefix, setS3Prefix, s3ForcePathStyle, setS3ForcePathStyle, s3AllowInsecure, setS3AllowInsecure, showS3Secret, setShowS3Secret, s3Error, s3ErrorDetail, isSavingS3,
        handleConnectGitHub, handleConnectGoogle, handleConnectOneDrive, openWebdavDialog, openS3Dialog, handleSaveWebdav, handleSaveS3,
    };
}

export type CloudSyncConnectFlows = ReturnType<typeof useCloudSyncConnectFlows>;

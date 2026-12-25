import React, { Suspense, lazy, memo, useEffect, useLayoutEffect, useSyncExternalStore } from 'react';

import { activeTabStore } from '../state/activeTabStore';
import {
  getAppAppLockRuntime,
  subscribeAppAppLockRuntime,
  useAppSettingsRuntime,
} from '../state/appRuntimeBridge';
import {
  closeInWindowSettings,
  openInWindowSettings,
  registerInWindowSettingsHost,
  useInWindowSettingsOpen,
} from '../state/inWindowSettingsStore';
import { netcattyBridge } from '../../infrastructure/services/netcattyBridge';
import { LazyLoadBoundary } from '../../components/ui/lazy-load-boundary';

const LazySettingsPage = lazy(() => import('../../components/SettingsPage'));

const InWindowSettingsContent: React.FC = () => {
  const settings = useAppSettingsRuntime();
  const appLock = useSyncExternalStore(
    subscribeAppAppLockRuntime,
    getAppAppLockRuntime,
    getAppAppLockRuntime,
  );

  if (!appLock) return null;

  return (
    <div
      className="absolute inset-0 z-[45] flex flex-col min-h-0 bg-background"
      data-in-window-settings-layer="true"
    >
      <LazyLoadBoundary name="Settings" resetKey="in-window-settings">
        <Suspense fallback={<div className="h-full w-full bg-background" aria-hidden="true" />}>
          <LazySettingsPage
            settings={settings}
            appLock={appLock}
            embedded
            onClose={closeInWindowSettings}
          />
        </Suspense>
      </LazyLoadBoundary>
    </div>
  );
};

export const InWindowSettingsLayer: React.FC = memo(() => {
  const isOpen = useInWindowSettingsOpen();

  useLayoutEffect(() => {
    return registerInWindowSettingsHost();
  }, []);

  useEffect(() => {
    return activeTabStore.subscribeSelect(() => {
      closeInWindowSettings();
    });
  }, []);

  useEffect(() => {
    return netcattyBridge.get()?.onOpenSettingsInWindow?.(() => {
      openInWindowSettings();
    });
  }, []);

  if (!isOpen) return null;
  return <InWindowSettingsContent />;
});
InWindowSettingsLayer.displayName = 'InWindowSettingsLayer';

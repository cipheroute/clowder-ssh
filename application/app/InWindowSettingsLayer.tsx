import React, { Suspense, lazy, memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';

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
import { isAppLockOverlayActive } from '../../infrastructure/appLockOverlayDom';
import { LazyLoadBoundary } from '../../components/ui/lazy-load-boundary';

const LazySettingsPage = lazy(() => import('../../components/SettingsPage'));

const SETTINGS_EXIT_DURATION_MS = 220;

const InWindowSettingsContent: React.FC<{ isClosing: boolean }> = ({ isClosing }) => {
  const settings = useAppSettingsRuntime();
  const appLock = useSyncExternalStore(
    subscribeAppAppLockRuntime,
    getAppAppLockRuntime,
    getAppAppLockRuntime,
  );
  const containerRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (isClosing) return;
    const container = containerRef.current;
    if (!container || isAppLockOverlayActive()) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && container.contains(active)) return;
    try {
      container.focus({ preventScroll: true });
    } catch {
      // ignore focus failures in non-interactive hosts
    }
  }, [appLock, isClosing]);

  if (!appLock) return null;

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      className={
        isClosing
          ? "absolute inset-0 z-[45] flex flex-col min-h-0 focus:outline-none pointer-events-none"
          : "absolute inset-0 z-[45] flex flex-col min-h-0 focus:outline-none"
      }
      data-in-window-settings-layer="true"
    >
      <div
        aria-hidden="true"
        className={
          isClosing
            ? "clowder-backdrop-exit absolute inset-0 bg-background/55 backdrop-blur-md"
            : "clowder-backdrop-enter absolute inset-0 bg-background/55 backdrop-blur-md"
        }
      />
      <div
        className={
          isClosing
            ? "clowder-settings-exit relative z-10 flex flex-1 flex-col min-h-0 overflow-hidden"
            : "clowder-settings-enter relative z-10 flex flex-1 flex-col min-h-0 overflow-hidden"
        }
        aria-hidden={isClosing || undefined}
      >
        <LazyLoadBoundary name="Settings" resetKey="in-window-settings">
          <Suspense fallback={<div className="h-full w-full bg-background" aria-hidden="true" />}>
            <LazySettingsPage
              settings={settings}
              appLock={appLock}
              embedded
              isClosing={isClosing}
              onClose={closeInWindowSettings}
            />
          </Suspense>
        </LazyLoadBoundary>
      </div>
    </div>
  );
};

export const InWindowSettingsLayer: React.FC = memo(() => {
  const isOpen = useInWindowSettingsOpen();
  const [rendered, setRendered] = useState(isOpen);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const openedActiveTabIdRef = useRef<string | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (isOpen) {
      setRendered(true);
      return;
    }
    if (!rendered) return;
    const timer = window.setTimeout(() => {
      setRendered(false);
    }, SETTINGS_EXIT_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [isOpen, rendered]);

  useLayoutEffect(() => {
    return registerInWindowSettingsHost();
  }, []);

  useLayoutEffect(() => {
    if (isOpen) {
      if (wasOpenRef.current) return;
      wasOpenRef.current = true;
      openedActiveTabIdRef.current = activeTabStore.getActiveTabId();
      const active = document.activeElement;
      if (
        active instanceof HTMLElement
        && active !== document.body
        && active !== document.documentElement
        && !active.closest('[data-in-window-settings-layer="true"]')
      ) {
        previouslyFocusedRef.current = active;
        try {
          active.blur();
        } catch {
          // ignore blur failures in detached elements
        }
      } else {
        previouslyFocusedRef.current = null;
      }
      return;
    }

    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    const prev = previouslyFocusedRef.current;
    const openedTabId = openedActiveTabIdRef.current;
    previouslyFocusedRef.current = null;
    openedActiveTabIdRef.current = null;

    if (!prev || !prev.isConnected || isAppLockOverlayActive()) return;
    if (openedTabId !== activeTabStore.getActiveTabId()) return;

    const currentActive = document.activeElement;
    const focusCanRestore =
      !currentActive
      || currentActive === document.body
      || currentActive === document.documentElement
      || (currentActive instanceof HTMLElement && (
        Boolean(currentActive.closest('[data-in-window-settings-layer="true"]'))
        || Boolean(currentActive.closest('[data-clowder-settings-button="true"]'))
      ));
    if (!focusCanRestore) return;

    try {
      prev.focus({ preventScroll: true });
    } catch {
      // ignore focus failures if previous element is no longer focusable
    }
  }, [isOpen]);

  useEffect(() => {
    return activeTabStore.subscribeSelect(() => {
      closeInWindowSettings();
    });
  }, []);

  useEffect(() => {
    return netcattyBridge.get()?.onOpenSettingsInWindow?.(() => {
      if (isAppLockOverlayActive() || getAppAppLockRuntime()?.locked) return;
      openInWindowSettings();
    });
  }, []);

  if (!rendered) return null;
  return <InWindowSettingsContent isClosing={!isOpen} />;
});
InWindowSettingsLayer.displayName = 'InWindowSettingsLayer';

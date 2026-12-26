/* eslint-disable @typescript-eslint/no-explicit-any */
import React, { memo, useEffect, useRef } from 'react';

import { activeTabStore } from '../../application/state/activeTabStore';

import { TerminalLayerFocusSidebarSection } from './TerminalLayerFocusSidebarSection';
import { TerminalLayerSidePanelSection } from './TerminalLayerSidePanelSection';
import { TerminalLayerWorkspaceSection } from './TerminalLayerWorkspaceSection';
import { terminalLayerViewCtxEqual } from './terminalLayerViewMemo';
import {
  useTerminalHostTreeLayoutTransitionAnimated,
  useTerminalHostTreeLayoutWidth,
} from '../../application/state/terminalHostTreeStore';
import { TERMINAL_HOST_TREE_LEFT_TRANSITION } from '../../application/state/terminalHostTreeAnimation';
import { resolveTerminalLayerSurfaceStyle } from '../terminalPaneVisibility';
import type { PluginSidebarHostActions } from '../../application/state/usePluginTerminalSidebar';

type TerminalLayerViewContext = Record<string, any> & PluginSidebarHostActions;

export function getTerminalLayerViewStyle({
  isTerminalLayerVisible,
  hibernateHiddenTabs,
  hostTreeLayoutWidth,
  hostTreeLayoutAnimated,
}: {
  isTerminalLayerVisible: boolean;
  hibernateHiddenTabs: boolean;
  hostTreeLayoutWidth: number;
  hostTreeLayoutAnimated: boolean;
}): React.CSSProperties {
  const surfaceStyle = resolveTerminalLayerSurfaceStyle(
    isTerminalLayerVisible,
    hibernateHiddenTabs,
  );
  return {
    ...surfaceStyle,
    left: hostTreeLayoutWidth,
    transition: isTerminalLayerVisible && hostTreeLayoutAnimated
      ? TERMINAL_HOST_TREE_LEFT_TRANSITION
      : 'none',
  };
}

function TerminalLayerViewInner({ ctx }: { ctx: TerminalLayerViewContext }) {
  const hostTreeLayoutWidth = useTerminalHostTreeLayoutWidth();
  const hostTreeLayoutAnimated = useTerminalHostTreeLayoutTransitionAnimated();
  const workspaceRowRef = useRef<HTMLDivElement | null>(null);
  const isVisibleRef = useRef(Boolean(ctx.isTerminalLayerVisible));
  isVisibleRef.current = Boolean(ctx.isTerminalLayerVisible);

  useEffect(() => {
    let lastTabId = activeTabStore.getActiveTabId();
    return activeTabStore.subscribe(() => {
      const nextTabId = activeTabStore.getActiveTabId();
      if (nextTabId === lastTabId) return;
      const prevWasTerminal = lastTabId !== 'vault' && lastTabId !== 'sftp';
      lastTabId = nextTabId;
      if (!isVisibleRef.current || !prevWasTerminal || nextTabId === 'vault' || nextTabId === 'sftp') return;
      if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
      const el = workspaceRowRef.current;
      if (!el || typeof el.animate !== 'function') return;
      el.animate(
        [
          { opacity: 0.45, transform: 'translate3d(20px, 0, 0) scale(0.994)' },
          { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
        ],
        { duration: 240, easing: 'cubic-bezier(0.19, 1, 0.22, 1)' },
      );
    });
  }, []);

  const isBottomDock = ctx.sidePanelPosition === 'bottom';
  const workspaceTouchesBottom = !ctx.isComposeBarOpen && !(ctx.isSidePanelOpenForCurrentTab && isBottomDock);
  const workspaceTouchesLeft = hostTreeLayoutWidth <= 0
    && !ctx.isFocusMode
    && !(ctx.isSidePanelOpenForCurrentTab && ctx.sidePanelPosition === 'left');
  const workspaceTouchesRight = !(ctx.isSidePanelOpenForCurrentTab && ctx.sidePanelPosition === 'right');

  return (
    <div
      ref={ctx.workspaceOuterRef}
      className={`absolute inset-0 bg-background flex min-h-0${isBottomDock ? ' flex-col' : ''}${ctx.isTerminalLayerVisible ? ' clowder-surface-enter' : ''}`}
      data-section="terminal-workspace"
      inert={ctx.isTerminalLayerVisible ? undefined : true}
      style={{
        ...getTerminalLayerViewStyle({
          isTerminalLayerVisible: ctx.isTerminalLayerVisible,
          hibernateHiddenTabs: ctx.hibernateHiddenTabs,
          hostTreeLayoutWidth,
          hostTreeLayoutAnimated,
        }),
        '--workspace-corner-bl-radius': workspaceTouchesBottom && workspaceTouchesLeft
          ? 'var(--window-corner-radius)'
          : '0px',
        '--workspace-corner-br-radius': workspaceTouchesBottom && workspaceTouchesRight
          ? 'var(--window-corner-radius)'
          : '0px',
      } as React.CSSProperties}
    >
      {/* Keep TerminalLayerSidePanelSection at a stable tree position (first
          child) so cycling between side and bottom docks reorders it via flex
          `order` instead of unmounting/recreating it. The wrapper below uses
          `display: contents` in side-dock mode so its children participate in
          the outer flex row exactly like direct children. */}
      <TerminalLayerSidePanelSection ctx={ctx} />
      <div
        ref={workspaceRowRef}
        data-section="terminal-workspace-row"
        className={isBottomDock ? 'flex min-h-0 w-full flex-1' : 'flex min-h-0 min-w-0 flex-1'}
      >
        <TerminalLayerFocusSidebarSection ctx={ctx} />
        <TerminalLayerWorkspaceSection ctx={ctx} />
      </div>
    </div>
  );
}

export const TerminalLayerView = memo(
  TerminalLayerViewInner,
  (prev, next) => terminalLayerViewCtxEqual(prev.ctx, next.ctx),
);
TerminalLayerView.displayName = 'TerminalLayerView';

/**
 * Fork (clowder projects): run M0 (docs/clowder/projects-design.md 6.1) once
 * the main window mounts. Idempotent, so a StrictMode re-run is harmless.
 * Fork fix (live-4): and again when Freedom's group is set after start.
 * A3a (6.4): first, whether an older version ran since the last start.
 */

import { useEffect } from 'react';
import { runClowderProjectsStartup, watchFreedomGroupForM0 } from './clowderProjectsStartup';
import { ensureClowderLastRunChecked } from './clowderLastRun';

export function useClowderProjectsStartup(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return undefined;
    // Fork (clowder projects, A3a, 6.4): at start, before the version-change backup and any round.
    try {
      ensureClowderLastRunChecked();
    } catch (error) {
      console.error('[Clowder projects] Could not handle the run of an older version:', error);
    }
    runClowderProjectsStartup();
    return typeof window === 'undefined' ? undefined : watchFreedomGroupForM0(window);
  }, [enabled]);
}

/**
 * The one window of the key spaces at a time (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.2, 3.15, 10.2 A2d). The guard asks
 * through `askProjectSpaceDialog`; `ProjectSpaceDialogHost` (mounted once in
 * the main window) shows the window and answers. A new question cancels a
 * pending one.
 */

import { useSyncExternalStore } from 'react';

import type { SpaceDialogAnswer, SpaceDialogModel } from '../../application/state/projects/projectSpaceGuard';

export interface PendingSpaceDialog {
  id: number;
  model: SpaceDialogModel;
  answer(answer: SpaceDialogAnswer): void;
}

let pending: PendingSpaceDialog | null = null;
let nextId = 1;
const listeners = new Set<() => void>();

const emit = () => {
  for (const listener of listeners) listener();
};

/** Show a window of the spaces; resolves with the user's answer ('cancel' when it is closed). */
export function askProjectSpaceDialog(model: SpaceDialogModel): Promise<SpaceDialogAnswer> {
  pending?.answer('cancel');
  return new Promise<SpaceDialogAnswer>((resolve) => {
    const id = nextId;
    nextId += 1;
    let settled = false;
    pending = {
      id,
      model,
      answer: (answer) => {
        if (settled) return;
        settled = true;
        if (pending?.id === id) {
          pending = null;
          emit();
        }
        resolve(answer);
      },
    };
    emit();
  });
}

export function getPendingProjectSpaceDialog(): PendingSpaceDialog | null {
  return pending;
}

export function subscribeProjectSpaceDialog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePendingProjectSpaceDialog(): PendingSpaceDialog | null {
  return useSyncExternalStore(subscribeProjectSpaceDialog, getPendingProjectSpaceDialog, getPendingProjectSpaceDialog);
}

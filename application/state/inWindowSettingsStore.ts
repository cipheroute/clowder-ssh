import { useSyncExternalStore } from 'react';

type Listener = () => void;

class InWindowSettingsStore {
  private open = false;
  private hostMountedCount = 0;
  private listeners = new Set<Listener>();

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  isOpen = (): boolean => this.open;

  isHostMounted = (): boolean => this.hostMountedCount > 0;

  openSettings = (): void => {
    if (this.open) return;
    this.open = true;
    this.notify();
  };

  closeSettings = (): void => {
    if (!this.open) return;
    this.open = false;
    this.notify();
  };

  toggleSettings = (): void => {
    this.open = !this.open;
    this.notify();
  };

  registerHost = (): (() => void) => {
    this.hostMountedCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.hostMountedCount = Math.max(0, this.hostMountedCount - 1);
      if (this.hostMountedCount === 0 && this.open) {
        this.open = false;
        this.notify();
      }
    };
  };

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  resetForTest = (): void => {
    this.open = false;
    this.hostMountedCount = 0;
    this.listeners.clear();
  };
}

const inWindowSettingsStore = new InWindowSettingsStore();

export function isInWindowSettingsOpen(): boolean {
  return inWindowSettingsStore.isOpen();
}

export function isInWindowSettingsHostMounted(): boolean {
  return inWindowSettingsStore.isHostMounted();
}

export function openInWindowSettings(): void {
  inWindowSettingsStore.openSettings();
}

export function closeInWindowSettings(): void {
  inWindowSettingsStore.closeSettings();
}

export function toggleInWindowSettings(): void {
  inWindowSettingsStore.toggleSettings();
}

export function registerInWindowSettingsHost(): () => void {
  return inWindowSettingsStore.registerHost();
}

export function subscribeInWindowSettings(listener: Listener): () => void {
  return inWindowSettingsStore.subscribe(listener);
}

export function useInWindowSettingsOpen(): boolean {
  return useSyncExternalStore(
    inWindowSettingsStore.subscribe,
    inWindowSettingsStore.isOpen,
    inWindowSettingsStore.isOpen,
  );
}

export function resetInWindowSettingsStoreForTest(): void {
  inWindowSettingsStore.resetForTest();
}

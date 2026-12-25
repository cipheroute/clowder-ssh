import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";

import { createDomRenderer, installDomEnvironment } from "../test-support/renderReactDom.tsx";
import { SettingsFocusProvider, useSettingsFocus } from "./SettingsFocusContext.tsx";
import { queueSettingsFocus } from "./settingsFocus.ts";
import {
  isInWindowSettingsOpen,
  registerInWindowSettingsHost,
  resetInWindowSettingsStoreForTest,
} from "../../application/state/inWindowSettingsStore.ts";
import { useWindowControls } from "../../application/state/useWindowControls.ts";

test("SettingsFocusProvider receives same-window queueSettingsFocus updates while already mounted", async () => {
  const dom = installDomEnvironment();
  const storage = new Map<string, string>();
  const mockStorage = {
    get length() {
      return storage.size;
    },
    clear: () => storage.clear(),
    key: (index: number) => Array.from(storage.keys())[index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } as Storage;

  const prevLocalStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: mockStorage,
  });

  let latestTab: string | null = null;
  let latestSubTab: string | undefined;
  let latestAnchor: string | null = null;

  const Probe: React.FC = () => {
    const { request } = useSettingsFocus();
    latestTab = request?.tab ?? null;
    latestSubTab = request?.syncSubTab;
    latestAnchor = request?.anchorId ?? null;
    return <div data-tab={latestTab ?? ""} data-anchor={latestAnchor ?? ""} />;
  };

  const renderer = await createDomRenderer(dom.document);

  try {
    await renderer.render(
      <SettingsFocusProvider>
        <Probe />
      </SettingsFocusProvider>,
    );
    assert.equal(latestTab, null);

    await act(async () => {
      queueSettingsFocus({ tab: "sync", syncSubTab: "team", anchorId: "sync-team" }, mockStorage);
    });

    assert.equal(latestTab, "sync");
    assert.equal(latestSubTab, "team");
    assert.equal(latestAnchor, "sync-team");
  } finally {
    await renderer.unmount();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: prevLocalStorage,
    });
    dom.cleanup();
  }
});

test("useWindowControls routes open/closeSettingsWindow in-window when host is mounted, and falls back to bridge otherwise", async () => {
  resetInWindowSettingsStoreForTest();
  const dom = installDomEnvironment();
  let bridgeOpenCalls = 0;
  let bridgeCloseCalls = 0;
  let controls: ReturnType<typeof useWindowControls> | null = null;

  const Probe: React.FC = () => {
    controls = useWindowControls();
    return null;
  };

  (dom.window as unknown as { netcatty?: unknown }).netcatty = {
    openSettingsWindow: async () => {
      bridgeOpenCalls += 1;
      return true;
    },
    closeSettingsWindow: async () => {
      bridgeCloseCalls += 1;
    },
  };

  const renderer = await createDomRenderer(dom.document);

  try {
    await renderer.render(<Probe />);
    assert.ok(controls);
    const releaseHost = registerInWindowSettingsHost();
    try {
      const opened = await controls!.openSettingsWindow();
      assert.equal(opened, true);
      assert.equal(isInWindowSettingsOpen(), true);
      assert.equal(bridgeOpenCalls, 0);

      await controls!.closeSettingsWindow();
      assert.equal(isInWindowSettingsOpen(), false);
      assert.equal(bridgeCloseCalls, 0);
    } finally {
      releaseHost();
    }

    const fallbackOpened = await controls!.openSettingsWindow();
    assert.equal(fallbackOpened, true);
    assert.equal(bridgeOpenCalls, 1);

    await controls!.closeSettingsWindow();
    assert.equal(bridgeCloseCalls, 1);
  } finally {
    resetInWindowSettingsStoreForTest();
    await renderer.unmount();
    dom.cleanup();
  }
});

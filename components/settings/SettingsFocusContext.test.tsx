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
import { I18nProvider } from "../../application/i18n/I18nProvider.tsx";
import { SettingsSearchControl } from "./SettingsSearchControl.tsx";
import { ThemeSelectModal } from "./ThemeSelectModal.tsx";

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

test("ThemeSelectModal exposes data-state=open, data-dialog-close=true, and stops Escape propagation", async () => {
  const dom = installDomEnvironment();
  let closed = 0;
  let windowEscapeSeen = false;
  const onWindowEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      windowEscapeSeen = true;
    }
  };
  dom.window.addEventListener("keydown", onWindowEscape);
  const renderer = await createDomRenderer(dom.document);

  try {
    await renderer.render(
      <I18nProvider locale="en">
        <ThemeSelectModal
          open
          onClose={() => {
            closed += 1;
          }}
          selectedThemeId="dark"
          onSelect={() => {}}
        />
      </I18nProvider>,
    );

    const dialog = dom.document.querySelector('[role="dialog"][data-state="open"]');
    assert.ok(dialog, "ThemeSelectModal must mark its dialog with data-state='open'");
    const closeBtn = dialog?.querySelector('[data-dialog-close="true"]');
    assert.ok(closeBtn, "ThemeSelectModal must mark its close button with data-dialog-close='true'");

    await act(async () => {
      const event = new dom.window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      dom.document.dispatchEvent(event);
    });

    assert.equal(closed, 1);
    assert.equal(windowEscapeSeen, false, "Escape handled by ThemeSelectModal must not bubble unprevented to SettingsPage");
  } finally {
    dom.window.removeEventListener("keydown", onWindowEscape);
    await renderer.unmount();
    dom.cleanup();
  }
});

test("SettingsSearchControl ignores Escape while App Lock overlay is active and collapses when unlocked", async () => {
  const dom = installDomEnvironment();
  const renderer = await createDomRenderer(dom.document);

  try {
    await renderer.render(
      <I18nProvider locale="en">
        <SettingsFocusProvider>
          <SettingsSearchControl includePlugins={false} />
        </SettingsFocusProvider>
      </I18nProvider>,
    );

    const openBtn = dom.document.getElementById("settings-search-open");
    assert.ok(openBtn, "search open button should render");
    await act(async () => {
      openBtn.click();
    });
    assert.ok(dom.document.querySelector('[role="combobox"]'), "search input should expand");

    const lockOverlay = dom.document.createElement("div");
    lockOverlay.setAttribute("data-app-lock-overlay", "true");
    dom.document.body.appendChild(lockOverlay);

    await act(async () => {
      dom.document.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    assert.ok(
      dom.document.querySelector('[role="combobox"]'),
      "Escape while App Lock is active must not collapse Settings search",
    );

    lockOverlay.remove();
    let escapeEvent!: KeyboardEvent;
    await act(async () => {
      escapeEvent = new dom.window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      dom.document.dispatchEvent(escapeEvent);
    });
    assert.equal(escapeEvent.defaultPrevented, true);
    assert.equal(dom.document.querySelector('[role="combobox"]'), null);
  } finally {
    await renderer.unmount();
    dom.cleanup();
  }
});

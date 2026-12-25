const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  DEFAULT_DBUS_TIMEOUT_MS,
  configureLinuxPasswordStore,
  hasFreedesktopSecretsOwner,
  isKnownChromiumDesktop,
} = require("./linuxPasswordStore.cjs");

function createFakeApp(switches = new Map()) {
  const appended = [];
  return {
    app: {
      commandLine: {
        hasSwitch(name) {
          return switches.has(name);
        },
        appendSwitch(name, value) {
          appended.push([name, value]);
          switches.set(name, value);
        },
      },
    },
    appended,
  };
}

test("isKnownChromiumDesktop recognizes standard DEs and treats tiling WMs/empty as unknown", () => {
  for (const desktop of [
    "GNOME",
    "ubuntu:GNOME",
    "KDE",
    "XFCE",
    "MATE",
    "X-Cinnamon",
    "Cinnamon",
    "Unity",
    "Pantheon",
    "LXQt",
    "Deepin",
  ]) {
    assert.equal(
      isKnownChromiumDesktop({ XDG_CURRENT_DESKTOP: desktop }),
      true,
      `expected ${desktop} to be known`,
    );
  }
  assert.equal(isKnownChromiumDesktop({ KDE_FULL_SESSION: "true" }), true);
  assert.equal(isKnownChromiumDesktop({ GNOME_DESKTOP_SESSION_ID: "this-is-deprecated" }), true);

  for (const unknown of [
    "Hyprland",
    "sway",
    "i3",
    "niri",
    "river",
    "awesome",
    "bspwm",
    "dwm",
    "",
  ]) {
    assert.equal(
      isKnownChromiumDesktop({ XDG_CURRENT_DESKTOP: unknown }),
      false,
      `expected ${unknown || "<empty>"} to be unknown`,
    );
  }
  assert.equal(isKnownChromiumDesktop({}), false);
});

test("configureLinuxPasswordStore is a no-op outside Linux", () => {
  const { app, appended } = createFakeApp();
  let dbusCalled = false;
  const result = configureLinuxPasswordStore({
    app,
    platform: "darwin",
    env: {},
    argv: ["clowder"],
    execFileSync: () => {
      dbusCalled = true;
      return "(true,)";
    },
  });
  assert.deepEqual(result, { applied: false, reason: "not-linux" });
  assert.equal(dbusCalled, false);
  assert.deepEqual(appended, []);
});

test("configureLinuxPasswordStore respects explicit --password-store in argv or commandLine", () => {
  for (const argv of [
    ["clowder", "--password-store=kwallet6"],
    ["clowder", "--password-store", "basic"],
  ]) {
    const { app, appended } = createFakeApp();
    let dbusCalled = false;
    const result = configureLinuxPasswordStore({
      app,
      platform: "linux",
      env: { XDG_CURRENT_DESKTOP: "Hyprland" },
      argv,
      execFileSync: () => {
        dbusCalled = true;
        return "(true,)";
      },
    });
    assert.deepEqual(result, { applied: false, reason: "explicit-flag" });
    assert.equal(dbusCalled, false);
    assert.deepEqual(appended, []);
  }

  const { app, appended } = createFakeApp(new Map([["password-store", "kwallet6"]]));
  let dbusCalled = false;
  const result = configureLinuxPasswordStore({
    app,
    platform: "linux",
    env: { XDG_CURRENT_DESKTOP: "sway" },
    argv: ["clowder"],
    execFileSync: () => {
      dbusCalled = true;
      return "(true,)";
    },
  });
  assert.deepEqual(result, { applied: false, reason: "explicit-flag" });
  assert.equal(dbusCalled, false);
  assert.deepEqual(appended, []);
});

test("configureLinuxPasswordStore skips D-Bus probe on known Chromium DEs", () => {
  const { app, appended } = createFakeApp();
  let dbusCalled = false;
  const result = configureLinuxPasswordStore({
    app,
    platform: "linux",
    env: { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" },
    argv: ["clowder"],
    execFileSync: () => {
      dbusCalled = true;
      return "(true,)";
    },
  });
  assert.deepEqual(result, { applied: false, reason: "known-desktop" });
  assert.equal(dbusCalled, false);
  assert.deepEqual(appended, []);
});

test("configureLinuxPasswordStore enables gnome-libsecret on unknown DE when org.freedesktop.secrets exists", () => {
  const { app, appended } = createFakeApp();
  const calls = [];
  const result = configureLinuxPasswordStore({
    app,
    platform: "linux",
    env: { XDG_CURRENT_DESKTOP: "Hyprland" },
    argv: ["clowder"],
    execFileSync: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return "(true,)\n";
    },
  });

  assert.deepEqual(result, {
    applied: true,
    reason: "org.freedesktop.secrets",
    store: "gnome-libsecret",
  });
  assert.deepEqual(appended, [["password-store", "gnome-libsecret"]]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "gdbus");
  assert.ok(calls[0].opts.timeout <= 500);
  assert.equal(calls[0].opts.timeout, DEFAULT_DBUS_TIMEOUT_MS);
});

test("configureLinuxPasswordStore does not appendSwitch when org.freedesktop.secrets is absent", () => {
  const { app, appended } = createFakeApp();
  const result = configureLinuxPasswordStore({
    app,
    platform: "linux",
    env: { XDG_CURRENT_DESKTOP: "i3" },
    argv: ["clowder"],
    execFileSync: () => "(false,)\n",
  });

  assert.deepEqual(result, { applied: false, reason: "no-secret-service" });
  assert.deepEqual(appended, []);
});

test("hasFreedesktopSecretsOwner falls back to dbus-send when gdbus is missing and handles timeouts safely", () => {
  const calls = [];
  const foundViaDbusSend = hasFreedesktopSecretsOwner({
    execFileSync: (cmd) => {
      calls.push(cmd);
      if (cmd === "gdbus") {
        const err = new Error("spawn gdbus ENOENT");
        err.code = "ENOENT";
        throw err;
      }
      return "method return time=1.2 sender=:1.0 -> destination=:1.2\n   boolean true\n";
    },
  });
  assert.equal(foundViaDbusSend, true);
  assert.deepEqual(calls, ["gdbus", "dbus-send"]);

  const timedOut = hasFreedesktopSecretsOwner({
    execFileSync: () => {
      const err = new Error("ETIMEDOUT");
      err.code = "ETIMEDOUT";
      throw err;
    },
  });
  assert.equal(timedOut, false);
});

test("main.cjs invokes configureLinuxPasswordStore before app.whenReady()", () => {
  const mainSource = fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8");
  const configureIdx = mainSource.indexOf("configureLinuxPasswordStore(");
  const whenReadyIdx = mainSource.indexOf("app.whenReady()");
  assert.ok(configureIdx !== -1, "configureLinuxPasswordStore call should exist in electron/main.cjs");
  assert.ok(whenReadyIdx !== -1, "app.whenReady() should exist in electron/main.cjs");
  assert.ok(configureIdx < whenReadyIdx, "configureLinuxPasswordStore must run before app.whenReady()");
});

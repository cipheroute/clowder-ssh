const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  DEFAULT_DBUS_TIMEOUT_MS,
  GNOME_LIBSECRET,
  PASSWORD_STORE_SWITCH,
  applyLinuxPasswordStore,
  configureLinuxPasswordStore,
  defaultProbeSecretService,
  hasFreedesktopSecretsOwner,
  isKdePlasmaDesktop,
  isKnownChromiumDesktop,
  parseNameHasOwnerOutput,
} = require("./linuxPasswordStore.cjs");

function createApp({ existingSwitch = false } = {}) {
  const appended = [];
  return {
    appended,
    app: {
      commandLine: {
        hasSwitch(name) {
          return existingSwitch && name === PASSWORD_STORE_SWITCH;
        },
        appendSwitch(name, value) {
          appended.push([name, value]);
        },
      },
    },
  };
}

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

function apply(overrides = {}, appOptions = {}) {
  const { app, appended } = createApp(appOptions);
  const applied = applyLinuxPasswordStore(app, {
    platform: "linux",
    env: { XDG_CURRENT_DESKTOP: "niri" },
    argv: ["clowder"],
    probeSecretService: () => true,
    ...overrides,
  });
  return { applied, appended };
}

test("niri with Secret Service appends gnome-libsecret", () => {
  const { applied, appended } = apply({
    env: { XDG_CURRENT_DESKTOP: "niri" },
  });
  assert.equal(applied, true);
  assert.deepEqual(appended, [[PASSWORD_STORE_SWITCH, GNOME_LIBSECRET]]);
});

test("sway, Hyprland, and LXQt with Secret Service append gnome-libsecret", () => {
  for (const desktop of ["sway", "Hyprland", "LXQt"]) {
    const { applied, appended } = apply({
      env: { XDG_CURRENT_DESKTOP: desktop },
    });
    assert.equal(applied, true, desktop);
    assert.deepEqual(appended, [[PASSWORD_STORE_SWITCH, GNOME_LIBSECRET]], desktop);
  }
});

test("KDE and Plasma desktops do not append even when Secret Service is present", () => {
  for (const env of [
    { XDG_CURRENT_DESKTOP: "KDE" },
    { XDG_CURRENT_DESKTOP: "plasma" },
    { XDG_CURRENT_DESKTOP: "ubuntu:KDE" },
    { XDG_SESSION_DESKTOP: "plasma" },
  ]) {
    const { applied, appended } = apply({ env });
    assert.equal(applied, false, JSON.stringify(env));
    assert.deepEqual(appended, [], JSON.stringify(env));
  }
});

test("existing --password-store switch is left alone", () => {
  const { applied, appended } = apply({}, { existingSwitch: true });
  assert.equal(applied, false);
  assert.deepEqual(appended, []);
});

test("absent, throwing, or empty Secret Service probe does not append", () => {
  for (const probeSecretService of [
    () => false,
    () => {
      throw new Error("probe failed");
    },
  ]) {
    const { applied, appended } = apply({ probeSecretService });
    assert.equal(applied, false);
    assert.deepEqual(appended, []);
  }
});

test("non-Linux platforms do not append", () => {
  for (const platform of ["darwin", "win32"]) {
    const { applied, appended } = apply({ platform });
    assert.equal(applied, false, platform);
    assert.deepEqual(appended, [], platform);
  }
});

test("isKdePlasmaDesktop splits colon-separated desktop names", () => {
  assert.equal(isKdePlasmaDesktop({ XDG_CURRENT_DESKTOP: "niri" }), false);
  assert.equal(isKdePlasmaDesktop({ XDG_CURRENT_DESKTOP: "ubuntu:GNOME" }), false);
  assert.equal(isKdePlasmaDesktop({ XDG_CURRENT_DESKTOP: "ubuntu:KDE" }), true);
  assert.equal(isKdePlasmaDesktop({ XDG_SESSION_DESKTOP: "Plasma" }), true);
});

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
    "LXQt",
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

test("parseNameHasOwnerOutput understands busctl, gdbus, and dbus-send", () => {
  assert.equal(parseNameHasOwnerOutput("b true\n"), true);
  assert.equal(parseNameHasOwnerOutput("b false\n"), false);
  assert.equal(parseNameHasOwnerOutput("(true,)"), true);
  assert.equal(parseNameHasOwnerOutput("(false,)"), false);
  assert.equal(parseNameHasOwnerOutput("boolean true"), true);
  assert.equal(parseNameHasOwnerOutput("   boolean false"), false);
  assert.equal(parseNameHasOwnerOutput(""), false);
});

test("defaultProbeSecretService falls through missing binaries and reads the first reply", () => {
  const calls = [];
  const execFileSync = (file) => {
    calls.push(file);
    if (file === "busctl") {
      const err = new Error("not found");
      err.code = "ENOENT";
      throw err;
    }
    if (file === "gdbus") return "(true,)\n";
    throw new Error(`unexpected ${file}`);
  };
  assert.equal(defaultProbeSecretService({ execFileSync }), true);
  assert.deepEqual(calls, ["busctl", "gdbus"]);
});

test("defaultProbeSecretService is false when every helper fails", () => {
  assert.equal(defaultProbeSecretService({
    execFileSync() {
      throw new Error("missing");
    },
  }), false);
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

test("main.cjs applies the helper before app.whenReady()", () => {
  const source = fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8");
  const helperIdx = source.indexOf('require("./linuxPasswordStore.cjs")');
  const callIdx = source.indexOf("applyLinuxPasswordStore(app)");
  const readyIdx = source.indexOf("app.whenReady()");
  assert.ok(helperIdx >= 0, "requires linuxPasswordStore.cjs");
  assert.ok(callIdx >= 0, "calls applyLinuxPasswordStore(app)");
  assert.ok(readyIdx >= 0, "has app.whenReady()");
  assert.ok(helperIdx < readyIdx, "require is before whenReady");
  assert.ok(callIdx < readyIdx, "call is before whenReady");
});

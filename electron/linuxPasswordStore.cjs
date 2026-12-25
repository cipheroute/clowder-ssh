const childProcess = require("node:child_process");

const DEFAULT_DBUS_TIMEOUT_MS = 400;

const KNOWN_CHROMIUM_DESKTOPS = new Set([
  "GNOME",
  "UBUNTU",
  "KDE",
  "PLASMA",
  "XFCE",
  "MATE",
  "CINNAMON",
  "X-CINNAMON",
  "UNITY",
  "PANTHEON",
  "LXQT",
  "DEEPIN",
  "DDE",
]);

function hasExplicitPasswordStoreFlag(argv, commandLine) {
  if (commandLine?.hasSwitch?.("password-store")) {
    return true;
  }
  if (!Array.isArray(argv)) {
    return false;
  }
  return argv.some(
    (arg) =>
      typeof arg === "string" &&
      (arg === "--password-store" || arg.startsWith("--password-store=")),
  );
}

function isKnownChromiumDesktop(env = process.env) {
  if (!env || typeof env !== "object") {
    return false;
  }
  if (typeof env.GNOME_DESKTOP_SESSION_ID === "string" && env.GNOME_DESKTOP_SESSION_ID.trim() !== "") {
    return true;
  }
  if (typeof env.KDE_FULL_SESSION === "string" && env.KDE_FULL_SESSION.trim().toLowerCase() === "true") {
    return true;
  }

  const candidates = [
    env.XDG_CURRENT_DESKTOP,
    env.XDG_SESSION_DESKTOP,
    env.DESKTOP_SESSION,
  ];
  for (const raw of candidates) {
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const tokens = raw.split(":");
    for (const token of tokens) {
      const normalized = token.trim().toUpperCase();
      if (normalized && KNOWN_CHROMIUM_DESKTOPS.has(normalized)) {
        return true;
      }
    }
  }
  return false;
}

function hasFreedesktopSecretsOwner({
  execFileSync = childProcess.execFileSync,
  timeoutMs = DEFAULT_DBUS_TIMEOUT_MS,
} = {}) {
  const effectiveTimeout = Math.min(Math.max(1, Number(timeoutMs) || DEFAULT_DBUS_TIMEOUT_MS), 500);
  const execOpts = {
    timeout: effectiveTimeout,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  };

  try {
    const out = execFileSync(
      "gdbus",
      [
        "call",
        "--session",
        "--dest",
        "org.freedesktop.DBus",
        "--object-path",
        "/org/freedesktop/DBus",
        "--method",
        "org.freedesktop.DBus.NameHasOwner",
        "org.freedesktop.secrets",
      ],
      execOpts,
    );
    return /\(\s*true\s*,?\s*\)/i.test(String(out || ""));
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return false;
    }
  }

  try {
    const out = execFileSync(
      "dbus-send",
      [
        "--session",
        "--dest=org.freedesktop.DBus",
        "--type=method_call",
        "--print-reply",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus.NameHasOwner",
        "string:org.freedesktop.secrets",
      ],
      execOpts,
    );
    return /\bboolean\s+true\b/i.test(String(out || ""));
  } catch {
    return false;
  }
}

function configureLinuxPasswordStore({
  app,
  platform = process.platform,
  env = process.env,
  argv = process.argv,
  execFileSync,
  timeoutMs = DEFAULT_DBUS_TIMEOUT_MS,
} = {}) {
  if (platform !== "linux") {
    return { applied: false, reason: "not-linux" };
  }
  if (!app?.commandLine || typeof app.commandLine.appendSwitch !== "function") {
    return { applied: false, reason: "missing-app-commandline" };
  }
  if (hasExplicitPasswordStoreFlag(argv, app.commandLine)) {
    return { applied: false, reason: "explicit-flag" };
  }
  if (isKnownChromiumDesktop(env)) {
    return { applied: false, reason: "known-desktop" };
  }
  if (!hasFreedesktopSecretsOwner({ execFileSync, timeoutMs })) {
    return { applied: false, reason: "no-secret-service" };
  }

  app.commandLine.appendSwitch("password-store", "gnome-libsecret");
  return {
    applied: true,
    reason: "org.freedesktop.secrets",
    store: "gnome-libsecret",
  };
}

module.exports = {
  DEFAULT_DBUS_TIMEOUT_MS,
  KNOWN_CHROMIUM_DESKTOPS,
  configureLinuxPasswordStore,
  hasExplicitPasswordStoreFlag,
  hasFreedesktopSecretsOwner,
  isKnownChromiumDesktop,
};

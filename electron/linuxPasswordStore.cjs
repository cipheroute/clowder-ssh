/**
 * Pick Chromium's Linux password store before app.whenReady().
 *
 * Chromium sniffs XDG_CURRENT_DESKTOP and only enables gnome-libsecret /
 * kwallet for GNOME-family and KDE/Plasma names. Other compositors
 * (niri, sway, Hyprland, …) fall through to BASIC_TEXT even when
 * Secret Service is running, so safeStorage.isEncryptionAvailable()
 * is false (#4189).
 *
 * Must run before app.whenReady(); Electron ignores --password-store
 * afterwards.
 */

const childProcess = require("node:child_process");

const SECRET_SERVICE_NAME = "org.freedesktop.secrets";
const PASSWORD_STORE_SWITCH = "password-store";
const GNOME_LIBSECRET = "gnome-libsecret";
const DEFAULT_PROBE_TIMEOUT_MS = 1000;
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
  "DEEPIN",
  "DDE",
]);

const SECRET_SERVICE_PROBE_COMMANDS = [
  {
    file: "busctl",
    args: [
      "--user",
      "call",
      "org.freedesktop.DBus",
      "/org/freedesktop/DBus",
      "org.freedesktop.DBus",
      "NameHasOwner",
      "s",
      SECRET_SERVICE_NAME,
    ],
  },
  {
    file: "gdbus",
    args: [
      "call",
      "--session",
      "--dest",
      "org.freedesktop.DBus",
      "--object-path",
      "/org/freedesktop/DBus",
      "--method",
      "org.freedesktop.DBus.NameHasOwner",
      SECRET_SERVICE_NAME,
    ],
  },
  {
    file: "dbus-send",
    args: [
      "--session",
      "--print-reply=literal",
      "--dest=org.freedesktop.DBus",
      "/org/freedesktop/DBus",
      "org.freedesktop.DBus.NameHasOwner",
      `string:${SECRET_SERVICE_NAME}`,
    ],
  },
];

function desktopTokens(env = process.env) {
  const raw = [env?.XDG_CURRENT_DESKTOP, env?.XDG_SESSION_DESKTOP]
    .filter((value) => typeof value === "string" && value.length > 0)
    .join(":");
  return raw
    .split(":")
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

function isKdePlasmaDesktop(env = process.env) {
  return desktopTokens(env).some((token) => token === "kde" || token === "plasma");
}

function hasExplicitPasswordStoreFlag(argv, commandLine) {
  if (commandLine?.hasSwitch?.(PASSWORD_STORE_SWITCH)) {
    return true;
  }
  if (!Array.isArray(argv)) {
    return false;
  }
  return argv.some(
    (arg) =>
      typeof arg === "string" &&
      (arg === `--${PASSWORD_STORE_SWITCH}` || arg.startsWith(`--${PASSWORD_STORE_SWITCH}=`)),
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

function parseNameHasOwnerOutput(stdout) {
  const text = String(stdout ?? "");
  if (/\bfalse\b/i.test(text)) return false;
  if (/\btrue\b/i.test(text)) return true;
  return false;
}

function defaultProbeSecretService(options = {}) {
  const run = options.execFileSync ?? childProcess.execFileSync;
  const timeout = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  for (const command of SECRET_SERVICE_PROBE_COMMANDS) {
    try {
      const stdout = run(command.file, command.args, {
        encoding: "utf8",
        timeout,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return parseNameHasOwnerOutput(stdout);
    } catch {
      // Missing binary, timeout, or D-Bus error: try the next helper.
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
        SECRET_SERVICE_NAME,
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
        `string:${SECRET_SERVICE_NAME}`,
      ],
      execOpts,
    );
    return /\bboolean\s+true\b/i.test(String(out || ""));
  } catch {
    return false;
  }
}

function applyLinuxPasswordStore(app, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") return false;
  if (!app?.commandLine || typeof app.commandLine.appendSwitch !== "function") return false;

  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  const hasSwitch = options.hasSwitch
    ?? ((name) => Boolean(app.commandLine.hasSwitch?.(name)));
  const appendSwitch = options.appendSwitch
    ?? ((name, value) => app.commandLine.appendSwitch(name, value));

  if (hasSwitch(PASSWORD_STORE_SWITCH) || hasExplicitPasswordStoreFlag(argv)) return false;
  if (isKdePlasmaDesktop(env) || isKnownChromiumDesktop(env)) return false;

  let available = false;
  try {
    const probe = options.probeSecretService ?? defaultProbeSecretService;
    available = Boolean(probe({
      execFileSync: options.execFileSync,
      timeoutMs: options.timeoutMs,
    }));
  } catch {
    return false;
  }
  if (!available) return false;

  appendSwitch(PASSWORD_STORE_SWITCH, GNOME_LIBSECRET);
  return true;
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

  app.commandLine.appendSwitch(PASSWORD_STORE_SWITCH, GNOME_LIBSECRET);
  return {
    applied: true,
    reason: SECRET_SERVICE_NAME,
    store: GNOME_LIBSECRET,
  };
}

module.exports = {
  SECRET_SERVICE_NAME,
  PASSWORD_STORE_SWITCH,
  GNOME_LIBSECRET,
  DEFAULT_DBUS_TIMEOUT_MS,
  KNOWN_CHROMIUM_DESKTOPS,
  applyLinuxPasswordStore,
  configureLinuxPasswordStore,
  isKdePlasmaDesktop,
  isKnownChromiumDesktop,
  hasExplicitPasswordStoreFlag,
  hasFreedesktopSecretsOwner,
  parseNameHasOwnerOutput,
  defaultProbeSecretService,
};

"use strict";

// Fork (clowder projects): sub-stage A1b of docs/clowder/projects-design.md
// (5.1): the master password file by vault id in main, the
// passwordAvailable:project event, one vault id pattern for preload and main,
// the remote file whitelist of cloudSyncBridge. The personal vault and
// Freedom ("team") keep every upstream / Clowder 1.0.0 string.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const vaults = require("./clowderProjectVaults.cjs");
const { resolveSyncFileName, getS3ObjectKey } = require("./cloudSyncBridge.cjs");
const { createBridgeRegistrar } = require("../main/registerBridges.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const P_A = "paaaaaaaaaaaaaaa";
const P_B = "pbbbbbbbbbbbbbbb";
const PERSONAL_FILE = "netcatty_cloud_sync_master_password_v1";
const TEAM_FILE = "netcatty_team_cloud_sync_master_password_v1";

/** Ids that must never reach a password file or be treated as personal. */
const BAD_VAULT_IDS = [
  "../x",
  "team/../a",
  "personal/../team",
  "..",
  "",
  "Team",
  "TEAM",
  "team ",
  " team",
  "personal ",
  "Personal",
  "p123",
  "P" + "a".repeat(15),
  "p" + "a".repeat(14),
  "p" + "a".repeat(16),
  "p" + "a".repeat(14) + "1",
  "p" + "a".repeat(14) + "A",
  "pabc:defghijklmn",
  "paaaaaaaaaaaaaaa\n",
  "paaaaaaaaaaaaaaa/../x",
  "clowder_project_paaaaaaaaaaaaaaa",
  "unknown",
  null,
  0,
  1,
  true,
  {},
  [],
  ["team"],
];

// ---------------------------------------------------------------------------
// main: a registrar with a reversible fake safeStorage and one window
// ---------------------------------------------------------------------------

function createNoopBridge() {
  return { init() {}, registerHandlers() {} };
}

function createIpcMainStub() {
  return {
    handlers: new Map(),
    handle(channel, handler) {
      this.handlers.set(channel, handler);
    },
    on() {},
  };
}

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (buf) => {
      const text = Buffer.from(buf).toString("utf8");
      if (!text.startsWith("enc:")) throw new Error("not encrypted by the fake");
      return text.slice(4);
    },
  };
}

async function setupMain(t, { teamFileFromContext = true } = {}) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "clowder-project-vaults-"));
  const userData = path.join(root, "userData");
  await fs.promises.mkdir(userData);
  const ipcMain = createIpcMainStub();
  const windows = [];
  const sent = [];
  const lock = { locked: false };
  const noopBridge = createNoopBridge();
  const tempDirBridge = {
    ensureTempDir() {},
    registerHandlers() {},
    getTempDir: () => root,
    getTempFilePath: (fileName) => Promise.resolve(path.join(root, fileName)),
  };
  const context = {
    electronModule: { ipcMain, safeStorage: createFakeSafeStorage(), dialog: {} },
    app: {
      getPath: () => userData,
      getVersion: () => "0.0.0",
      getName: () => "Clowder",
    },
    BrowserWindow: { getAllWindows: () => windows },
    shell: { openExternal() {}, openPath() {} },
    clipboard: { readText: () => "", writeText() {} },
    path,
    fs,
    os,
    preload: "",
    effectiveDevServerUrl: null,
    isDev: false,
    appIcon: null,
    isMac: false,
    electronDir: path.join(REPO_ROOT, "electron"),
    sessions: new Map(),
    sftpClients: new Map(),
    // As electron/main.cjs passes it.
    CLOUD_SYNC_PASSWORD_FILE: PERSONAL_FILE,
    getCliDiscoveryFilePath: () => path.join(root, "cli-discovery.json"),
    sshBridge: { ...noopBridge, ensureMoshStatsConnection() {} },
    sftpBridge: noopBridge,
    localFsBridge: noopBridge,
    transferBridge: noopBridge,
    portForwardingBridge: noopBridge,
    terminalBridge: { ...noopBridge, execOnEtSession() {} },
    crashLogBridge: noopBridge,
    ptyProcessTree: { getChildProcesses: () => [] },
    getOauthBridge: () => ({ setupOAuthBridge() {} }),
    getGithubAuthBridge: () => noopBridge,
    getGoogleAuthBridge: () => noopBridge,
    getOnedriveAuthBridge: () => noopBridge,
    getCloudSyncBridge: () => noopBridge,
    getFileWatcherBridge: () => noopBridge,
    getTempDirBridge: () => tempDirBridge,
    getSessionLogsBridge: () => noopBridge,
    getCompressUploadBridge: () => noopBridge,
    getGlobalShortcutBridge: () => noopBridge,
    getCredentialBridge: () => noopBridge,
    getAutoUpdateBridge: () => noopBridge,
    getAiBridge: () => noopBridge,
    getHttpNetworkProxyBridge: () => noopBridge,
    getWindowManager: () => ({}),
    getVaultBackupBridge: () => noopBridge,
    getAppLockController: () => ({ getRuntimeState: () => ({ locked: lock.locked }) }),
    isPathInside: () => true,
  };
  if (teamFileFromContext) context.CLOUD_SYNC_TEAM_PASSWORD_FILE = TEAM_FILE;
  createBridgeRegistrar(context)({});
  windows.push({
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (...args) => sent.push(args) },
  });

  const handler = (name) => {
    const fn = ipcMain.handlers.get(`netcatty:cloudSync:session:${name}`);
    assert.equal(typeof fn, "function", `handler ${name} is registered`);
    return (...args) => fn({ sender: { id: 1 } }, ...args);
  };
  const main = {
    root,
    userData,
    sent,
    lock,
    setPassword: handler("setPassword"),
    getPassword: handler("getPassword"),
    clearPassword: handler("clearPassword"),
    /** Every file under the temp root, relative to it. */
    listFiles: () => listFilesRecursive(root, root),
    readSecret: (fileName) => {
      const raw = fs.readFileSync(path.join(userData, fileName), "utf8");
      return createFakeSafeStorage().decryptString(Buffer.from(raw, "base64"));
    },
  };
  t.after(async () => {
    // The personal and team session passwords live at module level in
    // registerBridges.cjs; leave them empty for the next test.
    lock.locked = false;
    await main.clearPassword();
    await main.clearPassword("team");
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  return main;
}

function listFilesRecursive(dir, root) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, root));
    else out.push(path.relative(root, full).split(path.sep).join("/"));
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// Password file by vault id (main)
// ---------------------------------------------------------------------------

test("team password path unchanged", async (t) => {
  // electron/main.cjs keeps the 1.0.0 constants and hands them to the registrar.
  const mainSource = fs.readFileSync(path.join(REPO_ROOT, "electron", "main.cjs"), "utf8");
  assert.match(mainSource, /const CLOUD_SYNC_PASSWORD_FILE = "netcatty_cloud_sync_master_password_v1";/);
  assert.match(mainSource, /const CLOUD_SYNC_TEAM_PASSWORD_FILE = "netcatty_team_cloud_sync_master_password_v1";/);
  assert.equal(vaults.cloudSyncPasswordFileName("team"), TEAM_FILE);
  assert.equal(vaults.cloudSyncPasswordFileName(undefined), PERSONAL_FILE);
  assert.equal(vaults.cloudSyncPasswordFileName("personal"), PERSONAL_FILE);

  for (const teamFileFromContext of [true, false]) {
    const main = await setupMain(t, { teamFileFromContext });
    assert.equal(await main.setPassword("team-secret", "team"), true);
    assert.deepEqual(main.listFiles(), [`userData/${TEAM_FILE}`]);
    assert.equal(main.readSecret(TEAM_FILE), "team-secret");
    // 1.0.0 event: the team channel, no payload.
    assert.deepEqual(main.sent, [["netcatty:cloudSync:session:passwordAvailable:team"]]);
    assert.equal(await main.getPassword("team"), "team-secret");
    // The personal pipeline is untouched.
    assert.equal(await main.getPassword(), null);
    assert.equal(await main.clearPassword("team"), true);
    assert.deepEqual(main.listFiles(), []);
    assert.equal(await main.getPassword("team"), null);
  }
});

test("personal password path, IPC arguments and event unchanged", async (t) => {
  const main = await setupMain(t);
  // The upstream call: no vaultId argument at all.
  assert.equal(await main.setPassword("personal-secret"), true);
  assert.deepEqual(main.listFiles(), [`userData/${PERSONAL_FILE}`]);
  assert.equal(main.readSecret(PERSONAL_FILE), "personal-secret");
  assert.deepEqual(main.sent, [["netcatty:cloudSync:session:passwordAvailable"]]);
  assert.equal(await main.getPassword(), "personal-secret");
  // `personal` names the same vault.
  assert.equal(await main.getPassword("personal"), "personal-secret");
  assert.equal(await main.getPassword("team"), null);
  assert.equal(await main.getPassword(P_A), null);
  // An empty password clears, as upstream.
  assert.equal(await main.setPassword(""), true);
  assert.deepEqual(main.listFiles(), []);
  assert.equal(await main.getPassword(), null);
});

test("p… password path", async (t) => {
  const main = await setupMain(t);
  assert.equal(vaults.cloudSyncPasswordFileName(P_A), `clowder_project_${P_A}_master_password_v1`);

  await main.setPassword("personal-secret");
  await main.setPassword("team-secret", "team");
  main.sent.length = 0;
  assert.equal(await main.setPassword("secret-a", P_A), true);
  assert.equal(await main.setPassword("secret-b", P_B), true);
  assert.deepEqual(main.listFiles(), [
    `userData/clowder_project_${P_A}_master_password_v1`,
    `userData/clowder_project_${P_B}_master_password_v1`,
    `userData/${PERSONAL_FILE}`,
    `userData/${TEAM_FILE}`,
  ].sort());
  assert.equal(main.readSecret(`clowder_project_${P_A}_master_password_v1`), "secret-a");
  assert.equal(main.readSecret(`clowder_project_${P_B}_master_password_v1`), "secret-b");
  // Personal and Freedom files keep their contents.
  assert.equal(main.readSecret(PERSONAL_FILE), "personal-secret");
  assert.equal(main.readSecret(TEAM_FILE), "team-secret");

  // One shared project event that carries the id.
  assert.deepEqual(main.sent, [
    ["netcatty:cloudSync:session:passwordAvailable:project", P_A],
    ["netcatty:cloudSync:session:passwordAvailable:project", P_B],
  ]);

  assert.equal(await main.getPassword(P_A), "secret-a");
  assert.equal(await main.getPassword(P_B), "secret-b");
  assert.equal(await main.getPassword(), "personal-secret");
  assert.equal(await main.getPassword("team"), "team-secret");

  // Locked app: no project password either (same reader as upstream).
  main.lock.locked = true;
  assert.equal(await main.getPassword(P_A), null);
  main.lock.locked = false;

  // Clearing one project leaves every other vault alone.
  assert.equal(await main.clearPassword(P_A), true);
  assert.equal(await main.getPassword(P_A), null);
  assert.equal(await main.getPassword(P_B), "secret-b");
  assert.equal(await main.getPassword(), "personal-secret");
  assert.equal(await main.getPassword("team"), "team-secret");
  assert.equal(main.listFiles().includes(`userData/clowder_project_${P_A}_master_password_v1`), false);

  await main.clearPassword(P_B);
});

test("p… password survives a restart: read back from its own file", async (t) => {
  const first = await setupMain(t);
  await first.setPassword("secret-a", P_A);
  const fileName = `clowder_project_${P_A}_master_password_v1`;
  const persisted = fs.readFileSync(path.join(first.userData, fileName), "utf8");

  const second = await setupMain(t);
  fs.writeFileSync(path.join(second.userData, fileName), persisted);
  assert.equal(await second.getPassword(P_A), "secret-a");
  assert.equal(await second.getPassword(P_B), null);
  assert.equal(await second.getPassword(), null);
  await first.clearPassword(P_A);
  await second.clearPassword(P_A);
});

test("rejects ../x, team/../a, unknown id", async (t) => {
  for (const bad of BAD_VAULT_IDS) {
    assert.throws(() => vaults.resolveCloudSyncVaultId(bad), vaults.CloudSyncVaultIdError, String(bad));
    assert.throws(() => vaults.cloudSyncPasswordFileName(bad), vaults.CloudSyncVaultIdError, String(bad));
    assert.throws(() => vaults.cloudSyncPasswordAvailableSubscription(bad), vaults.CloudSyncVaultIdError, String(bad));
  }

  const main = await setupMain(t);
  await main.setPassword("personal-secret");
  await main.setPassword("team-secret", "team");
  const filesBefore = main.listFiles();
  main.sent.length = 0;

  for (const bad of BAD_VAULT_IDS) {
    await assert.rejects(main.setPassword("intruder", bad), vaults.CloudSyncVaultIdError, String(bad));
    await assert.rejects(main.getPassword(bad), vaults.CloudSyncVaultIdError, String(bad));
    await assert.rejects(main.clearPassword(bad), vaults.CloudSyncVaultIdError, String(bad));
  }

  // Nothing written, read, moved or cleared anywhere (also not outside userData).
  assert.deepEqual(main.listFiles(), filesBefore);
  assert.equal(main.readSecret(PERSONAL_FILE), "personal-secret");
  assert.equal(main.readSecret(TEAM_FILE), "team-secret");
  assert.equal(await main.getPassword(), "personal-secret");
  assert.equal(await main.getPassword("team"), "team-secret");
  assert.deepEqual(main.sent, []);

  // The error never echoes the value (a swapped argument could be a password).
  await assert.rejects(main.getPassword("hunter2-password"), (error) => {
    assert.equal(error.message.includes("hunter2"), false);
    return true;
  });
});

// ---------------------------------------------------------------------------
// Remote file whitelist (cloudSyncBridge)
// ---------------------------------------------------------------------------

test("whitelist accepts netcatty-vault.json, netcatty-team-vault.json, clowder-project-p….json", () => {
  // Omitted name: the personal file, as upstream.
  assert.equal(resolveSyncFileName(undefined), "netcatty-vault.json");
  assert.equal(resolveSyncFileName(null), "netcatty-vault.json");
  assert.equal(resolveSyncFileName("netcatty-vault.json"), "netcatty-vault.json");
  assert.equal(resolveSyncFileName("netcatty-team-vault.json"), "netcatty-team-vault.json");
  for (const uid of [P_A, P_B, "pz234567abcdefgh"]) {
    const name = `clowder-project-${uid}.json`;
    assert.equal(resolveSyncFileName(name), name);
    assert.equal(vaults.isClowderProjectSyncFileName(name), true);
    // S3 key and WebDAV path use the name as is, under the prefix.
    assert.equal(getS3ObjectKey({ prefix: "/teams/x/" }, name), `teams/x/${name}`);
    assert.equal(getS3ObjectKey({ prefix: "" }, name), name);
  }
  assert.equal(getS3ObjectKey({ prefix: "a" }, "netcatty-team-vault.json"), "a/netcatty-team-vault.json");
  assert.equal(getS3ObjectKey({ prefix: "a" }, undefined), "a/netcatty-vault.json");
});

test("whitelist rejects clowder-project-team.json, path separators, uppercase", () => {
  const rejected = [
    "clowder-project-team.json",
    "clowder-project-personal.json",
    "clowder-project-.json",
    `clowder-project-${P_A}`,
    `clowder-project-${P_A}.json.bak`,
    `clowder-project-${P_A}.JSON`,
    `Clowder-project-${P_A}.json`,
    `clowder-project-${P_A.toUpperCase()}.json`,
    `clowder-project-P${"a".repeat(15)}.json`,
    `clowder-project-p${"a".repeat(14)}.json`,
    `clowder-project-p${"a".repeat(16)}.json`,
    `clowder-project-p${"a".repeat(14)}1.json`,
    `clowder-project-p${"a".repeat(14)}8.json`,
    `../clowder-project-${P_A}.json`,
    `a/clowder-project-${P_A}.json`,
    `a\\clowder-project-${P_A}.json`,
    `/clowder-project-${P_A}.json`,
    `clowder-project-${P_A}.json/x`,
    `clowder-project-${P_A}/.json`,
    `clowder-project-${P_A}.json\n`,
    ` clowder-project-${P_A}.json`,
    "../netcatty-vault.json",
    "x/netcatty-team-vault.json",
    "NETCATTY-VAULT.JSON",
    "Netcatty-team-vault.json",
    "netcatty-vault.json ",
    "",
    "team",
    "personal",
    42,
    {},
    ["netcatty-vault.json"],
  ];
  for (const name of rejected) {
    assert.throws(() => resolveSyncFileName(name), /Unsupported cloud sync file name/, JSON.stringify(name));
    assert.throws(() => getS3ObjectKey({ prefix: "p" }, name), /Unsupported cloud sync file name/, JSON.stringify(name));
    assert.equal(vaults.isClowderProjectSyncFileName(name), false, JSON.stringify(name));
  }
});

// ---------------------------------------------------------------------------
// One pattern: the copies in preload/main and in the renderer domain agree
// ---------------------------------------------------------------------------

test("vault id and project file patterns are the ones of the renderer domain", () => {
  const syncVaultSource = fs.readFileSync(path.join(REPO_ROOT, "domain", "syncVault.ts"), "utf8");
  const projectsSource = fs.readFileSync(path.join(REPO_ROOT, "domain", "clowderProjects.ts"), "utf8");
  assert.ok(
    syncVaultSource.includes(`export const SYNC_VAULT_ID_PATTERN = ${vaults.CLOUD_SYNC_VAULT_ID_PATTERN.toString()};`),
    "SYNC_VAULT_ID_PATTERN in domain/syncVault.ts",
  );
  assert.ok(
    projectsSource.includes(
      `export const CLOWDER_PROJECT_FILE_NAME_PATTERN = ${vaults.CLOWDER_PROJECT_SYNC_FILE_NAME_PATTERN.toString()};`,
    ),
    "CLOWDER_PROJECT_FILE_NAME_PATTERN in domain/clowderProjects.ts",
  );
  // The golden strings of 5.1 (also pinned by G1 in domain/clowderProjects.test.ts).
  assert.equal(vaults.PERSONAL_SYNC_FILE_NAME, "netcatty-vault.json");
  assert.equal(vaults.TEAM_SYNC_FILE_NAME, "netcatty-team-vault.json");
  assert.equal(vaults.PERSONAL_PASSWORD_FILE_NAME, PERSONAL_FILE);
  assert.equal(vaults.TEAM_PASSWORD_FILE_NAME, TEAM_FILE);
  assert.equal(vaults.PASSWORD_AVAILABLE_CHANNEL, "netcatty:cloudSync:session:passwordAvailable");
  assert.equal(vaults.TEAM_PASSWORD_AVAILABLE_CHANNEL, "netcatty:cloudSync:session:passwordAvailable:team");
  assert.equal(vaults.PROJECT_PASSWORD_AVAILABLE_CHANNEL, "netcatty:cloudSync:session:passwordAvailable:project");
  assert.deepEqual([...vaults.resolveCloudSyncVaultId(undefined).ipcArgs], []);
  assert.deepEqual([...vaults.resolveCloudSyncVaultId("personal").ipcArgs], []);
  assert.deepEqual([...vaults.resolveCloudSyncVaultId("team").ipcArgs], ["team"]);
  assert.deepEqual([...vaults.resolveCloudSyncVaultId(P_A).ipcArgs], [P_A]);
});

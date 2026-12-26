"use strict";

// Fork (clowder v2): preload wiring for GitHub Private Repo E2E sync
// (`window.netcatty.githubRepo`, 30 channels) and 1-click VPS SSH auto-deployer
// (`window.netcatty.vpsDeploy`, 5 invoke channels + progress event subscription).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { EventEmitter } = require("node:events");
const { createPreloadApi } = require("./api.cjs");
const githubRepoBridge = require("../bridges/githubRepoBridge.cjs");
const sshDeployBridge = require("../bridges/clowderServer/sshDeployBridge.cjs");

function createMockIpcMain() {
  const channels = new Set();
  return {
    channels,
    handle(channel) {
      channels.add(channel);
    },
  };
}

test("preload: githubRepo methods match all 30 githubRepoBridge IPC channels 1-to-1", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-v2-gh-bridge-"));
  try {
    const mockIpcMain = createMockIpcMain();
    githubRepoBridge.registerHandlers(mockIpcMain, {
      app: { getPath: () => tmpDir },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s, "utf8"),
        decryptString: (b) => b.toString("utf8"),
      },
      getAppLockController: () => ({ getRuntimeState: () => ({ locked: false }) }),
    });

    const ipcRenderer = new EventEmitter();
    const calls = [];
    ipcRenderer.invoke = (...args) => {
      calls.push(args);
      return Promise.resolve({ ok: true });
    };
    const api = createPreloadApi({ ipcRenderer, webUtils: {} });
    assert.equal(typeof api.githubRepo, "object");

    const sampleInputs = {
      startDeviceAuth: [{ scope: "repo" }],
      pollDeviceAuth: [{ deviceCode: "dc-1", pollId: "p-1" }],
      cancelDeviceAuth: [{ pollId: "p-1" }],
      signInWithToken: [{ token: "github_pat_sample_token" }],
      getAuthStatus: [],
      signOut: [],
      createPrivateRepo: [{ name: "team-vault" }],
      ensurePersonalRepo: [{ repoName: "clowder-personal-vault" }],
      listRepos: [{ affiliation: "owner" }],
      getRepoInfo: [{ owner: "alice", repo: "team-vault" }],
      getTree: [{ owner: "alice", repo: "team-vault", branch: "main" }],
      getFile: [{ owner: "alice", repo: "team-vault", path: ".clowder/meta.enc" }],
      putFile: [{ owner: "alice", repo: "team-vault", path: ".clowder/meta.enc", content: "x", message: "sync" }],
      deleteFile: [{ owner: "alice", repo: "team-vault", path: ".clowder/items/1.enc", sha: "abc", message: "rm" }],
      listCommits: [{ owner: "alice", repo: "team-vault", limit: 10 }],
      getCommitSnapshot: [{ owner: "alice", repo: "team-vault", sha: "abc123" }],
      listCollaborators: [{ owner: "alice", repo: "team-vault" }],
      setCollaboratorRole: [{ owner: "alice", repo: "team-vault", username: "bob", role: "write" }],
      removeCollaborator: [{ owner: "alice", repo: "team-vault", username: "bob" }],
      encryptItem: [{ projectId: "p1", itemId: "i1", revision: 1, plaintext: {}, updatedBy: "alice" }],
      decryptItem: [{ projectId: "p1", envelope: {} }],
      createInvite: [{ owner: "alice", repo: "team-vault", projectId: "p1", role: "write" }],
      acceptInvite: [{ inviteCode: "clowder:gh:1:abc" }],
      rotateProjectKey: [{ projectId: "p1", owner: "alice", repo: "team-vault", recipients: [] }],
      getPins: [{ projectId: "p1" }],
      verifyPin: [{ projectId: "p1", keyVersion: 1 }],
      initProjectKey: [{ projectId: "p1", owner: "alice", repo: "team-vault", githubLogin: "alice" }],
      encryptMeta: [{ projectId: "p1", meta: {}, updatedBy: "alice" }],
      decryptMeta: [{ projectId: "p1", envelope: {} }],
      getDevicePublicKeys: [],
    };

    const methodNames = Object.keys(api.githubRepo).sort();
    assert.equal(methodNames.length, 30, "expected all 30 githubRepo methods");
    assert.deepEqual(methodNames, Object.keys(sampleInputs).sort());

    const invokedChannels = new Set();
    for (const [method, args] of Object.entries(sampleInputs)) {
      assert.equal(typeof api.githubRepo[method], "function", method);
      const res = await api.githubRepo[method](...args);
      assert.deepEqual(res, { ok: true });
      const call = calls.pop();
      const expectedChannel = `${githubRepoBridge.CHANNEL}${method}`;
      invokedChannels.add(call[0]);
      assert.deepEqual(call, args.length > 0 ? [expectedChannel, args[0]] : [expectedChannel], method);
    }

    assert.deepEqual([...invokedChannels].sort(), [...mockIpcMain.channels].sort());
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("preload: vpsDeploy methods match all sshDeployBridge IPC channels and onProgress cleans up listeners", async () => {
  const mockIpcMain = createMockIpcMain();
  sshDeployBridge.registerHandlers(mockIpcMain, {
    app: { getVersion: () => "1.2.0" },
    getAppLockController: () => ({ getRuntimeState: () => ({ locked: false }) }),
  });

  const ipcRenderer = new EventEmitter();
  const calls = [];
  ipcRenderer.invoke = (...args) => {
    calls.push(args);
    return Promise.resolve({ ok: true });
  };
  const api = createPreloadApi({ ipcRenderer, webUtils: {} });
  assert.equal(typeof api.vpsDeploy, "object");
  assert.deepEqual(
    Object.keys(api.vpsDeploy).sort(),
    ["cancel", "deploy", "doctor", "onProgress", "preflight", "status"],
  );

  const sampleInputs = {
    preflight: { mode: "direct", host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" },
    deploy: {
      deployId: "dep-1",
      target: { mode: "direct", host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" },
      domainMode: "sslip",
    },
    cancel: "dep-1",
    status: { mode: "direct", host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" },
    doctor: { mode: "direct", host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" },
  };

  const invokedChannels = new Set();
  for (const [method, input] of Object.entries(sampleInputs)) {
    assert.equal(typeof api.vpsDeploy[method], "function", method);
    assert.deepEqual(await api.vpsDeploy[method](input), { ok: true });
    const call = calls.pop();
    const expectedChannel = `${sshDeployBridge.CHANNEL_PREFIX}${method}`;
    invokedChannels.add(call[0]);
    assert.deepEqual(call, [expectedChannel, input], method);
  }
  assert.deepEqual([...invokedChannels].sort(), [...mockIpcMain.channels].sort());

  // onProgress subscribes to PROGRESS_EVENT_CHANNEL and returns a clean unsubscribe function.
  const progressChannel = sshDeployBridge.PROGRESS_EVENT_CHANNEL;
  assert.equal(ipcRenderer.listenerCount(progressChannel), 0);

  const receivedA = [];
  const receivedB = [];
  const unsubA = api.vpsDeploy.onProgress((evt) => receivedA.push(evt));
  const unsubB = api.vpsDeploy.onProgress((evt) => receivedB.push(evt));
  assert.equal(ipcRenderer.listenerCount(progressChannel), 2);

  const event1 = { deployId: "dep-1", step: "preflight", state: "running", progress: 10, timestamp: 1 };
  ipcRenderer.emit(progressChannel, { senderId: 1 }, event1);
  assert.deepEqual(receivedA, [event1]);
  assert.deepEqual(receivedB, [event1]);

  // Unsubscribing A leaves B active; calling unsubA again is a safe no-op.
  unsubA();
  unsubA();
  assert.equal(ipcRenderer.listenerCount(progressChannel), 1);

  const event2 = { deployId: "dep-1", step: "install", state: "running", progress: 40, timestamp: 2 };
  ipcRenderer.emit(progressChannel, { senderId: 1 }, event2);
  assert.deepEqual(receivedA, [event1]);
  assert.deepEqual(receivedB, [event1, event2]);

  unsubB();
  assert.equal(ipcRenderer.listenerCount(progressChannel), 0);

  // Non-function callback returns a safe no-op unsubscribe without registering a listener.
  const noopUnsub = api.vpsDeploy.onProgress(null);
  assert.equal(typeof noopUnsub, "function");
  assert.equal(ipcRenderer.listenerCount(progressChannel), 0);
  noopUnsub();
});

test("registerBridges.cjs registers githubRepoBridge and sshDeployBridge", () => {
  const source = fs.readFileSync(path.join(__dirname, "../main/registerBridges.cjs"), "utf8");
  assert.match(source, /require\(["']\.\.\/bridges\/githubRepoBridge\.cjs["']\)\.registerHandlers\(\s*ipcMain,\s*\{[\s\S]*?app,[\s\S]*?safeStorage,[\s\S]*?electronModule,[\s\S]*?getAppLockController/);
  assert.match(source, /require\(["']\.\.\/bridges\/clowderServer\/sshDeployBridge\.cjs["']\)\.registerHandlers\(\s*ipcMain,\s*\{[\s\S]*?app,[\s\S]*?getAppLockController/);
});

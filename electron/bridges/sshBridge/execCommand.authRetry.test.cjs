"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");

const { createExecCommandApi } = require("./execCommand.cjs");
const { buildAuthHandler } = require("../sshAuthHelper.cjs");

function createMockExecHarness({ onConnect }) {
  const cachedEntries = new Map();
  let connectCount = 0;

  class MockSSHClient extends EventEmitter {
    connect(opts) {
      connectCount += 1;
      const attempt = connectCount;
      queueMicrotask(() => onConnect(this, opts, attempt));
    }
    exec(_cmd, cb) {
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      cb(null, stream);
      queueMicrotask(() => {
        stream.emit("close", 0);
      });
    }
    end() {}
  }

  const { execCommand } = createExecCommandApi({
    SSHClient: MockSSHClient,
    NetcattyAgent: class {},
    randomUUID: () => "test-exec-session",
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout,
    clearTimeout,
    Error,
    findAllDefaultPrivateKeysFromHelper: async () => [
      { keyName: "id_rsa", privateKey: "DEFAULT_KEY_1" },
      { keyName: "id_ed25519", privateKey: "DEFAULT_KEY_2" },
    ],
    preparePrivateKeyForAuth: async () => null,
    loadIdentityFileForAuth: async () => null,
    prepareSystemSshAgentForAuth: async () => null,
    getAvailableAgentSocket: async () => "/tmp/mock-agent.sock",
    isPassphraseCancelledError: () => false,
    buildAlgorithms: () => ({}),
    buildAuthHandler,
    applyAuthToConnOpts: (connOpts, authConfig) => {
      connOpts.authHandler = authConfig.authHandler;
      if (authConfig.privateKey) connOpts.privateKey = authConfig.privateKey;
      if (authConfig.agent) connOpts.agent = authConfig.agent;
    },
    createKeyboardInteractiveHandler: () => () => {},
    shouldSkipKiPasswordAutoFill: () => false,
    resolveSshConnectionTimeouts: () => ({ tcpConnectTimeoutMs: 5000, authReadyTimeoutMs: 5000 }),
    getCachedAuthMethod: (u, h, p) => cachedEntries.get(`${u}@${h}:${p || 22}`) || null,
    setCachedAuthMethod: (u, h, p, v) => cachedEntries.set(`${u}@${h}:${p || 22}`, v),
    clearCachedAuthMethod: (u, h, p) => cachedEntries.delete(`${u}@${h}:${p || 22}`),
  });

  return { execCommand, cachedEntries };
}

test("execCommand retries once with explicit method only on Too many authentication failures", async () => {
  const attempts = [];
  const { execCommand, cachedEntries } = createMockExecHarness({
    onConnect: (client, opts, attempt) => {
      const offered = [];
      opts.authHandler(null, null, (m) => offered.push(m));
      opts.authHandler(["publickey", "password", "keyboard-interactive"], false, (m) => {
        offered.push(typeof m === "string" ? m : m?.type);
      });
      attempts.push({ attempt, offered, hasAgent: !!opts.agent });
      if (attempt === 1) {
        client.emit("error", new Error("Too many authentication failures"));
        return;
      }
      client.emit("ready");
    },
  });

  const result = await execCommand(
    { sender: { isDestroyed: () => false } },
    {
      hostname: "10.0.0.5",
      port: 22,
      username: "root",
      authMethod: "auto",
      password: "secret",
      command: "echo ok",
      enableKeyboardInteractive: true,
    },
  );

  assert.equal(result.code, 0);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].hasAgent, false, "retry must not attach ambient agent");
  assert.deepEqual(attempts[1].offered, ["none", "password"]);
  assert.deepEqual(cachedEntries.get("root@10.0.0.5:22"), { method: "password" });
});

test("execCommand formats ERR_SSH_TOO_MANY_AUTH_FAILURES when retry also fails", async () => {
  const { execCommand } = createMockExecHarness({
    onConnect: (client) => {
      client.emit("error", new Error("Too many authentication failures"));
    },
  });

  await assert.rejects(
    () => execCommand(
      { sender: { isDestroyed: () => false } },
      {
        hostname: "10.0.0.6",
        port: 22,
        username: "root",
        authMethod: "auto",
        password: "secret",
        command: "echo ok",
        enableKeyboardInteractive: true,
      },
    ),
    (err) => err?.code === "ERR_SSH_TOO_MANY_AUTH_FAILURES" && /Too many authentication failures/.test(err.message),
  );
});

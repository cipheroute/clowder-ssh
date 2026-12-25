"use strict";

/**
 * Password-only auth must not probe default ~/.ssh keys (issues #266 / #2079).
 * Jump hosts and SFTP share buildAuthHandler; a wrong host password used to
 * look fine on direct terminal (startSession still fell back to id_rsa) while
 * ProxyJump / SFTP failed after password rejection alone.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildAuthHandler,
  MAX_DEFAULT_FALLBACK_KEYS,
  isTooManyAuthFailuresError,
  formatTooManyAuthFailuresError,
} = require("./sshAuthHelper.cjs");

const DEFAULT_KEYS = [
  {
    keyName: "id_ed25519",
    keyPath: "/tmp/id_ed25519",
    privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\ned\n-----END OPENSSH PRIVATE KEY-----\n",
  },
  {
    keyName: "id_rsa",
    keyPath: "/tmp/id_rsa",
    privateKey: "-----BEGIN RSA PRIVATE KEY-----\nrsa\n-----END RSA PRIVATE KEY-----\n",
  },
];

/**
 * Walk the ssh2-style authHandler and collect method labels.
 * Object methods expose type (and sometimes username/key); string methods
 * come from the simple ordered-list path (e.g. password-only).
 */
function collectAuthMethods(authHandler, maxSteps = 16) {
  const labels = [];
  let methodsLeft = null;
  for (let i = 0; i < maxSteps; i += 1) {
    let offered = null;
    authHandler(methodsLeft, false, (method) => {
      offered = method;
    });
    if (offered == null || offered === false) break;
    if (typeof offered === "string") {
      labels.push(offered);
    } else if (offered && typeof offered === "object") {
      labels.push(offered.type || "unknown");
    } else {
      break;
    }
    // Keep all common methods available so the handler can walk its full list.
    methodsLeft = ["publickey", "password", "keyboard-interactive", "agent"];
  }
  return labels;
}

test("buildAuthHandler password-only does not offer default SSH keys (#2079)", () => {
  const auth = buildAuthHandler({
    password: "wrong-or-stale-secret",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    allowAgentFallback: false,
  });

  const labels = collectAuthMethods(auth.authHandler);
  assert.ok(labels.includes("password"), `expected password; got ${labels.join(",")}`);
  assert.ok(labels.includes("keyboard-interactive"), `expected KI; got ${labels.join(",")}`);
  assert.equal(
    labels.includes("publickey"),
    false,
    `password-only must not probe default keys; offered=${labels.join(",")}`,
  );
  assert.equal(labels.includes("agent"), false);
});

test("buildAuthHandler password-only still fires onAuthAttempt for jump/SFTP progress", () => {
  const attempts = [];
  const auth = buildAuthHandler({
    password: "secret",
    username: "root",
    // Default keys on disk used to force the dynamic path for progress only;
    // after #2079 the simple ordered path must still report attempts.
    defaultKeys: DEFAULT_KEYS,
    allowAgentFallback: false,
    onAuthAttempt: (label) => attempts.push(label),
  });

  collectAuthMethods(auth.authHandler);
  assert.ok(
    attempts.some((label) => label === "password" || label.includes("password")),
    `expected password attempt callback; got ${attempts.join(" | ")}`,
  );
  assert.ok(
    attempts.some((label) => label.includes("keyboard-interactive") || label.includes("exhausted")),
    `expected KI or exhaustion callback; got ${attempts.join(" | ")}`,
  );
  assert.equal(
    attempts.some((label) => /id_rsa|id_ed25519|default/.test(label)),
    false,
    `must not report default-key probes; got ${attempts.join(" | ")}`,
  );
});

test("buildAuthHandler automatic mode with saved password and no key tries password before agent and default keys", () => {
  const auth = buildAuthHandler({
    authMethod: "auto",
    password: "saved-secret",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    sshAgentSocketOverride: "/tmp/ssh-agent.sock",
  });

  const labels = collectAuthMethods(auth.authHandler);
  const agentIndex = labels.indexOf("agent");
  const keyIndex = labels.indexOf("publickey");
  const passwordIndex = labels.indexOf("password");
  assert.ok(passwordIndex >= 0, `expected password; got ${labels.join(",")}`);
  assert.ok(agentIndex >= 0, `expected agent; got ${labels.join(",")}`);
  assert.ok(keyIndex >= 0, `expected publickey; got ${labels.join(",")}`);
  assert.ok(passwordIndex < agentIndex, `password should precede agent; got ${labels.join(",")}`);
  assert.ok(passwordIndex < keyIndex, `password should precede default keys; got ${labels.join(",")}`);
});

test("buildAuthHandler automatic mode with saved password and requiresMfa tries keyboard-interactive then password before keys", () => {
  const auth = buildAuthHandler({
    authMethod: "auto",
    password: "saved-secret",
    requiresMfa: true,
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    sshAgentSocketOverride: "/tmp/ssh-agent.sock",
  });

  const labels = collectAuthMethods(auth.authHandler);
  const kiIndex = labels.indexOf("keyboard-interactive");
  const passwordIndex = labels.indexOf("password");
  const agentIndex = labels.indexOf("agent");
  assert.ok(kiIndex >= 0 && passwordIndex > kiIndex && agentIndex > passwordIndex, labels.join(","));
});

test("buildAuthHandler automatic mode with selected key tries selected key before agent", () => {
  const auth = buildAuthHandler({
    authMethod: "auto",
    privateKey: "USER_KEY",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    sshAgentSocketOverride: "/tmp/ssh-agent.sock",
  });

  const labels = collectAuthMethods(auth.authHandler);
  assert.equal(labels[1], "publickey", `selected key should precede agent; got ${labels.join(",")}`);
});

test("buildAuthHandler caps default fallback keys so password and keyboard-interactive fit within MaxAuthTries=6", () => {
  const manyDefaultKeys = Array.from({ length: 10 }, (_, idx) => ({
    keyName: `id_key_${idx}`,
    privateKey: `DEFAULT_KEY_${idx}`,
  }));
  const auth = buildAuthHandler({
    authMethod: "auto",
    username: "root",
    defaultKeys: manyDefaultKeys,
    sshAgentSocketOverride: "/tmp/ssh-agent.sock",
  });

  const labels = collectAuthMethods(auth.authHandler);
  const publickeyCount = labels.filter((label) => label === "publickey").length;
  assert.equal(publickeyCount, MAX_DEFAULT_FALLBACK_KEYS);
  const kiIndex = labels.indexOf("keyboard-interactive");
  assert.ok(kiIndex >= 0 && kiIndex <= 6, `expected KI within 6 tries; got ${labels.join(",")}`);
});

test("buildAuthHandler promotes cached auth method in auto mode and explicitOnly disables fallbacks", () => {
  const promoted = buildAuthHandler({
    authMethod: "auto",
    password: "saved-secret",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    sshAgentSocketOverride: "/tmp/ssh-agent.sock",
    cachedAuthMethod: { method: "agent" },
  });
  const promotedLabels = collectAuthMethods(promoted.authHandler);
  assert.equal(promotedLabels[1], "agent", `cached agent should be promoted; got ${promotedLabels.join(",")}`);

  const explicit = buildAuthHandler({
    authMethod: "auto",
    password: "saved-secret",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    sshAgentSocketOverride: "/tmp/ssh-agent.sock",
    explicitOnly: true,
  });
  const explicitLabels = collectAuthMethods(explicit.authHandler);
  assert.equal(explicitLabels.includes("agent"), false, explicitLabels.join(","));
  assert.equal(explicitLabels.includes("publickey"), false, explicitLabels.join(","));
  assert.equal(explicitLabels.includes("password"), true, explicitLabels.join(","));
});

test("isTooManyAuthFailuresError and formatTooManyAuthFailuresError classify and format raw ssh2 errors", () => {
  const raw = new Error("Too many authentication failures");
  assert.equal(isTooManyAuthFailuresError(raw), true);
  assert.equal(isTooManyAuthFailuresError(new Error("All configured authentication methods failed")), false);
  const formatted = formatTooManyAuthFailuresError(raw);
  assert.equal(formatted.code, "ERR_SSH_TOO_MANY_AUTH_FAILURES");
  assert.ok(formatted.message.includes("Too many authentication failures"));
});

test("buildAuthHandler automatic mode skips an unavailable validated agent", () => {
  const auth = buildAuthHandler({
    authMethod: "auto",
    password: "saved-secret",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    sshAgentSocketOverride: null,
  });

  const labels = collectAuthMethods(auth.authHandler);
  assert.equal(labels.includes("agent"), false, labels.join(","));
  assert.equal(labels.includes("publickey"), true, labels.join(","));
  assert.equal(labels.includes("password"), true, labels.join(","));
});

test("buildAuthHandler with no credentials still offers default keys", () => {
  const auth = buildAuthHandler({
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    allowAgentFallback: false,
  });

  const labels = collectAuthMethods(auth.authHandler);
  assert.ok(
    labels.includes("publickey"),
    `expected default-key fallback when no explicit auth; offered=${labels.join(",")}`,
  );
});

test("buildAuthHandler key+password still allows default key fallback after user key", () => {
  const auth = buildAuthHandler({
    privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nuser\n-----END OPENSSH PRIVATE KEY-----\n",
    password: "also-have-password",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    allowAgentFallback: false,
  });

  const labels = collectAuthMethods(auth.authHandler);
  assert.ok(labels.includes("publickey"), `expected publickey; offered=${labels.join(",")}`);
  assert.ok(labels.includes("password"), `expected password; offered=${labels.join(",")}`);
  // user key + at least one default key => multiple publickey offers
  const publickeyCount = labels.filter((l) => l === "publickey").length;
  assert.ok(
    publickeyCount >= 2,
    `key auth may still fall back to default keys; offered=${labels.join(",")}`,
  );
});

test("buildAuthHandler explicit key mode uses only the selected key and stated password fallback", () => {
  const auth = buildAuthHandler({
    authMethod: "key",
    privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nuser\n-----END OPENSSH PRIVATE KEY-----\n",
    password: "fallback-password",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    allowAgentFallback: true,
  });

  const labels = collectAuthMethods(auth.authHandler);
  assert.equal(labels.filter((label) => label === "publickey").length, 1, labels.join(","));
  assert.equal(labels.includes("agent"), false, labels.join(","));
  assert.equal(labels.includes("password"), true, labels.join(","));
});

test("buildAuthHandler explicit key mode never substitutes an unrelated default key", () => {
  const auth = buildAuthHandler({
    authMethod: "key",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    allowAgentFallback: true,
  });

  const labels = collectAuthMethods(auth.authHandler);
  assert.equal(labels.includes("publickey"), false, labels.join(","));
  assert.equal(labels.includes("agent"), false, labels.join(","));
  assert.equal(auth.privateKey, null);
});

test("buildAuthHandler explicit password mode ignores an agent and default keys", () => {
  const auth = buildAuthHandler({
    authMethod: "password",
    password: "host-password",
    agent: "/tmp/agent.sock",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    allowAgentFallback: true,
  });

  const labels = collectAuthMethods(auth.authHandler);
  assert.equal(labels.includes("agent"), false, labels.join(","));
  assert.equal(labels.includes("publickey"), false, labels.join(","));
  assert.equal(labels.includes("password"), true, labels.join(","));
});

test("buildAuthHandler explicit password mode never submits an empty saved password", () => {
  const auth = buildAuthHandler({
    authMethod: "password",
    password: undefined,
    agent: "/tmp/agent.sock",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    allowAgentFallback: true,
  });

  const labels = collectAuthMethods(auth.authHandler);
  assert.equal(labels.includes("password"), false, labels.join(","));
  assert.equal(labels.includes("agent"), false, labels.join(","));
  assert.equal(labels.includes("publickey"), false, labels.join(","));
  assert.equal(labels.includes("keyboard-interactive"), true, labels.join(","));
});

for (const authMethod of ["password", "key", "certificate"]) {
  test(`buildAuthHandler explicit ${authMethod} mode ignores unlocked default keys`, () => {
    const auth = buildAuthHandler({
      authMethod,
      password: "fallback-password",
      privateKey: authMethod === "password" ? undefined : "-----BEGIN OPENSSH PRIVATE KEY-----\nselected\n-----END OPENSSH PRIVATE KEY-----\n",
      username: "root",
      allowAgentFallback: false,
      unlockedEncryptedKeys: [{
        keyName: "id_unrelated",
        privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nunrelated\n-----END OPENSSH PRIVATE KEY-----\n",
        passphrase: "key-pass",
      }],
    });

    const labels = collectAuthMethods(auth.authHandler);
    assert.equal(
      labels.filter((label) => label === "publickey").length,
      authMethod === "password" ? 0 : 1,
      labels.join(","),
    );
  });
}

test("buildAuthHandler password-only may still attach unlocked encrypted keys for jump retry", () => {
  const auth = buildAuthHandler({
    password: "host-password",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    allowAgentFallback: false,
    unlockedEncryptedKeys: [{
      keyName: "id_encrypted",
      privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nenc\n-----END OPENSSH PRIVATE KEY-----\n",
      passphrase: "key-pass",
    }],
  });

  const labels = collectAuthMethods(auth.authHandler);
  assert.ok(labels.includes("password"), `offered=${labels.join(",")}`);
  assert.ok(
    labels.includes("publickey"),
    `jump-chain retry may still offer unlocked keys; offered=${labels.join(",")}`,
  );
});

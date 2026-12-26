"use strict";

/**
 * Clowder SSH auth hardening tests (complementing upstream's consolidated
 * sshAuthHelper.passwordAndTotp.test.cjs): fallback key capping, cached method
 * promotion, explicitOnly retry mode, and Too-Many-Auth-Failures classification.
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
    methodsLeft = ["publickey", "password", "keyboard-interactive", "agent"];
  }
  return labels;
}

test("buildAuthHandler caps default fallback keys when no password is saved so keyboard-interactive fits within MaxAuthTries=6", () => {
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
  const promotedPassword = buildAuthHandler({
    authMethod: "auto",
    password: "saved-secret",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    sshAgentSocketOverride: "/tmp/ssh-agent.sock",
    cachedAuthMethod: { method: "password" },
  });
  const promotedPasswordLabels = collectAuthMethods(promotedPassword.authHandler);
  assert.equal(
    promotedPasswordLabels[1],
    "password",
    `cached password should be promoted; got ${promotedPasswordLabels.join(",")}`,
  );

  const promotedAgent = buildAuthHandler({
    authMethod: "auto",
    password: "saved-secret",
    username: "root",
    defaultKeys: DEFAULT_KEYS,
    sshAgentSocketOverride: "/tmp/ssh-agent.sock",
    cachedAuthMethod: { method: "agent" },
  });
  const promotedAgentLabels = collectAuthMethods(promotedAgent.authHandler);
  assert.equal(
    promotedAgentLabels[1],
    "agent",
    `cached agent should be promoted; got ${promotedAgentLabels.join(",")}`,
  );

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

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { generateKeyPairSync } = require("node:crypto");
const test = require("node:test");

const {
  MAX_SSH_AUTH_METHOD_CACHE_ENTRIES,
  createSshAuthMethodCache,
  computePublicKeyFingerprint,
  shouldPromoteCachedAuthMethod,
} = require("./sshAuthMethodCache.cjs");

test("auth method cache stays hard-bounded across thousands of endpoints", () => {
  const cache = createSshAuthMethodCache();
  for (let index = 0; index < 4_000; index += 1) {
    cache.set(`root@host-${index}:22`, { method: "publickey" });
  }

  assert.equal(cache.size, MAX_SSH_AUTH_METHOD_CACHE_ENTRIES);
  assert.equal(cache.get("root@host-0:22"), undefined);
  assert.deepEqual(cache.get("root@host-3999:22"), { method: "publickey" });
});

test("auth method cache refreshes recency on successful lookup", () => {
  const cache = createSshAuthMethodCache({ maxEntries: 3 });
  cache.set("a", { method: "password" });
  cache.set("b", { method: "publickey" });
  cache.set("c", { method: "publickey-default" });

  assert.equal(cache.get("a")?.method, "password");
  cache.set("d", { method: "password" });

  assert.equal(cache.get("b"), undefined, "least-recently-used endpoint should be evicted");
  assert.equal(cache.get("a")?.method, "password", "cache hit must protect the refreshed endpoint");
  assert.equal(cache.size, 3);
});

test("auth method cache persists entries to userData file without secrets and reloads them", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-auth-cache-"));
  const cacheFile = path.join(tempDir, "ssh-auth-method-cache.json");
  try {
    const writer = createSshAuthMethodCache({ filePath: cacheFile });
    writer.set("ubuntu@10.0.0.1:22", {
      method: "publickey-user",
      keyFingerprint: "SHA256:testfingerprint123",
      password: "must-not-be-saved",
      privateKey: "-----BEGIN PRIVATE KEY-----",
      passphrase: "secret-passphrase",
    });
    writer.set("root@10.0.0.2:22", { method: "password" });

    const rawOnDisk = fs.readFileSync(cacheFile, "utf8");
    assert.equal(rawOnDisk.includes("must-not-be-saved"), false);
    assert.equal(rawOnDisk.includes("BEGIN PRIVATE KEY"), false);
    assert.equal(rawOnDisk.includes("secret-passphrase"), false);

    const reader = createSshAuthMethodCache({ filePath: cacheFile });
    assert.deepEqual(reader.get("ubuntu@10.0.0.1:22"), {
      method: "publickey-user",
      keyFingerprint: "SHA256:testfingerprint123",
    });
    assert.deepEqual(reader.get("root@10.0.0.2:22"), {
      method: "password",
    });

    reader.delete("root@10.0.0.2:22");
    const readerAfterDelete = createSshAuthMethodCache({ filePath: cacheFile });
    assert.equal(readerAfterDelete.get("root@10.0.0.2:22"), undefined);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("shouldPromoteCachedAuthMethod promotes all methods in auto/unset mode but never in explicit modes", () => {
  for (const explicitMethod of ["password", "key", "certificate"]) {
    assert.equal(shouldPromoteCachedAuthMethod(explicitMethod, { method: "password" }), false);
    assert.equal(shouldPromoteCachedAuthMethod(explicitMethod, { method: "agent" }), false);
  }
  assert.equal(shouldPromoteCachedAuthMethod("auto", { method: "password" }), true);
  assert.equal(shouldPromoteCachedAuthMethod("auto", { method: "keyboard-interactive" }), true);
  assert.equal(shouldPromoteCachedAuthMethod("auto", { method: "agent" }), true);
  assert.equal(shouldPromoteCachedAuthMethod("auto", { method: "publickey-default-id_work" }), true);
  assert.equal(shouldPromoteCachedAuthMethod(undefined, { method: "password" }), true);
  assert.equal(shouldPromoteCachedAuthMethod("auto", null), false);
});

test("computePublicKeyFingerprint computes SHA256 fingerprint for OpenSSH public keys and PEM private keys", () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const fpFromPrivate = computePublicKeyFingerprint(privateKey);
  assert.ok(typeof fpFromPrivate === "string" && fpFromPrivate.startsWith("SHA256:"));

  const pubSample = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl test@example";
  const fpFromPublic = computePublicKeyFingerprint(pubSample);
  assert.ok(typeof fpFromPublic === "string" && fpFromPublic.startsWith("SHA256:"));
  assert.equal(computePublicKeyFingerprint(""), undefined);
});

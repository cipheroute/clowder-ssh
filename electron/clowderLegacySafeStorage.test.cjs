"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");

const { installLegacyMacDecryptFallback, deriveKey } = require("./clowderLegacySafeStorage.cjs");

// What Chromium on macOS writes: "v10" + AES-128-CBC(PBKDF2(password)), IV = 16 spaces.
function chromiumMacEncrypt(text, password) {
  const cipher = crypto.createCipheriv("aes-128-cbc", deriveKey(password), Buffer.alloc(16, " "));
  return Buffer.concat([Buffer.from("v10"), cipher.update(text, "utf8"), cipher.final()]);
}

function fakeSafeStorage(password) {
  return {
    decryptString(buffer) {
      const decipher = crypto.createDecipheriv("aes-128-cbc", deriveKey(password), Buffer.alloc(16, " "));
      return Buffer.concat([decipher.update(buffer.subarray(3)), decipher.final()]).toString("utf8");
    },
  };
}

test("macOS: Netcatty secrets decrypt with the old keychain key, new ones with Clowder's", () => {
  const storage = fakeSafeStorage("clowder-key");
  let asked = 0;
  installLegacyMacDecryptFallback({ safeStorage: storage, platform: "darwin", readPassword: () => { asked += 1; return "netcatty-key"; } });

  assert.equal(storage.decryptString(chromiumMacEncrypt("host password", "netcatty-key")), "host password");
  assert.equal(storage.decryptString(chromiumMacEncrypt("private key", "netcatty-key")), "private key");
  assert.equal(storage.decryptString(chromiumMacEncrypt("new secret", "clowder-key")), "new secret");
  assert.equal(asked, 1, "the keychain is asked once");
});

test("macOS: without the old key the original error stays", () => {
  const storage = fakeSafeStorage("clowder-key");
  installLegacyMacDecryptFallback({ safeStorage: storage, platform: "darwin", readPassword: () => null });
  assert.throws(() => storage.decryptString(chromiumMacEncrypt("x", "netcatty-key")));
});

test("Windows and Linux are left alone", () => {
  const storage = fakeSafeStorage("k");
  const before = storage.decryptString;
  assert.equal(installLegacyMacDecryptFallback({ safeStorage: storage, platform: "win32" }), false);
  assert.equal(storage.decryptString, before);
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const nodeCrypto = require("node:crypto");

const { META_FILE, TOKEN_FILE, GitHubTokenStoreError, createTokenStore } = require("./tokenStore.cjs");

function fakeSafeStorage(available = true, backend = "gnome_libsecret") {
  const key = nodeCrypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => (available ? backend : "basic_text"),
    encryptString(text) {
      const iv = nodeCrypto.randomBytes(12);
      const cipher = nodeCrypto.createCipheriv("aes-256-gcm", key, iv);
      const ct = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ct]);
    },
    decryptString(buf) {
      const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
      decipher.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
}

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "clowder-gh-token-"));

test("save encrypts OAuth token via safeStorage, never leaks plaintext to disk, and getStatus returns account without token", () => {
  const dir = mkTmp();
  const store = createTokenStore({ dir, safeStorage: fakeSafeStorage(true) });
  const secretToken = "gho_superSecretTokenValue_998877665544";

  const saved = store.save({
    accessToken: secretToken,
    tokenType: "bearer",
    scope: "repo,read:user",
    account: {
      id: 4242,
      login: "octocat",
      name: "The Octocat",
      avatarUrl: "https://avatars.githubusercontent.com/u/4242",
      email: "octocat@github.com",
    },
  });

  assert.equal(saved.account.login, "octocat");
  assert.equal(saved.account.id, 4242);
  assert.equal(saved.account.email, "octocat@github.com");
  assert.deepEqual(saved.scopes, ["repo", "read:user"]);

  // Verify no file on disk contains the token in plaintext or common encodings, and mode is 0600.
  for (const name of fs.readdirSync(dir)) {
    const raw = fs.readFileSync(path.join(dir, name));
    for (const encoded of [
      Buffer.from(secretToken, "utf8"),
      Buffer.from(Buffer.from(secretToken, "utf8").toString("base64"), "utf8"),
      Buffer.from(Buffer.from(secretToken, "utf8").toString("hex"), "utf8"),
    ]) {
      assert.equal(raw.includes(encoded), false, `${name} leaked OAuth token`);
    }
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(path.join(dir, name)).mode & 0o077, 0, `${name} must be 0600`);
    }
  }

  const loaded = store.loadToken();
  assert.equal(loaded.accessToken, secretToken);
  assert.equal(loaded.login, "octocat");
  assert.equal(loaded.id, 4242);

  const status = store.getStatus();
  assert.equal(status.authenticated, true);
  assert.equal(status.safeStorageAvailable, true);
  assert.equal(status.storageBackend, "gnome_libsecret");
  assert.equal(status.needsReauth, false);
  assert.equal(status.tokenState, "ok");
  assert.equal(status.account.login, "octocat");
  assert.equal(status.account.id, 4242);
  assert.equal(JSON.stringify(status).includes(secretToken), false);
});

test("Linux unavailable safeStorage refuses save/ready with structured error and writes nothing to disk", () => {
  const dir = mkTmp();
  const unavailable = createTokenStore({ dir, safeStorage: fakeSafeStorage(false) });

  assert.throws(
    () => unavailable.ready(),
    (err) => err instanceof GitHubTokenStoreError && err.code === "secure_storage_unavailable",
  );
  assert.throws(
    () =>
      unavailable.save({
        accessToken: "gho_never_written",
        account: { login: "alice", id: 10 },
      }),
    (err) => err instanceof GitHubTokenStoreError && err.code === "secure_storage_unavailable",
  );
  assert.deepEqual(fs.readdirSync(dir), []);

  const status = unavailable.getStatus();
  assert.equal(status.authenticated, false);
  assert.equal(status.safeStorageAvailable, false);
  assert.equal(status.storageBackend, "unavailable");
  assert.equal(status.account, null);

  // If saved previously and safeStorage later turns off, loadToken throws secure_storage_unavailable.
  const working = createTokenStore({ dir, safeStorage: fakeSafeStorage(true) });
  working.save({ accessToken: "gho_saved_earlier", account: { login: "alice", id: 10 } });

  assert.throws(
    () => unavailable.loadToken(),
    (err) => err instanceof GitHubTokenStoreError && err.code === "secure_storage_unavailable",
  );
  const laterStatus = unavailable.getStatus();
  assert.equal(laterStatus.authenticated, false);
  assert.equal(laterStatus.needsReauth, true);
  assert.equal(laterStatus.tokenState, "secure_storage_unavailable");
  assert.equal(laterStatus.account.login, "alice");
});

test("unreadable token (changed keychain) and corrupted metadata are reported cleanly", () => {
  const dir = mkTmp();
  const storeA = createTokenStore({ dir, safeStorage: fakeSafeStorage(true) });
  storeA.save({ accessToken: "gho_keychain_a", account: { login: "bob", id: 7 } });

  const storeB = createTokenStore({ dir, safeStorage: fakeSafeStorage(true) });
  assert.throws(
    () => storeB.loadToken(),
    (err) => err instanceof GitHubTokenStoreError && err.code === "token_unreadable",
  );
  const statusB = storeB.getStatus();
  assert.equal(statusB.authenticated, false);
  assert.equal(statusB.needsReauth, true);
  assert.equal(statusB.tokenState, "unreadable");

  // Corrupted meta JSON throws store_unreadable instead of silently resetting.
  fs.writeFileSync(path.join(dir, META_FILE), "{corrupt json");
  assert.throws(
    () => storeA.getStatus(),
    (err) => err instanceof GitHubTokenStoreError && err.code === "store_unreadable",
  );
});

test("markNeedsReauth drops token but keeps account info; clear removes both files without touching pins", () => {
  const dir = mkTmp();
  const pinsPath = path.join(dir, "clowder_github_pins_v1.json");
  fs.writeFileSync(pinsPath, JSON.stringify({ v: 1, projects: {} }));

  const store = createTokenStore({ dir, safeStorage: fakeSafeStorage(true) });
  store.save({ accessToken: "gho_tok_1", account: { login: "carol", id: 99 } });

  store.markNeedsReauth();
  assert.equal(fs.existsSync(path.join(dir, TOKEN_FILE)), false);
  const st = store.getStatus();
  assert.equal(st.authenticated, false);
  assert.equal(st.needsReauth, true);
  assert.equal(st.account.login, "carol");

  store.clear();
  assert.equal(fs.existsSync(path.join(dir, META_FILE)), false);
  assert.equal(fs.existsSync(path.join(dir, TOKEN_FILE)), false);
  assert.equal(fs.existsSync(pinsPath), true, "sign-out must never delete project pins");
});

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { migrateLegacyUserData } = require("./clowderDataMigration.cjs");

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "clowder-mig-"));
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test("copies the Netcatty data folder into the new Clowder folder once", () => {
  const appData = tmp();
  const legacy = path.join(appData, "netcatty");
  write(path.join(legacy, "Local Storage", "leveldb", "000003.log"), "hosts");
  write(path.join(legacy, "netcatty_cloud_sync_master_password_v1"), "secret");
  write(path.join(legacy, "Cache", "big"), "cache");
  const userData = path.join(appData, "Clowder");

  const first = migrateLegacyUserData({ appDataDir: appData, userDataDir: userData });
  assert.equal(first.migrated, true);
  assert.equal(fs.readFileSync(path.join(userData, "Local Storage", "leveldb", "000003.log"), "utf8"), "hosts");
  assert.equal(fs.readFileSync(path.join(userData, "netcatty_cloud_sync_master_password_v1"), "utf8"), "secret");
  assert.equal(fs.existsSync(path.join(userData, "Cache")), false, "caches are not copied");
  assert.equal(fs.existsSync(path.join(legacy, "Local Storage")), true, "old folder stays as a backup");

  // The app ran and changed data: a second start must not copy over it.
  write(path.join(userData, "Local Storage", "leveldb", "000003.log"), "newer");
  assert.equal(migrateLegacyUserData({ appDataDir: appData, userDataDir: userData }).migrated, false);
  assert.equal(fs.readFileSync(path.join(userData, "Local Storage", "leveldb", "000003.log"), "utf8"), "newer");
});

test("does nothing on a fresh install without Netcatty data", () => {
  const appData = tmp();
  const userData = path.join(appData, "Clowder");
  assert.equal(migrateLegacyUserData({ appDataDir: appData, userDataDir: userData }).migrated, false);
  assert.equal(fs.existsSync(userData), false);
});

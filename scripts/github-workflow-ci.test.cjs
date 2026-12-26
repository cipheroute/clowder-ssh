const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// Fork (Clowder team sync): upstream test.yml, build.yml, ai-automation.yml and
// build-et-binaries.yml were removed together with the tests that only read
// them. What is left here checks files that still exist; the fork's own
// workflow is covered by scripts/clowder-build-workflow.test.cjs.
const workflowsDir = path.join(__dirname, "..", ".github", "workflows");
const readWorkflow = (name) => fs.readFileSync(path.join(workflowsDir, name), "utf8");

const appBuilderPatch = fs.readFileSync(
  path.join(__dirname, "..", "patches", "app-builder-lib+26.15.2.patch"),
  "utf8",
);
const windowsEtBuild = fs.readFileSync(
  path.join(__dirname, "build-et", "build-windows.ps1"),
  "utf8",
);
const homebrewBump = fs.readFileSync(
  path.join(__dirname, "..", ".github", "scripts", "bump-homebrew-cask.sh"),
  "utf8",
);

test("Homebrew tap updates retry push races without downgrading newer releases", () => {
  assert.match(homebrewBump, /MAX_PUSH_ATTEMPTS/);
  assert.match(homebrewBump, /version_is_newer/);
  assert.match(homebrewBump, /git fetch --depth=1 origin main/);
  assert.match(homebrewBump, /git switch -C main origin\/main/);
  assert.match(homebrewBump, /for \(\(attempt=1; attempt<=MAX_PUSH_ATTEMPTS; attempt\+\+\)\)/);
  assert.match(homebrewBump, /if version_is_newer "\$current_version" "\$VERSION"/);
  assert.match(homebrewBump, /if push_output="\$\(git push origin HEAD:main 2>&1\)"/);
  assert.match(homebrewBump, /grep -Eqi 'non-fast-forward\|fetch first' <<<"\$push_output"/);
  assert.doesNotMatch(homebrewBump, /2> >\(tee/);
  assert.match(homebrewBump, /Tap already has newer version/);
  assert.match(homebrewBump, /Push raced with another release/);
});

test("ET Windows binary build retries transient failures", () => {
  assert.match(windowsEtBuild, /Invoke-WithRetry/);
});

test("GitHub-owned actions use current Node 24 releases", () => {
  const workflows = fs.readdirSync(workflowsDir)
    .filter((name) => name.endsWith(".yml"))
    .map((name) => [name, readWorkflow(name)]);
  const expectedMajors = new Map([
    ["actions/checkout", "v7"],
    ["actions/setup-node", "v7"],
    ["actions/upload-artifact", "v7"],
    ["actions/download-artifact", "v8"],
    ["actions/github-script", "v9"],
    ["actions/cache", "v6"],
  ]);

  for (const [name, source] of workflows) {
    for (const [action, major] of expectedMajors) {
      const uses = [...source.matchAll(new RegExp(`${action.replace("/", "\\/")}@(v\\d+)`, "g"))];
      for (const match of uses) {
        assert.equal(match[1], major, `${name} must use ${action}@${major}`);
      }
    }
  }
});

test("electron-builder retries Fetch API server errors", () => {
  assert.match(appBuilderPatch, /e\?\.response\?\.status/);
  assert.match(appBuilderPatch, /responseStatus >= 500/);
});

test("CI workflow covers single-window sources, preload v2 bridges, and Clowder fork tests", () => {
  const ciWorkflow = readWorkflow("ci.yml");
  for (const target of [
    "application/app/InWindowSettingsLayer.tsx",
    "application/state/inWindowSettingsStore.ts",
    "components/SettingsPage.tsx",
    "components/TopTabs.tsx",
    "components/settings/SettingsFocusContext.tsx",
    "electron/bridges/windowManager/externalWindows.cjs",
    "application/state/inWindowSettingsStore.test.ts",
    "application/state/singleWindowPolicy.test.ts",
    "components/settings/SettingsFocusContext.test.tsx",
    "electron/preload/api.clowderProjectVaults.test.cjs",
    "electron/preload/api.clowderServer.test.cjs",
    "electron/preload/api.v2Bridges.test.cjs",
    "electron/clowderDataMigration.test.cjs",
    "electron/clowderLegacySafeStorage.test.cjs",
    "electron/linuxPasswordStore.test.cjs",
    "electron/mainWindowReuse.test.cjs",
    "electron/bridges/clowderCloudProbe.test.cjs",
    "electron/bridges/clowderProjectVaults.test.cjs",
    "electron/bridges/githubAuthBridge.test.cjs",
    "electron/bridges/vaultBackupBridge.fork.test.cjs",
    "application/localVaultBackups.fork.test.ts",
    "scripts/afterPackMacUuid.test.cjs",
    "scripts/electron-builder-config.test.cjs",
  ]) {
    assert.ok(ciWorkflow.includes(target), `ci.yml must include ${target}`);
  }
});

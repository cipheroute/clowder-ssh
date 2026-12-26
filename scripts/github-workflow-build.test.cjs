const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// Fork (Clowder team sync): upstream build.yml was removed with its assertions;
// the fork's workflow invariants live in scripts/clowder-build-workflow.test.cjs.
const etLinuxScript = fs.readFileSync(path.join(__dirname, "build-et", "build-linux.sh"), "utf8");
const etMacScript = fs.readFileSync(path.join(__dirname, "build-et", "build-macos.sh"), "utf8");
const clowderBuildWorkflow = fs.readFileSync(
  path.join(__dirname, "..", ".github", "workflows", "clowder-build.yml"),
  "utf8",
);

test("et binary build scripts retry dependency configure and pin ninja", () => {
  for (const [name, script] of [
    ["linux", etLinuxScript],
    ["macos", etMacScript],
  ]) {
    assert.match(script, /retry_command\(\)/, `${name} et build must retry transient dependency failures`);
    assert.match(script, /retry_command cmake -S/, `${name} et build must retry CMake configure`);
    assert.match(script, /NINJA_BIN=\$\(command -v ninja\)/, `${name} et build must resolve ninja before configure`);
    assert.match(script, /-DCMAKE_MAKE_PROGRAM="\$NINJA_BIN"/, `${name} et build must pass the resolved ninja path`);
  }
});

test("clowder-build workflow writes build-time OAuth config and keeps Google sync secret in secrets", () => {
  const oauthWrites = clowderBuildWorkflow.match(/electron\/bridges\/githubRepo\/oauthClientConfig\.json/g) ?? [];
  assert.equal(oauthWrites.length, 3, "clowder-build.yml must write oauthClientConfig.json on windows, mac, and linux");
  const googleSecrets = clowderBuildWorkflow.match(/secrets\.VITE_SYNC_GOOGLE_CLIENT_SECRET/g) ?? [];
  assert.equal(googleSecrets.length, 3, "clowder-build.yml must read VITE_SYNC_GOOGLE_CLIENT_SECRET from secrets on all 3 OS jobs");
  assert.doesNotMatch(clowderBuildWorkflow, /vars\.VITE_SYNC_GOOGLE_CLIENT_SECRET/);
});

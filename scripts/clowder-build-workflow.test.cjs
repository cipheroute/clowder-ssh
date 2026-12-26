// Clowder (cipheroute/clowder-ssh): invariants of the repository's GitHub
// Actions workflows and Electron packaging configuration.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
// Transitive dev dependency (vite, patch-package); parses YAML 1.2, so the
// `on:` key stays a string instead of turning into `true`.
const YAML = require("yaml");

const root = path.join(__dirname, "..");
const workflowsDir = path.join(root, ".github", "workflows");
const workflowFiles = fs
  .readdirSync(workflowsDir)
  .filter((name) => /\.ya?ml$/.test(name))
  .sort();
const readWorkflow = (name) => fs.readFileSync(path.join(workflowsDir, name), "utf8");
// Negative checks look at code only: comments may name what is NOT done.
const stripComments = (source) => source.replace(/(^|\s)#.*$/gm, "$1");
const parseWorkflow = (name) => YAML.parse(readWorkflow(name));

const buildSource = readWorkflow("clowder-build.yml");
const build = parseWorkflow("clowder-build.yml");
const jobs = build.jobs;
const ciSource = readWorkflow("ci.yml");
const ci = parseWorkflow("ci.yml");

const triggerNames = (doc) => {
  const on = doc.on;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on;
  return Object.keys(on ?? {});
};

const stepRuns = (job) => (job.steps ?? []).map((step) => step.run ?? "").join("\n");
const stepNamed = (job, name) => {
  const step = (job.steps ?? []).find((candidate) => candidate.name === name);
  assert.ok(step, `step "${name}" must exist`);
  return step;
};
const effectiveShell = (job, step) => step.shell ?? job.defaults?.run?.shell ?? build.defaults?.run?.shell;

const jobSource = (jobId) => {
  const match = stripComments(buildSource).match(new RegExp(`\\n  ${jobId}:\\n[\\s\\S]*?(?=\\n  [A-Za-z0-9_-]+:\\n|$)`));
  assert.ok(match, `job ${jobId} must be readable`);
  return match[0];
};

test("repository keeps only Clowder CI and manual release build workflows", () => {
  assert.deepEqual(workflowFiles, ["ci.yml", "clowder-build.yml", "clowder-server-build.yml"]);
  for (const removed of [
    "ai-automation.yml",
    "build.yml",
    "build-et-binaries.yml",
    "issue-format.yml",
    "spam-comments.yml",
    "star-history.yml",
    "test.yml",
  ]) {
    assert.equal(fs.existsSync(path.join(workflowsDir, removed)), false, `${removed} must stay deleted`);
  }
});

test("no workflow leaks old private repository names or internal doc paths", () => {
  for (const name of workflowFiles) {
    const raw = readWorkflow(name);
    assert.doesNotMatch(raw, /SqKruch/i, `${name} must not mention SqKruch`);
    assert.doesNotMatch(raw, /netcatty-frdom/i, `${name} must not mention netcatty-frdom`);
    assert.doesNotMatch(raw, /clowder-server-releases/i, `${name} must not mention clowder-server-releases`);
    assert.doesNotMatch(raw, /docs\/clowder\//i, `${name} must not reference removed docs/clowder/ paths`);
  }
});

test("release build workflows run only via workflow_dispatch", () => {
  for (const name of ["clowder-build.yml", "clowder-server-build.yml"]) {
    const source = stripComments(readWorkflow(name));
    const doc = YAML.parse(source);
    assert.deepEqual(triggerNames(doc), ["workflow_dispatch"], `${name} must only use workflow_dispatch`);
    assert.doesNotMatch(source, /^\s*-?\s*(schedule|cron)\s*:/m, `${name} must not run on a schedule`);
    const onBlock = source.match(/^on:\s*\n((?:[ \t]+.*\n|\s*\n)*)/m)?.[1] ?? "";
    assert.ok(onBlock.includes("workflow_dispatch:"), `${name} on: block must be readable`);
    assert.doesNotMatch(
      onBlock,
      /^\s*-?\s*(push|pull_request|pull_request_target|workflow_run|workflow_call|repository_dispatch|release|issues|issue_comment|check_suite|merge_group)\s*:/m,
      `${name} must not declare automatic triggers`,
    );
  }
});

test("CI workflow runs ESLint, Clowder unit/component/property suites, and Go race tests on main push/PR", () => {
  assert.deepEqual(triggerNames(ci).sort(), ["pull_request", "push"]);
  assert.deepEqual(ci.on.push.branches, ["main"]);
  assert.deepEqual(ci.on.pull_request.branches, ["main"]);
  assert.doesNotMatch(stripComments(ciSource), /^\s*-?\s*(schedule|cron)\s*:/m);
  assert.deepEqual(ci.permissions, { contents: "read" });
  assert.equal(ci.concurrency["cancel-in-progress"], true);
  assert.deepEqual(Object.keys(ci.jobs).sort(), ["client-checks", "server-checks"]);

  const client = ci.jobs["client-checks"];
  assert.equal(client["runs-on"], "ubuntu-latest");
  assert.ok(Number.isInteger(client["timeout-minutes"]) && client["timeout-minutes"] <= 60);
  const clientRuns = stepRuns(client);
  assert.match(clientRuns, /npm ci/);
  assert.match(clientRuns, /npm run build:plugin-runtime-deps/);
  assert.match(clientRuns, /npm run build:preload/);
  const eslintRun = stepNamed(client, "ESLint (Clowder files)").run;
  assert.match(eslintRun, /npx eslint --max-warnings=0/);
  for (const lintPath of [
    "application/app/InWindowSettingsLayer.tsx",
    "application/state/inWindowSettingsStore.ts",
    "components/SettingsPage.tsx",
    "components/TopTabs.tsx",
    "components/settings/SettingsFocusContext.tsx",
    "electron/bridges/windowManager/externalWindows.cjs",
  ]) {
    assert.ok(eslintRun.includes(lintPath), `ci.yml ESLint must cover ${lintPath}`);
    assert.ok(fs.existsSync(path.join(root, lintPath)), `${lintPath} must exist on disk`);
  }
  const unitRun = stepNamed(client, "Clowder unit, component and workflow tests").run;
  for (const requiredTest of [
    "application/localVaultBackups.fork.test.ts",
    "application/state/inWindowSettingsStore.test.ts",
    "application/state/singleWindowPolicy.test.ts",
    "components/settings/SettingsFocusContext.test.tsx",
    "electron/clowderDataMigration.test.cjs",
    "electron/clowderLegacySafeStorage.test.cjs",
    "electron/linuxPasswordStore.test.cjs",
    "electron/mainWindowReuse.test.cjs",
    "electron/tilingWm.test.cjs",
    "electron/preload/api.v2Bridges.test.cjs",
    "electron/bridges/clowderCloudProbe.test.cjs",
    "electron/bridges/clowderProjectVaults.test.cjs",
    "electron/bridges/githubAuthBridge.test.cjs",
    "electron/bridges/vaultBackupBridge.fork.test.cjs",
    "scripts/afterPackMacUuid.test.cjs",
    "scripts/clowder-build-workflow.test.cjs",
    "scripts/clowder-release.test.cjs",
    "scripts/electron-builder-config.test.cjs",
  ]) {
    assert.ok(unitRun.includes(requiredTest), `ci.yml must run ${requiredTest}`);
    assert.ok(fs.existsSync(path.join(root, requiredTest)), `${requiredTest} must exist on disk`);
  }
  assert.match(clientRuns, /domain\/clowderInvariants\.prop\.test\.ts/);
  assert.match(clientRuns, /electron\/bridges\/githubRepo\/cryptoInvariants\.prop\.test\.cjs/);
  assert.match(clientRuns, /electron\/bridges\/clowderServer\/sshDeployInvariants\.prop\.test\.cjs/);

  const server = ci.jobs["server-checks"];
  assert.equal(server["runs-on"], "ubuntu-24.04");
  assert.equal(server.defaults.run["working-directory"], "server");
  const goSetup = server.steps.find((step) => /actions\/setup-go@/.test(step.uses ?? ""));
  assert.ok(goSetup, "server-checks must install Go via actions/setup-go");
  assert.equal(goSetup.with["go-version-file"], "server/go.mod");
  const serverRuns = stepRuns(server);
  assert.match(serverRuns, /bash -n install\.sh/);
  assert.match(serverRuns, /shellcheck install\.sh scripts\/\*\.sh/);
  assert.match(serverRuns, /go vet \.\/\.\.\./);
  assert.match(serverRuns, /go test -race -count=1 \.\/\.\.\./);
});

test("workflows reference no signing or release secrets", () => {
  const allowedSecretsByWorkflow = {
    "ci.yml": new Set(["GITHUB_TOKEN"]),
    "clowder-build.yml": new Set(["GITHUB_TOKEN", "VITE_SYNC_GOOGLE_CLIENT_SECRET"]),
    "clowder-server-build.yml": new Set(["GITHUB_TOKEN"]),
  };
  for (const name of workflowFiles) {
    const source = stripComments(readWorkflow(name));
    const allowed = allowedSecretsByWorkflow[name] ?? new Set(["GITHUB_TOKEN"]);
    const used = [...source.matchAll(/secrets\s*\.\s*([A-Za-z0-9_]+)/g)].map((m) => m[1]);
    assert.deepEqual(
      [...new Set(used)].filter((secret) => !allowed.has(secret)),
      [],
      `${name} must not use external signing or release secrets`,
    );
    assert.doesNotMatch(source, /secrets\s*\[/, `${name} must not index secrets dynamically`);
    assert.doesNotMatch(source, /toJSON\(\s*secrets\s*\)/, `${name} must not dump secrets`);
    for (const signingEnv of [
      "CSC_LINK",
      "CSC_KEY_PASSWORD",
      "WIN_CSC_LINK",
      "WIN_CSC_KEY_PASSWORD",
      "APPLE_ID",
      "APPLE_APP_SPECIFIC_PASSWORD",
      "APPLE_TEAM_ID",
      "APPLE_API_KEY",
      "APPLE_API_KEY_ID",
      "APPLE_API_ISSUER",
      "APPLE_KEYCHAIN_PROFILE",
      "AZURE_CLIENT_SECRET",
      "RELEASE_TOKEN",
    ]) {
      assert.doesNotMatch(source, new RegExp(`\\b${signingEnv}\\b`), `${name} must not set ${signingEnv}`);
    }
  }
  assert.doesNotMatch(
    stripComments(buildSource),
    /vars\s*\.\s*VITE_SYNC_GOOGLE_CLIENT_SECRET/,
    "clowder-build.yml must pass VITE_SYNC_GOOGLE_CLIENT_SECRET from secrets, not vars",
  );
});

test("build workflow inputs choose platforms and an opt-in release", () => {
  const inputs = build.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs).sort(), ["platform", "prerelease", "publish_release", "release_tag", "release_title"]);
  assert.equal(inputs.prerelease.default, false);
  assert.equal(inputs.platform.type, "choice");
  assert.deepEqual([...inputs.platform.options].sort(), ["all", "both", "linux", "mac", "windows"]);
  assert.equal(inputs.platform.default, "all");
  assert.equal(inputs.publish_release.type, "boolean");
  assert.equal(inputs.publish_release.default, false);
});

test("build workflow is bounded and keeps read-only default permissions", () => {
  assert.match(build.concurrency.group, /\$\{\{ github\.ref \}\}/);
  assert.equal(build.concurrency["cancel-in-progress"], false);
  assert.deepEqual(build.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(jobs).sort(), ["linux", "mac", "release", "test", "windows"]);
  for (const [id, job] of Object.entries(jobs)) {
    assert.ok(Number.isInteger(job["timeout-minutes"]) && job["timeout-minutes"] <= 90, `${id} needs a timeout`);
    if (id !== "release") {
      assert.equal(job.permissions, undefined, `${id} must keep the read-only default permissions`);
    }
  }
});

test("test job runs Clowder sync suites, workflow guards, and lint on Linux", () => {
  const job = jobs.test;
  assert.equal(job["runs-on"], "ubuntu-latest");
  const runs = stepRuns(job);
  assert.match(runs, /npm ci/);
  assert.match(runs, /npm run build:plugin-runtime-deps/);
  assert.match(runs, /npm run build:preload/);
  for (const testGlob of [
    "domain/convergentSync/*.test.ts",
    "domain/sync*.test.ts",
    "domain/clowder*.test.ts",
    "domain/clowderServer/*.test.ts",
    "domain/githubRepo*.test.ts",
    "domain/project*.test.ts",
    "domain/teamSync.test.ts",
    "application/localVaultBackups.fork.test.ts",
    "application/syncPayload.test.ts",
    "application/i18n/locales/*.test.ts",
    "application/state/autoSync*.test.ts",
    "application/state/clowder*.test.ts",
    "application/state/inWindowSettingsStore.test.ts",
    "application/state/project*.test.ts",
    "application/state/settingsStateDefaults.test.ts",
    "application/state/singleWindowPolicy.test.ts",
    "application/state/teamSync*.test.ts",
    "application/state/useCloudSync*.test.ts",
    "application/state/useUpdateCheck.fork.test.ts",
    "application/state/projects/*.test.ts",
    "application/state/clowderServer/*.test.ts",
    "components/cloud-sync/*.test.tsx",
    "components/clowder*.test.ts",
    "components/clowder*.test.tsx",
    "components/ClowderServerAccounts.test.tsx",
    "components/settings/SettingsApplicationTab.fork.test.tsx",
    "components/settings/SettingsFocusContext.test.tsx",
    "components/vault/*.test.tsx",
    "electron/clowderDataMigration.test.cjs",
    "electron/clowderLegacySafeStorage.test.cjs",
    "electron/linuxPasswordStore.test.cjs",
    "electron/mainWindowReuse.test.cjs",
    "electron/tilingWm.test.cjs",
    "electron/preload/*.test.cjs",
    "electron/bridges/cloudSyncBridge*.test.cjs",
    "electron/bridges/clowderCloudProbe.test.cjs",
    "electron/bridges/clowderProjectVaults.test.cjs",
    "electron/bridges/clowderServerBridge.test.cjs",
    "electron/bridges/clowderServer/*.test.cjs",
    "electron/bridges/githubAuthBridge.test.cjs",
    "electron/bridges/githubRepoBridge.test.cjs",
    "electron/bridges/githubRepo/*.test.cjs",
    "electron/bridges/autoUpdateBridge.test.cjs",
    "electron/bridges/vaultBackupBridge.fork.test.cjs",
    "electron/plugins/hostService*.test.cjs",
    "infrastructure/services/cloudSync/*.test.ts",
    "infrastructure/services/adapters/*.test.ts",
  ]) {
    assert.ok(runs.includes(testGlob), `test job must run ${testGlob}`);
    const pattern = new RegExp(`^${testGlob.replace(/[.]/g, "\\.").replace(/\*/g, "[^/]*")}$`);
    const dir = path.join(root, path.dirname(testGlob));
    const matches = fs.readdirSync(dir).filter((name) => pattern.test(`${path.dirname(testGlob)}/${name}`));
    assert.ok(matches.length > 0, `${testGlob} must match at least one test file`);
  }
  assert.equal(runs.includes("application/state/*.test.ts"), false, "test job must not pull unrelated upstream state tests");
  const guard = stepNamed(job, "Workflow and release guards").run;
  for (const guardTest of [
    "scripts/afterPackMacUuid.test.cjs",
    "scripts/clowder-build-workflow.test.cjs",
    "scripts/clowder-release.test.cjs",
    "scripts/clowder-mac-scripts.test.cjs",
    "scripts/electron-builder-config.test.cjs",
    "scripts/github-workflow-ci.test.cjs",
    "scripts/github-workflow-build.test.cjs",
  ]) {
    assert.ok(guard.includes(guardTest), `guard step must run ${guardTest}`);
    assert.ok(fs.existsSync(path.join(root, guardTest)), `${guardTest} must exist`);
  }
  assert.match(runs, /npm run lint/);
  assert.ok(job.outputs.version && job.outputs.short_sha);
});

test("all desktop build jobs wire build-time GitHub OAuth Client ID and Google secret cleanly", () => {
  for (const jobId of ["windows", "mac", "linux"]) {
    const job = jobs[jobId];
    const buildStep = stepNamed(job, "Build renderer");
    assert.equal(
      buildStep.env.VITE_SYNC_GOOGLE_CLIENT_SECRET,
      "${{ secrets.VITE_SYNC_GOOGLE_CLIENT_SECRET }}",
      `${jobId} must bind VITE_SYNC_GOOGLE_CLIENT_SECRET from secrets`,
    );
    const oauthStep = stepNamed(job, "Write build-time GitHub OAuth config");
    assert.equal(
      oauthStep.env.CLOWDER_GITHUB_OAUTH_CLIENT_ID,
      "${{ vars.CLOWDER_GITHUB_OAUTH_CLIENT_ID }}",
      `${jobId} must pass vars.CLOWDER_GITHUB_OAUTH_CLIENT_ID to the OAuth config step`,
    );
    assert.equal(effectiveShell(job, oauthStep), "bash", `${jobId} OAuth config step must run under bash`);
    assert.match(oauthStep.run, /electron\/bridges\/githubRepo\/oauthClientConfig\.json/);
    assert.match(oauthStep.run, /clientId/);
    const oauthIdx = job.steps.indexOf(oauthStep);
    const packIdx = job.steps.findIndex((step) => /electron-builder/.test(step.run ?? ""));
    assert.ok(oauthIdx >= 0 && packIdx > oauthIdx, `${jobId} must write oauthClientConfig.json before electron-builder`);
  }
});

test("bundled mosh-client and et come from pinned releases and stay mandatory", () => {
  const { validateReleaseTag: validateMosh } = require("./resolve-mosh-bin-release.cjs");
  const { validateReleaseTag: validateEt } = require("./resolve-et-bin-release.cjs");
  assert.equal(build.env.MOSH_BIN_RELEASE, "moshcatty-0.1.8");
  assert.equal(validateMosh(build.env.MOSH_BIN_RELEASE), "moshcatty-0.1.8");
  assert.equal(build.env.ET_BIN_RELEASE, "et-bin-6.2.10-1");
  assert.equal(validateEt(build.env.ET_BIN_RELEASE), "et-bin-6.2.10-1");
  assert.equal(build.env.MOSH_BIN_OWNER, "binaricat");
  assert.equal(build.env.ET_BIN_OWNER, "binaricat");
  assert.doesNotMatch(stripComments(buildSource), /continue-on-error/);
  for (const jobId of ["windows", "mac", "linux"]) {
    const fetch = stepNamed(jobs[jobId], "Fetch bundled mosh-client and et");
    assert.equal(effectiveShell(jobs[jobId], fetch), "bash", `${jobId} fetch must stop at the first failure`);
    assert.match(fetch.run, /npm run fetch:mosh -- /);
    assert.match(fetch.run, /npm run fetch:et -- /);
  }
});

test("windows job builds an unsigned x64 NSIS installer only when asked", () => {
  const job = jobs.windows;
  assert.equal(job.needs, "test");
  assert.match(job.if, /inputs\.platform == 'windows'/);
  assert.match(job.if, /inputs\.platform == 'all'/);
  assert.match(job["runs-on"], /^windows-/);
  const source = jobSource("windows");
  assert.match(source, /uses: ilammy\/msvc-dev-cmd@v1\s*\n\s*with:\s*\n\s*arch: x64/);
  assert.match(stepRuns(job), /electron-builder --config electron-builder\.config\.cjs --win nsis --x64 --publish never/);
  assert.doesNotMatch(source, /--arm64|--ia32|portable/);
  assert.match(source, /fetch:mosh -- --platform=win32 --arch=x64/);
  assert.match(source, /fetch:et -- --platform=win32 --arch=x64/);
  assert.match(source, /retention-days: 30/);
  assert.match(source, /name: clowder-windows-x64-\$\{\{ needs\.test\.outputs\.version \}\}/);
});

test("windows job installs and packages under PowerShell", () => {
  const job = jobs.windows;
  for (const name of ["Install deps", "Build renderer", "Package NSIS installer"]) {
    assert.equal(effectiveShell(job, stepNamed(job, name)), "pwsh", `${name} must run under pwsh`);
  }
  for (const step of job.steps.filter((candidate) => candidate.run)) {
    const shell = effectiveShell(job, step);
    assert.ok(shell === "pwsh" || shell === "bash", `${step.name} must pick a shell`);
    if (shell === "pwsh") {
      assert.equal(step.run.trim().split("\n").length, 1, `${step.name} must be a single command under pwsh`);
    }
  }
  assert.equal(effectiveShell(job, stepNamed(job, "Checksums")), "bash");
});

test("mac job builds arm64 only and never notarizes", () => {
  const job = jobs.mac;
  assert.equal(job.needs, "test");
  assert.match(job.if, /inputs\.platform == 'mac'/);
  assert.match(job.if, /inputs\.platform == 'all'/);
  assert.match(job["runs-on"], /^macos-(latest|1[4-9]|2\d)$/, "mac job must use an Apple Silicon image");
  const source = jobSource("mac");
  const runs = stepRuns(job);
  assert.match(runs, /uname -m/);
  assert.match(runs, /electron-builder --config electron-builder\.config\.cjs --mac dmg zip --arm64 --publish never/);
  assert.doesNotMatch(source, /--x64|--universal|-c\.mac|--config\.mac/);
  assert.doesNotMatch(source, /notariz|notarytool|stapler|xcrun/i);
  const packStep = job.steps.find((step) => /electron-builder/.test(step.run ?? ""));
  assert.equal(packStep.env.CSC_IDENTITY_AUTO_DISCOVERY, "false");
  assert.match(runs, /codesign --verify --deep --strict/);
  assert.match(runs, /Signature=adhoc/);
  assert.match(runs, /lipo -archs/);
  assert.match(source, /fetch:mosh -- --platform=darwin --arch=universal/);
  assert.match(source, /retention-days: 30/);
  assert.match(source, /name: clowder-mac-arm64-\$\{\{ needs\.test\.outputs\.version \}\}/);
});

test("linux job builds x64 AppImage and tar.gz only when asked", () => {
  const job = jobs.linux;
  assert.equal(job.needs, "test");
  assert.match(job.if, /inputs\.platform == 'linux'/);
  assert.match(job.if, /inputs\.platform == 'all'/);
  assert.match(job["runs-on"], /^ubuntu-/);
  const source = jobSource("linux");
  const runs = stepRuns(job);
  assert.match(runs, /bash scripts\/ensure-node-pty-linux\.sh prepare x64/);
  assert.match(runs, /bash scripts\/ensure-node-pty-linux\.sh verify x64/);
  assert.match(runs, /electron-builder --config electron-builder\.config\.cjs --linux AppImage tar\.gz --x64 --publish never/);
  const prepareIdx = runs.indexOf("bash scripts/ensure-node-pty-linux.sh prepare x64");
  const packIdx = runs.indexOf("electron-builder --config electron-builder.config.cjs --linux AppImage tar.gz --x64 --publish never");
  const verifyIdx = runs.indexOf("bash scripts/ensure-node-pty-linux.sh verify x64");
  assert.ok(prepareIdx < packIdx && packIdx < verifyIdx, "linux verify must run after electron-builder creates release/linux-unpacked");
  assert.match(source, /fetch:mosh -- --platform=linux --arch=x64/);
  assert.match(source, /fetch:et -- --platform=linux --arch=x64/);
  assert.match(source, /retention-days: 30/);
  assert.match(source, /name: clowder-linux-x64-\$\{\{ needs\.test\.outputs\.version \}\}/);
});

test("release job runs only when publish_release is set and is the only writer", () => {
  const job = jobs.release;
  assert.deepEqual(job.needs, ["test", "windows", "mac", "linux"]);
  assert.match(job.if, /inputs\.publish_release/);
  assert.match(job.if, /!cancelled\(\)/);
  assert.deepEqual(job.permissions, { contents: "write" });
  assert.equal(job.env.GH_TOKEN, "${{ github.token }}");
  const runs = stepRuns(job);
  assert.match(runs, /tag="\$\{RELEASE_TAG:-v\$\{VERSION\}\}"/);
  assert.match(runs, /gh release create "\$tag" artifacts\/\* "\$pre_flag"/);
  assert.match(runs, /gh release upload "\$tag" artifacts\/\* --clobber/);
  assert.match(runs, /https:\/\/github\.com\/cipheroute\/clowder-ssh\/blob\/main\/docs\/build-and-install\.md/);
  assert.match(runs, /SHA256SUMS-\*\.txt/);
  assert.doesNotMatch(
    runs,
    /launch with .*--password-store=gnome-libsecret/,
    "release notes must not instruct Linux tiling-WM users to manually pass --password-store=gnome-libsecret",
  );
  for (const [id, other] of Object.entries(jobs)) {
    if (id === "release") continue;
    assert.doesNotMatch(JSON.stringify(other), /gh release|contents: write/, `${id} must not publish`);
  }
});

test("electron-builder config targets cipheroute/clowder-ssh and stays offline-safe with --publish=never", () => {
  const config = require(path.join(root, "electron-builder.config.cjs"));
  assert.deepEqual(config.publish, [
    {
      provider: "github",
      owner: "cipheroute",
      repo: "clowder-ssh",
    },
  ]);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  for (const scriptName of ["pack", "pack:dir", "pack:win", "pack:win-x64", "pack:mac", "pack:linux", "pack:linux-x64", "pack:linux-arm64"]) {
    assert.match(pkg.scripts[scriptName], /--publish=never/, `${scriptName} must pass --publish=never for offline builds`);
  }
  assert.match(config.artifactName, /\$\{version\}/);
  assert.match(config.artifactName, /\$\{arch\}/);
  assert.equal(config.appId, "com.netcatty.app", "preserves appId for seamless Netcatty data migration");
  assert.equal(config.productName, "Clowder");
  for (const key of ["sign", "signtoolOptions", "azureSignOptions", "certificateFile", "certificateSubjectName"]) {
    assert.equal(config.win?.[key], undefined, `win.${key} would need signing secrets`);
  }
  assert.equal(config.mac?.sign, undefined, "mac.sign would replace the ad-hoc fallback");
  assert.equal(config.forceCodeSigning, undefined, "forceCodeSigning would fail unsigned builds");
  assert.equal(config.afterPack, "./scripts/afterPackMacUuid.cjs");
  const afterPack = fs.readFileSync(path.join(root, "scripts", "afterPackMacUuid.cjs"), "utf8");
  assert.match(afterPack, /"codesign", \["--force", "--deep", "--sign", "-"/);
});

test("server build workflow tests and builds, never signs or publishes", () => {
  const name = "clowder-server-build.yml";
  const source = stripComments(readWorkflow(name));
  const doc = parseWorkflow(name);
  const inputs = doc.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs), ["version"]);
  assert.equal(inputs.version.type, "string");
  assert.equal(inputs.version.required, true);
  assert.deepEqual(doc.permissions, { contents: "read" });
  assert.equal(doc.concurrency["cancel-in-progress"], false);
  assert.equal(doc.defaults.run["working-directory"], "server");
  assert.deepEqual(Object.keys(doc.jobs), ["build"]);
  const job = doc.jobs.build;
  assert.equal(job["runs-on"], "ubuntu-24.04");
  assert.equal(job.permissions, undefined, "build must keep read-only permissions");
  assert.ok(job["timeout-minutes"] <= 30);
  assert.equal(job.env.VERSION, "${{ inputs.version }}");
  for (const step of job.steps) {
    assert.doesNotMatch(step.run ?? "", /\$\{\{\s*inputs\./, `${step.name}: inputs must not be pasted into the shell`);
  }
  assert.equal(job.steps[0].name, "Check version");
  assert.match(job.steps[0].run, /\^\[0-9\]\+/);
  const runs = stepRuns(job);
  for (const needed of ["make test", "make dist VERSION=\"$VERSION\"", "shellcheck", "sha256sum -c SHA256SUMS"]) {
    assert.ok(runs.includes(needed), `server build must run ${needed}`);
  }
  const upload = job.steps.find((step) => /actions\/upload-artifact@/.test(step.uses ?? ""));
  assert.ok(upload, "the build is uploaded as an artifact");
  assert.equal(upload.with.name, "clowder-server-${{ inputs.version }}");
  assert.equal(upload.with["retention-days"], 30);
  for (const file of ["clowder-server-linux-amd64", "clowder-server-linux-arm64", "install.sh", "RELEASE", "SHA256SUMS"]) {
    assert.ok(upload.with.path.includes(`server/dist/${file}`), `artifact must carry ${file}`);
  }
  assert.doesNotMatch(source, /pkeyutl\s+-sign|SHA256SUMS\.sig|gh\s+release|softprops|action-gh-release|contents:\s*write/,
    "signing and publishing never happen in the workflow");
});

// Clowder (cipheroute/clowder-ssh): public release consistency invariants.
// Verifies package metadata, lockfile parity, fork/update/deploy endpoints,
// public docs hygiene, and zero legacy private-repo leaks.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));
const pkg = JSON.parse(read("package.json"));
const lock = JSON.parse(read("package-lock.json"));
const { version } = pkg;
const releaseVersion = version.replace(/-[0-9A-Za-z.-]+$/, "");

const EXPECTED_REPO = "cipheroute/clowder-ssh";
const EXPECTED_REPO_URL = `https://github.com/${EXPECTED_REPO}`;
const EXPECTED_RELEASES_URL = `${EXPECTED_REPO_URL}/releases`;
const EXPECTED_RELEASES_API_URL = `https://api.github.com/repos/${EXPECTED_REPO}/releases/latest`;
const EXPECTED_ISSUES_URL = `${EXPECTED_REPO_URL}/issues`;

function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

test("package.json carries public Clowder v2.0.0+ metadata for cipheroute/clowder-ssh", () => {
  assert.equal(pkg.name, "clowder-ssh");
  assert.equal(pkg.productName, "Clowder");
  assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, "valid semver version");
  assert.ok(compareVersions(releaseVersion, "2.0.0") >= 0, `version ${version} must be 2.0.0 or later`);
  assert.equal(pkg.homepage, EXPECTED_REPO_URL);
  assert.deepEqual(pkg.repository, {
    type: "git",
    url: `git+${EXPECTED_REPO_URL}.git`,
  });
  assert.deepEqual(pkg.bugs, { url: EXPECTED_ISSUES_URL });
  assert.equal(pkg.license, "GPL-3.0-or-later");
  assert.match(pkg.author, /cipheroute/i);
  assert.match(pkg.author, /Netcatty/i);
});

test("package-lock.json root name and version match package.json", () => {
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, version);
  assert.equal(lock.packages[""].name, pkg.name);
  assert.equal(lock.packages[""].version, version);
});

test("main and renderer forkInfo, updateService, electron-builder, and sshDeploy target cipheroute/clowder-ssh", () => {
  const { FORK_INFO } = require(path.join(root, "electron/forkInfo.cjs"));
  assert.equal(FORK_INFO.name, "clowder");
  assert.equal(FORK_INFO.owner, "cipheroute");
  assert.equal(FORK_INFO.repo, "clowder-ssh");
  assert.equal(FORK_INFO.repository, EXPECTED_REPO);
  assert.equal(FORK_INFO.releasesUrl, EXPECTED_RELEASES_URL);
  assert.equal(FORK_INFO.releasesApiUrl, EXPECTED_RELEASES_API_URL);
  assert.equal(FORK_INFO.issuesUrl, EXPECTED_ISSUES_URL);

  const rendererForkInfo = read("infrastructure/config/forkInfo.ts");
  assert.match(rendererForkInfo, /FORK_REPOSITORY\s*=\s*'cipheroute\/clowder-ssh'/);
  assert.match(rendererForkInfo, /FORK_REPO_URL\s*=\s*'https:\/\/github\.com\/cipheroute\/clowder-ssh'/);
  assert.match(rendererForkInfo, /FORK_RELEASES_URL\s*=\s*'https:\/\/github\.com\/cipheroute\/clowder-ssh\/releases'/);
  assert.match(rendererForkInfo, /FORK_RELEASES_API_URL\s*=\s*'https:\/\/api\.github\.com\/repos\/cipheroute\/clowder-ssh\/releases\/latest'/);
  assert.match(rendererForkInfo, /FORK_ISSUES_URL\s*=\s*'https:\/\/github\.com\/cipheroute\/clowder-ssh\/issues'/);

  const updateService = read("infrastructure/services/updateService.ts");
  assert.doesNotMatch(updateService, /binaricat\/Netcatty/i, "updateService must never reference binaricat/Netcatty");
  assert.match(updateService, /FORK_RELEASES_API_URL/);
  assert.match(updateService, /FORK_RELEASES_URL/);

  const appTab = read("components/SettingsApplicationTab.tsx");
  assert.doesNotMatch(appTab, /binaricat\/Netcatty/i, "SettingsApplicationTab must never reference binaricat/Netcatty");

  const { DEFAULT_RELEASE_URL } = require(path.join(root, "electron/bridges/clowderServer/sshDeploy.cjs"));
  assert.equal(DEFAULT_RELEASE_URL, `${EXPECTED_RELEASES_URL}/latest/download`);

  const builderConfig = require(path.join(root, "electron-builder.config.cjs"));
  assert.deepEqual(builderConfig.publish, [
    {
      provider: "github",
      owner: "cipheroute",
      repo: "clowder-ssh",
    },
  ]);
});

test("config, scripts, workflows, and present public docs contain zero legacy private-repo leaks", () => {
  const requiredFiles = [
    "package.json",
    "electron/forkInfo.cjs",
    "infrastructure/config/forkInfo.ts",
    "infrastructure/services/updateService.ts",
    "electron/bridges/autoUpdateBridge.cjs",
    "electron/bridges/clowderServer/sshDeploy.cjs",
    "electron/bridges/clowderServer/http.test.cjs",
    "electron-builder.config.cjs",
    "scripts/clowder-e2e-vps.mjs",
    ".github/workflows/ci.yml",
    ".github/workflows/clowder-build.yml",
    ".github/workflows/clowder-server-build.yml",
  ];
  const optionalPublicDocs = [
    "README.md",
    "README.ru.md",
    "CHANGELOG.md",
    "SECURITY.md",
    "CONTRIBUTING.md",
    "docs/build-and-install.md",
    "docs/sync-and-security.md",
  ].filter(exists);

  const forbidden = [
    /\bSqKruch\b/i,
    /\bnetcatty-frdom\b/i,
    /\bclowder-server-releases\b/i,
    /155[-.]212[-.]132[-.]95/,
    /\/home\/cipheroute\b/,
  ];

  for (const rel of [...requiredFiles, ...optionalPublicDocs]) {
    const content = read(rel);
    for (const pattern of forbidden) {
      assert.doesNotMatch(content, pattern, `${rel} must not match ${pattern}`);
    }
  }
});

test("public docs stay aligned with package.json version once published", () => {
  assert.ok(exists("README.md"), "README.md must exist");
  assert.ok(exists("CHANGELOG.md"), "CHANGELOG.md must exist");
  assert.equal(exists(".github/SECURITY.md"), false, ".github/SECURITY.md must stay deleted so root SECURITY.md is used");

  if (exists("docs/build-and-install.md")) {
    assert.ok(exists("docs/sync-and-security.md"), "docs/sync-and-security.md must exist alongside docs/build-and-install.md");
    assert.ok(exists("SECURITY.md"), "SECURITY.md must exist");
    assert.ok(exists("CONTRIBUTING.md"), "CONTRIBUTING.md must exist");
    const changelog = read("CHANGELOG.md");
    assert.match(
      changelog,
      new RegExp(`^## \\[${releaseVersion.replace(/\./g, "\\.")}\\]`, "m"),
      `CHANGELOG.md must document [${releaseVersion}]`,
    );
  }
});

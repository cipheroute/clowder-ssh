// Fork (Clowder team sync): scripts/clowder/install-mac.sh and rollback-mac.sh
// run against stubbed macOS tools (uname, sysctl, PlistBuddy, codesign, ditto,
// xattr, lipo, pgrep) in a throwaway HOME and Applications folder. ditto is a
// zip/unzip/cp wrapper; mv and touch are real but can be told to fail, which
// is how macOS App Management and a failed rename are simulated.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const repoRoot = path.join(__dirname, "..");
const INSTALL = path.join(repoRoot, "scripts", "clowder", "install-mac.sh");
const ROLLBACK = path.join(repoRoot, "scripts", "clowder", "rollback-mac.sh");
const APP_ID = "com.netcatty.app";
const TIMESTAMP = String.raw`\d{8}-\d{6}(?:-\d+)?`;

function realBinary(name) {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  throw new Error(`${name} is required for this test`);
}

function stubs() {
  const realMv = realBinary("mv");
  const realTouch = realBinary("touch");
  realBinary("zip");
  realBinary("unzip");
  return {
    uname: '#!/bin/bash\necho Darwin\n',
    sysctl: '#!/bin/bash\necho 1\n',
    lipo: '#!/bin/bash\necho arm64\n',
    pgrep: '#!/bin/bash\n[[ -n "${FAKE_RUNNING:-}" ]] && { echo 123; exit 0; }\nexit 1\n',
    hdiutil: '#!/bin/bash\necho "hdiutil is not stubbed" >&2\nexit 1\n',
    xattr: '#!/bin/bash\n[[ "$1" == "-p" ]] && exit 1\nexit 0\n',
    codesign: [
      "#!/bin/bash",
      'app="${*: -1}"',
      'case "$1" in',
      "  --verify) exit 0 ;;",
      "  -d*)",
      '    exe="$(ls "$app/Contents/MacOS/"* 2>/dev/null | head -n 1)"',
      '    [[ -n "$exe" ]] && sum="$(cksum < "$exe" | cut -d" " -f1)"',
      '    [[ -n "$sum" ]] && echo "CDHash=$sum" >&2',
      '    echo "Signature=adhoc" >&2',
      "    exit 0 ;;",
      "esac",
      "exit 0",
      "",
    ].join("\n"),
    PlistBuddy: [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      "const [flag, command, file] = process.argv.slice(2);",
      'if (flag !== "-c" || !command.startsWith("Print :")) process.exit(2);',
      "const key = command.slice(7);",
      "let xml;",
      'try { xml = fs.readFileSync(file, "utf8"); } catch { console.error("File Doesn\'t Exist"); process.exit(1); }',
      "const match = xml.match(new RegExp(`<key>${key}</key>\\\\s*<string>([^<]*)</string>`));",
      "if (!match) process.exit(1);",
      "console.log(match[1]);",
      "",
    ].join("\n"),
    // -c -k --sequesterRsrc --keepParent SRC DST.zip | -x -k SRC.zip DIR | SRC DST
    ditto: [
      "#!/bin/bash",
      'if [[ -n "${FAKE_DITTO_FAIL_SRC:-}" ]]; then',
      '  for arg in "$@"; do',
      '    if [[ "$arg" == "$FAKE_DITTO_FAIL_SRC" ]]; then',
      '      dst="${*: -1}"; mkdir -p "$dst"; echo partial > "$dst/partial-copy"',
      '      echo "ditto: No space left on device" >&2; exit 1',
      "    fi",
      "  done",
      "fi",
      'if [[ "$1" == "-c" ]]; then',
      '  [[ " $* " == *" -k "* && " $* " == *" --keepParent "* && " $* " == *" --sequesterRsrc "* ]] \\',
      '    || { echo "unexpected ditto -c usage: $*" >&2; exit 2; }',
      '  src="${*: -2:1}"; dst="${*: -1}"',
      '  [[ "$dst" == /* ]] || dst="$PWD/$dst"',
      '  (cd "$(dirname "$src")" && zip -qry "$dst" "$(basename "$src")")',
      "  exit $?",
      "fi",
      'if [[ "$1" == "-x" ]]; then',
      '  [[ "$2" == "-k" ]] || exit 2',
      '  mkdir -p "$4" && unzip -q "$3" -d "$4"',
      "  exit $?",
      "fi",
      'mkdir -p "$2" && cp -a "$1"/. "$2"/',
      "",
    ].join("\n"),
    mv: [
      "#!/bin/bash",
      'if [[ -n "${FAKE_MV_FAIL_SRC:-}" && "$1" == $FAKE_MV_FAIL_SRC ]]; then',
      '  echo "mv: rename $1: Operation not permitted" >&2; exit 1',
      "fi",
      `exec ${realMv} "$@"`,
      "",
    ].join("\n"),
    touch: [
      "#!/bin/bash",
      'if [[ -n "${FAKE_DENY_APP:-}" && "$1" == "$FAKE_DENY_APP"/* ]]; then',
      '  echo "touch: $1: Operation not permitted" >&2; exit 1',
      "fi",
      `exec ${realTouch} "$@"`,
      "",
    ].join("\n"),
  };
}

function plist(values) {
  const entries = Object.entries(values)
    .map(([key, value]) => `  <key>${key}</key>\n  <string>${value}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n${entries}\n</dict>\n</plist>\n`;
}

// name: "Netcatty" (upstream and fork builds before the rename) or "Clowder"
// (1.0.0 and later: productName, so Clowder.app and Contents/MacOS/Clowder).
function writeApp(parent, version, marker, name = "Netcatty") {
  const app = path.join(parent, `${name}.app`);
  const framework = path.join(app, "Contents", "Frameworks", "Fake.framework");
  fs.mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
  fs.mkdirSync(path.join(framework, "Versions", "A"), { recursive: true });
  fs.writeFileSync(path.join(framework, "Versions", "A", "Fake"), `lib ${marker}\n`);
  fs.symlinkSync("Versions/A/Fake", path.join(framework, "Fake"));
  fs.writeFileSync(
    path.join(app, "Contents", "Info.plist"),
    plist({ CFBundleIdentifier: APP_ID, CFBundleShortVersionString: version, CFBundleExecutable: name }),
  );
  fs.writeFileSync(path.join(app, "Contents", "MacOS", name), `#!/bin/sh\n# ${marker}\n`, { mode: 0o755 });
  return app;
}

function zipApp(fixture, version, name) {
  const build = path.join(fixture.base, `build-${name}-${version}`);
  fs.mkdirSync(build);
  writeApp(build, version, `${name} ${version}`, name);
  const zipPath = path.join(fixture.base, "Downloads", `${name}-${version}-mac-arm64.zip`);
  const zipped = spawnSync("zip", ["-qry", zipPath, `${name}.app`], { cwd: build, encoding: "utf8" });
  assert.equal(zipped.status, 0, zipped.stderr);
  return zipPath;
}

function writeData(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
}

function appVersion(app) {
  const xml = fs.readFileSync(path.join(app, "Contents", "Info.plist"), "utf8");
  return xml.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]*)<\/string>/)[1];
}

function snapshot(dir) {
  const files = {};
  const walk = (current, prefix) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) walk(full, rel);
      else if (stat.isSymbolicLink()) files[rel] = `-> ${fs.readlinkSync(full)}`;
      else files[rel] = fs.readFileSync(full, "utf8");
    }
  };
  walk(dir, "");
  return files;
}

function findAppBundles(dir) {
  const found = [];
  if (!fs.existsSync(dir)) return found;
  const walk = (current) => {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      const stat = fs.lstatSync(full);
      if (!stat.isDirectory()) continue;
      if (name.endsWith(".app")) found.push(full);
      else walk(full);
    }
  };
  walk(dir);
  return found;
}

function setup(context) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-mac-scripts-"));
  context.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const bin = path.join(base, "bin");
  const home = path.join(base, "home");
  const applications = path.join(base, "Applications");
  const tmp = path.join(base, "tmp");
  const downloads = path.join(base, "Downloads");
  for (const dir of [bin, home, applications, tmp, downloads]) fs.mkdirSync(dir, { recursive: true });
  for (const [name, source] of Object.entries(stubs())) {
    fs.writeFileSync(path.join(bin, name), source, { mode: 0o755 });
  }

  const appPath = writeApp(applications, "1.1.83", "original");
  const dataDir = path.join(home, "Library", "Application Support", "netcatty");
  fs.mkdirSync(path.join(dataDir, "Local Storage", "leveldb"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "Local Storage", "leveldb", "000003.log"), "personal vault\n");
  fs.writeFileSync(path.join(dataDir, "config.json"), "{\"theme\":\"dark\"}\n");

  const build = path.join(base, "build");
  fs.mkdirSync(build);
  writeApp(build, "1.0.0", "fork build 1");
  const forkZip = path.join(downloads, "Netcatty-1.0.0-mac-arm64.zip");
  const zipped = spawnSync("zip", ["-qry", forkZip, "Netcatty.app"], { cwd: build, encoding: "utf8" });
  assert.equal(zipped.status, 0, zipped.stderr);

  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("CLOWDER_") || key.startsWith("FAKE_")) delete env[key];
  }
  Object.assign(env, {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: home,
    TMPDIR: tmp,
    LC_ALL: "C.UTF-8",
    // The real install path is /Applications; everything else uses the
    // defaults derived from HOME, which is what these tests check.
    CLOWDER_APP_PATH: appPath,
    CLOWDER_PLISTBUDDY: path.join(bin, "PlistBuddy"),
  });
  return {
    base,
    home,
    applications,
    tmp,
    appPath,
    dataDir,
    forkZip,
    backupDir: path.join(home, "Library", "Application Support", "Netcatty-backups"),
    env,
  };
}

function run(fixture, script, args, extraEnv = {}, input = "") {
  return spawnSync("bash", [script, ...args], {
    env: { ...fixture.env, ...extraEnv },
    input,
    encoding: "utf8",
  });
}

function install(fixture, extraEnv) {
  return run(fixture, INSTALL, [fixture.forkZip], extraEnv);
}

function backupEntries(fixture) {
  return fs.existsSync(fixture.backupDir) ? fs.readdirSync(fixture.backupDir).sort() : [];
}

function assertNoLeftoversNextToApp(fixture) {
  assert.deepEqual(fs.readdirSync(fixture.applications), ["Netcatty.app"]);
  assert.deepEqual(fs.readdirSync(fixture.tmp), []);
}

test("install keeps app backups as non-runnable archives outside any Applications folder", (context) => {
  const fixture = setup(context);
  const originalData = snapshot(fixture.dataDir);

  const result = install(fixture);
  assert.equal(result.status, 0, result.stderr);

  assert.equal(appVersion(fixture.appPath), "1.0.0");
  assertNoLeftoversNextToApp(fixture);
  assert.equal(fs.existsSync(path.join(fixture.home, "Applications")), false, "nothing goes to ~/Applications");
  assert.deepEqual(findAppBundles(fixture.home), [], "no runnable .app copies under HOME");

  const entries = backupEntries(fixture);
  assert.equal(entries.length, 2, entries.join(", "));
  const appArchive = entries.find((name) => new RegExp(`^Netcatty-1\\.1\\.83-${TIMESTAMP}\\.app\\.zip$`).test(name));
  const dataCopy = entries.find((name) => new RegExp(`^data-${TIMESTAMP}$`).test(name));
  assert.ok(appArchive, `app archive missing in ${entries.join(", ")}`);
  assert.ok(dataCopy, `data copy missing in ${entries.join(", ")}`);
  assert.ok(fs.statSync(path.join(fixture.backupDir, appArchive)).isFile());
  assert.deepEqual(snapshot(path.join(fixture.backupDir, dataCopy)), originalData, "data copy is complete");
  assert.deepEqual(snapshot(fixture.dataDir), originalData, "data folder is only read");

  // The archive holds the original bundle, symlinks included.
  const extracted = path.join(fixture.base, "extracted");
  const unzip = spawnSync("unzip", ["-q", path.join(fixture.backupDir, appArchive), "-d", extracted], { encoding: "utf8" });
  assert.equal(unzip.status, 0, unzip.stderr);
  assert.deepEqual(fs.readdirSync(extracted), ["Netcatty.app"]);
  assert.equal(appVersion(path.join(extracted, "Netcatty.app")), "1.1.83");
  assert.equal(
    fs.readlinkSync(path.join(extracted, "Netcatty.app", "Contents", "Frameworks", "Fake.framework", "Fake")),
    "Versions/A/Fake",
  );

  // Backups sit next to, not inside, the app's own data folder.
  assert.equal(path.dirname(fixture.backupDir), path.dirname(fixture.dataDir));
  assert.notEqual(path.basename(fixture.backupDir).toLowerCase(), path.basename(fixture.dataDir).toLowerCase());
  assert.match(result.stdout, /Clowder 1\.1\.83 → 1\.0\.0/);
});

test("install re-run with the same build changes nothing", (context) => {
  const fixture = setup(context);
  assert.equal(install(fixture).status, 0);
  const before = backupEntries(fixture);

  const again = install(fixture);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /уже установлена/);
  assert.deepEqual(backupEntries(fixture), before);
  assertNoLeftoversNextToApp(fixture);
});

test("install stops before any change when macOS App Management blocks the terminal", (context) => {
  const fixture = setup(context);
  const originalData = snapshot(fixture.dataDir);

  const result = install(fixture, { FAKE_DENY_APP: fixture.appPath });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /App Management/);
  assert.match(result.stderr, /Управление приложениями/);
  assert.match(result.stderr, /Ничего не изменено/);
  assert.equal(appVersion(fixture.appPath), "1.1.83");
  assert.deepEqual(backupEntries(fixture), [], "no backups are made");
  assert.deepEqual(snapshot(fixture.dataDir), originalData);
  assertNoLeftoversNextToApp(fixture);
});

test("install puts the previous app back when the new one cannot be moved in", (context) => {
  const fixture = setup(context);

  const result = install(fixture, { FAKE_MV_FAIL_SRC: "*/.Netcatty.app.installing-*" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /прежнее \(1\.1\.83\) возвращено на место/);
  assert.equal(appVersion(fixture.appPath), "1.1.83");
  assert.equal(
    fs.readFileSync(path.join(fixture.appPath, "Contents", "MacOS", "Netcatty"), "utf8"),
    "#!/bin/sh\n# original\n",
  );
  assertNoLeftoversNextToApp(fixture);
  assert.ok(backupEntries(fixture).some((name) => name.endsWith(".app.zip")), "the backup archive stays");
});

test("install refuses a backup folder inside the app data folder", (context) => {
  const fixture = setup(context);
  const result = install(fixture, { CLOWDER_BACKUP_DIR: path.join(fixture.dataDir, "backups") });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /не должна быть внутри папки данных/);
  assert.equal(appVersion(fixture.appPath), "1.1.83");
  assert.equal(fs.existsSync(path.join(fixture.dataDir, "backups")), false);
});

test("rollback restores the newest archived app and archives the current one", (context) => {
  const fixture = setup(context);
  assert.equal(install(fixture).status, 0);
  const dataAfterInstall = snapshot(fixture.dataDir);

  const listed = run(fixture, ROLLBACK, ["--list"]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /Netcatty-1\.1\.83-\d{8}-\d{6}\.app\.zip {2}\(архив приложения/);
  assert.match(listed.stdout, /data-\d{8}-\d{6}\/ {2}\(данные/);

  const result = run(fixture, ROLLBACK, []);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(appVersion(fixture.appPath), "1.1.83");
  assert.equal(
    fs.readlinkSync(path.join(fixture.appPath, "Contents", "Frameworks", "Fake.framework", "Fake")),
    "Versions/A/Fake",
  );
  assertNoLeftoversNextToApp(fixture);
  assert.deepEqual(snapshot(fixture.dataDir), dataAfterInstall, "app-only rollback leaves data alone");

  const entries = backupEntries(fixture);
  const beforeRollback = entries.find((name) => (
    new RegExp(`^before-rollback-Netcatty-1\\.0\\.0-${TIMESTAMP}\\.app\\.zip$`).test(name)
  ));
  assert.ok(beforeRollback, `before-rollback archive missing in ${entries.join(", ")}`);
  assert.ok(fs.statSync(path.join(fixture.backupDir, beforeRollback)).isFile());
  assert.deepEqual(findAppBundles(fixture.home), [], "no runnable .app copies under HOME");

  // ...and the rollback itself can be undone from that archive.
  const undo = run(fixture, ROLLBACK, [path.join(fixture.backupDir, beforeRollback)]);
  assert.equal(undo.status, 0, undo.stderr);
  assert.equal(appVersion(fixture.appPath), "1.0.0");
  assertNoLeftoversNextToApp(fixture);
});

test("rollback --with-data restores the data copy and keeps the current data", (context) => {
  const fixture = setup(context);
  const originalData = snapshot(fixture.dataDir);
  assert.equal(install(fixture).status, 0);
  fs.writeFileSync(path.join(fixture.dataDir, "config.json"), "{\"theme\":\"light\",\"team\":true}\n");
  const currentData = snapshot(fixture.dataDir);

  const result = run(fixture, ROLLBACK, ["--with-data"], {}, "да\n");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(appVersion(fixture.appPath), "1.1.83");
  assert.deepEqual(snapshot(fixture.dataDir), originalData);
  const moved = backupEntries(fixture).find((name) => new RegExp(`^before-rollback-data-${TIMESTAMP}$`).test(name));
  assert.ok(moved);
  assert.deepEqual(snapshot(path.join(fixture.backupDir, moved)), currentData);
});

test("a failed data restore puts the current data back and says not to start Netcatty", (context) => {
  const fixture = setup(context);
  assert.equal(install(fixture).status, 0);
  fs.writeFileSync(path.join(fixture.dataDir, "config.json"), "{\"theme\":\"light\",\"team\":true}\n");
  const currentData = snapshot(fixture.dataDir);
  const dataCopy = backupEntries(fixture).find((name) => name.startsWith("data-"));

  const result = run(
    fixture,
    ROLLBACK,
    ["--with-data"],
    { FAKE_DITTO_FAIL_SRC: path.join(fixture.backupDir, dataCopy) },
    "да\n",
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Текущие данные возвращены на место/);
  assert.match(result.stderr, /Не запускайте Netcatty/);
  assert.deepEqual(snapshot(fixture.dataDir), currentData, "current data is back, no partial copy");
  assert.equal(
    backupEntries(fixture).some((name) => name.startsWith("before-rollback-data-")),
    false,
    "the moved data was moved back",
  );
});

test("rollback stops before any change when macOS App Management blocks the terminal", (context) => {
  const fixture = setup(context);
  assert.equal(install(fixture).status, 0);
  const before = backupEntries(fixture);

  const result = run(fixture, ROLLBACK, [], { FAKE_DENY_APP: fixture.appPath });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /App Management/);
  assert.equal(appVersion(fixture.appPath), "1.0.0");
  assert.deepEqual(backupEntries(fixture), before);
  assertNoLeftoversNextToApp(fixture);
});

// Clowder 1.0.0 is installed as Clowder.app and keeps its data in
// …/Application Support/Clowder (productName). …/netcatty is the copy Netcatty
// left behind: Clowder copied it once on its first start and never writes it.
function setupClowderUpgrade(context) {
  const fixture = setup(context);
  fs.rmSync(fixture.appPath, { recursive: true, force: true });
  const appPath = writeApp(fixture.applications, "1.0.0", "clowder 1.0.0", "Clowder");
  const clowderData = path.join(fixture.home, "Library", "Application Support", "Clowder");
  writeData(clowderData, {
    "Local Storage/leveldb/000005.log": "personal vault + Freedom\n",
    "config.json": "{\"theme\":\"clowder\"}\n",
  });
  return {
    ...fixture,
    appPath,
    clowderData,
    forkZip: zipApp(fixture, "1.1.0", "Clowder"),
    env: { ...fixture.env, CLOWDER_APP_PATH: appPath },
  };
}

test("install over Clowder.app copies the Clowder data folder, not the old netcatty copy", (context) => {
  const fixture = setupClowderUpgrade(context);
  const clowderData = snapshot(fixture.clowderData);
  const netcattyData = snapshot(fixture.dataDir);

  const result = install(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(appVersion(fixture.appPath), "1.1.0");
  assert.deepEqual(fs.readdirSync(fixture.applications), ["Clowder.app"]);

  const entries = backupEntries(fixture);
  assert.ok(
    entries.some((name) => new RegExp(`^Clowder-1\\.0\\.0-${TIMESTAMP}\\.app\\.zip$`).test(name)),
    `app archive missing in ${entries.join(", ")}`,
  );
  const dataCopy = entries.find((name) => new RegExp(`^data-${TIMESTAMP}$`).test(name));
  assert.ok(dataCopy, `data copy missing in ${entries.join(", ")}`);
  assert.deepEqual(snapshot(path.join(fixture.backupDir, dataCopy)), clowderData, "the data Clowder 1.0.0 used");
  assert.deepEqual(snapshot(fixture.clowderData), clowderData, "data folder is only read");
  assert.deepEqual(snapshot(fixture.dataDir), netcattyData, "the netcatty copy is not touched");
  assert.ok(result.stdout.includes(fixture.clowderData), "the summary names the copied folder");
});

test("rollback after a Clowder upgrade puts Clowder 1.0.0 back, with data into the Clowder folder", (context) => {
  const fixture = setupClowderUpgrade(context);
  const clowderBefore = snapshot(fixture.clowderData);
  const netcattyBefore = snapshot(fixture.dataDir);
  assert.equal(install(fixture).status, 0);
  writeData(fixture.clowderData, { "config.json": "{\"theme\":\"light\",\"projects\":2}\n" });
  const current = snapshot(fixture.clowderData);

  const result = run(fixture, ROLLBACK, ["--with-data"], {}, "да\n");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(fixture.applications), ["Clowder.app"]);
  assert.equal(appVersion(fixture.appPath), "1.0.0");
  assert.deepEqual(snapshot(fixture.clowderData), clowderBefore);
  assert.deepEqual(snapshot(fixture.dataDir), netcattyBefore, "the netcatty copy is not touched");

  const entries = backupEntries(fixture);
  assert.ok(
    entries.some((name) => new RegExp(`^before-rollback-Clowder-1\\.1\\.0-${TIMESTAMP}\\.app\\.zip$`).test(name)),
    `before-rollback archive missing in ${entries.join(", ")}`,
  );
  const moved = entries.find((name) => new RegExp(`^before-rollback-data-${TIMESTAMP}$`).test(name));
  assert.ok(moved);
  assert.deepEqual(snapshot(path.join(fixture.backupDir, moved)), current, "the 1.1.0 data is kept");
});

test("rollback from Clowder.app to the original Netcatty puts Netcatty.app back", (context) => {
  const fixture = setup(context);
  const clowderApp = path.join(fixture.applications, "Clowder.app");
  const env = { CLOWDER_APP_PATH: clowderApp, CLOWDER_LEGACY_APP_PATH: fixture.appPath };
  const zip = zipApp(fixture, "1.1.0", "Clowder");
  const netcattyData = snapshot(fixture.dataDir);

  const installed = run(fixture, INSTALL, [zip], env);
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(fs.readdirSync(fixture.applications), ["Clowder.app"], "Netcatty.app is replaced and renamed");
  assert.equal(appVersion(clowderApp), "1.1.0");
  // Clowder's first start copies …/netcatty into …/Clowder (clowderDataMigration.cjs).
  const clowderData = path.join(fixture.home, "Library", "Application Support", "Clowder");
  writeData(clowderData, { "config.json": "{\"theme\":\"clowder\"}\n" });
  const clowderSnapshot = snapshot(clowderData);

  const result = run(fixture, ROLLBACK, [], env);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(fixture.applications), ["Netcatty.app"]);
  assert.equal(appVersion(fixture.appPath), "1.1.83");
  assert.equal(
    fs.readFileSync(path.join(fixture.appPath, "Contents", "MacOS", "Netcatty"), "utf8"),
    "#!/bin/sh\n# original\n",
  );
  assert.ok(
    backupEntries(fixture).some((name) => new RegExp(`^before-rollback-Clowder-1\\.1\\.0-${TIMESTAMP}\\.app\\.zip$`).test(name)),
  );
  assert.deepEqual(snapshot(fixture.dataDir), netcattyData);
  assert.deepEqual(snapshot(clowderData), clowderSnapshot, "app-only rollback leaves data alone");

  // ...and back to Clowder from the before-rollback archive.
  const archive = backupEntries(fixture).find((name) => name.startsWith("before-rollback-Clowder-"));
  const undo = run(fixture, ROLLBACK, [path.join(fixture.backupDir, archive)], env);
  assert.equal(undo.status, 0, undo.stderr);
  assert.deepEqual(fs.readdirSync(fixture.applications), ["Clowder.app"]);
  assert.equal(appVersion(clowderApp), "1.1.0");
});

// /bin/bash on macOS is 3.2: in a UTF-8 locale it takes the first byte of a
// non-ASCII character right after `$NAME` as part of the name («$X» becomes
// $X\xC2), and `set -u` aborts with "unbound variable". bash 5 on Linux (CI)
// does not, so the scripts must always brace such names: «${X}».
test("mac scripts brace every variable that is followed by a non-ASCII character (bash 3.2)", () => {
  for (const script of [INSTALL, ROLLBACK]) {
    const offenders = fs
      .readFileSync(script, "utf8")
      .split("\n")
      .map((line, index) => ({ line, number: index + 1 }))
      .filter(({ line }) => /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/u.test(line));
    assert.deepEqual(
      offenders.map(({ number, line }) => `${path.basename(script)}:${number}: ${line.trim()}`),
      [],
    );
  }
});

// bash 3.2 ends a script that aborted inside an expansion with the status of
// the last command of the EXIT trap; cleanup() must hand back the status the
// script was exiting with, or a failure looks like success.
test("mac scripts' EXIT cleanup keeps the script's exit status", () => {
  for (const script of [INSTALL, ROLLBACK]) {
    const source = fs.readFileSync(script, "utf8");
    const body = source.slice(source.indexOf("cleanup() {"), source.indexOf("\n}\n", source.indexOf("cleanup() {")));
    assert.match(body, /^cleanup\(\) \{\n(?:\s*#.*\n)*\s*local rc=\$\?\n/, `${path.basename(script)}: rc must be saved first`);
    assert.match(body, /\n\s*return "\$rc"$/, `${path.basename(script)}: cleanup must return rc`);
  }
});

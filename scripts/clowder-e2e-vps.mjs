#!/usr/bin/env node
/* global process, console, Buffer, fetch */
/**
 * Clowder v2 End-to-End VPS Deploy + Real Go clowder-server Proof (`scripts/clowder-e2e-vps.mjs`).
 *
 * Proves end-to-end without touching any user data directories (`~/.netcatty`, `~/.ssh`, real `Clowder`):
 * 1. Compiles real Go `clowder-server` (Go 1.27.2) from `server/cmd/clowder-server`.
 * 2. Runs real `electron/bridges/clowderServer/sshDeployBridge.cjs` (`clowder:vpsDeploy:*`)
 *    against real `server/install.sh` inside an isolated `CLOWDER_INSTALL_ROOT` sandbox:
 *    - `preflight`, fresh `deploy` (`--domain-auto-sslip`, `--non-interactive`, `[CLOWDER_STEP:*]`),
 *    - canary secret redaction across ALL progress events & error/reply payloads,
 *    - complete deletion of temporary install script and temporary setup-code file,
 *    - idempotent re-deploy preserving existing SQLite DB,
 *    - `status --json` and `doctor --json` against the real running Go `clowder-server`.
 * 3. Connects real `electron/bridges/clowderServerBridge.cjs` (`clowder:server:*`) multi-user
 *    profiles (`alice`, `bob`, `carol`, `dave`) to that exact live Go `clowder-server`:
 *    - registers admin `alice` using the real one-time `setupCode` emitted by `vpsDeploy`,
 *    - proves 256 KiB category item E2E write + pull/decrypt roundtrip (and >256 KiB rejection),
 *    - proves B6 `GET /v1/projects/{p}/items/{id}/revisions/{rev}` + `POST .../restore` roundtrip
 *      (including zero plaintext on server, viewer `403 forbidden_role`, and bridge pull decrypt),
 *    - proves schema v7 Risk 3 last-key-owner guard (`409 last_owner` / `reason: last_key_owner`)
 *      both sequentially (unrotated owner cannot satisfy guard) and under simultaneous concurrent
 *      owner departures (SQLite `BEGIN IMMEDIATE` allows exactly 1 leave and rejects 1 with `409 last_owner`).
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const deployBridge = require(path.join(REPO_ROOT, "electron/bridges/clowderServer/sshDeployBridge.cjs"));
const { DEFAULT_INSTALL_SCRIPT_PATH } = require(path.join(REPO_ROOT, "electron/bridges/clowderServer/sshDeploy.cjs"));
const steps = require(path.join(REPO_ROOT, "electron/bridges/clowderServer/sshDeploySteps.cjs"));
const serverBridge = require(path.join(REPO_ROOT, "electron/bridges/clowderServerBridge.cjs"));
const { createAccountStore } = require(path.join(REPO_ROOT, "electron/bridges/clowderServer/accountStore.cjs"));
const serverCrypto = require(path.join(REPO_ROOT, "electron/bridges/clowderServer/crypto.cjs"));
const serverProject = require(path.join(REPO_ROOT, "electron/bridges/clowderServer/project.cjs"));

const TEST_VERSION = "0.9.0-e2e";
const SANDBOX_PUBLIC_IP = "203.0.113.10";
const SANDBOX_SSLIP_DOMAIN = "203-0-113-10.sslip.io";

// ---------------------------------------------------------------------------
// Test Runner Helpers
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;

async function runCheck(name, fn) {
  const startedAt = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name} (${Date.now() - startedAt}ms)`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}: ${err?.stack || err}`);
    throw err;
  }
}

function resolveGoBinary() {
  if (process.env.CLOWDER_GO_BIN && fs.existsSync(process.env.CLOWDER_GO_BIN)) {
    return process.env.CLOWDER_GO_BIN;
  }
  const modDir = path.join(os.homedir(), "go", "pkg", "mod", "golang.org");
  if (fs.existsSync(modDir)) {
    const toolchains = fs
      .readdirSync(modDir)
      .filter((entry) => entry.startsWith("toolchain@"))
      .sort()
      .reverse();
    for (const tc of toolchains) {
      const candidate = path.join(modDir, tc, "bin", "go");
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return "go";
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function createMemorySafeStorage() {
  const key = crypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "e2e_aes256gcm",
    encryptString(plain) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([Buffer.from("e2e1"), iv, tag, ct]);
    },
    decryptString(buf) {
      const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      if (raw.length < 32 || raw.subarray(0, 4).toString("utf8") !== "e2e1") {
        throw new Error("corrupt safeStorage blob");
      }
      const iv = raw.subarray(4, 16);
      const tag = raw.subarray(16, 32);
      const ct = raw.subarray(32);
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    },
  };
}

function createFakeIpcMain() {
  const handlers = new Map();
  return {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    async invoke(channel, payload, event = {}) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`No IPC handler registered for ${channel}`);
      return await fn(event, payload);
    },
  };
}

function createServerProfile(name, baseDir) {
  const userData = path.join(baseDir, `profile-${name}`);
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
  const safeStorage = createMemorySafeStorage();
  const ipc = createFakeIpcMain();
  const app = {
    getPath(kind) {
      if (kind !== "userData") throw new Error(`Unexpected app.getPath(${kind})`);
      return userData;
    },
    getVersion: () => "1.2.0",
  };
  serverBridge.registerHandlers(ipc, { app, safeStorage });
  const store = createAccountStore({ dir: userData, safeStorage });
  return {
    name,
    userData,
    safeStorage,
    store,
    call: (method, input) => ipc.invoke(`clowder:server:${method}`, input),
  };
}

// ---------------------------------------------------------------------------
// Sandbox Setup for Real server/install.sh + Real Go clowder-server
// ---------------------------------------------------------------------------

function buildRealClowderServer(tmpRoot) {
  const goBin = resolveGoBinary();
  const goVer = execFileSync(goBin, ["version"], { encoding: "utf8" }).trim();
  const serverDir = path.join(REPO_ROOT, "server");
  assert.ok(fs.existsSync(path.join(serverDir, "go.mod")), "server/go.mod must exist");
  const outBin = path.join(tmpRoot, "clowder-server-real");
  const ldflags = [
    `-X main.version=${TEST_VERSION}`,
    "-X github.com/cipheroute/clowder-ssh/server/internal/release.publicKey=",
  ].join(" ");
  execFileSync(goBin, ["build", "-ldflags", ldflags, "-o", outBin, "./cmd/clowder-server"], {
    cwd: serverDir,
    stdio: ["ignore", "pipe", "inherit"],
    env: process.env,
  });
  const binVersion = execFileSync(outBin, ["version"], { encoding: "utf8" }).trim();
  assert.equal(binVersion, TEST_VERSION, `compiled binary version mismatch: ${binVersion}`);
  return { goVer, outBin };
}

function setupInstallSandbox(tmpRoot) {
  const root = path.join(tmpRoot, "sandbox-root");
  const stubsDir = path.join(root, "stubs");
  for (const rel of ["stubs", "run", "tmp", "etc/caddy", "etc/apt/apt.conf.d"]) {
    fs.mkdirSync(path.join(root, rel), { recursive: true });
  }

  fs.writeFileSync(
    path.join(root, "etc/os-release"),
    'ID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04 LTS (E2E Sandbox)"\n',
    { mode: 0o644 },
  );

  const stubs = {
    id: '#!/bin/bash\n[[ "${1:-}" == -u ]] && { echo 0; exit 0; }\n[[ "${1:-}" == -un ]] && { echo root; exit 0; }\nexit 0\n',
    dpkg: "#!/bin/bash\necho amd64\n",
    "dpkg-query": '#!/bin/bash\necho " /etc/caddy/Caddyfile none"\n',
    "apt-get": "#!/bin/bash\nexit 0\n",
    gpg: "#!/bin/bash\nexit 0\n",
    ss: "#!/bin/bash\nexit 0\n",
    ip: `#!/bin/bash\necho '1.1.1.1 via 203.0.113.1 dev eth0 src ${SANDBOX_PUBLIC_IP}'\n`,
    ufw: "#!/bin/bash\n[[ \"${1:-}\" == status ]] && printf 'Status: active\\n80/tcp ALLOW Anywhere\\n443/tcp ALLOW Anywhere\\n'\nexit 0\n",
    useradd: "#!/bin/bash\nexit 0\n",
    chown: "#!/bin/bash\nexit 0\n",
    groupadd: '#!/bin/bash\necho "${@: -1}" >>"$CLOWDER_INSTALL_ROOT/run/groups"\nexit 0\n',
    getent: `#!/bin/bash
if [[ "\${1:-}" == group ]] && grep -qx "\${2:-}" "$CLOWDER_INSTALL_ROOT/run/groups" 2>/dev/null; then
  echo "\${2}:x:999:"
  exit 0
fi
if [[ "\${1:-}" == ahostsv4 ]]; then
  echo "${SANDBOX_PUBLIC_IP} STREAM \${2:-}"
  exit 0
fi
exit 2
`,
    curl: `#!/bin/bash
for arg in "$@"; do
  if [[ "$arg" == https://${SANDBOX_SSLIP_DOMAIN}* ]]; then
    exit 7
  fi
done
exec /usr/bin/curl "$@"
`,
    openssl: `#!/bin/bash
if [[ "\${1:-}" == s_client ]]; then
  exit 1
fi
exec /usr/bin/openssl "$@"
`,
    runuser: `#!/bin/bash
while [[ $# -gt 0 && "$1" != -- ]]; do
  if [[ "$1" == -g || "$1" == -G || "$1" == -u ]]; then shift; fi
  shift
done
shift
exec "$@"
`,
    caddy: `#!/bin/bash
case "\${1:-}" in
  version) echo "v2.11.7 h1:e2e-sandbox" ;;
  validate)
    while [[ $# -gt 0 && "$1" != --config ]]; do shift; done
    [[ -f "\${2:-}" ]]
    ;;
esac
`,
    install: `#!/bin/bash
args=()
while [[ $# -gt 0 ]]; do
  case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac
done
exec /usr/bin/install "\${args[@]}"
`,
    systemctl: `#!/bin/bash
R="$CLOWDER_INSTALL_ROOT"
pidf="$R/run/clowder-server.pid"
action="\${1:-}"
[[ $# -gt 0 ]] && shift
running() { [[ -f "$pidf" ]] && kill -0 "$(cat "$pidf")" 2>/dev/null; }
stop_server() {
  if running; then
    kill "$(cat "$pidf")" 2>/dev/null || true
    for _ in $(seq 1 40); do running || break; sleep 0.05; done
  fi
  rm -f "$pidf"
}
start_server() {
  set -a; . "$R/etc/clowder/server.env"; set +a
  "$R/opt/clowder/bin/clowder-server" serve </dev/null >>"$R/run/serve.log" 2>&1 &
  echo $! >"$pidf"
}
now=0
if [[ "$action" == enable && "\${1:-}" == --now ]]; then now=1; shift; fi
case "$action" in
  daemon-reload|disable|reload|is-enabled|show) exit 0 ;;
  enable) if ((now == 0)); then exit 0; fi; action=start ;;
  is-active)
    if [[ "\${1:-}" == caddy ]]; then echo active; exit 0; fi
    if running; then echo active; exit 0; fi
    echo inactive; exit 3 ;;
esac
for unit in "$@"; do
  case "$unit" in
    clowder-server|clowder-server.service)
      case "$action" in
        stop) stop_server ;;
        start) running || start_server ;;
        restart) stop_server; start_server ;;
        try-restart) if running; then stop_server; start_server; fi ;;
      esac
      ;;
  esac
done
exit 0
`,
  };

  for (const [name, content] of Object.entries(stubs)) {
    fs.writeFileSync(path.join(stubsDir, name), content, { mode: 0o755 });
  }

  return { root, stubsDir };
}

function createSandboxSshExecutor({ stubsDir, root, canarySecrets }) {
  return ({ command, stdin, signal, onStdout, onStderr, suppressLogs }) =>
    new Promise((resolve, reject) => {
      // Simulate noisy remote shell output containing canary secrets during install
      // to actively prove sshDeployBridge/sshDeploySteps redacts every secret before progress events!
      const isInstallCmd = command.includes("--setup-code-file");
      const child = spawn("bash", ["-c", command], {
        env: {
          ...process.env,
          HOME: path.join(root, "tmp-home"),
          PATH: `${stubsDir}:${process.env.PATH}`,
          CLOWDER_INSTALL_ROOT: root,
          LC_ALL: "C.UTF-8",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const onAbort = () => {
        try { child.kill("SIGKILL"); } catch { /* already exited */ }
        reject(new steps.DeployError("cancelled", "aborted"));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener?.("abort", onAbort, { once: true });

      if (isInstallCmd && !suppressLogs) {
        const canaryLine =
          `[sudo] password for root: password=${canarySecrets.sshPassword} sudo=${canarySecrets.sudoPassword}\n` +
          `${canarySecrets.privateKey}\n` +
          `Bearer ${canarySecrets.bearerToken}\n`;
        onStderr?.(canaryLine);
      }

      child.stdout.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stdout += text;
        onStdout?.(text);
      });
      child.stderr.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stderr += text;
        onStderr?.(text);
      });
      child.once("error", (err) => {
        signal?.removeEventListener?.("abort", onAbort);
        reject(err);
      });
      child.once("close", (code) => {
        signal?.removeEventListener?.("abort", onAbort);
        resolve({ stdout, stderr, code: code ?? 1 });
      });

      if (stdin !== undefined && stdin !== null) {
        child.stdin.write(stdin);
      }
      child.stdin.end();
    });
}

async function rawHttpJson(baseUrl, method, urlPath, token, body) {
  const headers = { Accept: "application/json" };
  if (token) {
    const tokenStr = Buffer.isBuffer(token) || token instanceof Uint8Array
      ? Buffer.from(token).toString("base64url")
      : String(token);
    headers.Authorization = `Bearer ${tokenStr}`;
  }
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const rawText = await res.text();
  let json = null;
  if (rawText) {
    try { json = JSON.parse(rawText); } catch { /* non-JSON body */ }
  }
  return { status: res.status, json, rawText };
}

// ---------------------------------------------------------------------------
// Main E2E Suite
// ---------------------------------------------------------------------------

async function main() {
  if (process.platform === "win32") {
    throw new Error("clowder-e2e-vps.mjs requires a POSIX shell for server/install.sh sandbox");
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-e2e-vps-"));
  fs.mkdirSync(path.join(tmpRoot, "go-home"), { recursive: true });
  let sandboxRoot = null;

  console.log("=== Clowder v2 VPS SSH Deploy + Real Go clowder-server E2E Suite ===");
  console.log(`Isolated workspace: ${tmpRoot}`);

  try {
    // 1. Build real Go clowder-server binary (Go 1.27.2)
    let realGoBin;
    await runCheck("1. Compile real Go clowder-server (Go 1.27.2)", async () => {
      const built = buildRealClowderServer(tmpRoot);
      realGoBin = built.outBin;
      console.log(`     Built ${built.outBin} (${built.goVer})`);
    });

    // 2. Setup CLOWDER_INSTALL_ROOT sandbox & register real sshDeployBridge IPC handlers
    const { root, stubsDir } = setupInstallSandbox(tmpRoot);
    sandboxRoot = root;
    fs.mkdirSync(path.join(root, "tmp-home"), { recursive: true });
    const port = await freePort();
    const listen = `127.0.0.1:${port}`;
    const localServerUrl = `http://${listen}`;

    const canarySecrets = {
      sshPassword: "CanarySshPass!987654",
      sudoPassword: "CanarySudoSecret#4321",
      passphrase: "CanaryKeyPassphrase@777",
      bearerToken: "clw_canary_bearer_token_do_not_leak_999",
      privateKey: [
        "-----BEGIN OPENSSH PRIVATE KEY-----",
        "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
        "TAIL9988",
        "AA==",
        "-----END OPENSSH PRIVATE KEY-----",
      ].join("\n"),
    };

    const deployIpc = createFakeIpcMain();
    const progressEvents = [];
    const fakeSender = {
      id: 77,
      isDestroyed: () => false,
      once: () => {},
      send(channel, payload) {
        if (channel === deployBridge.PROGRESS_EVENT_CHANNEL) {
          progressEvents.push(payload);
        }
      },
    };

    deployBridge.registerHandlers(deployIpc, {
      app: { getVersion: () => "1.2.0" },
      sshExecutor: createSandboxSshExecutor({ stubsDir, root, canarySecrets }),
      getTlsFingerprint: async () => null,
      installScriptPath: DEFAULT_INSTALL_SCRIPT_PATH,
    });

    const target = {
      host: SANDBOX_PUBLIC_IP,
      port: 22,
      username: "root",
      authMethod: "password",
      password: canarySecrets.sshPassword,
      sudoPassword: canarySecrets.sudoPassword,
      privateKey: canarySecrets.privateKey,
      passphrase: canarySecrets.passphrase,
    };

    // 3. Preflight on empty sandbox
    await runCheck("2. vpsDeploy preflight on clean CLOWDER_INSTALL_ROOT sandbox", async () => {
      const pre = await deployIpc.invoke("clowder:vpsDeploy:preflight", { target, installRoot: root }, { sender: fakeSender });
      assert.equal(pre.ok, true, JSON.stringify(pre));
      assert.equal(pre.reachable, true);
      assert.equal(pre.alreadyInstalled, false);
      assert.equal(pre.osId, "ubuntu");
      assert.equal(pre.osVersion, "24.04");
      assert.equal(pre.osSupported, true);
      assert.equal(pre.arch, "amd64");
      assert.equal(pre.suggestedSslipDomain, SANDBOX_SSLIP_DOMAIN);
      assert.deepEqual(pre.blockers, []);
    });

    // 4. Full fresh deploy through real server/install.sh + real Go clowder-server
    let deployRes1;
    await runCheck("3. vpsDeploy fresh install via real server/install.sh (--domain-auto-sslip, --non-interactive, [CLOWDER_STEP:*])", async () => {
      deployRes1 = await deployIpc.invoke(
        "clowder:vpsDeploy:deploy",
        {
          deployId: "e2e-vps-fresh-1",
          target,
          domainMode: "sslip",
          useDomainAutoSslipFlag: true,
          publicIpOverride: SANDBOX_PUBLIC_IP,
          binaryPath: realGoBin,
          installRoot: root,
          extraPath: stubsDir,
          listen,
          healthWait: 15,
          httpsWait: 1,
          healthCheckUrl: localServerUrl,
          healthTimeoutMs: 15_000,
          healthPollMs: 150,
        },
        { sender: fakeSender },
      );

      assert.equal(deployRes1.ok, true, JSON.stringify(deployRes1));
      assert.equal(deployRes1.alreadyInstalled, false);
      assert.equal(deployRes1.domain, SANDBOX_SSLIP_DOMAIN);
      assert.equal(deployRes1.serverUrl, `https://${SANDBOX_SSLIP_DOMAIN}`);
      assert.equal(deployRes1.version, TEST_VERSION);
      assert.match(deployRes1.setupCode, /^[A-Za-z0-9_-]{16,128}$/);
      assert.match(deployRes1.fingerprint, /^instance:[0-9a-f]{32}$/);

      // Structured [CLOWDER_STEP:*] markers parsed across full pipeline
      const seenSteps = new Set(progressEvents.map((e) => e.step));
      for (const s of ["preflight", "install", "https", "register", "ready"]) {
        assert.ok(seenSteps.has(s), `missing deploy progress step: ${s}`);
      }
      assert.equal(progressEvents[progressEvents.length - 1].step, "ready");
      assert.equal(progressEvents[progressEvents.length - 1].state, "completed");

      // Caddyfile written with sslip domain
      const caddyfile = fs.readFileSync(path.join(root, "etc/caddy/Caddyfile"), "utf8");
      assert.ok(caddyfile.includes(`${SANDBOX_SSLIP_DOMAIN} {`), "Caddyfile missing auto-sslip domain");
    });

    // 5. Verify zero secret leakage in progress events & complete temp file deletion
    await runCheck("4. Zero secret leakage in progress events + temp setup-code & script deletion", async () => {
      const serializedEvents = JSON.stringify(progressEvents);
      const forbiddenSubstrings = [
        canarySecrets.sshPassword,
        canarySecrets.sudoPassword,
        canarySecrets.passphrase,
        canarySecrets.bearerToken,
        "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
        "TAIL9988",
        "BEGIN OPENSSH PRIVATE KEY",
        deployRes1.setupCode,
      ];
      for (const secret of forbiddenSubstrings) {
        assert.equal(
          serializedEvents.includes(secret),
          false,
          `SECRET LEAKED into vpsDeploy progress events: ${secret.slice(0, 24)}`,
        );
      }
      assert.ok(serializedEvents.includes("[REDACTED]"), "expected redaction markers in progress events");

      // Temp directory on sandbox VPS must have zero leftover setup-code or installer files
      const leftoverTmp = fs.readdirSync(path.join(root, "tmp"));
      assert.deepEqual(leftoverTmp, [], `leftover temp files on VPS: ${leftoverTmp.join(", ")}`);
    });

    // 6. Verify idempotent re-deploy + status --json + doctor --json against real Go server
    await runCheck("5. Idempotent re-deploy + real status --json & doctor --json", async () => {
      const sentinel = path.join(root, "var/lib/clowder/e2e-keep.sentinel");
      fs.writeFileSync(sentinel, "preserve-existing-db");

      const redeploy = await deployIpc.invoke(
        "clowder:vpsDeploy:deploy",
        {
          deployId: "e2e-vps-idempotent-2",
          target,
          domainMode: "sslip",
          binaryPath: realGoBin,
          installRoot: root,
          extraPath: stubsDir,
          listen,
          healthCheckUrl: localServerUrl,
          healthTimeoutMs: 10_000,
          healthPollMs: 150,
        },
        { sender: fakeSender },
      );
      assert.equal(redeploy.ok, true, JSON.stringify(redeploy));
      assert.equal(redeploy.alreadyInstalled, true);
      assert.equal(redeploy.version, TEST_VERSION);
      assert.match(redeploy.setupCode, /^[A-Za-z0-9_-]{16,128}$/);
      assert.notEqual(redeploy.setupCode, deployRes1.setupCode);
      assert.equal(fs.readFileSync(sentinel, "utf8"), "preserve-existing-db");
      assert.deepEqual(fs.readdirSync(path.join(root, "tmp")), []);

      // Real install.sh status --json
      const st = await deployIpc.invoke(
        "clowder:vpsDeploy:status",
        { target, installRoot: root, listen, extraPath: stubsDir, json: true },
        { sender: fakeSender },
      );
      assert.equal(st.ok, true, JSON.stringify(st));
      assert.equal(st.installed, true);
      assert.equal(st.version, TEST_VERSION);
      assert.equal(st.domain, SANDBOX_SSLIP_DOMAIN);
      assert.equal(st.url, `https://${SANDBOX_SSLIP_DOMAIN}`);
      assert.equal(st.serviceActive, true);
      assert.equal(st.localHealthy, true);
      assert.equal(st.healthy, true);
      assert.equal(st.setupCodeReady, true);

      // Real install.sh doctor --json -> real compiled Go `clowder-server doctor --json`
      const doc = await deployIpc.invoke(
        "clowder:vpsDeploy:doctor",
        { target, installRoot: root, listen, extraPath: stubsDir, json: true },
        { sender: fakeSender },
      );
      assert.equal(doc.ok, true, JSON.stringify(doc));
      assert.equal(doc.installed, true);
      assert.equal(doc.version, TEST_VERSION);
      assert.equal(doc.domain, SANDBOX_SSLIP_DOMAIN);
      assert.equal(doc.setupCodeReady, true);
      assert.ok(Array.isArray(doc.checks) && doc.checks.length >= 4, `expected doctor checks, got ${JSON.stringify(doc)}`);
      assert.ok((doc.summary?.ok ?? 0) >= 3, `expected >= 3 passing doctor checks, got ${JSON.stringify(doc.summary)}`);
      // Database + local service checks on real Go clowder-server must be OK
      const dbCheck = doc.checks.find((c) => c.check === "база" || /db|баз/i.test(c.check));
      const svcCheck = doc.checks.find((c) => c.check === "служба" || /service|служб/i.test(c.check));
      assert.equal(dbCheck?.level, "ok", `doctor db check failed: ${JSON.stringify(dbCheck)}`);
      assert.equal(svcCheck?.level, "ok", `doctor service check failed: ${JSON.stringify(svcCheck)}`);
      // Verify schema v7 reported by real Go clowder-server status --json
      const binStatusJson = JSON.parse(
        execFileSync(
          path.join(root, "opt/clowder/bin/clowder-server"),
          ["status", "--json"],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              CLOWDER_DATA: path.join(root, "var/lib/clowder"),
              CLOWDER_LISTEN: listen,
              CLOWDER_URL: `https://${SANDBOX_SSLIP_DOMAIN}`,
            },
          },
        ),
      );
      assert.equal(binStatusJson.version, TEST_VERSION);
      assert.equal(binStatusJson.schemaVersion, 7, `expected schema v7, got ${JSON.stringify(binStatusJson)}`);
    });

    // -------------------------------------------------------------------------
    // Part 2: Connect REAL clowderServer bridge to live Go clowder-server
    // -------------------------------------------------------------------------

    const profilesDir = path.join(tmpRoot, "bridge-profiles");
    fs.mkdirSync(profilesDir, { recursive: true, mode: 0o700 });
    const alice = createServerProfile("alice", profilesDir);
    const bob = createServerProfile("bob", profilesDir);
    const carol = createServerProfile("carol", profilesDir);
    const dave = createServerProfile("dave", profilesDir);

    let aliceServerId;
    let bobServerId;
    let carolServerId;
    let daveServerId;
    let projectId;

    await runCheck("6. Connect real clowderServer bridge to live Go server using vpsDeploy setupCode", async () => {
      const regAlice = await alice.call("register", {
        url: localServerUrl,
        setupCode: deployRes1.setupCode,
        username: "alice",
        displayName: "Alice Lead",
        password: "AliceStrongPassword!2026",
        deviceName: "alice-e2e",
      });
      assert.equal(regAlice.ok, true, JSON.stringify(regAlice));
      assert.equal(regAlice.account.username, "alice");
      assert.equal(regAlice.account.serverRole, "admin");
      aliceServerId = regAlice.account.serverId;

      const created = await alice.call("projectCreate", {
        serverId: aliceServerId,
        name: "VPS E2E Team",
        spaceId: "p222222222222222",
      });
      assert.equal(created.ok, true, JSON.stringify(created));
      assert.equal(created.project.role, "owner");
      assert.equal(created.project.keyVersion, 1);
      projectId = created.project.projectId;

      // Invite bob (editor), carol (editor), dave (viewer)
      const invBob = await alice.call("inviteCreate", { serverId: aliceServerId, projectId, role: "editor" });
      assert.equal(invBob.ok, true, JSON.stringify(invBob));
      const regBob = await bob.call("register", {
        code: invBob.code,
        username: "bob",
        displayName: "Bob Editor",
        password: "BobStrongPassword!2026",
        deviceName: "bob-e2e",
      });
      assert.equal(regBob.ok, true, JSON.stringify(regBob));
      bobServerId = regBob.account.serverId;

      const invCarol = await alice.call("inviteCreate", { serverId: aliceServerId, projectId, role: "editor" });
      assert.equal(invCarol.ok, true, JSON.stringify(invCarol));
      const regCarol = await carol.call("register", {
        code: invCarol.code,
        username: "carol",
        displayName: "Carol Editor",
        password: "CarolStrongPassword!2026",
        deviceName: "carol-e2e",
      });
      assert.equal(regCarol.ok, true, JSON.stringify(regCarol));
      carolServerId = regCarol.account.serverId;

      const invDave = await alice.call("inviteCreate", { serverId: aliceServerId, projectId, role: "viewer" });
      assert.equal(invDave.ok, true, JSON.stringify(invDave));
      const regDave = await dave.call("register", {
        code: invDave.code,
        username: "dave",
        displayName: "Dave Viewer",
        password: "DaveStrongPassword!2026",
        deviceName: "dave-e2e",
      });
      assert.equal(regDave.ok, true, JSON.stringify(regDave));
      daveServerId = regDave.account.serverId;
    });

    // 7. 256 KiB category item write + pull/decrypt roundtrip + oversize rejection
    await runCheck("7. 256 KiB category item E2E write, pull/decrypt roundtrip, and >256 KiB rejection", async () => {
      // Construct an item whose JSON plaintext envelope is ~255.8 KiB (right at the 256 KiB ceiling)
      const snippetKey = "big-runbook-256k";
      const overhead = Buffer.byteLength(
        JSON.stringify({ v: 1, kind: "snippets", key: snippetKey, data: { id: snippetKey, label: "Large Runbook", command: "" } }),
        "utf8",
      );
      const targetCommandBytes = 256 * 1024 - overhead - 16; // 262,128 bytes total plaintext
      const largeCommand = "A".repeat(targetCommandBytes);
      const largeItem = {
        id: snippetKey,
        label: "Large Runbook",
        command: largeCommand,
      };
      const exactPlainBytes = Buffer.byteLength(
        JSON.stringify({ v: 1, kind: "snippets", key: snippetKey, data: largeItem }),
        "utf8",
      );
      assert.ok(exactPlainBytes > 255 * 1024 && exactPlainBytes <= 256 * 1024, `unexpected size: ${exactPlainBytes}`);

      const pushBig = await alice.call("projectPush", {
        serverId: aliceServerId,
        projectId,
        ops: [{ op: "put", kind: "snippets", key: snippetKey, baseRevision: 0, data: largeItem }],
      });
      assert.equal(pushBig.ok, true, JSON.stringify(pushBig));
      assert.equal(pushBig.results[0].revision, 1);

      // Bob pulls & decrypts the 256 KiB item intact
      const bobPull = await bob.call("projectPull", { serverId: bobServerId, projectId, since: 0 });
      assert.equal(bobPull.ok, true, JSON.stringify(bobPull));
      const fetched = bobPull.items.find((i) => i.key === snippetKey);
      assert.ok(fetched, "bob did not receive 256 KiB item");
      assert.equal(fetched.data.command.length, targetCommandBytes);
      assert.equal(fetched.data.command, largeCommand);

      // Item strictly above 256 KiB is rejected cleanly without corrupting server state
      const tooBigPush = await alice.call("projectPush", {
        serverId: aliceServerId,
        projectId,
        ops: [{
          op: "put",
          kind: "snippets",
          key: "too-big-item",
          baseRevision: 0,
          data: { id: "too-big-item", label: "Too Big", command: "X".repeat(256 * 1024 + 128) },
        }],
      });
      assert.equal(tooBigPush.ok, false);
      assert.equal(tooBigPush.error.code, "item_too_large");
    });

    // 8. B6 GET /revisions/{rev} + POST /restore roundtrip on live Go clowder-server
    await runCheck("8. B6 GET /v1/projects/{p}/items/{id}/revisions/{rev} + POST .../restore roundtrip", async () => {
      const hostId = "prod-web-b6";
      const secretV1 = "B6-SECRET-PASS-REV1-ALPHA";
      const secretV2 = "B6-SECRET-PASS-REV2-OMEGA";
      const hostV1 = { id: hostId, label: "Prod Web", hostname: "10.20.1.1", port: 22, username: "deploy", password: secretV1 };
      const hostV2 = { id: hostId, label: "Prod Web", hostname: "10.20.9.9", port: 22, username: "deploy", password: secretV2 };

      const push1 = await alice.call("projectPush", {
        serverId: aliceServerId,
        projectId,
        ops: [{ op: "put", kind: "hosts", key: hostId, baseRevision: 0, data: hostV1 }],
      });
      assert.equal(push1.ok, true, JSON.stringify(push1));
      assert.equal(push1.results[0].revision, 1);

      const push2 = await bob.call("projectPush", {
        serverId: bobServerId,
        projectId,
        ops: [{ op: "put", kind: "hosts", key: hostId, baseRevision: 1, data: hostV2 }],
      });
      assert.equal(push2.ok, true, JSON.stringify(push2));
      assert.equal(push2.results[0].revision, 2);

      // Fetch rev 1 & rev 2 directly from live Go server's B6 GET /revisions/{rev} endpoint
      const aliceSession = alice.store.loadSession(aliceServerId);
      const daveSession = dave.store.loadSession(daveServerId);
      assert.ok(aliceSession?.token && daveSession?.token);

      const rev1 = await rawHttpJson(localServerUrl, "GET", `/v1/projects/${projectId}/items/${hostId}/revisions/1`, aliceSession.token);
      assert.equal(rev1.status, 200, rev1.rawText);
      assert.equal(rev1.json.itemId, hostId);
      assert.equal(rev1.json.revision, 1);
      assert.equal(rev1.json.keyVersion, 1);
      assert.ok(typeof rev1.json.ciphertext === "string" && rev1.json.ciphertext.length > 0);
      assert.equal(rev1.rawText.includes(secretV1), false, "plaintext password leaked in rev1");
      assert.equal(rev1.rawText.includes("10.20.1.1"), false, "plaintext IP leaked in rev1");

      const rev2 = await rawHttpJson(localServerUrl, "GET", `/v1/projects/${projectId}/items/${hostId}/revisions/2`, aliceSession.token);
      assert.equal(rev2.status, 200, rev2.rawText);
      assert.equal(rev2.json.revision, 2);
      assert.equal(rev2.rawText.includes(secretV2), false, "plaintext password leaked in rev2");

      // Open Alice's project key locally using the real project module, decrypt rev 1, and re-seal for rev 3 restore
      const openedAlice = await serverProject.openProject({
        session: aliceSession,
        projectId,
        accountKeys: async () => {
          const view = await rawHttpJson(localServerUrl, "GET", "/v1/account", aliceSession.token);
          assert.equal(view.status, 200);
          return require(path.join(REPO_ROOT, "electron/bridges/clowderServer/account.cjs")).openAccountView(
            view.json,
            aliceSession.accountKey,
          );
        },
      });
      const v1Key = openedAlice.keys.get(1);
      assert.ok(v1Key, "alice missing v1 project key");
      const decryptedRev1Buf = serverCrypto.openItem({
        projectKey: v1Key,
        projectId,
        itemId: hostId,
        revision: 1,
        keyVersion: 1,
        ciphertext: serverCrypto.fromB64u(rev1.json.ciphertext),
      });
      const decryptedRev1 = JSON.parse(decryptedRev1Buf.toString("utf8"));
      assert.equal(decryptedRev1.data.hostname, "10.20.1.1");
      assert.equal(decryptedRev1.data.password, secretV1);

      const restoredCiphertext = serverCrypto.b64u(
        serverCrypto.sealItem({
          projectKey: v1Key,
          projectId,
          itemId: hostId,
          revision: 3,
          keyVersion: 1,
          plaintext: decryptedRev1Buf,
        }),
      );

      // Viewer (dave) must be refused on POST .../restore (403 forbidden_role)
      const viewerRestore = await rawHttpJson(
        localServerUrl,
        "POST",
        `/v1/projects/${projectId}/items/${hostId}/restore`,
        daveSession.token,
        { keyVersion: 1, baseRevision: 2, restoredFrom: 1, ciphertext: restoredCiphertext },
      );
      assert.equal(viewerRestore.status, 403, viewerRestore.rawText);
      assert.equal(viewerRestore.json?.error, "forbidden_role");

      // Owner (alice) restores rev 1 -> creates rev 3 with restoredFrom: 1
      const restoreRes = await rawHttpJson(
        localServerUrl,
        "POST",
        `/v1/projects/${projectId}/items/${hostId}/restore`,
        aliceSession.token,
        { keyVersion: 1, baseRevision: 2, restoredFrom: 1, ciphertext: restoredCiphertext },
      );
      assert.equal(restoreRes.status, 200, restoreRes.rawText);
      assert.equal(restoreRes.json.itemId, hostId);
      assert.equal(restoreRes.json.revision, 3);
      assert.equal(restoreRes.json.restoredFrom, 1);

      // GET .../revisions/3 records restoredFrom=1
      const rev3 = await rawHttpJson(localServerUrl, "GET", `/v1/projects/${projectId}/items/${hostId}/revisions/3`, aliceSession.token);
      assert.equal(rev3.status, 200, rev3.rawText);
      assert.equal(rev3.json.restoredFrom, 1);

      // Real clowderServer bridge pull on Bob decrypts restored revision 3 cleanly back to rev 1 data!
      const bobPullAfterRestore = await bob.call("projectPull", { serverId: bobServerId, projectId, since: 0 });
      assert.equal(bobPullAfterRestore.ok, true, JSON.stringify(bobPullAfterRestore));
      const restoredHost = bobPullAfterRestore.items.find((i) => i.key === hostId);
      assert.ok(restoredHost, "bob missing restored host");
      assert.equal(restoredHost.revision, 3);
      assert.equal(restoredHost.data.hostname, "10.20.1.1");
      assert.equal(restoredHost.data.password, secretV1);
    });

    // 9. Schema v7 Risk 3 last-key-owner guard (409 last_owner) — sequential + simultaneous race
    await runCheck("9. Schema v7 Risk 3 last-key-owner guard (409 last_owner) sequential & concurrent departures", async () => {
      const aliceSession = alice.store.loadSession(aliceServerId);
      const bobSession = bob.store.loadSession(bobServerId);
      const carolSession = carol.store.loadSession(carolServerId);

      // Promote carol to role=owner WITHOUT rotating her into the key -> carol has keyOwner=false
      const promoteCarol = await rawHttpJson(
        localServerUrl,
        "PATCH",
        `/v1/projects/${projectId}/members/${carolSession.accountId}`,
        aliceSession.token,
        { role: "owner" },
      );
      assert.equal(promoteCarol.status, 204, promoteCarol.rawText);

      const memView = await rawHttpJson(localServerUrl, "GET", `/v1/projects/${projectId}/members`, aliceSession.token);
      assert.equal(memView.status, 200, memView.rawText);
      const byAcc = new Map(memView.json.members.map((m) => [m.accountId, m]));
      assert.equal(byAcc.get(aliceSession.accountId)?.keyOwner, true);
      assert.equal(byAcc.get(carolSession.accountId)?.keyOwner, false);

      // Direct HTTP leave by sole key-owner Alice must fail with 409 last_owner (reason: last_key_owner)
      const soloLeaveHttp = await rawHttpJson(
        localServerUrl,
        "DELETE",
        `/v1/projects/${projectId}/members/${aliceSession.accountId}`,
        aliceSession.token,
      );
      assert.equal(soloLeaveHttp.status, 409, soloLeaveHttp.rawText);
      assert.equal(soloLeaveHttp.json?.error, "last_owner");
      assert.equal(soloLeaveHttp.json?.reason, "last_key_owner");

      // Bridge-level clowder:server:leave also refuses with last_key_owner
      const soloLeaveBridge = await alice.call("leave", { serverId: aliceServerId, projectId });
      assert.equal(soloLeaveBridge.ok, false);
      assert.equal(soloLeaveBridge.error.code, "last_key_owner");

      // Demote carol back to editor BEFORE promoting Bob + rotating v1 -> v2 so ONLY alice & bob become v2 key-owners
      const demoteCarol = await rawHttpJson(
        localServerUrl,
        "PATCH",
        `/v1/projects/${projectId}/members/${carolSession.accountId}`,
        aliceSession.token,
        { role: "editor" },
      );
      assert.equal(demoteCarol.status, 204, demoteCarol.rawText);

      // Now Alice promotes Bob to owner AND rotates key v1 -> v2 via real clowder:server:memberRole
      const membersBefore = await alice.call("members", { serverId: aliceServerId, projectId, fresh: true });
      assert.equal(membersBefore.ok, true, JSON.stringify(membersBefore));
      const confirmed = membersBefore.members
        .filter((m) => !m.me && m.bound)
        .map((m) => ({ accountId: m.accountId, fingerprint: m.fingerprint }));
      assert.ok(confirmed.length >= 2, `expected bound recipients, got ${JSON.stringify(membersBefore.members)}`);

      const promoteBob = await alice.call("memberRole", {
        serverId: aliceServerId,
        projectId,
        accountId: bobSession.accountId,
        role: "owner",
        confirmed,
      });
      assert.equal(promoteBob.ok, true, JSON.stringify(promoteBob));
      assert.equal(promoteBob.rotated?.keyVersion, 2, JSON.stringify(promoteBob));

      // Bob opens project so he unwraps & self-wraps key v2 (making alice & bob the ONLY 2 active key-owners on v2)
      const bobOpenV2 = await bob.call("projectOpen", { serverId: bobServerId, projectId });
      assert.equal(bobOpenV2.ok, true, JSON.stringify(bobOpenV2));
      assert.equal(bobOpenV2.project.keyVersion, 2);

      // Re-promote carol to role=owner WITHOUT rotating -> carol is an unrotated owner (keyOwner=false on v2)
      const rePromoteCarol = await rawHttpJson(
        localServerUrl,
        "PATCH",
        `/v1/projects/${projectId}/members/${carolSession.accountId}`,
        aliceSession.token,
        { role: "owner" },
      );
      assert.equal(rePromoteCarol.status, 204, rePromoteCarol.rawText);
      const memV2 = await rawHttpJson(localServerUrl, "GET", `/v1/projects/${projectId}/members`, aliceSession.token);
      assert.equal(memV2.status, 200, memV2.rawText);
      const byAccV2 = new Map(memV2.json.members.map((m) => [m.accountId, m]));
      assert.equal(byAccV2.get(aliceSession.accountId)?.keyOwner, true);
      assert.equal(byAccV2.get(bobSession.accountId)?.keyOwner, true);
      assert.equal(byAccV2.get(carolSession.accountId)?.keyOwner, false);

      // Fire simultaneous concurrent leaves for Alice and Bob against live Go server!
      // SQLite BEGIN IMMEDIATE serializes them and unrotated owner Carol does NOT satisfy the guard:
      // EXACTLY 1 succeeds (204) and 1 gets 409 last_owner (reason: last_key_owner)!
      const [leaveA, leaveB] = await Promise.all([
        rawHttpJson(localServerUrl, "DELETE", `/v1/projects/${projectId}/members/${aliceSession.accountId}`, aliceSession.token),
        rawHttpJson(localServerUrl, "DELETE", `/v1/projects/${projectId}/members/${bobSession.accountId}`, bobSession.token),
      ]);
      const statuses = [leaveA.status, leaveB.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [204, 409], `expected [204, 409] under simultaneous departure, got ${JSON.stringify([leaveA, leaveB])}`);
      const rejected = leaveA.status === 409 ? leaveA : leaveB;
      assert.equal(rejected.json?.error, "last_owner", rejected.rawText);
      assert.equal(rejected.json?.reason, "last_key_owner", rejected.rawText);
    });

    console.log(`\nALL VPS E2E CHECKS PASSED (${passed}/${passed + failed}).`);
  } finally {
    if (sandboxRoot) {
      const pidFile = path.join(sandboxRoot, "run/clowder-server.pid");
      try {
        const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
        if (Number.isInteger(pid) && pid > 1) process.kill(pid, "SIGTERM");
      } catch {
        // process already stopped
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`\nVPS E2E SUITE FAILED (${passed} passed, ${failed} failed):`, err?.message || err);
  process.exit(1);
});

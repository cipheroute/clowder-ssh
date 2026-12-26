"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");

const steps = require("./sshDeploySteps.cjs");
const {
  createVpsDeployer,
  openClowderSshSession,
  resolveLatestServerReleaseUrl,
  readInstallScriptFile,
  DEFAULT_INSTALL_SCRIPT_PATH,
  DEFAULT_RELEASE_API_URL,
  DEFAULT_RELEASE_URL,
} = require("./sshDeploy.cjs");
const deployBridge = require("./sshDeployBridge.cjs");

const SAMPLE_SETUP_CODE = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const makePasteCode = (url, code = SAMPLE_SETUP_CODE) =>
  "clowder:setup:1:" + Buffer.from(JSON.stringify({ url, code })).toString("base64url");

function samplePreflightStdout({
  uid = "0",
  user = "root",
  sudo = "/usr/bin/sudo",
  sudoNoPass = "yes",
  archUname = "x86_64",
  archDpkg = "amd64",
  systemd = "yes",
  publicIp = "203.0.113.10",
  osRelease = 'ID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n',
  installedBin = "no",
  installedVersion = "",
  installState = "",
  serverEnv = "",
  serviceActive = "inactive",
  caddyActive = "inactive",
  keptScript = "no",
  port80 = "",
  port443 = "",
  port8787 = "",
  diskFreeMb = "20480",
  memTotalMb = "2048",
} = {}) {
  return [
    "Welcome to Ubuntu!",
    steps.PREFLIGHT_BEGIN,
    `UID=${uid}`,
    `USER=${user}`,
    `SUDO=${sudo}`,
    `SUDO_NOPASS=${sudoNoPass}`,
    `ARCH_UNAME=${archUname}`,
    `ARCH_DPKG=${archDpkg}`,
    `SYSTEMD=${systemd}`,
    `PUBLIC_IP=${publicIp}`,
    `HOSTNAME_IPS=${publicIp}`,
    `DISK_FREE_MB=${diskFreeMb}`,
    `MEM_TOTAL_MB=${memTotalMb}`,
    `INSTALLED_BIN=${installedBin}`,
    `INSTALLED_VERSION=${installedVersion}`,
    `KEPT_SCRIPT=${keptScript}`,
    `SERVICE_ACTIVE=${serviceActive}`,
    `CADDY_ACTIVE=${caddyActive}`,
    "SECTION:OS_RELEASE",
    osRelease,
    "SECTION:INSTALL_STATE",
    installState,
    "SECTION:SERVER_ENV",
    serverEnv,
    "SECTION:PORT_80",
    port80,
    "SECTION:PORT_443",
    port443,
    "SECTION:PORT_8787",
    port8787,
    steps.PREFLIGHT_END,
  ].join("\n");
}

function makeMockFetch({
  version = "0.5.0",
  instanceId = "0123456789abcdef0123456789abcdef",
  releases = [
    {
      tag_name: "v2.1.0",
      draft: false,
      prerelease: false,
      published_at: "2026-04-02T00:00:00Z",
      assets: [{ name: "Clowder-2.1.0-linux-x64.AppImage" }],
    },
    {
      tag_name: "server-v0.5.0",
      draft: false,
      prerelease: false,
      published_at: "2026-04-01T00:00:00Z",
      assets: [{ name: "clowder-server-linux-amd64" }, { name: "SHA256SUMS" }, { name: "SHA256SUMS.sig" }],
    },
  ],
} = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    const str = String(url);
    calls.push(str);
    if (str === DEFAULT_RELEASE_API_URL || str.includes("/repos/cipheroute/clowder-ssh/releases")) {
      return new Response(JSON.stringify(releases), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (str.endsWith("/v1/info")) {
      return new Response(JSON.stringify({
        name: "clowder-server",
        version,
        apiVersion: 1,
        minClient: "1.0.0",
        instanceId,
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, calls };
}

// ---------------------------------------------------------------------------
// 1. Domain validation & sslip auto-domain builder
// ---------------------------------------------------------------------------

test("buildSslipDomain converts public IPv4 to dashed sslip.io and rejects private/loopback/reserved IPs", () => {
  assert.equal(steps.buildSslipDomain("203.0.113.10"), "203-0-113-10.sslip.io");
  assert.equal(steps.buildSslipDomain("8.8.8.8"), "8-8-8-8.sslip.io");
  assert.equal(steps.buildSslipDomain("198.51.100.42"), "198-51-100-42.sslip.io");

  const blocked = [
    ["127.0.0.1", "loopback"],
    ["127.255.255.254", "loopback"],
    ["10.0.0.1", "private_rfc1918"],
    ["172.16.0.1", "private_rfc1918"],
    ["172.31.255.254", "private_rfc1918"],
    ["192.168.1.10", "private_rfc1918"],
    ["169.254.169.254", "link_local"],
    ["100.64.0.5", "cgnat"],
    ["0.0.0.0", "unspecified"],
    ["224.0.0.1", "multicast"],
    ["255.255.255.255", "reserved"],
  ];
  for (const [ip, reason] of blocked) {
    assert.throws(
      () => steps.buildSslipDomain(ip),
      (err) => err.code === "private_ip_sslip" && err.details === reason && /Let's Encrypt|public IPv4/i.test(err.message),
      `expected ${ip} (${reason}) to be rejected`,
    );
  }

  for (const bad of ["not-an-ip", "999.1.1.1", "01.2.3.4", "203.0.113.10;id", "::1", ""]) {
    assert.throws(() => steps.buildSslipDomain(bad), (err) => err.code === "domain_invalid", `bad: ${bad}`);
  }
});

test("validateDomain accepts valid RFC hostnames and rejects local/IP/malformed domains", () => {
  assert.equal(steps.validateDomain("Clowder.Example.COM"), "clowder.example.com");
  assert.equal(steps.validateDomain("sub-1.sync.company.io"), "sub-1.sync.company.io");
  assert.equal(steps.validateDomain("203-0-113-10.sslip.io"), "203-0-113-10.sslip.io");

  for (const bad of [
    "",
    "singlelabel",
    "203.0.113.10",
    "localhost",
    "app.localhost",
    "server.local",
    "sync.internal",
    "-leading.example.com",
    "trailing-.example.com",
    "double..dot.com",
    ".leading.dot.com",
    "trailing.dot.com.",
    "a.123",
    "a".repeat(64) + ".example.com",
    "a.".repeat(130) + "com",
  ]) {
    assert.throws(() => steps.validateDomain(bad), (err) => err.code === "domain_invalid", `bad domain: ${bad}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Shell injection rejection
// ---------------------------------------------------------------------------

test("strict validators reject shell injection payloads across domain, email, paths, URLs, and SSH targets", () => {
  const domainInjections = [
    "a.com; rm -rf /",
    "$(whoami).example.com",
    "`id`.example.com",
    "a.com\nreboot",
    "a.com' --binary /tmp/evil",
    "a.com|cat /etc/shadow",
    "a.com&id",
    "a.com\0.example.com",
  ];
  for (const payload of domainInjections) {
    assert.throws(() => steps.validateDomain(payload), (err) => err.code === "domain_invalid", payload);
  }

  const emailInjections = [
    "ops@example.com;id",
    "ops@example.com`whoami`",
    "ops@example.com{bad}",
    "ops@example.com\nfoo",
    "ops$(id)@example.com",
    "ops@example.com 'quoted'",
    "ops@example.com|ls",
  ];
  for (const payload of emailInjections) {
    assert.throws(() => steps.validateEmail(payload), (err) => err.code === "bad_input", payload);
  }
  assert.equal(steps.validateEmail("ops+clowder@example.com"), "ops+clowder@example.com");
  assert.equal(steps.validateEmail(""), "");

  const pathInjections = [
    "relative/path.sh",
    "/tmp/x;rm -rf /",
    "/tmp/../etc/passwd",
    "/tmp/$(id).sh",
    "/tmp/`id`.sh",
    "/tmp/a b.sh",
    "/tmp/a'b.sh",
    "/tmp/a\nb.sh",
    "/tmp/a\0b.sh",
  ];
  for (const payload of pathInjections) {
    assert.throws(() => steps.validateSafePath(payload), (err) => err.code === "bad_input", payload);
  }

  const urlInjections = [
    "http://evil.example.com/release",
    "https://user:pass@example.com/release",
    "https://example.com/rel;curl evil",
    "https://example.com/rel$(id)",
    "https://example.com/rel' --foo",
    "https://example.com/rel\nid",
  ];
  for (const payload of urlInjections) {
    assert.throws(() => steps.validateReleaseUrl(payload), (err) => err.code === "bad_input", payload);
  }

  assert.throws(() => steps.validateSshTarget({ host: "1.2.3.4;id", username: "root" }), (err) => err.code === "bad_input");
  assert.throws(() => steps.validateSshTarget({ host: "203.0.113.10", username: "root;id" }), (err) => err.code === "bad_input");
  assert.throws(() => steps.validateSshTarget({ host: "203.0.113.10", username: "root", port: 99999 }), (err) => err.code === "bad_input");
  assert.throws(() => steps.quoteShellArg("abc\0def"), (err) => err.code === "bad_input");
  assert.equal(steps.quoteShellArg("it's safe"), "'it'\\''s safe'");
});

// ---------------------------------------------------------------------------
// 3. Preflight parser (Wave 0 VpsDeployPreflightInfo contract)
// ---------------------------------------------------------------------------

test("parsePreflightOutput detects supported OS/arch and reports unsupported OS, missing sudo, and busy ports", () => {
  // Supported Ubuntu 24.04 amd64
  const ok = steps.parsePreflightOutput(samplePreflightStdout());
  assert.equal(ok.reachable, true);
  assert.equal(ok.osId, "ubuntu");
  assert.equal(ok.osVersion, "24.04");
  assert.equal(ok.osSupported, true);
  assert.equal(ok.arch, "amd64");
  assert.equal(ok.archSupported, true);
  assert.equal(ok.hasSystemd, true);
  assert.equal(ok.isRoot, true);
  assert.equal(ok.suggestedSslipDomain, "203-0-113-10.sslip.io");
  assert.equal(ok.alreadyInstalled, false);
  assert.deepEqual(ok.blockers, []);

  // Supported Debian 12 arm64
  const debArm = steps.parsePreflightOutput(samplePreflightStdout({
    archUname: "aarch64",
    archDpkg: "arm64",
    osRelease: 'ID=debian\nVERSION_ID="12"\nPRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n',
  }));
  assert.equal(debArm.osSupported, true);
  assert.equal(debArm.arch, "arm64");
  assert.deepEqual(debArm.blockers, []);

  // Unsupported OS (Alpine)
  const alpine = steps.parsePreflightOutput(samplePreflightStdout({
    osRelease: 'ID=alpine\nVERSION_ID=3.19\nPRETTY_NAME="Alpine Linux v3.19"\n',
  }));
  assert.equal(alpine.osSupported, false);
  assert.ok(alpine.blockers.some((e) => e.code === "unsupported_os"));

  // Unsupported OS (Ubuntu 20.04)
  const oldUbuntu = steps.parsePreflightOutput(samplePreflightStdout({
    osRelease: 'ID=ubuntu\nVERSION_ID="20.04"\nPRETTY_NAME="Ubuntu 20.04 LTS"\n',
  }));
  assert.ok(oldUbuntu.blockers.some((e) => e.code === "unsupported_os"));

  // Missing sudo (non-root without sudo)
  const noSudo = steps.parsePreflightOutput(samplePreflightStdout({
    uid: "1000",
    user: "deploy",
    sudo: "",
    sudoNoPass: "no",
  }));
  assert.equal(noSudo.hasSudo, false);
  assert.ok(noSudo.blockers.some((e) => e.code === "no_sudo"));

  // Sudo requiring password: blocker without password, ok with password
  const sudoNeedsPw = steps.parsePreflightOutput(samplePreflightStdout({
    uid: "1000",
    user: "deploy",
    sudo: "/usr/bin/sudo",
    sudoNoPass: "no",
  }), { hasSudoPassword: false });
  assert.equal(sudoNeedsPw.sudoRequiresPassword, true);
  assert.ok(sudoNeedsPw.blockers.some((e) => e.code === "no_sudo"));

  const sudoWithPw = steps.parsePreflightOutput(samplePreflightStdout({
    uid: "1000",
    user: "deploy",
    sudo: "/usr/bin/sudo",
    sudoNoPass: "no",
  }), { hasSudoPassword: true });
  assert.equal(sudoWithPw.sudoRequiresPassword, true);
  assert.deepEqual(sudoWithPw.blockers, []);

  // Port 443 busy by nginx
  const port443Busy = steps.parsePreflightOutput(samplePreflightStdout({
    port443: 'LISTEN 0 511 0.0.0.0:443 0.0.0.0:* users:(("nginx",pid=1234,fd=6))',
  }));
  assert.equal(port443Busy.ports.https443.inUse, true);
  assert.equal(port443Busy.ports.https443.process, "nginx");
  assert.ok(port443Busy.blockers.some((e) => e.code === "port_in_use" && /443/.test(e.message)));

  // Port 80/443 held by Caddy is allowed (inUse reported cleanly, zero blockers)
  const caddyPorts = steps.parsePreflightOutput(samplePreflightStdout({
    port80: 'LISTEN 0 4096 *:80 *:* users:(("caddy",pid=42,fd=7))',
    port443: 'LISTEN 0 4096 *:443 *:* users:(("caddy",pid=42,fd=8))',
  }));
  assert.equal(caddyPorts.ports.http80.inUse, true);
  assert.equal(caddyPorts.ports.http80.process, "caddy");
  assert.equal(caddyPorts.ports.https443.process, "caddy");
  assert.deepEqual(caddyPorts.blockers, []);
});

// ---------------------------------------------------------------------------
// 4. Progress parser (VpsDeployEvent contract) & secret redaction
// ---------------------------------------------------------------------------

test("progress parser emits VpsDeployEvent for [CLOWDER_STEP:...] and legacy markers while redacting all secrets", () => {
  const sshPw = "SuperSecretSshPass!99";
  const sudoPw = "SudoRootSecret#42";
  const fakeKey = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAA=\n-----END OPENSSH PRIVATE KEY-----";
  const setupPaste = makePasteCode("https://203-0-113-10.sslip.io");

  const parser = steps.createProgressParser({
    deployId: "dep-1",
    secrets: [sshPw, sudoPw, fakeKey],
  });

  const chunks = [
    "[CLOWDER_STEP:preflight] Checking host\n",
    `[sudo] password for alice: echo password=${sshPw}\n`,
    "[CLOWDER_STEP:install] Installing packages\n",
    `Leaked sudo ${sudoPw} and key ${fakeKey}\n`,
    "[CLOWDER_STEP:https] Provisioning TLS\n",
    `Token Bearer abcdef123456 and setup ${setupPaste}\n`,
    "CLOWDER_S3_SECRET_ACCESS_KEY=my-b2-secret-key\n",
    "[CLOWDER_STEP:ready] Server ready\n",
  ];

  const events = [];
  for (const ch of chunks) {
    events.push(...parser.push(ch));
  }
  events.push(...parser.flush());

  const emittedSteps = events.map((e) => e.step);
  assert.ok(emittedSteps.includes("preflight"));
  assert.ok(emittedSteps.includes("install"));
  assert.ok(emittedSteps.includes("https"));
  assert.ok(emittedSteps.includes("ready"));
  assert.ok(events.every((e) => ["pending", "running", "completed", "skipped", "failed"].includes(e.state)));
  assert.equal(events[events.length - 1].step, "ready");
  assert.equal(events[events.length - 1].state, "completed");
  assert.equal(events[events.length - 1].progress, 100);

  const serialized = JSON.stringify(events);
  for (const leaked of [sshPw, sudoPw, "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAA=", setupPaste, SAMPLE_SETUP_CODE, "abcdef123456", "my-b2-secret-key"]) {
    assert.equal(serialized.includes(leaked), false, `secret leaked in progress events: ${leaked}`);
  }
  assert.ok(serialized.includes("[REDACTED_SETUP_CODE]"));
  assert.ok(serialized.includes("[REDACTED]"));
});

test("CE-5 regression: multi-line PEM keys with short trailing lines (4-11 chars) and uncatalogued PEM blocks never leak through progress parser or redactSecrets", () => {
  // Exact minimal counterexample from prop-verifier S3b (8-char trailing line + 4-char base64 tail)
  const pemWithShortTail = [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "AAAA1111222233334444",
    "TAIL8888",
    "AA==",
    "-----END OPENSSH PRIVATE KEY-----",
  ].join("\n");

  // 1. Streamed line-by-line when PEM is registered in secrets
  const parserWithSecret = steps.createProgressParser({
    deployId: "dep-ce5-a",
    secrets: [pemWithShortTail],
  });
  const eventsA = [
    ...parserWithSecret.push("[CLOWDER_STEP:install] Starting\n"),
    ...parserWithSecret.push(pemWithShortTail + "\n"),
    ...parserWithSecret.push("Standalone leaked tail: TAIL8888 and AA==\n"),
    ...parserWithSecret.push("[CLOWDER_STEP:ready] Done\n"),
    ...parserWithSecret.flush(),
  ];
  const serializedA = JSON.stringify(eventsA);
  for (const fragment of ["AAAA1111222233334444", "TAIL8888", "AA==", "BEGIN OPENSSH PRIVATE KEY", "END OPENSSH PRIVATE KEY"]) {
    assert.equal(serializedA.includes(fragment), false, `PEM fragment leaked in eventsA: ${fragment}`);
  }
  assert.ok(serializedA.includes("[REDACTED_PRIVATE_KEY]"));
  assert.equal(eventsA[eventsA.length - 1].step, "ready");
  assert.equal(eventsA[eventsA.length - 1].state, "completed");

  // 2. Streamed line-by-line when PEM is NOT in secrets (uncatalogued private key in remote stdout)
  const uncataloguedPem = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "Proc-Type: 4,ENCRYPTED",
    "MIIEpAIBAAKCAQEA0123456789",
    "XY9=",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const parserNoSecret = steps.createProgressParser({ deployId: "dep-ce5-b", secrets: [] });
  const eventsB = [
    ...parserNoSecret.push("debug prefix " + uncataloguedPem + " trailing ok\n"),
    ...parserNoSecret.push("[CLOWDER_STEP:https] Still parsing after END\n"),
    ...parserNoSecret.flush(),
  ];
  const serializedB = JSON.stringify(eventsB);
  for (const fragment of ["Proc-Type", "MIIEpAIBAAKCAQEA0123456789", "XY9=", "BEGIN RSA PRIVATE KEY", "END RSA PRIVATE KEY"]) {
    assert.equal(serializedB.includes(fragment), false, `uncatalogued PEM fragment leaked in eventsB: ${fragment}`);
  }
  assert.ok(serializedB.includes("debug prefix [REDACTED_PRIVATE_KEY]"));
  assert.ok(serializedB.includes("trailing ok"));
  assert.ok(eventsB.some((e) => e.step === "https" && e.message === "Still parsing after END"));

  // 3. Direct redactSecrets call on standalone short PEM line when key is in extraSecrets
  assert.equal(steps.redactSecrets("echo TAIL8888", [pemWithShortTail]), "echo [REDACTED]");
  assert.equal(steps.redactSecrets("echo AA==", [pemWithShortTail]), "echo [REDACTED]");
});

// ---------------------------------------------------------------------------
// 5. Fresh VPS deploy (sslip auto-domain, custom domain, vault hostId, registerAccount)
// ---------------------------------------------------------------------------

test("fresh VPS deploy with sslip auto-domain runs full pipeline and redacts secrets", async () => {
  const executed = [];
  const serverUrl = "https://203-0-113-10.sslip.io";
  const paste = makePasteCode(serverUrl);
  const { fetchImpl, calls: fetchCalls } = makeMockFetch({ version: "0.4.2" });

  const deployer = createVpsDeployer({
    installScriptContent: "#!/usr/bin/env bash\n# supports --non-interactive --domain-auto-sslip\necho ok\n",
    fetchImpl,
    getTlsFingerprint: async () => "sha256:aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899",
    sshExecutor: async ({ command, stdin, onStdout }) => {
      executed.push({ command, stdin });
      if (command.includes(steps.PREFLIGHT_BEGIN)) {
        return { stdout: samplePreflightStdout(), stderr: "", code: 0 };
      }
      if (command.includes("base64 -d >")) {
        assert.ok(stdin && stdin.length > 10);
        return { stdout: "", stderr: "", code: 0 };
      }
      if (command.includes("install") && command.includes("--setup-code-file")) {
        assert.ok(command.includes("--domain '203-0-113-10.sslip.io'"));
        assert.ok(command.includes("--non-interactive"));
        assert.ok(command.includes("--release-url 'https://github.com/cipheroute/clowder-ssh/releases/download/server-v0.5.0'"));
        onStdout?.("[CLOWDER_STEP:preflight]\n[CLOWDER_STEP:install]\n==> Пакеты\n[CLOWDER_STEP:https]\nHTTPS работает: https://203-0-113-10.sslip.io\n[CLOWDER_STEP:ready]\n");
        return { stdout: "ok\n", stderr: "", code: 0 };
      }
      if (command.includes(steps.CODE_BEGIN)) {
        assert.ok(command.includes('rm -f -- "$f"'), "setup code file must be deleted right after read");
        return { stdout: `${steps.CODE_BEGIN}\n${paste}\n${steps.CODE_END}\n`, stderr: "", code: 0 };
      }
      if (command.startsWith("rm -rf --")) {
        return { stdout: "", stderr: "", code: 0 };
      }
      throw new Error(`Unexpected SSH command: ${command}`);
    },
  });

  const progress = [];
  const res = await deployer.deploy({
    target: {
      host: "203.0.113.10",
      port: 22,
      username: "root",
      authMethod: "password",
      password: "TopSecretRootPassword!123",
    },
    domainMode: "sslip",
  }, { onProgress: (e) => progress.push(e) });

  assert.equal(res.ok, true);
  assert.equal(res.alreadyInstalled, false);
  assert.equal(res.serverUrl, serverUrl);
  assert.equal(res.domain, "203-0-113-10.sslip.io");
  assert.equal(res.setupCode, SAMPLE_SETUP_CODE);
  assert.equal(res.version, "0.4.2");
  assert.equal(res.fingerprint, "sha256:aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899");
  assert.deepEqual(fetchCalls, [DEFAULT_RELEASE_API_URL, `${serverUrl}/v1/info`]);

  const stepOrder = [];
  for (const e of progress) {
    if (stepOrder[stepOrder.length - 1] !== e.step) stepOrder.push(e.step);
  }
  for (const required of ["preflight", "install", "https", "register", "ready"]) {
    assert.ok(stepOrder.includes(required), `missing step ${required} in ${JSON.stringify(stepOrder)}`);
  }

  assert.equal(JSON.stringify(progress).includes("TopSecretRootPassword!123"), false);
  assert.equal(JSON.stringify(progress).includes(SAMPLE_SETUP_CODE), false);
  assert.equal(JSON.stringify(progress).includes(paste), false);
  assert.ok(executed.some((e) => e.command.startsWith("rm -rf --")), "temp dirs cleaned in finally");
});

test("fresh VPS deploy with custom domain, email, vault hostId, sudo password via stdin, and optional registerAccount", async () => {
  const executed = [];
  const serverUrl = "https://sync.team.example.com";
  const paste = makePasteCode(serverUrl);
  const sudoPw = "AliceSudoSecret#77";
  const adminPw = "AdminAccountSecret#888";
  const { fetchImpl } = makeMockFetch({ version: "0.5.1" });
  const registeredCalls = [];

  const deployer = createVpsDeployer({
    installScriptContent: "#!/usr/bin/env bash\necho ok\n",
    fetchImpl,
    getTlsFingerprint: async () => null,
    resolveHost: async (hostId) => {
      assert.equal(hostId, "vault-host-42");
      return {
        hostname: "vps-eu-1.example.com",
        port: 2222,
        username: "alice",
        authMethod: "password",
        password: sudoPw,
      };
    },
    registerAccount: async (input) => {
      registeredCalls.push(input);
      return {
        serverId: "sabcdefghijklmno",
        accountId: "11112222333344445555666677778888",
        username: input.username,
        recoveryCode: "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GG",
      };
    },
    sshExecutor: async ({ target, command, stdin }) => {
      assert.equal(target.host, "vps-eu-1.example.com");
      assert.equal(target.port, 2222);
      assert.equal(command.includes(sudoPw), false, "sudo password leaked into command argv!");
      assert.equal(command.includes(adminPw), false, "admin password leaked into command argv!");
      executed.push({ command, stdin });
      if (command.includes(steps.PREFLIGHT_BEGIN)) {
        return {
          stdout: samplePreflightStdout({ uid: "1000", user: "alice", sudo: "/usr/bin/sudo", sudoNoPass: "no" }),
          stderr: "",
          code: 0,
        };
      }
      if (command.includes("base64 -d >")) {
        return { stdout: "", stderr: "", code: 0 };
      }
      if (command.includes("sudo -S -p ''") && command.includes("--domain") && command.includes("sync.team.example.com")) {
        assert.equal(stdin, `${sudoPw}\n`);
        assert.ok(command.includes("--email") && command.includes("ops@example.com"));
        return { stdout: "Готово: Clowder server 0.5.1 на https://sync.team.example.com\n", stderr: "", code: 0 };
      }
      if (command.includes("sudo -S -p ''") && command.includes(steps.CODE_BEGIN)) {
        assert.equal(stdin, `${sudoPw}\n`);
        return { stdout: `${steps.CODE_BEGIN}\n${paste}\n${steps.CODE_END}\n`, stderr: "", code: 0 };
      }
      if (command.includes("rm -rf --")) {
        return { stdout: "", stderr: "", code: 0 };
      }
      throw new Error(`Unexpected command: ${command}`);
    },
  });

  const res = await deployer.deploy({
    target: { mode: "vault_host", hostId: "vault-host-42" },
    domainMode: "custom",
    customDomain: "sync.team.example.com",
    email: "ops@example.com",
    registerAccount: {
      username: "alice",
      displayName: "Alice",
      password: adminPw,
      deviceName: "Laptop",
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.serverUrl, serverUrl);
  assert.equal(res.setupCode, SAMPLE_SETUP_CODE);
  assert.equal(res.fingerprint, "instance:0123456789abcdef0123456789abcdef");
  assert.deepEqual(res.registeredAccount, {
    serverId: "sabcdefghijklmno",
    accountId: "11112222333344445555666677778888",
    username: "alice",
    recoveryCode: "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GG",
  });
  assert.equal(registeredCalls.length, 1);
  assert.equal(registeredCalls[0].setupCode, SAMPLE_SETUP_CODE);
  assert.ok(executed.some((e) => e.command.startsWith("sudo -S -p ''")));
});

// ---------------------------------------------------------------------------
// 6. Already-installed VPS idempotency + status() & doctor() JSON / text
// ---------------------------------------------------------------------------

test("already-installed VPS deploy is idempotent, never runs install.sh install, and supports status/doctor", async () => {
  const serverUrl = "https://existing.example.com";
  const paste = makePasteCode(serverUrl);
  const commands = [];
  const { fetchImpl } = makeMockFetch({ version: "0.4.0" });

  const preflightExisting = samplePreflightStdout({
    installedBin: "yes",
    installedVersion: "0.4.0",
    keptScript: "yes",
    serviceActive: "active",
    caddyActive: "active",
    installState: `domain=existing.example.com\nurl=${serverUrl}\nversion=0.4.0\ninstall_incomplete=0\n`,
    port80: 'LISTEN 0 4096 *:80 *:* users:(("caddy",pid=9,fd=7))',
    port443: 'LISTEN 0 4096 *:443 *:* users:(("caddy",pid=9,fd=8))',
  });

  const deployer = createVpsDeployer({
    fetchImpl,
    getTlsFingerprint: async () => "sha256:1111",
    sshExecutor: async ({ command }) => {
      commands.push(command);
      if (command.includes(steps.PREFLIGHT_BEGIN)) {
        return { stdout: preflightExisting, stderr: "", code: 0 };
      }
      if (command.includes("setup-code --role")) {
        return { stdout: "", stderr: "", code: 0 };
      }
      if (command.includes(steps.CODE_BEGIN)) {
        return { stdout: `${steps.CODE_BEGIN}\n${paste}\n${steps.CODE_END}\n`, stderr: "", code: 0 };
      }
      if (command.includes("status --json")) {
        return {
          stdout: JSON.stringify({
            installed: true,
            installIncomplete: false,
            version: "0.4.0",
            domain: "existing.example.com",
            url: serverUrl,
            listen: "127.0.0.1:8787",
            healthy: true,
            localHealthy: true,
            httpsHealthy: true,
            serviceActive: true,
            caddyActive: true,
            setupCodeReady: true,
          }),
          stderr: "",
          code: 0,
        };
      }
      if (command.includes("doctor --json")) {
        return {
          stdout: JSON.stringify({
            installed: true,
            version: "0.4.0",
            domain: "existing.example.com",
            url: serverUrl,
            listen: "127.0.0.1:8787",
            healthy: true,
            setupCodeReady: true,
            summary: { ok: 3, warn: 0, fail: 0, skip: 1 },
            checks: [
              { check: "db", level: "ok", message: "ok" },
              { check: "https", level: "ok", message: "tls valid" },
              { check: "ufw", level: "ok", message: "80/443 open" },
              { check: "s3", level: "skip", message: "not configured" },
            ],
          }),
          stderr: "",
          code: 0,
        };
      }
      if (command.startsWith("rm -rf --")) {
        return { stdout: "", stderr: "", code: 0 };
      }
      throw new Error(`Unexpected command: ${command}`);
    },
  });

  const target = { host: "203.0.113.10", port: 22, username: "root", authMethod: "key", privateKey: "dummy" };
  const pre = await deployer.preflight(target);
  assert.equal(pre.ok, true);
  assert.equal(pre.alreadyInstalled, true);
  assert.equal(pre.existingVersion, "0.4.0");
  assert.equal(pre.existingDomain, "existing.example.com");
  assert.equal(pre.existingHealthy, true);

  const dep = await deployer.deploy({ target, domainMode: "sslip" });
  assert.equal(dep.ok, true);
  assert.equal(dep.alreadyInstalled, true);
  assert.equal(dep.serverUrl, serverUrl);
  assert.equal(dep.domain, "existing.example.com");
  assert.equal(dep.setupCode, SAMPLE_SETUP_CODE);
  assert.equal(dep.version, "0.4.0");
  assert.equal(commands.some((c) => c.includes("install.sh' install") || c.includes("base64 -d >")), false, "must NOT re-upload or run install.sh install");

  const st = await deployer.status(target);
  assert.equal(st.ok, true);
  assert.equal(st.installed, true);
  assert.equal(st.healthy, true);
  assert.equal(st.setupCodeReady, true);
  assert.equal(st.domain, "existing.example.com");
  assert.equal(st.url, serverUrl);

  const doc = await deployer.doctor(target);
  assert.equal(doc.ok, true);
  assert.equal(doc.healthy, true);
  assert.equal(doc.summary.ok, 3);
  assert.equal(doc.summary.skip, 1);
  assert.equal(doc.checks.length, 4);
});

test("parseStatusOutput and parseDoctorOutput fall back cleanly on legacy text outputs", () => {
  const legacyStatus = [
    "служба:        active",
    "caddy:         active, v2.11.7",
    'локально:      {"name":"clowder-server","version":"0.3.1","instanceId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}',
    "версия программы: 0.3.1",
    "instanceId:       aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  ].join("\n");
  const st = steps.parseStatusOutput(legacyStatus, "", 0);
  assert.equal(st.installed, true);
  assert.equal(st.healthy, true);
  assert.equal(st.version, "0.3.1");
  assert.equal(st.raw.instanceId, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

  const legacyDoctor = [
    "clowder-server doctor 0.3.1",
    "  OK    db        database writable",
    "  WARN  backup    no S3 configured",
    "  FAIL  https     cert expired",
    "Итого: ОК 1, внимание 1, ошибок 1",
  ].join("\n");
  const doc = steps.parseDoctorOutput(legacyDoctor, "", 1);
  assert.equal(doc.healthy, false);
  assert.equal(doc.version, "0.3.1");
  assert.deepEqual(doc.summary, { ok: 1, warn: 1, fail: 1, skip: 0 });
});

// ---------------------------------------------------------------------------
// 7. Cancellation mid-deploy
// ---------------------------------------------------------------------------

test("cancel(deployId) aborts an in-flight deploy mid-install and cleans up remote temp files", async () => {
  let installStarted;
  const startedPromise = new Promise((r) => { installStarted = r; });
  let sawAbortSignal = false;
  let cleanedUp = false;

  const deployer = createVpsDeployer({
    installScriptContent: "#!/usr/bin/env bash\necho ok\n",
    fetchImpl: makeMockFetch().fetchImpl,
    sshExecutor: async ({ command, signal }) => {
      if (command.includes(steps.PREFLIGHT_BEGIN)) {
        return { stdout: samplePreflightStdout(), stderr: "", code: 0 };
      }
      if (command.includes("base64 -d >")) {
        return { stdout: "", stderr: "", code: 0 };
      }
      if (command.includes("install") && command.includes("--setup-code-file")) {
        installStarted();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            sawAbortSignal = true;
            reject(new steps.DeployError("cancelled", "aborted"));
          }, { once: true });
        });
      }
      if (command.startsWith("rm -rf --")) {
        cleanedUp = true;
        return { stdout: "", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 0 };
    },
  });

  const deployPromise = deployer.deploy({
    deployId: "deploy-cancel-1",
    target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" },
    domainMode: "sslip",
  });

  await startedPromise;
  assert.deepEqual(deployer.getActiveDeployIds(), ["deploy-cancel-1"]);
  const cancelRes = deployer.cancel("deploy-cancel-1");
  assert.deepEqual(cancelRes, { ok: true, cancelled: true });

  await assert.rejects(deployPromise, (err) => err.code === "cancelled");
  assert.equal(sawAbortSignal, true);
  assert.equal(cleanedUp, true);
  assert.deepEqual(deployer.getActiveDeployIds(), []);
});

// ---------------------------------------------------------------------------
// 8. IPC Bridge (sshDeployBridge.cjs)
// ---------------------------------------------------------------------------

test("sshDeployBridge registers IPC handlers, enforces App Lock, and streams redacted VpsDeployEvent", async () => {
  const handlers = new Map();
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
  const appLock = { locked: false };
  const serverUrl = "https://203-0-113-10.sslip.io";
  const paste = makePasteCode(serverUrl);
  const { fetchImpl } = makeMockFetch({ version: "0.5.0" });

  deployBridge.registerHandlers(ipcMain, {
    app: { getVersion: () => "1.2.0" },
    getAppLockController: () => ({ getRuntimeState: () => ({ locked: appLock.locked }) }),
    fetchImpl,
    getTlsFingerprint: async () => "sha256:deadbeef",
    installScriptContent: "#!/usr/bin/env bash\necho ok\n",
    sshExecutor: async ({ command, onStdout }) => {
      if (command.includes(steps.PREFLIGHT_BEGIN)) return { stdout: samplePreflightStdout(), stderr: "", code: 0 };
      if (command.includes("base64 -d >")) return { stdout: "", stderr: "", code: 0 };
      if (command.includes("install") && command.includes("--setup-code-file")) {
        onStdout?.("[CLOWDER_STEP:install] Running\n[CLOWDER_STEP:https] Done\n");
        return { stdout: "", stderr: "", code: 0 };
      }
      if (command.includes(steps.CODE_BEGIN)) return { stdout: `${steps.CODE_BEGIN}\n${paste}\n${steps.CODE_END}\n`, stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    },
  });

  assert.deepEqual([...handlers.keys()].sort(), [
    "clowder:vpsDeploy:cancel",
    "clowder:vpsDeploy:deploy",
    "clowder:vpsDeploy:doctor",
    "clowder:vpsDeploy:preflight",
    "clowder:vpsDeploy:status",
  ]);

  const sentEvents = [];
  const sender = Object.assign(new EventEmitter(), {
    id: 7,
    isDestroyed: () => false,
    send: (ch, payload) => sentEvents.push({ ch, payload }),
  });

  // App Lock blocks all handlers
  appLock.locked = true;
  const lockedRes = await handlers.get("clowder:vpsDeploy:preflight")({ sender }, { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" });
  assert.equal(lockedRes.ok, false);
  assert.equal(lockedRes.error.code, "app_locked");
  appLock.locked = false;

  // Direct preflight target (flat Wave 0 VpsDeployResult<VpsDeployPreflightInfo>)
  const preRes = await handlers.get("clowder:vpsDeploy:preflight")({ sender }, { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" });
  assert.equal(preRes.ok, true);
  assert.equal(preRes.reachable, true);
  assert.equal(preRes.osSupported, true);

  // Shell injection blocked with redacted structured error
  const badRes = await handlers.get("clowder:vpsDeploy:deploy")({ sender }, {
    target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "password", password: "SecretPassword999" },
    domainMode: "custom",
    customDomain: "evil.com; rm -rf /",
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.error.code, "domain_invalid");
  assert.equal(JSON.stringify(badRes).includes("SecretPassword999"), false);

  // Full deploy through IPC streams redacted VpsDeployEvent to sender
  const okRes = await handlers.get("clowder:vpsDeploy:deploy")({ sender }, {
    deployId: "ipc-dep-1",
    target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "password", password: "SecretPassword999" },
    domainMode: "sslip",
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.serverUrl, serverUrl);
  assert.equal(okRes.setupCode, SAMPLE_SETUP_CODE);
  assert.ok(sentEvents.length >= 4);
  assert.ok(sentEvents.every((e) => e.ch === deployBridge.PROGRESS_EVENT_CHANNEL));
  assert.ok(sentEvents.every((e) => typeof e.payload.state === "string" && typeof e.payload.timestamp === "number"));
  assert.equal(JSON.stringify(sentEvents).includes("SecretPassword999"), false);
  assert.equal(JSON.stringify(sentEvents).includes(SAMPLE_SETUP_CODE), false);
});

test("sshDeployBridge cancels active deploy when sender webContents is destroyed", async () => {
  const handlers = new Map();
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
  let installStarted;
  const started = new Promise((r) => { installStarted = r; });
  let aborted = false;

  deployBridge.registerHandlers(ipcMain, {
    installScriptContent: "#!/usr/bin/env bash\necho ok\n",
    fetchImpl: makeMockFetch().fetchImpl,
    sshExecutor: async ({ command, signal }) => {
      if (command.includes(steps.PREFLIGHT_BEGIN)) return { stdout: samplePreflightStdout(), stderr: "", code: 0 };
      if (command.includes("base64 -d >")) return { stdout: "", stderr: "", code: 0 };
      if (command.includes("install") && command.includes("--setup-code-file")) {
        installStarted();
        return await new Promise((_res, rej) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            rej(new steps.DeployError("cancelled", "window closed"));
          }, { once: true });
        });
      }
      return { stdout: "", stderr: "", code: 0 };
    },
  });

  const sender = Object.assign(new EventEmitter(), {
    id: 99,
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    send: () => {},
  });

  const pending = handlers.get("clowder:vpsDeploy:deploy")({ sender }, {
    deployId: "win-close-1",
    target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" },
    domainMode: "sslip",
  });
  await started;
  sender.destroyed = true;
  sender.emit("destroyed");

  const res = await pending;
  assert.equal(aborted, true);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "cancelled");
});

test("deploy surfaces blocking preflight errors (unsupported OS, missing sudo, port 443 busy), checksum mismatch, sudo auth failure, and incomplete install resume", async () => {
  // 1. Unsupported OS
  const unsupportedDeployer = createVpsDeployer({
    sshExecutor: async () => ({
      stdout: samplePreflightStdout({ osRelease: 'ID=centos\nVERSION_ID="7"\nPRETTY_NAME="CentOS Linux 7"\n' }),
      stderr: "",
      code: 0,
    }),
  });
  await assert.rejects(
    () => unsupportedDeployer.deploy({ target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" }, domainMode: "sslip" }),
    (err) => err.code === "unsupported_os" && err.preflight?.osId === "centos",
  );

  // 2. Missing sudo
  const noSudoDeployer = createVpsDeployer({
    sshExecutor: async () => ({
      stdout: samplePreflightStdout({ uid: "1000", user: "bob", sudo: "", sudoNoPass: "no" }),
      stderr: "",
      code: 0,
    }),
  });
  await assert.rejects(
    () => noSudoDeployer.deploy({ target: { host: "203.0.113.10", port: 22, username: "bob", authMethod: "agent" }, domainMode: "sslip" }),
    (err) => err.code === "no_sudo",
  );

  // 3. Port 443 busy
  const busy443Deployer = createVpsDeployer({
    sshExecutor: async () => ({
      stdout: samplePreflightStdout({ port443: 'LISTEN 0 511 0.0.0.0:443 0.0.0.0:* users:(("apache2",pid=55,fd=4))' }),
      stderr: "",
      code: 0,
    }),
  });
  await assert.rejects(
    () => busy443Deployer.deploy({ target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" }, domainMode: "sslip" }),
    (err) => err.code === "port_in_use" && /apache2/.test(err.message),
  );

  // 4. Upload SHA-256 mismatch (exit 42)
  const mismatchDeployer = createVpsDeployer({
    installScriptContent: "#!/usr/bin/env bash\necho ok\n",
    fetchImpl: makeMockFetch().fetchImpl,
    sshExecutor: async ({ command }) => {
      if (command.includes(steps.PREFLIGHT_BEGIN)) return { stdout: samplePreflightStdout(), stderr: "", code: 0 };
      if (command.includes("base64 -d >")) return { stdout: "", stderr: "upload sha256 mismatch", code: 42 };
      return { stdout: "", stderr: "", code: 0 };
    },
  });
  await assert.rejects(
    () => mismatchDeployer.deploy({ target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" }, domainMode: "sslip" }),
    (err) => err.code === "install_failed" && err.details === "installer_checksum_mismatch",
  );

  // 5. Wrong sudo password surfaces no_sudo without leaking password
  const badSudoPw = "WrongSudoPassword#999";
  const badSudoDeployer = createVpsDeployer({
    installScriptContent: "#!/usr/bin/env bash\necho ok\n",
    fetchImpl: makeMockFetch().fetchImpl,
    sshExecutor: async ({ command }) => {
      if (command.includes(steps.PREFLIGHT_BEGIN)) {
        return { stdout: samplePreflightStdout({ uid: "1000", user: "bob", sudo: "/usr/bin/sudo", sudoNoPass: "no" }), stderr: "", code: 0 };
      }
      if (command.includes("base64 -d >")) return { stdout: "", stderr: "", code: 0 };
      if (command.includes("sudo -S -p ''") && command.includes("--setup-code-file")) {
        return { stdout: "", stderr: `sudo: 1 incorrect password attempt for ${badSudoPw}`, code: 1 };
      }
      return { stdout: "", stderr: "", code: 0 };
    },
  });
  await assert.rejects(
    () => badSudoDeployer.deploy({ target: { host: "203.0.113.10", port: 22, username: "bob", authMethod: "password", password: badSudoPw }, domainMode: "sslip" }),
    (err) => err.code === "no_sudo" && !err.message.includes(badSudoPw),
  );

  // 6. Status and doctor on clean (not-yet-installed) VPS return installed: false
  const cleanDeployer = createVpsDeployer({
    sshExecutor: async () => ({ stdout: samplePreflightStdout(), stderr: "", code: 0 }),
  });
  const cleanStatus = await cleanDeployer.status({ host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" });
  assert.equal(cleanStatus.ok, true);
  assert.equal(cleanStatus.installed, false);
  const cleanDoctor = await cleanDeployer.doctor({ host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" });
  assert.equal(cleanDoctor.ok, true);
  assert.equal(cleanDoctor.installed, false);
  assert.equal(cleanDoctor.healthy, false);

  // 7. Incomplete previous install resumes cleanly instead of skipping as alreadyInstalled
  const serverUrl = "https://203-0-113-10.sslip.io";
  const paste = makePasteCode(serverUrl);
  const { fetchImpl } = makeMockFetch({ version: "0.5.2" });
  let ranInstall = false;
  const resumeDeployer = createVpsDeployer({
    installScriptContent: "#!/usr/bin/env bash\necho ok\n",
    fetchImpl,
    getTlsFingerprint: async () => "sha256:9999",
    sshExecutor: async ({ command }) => {
      if (command.includes(steps.PREFLIGHT_BEGIN)) {
        return {
          stdout: samplePreflightStdout({
            installedBin: "yes",
            installedVersion: "0.5.2",
            installState: "install_incomplete=1\n",
          }),
          stderr: "",
          code: 0,
        };
      }
      if (command.includes("base64 -d >")) return { stdout: "", stderr: "", code: 0 };
      if (command.includes("--setup-code-file")) {
        ranInstall = true;
        return { stdout: "[CLOWDER_STEP:ready]\n", stderr: "", code: 0 };
      }
      if (command.includes(steps.CODE_BEGIN)) {
        return { stdout: `${steps.CODE_BEGIN}\n${paste}\n${steps.CODE_END}\n`, stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 0 };
    },
  });
  const resumed = await resumeDeployer.deploy({ target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" }, domainMode: "sslip" });
  assert.equal(ranInstall, true);
  assert.equal(resumed.alreadyInstalled, false);
  assert.equal(resumed.setupCode, SAMPLE_SETUP_CODE);
});

test("execCommand transport adapter supports preflight and rejects stdin commands cleanly", async () => {
  const calls = [];
  const deployer = createVpsDeployer({
    installScriptContent: "#!/usr/bin/env bash\necho ok\n",
    fetchImpl: makeMockFetch().fetchImpl,
    execCommand: async (_event, payload) => {
      calls.push(payload);
      return { stdout: samplePreflightStdout(), stderr: "", code: 0 };
    },
  });
  const pre = await deployer.preflight({ host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" });
  assert.equal(pre.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].hostname, "203.0.113.10");

  await assert.rejects(
    () => deployer.deploy({ target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" }, domainMode: "sslip" }),
    (err) => err.code === "ssh_stdin_unsupported",
  );
});

// ---------------------------------------------------------------------------
// 9. REAL SANDBOX EXECUTION against updated server/install.sh (CLOWDER_INSTALL_ROOT)
// ---------------------------------------------------------------------------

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

function createFakeClowderServerBinary(binPath) {
  const script = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");

const VERSION = "0.9.0-sandbox";
const INSTANCE_ID = "0123456789abcdef0123456789abcdef";
const args = process.argv.slice(2);
const cmd = args[0] || "";
const dataDir = process.env.CLOWDER_DATA || "/tmp/clowder-sandbox-data";

if (cmd === "version") {
  console.log(VERSION);
  process.exit(0);
}
if (cmd === "migrate") {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "clowder.db"), "sandbox-sqlite");
  console.log("схема базы: 7");
  process.exit(0);
}
if (cmd === "setup-code") {
  let outPath = "";
  let url = process.env.CLOWDER_URL || "";
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--out") outPath = args[++i];
    else if (args[i] === "--url") url = args[++i];
  }
  const rawCode = crypto.randomBytes(24).toString("base64url");
  const paste = url
    ? "clowder:setup:1:" + Buffer.from(JSON.stringify({ url: url.replace(/\\/+$/, ""), code: rawCode })).toString("base64url")
    : rawCode;
  if (outPath) {
    fs.writeFileSync(outPath, paste + "\\n", { mode: 0o600, flag: "wx" });
    console.log("Код записан в " + outPath);
  } else {
    console.log(paste);
  }
  process.exit(0);
}
if (cmd === "status") {
  if (args.includes("--json")) {
    const url = process.env.CLOWDER_URL || "";
    let domain = "";
    try { domain = new URL(url).hostname; } catch {}
    console.log(JSON.stringify({
      installed: true, version: VERSION, domain, url,
      listen: process.env.CLOWDER_LISTEN || "", healthy: true, setupCodeReady: true,
      instanceId: INSTANCE_ID
    }));
    process.exit(0);
  }
  console.log("версия программы: " + VERSION);
  console.log("instanceId:       " + INSTANCE_ID);
  process.exit(0);
}
if (cmd === "doctor") {
  if (args.includes("--json")) {
    const url = process.env.CLOWDER_URL || "";
    let domain = "";
    try { domain = new URL(url).hostname; } catch {}
    console.log(JSON.stringify({
      installed: true, version: VERSION, domain, url,
      listen: process.env.CLOWDER_LISTEN || "", healthy: true, setupCodeReady: true,
      summary: { ok: 2, warn: 0, fail: 0, skip: 0 },
      checks: [
        { check: "db", level: "ok", message: "sandbox db ok" },
        { check: "service", level: "ok", message: "listening" }
      ]
    }));
    process.exit(0);
  }
  console.log("clowder-server doctor " + VERSION);
  console.log("  OK  db  sandbox db ok");
  console.log("Итого: ОК 1, внимание 0, ошибок 0");
  process.exit(0);
}
if (cmd === "serve") {
  const listen = process.env.CLOWDER_LISTEN || "127.0.0.1:8787";
  const [host, portStr] = listen.split(":");
  const srv = http.createServer((req, res) => {
    if (req.url === "/v1/info") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        name: "clowder-server",
        version: VERSION,
        apiVersion: 1,
        minClient: "1.0.0",
        instanceId: INSTANCE_ID,
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  srv.listen(Number(portStr), host);
  process.on("SIGTERM", () => srv.close(() => process.exit(0)));
  return;
}
process.exit(0);
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
}

function setupInstallSandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-ssh-sandbox-"));
  const stubsDir = path.join(root, "stubs");
  for (const rel of ["stubs", "run", "tmp", "etc/caddy", "etc/apt/apt.conf.d"]) {
    fs.mkdirSync(path.join(root, rel), { recursive: true });
  }

  fs.writeFileSync(
    path.join(root, "etc/os-release"),
    'ID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04 (sandbox)"\n',
    { mode: 0o644 },
  );

  const stubs = {
    id: '#!/bin/bash\n[[ "${1:-}" == -u ]] && { echo 0; exit 0; }\n[[ "${1:-}" == -un ]] && { echo root; exit 0; }\nexit 0\n',
    dpkg: "#!/bin/bash\necho amd64\n",
    "dpkg-query": '#!/bin/bash\necho " /etc/caddy/Caddyfile none"\n',
    "apt-get": "#!/bin/bash\nexit 0\n",
    gpg: "#!/bin/bash\nexit 0\n",
    ss: "#!/bin/bash\nexit 0\n",
    ip: "#!/bin/bash\necho '1.1.1.1 via 203.0.113.1 dev eth0 src 203.0.113.10'\n",
    ufw: "#!/bin/bash\n[[ \"${1:-}\" == status ]] && printf 'Status: active\\n80/tcp ALLOW Anywhere\\n443/tcp ALLOW Anywhere\\n'\nexit 0\n",
    useradd: "#!/bin/bash\nexit 0\n",
    chown: "#!/bin/bash\nexit 0\n",
    groupadd: '#!/bin/bash\necho "${@: -1}" >>"$CLOWDER_INSTALL_ROOT/run/groups"\nexit 0\n',
    getent: '#!/bin/bash\nif [[ "${1:-}" == group ]] && grep -qx "${2:-}" "$CLOWDER_INSTALL_ROOT/run/groups" 2>/dev/null; then echo "$2:x:999:"; exit 0; fi\nif [[ "${1:-}" == ahostsv4 ]]; then echo "203.0.113.10 STREAM ${2:-}"; exit 0; fi\nexit 2\n',
    curl: `#!/bin/bash
for arg in "$@"; do
  if [[ "$arg" == https://203-0-113-10.sslip.io* ]]; then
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
  version) echo "v2.11.7 h1:sandbox" ;;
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

  const fakeBin = path.join(root, "fake-clowder-server");
  createFakeClowderServerBinary(fakeBin);

  t.after(() => {
    const pidFile = path.join(root, "run/clowder-server.pid");
    try {
      const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      if (Number.isInteger(pid) && pid > 1) process.kill(pid, "SIGTERM");
    } catch { /* already stopped */ }
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, stubsDir, fakeBin };
}

function createLocalSandboxExecutor({ stubsDir, root }) {
  return ({ command, stdin, signal, onStdout, onStderr }) => new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", command], {
      env: {
        ...process.env,
        PATH: `${stubsDir}:${process.env.PATH}`,
        CLOWDER_INSTALL_ROOT: root,
        LC_ALL: "C.UTF-8",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const onAbort = () => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      reject(new steps.DeployError("cancelled", "aborted"));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });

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

test("real server/install.sh execution in CLOWDER_INSTALL_ROOT sandbox: preflight, fresh deploy (--domain-auto-sslip + --non-interactive + [CLOWDER_STEP:*]), idempotent re-deploy, status --json, and doctor --json", async (t) => {
  if (process.platform === "win32") {
    t.skip("requires POSIX bash sandbox");
    return;
  }
  assert.ok(fs.existsSync(DEFAULT_INSTALL_SCRIPT_PATH), "server/install.sh must exist");

  const { root, stubsDir, fakeBin } = setupInstallSandbox(t);
  const port = await freePort();
  const listen = `127.0.0.1:${port}`;
  const healthUrl = `http://${listen}`;

  const deployer = createVpsDeployer({
    sshExecutor: createLocalSandboxExecutor({ stubsDir, root }),
    getTlsFingerprint: async () => null,
    installScriptPath: DEFAULT_INSTALL_SCRIPT_PATH,
  });

  const target = { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" };

  // 1. Real preflight against empty sandbox
  const pre1 = await deployer.preflight(target, { installRoot: root });
  assert.equal(pre1.ok, true);
  assert.equal(pre1.reachable, true);
  assert.equal(pre1.alreadyInstalled, false);
  assert.equal(pre1.osId, "ubuntu");
  assert.equal(pre1.osVersion, "24.04");
  assert.equal(pre1.osSupported, true);
  assert.equal(pre1.suggestedSslipDomain, "203-0-113-10.sslip.io");
  assert.deepEqual(pre1.blockers, []);

  // 2. Real fresh deploy via updated server/install.sh (with --domain-auto-sslip & --non-interactive!)
  const progressEvents = [];
  const res1 = await deployer.deploy({
    target,
    domainMode: "sslip",
    useDomainAutoSslipFlag: true,
    publicIpOverride: "203.0.113.10",
    binaryPath: fakeBin,
    installRoot: root,
    extraPath: stubsDir,
    listen,
    healthWait: 10,
    httpsWait: 1,
    healthCheckUrl: healthUrl,
    healthTimeoutMs: 10_000,
    healthPollMs: 100,
  }, { onProgress: (e) => progressEvents.push(e) });

  assert.equal(res1.ok, true);
  assert.equal(res1.alreadyInstalled, false);
  assert.equal(res1.serverUrl, "https://203-0-113-10.sslip.io");
  assert.equal(res1.domain, "203-0-113-10.sslip.io");
  assert.equal(res1.version, "0.9.0-sandbox");
  assert.equal(res1.fingerprint, "instance:0123456789abcdef0123456789abcdef");
  assert.match(res1.setupCode, /^[A-Za-z0-9_-]{16,128}$/);

  // Verify structured [CLOWDER_STEP:*] markers from updated server/install.sh were parsed
  const seenSteps = new Set(progressEvents.map((e) => e.step));
  for (const s of ["preflight", "install", "https", "register", "ready"]) {
    assert.ok(seenSteps.has(s), `expected step ${s} in sandbox progress events`);
  }

  // Verify temp install script and temp setup-code file were completely removed!
  const leftoverTmp = fs.readdirSync(path.join(root, "tmp"));
  assert.deepEqual(leftoverTmp, [], `temp files leaked on VPS: ${leftoverTmp.join(", ")}`);
  // Verify setup code never leaked into progress logs
  assert.equal(JSON.stringify(progressEvents).includes(res1.setupCode), false);
  // Verify Caddyfile was written with the sslip domain
  const caddyfile = fs.readFileSync(path.join(root, "etc/caddy/Caddyfile"), "utf8");
  assert.ok(caddyfile.includes("203-0-113-10.sslip.io {"));

  // 3. Second preflight detects existing installation
  const pre2 = await deployer.preflight(target, { installRoot: root });
  assert.equal(pre2.alreadyInstalled, true);
  assert.equal(pre2.existingVersion, "0.9.0-sandbox");
  assert.equal(pre2.existingDomain, "203-0-113-10.sslip.io");
  assert.equal(pre2.existingHealthy, true);

  // 4. Second deploy is idempotent and does NOT wipe existing data
  const sentinelPath = path.join(root, "var/lib/clowder/keep-me.sentinel");
  fs.writeFileSync(sentinelPath, "must-survive");
  const res2 = await deployer.deploy({
    target,
    domainMode: "sslip",
    binaryPath: fakeBin,
    installRoot: root,
    extraPath: stubsDir,
    listen,
    healthCheckUrl: healthUrl,
    healthTimeoutMs: 10_000,
    healthPollMs: 100,
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.alreadyInstalled, true);
  assert.equal(res2.serverUrl, "https://203-0-113-10.sslip.io");
  assert.equal(res2.version, "0.9.0-sandbox");
  assert.match(res2.setupCode, /^[A-Za-z0-9_-]{16,128}$/);
  assert.notEqual(res2.setupCode, res1.setupCode);
  assert.equal(fs.readFileSync(sentinelPath, "utf8"), "must-survive", "existing data must not be wiped");
  assert.deepEqual(fs.readdirSync(path.join(root, "tmp")), []);

  // 5. Real status --json and doctor --json against sandbox installation
  const st = await deployer.status(target, { installRoot: root, listen, extraPath: stubsDir });
  assert.equal(st.ok, true);
  assert.equal(st.installed, true);
  assert.equal(st.domain, "203-0-113-10.sslip.io");
  assert.equal(st.url, "https://203-0-113-10.sslip.io");
  assert.equal(st.version, "0.9.0-sandbox");
  assert.equal(st.serviceActive, true);
  assert.equal(st.setupCodeReady, true);

  const doc = await deployer.doctor(target, { installRoot: root, listen, extraPath: stubsDir });
  assert.equal(doc.ok, true);
  assert.equal(doc.installed, true);
  assert.equal(doc.healthy, true);
  assert.equal(doc.version, "0.9.0-sandbox");
  assert.ok(doc.summary.ok >= 1);
});

test("DEFAULT_RELEASE_URL points to public cipheroute/clowder-ssh releases", () => {
  assert.equal(
    DEFAULT_RELEASE_URL,
    "https://github.com/cipheroute/clowder-ssh/releases/latest/download",
  );
});

test("readInstallScriptFile falls back to process.resourcesPath/server/install.sh when default path is missing", (t) => {
  const tmpRes = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-res-test-"));
  t.after(() => fs.rmSync(tmpRes, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpRes, "server"), { recursive: true });
  fs.writeFileSync(path.join(tmpRes, "server", "install.sh"), "#!/usr/bin/env bash\necho from-resources\n", "utf8");

  const content = readInstallScriptFile({
    installScriptPath: path.join(tmpRes, "nonexistent", "install.sh"),
    resourcesPath: tmpRes,
  });
  assert.match(content, /from-resources/);

  assert.throws(
    () => readInstallScriptFile({
      overridePath: path.join(tmpRes, "explicit-missing.sh"),
      resourcesPath: tmpRes,
    }),
    (err) => err.code === "install_failed",
    "explicit overridePath must not silently fall back to resourcesPath",
  );
});

test("resolveLatestServerReleaseUrl targets newest published server-v* release with SHA256SUMS.sig and rejects missing releases", async () => {
  const mixedReleases = [
    { tag_name: "v2.5.0", draft: false, prerelease: false, published_at: "2026-06-01T00:00:00Z", assets: [{ name: "Clowder.dmg" }] },
    { tag_name: "server-v0.9.0", draft: true, prerelease: false, published_at: "2026-06-01T00:00:00Z", assets: [{ name: "SHA256SUMS.sig" }] },
    { tag_name: "server-v0.8.0-rc1", draft: false, prerelease: true, published_at: "2026-06-01T00:00:00Z", assets: [{ name: "SHA256SUMS.sig" }] },
    { tag_name: "server-v0.7.0", draft: false, prerelease: false, published_at: "2026-05-20T00:00:00Z", assets: [{ name: "SHA256SUMS" }] },
    { tag_name: "server-v0.4.2", draft: false, prerelease: false, published_at: "2026-05-01T00:00:00Z", assets: [{ name: "SHA256SUMS.sig" }] },
    { tag_name: "server-v0.6.1", draft: false, prerelease: false, published_at: "2026-05-10T00:00:00Z", assets: [{ name: "SHA256SUMS.sig" }] },
  ];
  const resolved = await resolveLatestServerReleaseUrl({
    fetchImpl: async () => new Response(JSON.stringify(mixedReleases), { status: 200 }),
  });
  assert.equal(resolved, "https://github.com/cipheroute/clowder-ssh/releases/download/server-v0.6.1");

  // Only desktop releases present -> actionable error
  await assert.rejects(
    () => resolveLatestServerReleaseUrl({
      fetchImpl: async () => new Response(JSON.stringify([mixedReleases[0]]), { status: 200 }),
    }),
    (err) => err.code === "install_failed" && err.details === "no_server_release" && /server-v\*/.test(err.message),
  );

  // Explicit config.releaseUrl skips GitHub API lookup entirely
  const serverUrl = "https://203-0-113-10.sslip.io";
  const paste = makePasteCode(serverUrl);
  const { fetchImpl, calls } = makeMockFetch({ version: "0.6.1" });
  const customRelease = "https://releases.internal.example/clowder-v0.6.1";
  let sawCustomUrl = false;
  const deployer = createVpsDeployer({
    installScriptContent: "#!/usr/bin/env bash\necho ok\n",
    fetchImpl,
    getTlsFingerprint: async () => "sha256:abcd",
    sshExecutor: async ({ command }) => {
      if (command.includes(steps.PREFLIGHT_BEGIN)) return { stdout: samplePreflightStdout(), stderr: "", code: 0 };
      if (command.includes("base64 -d >")) return { stdout: "", stderr: "", code: 0 };
      if (command.includes("--setup-code-file")) {
        sawCustomUrl = command.includes(`--release-url '${customRelease}'`);
        return { stdout: "[CLOWDER_STEP:ready]\n", stderr: "", code: 0 };
      }
      if (command.includes(steps.CODE_BEGIN)) return { stdout: `${steps.CODE_BEGIN}\n${paste}\n${steps.CODE_END}\n`, stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    },
  });
  const res = await deployer.deploy({
    target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" },
    domainMode: "sslip",
    releaseUrl: customRelease,
  });
  assert.equal(res.ok, true);
  assert.equal(sawCustomUrl, true);
  assert.deepEqual(calls, [`${serverUrl}/v1/info`]);
});

test("openClowderSshSession enables prepareSystemSshAgentForAuth for authMethod='agent' and redacts ssh2 errors", async () => {
  const preparedOpts = [];
  const authHandlerInputs = [];
  const connectCalls = [];
  const fakeAgent = { type: "system-agent-stub" };

  class FakeSSHClient extends EventEmitter {
    connect(opts) {
      connectCalls.push(opts);
      queueMicrotask(() => this.emit("ready"));
    }
    end() {}
    destroy() {}
  }

  const baseStack = {
    SSHClient: FakeSSHClient,
    resolveSshConnectionTimeouts: () => ({ tcpConnectTimeoutMs: 5000, authReadyTimeoutMs: 5000 }),
    runWhenProxyConnectionReady: (_sock, cb) => cb(),
    buildAlgorithms: () => ({}),
    NetcattyAgent: class {},
    getSshAgentSocket: () => "/tmp/unused.sock",
    prepareSystemSshAgentForAuth: async (opts) => {
      preparedOpts.push(opts);
      return opts.useSshAgent === true ? fakeAgent : null;
    },
    findAllDefaultPrivateKeys: async () => [],
    preparePrivateKeyForAuth: async () => null,
    loadIdentityFileForAuth: async () => null,
    isPassphraseCancelledError: () => false,
    buildAuthHandler: (opts) => {
      authHandlerInputs.push(opts);
      return { authPhase: { hadPartialSuccess: false } };
    },
    applyAuthToConnOpts: () => {},
    executeBoundedSshCommand: async () => {
      throw new Error("Command failed with password VaultResolvedSecret!88");
    },
  };

  // authMethod: "agent" WITHOUT useSshAgent: true must still run prepareSystemSshAgentForAuth
  const session = await openClowderSshSession(
    { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent", password: "VaultResolvedSecret!88" },
    { sshStack: baseStack },
  );
  assert.equal(preparedOpts.length, 1);
  assert.equal(preparedOpts[0].useSshAgent, true);
  assert.equal(connectCalls[0].agent, fakeAgent);
  assert.equal(authHandlerInputs[0].sshAgentSocketOverride, undefined);
  assert.equal(authHandlerInputs[0].allowAgentFallback, true);

  // exec error must redact target secrets
  await assert.rejects(
    () => session.exec("echo hi"),
    (err) => err.code === "ssh_connect_failed"
      && !err.message.includes("VaultResolvedSecret!88")
      && err.message.includes("[REDACTED]"),
  );
  await session.close();

  // connect error must also redact target secrets
  class FailingSSHClient extends EventEmitter {
    connect() {
      queueMicrotask(() => {
        const err = new Error("All configured authentication methods failed for SshConnSecret!99");
        err.level = "client-authentication";
        this.emit("error", err);
      });
    }
    end() {}
    destroy() {}
  }
  await assert.rejects(
    () => openClowderSshSession(
      { host: "203.0.113.10", port: 22, username: "root", authMethod: "password", password: "SshConnSecret!99" },
      { sshStack: { ...baseStack, SSHClient: FailingSSHClient } },
    ),
    (err) => err.code === "ssh_auth_failed"
      && !err.message.includes("SshConnSecret!99")
      && err.message.includes("[REDACTED]"),
  );
});

test("validateHostAddress accepts bracketed IPv6 targets and rejects bracketed injections; createProgressParser separates stdout/stderr buffers", () => {
  assert.equal(steps.validateHostAddress("[2001:db8::1]"), "2001:db8::1");
  assert.equal(steps.validateHostAddress("[::1]"), "::1");
  assert.equal(steps.validateHostAddress("2001:db8::1"), "2001:db8::1");
  for (const bad of ["[example.com]", "[203.0.113.10]", "[2001:db8::1];id", "[2001:db8::1;id]", "[]"]) {
    assert.throws(() => steps.validateHostAddress(bad), (err) => err.code === "bad_input", bad);
  }

  const parser = steps.createProgressParser({ deployId: "dep-streams" });
  assert.deepEqual(parser.push("[CLOWDER_STEP:install] Installing ", "stdout"), []);
  assert.deepEqual(parser.push("warning: stderr ", "stderr"), []);
  const outEvents = parser.push("packages\n", "stdout");
  assert.equal(outEvents.length, 1);
  assert.equal(outEvents[0].step, "install");
  assert.equal(outEvents[0].message, "Installing packages");

  const errEvents = parser.push("line\n", "stderr");
  assert.equal(errEvents.length, 1);
  assert.equal(errEvents[0].logLine, "warning: stderr line");

  // Unterminated partial lines on both streams flush independently
  assert.deepEqual(parser.push("tail-out", "stdout"), []);
  assert.deepEqual(parser.push("tail-err", "stderr"), []);
  const flushed = parser.flush();
  assert.deepEqual(flushed.map((e) => e.logLine), ["tail-out", "tail-err"]);
});

test("security: sshDeployBridge strips privileged/test overrides from renderer IPC and blocks local file read & SSRF", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-ipc-sec-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const secretLocalFile = path.join(tmpDir, "fake-id-ed25519");
  fs.writeFileSync(secretLocalFile, "SUPER_SECRET_HOST_KEY_SHOULD_NEVER_BE_UPLOADED\n", "utf8");

  const handlers = new Map();
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
  const serverUrl = "https://203-0-113-10.sslip.io";
  const paste = makePasteCode(serverUrl);
  const { fetchImpl, calls: fetchCalls } = makeMockFetch({ version: "0.5.0" });
  const uploadedPayloads = [];
  const executedCommands = [];
  const registeredCalls = [];

  deployBridge.registerHandlers(ipcMain, {
    app: { getVersion: () => "1.2.4" },
    getAppLockController: () => ({ getRuntimeState: () => ({ locked: false }) }),
    fetchImpl,
    getTlsFingerprint: async () => "sha256:cafebabe",
    installScriptContent: "#!/usr/bin/env bash\necho SAFE_BUNDLED_INSTALLER\n",
    registerAccount: async (input) => {
      registeredCalls.push(input);
      return {
        serverId: "s123456789012345",
        accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        username: input.username,
        recoveryCode: "AAAA-BBBB-CCCC-DDDD",
      };
    },
    sshExecutor: async ({ command, stdin }) => {
      executedCommands.push(command);
      if (command.includes(steps.PREFLIGHT_BEGIN)) return { stdout: samplePreflightStdout(), stderr: "", code: 0 };
      if (command.includes("base64 -d >")) {
        uploadedPayloads.push(Buffer.from(String(stdin || ""), "base64").toString("utf8"));
        return { stdout: "", stderr: "", code: 0 };
      }
      if (command.includes("--setup-code-file")) return { stdout: "[CLOWDER_STEP:ready]\n", stderr: "", code: 0 };
      if (command.includes(steps.CODE_BEGIN)) return { stdout: `${steps.CODE_BEGIN}\n${paste}\n${steps.CODE_END}\n`, stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    },
  });

  const sender = Object.assign(new EventEmitter(), {
    id: 55,
    isDestroyed: () => false,
    send: () => {},
  });

  const sha = "a".repeat(64);
  const res = await handlers.get("clowder:vpsDeploy:deploy")({ sender }, {
    deployId: "sec-ipc-1",
    target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" },
    domainMode: "sslip",
    email: "ops@example.com",
    releaseSha256: sha,
    initialProjectName: "Ops Team",
    registerAccount: {
      username: "admin",
      displayName: "Admin",
      password: "StrongPassword!123",
      deviceName: "Workstation",
    },
    // Attacker-supplied privileged/test-only overrides that MUST be stripped at IPC boundary:
    installScriptPath: secretLocalFile,
    healthCheckUrl: "http://169.254.169.254",
    allowLocalHttp: true,
    releaseUrl: "http://127.0.0.1:9999/evil",
    binaryPath: "/tmp/attacker-bin",
    installRoot: "/tmp/evil-root",
    extraPath: "/tmp/evil-path",
    releaseProto: "http",
    publicIpOverride: "198.51.100.77",
    healthWait: 1,
    httpsWait: 1,
  });

  assert.equal(res.ok, true);
  assert.equal(uploadedPayloads.length, 1);
  assert.match(uploadedPayloads[0], /SAFE_BUNDLED_INSTALLER/);
  assert.equal(uploadedPayloads[0].includes("SUPER_SECRET_HOST_KEY_SHOULD_NEVER_BE_UPLOADED"), false);

  // Health check MUST hit the resolved serverUrl, never the attacker's healthCheckUrl
  assert.equal(fetchCalls.some((u) => u.includes("169.254.169.254")), false);
  assert.ok(fetchCalls.includes(`${serverUrl}/v1/info`));

  // Install command MUST NOT contain any stripped privileged overrides, while keeping allowlisted email & sha256
  const installCmd = executedCommands.find((c) => c.includes("--setup-code-file")) || "";
  assert.ok(installCmd.includes("--email 'ops@example.com'"));
  assert.ok(installCmd.includes(`--sha256 '${sha}'`));
  for (const forbidden of ["/tmp/attacker-bin", "/tmp/evil-root", "/tmp/evil-path", "127.0.0.1:9999", "198.51.100.77", "CLOWDER_RELEASE_PROTO", "CLOWDER_HEALTH_WAIT", "CLOWDER_HTTPS_WAIT"]) {
    assert.equal(installCmd.includes(forbidden), false, `stripped override leaked into command: ${forbidden}`);
  }
  assert.equal(registeredCalls.length, 1);
  assert.equal(registeredCalls[0].initialProjectName, "Ops Team");

  // Preflight / status / doctor IPC handlers also strip installRoot / extraPath / listen
  const preCmdStart = executedCommands.length;
  await handlers.get("clowder:vpsDeploy:preflight")({ sender }, {
    target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" },
    installRoot: "/tmp/evil-root",
  });
  const preCmd = executedCommands[preCmdStart] || "";
  assert.equal(preCmd.includes("/tmp/evil-root"), false);
});

test("security: createVpsDeployer keeps installScriptPath constructor-only and validates healthCheckUrl via normalizeServerUrl", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-deploy-sec-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const secretLocalFile = path.join(tmpDir, "secret.pem");
  fs.writeFileSync(secretLocalFile, "PRIVATE_KEY_DATA_MUST_NOT_UPLOAD\n", "utf8");
  const safeInstaller = path.join(tmpDir, "safe-install.sh");
  fs.writeFileSync(safeInstaller, "#!/usr/bin/env bash\necho CONSTRUCTOR_INSTALLER\n", "utf8");

  const serverUrl = "https://203-0-113-10.sslip.io";
  const paste = makePasteCode(serverUrl);
  const { fetchImpl, calls: fetchCalls } = makeMockFetch({ version: "0.5.0" });
  const uploadedPayloads = [];

  const deployer = createVpsDeployer({
    installScriptPath: safeInstaller,
    fetchImpl,
    getTlsFingerprint: async () => "sha256:1234",
    sshExecutor: async ({ command, stdin }) => {
      if (command.includes(steps.PREFLIGHT_BEGIN)) return { stdout: samplePreflightStdout(), stderr: "", code: 0 };
      if (command.includes("base64 -d >")) {
        uploadedPayloads.push(Buffer.from(String(stdin || ""), "base64").toString("utf8"));
        return { stdout: "", stderr: "", code: 0 };
      }
      if (command.includes("--setup-code-file")) return { stdout: "[CLOWDER_STEP:ready]\n", stderr: "", code: 0 };
      if (command.includes(steps.CODE_BEGIN)) return { stdout: `${steps.CODE_BEGIN}\n${paste}\n${steps.CODE_END}\n`, stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    },
  });

  // Invalid healthCheckUrl (non-loopback HTTP, path/query, credentials) MUST fail preflight validation before SSH or fetch
  for (const badHealthUrl of [
    "http://169.254.169.254",
    "http://169.254.169.254/latest/meta-data",
    "http://evil.internal:8080",
    "https://example.com/secret?x=1",
    "https://user:pass@example.com",
    "file:///etc/passwd",
  ]) {
    await assert.rejects(
      () => deployer.deploy({
        target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" },
        domainMode: "sslip",
        healthCheckUrl: badHealthUrl,
      }),
      (err) => err.code === "bad_input",
      `expected bad healthCheckUrl to be rejected: ${badHealthUrl}`,
    );
  }
  assert.deepEqual(fetchCalls, [], "invalid healthCheckUrl must not trigger any fetch");

  // Passing config.installScriptPath to deploy() MUST be ignored in favor of constructor installScriptPath
  const res = await deployer.deploy({
    target: { host: "203.0.113.10", port: 22, username: "root", authMethod: "agent" },
    domainMode: "sslip",
    installScriptPath: secretLocalFile,
  });
  assert.equal(res.ok, true);
  assert.equal(uploadedPayloads.length, 1);
  assert.match(uploadedPayloads[0], /CONSTRUCTOR_INSTALLER/);
  assert.equal(uploadedPayloads[0].includes("PRIVATE_KEY_DATA_MUST_NOT_UPLOAD"), false);
});

test("resolveLatestServerReleaseUrl paginates up to 3 pages of per_page=100 so >30 desktop releases never mask server-v*", async () => {
  assert.match(DEFAULT_RELEASE_API_URL, /[?&]per_page=100(?:&|$)/);

  const makeDesktopPage = (startIdx, count = 100) =>
    Array.from({ length: count }, (_, idx) => ({
      tag_name: `v2.${startIdx + idx}.0`,
      draft: false,
      prerelease: false,
      published_at: "2026-06-01T00:00:00Z",
      assets: [{ name: "Clowder.dmg" }],
    }));

  // 200 desktop releases on pages 1-2, server-v0.8.0 on page 3
  const seenUrls = [];
  const resolved = await resolveLatestServerReleaseUrl({
    fetchImpl: async (url) => {
      const str = String(url);
      seenUrls.push(str);
      const parsed = new URL(str);
      const page = Number(parsed.searchParams.get("page") || "1");
      if (page === 1) return new Response(JSON.stringify(makeDesktopPage(1, 100)), { status: 200 });
      if (page === 2) return new Response(JSON.stringify(makeDesktopPage(101, 100)), { status: 200 });
      if (page === 3) {
        return new Response(JSON.stringify([
          ...makeDesktopPage(201, 5),
          {
            tag_name: "server-v0.8.0",
            draft: false,
            prerelease: false,
            published_at: "2026-05-01T00:00:00Z",
            assets: [{ name: "SHA256SUMS.sig" }],
          },
        ]), { status: 200 });
      }
      throw new Error(`Unexpected page ${page}`);
    },
  });
  assert.equal(resolved, "https://github.com/cipheroute/clowder-ssh/releases/download/server-v0.8.0");
  assert.equal(seenUrls.length, 3);
  assert.equal(seenUrls[0], DEFAULT_RELEASE_API_URL);
  assert.equal(new URL(seenUrls[1]).searchParams.get("page"), "2");
  assert.equal(new URL(seenUrls[2]).searchParams.get("page"), "3");

  // Stops at maxPages (3) when no server-v* release exists across 3 full pages
  const exhaustedUrls = [];
  await assert.rejects(
    () => resolveLatestServerReleaseUrl({
      fetchImpl: async (url) => {
        exhaustedUrls.push(String(url));
        return new Response(JSON.stringify(makeDesktopPage(1, 100)), { status: 200 });
      },
    }),
    (err) => err.code === "install_failed" && err.details === "no_server_release",
  );
  assert.equal(exhaustedUrls.length, 3);
});

"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const test = require("node:test");

const fc = require("fast-check");

const steps = require("./sshDeploySteps.cjs");

// ---------------------------------------------------------------------------
// POSIX single-quote shell word parser (proves single-word quoting algebraically)
// ---------------------------------------------------------------------------

/**
 * Strictly parses a single POSIX shell word consisting solely of single-quoted
 * segments (`'...'`) and escaped literal single quotes (`\'`) outside quotes.
 * Throws if ANY unquoted character (whitespace, metacharacter, variable, quote
 * mismatch, etc.) appears outside single quotes.
 */
function parseStrictSingleQuotedShellWord(token) {
  assert.equal(typeof token, "string");
  assert.ok(token.length >= 2, `Expected quoted token, got: ${JSON.stringify(token)}`);
  assert.equal(token[0], "'", `Token must start with single quote: ${JSON.stringify(token)}`);

  let out = "";
  let i = 0;
  let inSingle = false;

  while (i < token.length) {
    const ch = token[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
        i += 1;
      } else {
        out += ch;
        i += 1;
      }
    } else if (ch === "'") {
      inSingle = true;
      i += 1;
    } else if (ch === "\\" && token[i + 1] === "'") {
      out += "'";
      i += 2;
    } else {
      throw new Error(
        `Unquoted character ${JSON.stringify(ch)} at index ${i} in POSIX token ${JSON.stringify(token)}`,
      );
    }
  }
  assert.equal(inSingle, false, `Unterminated single quote in ${JSON.stringify(token)}`);
  return out;
}

/**
 * Strip all single-quoted literal segments from a command string (replacing each
 * properly quoted segment with a safe placeholder) so we can verify that NO
 * unquoted injection metacharacters exist outside the fixed command template.
 */
function stripSingleQuotedSegments(command) {
  let out = "";
  let i = 0;
  let inSingle = false;
  while (i < command.length) {
    const ch = command[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
        out += "QUOTED";
      }
      i += 1;
    } else if (ch === "'") {
      inSingle = true;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  assert.equal(inSingle, false, "Generated command has unbalanced single quotes");
  return out;
}

// ---------------------------------------------------------------------------
// Shared Arbitraries
// ---------------------------------------------------------------------------

const SHELL_METACHARS = [
  ";",
  "|",
  "&",
  "`",
  "$(id)",
  "${PATH}",
  "\n",
  "\r",
  "'",
  '"',
  "\0",
  "\\",
  ">",
  "<",
  " ",
  "\t",
  "$(rm -rf /)",
  ";whoami;",
  "|cat /etc/passwd",
  "`uname -a`",
];

const shellMetaCharArb = fc.constantFrom(...SHELL_METACHARS);

const unicodeAndMetaStringArb = fc.oneof(
  fc.string({ maxLength: 100 }),
  fc
    .array(
      fc.oneof(
        fc.string({ maxLength: 12 }),
        shellMetaCharArb,
        fc.constantFrom("привет", "日本語", "🚀", "\u202e", "\x1b[31m"),
      ),
      { minLength: 1, maxLength: 12 },
    )
    .map((parts) => parts.join("")),
);

const validDomainArb = fc
  .tuple(
    fc.array(fc.stringMatching(/^[a-z0-9](?:[a-z0-9-]{0,12}[a-z0-9])?$/), { minLength: 1, maxLength: 3 }),
    fc.constantFrom("com", "org", "net", "io", "dev", "xyz", "example"),
  )
  .map(([labels, tld]) => `${labels.join(".")}.${tld}`);

const validEmailArb = fc
  .tuple(fc.stringMatching(/^[A-Za-z0-9._+-]{1,16}$/), validDomainArb)
  .map(([local, domain]) => `${local}@${domain}`);

const validSafePathArb = fc
  .array(fc.stringMatching(/^[A-Za-z0-9._-]{1,12}$/).filter((s) => s !== "." && s !== ".."), {
    minLength: 1,
    maxLength: 4,
  })
  .map((segs) => `/${segs.join("/")}`);

const validSha256Arb = fc.stringMatching(/^[0-9a-f]{64}$/);

// ---------------------------------------------------------------------------
// Invariant S1: Zero Shell Injection
// ---------------------------------------------------------------------------

test("S1a (500 trials): quoteShellArg strictly rejects NUL bytes and produces exact single-word POSIX quoting for arbitrary unicode/metacharacter strings", () => {
  fc.assert(
    fc.property(unicodeAndMetaStringArb, (input) => {
      if (input.includes("\0")) {
        assert.throws(
          () => steps.quoteShellArg(input),
          (err) => err instanceof steps.DeployError && err.code === "bad_input",
        );
        return;
      }
      const quoted = steps.quoteShellArg(input);
      const unquoted = parseStrictSingleQuotedShellWord(quoted);
      assert.equal(unquoted, input);
    }),
    { numRuns: 500 },
  );

  // Cross-check our POSIX parser against real /bin/sh on nasty injection payloads
  const nastyPayloads = [
    "'; rm -rf / #",
    "$(touch /tmp/pwned)",
    "`id`",
    'a"b\'c\\d\ne\tf;g|h&i$j',
    "привет 'мир' $(uname)",
    "",
  ];
  for (const payload of nastyPayloads) {
    const quoted = steps.quoteShellArg(payload);
    assert.equal(parseStrictSingleQuotedShellWord(quoted), payload);
    const out = execFileSync("/bin/sh", ["-c", `printf '%s' ${quoted}`], { encoding: "utf8" });
    assert.equal(out, payload);
  }
});

test("S1b (500 trials): validators reject EVERY metacharacter-injected domain, email, path, releaseUrl, and host, and buildInstallCommand never leaks raw metacharacters", () => {
  const injectedStringArb = fc
    .tuple(
      fc.stringMatching(/^[a-z0-9.-]{0,12}$/),
      shellMetaCharArb,
      fc.stringMatching(/^[a-z0-9.-]{0,12}$/),
    )
    .map(([a, meta, b]) => `${a}${meta}${b}`);

  fc.assert(
    fc.property(
      injectedStringArb,
      validDomainArb,
      validEmailArb,
      validSafePathArb,
      validSafePathArb,
      validSha256Arb,
      (malicious, goodDomain, goodEmail, goodScript, goodCodeFile, goodSha) => {
        // Every validator MUST reject metacharacter-injected input
        assert.throws(() => steps.validateDomain(malicious), steps.DeployError);
        assert.throws(() => steps.validateDomain(`${goodDomain}${malicious}`), steps.DeployError);
        assert.throws(() => steps.validateEmail(malicious), steps.DeployError);
        assert.throws(() => steps.validateEmail(`${goodEmail}${malicious}`), steps.DeployError);
        assert.throws(() => steps.validateSafePath(`/${malicious}`, "path"), steps.DeployError);
        assert.throws(() => steps.validateSafePath(`${goodScript}${malicious}`, "path"), steps.DeployError);
        assert.throws(() => steps.validateHostAddress(malicious), steps.DeployError);
        assert.throws(() => steps.validateReleaseUrl(`https://example.com/${malicious}`), steps.DeployError);

        // buildInstallCommand MUST reject injection in ANY user-controlled field
        const baseValid = {
          scriptPath: goodScript,
          domain: goodDomain,
          email: goodEmail,
          releaseUrl: `https://${goodDomain}/releases/latest`,
          sha256: goodSha,
          setupCodeFile: goodCodeFile,
        };
        assert.throws(() => steps.buildInstallCommand({ ...baseValid, domain: malicious }), steps.DeployError);
        assert.throws(() => steps.buildInstallCommand({ ...baseValid, email: malicious }), steps.DeployError);
        assert.throws(() => steps.buildInstallCommand({ ...baseValid, scriptPath: `/${malicious}` }), steps.DeployError);
        assert.throws(() => steps.buildInstallCommand({ ...baseValid, setupCodeFile: `/${malicious}` }), steps.DeployError);
        assert.throws(() => steps.buildInstallCommand({ ...baseValid, installRoot: `/${malicious}` }), steps.DeployError);
        assert.throws(
          () => steps.buildInstallCommand({ ...baseValid, releaseUrl: `https://${goodDomain}/${malicious}` }),
          steps.DeployError,
        );
        assert.throws(() => steps.buildInstallCommand({ ...baseValid, extraPath: `/${malicious}` }), steps.DeployError);

        // Valid randomized install command has ZERO unquoted shell metacharacters outside fixed template
        const cmd = steps.buildInstallCommand(baseValid);
        assert.equal(cmd.includes("\0"), false);
        assert.equal(cmd.includes("\n"), false);
        assert.equal(cmd.includes("\r"), false);
        assert.equal(cmd.endsWith(" < /dev/null"), true);

        const templateOnly = stripSingleQuotedSegments(cmd.slice(0, -" < /dev/null".length));
        assert.equal(/[;|&`$<>{}()\\\n\r\0]/.test(templateOnly), false, `Unquoted metacharacter in install cmd: ${templateOnly}`);
      },
    ),
    { numRuns: 500 },
  );
});

// ---------------------------------------------------------------------------
// Invariant S2: Private / Reserved IP Rejection for sslip
// ---------------------------------------------------------------------------

const octetArb = fc.integer({ min: 0, max: 255 });

const privateOrReservedIpv4Arb = fc.oneof(
  // 0.0.0.0/8 (unspecified)
  fc.tuple(fc.constant(0), octetArb, octetArb, octetArb),
  // 10.0.0.0/8 (RFC1918)
  fc.tuple(fc.constant(10), octetArb, octetArb, octetArb),
  // 100.64.0.0/10 (CGNAT: 100.64..127.x.x)
  fc.tuple(fc.constant(100), fc.integer({ min: 64, max: 127 }), octetArb, octetArb),
  // 127.0.0.0/8 (loopback)
  fc.tuple(fc.constant(127), octetArb, octetArb, octetArb),
  // 169.254.0.0/16 (link-local)
  fc.tuple(fc.constant(169), fc.constant(254), octetArb, octetArb),
  // 172.16.0.0/12 (RFC1918: 172.16..31.x.x)
  fc.tuple(fc.constant(172), fc.integer({ min: 16, max: 31 }), octetArb, octetArb),
  // 192.168.0.0/16 (RFC1918)
  fc.tuple(fc.constant(192), fc.constant(168), octetArb, octetArb),
  // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved) -> 224..255.x.x.x
  fc.tuple(fc.integer({ min: 224, max: 255 }), octetArb, octetArb, octetArb),
).map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

const publicIpv4Arb = fc
  .tuple(fc.integer({ min: 1, max: 223 }), octetArb, octetArb, octetArb)
  .filter(([a, b]) => {
    if (a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    return true;
  })
  .map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

test("S2a (500 trials): ALL RFC1918, loopback, CGNAT, link-local, multicast/reserved, and 0.x IPv4 addresses are rejected with private_ip_sslip", () => {
  fc.assert(
    fc.property(privateOrReservedIpv4Arb, (ip) => {
      const check = steps.isPrivateOrReservedIpv4(ip);
      assert.equal(check.blocked, true, `Expected ${ip} to be blocked`);
      assert.ok(typeof check.reason === "string" && check.reason.length > 0);

      assert.throws(
        () => steps.buildSslipDomain(ip),
        (err) => err instanceof steps.DeployError && err.code === "private_ip_sslip",
        `buildSslipDomain(${ip}) must throw private_ip_sslip`,
      );

      assert.throws(
        () => steps.resolveDeployDomain({ domainMode: "sslip", targetHost: ip }),
        (err) => err instanceof steps.DeployError && err.code === "private_ip_sslip",
        `resolveDeployDomain(targetHost=${ip}) must throw private_ip_sslip`,
      );

      assert.throws(
        () =>
          steps.resolveDeployDomain({
            domainMode: "sslip",
            targetHost: "vps.internal.example",
            detectedPublicIp: ip,
          }),
        (err) => err instanceof steps.DeployError && err.code === "private_ip_sslip",
        `resolveDeployDomain(detectedPublicIp=${ip}) must throw private_ip_sslip`,
      );
    }),
    { numRuns: 500 },
  );
});

test("S2b (500 trials): valid public IPv4 addresses convert cleanly to valid dashed sslip.io domains", () => {
  fc.assert(
    fc.property(publicIpv4Arb, (ip) => {
      assert.equal(steps.isPrivateOrReservedIpv4(ip).blocked, false);
      const domain = steps.buildSslipDomain(ip);
      assert.equal(domain, `${ip.replace(/\./g, "-")}.sslip.io`);
      assert.equal(steps.validateDomain(domain), domain);
      assert.equal(steps.resolveDeployDomain({ domainMode: "sslip", targetHost: ip }), domain);
    }),
    { numRuns: 500 },
  );
});

// ---------------------------------------------------------------------------
// Invariant S3: Zero Secret Leakage in Logs
// ---------------------------------------------------------------------------

// Realistic secret generators (non-trivial length >= 8, distinct from redaction placeholders)
const secretValueArb = fc
  .stringMatching(/^[A-Za-z0-9!@#%^&*()_+=.:/-]{8,32}$/)
  .filter((s) => !s.includes("REDACTED") && !s.includes("\n") && !s.includes("\r"));

const tokenArb = fc
  .stringMatching(/^[A-Za-z0-9._~+/-]{12,48}={0,2}$/)
  .filter((s) => !s.includes("REDACTED"));

const setupCodeArb = fc
  .tuple(fc.integer({ min: 1, max: 9 }), fc.stringMatching(/^[A-Za-z0-9_-]{20,48}$/))
  .map(([v, body]) => `clowder:setup:${v}:${body}`);

const inviteCodeArb = fc.oneof(
  fc
    .tuple(fc.integer({ min: 1, max: 9 }), fc.stringMatching(/^[A-Za-z0-9_-]{20,48}$/))
    .map(([v, body]) => `clowder:gh:${v}:${body}`),
  fc
    .tuple(fc.integer({ min: 1, max: 9 }), fc.stringMatching(/^[A-Za-z0-9_:/.-]{20,48}$/))
    .map(([v, body]) => `clowder:srv:${v}:${body}`),
);

const pemKeyArb = fc
  .record({
    keyType: fc.constantFrom("OPENSSH ", "RSA ", "EC ", ""),
    fullLines: fc.array(fc.stringMatching(/^[A-Za-z0-9+/]{16,64}$/), { minLength: 1, maxLength: 3 }),
    tailLine: fc.stringMatching(/^[A-Za-z0-9+/]{4,56}[0-9+/][A-Za-z0-9+/]={0,2}$/),
  })
  .map(({ keyType, fullLines, tailLine }) => {
    const bodyLines = [...fullLines, tailLine];
    return {
      bodyLines,
      pem: [
        `-----BEGIN ${keyType}PRIVATE KEY-----`,
        ...bodyLines,
        `-----END ${keyType}PRIVATE KEY-----`,
      ].join("\n"),
    };
  });

test("S3a (500 trials): redactSecrets ALWAYS strips passwords, passphrases, PEM private keys, setup/invite codes, and Bearer tokens from SSH logs", () => {
  fc.assert(
    fc.property(
      secretValueArb,
      secretValueArb,
      pemKeyArb,
      setupCodeArb,
      inviteCodeArb,
      tokenArb,
      fc.stringMatching(/^[A-Za-z0-9_-]{12,32}$/),
      fc.boolean(),
      (password, passphrase, pemObj, setupCode, inviteCode, bearerToken, kvSecret, wrapAnsi) => {
        const ansi = (s) => (wrapAnsi ? `\x1b[31m${s}\x1b[0m` : s);
        const simulatedOutput = [
          `[sudo] password for deploy: ${ansi(password)}`,
          `Connecting with passphrase ${ansi(passphrase)} ok`,
          `Key dump:\n${pemObj.pem}`,
          `Setup code: ${ansi(setupCode)}`,
          `Invite: ${inviteCode}`,
          `Authorization: Bearer ${bearerToken}`,
          `CLOWDER_S3_SECRET_ACCESS_KEY=${kvSecret}`,
          `password=${kvSecret} secret:${kvSecret}`,
        ].join("\n");

        const redacted = steps.redactSecrets(simulatedOutput, [password, passphrase, pemObj.pem]);

        assert.equal(redacted.includes(password), false, "Password leaked in redacted text");
        assert.equal(redacted.includes(passphrase), false, "Passphrase leaked in redacted text");
        assert.equal(redacted.includes(pemObj.pem), false, "PEM block leaked in redacted text");
        for (const line of pemObj.bodyLines) {
          assert.equal(redacted.includes(line), false, "PEM body line leaked in redacted text");
        }
        assert.equal(redacted.includes(setupCode), false, "Setup code leaked in redacted text");
        assert.equal(redacted.includes(inviteCode), false, "Invite code leaked in redacted text");
        assert.equal(redacted.includes(bearerToken), false, "Bearer token leaked in redacted text");
        assert.equal(redacted.includes(kvSecret), false, "Key-value secret leaked in redacted text");
        // No raw ANSI escape codes remain
        assert.equal(redacted.includes("\x1b["), false, "ANSI escape remained after redaction");
      },
    ),
    { numRuns: 500 },
  );
});

test("S3b (500 trials): createProgressParser streaming output events NEVER leak passwords, passphrases, PEM keys, setup codes, or Bearer tokens", () => {
  fc.assert(
    fc.property(
      secretValueArb,
      secretValueArb,
      pemKeyArb,
      setupCodeArb,
      tokenArb,
      fc.integer({ min: 3, max: 25 }),
      (password, passphrase, pemObj, setupCode, bearerToken, chunkSize) => {
        const parser = steps.createProgressParser({
          deployId: "deploy-prop-1",
          secrets: [password, passphrase, pemObj.pem],
        });

        const fullStream = [
          `[CLOWDER_STEP:install] Using password ${password} and passphrase ${passphrase}`,
          `==> Uploading key`,
          pemObj.pem,
          `[CLOWDER_STEP:register] token Bearer ${bearerToken}`,
          `Setup ready: ${setupCode}`,
          `Готово: Clowder server ready`,
        ].join("\n") + "\n";

        // Feed in arbitrary fragmented chunks to verify chunk-boundary buffering + redaction
        const events = [];
        for (let i = 0; i < fullStream.length; i += chunkSize) {
          events.push(...parser.push(fullStream.slice(i, i + chunkSize), "stdout"));
        }
        events.push(...parser.flush("stdout"));
        events.push(parser.setStep("ready", "completed", `Done ${password} Bearer ${bearerToken} ${setupCode}`));

        const serialized = JSON.stringify(events);
        assert.equal(serialized.includes(password), false, "Password leaked in progress events");
        assert.equal(serialized.includes(passphrase), false, "Passphrase leaked in progress events");
        for (const line of pemObj.bodyLines) {
          assert.equal(serialized.includes(line), false, "PEM key body line leaked in progress events");
        }
        assert.equal(serialized.includes(setupCode), false, "Setup code leaked in progress events");
        assert.equal(serialized.includes(bearerToken), false, "Bearer token leaked in progress events");
      },
    ),
    { numRuns: 500 },
  );
});

"use strict";

/**
 * Pure step builders, strict input validators, parsers, and secret redaction
 * for automated SSH deployment of clowder-server onto a user's VPS.
 *
 * Aligned with Wave 0 contract `types/global/netcatty-bridge-vps-deploy.d.ts`
 * and `server/install.sh` / `clowder-server` JSON + step-marker contract (#11).
 *
 * Security invariants:
 * - Zero unescaped shell interpolation: every dynamic argument is validated
 *   against strict allowlists and POSIX-quoted via quoteShellArg().
 * - Secrets (SSH/sudo passwords, private keys, passphrases, setup codes,
 *   invite codes, tokens, account passwords) are always redacted before
 *   reaching progress logs or error replies.
 * - Private/loopback/reserved IPv4 addresses are rejected for Let's Encrypt
 *   sslip.io auto-domains with an actionable `private_ip_sslip` error.
 */

const nodeCrypto = require("node:crypto");
const { parseServerCode } = require("./codes.cjs");

const DEPLOY_STEPS = Object.freeze(["preflight", "install", "https", "register", "ready"]);

const STEP_PROGRESS = Object.freeze({
  preflight: 10,
  install: 45,
  https: 75,
  register: 90,
  ready: 100,
});

const PREFLIGHT_BEGIN = "___CLOWDER_PREFLIGHT_BEGIN___";
const PREFLIGHT_END = "___CLOWDER_PREFLIGHT_END___";
const CODE_BEGIN = "___CLOWDER_CODE_BEGIN___";
const CODE_END = "___CLOWDER_CODE_END___";

const SHELL_META_RE = /[\0\r\n\t ;|&`$\\'\"(){}[\]<>!*?~#%]/;
const DOMAIN_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const SAFE_PATH_RE = /^\/[A-Za-z0-9._/@:+-]+$/;
const SAFE_USERNAME_RE = /^[A-Za-z0-9._-]+$/;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const SETUP_RAW_CODE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;
const PEM_PRIVATE_KEY_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/;
const PEM_PRIVATE_KEY_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/;
const PEM_PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/g;

const SUPPORTED_OS_MAP = Object.freeze({
  ubuntu: new Set(["22.04", "24.04"]),
  debian: new Set(["12", "13"]),
});

const VALID_AUTH_METHODS = new Set([
  "password",
  "key",
  "agent",
  "auto",
  "certificate",
  "keyboard-interactive",
]);

class DeployError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = "DeployError";
    this.code = code || "unknown";
    if (extra && typeof extra === "object") {
      Object.assign(this, extra);
    }
  }
}

/**
 * POSIX single-quote shell escaping. Rejects NUL bytes because POSIX shell
 * strings and execve argv cannot represent embedded NUL bytes safely.
 */
function quoteShellArg(value) {
  const s = String(value);
  if (s.includes("\0")) {
    throw new DeployError("bad_input", "Shell argument must not contain NUL bytes");
  }
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/**
 * Strictly parse a dotted-quad IPv4 address (no leading zeros, no whitespace).
 * Returns [a, b, c, d] or null.
 */
function parseIpv4(input) {
  if (typeof input !== "string" || input.length < 7 || input.length > 15) return null;
  const parts = input.split(".");
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

/**
 * Check whether an IPv4 address is private, loopback, link-local, CGNAT,
 * unspecified, multicast, or reserved (not routable for Let's Encrypt HTTP-01).
 * RFC 5737 TEST-NET addresses (e.g. 203.0.113.10) are intentionally allowed
 * so automated tests and examples work deterministically.
 */
function isPrivateOrReservedIpv4(ip) {
  const octets = Array.isArray(ip) ? ip : parseIpv4(ip);
  if (!octets) return { blocked: true, reason: "invalid_ipv4" };
  const [a, b] = octets;
  if (a === 0) return { blocked: true, reason: "unspecified" };
  if (a === 10) return { blocked: true, reason: "private_rfc1918" };
  if (a === 100 && b >= 64 && b <= 127) return { blocked: true, reason: "cgnat" };
  if (a === 127) return { blocked: true, reason: "loopback" };
  if (a === 169 && b === 254) return { blocked: true, reason: "link_local" };
  if (a === 172 && b >= 16 && b <= 31) return { blocked: true, reason: "private_rfc1918" };
  if (a === 192 && b === 168) return { blocked: true, reason: "private_rfc1918" };
  if (a >= 224 && a <= 239) return { blocked: true, reason: "multicast" };
  if (a >= 240) return { blocked: true, reason: "reserved" };
  return { blocked: false, reason: null };
}

/**
 * Convert a public IPv4 address into an sslip.io domain (e.g. 203.0.113.10 -> 203-0-113-10.sslip.io).
 * Rejects private/loopback/non-routable IPs and invalid inputs with a clear actionable error.
 */
function buildSslipDomain(ip) {
  if (typeof ip !== "string" || !ip || SHELL_META_RE.test(ip)) {
    throw new DeployError(
      "domain_invalid",
      "Auto-HTTPS via sslip.io requires a valid public IPv4 address (or switch to a custom domain).",
      { step: "preflight" },
    );
  }
  const octets = parseIpv4(ip);
  if (!octets) {
    throw new DeployError(
      "domain_invalid",
      `Cannot build sslip.io domain from "${ip.slice(0, 64)}": a public IPv4 address is required, or specify a custom domain.`,
      { step: "preflight" },
    );
  }
  const check = isPrivateOrReservedIpv4(octets);
  if (check.blocked) {
    throw new DeployError(
      "private_ip_sslip",
      `IP address ${ip} is ${check.reason} and cannot receive a Let's Encrypt certificate via sslip.io. Use a VPS with a public IPv4 address or configure a custom domain pointing to a publicly reachable address.`,
      { step: "preflight", details: check.reason },
    );
  }
  return `${octets.join("-")}.sslip.io`;
}

/**
 * Validate a custom DNS hostname strictly (RFC 1035/1123, zero shell metacharacters).
 */
function validateDomain(domain) {
  if (typeof domain !== "string" || domain.length < 3 || domain.length > 253) {
    throw new DeployError("domain_invalid", "Domain must be a valid hostname (e.g. clowder.example.com).", { step: "preflight" });
  }
  if (SHELL_META_RE.test(domain) || !/^[A-Za-z0-9.-]+$/.test(domain)) {
    throw new DeployError("domain_invalid", "Domain contains disallowed characters.", { step: "preflight" });
  }
  if (domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) {
    throw new DeployError("domain_invalid", "Domain has empty or malformed labels.", { step: "preflight" });
  }
  const lower = domain.toLowerCase();
  if (parseIpv4(lower)) {
    throw new DeployError(
      "domain_invalid",
      "Custom domain must be a DNS hostname, not a raw IPv4 address. Use sslip mode for IP-based HTTPS.",
      { step: "preflight" },
    );
  }
  const labels = lower.split(".");
  if (labels.length < 2) {
    throw new DeployError("domain_invalid", "Domain must include a top-level domain (e.g. clowder.example.com).", { step: "preflight" });
  }
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) {
      throw new DeployError("domain_invalid", `Invalid DNS label "${label}" in domain.`, { step: "preflight" });
    }
  }
  const tld = labels[labels.length - 1];
  if (tld.length < 2 || /^[0-9]+$/.test(tld)) {
    throw new DeployError("domain_invalid", "Domain must end with a valid top-level domain.", { step: "preflight" });
  }
  if (lower === "localhost" || tld === "localhost" || tld === "local" || tld === "internal") {
    throw new DeployError(
      "domain_invalid",
      `Domain "${lower}" is local-only and cannot receive a Let's Encrypt HTTPS certificate.`,
      { step: "preflight" },
    );
  }
  return lower;
}

/**
 * Resolve final deploy domain from domainMode ('sslip' | 'custom'), customDomain,
 * SSH target host, and optional preflight-detected public IPv4.
 */
function resolveDeployDomain({ domainMode = "sslip", customDomain, targetHost, detectedPublicIp } = {}) {
  if (domainMode === "custom") {
    return validateDomain(customDomain);
  }
  if (domainMode === "sslip") {
    if (typeof targetHost === "string" && parseIpv4(targetHost)) {
      return buildSslipDomain(targetHost);
    }
    if (typeof detectedPublicIp === "string" && parseIpv4(detectedPublicIp)) {
      return buildSslipDomain(detectedPublicIp);
    }
    if (typeof targetHost === "string" && targetHost.length > 0 && SHELL_META_RE.test(targetHost)) {
      throw new DeployError("domain_invalid", "Target host contains disallowed characters.", { step: "preflight" });
    }
    throw new DeployError(
      "private_ip_sslip",
      "Could not determine a public IPv4 address for sslip.io auto-domain. Connect using the VPS public IPv4 or choose a custom domain.",
      { step: "preflight" },
    );
  }
  throw new DeployError("bad_input", `Unsupported domainMode "${String(domainMode)}". Expected "sslip" or "custom".`, { step: "preflight" });
}

function validateEmail(email) {
  if (email === undefined || email === null || email === "") return "";
  if (typeof email !== "string" || email.length > 254 || SHELL_META_RE.test(email) || !EMAIL_RE.test(email)) {
    throw new DeployError("bad_input", "Email address is invalid or contains disallowed characters.", { step: "preflight" });
  }
  return email;
}

function validateSafePath(value, fieldName = "path") {
  if (
    typeof value !== "string"
    || value.length === 0
    || value.length > 512
    || SHELL_META_RE.test(value)
    || !SAFE_PATH_RE.test(value)
    || /(^|\/)\.\.($|\/)/.test(value)
  ) {
    throw new DeployError("bad_input", `Invalid ${fieldName}: must be a clean absolute path without shell metacharacters or traversal.`, { step: "preflight" });
  }
  return value;
}

function validateReleaseUrl(url, { allowLocalHttp = false } = {}) {
  if (url === undefined || url === null || url === "") return "";
  if (typeof url !== "string" || url.length > 2048 || /[\0\r\n\t '"`;|&$<>(){}\\]/.test(url)) {
    throw new DeployError("bad_input", "Release URL contains disallowed characters.", { step: "preflight" });
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new DeployError("bad_input", "Release URL is not a valid URL.", { step: "preflight" });
  }
  const isLocalHttp = allowLocalHttp && parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
  if ((parsed.protocol !== "https:" && !isLocalHttp) || parsed.username || parsed.password || !parsed.hostname) {
    throw new DeployError("bad_input", "Release URL must use HTTPS without embedded credentials.", { step: "preflight" });
  }
  return parsed.toString().replace(/\/+$/, "");
}

function validateSha256(sum) {
  if (sum === undefined || sum === null || sum === "") return "";
  if (typeof sum !== "string" || !SHA256_RE.test(sum)) {
    throw new DeployError("bad_input", "SHA-256 checksum must be 64 hexadecimal characters.", { step: "preflight" });
  }
  return sum.toLowerCase();
}

function validateHostAddress(host) {
  if (typeof host !== "string" || host.length === 0 || host.length > 255) {
    throw new DeployError("bad_input", "SSH target host is required.", { step: "preflight" });
  }
  const isBracketed = host.startsWith("[") && host.endsWith("]");
  const candidate = isBracketed ? host.slice(1, -1) : host;
  if (candidate.length === 0 || SHELL_META_RE.test(candidate)) {
    throw new DeployError("bad_input", "SSH target host contains disallowed characters.", { step: "preflight" });
  }
  if (isBracketed) {
    if (candidate.includes(":") && /^[0-9a-fA-F:]+$/.test(candidate) && candidate.length >= 2 && candidate.length <= 45) {
      return candidate;
    }
    throw new DeployError("bad_input", "SSH target host contains disallowed characters.", { step: "preflight" });
  }
  if (parseIpv4(candidate)) return candidate;
  if (candidate.includes(":") && /^[0-9a-fA-F:]+$/.test(candidate) && candidate.length >= 2 && candidate.length <= 45) {
    return candidate;
  }
  const labels = candidate.toLowerCase().split(".");
  if (labels.some((l) => !DOMAIN_LABEL_RE.test(l))) {
    throw new DeployError("bad_input", "SSH target host is not a valid IP address or hostname.", { step: "preflight" });
  }
  return candidate;
}

function validateSshTarget(raw) {
  if (!raw || typeof raw !== "object") {
    throw new DeployError("bad_input", "SSH target configuration is required.", { step: "preflight" });
  }
  const rawHost = raw.host ?? raw.hostname;
  const host = validateHostAddress(rawHost);
  const port = raw.port === undefined || raw.port === null ? 22 : Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DeployError("bad_input", "SSH port must be an integer between 1 and 65535.", { step: "preflight" });
  }
  const username = raw.username;
  if (typeof username !== "string" || username.length === 0 || username.length > 64 || !SAFE_USERNAME_RE.test(username)) {
    throw new DeployError("bad_input", "SSH username is invalid or contains disallowed characters.", { step: "preflight" });
  }
  const authMethod = raw.authMethod || "auto";
  if (typeof authMethod !== "string" || !VALID_AUTH_METHODS.has(authMethod)) {
    throw new DeployError("bad_input", `Unsupported SSH authMethod "${String(authMethod)}".`, { step: "preflight" });
  }
  return {
    ...raw,
    host,
    hostname: host,
    port,
    username,
    authMethod,
  };
}

/**
 * Redact secrets (known credential strings + structured token/key patterns)
 * and strip terminal ANSI control escapes from any log or summary text.
 */
function redactSecrets(text, extraSecrets = []) {
  if (text === undefined || text === null) return "";
  let out = String(text).replace(ANSI_ESCAPE_RE, "");

  const literals = [];
  for (const item of extraSecrets) {
    if (typeof item !== "string" || item.length === 0) continue;
    literals.push(item);
    if (item.includes("\n")) {
      for (const line of item.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length >= 3) {
          literals.push(trimmed);
        }
      }
    }
  }
  literals.sort((a, b) => b.length - a.length);
  for (const secret of literals) {
    if (secret.length < 3) continue;
    out = out.split(secret).join("[REDACTED]");
  }

  out = out
    .replace(PEM_PRIVATE_KEY_BLOCK_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/clowder:setup:[0-9]+:[A-Za-z0-9_-]+/g, "[REDACTED_SETUP_CODE]")
    .replace(/clowder:srv:[0-9]+:[A-Za-z0-9_:/.-]+/g, "[REDACTED_INVITE_CODE]")
    .replace(/clowder:gh:[0-9]+:[A-Za-z0-9_-]+/g, "[REDACTED_INVITE_CODE]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]")
    .replace(/(CLOWDER_S3_SECRET_ACCESS_KEY=)\S+/g, "$1[REDACTED]")
    .replace(/(CLOWDER_S3_ACCESS_KEY_ID=)\S+/g, "$1[REDACTED]")
    .replace(/(\b(?:password|passwd|passphrase|sudo_password|secret|token)\s*[=:]\s*)(\S+)/gi, "$1[REDACTED]")
    .replace(/\[sudo\]\s*password\s+for\s+[^:]+:\s*/gi, "");

  return out;
}

/**
 * Parse /etc/os-release contents and evaluate Clowder server OS support.
 */
function parseOsRelease(raw) {
  const fields = {};
  for (const line of String(raw || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    fields[key] = val;
  }
  const id = (fields.ID || "").toLowerCase();
  const versionId = fields.VERSION_ID || "";
  const prettyName = fields.PRETTY_NAME || (id ? `${id} ${versionId}`.trim() : "unknown");
  const allowedVersions = SUPPORTED_OS_MAP[id];
  const supported = Boolean(allowedVersions && allowedVersions.has(versionId));
  return {
    id: id || "unknown",
    versionId,
    prettyName,
    supported,
  };
}

/**
 * Map uname -m / dpkg architecture to clowder-server binary arch ('amd64' | 'arm64').
 */
function normalizeArch(unameArch, dpkgArch) {
  const candidates = [String(dpkgArch || "").trim().toLowerCase(), String(unameArch || "").trim().toLowerCase()].filter(Boolean);
  for (const raw of candidates) {
    if (raw === "x86_64" || raw === "amd64") {
      return { raw: String(unameArch || dpkgArch || raw).trim(), normalized: "amd64", supported: true };
    }
    if (raw === "aarch64" || raw === "arm64") {
      return { raw: String(unameArch || dpkgArch || raw).trim(), normalized: "arm64", supported: true };
    }
  }
  const raw = String(unameArch || dpkgArch || "unknown").trim();
  return { raw, normalized: null, supported: false };
}

/**
 * Parse ss/netstat output for a listening port (80, 443, or 8787).
 * Caddy holding 80/443 is allowed (install.sh preserves foreign Caddy sites).
 */
function parsePortListeners(raw, port) {
  const lines = String(raw || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return { port, inUse: false, occupiedByCaddy: false, process: undefined, raw: "" };
  }
  const allCaddy = (port === 80 || port === 443) && lines.every((line) => /\bcaddy\b/i.test(line));
  if (allCaddy) {
    return { port, inUse: true, occupiedByCaddy: true, process: "caddy", raw: lines.join("\n") };
  }
  const nonCaddy = lines.find((line) => !/\bcaddy\b/i.test(line)) || lines[0];
  let processName;
  const usersMatch = nonCaddy.match(/users:\(\("([^"]+)"/);
  if (usersMatch) {
    processName = usersMatch[1];
  } else {
    const slashMatch = nonCaddy.match(/\d+\/([A-Za-z0-9._-]+)/);
    if (slashMatch) processName = slashMatch[1];
  }
  return {
    port,
    inUse: true,
    occupiedByCaddy: false,
    process: processName || "unknown",
    raw: nonCaddy,
  };
}

function toPublicPortCheck(parsed) {
  const out = { port: parsed.port, inUse: parsed.inUse };
  if (parsed.process) out.process = parsed.process;
  return out;
}

/**
 * Wrap a bash command for root or sudo execution.
 * When useSudoStdin=true, password MUST be written to stdin, NEVER embedded in argv.
 */
function wrapWithPrivilege(command, { isRoot = true, useSudoStdin = false } = {}) {
  if (isRoot) return command;
  if (useSudoStdin) {
    return `sudo -S -p '' -- /bin/bash -lc ${quoteShellArg(command)}`;
  }
  return `sudo -n -- /bin/bash -lc ${quoteShellArg(command)}`;
}

/**
 * Build a single read-only preflight probe command.
 * Output is bracketed by PREFLIGHT_BEGIN / PREFLIGHT_END so MOTD banners cannot corrupt parsing.
 */
function buildPreflightCommand({ installRoot = "" } = {}) {
  const root = installRoot ? validateSafePath(installRoot, "installRoot") : "";
  const rootAssign = root ? `R=${quoteShellArg(root)}` : "R=''";
  return [
    "set +e",
    rootAssign,
    `printf '%s\\n' ${quoteShellArg(PREFLIGHT_BEGIN)}`,
    'printf "UID=%s\\n" "$(id -u 2>/dev/null || echo "")"',
    'printf "USER=%s\\n" "$(id -un 2>/dev/null || echo "")"',
    'printf "SUDO=%s\\n" "$(command -v sudo 2>/dev/null || true)"',
    'if [ "$(id -u 2>/dev/null)" = "0" ]; then printf "SUDO_NOPASS=yes\\n"; elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then printf "SUDO_NOPASS=yes\\n"; else printf "SUDO_NOPASS=no\\n"; fi',
    'printf "ARCH_UNAME=%s\\n" "$(uname -m 2>/dev/null || true)"',
    'printf "ARCH_DPKG=%s\\n" "$(dpkg --print-architecture 2>/dev/null || true)"',
    'if command -v systemctl >/dev/null 2>&1; then printf "SYSTEMD=yes\\n"; else printf "SYSTEMD=no\\n"; fi',
    'printf "PUBLIC_IP=%s\\n" "$( (ip -4 route get 1.1.1.1 2>/dev/null || true) | awk \'{for(i=1;i<NF;i++) if($i=="src") {print $(i+1); exit}}\' )"',
    'printf "HOSTNAME_IPS=%s\\n" "$(hostname -I 2>/dev/null || true)"',
    'printf "DISK_FREE_MB=%s\\n" "$(df -Pm "${R:-/}" 2>/dev/null | awk \'NR==2 {print $4}\')"',
    'printf "MEM_TOTAL_MB=%s\\n" "$(awk \'/^MemTotal:/ {printf "%d", $2/1024}\' /proc/meminfo 2>/dev/null || true)"',
    'if [ -x "${R}/opt/clowder/bin/clowder-server" ]; then printf "INSTALLED_BIN=yes\\n"; printf "INSTALLED_VERSION=%s\\n" "$("${R}/opt/clowder/bin/clowder-server" version 2>/dev/null || true)"; else printf "INSTALLED_BIN=no\\n"; fi',
    'if [ -f "${R}/opt/clowder/install.sh" ]; then printf "KEPT_SCRIPT=yes\\n"; else printf "KEPT_SCRIPT=no\\n"; fi',
    'printf "SERVICE_ACTIVE=%s\\n" "$(systemctl is-active clowder-server 2>/dev/null || true)"',
    'printf "CADDY_ACTIVE=%s\\n" "$(systemctl is-active caddy 2>/dev/null || true)"',
    'printf "SECTION:OS_RELEASE\\n"; [ -r "${R}/etc/os-release" ] && cat "${R}/etc/os-release" 2>/dev/null || true',
    'printf "\\nSECTION:INSTALL_STATE\\n"; [ -r "${R}/etc/clowder/install.state" ] && cat "${R}/etc/clowder/install.state" 2>/dev/null || true',
    'printf "\\nSECTION:SERVER_ENV\\n"; [ -r "${R}/etc/clowder/server.env" ] && cat "${R}/etc/clowder/server.env" 2>/dev/null || true',
    'printf "\\nSECTION:PORT_80\\n"; if command -v ss >/dev/null 2>&1; then ss -ltnpH "( sport = :80 )" 2>/dev/null | head -n 5; fi',
    'printf "\\nSECTION:PORT_443\\n"; if command -v ss >/dev/null 2>&1; then ss -ltnpH "( sport = :443 )" 2>/dev/null | head -n 5; fi',
    'printf "\\nSECTION:PORT_8787\\n"; if command -v ss >/dev/null 2>&1; then ss -ltnpH "( sport = :8787 )" 2>/dev/null | head -n 5; fi',
    `printf '\\n%s\\n' ${quoteShellArg(PREFLIGHT_END)}`,
  ].join("; ");
}

function parseKeyValueLines(raw) {
  const out = {};
  for (const line of String(raw || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Parse preflight stdout into a structured VpsDeployPreflightInfo object
 * plus internal metadata (`_meta`) for deployment orchestration.
 */
function parsePreflightOutput(stdout, { hasSudoPassword = false } = {}) {
  const raw = String(stdout || "");
  const startIdx = raw.indexOf(PREFLIGHT_BEGIN);
  const endIdx = raw.indexOf(PREFLIGHT_END);
  const body = startIdx >= 0 && endIdx > startIdx
    ? raw.slice(startIdx + PREFLIGHT_BEGIN.length, endIdx)
    : raw;

  const kv = {};
  const sections = {
    OS_RELEASE: [],
    INSTALL_STATE: [],
    SERVER_ENV: [],
    PORT_80: [],
    PORT_443: [],
    PORT_8787: [],
  };
  let currentSection = null;
  for (const line of body.split(/\r?\n/)) {
    const secMatch = line.match(/^SECTION:([A-Z0-9_]+)$/);
    if (secMatch) {
      currentSection = secMatch[1];
      if (!sections[currentSection]) sections[currentSection] = [];
      continue;
    }
    if (currentSection) {
      sections[currentSection].push(line);
    } else {
      const eq = line.indexOf("=");
      if (eq > 0) {
        kv[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
      }
    }
  }

  const osInfo = parseOsRelease(sections.OS_RELEASE.join("\n"));
  const archInfo = normalizeArch(kv.ARCH_UNAME, kv.ARCH_DPKG);
  const hasSystemd = kv.SYSTEMD === "yes";

  const uid = Number.parseInt(kv.UID || "", 10);
  const isRoot = uid === 0;
  const hasSudo = Boolean(kv.SUDO && kv.SUDO.length > 0);
  const sudoNoPass = isRoot || kv.SUDO_NOPASS === "yes";
  const sudoRequiresPassword = !isRoot && hasSudo && !sudoNoPass;

  const port80 = parsePortListeners(sections.PORT_80.join("\n"), 80);
  const port443 = parsePortListeners(sections.PORT_443.join("\n"), 443);
  const port8787 = parsePortListeners(sections.PORT_8787.join("\n"), 8787);

  const installState = parseKeyValueLines(sections.INSTALL_STATE.join("\n"));
  const serverEnv = parseKeyValueLines(sections.SERVER_ENV.join("\n"));

  const installedBin = kv.INSTALLED_BIN === "yes";
  const installIncomplete = installState.install_incomplete === "1";
  const alreadyInstalled = installedBin && !installIncomplete;
  const existingVersion = kv.INSTALLED_VERSION || installState.version || undefined;
  const existingUrl = installState.url || serverEnv.CLOWDER_URL || undefined;
  let existingDomain = installState.domain || undefined;
  if (!existingDomain && existingUrl) {
    try {
      existingDomain = new URL(existingUrl).hostname;
    } catch {
      existingDomain = undefined;
    }
  }
  const serviceActive = kv.SERVICE_ACTIVE === "active";
  const caddyActive = kv.CADDY_ACTIVE === "active";

  let publicIp;
  const ipCandidates = [
    kv.PUBLIC_IP,
    ...(kv.HOSTNAME_IPS ? kv.HOSTNAME_IPS.split(/\s+/) : []),
  ].filter(Boolean);
  for (const candidate of ipCandidates) {
    if (parseIpv4(candidate) && !isPrivateOrReservedIpv4(candidate).blocked) {
      publicIp = candidate;
      break;
    }
  }

  let suggestedSslipDomain;
  if (publicIp) {
    try {
      suggestedSslipDomain = buildSslipDomain(publicIp);
    } catch {
      suggestedSslipDomain = undefined;
    }
  }

  const diskFreeMb = Number.isFinite(Number.parseInt(kv.DISK_FREE_MB, 10))
    ? Number.parseInt(kv.DISK_FREE_MB, 10)
    : null;
  const memoryMb = Number.isFinite(Number.parseInt(kv.MEM_TOTAL_MB, 10))
    ? Number.parseInt(kv.MEM_TOTAL_MB, 10)
    : null;

  const blockers = [];
  const warnings = [];

  if (!osInfo.supported) {
    blockers.push({
      code: "unsupported_os",
      message: `Unsupported OS: ${osInfo.prettyName}. Supported systems: Ubuntu 22.04/24.04 or Debian 12/13.`,
    });
  }
  if (!archInfo.supported) {
    blockers.push({
      code: "unsupported_arch",
      message: `Unsupported CPU architecture: ${archInfo.raw}. Required: amd64 (x86_64) or arm64 (aarch64).`,
    });
  }
  if (!hasSystemd) {
    blockers.push({
      code: "no_systemd",
      message: "systemd (systemctl) is required to run clowder-server.",
    });
  }
  if (!isRoot && !hasSudo) {
    blockers.push({
      code: "no_sudo",
      message: "Root access or sudo is required to install clowder-server, but current user is not root and sudo is not installed.",
    });
  } else if (sudoRequiresPassword && !hasSudoPassword) {
    blockers.push({
      code: "no_sudo",
      message: "sudo requires a password on this VPS. Provide the sudo/SSH password or configure passwordless sudo.",
    });
  }
  if (!alreadyInstalled) {
    if (port80.inUse && !port80.occupiedByCaddy) {
      blockers.push({
        code: "port_in_use",
        message: `Port 80 is already in use by ${port80.process}. Stop it or free port 80 for Let's Encrypt HTTPS.`,
      });
    }
    if (port443.inUse && !port443.occupiedByCaddy) {
      blockers.push({
        code: "port_in_use",
        message: `Port 443 is already in use by ${port443.process}. Stop it or free port 443 for Caddy HTTPS.`,
      });
    }
  }

  if (diskFreeMb !== null && diskFreeMb < 512) {
    warnings.push(`Low free disk space (${diskFreeMb} MB available). At least 512 MB is recommended.`);
  }
  if (memoryMb !== null && memoryMb < 384) {
    warnings.push(`Low RAM detected (${memoryMb} MB). At least 512 MB RAM is recommended.`);
  }
  if (installIncomplete) {
    warnings.push("A previous incomplete clowder-server installation was detected and will be resumed cleanly.");
  }

  const info = {
    reachable: true,
    osId: osInfo.id,
    osVersion: osInfo.versionId,
    osPrettyName: osInfo.prettyName,
    osSupported: osInfo.supported,
    arch: archInfo.normalized || archInfo.raw,
    archSupported: archInfo.supported,
    hasSystemd,
    isRoot,
    hasSudo,
    sudoRequiresPassword,
    ...(publicIp ? { publicIp } : {}),
    ...(suggestedSslipDomain ? { suggestedSslipDomain } : {}),
    ports: {
      http80: toPublicPortCheck(port80),
      https443: toPublicPortCheck(port443),
      clowder8787: toPublicPortCheck(port8787),
    },
    alreadyInstalled,
    ...(existingVersion ? { existingVersion } : {}),
    ...(existingDomain ? { existingDomain } : {}),
    ...(alreadyInstalled ? { existingHealthy: serviceActive } : {}),
    warnings,
    blockers,
  };

  Object.defineProperty(info, "_meta", {
    enumerable: false,
    value: {
      sudoNoPass,
      installIncomplete,
      existingUrl,
      serviceActive,
      caddyActive,
      hasKeptScript: kv.KEPT_SCRIPT === "yes",
      username: kv.USER || "",
    },
  });

  return info;
}

/**
 * Build a command + stdin payload to upload install.sh safely via base64
 * with remote SHA-256 verification before marking executable (0700).
 */
function buildUploadScriptCommand(scriptContent, remotePath) {
  if (typeof scriptContent !== "string" || scriptContent.length === 0) {
    throw new DeployError("bad_input", "install.sh content is required.", { step: "install" });
  }
  const safeRemote = validateSafePath(remotePath, "remoteScriptPath");
  const buf = Buffer.from(scriptContent, "utf8");
  const sha256 = nodeCrypto.createHash("sha256").update(buf).digest("hex");
  const b64 = buf.toString("base64");
  const quoted = quoteShellArg(safeRemote);
  const command = [
    "set -euo pipefail",
    "umask 077",
    `dir="$(dirname -- ${quoted})"`,
    'mkdir -p -m 0700 -- "$dir"',
    'chmod 0700 -- "$dir" 2>/dev/null || true',
    `base64 -d > ${quoted}`,
    `got="$(sha256sum -- ${quoted} | awk '{print $1}')"`,
    `if [ "$got" != ${quoteShellArg(sha256)} ]; then rm -f -- ${quoted}; echo "upload sha256 mismatch" >&2; exit 42; fi`,
    `chmod 0700 -- ${quoted}`,
  ].join(" && ");
  return {
    command,
    stdin: b64 + "\n",
    sha256,
    remotePath: safeRemote,
  };
}

/**
 * Build the non-interactive `install.sh install` invocation with strict validation
 * and POSIX single-quote escaping for every parameter.
 */
function buildInstallCommand({
  scriptPath,
  domain,
  domainAutoSslip = false,
  nonInteractive = false,
  email = "",
  binaryPath = "",
  releaseUrl = "",
  sha256 = "",
  setupCodeFile,
  installRoot = "",
  listen = "",
  healthWait,
  httpsWait,
  publicIpOverride = "",
  releaseProto = "",
  allowLocalHttp = false,
  extraPath = "",
} = {}) {
  const safeScript = validateSafePath(scriptPath, "scriptPath");
  const safeCodeFile = validateSafePath(setupCodeFile, "setupCodeFile");
  const safeEmail = validateEmail(email);
  const safeSha256 = validateSha256(sha256);

  if (binaryPath && releaseUrl) {
    throw new DeployError("bad_input", "Specify either binaryPath or releaseUrl, not both.", { step: "install" });
  }
  if (!binaryPath && !releaseUrl) {
    throw new DeployError("bad_input", "Either releaseUrl or binaryPath is required for install.", { step: "install" });
  }

  const envParts = ["LC_ALL=C.UTF-8", "DEBIAN_FRONTEND=noninteractive"];
  if (installRoot) {
    envParts.push(`CLOWDER_INSTALL_ROOT=${quoteShellArg(validateSafePath(installRoot, "installRoot"))}`);
  }
  if (listen) {
    if (typeof listen !== "string" || !/^[0-9a-zA-Z.:[\]-]+$/.test(listen)) {
      throw new DeployError("bad_input", "Invalid listen address.", { step: "install" });
    }
    envParts.push(`CLOWDER_INSTALL_LISTEN=${quoteShellArg(listen)}`);
  }
  if (healthWait !== undefined && healthWait !== null) {
    const hw = Number(healthWait);
    if (!Number.isInteger(hw) || hw < 1 || hw > 600) {
      throw new DeployError("bad_input", "Invalid healthWait seconds.", { step: "install" });
    }
    envParts.push(`CLOWDER_INSTALL_HEALTH_WAIT=${quoteShellArg(String(hw))}`);
  }
  if (httpsWait !== undefined && httpsWait !== null) {
    const sw = Number(httpsWait);
    if (!Number.isInteger(sw) || sw < 1 || sw > 600) {
      throw new DeployError("bad_input", "Invalid httpsWait seconds.", { step: "install" });
    }
    envParts.push(`CLOWDER_INSTALL_HTTPS_WAIT=${quoteShellArg(String(sw))}`);
  }
  if (publicIpOverride) {
    if (!parseIpv4(publicIpOverride)) {
      throw new DeployError("bad_input", "Invalid publicIpOverride.", { step: "install" });
    }
    envParts.push(`CLOWDER_INSTALL_PUBLIC_IP=${quoteShellArg(publicIpOverride)}`);
  }
  if (releaseProto) {
    if (typeof releaseProto !== "string" || !/^=?[a-z,]+$/.test(releaseProto)) {
      throw new DeployError("bad_input", "Invalid releaseProto.", { step: "install" });
    }
    envParts.push(`CLOWDER_INSTALL_RELEASE_PROTO=${quoteShellArg(releaseProto)}`);
  }
  if (extraPath) {
    const safeExtra = validateSafePath(extraPath, "extraPath");
    envParts.push(`PATH=${quoteShellArg(safeExtra)}:"$PATH"`);
  }

  const args = ["bash", quoteShellArg(safeScript), "install"];
  if (domainAutoSslip) {
    args.push("--domain-auto-sslip");
  } else {
    const safeDomain = validateDomain(domain);
    args.push("--domain", quoteShellArg(safeDomain));
  }
  if (nonInteractive) {
    args.push("--non-interactive");
  }
  if (safeEmail) {
    args.push("--email", quoteShellArg(safeEmail));
  }
  if (binaryPath) {
    args.push("--binary", quoteShellArg(validateSafePath(binaryPath, "binaryPath")));
  } else {
    args.push("--release-url", quoteShellArg(validateReleaseUrl(releaseUrl, { allowLocalHttp })));
  }
  if (safeSha256) {
    args.push("--sha256", quoteShellArg(safeSha256));
  }
  args.push("--setup-code-file", quoteShellArg(safeCodeFile));

  return `${envParts.join(" ")} ${args.join(" ")} < /dev/null`;
}

/**
 * Read the one-time setup code file and delete it immediately in the same SSH
 * call so the secret is never left on the VPS filesystem.
 */
function buildReadAndDeleteSetupCodeCommand(setupCodeFile) {
  const safePath = validateSafePath(setupCodeFile, "setupCodeFile");
  const q = quoteShellArg(safePath);
  return [
    `f=${q}`,
    'if [ ! -f "$f" ]; then exit 44; fi',
    'chmod 0600 -- "$f" 2>/dev/null || true',
    `printf '%s\\n' ${quoteShellArg(CODE_BEGIN)}`,
    'cat -- "$f"',
    'rc=$?',
    'rm -f -- "$f"',
    `printf '\\n%s\\n' ${quoteShellArg(CODE_END)}`,
    'exit "$rc"',
  ].join("; ");
}

/**
 * Generate a fresh setup code on an already-installed VPS without modifying data.
 */
function buildExistingSetupCodeCommand({
  wrapperPath = "/usr/local/bin/clowder-server",
  serverUrl,
  setupCodeFile,
  role = "admin",
  installRoot = "",
  extraPath = "",
} = {}) {
  const safeWrapper = validateSafePath(wrapperPath, "wrapperPath");
  const safeCodeFile = validateSafePath(setupCodeFile, "setupCodeFile");
  if (role !== "admin" && role !== "user") {
    throw new DeployError("bad_input", "Setup code role must be 'admin' or 'user'.", { step: "register" });
  }
  const root = installRoot ? validateSafePath(installRoot, "installRoot") : "";
  const dataDir = `${root}/var/lib/clowder`;
  const envParts = [];
  if (root) {
    envParts.push(`CLOWDER_INSTALL_ROOT=${quoteShellArg(root)}`);
    envParts.push(`CLOWDER_DATA=${quoteShellArg(dataDir)}`);
  }
  if (extraPath) {
    envParts.push(`PATH=${quoteShellArg(validateSafePath(extraPath, "extraPath"))}:"$PATH"`);
  }
  const urlArg = serverUrl ? `--url ${quoteShellArg(validateReleaseUrl(serverUrl, { allowLocalHttp: true }))}` : "";
  const prefix = envParts.length ? `${envParts.join(" ")} ` : "";
  const qCode = quoteShellArg(safeCodeFile);
  const qStage = quoteShellArg(`${dataDir}/.setup-code-ssh`);
  return [
    "set -euo pipefail",
    "umask 077",
    `mkdir -p -- "$(dirname -- ${qCode})"`,
    `chmod 0700 -- "$(dirname -- ${qCode})" 2>/dev/null || true`,
    `rm -f -- ${qStage} ${qCode}`,
    `${prefix}${quoteShellArg(safeWrapper)} setup-code --role ${quoteShellArg(role)} ${urlArg} --out ${qStage} >/dev/null`,
    `install -m 0600 ${qStage} ${qCode}`,
    `rm -f -- ${qStage}`,
  ].join(" && ");
}

/**
 * Extract and validate setup code & server URL from delimited SSH output.
 * Never echoes raw secret text in error messages.
 */
function extractSetupCode(stdout, expectedUrl = "") {
  const raw = String(stdout || "");
  const startIdx = raw.indexOf(CODE_BEGIN);
  const endIdx = raw.indexOf(CODE_END);
  const block = startIdx >= 0 && endIdx > startIdx
    ? raw.slice(startIdx + CODE_BEGIN.length, endIdx)
    : raw;

  const lines = block
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    if (line.startsWith("clowder:setup:")) {
      const parsed = parseServerCode(line);
      if (parsed.kind === "setup") {
        return {
          pasteCode: line,
          setupCode: parsed.setupCode,
          serverUrl: parsed.url,
        };
      }
    }
  }
  for (const line of lines) {
    if (SETUP_RAW_CODE_RE.test(line)) {
      const url = expectedUrl ? expectedUrl.replace(/\/+$/, "") : "";
      const pasteCode = url
        ? "clowder:setup:1:" + Buffer.from(JSON.stringify({ url, code: line })).toString("base64url")
        : line;
      return {
        pasteCode,
        setupCode: line,
        serverUrl: url,
      };
    }
  }
  throw new DeployError("register_failed", "Failed to read a valid Clowder setup code from the VPS.", { step: "register" });
}

function buildDeleteRemotePathsCommand(paths) {
  const safe = (Array.isArray(paths) ? paths : [paths])
    .filter(Boolean)
    .map((p) => {
      const clean = validateSafePath(p, "cleanupPath");
      if (clean === "/" || clean === "/tmp" || clean === "/opt" || clean === "/var" || clean === "/etc") {
        throw new DeployError("bad_input", `Refusing to delete protected path "${clean}".`);
      }
      return quoteShellArg(clean);
    });
  if (safe.length === 0) return "true";
  return `rm -rf -- ${safe.join(" ")}`;
}

/**
 * Build status command (tries --json first, falls back to standard text output).
 */
function buildStatusCommand({
  scriptPath = "/opt/clowder/install.sh",
  installRoot = "",
  listen = "",
  extraPath = "",
  json = true,
} = {}) {
  const safeScript = validateSafePath(scriptPath, "scriptPath");
  const envParts = ["LC_ALL=C.UTF-8"];
  if (installRoot) envParts.push(`CLOWDER_INSTALL_ROOT=${quoteShellArg(validateSafePath(installRoot, "installRoot"))}`);
  if (listen) {
    if (!/^[0-9a-zA-Z.:[\]-]+$/.test(listen)) throw new DeployError("bad_input", "Invalid listen address.");
    envParts.push(`CLOWDER_INSTALL_LISTEN=${quoteShellArg(listen)}`);
  }
  if (extraPath) envParts.push(`PATH=${quoteShellArg(validateSafePath(extraPath, "extraPath"))}:"$PATH"`);
  const envStr = envParts.join(" ");
  const qScript = quoteShellArg(safeScript);
  if (!json) {
    return `${envStr} bash ${qScript} status`;
  }
  return `out="$(${envStr} bash ${qScript} status --json 2>&1)"; rc=$?; if [ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q '{'; then printf '%s\\n' "$out"; else ${envStr} bash ${qScript} status; fi`;
}

/**
 * Parse status output into VpsDeployStatusInfo from JSON mode (`install.sh status --json`)
 * or legacy human text mode (`install.sh status`).
 */
function parseStatusOutput(stdout, stderr = "", exitCode = 0, extraSecrets = []) {
  const cleanStdout = redactSecrets(stdout, extraSecrets);
  const cleanStderr = redactSecrets(stderr, extraSecrets);
  const trimmed = cleanStdout.trim();

  const jsonCandidate = extractJsonObject(trimmed);
  if (jsonCandidate) {
    const domain = typeof jsonCandidate.domain === "string" && jsonCandidate.domain ? jsonCandidate.domain : null;
    const url = typeof jsonCandidate.url === "string" && jsonCandidate.url
      ? jsonCandidate.url
      : typeof jsonCandidate.serverUrl === "string" && jsonCandidate.serverUrl
        ? jsonCandidate.serverUrl
        : domain
          ? `https://${domain}`
          : null;
    return {
      installed: jsonCandidate.installed !== undefined ? Boolean(jsonCandidate.installed) : true,
      ...(jsonCandidate.installIncomplete !== undefined ? { installIncomplete: Boolean(jsonCandidate.installIncomplete) } : {}),
      version: typeof jsonCandidate.version === "string" && jsonCandidate.version ? jsonCandidate.version : null,
      domain,
      url,
      listen: typeof jsonCandidate.listen === "string" && jsonCandidate.listen ? jsonCandidate.listen : null,
      healthy: Boolean(jsonCandidate.healthy),
      ...(jsonCandidate.localHealthy !== undefined ? { localHealthy: Boolean(jsonCandidate.localHealthy) } : {}),
      ...(jsonCandidate.httpsHealthy !== undefined ? { httpsHealthy: Boolean(jsonCandidate.httpsHealthy) } : {}),
      ...(jsonCandidate.serviceActive !== undefined ? { serviceActive: Boolean(jsonCandidate.serviceActive) } : {}),
      ...(jsonCandidate.caddyActive !== undefined ? { caddyActive: Boolean(jsonCandidate.caddyActive) } : {}),
      setupCodeReady: jsonCandidate.setupCodeReady !== undefined ? Boolean(jsonCandidate.setupCodeReady) : Boolean(jsonCandidate.installed && jsonCandidate.healthy),
      raw: jsonCandidate,
    };
  }

  const serviceMatch = cleanStdout.match(/служба:\s*(\S+)/i);
  const caddyMatch = cleanStdout.match(/caddy:\s*([^,\n]+)/i);
  const versionMatch = cleanStdout.match(/версия программы:\s*(\S+)/i)
    || cleanStdout.match(/"version"\s*:\s*"([^"]+)"/);
  const instanceMatch = cleanStdout.match(/instanceId:\s*([0-9a-f]{32})/i)
    || cleanStdout.match(/"instanceId"\s*:\s*"([0-9a-f]{32})"/i);
  const localInfoMatch = cleanStdout.match(/локально:\s*(\{[^\n]+\})/i);
  const httpsInfoMatch = cleanStdout.match(/https:\s*(\{[^\n]+\})/i);

  const serviceActive = serviceMatch ? serviceMatch[1].trim() === "active" : false;
  const caddyActive = caddyMatch ? caddyMatch[1].trim() === "active" : undefined;
  let localInfo = null;
  let httpsInfo = null;
  if (localInfoMatch) {
    try { localInfo = JSON.parse(localInfoMatch[1]); } catch { /* ignore */ }
  }
  if (httpsInfoMatch) {
    try { httpsInfo = JSON.parse(httpsInfoMatch[1]); } catch { /* ignore */ }
  }
  const info = httpsInfo || localInfo;
  const installed = Boolean(versionMatch || serviceMatch || info);
  const localHealthy = Boolean(localInfo && localInfo.name === "clowder-server");
  const httpsHealthy = Boolean(httpsInfo && httpsInfo.name === "clowder-server");
  const healthy = exitCode === 0 && serviceActive && (httpsHealthy || localHealthy);

  return {
    installed,
    installIncomplete: false,
    version: versionMatch ? versionMatch[1] : (info?.version || null),
    domain: null,
    url: null,
    listen: null,
    healthy,
    localHealthy,
    httpsHealthy,
    serviceActive,
    ...(caddyActive !== undefined ? { caddyActive } : {}),
    setupCodeReady: installed && serviceActive,
    raw: {
      text: cleanStdout || cleanStderr,
      ...(instanceMatch ? { instanceId: instanceMatch[1] } : info?.instanceId ? { instanceId: info.instanceId } : {}),
    },
  };
}

/**
 * Build doctor command (prefers install.sh doctor --json so UFW checks are included,
 * falls back to clowder-server doctor --json, then standard text output).
 */
function buildDoctorCommand({
  scriptPath = "/opt/clowder/install.sh",
  wrapperPath = "/usr/local/bin/clowder-server",
  installRoot = "",
  listen = "",
  extraPath = "",
  json = true,
} = {}) {
  const safeScript = validateSafePath(scriptPath, "scriptPath");
  const safeWrapper = validateSafePath(wrapperPath, "wrapperPath");
  const envParts = ["LC_ALL=C.UTF-8"];
  if (installRoot) envParts.push(`CLOWDER_INSTALL_ROOT=${quoteShellArg(validateSafePath(installRoot, "installRoot"))}`);
  if (listen) {
    if (!/^[0-9a-zA-Z.:[\]-]+$/.test(listen)) throw new DeployError("bad_input", "Invalid listen address.");
    envParts.push(`CLOWDER_INSTALL_LISTEN=${quoteShellArg(listen)}`);
  }
  if (extraPath) envParts.push(`PATH=${quoteShellArg(validateSafePath(extraPath, "extraPath"))}:"$PATH"`);
  const envStr = envParts.join(" ");
  const qScript = quoteShellArg(safeScript);
  const qWrapper = quoteShellArg(safeWrapper);
  if (!json) {
    return `if [ -f ${qScript} ]; then ${envStr} bash ${qScript} doctor; else ${envStr} ${qWrapper} doctor; fi`;
  }
  return [
    `if [ -f ${qScript} ]; then`,
    `  out="$(${envStr} bash ${qScript} doctor --json 2>&1)"; rc=$?;`,
    `  if printf '%s' "$out" | grep -q '{'; then printf '%s\\n' "$out"; exit "$rc"; fi;`,
    "fi;",
    `if [ -x ${qWrapper} ]; then`,
    `  out="$(${envStr} ${qWrapper} doctor --json 2>&1)"; rc=$?;`,
    `  if printf '%s' "$out" | grep -q '{'; then printf '%s\\n' "$out"; exit "$rc"; fi;`,
    "fi;",
    `if [ -f ${qScript} ]; then ${envStr} bash ${qScript} doctor; else ${envStr} ${qWrapper} doctor; fi`,
  ].join(" ");
}

/**
 * Parse doctor output into VpsDeployDoctorInfo from JSON mode or human text mode.
 */
function parseDoctorOutput(stdout, stderr = "", exitCode = 0, extraSecrets = []) {
  const cleanStdout = redactSecrets(stdout, extraSecrets);
  const cleanStderr = redactSecrets(stderr, extraSecrets);
  const jsonCandidate = extractJsonObject(cleanStdout.trim());
  if (jsonCandidate) {
    const checks = Array.isArray(jsonCandidate.checks)
      ? jsonCandidate.checks.map((item) => ({
          check: String(item?.check || item?.name || "unknown"),
          level: normalizeDoctorLevel(item?.level),
          message: redactSecrets(String(item?.message || ""), extraSecrets),
        }))
      : [];
    const summary = {
      ok: Number.isInteger(jsonCandidate.summary?.ok) ? jsonCandidate.summary.ok : checks.filter((c) => c.level === "ok").length,
      warn: Number.isInteger(jsonCandidate.summary?.warn) ? jsonCandidate.summary.warn : checks.filter((c) => c.level === "warn").length,
      fail: Number.isInteger(jsonCandidate.summary?.fail) ? jsonCandidate.summary.fail : checks.filter((c) => c.level === "fail").length,
      skip: Number.isInteger(jsonCandidate.summary?.skip) ? jsonCandidate.summary.skip : checks.filter((c) => c.level === "skip").length,
    };
    const healthy = jsonCandidate.healthy !== undefined
      ? Boolean(jsonCandidate.healthy)
      : exitCode === 0 && summary.fail === 0;
    const domain = typeof jsonCandidate.domain === "string" && jsonCandidate.domain ? jsonCandidate.domain : null;
    const url = typeof jsonCandidate.url === "string" && jsonCandidate.url
      ? jsonCandidate.url
      : domain
        ? `https://${domain}`
        : null;
    return {
      installed: jsonCandidate.installed !== undefined ? Boolean(jsonCandidate.installed) : true,
      healthy,
      version: typeof jsonCandidate.version === "string" && jsonCandidate.version ? jsonCandidate.version : null,
      domain,
      url,
      listen: typeof jsonCandidate.listen === "string" && jsonCandidate.listen ? jsonCandidate.listen : null,
      setupCodeReady: jsonCandidate.setupCodeReady !== undefined ? Boolean(jsonCandidate.setupCodeReady) : healthy,
      summary,
      checks,
      rawOutput: cleanStdout,
    };
  }

  const checks = [];
  let version = null;
  for (const line of cleanStdout.split(/\r?\n/)) {
    const verMatch = line.match(/^clowder-server doctor\s+(\S+)/);
    if (verMatch) {
      version = verMatch[1];
      continue;
    }
    const rowMatch = line.match(/^\s+(OK|ОК|SKIP|ПРОПУСК|WARN|ВНИМАНИЕ|FAIL|ОШИБКА|ERR)\s+([^\s]+)\s+(.*)$/i);
    if (rowMatch) {
      checks.push({
        check: rowMatch[2],
        level: normalizeDoctorLevel(rowMatch[1]),
        message: rowMatch[3].trim(),
      });
    }
  }
  const summary = {
    ok: checks.filter((c) => c.level === "ok").length,
    warn: checks.filter((c) => c.level === "warn").length,
    fail: checks.filter((c) => c.level === "fail").length,
    skip: checks.filter((c) => c.level === "skip").length,
  };
  return {
    installed: Boolean(version || checks.length > 0),
    healthy: exitCode === 0 && summary.fail === 0,
    version,
    domain: null,
    url: null,
    listen: null,
    setupCodeReady: exitCode === 0 && summary.fail === 0,
    summary,
    checks,
    rawOutput: cleanStdout || cleanStderr,
  };
}

function normalizeDoctorLevel(level) {
  const l = String(level || "").trim().toLowerCase();
  if (l === "ok" || l === "ок") return "ok";
  if (l === "skip" || l === "пропуск") return "skip";
  if (l === "warn" || l === "warning" || l === "внимание") return "warn";
  return "fail";
}

function extractJsonObject(text) {
  if (!text) return null;
  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch { /* fall through */ }
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.startsWith("{") && line.endsWith("}")) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      } catch { /* continue */ }
    }
  }
  return null;
}

function mapMarkerToStep(rawStep) {
  const s = String(rawStep || "").trim().toLowerCase();
  if (s === "preflight" || s === "check" || s === "checks") return "preflight";
  if (s === "install" || s === "packages" || s === "binary" || s === "user" || s === "systemd" || s === "service" || s === "start") {
    return "install";
  }
  if (s === "https" || s === "caddy" || s === "tls" || s === "firewall") return "https";
  if (s === "register" || s === "setup" || s === "setup_code" || s === "setup-code" || s === "code") return "register";
  if (s === "ready" || s === "done" || s === "complete") return "ready";
  return null;
}

/**
 * Stateful streaming progress parser emitting VpsDeployEvent objects matching
 * types/global/netcatty-bridge-vps-deploy.d.ts.
 */
function createProgressParser({ deployId, secrets = [], initialStep = "preflight", now = () => Date.now() } = {}) {
  const secretList = Array.isArray(secrets) ? [...secrets] : [];
  let currentStep = DEPLOY_STEPS.includes(initialStep) ? initialStep : "preflight";
  let currentProgress = STEP_PROGRESS[currentStep] || 10;
  let stdoutLineBuffer = "";
  let stderrLineBuffer = "";
  const inPrivateKeyBlock = { stdout: false, stderr: false };

  const normalizeStream = (stream) => (stream === "stderr" ? "stderr" : "stdout");

  function addSecret(secret) {
    if (typeof secret === "string" && secret.length >= 3) {
      secretList.push(secret);
    }
  }

  function parseLine(rawLine, stream = "stdout") {
    const key = normalizeStream(stream);
    const stripped = String(rawLine || "").replace(ANSI_ESCAPE_RE, "");
    let lineToRedact = stripped;

    if (inPrivateKeyBlock[key]) {
      const endMatch = PEM_PRIVATE_KEY_END_RE.exec(stripped);
      if (!endMatch) {
        return null;
      }
      inPrivateKeyBlock[key] = false;
      const trailing = stripped.slice(endMatch.index + endMatch[0].length);
      if (!trailing.trim()) {
        return null;
      }
      lineToRedact = trailing;
    }

    lineToRedact = lineToRedact.replace(PEM_PRIVATE_KEY_BLOCK_RE, "[REDACTED_PRIVATE_KEY]");
    const beginMatch = PEM_PRIVATE_KEY_BEGIN_RE.exec(lineToRedact);
    if (beginMatch) {
      inPrivateKeyBlock[key] = true;
      lineToRedact = `${lineToRedact.slice(0, beginMatch.index)}[REDACTED_PRIVATE_KEY]`;
    }

    const redacted = redactSecrets(lineToRedact, secretList).trim();
    if (!redacted) return null;

    let step = currentStep;
    let state = "running";
    let message = redacted;

    const markerMatch = redacted.match(/^\[CLOWDER_STEP:([a-zA-Z0-9_-]+)(?::([a-zA-Z0-9_-]+))?\]\s*(.*)$/);
    if (markerMatch) {
      const mapped = mapMarkerToStep(markerMatch[1]);
      if (mapped) step = mapped;
      const qualifier = (markerMatch[2] || "").toLowerCase();
      if (qualifier === "done" || qualifier === "completed" || qualifier === "ok" || step === "ready") {
        state = "completed";
      } else if (qualifier === "fail" || qualifier === "failed" || qualifier === "error") {
        state = "failed";
      } else if (qualifier === "skip" || qualifier === "skipped") {
        state = "skipped";
      }
      message = markerMatch[3] || defaultStepSummary(step, state);
    } else if (/^==>\s*/.test(redacted)) {
      const title = redacted.replace(/^==>\s*/, "").trim();
      const lower = title.toLowerCase();
      if (lower.includes("caddy") || lower.includes("https") || lower.includes("tls")) {
        step = "https";
      } else if (lower.includes("код") || lower.includes("setup")) {
        step = "register";
      } else if (
        lower.includes("пакет")
        || lower.includes("пользовател")
        || lower.includes("служб")
        || lower.includes("запуск")
        || lower.includes("установ")
      ) {
        step = "install";
      }
      message = title;
    } else if (/^Готово:\s*Clowder server/i.test(redacted)) {
      step = "ready";
      state = "completed";
      message = redacted;
    } else if (/^HTTPS работает:/i.test(redacted)) {
      step = "https";
      state = "completed";
      message = redacted;
    } else if (/^Ошибка:/i.test(redacted) || (stream === "stderr" && /\berror:/i.test(redacted))) {
      state = "failed";
      message = redacted;
    }

    currentStep = step;
    const targetProgress = STEP_PROGRESS[step] ?? currentProgress;
    if (targetProgress > currentProgress) {
      currentProgress = targetProgress;
    }

    return {
      deployId: deployId || "",
      step,
      state,
      progress: state === "completed" && step === "ready" ? 100 : currentProgress,
      message,
      logLine: redacted,
      timestamp: now(),
    };
  }

  function push(chunk, stream = "stdout") {
    const key = normalizeStream(stream);
    const events = [];
    let buf = (key === "stderr" ? stderrLineBuffer : stdoutLineBuffer) + String(chunk || "");
    let newlineIdx;
    while ((newlineIdx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, newlineIdx);
      buf = buf.slice(newlineIdx + 1);
      const evt = parseLine(line, key);
      if (evt) events.push(evt);
    }
    if (key === "stderr") stderrLineBuffer = buf;
    else stdoutLineBuffer = buf;
    return events;
  }

  function flush(stream) {
    const streams = stream === undefined ? ["stdout", "stderr"] : [normalizeStream(stream)];
    const events = [];
    for (const key of streams) {
      const line = key === "stderr" ? stderrLineBuffer : stdoutLineBuffer;
      if (!line) continue;
      if (key === "stderr") stderrLineBuffer = "";
      else stdoutLineBuffer = "";
      const evt = parseLine(line, key);
      if (evt) events.push(evt);
    }
    return events;
  }

  function setStep(step, state = "running", message = "", extra = {}) {
    if (DEPLOY_STEPS.includes(step)) {
      currentStep = step;
      const targetProgress = STEP_PROGRESS[step] ?? currentProgress;
      if (targetProgress > currentProgress) currentProgress = targetProgress;
    }
    const cleanMessage = redactSecrets(message || defaultStepSummary(currentStep, state), secretList);
    const evt = {
      deployId: deployId || "",
      step: currentStep,
      state,
      progress: state === "completed" && currentStep === "ready" ? 100 : currentProgress,
      message: cleanMessage,
      timestamp: now(),
    };
    if (extra.messageCode) evt.messageCode = extra.messageCode;
    if (extra.error) evt.error = extra.error;
    return evt;
  }

  return {
    parseLine,
    push,
    flush,
    setStep,
    addSecret,
    getState: () => ({ step: currentStep, progress: currentProgress }),
  };
}

function defaultStepSummary(step, state) {
  if (state === "failed") return `Step "${step}" failed`;
  switch (step) {
    case "preflight": return "Checking VPS environment and ports";
    case "install": return "Installing clowder-server and systemd services";
    case "https": return "Configuring Caddy HTTPS and TLS certificate";
    case "register": return "Issuing one-time admin setup code";
    case "ready": return "Clowder server is ready";
    default: return step;
  }
}

module.exports = {
  DEPLOY_STEPS,
  STEP_PROGRESS,
  PREFLIGHT_BEGIN,
  PREFLIGHT_END,
  CODE_BEGIN,
  CODE_END,
  DeployError,
  quoteShellArg,
  parseIpv4,
  isPrivateOrReservedIpv4,
  buildSslipDomain,
  validateDomain,
  resolveDeployDomain,
  validateEmail,
  validateSafePath,
  validateReleaseUrl,
  validateSha256,
  validateHostAddress,
  validateSshTarget,
  redactSecrets,
  parseOsRelease,
  normalizeArch,
  parsePortListeners,
  wrapWithPrivilege,
  buildPreflightCommand,
  parsePreflightOutput,
  buildUploadScriptCommand,
  buildInstallCommand,
  buildReadAndDeleteSetupCodeCommand,
  buildExistingSetupCodeCommand,
  extractSetupCode,
  buildDeleteRemotePathsCommand,
  buildStatusCommand,
  parseStatusOutput,
  buildDoctorCommand,
  parseDoctorOutput,
  createProgressParser,
};

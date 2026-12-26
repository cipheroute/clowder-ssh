"use strict";

/**
 * GitHub Device Flow OAuth (RFC 8628) for Clowder GitHub Repo Sync.
 *
 * Uses only a public OAuth App Client ID — NEVER a client_secret.
 * Base URL is configurable via options or CLOWDER_GITHUB_OAUTH_BASE_URL
 * so automated tests run against a real local mock HTTP server.
 */

const nodeCrypto = require("node:crypto");

// Public GitHub OAuth App Client ID (override via CLOWDER_GITHUB_OAUTH_CLIENT_ID).
const CLOWDER_GITHUB_CLIENT_ID = "Ov23liRzK8OVTYbZJ3Fu";
const DEFAULT_OAUTH_BASE_URL = "https://github.com";
const DEFAULT_SCOPE = "repo read:user";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OAUTH_RESPONSE_BYTES = 1 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const ERROR_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

class GitHubDeviceAuthError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = "GitHubDeviceAuthError";
    this.code = code;
    if (Number.isInteger(extra.status) && extra.status > 0) this.status = extra.status;
    if (Number.isFinite(extra.retryAfter)) this.retryAfter = extra.retryAfter;
    if (Number.isFinite(extra.interval)) this.interval = extra.interval;
  }
}

function normalizeOAuthBaseUrl(rawUrl) {
  const input = rawUrl || process.env.CLOWDER_GITHUB_OAUTH_BASE_URL || DEFAULT_OAUTH_BASE_URL;
  if (typeof input !== "string" || !input.trim()) {
    throw new GitHubDeviceAuthError("bad_url", "invalid GitHub OAuth base URL");
  }
  let parsed;
  try {
    parsed = new URL(input.trim());
  } catch {
    throw new GitHubDeviceAuthError("bad_url", "invalid GitHub OAuth base URL");
  }
  const isLoopbackHttp = parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
  if (
    (parsed.protocol !== "https:" && !isLoopbackHttp) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !parsed.hostname
  ) {
    throw new GitHubDeviceAuthError("bad_url", "GitHub OAuth base URL must be https or loopback http");
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.host}${trimmedPath}`;
}

function readBuildTimeClientId(configPath) {
  try {
    const cfg = configPath ? require(configPath) : require("./oauthClientConfig.json");
    return typeof cfg?.clientId === "string" ? cfg.clientId.trim() : "";
  } catch {
    return "";
  }
}

function resolveClientId(explicitClientId, options = {}) {
  const candidate =
    (typeof explicitClientId === "string" && explicitClientId.trim()) ||
    (typeof process.env.CLOWDER_GITHUB_OAUTH_CLIENT_ID === "string" &&
      process.env.CLOWDER_GITHUB_OAUTH_CLIENT_ID.trim()) ||
    readBuildTimeClientId(options.configPath) ||
    CLOWDER_GITHUB_CLIENT_ID;
  if (!candidate) {
    throw new GitHubDeviceAuthError("missing_client_id", "GitHub OAuth client ID is not configured");
  }
  return candidate;
}

async function readBoundedText(res, maxBytes, controller) {
  const declared = Number.parseInt(res.headers.get("content-length") || "", 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    controller.abort();
    throw new GitHubDeviceAuthError("bad_response", "GitHub OAuth response too large", { status: res.status });
  }
  if (!res.body?.getReader) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new GitHubDeviceAuthError("bad_response", "GitHub OAuth response too large", { status: res.status });
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      controller.abort();
      await reader.cancel().catch(() => {});
      throw new GitHubDeviceAuthError("bad_response", "GitHub OAuth response too large", { status: res.status });
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

function parseRetryAfterSeconds(headerValue) {
  if (!headerValue) return undefined;
  const asInt = Number.parseInt(String(headerValue).trim(), 10);
  if (Number.isFinite(asInt) && asInt >= 0) return asInt;
  const asDate = Date.parse(String(headerValue));
  if (Number.isFinite(asDate)) {
    return Math.max(0, Math.ceil((asDate - Date.now()) / 1000));
  }
  return undefined;
}

async function postForm({ url, params, fetchImpl = globalThis.fetch, signal, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (signal?.aborted) {
    throw new GitHubDeviceAuthError("cancelled", "device authorization cancelled");
  }
  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;
  const onExternalAbort = () => {
    cancelled = true;
    controller.abort();
  };
  if (signal) {
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    // Strip any accidental client_secret so it can never be transmitted.
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (k === "client_secret" || v === undefined || v === null) continue;
      form.set(k, String(v));
    }

    let res;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "Clowder",
        },
        body: form.toString(),
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (err) {
      if (cancelled) throw new GitHubDeviceAuthError("cancelled", "device authorization cancelled");
      if (timedOut) throw new GitHubDeviceAuthError("timeout", "GitHub OAuth request timed out");
      throw new GitHubDeviceAuthError("network", err?.message || "network error contacting GitHub");
    }

    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
      throw new GitHubDeviceAuthError("redirect", "GitHub OAuth endpoint returned a redirect", { status: res.status });
    }

    let text;
    try {
      text = await readBoundedText(res, MAX_OAUTH_RESPONSE_BYTES, controller);
    } catch (err) {
      if (err instanceof GitHubDeviceAuthError) throw err;
      if (cancelled) throw new GitHubDeviceAuthError("cancelled", "device authorization cancelled");
      if (timedOut) throw new GitHubDeviceAuthError("timeout", "GitHub OAuth response timed out");
      throw new GitHubDeviceAuthError("network", "GitHub OAuth response interrupted", { status: res.status });
    }

    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    const retryAfter = parseRetryAfterSeconds(res.headers.get("retry-after"));
    if (res.status === 429) {
      throw new GitHubDeviceAuthError("rate_limited", data?.error_description || "GitHub OAuth rate limited", {
        status: 429,
        retryAfter,
      });
    }
    if (!res.ok) {
      const errCode = typeof data?.error === "string" && ERROR_CODE_RE.test(data.error)
        ? data.error
        : `http_${res.status}`;
      const message =
        (typeof data?.error_description === "string" && data.error_description) ||
        (typeof data?.message === "string" && data.message) ||
        `GitHub OAuth request failed with status ${res.status}`;
      throw new GitHubDeviceAuthError(errCode, message, { status: res.status, retryAfter });
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new GitHubDeviceAuthError("bad_response", "GitHub OAuth endpoint returned invalid JSON", {
        status: res.status,
      });
    }
    return data;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onExternalAbort);
  }
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new GitHubDeviceAuthError("cancelled", "device authorization cancelled"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GitHubDeviceAuthError("cancelled", "device authorization cancelled"));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function startDeviceAuth({
  clientId,
  scope = DEFAULT_SCOPE,
  oauthBaseUrl,
  fetchImpl,
  signal,
  timeoutMs,
  now = Date.now,
} = {}) {
  const baseUrl = normalizeOAuthBaseUrl(oauthBaseUrl);
  const resolvedClientId = resolveClientId(clientId);
  const resolvedScope = typeof scope === "string" && scope.trim() ? scope.trim() : DEFAULT_SCOPE;

  const data = await postForm({
    url: `${baseUrl}/login/device/code`,
    params: {
      client_id: resolvedClientId,
      scope: resolvedScope,
    },
    fetchImpl,
    signal,
    timeoutMs,
  });

  if (typeof data.error === "string" && data.error) {
    const code = ERROR_CODE_RE.test(data.error) ? data.error : "device_auth_failed";
    throw new GitHubDeviceAuthError(code, data.error_description || data.error);
  }

  if (
    typeof data.device_code !== "string" ||
    !data.device_code ||
    typeof data.user_code !== "string" ||
    !data.user_code ||
    typeof data.verification_uri !== "string" ||
    !data.verification_uri
  ) {
    throw new GitHubDeviceAuthError("bad_response", "GitHub device code response missing required fields");
  }

  const expiresIn = Number.isFinite(Number(data.expires_in)) && Number(data.expires_in) > 0
    ? Math.floor(Number(data.expires_in))
    : 900;
  const interval = Number.isFinite(Number(data.interval)) && Number(data.interval) > 0
    ? Math.floor(Number(data.interval))
    : 5;

  const out = {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    expiresIn,
    expiresAt: now() + expiresIn * 1000,
    interval,
    pollId: nodeCrypto.randomUUID(),
  };
  if (typeof data.verification_uri_complete === "string" && data.verification_uri_complete) {
    out.verificationUriComplete = data.verification_uri_complete;
  }
  return out;
}

async function pollDeviceAuthOnce({
  deviceCode,
  clientId,
  interval = 5,
  oauthBaseUrl,
  fetchImpl,
  signal,
  timeoutMs,
} = {}) {
  if (typeof deviceCode !== "string" || !deviceCode.trim()) {
    throw new GitHubDeviceAuthError("bad_input", "missing deviceCode");
  }
  const baseUrl = normalizeOAuthBaseUrl(oauthBaseUrl);
  const resolvedClientId = resolveClientId(clientId);
  const currentInterval = Number.isFinite(Number(interval)) && Number(interval) > 0
    ? Math.floor(Number(interval))
    : 5;

  const data = await postForm({
    url: `${baseUrl}/login/oauth/access_token`,
    params: {
      client_id: resolvedClientId,
      device_code: deviceCode.trim(),
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    },
    fetchImpl,
    signal,
    timeoutMs,
  });

  if (typeof data.access_token === "string" && data.access_token) {
    return {
      status: "authorized",
      accessToken: data.access_token,
      tokenType: typeof data.token_type === "string" && data.token_type ? data.token_type : "bearer",
      scope: typeof data.scope === "string" ? data.scope : "",
    };
  }

  const errorCode = typeof data.error === "string" ? data.error : "";
  if (errorCode === "authorization_pending") {
    return {
      status: "pending",
      interval: currentInterval,
    };
  }
  if (errorCode === "slow_down") {
    const serverInterval = Number(data.interval);
    const nextInterval = Number.isFinite(serverInterval) && serverInterval > 0
      ? Math.floor(serverInterval)
      : currentInterval + 5;
    return {
      status: "slow_down",
      interval: nextInterval,
    };
  }
  if (errorCode === "expired_token") {
    throw new GitHubDeviceAuthError(
      "expired_token",
      data.error_description || "device code expired; start authorization again",
    );
  }
  if (errorCode === "access_denied") {
    throw new GitHubDeviceAuthError(
      "access_denied",
      data.error_description || "authorization was cancelled or denied by the user",
    );
  }
  if (errorCode) {
    const normalized = ERROR_CODE_RE.test(errorCode) ? errorCode : "device_auth_failed";
    throw new GitHubDeviceAuthError(normalized, data.error_description || errorCode);
  }

  throw new GitHubDeviceAuthError("bad_response", "GitHub OAuth token endpoint returned neither token nor error");
}

async function pollDeviceAuthUntilComplete({
  deviceCode,
  clientId,
  interval = 5,
  expiresAt,
  maxAttempts = 180,
  oauthBaseUrl,
  fetchImpl,
  signal,
  timeoutMs,
  sleepImpl = defaultSleep,
  now = Date.now,
  onPollState,
} = {}) {
  let currentInterval = Number.isFinite(Number(interval)) && Number(interval) > 0
    ? Math.floor(Number(interval))
    : 5;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      throw new GitHubDeviceAuthError("cancelled", "device authorization cancelled");
    }
    if (Number.isFinite(expiresAt) && now() >= expiresAt) {
      throw new GitHubDeviceAuthError("expired_token", "device code expired; start authorization again");
    }

    const step = await pollDeviceAuthOnce({
      deviceCode,
      clientId,
      interval: currentInterval,
      oauthBaseUrl,
      fetchImpl,
      signal,
      timeoutMs,
    });

    if (step.status === "authorized") {
      return step;
    }

    currentInterval = step.interval;
    if (typeof onPollState === "function") {
      onPollState({ status: step.status, interval: currentInterval, attempt: attempt + 1 });
    }

    const waitMs = currentInterval * 1000;
    if (Number.isFinite(expiresAt) && now() + waitMs >= expiresAt) {
      throw new GitHubDeviceAuthError("expired_token", "device code expired; start authorization again");
    }
    await sleepImpl(waitMs, signal);
  }

  throw new GitHubDeviceAuthError("expired_token", "device authorization polling reached maximum attempts");
}

module.exports = {
  CLOWDER_GITHUB_CLIENT_ID,
  DEFAULT_OAUTH_BASE_URL,
  DEFAULT_SCOPE,
  GitHubDeviceAuthError,
  normalizeOAuthBaseUrl,
  resolveClientId,
  startDeviceAuth,
  pollDeviceAuthOnce,
  pollDeviceAuthUntilComplete,
};

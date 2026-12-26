"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const {
  CLOWDER_GITHUB_CLIENT_ID,
  GitHubDeviceAuthError,
  normalizeOAuthBaseUrl,
  resolveClientId,
  startDeviceAuth,
  pollDeviceAuthOnce,
  pollDeviceAuthUntilComplete,
} = require("./deviceAuth.cjs");

async function startMockOAuthServer(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const params = Object.fromEntries(new URLSearchParams(rawBody).entries());
      const entry = { method: req.method, url: req.url, headers: req.headers, params, rawBody };
      requests.push(entry);
      handler(entry, res);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

function sendJson(res, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

test("normalizeOAuthBaseUrl allows https and loopback http, rejects non-loopback http and credentials", () => {
  assert.equal(normalizeOAuthBaseUrl("https://github.com/"), "https://github.com");
  assert.equal(normalizeOAuthBaseUrl("http://127.0.0.1:4567/prefix/"), "http://127.0.0.1:4567/prefix");
  assert.equal(normalizeOAuthBaseUrl("http://localhost:8080"), "http://localhost:8080");

  for (const bad of [
    "http://github.com",
    "http://evil.example.com",
    "https://user:pass@github.com",
    "https://github.com?foo=bar",
    "ftp://127.0.0.1:21",
    "not-a-url",
  ]) {
    assert.throws(() => normalizeOAuthBaseUrl(bad), (err) => err instanceof GitHubDeviceAuthError && err.code === "bad_url", bad);
  }
});

test("resolveClientId uses explicit, then env CLOWDER_GITHUB_OAUTH_CLIENT_ID, then build-time oauthClientConfig.json, then built-in default", (t) => {
  const prev = process.env.CLOWDER_GITHUB_OAUTH_CLIENT_ID;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-gh-oauth-cfg-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const missingConfig = path.join(tmpDir, "missing.json");
  const buildConfig = path.join(tmpDir, "oauthClientConfig.json");
  fs.writeFileSync(buildConfig, JSON.stringify({ clientId: "build-time-client-id-999" }), "utf8");

  try {
    delete process.env.CLOWDER_GITHUB_OAUTH_CLIENT_ID;
    assert.equal(resolveClientId(undefined, { configPath: missingConfig }), CLOWDER_GITHUB_CLIENT_ID);
    assert.equal(resolveClientId(undefined, { configPath: buildConfig }), "build-time-client-id-999");
    assert.equal(resolveClientId("custom-explicit-id", { configPath: buildConfig }), "custom-explicit-id");

    process.env.CLOWDER_GITHUB_OAUTH_CLIENT_ID = "env-client-id-123";
    assert.equal(resolveClientId(undefined, { configPath: buildConfig }), "env-client-id-123");
    assert.equal(resolveClientId("explicit-wins", { configPath: buildConfig }), "explicit-wins");
  } finally {
    if (prev === undefined) delete process.env.CLOWDER_GITHUB_OAUTH_CLIENT_ID;
    else process.env.CLOWDER_GITHUB_OAUTH_CLIENT_ID = prev;
  }
});

test("startDeviceAuth posts form to /login/device/code without client_secret and returns normalized fields", async (t) => {
  const mock = await startMockOAuthServer(t, (req, res) => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/login/device/code");
    assert.equal(req.params.client_secret, undefined, "client_secret must never be sent");
    sendJson(res, 200, {
      device_code: "dev_code_abc123",
      user_code: "WDJB-MJHT",
      verification_uri: "https://github.com/login/device",
      verification_uri_complete: "https://github.com/login/device?user_code=WDJB-MJHT",
      expires_in: 900,
      interval: 5,
    });
  });

  const fixedNow = () => 1_700_000_000_000;
  const started = await startDeviceAuth({
    oauthBaseUrl: mock.baseUrl,
    clientId: "clowder-public-client",
    scope: "repo read:user",
    now: fixedNow,
  });

  assert.equal(started.deviceCode, "dev_code_abc123");
  assert.equal(started.userCode, "WDJB-MJHT");
  assert.equal(started.verificationUri, "https://github.com/login/device");
  assert.equal(started.verificationUriComplete, "https://github.com/login/device?user_code=WDJB-MJHT");
  assert.equal(started.expiresIn, 900);
  assert.equal(started.expiresAt, 1_700_000_900_000);
  assert.equal(started.interval, 5);
  assert.match(started.pollId, /^[0-9a-f-]{36}$/);
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].params.client_id, "clowder-public-client");
  assert.equal(mock.requests[0].params.scope, "repo read:user");
  assert.equal("client_secret" in mock.requests[0].params, false);
});

test("pollDeviceAuthUntilComplete handles authorization_pending, slow_down backoff, and eventual authorization", async (t) => {
  let step = 0;
  const mock = await startMockOAuthServer(t, (req, res) => {
    assert.equal(req.url, "/login/oauth/access_token");
    assert.equal(req.params.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
    assert.equal("client_secret" in req.params, false);
    step += 1;
    if (step === 1) return sendJson(res, 200, { error: "authorization_pending" });
    if (step === 2) return sendJson(res, 200, { error: "slow_down", interval: 10 });
    if (step === 3) return sendJson(res, 200, { error: "slow_down" }); // fallback +5 => 15s
    return sendJson(res, 200, {
      access_token: "gho_mock_token_xyz",
      token_type: "bearer",
      scope: "repo,read:user",
    });
  });

  const sleeps = [];
  const states = [];
  const res = await pollDeviceAuthUntilComplete({
    oauthBaseUrl: mock.baseUrl,
    clientId: "clowder-public-client",
    deviceCode: "dev_123",
    interval: 5,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
    onPollState: (s) => states.push(s),
  });

  assert.deepEqual(res, {
    status: "authorized",
    accessToken: "gho_mock_token_xyz",
    tokenType: "bearer",
    scope: "repo,read:user",
  });
  assert.deepEqual(sleeps, [5000, 10000, 15000]);
  assert.deepEqual(states, [
    { status: "pending", interval: 5, attempt: 1 },
    { status: "slow_down", interval: 10, attempt: 2 },
    { status: "slow_down", interval: 15, attempt: 3 },
  ]);
});

test("pollDeviceAuthOnce surfaces expired_token and access_denied cleanly", async (t) => {
  let mode = "expired_token";
  const mock = await startMockOAuthServer(t, (_req, res) => {
    sendJson(res, 200, { error: mode, error_description: `desc:${mode}` });
  });

  await assert.rejects(
    () => pollDeviceAuthOnce({ oauthBaseUrl: mock.baseUrl, deviceCode: "dev_1" }),
    (err) => err instanceof GitHubDeviceAuthError && err.code === "expired_token",
  );

  mode = "access_denied";
  await assert.rejects(
    () => pollDeviceAuthOnce({ oauthBaseUrl: mock.baseUrl, deviceCode: "dev_1" }),
    (err) => err instanceof GitHubDeviceAuthError && err.code === "access_denied",
  );
});

test("pollDeviceAuthOnce refuses HTTP redirects and surfaces 429 rate limits", async (t) => {
  let mode = "redirect";
  const mock = await startMockOAuthServer(t, (_req, res) => {
    if (mode === "redirect") {
      res.writeHead(302, { Location: "https://evil.example.com/steal" });
      res.end();
      return;
    }
    sendJson(res, 429, { error_description: "too fast" }, { "Retry-After": "12" });
  });

  await assert.rejects(
    () => pollDeviceAuthOnce({ oauthBaseUrl: mock.baseUrl, deviceCode: "dev_1" }),
    (err) => err instanceof GitHubDeviceAuthError && err.code === "redirect" && err.status === 302,
  );

  mode = "429";
  await assert.rejects(
    () => pollDeviceAuthOnce({ oauthBaseUrl: mock.baseUrl, deviceCode: "dev_1" }),
    (err) => err instanceof GitHubDeviceAuthError && err.code === "rate_limited" && err.retryAfter === 12,
  );
});

test("pollDeviceAuthUntilComplete respects AbortSignal cancellation and expiresAt", async (t) => {
  const mock = await startMockOAuthServer(t, (_req, res) => {
    sendJson(res, 200, { error: "authorization_pending" });
  });

  const controller = new AbortController();
  await assert.rejects(
    () =>
      pollDeviceAuthUntilComplete({
        oauthBaseUrl: mock.baseUrl,
        deviceCode: "dev_cancel",
        interval: 5,
        signal: controller.signal,
        sleepImpl: async (_ms, sig) => {
          controller.abort();
          if (sig.aborted) throw new GitHubDeviceAuthError("cancelled", "cancelled");
        },
      }),
    (err) => err instanceof GitHubDeviceAuthError && err.code === "cancelled",
  );

  await assert.rejects(
    () =>
      pollDeviceAuthUntilComplete({
        oauthBaseUrl: mock.baseUrl,
        deviceCode: "dev_expired",
        interval: 10,
        expiresAt: 1000,
        now: () => 2000,
      }),
    (err) => err instanceof GitHubDeviceAuthError && err.code === "expired_token",
  );
});

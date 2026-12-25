"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const h = require("./http.cjs");

test("server URL: https origin, plain http only on this machine", () => {
  for (const [input, want] of [
    ["https://clowder.example.com", "https://clowder.example.com"],
    ["https://clowder.example.com/", "https://clowder.example.com"],
    ["  https://Clowder.Example.com:8443/  ", "https://clowder.example.com:8443"],
    ["https://203-0-113-10.sslip.io", "https://203-0-113-10.sslip.io"],
    ["http://127.0.0.1:8787", "http://127.0.0.1:8787"],
    ["http://localhost:9", "http://localhost:9"],
    ["http://[::1]:5", "http://[::1]:5"],
  ]) {
    assert.equal(h.normalizeServerUrl(input), want, input);
  }
  for (const bad of ["", "clowder.example.com", "http://clowder.example.com", "ftp://x.y", "https://user:pw@x.y",
    "https://x.y/path", "https://x.y/?q=1", "https://x.y/#h", "javascript:alert(1)", null, 5]) {
    assert.throws(() => h.normalizeServerUrl(bad), (e) => e instanceof h.ClowderServerHttpError && e.code === "bad_url", String(bad));
  }
});

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  fn.calls = calls;
  return fn;
}

const json = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json", ...headers },
});

test("requests: Buffers go as base64url, the token as a bearer, no redirects", async () => {
  const f = fakeFetch(() => json(200, { ok: true }));
  const out = await h.request({
    url: "https://x.y", method: "POST", path: "/v1/auth/login", fetchImpl: f,
    token: Buffer.from([0xfb, 0xff]),
    body: { a: Buffer.from([0xfb, 0xff, 0]), list: [Buffer.from([1])], nested: { n: 5, s: "x" } },
  });
  assert.deepEqual(out, { ok: true });
  const { url, init } = f.calls[0];
  assert.equal(url, "https://x.y/v1/auth/login");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  assert.equal(init.headers.Authorization, "Bearer -_8");
  assert.deepEqual(JSON.parse(init.body), { a: "-_8A", list: ["AQ"], nested: { n: 5, s: "x" } });
});

test("errors: the server's code and message, Retry-After, 204, bad bodies, network, redirect, timeout", async () => {
  await assert.rejects(
    h.request({ url: "https://x.y", method: "GET", path: "/v1/account", fetchImpl: fakeFetch(() => json(401, { error: "unauthorized", message: "no" })) }),
    (e) => e instanceof h.ClowderServerHttpError && e.status === 401 && e.code === "unauthorized" && e.serverMessage === "no");
  await assert.rejects(
    h.request({ url: "https://x.y", method: "POST", path: "/v1/auth/login", fetchImpl: fakeFetch(() => json(429, { error: "rate_limited" }, { "retry-after": "30" })) }),
    (e) => e.code === "rate_limited" && e.retryAfter === 30);
  assert.equal(await h.request({ url: "https://x.y", method: "POST", path: "/v1/auth/logout", fetchImpl: fakeFetch(() => new Response(null, { status: 204 })) }), null);
  await assert.rejects(
    h.request({ url: "https://x.y", method: "GET", path: "/v1/info", fetchImpl: fakeFetch(() => new Response("<html>", { status: 200 })) }),
    (e) => e.code === "bad_response");
  await assert.rejects(
    h.request({ url: "https://x.y", method: "GET", path: "/v1/info", fetchImpl: fakeFetch(() => new Response("oops", { status: 502 })) }),
    (e) => e.status === 502 && e.code === "http_502");
  await assert.rejects(
    h.request({ url: "https://x.y", method: "GET", path: "/v1/info", fetchImpl: fakeFetch(() => { throw new TypeError("fetch failed"); }) }),
    (e) => e.code === "network" && e.status === 0);
  await assert.rejects(
    h.request({ url: "https://x.y", method: "GET", path: "/v1/info", fetchImpl: fakeFetch(() => new Response(null, { status: 302, headers: { location: "https://evil.example/" } })) }),
    (e) => e.code === "redirect");
  await assert.rejects(
    h.request({ url: "https://x.y", method: "GET", path: "/v1/info", timeoutMs: 20,
      fetchImpl: (_u, init) => new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))) }),
    (e) => e.code === "timeout");
});

test("/v1/info: a Clowder server with API 1 that accepts this client", () => {
  const ok = { name: "clowder-server", version: "0.3.0", apiVersion: 1, minClient: "1.1.0", instanceId: "abc" };
  assert.deepEqual(h.checkServerInfo(ok, "1.1.1"), { version: "0.3.0", instanceId: "abc" });
  assert.throws(() => h.checkServerInfo({ ...ok, name: "nginx" }, "1.1.1"), (e) => e.code === "not_clowder_server");
  assert.throws(() => h.checkServerInfo({ ...ok, apiVersion: 2 }, "1.1.1"), (e) => e.code === "api_version");
  assert.throws(() => h.checkServerInfo({ ...ok, minClient: "1.2.0" }, "1.1.1"), (e) => e.code === "client_too_old");
  assert.throws(() => h.checkServerInfo({ ...ok, minClient: "1.10.0" }, "1.9.9"), (e) => e.code === "client_too_old");
  assert.deepEqual(h.checkServerInfo({ ...ok, minClient: "1.1.1" }, "1.1.1"), { version: "0.3.0", instanceId: "abc" });
  assert.throws(() => h.checkServerInfo({ ...ok, instanceId: "" }, "1.1.1"), (e) => e.code === "not_clowder_server");
});

test("an endless answer is cut at the size limit, not read into memory", async () => {
  let pulled = 0;
  const endless = () => new Response(new ReadableStream({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(64 * 1024).fill(0x20));
    },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  await assert.rejects(
    h.request({ url: "https://clowder.example.com", method: "GET", path: "/v1/account", maxBytes: 1024 * 1024, fetchImpl: async () => endless() }),
    (e) => e.code === "bad_response" && /too large/.test(e.message),
  );
  assert.ok(pulled < 40, `stopped early (${pulled} chunks)`);
  // A declared length over the limit is refused before reading.
  pulled = 0;
  const declared = async () => new Response("{}", { status: 200, headers: { "Content-Length": String(64 * 1024 * 1024) } });
  await assert.rejects(h.request({ url: "https://clowder.example.com", method: "GET", path: "/v1/info", fetchImpl: declared }), (e) => e.code === "bad_response");
});

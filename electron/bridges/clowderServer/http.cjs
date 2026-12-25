"use strict";

/**
 * Fork (clowder server): JSON over HTTPS to a clowder-server
 * (server-design.md 6, server/README.md API). Binary fields travel as
 * base64url without padding. Redirects are never followed: the session token
 * must not reach another host.
 */

class ClowderServerHttpError extends Error {
  constructor({ status = 0, code, message, serverMessage, retryAfter, conflicts }) {
    super(message || serverMessage || code);
    this.name = "ClowderServerHttpError";
    this.status = status;
    this.code = code;
    if (serverMessage) this.serverMessage = serverMessage;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
    if (conflicts) this.conflicts = conflicts;
  }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The origin of a server address: https, or plain http only on this machine
 * (a local test server). No credentials, path, query or fragment.
 */
function normalizeServerUrl(input) {
  const bad = () => new ClowderServerHttpError({ code: "bad_url", message: "not a server address" });
  if (typeof input !== "string") throw bad();
  let u;
  try {
    u = new URL(input.trim());
  } catch {
    throw bad();
  }
  const plainLocal = u.protocol === "http:" && LOOPBACK.has(u.hostname);
  if ((u.protocol !== "https:" && !plainLocal) || u.username || u.password || (u.pathname !== "/" && u.pathname !== "") ||
    u.search || u.hash || !u.hostname) {
    throw bad();
  }
  return `${u.protocol}//${u.host}`;
}

function encodeBody(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString("base64url");
  if (Array.isArray(value)) return value.map(encodeBody);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = encodeBody(v);
    }
    return out;
  }
  return value;
}

const ERROR_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** Answers bigger than this are refused: a hostile server must not fill the main process. */
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

const tooLarge = (status) => new ClowderServerHttpError({ status, code: "bad_response", message: "the answer is too large" });

/** The body as text, read in chunks up to maxBytes. */
async function readText(res, maxBytes, controller) {
  const declared = Number.parseInt(res.headers.get("content-length") || "", 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    controller.abort();
    throw tooLarge(res.status);
  }
  if (!res.body?.getReader) return res.text();
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      controller.abort();
      await reader.cancel().catch(() => {});
      throw tooLarge(res.status);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

/**
 * One API call. Returns the parsed JSON body (null for 204) or throws a
 * ClowderServerHttpError with the server's error code.
 */
async function request({ url, method, path, body, token, timeoutMs = 30_000, maxBytes = MAX_ANSWER_BYTES, fetchImpl = globalThis.fetch }) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${Buffer.from(token).toString("base64url")}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res;
    try {
      res = await fetchImpl(url + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(encodeBody(body)),
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) throw new ClowderServerHttpError({ code: "timeout", message: "the server did not answer in time" });
      throw new ClowderServerHttpError({ code: "network", message: err?.message || "network error" });
    }
    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
      throw new ClowderServerHttpError({ status: res.status, code: "redirect", message: "the server answered with a redirect" });
    }
    let text;
    try {
      text = await readText(res, maxBytes, controller);
    } catch (err) {
      if (err instanceof ClowderServerHttpError) throw err;
      if (controller.signal.aborted) throw new ClowderServerHttpError({ code: "timeout", message: "the server did not answer in time" });
      throw new ClowderServerHttpError({ status: res.status, code: "network", message: "the answer was cut off" });
    }
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = undefined;
    }
    if (!res.ok) {
      const retry = Number.parseInt(res.headers.get("retry-after") || "", 10);
      throw new ClowderServerHttpError({
        status: res.status,
        code: typeof data?.error === "string" && ERROR_CODE_RE.test(data.error) ? data.error : `http_${res.status}`,
        serverMessage: typeof data?.message === "string" ? data.message.slice(0, 300) : undefined,
        retryAfter: Number.isFinite(retry) ? retry : undefined,
        // A batch conflict names the items and their revisions on the server (B4).
        conflicts: Array.isArray(data?.conflicts)
          ? data.conflicts.slice(0, 1000).filter((x) => typeof x?.itemId === "string" && Number.isSafeInteger(x?.revision))
            .map((x) => ({ itemId: x.itemId, revision: x.revision }))
          : undefined,
      });
    }
    if (res.status === 204) return null;
    if (!data || typeof data !== "object") {
      throw new ClowderServerHttpError({ status: res.status, code: "bad_response", message: "not a Clowder server answer" });
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** -1, 0, 1 for numeric X.Y.Z versions (anything after a '-' is ignored). */
function compareVersions(a, b) {
  const parts = (v) => String(v).split("-")[0].split(".").map((x) => Number.parseInt(x, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1;
  }
  return 0;
}

const API_VERSION = 1;

/** /v1/info of a Clowder server that speaks API 1 and accepts this client. */
function checkServerInfo(info, appVersion) {
  if (!info || info.name !== "clowder-server" || typeof info.instanceId !== "string" || !info.instanceId) {
    throw new ClowderServerHttpError({ code: "not_clowder_server", message: "this is not a Clowder server" });
  }
  if (info.apiVersion !== API_VERSION) {
    throw new ClowderServerHttpError({ code: "api_version", message: "the server speaks another API version" });
  }
  if (typeof info.minClient === "string" && compareVersions(appVersion, info.minClient) < 0) {
    throw new ClowderServerHttpError({ code: "client_too_old", message: `the server needs Clowder ${info.minClient} or newer` });
  }
  return { version: String(info.version || ""), instanceId: info.instanceId };
}

async function getServerInfo({ url, appVersion, fetchImpl }) {
  return checkServerInfo(await request({ url, method: "GET", path: "/v1/info", fetchImpl }), appVersion);
}

module.exports = {
  ClowderServerHttpError,
  normalizeServerUrl,
  encodeBody,
  request,
  compareVersions,
  checkServerInfo,
  getServerInfo,
};

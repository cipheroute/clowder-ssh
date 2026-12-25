"use strict";

/**
 * Fork (clowder server): codes pasted into Clowder (server-design.md 5.1, 5.3).
 * - setup code (install.sh / clowder-server setup-code --url):
 *   clowder:setup:1:<base64url JSON {url, code}>
 * - server invite (made by a project owner, B5):
 *   clowder:srv:1:<base64url of inviteId(16) | token(16) | secret(16)>:<server origin>
 *   (about 110 characters; the server stays readable)
 * The bucket invite of stage A (clowder-invite:v1:…) is not one of these.
 */

const { fromB64u, b64u } = require("./crypto.cjs");
const { normalizeServerUrl } = require("./http.cjs");

const SETUP_PREFIX = "clowder:setup:1:";
const INVITE_PREFIX = "clowder:srv:1:";
const MAX_CODE = 2048;

class ClowderServerCodeError extends Error {
  constructor() {
    // The text is never echoed: it may carry a secret.
    super("not a Clowder server code");
    this.name = "ClowderServerCodeError";
    this.code = "code_format";
  }
}

function looksLikeServerCode(text) {
  const t = typeof text === "string" ? text.trim() : "";
  return t.startsWith("clowder:setup:") || t.startsWith("clowder:srv:");
}

function payload(rest) {
  try {
    const value = JSON.parse(fromB64u(rest).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  throw new ClowderServerCodeError();
}

function serverUrl(value) {
  try {
    return normalizeServerUrl(value);
  } catch {
    throw new ClowderServerCodeError();
  }
}

/** { kind: 'setup', url, setupCode } | { kind: 'invite', url, invite: { id, token, secret } } */
function parseServerCode(text) {
  const t = typeof text === "string" ? text.trim() : "";
  if (!t || t.length > MAX_CODE) throw new ClowderServerCodeError();
  if (t.startsWith(SETUP_PREFIX)) {
    const v = payload(t.slice(SETUP_PREFIX.length));
    if (typeof v.code !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(v.code)) throw new ClowderServerCodeError();
    return { kind: "setup", url: serverUrl(v.url), setupCode: v.code };
  }
  if (t.startsWith(INVITE_PREFIX)) {
    const rest = t.slice(INVITE_PREFIX.length);
    const colon = rest.indexOf(":");
    if (colon < 0) throw new ClowderServerCodeError();
    let keys;
    try {
      keys = fromB64u(rest.slice(0, colon));
    } catch {
      throw new ClowderServerCodeError();
    }
    if (keys.length !== 48) throw new ClowderServerCodeError();
    const url = serverUrl(rest.slice(colon + 1));
    return {
      kind: "invite",
      url,
      invite: { id: keys.subarray(0, 16).toString("hex"), token: Buffer.from(keys.subarray(16, 32)), secret: Buffer.from(keys.subarray(32, 48)) },
    };
  }
  throw new ClowderServerCodeError();
}

function formatInviteCode({ url, inviteId, token, secret }) {
  if (!/^[0-9a-f]{32}$/.test(inviteId) || token.length !== 16 || secret.length !== 16) throw new ClowderServerCodeError();
  return `${INVITE_PREFIX}${b64u(Buffer.concat([Buffer.from(inviteId, "hex"), token, secret]))}:${serverUrl(url)}`;
}

module.exports = { ClowderServerCodeError, looksLikeServerCode, parseServerCode, formatInviteCode, SETUP_PREFIX, INVITE_PREFIX };

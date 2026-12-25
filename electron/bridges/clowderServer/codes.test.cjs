"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const codes = require("./codes.cjs");

const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");

test("setup code from install.sh / clowder-server setup-code --url", () => {
  const text = "clowder:setup:1:" + b64({ url: "https://clowder.example.com", code: "c2V0dXAtY29kZS0xMjM0NTY3ODkwMTIzNDU2" });
  assert.deepEqual(codes.parseServerCode(`  ${text}\n`), {
    kind: "setup",
    url: "https://clowder.example.com",
    setupCode: "c2V0dXAtY29kZS0xMjM0NTY3ODkwMTIzNDU2",
  });
});

test("server invite: url, invite id, token and secret (16 bytes each)", () => {
  const token = Buffer.alloc(16, 1);
  const secret = Buffer.alloc(16, 2);
  const text = codes.formatInviteCode({ url: "https://clowder.example.com", inviteId: "0123456789abcdef0123456789abcdef", token, secret });
  assert.equal(text, `clowder:srv:1:${Buffer.concat([Buffer.from("0123456789abcdef0123456789abcdef", "hex"), token, secret]).toString("base64url")}:https://clowder.example.com`);
  assert.ok(text.length < 150, "short enough for a messenger, the server visible");
  const parsed = codes.parseServerCode(text);
  assert.equal(parsed.kind, "invite");
  assert.equal(parsed.url, "https://clowder.example.com");
  assert.equal(parsed.invite.id, "0123456789abcdef0123456789abcdef");
  assert.deepEqual(parsed.invite.token, token);
  assert.deepEqual(parsed.invite.secret, secret);
});

test("anything else is refused before it reaches the network", () => {
  const keys = Buffer.alloc(48, 9).toString("base64url");
  for (const bad of [
    "",
    "clowder-invite:v1:abc", // a bucket invite (stage A), not a server code
    `clowder:srv:2:${keys}:https://x.y`,
    `clowder:srv:1:${keys}:http://x.y`,
    `clowder:srv:1:${keys}:https://x.y/path`,
    `clowder:srv:1:${keys.slice(0, -4)}:https://x.y`,
    `clowder:srv:1:${keys}AAAA:https://x.y`,
    `clowder:srv:1:${keys}`,
    `clowder:srv:1:${keys.replace(/^./, "+")}:https://x.y`,
    "clowder:setup:1:" + b64({ url: "https://x.y", code: "" }),
    "clowder:setup:1:" + b64({ url: "https://x.y", code: "has space" }),
    "clowder:setup:1:" + b64({ url: "https://x.y" }).repeat(200),
  ]) {
    assert.throws(() => codes.parseServerCode(bad), (e) => e.code === "code_format", bad.slice(0, 40));
  }
  assert.equal(codes.looksLikeServerCode("clowder:srv:1:abc"), true);
  assert.equal(codes.looksLikeServerCode("clowder:setup:1:abc"), true);
  assert.equal(codes.looksLikeServerCode("clowder-invite:v1:abc"), false);
});

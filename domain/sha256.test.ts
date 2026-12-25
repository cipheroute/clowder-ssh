import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { sha256Bytes, sha256Hex, uuid8 } from "./sha256";

const ascii = (value: string): Uint8Array => new TextEncoder().encode(value);

test("sha256: NIST vectors", () => {
  // FIPS 180-2 / NIST CSRC example values.
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(
    sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
  );
  assert.equal(
    sha256Hex("a".repeat(1_000_000)),
    "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
  );
  // Bytes and strings agree; the digest is 32 bytes.
  const digest = sha256Bytes(ascii("abc"));
  assert.equal(digest.length, 32);
  assert.equal(Buffer.from(digest).toString("hex"), sha256Hex(ascii("abc")));
});

test("sha256: matches node:crypto across block boundaries", () => {
  for (let length = 0; length <= 200; length += 1) {
    const data = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) data[i] = (i * 31 + length) & 0xff;
    const expected = crypto.createHash("sha256").update(data).digest("hex");
    assert.equal(sha256Hex(data), expected, `length ${length}`);
  }
});

test("sha256Hex hashes strings as UTF-8", () => {
  const text = "Ключ «deploy» — 鍵 🐈";
  assert.equal(sha256Hex(text), crypto.createHash("sha256").update(text, "utf8").digest("hex"));
});

test("uuid8: version 8, RFC 4122 variant, 36 chars", () => {
  const shape = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  // Known value: first 16 bytes of SHA-256("") with the version nibble and
  // the variant bits set (byte 6: 0x1c -> 0x8c; byte 8: 0x9a stays 0x9a).
  assert.equal(uuid8(sha256Bytes(new Uint8Array(0))), "e3b0c442-98fc-8c14-9afb-f4c8996fb924");

  const inputs = [
    sha256Bytes(ascii("clowder-space-copy:v1:personal:key-1")),
    sha256Bytes(ascii("clowder-space-copy:v1:personal:key-2")),
    new Uint8Array(16),
    new Uint8Array(32).fill(0xff),
  ];
  const ids = inputs.map(uuid8);
  for (const [index, id] of ids.entries()) {
    assert.equal(id.length, 36);
    assert.match(id, shape);
    // Everything but the version nibble and the two variant bits comes from the input.
    const source = Buffer.from(inputs[index].subarray(0, 16)).toString("hex");
    const hex = id.replace(/-/g, "");
    assert.equal(hex.slice(0, 12), source.slice(0, 12));
    assert.equal(hex.slice(13, 16), source.slice(13, 16));
    assert.equal(parseInt(hex[16], 16) & 0x3, parseInt(source[16], 16) & 0x3);
    assert.equal(hex.slice(17), source.slice(17));
  }
  assert.equal(ids[0], uuid8(sha256Bytes(ascii("clowder-space-copy:v1:personal:key-1"))), "deterministic");
  assert.notEqual(ids[0], ids[1]);
  assert.equal(ids[2], "00000000-0000-8000-8000-000000000000");
  assert.equal(ids[3], "ffffffff-ffff-8fff-bfff-ffffffffffff");

  // Only the first 16 bytes count; fewer than 16 is an error.
  const long = sha256Bytes(ascii("x"));
  const changedTail = long.slice();
  changedTail[20] ^= 0xff;
  assert.equal(uuid8(changedTail), uuid8(long));
  assert.throws(() => uuid8(new Uint8Array(15)), RangeError);
  // The input is not modified.
  const before = Buffer.from(long).toString("hex");
  uuid8(long);
  assert.equal(Buffer.from(long).toString("hex"), before);
});

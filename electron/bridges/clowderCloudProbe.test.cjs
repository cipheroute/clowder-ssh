"use strict";

/**
 * Fork (clowder projects): the probe of 3.24 (MP-8) — the project's key lists
 * the personal bucket at the personal file; 200 → readable, an access error
 * → denied, a network error → error. Nothing is written.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const { probePersonalBucket, personalObjectKey, isAccessRefusal } = require("./clowderCloudProbe.cjs");

const project = {
  endpoint: "https://s3.eu-central-003.backblazeb2.com",
  region: "eu-central-003",
  accessKeyId: "project-key",
  secretAccessKey: "project-secret",
  bucket: "team-bucket",
};
const personal = { endpoint: "https://s3.eu-central-003.backblazeb2.com", region: "eu-central-003", bucket: "owner-bucket", prefix: "/vault/" };

const clientAnswering = (answer, sent = []) => async (config) => ({
  config,
  send: async (command) => {
    sent.push(command);
    return answer();
  },
});

test("MP-8 probe: the project's key lists the personal bucket at the personal file (read only, max 1 key)", async () => {
  const sent = [];
  const configs = [];
  const result = await probePersonalBucket({ project, personal }, async (config) => {
    configs.push(config);
    return clientAnswering(() => ({ KeyCount: 1 }), sent)(config);
  });
  assert.deepEqual(result, { status: "readable" }, "200 → the key opens the personal bucket");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].constructor.name, "ListObjectsV2Command");
  assert.deepEqual(sent[0].input, { Bucket: "owner-bucket", Prefix: "vault/netcatty-vault.json", MaxKeys: 1 });
  assert.equal(configs[0].accessKeyId, "project-key", "the PROJECT's credentials");
  assert.equal(configs[0].secretAccessKey, "project-secret");
});

test("MP-8 probe: the request goes to the PERSONAL server (its endpoint, region, path style, TLS), with the project's key", async () => {
  const configs = [];
  const sent = [];
  const projectFra = {
    endpoint: "https://fra1.digitaloceanspaces.com",
    region: "fra1",
    accessKeyId: "project-key",
    secretAccessKey: "project-secret",
    bucket: "team-bucket",
    forcePathStyle: false,
    allowInsecure: true,
  };
  const personalNyc = { endpoint: "https://nyc3.digitaloceanspaces.com", region: "nyc3", bucket: "owner-bucket", prefix: "", forcePathStyle: true, allowInsecure: false };
  const result = await probePersonalBucket({ project: projectFra, personal: personalNyc }, async (config) => {
    configs.push(config);
    return clientAnswering(() => ({ KeyCount: 1 }), sent)(config);
  });
  assert.deepEqual(result, { status: "readable" });
  assert.equal(configs.length, 1);
  assert.equal(configs[0].endpoint, "https://nyc3.digitaloceanspaces.com", "the personal endpoint, never the project's");
  assert.equal(configs[0].region, "nyc3", "the personal region");
  assert.equal(configs[0].forcePathStyle, true, "the personal path style");
  assert.equal(configs[0].allowInsecure, false, "the personal TLS setting");
  assert.equal(configs[0].accessKeyId, "project-key", "the PROJECT's key");
  assert.equal(configs[0].secretAccessKey, "project-secret");
  assert.deepEqual(sent[0].input, { Bucket: "owner-bucket", Prefix: "netcatty-vault.json", MaxKeys: 1 });
  // Without a TLS setting of the personal cloud: the project's; without a path style: path style.
  configs.length = 0;
  await probePersonalBucket({ project: projectFra, personal: { endpoint: personalNyc.endpoint, region: "nyc3", bucket: "owner-bucket" } }, async (config) => {
    configs.push(config);
    return clientAnswering(() => ({ KeyCount: 0 }))(config);
  });
  assert.equal(configs[0].endpoint, "https://nyc3.digitaloceanspaces.com");
  assert.equal(configs[0].forcePathStyle, true);
  assert.equal(configs[0].allowInsecure, true);
});

test("MP-8 probe: 403 / AccessDenied / an invalid key / a missing bucket → denied; a network error → error", async () => {
  const fail = (error) => async () => ({ send: async () => { throw error; } });
  for (const error of [
    Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }),
    Object.assign(new Error("bad key"), { name: "InvalidAccessKeyId", $metadata: { httpStatusCode: 403 } }),
    Object.assign(new Error("no bucket"), { name: "NoSuchBucket", $metadata: { httpStatusCode: 404 } }),
    Object.assign(new Error("unauthorized"), { $metadata: { httpStatusCode: 401 } }),
  ]) {
    assert.deepEqual(await probePersonalBucket({ project, personal }, fail(error)), { status: "denied" }, error.message);
  }
  const network = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
  const result = await probePersonalBucket({ project, personal }, fail(network));
  assert.equal(result.status, "error");
  assert.equal(result.message, "ENOTFOUND");
  assert.ok(!JSON.stringify(result).includes("project-secret"), "no secret in the answer");
  const timeout = Object.assign(new Error("socket hang up"), { name: "TimeoutError" });
  assert.equal((await probePersonalBucket({ project, personal }, fail(timeout))).status, "error");
});

test("MP-8 probe: a malformed request is an error, never a pass", async () => {
  const never = async () => { throw new Error("must not build a client"); };
  assert.equal((await probePersonalBucket(null, never)).status, "error");
  assert.equal((await probePersonalBucket({ project, personal: { bucket: "" } }, never)).status, "error");
  assert.equal((await probePersonalBucket({ project, personal }, async () => { throw new Error("x"); })).status, "error");
});

test("probe helpers: the personal object key and the access refusals", () => {
  assert.equal(personalObjectKey(""), "netcatty-vault.json");
  assert.equal(personalObjectKey("/a/b/"), "a/b/netcatty-vault.json");
  assert.equal(isAccessRefusal({ $metadata: { httpStatusCode: 403 } }), true);
  assert.equal(isAccessRefusal({ name: "AccessDenied" }), true);
  assert.equal(isAccessRefusal({ code: "ECONNRESET" }), false);
});

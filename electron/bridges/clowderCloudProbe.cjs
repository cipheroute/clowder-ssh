"use strict";

/**
 * Fork (clowder projects): the probe of rule 3.24 (docs/clowder/projects-design.md
 * 3.24, 10.2 A4, MP-8).
 *
 * Whoever holds a project's cloud key can erase or replace any file that key
 * reaches. Before a project is created or joined, the PROJECT's S3
 * credentials list the PERSONAL bucket at the personal file
 * (`ListObjectsV2`, `max-keys=1`, the personal prefix + `netcatty-vault.json`):
 * - 200 — the key opens the personal bucket: `readable` (the renderer refuses);
 * - an access error (401/403, an invalid key, a missing bucket) — `denied`;
 * - anything else (network, timeout) — `error`: «Не удалось проверить ключ,
 *   повторите», nothing is created.
 * Read only: nothing is written, nothing else is listed. Secrets never leave
 * this module and are never echoed in an error.
 */

const { ListObjectsV2Command } = require("@aws-sdk/client-s3");

const PERSONAL_SYNC_FILE_NAME = "netcatty-vault.json";

/** The personal file's key: the personal prefix + `netcatty-vault.json` (as cloudSyncBridge.getS3ObjectKey). */
function personalObjectKey(prefix) {
  const clean = String(prefix || "").trim().replace(/^\/+|\/+$/g, "");
  return clean ? `${clean}/${PERSONAL_SYNC_FILE_NAME}` : PERSONAL_SYNC_FILE_NAME;
}

const ACCESS_ERROR_NAMES = new Set([
  "AccessDenied",
  "InvalidAccessKeyId",
  "SignatureDoesNotMatch",
  "NoSuchBucket",
  "AllAccessDisabled",
  "AccountProblem",
  "InvalidToken",
  "ExpiredToken",
  "Forbidden",
  "NotFound",
]);

/** True when the error is the cloud refusing this key (not the network). */
function isAccessRefusal(error) {
  const status = error?.$metadata?.httpStatusCode;
  if (status === 401 || status === 403 || status === 404) return true;
  const name = error?.name || error?.Code || error?.code;
  return typeof name === "string" && ACCESS_ERROR_NAMES.has(name);
}

/**
 * The probe. `input.project`: the project's S3 config (only its credentials
 * are used); `input.personal`: the personal bucket — its endpoint, region,
 * path style, TLS setting, bucket and prefix. The request goes to the
 * PERSONAL server: when the two clouds use different endpoints (another
 * region, another provider), asking the project's server about the personal
 * bucket would answer for the wrong bucket (a 404 there read as `denied`).
 * `buildClient`: the S3 client factory of cloudSyncBridge (proxy,
 * `allowInsecure`).
 */
async function probePersonalBucket(input, buildClient) {
  const project = input?.project;
  const personal = input?.personal;
  if (!project || typeof project !== "object" || !personal || typeof personal.bucket !== "string" || !personal.bucket) {
    return { status: "error", message: "Invalid probe request" };
  }
  let client;
  try {
    // Where: the personal server. Who: the project's key.
    client = await buildClient({
      endpoint: personal.endpoint,
      region: personal.region,
      accessKeyId: project.accessKeyId,
      secretAccessKey: project.secretAccessKey,
      sessionToken: project.sessionToken,
      forcePathStyle: personal.forcePathStyle ?? true,
      allowInsecure: Boolean(typeof personal.allowInsecure === "boolean" ? personal.allowInsecure : project.allowInsecure),
    });
  } catch {
    return { status: "error", message: "Could not build the S3 client" };
  }
  try {
    await client.send(new ListObjectsV2Command({
      Bucket: personal.bucket,
      Prefix: personalObjectKey(personal.prefix),
      MaxKeys: 1,
    }));
    return { status: "readable" };
  } catch (error) {
    if (isAccessRefusal(error)) return { status: "denied" };
    const code = error?.code || error?.name;
    return { status: "error", message: typeof code === "string" ? code : "Network error" };
  }
}

const registerHandlers = (ipcMain, deps = {}) => {
  const buildClient = deps.buildS3Client || require("./cloudSyncBridge.cjs").buildS3Client;
  ipcMain.handle("netcatty:clowder:probePersonalBucket", async (_event, input) => probePersonalBucket(input, buildClient));
};

module.exports = {
  registerHandlers,
  probePersonalBucket,
  personalObjectKey,
  isAccessRefusal,
};

"use strict";

// Test helper: the owner side of a project and its invites, done by hand
// against a local clowder-server (B5 builds the real one).

const nodeCrypto = require("node:crypto");

const c = require("../crypto.cjs");
const codes = require("../codes.cjs");
const { request } = require("../http.cjs");

/** A project of the owner and an invite to it, as a pasteable code. */
async function projectWithInvite(server, ownerSession, role = "editor") {
  const acct = await request({ url: server.url, method: "GET", path: "/v1/account", token: ownerSession.token });
  const keys = c.openPrivateKeys(ownerSession.accountKey, c.fromB64u(acct.privateKeysEnc));
  const projectId = nodeCrypto.randomBytes(16).toString("hex");
  const projectKey = c.newProjectKey();
  const meta = { name: "Проект 2", spaceId: "pabcdefghijklmno" };
  await request({ url: server.url, method: "POST", path: "/v1/projects", token: ownerSession.token, body: {
    id: projectId,
    metaEnc: c.sealProjectMeta({ projectKey, projectId, keyVersion: 1, meta }),
    wrappedKey: c.selfWrapProjectKey({ accountKey: ownerSession.accountKey, projectKey, projectId, keyVersion: 1, accountId: ownerSession.accountId }),
    keyBindingEnc: c.sealKeyBinding({ projectKey, projectId, keyVersion: 1, accountId: ownerSession.accountId, boxPub: keys.boxPub, signPub: keys.signPub }),
  } });
  const inv = c.newInviteSecrets();
  const created = await request({ url: server.url, method: "POST", path: `/v1/projects/${projectId}/invites`, token: ownerSession.token, body: {
    role, tokenHash: inv.tokenHash, keyVersion: 1,
    keyBlobEnc: c.sealInviteKey({ secret: inv.secret, projectId, keyVersion: 1, projectKey, meta }),
  } });
  const code = codes.formatInviteCode({ url: server.url, inviteId: created.id, token: inv.token, secret: inv.secret });
  return { projectId, projectKey, meta, code };
}

/** One more invite to a project the owner made with projectWithInvite. */
async function projectInvite(server, ownerSession, projectId, role = "viewer") {
  const inv = c.newInviteSecrets();
  const created = await request({ url: server.url, method: "POST", path: `/v1/projects/${projectId}/invites`, token: ownerSession.token, body: {
    role, tokenHash: inv.tokenHash, keyVersion: 1, keyBlobEnc: nodeCrypto.randomBytes(64),
  } });
  return { invite: { id: created.id, token: inv.token, secret: inv.secret } };
}

/** The owner rotates the project key (no items); `alsoFor` gets a wrap of the new key too. */
async function rotateProject(server, ownerSession, projectId, projectKey, alsoFor) {
  const members = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/members`, token: ownerSession.token });
  const next = c.newProjectKey();
  const wraps = [{ accountId: ownerSession.accountId, wrappedKey: c.selfWrapProjectKey({ accountKey: ownerSession.accountKey, projectKey: next, projectId, keyVersion: 2, accountId: ownerSession.accountId }) }];
  if (alsoFor) {
    const m = members.members.find((x) => x.accountId === alsoFor);
    wraps.push({ accountId: alsoFor, wrappedKey: c.wrapProjectKey({ projectKey: next, projectId, keyVersion: 2, accountId: alsoFor, boxPub: c.fromB64u(m.boxPub) }) });
  }
  await request({ url: server.url, method: "POST", path: `/v1/projects/${projectId}/rotate`, token: ownerSession.token, body: {
    fromKeyVersion: 1, membersEpoch: members.membersEpoch, metaEnc: c.sealProjectMeta({ projectKey: next, projectId, keyVersion: 2, meta: { name: "P" } }),
    wraps, bindings: [], items: [],
  } });
  return projectKey && next;
}

module.exports = { projectWithInvite, projectInvite, rotateProject };

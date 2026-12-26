"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const nodeCrypto = require("node:crypto");

const c = require("./crypto.cjs");

const PROJECT_ID = "pabcdef234567234";

function flipByte(b64uText, indexFromEnd = 0) {
  const buf = c.fromB64u(b64uText);
  const idx = indexFromEnd < 0 ? 0 : Math.max(0, buf.length - 1 - indexFromEnd);
  buf[idx] ^= 0x01;
  return c.b64u(buf);
}

// --- item & tombstone encryption + AAD tamper tests ----------------------------------

test("encryptItem / decryptItem roundtrip with JSON string, object, serialized envelope, and tombstones", () => {
  const projectKey = c.generateProjectKey();
  assert.equal(projectKey.length, 32);

  const payload = {
    v: 1,
    kind: "hosts",
    entityId: "host-prod-1",
    category: "hosts",
    data: { id: "host-prod-1", label: "Prod EU — primary", hostname: "203.0.113.10", port: 22 },
    updatedBy: "alice",
    updatedAt: 1735000000000,
  };
  const jsonText = JSON.stringify(payload);

  const env1 = c.encryptItem({
    projectId: PROJECT_ID,
    itemId: "host-prod-1",
    revision: 1,
    keyVersion: 1,
    projectKey,
    plaintextJson: jsonText,
    kind: "hosts",
    updatedBy: "Alice",
    updatedAt: 1735000000000,
  });
  const env2 = c.encryptItem({
    projectId: PROJECT_ID,
    itemId: "host-prod-1",
    revision: 1,
    keyVersion: 1,
    projectKey,
    plaintextJson: payload,
    kind: "hosts",
    updatedBy: "alice",
    updatedAt: 1735000000000,
  });

  assert.equal(env1.v, 1);
  assert.equal(env1.alg, "AES-256-GCM");
  assert.equal(env1.projectId, PROJECT_ID);
  assert.equal(env1.itemId, "host-prod-1");
  assert.equal(env1.revision, 1);
  assert.equal(env1.keyVersion, 1);
  assert.equal(env1.updatedBy, "alice");
  assert.equal(c.fromB64u(env1.iv).length, 12);
  assert.notEqual(env1.iv, env2.iv, "fresh random 96-bit iv per encryption");
  assert.notEqual(env1.ciphertext, env2.ciphertext);
  assert.ok(!env1.ciphertext.includes("203.0.113.10"), "ciphertext must not leak plaintext");

  const decEnvelope = c.decryptItem({ envelope: env1, projectKey });
  assert.equal(decEnvelope.plaintextJson, jsonText);
  assert.deepEqual(decEnvelope.plaintext, payload);

  const decSerialized = c.decryptItem({
    envelope: JSON.stringify(env2),
    projectId: PROJECT_ID,
    itemId: "host-prod-1",
    revision: 1,
    keyVersion: 1,
    projectKey: c.b64u(projectKey),
  });
  assert.deepEqual(decSerialized.plaintext, payload);

  const decDirect = c.decryptItem({
    projectId: PROJECT_ID,
    itemId: "host-prod-1",
    revision: 1,
    keyVersion: 1,
    projectKey,
    iv: env1.iv,
    ciphertext: env1.ciphertext,
  });
  assert.deepEqual(decDirect.plaintext, payload);

  // Tombstone domain separation: item cannot decrypt as tombstone and vice versa
  const tombEnv = c.encryptTombstone({
    projectId: PROJECT_ID,
    itemId: "host-prod-1",
    revision: 2,
    keyVersion: 1,
    projectKey,
    plaintextJson: {
      v: 1,
      kind: "hosts",
      entityId: "host-prod-1",
      category: "hosts",
      deletedBy: "alice",
      deletedAt: 1735000001000,
    },
    kind: "hosts",
    deletedBy: "alice",
    deletedAt: 1735000001000,
  });
  assert.equal(tombEnv.deletedBy, "alice");
  const decTomb = c.decryptTombstone({ envelope: tombEnv, projectKey });
  assert.equal(decTomb.plaintext.entityId, "host-prod-1");

  assert.throws(
    () => c.decryptItem({ envelope: tombEnv, projectKey, isTombstone: false }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
    "tombstone ciphertext must fail under item AAD domain",
  );
  assert.throws(
    () => c.decryptItem({ envelope: env1, projectKey, isTombstone: true }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
    "item ciphertext must fail under tombstone AAD domain",
  );
});

test("decryptItem rejects tampering of EVERY AAD field (projectId, itemId, revision, keyVersion), iv, and ciphertext", () => {
  const projectKey = c.generateProjectKey();
  const wrongKey = c.generateProjectKey();
  const env = c.encryptItem({
    projectId: PROJECT_ID,
    itemId: "host-1",
    revision: 4,
    keyVersion: 2,
    projectKey,
    plaintextJson: { secret: "top-secret" },
    updatedBy: "alice",
  });

  // 1. Direct field tampering
  assert.throws(
    () => c.decryptItem({ ...env, projectId: "pother2345672345", projectKey }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
    "tampered projectId must fail",
  );
  assert.throws(
    () => c.decryptItem({ ...env, itemId: "host-2", projectKey }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
    "tampered itemId must fail",
  );
  assert.throws(
    () => c.decryptItem({ ...env, revision: 5, projectKey }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
    "tampered revision (4->5) must fail",
  );
  assert.throws(
    () => c.decryptItem({ ...env, revision: 3, projectKey }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
    "tampered revision rollback (4->3) must fail",
  );
  assert.throws(
    () => c.decryptItem({ ...env, keyVersion: 1, projectKey }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
    "tampered keyVersion (2->1) must fail",
  );
  assert.throws(
    () => c.decryptItem({ ...env, keyVersion: 3, projectKey }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
    "tampered keyVersion (2->3) must fail",
  );

  // 2. Envelope field tampering (attacker edits JSON metadata in repo)
  for (const mutated of [
    { ...env, projectId: "pother2345672345" },
    { ...env, itemId: "host-2" },
    { ...env, revision: 5 },
    { ...env, keyVersion: 1 },
  ]) {
    assert.throws(
      () => c.decryptItem({ envelope: mutated, projectKey }),
      (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
    );
  }

  // 3. File-swap attack (valid envelope moved to a different item path)
  assert.throws(
    () => c.decryptItem({ envelope: env, itemId: "host-2", projectKey }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
    "expected itemId mismatch must fail",
  );
  assert.throws(
    () => c.decryptItem({ envelope: env, projectId: "pother2345672345", projectKey }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
  );

  // 4. Wrong key & bit flips in iv, ciphertext, auth tag
  assert.throws(
    () => c.decryptItem({ envelope: env, projectKey: wrongKey }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
  );
  assert.throws(
    () => c.decryptItem({ envelope: { ...env, iv: flipByte(env.iv, 0) }, projectKey }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
  );
  for (const pos of [0, 5, 16, 25]) {
    const buf = c.fromB64u(env.ciphertext);
    buf[Math.min(pos, buf.length - 1)] ^= 0x80;
    assert.throws(
      () => c.decryptItem({ envelope: { ...env, ciphertext: c.b64u(buf) }, projectKey }),
      (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
    );
  }
});

test("encryptItem rejects invalid keyVersion (<1), invalid revision (<1), and path traversal itemId", () => {
  const projectKey = c.generateProjectKey();
  for (const badVersion of [0, -1, 1.5, NaN, "1", null]) {
    assert.throws(
      () => c.encryptItem({ projectId: PROJECT_ID, itemId: "h1", revision: 1, keyVersion: badVersion, projectKey, plaintextJson: {} }),
      (e) => e instanceof c.GitHubRepoCryptoError && e.code === "key_version",
    );
  }
  assert.throws(
    () => c.encryptItem({ projectId: PROJECT_ID, itemId: "../meta", revision: 1, keyVersion: 1, projectKey, plaintextJson: {} }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "path_traversal",
  );
  for (const badRev of [0, -1, 1.5, NaN]) {
    assert.throws(
      () => c.encryptItem({ projectId: PROJECT_ID, itemId: "h1", revision: badRev, keyVersion: 1, projectKey, plaintextJson: {} }),
      (e) => e instanceof c.GitHubRepoCryptoError && e.code === "bad_input",
    );
  }
});

// --- meta encryption & cross-domain rejection ----------------------------------------

test("encryptMeta / decryptMeta roundtrip, AAD tamper rejection, and cross-domain isolation", () => {
  const projectKey = c.generateProjectKey();
  const lead = c.generateIdentityKeyPair();
  const meta = {
    v: 1,
    projectId: PROJECT_ID,
    spaceId: "p234567234567234",
    projectName: "Infra Production",
    keyVersion: 1,
    syncCategories: {
      hosts: true,
      credentials: true,
      snippets: true,
      notes: true,
      portForwarding: true,
      knownHosts: false,
      sftpBookmarks: true,
      aiRules: false,
    },
    owners: [{ githubLogin: "lead", signPub: c.b64u(lead.signPub) }],
    rotatedAt: 1735000000000,
    compromisedHints: [],
    createdAt: 1735000000000,
    updatedAt: 1735000000000,
    updatedBy: "lead",
  };

  const env = c.encryptMeta({ projectId: PROJECT_ID, keyVersion: 1, projectKey, meta, updatedBy: "lead" });
  const dec = c.decryptMeta({ envelope: env, projectId: PROJECT_ID, keyVersion: 1, projectKey });
  assert.equal(dec.meta.projectName, "Infra Production");
  assert.equal(dec.meta.spaceId, "p234567234567234");
  assert.deepEqual(dec.meta.syncCategories, meta.syncCategories);
  assert.equal(dec.meta.keyVersion, 1);

  // Tamper AAD fields
  assert.throws(
    () => c.decryptMeta({ envelope: { ...env, projectId: "pother2345672345" }, projectKey }),
    (e) => e.code === "decrypt_failed",
  );
  assert.throws(
    () => c.decryptMeta({ envelope: { ...env, keyVersion: 2 }, projectKey }),
    (e) => e.code === "decrypt_failed",
  );
  assert.throws(
    () => c.decryptMeta({ envelope: { ...env, ciphertext: flipByte(env.ciphertext, 0) }, projectKey }),
    (e) => e.code === "decrypt_failed",
  );
  assert.throws(
    () => c.decryptMeta({ envelope: { ...env, iv: flipByte(env.iv, 0) }, projectKey }),
    (e) => e.code === "decrypt_failed",
  );

  // Cross-domain attack: meta ciphertext cannot decrypt as an item
  assert.throws(
    () => c.decryptItem({
      projectId: PROJECT_ID,
      itemId: "meta",
      revision: 1,
      keyVersion: 1,
      projectKey,
      iv: env.iv,
      ciphertext: env.ciphertext,
    }),
    (e) => e.code === "decrypt_failed",
  );
});

// --- per-member X25519 key wrapping + Ed25519 endorsement ----------------------------

test("wrapProjectKeyForMember / unwrapProjectKeyForMember with Ed25519 endorsement and tamper rejection", () => {
  const lead = c.generateIdentityKeyPair();
  const alice = c.generateIdentityKeyPair();
  const eve = c.generateIdentityKeyPair();
  const projectKey = c.generateProjectKey();
  const owners = [{ githubLogin: "LeadUser", signPub: lead.signPub }];

  const wrap = c.wrapProjectKeyForMember({
    projectId: PROJECT_ID,
    keyVersion: 1,
    projectKey,
    recipientLogin: "AliceDev",
    recipientBoxPub: alice.boxPub,
    owners,
    signer: { githubLogin: "leaduser", signPriv: lead.signPriv },
  });

  assert.equal(wrap.v, 1);
  assert.equal(wrap.alg, "X25519-HKDF-SHA256-AES-256-GCM");
  assert.equal(wrap.recipientLogin, "alicedev");
  assert.equal(wrap.signerLogin, "leaduser");
  assert.equal(c.fromB64u(wrap.ephemeralPub).length, 32);
  assert.equal(c.fromB64u(wrap.iv).length, 12);
  assert.equal(c.fromB64u(wrap.ciphertext).length, 48);
  assert.equal(c.fromB64u(wrap.signature).length, 64);

  // Legitimate unwrap (case-insensitive login match)
  const opened = c.unwrapProjectKeyForMember({
    envelope: wrap,
    projectId: PROJECT_ID,
    keyVersion: 1,
    recipientLogin: "ALICEDEV",
    recipientBoxPriv: alice.boxPriv,
    trustedOwners: owners,
    requireWrapSignature: true,
  });
  assert.deepEqual(opened.projectKey, projectKey);
  assert.equal(opened.keyPin, c.projectKeyFingerprint({ projectKey, projectId: PROJECT_ID, keyVersion: 1 }));
  assert.equal(opened.signerLogin, "leaduser");

  // Eve cannot unwrap Alice's key wrap
  assert.throws(
    () => c.unwrapProjectKeyForMember({
      envelope: wrap,
      projectId: PROJECT_ID,
      keyVersion: 1,
      recipientLogin: "alicedev",
      recipientBoxPriv: eve.boxPriv,
    }),
    (e) => e.code === "decrypt_failed",
  );

  // Replay to another login fails
  assert.throws(
    () => c.unwrapProjectKeyForMember({
      envelope: { ...wrap, recipientLogin: "eve" },
      projectId: PROJECT_ID,
      keyVersion: 1,
      recipientLogin: "eve",
      recipientBoxPriv: alice.boxPriv,
    }),
    (e) => e.code === "decrypt_failed",
  );

  // Tampered endorsement owners list fails signature verification
  assert.throws(
    () => c.unwrapProjectKeyForMember({
      envelope: {
        ...wrap,
        endorsement: {
          ...wrap.endorsement,
          owners: [{ githubLogin: "eve", signPub: c.b64u(eve.signPub) }],
        },
      },
      projectId: PROJECT_ID,
      keyVersion: 1,
      recipientLogin: "alicedev",
      recipientBoxPriv: alice.boxPriv,
      trustedOwners: owners,
    }),
    (e) => e.code === "signature_invalid",
  );

  // Untrusted attacker self-signs a rogue projectKey wrap for Alice -> rejected against trustedOwners
  const rogueKey = c.generateProjectKey();
  const rogueWrap = c.wrapProjectKeyForMember({
    projectId: PROJECT_ID,
    keyVersion: 1,
    projectKey: rogueKey,
    recipientLogin: "alicedev",
    recipientBoxPub: alice.boxPub,
    owners: [{ githubLogin: "eve", signPub: eve.signPub }],
    signer: { githubLogin: "eve", signPriv: eve.signPriv },
  });
  assert.throws(
    () => c.unwrapProjectKeyForMember({
      envelope: rogueWrap,
      projectId: PROJECT_ID,
      keyVersion: 1,
      recipientLogin: "alicedev",
      recipientBoxPriv: alice.boxPriv,
      trustedOwners: owners,
    }),
    (e) => e.code === "signature_invalid" && e.reason === "untrusted_signer",
  );

  // Low-order X25519 all-zero public key is rejected
  assert.throws(
    () => c.wrapProjectKeyForMember({
      projectId: PROJECT_ID,
      keyVersion: 1,
      projectKey,
      recipientLogin: "alicedev",
      recipientBoxPub: Buffer.alloc(32, 0),
      owners,
      signer: { githubLogin: "leaduser", signPriv: lead.signPriv },
    }),
    (e) => e.code === "public_key",
  );

  // Tampered top-level signature rejected
  assert.throws(
    () => c.unwrapProjectKeyForMember({
      envelope: { ...wrap, signature: flipByte(wrap.signature, 0) },
      projectId: PROJECT_ID,
      keyVersion: 1,
      recipientLogin: "alicedev",
      recipientBoxPriv: alice.boxPriv,
      trustedOwners: owners,
    }),
    (e) => e.code === "signature_invalid",
  );
});

// --- invite roundtrip & security -----------------------------------------------------

test("createInvite / decodeInviteCode / acceptInvite roundtrip keeps key off GitHub and validates recipient & endorsement", () => {
  const lead = c.generateIdentityKeyPair();
  const eve = c.generateIdentityKeyPair();
  const projectKey = c.generateProjectKey();
  const owners = [{ githubLogin: "lead", signPub: lead.signPub }];

  const created = c.createInvite({
    owner: "LeadOrg",
    repo: "prod-vault",
    projectId: PROJECT_ID,
    keyVersion: 1,
    projectKey,
    role: "write",
    invitedLogin: "BobDev",
    owners,
    signer: { githubLogin: "lead", signPriv: lead.signPriv },
    meta: { projectName: "Prod Vault", spaceId: "p234567234567234" },
  });

  assert.ok(created.inviteCode.startsWith("clowder:gh:1:"));
  assert.match(created.invitePath, /^\.clowder\/key_wraps\/invite-[0-9a-f]{32}\.enc$/);

  // GitHub blob MUST NOT contain raw projectKey or inviteSecret
  const blobJson = JSON.stringify(created.inviteBlob);
  assert.ok(!blobJson.includes(c.b64u(projectKey)), "inviteBlob must not expose projectKey");
  assert.ok(!blobJson.includes(created.payload.inviteSecret), "inviteBlob must not expose inviteSecret");
  assert.ok(!created.inviteCode.includes(c.b64u(projectKey)), "inviteCode carries inviteSecret, not raw projectKey");

  // Decode code cleanly
  const decoded = c.decodeInviteCode(created.inviteCode);
  assert.equal(decoded.owner, "leadorg");
  assert.equal(decoded.repo, "prod-vault");
  assert.equal(decoded.projectId, PROJECT_ID);
  assert.equal(decoded.keyVersion, 1);
  assert.equal(decoded.invitedLogin, "bobdev");
  assert.equal(decoded.role, "write");
  assert.equal(decoded.inviteId, created.inviteId);

  // Bob accepts invite (also works with wrappedInviteKey JSON string)
  const accepted = c.acceptInvite({
    inviteCode: created.inviteCode,
    wrappedInviteKey: created.wrappedInviteKey,
    accepterLogin: "bobdev",
    expectedOwner: "leadorg",
    expectedRepo: "prod-vault",
    requireEndorsement: true,
  });
  assert.deepEqual(accepted.projectKey, projectKey);
  assert.equal(accepted.keyPin, created.keyPin);
  assert.equal(accepted.role, "write");
  assert.equal(accepted.meta.projectName, "Prod Vault");

  // Another GitHub user cannot accept a login-targeted invite
  assert.throws(
    () => c.acceptInvite({
      inviteCode: created.inviteCode,
      inviteBlob: created.inviteBlob,
      accepterLogin: "charlie",
    }),
    (e) => e.code === "invite_wrong_user",
  );

  // Wrong invite secret fails
  const wrongSecretCode = c.encodeInviteCode({
    ...created.payload,
    inviteSecret: c.b64u(nodeCrypto.randomBytes(32)),
  });
  assert.throws(
    () => c.acceptInvite({ inviteCode: wrongSecretCode, inviteBlob: created.inviteBlob, accepterLogin: "bobdev" }),
    (e) => e.code === "invalid_invite",
  );

  // Tampered inviteBlob ciphertext fails GCM
  assert.throws(
    () => c.acceptInvite({
      inviteCode: created.inviteCode,
      inviteBlob: { ...created.inviteBlob, ciphertext: flipByte(created.inviteBlob.ciphertext, 0) },
      accepterLogin: "bobdev",
    }),
    (e) => e.code === "decrypt_failed",
  );

  // Stripping endorsement fails when trustedOwners is set
  const strippedBlob = { ...created.inviteBlob };
  delete strippedBlob.endorsement;
  assert.throws(
    () => c.acceptInvite({
      inviteCode: created.inviteCode,
      inviteBlob: strippedBlob,
      accepterLogin: "bobdev",
      trustedOwners: owners,
    }),
    (e) => e.code === "signature_invalid",
  );

  // Untrusted signer on invite rejected when trustedOwners is known
  const rogueInvite = c.createInvite({
    owner: "leadorg",
    repo: "prod-vault",
    projectId: PROJECT_ID,
    keyVersion: 1,
    projectKey: c.generateProjectKey(),
    role: "write",
    owners: [{ githubLogin: "eve", signPub: eve.signPub }],
    signer: { githubLogin: "eve", signPriv: eve.signPriv },
  });
  assert.throws(
    () => c.acceptInvite({
      inviteCode: rogueInvite.inviteCode,
      inviteBlob: rogueInvite.inviteBlob,
      trustedOwners: owners,
    }),
    (e) => e.code === "signature_invalid",
  );

  // Bad invite code never echoes secret text in error message
  const badSecret = "SUPER_SECRET_DO_NOT_ECHO_12345";
  assert.throws(
    () => c.decodeInviteCode(`clowder:gh:1:${badSecret}`),
    (e) => e.code === "invalid_invite" && !e.message.includes(badSecret),
  );
});

// --- key rotation (exclusion, re-encryption, old key fails, secrets checklist) --------

test("rotateProjectKey excludes removed user, re-encrypts items/tombstones/meta, blocks old key, and builds secrets checklist", () => {
  const lead = c.generateIdentityKeyPair();
  const alice = c.generateIdentityKeyPair();
  const bobRemoved = c.generateIdentityKeyPair();
  const keyV1 = c.generateProjectKey();
  const ownersV1 = [{ githubLogin: "lead", signPub: lead.signPub }];

  const itemHostWithPw = {
    v: 1, kind: "hosts", entityId: "host-web-1", category: "hosts", updatedBy: "lead", updatedAt: 1735000000000,
    data: { id: "host-web-1", label: "Web 1", hostname: "10.1.0.10", password: "root-password-123" },
  };
  const itemHostKeyOnly = {
    v: 1, kind: "hosts", entityId: "host-db-1", category: "hosts", updatedBy: "lead", updatedAt: 1735000000000,
    data: { id: "host-db-1", label: "DB 1", hostname: "10.1.0.20", keyId: "key-deploy" },
  };
  const itemKey = {
    v: 1, kind: "keys", entityId: "key-deploy", category: "credentials", updatedBy: "lead", updatedAt: 1735000000000,
    data: { id: "key-deploy", label: "Deploy Ed25519", privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----", passphrase: "kpw" },
  };
  const itemIdentity = {
    v: 1, kind: "identities", entityId: "ident-ops", category: "credentials", updatedBy: "lead", updatedAt: 1735000000000,
    data: { id: "ident-ops", label: "Ops Login", username: "ops", password: "ops-password" },
  };
  const itemProxy = {
    v: 1, kind: "proxyProfiles", entityId: "proxy-eu", category: "credentials", updatedBy: "lead", updatedAt: 1735000000000,
    data: { id: "proxy-eu", name: "EU Bastion Proxy", config: { host: "proxy.example", password: "ppw" } },
  };
  const itemSnippet = {
    v: 1, kind: "snippets", entityId: "snip-1", category: "snippets", updatedBy: "lead", updatedAt: 1735000000000,
    data: { id: "snip-1", label: "Tail logs", command: "journalctl -f" },
  };

  const encryptedItemsV1 = [
    ["host-web-1", 3, itemHostWithPw],
    ["host-db-1", 2, itemHostKeyOnly],
    ["key-deploy", 1, itemKey],
    ["ident-ops", 1, itemIdentity],
    ["proxy-eu", 1, itemProxy],
    ["snip-1", 4, itemSnippet],
  ].map(([itemId, revision, data]) => ({
    itemId,
    revision,
    envelope: c.encryptItem({
      projectId: PROJECT_ID,
      itemId,
      revision,
      keyVersion: 1,
      projectKey: keyV1,
      plaintextJson: data,
      kind: data.kind,
      updatedBy: "lead",
    }),
  }));

  const tombstoneV1 = {
    itemId: "host-old-9",
    revision: 5,
    envelope: c.encryptTombstone({
      projectId: PROJECT_ID,
      itemId: "host-old-9",
      revision: 5,
      keyVersion: 1,
      projectKey: keyV1,
      plaintextJson: {
        v: 1,
        kind: "hosts",
        entityId: "host-old-9",
        category: "hosts",
        deletedHash: "abc",
        deletedBy: "lead",
        deletedAt: 1735000000000,
      },
      kind: "hosts",
      deletedBy: "lead",
      deletedAt: 1735000000000,
    }),
  };

  const metaEnvV1 = c.encryptMeta({
    projectId: PROJECT_ID,
    keyVersion: 1,
    projectKey: keyV1,
    meta: {
      v: 1,
      projectId: PROJECT_ID,
      projectName: "Core Infra",
      spaceId: "p234567234567234",
      keyVersion: 1,
      owners: c.ownersToJson(ownersV1),
      createdAt: 1735000000000,
      updatedAt: 1735000000000,
      updatedBy: "lead",
    },
  });

  const rotated = c.rotateProjectKey({
    projectId: PROJECT_ID,
    currentKeyVersion: 1,
    currentProjectKey: keyV1,
    signer: { githubLogin: "lead", signPriv: lead.signPriv },
    recipients: [
      { githubLogin: "lead", boxPub: lead.boxPub, signPub: lead.signPub, role: "admin" },
      { githubLogin: "alice", boxPub: alice.boxPub, signPub: alice.signPub, role: "write" },
      { githubLogin: "BobRemoved", boxPub: bobRemoved.boxPub, signPub: bobRemoved.signPub, role: "write" },
    ],
    removedLogin: "bobremoved",
    items: encryptedItemsV1,
    tombstones: [tombstoneV1],
    metaEnvelope: metaEnvV1,
    rotatedAt: 1735000123000,
  });

  assert.equal(rotated.previousKeyVersion, 1);
  assert.equal(rotated.keyVersion, 2);
  assert.notDeepEqual(rotated.projectKey, keyV1);
  assert.deepEqual(rotated.removedLogins, ["bobremoved"]);

  // Removed member MUST be absent from keyWraps & keyWrapsByLogin
  const wrappedLogins = rotated.keyWraps.map((w) => w.githubLogin).sort();
  assert.deepEqual(wrappedLogins, ["alice", "lead"]);
  assert.ok(!("bobremoved" in rotated.keyWrapsByLogin));

  // Alice unwraps v2 and verifies chained endorsement from trusted v1 owner
  const aliceWrap = rotated.keyWrapsByLogin.alice;
  const aliceOpened = c.unwrapProjectKeyForMember({
    envelope: aliceWrap,
    projectId: PROJECT_ID,
    keyVersion: 2,
    recipientLogin: "alice",
    recipientBoxPriv: alice.boxPriv,
    trustedOwners: ownersV1,
    expectedPrevKeyPin: c.projectKeyFingerprint({ projectKey: keyV1, projectId: PROJECT_ID, keyVersion: 1 }),
    requireWrapSignature: true,
  });
  assert.deepEqual(aliceOpened.projectKey, rotated.projectKey);

  // Removed member CANNOT unwrap any remaining wrap
  for (const w of rotated.keyWraps) {
    assert.throws(
      () => c.unwrapProjectKeyForMember({
        envelope: w.envelope,
        projectId: PROJECT_ID,
        keyVersion: 2,
        recipientLogin: w.githubLogin,
        recipientBoxPriv: bobRemoved.boxPriv,
      }),
      (e) => e.code === "decrypt_failed",
    );
  }

  // Old key v1 CANNOT decrypt ANY re-encrypted item, tombstone, or meta at v2
  assert.equal(rotated.reencryptedItems.length, 6);
  for (const item of rotated.reencryptedItems) {
    assert.equal(item.keyVersion, 2);
    assert.equal(item.envelope.keyVersion, 2);
    assert.throws(
      () => c.decryptItem({ envelope: item.envelope, projectKey: keyV1 }),
      (e) => e.code === "decrypt_failed",
      `old key v1 must not decrypt v2 item ${item.itemId}`,
    );
    const dec = c.decryptItem({ envelope: item.envelope, projectKey: rotated.projectKey });
    assert.equal(dec.itemId, item.itemId);
  }

  assert.equal(rotated.reencryptedTombstones.length, 1);
  assert.throws(
    () => c.decryptTombstone({ envelope: rotated.reencryptedTombstones[0].envelope, projectKey: keyV1 }),
    (e) => e.code === "decrypt_failed",
  );
  const decTombstone = c.decryptTombstone({
    envelope: rotated.reencryptedTombstones[0].envelope,
    projectKey: rotated.projectKey,
  });
  assert.equal(decTombstone.plaintext.deletedBy, "lead");

  assert.throws(
    () => c.decryptMeta({ envelope: rotated.metaEnvelope, projectKey: keyV1 }),
    (e) => e.code === "decrypt_failed",
  );
  const decMeta = c.decryptMeta({ envelope: rotated.metaEnvelope, projectKey: rotated.projectKey });
  assert.equal(decMeta.meta.keyVersion, 2);
  assert.equal(decMeta.meta.rotatedAt, 1735000123000);
  assert.equal(decMeta.meta.compromisedHints.length, 5);
  assert.equal(decMeta.meta.compromisedHints[0].removedMember, "bobremoved");
  assert.equal(decMeta.meta.compromisedHints[0].keyVersion, 2);

  // Secrets checklist includes hosts/keys/identities/proxies, excludes plain snippets, and NEVER leaks secret values
  const checklistIds = rotated.secretsToChange.map((s) => s.itemId).sort();
  assert.deepEqual(checklistIds, ["host-db-1", "host-web-1", "ident-ops", "key-deploy", "proxy-eu"]);
  const checklistText = JSON.stringify(rotated.secretsToChange);
  for (const secretValue of ["root-password-123", "OPENSSH PRIVATE KEY", "kpw", "ops-password", "ppw"]) {
    assert.ok(!checklistText.includes(secretValue), `checklist must never leak secret value: ${secretValue}`);
  }

  // Attempting to keep excluded member in nextOwners throws
  assert.throws(
    () => c.rotateProjectKey({
      projectId: PROJECT_ID,
      currentKeyVersion: 1,
      currentProjectKey: keyV1,
      signer: { githubLogin: "lead", signPriv: lead.signPriv },
      members: [
        { githubLogin: "lead", boxPub: lead.boxPub, signPub: lead.signPub, role: "admin" },
        { githubLogin: "bobremoved", boxPub: bobRemoved.boxPub, signPub: bobRemoved.signPub, role: "admin" },
      ],
      excludedLogins: ["bobremoved"],
      nextOwners: [
        { githubLogin: "lead", signPub: lead.signPub },
        { githubLogin: "bobremoved", signPub: bobRemoved.signPub },
      ],
    }),
    (e) => e.code === "owners",
  );
});

test("multi-step rotation v1 -> v2 (promote co-owner) -> v3 (co-owner removes original owner)", () => {
  const lead1 = c.generateIdentityKeyPair();
  const lead2 = c.generateIdentityKeyPair();
  const editor = c.generateIdentityKeyPair();
  const init = c.initProjectCrypto({
    projectId: PROJECT_ID,
    githubLogin: "lead1",
    displayName: "Lead One",
    keys: lead1,
  });
  const keyV1 = init.projectKey;
  const ownersV1 = init.owners;
  const ownersV2 = [
    { githubLogin: "lead1", signPub: lead1.signPub },
    { githubLogin: "lead2", signPub: lead2.signPub },
  ];

  // Rotate v1 -> v2 promoting lead2 as co-owner
  const rot2 = c.rotateProjectKey({
    projectId: PROJECT_ID,
    currentKeyVersion: 1,
    currentProjectKey: keyV1,
    signer: { githubLogin: "lead1", signPriv: lead1.signPriv },
    members: [
      { githubLogin: "lead1", boxPub: lead1.boxPub, signPub: lead1.signPub, role: "admin" },
      { githubLogin: "lead2", boxPub: lead2.boxPub, signPub: lead2.signPub, role: "admin" },
      { githubLogin: "editor", boxPub: editor.boxPub, signPub: editor.signPub, role: "write" },
    ],
    nextOwners: ownersV2,
    items: [
      { itemId: "host-1", revision: 1, plaintextJson: { kind: "hosts", data: { id: "host-1", hostname: "10.0.0.1" } } },
    ],
    bumpRevision: true,
  });
  assert.equal(rot2.keyVersion, 2);
  assert.equal(rot2.reencryptedItems[0].revision, 2);

  // Editor trusts ownersV1 and accepts v2 from lead1
  const edOpen2 = c.unwrapProjectKeyForMember({
    envelope: rot2.keyWrapsByLogin.editor,
    projectId: PROJECT_ID,
    keyVersion: 2,
    recipientLogin: "editor",
    recipientBoxPriv: editor.boxPriv,
    trustedOwners: ownersV1,
    expectedPrevKeyPin: rot2.prevKeyPin,
  });
  assert.deepEqual(edOpen2.projectKey, rot2.projectKey);
  assert.equal(edOpen2.owners.length, 2);

  // Now lead2 rotates v2 -> v3 and removes lead1
  const rot3 = c.rotateProjectKey({
    projectId: PROJECT_ID,
    currentKeyVersion: 2,
    currentProjectKey: rot2.projectKey,
    signer: { githubLogin: "lead2", signPriv: lead2.signPriv },
    members: [
      { githubLogin: "lead1", boxPub: lead1.boxPub, signPub: lead1.signPub, role: "admin" },
      { githubLogin: "lead2", boxPub: lead2.boxPub, signPub: lead2.signPub, role: "admin" },
      { githubLogin: "editor", boxPub: editor.boxPub, signPub: editor.signPub, role: "write" },
      { githubLogin: "pendinguser", role: "read" },
    ],
    excludedLogins: ["lead1"],
    items: rot2.reencryptedItems.map((i) => ({ itemId: i.itemId, envelope: i.envelope })),
  });
  assert.equal(rot3.keyVersion, 3);
  assert.deepEqual(rot3.removedLogins, ["lead1"]);
  assert.deepEqual(rot3.keyWraps.map((w) => w.githubLogin).sort(), ["editor", "lead2"]);
  assert.deepEqual(rot3.skippedMembers, [{ githubLogin: "pendinguser", reason: "missing_box_pub" }]);

  // Editor trusts ownersV2 and accepts v3 from lead2
  const edOpen3 = c.unwrapProjectKeyForMember({
    envelope: rot3.keyWrapsByLogin.editor,
    projectId: PROJECT_ID,
    keyVersion: 3,
    recipientLogin: "editor",
    recipientBoxPriv: editor.boxPriv,
    trustedOwners: edOpen2.owners,
    expectedPrevKeyPin: rot2.keyPin,
  });
  assert.deepEqual(edOpen3.projectKey, rot3.projectKey);

  // Neither keyV1 nor keyV2 can decrypt v3 items
  assert.throws(() => c.decryptItem({ envelope: rot3.reencryptedItems[0].envelope, projectKey: keyV1 }), (e) => e.code === "decrypt_failed");
  assert.throws(() => c.decryptItem({ envelope: rot3.reencryptedItems[0].envelope, projectKey: rot2.projectKey }), (e) => e.code === "decrypt_failed");
  const decV3 = c.decryptItem({ envelope: rot3.reencryptedItems[0].envelope, projectKey: rot3.projectKey });
  assert.equal(decV3.plaintext.data.hostname, "10.0.0.1");
});

test("edge cases: large 200 KiB payload, non-canonical base64url, truncated ciphertext, open invite, publicIdentityOf", () => {
  const projectKey = c.generateProjectKey();
  const largeNote = { kind: "notes", data: { id: "note-big", body: "x".repeat(200 * 1024) } };
  const env = c.encryptItem({
    projectId: PROJECT_ID,
    itemId: "note-big",
    revision: 1,
    keyVersion: 1,
    projectKey,
    plaintextJson: largeNote,
  });
  const dec = c.decryptItem({ envelope: env, projectKey });
  assert.equal(dec.plaintext.data.body.length, 200 * 1024);

  // Non-canonical base64url padding rejected
  assert.throws(
    () => c.decryptItem({ envelope: { ...env, ciphertext: env.ciphertext + "=" }, projectKey }),
    (e) => e.code === "decrypt_failed",
  );
  // Wrong iv length rejected
  assert.throws(
    () => c.decryptItem({ envelope: { ...env, iv: c.b64u(Buffer.alloc(8)) }, projectKey }),
    (e) => e.code === "decrypt_failed",
  );
  // Truncated ciphertext (< 16-byte tag) rejected
  assert.throws(
    () => c.decryptItem({ envelope: { ...env, ciphertext: c.b64u(Buffer.alloc(10)) }, projectKey }),
    (e) => e.code === "decrypt_failed",
  );

  // Open invite (no invitedLogin) works for any accepter and trims whitespace around code
  const openInv = c.createInvite({
    owner: "alice",
    repo: "shared-ops",
    projectId: PROJECT_ID,
    keyVersion: 1,
    projectKey,
    role: "read",
  });
  const accepted = c.acceptInvite({
    inviteCode: `  \n${openInv.inviteCode}\n  `,
    inviteBlob: openInv.inviteBlob,
    accepterLogin: "anyone-viewer",
  });
  assert.deepEqual(accepted.projectKey, projectKey);
  assert.equal(accepted.role, "read");
  assert.equal(accepted.invitedLogin, null);

  // Wrong prefix & oversized invite code rejected
  assert.throws(() => c.decodeInviteCode("clowder:srv:1:abc:https://example.com"), (e) => e.code === "invalid_invite");
  assert.throws(() => c.decodeInviteCode("clowder:gh:1:" + "a".repeat(5000)), (e) => e.code === "invalid_invite");

  // publicIdentityOf produces valid base64url keys & human-readable fingerprint
  const keys = c.generateIdentityKeyPair();
  const pub = c.publicIdentityOf(keys);
  assert.equal(c.fromB64u(pub.boxPub).length, 32);
  assert.equal(c.fromB64u(pub.signPub).length, 32);
  assert.match(pub.fingerprint, /^[0-9a-f]{4}( [0-9a-f]{4}){7}$/);
});

test("decryptMeta rejects tampered outer envelope.updatedBy that disagrees with encrypted meta.updatedBy", () => {
  const projectKey = c.generateProjectKey();
  const lead = c.generateIdentityKeyPair();
  const meta = {
    v: 1,
    projectId: PROJECT_ID,
    spaceId: "p234567234567234",
    projectName: "Auth Meta",
    keyVersion: 1,
    owners: [{ githubLogin: "alice", signPub: c.b64u(lead.signPub) }],
    createdAt: 1735000000000,
    updatedAt: 1735000000000,
    updatedBy: "bob",
  };
  const env = c.encryptMeta({
    projectId: PROJECT_ID,
    keyVersion: 1,
    projectKey,
    meta,
    updatedBy: "bob",
  });
  const ok = c.decryptMeta({ envelope: env, projectKey });
  assert.equal(ok.meta.updatedBy, "bob");

  assert.throws(
    () => c.decryptMeta({ envelope: { ...env, updatedBy: "mallory" }, projectKey }),
    (e) => e instanceof c.GitHubRepoCryptoError && e.code === "decrypt_failed",
  );
});

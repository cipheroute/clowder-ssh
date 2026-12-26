"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const c = require("./crypto.cjs");
const { createGitHubPinStore, GitHubRepoPinsError, PINS_FILE_NAME } = require("./pins.cjs");

const PROJECT_ID = "pabcdef234567234";

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-gh-pins-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("pin store persists to clowder_github_pins_v1.json, survives sign-out/reopen, and never writes raw keys", (t) => {
  const dir = makeTempDir(t);
  const lead = c.generateIdentityKeyPair();
  const keyV1 = c.generateProjectKey();
  const owners = [{ githubLogin: "lead", signPub: lead.signPub }];
  const fpV1 = c.projectKeyFingerprint({ projectKey: keyV1, projectId: PROJECT_ID, keyVersion: 1 });
  const endorsementV1 = c.endorseProjectKey({
    projectId: PROJECT_ID,
    keyVersion: 1,
    projectKey: keyV1,
    owners,
    signer: { githubLogin: "lead", signPriv: lead.signPriv },
  });

  const store1 = createGitHubPinStore({ dir, now: () => 1735000000000 });
  assert.equal(store1.getPin(PROJECT_ID), null);

  const created = store1.verifyAndPin({
    projectId: PROJECT_ID,
    keyVersion: 1,
    keyPin: fpV1,
    owner: "LeadOrg",
    repo: "team-vault",
    owners,
    endorsement: endorsementV1,
    memberFingerprints: { Lead: c.memberKeyFingerprint(lead.boxPub, lead.signPub) },
    spaceId: "p234567234567234",
  });
  assert.equal(created.ok, true);
  assert.equal(created.status, "new");
  assert.equal(created.verificationStatus, "verified");
  assert.equal(created.pin.keyVersion, 1);
  assert.equal(created.pin.keyPin, fpV1);
  assert.equal(created.pin.owner, "leadorg");
  assert.equal(created.pin.repo, "team-vault");
  assert.equal(created.pin.repoOwner, "leadorg");
  assert.equal(created.pin.repoName, "team-vault");
  assert.ok(created.pin.memberFingerprints.lead);

  // Inspect file on disk
  const filePath = path.join(dir, PINS_FILE_NAME);
  assert.ok(fs.existsSync(filePath));
  const raw = fs.readFileSync(filePath, "utf8");
  assert.ok(!raw.includes(c.b64u(keyV1)), "pins file must never store raw projectKey");
  assert.ok(!raw.includes(keyV1.toString("hex")), "pins file must never store raw projectKey hex");
  assert.ok(raw.includes(fpV1), "pins file stores key fingerprint");

  // Simulate GitHub sign-out + re-login: a brand-new pin store instance still sees the pin
  const storeAfterRelogin = createGitHubPinStore({ dir });
  const loaded = storeAfterRelogin.getPin(PROJECT_ID);
  assert.equal(loaded.keyVersion, 1);
  assert.equal(loaded.keyPin, fpV1);
  assert.equal(loaded.keyFingerprints["1"], fpV1);
  assert.equal(loaded.owners[0].githubLogin, "lead");
  assert.equal(storeAfterRelogin.listPins().length, 1);
});

test("anti-rollback: rejects keyVersion < pinned with project_key_rollback and refuses downgrade", (t) => {
  const dir = makeTempDir(t);
  const lead = c.generateIdentityKeyPair();
  const owners = [{ githubLogin: "lead", signPub: lead.signPub }];
  const keyV1 = c.generateProjectKey();
  const keyV2 = c.generateProjectKey();
  const fpV1 = c.projectKeyFingerprint({ projectKey: keyV1, projectId: PROJECT_ID, keyVersion: 1 });
  const fpV2 = c.projectKeyFingerprint({ projectKey: keyV2, projectId: PROJECT_ID, keyVersion: 2 });

  const endV1 = c.endorseProjectKey({
    projectId: PROJECT_ID,
    keyVersion: 1,
    projectKey: keyV1,
    owners,
    signer: { githubLogin: "lead", signPriv: lead.signPriv },
  });
  const endV2 = c.endorseProjectKey({
    projectId: PROJECT_ID,
    keyVersion: 2,
    projectKey: keyV2,
    owners,
    signer: { githubLogin: "lead", signPriv: lead.signPriv },
    prevKeyPin: fpV1,
  });

  const store = createGitHubPinStore({ dir });
  assert.equal(store.verifyAndPin({
    projectId: PROJECT_ID,
    keyVersion: 1,
    keyFingerprint: fpV1,
    repoOwner: "lead",
    repoName: "vault",
    owners,
    endorsement: endV1,
  }).ok, true);

  // Legitimate upgrade v1 -> v2 with trusted owner endorsement
  const upgraded = store.verifyAndPin({
    projectId: PROJECT_ID,
    keyVersion: 2,
    keyFingerprint: fpV2,
    repoOwner: "lead",
    repoName: "vault",
    owners,
    endorsement: endV2,
  });
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.status, "upgraded");
  assert.equal(upgraded.pin.keyVersion, 2);
  assert.equal(upgraded.pin.keyPin, fpV2);
  assert.equal(upgraded.pin.keyFingerprints["1"], fpV1);
  assert.equal(upgraded.pin.keyFingerprints["2"], fpV2);

  // Rollback attack: presenting keyVersion 1 after pinning 2 MUST fail with project_key_rollback
  const rollback = store.verifyAndPin({
    projectId: PROJECT_ID,
    keyVersion: 1,
    keyFingerprint: fpV1,
    repoOwner: "lead",
    repoName: "vault",
    owners,
    endorsement: endV1,
  });
  assert.equal(rollback.ok, false);
  assert.equal(rollback.verificationStatus, "project_key_rollback");
  assert.equal(rollback.error.code, "project_key_rollback");
  assert.equal(rollback.error.pinnedKeyVersion, 2);
  assert.equal(rollback.error.receivedKeyVersion, 1);

  // assertAndPin throws structured GitHubRepoPinsError('project_key_rollback')
  assert.throws(
    () => store.assertAndPin({
      projectId: PROJECT_ID,
      keyVersion: 1,
      keyFingerprint: fpV1,
      repoOwner: "lead",
      repoName: "vault",
    }),
    (e) => e instanceof GitHubRepoPinsError && e.code === "project_key_rollback",
  );

  // Disk pin remains strictly at v2
  assert.equal(store.getPin(PROJECT_ID).keyVersion, 2);
});

test("rejects mismatched fingerprint, repo binding, spaceId, owner swap, signerLogin mismatch, and untrusted endorsement", (t) => {
  const dir = makeTempDir(t);
  const lead = c.generateIdentityKeyPair();
  const eve = c.generateIdentityKeyPair();
  const owners = [{ githubLogin: "lead", signPub: lead.signPub }];
  const keyV1 = c.generateProjectKey();
  const altKeyV1 = c.generateProjectKey();
  const keyV2 = c.generateProjectKey();

  const fpV1 = c.projectKeyFingerprint({ projectKey: keyV1, projectId: PROJECT_ID, keyVersion: 1 });
  const altFpV1 = c.projectKeyFingerprint({ projectKey: altKeyV1, projectId: PROJECT_ID, keyVersion: 1 });
  const fpV2 = c.projectKeyFingerprint({ projectKey: keyV2, projectId: PROJECT_ID, keyVersion: 2 });

  const store = createGitHubPinStore({ dir });
  store.assertAndPin({
    projectId: PROJECT_ID,
    keyVersion: 1,
    keyFingerprint: fpV1,
    owner: "lead",
    repo: "team-vault",
    owners,
    spaceId: "p234567234567234",
  });

  // 1. Different fingerprint for same keyVersion
  const fpMismatch = store.verifyAndPin({
    projectId: PROJECT_ID,
    keyVersion: 1,
    keyPin: altFpV1,
    owner: "lead",
    repo: "team-vault",
  });
  assert.equal(fpMismatch.ok, false);
  assert.equal(fpMismatch.verificationStatus, "project_key_changed");
  assert.equal(fpMismatch.error.code, "project_key_changed");
  assert.equal(fpMismatch.error.reason, "fingerprint_mismatch");

  // 2. Repo owner or repo name changed for same projectId
  const repoMismatch = store.verifyPin({
    projectId: PROJECT_ID,
    keyVersion: 1,
    keyPin: fpV1,
    owner: "evilorg",
    repo: "team-vault",
  });
  assert.equal(repoMismatch.ok, false);
  assert.equal(repoMismatch.verificationStatus, "repo_mismatch");
  assert.equal(repoMismatch.error.code, "project_key_changed");
  assert.equal(repoMismatch.error.reason, "repo_binding_mismatch");

  // 3. Space ID changed
  const spaceMismatch = store.verifyPin({
    projectId: PROJECT_ID,
    keyVersion: 1,
    keyPin: fpV1,
    spaceId: "p777777777777777",
  });
  assert.equal(spaceMismatch.ok, false);
  assert.equal(spaceMismatch.error.code, "project_key_changed");
  assert.equal(spaceMismatch.error.reason, "space_id_mismatch");

  // 4. Owners changed for same keyVersion
  const ownersMismatch = store.verifyPin({
    projectId: PROJECT_ID,
    keyVersion: 1,
    keyPin: fpV1,
    owners: [{ githubLogin: "eve", signPub: eve.signPub }],
  });
  assert.equal(ownersMismatch.ok, false);
  assert.equal(ownersMismatch.error.code, "project_key_changed");
  assert.equal(ownersMismatch.error.reason, "owners_mismatch");

  // 5. Bridge signerLogin / signerSignPub check rejects unknown owner
  const unknownSigner = store.verifyPin({
    projectId: PROJECT_ID,
    keyVersion: 1,
    keyPin: fpV1,
    signerLogin: "eve",
    signerSignPub: c.b64u(eve.signPub),
  });
  assert.equal(unknownSigner.ok, false);
  assert.equal(unknownSigner.verificationStatus, "unknown_owner");
  assert.equal(unknownSigner.error.code, "project_key_changed");

  // 6. Upgrade v1 -> v2 without endorsement rejected when owners are pinned
  const missingEndorsement = store.verifyAndPin({
    projectId: PROJECT_ID,
    keyVersion: 2,
    keyPin: fpV2,
    owner: "lead",
    repo: "team-vault",
  });
  assert.equal(missingEndorsement.ok, false);
  assert.equal(missingEndorsement.error.code, "project_key_changed");
  assert.equal(missingEndorsement.error.reason, "missing_endorsement");

  // 7. Upgrade v1 -> v2 signed by an UNTRUSTED attacker rejected
  const rogueEndorsement = c.endorseProjectKey({
    projectId: PROJECT_ID,
    keyVersion: 2,
    projectKey: keyV2,
    owners: [{ githubLogin: "eve", signPub: eve.signPub }],
    signer: { githubLogin: "eve", signPriv: eve.signPriv },
    prevKeyPin: fpV1,
  });
  const untrustedUpgrade = store.verifyAndPin({
    projectId: PROJECT_ID,
    keyVersion: 2,
    keyPin: fpV2,
    endorsement: rogueEndorsement,
  });
  assert.equal(untrustedUpgrade.ok, false);
  assert.equal(untrustedUpgrade.verificationStatus, "unknown_owner");
  assert.equal(untrustedUpgrade.error.code, "project_key_changed");
  assert.equal(untrustedUpgrade.error.reason, "invalid_endorsement");

  // 8. Upgrade v1 -> v2 with wrong prevKeyPin rejected
  const wrongChainEndorsement = c.endorseProjectKey({
    projectId: PROJECT_ID,
    keyVersion: 2,
    projectKey: keyV2,
    owners,
    signer: { githubLogin: "lead", signPriv: lead.signPriv },
    prevKeyPin: altFpV1,
  });
  const badChain = store.verifyAndPin({
    projectId: PROJECT_ID,
    keyVersion: 2,
    keyPin: fpV2,
    endorsement: wrongChainEndorsement,
  });
  assert.equal(badChain.ok, false);
  assert.equal(badChain.error.code, "project_key_changed");

  // 9. Upgrade v1 -> v2 with null/omitted prevKeyPin MUST also be rejected
  const nullPrevEndorsement = c.endorseProjectKey({
    projectId: PROJECT_ID,
    keyVersion: 2,
    projectKey: keyV2,
    owners,
    signer: { githubLogin: "lead", signPriv: lead.signPriv },
    prevKeyPin: null,
  });
  const badNullPrev = store.verifyAndPin({
    projectId: PROJECT_ID,
    keyVersion: 2,
    keyPin: fpV2,
    endorsement: nullPrevEndorsement,
  });
  assert.equal(badNullPrev.ok, false);
  assert.equal(badNullPrev.error.code, "project_key_changed");
  assert.equal(badNullPrev.error.reason, "invalid_endorsement");

  // Pin was never mutated by any failed check
  assert.equal(store.getPin(PROJECT_ID).keyVersion, 1);
});

test("corrupted pins file throws store_unreadable instead of silently resetting; forgetProject removes only target", (t) => {
  const dir = makeTempDir(t);
  const store = createGitHubPinStore({ dir });
  const fpA = c.projectKeyFingerprint({ projectKey: c.generateProjectKey(), projectId: "paaaaaaaaaaaaaaa", keyVersion: 2 });
  const fpB = c.projectKeyFingerprint({ projectKey: c.generateProjectKey(), projectId: "pbbbbbbbbbbbbbbb", keyVersion: 3 });

  store.assertAndPin({ projectId: "paaaaaaaaaaaaaaa", keyVersion: 2, keyPin: fpA, owner: "org", repo: "repo-a" });
  store.assertAndPin({ projectId: "pbbbbbbbbbbbbbbb", keyVersion: 3, keyPin: fpB, owner: "org", repo: "repo-b" });

  assert.equal(store.forgetProject("paaaaaaaaaaaaaaa"), true);
  assert.equal(store.getPin("paaaaaaaaaaaaaaa"), null);
  assert.equal(store.getPin("pbbbbbbbbbbbbbbb").keyVersion, 3);

  // Corrupt pins file -> MUST throw store_unreadable
  fs.writeFileSync(path.join(dir, PINS_FILE_NAME), "{not valid json", "utf8");
  assert.throws(
    () => store.getPin("pbbbbbbbbbbbbbbb"),
    (e) => e instanceof GitHubRepoPinsError && e.code === "store_unreadable",
  );
  assert.throws(
    () => store.verifyPin({ projectId: "pbbbbbbbbbbbbbbb", keyVersion: 1, keyPin: fpB }),
    (e) => e instanceof GitHubRepoPinsError && e.code === "store_unreadable",
  );
});

test("read-only verifyPin does not mutate disk; projectKey input computes fingerprint safely; case-insensitive repo binding & v1->v2->v3", (t) => {
  const dir = makeTempDir(t);
  const store = createGitHubPinStore({ dir });
  const lead1 = c.generateIdentityKeyPair();
  const lead2 = c.generateIdentityKeyPair();
  const keyV1 = c.generateProjectKey();
  const keyV2 = c.generateProjectKey();
  const keyV3 = c.generateProjectKey();
  const ownersV1 = [{ githubLogin: "lead1", signPub: lead1.signPub }];
  const ownersV2 = [
    { githubLogin: "lead1", signPub: lead1.signPub },
    { githubLogin: "lead2", signPub: lead2.signPub },
  ];
  const ownersV3 = [{ githubLogin: "lead2", signPub: lead2.signPub }];

  // Read-only verifyPin on unseen project does not write file
  const probe = store.verifyPin({
    projectId: PROJECT_ID,
    keyVersion: 1,
    projectKey: keyV1,
    owner: "OrgName",
    repo: "Team-Vault",
    owners: ownersV1,
  });
  assert.equal(probe.ok, true);
  assert.equal(probe.status, "new");
  assert.equal(probe.verificationStatus, "unpinned");
  assert.equal(fs.existsSync(store.pinsPath), false);

  // Commit v1 passing projectKey directly (never written in raw form)
  const pin1 = store.verifyAndPin({
    projectId: PROJECT_ID,
    keyVersion: 1,
    projectKey: keyV1,
    owner: "OrgName",
    repo: "Team-Vault",
    owners: ownersV1,
  });
  assert.equal(pin1.ok, true);
  assert.ok(!fs.readFileSync(store.pinsPath, "utf8").includes(c.b64u(keyV1)));

  // Case-insensitive repo binding matches
  const matchCase = store.verifyPin({
    projectId: PROJECT_ID,
    keyVersion: 1,
    projectKey: keyV1,
    owner: "orgname",
    repo: "team-vault",
  });
  assert.equal(matchCase.ok, true);
  assert.equal(matchCase.status, "matched");

  // Upgrade v1 -> v2 signed by lead1, adding lead2 as co-owner
  const fp1 = c.projectKeyFingerprint({ projectKey: keyV1, projectId: PROJECT_ID, keyVersion: 1 });
  const fp2 = c.projectKeyFingerprint({ projectKey: keyV2, projectId: PROJECT_ID, keyVersion: 2 });
  const endV2 = c.endorseProjectKey({
    projectId: PROJECT_ID,
    keyVersion: 2,
    projectKey: keyV2,
    owners: ownersV2,
    signer: { githubLogin: "lead1", signPriv: lead1.signPriv },
    prevKeyPin: fp1,
  });
  assert.equal(store.verifyAndPin({
    projectId: PROJECT_ID,
    keyVersion: 2,
    projectKey: keyV2,
    endorsement: endV2,
  }).ok, true);

  // Upgrade v2 -> v3 signed by lead2, removing lead1
  const endV3 = c.endorseProjectKey({
    projectId: PROJECT_ID,
    keyVersion: 3,
    projectKey: keyV3,
    owners: ownersV3,
    signer: { githubLogin: "lead2", signPriv: lead2.signPriv },
    prevKeyPin: fp2,
  });
  const pin3 = store.verifyAndPin({
    projectId: PROJECT_ID,
    keyVersion: 3,
    projectKey: keyV3,
    endorsement: endV3,
  });
  assert.equal(pin3.ok, true);
  assert.equal(pin3.pin.keyVersion, 3);
  assert.deepEqual(pin3.pin.owners.map((o) => o.githubLogin), ["lead2"]);

  // Rollback to v2 or v1 MUST fail with project_key_rollback
  for (const [oldV, oldK] of [[1, keyV1], [2, keyV2]]) {
    const res = store.verifyPin({ projectId: PROJECT_ID, keyVersion: oldV, projectKey: oldK });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "project_key_rollback");
    assert.equal(res.error.pinnedKeyVersion, 3);
  }

  // Removed lead1 can no longer endorse v4
  const keyV4 = c.generateProjectKey();
  const fp3 = c.projectKeyFingerprint({ projectKey: keyV3, projectId: PROJECT_ID, keyVersion: 3 });
  const rogueV4 = c.endorseProjectKey({
    projectId: PROJECT_ID,
    keyVersion: 4,
    projectKey: keyV4,
    owners: ownersV1,
    signer: { githubLogin: "lead1", signPriv: lead1.signPriv },
    prevKeyPin: fp3,
  });
  const blocked = store.verifyAndPin({
    projectId: PROJECT_ID,
    keyVersion: 4,
    projectKey: keyV4,
    endorsement: rogueV4,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, "project_key_changed");
  assert.equal(blocked.error.reason, "invalid_endorsement");
});

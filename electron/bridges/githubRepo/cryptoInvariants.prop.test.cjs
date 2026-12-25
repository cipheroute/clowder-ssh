"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const fc = require("fast-check");

const ghCrypto = require("./crypto.cjs");
const { createGitHubPinStore, GitHubRepoPinsError } = require("./pins.cjs");

// ---------------------------------------------------------------------------
// Shared Arbitraries
// ---------------------------------------------------------------------------

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const validProjectIdArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{3,31}$/);

const validItemIdArb = fc
  .stringMatching(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,31}$/)
  .filter((s) => !s.includes("..") && !s.endsWith(".") && !WINDOWS_RESERVED_RE.test(s));

const validGitHubLoginArb = fc
  .array(fc.stringMatching(/^[a-z0-9]{1,8}$/), { minLength: 1, maxLength: 3 })
  .map((parts) => parts.join("-"))
  .filter((s) => s.length >= 1 && s.length <= 39);

const validRepoNameArb = fc
  .stringMatching(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,24}$/)
  .filter((s) => s !== "." && s !== ".." && !s.includes("..") && !s.endsWith(".git"));

const key32Arb = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((u8) => Buffer.from(u8));

const jsonPlaintextArb = fc.oneof(
  fc.string({ minLength: 16, maxLength: 120 }),
  fc.record({
    kind: fc.constantFrom("hosts", "keys", "notes", "snippets"),
    id: validItemIdArb,
    secretText: fc.string({ minLength: 16, maxLength: 80 }),
    port: fc.integer({ min: 1, max: 65535 }),
    enabled: fc.boolean(),
    tags: fc.array(fc.string({ maxLength: 20 }), { maxLength: 4 }),
  }),
  fc.array(fc.oneof(fc.string({ minLength: 4, maxLength: 30 }), fc.integer(), fc.boolean()), {
    minLength: 2,
    maxLength: 8,
  }),
);

function flipBitInBuffer(buf, bitIndex) {
  const copy = Buffer.from(buf);
  const totalBits = copy.length * 8;
  const idx = ((bitIndex % totalBits) + totalBits) % totalBits;
  const byteIdx = Math.floor(idx / 8);
  const bitMask = 1 << (idx % 8);
  copy[byteIdx] ^= bitMask;
  return copy;
}

function mutateValidProjectId(projectId) {
  const first = projectId[0] === "A" ? "B" : "A";
  return `${first}${projectId.slice(1)}`;
}

function mutateValidItemId(itemId) {
  const prefix = itemId.startsWith("z") ? "y" : "z";
  const candidate = `${prefix}${itemId.slice(0, 30)}`;
  return candidate === itemId ? `${prefix}_alt` : candidate;
}

// ---------------------------------------------------------------------------
// Invariant C1: AEAD Confidentiality & Strict AAD Binding
// ---------------------------------------------------------------------------

test("C1a (500 trials): encryptItem/decryptItem roundtrip, confidentiality (>= 16B), and single-bit tamper rejection across ciphertext, tag, IV, key, and every AAD field", () => {
  fc.assert(
    fc.property(
      key32Arb,
      validProjectIdArb,
      validItemIdArb,
      fc.integer({ min: 1, max: 1_000_000 }),
      fc.integer({ min: 1, max: 1_000_000 }),
      jsonPlaintextArb,
      fc.boolean(),
      fc.integer({ min: 0, max: 100_000 }),
      fc.integer({ min: 0, max: 127 }),
      fc.integer({ min: 0, max: 95 }),
      fc.integer({ min: 0, max: 255 }),
      (
        projectKey,
        projectId,
        itemId,
        revision,
        keyVersion,
        plaintext,
        isTombstone,
        ctBitIdx,
        tagBitIdx,
        ivBitIdx,
        keyBitIdx,
      ) => {
        const expectedPlaintext = JSON.parse(JSON.stringify(plaintext));
        const serializedPlaintext = JSON.stringify(expectedPlaintext);

        const encryptFn = isTombstone ? ghCrypto.encryptTombstone : ghCrypto.encryptItem;
        const decryptFn = isTombstone ? ghCrypto.decryptTombstone : ghCrypto.decryptItem;

        const env = encryptFn({
          projectId,
          itemId,
          revision,
          keyVersion,
          projectKey,
          plaintextJson: serializedPlaintext,
        });

        // 1. Lossless roundtrip
        const opened = decryptFn({ envelope: env, projectKey });
        assert.deepEqual(opened.plaintext, expectedPlaintext);
        assert.equal(opened.plaintextJson, serializedPlaintext);
        assert.equal(opened.projectId, projectId);
        assert.equal(opened.itemId, itemId);
        assert.equal(opened.revision, revision);
        assert.equal(opened.keyVersion, keyVersion);

        // 2. Randomized IV (fresh nonce per encryption)
        const env2 = encryptFn({
          projectId,
          itemId,
          revision,
          keyVersion,
          projectKey,
          plaintextJson: serializedPlaintext,
        });
        assert.notEqual(env.iv, env2.iv);
        assert.notEqual(env.ciphertext, env2.ciphertext);

        // 3. Confidentiality: ciphertext never contains plaintext substring (>= 16 bytes)
        const ctAndTagBuf = ghCrypto.fromB64u(env.ciphertext);
        const ivBuf = ghCrypto.fromB64u(env.iv);
        const rawPlainBuf = Buffer.from(serializedPlaintext, "utf8");
        if (rawPlainBuf.length >= 16) {
          assert.equal(ctAndTagBuf.includes(rawPlainBuf), false, "Raw ciphertext contained raw plaintext bytes");
          assert.equal(
            ctAndTagBuf.includes(rawPlainBuf.subarray(0, 16)),
            false,
            "Raw ciphertext contained 16-byte plaintext prefix",
          );
          assert.equal(
            env.ciphertext.includes(serializedPlaintext),
            false,
            "Base64url ciphertext contained plaintext string",
          );
        }

        // 4. Single-bit flip in ciphertext body (excluding 16-byte auth tag)
        const bodyLen = ctAndTagBuf.length - 16;
        assert.ok(bodyLen > 0);
        const badBodyBit = ((ctBitIdx % (bodyLen * 8)) + bodyLen * 8) % (bodyLen * 8);
        const mutatedBody = flipBitInBuffer(ctAndTagBuf, badBodyBit);
        assert.throws(
          () => decryptFn({ envelope: { ...env, ciphertext: ghCrypto.b64u(mutatedBody) }, projectKey }),
          (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
        );

        // 5. Single-bit flip in 16-byte GCM authentication tag
        const tagBitPos = bodyLen * 8 + (((tagBitIdx % 128) + 128) % 128);
        const mutatedTag = flipBitInBuffer(ctAndTagBuf, tagBitPos);
        assert.throws(
          () => decryptFn({ envelope: { ...env, ciphertext: ghCrypto.b64u(mutatedTag) }, projectKey }),
          (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
        );

        // 6. Single-bit flip in 12-byte IV
        const mutatedIv = flipBitInBuffer(ivBuf, ivBitIdx);
        assert.throws(
          () => decryptFn({ envelope: { ...env, iv: ghCrypto.b64u(mutatedIv) }, projectKey }),
          (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
        );

        // 7. Single-bit flip in projectKey
        const wrongKey = flipBitInBuffer(projectKey, keyBitIdx);
        assert.throws(
          () => decryptFn({ envelope: env, projectKey: wrongKey }),
          (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
        );

        // 8. Strict AAD binding: mutating ANY of projectId, itemId, revision, keyVersion, or domain ALWAYS fails
        const altProjectId = mutateValidProjectId(projectId);
        const altItemId = mutateValidItemId(itemId);
        const altRevision = revision === 1 ? 2 : revision - 1;
        const altKeyVersion = keyVersion === 1 ? 2 : keyVersion - 1;

        for (const tampered of [
          { ...env, projectId: altProjectId },
          { ...env, itemId: altItemId },
          { ...env, revision: altRevision },
          { ...env, keyVersion: altKeyVersion },
        ]) {
          assert.throws(
            () => decryptFn({ envelope: tampered, projectKey }),
            (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
          );
        }

        // Direct raw-field decryption with tampered AAD or swapped item<->tombstone domain
        assert.throws(
          () =>
            ghCrypto.decryptItem({
              projectId,
              itemId,
              revision,
              keyVersion,
              projectKey,
              iv: env.iv,
              ciphertext: env.ciphertext,
              isTombstone: !isTombstone,
            }),
          (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
        );
      },
    ),
    { numRuns: 500 },
  );
});

test("C1b (250 trials): encryptMeta/decryptMeta strict AAD binding & single-bit tamper rejection", () => {
  fc.assert(
    fc.property(
      key32Arb,
      validProjectIdArb,
      fc.integer({ min: 1, max: 1_000_000 }),
      fc.string({ minLength: 16, maxLength: 60 }),
      fc.integer({ min: 0, max: 1000 }),
      fc.integer({ min: 0, max: 95 }),
      (projectKey, projectId, keyVersion, projectName, ctBitIdx, ivBitIdx) => {
        const env = ghCrypto.encryptMeta({
          projectId,
          keyVersion,
          projectKey,
          meta: { projectName, note: `secret-meta-${projectName}` },
        });

        const opened = ghCrypto.decryptMeta({ envelope: env, projectKey });
        assert.equal(opened.meta.projectName, projectName);
        assert.equal(opened.projectId, projectId);
        assert.equal(opened.keyVersion, keyVersion);

        const ctBuf = ghCrypto.fromB64u(env.ciphertext);
        const ivBuf = ghCrypto.fromB64u(env.iv);
        assert.equal(ctBuf.includes(Buffer.from(projectName, "utf8")), false);

        assert.throws(
          () =>
            ghCrypto.decryptMeta({
              envelope: { ...env, ciphertext: ghCrypto.b64u(flipBitInBuffer(ctBuf, ctBitIdx)) },
              projectKey,
            }),
          (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
        );
        assert.throws(
          () =>
            ghCrypto.decryptMeta({
              envelope: { ...env, iv: ghCrypto.b64u(flipBitInBuffer(ivBuf, ivBitIdx)) },
              projectKey,
            }),
          (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
        );
        assert.throws(
          () => ghCrypto.decryptMeta({ envelope: { ...env, projectId: mutateValidProjectId(projectId) }, projectKey }),
          (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
        );
        assert.throws(
          () => ghCrypto.decryptMeta({ envelope: { ...env, keyVersion: keyVersion + 1 }, projectKey }),
          (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
        );
      },
    ),
    { numRuns: 250 },
  );
});

// ---------------------------------------------------------------------------
// Invariant C2: Forward Secrecy on Member Removal / Key Rotation
// ---------------------------------------------------------------------------

test("C2 (200 trials): rotateProjectKey enforces forward secrecy for arbitrary rosters (2..8 members) and arbitrary removed subsets", () => {
  const rosterArb = fc
    .integer({ min: 2, max: 8 })
    .chain((count) =>
      fc.record({
        projectId: validProjectIdArb,
        currentKeyVersion: fc.integer({ min: 1, max: 50 }),
        logins: fc.uniqueArray(validGitHubLoginArb, { minLength: count, maxLength: count }),
        otherRoles: fc.array(fc.constantFrom("admin", "write", "read"), {
          minLength: count - 1,
          maxLength: count - 1,
        }),
        removeMask: fc
          .array(fc.boolean(), { minLength: count - 1, maxLength: count - 1 })
          .filter((mask) => mask.some(Boolean)),
        itemPayloads: fc.array(
          fc.record({
            itemId: validItemIdArb,
            revision: fc.integer({ min: 1, max: 100 }),
            password: fc.stringMatching(/^pw-[A-Za-z0-9]{12,20}$/),
            hostname: fc.stringMatching(/^srv-[a-z0-9]{2,8}\.internal$/),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        bumpRevision: fc.boolean(),
      }),
    );

  fc.assert(
    fc.property(rosterArb, (spec) => {
      const projectKeyV = ghCrypto.generateProjectKey();
      const memberKeys = spec.logins.map((login, idx) => {
        const keys = ghCrypto.generateIdentityKeyPair();
        return {
          githubLogin: login,
          role: idx === 0 ? "admin" : spec.otherRoles[idx - 1],
          keys,
          boxPub: keys.boxPub,
          signPub: keys.signPub,
        };
      });

      const owner = memberKeys[0];
      const removedMembers = [];
      const remainingMembers = [owner];
      for (let i = 1; i < memberKeys.length; i += 1) {
        if (spec.removeMask[i - 1]) removedMembers.push(memberKeys[i]);
        else remainingMembers.push(memberKeys[i]);
      }

      const prevOwners = memberKeys
        .filter((m) => m.role === "admin")
        .map((m) => ({ githubLogin: m.githubLogin, signPub: m.signPub }));

      // Encrypt unique items under vN
      const dedupedItems = [];
      const seenIds = new Set();
      for (const it of spec.itemPayloads) {
        if (seenIds.has(it.itemId)) continue;
        seenIds.add(it.itemId);
        const plaintext = {
          kind: "hosts",
          entityId: it.itemId,
          data: { id: it.itemId, label: `Host ${it.itemId}`, hostname: it.hostname, password: it.password },
        };
        const envelope = ghCrypto.encryptItem({
          projectId: spec.projectId,
          itemId: it.itemId,
          revision: it.revision,
          keyVersion: spec.currentKeyVersion,
          projectKey: projectKeyV,
          plaintext,
          kind: "hosts",
          updatedBy: owner.githubLogin,
        });
        dedupedItems.push({ itemId: it.itemId, revision: it.revision, plaintext, password: it.password, envelope });
      }

      const metaV = ghCrypto.encryptMeta({
        projectId: spec.projectId,
        keyVersion: spec.currentKeyVersion,
        projectKey: projectKeyV,
        meta: { projectName: "RotatedProject", owners: ghCrypto.ownersToJson(prevOwners) },
        updatedBy: owner.githubLogin,
      });

      const rotated = ghCrypto.rotateProjectKey({
        projectId: spec.projectId,
        currentKeyVersion: spec.currentKeyVersion,
        currentProjectKey: projectKeyV,
        signer: { githubLogin: owner.githubLogin, signPriv: owner.keys.signPriv },
        members: memberKeys.map((m) => ({
          githubLogin: m.githubLogin,
          role: m.role,
          boxPub: m.boxPub,
          signPub: m.signPub,
        })),
        excludedLogins: removedMembers.map((m) => m.githubLogin),
        items: dedupedItems.map((it) => ({ envelope: it.envelope })),
        metaEnvelope: metaV,
        bumpRevision: spec.bumpRevision,
      });

      const nextKv = spec.currentKeyVersion + 1;
      assert.equal(rotated.keyVersion, nextKv);
      assert.equal(Buffer.compare(rotated.projectKey, projectKeyV) !== 0, true);
      assert.equal(
        rotated.prevKeyPin,
        ghCrypto.projectKeyFingerprint({
          projectKey: projectKeyV,
          projectId: spec.projectId,
          keyVersion: spec.currentKeyVersion,
        }),
      );
      assert.notEqual(rotated.keyPin, rotated.prevKeyPin);

      // 1. Every remaining member unwraps projectKey_v(N+1) and decrypts all re-encrypted items & meta
      assert.equal(rotated.keyWraps.length, remainingMembers.length);
      for (const rem of remainingMembers) {
        const wrapEnv = rotated.keyWrapsByLogin[rem.githubLogin];
        assert.ok(wrapEnv, `Remaining member ${rem.githubLogin} missing key wrap`);
        const unwrapped = ghCrypto.unwrapProjectKeyForMember({
          envelope: wrapEnv,
          projectId: spec.projectId,
          keyVersion: nextKv,
          recipientLogin: rem.githubLogin,
          recipientBoxPriv: rem.keys.boxPriv,
          trustedOwners: prevOwners,
          expectedPrevKeyPin: rotated.prevKeyPin,
          requireWrapSignature: true,
        });
        assert.equal(Buffer.compare(unwrapped.projectKey, rotated.projectKey), 0);

        for (let idx = 0; idx < dedupedItems.length; idx += 1) {
          const orig = dedupedItems[idx];
          const reenc = rotated.reencryptedItems[idx];
          assert.equal(reenc.keyVersion, nextKv);
          const opened = ghCrypto.decryptItem({
            envelope: reenc.envelope,
            projectKey: unwrapped.projectKey,
          });
          assert.deepEqual(opened.plaintext, orig.plaintext);
        }

        const openedMeta = ghCrypto.decryptMeta({
          envelope: rotated.metaEnvelope,
          projectKey: unwrapped.projectKey,
        });
        assert.equal(openedMeta.keyVersion, nextKv);
        assert.equal(openedMeta.meta.projectName, "RotatedProject");
      }

      // 2. Every removed member is absent from keyWraps/owners and CANNOT decrypt any v(N+1) keyWrap, item, or meta
      const wrapLoginSet = new Set(rotated.keyWraps.map((w) => w.githubLogin));
      const nextOwnerSet = new Set(rotated.owners.map((o) => o.githubLogin));
      for (const removed of removedMembers) {
        assert.equal(wrapLoginSet.has(removed.githubLogin), false, `Removed member ${removed.githubLogin} present in keyWraps`);
        assert.equal(Object.hasOwn(rotated.keyWrapsByLogin, removed.githubLogin), false);
        assert.equal(nextOwnerSet.has(removed.githubLogin), false, `Removed member ${removed.githubLogin} remained owner`);
        assert.equal(rotated.removedLogins.includes(removed.githubLogin), true);

        // Cannot unwrap any remaining member's key wrap using removed member's X25519 private key
        for (const wrap of rotated.keyWraps) {
          assert.throws(
            () =>
              ghCrypto.unwrapProjectKeyForMember({
                envelope: wrap.envelope,
                projectId: spec.projectId,
                keyVersion: nextKv,
                recipientLogin: wrap.githubLogin,
                recipientBoxPriv: removed.keys.boxPriv,
                trustedOwners: prevOwners,
              }),
            (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
          );
          assert.throws(
            () =>
              ghCrypto.unwrapProjectKeyForMember({
                envelope: wrap.envelope,
                projectId: spec.projectId,
                keyVersion: nextKv,
                recipientLogin: removed.githubLogin,
                recipientBoxPriv: removed.keys.boxPriv,
                trustedOwners: prevOwners,
              }),
            (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
          );
        }
      }

      // Old vN projectKey CANNOT decrypt ANY v(N+1) item or meta
      for (const reenc of rotated.reencryptedItems) {
        assert.throws(
          () => ghCrypto.decryptItem({ envelope: reenc.envelope, projectKey: projectKeyV }),
          (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
        );
      }
      assert.throws(
        () => ghCrypto.decryptMeta({ envelope: rotated.metaEnvelope, projectKey: projectKeyV }),
        (err) => err instanceof ghCrypto.GitHubRepoCryptoError && err.code === "decrypt_failed",
      );

      // 3. secretsToChange checklist NEVER leaks plaintext passwords
      const checklistJson = JSON.stringify(rotated.secretsToChange);
      for (const it of dedupedItems) {
        assert.equal(checklistJson.includes(it.password), false, "Plaintext password leaked into secretsToChange");
      }
    }),
    { numRuns: 200 },
  );
});

// ---------------------------------------------------------------------------
// Invariant C3: Monotonic Anti-Rollback Pinning (pins.cjs)
// ---------------------------------------------------------------------------

test("C3 (250 trials): pins.cjs strictly enforces monotonic keyVersion anti-rollback and fingerprint immutability across arbitrary version sequences", () => {
  // Reuse one owner Ed25519 keypair + one untrusted attacker keypair across trials to keep 250 disk-backed sequences fast.
  const trustedOwnerKeys = ghCrypto.generateIdentityKeyPair();
  const untrustedKeys = ghCrypto.generateIdentityKeyPair();
  const ownerLogin = "owner-alice";
  const trustedOwners = [{ githubLogin: ownerLogin, signPub: trustedOwnerKeys.signPub }];

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-pins-prop-"));
  let trialCounter = 0;

  try {
    fc.assert(
      fc.property(
        validProjectIdArb,
        validGitHubLoginArb,
        validRepoNameArb,
        fc.array(
          fc.record({
            version: fc.integer({ min: 1, max: 40 }),
            mutateFingerprint: fc.boolean(),
            withValidEndorsement: fc.boolean(),
          }),
          { minLength: 4, maxLength: 14 },
        ),
        (projectId, repoOwner, repoName, ops) => {
          trialCounter += 1;
          const dir = path.join(tmpRoot, `t-${trialCounter}`);
          const store = createGitHubPinStore({ dir });

          let pinnedMax = null;
          const pinnedFps = new Map();

          const makeKeyAndFp = (v) => {
            const key = ghCrypto.generateProjectKey();
            const fp = ghCrypto.projectKeyFingerprint({ projectKey: key, projectId, keyVersion: v });
            return { key, fp };
          };

          for (const op of ops) {
            const v = op.version;

            if (pinnedMax === null) {
              const { key, fp } = makeKeyAndFp(v);
              const endorsement = ghCrypto.endorseProjectKey({
                projectId,
                keyVersion: v,
                projectKey: key,
                owners: trustedOwners,
                signer: { githubLogin: ownerLogin, signPriv: trustedOwnerKeys.signPriv },
              });
              const res = store.verifyAndPin({
                projectId,
                keyVersion: v,
                keyFingerprint: fp,
                owner: repoOwner,
                repo: repoName,
                owners: trustedOwners,
                endorsement,
              });
              assert.equal(res.ok, true);
              assert.equal(res.status, "new");
              pinnedMax = v;
              pinnedFps.set(v, fp);
              continue;
            }

            const beforePin = store.getPin(projectId);

            if (v < pinnedMax) {
              // ANY presentation of v < v_max MUST return project_key_rollback (whether old fp or fresh fp)
              const fpToPresent = !op.mutateFingerprint && pinnedFps.has(v) ? pinnedFps.get(v) : makeKeyAndFp(v).fp;
              const checkOnly = store.verifyPin({
                projectId,
                keyVersion: v,
                keyFingerprint: fpToPresent,
                owner: repoOwner,
                repo: repoName,
              });
              assert.equal(checkOnly.ok, false);
              assert.equal(checkOnly.verificationStatus, "project_key_rollback");
              assert.equal(checkOnly.error.code, "project_key_rollback");

              const committed = store.verifyAndPin({
                projectId,
                keyVersion: v,
                keyFingerprint: fpToPresent,
                owner: repoOwner,
                repo: repoName,
              });
              assert.equal(committed.ok, false);
              assert.equal(committed.error.code, "project_key_rollback");

              assert.throws(
                () =>
                  store.assertAndPin({
                    projectId,
                    keyVersion: v,
                    keyFingerprint: fpToPresent,
                    owner: repoOwner,
                    repo: repoName,
                  }),
                (err) => err instanceof GitHubRepoPinsError && err.code === "project_key_rollback",
              );

              // Disk pin MUST remain untouched
              assert.deepEqual(store.getPin(projectId), beforePin);
            } else if (v === pinnedMax) {
              const expectedFp = pinnedFps.get(v);
              if (op.mutateFingerprint) {
                const { fp: differentFp } = makeKeyAndFp(v);
                assert.notEqual(differentFp, expectedFp);
                const res = store.verifyAndPin({
                  projectId,
                  keyVersion: v,
                  keyFingerprint: differentFp,
                  owner: repoOwner,
                  repo: repoName,
                });
                assert.equal(res.ok, false);
                assert.equal(res.verificationStatus, "project_key_changed");
                assert.equal(res.error.code, "project_key_changed");
                assert.throws(
                  () =>
                    store.assertAndPin({
                      projectId,
                      keyVersion: v,
                      keyFingerprint: differentFp,
                      owner: repoOwner,
                      repo: repoName,
                    }),
                  (err) => err instanceof GitHubRepoPinsError && err.code === "project_key_changed",
                );
                assert.deepEqual(store.getPin(projectId), beforePin);
              } else {
                const res = store.verifyAndPin({
                  projectId,
                  keyVersion: v,
                  keyFingerprint: expectedFp,
                  owner: repoOwner,
                  repo: repoName,
                });
                assert.equal(res.ok, true);
                assert.equal(res.status, "matched");
              }
            } else {
              // v > pinnedMax
              const { key, fp } = makeKeyAndFp(v);
              if (op.withValidEndorsement) {
                const prevKeyPin = v === pinnedMax + 1 ? pinnedFps.get(pinnedMax) : null;
                const endorsement = ghCrypto.endorseProjectKey({
                  projectId,
                  keyVersion: v,
                  projectKey: key,
                  owners: trustedOwners,
                  signer: { githubLogin: ownerLogin, signPriv: trustedOwnerKeys.signPriv },
                  prevKeyPin,
                });
                const res = store.verifyAndPin({
                  projectId,
                  keyVersion: v,
                  keyFingerprint: fp,
                  owner: repoOwner,
                  repo: repoName,
                  owners: trustedOwners,
                  endorsement,
                });
                assert.equal(res.ok, true);
                assert.equal(res.status, "upgraded");
                pinnedMax = v;
                pinnedFps.set(v, fp);
              } else {
                // Missing or untrusted endorsement MUST fail with project_key_changed and never advance pin
                const badEndorsement = ghCrypto.endorseProjectKey({
                  projectId,
                  keyVersion: v,
                  projectKey: key,
                  owners: [{ githubLogin: "mallory", signPub: untrustedKeys.signPub }],
                  signer: { githubLogin: "mallory", signPriv: untrustedKeys.signPriv },
                });
                const res = store.verifyAndPin({
                  projectId,
                  keyVersion: v,
                  keyFingerprint: fp,
                  owner: repoOwner,
                  repo: repoName,
                  endorsement: badEndorsement,
                });
                assert.equal(res.ok, false);
                assert.equal(res.error.code, "project_key_changed");
                assert.deepEqual(store.getPin(projectId), beforePin);
              }
            }
          }

          // Exhaustive post-sequence check:
          // Every version 1 .. (pinnedMax - 1) MUST fail with project_key_rollback!
          for (let lower = 1; lower < pinnedMax; lower += 1) {
            const fp = pinnedFps.get(lower) ?? makeKeyAndFp(lower).fp;
            const res = store.verifyPin({
              projectId,
              keyVersion: lower,
              keyFingerprint: fp,
              owner: repoOwner,
              repo: repoName,
            });
            assert.equal(res.ok, false, `Version ${lower} < ${pinnedMax} must fail rollback check`);
            assert.equal(res.error.code, "project_key_rollback");
          }
          // Mutated fingerprint at pinnedMax MUST fail with project_key_changed!
          const rogueFp = makeKeyAndFp(pinnedMax).fp;
          const changedRes = store.verifyPin({
            projectId,
            keyVersion: pinnedMax,
            keyFingerprint: rogueFp,
            owner: repoOwner,
            repo: repoName,
          });
          assert.equal(changedRes.ok, false);
          assert.equal(changedRes.error.code, "project_key_changed");
        },
      ),
      { numRuns: 250 },
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

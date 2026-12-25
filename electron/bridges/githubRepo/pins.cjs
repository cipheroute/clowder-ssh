"use strict";

/**
 * Device-local anti-rollback pin store for GitHub Private Repo E2E projects.
 *
 * Stored in `clowder_github_pins_v1.json` inside Electron `userData`.
 * Survives GitHub sign-out (completely separate from tokenStore.cjs) so
 * re-signing into GitHub cannot trick a device into accepting an older keyVersion
 * or a swapped key/owner/repository binding.
 *
 * Aligns with `GitHubRepoProjectPin` & `GitHubRepoPinVerification` in
 * `types/global/netcatty-bridge-github-repo.d.ts` (Wave 0).
 *
 * No secret keys ever land on disk — only non-reversible key fingerprints,
 * verified monotonic keyVersion, owner Ed25519 public keys, member key
 * fingerprints, and repo owner/name binding.
 *
 * Files are written atomically (temp file mode 0600 + rename). A corrupt or
 * unreadable pins file throws `store_unreadable` and is NEVER silently reset.
 */

const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");

const ghCrypto = require("./crypto.cjs");

const PINS_FILE_NAME = "clowder_github_pins_v1.json";
const HEX64_RE = /^[0-9a-f]{64}$/;
const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,63}$/;

class GitHubRepoPinsError extends Error {
  constructor(code, message, extra) {
    super(message || code);
    this.name = "GitHubRepoPinsError";
    this.code = code;
    if (extra && typeof extra === "object") Object.assign(this, extra);
  }
}

function checkProjectId(projectId) {
  if (typeof projectId !== "string" || !PROJECT_ID_RE.test(projectId)) {
    throw new GitHubRepoPinsError("bad_project", "projectId must be a valid project identifier");
  }
  return projectId;
}

function checkKeyVersion(keyVersion) {
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    throw new GitHubRepoPinsError("key_version", "keyVersion must be an integer >= 1");
  }
  return keyVersion;
}

function checkFingerprint(fp) {
  if (typeof fp !== "string" || !HEX64_RE.test(fp)) {
    throw new GitHubRepoPinsError("bad_fingerprint", "keyPin / keyFingerprint must be 64 lowercase hex chars");
  }
  return fp;
}

function normalizeRepoOwner(owner) {
  try {
    return ghCrypto.normalizeGitHubLogin(owner);
  } catch {
    throw new GitHubRepoPinsError("bad_repo", "invalid repository owner");
  }
}

function normalizeRepoName(repoName) {
  if (
    typeof repoName !== "string" ||
    repoName.trim().length === 0 ||
    repoName.includes("/") ||
    repoName.includes("\\") ||
    repoName.includes("..") ||
    repoName.includes("\0") ||
    !/^[A-Za-z0-9._-]{1,100}$/.test(repoName.trim())
  ) {
    throw new GitHubRepoPinsError("bad_repo", "invalid repository name");
  }
  return repoName.trim();
}

function normalizeOwnersJson(owners) {
  if (owners === undefined || owners === null) return undefined;
  return ghCrypto.ownersToJson(owners);
}

function normalizeMemberFingerprints(map) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  const out = {};
  for (const [login, fp] of Object.entries(map)) {
    if (typeof fp === "string" && fp.trim()) {
      out[ghCrypto.normalizeGitHubLogin(login)] = fp.trim();
    }
  }
  return out;
}

function clonePin(pin) {
  const owner = pin.owner ?? pin.repoOwner ?? "";
  const repo = pin.repo ?? pin.repoName ?? "";
  const keyFingerprints = { ...pin.keyFingerprints };
  const keyPin = typeof pin.keyPin === "string" && pin.keyPin
    ? pin.keyPin
    : keyFingerprints[String(pin.keyVersion)] || "";
  return {
    v: 1,
    projectId: pin.projectId,
    owner,
    repo,
    repoOwner: owner,
    repoName: repo,
    keyVersion: pin.keyVersion,
    keyPin,
    keyFingerprints,
    owners: Array.isArray(pin.owners) ? pin.owners.map((o) => ({ githubLogin: o.githubLogin, signPub: o.signPub })) : [],
    memberFingerprints: pin.memberFingerprints && typeof pin.memberFingerprints === "object"
      ? { ...pin.memberFingerprints }
      : {},
    ...(typeof pin.spaceId === "string" && pin.spaceId ? { spaceId: pin.spaceId } : {}),
    pinnedAt: pin.pinnedAt,
    updatedAt: pin.updatedAt,
  };
}

function createGitHubPinStore({ dir, fileName = PINS_FILE_NAME, now = () => Date.now() } = {}) {
  if (typeof dir !== "string" || dir.length === 0) {
    throw new GitHubRepoPinsError("bad_config", "pin store directory is required");
  }
  const pinsPath = path.join(dir, fileName);

  function writeAtomic(data) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${pinsPath}.${process.pid}.${nodeCrypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, data, { mode: 0o600 });
      fs.renameSync(tmp, pinsPath);
    } catch {
      fs.rmSync(tmp, { force: true });
      throw new GitHubRepoPinsError("store_write", "cannot save GitHub project pins on this device");
    }
  }

  function readAll() {
    let raw;
    try {
      raw = fs.readFileSync(pinsPath, "utf8");
    } catch (err) {
      if (err && err.code === "ENOENT") return { v: 1, projects: {} };
      throw new GitHubRepoPinsError("store_unreadable", "GitHub project pins cannot be read");
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.v === 1 && parsed.projects && typeof parsed.projects === "object" && !Array.isArray(parsed.projects)) {
        return parsed;
      }
    } catch {
      // Never silently discard corrupted pins.
    }
    throw new GitHubRepoPinsError("store_unreadable", "GitHub project pins file is corrupted or unreadable");
  }

  function writeAll(all) {
    writeAtomic(JSON.stringify(all, null, 2));
  }

  function validateStoredPin(projectId, pin) {
    if (!pin || typeof pin !== "object" || Array.isArray(pin)) {
      throw new GitHubRepoPinsError("store_unreadable", `corrupt pin entry for ${projectId}`);
    }
    if (!Number.isSafeInteger(pin.keyVersion) || pin.keyVersion < 1) {
      throw new GitHubRepoPinsError("store_unreadable", `corrupt pinned keyVersion for ${projectId}`);
    }
    if (!pin.keyFingerprints || typeof pin.keyFingerprints !== "object" || Array.isArray(pin.keyFingerprints)) {
      throw new GitHubRepoPinsError("store_unreadable", `corrupt pinned fingerprints for ${projectId}`);
    }
    return pin;
  }

  /**
   * Verifies candidate project key metadata against the device-local pin store.
   *
   * Accepts both contract field names (`owner`, `repo`, `keyPin`, `signerLogin`, `signerSignPub`)
   * and extended fields (`repoOwner`, `repoName`, `keyFingerprint`, `projectKey`, `owners`, `endorsement`).
   *
   * Returns `{ ok: true, status: 'new' | 'matched' | 'upgraded', verificationStatus: 'unpinned' | 'verified', pin, ... }`
   * or `{ ok: false, verificationStatus, error: { code: 'project_key_rollback' | 'project_key_changed', ... }, ... }`.
   */
  function verifyPin({
    projectId,
    keyVersion,
    keyFingerprint,
    keyPin,
    projectKey,
    owner,
    repo,
    repoOwner,
    repoName,
    owners,
    signerLogin,
    signerSignPub,
    endorsement,
    memberFingerprints,
    spaceId,
    requireEndorsement,
    commit = false,
  }) {
    const pid = checkProjectId(projectId);
    const kv = checkKeyVersion(keyVersion);
    const rawFp = keyFingerprint !== undefined ? keyFingerprint : keyPin;
    const fp = rawFp !== undefined
      ? checkFingerprint(rawFp)
      : projectKey !== undefined
        ? ghCrypto.projectKeyFingerprint({ projectKey, projectId: pid, keyVersion: kv })
        : undefined;

    const rawOwner = owner !== undefined ? owner : repoOwner;
    const rawRepo = repo !== undefined ? repo : repoName;
    const normRepoOwner = rawOwner !== undefined ? normalizeRepoOwner(rawOwner) : undefined;
    const normRepoName = rawRepo !== undefined ? normalizeRepoName(rawRepo) : undefined;
    const ownersJson = normalizeOwnersJson(owners);
    const mergedMemberFps = memberFingerprints !== undefined ? normalizeMemberFingerprints(memberFingerprints) : undefined;

    const all = readAll();
    const rawPinned = all.projects[pid];
    const pinned = rawPinned !== undefined ? validateStoredPin(pid, rawPinned) : null;

    if (!pinned) {
      if (endorsement !== undefined && endorsement !== null) {
        if (!fp) {
          throw new GitHubRepoPinsError("bad_fingerprint", "keyPin or projectKey is required when verifying endorsement");
        }
        const check = ghCrypto.verifyEndorsement({
          endorsement,
          projectId: pid,
          keyVersion: kv,
          keyFingerprint: fp,
        });
        if (!check.valid) {
          return {
            ok: false,
            verificationStatus: "project_key_changed",
            reason: "invalid_endorsement",
            error: {
              code: "project_key_changed",
              reason: "invalid_endorsement",
              projectId: pid,
              keyVersion: kv,
              message: "project key endorsement signature is invalid",
            },
          };
        }
        if (ownersJson && !ghCrypto.sameOwners(ownersJson, check.owners)) {
          return {
            ok: false,
            verificationStatus: "project_key_changed",
            reason: "owners_mismatch",
            error: {
              code: "project_key_changed",
              reason: "owners_mismatch",
              projectId: pid,
              keyVersion: kv,
              message: "project owners do not match signed endorsement",
            },
          };
        }
      }
      if (!commit) {
        return { ok: true, status: "new", verificationStatus: "unpinned", pin: null };
      }
      if (!fp) {
        throw new GitHubRepoPinsError("bad_fingerprint", "keyPin / keyFingerprint is required when creating a new pin");
      }
      if (!normRepoOwner || !normRepoName) {
        throw new GitHubRepoPinsError("bad_repo", "owner and repo are required when creating a new pin");
      }
      const ts = now();
      const created = {
        v: 1,
        projectId: pid,
        owner: normRepoOwner,
        repo: normRepoName,
        keyVersion: kv,
        keyPin: fp,
        keyFingerprints: { [String(kv)]: fp },
        owners: ownersJson ?? (endorsement?.owners ? normalizeOwnersJson(endorsement.owners) : []),
        memberFingerprints: mergedMemberFps ?? {},
        ...(typeof spaceId === "string" && spaceId ? { spaceId } : {}),
        pinnedAt: ts,
        updatedAt: ts,
      };
      all.projects[pid] = created;
      writeAll(all);
      return {
        ok: true,
        status: "new",
        verificationStatus: "verified",
        pinnedKeyVersion: created.keyVersion,
        pinnedKeyPin: created.keyPin,
        pin: clonePin(created),
      };
    }

    const pinnedOwner = String(pinned.owner ?? pinned.repoOwner ?? "");
    const pinnedRepo = String(pinned.repo ?? pinned.repoName ?? "");
    const pinnedCurrentFp = pinned.keyFingerprints[String(pinned.keyVersion)] || pinned.keyPin || "";

    // 1. Strict anti-rollback check: NEVER accept keyVersion < pinned.keyVersion.
    if (kv < pinned.keyVersion) {
      return {
        ok: false,
        verificationStatus: "project_key_rollback",
        pinnedKeyVersion: pinned.keyVersion,
        pinnedKeyPin: pinnedCurrentFp,
        reason: "key_version_rollback",
        error: {
          code: "project_key_rollback",
          reason: "key_version_rollback",
          projectId: pid,
          pinnedKeyVersion: pinned.keyVersion,
          pinnedKeyPin: pinnedCurrentFp,
          receivedKeyVersion: kv,
          message: `refusing keyVersion ${kv}: device already pinned keyVersion ${pinned.keyVersion}`,
        },
      };
    }

    // 2. Repository binding check: projectId stays bound to its pinned owner/repo.
    if (
      (normRepoOwner !== undefined && normRepoOwner.toLowerCase() !== pinnedOwner.toLowerCase()) ||
      (normRepoName !== undefined && normRepoName.toLowerCase() !== pinnedRepo.toLowerCase())
    ) {
      return {
        ok: false,
        verificationStatus: "repo_mismatch",
        pinnedKeyVersion: pinned.keyVersion,
        pinnedKeyPin: pinnedCurrentFp,
        reason: "repo_binding_mismatch",
        error: {
          code: "project_key_changed",
          reason: "repo_binding_mismatch",
          projectId: pid,
          expectedRepo: `${pinnedOwner}/${pinnedRepo}`,
          actualRepo: `${normRepoOwner ?? pinnedOwner}/${normRepoName ?? pinnedRepo}`,
          message: "project repository binding does not match device pin",
        },
      };
    }

    // 3. Space binding check if pinned and provided.
    if (pinned.spaceId && typeof spaceId === "string" && spaceId && pinned.spaceId !== spaceId) {
      return {
        ok: false,
        verificationStatus: "project_key_changed",
        pinnedKeyVersion: pinned.keyVersion,
        pinnedKeyPin: pinnedCurrentFp,
        reason: "space_id_mismatch",
        error: {
          code: "project_key_changed",
          reason: "space_id_mismatch",
          projectId: pid,
          expectedSpaceId: pinned.spaceId,
          actualSpaceId: spaceId,
          message: "project spaceId does not match device pin",
        },
      };
    }

    // 4. Fingerprint immutability for any previously observed keyVersion.
    const pinnedFp = pinned.keyFingerprints[String(kv)];
    if (fp !== undefined && pinnedFp !== undefined && pinnedFp !== fp) {
      return {
        ok: false,
        verificationStatus: "project_key_changed",
        pinnedKeyVersion: pinned.keyVersion,
        pinnedKeyPin: pinnedFp,
        reason: "fingerprint_mismatch",
        error: {
          code: "project_key_changed",
          reason: "fingerprint_mismatch",
          projectId: pid,
          keyVersion: kv,
          expectedFingerprint: pinnedFp,
          actualFingerprint: fp,
          message: `keyFingerprint mismatch for pinned keyVersion ${kv}`,
        },
      };
    }

    // 5. Optional signer trust check (`signerLogin` + `signerSignPub` against pinned owners).
    const pinnedOwners = Array.isArray(pinned.owners) && pinned.owners.length > 0 ? pinned.owners : null;
    if (signerLogin !== undefined && pinnedOwners) {
      const normSigner = ghCrypto.normalizeGitHubLogin(signerLogin);
      const matchedOwner = pinnedOwners.find((o) => o.githubLogin === normSigner);
      if (!matchedOwner || (signerSignPub !== undefined && matchedOwner.signPub !== signerSignPub)) {
        return {
          ok: false,
          verificationStatus: "unknown_owner",
          pinnedKeyVersion: pinned.keyVersion,
          pinnedKeyPin: pinnedCurrentFp,
          reason: "untrusted_signer",
          error: {
            code: "project_key_changed",
            reason: "untrusted_signer",
            projectId: pid,
            keyVersion: kv,
            message: "signer is not among the trusted owners pinned on this device",
          },
        };
      }
    }

    // 6. Same keyVersion: owners must agree with pinned owners, and any provided endorsement must verify.
    if (kv === pinned.keyVersion && ownersJson && pinnedOwners && !ghCrypto.sameOwners(ownersJson, pinnedOwners)) {
      return {
        ok: false,
        verificationStatus: "project_key_changed",
        pinnedKeyVersion: pinned.keyVersion,
        pinnedKeyPin: pinnedCurrentFp,
        reason: "owners_mismatch",
        error: {
          code: "project_key_changed",
          reason: "owners_mismatch",
          projectId: pid,
          keyVersion: kv,
          message: "project owners changed without a key rotation",
        },
      };
    }
    if (kv === pinned.keyVersion && endorsement !== undefined && endorsement !== null) {
      const checkFp = fp ?? pinnedFp;
      const check = ghCrypto.verifyEndorsement({
        endorsement,
        projectId: pid,
        keyVersion: kv,
        keyFingerprint: checkFp,
        trustedOwners: pinnedOwners || undefined,
      });
      if (!check.valid) {
        return {
          ok: false,
          verificationStatus: "project_key_changed",
          pinnedKeyVersion: pinned.keyVersion,
          pinnedKeyPin: pinnedCurrentFp,
          reason: "invalid_endorsement",
          error: {
            code: "project_key_changed",
            reason: "invalid_endorsement",
            projectId: pid,
            keyVersion: kv,
            endorsementReason: check.reason,
            message: "project key endorsement signature is invalid",
          },
        };
      }
      if (pinnedOwners && !ghCrypto.sameOwners(pinnedOwners, check.owners)) {
        return {
          ok: false,
          verificationStatus: "project_key_changed",
          pinnedKeyVersion: pinned.keyVersion,
          pinnedKeyPin: pinnedCurrentFp,
          reason: "owners_mismatch",
          error: {
            code: "project_key_changed",
            reason: "owners_mismatch",
            projectId: pid,
            keyVersion: kv,
            message: "endorsement owners differ from pinned owners for same keyVersion",
          },
        };
      }
    }

    // 7. Key version upgrade (kv > pinned.keyVersion): verify owner endorsement chain.
    const mustVerifyEndorsement = requireEndorsement !== undefined ? Boolean(requireEndorsement) : Boolean(pinnedOwners);
    let nextOwners = pinnedOwners ?? [];
    if (kv > pinned.keyVersion) {
      if (endorsement !== undefined && endorsement !== null) {
        if (!fp) {
          throw new GitHubRepoPinsError("bad_fingerprint", "keyPin / keyFingerprint is required when upgrading pin");
        }
        const expectedPrevFp = kv === pinned.keyVersion + 1 && typeof pinned.keyFingerprints[String(pinned.keyVersion)] === "string"
          ? pinned.keyFingerprints[String(pinned.keyVersion)]
          : undefined;
        const endorsementPrev = endorsement.prevKeyPin ?? endorsement.prevKeyFingerprint ?? null;
        const check = ghCrypto.verifyEndorsement({
          endorsement,
          projectId: pid,
          keyVersion: kv,
          keyFingerprint: fp,
          trustedOwners: pinnedOwners || undefined,
          ...(expectedPrevFp !== undefined && endorsementPrev !== null
            ? { expectedPrevKeyPin: expectedPrevFp }
            : {}),
        });
        if (!check.valid) {
          return {
            ok: false,
            verificationStatus: check.reason === "untrusted_signer" ? "unknown_owner" : "project_key_changed",
            pinnedKeyVersion: pinned.keyVersion,
            pinnedKeyPin: pinnedCurrentFp,
            reason: "invalid_endorsement",
            error: {
              code: "project_key_changed",
              reason: "invalid_endorsement",
              projectId: pid,
              keyVersion: kv,
              endorsementReason: check.reason,
              message: "new project key version is not endorsed by a trusted owner",
            },
          };
        }
        if (ownersJson && !ghCrypto.sameOwners(ownersJson, check.owners)) {
          return {
            ok: false,
            verificationStatus: "project_key_changed",
            pinnedKeyVersion: pinned.keyVersion,
            pinnedKeyPin: pinnedCurrentFp,
            reason: "owners_mismatch",
            error: {
              code: "project_key_changed",
              reason: "owners_mismatch",
              projectId: pid,
              keyVersion: kv,
              message: "upgraded owners list does not match signed endorsement",
            },
          };
        }
        nextOwners = ghCrypto.ownersToJson(check.owners);
      } else if (mustVerifyEndorsement && pinnedOwners) {
        return {
          ok: false,
          verificationStatus: "project_key_changed",
          pinnedKeyVersion: pinned.keyVersion,
          pinnedKeyPin: pinnedCurrentFp,
          reason: "missing_endorsement",
          error: {
            code: "project_key_changed",
            reason: "missing_endorsement",
            projectId: pid,
            keyVersion: kv,
            message: "new project key version requires a trusted owner endorsement",
          },
        };
      } else if (ownersJson) {
        nextOwners = ownersJson;
      }
    } else if (ownersJson && !pinnedOwners) {
      nextOwners = ownersJson;
    }

    const status = kv > pinned.keyVersion ? "upgraded" : "matched";
    if (!commit) {
      return {
        ok: true,
        status,
        verificationStatus: "verified",
        pinnedKeyVersion: pinned.keyVersion,
        pinnedKeyPin: pinnedCurrentFp,
        pin: clonePin(pinned),
      };
    }

    if (!fp && kv > pinned.keyVersion) {
      throw new GitHubRepoPinsError("bad_fingerprint", "keyPin / keyFingerprint is required when advancing keyVersion");
    }

    const nextKeyVersion = Math.max(pinned.keyVersion, kv);
    const nextFingerprints = {
      ...pinned.keyFingerprints,
      ...(fp ? { [String(kv)]: fp } : {}),
    };
    const updated = {
      v: 1,
      projectId: pid,
      owner: pinnedOwner,
      repo: pinnedRepo,
      keyVersion: nextKeyVersion,
      keyPin: nextFingerprints[String(nextKeyVersion)] || pinnedCurrentFp,
      keyFingerprints: nextFingerprints,
      owners: nextOwners,
      memberFingerprints: {
        ...(pinned.memberFingerprints && typeof pinned.memberFingerprints === "object" ? pinned.memberFingerprints : {}),
        ...(mergedMemberFps ?? {}),
      },
      ...(pinned.spaceId ? { spaceId: pinned.spaceId } : typeof spaceId === "string" && spaceId ? { spaceId } : {}),
      pinnedAt: pinned.pinnedAt || now(),
      updatedAt: now(),
    };
    all.projects[pid] = updated;
    writeAll(all);
    return {
      ok: true,
      status,
      verificationStatus: "verified",
      pinnedKeyVersion: updated.keyVersion,
      pinnedKeyPin: updated.keyPin,
      pin: clonePin(updated),
    };
  }

  return {
    pinsPath,

    getPin(projectId) {
      const pid = checkProjectId(projectId);
      const all = readAll();
      const pin = all.projects[pid];
      if (!pin) return null;
      return clonePin(validateStoredPin(pid, pin));
    },

    getPins() {
      const all = readAll();
      const out = {};
      for (const [pid, pin] of Object.entries(all.projects)) {
        out[pid] = clonePin(validateStoredPin(pid, pin));
      }
      return out;
    },

    listPins() {
      return Object.values(this.getPins());
    },

    verifyPin(input) {
      return verifyPin(input);
    },

    /**
     * Verifies and atomically persists/advances the pin on success.
     * On failure, leaves disk completely untouched and returns `{ ok: false, error }`.
     */
    verifyAndPin(input) {
      return verifyPin({ ...input, commit: true });
    },

    /**
     * Throwing convenience helper for decrypt/sync paths: verifies and commits the pin,
     * throwing `GitHubRepoPinsError(code, message, error)` on rollback or mismatch.
     */
    assertAndPin(input) {
      const res = verifyPin({ ...input, commit: true });
      if (!res.ok) {
        throw new GitHubRepoPinsError(res.error.code, res.error.message, res.error);
      }
      return res;
    },

    /**
     * Explicit user action ("Forget project on this device"): removes a single project's pin.
     * Normal GitHub sign-out MUST NOT call this.
     */
    forgetProject(projectId) {
      const pid = checkProjectId(projectId);
      const all = readAll();
      if (!(pid in all.projects)) return false;
      delete all.projects[pid];
      writeAll(all);
      return true;
    },
  };
}

module.exports = {
  PINS_FILE_NAME,
  GitHubRepoPinsError,
  createGitHubPinStore,
};

# Clowder Sync Architecture & Security

Clowder provides zero-knowledge, end-to-end encrypted (E2E) synchronization across personal and team workspaces through a unified **3-tier setup wizard** (**Settings → Sync & Cloud → Projects**). Regardless of which storage tier you choose, hosts, passwords, private SSH keys, notes, scripts, and project metadata are encrypted locally inside the Electron main process before any bytes leave your device.

---

## 1. Three-Tier Sync Model

### Tier 1 (Recommended): GitHub Private Repo Sync

Free, zero-maintenance team and personal sync stored in your own private GitHub repository.

- **Two Ways to Authenticate (Zero Backend, Main-Process Token Custody):**
  - **Device Flow OAuth (RFC 8628 — 1-Click Default):** Sign in directly from Clowder using a one-time verification code (`ABCD-1234`) and Clowder's built-in public GitHub OAuth Client ID (`Ov23liRzK8OVTYbZJ3Fu`, overridable via `CLOWDER_GITHUB_OAUTH_CLIENT_ID`). No `client_secret` or central proxy backend is ever used. *Scope transparency:* GitHub OAuth Apps do not offer single-repository scoping, so Device Flow requests `repo read:user` to auto-create private repositories and manage sync; your OAuth token stays encrypted at rest in the OS keychain (`safeStorage`) and never leaves the Electron main process.
  - **Fine-Grained Personal Access Token (1-Repo Least Privilege):** If you prefer not to grant account-wide OAuth `repo` access, click **Use Fine-grained PAT (1 repo)** and paste a GitHub Fine-grained PAT restricted to **Only select repositories** (a single pre-created private repo) with **`Contents: Read and write`** permission (add `Administration: Read and write` only if you want to manage repository collaborators from inside Clowder). PATs are stored in the exact same `safeStorage`-encrypted main-process token store (`authMethod: "pat"`) and never cross IPC back to the renderer.
- **One-Click Provisioning & Existing Repo Connect:**
  - *Create Private Project Repo* — creates a private repository (`private: true`), generates the project encryption key (`v1`), creates an owner-signed key wrap, and writes initial encrypted metadata.
  - *Connect Existing Private Repo* — connects directly to a pre-created private repository (`owner/repo`, ideal for 1-repo Fine-grained PATs or organization-managed repositories), initializing `.clowder/` on a fresh repo or unlocking/joining an existing encrypted vault.
  - *Enable Personal GitHub Sync* — creates or connects your private `clowder-personal-vault` repository.
  - *Join with Invite Code* — accepts a one-time `clowder:gh:1:...` invite code issued by a project Lead.
- **GitHub-Enforced Role-Based Access:**
  - **Lead / Admin (`admin`):** adds or removes collaborators, changes roles in one click, generates one-time invite codes, rotates project encryption keys, and restores historical snapshots.
  - **Editor (`write`):** pulls and pushes encrypted changes and can restore previous snapshots.
  - **View Only (`read`):** pulls updates and connects to shared hosts, while local edits are never pushed and write operations are blocked both locally and by GitHub (`403`).
- **Commit History & Snapshot Restore:** Every encrypted sync round produces a Git commit on the repository branch. Leads and Editors can preview commit snapshots and restore an earlier project state as a new commit so all teammates converge cleanly.

### Tier 2: Self-Hosted Clowder Server (1-Click VPS SSH Auto-Deploy)

For teams that want full infrastructure ownership, instant Server-Sent Events (SSE) delivery, server-side revision audit, and zero third-party hosting dependencies.

- **Single-Binary Server (`server/`):** Written in Go with embedded SQLite (`modernc.org/sqlite`, zero CGO) behind Caddy for automatic TLS. The server stores only ciphertexts, salted authentication hashes, and opaque revision metadata.
- **Built-In 1-Click SSH Deployment Wizard:**
  1. **Target & Domain:** Select any saved SSH host from your vault or enter VPS credentials manually (password, private key, SSH agent, or auto-detect, with optional `sudo` password). Choose either an automatic free `<ip>.sslip.io` HTTPS domain (for public IPv4 addresses) or a custom domain with optional Let's Encrypt email.
  2. **Preflight Inspection:** Verifies OS compatibility (Ubuntu 22.04/24.04 or Debian 12/13), CPU architecture (`amd64` / `arm64`), `systemd`, `root`/`sudo` access, and port availability (`80` / `443`). If `clowder-server` is already installed, Clowder refuses to overwrite existing data and offers direct connection or remote diagnostics (`doctor --json`).
  3. **Hardened Non-Interactive Install:** Uploads `server/install.sh` with SHA-256 verification, streams 5 live progress stages (`preflight → install → https → register → ready`) with a collapsible sanitized technical log, and supports mid-flight cancellation with remote temp-directory cleanup.
  4. **Owner Account & 128-Bit Recovery Code:** Registers the initial owner account using the one-time setup code (read and immediately deleted from the VPS) and locks dialog dismissal until you explicitly confirm that you have saved your 128-bit recovery code.
- **SSH Deployer Security Guarantees:** All remote parameters are validated and POSIX single-quote escaped (preventing shell injection); `sudo` passwords travel exclusively over `sudo -S` `stdin` (never command-line arguments); private/reserved IPv4 ranges are rejected for `sslip.io`; and passwords, private keys, passphrases, setup codes, and tokens are scrubbed from all logs and error replies.

### Tier 3 (Collapsed by Default): Cloud Buckets

Supports encrypted project vaults on S3-compatible storage (AWS S3, Backblaze B2, MinIO, Cloudflare R2), WebDAV, Google Drive, and OneDrive, using per-project master keys and isolated storage channels while preserving byte-for-byte backward compatibility with Clowder 1.x cloud bucket files.

---

## 2. End-to-End Cryptography

All cryptographic operations and secret key custody live strictly inside the Electron main process (`electron/bridges/githubRepo/` and `electron/bridges/clowderServer/`). Raw project keys, OAuth tokens, Fine-grained PATs, and private identity keys never cross the IPC boundary into the renderer. All IPC handlers refuse requests while App Lock is active (`app_locked`).

### GitHub Private Repo Mode

| Primitive | Construction |
|---|---|
| **Item / Meta / Tombstone AEAD** | `AES-256-GCM` with random 96-bit IV, 128-bit auth tag, and length-prefixed AAD framing (`uint32 BE length \| UTF-8`) binding domain tag, `projectId`, `itemId`, `revision`, and `keyVersion`. |
| **Per-Member Key Wrapping** | Ephemeral-static `X25519` ECDH (with low-order point check) → `HKDF-SHA256` → `AES-256-GCM` with AAD bound to `(projectId, keyVersion, recipientLogin)`. |
| **Owner Endorsements** | `Ed25519` signatures over `(projectId, keyVersion, keyFingerprint, canonicalOwners, prevKeyPin)` verifying authorized key rotations. |
| **One-Time Invite Codes** | `clowder:gh:1:<base64url>` carrying repository coordinates and a random `inviteSecret` shared out of band; the wrapped project key blob in `.clowder/key_wraps/` is sealed with `HKDF-SHA256(inviteSecret, ...)` so GitHub never learns the key. |
| **Anti-Rollback Pinning** | Each device locally pins `(projectId, owner, repo, keyVersion, keyPin, trustedOwners)`. Presenting `keyVersion < pinnedKeyVersion` triggers `project_key_rollback`; tampering with key material at the same version triggers `project_key_changed`. Pins survive `signOut`. |
| **Member Removal & Forward Secrecy** | Removing a collaborator revokes GitHub repository access, rotates the project key from `vN` to `v(N+1)`, re-wraps the new key only for remaining members (excluding the removed user), advances pins, and presents a checklist of server passwords and SSH keys to rotate on your target servers. |

### Self-Hosted Server Mode

| Primitive | Construction |
|---|---|
| **Password KDF** | `Argon2id` (`m = 65536 KiB`, `t = 3`, `p = 1`) executed in a dedicated Node worker thread; derived seed splits via `HKDF-SHA256` into `authHash` (hashed again with SHA-256 on server) and local `wrapKey`. |
| **Account & Recovery Custody** | Random 256-bit `accountKey` sealed separately under `wrapKey` and a 128-bit base32 recovery code; `X25519` and `Ed25519` private keys are sealed under `accountKey`. |
| **Project Keys & Key Bindings** | Per-project keys use member `X25519` wraps plus authenticated self-wraps (`0x02`), key bindings (`{ accountId, boxPub, signPub }`), and monotonic local key pins. Server-side schema v7 prevents concurrent removal of the last key owner (`409 last_owner`). |

#### `clowder-server` Release Signing Key

Official `clowder-server` binary releases (`server-v*`) ship with a `SHA256SUMS` manifest and a detached offline `Ed25519` signature (`SHA256SUMS.sig`) verified by both `server/install.sh` (`RELEASE_PUBKEY`) and the server binary (`server/internal/release/key.go`) before execution:

- **Ed25519 Public Key (base64 DER SPKI):** `MCowBQYDK2VwAyEAU4wjGO9fVk+Dcp17adCxZW+cDzf7HOjr8QCEDLRw3z4=`
- **SHA-256 Fingerprint (hex of DER):** `1e8928dfe5982a6bbf0909ad9f1fd6fc152c77d2ba19099cc3db6c0a0a1d51ba`
- **Local Verification:** `printf '%s' "MCowBQYDK2VwAyEAU4wjGO9fVk+Dcp17adCxZW+cDzf7HOjr8QCEDLRw3z4=" | base64 -d | sha256sum`

---

## 3. Selectable Sync Categories & Workspace Isolation

Every synced project exposes a **What to sync in this project** panel with 8 categories:

| Category | Scope | Default |
|---|---|---|
| **Hosts & subgroups** (`hosts`) | Core project hosts, subgroups, and group settings | Always on (project core) |
| **Keys, identities & proxy profiles** (`credentials`) | Project-scoped SSH keys, identities, and proxy profiles | On |
| **Shared scripts / snippets** (`snippets`) | Project snippet packages and automation scripts | User-selectable |
| **Project notes** (`notes`) | Markdown notes and note folders inside the project | User-selectable |
| **Port forwarding rules** (`portForwarding`) | Local, remote, and SOCKS tunnels bound to project hosts | User-selectable |
| **Known hosts fingerprints** (`knownHosts`) | SSH host key fingerprints for project server addresses | User-selectable |
| **SFTP bookmarks** (`sftpBookmarks`) | Remote directory bookmarks attached to project hosts | User-selectable |
| **AI safety rules** (`aiRules`) | Shared command blocklist, quick prompts, and per-host AI safety permissions | User-selectable |

### Safety Guarantees

- **Zero Personal Data Leakage:** Personal hosts, personal credentials, personal notes/scripts, and items belonging to other projects are strictly isolated from every outgoing project slice.
- **Disabling a Category Never Deletes Teammate Data:** Turning a toggle off stops pushing and pulling that category on your device only. Clowder never emits tombstones or deletions for disabled categories, and incoming remote updates for disabled categories never modify local data.
- **Personal AI API Keys Are Never Synced:** Enabling `aiRules` strictly whitelists shared command blocklists, quick prompts, and per-host safety flags. Provider API keys, OAuth tokens, web-search credentials, and external agent secrets are unconditionally stripped.
- **Shared Project Script Scoping:** Scripts stored in a project with *"Run on all hosts"* execute exclusively on hosts inside that project — never on personal hosts or hosts from other projects. Moving items between Personal and Project spaces requires explicit confirmation with a secret-exposure warning.
- **View-Only Local Filtering:** Read-only members can still toggle categories to control which slices are pulled onto their own devices without modifying shared project state.

---

## 4. Automated Verification & Formal Property Proofs

Clowder's sync, cryptography, and deployment guarantees are verified continuously by automated suites rather than manual spot checks:

1. **Property-Based Invariant Proofs (`fast-check`, 25 properties across 10,800 randomized trials):**
   - `domain/clowderInvariants.prop.test.ts` — P1 zero personal/AI-secret leakage, P2 disabled-category zero-deletion, P3 algebraic merge commutativity/associativity/idempotency, P4 shared script host-scope isolation, P5 legacy 1.x byte-for-byte compatibility, P6 GitHub path traversal rejection & invite roundtrip, P7 GitHub sync round convergence & read-only enforcement.
   - `electron/bridges/githubRepo/cryptoInvariants.prop.test.cjs` — C1 AEAD confidentiality & single-bit tamper rejection across ciphertext/IV/tag/AAD, C2 forward secrecy on arbitrary member removals, C3 monotonic anti-rollback pinning.
   - `electron/bridges/clowderServer/sshDeployInvariants.prop.test.cjs` — S1 zero shell injection across arbitrary unicode/metacharacter inputs, S2 private/reserved IPv4 rejection for `sslip.io`, S3 zero secret leakage across streamed logs and multi-line PEM blocks.
2. **Headless Electron E2E Suite (`scripts/clowder-e2e-suite.mjs`, 14 checks):** Boots real Electron against the built `dist/` bundle with isolated temp profiles, exercising 3-user GitHub Device Flow, Fine-grained PAT sign-in & existing-repo lookup, encryption verification on raw server bytes, category toggle zero-deletion, viewer `403` enforcement, v1→v2 key rotation auto-unwrap, anti-rollback rejection, and embedded single-window Settings UI smoke checks with zero console/page errors.
3. **Self-Hosted Go Server & VPS Sandbox E2E (`scripts/clowder-e2e-vps.mjs`, 9 checks + `server/` `go test -race ./...` across 7 packages):** Compiles the real Go binary, runs `server/install.sh` inside a sandboxed `CLOWDER_INSTALL_ROOT`, validates `status --json` / `doctor --json`, multi-user registration, 256 KiB item limits, revision restore, and concurrent last-owner protection.

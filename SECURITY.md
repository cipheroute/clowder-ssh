# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| `2.0.x` | Yes |
| `< 2.0.0` | No |

---

## Security Architecture & Threat Model

Clowder is designed around **zero-knowledge, client-side encryption** for synced vaults and **main-process secret isolation**:

- **Zero-Knowledge Sync Storage:** Whether you sync through a private GitHub repository (Tier 1), a self-hosted `clowder-server` VPS (Tier 2), or an S3/WebDAV/cloud bucket (Tier 3), hosts, passwords, private SSH keys, notes, scripts, and project metadata are encrypted on your device (`AES-256-GCM` with authenticated AAD framing) before upload.
- **Main-Process Key Custody:** OAuth tokens, server sessions, project symmetric keys, `X25519`/`Ed25519` private identity keys, and anti-rollback pins stay strictly inside the Electron main process, encrypted at rest using the OS keychain (`safeStorage`). Clowder refuses insecure plaintext storage fallback when a system keyring is unavailable on Linux.
- **App Lock Enforcement:** When App Lock is enabled and locked, all sync, GitHub, server, and VPS deployment IPC handlers reject calls with `app_locked`.
- **Anti-Rollback & Key Rotation:** Devices monotonically pin project key versions and trusted owner signing keys to reject key rollback (`project_key_rollback`) and unendorsed key substitution (`project_key_changed`). Removing a member rotates the project encryption key so removed members cannot decrypt future updates.
- **AI Secret Isolation:** Syncing the optional *AI safety rules* category shares only command blocklists, quick prompts, and per-host AI safety settings — personal AI provider API keys, tokens, and web-search secrets are never included in outgoing sync payloads.
- **Hardened VPS SSH Deployment:** All remote shell arguments are validated and POSIX single-quote escaped; `sudo` passwords are passed only over `stdin`; temporary one-time setup code files are read and immediately deleted; and all secrets are scrubbed from streamed progress logs and error responses.

### Out of Scope / Residual Risks

- **Compromised Local Endpoint:** If an attacker has full access to your unlocked OS user account or memory while Clowder is unlocked, local vault data and active SSH sessions are exposed.
- **Previously Seen Secrets After Member Removal:** Rotating a project encryption key prevents a removed member from decrypting *future* syncs, but cannot erase passwords or SSH keys they previously synced. Always follow Clowder's post-removal checklist to rotate affected credentials on your target servers.
- **Community Unsigned Binaries:** Prebuilt macOS and Windows installers are not yet notarized/Authenticode-signed. Verify SHA-256 checksums from the official GitHub Release or build from source.

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities in public GitHub Issues.**

Report suspected vulnerabilities privately using [GitHub Security Advisories](https://github.com/cipheroute/clowder-ssh/security/advisories/new) for `cipheroute/clowder-ssh`.

Please include:

1. A clear description of the vulnerability and affected component (e.g., GitHub E2E crypto, VPS SSH deployer, Go server, Electron IPC/preload, or sync slicing).
2. Minimal reproduction steps or a proof-of-concept test case.
3. Your assessment of potential impact and any suggested remediation.

### Response Process

- We aim to acknowledge vulnerability reports within **72 hours**.
- Confirmed vulnerabilities are patched privately with regression tests (including `fast-check` property invariants where applicable) before coordinated disclosure and release notes publication.

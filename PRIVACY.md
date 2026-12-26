# Clowder Privacy Policy

This policy applies to the **Clowder** desktop application and optional self-hosted `clowder-server` distributed through the official [cipheroute/clowder-ssh](https://github.com/cipheroute/clowder-ssh) repository (forked from Netcatty under `GPL-3.0-or-later`). It does not cover third-party websites, sync storage providers, AI endpoints, plugins, or remote servers that you choose to connect to.

## Summary

Clowder collects **zero telemetry**. It does not operate a centralized user account system, analytics pipeline, advertising SDK, or automatic crash-reporting service. The Clowder maintainers never receive your saved hosts, credentials, private keys, terminal contents, files, notes, chat history, or diagnostic logs.

By default, Clowder operates **locally only** on your device. It initiates network connections exclusively when required for a feature you explicitly trigger or configure, such as SSH/SFTP sessions, encrypted vault sync, AI providers, or manual release links.

## Data Stored on Your Device

Depending on the features you use, Clowder stores data locally in your OS application-data directory:

- hosts, groups, usernames, notes, snippets, port-forwarding rules, known hosts, SFTP bookmarks, terminal settings, and workspace state;
- passwords, private SSH keys, passphrases, GitHub OAuth / Fine-grained PAT tokens, self-hosted server sessions, project encryption keys, anti-rollback key pins, and provider credentials;
- terminal, file-transfer, editor, and AI conversation state;
- preferences, App Lock settings, permission decisions, and local diagnostic logs.

Secrets and cryptographic material are protected inside the Electron main process using operating-system-backed encryption (`safeStorage`: macOS Keychain, Windows DPAPI, Linux `org.freedesktop.secrets` via `gnome-keyring` or `kwallet`). On Linux, Clowder refuses insecure plaintext fallback when a Secret Service daemon is unavailable. Raw project keys, OAuth/PAT tokens, and private identity keys never cross the IPC boundary into the renderer.

You remain responsible for securing your device, OS user account, exported backups, and any unencrypted files you manually export. You can remove local Clowder data at any time inside the application or by deleting Clowder's application-data directory. Data stored on external sync backends must be removed through those services or your self-hosted server.

## Network Connections and Sync Backends

Clowder communicates directly with remote systems only for features you enable or invoke:

- **Remote access and file transfer:** When you connect via SSH, Mosh, Eternal Terminal (ET), Telnet, Serial, SFTP, SCP, or port forwarding, connection traffic, authentication material, and transferred files go directly to the destination hosts you choose. Private SSH keys remain on your device unless you explicitly sync or export them.
- **Tier 1 — GitHub Private Repo E2E Sync:** If you enable GitHub Private Repo sync, Clowder talks directly to GitHub (`github.com` and `api.github.com`) with no Clowder proxy backend:
  - You can authenticate via **GitHub Device Flow OAuth (RFC 8628)** (using a public Client ID only—never a `client_secret`) or a **Fine-grained Personal Access Token (PAT)** scoped to a single private repository (`Contents: Read and write`).
  - All vault items, tombstones, and project metadata are encrypted locally (`AES-256-GCM` with authenticated AAD framing, `X25519` per-member key wraps, and `Ed25519` owner endorsements) before upload. GitHub receives only ciphertext blobs, Git commit metadata, repository collaborator permissions, and the public member/key directory (`.clowder/members.json`).
- **Tier 2 — Self-Hosted `clowder-server` (Zero-Knowledge Sync & 1-Click VPS Deploy):** If you deploy or connect to a self-hosted `clowder-server` instance, Clowder communicates directly with the server you operate. The server stores only client-encrypted ciphertexts, salted `Argon2id` authentication hashes, and opaque revision metadata. During 1-click SSH deployment, SSH credentials travel directly to your target VPS and secrets are scrubbed from streamed deploy logs.
- **Tier 3 — Optional Cloud Buckets & Providers:** If you configure Amazon S3, Backblaze B2, MinIO, Cloudflare R2, WebDAV, Google Drive, or Microsoft OneDrive, Clowder encrypts vault data locally on your device before upload. Authentication and storage requests are governed by the chosen provider's privacy policy.
- **AI providers and plugins:** If you configure an AI provider, custom endpoint, local coding CLI, or user-installed plugin, prompts and selected context are sent only to that provider/tool. When syncing the optional *AI safety rules* (`aiRules`) project category, Clowder strips all personal AI API keys, provider credentials, and web-search tokens before encryption.
- **Release checks:** Automatic background updates are disabled in Clowder. If you manually check for updates or open release/issue links, Clowder contacts `github.com` / `api.github.com` for `cipheroute/clowder-ssh`, which exposes standard HTTP connection metadata (such as IP address) to GitHub.

See [docs/sync-and-security.md](docs/sync-and-security.md) for the complete cryptographic architecture and [SECURITY.md](SECURITY.md) for the threat model.

## Diagnostics and Support

Clowder never uploads logs or crash reports automatically. If you voluntarily share logs, screenshots, or configuration snippets on GitHub Issues, that content is governed by GitHub's privacy policy—always redact passwords, private keys, tokens, hostnames, and other secrets before posting.

## Changes to This Policy

Material updates to this policy are published in the [cipheroute/clowder-ssh](https://github.com/cipheroute/clowder-ssh) repository.

## Contact

- General privacy questions: open an issue at [cipheroute/clowder-ssh/issues](https://github.com/cipheroute/clowder-ssh/issues).
- Security or privacy vulnerabilities (private disclosure): submit a report via [GitHub Security Advisories](https://github.com/cipheroute/clowder-ssh/security/advisories/new).

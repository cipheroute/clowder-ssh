# Changelog

All notable changes to **Clowder** (`cipheroute/clowder-ssh`) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.0]

Initial public release of **Clowder**, forked from [Netcatty](https://github.com/binaricat/Netcatty) v1.2.4 (`GPL-3.0-or-later`), adding zero-knowledge 3-tier team and personal sync, 1-click VPS server deployment, selectable sync categories, and native Linux tiling window manager support.

### Added

- **Unified 3-Tier Sync Setup Wizard (`Settings → Sync & Cloud → Projects`):**
  - **Tier 1 (Recommended) — GitHub Private Repo E2E Sync:** Built-in default public GitHub OAuth Client ID (`Ov23liRzK8OVTYbZJ3Fu`, with build-time & runtime `CLOWDER_GITHUB_OAUTH_CLIENT_ID` override) for 1-click RFC 8628 Device Flow login (public Client ID only, no `client_secret`, explicit `repo` scope disclosure), plus least-privilege **1-Repo Fine-grained Personal Access Token (PAT)** sign-in (`Contents: Read and write`) and **Connect Existing Private Repo** support. Includes main-process `safeStorage` token custody, 1-click private team repo creation, 1-click personal repo (`clowder-personal-vault`), one-time `clowder:gh:1:...` invite codes, GitHub-enforced roles (`Lead / Admin`, `Editor`, `View Only`), `AES-256-GCM` + `X25519` + `Ed25519` end-to-end encryption, monotonic anti-rollback key pinning, forward-secret key rotation on member removal with a server secrets checklist, and commit history with snapshot preview and restore.
  - **Tier 2 — 1-Click Self-Hosted VPS Auto-Deploy (SSH):** Built-in deployment wizard (`VpsDeployWizard`) over Clowder's SSH stack supporting saved vault hosts or manual targets, Ubuntu 22.04/24.04 & Debian 12/13 preflight checks, automatic free `<ip>.sslip.io` HTTPS or custom domains with Let's Encrypt, idempotent detection of existing installations with `status --json` / `doctor --json` diagnostics, sanitized live progress logs with secret redaction, cancellation with remote cleanup, owner registration, and mandatory 128-bit recovery code confirmation.
  - **Self-Hosted Clowder Server (`server/`):** Single-binary Go + embedded SQLite (`modernc.org/sqlite`, zero CGO) + Caddy HTTPS server with `Argon2id` authentication, end-to-end encrypted projects, roles, real-time SSE updates, 256 KiB item envelopes, revision history/restore, schema v7 last-key-owner protection, nightly backups, and `install.sh` automation.
  - **Tier 3 — Cloud Buckets:** S3-compatible (AWS S3, Backblaze B2, MinIO, R2), WebDAV, Google Drive, and OneDrive encrypted project buckets with per-project master keys and full backward compatibility with Clowder 1.x buckets.
- **Selectable Per-Project Sync Categories & Workspace Isolation:**
  - 8 categories per project: locked `hosts` core plus 7 toggleable categories (`credentials`, `snippets`, `notes`, `portForwarding`, `knownHosts`, `sftpBookmarks`, `aiRules`).
  - Zero-deletion guarantee when toggling categories off locally; personal AI provider API keys and secrets are unconditionally stripped from `aiRules`.
  - Dedicated Personal vs. Project sections across Hosts, Keychain, Shared Scripts (with strict project-only `targetsAllHosts` scoping), Notes, Port Forwarding, and SFTP Bookmarks, plus *"Where to store"* pickers and move confirmation dialogs.
- **Toolbar Sync Button:** Unified Clowder cat sync indicator across GitHub, VPS Server, and Cloud Bucket projects with role/status tooltips and direct jump to the 3-tier wizard when unconfigured.
- **Single-Window Mode & Embedded In-Window Settings:** Settings opens directly inside the main application window (instead of spawning a separate OS window) with focus/keyboard isolation, Escape and tab-click dismissal, and consistent single-window behavior across macOS, Windows, and Linux tiling window managers.
- **First-Class Linux Support:**
  - Automatic Linux tiling WM detection (`Hyprland`, `Sway`, `i3`, `Niri`, `River`, `bspwm`, `dwl`, `Awesome`, `Qtile`, `Xmonad`) with compact minimum window dimensions (`380×320`), embedded in-window Settings, and clean chromeless header controls (`CLOWDER_HIDE_WINDOW_CONTROLS` override).
  - Automatic D-Bus `org.freedesktop.secrets` detection (`--password-store=gnome-libsecret`) for `safeStorage` on standalone Wayland/X11 sessions.
- **Complete English & Russian Localization:** 100% key and placeholder parity across all sync, deployment, category, and workspace surfaces.
- **Upstream Base (Netcatty v1.2.4):** Electron 45.5 runtime with sandboxed preload, SDK v2 plugin architecture, OpenSSH config export, RDP/VNC session recording, and Git compose bar support.
- **Automated Verification Suite:** 25 `fast-check` property-based invariants (10,800 randomized trials), real headless Electron 3-profile E2E suite, real Go server + `install.sh` sandbox E2E suite, and Go `-race` tests.

### Attribution

- Built on top of [Netcatty v1.2.4](https://github.com/binaricat/Netcatty) by binaricat under the GNU General Public License v3.0 or later (`GPL-3.0-or-later`).

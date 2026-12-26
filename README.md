<div align="center">

<img src="public/clowder-logo.png" alt="Clowder" width="128" height="128" />

<h1>Clowder</h1>

<p>
  <strong>Free, open-source, end-to-end encrypted SSH &amp; SFTP client with 1-click GitHub &amp; VPS team sync.</strong>
</p>

<p>
  <a href="https://github.com/cipheroute/clowder-ssh/releases/latest"><img src="https://img.shields.io/badge/Version-2.0.0-18181b?style=flat-square&amp;labelColor=09090b&amp;logo=github&amp;logoColor=e4e4e7" alt="Version 2.0.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0-18181b?style=flat-square&amp;labelColor=09090b" alt="License: GPL-3.0" /></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/Platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-18181b?style=flat-square&amp;labelColor=09090b" alt="Platforms: macOS, Windows, Linux" /></a>
  <a href="#security"><img src="https://img.shields.io/badge/Crypto-E2E%20AES--256--GCM-065f46?style=flat-square&amp;labelColor=09090b" alt="Crypto: E2E AES-256-GCM" /></a>
  <a href="#automated-verification"><img src="https://img.shields.io/badge/Verified-10%2C800%20Property%20Proofs-065f46?style=flat-square&amp;labelColor=09090b" alt="Verified: 10,800 Property Proofs" /></a>
</p>

<p>
  <a href="#features">Features</a> &nbsp;·&nbsp;
  <a href="#3-tier-sync">3-Tier Sync</a> &nbsp;·&nbsp;
  <a href="#comparison">Comparison</a> &nbsp;·&nbsp;
  <a href="#security">Security</a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick Start</a> &nbsp;·&nbsp;
  <a href="README.ru.md">Русский</a>
</p>

<br />

<img src="docs/assets/hero-workspace.png" alt="Clowder dark workspace showing grouped Personal and Core Infrastructure SSH hosts and top tab bar" width="100%" />

<p><sub>Personal hosts and shared team projects side by side. Every synced item is encrypted locally before leaving your device.</sub></p>

</div>

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>Zero-Server Team Sync</strong><br />
      Sync via a private GitHub repository in one click with native <code>Lead</code>, <code>Editor</code>, and <code>View Only</code> roles — or deploy your own Go VPS over SSH.
    </td>
    <td width="33.3%" valign="top">
      <strong>Zero-Knowledge by Design</strong><br />
      Per-item <code>AES-256-GCM</code>, <code>X25519</code> key wraps, and <code>Ed25519</code> signatures run exclusively in Electron's main process. Verified across 10,800 property trials.
    </td>
    <td width="33.3%" valign="top">
      <strong>Built for Real Workflows</strong><br />
      WebGL split terminals, dual-pane SFTP + Monaco editor, built-in AI ops agent, and native Linux tiling WM support (<code>380×320</code>, chromeless, Secret Service).
    </td>
  </tr>
</table>

---

<a id="3-tier-sync"></a>
## Why Clowder?

Most SSH managers force a tradeoff between per-seat SaaS subscriptions and maintaining custom sync infrastructure from scratch. Clowder cleanly separates your personal vault from shared team projects and gives you three zero-knowledge sync backends inside a single desktop client.

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/sync-wizard.png" alt="Clowder 3-Tier Sync Setup Wizard" width="100%" />
      <p><strong>1. 3-Tier Sync Setup Wizard</strong><br />Start on a private GitHub repository in one click, deploy a self-hosted VPS over SSH, or attach S3, B2, or WebDAV storage.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/github-members.png" alt="GitHub Project Members, Roles, and Commit History" width="100%" />
      <p><strong>2. GitHub Roles &amp; Commit History</strong><br />Enforce <code>Lead / Admin</code>, <code>Editor</code>, and <code>View Only</code> access directly through GitHub permissions, with snapshot rollback.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/vps-deploy.png" alt="1-Click Self-Hosted VPS SSH Auto-Deploy Wizard" width="100%" />
      <p><strong>3. 1-Click Self-Hosted VPS Deploy</strong><br />Provision <code>clowder-server</code> (Go + SQLite + Caddy) over SSH with automatic free <code>&lt;ip&gt;.sslip.io</code> HTTPS and preflight checks.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/sync-categories.png" alt="Selectable Per-Project Sync Categories Panel" width="100%" />
      <p><strong>4. Selectable Project Categories</strong><br />Toggle 7 optional sync categories per project locally without deleting teammate data or leaking personal AI API keys.</p>
    </td>
  </tr>
</table>

### Tier 1 — 1-Click GitHub Private Repo Sync (Default)

Free team and personal sync with zero servers to buy or maintain.

- **Device Flow login (RFC 8628) or Fine-grained PAT:** Sign in in 1 click with a browser code (GitHub OAuth requires the `repo` scope to auto-create private repos; your token stays strictly local in Electron `safeStorage` with zero Clowder backend), **or** paste a **Fine-grained Personal Access Token** scoped to a single pre-created private repository (`Contents: Read and write`).
- **Instant private vaults:** Auto-creates a private repository per project (or `clowder-personal-vault` for personal sync) and stores encrypted per-item envelopes under `.clowder/`.
- **GitHub-enforced roles:** Collaborator permissions map directly to **Lead / Admin** (`admin` — invite/remove members, change roles, rotate keys, restore snapshots), **Editor** (`write` — push changes and restore commits), and **View Only** (`read` — connect to shared hosts with writes blocked at both client and GitHub layers).
- **Commit history & rollback:** Every sync push creates a Git commit. Inspect revision history and restore any project snapshot straight from Settings.
- **Instant key rotation on removal:** Removing a member revokes GitHub collaborator access, rotates the project key (`vN` -> `v(N+1)`) excluding the removed user's wrap, and generates a checklist of server passwords and SSH keys to rotate on remote hosts.

### Tier 2 — 1-Click Self-Hosted VPS Deploy (SSH)

Complete infrastructure independence with instant Server-Sent Events (SSE) sync and server-side audit logs.

- **Built-in SSH wizard:** Pick an existing vault host or enter credentials to deploy `clowder-server` — a single static Go binary backed by SQLite behind Caddy — onto Ubuntu 22.04/24.04 or Debian 12/13 (`amd64` / `arm64`).
- **Zero-domain HTTPS:** Choose automatic free `<ip>.sslip.io` TLS for public IPv4 servers (private/RFC 1918 ranges are rejected) or connect your own domain with Let's Encrypt.
- **Hardened & observable:** Runs preflight checks before touching the host, POSIX-quotes every shell argument, feeds `sudo` passwords over `stdin` only, verifies Ed25519-signed releases, scrubs secrets from streaming deploy logs, and requires explicit confirmation of your 128-bit recovery code.
- **Production ops included:** Systemd sandboxing, nightly backups with optional S3/B2 offload, per-item revision restore, and `install.sh doctor --json` diagnostics. See [server/README.md](server/README.md).

### Tier 3 — Any Cloud Bucket

Bring your existing storage backend: **Amazon S3**, **Backblaze B2**, **WebDAV**, **Google Drive**, or **OneDrive**, all using client-side zero-knowledge encryption before upload.

---

<a id="features"></a>
## Core Capabilities

### Selectable Project Sync Categories

Every project — whether backed by GitHub, a self-hosted VPS, or a cloud bucket — lets each team member choose what syncs on their device:

| Category | Synced Entities | Default |
| :--- | :--- | :--- |
| **Hosts & Subgroups** (`hosts`) | Hosts, nested subgroups, group settings | Always enabled |
| **Credentials & Proxies** (`credentials`) | SSH keys, identities, jump/proxy profiles | Enabled |
| **Shared Scripts** (`snippets`) | Project snippet packages and automation scripts | Optional toggle |
| **Project Notes** (`notes`) | Markdown runbooks and note folders | Optional toggle |
| **Port Forwarding** (`portForwarding`) | Local, remote, and SOCKS tunnels for project hosts | Optional toggle |
| **Known Hosts** (`knownHosts`) | Verified SSH host key fingerprints | Optional toggle |
| **SFTP Bookmarks** (`sftpBookmarks`) | Saved remote directories on project hosts | Optional toggle |
| **AI Safety Rules** (`aiRules`) | Shared command blocklists, quick prompts, per-host AI permissions | Optional toggle |

> [!IMPORTANT]
> **Two hard safety guarantees:**
> 1. **Disabling a category locally never deletes teammate data.** Turning a toggle off stops syncing that category on your device and never emits remote deletions or tombstones. Even `View Only` members can choose which categories to pull.
> 2. **Personal AI API keys never sync.** The `aiRules` allowlist sanitizer strips all providers, API keys, bearer tokens, and web-search secrets before encryption. Project scripts marked "all hosts" stay strictly confined to that project's hosts.

### First-Class Linux Tiling WM Support

Built to behave like a native citizen on Wayland and X11 tiling desktops:

- **Auto-detection:** Detects **Hyprland**, **Sway**, **i3**, **Niri**, **River**, and **BSPWM** (plus `dwl`, `awesome`, `qtile`, `xmonad`, or `CLOWDER_HIDE_WINDOW_CONTROLS=1`).
- **Compact tiling geometry:** Lowers minimum window size to `380×320` and switches to a clean chromeless header without redundant window buttons.
- **Automatic Secret Service integration:** Detects `org.freedesktop.secrets` (`gnome-libsecret`) on minimal WM sessions so Electron `safeStorage` encrypts local credentials natively instead of falling back to basic storage.

### Complete Desktop SSH & SFTP Workbench

- **Terminal workspace:** `xterm.js` with WebGL acceleration, horizontal/vertical split panes, tabs, session restore, keyword highlighting, and inline Kitty / SIXEL / iTerm image rendering.
- **Protocols:** SSH, Mosh, Eternal Terminal (ET), Telnet, Serial, and local shells with jump-host chaining and port forwarding.
- **Dual-pane SFTP & editor:** Drag-and-drop file transfers, remote bookmarks, and an embedded Monaco editor for in-place config edits.
- **Built-in AI Ops Agent:** Multi-host diagnostics and workflow assistance with your own LLM provider or local coding CLI, governed by project-level AI safety rules.

<p align="center">
  <img src="public/distro/ubuntu.svg" width="28" height="28" alt="Ubuntu" title="Ubuntu" />&nbsp;&nbsp;
  <img src="public/distro/debian.svg" width="28" height="28" alt="Debian" title="Debian" />&nbsp;&nbsp;
  <img src="public/distro/arch.svg" width="28" height="28" alt="Arch Linux" title="Arch Linux" />&nbsp;&nbsp;
  <img src="public/distro/fedora.svg" width="28" height="28" alt="Fedora" title="Fedora" />&nbsp;&nbsp;
  <img src="public/distro/alpine.svg" width="28" height="28" alt="Alpine Linux" title="Alpine Linux" />&nbsp;&nbsp;
  <img src="public/distro/rocky.svg" width="28" height="28" alt="Rocky Linux" title="Rocky Linux" />&nbsp;&nbsp;
  <img src="public/distro/almalinux.svg" width="28" height="28" alt="AlmaLinux" title="AlmaLinux" />&nbsp;&nbsp;
  <img src="public/distro/redhat.svg" width="28" height="28" alt="Red Hat" title="Red Hat" />&nbsp;&nbsp;
  <img src="public/distro/centos.svg" width="28" height="28" alt="CentOS" title="CentOS" />&nbsp;&nbsp;
  <img src="public/distro/opensuse.svg" width="28" height="28" alt="openSUSE" title="openSUSE" />&nbsp;&nbsp;
  <img src="public/distro/amazon.svg" width="28" height="28" alt="Amazon Linux" title="Amazon Linux" />&nbsp;&nbsp;
  <img src="public/distro/oracle.svg" width="28" height="28" alt="Oracle Linux" title="Oracle Linux" />&nbsp;&nbsp;
  <img src="public/distro/kali.svg" width="28" height="28" alt="Kali Linux" title="Kali Linux" />&nbsp;&nbsp;
  <img src="public/distro/freebsd.svg" width="28" height="28" alt="FreeBSD" title="FreeBSD" />
</p>

---

<a id="comparison"></a>
## Comparison

| Capability | **Clowder** | Termius Team | Termix | XPipe |
| :--- | :--- | :--- | :--- | :--- |
| **Price** | **Free (GPL-3.0)** | Paid per seat | Free (self-hosted) | Freemium / Paid |
| **Zero-Knowledge E2E** | **AES-256-GCM + X25519 + Ed25519** | Yes | Server-side / optional | Vault / Git dependent |
| **No Self-Hosting Required** | **Yes (GitHub Private Repo / Buckets)** | Yes (SaaS) | No (self-hosted only) | Yes (local / Git) |
| **Role-Based Access** | **Lead / Editor / View Only** | Paid plans | Yes | Via Git repo permissions |
| **1-Click VPS Deploy** | **Built-in SSH + Caddy wizard** | No | No (manual setup) | No |
| **Selectable Sync Scope** | **8 per-project categories** | Vault-level only | No | Connection subsets |
| **Built-in AI Agent** | **Multi-provider + local CLI** | Paid add-on | No | No |
| **Desktop Native** | **macOS · Windows · Linux (+ Tiling WMs)** | Desktop + Mobile | Web + Desktop | Desktop |

---

<a id="security"></a>
## Architecture & Zero-Knowledge Security

All cryptography runs exclusively inside Electron's main process using Node's built-in `node:crypto` primitives (plus `Argon2id` in an isolated worker thread for self-hosted server accounts). Plaintext credentials, private keys, and OAuth tokens never leave the local security boundary unencrypted.

```mermaid
flowchart LR
    subgraph Local["Local Device (Electron Main Process — Zero-Knowledge Boundary)"]
        direction TB
        Vault["Vault Slices (Hosts · Keys · Scripts · Notes · AI Rules)"]
        Sanitizer["Scope Filter & AI Secret Stripper"]
        Crypto["AEAD + Key Engine (AES-256-GCM · X25519 · Ed25519 · Key Pins)"]
        Keychain["OS Keychain (safeStorage · Keychain · DPAPI · libsecret)"]

        Vault --> Sanitizer
        Sanitizer --> Crypto
        Keychain -.->|"Local secrets & OAuth token"| Crypto
    end

    subgraph Remote["Encrypted Sync Backends (Ciphertext Only)"]
        direction TB
        GH["Tier 1: GitHub Private Repo (.clowder/*.enc + Git History)"]
        VPS["Tier 2: Self-Hosted clowder-server (Go + SQLite + Caddy + SSE)"]
        Bucket["Tier 3: Cloud Bucket (S3 · B2 · WebDAV · Drive · OneDrive)"]
    end

    Crypto -->|"Ciphertext + AAD + Signed Key Wraps"| GH
    Crypto -->|"Ciphertext + AAD + Signed Key Wraps"| VPS
    Crypto -->|"Ciphertext Envelope"| Bucket

    classDef local fill:#18181b,stroke:#52525b,color:#fafafa
    classDef crypto fill:#064e3b,stroke:#10b981,color:#ecfdf5
    classDef remote fill:#111827,stroke:#3b82f6,color:#f3f4f6
    class Vault,Sanitizer,Keychain local
    class Crypto crypto
    class GH,VPS,Bucket remote
    style Local fill:transparent,stroke:#52525b,stroke-dasharray:5 5
    style Remote fill:transparent,stroke:#52525b,stroke-dasharray:5 5
```

- **Authenticated per-item encryption:** Every item, tombstone, and project metadata blob uses `AES-256-GCM` with a random 96-bit nonce and length-prefixed AAD binding `projectId`, `itemId`, `revision`, and `keyVersion`. Flipping a single bit in ciphertext, IV, tag, or any metadata field fails authentication.
- **Signed per-member key wraps:** Project keys are wrapped individually per collaborator via ephemeral-static `X25519` + `HKDF-SHA256` + `AES-256-GCM` and signed with an owner's `Ed25519` key.
- **Anti-rollback key pinning:** Every device stores non-reversible `HKDF-SHA256` key pins and monotonic `keyVersion` counters, blocking key downgrade (`project_key_rollback`) and key substitution (`project_key_changed`) attacks.
- **Full cryptographic specification:** Read [docs/sync-and-security.md](docs/sync-and-security.md) and [SECURITY.md](SECURITY.md).

<details>
<summary>Inspect the encrypted GitHub repository layout (<code>.clowder/</code>)</summary>

```text
.clowder/
├── meta.enc                     # AES-256-GCM encrypted project metadata + signed owner keys
├── members.json                 # Public directory only (GitHub logins, roles, X25519/Ed25519 pubkeys)
├── key_wraps/
│   ├── alice.enc                # Project key wrapped for @alice (X25519 + HKDF-SHA256 + Ed25519 sig)
│   └── bob.enc                  # Project key wrapped for @bob
├── items/
│   └── <item-id>.enc            # Per-item AES-256-GCM ciphertext bound by AAD (projectId|itemId|rev|keyVer)
└── tombstones/
    └── <item-id>.enc            # Encrypted deletion markers (never emitted for disabled categories)
```

</details>

<a id="automated-verification"></a>
### Automated Verification

Clowder's sync, cryptography, and SSH deployment guarantees are continuously verified by deterministic automated proof suites:

| Verification Suite | What It Proves | Result |
| :--- | :--- | :--- |
| **Formal Property Proofs (`fast-check`)** | 25 invariants across category isolation, zero AI key leaks, disabled-category zero-deletion, CRDT merge algebra (commutativity, associativity, idempotency), AEAD/AAD tamper rejection, forward-secret key rotation, monotonic pin anti-rollback, POSIX shell quoting, RFC 1918 `sslip.io` rejection, and log secret redaction | **25 / 25 invariants · 10,800 trials** |
| **Headless 3-Profile Electron E2E** | Real Electron 42 runtime with isolated profiles (`Lead`, `Editor`, `View Only`, `PAT`) verifying Device Flow, Fine-grained PAT + existing-repo connect, zero plaintext on wire, disabled-category safety, read-only write block, member removal + `v1 -> v2` key rotation, and anti-rollback | **14 / 14 scenarios** |
| **VPS & Self-Hosted Server E2E** | Real Go `clowder-server` binary + sandboxed `server/install.sh` verifying preflight, `--domain-auto-sslip`, zero log leaks, `status`/`doctor --json`, 256 KiB item limits, revision restore, and concurrent last-owner protection | **9 / 9 scenarios** |
| **Go Server Race Suite** | `go test -race -count=1 ./...` across all 7 server packages (`api`, `store`, `doctor`, `release`, `s3`, `installtest`, `cmd`) | **7 / 7 packages** |
| **Unit, Component & i18n Suites** | IPC bridge contracts, JSDOM UI tests, Linux tiling WM + Secret Service detection, EN/RU locale parity, ESLint | **835 tests · 0 lint errors** |

---

<a id="quick-start"></a>
## Quick Start

### 1. Install

Download the latest release from [GitHub Releases](https://github.com/cipheroute/clowder-ssh/releases/latest):

| Platform | Release Packages | Architecture |
| :--- | :--- | :--- |
| **macOS** | `.dmg`, `.zip` (ad-hoc signed) | Apple Silicon (`arm64`) |
| **Windows** | NSIS Installer `.exe` | `x64` |
| **Linux** | `AppImage`, `.tar.gz` | `x64` |

Other targets (Intel macOS, Linux `arm64`, `.deb` / `.rpm` / `.pacman`, Windows portable) can be packaged from source with `npm run pack:*`.

> [!NOTE]
> **Unsigned community builds:** Release binaries are not notarized with a paid Apple Developer ID or a commercial Windows code-signing certificate.
> - **macOS:** Right-click `Clowder.app` → **Open** on first launch, or clear the quarantine attribute once: `xattr -cr /Applications/Clowder.app`.
> - **Windows:** Click **More info → Run anyway** when SmartScreen prompts on first launch.
> - **Linux (Hyprland / Sway / i3 / Niri):** Ensure a Secret Service daemon (such as `gnome-keyring`) is running so local credentials use native `safeStorage` encryption.
>
> Full platform instructions live in [docs/build-and-install.md](docs/build-and-install.md).

### 2. 1-Click GitHub Sync Setup (OAuth or Fine-Grained PAT)

1. Open **Settings → Sync & Cloud → Projects** (or click the Clowder sync button in the top bar—Settings opens directly inside the main window).
2. Choose **GitHub Private Repo** and sign in with either method:
   - **1-Click GitHub OAuth (Device Flow):** Click **Sign in with GitHub**, copy the one-time browser code, confirm in your browser, and create a private project or personal vault (or connect an existing private repo).
   - **Fine-grained PAT (1 repo, least privilege):** Click **Use Fine-grained PAT (1 repo)**, paste a token scoped to a single pre-created private repository (`Contents: Read and write`), and click **Connect Existing Private Repo**.

> [!TIP]
> **Custom GitHub OAuth App:** Clowder ships with a built-in public GitHub OAuth Client ID out of the box. If you build from source or want your organization's own GitHub OAuth App (Device Flow enabled, no `client_secret` required), override it at build time or launch Clowder with:
> ```bash
> CLOWDER_GITHUB_OAUTH_CLIENT_ID=<your_public_client_id> clowder
> ```

### 3. 1-Click VPS Deploy

1. Open **Settings → Sync & Cloud → Projects** and choose **Deploy your own Clowder Server on a VPS (1-click SSH)**.
2. Select any saved Ubuntu 22.04/24.04 or Debian 12/13 host (or enter SSH host details manually).
3. Choose automatic free `<ip>.sslip.io` HTTPS or your custom domain, run preflight, and save your 128-bit recovery code once provisioning completes.

For manual server administration, `doctor`, S3/B2 backup offload, and signed updates, see [server/README.md](server/README.md).

### 4. Building & Verifying from Source

**Prerequisites:** Node.js **22+** (`>=22`), npm, and Go (optional, only for building `server/`).

```bash
git clone https://github.com/cipheroute/clowder-ssh.git
cd clowder-ssh
npm ci

# Build production renderer & plugin bundles
npm run build

# Run in development mode (Vite + Electron)
npm run dev

# Package installer for your current platform
npm run pack
```

Run the automated verification suites locally:

```bash
# Formal property-based proofs (25 invariants, 10,800 trials)
node --test --import tsx \
  domain/clowderInvariants.prop.test.ts \
  electron/bridges/githubRepo/cryptoInvariants.prop.test.cjs \
  electron/bridges/clowderServer/sshDeployInvariants.prop.test.cjs

# Headless 3-profile Electron E2E & VPS/Go server E2E
# (Linux; needs a fresh `npm run build`, `weston` for headless Wayland, and Go for the server suite)
node scripts/clowder-e2e-suite.mjs
node scripts/clowder-e2e-vps.mjs

# Go server race test suite
cd server && go test -race -count=1 ./...
```

---

## Documentation

- [Sync & Security Architecture](docs/sync-and-security.md) — 3-tier sync internals, cryptographic wire format, key rotation, and category isolation
- [Build & Installation Guide](docs/build-and-install.md) — platform installs, Linux tiling WM & Secret Service setup, custom OAuth Client ID
- [Self-Hosted Server Guide](server/README.md) — `clowder-server` deployment, maintenance CLI, `doctor`, and S3/B2 backups
- [Security Policy](SECURITY.md) — threat model, supported versions, and responsible disclosure
- [Changelog](CHANGELOG.md) — release notes and version history
- [Contributing](CONTRIBUTING.md) — development workflow, testing, and pull request guidelines

---

## License & Upstream Attribution

Clowder is free software licensed under the **GNU General Public License v3.0 or later** (`GPL-3.0-or-later`). See [LICENSE](LICENSE) for full terms.

Clowder is a fork of [binaricat/Netcatty](https://github.com/binaricat/Netcatty) (upstream v1.1.83). Sincere thanks to the Netcatty authors and contributors for building the open-source Electron, React, and xterm.js SSH/SFTP foundation that Clowder extends with end-to-end encrypted GitHub & VPS team sync, selectable sync categories, and first-class Linux tiling WM support.

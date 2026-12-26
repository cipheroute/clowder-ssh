# Build & Installation Guide

This guide covers installing prebuilt Clowder binaries on macOS, Windows, and Linux, configuring Linux desktop integration (Secret Service and tiling window managers), GitHub authentication (built-in Device Flow OAuth Client ID, custom Client ID override, and 1-repo Fine-grained PAT), and building Clowder from source.

---

## 1. Installing Prebuilt Releases

Download the latest release for your platform from [GitHub Releases](https://github.com/cipheroute/clowder-ssh/releases):

| Platform | CI Release Artifacts | Architecture | Signing Status |
| :--- | :--- | :--- | :--- |
| **macOS** | `.dmg`, `.zip` | Apple Silicon (`arm64`) | Ad-hoc signed (`codesign --sign -`, not notarized) |
| **Windows** | NSIS Installer (`.exe`) | `x64` | Unsigned (SmartScreen prompt on first run) |
| **Linux** | `AppImage`, `.tar.gz` | `x64` | Unsigned (verify `SHA256SUMS-linux.txt`) |

Additional package formats (`.deb`, `.rpm`, `.pacman`, Linux `arm64`, Intel macOS, and Windows portable) can be packaged locally from source using `npm run pack:*` below.

### macOS (Apple Silicon `arm64`)

1. Download the `.dmg` (or `.zip`) archive from Releases and drag **Clowder.app** into `/Applications`.
2. **Code Signing Note:** Community builds are currently ad-hoc signed rather than notarized through the Apple Developer Program. On first launch macOS Gatekeeper may warn that the app is from an unidentified developer:
   - Right-click **Clowder.app** → **Open** (or go to **System Settings → Privacy & Security → Open Anyway**), or
   - Clear the quarantine attribute from Terminal:
     ```bash
     xattr -cr /Applications/Clowder.app
     ```

### Windows (`x64`)

1. Download the NSIS installer (`Clowder-<version>-win-x64.exe`) from Releases.
2. **SmartScreen Note:** Community builds do not currently carry a commercial Authenticode certificate. If Windows Defender SmartScreen shows *"Windows protected your PC"*, click **More info** → **Run anyway**.

### Linux (`x64` — AppImage & `tar.gz`)

1. Make the AppImage executable and run it:
   ```bash
   chmod +x Clowder-*.AppImage
   ./Clowder-*.AppImage
   ```
   Alternatively, extract the `.tar.gz` archive and run the `clowder` binary inside.

#### Linux Secret Service (`safeStorage`) on Minimal & Tiling Desktops

Clowder encrypts stored passwords, SSH key passphrases, GitHub OAuth tokens, and sync keys using Electron `safeStorage`, which requires an active `org.freedesktop.secrets` D-Bus provider (such as `gnome-keyring` or `kwallet`). Clowder strictly refuses insecure plaintext fallback when Secret Service is unavailable.

On standard desktop environments (GNOME, KDE Plasma, XFCE, Cinnamon, MATE), Chromium detects the keyring automatically. On standalone Wayland/X11 tiling compositors (**Hyprland, Sway, i3, Niri, River, bspwm, dwl, Awesome, Qtile, Xmonad**), Clowder automatically probes D-Bus before startup (`electron/linuxPasswordStore.cjs`) and passes `--password-store=gnome-libsecret` whenever `org.freedesktop.secrets` is running.

If Clowder reports that secure storage is unavailable on Linux, install and start a Secret Service daemon:

- **Arch Linux:**
  ```bash
  sudo pacman -S gnome-keyring libsecret
  ```
  Ensure `gnome-keyring-daemon --start --components=secrets` runs in your session startup (or via PAM / systemd user service).
- **Ubuntu / Debian:**
  ```bash
  sudo apt install gnome-keyring libsecret-1-0
  ```
- **Fedora:**
  ```bash
  sudo dnf install gnome-keyring libsecret
  ```

You can also override Electron's store selection explicitly with `--password-store=gnome-libsecret` or `--password-store=kwallet6`.

#### Linux Tiling Window Manager Support

Clowder includes native detection for Linux tiling window managers (`electron/tilingWm.cjs`) via session sockets (`HYPRLAND_INSTANCE_SIGNATURE`, `SWAYSOCK`, `I3SOCK`, `NIRI_SOCKET`) and desktop session hints (`XDG_CURRENT_DESKTOP`, `XDG_SESSION_DESKTOP`, `DESKTOP_SESSION` matching `hyprland`, `sway`, `i3`, `bspwm`, `niri`, `river`, `dwl`, `awesome`, `qtile`, `xmonad`):

- Automatically hides redundant desktop min/max/close window controls for a clean chromeless header.
- Runs in strict **single-window mode**: Settings opens embedded directly inside the main window instead of spawning a separate OS window, with compact minimum main-window dimensions (`380×320`) so split tiles fit comfortably.
- Force behavior manually on any Linux desktop via environment variable:
  ```bash
  CLOWDER_HIDE_WINDOW_CONTROLS=1 ./Clowder-*.AppImage   # force compact tiling chrome
  CLOWDER_HIDE_WINDOW_CONTROLS=0 ./Clowder-*.AppImage   # force standard window buttons
  ```

---

## 2. GitHub Sync Authentication (Built-In OAuth Client ID & Fine-Grained PAT)

Tier 1 GitHub Private Repo sync supports two zero-backend authentication modes:

### Option A: 1-Click Device Flow OAuth (Default, Ready Out of the Box)

Clowder ships with a built-in default public GitHub OAuth Client ID (`Ov23liRzK8OVTYbZJ3Fu`) using **GitHub OAuth Device Flow (RFC 8628)**—requiring only a public Client ID and **never** a `client_secret`. Device Flow requests `repo read:user` scopes so Clowder can create private encrypted sync repositories and read collaborator roles.

If you build Clowder yourself or want to use your organization's own GitHub OAuth App:

1. Open **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**.
2. Fill in any application name, homepage URL (e.g. `https://github.com/cipheroute/clowder-ssh`), and callback URL (e.g. `http://127.0.0.1/callback`, unused by Device Flow).
3. On the created OAuth App page, check **Enable Device Flow** and save.
4. Copy the public **Client ID** (starts with `Ov23...` — do not create or ship a client secret).
5. Either bake it into CI builds via the `CLOWDER_GITHUB_OAUTH_CLIENT_ID` repository variable (written by `.github/workflows/clowder-build.yml` to `electron/bridges/githubRepo/oauthClientConfig.json`), or override it at runtime:
   ```bash
   CLOWDER_GITHUB_OAUTH_CLIENT_ID=Ov23yourClientIdHere ./Clowder-*.AppImage
   ```

### Option B: 1-Repo Fine-Grained PAT (Least-Privilege Alternative)

If you prefer not to grant account-wide OAuth `repo` access:

1. Create an empty **private** repository on GitHub (e.g., `your-user/clowder-vault`).
2. Create a **Fine-grained Personal Access Token** in GitHub Settings → Developer settings → Personal access tokens → Fine-grained tokens, scoped to **Only select repositories** (just that one repo) with **`Contents: Read and write`** permission (add `Administration: Read and write` only if you want Clowder to manage collaborators).
3. In Clowder, open **Settings → Sync & Cloud → Projects**, click **Use Fine-grained PAT (1 repo)**, paste the token, and choose **Connect Existing Private Repo**. The token is stored encrypted inside Electron's main process (`safeStorage`).

---

## 3. Building from Source

### Prerequisites

- **Node.js 22+** and `npm`
- **C++ build toolchain** for native modules (`node-pty`):
  - **Linux:** `build-essential` / `base-devel`, `python3`
  - **macOS:** Xcode Command Line Tools (`xcode-select --install`)
  - **Windows:** Visual Studio 2022 Build Tools with *Desktop development with C++* and Spectre-mitigated libraries
- **Go 1.24+** (only required if building or testing the optional self-hosted `server/` binary)

### Install & Build

```bash
git clone https://github.com/cipheroute/clowder-ssh.git
cd clowder-ssh

# Install dependencies and rebuild native modules
npm ci

# Start Vite + Electron in development mode
npm run dev

# Build production renderer & plugin packages
npm run build
```

### Packaging Desktop Binaries

All local pack scripts pass `--publish=never` and work completely offline without a GitHub token:

```bash
npm run pack:dir         # Unpacked directory bundle for the current OS
npm run pack:linux-x64   # Linux x64 (AppImage, .deb, .rpm, .pacman)
npm run pack:linux-arm64 # Linux arm64 (AppImage, .deb, .rpm, .pacman)
npm run pack:mac         # macOS (DMG / ZIP)
npm run pack:win-x64     # Windows x64 (NSIS, portable, ZIP)
```

### Building the Self-Hosted Server (`server/`)

```bash
cd server
go test -race -count=1 ./...
CGO_ENABLED=0 go build -o clowder-server ./cmd/clowder-server
```

See [server/README.md](../server/README.md) for deployment flags, Caddy HTTPS setup, backup schedules, and `doctor` diagnostics.

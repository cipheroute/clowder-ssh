# Build & Installation Guide

This guide covers installing prebuilt Clowder binaries on macOS, Windows, and Linux, configuring Linux desktop integration (Secret Service and tiling window managers), supplying your own GitHub Device Flow OAuth Client ID, and building Clowder from source.

---

## 1. Installing Prebuilt Releases

Download the latest release for your platform from [GitHub Releases](https://github.com/cipheroute/clowder-ssh/releases).

### macOS (Apple Silicon `arm64`)

1. Download the `.dmg` (or `.zip`) archive from Releases and drag **Clowder.app** into `/Applications`.
2. **Code Signing Note:** Community builds are currently ad-hoc signed rather than notarized through the Apple Developer Program. On first launch macOS Gatekeeper may warn that the app is from an unidentified developer:
   - Right-click **Clowder.app** → **Open** (or go to **System Settings → Privacy & Security → Open Anyway**), or
   - Clear the quarantine attribute from Terminal:
     ```bash
     xattr -cr /Applications/Clowder.app
     ```

### Windows (`x64`)

1. Download the NSIS installer (`Clowder-<version>-win-x64.exe`) or portable build from Releases.
2. **SmartScreen Note:** Community builds do not currently carry a commercial Authenticode certificate. If Windows Defender SmartScreen shows *"Windows protected your PC"*, click **More info** → **Run anyway**.

### Linux (`x64` / `arm64` — AppImage & `tar.gz`)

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
- Lowers minimum window dimensions so split tiles fit comfortably (`380px` main window, `420px` settings window, `320px` terminal popup).
- Force behavior manually on any Linux desktop via environment variable:
  ```bash
  CLOWDER_HIDE_WINDOW_CONTROLS=1 ./Clowder-*.AppImage   # force compact tiling chrome
  CLOWDER_HIDE_WINDOW_CONTROLS=0 ./Clowder-*.AppImage   # force standard window buttons
  ```

---

## 2. Configuring GitHub Device Flow OAuth (`CLOWDER_GITHUB_OAUTH_CLIENT_ID`)

Tier 1 GitHub Private Repo sync uses **GitHub OAuth Device Flow (RFC 8628)**, which requires only a public **Client ID** and **never** uses a `client_secret`.

If you build Clowder yourself or prefer to use your own GitHub OAuth App:

1. Open **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**.
2. Fill in any application name, homepage URL (e.g. `https://github.com/cipheroute/clowder-ssh`), and callback URL (e.g. `http://127.0.0.1/callback`, unused by Device Flow).
3. On the created OAuth App page, check **Enable Device Flow** and save.
4. Copy the public **Client ID** (starts with `Ov23...` — you do not need to generate a client secret).
5. Launch Clowder with `CLOWDER_GITHUB_OAUTH_CLIENT_ID` set:
   ```bash
   CLOWDER_GITHUB_OAUTH_CLIENT_ID=Ov23yourClientIdHere ./Clowder-*.AppImage
   ```
   Clowder requests only the `repo read:user` scopes needed to manage your private encrypted sync repositories and read collaborator permissions.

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
npm run pack:linux-x64   # Linux x64 (AppImage / tar.gz)
npm run pack:linux-arm64 # Linux arm64
npm run pack:mac         # macOS (DMG / ZIP)
npm run pack:win-x64     # Windows x64 (NSIS)
```

### Building the Self-Hosted Server (`server/`)

```bash
cd server
go test -race -count=1 ./...
CGO_ENABLED=0 go build -o clowder-server ./cmd/clowder-server
```

See [server/README.md](../server/README.md) for deployment flags, Caddy HTTPS setup, backup schedules, and `doctor` diagnostics.

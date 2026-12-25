# Contributing to Clowder

Thank you for contributing to **Clowder** (`cipheroute/clowder-ssh`) — a free, open-source, end-to-end encrypted SSH & SFTP client with 1-click GitHub and VPS team sync, forked from Netcatty (`GPL-3.0-or-later`).

## Code of Conduct

This repository follows the [Contributor Covenant Code of Conduct](./CODE_OF_CONDUCT.md).

---

## Ways to Contribute

- Report bugs or request features in [GitHub Issues](https://github.com/cipheroute/clowder-ssh/issues).
- Report security issues privately via [SECURITY.md](./SECURITY.md) — never in public issues.
- Submit pull requests with bug fixes, UI/UX refinements, sync or server improvements, translations, or additional automated tests.

---

## Development Setup

### Prerequisites

- **Node.js 22+** and `npm`
- **Go 1.24+** (when working in `server/`)
- Platform C++ build tools for native dependencies (see [docs/build-and-install.md](./docs/build-and-install.md))

```bash
git clone https://github.com/cipheroute/clowder-ssh.git
cd clowder-ssh
npm ci
npm run dev
```

---

## Running Checks & Automated Proof Suites

Before opening a pull request, run the relevant verification commands for your changes:

### Lint & Type Checks

```bash
npm run lint
```

### Unit, Component & Locale Parity Tests

```bash
# Full test suite
npm test

# Targeted Clowder locale parity tests (EN + RU)
node --test --import tsx application/i18n/locales/*.test.ts

# Targeted preload & tiling WM tests
node --test electron/tilingWm.test.cjs electron/preload/api.v2Bridges.test.cjs electron/preload/api.clowderServer.test.cjs
```

### Property-Based Invariant Proofs (`fast-check`)

```bash
node --test --import tsx domain/clowderInvariants.prop.test.ts
node --test electron/bridges/githubRepo/cryptoInvariants.prop.test.cjs electron/bridges/clowderServer/sshDeployInvariants.prop.test.cjs
```

### End-to-End Suites (Headless Electron & Go Server Sandbox)

```bash
# Build dist/ first for the Electron E2E suite
npm run build

# 3-profile headless Electron E2E (requires headless Wayland/weston or Xvfb on Linux)
node scripts/clowder-e2e-suite.mjs

# Real Go server + server/install.sh sandbox E2E
node scripts/clowder-e2e-vps.mjs
```

### Go Server Tests (`server/`)

```bash
cd server
go vet ./...
go test -race -count=1 ./...
bash -n install.sh
```

---

## Architecture Overview

- `domain/` — Pure data models, sync slicing/merge rules, GitHub repo contracts, and project registry invariants (no Electron/DOM side effects).
- `application/` — State hooks, sync orchestrators, i18n bundles (`application/i18n/locales/{en,ru}/`).
- `infrastructure/` — Storage adapters, cloud/GitHub/server sync services, configuration defaults.
- `electron/` — Main process, IPC bridges (`electron/bridges/`), preload API (`electron/preload/api.cjs`), window manager, Linux tiling WM & Secret Service integration.
- `components/` — React UI components (vault, terminal, SFTP, settings, 3-tier sync wizard, VPS deploy wizard, project views).
- `server/` — Optional self-hosted Go + SQLite `clowder-server` and `install.sh`.

### Guidelines

- Keep cryptographic keys, OAuth tokens, and session secrets strictly inside the Electron main process — never expose raw secrets over IPC to the renderer.
- Keep all new UI strings localized in both `en` and `ru` with identical `{placeholder}` names (`clowderV2Locales.test.ts` enforces 100% parity).
- Follow responsive wrapping rules in settings and dialogs (`min-w-0`, `[overflow-wrap:anywhere]`, `h-auto whitespace-normal`, `flex-wrap`).
- Follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`).

---

## License

By contributing to Clowder, you agree that your contributions will be licensed under the **GNU General Public License v3.0 or later** ([LICENSE](./LICENSE)).

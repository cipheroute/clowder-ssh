# Clowder Release Signing & Verification Policy

## Status

Clowder is a free, open-source community fork of Netcatty (`GPL-3.0-or-later`) maintained at [cipheroute/clowder-ssh](https://github.com/cipheroute/clowder-ssh).

### Desktop Application Releases (`Clowder`)

Desktop installers are currently **unsigned / ad-hoc signed community builds** produced transparently by GitHub Actions ([.github/workflows/clowder-build.yml](.github/workflows/clowder-build.yml)) with zero external signing secrets:

- **Windows (`x64` NSIS `.exe`):** Unsigned (no commercial Authenticode certificate). Windows Defender SmartScreen will warn on first launch (**More info → Run anyway**).
- **macOS (Apple Silicon `arm64` `.dmg` / `.zip`):** Ad-hoc signed (`codesign --force --deep --sign -`) and not notarized with an Apple Developer ID. Clear the Gatekeeper quarantine attribute (`xattr -cr /Applications/Clowder.app`) or right-click → **Open** on first launch.
- **Linux (`x64` `AppImage` / `.tar.gz`):** Unsigned community packages.

In-app automatic updates are disabled in Clowder. Every desktop release attaches SHA-256 checksum manifests (`SHA256SUMS-windows.txt`, `SHA256SUMS-mac.txt`, `SHA256SUMS-linux.txt`) generated in the CI build job so you can verify downloads before installing.

### Self-Hosted Server Releases (`clowder-server`)

Self-hosted `clowder-server` binaries are built reproducibly on GitHub Actions ([.github/workflows/clowder-server-build.yml](.github/workflows/clowder-server-build.yml)) and **cryptographically signed offline with Ed25519**:

- Each server release includes `SHA256SUMS` (covering `clowder-server-linux-amd64`, `clowder-server-linux-arm64`, `install.sh`, and `RELEASE`) accompanied by an Ed25519 detached signature (`SHA256SUMS.sig`).
- The pinned Ed25519 public verification key (base64 DER SubjectPublicKeyInfo) is embedded in both [server/install.sh](server/install.sh) (`RELEASE_PUBKEY`) and [server/internal/release/key.go](server/internal/release/key.go) (`publicKey`):
  ```text
  MCowBQYDK2VwAyEAU4wjGO9fVk+Dcp17adCxZW+cDzf7HOjr8QCEDLRw3z4=
  ```
  SHA-256 fingerprint (hex of DER SPKI): `1e8928dfe5982a6bbf0909ad9f1fd6fc152c77d2ba19099cc3db6c0a0a1d51ba`.
- During installation and updates, `server/install.sh` verifies `SHA256SUMS.sig` against the pinned public key using OpenSSL 3 (`pkeyutl -verify -rawin`) and verifies SHA-256 checksums of every downloaded artifact before execution. Automated tests enforce that `server/install.sh` and `server/internal/release/key.go` carry the exact same key.

## Source and Release Provenance

- Official source repository: [cipheroute/clowder-ssh](https://github.com/cipheroute/clowder-ssh)
- Official releases: [GitHub Releases](https://github.com/cipheroute/clowder-ssh/releases)
- Maintainer & release approver: [cipheroute](https://github.com/cipheroute)
- Bundled upstream `mosh-client` and `et` binaries are downloaded from pinned release tags and verified against their published `SHA256SUMS` during CI builds.

Changes to release workflows, signing policy, pinned verification keys, or artifact packaging require maintainer review before merge.

## Key Protection, Compromise, and Revocation

The `clowder-server` Ed25519 release signing private key is never stored in the repository or in GitHub Actions secrets; signing is performed offline by the maintainer using `server/scripts/release.sh`.

If a release artifact, workflow, maintainer account, or the `clowder-server` signing key is suspected of compromise:

1. Release publishing stops immediately.
2. Affected releases are flagged or pulled and a public notice is posted via [GitHub Security Advisories](https://github.com/cipheroute/clowder-ssh/security/advisories).
3. For `clowder-server`, a replacement Ed25519 key pair is generated (`server/scripts/release.sh keygen`) and rotated simultaneously in `server/install.sh` and `server/internal/release/key.go`.

## Related Policies

- [Clowder Security Policy](SECURITY.md)
- [Clowder Privacy Policy](PRIVACY.md)
- [Build & Installation Guide](docs/build-and-install.md)

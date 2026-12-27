package release

// publicKey is the release key: base64 of the Ed25519 public key in DER
// SubjectPublicKeyInfo form (60 characters, "MCowBQYDK2VwAyEA…"). Empty: no
// key yet — nothing verifies, install.sh asks for --sha256.
//
// server/scripts/release.sh keygen writes it here and into install.sh
// (RELEASE_PUBKEY); TestInstallShCarriesTheSameKey keeps the two equal.
// Tests build programs with their own key: -ldflags "-X …/release.publicKey=…".
var publicKey = "MCowBQYDK2VwAyEAU4wjGO9fVk+Dcp17adCxZW+cDzf7HOjr8QCEDLRw3z4="

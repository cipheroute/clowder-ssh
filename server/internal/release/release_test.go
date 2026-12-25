package release

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// testKey makes a key pair and installs its public half as the release key
// for the duration of the test.
func testKey(t *testing.T) ed25519.PrivateKey {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	old := publicKey
	publicKey = base64.StdEncoding.EncodeToString(der)
	t.Cleanup(func() { publicKey = old })
	return priv
}

func sums(files map[string][]byte) []byte {
	var b strings.Builder
	for name, data := range files {
		h := sha256.Sum256(data)
		b.WriteString(hex.EncodeToString(h[:]) + "  " + name + "\n")
	}
	return []byte(b.String())
}

func TestVerifySums(t *testing.T) {
	priv := testKey(t)
	s := sums(map[string][]byte{"clowder-server-linux-amd64": []byte("program")})
	sig := ed25519.Sign(priv, s)
	if err := VerifySums(s, sig); err != nil {
		t.Fatalf("good signature: %v", err)
	}
	bad := append([]byte{}, s...)
	bad[0] ^= 1
	if err := VerifySums(bad, sig); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("changed SHA256SUMS: %v", err)
	}
	if err := VerifySums(s, sig[:63]); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("short signature: %v", err)
	}
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	if err := VerifySums(s, ed25519.Sign(other, s)); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("signed by another key: %v", err)
	}
}

func TestNoKeyYet(t *testing.T) {
	old := publicKey
	publicKey = ""
	defer func() { publicKey = old }()
	if _, err := PublicKey(); !errors.Is(err, ErrNoKey) {
		t.Fatalf("PublicKey without a key: %v", err)
	}
	if err := VerifySums([]byte("x"), make([]byte, 64)); !errors.Is(err, ErrNoKey) {
		t.Fatalf("VerifySums without a key: %v", err)
	}
}

func TestPublicKeyRejectsOtherKeyTypes(t *testing.T) {
	old := publicKey
	defer func() { publicKey = old }()
	for _, k := range []string{"not base64!", base64.StdEncoding.EncodeToString([]byte("short")),
		// An X25519 SPKI: right length, wrong algorithm.
		"MCowBQYDK2VuAyEA" + base64.StdEncoding.EncodeToString(make([]byte, 32))[:44]} {
		publicKey = k
		if _, err := PublicKey(); err == nil || errors.Is(err, ErrNoKey) {
			t.Fatalf("key %q accepted: %v", k, err)
		}
	}
}

func TestFileSum(t *testing.T) {
	data := []byte("program")
	s := string(sums(map[string][]byte{"clowder-server-linux-amd64": data, "install.sh": []byte("script")}))
	if err := CheckFile([]byte(s), "clowder-server-linux-amd64", data); err != nil {
		t.Fatalf("matching file: %v", err)
	}
	if err := CheckFile([]byte(s), "clowder-server-linux-amd64", []byte("other")); !errors.Is(err, ErrSumMismatch) {
		t.Fatalf("changed file: %v", err)
	}
	if err := CheckFile([]byte(s), "clowder-server-linux-arm64", data); !errors.Is(err, ErrNotListed) {
		t.Fatalf("unlisted file: %v", err)
	}
	// "sha256sum -b" marks binary mode with "*"; a name inside another
	// name or a second line for the same name is not accepted.
	h := sha256.Sum256(data)
	star := hex.EncodeToString(h[:]) + " *clowder-server-linux-amd64\n"
	if err := CheckFile([]byte(star), "clowder-server-linux-amd64", data); err != nil {
		t.Fatalf("binary-mode line: %v", err)
	}
	if err := CheckFile([]byte(star+star), "clowder-server-linux-amd64", data); !errors.Is(err, ErrNotListed) {
		t.Fatalf("two lines for one name: %v", err)
	}
	if err := CheckFile([]byte(hex.EncodeToString(h[:])+"  x/clowder-server-linux-amd64\n"), "clowder-server-linux-amd64", data); !errors.Is(err, ErrNotListed) {
		t.Fatalf("name in a path: %v", err)
	}
}

func TestFingerprint(t *testing.T) {
	testKey(t)
	fp, err := Fingerprint()
	if err != nil {
		t.Fatal(err)
	}
	der, _ := base64.StdEncoding.DecodeString(publicKey)
	h := sha256.Sum256(der)
	if want := hex.EncodeToString(h[:]); fp != want {
		t.Fatalf("fingerprint %s, want %s", fp, want)
	}
}

// The signature openssl makes (pkeyutl -sign -rawin, what release.sh
// uses) is what VerifySums checks, and the other way round.
func TestOpenSSLInterop(t *testing.T) {
	openssl := openssl3(t)
	dir := t.TempDir()
	key := filepath.Join(dir, "key.pem")
	run(t, openssl, "genpkey", "-algorithm", "ed25519", "-out", key)
	der := run(t, openssl, "pkey", "-in", key, "-pubout", "-outform", "DER")
	old := publicKey
	publicKey = base64.StdEncoding.EncodeToString([]byte(der))
	defer func() { publicKey = old }()

	s := sums(map[string][]byte{"install.sh": []byte("script")})
	os.WriteFile(filepath.Join(dir, "SHA256SUMS"), s, 0o644)
	run(t, openssl, "pkeyutl", "-sign", "-rawin", "-inkey", key, "-in", filepath.Join(dir, "SHA256SUMS"), "-out", filepath.Join(dir, "SHA256SUMS.sig"))
	sig, _ := os.ReadFile(filepath.Join(dir, "SHA256SUMS.sig"))
	if err := VerifySums(s, sig); err != nil {
		t.Fatalf("openssl signature: %v", err)
	}

	privDER := run(t, openssl, "pkey", "-in", key, "-outform", "DER")
	k, err := x509.ParsePKCS8PrivateKey([]byte(privDER))
	if err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(dir, "go.sig"), ed25519.Sign(k.(ed25519.PrivateKey), s), 0o644)
	os.WriteFile(filepath.Join(dir, "pub.pem"), []byte(PEM()), 0o644)
	run(t, openssl, "pkeyutl", "-verify", "-pubin", "-inkey", filepath.Join(dir, "pub.pem"), "-rawin",
		"-in", filepath.Join(dir, "SHA256SUMS"), "-sigfile", filepath.Join(dir, "go.sig"))
}

// openssl3 finds an OpenSSL 3 (pkeyutl -rawin); LibreSSL and 1.1 are skipped.
func openssl3(t *testing.T) string {
	t.Helper()
	for _, p := range []string{"openssl", "/opt/homebrew/opt/openssl@3/bin/openssl", "/usr/local/opt/openssl@3/bin/openssl"} {
		path, err := exec.LookPath(p)
		if err != nil {
			continue
		}
		out, err := exec.Command(path, "version").Output()
		if err == nil && regexp.MustCompile(`^OpenSSL [3-9]\.`).Match(out) {
			return path
		}
	}
	t.Skip("no OpenSSL 3 here")
	return ""
}

func run(t *testing.T, name string, args ...string) string {
	t.Helper()
	out, err := exec.Command(name, args...).Output()
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			t.Fatalf("%s %v: %v: %s", name, args, err, ee.Stderr)
		}
		t.Fatal(err)
	}
	return string(out)
}

// install.sh and the program trust the same key (release.sh keygen writes
// both).
func TestInstallShCarriesTheSameKey(t *testing.T) {
	src, err := os.ReadFile("../../install.sh")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?m)^RELEASE_PUBKEY="([A-Za-z0-9+/=]*)"`).FindSubmatch(src)
	if m == nil {
		t.Fatal(`install.sh has no RELEASE_PUBKEY="…" line`)
	}
	if string(m[1]) != publicKey {
		t.Fatalf("install.sh trusts %q, the program %q", m[1], publicKey)
	}
}

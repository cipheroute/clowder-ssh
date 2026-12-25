package installtest

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
)

// Release signing (docs/clowder/server-design.md 8.2 п. 3): install.sh
// downloads SHA256SUMS and SHA256SUMS.sig and checks the signature with
// openssl before anything from the release runs.

type releaseKey struct {
	b64  string // base64 DER SPKI, as in install.sh and the program
	priv ed25519.PrivateKey
}

func newReleaseKey(t *testing.T) releaseKey {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKIXPublicKey(pub)
	return releaseKey{b64: base64.StdEncoding.EncodeToString(der), priv: priv}
}

// needOpenSSL3 skips where install.sh cannot verify (no OpenSSL 3 first in PATH).
func needOpenSSL3(t *testing.T) {
	t.Helper()
	out, err := exec.Command("openssl", "version").Output()
	if err != nil || !regexp.MustCompile(`^OpenSSL [3-9]\.`).Match(out) {
		t.Skipf("install.sh needs OpenSSL 3 in PATH (found %q)", strings.TrimSpace(string(out)))
	}
}

// scriptWithKey is a copy of install.sh that trusts key.
func scriptWithKey(t *testing.T, key string) string {
	t.Helper()
	src, err := os.ReadFile("../../install.sh")
	if err != nil {
		t.Fatal(err)
	}
	re := regexp.MustCompile(`(?m)^RELEASE_PUBKEY="[A-Za-z0-9+/=]*"`)
	if !re.Match(src) {
		t.Fatal(`install.sh has no RELEASE_PUBKEY="…" line`)
	}
	out := re.ReplaceAll(src, []byte(`RELEASE_PUBKEY="`+key+`"`))
	path := filepath.Join(t.TempDir(), "install.sh")
	if err := os.WriteFile(path, out, 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

var (
	keyedMu     sync.Mutex
	keyedBuilds = map[string]string{}
)

// buildWithKey builds clowder-server VERSION that trusts key.
func buildWithKey(t *testing.T, version, key string) string {
	t.Helper()
	builds(t) // the shared build dir
	keyedMu.Lock()
	defer keyedMu.Unlock()
	id := version + "|" + key
	if p, ok := keyedBuilds[id]; ok {
		return p
	}
	sum := sha256.Sum256([]byte(id))
	out := filepath.Join(buildDir, "clowder-server-"+version+"-"+hex.EncodeToString(sum[:4]))
	ldflags := "-X main.version=" + version + " -X github.com/cipheroute/clowder-ssh/server/internal/release.publicKey=" + key
	if b, err := exec.Command("go", "build", "-ldflags", ldflags, "-o", out, "../../cmd/clowder-server").CombinedOutput(); err != nil {
		t.Fatalf("go build: %v: %s", err, b)
	}
	keyedBuilds[id] = out
	return out
}

// release is a release folder served over HTTP.
type release struct {
	files map[string][]byte
	url   string
}

const releaseName = "clowder-server-linux-amd64" // the sandbox dpkg says amd64

// serveRelease publishes program as a release (releaseFiles).
func serveRelease(t *testing.T, program []byte, listed []byte, signer ed25519.PrivateKey) *release {
	t.Helper()
	files := releaseFiles(t, program, listed, signer)
	return &release{files: files, url: serveFiles(t, files)}
}

// releaseFiles: program, install.sh, SHA256SUMS over listed (the program's
// real bytes unless listed overrides them), signed by signer (nil: no
// signature).
func releaseFiles(t *testing.T, program []byte, listed []byte, signer ed25519.PrivateKey) map[string][]byte {
	t.Helper()
	if listed == nil {
		listed = program
	}
	h := sha256.Sum256(listed)
	script, _ := os.ReadFile("../../install.sh")
	hs := sha256.Sum256(script)
	rel := []byte("version=" + programVersion(t, program) + "\ncommit=test\n")
	hr := sha256.Sum256(rel)
	sums := []byte(hex.EncodeToString(h[:]) + "  " + releaseName + "\n" + hex.EncodeToString(hs[:]) + "  install.sh\n" +
		hex.EncodeToString(hr[:]) + "  RELEASE\n")
	files := map[string][]byte{releaseName: program, "install.sh": script, "RELEASE": rel, "SHA256SUMS": sums}
	if signer != nil {
		files["SHA256SUMS.sig"] = ed25519.Sign(signer, sums)
	}
	return files
}

// programVersion runs a release program for its "version" (a marker
// program is not run: it would leave its marker).
func programVersion(t *testing.T, program []byte) string {
	t.Helper()
	if strings.HasPrefix(string(program), "#!/bin/sh") {
		return "9.9.9"
	}
	path := filepath.Join(t.TempDir(), "prog")
	os.WriteFile(path, program, 0o755)
	out, err := exec.Command(path, "version").Output()
	if err != nil {
		t.Fatalf("version: %v", err)
	}
	return strings.TrimSpace(string(out))
}

// serveFiles serves files as a release folder; files must not change after.
func serveFiles(t *testing.T, files map[string][]byte) string {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if b, ok := files[filepath.Base(req.URL.Path)]; ok {
			w.Write(b)
			return
		}
		http.NotFound(w, req)
	}))
	t.Cleanup(srv.Close)
	// Named like a GitHub release: server-v<the version RELEASE names>.
	tag := "release"
	for _, line := range strings.Split(string(files["RELEASE"]), "\n") {
		if v, ok := strings.CutPrefix(line, "version="); ok {
			tag = "server-v" + v
		}
	}
	return srv.URL + "/" + tag
}

var plainHTTP = []string{"CLOWDER_INSTALL_RELEASE_PROTO==http"}

func readFile(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// markerProgram is a "release" that leaves a file when it is run at all.
func markerProgram(marker string) []byte {
	return []byte("#!/bin/sh\ntouch " + marker + "\necho 9.9.9\n")
}

// A signed release updates without --sha256; the summary names the key.
func TestSignedReleaseUpdates(t *testing.T) {
	needOpenSSL3(t)
	sb := newSandbox(t)
	key := newReleaseKey(t)
	sb.script = scriptWithKey(t, key.b64)
	rel := serveRelease(t, readFile(t, buildWithKey(t, "0.1.2", key.b64)), nil, key.priv)
	out, code := sb.install(plainHTTP, "update", "--release-url", rel.url)
	if code != 0 {
		t.Fatalf("update from a signed release: exit %d\n%s", code, out)
	}
	if !strings.Contains(out, "Подпись SHA256SUMS верна") || sb.info()["version"] != "0.1.2" {
		t.Fatalf("update output / version:\n%s\n%v", out, sb.info())
	}
}

// Nothing from a release runs unless SHA256SUMS is signed by the key in
// install.sh and lists exactly the downloaded program.
func TestBadReleasesNeverRun(t *testing.T) {
	needOpenSSL3(t)
	sb := newSandbox(t)
	key, other := newReleaseKey(t), newReleaseKey(t)
	sb.script = scriptWithKey(t, key.b64)
	marker := filepath.Join(sb.root, "release-ran")
	fake := markerProgram(marker)
	good := readFile(t, buildWithKey(t, "0.1.2", key.b64))
	fakeSum := sha256.Sum256(fake)
	cases := []struct {
		name string
		rel  *release
		args []string
	}{
		{"program differs from SHA256SUMS", serveRelease(t, fake, good, key.priv), nil},
		{"signed by another key", serveRelease(t, fake, nil, other.priv), nil},
		// A bad signature is tampering: a matching --sha256 does not excuse it.
		{"signed by another key, with --sha256", serveRelease(t, fake, nil, other.priv), []string{"--sha256", hex.EncodeToString(fakeSum[:])}},
		{"not signed", serveRelease(t, fake, nil, nil), nil},
	}
	for _, c := range cases {
		out, code := sb.install(plainHTTP, append([]string{"update", "--release-url", c.rel.url}, c.args...)...)
		if code == 0 || fileExists(marker) {
			t.Fatalf("%s: the release was accepted or run (exit %d)\n%s", c.name, code, out)
		}
		if v := sb.info()["version"]; v != "0.1.1" {
			t.Fatalf("%s: version %v after a refused update", c.name, v)
		}
	}
	// A truncated signature file is a bad signature too.
	files := releaseFiles(t, fake, nil, key.priv)
	files["SHA256SUMS.sig"] = files["SHA256SUMS.sig"][:40]
	if out, code := sb.install(plainHTTP, "update", "--release-url", serveFiles(t, files)); code == 0 || fileExists(marker) {
		t.Fatalf("truncated signature accepted (exit %d)\n%s", code, out)
	}
}

// The installed program checks with its own key as well: run with an
// install.sh that trusts another key (after a key change, or a script from
// elsewhere), it refuses a release that key signed. (A script written by an
// attacker would simply skip the check: hence updates run the verified copy
// /opt/clowder/install.sh, TestUpdateKeepsTheVerifiedScript.)
func TestInstalledProgramKeepsTheKey(t *testing.T) {
	needOpenSSL3(t)
	sb := newSandbox(t)
	key, attacker := newReleaseKey(t), newReleaseKey(t)
	// The installed 0.1.1 trusts key.
	sb.systemctl("stop", "clowder-server")
	copyFile(t, buildWithKey(t, "0.1.1", key.b64), filepath.Join(sb.root, "opt/clowder/bin/clowder-server"))
	sb.systemctl("start", "clowder-server")
	sb.waitUp()

	marker := filepath.Join(sb.root, "release-ran")
	sb.script = scriptWithKey(t, attacker.b64)
	evil := serveRelease(t, markerProgram(marker), nil, attacker.priv)
	out, code := sb.install(plainHTTP, "update", "--release-url", evil.url)
	if code == 0 || fileExists(marker) {
		t.Fatalf("a release signed by another key was accepted by a swapped install.sh (exit %d)\n%s", code, out)
	}
	if !strings.Contains(out, "установленная программа") {
		t.Fatalf("refusal does not say who refused:\n%s", out)
	}

	sb.script = scriptWithKey(t, key.b64)
	rel := serveRelease(t, readFile(t, buildWithKey(t, "0.1.2", key.b64)), nil, key.priv)
	out, code = sb.install(plainHTTP, "update", "--release-url", rel.url)
	if code != 0 || !strings.Contains(out, "признана и установленной программой") {
		t.Fatalf("a properly signed release: exit %d\n%s", code, out)
	}
}

// With no key in install.sh (before release.sh keygen) a signature cannot
// be checked: --release-url still needs --sha256, refused before any change.
func TestNoKeyInScriptNeedsSha256(t *testing.T) {
	sb := newSandbox(t)
	sb.script = scriptWithKey(t, "")
	marker := filepath.Join(sb.root, "release-ran")
	key := newReleaseKey(t)
	rel := serveRelease(t, markerProgram(marker), nil, key.priv)
	if out, code := sb.install(plainHTTP, "update", "--release-url", rel.url); code == 0 || fileExists(marker) || !strings.Contains(out, "--sha256") {
		t.Fatalf("no key, no --sha256: exit %d\n%s", code, out)
	}
}

// A fresh install from a signed release.
func TestInstallFromSignedRelease(t *testing.T) {
	needOpenSSL3(t)
	es := newEmptySandbox(t)
	key := newReleaseKey(t)
	es.script = scriptWithKey(t, key.b64)
	rel := serveRelease(t, readFile(t, buildWithKey(t, "0.1.2", key.b64)), nil, key.priv)
	out, code := es.install(plainHTTP, "install", "--domain", es.domain, "--release-url", rel.url,
		"--setup-code-file", es.path("root-setup-code.txt"))
	if code != 0 {
		t.Fatalf("install from a signed release: exit %d\n%s", code, out)
	}
	if !strings.Contains(out, "Подпись SHA256SUMS верна") {
		t.Fatalf("install output:\n%s", out)
	}
	es.waitUp()
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// The release's install.sh is checked against the signed SHA256SUMS too
// and kept as /opt/clowder/install.sh: later updates run that verified copy
// instead of a freshly downloaded script, which would be trusted blindly.
func TestUpdateKeepsTheVerifiedScript(t *testing.T) {
	needOpenSSL3(t)
	sb := newSandbox(t)
	key := newReleaseKey(t)
	sb.script = scriptWithKey(t, key.b64)
	files := releaseFiles(t, readFile(t, buildWithKey(t, "0.1.2", key.b64)), nil, key.priv)
	out, code := sb.install(plainHTTP, "update", "--release-url", serveFiles(t, files))
	if code != 0 {
		t.Fatalf("update: exit %d\n%s", code, out)
	}
	if kept := readFile(t, filepath.Join(sb.root, "opt/clowder/install.sh")); string(kept) != string(files["install.sh"]) {
		t.Fatal("/opt/clowder/install.sh is not the release's verified install.sh")
	}

	// A release whose install.sh differs from the signed SHA256SUMS is refused.
	sb2 := newSandbox(t)
	sb2.script = scriptWithKey(t, key.b64)
	marker := filepath.Join(sb2.root, "release-ran")
	bad := releaseFiles(t, markerProgram(marker), nil, key.priv)
	bad["install.sh"] = append(append([]byte{}, bad["install.sh"]...), "\necho swapped\n"...)
	if out, code := sb2.install(plainHTTP, "update", "--release-url", serveFiles(t, bad)); code == 0 || fileExists(marker) {
		t.Fatalf("a release with a changed install.sh was accepted (exit %d)\n%s", code, out)
	}
}

// A genuine older release served as an update (or under another tag) is a
// downgrade: refused unless asked for; RELEASE must name the program's version.
func TestSignedDowngradeRefused(t *testing.T) {
	needOpenSSL3(t)
	sb := newSandbox(t)
	key := newReleaseKey(t)
	sb.script = scriptWithKey(t, key.b64)
	sb.systemctl("stop", "clowder-server")
	copyFile(t, buildWithKey(t, "0.1.2", key.b64), filepath.Join(sb.root, "opt/clowder/bin/clowder-server"))
	sb.systemctl("start", "clowder-server")
	sb.waitUp()

	older := releaseFiles(t, readFile(t, buildWithKey(t, "0.1.1", key.b64)), nil, key.priv)
	url := serveFiles(t, older)
	if out, code := sb.install(plainHTTP, "update", "--release-url", url); code == 0 || sb.info()["version"] != "0.1.2" {
		t.Fatalf("downgrade accepted (exit %d)\n%s", code, out)
	}
	if out, code := sb.install(plainHTTP, "update", "--release-url", url, "--allow-downgrade"); code != 0 || sb.info()["version"] != "0.1.1" {
		t.Fatalf("--allow-downgrade: exit %d\n%s", code, out)
	}

	// RELEASE says 0.1.9, the program says 0.1.3: refused.
	lying := releaseFiles(t, readFile(t, buildWithKey(t, "0.1.3", key.b64)), nil, nil)
	lying["RELEASE"] = []byte("version=0.1.9\ncommit=x\n")
	resignWith(t, lying, key.priv)
	if out, code := sb.install(plainHTTP, "update", "--release-url", serveFiles(t, lying)); code == 0 || !strings.Contains(out, "RELEASE") {
		t.Fatalf("RELEASE / program version mismatch accepted (exit %d)\n%s", code, out)
	}
}

// resignWith rebuilds SHA256SUMS over the release files and signs it.
func resignWith(t *testing.T, files map[string][]byte, priv ed25519.PrivateKey) {
	t.Helper()
	var b strings.Builder
	for _, name := range []string{releaseName, "install.sh", "RELEASE"} {
		if f, ok := files[name]; ok {
			h := sha256.Sum256(f)
			b.WriteString(hex.EncodeToString(h[:]) + "  " + name + "\n")
		}
	}
	files["SHA256SUMS"] = []byte(b.String())
	files["SHA256SUMS.sig"] = ed25519.Sign(priv, files["SHA256SUMS"])
}

// staleScript: install.sh as an older copy would be — it writes an old line
// into the serve unit (the key file of 0.2.2–0.2.4 instead of its folder).
func staleScript(t *testing.T, src string) string {
	t.Helper()
	b := readFile(t, src)
	old := []byte(`InaccessiblePaths=-${S3_DIR}`)
	if !strings.Contains(string(b), string(old)) {
		t.Fatal("install.sh has no InaccessiblePaths=-${S3_DIR} line")
	}
	out := strings.Replace(string(b), string(old), `InaccessiblePaths=-${ETC}/s3.env`, 1)
	path := filepath.Join(t.TempDir(), "install.sh")
	if err := os.WriteFile(path, []byte(out), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func (sb *sandbox) serveUnit() string {
	return string(readFile(sb.t, filepath.Join(sb.root, "etc/systemd/system/clowder-server.service")))
}

// noHandoffLeft: nothing is left in the TMPDIR the update ran with.
func noHandoffLeft(t *testing.T, tmp, out string) {
	t.Helper()
	entries, _ := os.ReadDir(tmp)
	for _, e := range entries {
		t.Errorf("left in TMPDIR: %s\n%s", e.Name(), out)
	}
}

// R2-11: --binary with --script: the install.sh the operator checked does
// the update itself (units, wrapper) and becomes the kept copy, also when
// an older copy runs.
func TestUpdateWithScriptRunsTheCheckedScript(t *testing.T) {
	sb := newSandbox(t)
	kept := filepath.Join(sb.root, "opt/clowder/install.sh")
	copyFile(t, staleScript(t, "../../install.sh"), kept)
	sb.script = kept
	newScript, _ := filepath.Abs("../../install.sh")
	tmp := t.TempDir()
	out := mustInstall(t, sb, []string{"TMPDIR=" + tmp}, "update", "--binary", sb.v012, "--script", newScript)
	if unit := sb.serveUnit(); strings.Contains(unit, "s3.env") || !strings.Contains(unit, "InaccessiblePaths=-"+filepath.Join(sb.root, "etc/clowder/s3")+"\n") {
		t.Errorf("the serve unit was written by the old copy:\n%s\n%s", unit, out)
	}
	if string(readFile(t, kept)) != string(readFile(t, newScript)) {
		t.Errorf("the kept copy is not the checked install.sh\n%s", out)
	}
	if sb.info()["version"] != "0.1.2" {
		t.Errorf("version after update: %v\n%s", sb.info()["version"], out)
	}
	noHandoffLeft(t, tmp, out)
}

// R2-11: --release-url: the release's verified install.sh writes the units
// in the same run, not one update later.
func TestUpdateFromReleaseRunsTheReleaseScript(t *testing.T) {
	needOpenSSL3(t)
	sb := newSandbox(t)
	key := newReleaseKey(t)
	fresh := scriptWithKey(t, key.b64)
	sb.script = staleScript(t, fresh)
	files := releaseFiles(t, readFile(t, buildWithKey(t, "0.1.2", key.b64)), nil, nil)
	files["install.sh"] = readFile(t, fresh)
	resignWith(t, files, key.priv)
	tmp := t.TempDir()
	out := mustInstall(t, sb, append([]string{"TMPDIR=" + tmp}, plainHTTP...), "update", "--release-url", serveFiles(t, files))
	if unit := sb.serveUnit(); strings.Contains(unit, "s3.env") {
		t.Errorf("the serve unit was written by the running (old) script:\n%s\n%s", unit, out)
	}
	if sb.info()["version"] != "0.1.2" {
		t.Errorf("version after update: %v\n%s", sb.info()["version"], out)
	}
	noHandoffLeft(t, tmp, out)
}

// variant: install.sh with one line replaced (a script as an older release had it).
func variant(t *testing.T, src, old, repl string) []byte {
	t.Helper()
	b := string(readFile(t, src))
	if !strings.Contains(b, old) {
		t.Fatalf("install.sh has no %q", old)
	}
	return []byte(strings.Replace(b, old, repl, 1))
}

// Review of the R2 fixes, S6: the release's script may be older than the
// running copy. The handoff folder goes even when that script knows nothing
// about it, and the running copy refuses a downgrade itself (the older
// script might not).
func TestHandoffToAnOlderScript(t *testing.T) {
	needOpenSSL3(t)
	key := newReleaseKey(t)

	// A release script that does not clean the handoff folder.
	sb := newSandbox(t)
	sb.script = scriptWithKey(t, key.b64)
	files := releaseFiles(t, readFile(t, buildWithKey(t, "0.1.2", key.b64)), nil, nil)
	files["install.sh"] = variant(t, sb.script, `HANDOFF="${CLOWDER_INSTALL_HANDOFF:-}"`, `HANDOFF=""`)
	resignWith(t, files, key.priv)
	tmp := t.TempDir()
	out := mustInstall(t, sb, append([]string{"TMPDIR=" + tmp}, plainHTTP...), "update", "--release-url", serveFiles(t, files))
	noHandoffLeft(t, tmp, out)

	// An older release whose script has no downgrade check: refused here.
	sb2 := newSandbox(t)
	sb2.script = scriptWithKey(t, key.b64)
	sb2.replaceProgram("opt/clowder/bin/clowder-server", buildWithKey(t, "0.1.2", key.b64))
	older := releaseFiles(t, readFile(t, buildWithKey(t, "0.1.1", key.b64)), nil, nil)
	older["install.sh"] = variant(t, sb2.script, `if version_lt "$NEW_VERSION" "$old_version" && ((allow_downgrade == 0)); then`, `if false; then`)
	resignWith(t, older, key.priv)
	if out, code := sb2.install(plainHTTP, "update", "--release-url", serveFiles(t, older)); code == 0 || sb2.info()["version"] != "0.1.2" {
		t.Fatalf("a downgrade went through the older script (exit %d)\n%s", code, out)
	}
}

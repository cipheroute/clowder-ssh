package installtest

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// server/scripts/release.sh runs on the owner's Mac. The tests run it on a
// copy of the server tree, so the real install.sh and key.go stay as they are.

const testPass = "pass:test-only-passphrase"

type releaseTree struct {
	t       *testing.T
	root    string // copy of server/
	key     string // private key file
	version string // in RELEASE of dist folders
}

func newReleaseTree(t *testing.T) *releaseTree {
	t.Helper()
	needOpenSSL3(t)
	root := filepath.Join(t.TempDir(), "server")
	for _, f := range []string{"scripts/release.sh", "install.sh", "internal/release/key.go"} {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(root, f)), 0o755); err != nil {
			t.Fatal(err)
		}
		b := readFile(t, filepath.Join("../..", f))
		if f == "install.sh" || f == "internal/release/key.go" {
			// Start from "no key yet" whatever the repository holds.
			b = regexp.MustCompile(`(?m)^(RELEASE_PUBKEY=|var publicKey = )"[A-Za-z0-9+/=]*"`).ReplaceAll(b, []byte(`$1""`))
		}
		if err := os.WriteFile(filepath.Join(root, f), b, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return &releaseTree{t: t, root: root, key: filepath.Join(t.TempDir(), "keys", "signing-key.pem"), version: "0.2.0"}
}

func (rt *releaseTree) run(args ...string) (string, int) {
	rt.t.Helper()
	c := exec.Command("bash", append([]string{filepath.Join(rt.root, "scripts/release.sh")}, args...)...)
	c.Env = append(os.Environ(), "HOME="+rt.t.TempDir())
	c.Stdin = strings.NewReader("")
	detachTTY(c)
	out, err := c.CombinedOutput()
	code := 0
	if ee, ok := err.(*exec.ExitError); ok {
		code = ee.ExitCode()
	} else if err != nil {
		rt.t.Fatal(err)
	}
	return string(out), code
}

func (rt *releaseTree) mustRun(args ...string) string {
	rt.t.Helper()
	out, code := rt.run(args...)
	if code != 0 {
		rt.t.Fatalf("release.sh %v: exit %d\n%s", args, code, out)
	}
	return out
}

func keyIn(t *testing.T, path string) string {
	t.Helper()
	m := regexp.MustCompile(`(?m)^(?:RELEASE_PUBKEY=|var publicKey = )"([A-Za-z0-9+/=]*)"`).FindSubmatch(readFile(t, path))
	if m == nil {
		t.Fatalf("no key line in %s", path)
	}
	return string(m[1])
}

func (rt *releaseTree) repoKey() string {
	a, b := keyIn(rt.t, filepath.Join(rt.root, "install.sh")), keyIn(rt.t, filepath.Join(rt.root, "internal/release/key.go"))
	if a != b {
		rt.t.Fatalf("install.sh %q and key.go %q differ", a, b)
	}
	return a
}

// dist makes a release folder like "make dist" with programs that carry key.
func (rt *releaseTree) dist(programs map[string][]byte) string {
	rt.t.Helper()
	dir := filepath.Join(rt.t.TempDir(), "dist")
	os.MkdirAll(dir, 0o755)
	files := map[string][]byte{
		"install.sh": readFile(rt.t, filepath.Join(rt.root, "install.sh")),
		"RELEASE":    []byte("version=" + rt.version + "\ncommit=0123456789abcdef0123456789abcdef01234567\n"),
	}
	for name, b := range programs {
		files[name] = b
	}
	var sums strings.Builder
	for _, name := range []string{"clowder-server-linux-amd64", "clowder-server-linux-arm64", "install.sh", "RELEASE"} {
		os.WriteFile(filepath.Join(dir, name), files[name], 0o755)
		h := sha256.Sum256(files[name])
		sums.WriteString(hex.EncodeToString(h[:]) + "  " + name + "\n")
	}
	os.WriteFile(filepath.Join(dir, "SHA256SUMS"), []byte(sums.String()), 0o644)
	return dir
}

func fakePrograms(key string) map[string][]byte {
	return map[string][]byte{
		"clowder-server-linux-amd64": []byte("ELF amd64 …" + key + "…"),
		"clowder-server-linux-arm64": []byte("ELF arm64 …" + key + "…"),
	}
}

func TestReleaseKeygen(t *testing.T) {
	rt := newReleaseTree(t)
	out := rt.mustRun("keygen", "--key", rt.key, "--pass", testPass)
	key := rt.repoKey()
	der, _ := base64.StdEncoding.DecodeString(key)
	fp := sha256.Sum256(der)
	if !regexp.MustCompile(`^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$`).MatchString(key) || !strings.Contains(out, hex.EncodeToString(fp[:])) {
		t.Fatalf("key %q after keygen:\n%s", key, out)
	}
	fi, err := os.Stat(rt.key)
	if err != nil || fi.Mode().Perm() != 0o600 || !strings.Contains(string(readFile(t, rt.key)), "ENCRYPTED PRIVATE KEY") {
		t.Fatalf("private key file: %v %v", fi, err)
	}
	// The passphrase is stretched with 600000 PBKDF2 rounds (0x0927C0).
	if asn, err := exec.Command("openssl", "asn1parse", "-in", rt.key).CombinedOutput(); err != nil || !strings.Contains(string(asn), ":0927C0") {
		t.Fatalf("key KDF: %v\n%s", err, asn)
	}
	// The private key never reaches the tree or the output.
	if strings.Contains(out, "PRIVATE") {
		t.Fatalf("keygen printed the private key:\n%s", out)
	}

	// A second key needs --replace (installed servers would refuse it).
	other := filepath.Join(filepath.Dir(rt.key), "other.pem")
	if out, code := rt.run("keygen", "--key", other, "--pass", testPass); code == 0 || rt.repoKey() != key {
		t.Fatalf("second keygen without --replace: exit %d\n%s", code, out)
	}
	// An existing key file is never overwritten.
	if out, code := rt.run("keygen", "--key", rt.key, "--pass", testPass, "--replace"); code == 0 {
		t.Fatalf("keygen over an existing key file: exit %d\n%s", code, out)
	}
	rt.mustRun("keygen", "--key", other, "--pass", testPass, "--replace")
	if rt.repoKey() == key {
		t.Fatal("--replace kept the old key")
	}
}

// A keygen that fails (here: a bad passphrase argument) leaves no key
// file behind, so it can simply be run again.
func TestReleaseKeygenFailureLeavesNothing(t *testing.T) {
	rt := newReleaseTree(t)
	// No terminal and nothing on stdin: the passphrase cannot be read (as
	// when the prompt is interrupted). openssl has already created -out.
	for _, args := range [][]string{{"--pass", "not-an-openssl-pass-form"}, nil} {
		if out, code := rt.run(append([]string{"keygen", "--key", rt.key}, args...)...); code == 0 {
			t.Fatalf("keygen %v: exit 0\n%s", args, out)
		}
		if left, _ := filepath.Glob(rt.key + "*"); len(left) != 0 || rt.repoKey() != "" {
			t.Fatalf("a failed keygen %v left %v, repository key %q", args, left, rt.repoKey())
		}
	}
	rt.mustRun("keygen", "--key", rt.key, "--pass", testPass)
}

func TestReleaseSignChecksEverything(t *testing.T) {
	rt := newReleaseTree(t)
	rt.mustRun("keygen", "--key", rt.key, "--pass", testPass)
	key := rt.repoKey()
	sign := func(dir string, extra ...string) (string, int) {
		return rt.run(append([]string{"sign", "--dir", dir, "--key", rt.key, "--passin", testPass, "--yes"}, extra...)...)
	}

	dir := rt.dist(fakePrograms(key))
	out, code := sign(dir)
	if code != 0 {
		t.Fatalf("sign: exit %d\n%s", code, out)
	}
	if !strings.Contains(out, "0.2.0") || !strings.Contains(out, "0123456789abcdef") {
		t.Fatalf("sign does not show version and commit:\n%s", out)
	}
	der, _ := base64.StdEncoding.DecodeString(key)
	pub, _ := x509.ParsePKIXPublicKey(der)
	if !ed25519.Verify(pub.(ed25519.PublicKey), readFile(t, filepath.Join(dir, "SHA256SUMS")), readFile(t, filepath.Join(dir, "SHA256SUMS.sig"))) {
		t.Fatal("SHA256SUMS.sig does not verify with the repository key")
	}
	rt.mustRun("verify", "--dir", dir)

	refuse := func(name string, dir string, extra ...string) {
		t.Helper()
		out, code := sign(dir, extra...)
		if code == 0 || fileExists(filepath.Join(dir, "SHA256SUMS.sig")) {
			t.Fatalf("%s: signed (exit %d)\n%s", name, code, out)
		}
	}
	// A program changed after the build.
	d := rt.dist(fakePrograms(key))
	os.WriteFile(filepath.Join(d, "clowder-server-linux-arm64"), []byte("ELF arm64 changed "+key), 0o755)
	refuse("changed program", d)
	// A program built without this key.
	progs := fakePrograms(key)
	progs["clowder-server-linux-amd64"] = []byte("ELF amd64 without the key")
	refuse("program without the key", rt.dist(progs))
	// install.sh of the release trusts another key.
	d = rt.dist(fakePrograms(key))
	other := newReleaseKey(t)
	script := strings.Replace(string(readFile(t, filepath.Join(d, "install.sh"))), key, other.b64, 1)
	os.WriteFile(filepath.Join(d, "install.sh"), []byte(script), 0o755)
	h := sha256.Sum256([]byte(script))
	sums := regexp.MustCompile(`(?m)^[0-9a-f]{64}  install\.sh$`).ReplaceAllString(string(readFile(t, filepath.Join(d, "SHA256SUMS"))), hex.EncodeToString(h[:])+"  install.sh")
	os.WriteFile(filepath.Join(d, "SHA256SUMS"), []byte(sums), 0o644)
	refuse("install.sh with another key", d)
	// An extra file listed in SHA256SUMS.
	d = rt.dist(fakePrograms(key))
	f, _ := os.OpenFile(filepath.Join(d, "SHA256SUMS"), os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString(strings.Repeat("0", 64) + "  extra\n")
	f.Close()
	refuse("extra line", d)
	// The wrong private key.
	wrong := filepath.Join(t.TempDir(), "wrong.pem")
	if b, err := exec.Command("openssl", "genpkey", "-algorithm", "ed25519", "-out", wrong).CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, b)
	}
	d = rt.dist(fakePrograms(key))
	if out, code := rt.run("sign", "--dir", d, "--key", wrong, "--yes"); code == 0 || fileExists(filepath.Join(d, "SHA256SUMS.sig")) {
		t.Fatalf("signed with the wrong key (exit %d)\n%s", code, out)
	}
	// Without --yes and no answer, nothing is signed.
	d = rt.dist(fakePrograms(key))
	if out, code := rt.run("sign", "--dir", d, "--key", rt.key, "--passin", testPass); code == 0 || fileExists(filepath.Join(d, "SHA256SUMS.sig")) {
		t.Fatalf("signed without confirmation (exit %d)\n%s", code, out)
	}

	out = rt.mustRun("publish", "--dir", dir, "--dry-run")
	fp := sha256.Sum256(der)
	for _, want := range []string{"gh release create server-v0.2.0", "--repo cipheroute/clowder-ssh", "SHA256SUMS.sig", "--latest=false", hex.EncodeToString(fp[:])} {
		if !strings.Contains(out, want) {
			t.Fatalf("publish --dry-run lacks %q:\n%s", want, out)
		}
	}
	if regexp.MustCompile(`--latest(\s|$)`).MatchString(out) {
		t.Fatalf("publish --dry-run must pass --latest=false (not bare --latest):\n%s", out)
	}
	os.Remove(filepath.Join(dir, "SHA256SUMS.sig"))
	if out, code := rt.run("publish", "--dir", dir, "--dry-run"); code == 0 {
		t.Fatalf("publish of an unsigned folder: exit %d\n%s", code, out)
	}
}

// keygen → sign → a server updates from the signed folder: the whole chain
// with real programs, openssl on both ends.
func TestReleaseChainEndToEnd(t *testing.T) {
	rt := newReleaseTree(t)
	rt.mustRun("keygen", "--key", rt.key, "--pass", testPass)
	key := rt.repoKey()
	rt.version = "0.1.2"
	program := readFile(t, buildWithKey(t, "0.1.2", key))
	dir := rt.dist(map[string][]byte{"clowder-server-linux-amd64": program, "clowder-server-linux-arm64": program})
	rt.mustRun("sign", "--dir", dir, "--key", rt.key, "--passin", testPass, "--yes")

	sb := newSandbox(t)
	sb.script = filepath.Join(rt.root, "install.sh")
	files := map[string][]byte{}
	for _, f := range []string{"clowder-server-linux-amd64", "install.sh", "RELEASE", "SHA256SUMS", "SHA256SUMS.sig"} {
		files[f] = readFile(t, filepath.Join(dir, f))
	}
	url := serveFiles(t, files)
	out, code := sb.install(plainHTTP, "update", "--release-url", url)
	if code != 0 || sb.info()["version"] != "0.1.2" {
		t.Fatalf("update from the signed folder: exit %d\n%s", code, out)
	}
}

// The first-install check in the release notes works as written: run the
// block against a local copy of the release, with the install itself
// replaced by an echo; a changed install.sh makes it stop.
func TestReleaseNotesCheckWorks(t *testing.T) {
	rt := newReleaseTree(t)
	rt.mustRun("keygen", "--key", rt.key, "--pass", testPass)
	key := rt.repoKey()
	dir := rt.dist(fakePrograms(key))
	rt.mustRun("sign", "--dir", dir, "--key", rt.key, "--passin", testPass, "--yes")
	out := rt.mustRun("publish", "--dir", dir, "--dry-run")
	start := strings.Index(out, "```bash\n")
	end := strings.Index(out[start+8:], "```")
	if start < 0 || end < 0 {
		t.Fatalf("no bash block in the notes:\n%s", out)
	}
	block := out[start+8 : start+8+end]

	run := func(files map[string][]byte) (string, error) {
		url := serveFiles(t, files)
		script := regexp.MustCompile(`(?m)^u=.*$`).ReplaceAllString(block, "u="+url)
		script = regexp.MustCompile(`(?m)^sudo bash install.sh install .*$`).ReplaceAllString(script, "echo READY")
		work := t.TempDir()
		c := exec.Command("bash", "-euo", "pipefail", "-c", script)
		c.Dir = work
		o, err := c.CombinedOutput()
		return string(o), err
	}
	files := map[string][]byte{}
	for _, f := range []string{"install.sh", "SHA256SUMS", "SHA256SUMS.sig"} {
		files[f] = readFile(t, filepath.Join(dir, f))
	}
	der, _ := base64.StdEncoding.DecodeString(key)
	fp := sha256.Sum256(der)
	o, err := run(files)
	if err != nil || !strings.Contains(o, "READY") || !strings.Contains(o, hex.EncodeToString(fp[:])) || !strings.Contains(o, "Signature Verified Successfully") {
		t.Fatalf("the notes' check on a good release: %v\n%s", err, o)
	}
	files["install.sh"] = append(append([]byte{}, files["install.sh"]...), "\n# changed\n"...)
	if o, err := run(files); err == nil || strings.Contains(o, "READY") {
		t.Fatalf("the notes' check let a changed install.sh through:\n%s", o)
	}
}

// fakeGH: gh with one run (FAKE_RUN_*), whose artifact is the folder src.
func fakeGH(t *testing.T, src string) string {
	t.Helper()
	bin := t.TempDir()
	script := `#!/bin/bash
case "$1 $2" in
  "api user") echo "${FAKE_GH_USER:-owner}" ;;
  "run list") echo 4242 ;;
  "run download")
    while [[ $# -gt 0 && "$1" != --dir ]]; do shift; done
    mkdir -p "$2" && cp ` + src + `/* "$2"/ ;;
  *)
    case "$2" in
      */artifacts) echo clowder-server-0.2.0 ;;
      */actions/runs/*) printf '%s\n' "$FAKE_RUN_SHA" "$FAKE_RUN_BRANCH" "$FAKE_RUN_ACTOR" "$FAKE_RUN_EVENT" "$FAKE_RUN_PATH" ;;
      *) echo "gh stub: $*" >&2; exit 1 ;;
    esac ;;
esac
`
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

// R2-10: sign --run/--latest signs only a run of clowder-server-build
// started by the button by the owner, from the commit its RELEASE names;
// the branch is shown before the question.
func TestReleaseSignChecksTheRun(t *testing.T) {
	rt := newReleaseTree(t)
	rt.mustRun("keygen", "--key", rt.key, "--pass", testPass)
	src := rt.dist(fakePrograms(rt.repoKey()))
	gh := fakeGH(t, src)
	good := map[string]string{
		"FAKE_RUN_SHA": "0123456789abcdef0123456789abcdef01234567", "FAKE_RUN_BRANCH": "clowder/server",
		"FAKE_RUN_ACTOR": "owner", "FAKE_RUN_EVENT": "workflow_dispatch", "FAKE_RUN_PATH": ".github/workflows/clowder-server-build.yml",
	}
	sign := func(change map[string]string) (string, int, string) {
		t.Helper()
		dir := filepath.Join(t.TempDir(), "release")
		c := exec.Command("bash", filepath.Join(rt.root, "scripts/release.sh"), "sign", "--latest", "--dir", dir, "--key", rt.key, "--passin", testPass, "--yes")
		c.Env = append(os.Environ(), "HOME="+t.TempDir(), "PATH="+gh+string(os.PathListSeparator)+os.Getenv("PATH"))
		for k, v := range good {
			if nv, ok := change[k]; ok {
				v = nv
			}
			c.Env = append(c.Env, k+"="+v)
		}
		out, err := c.CombinedOutput()
		code := 0
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		}
		return string(out), code, dir
	}
	for name, change := range map[string]map[string]string{
		"another commit":   {"FAKE_RUN_SHA": "fedcba9876543210fedcba9876543210fedcba98"},
		"another actor":    {"FAKE_RUN_ACTOR": "colleague"},
		"not the button":   {"FAKE_RUN_EVENT": "push"},
		"another workflow": {"FAKE_RUN_PATH": ".github/workflows/other.yml"},
	} {
		if out, code, dir := sign(change); code == 0 || fileExists(filepath.Join(dir, "SHA256SUMS.sig")) {
			t.Errorf("%s: signed (exit %d)\n%s", name, code, out)
		}
	}
	out, code, dir := sign(nil)
	if code != 0 || !fileExists(filepath.Join(dir, "SHA256SUMS.sig")) {
		t.Fatalf("the owner's run: exit %d\n%s", code, out)
	}
	if !strings.Contains(out, "clowder/server") {
		t.Errorf("the branch is not shown:\n%s", out)
	}
}

// R2-12: the release key's fingerprint is written in server/README.md and
// matches install.sh; the release notes send the reader to the place
// outside both repositories where the owner published it.
func TestReleaseFingerprintPublished(t *testing.T) {
	needOpenSSL3(t)
	key := keyIn(t, "../../install.sh")
	der, err := base64.StdEncoding.DecodeString(key)
	if err != nil || key == "" {
		t.Fatalf("install.sh key %q: %v", key, err)
	}
	fp := sha256.Sum256(der)
	if !strings.Contains(string(readFile(t, "../../README.md")), hex.EncodeToString(fp[:])) {
		t.Errorf("server/README.md does not name the fingerprint %x", fp)
	}

	rt := newReleaseTree(t)
	rt.mustRun("keygen", "--key", rt.key, "--pass", testPass)
	dir := rt.dist(fakePrograms(rt.repoKey()))
	rt.mustRun("sign", "--dir", dir, "--key", rt.key, "--passin", testPass, "--yes")
	out := rt.mustRun("publish", "--dir", dir, "--dry-run", "--fingerprint-at", "https://example.org/clowder-release-key")
	if !strings.Contains(out, "https://example.org/clowder-release-key") || strings.Contains(out, "server/README.md") {
		t.Errorf("the notes must name where the fingerprint is published:\n%s", out)
	}
}

func TestReleaseVerifyTagCleansTempDir(t *testing.T) {
	rt := newReleaseTree(t)
	rt.mustRun("keygen", "--key", rt.key, "--pass", testPass)
	dir := rt.dist(fakePrograms(rt.repoKey()))
	rt.mustRun("sign", "--dir", dir, "--key", rt.key, "--passin", testPass, "--yes")

	fakeBin := t.TempDir()
	// Stub curl that copies signed files from dir on success, or fails when FAKE_CURL_FAIL=1.
	curlStub := `#!/bin/bash
if [[ "${FAKE_CURL_FAIL:-0}" == 1 ]]; then exit 22; fi
out="" url=""
while (($# > 0)); do
  case "$1" in
    -o) out="$2"; shift ;;
    https://*) url="$1" ;;
  esac
  shift
done
cp "` + dir + `/${url##*/}" "$out"
`
	if err := os.WriteFile(filepath.Join(fakeBin, "curl"), []byte(curlStub), 0o755); err != nil {
		t.Fatal(err)
	}

	for _, fail := range []string{"0", "1"} {
		tmp := t.TempDir()
		c := exec.Command("bash", filepath.Join(rt.root, "scripts/release.sh"), "verify", "--tag", "server-v0.2.0")
		c.Env = append(os.Environ(),
			"HOME="+t.TempDir(),
			"TMPDIR="+tmp,
			"FAKE_CURL_FAIL="+fail,
			"PATH="+fakeBin+string(os.PathListSeparator)+os.Getenv("PATH"),
		)
		out, err := c.CombinedOutput()
		if fail == "0" && err != nil {
			t.Fatalf("verify --tag failed: %v\n%s", err, out)
		}
		if fail == "1" && err == nil {
			t.Fatalf("verify --tag unexpectedly succeeded on curl error:\n%s", out)
		}
		entries, err := os.ReadDir(tmp)
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != 0 {
			t.Fatalf("verify --tag (fail=%s) leaked temp dirs in TMPDIR: %v", fail, entries)
		}
	}
}

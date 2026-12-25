package installtest

import (
	"bytes"
	"crypto/md5"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// Backups to S3 (docs/clowder/server-design.md 8.3) through install.sh: the
// settings file, the nightly backup, no upload of the pre-update snapshot.
// The signature itself is tested against MinIO in internal/s3.

type bucket struct {
	mu      sync.Mutex
	objects map[string][]byte
	auth    []string
}

func newBucket(t *testing.T) (*bucket, string) {
	b := &bucket{objects: map[string][]byte{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b.mu.Lock()
		defer b.mu.Unlock()
		body, _ := io.ReadAll(r.Body)
		b.auth = append(b.auth, r.Header.Get("Authorization"))
		if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 Credential=sandbox-key-id/") {
			w.WriteHeader(403)
			io.WriteString(w, "<Error><Code>InvalidAccessKeyId</Code><Message>sandbox</Message></Error>")
			return
		}
		sum := md5.Sum(body)
		if r.Method != http.MethodPut || r.Header.Get("Content-MD5") != base64.StdEncoding.EncodeToString(sum[:]) {
			w.WriteHeader(400)
			io.WriteString(w, "<Error><Code>BadDigest</Code><Message>sandbox</Message></Error>")
			return
		}
		b.objects[strings.TrimPrefix(r.URL.Path, "/team-backups/")] = body
	}))
	t.Cleanup(srv.Close)
	return b, srv.URL
}

func (b *bucket) object(key string) []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.objects[key]
}

// keys of the snapshots in the bucket (not the s3-check probe).
func (b *bucket) keys() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []string
	for k := range b.objects {
		if strings.HasSuffix(k, ".db") {
			out = append(out, k)
		}
	}
	return out
}

// installS3 runs "install.sh s3 …" with the key id and secret on stdin.
func installS3(t *testing.T, sb *sandbox, input string, args ...string) (string, int) {
	t.Helper()
	c := sb.cmd("bash", append([]string{"../../install.sh", "s3"}, args...)...)
	c.Stdin = strings.NewReader(input)
	out, err := c.CombinedOutput()
	if ee, ok := err.(*exec.ExitError); ok {
		return string(out), ee.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	return string(out), 0
}

func TestS3SetupAndNightlyUpload(t *testing.T) {
	sb := newSandbox(t)
	b, endpoint := newBucket(t)
	secret := "sandbox-secret/with+chars="
	out, code := installS3(t, sb, "sandbox-key-id\n"+secret+"\n", "--endpoint", endpoint, "--bucket", "team-backups", "--prefix", "vps1")
	if code != 0 {
		t.Fatalf("install.sh s3: exit %d\n%s", code, out)
	}
	// The secret never reaches the output; the file is 0640 and holds it.
	if strings.Contains(out, secret) {
		t.Fatalf("the secret was printed:\n%s", out)
	}
	conf := filepath.Join(sb.root, "etc/clowder/s3/s3.env")
	fi, err := os.Stat(conf)
	if err != nil || fi.Mode().Perm() != 0o640 || !strings.Contains(string(readFile(t, conf)), "CLOWDER_S3_SECRET_ACCESS_KEY="+secret) {
		t.Fatalf("s3.env: %v %v\n%s", fi, err, readFile(t, conf))
	}
	keys := b.keys()
	if len(keys) != 1 || !strings.HasPrefix(keys[0], "vps1/clowder-") {
		t.Fatalf("the test upload: %v\n%s", keys, out)
	}
	local := filepath.Join(sb.root, "var/lib/clowder/backups", strings.TrimPrefix(keys[0], "vps1/"))
	if !bytes.Equal(readFile(t, local), b.object(keys[0])) {
		t.Fatal("uploaded bytes differ from the local snapshot")
	}
	var st struct {
		OK  bool   `json:"ok"`
		Key string `json:"key"`
	}
	json.Unmarshal(readFile(t, filepath.Join(sb.root, "var/lib/clowder/backups/s3-last.json")), &st)
	if !st.OK || st.Key != keys[0] {
		t.Fatalf("s3-last.json: %+v", st)
	}

	// The nightly unit runs "backup --keep 14": with settings it uploads.
	backupEnv := append([]string{}, sb.env...)
	backupEnv = append(backupEnv, "CLOWDER_S3_CONFIG="+conf)
	c := exec.Command(filepath.Join(sb.root, "opt/clowder/bin/clowder-server"), "backup", "--keep", "14")
	c.Env = backupEnv
	if o, err := c.CombinedOutput(); err != nil || len(b.keys()) != 2 || !strings.Contains(string(o), "Выгружено в S3") {
		t.Fatalf("nightly backup: %v, %d objects\n%s", err, len(b.keys()), o)
	}

	// The pre-update snapshot stays local: an upload would lengthen the
	// downtime of an update.
	out = mustInstall(t, sb, nil, "update", "--binary", sb.v012)
	if n := len(b.keys()); n != 2 {
		t.Fatalf("update uploaded its snapshot (%d objects)\n%s", n, out)
	}
	unit := string(readFile(t, filepath.Join(sb.root, "etc/systemd/system/clowder-backup.service")))
	if !strings.Contains(unit, "backup --keep 14") || !strings.Contains(unit, "CLOWDER_S3_CONFIG="+conf) {
		t.Fatalf("backup unit:\n%s", unit)
	}
	// serve cannot even read the key: its folder is hidden from serve. A
	// folder, not the file: replacing a file (install.sh s3 renames the new
	// one into place) would detach a mount over it in serve's namespace.
	if serve := string(readFile(t, filepath.Join(sb.root, "etc/systemd/system/clowder-server.service"))); !strings.Contains(serve, "InaccessiblePaths=-"+filepath.Dir(conf)+"\n") {
		t.Fatalf("serve unit:\n%s", serve)
	}

	// status shows it; --off removes the settings.
	if o, err := sb.cmd(filepath.Join(sb.root, "usr/local/bin/clowder-server"), "status").CombinedOutput(); err == nil &&
		!strings.Contains(string(o), "team-backups/vps1/") {
		t.Fatalf("status:\n%s", o)
	}
	if out, code := installS3(t, sb, "", "--off"); code != 0 || fileExists(conf) {
		t.Fatalf("s3 --off: exit %d\n%s", code, out)
	}
}

// Wrong credentials: install.sh s3 reports the storage's answer and keeps
// the local snapshot; a world-readable settings file is refused.
func TestS3SetupReportsFailures(t *testing.T) {
	sb := newSandbox(t)
	_, endpoint := newBucket(t)
	out, code := installS3(t, sb, "wrong-key\nsecret\n", "--endpoint", endpoint, "--bucket", "team-backups")
	if code == 0 || !strings.Contains(out, "InvalidAccessKeyId") {
		t.Fatalf("wrong key: exit %d\n%s", code, out)
	}
	// The check writes a small object; it makes no snapshot.
	snaps, _ := filepath.Glob(filepath.Join(sb.root, "var/lib/clowder/backups/clowder-*.db"))
	if len(snaps) != 0 {
		t.Fatalf("local snapshots after a failed check: %v", snaps)
	}
	// Settings that failed are not kept (the nightly backup goes on as before).
	conf := filepath.Join(sb.root, "etc/clowder/s3/s3.env")
	if fileExists(conf) || fileExists(conf+".new") {
		t.Fatal("failed settings were kept")
	}
	os.WriteFile(conf, []byte("CLOWDER_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com\nCLOWDER_S3_BUCKET=team-backups\n"+
		"CLOWDER_S3_ACCESS_KEY_ID=id\nCLOWDER_S3_SECRET_ACCESS_KEY=secret\n"), 0o644)
	os.Chmod(conf, 0o644)
	c := exec.Command(filepath.Join(sb.root, "opt/clowder/bin/clowder-server"), "backup")
	c.Env = append(append([]string{}, sb.env...), "CLOWDER_S3_CONFIG="+conf)
	if o, err := c.CombinedOutput(); err == nil || !strings.Contains(string(o), "chmod 0640") {
		t.Fatalf("world-readable s3.env: %v\n%s", err, o)
	}
	// A failed new setup leaves the working one alone: its status and the
	// nightly snapshots stay as they were.
	os.Remove(conf)
	b, endpoint2 := newBucket(t)
	if out, code := installS3(t, sb, "sandbox-key-id\nsecret\n", "--endpoint", endpoint2, "--bucket", "team-backups"); code != 0 {
		t.Fatalf("good setup: exit %d\n%s", code, out)
	}
	statusFile := filepath.Join(sb.root, "var/lib/clowder/backups/s3-last.json")
	before := string(readFile(t, statusFile))
	nightly, _ := filepath.Glob(filepath.Join(sb.root, "var/lib/clowder/backups/clowder-*.db"))
	if out, code := installS3(t, sb, "wrong-key\nsecret\n", "--endpoint", endpoint2, "--bucket", "team-backups"); code == 0 {
		t.Fatalf("wrong key on re-run: exit 0\n%s", out)
	}
	after, _ := filepath.Glob(filepath.Join(sb.root, "var/lib/clowder/backups/clowder-*.db"))
	if string(readFile(t, statusFile)) != before || len(after) != len(nightly) || len(b.keys()) != 1 {
		t.Fatalf("a failed re-run changed the status (%v), the nightly snapshots (%d → %d) or the bucket (%v)",
			string(readFile(t, statusFile)) != before, len(nightly), len(after), b.keys())
	}

	// Bad input is refused before anything is written.
	os.Remove(conf)
	if out, code := installS3(t, sb, "id\nsecret\n", "--endpoint", "http://s3.example.com", "--bucket", "team-backups"); code == 0 || fileExists(conf) {
		t.Fatalf("plain http to a remote host: exit %d\n%s", code, out)
	}
}

// The key folder exists before serve starts (so serve's unit can hide it),
// and update moves a key file of 0.2.2–0.2.4 into it.
func TestS3FolderMadeAndOldFileMoved(t *testing.T) {
	sb := newSandbox(t)
	old := filepath.Join(sb.root, "etc/clowder/s3.env")
	os.WriteFile(old, []byte("CLOWDER_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com\n"), 0o640)
	mustInstall(t, sb, nil, "update", "--binary", sb.v012)
	dir := filepath.Join(sb.root, "etc/clowder/s3")
	if fi, err := os.Stat(dir); err != nil || !fi.IsDir() || fi.Mode().Perm() != 0o750 {
		t.Fatalf("key folder: %v %v", fi, err)
	}
	if fileExists(old) || !fileExists(filepath.Join(dir, "s3.env")) {
		t.Fatal("the old key file was not moved into the folder")
	}
}

func (sb *sandbox) log(name string) string {
	b, _ := os.ReadFile(filepath.Join(sb.root, "run", name))
	return string(b)
}

// R2-8: the S3 key belongs to the group clowder-s3, which serve does not
// have: only the backup unit and the commands that upload or report on it
// (backup, s3-check, status, doctor) run with it. Hiding the folder in
// serve's namespace alone does not stop a reader through /proc/<pid>/root.
func TestS3KeyOnlyForItsGroup(t *testing.T) {
	sb := newSandbox(t)
	_, endpoint := newBucket(t)
	if out, code := installS3(t, sb, "sandbox-key-id\nsandbox-secret\n", "--endpoint", endpoint, "--bucket", "team-backups"); code != 0 {
		t.Fatalf("install.sh s3: exit %d\n%s", code, out)
	}
	if !strings.Contains(sb.log("groupadd.log"), "clowder-s3") {
		t.Errorf("no group clowder-s3 was made: %q", sb.log("groupadd.log"))
	}
	dir := filepath.Join(sb.root, "etc/clowder/s3")
	chown := sb.log("chown.log")
	for _, want := range []string{"root:clowder-s3 " + dir + "\n", "root:clowder-s3 " + dir + "/s3.env"} {
		if !strings.Contains(chown, want) {
			t.Errorf("chown %q missing:\n%s", want, chown)
		}
	}
	for _, line := range strings.Split(sb.log("runuser.log"), "\n") {
		upload := strings.Contains(line, " s3-check") || strings.Contains(line, " backup")
		if line != "" && upload != strings.Contains(line, "-G clowder-s3") {
			t.Errorf("runuser: %s", line)
		}
	}
	units := filepath.Join(sb.root, "etc/systemd/system")
	mustInstall(t, sb, nil, "update", "--binary", sb.v012)
	if b := string(readFile(t, filepath.Join(units, "clowder-backup.service"))); !strings.Contains(b, "SupplementaryGroups=clowder-s3\n") {
		t.Errorf("backup unit:\n%s", b)
	}
	if s := string(readFile(t, filepath.Join(units, "clowder-server.service"))); strings.Contains(s, "clowder-s3") {
		t.Errorf("serve unit has the S3 group:\n%s", s)
	}
	os.Remove(filepath.Join(sb.root, "run/runuser.log"))
	wrapper := filepath.Join(sb.root, "usr/local/bin/clowder-server")
	sb.cmd(wrapper, "status").Run()
	sb.cmd(wrapper, "users", "list").Run()
	log := sb.log("runuser.log")
	if !strings.Contains(log, "-G clowder-s3 -- env") || strings.Count(log, "-G clowder-s3") != 1 {
		t.Errorf("wrapper: status must run with the S3 group, users without:\n%s", log)
	}
}

// R2-9: install.sh s3 on units of 0.2.2–0.2.4 (the key as a file next to
// server.env) writes the current units before the new key goes in and
// restarts serve, so the nightly backup finds the key and serve cannot.
func TestS3SetupRewritesOldUnits(t *testing.T) {
	sb := newSandbox(t)
	b, endpoint := newBucket(t)
	units := filepath.Join(sb.root, "etc/systemd/system")
	oldKey := filepath.Join(sb.root, "etc/clowder/s3.env")
	os.WriteFile(oldKey, []byte("CLOWDER_S3_ENDPOINT=https://s3.example.com\n"), 0o640)
	os.WriteFile(filepath.Join(units, "clowder-server.service"), []byte("[Service]\nInaccessiblePaths=-"+oldKey+"\n"), 0o644)
	os.WriteFile(filepath.Join(units, "clowder-backup.service"), []byte("[Service]\nEnvironment=CLOWDER_S3_CONFIG="+oldKey+"\n"), 0o644)
	if out, code := installS3(t, sb, "sandbox-key-id\nsandbox-secret\n", "--endpoint", endpoint, "--bucket", "team-backups"); code != 0 {
		t.Fatalf("install.sh s3: exit %d\n%s", code, out)
	}
	conf := filepath.Join(sb.root, "etc/clowder/s3/s3.env")
	backup := string(readFile(t, filepath.Join(units, "clowder-backup.service")))
	if !strings.Contains(backup, "CLOWDER_S3_CONFIG="+conf+"\n") {
		t.Fatalf("backup unit still on the old key:\n%s", backup)
	}
	if serve := string(readFile(t, filepath.Join(units, "clowder-server.service"))); !strings.Contains(serve, "InaccessiblePaths=-"+filepath.Dir(conf)+"\n") {
		t.Fatalf("serve unit does not hide the key folder:\n%s", serve)
	}
	if !strings.Contains(sb.log("systemctl.log"), "try-restart clowder-server") {
		t.Errorf("serve not restarted:\n%s", sb.log("systemctl.log"))
	}
	before := len(b.keys())
	c := exec.Command(filepath.Join(sb.root, "opt/clowder/bin/clowder-server"), "backup", "--keep", "14")
	c.Env = append(append([]string{}, sb.env...), "CLOWDER_S3_CONFIG="+conf)
	if o, err := c.CombinedOutput(); err != nil || len(b.keys()) != before+1 {
		t.Fatalf("nightly backup with the unit's key: %v\n%s", err, o)
	}
}

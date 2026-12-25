package installtest

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func (sb *sandbox) fake(name, script string) string {
	sb.t.Helper()
	path := filepath.Join(sb.root, name)
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		sb.t.Fatal(err)
	}
	return path
}

func mustInstall(t *testing.T, sb *sandbox, env []string, args ...string) string {
	t.Helper()
	out, code := sb.install(env, args...)
	if code != 0 {
		t.Fatalf("install.sh %v: exit %d:\n%s", args, code, out)
	}
	return out
}

// M8: a rollback keeps what was written after the update and does not
// restore a stale snapshot, also the second time.
func TestRollbackKeepsDataWrittenAfterUpdate(t *testing.T) {
	sb := newSandbox(t)
	mustInstall(t, sb, nil, "update", "--binary", sb.v012)
	if v := sb.info()["version"]; v != "0.1.2" {
		t.Fatalf("after update: %v", v)
	}
	sb.put("h", 1, 200) // revision 2, written by 0.1.2
	instance := sb.info()["instanceId"]

	out := mustInstall(t, sb, nil, "rollback")
	if v := sb.info()["version"]; v != "0.1.1" {
		t.Fatalf("after rollback: %v\n%s", v, out)
	}
	if rev := sb.items()["h"]; rev != 2 {
		t.Fatalf("rollback lost the revision written after the update: h at %d\n%s", rev, out)
	}
	if sb.info()["instanceId"] != instance {
		t.Fatalf("rollback with a compatible database changed the instance id\n%s", out)
	}

	sb.put("h", 2, 200) // revision 3, written by 0.1.1 after the rollback
	out = mustInstall(t, sb, nil, "rollback")
	if v := sb.info()["version"]; v != "0.1.2" {
		t.Fatalf("second rollback: %v\n%s", v, out)
	}
	if rev := sb.items()["h"]; rev != 3 {
		t.Fatalf("second rollback restored a stale snapshot: h at %d\n%s", rev, out)
	}
}

// M8: after a failed update the "previous" program is the current one, so
// there is nothing to roll back to.
func TestRollbackRefusesAfterFailedUpdate(t *testing.T) {
	sb := newSandbox(t)
	broken := sb.fake("broken", "#!/bin/sh\n[ \"$1\" = version ] && { echo 9.9.9-broken; exit 0; }\nexit 1\n")
	if out, code := sb.install(nil, "update", "--binary", broken); code == 0 {
		t.Fatalf("a broken update succeeded:\n%s", out)
	}
	if v := sb.info()["version"]; v != "0.1.1" {
		t.Fatalf("after the failed update: %v", v)
	}
	out, code := sb.install(nil, "rollback")
	if code == 0 {
		t.Fatalf("rollback after a failed update went ahead:\n%s", out)
	}
	if !strings.Contains(out, "откатываться не к чему") {
		t.Fatalf("rollback message:\n%s", out)
	}
	if v := sb.info()["version"]; v != "0.1.1" {
		t.Fatalf("version changed: %v", v)
	}
}

// L17: every write acknowledged before the update survives the automatic
// rollback, including writes while the service was being stopped.
func TestUpdateSnapshotIncludesAcknowledgedWrites(t *testing.T) {
	sb := newSandbox(t)
	badMigration := sb.fake("bad-migration", `#!/bin/sh
case "$1" in
  version) echo 9.9.9-bad-migration ;;
  migrate) python3 -c "import os,sqlite3; c=sqlite3.connect(os.environ['CLOWDER_DATA']+'/clowder.db'); c.execute('UPDATE schema_version SET version=99'); c.commit()" ;;
  *) echo "bad build" >&2; exit 1 ;;
esac
`)
	var mu sync.Mutex
	var acked []string
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			id := "w" + strings.Repeat("0", 4) + string(rune('a'+i%26)) + itoa(i)
			status, _, err := sb.request("POST", "/v1/projects/"+sb.project+"/batch", sb.token, map[string]any{"keyVersion": 1,
				"ops": []any{map[string]any{"op": "put", "itemId": id, "baseRevision": 0, "ciphertext": b64(20)}}})
			if err == nil && status == 200 {
				mu.Lock()
				acked = append(acked, id)
				mu.Unlock()
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()
	time.Sleep(200 * time.Millisecond)
	out, code := sb.install([]string{"FAKE_STOP_DELAY=1.5"}, "update", "--binary", badMigration)
	close(stop)
	<-done
	if code == 0 {
		t.Fatalf("an update with a bad migration succeeded:\n%s", out)
	}
	if v := sb.info()["version"]; v != "0.1.1" {
		t.Fatalf("after the automatic rollback: %v\n%s", v, out)
	}
	sb.relogin() // the database came back from the snapshot: sessions ended (H3)
	have := sb.items()
	mu.Lock()
	defer mu.Unlock()
	var lost []string
	for _, id := range acked {
		if _, ok := have[id]; !ok {
			lost = append(lost, id)
		}
	}
	if len(acked) == 0 {
		t.Fatal("the writer got no acknowledgements")
	}
	if len(lost) > 0 {
		t.Fatalf("%d of %d acknowledged writes were lost by the automatic rollback\n%s", len(lost), len(acked), out)
	}
}

func itoa(i int) string {
	const digits = "0123456789"
	if i == 0 {
		return "0"
	}
	var b []byte
	for ; i > 0; i /= 10 {
		b = append([]byte{digits[i%10]}, b...)
	}
	return string(b)
}

// Memory: the unit caps the service (MemoryMax) and tells the Go runtime
// (GOMEMLIMIT) to collect before the cap.
func TestUnitLimitsMemory(t *testing.T) {
	sb := newSandbox(t)
	mustInstall(t, sb, nil, "update", "--binary", sb.v012)
	unit, err := os.ReadFile(filepath.Join(sb.root, "etc/systemd/system/clowder-server.service"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(unit), "\nMemoryMax=") || !strings.Contains(string(unit), "\nEnvironment=GOMEMLIMIT=") {
		t.Fatalf("the unit has no memory limits:\n%s", unit)
	}
}

const eveAuthHash = "ZXZlLWF1dGgtaGFzaC0zMi1ieXRlcy1sb25nLW9rISE"

// registerEve: a second account with a live session; returns its token.
func (sb *sandbox) registerEve() string {
	sb.t.Helper()
	code := strings.TrimSpace(sb.cli("setup-code", "--role", "user", "--plain"))
	reg := sb.call("POST", "/v1/auth/register", "", map[string]any{
		"username": "eve", "displayName": "Eve", "setupCode": code,
		"kdf": map[string]any{"alg": "argon2id", "m": 65536, "t": 3, "p": 1}, "salt": b64(16),
		"authHash": eveAuthHash, "recoveryHash": b64(32), "wrappedAccountKey": b64(60), "wrappedAccountKeyRecovery": b64(60),
		"boxPub": b64(32), "signPub": b64(32), "privateKeysEnc": b64(120), "deviceName": "eve",
	}, 201)
	return reg["token"].(string)
}

// oldProgram: a program built before H3 (its restore copies the snapshot
// and carries nothing) that cannot open the newer schema; serve and the
// rest go to real.
func (sb *sandbox) oldProgram(name, real, marker string) string {
	sb.t.Helper()
	return sb.fake(name, `#!/bin/sh
case "$1" in
  version) echo 0.0.9 ;;
  migrate) echo "схема базы новее программы" >&2; exit 1 ;;
  restore)
    [ "$2" = -h ] && { echo "Usage of restore:"; echo "  -data string"; exit 2; }
    touch `+marker+`
    cp "$2" "$CLOWDER_DATA/clowder.db" && rm -f "$CLOWDER_DATA/clowder.db-wal" "$CLOWDER_DATA/clowder.db-shm" ;;
  *) exec `+real+` "$@" ;;
esac
`)
}

// replaceProgram puts prog at rel (opt/clowder/bin/…) with the service stopped.
func (sb *sandbox) replaceProgram(rel, prog string) {
	sb.t.Helper()
	sb.systemctl("stop", "clowder-server")
	copyFile(sb.t, prog, filepath.Join(sb.root, rel))
	sb.systemctl("start", "clowder-server")
	sb.waitUp()
}

// R2-1: a rollback that needs the snapshot back restores it with the
// program it rolls back from, which carries the revocations made after the
// snapshot: an older program's restore would bring a disabled account back.
func TestRollbackRestoreKeepsRevocations(t *testing.T) {
	sb := newSandbox(t)
	eve := sb.registerEve() // in the pre-update snapshot
	mustInstall(t, sb, nil, "update", "--binary", sb.v012)
	marker := filepath.Join(sb.root, "old-restore-ran")
	copyFile(t, sb.oldProgram("old", sb.v011, marker), filepath.Join(sb.root, "opt/clowder/bin/clowder-server.prev"))
	sb.cli("users", "disable", "eve")
	if status, _, _ := sb.request("GET", "/v1/account", eve, nil); status != 401 {
		t.Fatalf("disabled eve: %d", status)
	}

	out := mustInstall(t, sb, nil, "rollback")
	if fileExists(marker) {
		t.Errorf("the older program did the restore\n%s", out)
	}
	if status, _, _ := sb.request("GET", "/v1/account", eve, nil); status != 401 {
		t.Errorf("after rollback eve's old token: %d, want 401\n%s", status, out)
	}
	if status, _, _ := sb.request("POST", "/v1/auth/login", "", map[string]any{"username": "eve", "authHash": eveAuthHash, "deviceName": "x"}); status == 200 {
		t.Errorf("after rollback the disabled account logs in again\n%s", out)
	}
	if v := strings.TrimSpace(sb.cli("version")); v != "0.0.9" {
		t.Errorf("after rollback the program is %s\n%s", v, out)
	}
}

// R2-1: when neither program can restore without bringing revocations back,
// rollback refuses and changes nothing.
func TestRollbackRefusesRestoreThatLosesRevocations(t *testing.T) {
	sb := newSandbox(t)
	sb.registerEve()
	mustInstall(t, sb, nil, "update", "--binary", sb.v012)
	marker := filepath.Join(sb.root, "old-restore-ran")
	copyFile(t, sb.oldProgram("old", sb.v011, marker), filepath.Join(sb.root, "opt/clowder/bin/clowder-server.prev"))
	// The current program, too, predates restore --keep-schema.
	sb.replaceProgram("opt/clowder/bin/clowder-server", sb.oldProgram("current", sb.v012, marker))
	before := readFile(t, filepath.Join(sb.root, "opt/clowder/bin/clowder-server"))

	out, code := sb.install(nil, "rollback")
	if code == 0 || !strings.Contains(out, "отзыв") {
		t.Fatalf("rollback with a restore that loses revocations: exit %d\n%s", code, out)
	}
	if fileExists(marker) {
		t.Errorf("a restore ran\n%s", out)
	}
	if string(readFile(t, filepath.Join(sb.root, "opt/clowder/bin/clowder-server"))) != string(before) {
		t.Errorf("the programs were swapped\n%s", out)
	}
	if status, _, err := sb.request("GET", "/v1/info", "", nil); err != nil || status != 200 {
		t.Errorf("the service is not running after the refusal: %d %v\n%s", status, err, out)
	}
}

// R2-7: the program is replaced atomically and only inside the guarded
// branch: a failed copy (disk full) leaves the old program whole and running.
func TestUpdateFailedInstallKeepsOldProgram(t *testing.T) {
	sb := newSandbox(t)
	out, code := sb.install([]string{"FAKE_INSTALL_FAIL=opt/clowder/bin/clowder-server"}, "update", "--binary", sb.v012)
	if code == 0 {
		t.Fatalf("update with a failing copy succeeded:\n%s", out)
	}
	if v, err := sb.cmd(filepath.Join(sb.root, "opt/clowder/bin/clowder-server"), "version").Output(); err != nil || strings.TrimSpace(string(v)) != "0.1.1" {
		t.Fatalf("program after the failed copy: %q %v\n%s", v, err, out)
	}
	if status, body, err := sb.request("GET", "/v1/info", "", nil); err != nil || status != 200 || body["version"] != "0.1.1" {
		t.Fatalf("service after the failed copy: %d %v %v\n%s", status, body, err, out)
	}
}

// R2-7: a failure while writing the units puts the old program back and
// starts it; an update interrupted after the copy is finished by a rerun
// instead of "nothing to do" with the service stopped.
func TestUpdateFailedUnitsKeepsOldProgram(t *testing.T) {
	sb := newSandbox(t)
	out, code := sb.install([]string{"FAKE_DAEMON_RELOAD_FAIL=1"}, "update", "--binary", sb.v012)
	if code == 0 {
		t.Fatalf("update with failing units succeeded:\n%s", out)
	}
	if status, body, err := sb.request("GET", "/v1/info", "", nil); err != nil || status != 200 || body["version"] != "0.1.1" {
		t.Fatalf("service after the failed units: %d %v %v\n%s", status, body, err, out)
	}

	// Interrupted by hand: the new program in place, the old one beside it, the service stopped.
	sb.systemctl("stop", "clowder-server")
	bin := filepath.Join(sb.root, "opt/clowder/bin/clowder-server")
	copyFile(t, bin, bin+".old")
	copyFile(t, sb.v012, bin)
	out = mustInstall(t, sb, nil, "update", "--binary", sb.v012)
	if strings.Contains(out, "Ничего не меняю") {
		t.Errorf("the rerun did nothing:\n%s", out)
	}
	if status, body, err := sb.request("GET", "/v1/info", "", nil); err != nil || status != 200 || body["version"] != "0.1.2" {
		t.Fatalf("service after the rerun: %d %v %v\n%s", status, body, err, out)
	}
	if fileExists(bin + ".old") {
		t.Errorf("%s.old is left\n%s", bin, out)
	}
	if v, _ := sb.cmd(bin+".prev", "version").Output(); strings.TrimSpace(string(v)) != "0.1.1" {
		t.Errorf("the rollback point is %q, want 0.1.1", v)
	}
}

// Review of the R2 fixes, S1: an install made before the group clowder-s3
// existed updates (the pre-update backup must not ask runuser for a group
// that is not there yet), and the wrapper works before the group exists.
func TestUpdateWithoutTheS3Group(t *testing.T) {
	sb := newSandbox(t)
	out, code := sb.install(nil, "update", "--binary", sb.v012)
	if code != 0 {
		t.Fatalf("update of an install without clowder-s3: exit %d\n%s", code, out)
	}
	if v := sb.info()["version"]; v != "0.1.2" {
		t.Fatalf("after update: %v\n%s", v, out)
	}
	if !strings.Contains(sb.log("groupadd.log"), "clowder-s3") {
		t.Errorf("update did not make the group:\n%s", out)
	}
}

func TestWrapperWithoutTheS3Group(t *testing.T) {
	sb := newSandbox(t)
	mustInstall(t, sb, nil, "update", "--binary", sb.v012)
	os.Remove(filepath.Join(sb.root, "run/groups")) // the group is gone again
	if out, err := sb.cmd(filepath.Join(sb.root, "usr/local/bin/clowder-server"), "status").CombinedOutput(); err != nil {
		t.Fatalf("wrapper status without the group: %v\n%s", err, out)
	}
}

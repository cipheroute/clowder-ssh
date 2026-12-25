package api

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"testing"

	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// L6: an invite that can no longer be used keeps no key blob — neither in
// the database nor in backups (an old code from a chat would otherwise open
// the project key of the backup).
func TestDeadInvitesKeepNoKeyBlob(t *testing.T) {
	e := newEnv(t)
	owner, editor, _, p := e.team()
	newcomer := e.register("newcomer", "user")
	accepted := e.invite(owner, p, "viewer")
	got := e.expect(e.accept(newcomer, accepted), 200)
	if got.str("keyBlobEnc") == "" {
		t.Fatal("accept must still return the key blob")
	}
	revoked := e.invite(owner, p, "viewer")
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/invites/"+revoked.id, owner.token, nil), 204)
	expired := e.invite(owner, p, "viewer")
	e.st.DB.Exec(`UPDATE invites SET expires_at = 1 WHERE id = ?`, expired.id)
	stale := e.invite(owner, p, "viewer")
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, items: map[string]int64{}}), 200)
	pending := e.invite(owner, p, "viewer")

	blobLen := func(db *sql.DB, id string) int {
		var n int
		if err := db.QueryRow(`SELECT length(key_blob_enc) FROM invites WHERE id = ?`, id).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	for _, id := range []string{accepted.id, revoked.id} {
		if n := blobLen(e.st.DB, id); n != 0 {
			t.Fatalf("live database: invite %s keeps a %d-byte key blob", id, n)
		}
	}
	path, err := e.st.Backup(context.Background(), filepath.Join(t.TempDir(), "backups"), "clowder", 0)
	if err != nil {
		t.Fatal(err)
	}
	snap, err := sql.Open("sqlite", "file:"+path+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer snap.Close()
	for name, id := range map[string]string{"accepted": accepted.id, "revoked": revoked.id, "expired": expired.id, "stale": stale.id} {
		if n := blobLen(snap, id); n != 0 {
			t.Fatalf("backup: the %s invite keeps a %d-byte key blob", name, n)
		}
	}
	if blobLen(snap, pending.id) == 0 {
		t.Fatal("a pending invite lost its key blob")
	}
}

// L21: a key rotation journals every re-encrypted item (item.rekey), so a
// content change hidden in a rotation leaves a trace.
func TestRotationJournalsEveryItem(t *testing.T) {
	e := newEnv(t)
	owner, editor, _, p := e.team()
	e.expect(e.batch(editor, p, put("a", 0, rb(10)), put("b", 0, rb(10))), 200)
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, items: map[string]int64{"a": 1, "b": 1}}), 200)
	rows, err := e.st.DB.Query(`SELECT account_id, target FROM audit_log WHERE project_id = ? AND action = 'item.rekey' ORDER BY target`, p)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var targets []string
	for rows.Next() {
		var who, target string
		rows.Scan(&who, &target)
		if who != owner.id {
			t.Fatalf("item.rekey by %s, want the owner", who)
		}
		targets = append(targets, target)
	}
	if len(targets) != 2 || targets[0] != "a@1" || targets[1] != "b@1" {
		t.Fatalf("item.rekey rows: %v", targets)
	}
}

// L29: "." and ".." are not item ids (URLs drop such path segments).
func TestDotItemIDsAreRefused(t *testing.T) {
	e := newEnv(t)
	_, editor, _, p := e.team()
	for _, id := range []string{".", ".."} {
		r := e.expect(e.batch(editor, p, put(id, 0, rb(10))), 400)
		if r.str("message") != "invalid itemId" {
			t.Fatalf("%q: %s", id, r.raw)
		}
	}
	e.expect(e.batch(editor, p, put("...", 0, rb(10)), put("a.b", 0, rb(10)), put("meta:paths", 0, rb(10))), 200)
}

// L30: a read error in the middle of a list is a 500, never a short 200.
func TestBrokenListIsAnError(t *testing.T) {
	dir := t.TempDir()
	e := newEnvAt(t, dir)
	owner, editor, _, p := e.team()
	for i := 0; i < 200; i++ {
		e.expect(e.batch(editor, p, put("h", int64(i), rb(10))), 200)
	}
	if _, err := e.st.DB.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		t.Fatal(err)
	}
	var page, pageSize int
	if err := e.st.DB.QueryRow(`SELECT MIN(pageno) FROM dbstat WHERE name = 'audit_log' AND pagetype = 'leaf'`).Scan(&page); err != nil {
		t.Fatal(err)
	}
	e.st.DB.QueryRow(`PRAGMA page_size`).Scan(&pageSize)
	e.stop()

	f, err := os.OpenFile(filepath.Join(dir, store.DBFileName), os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	junk := make([]byte, pageSize)
	for i := range junk {
		junk[i] = 0xA5
	}
	if _, err := f.WriteAt(junk, int64(page-1)*int64(pageSize)); err != nil {
		t.Fatal(err)
	}
	f.Close()

	e2 := newEnvAt(t, dir)
	r := e2.do("GET", "/v1/projects/"+p+"/audit?limit=500", owner.token, nil)
	if r.status != 500 {
		n := 0
		if entries, ok := r.body["entries"].([]any); ok {
			n = len(entries)
		}
		t.Fatalf("a list over a broken page: %d with %d entries", r.status, n)
	}
}

// R2-4: a project deleted after the snapshot stays deleted after a restore:
// its members get 404, not its data and key back.
func TestRestoreKeepsProjectDeleted(t *testing.T) {
	dir := t.TempDir()
	e := newEnvAt(t, dir)
	owner, editor, _, p := e.team()
	e.expect(e.batch(editor, p, put("h", 0, rb(20))), 200)
	backup, err := e.st.Backup(context.Background(), filepath.Join(dir, store.BackupDir), "clowder", 0)
	if err != nil {
		t.Fatal(err)
	}
	e.expect(e.do("DELETE", "/v1/projects/"+p, owner.token, nil), 204)
	e.stop()
	if _, err := store.Restore(context.Background(), dir, backup, store.RestoreOptions{}); err != nil {
		t.Fatal(err)
	}
	e = newEnvAt(t, dir)
	r := e.expect(e.login(editor, "laptop"), 200)
	for _, path := range []string{"", "/changes?since=0"} {
		e.expect(e.do("GET", "/v1/projects/"+p+path, r.str("token"), nil), 404)
	}
}

// Review of the R2 fixes, S4: a restore never brings members_epoch back to
// a value a client saw before: a rotation prepared for the old members (a
// rekey happened since, its keys are carried) is refused.
func TestRestoreMovesMembersEpochOn(t *testing.T) {
	dir := t.TempDir()
	e := newEnvAt(t, dir)
	owner, editor, _, p := e.team()
	seen := e.membersEpoch(owner, p)
	backup, err := e.st.Backup(context.Background(), filepath.Join(dir, store.BackupDir), "clowder", 0)
	if err != nil {
		t.Fatal(err)
	}
	e.expect(e.do("POST", "/v1/account/keys", editor.token, rekeyBody(editor)), 200)
	e.stop()
	if _, err := store.Restore(context.Background(), dir, backup, store.RestoreOptions{}); err != nil {
		t.Fatal(err)
	}
	e = newEnvAt(t, dir)
	owner.token = e.expect(e.login(owner, "again"), 200).str("token")
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, epoch: &seen}), 409, "members_changed")
}

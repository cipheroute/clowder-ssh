package store

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func countRows(t *testing.T, st *Store, table string) int {
	t.Helper()
	var n int
	if err := st.DB.QueryRow(`SELECT COUNT(*) FROM ` + table).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// backupWithCodes: a database with one setup code, its backup, then a second
// code (so live = 2 codes, backup = 1).
func backupWithCodes(t *testing.T) (dir, backup string) {
	t.Helper()
	ctx := context.Background()
	dir = t.TempDir()
	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateSetupCode(ctx, "admin", false, time.Hour); err != nil {
		t.Fatal(err)
	}
	backup, err = st.Backup(ctx, filepath.Join(dir, BackupDir), "clowder", 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateSetupCode(ctx, "user", false, time.Hour); err != nil {
		t.Fatal(err)
	}
	st.Close()
	return dir, backup
}

// M9: a restore that fails half-way leaves the live database as it was.
func TestRestoreFailureLeavesLiveDatabase(t *testing.T) {
	ctx := context.Background()
	dir, backup := backupWithCodes(t)
	st, _ := Open(ctx, dir)
	before, _ := st.InstanceID(ctx)
	st.Close()

	snapshotFileFn = func(context.Context, string, string) error { return errors.New("no space left on device") }
	defer func() { snapshotFileFn = snapshotFile }()
	if _, err := Restore(ctx, dir, backup, RestoreOptions{}); err == nil {
		t.Fatal("restore with a failing copy succeeded")
	}
	snapshotFileFn = snapshotFile

	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if n := countRows(t, st, "setup_codes"); n != 2 {
		t.Fatalf("live database has %d codes after a failed restore, want 2", n)
	}
	if after, _ := st.InstanceID(ctx); after != before {
		t.Fatal("a failed restore changed the instance id")
	}
	if _, err := os.Stat(filepath.Join(dir, DBFileName+".restoring")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a .restoring file was left behind")
	}
}

// M9: a successful restore: new instance id, the old database kept, no temp file.
func TestRestoreSuccess(t *testing.T) {
	ctx := context.Background()
	dir, backup := backupWithCodes(t)
	st, _ := Open(ctx, dir)
	before, _ := st.InstanceID(ctx)
	st.Close()
	res, err := Restore(ctx, dir, backup, RestoreOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(res.Kept); err != nil {
		t.Fatalf("kept database: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, DBFileName+".restoring")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a .restoring file was left behind")
	}
	st, err = Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if after, _ := st.InstanceID(ctx); after == before {
		t.Fatal("restore must give a new instance id")
	}
	if n := countRows(t, st, "setup_codes"); n != 1 {
		t.Fatalf("restored codes %d, want 1", n)
	}
}

// H3: a restore keeps every revocation made after the backup.
func TestRestoreCarriesRevocationsForward(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := st.DB.Exec(q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	now := Now()
	for _, id := range []string{"alice", "mallory", "eve"} {
		exec(`INSERT INTO accounts(id, username, display_name, server_role, can_create_projects, kdf, salt, auth_verifier,
			recovery_verifier, wrapped_account_key_pw, wrapped_account_key_recovery, box_pub, sign_pub, private_keys_enc, created_at)
			VALUES (?, ?, ?, 'user', 1, '{}', x'00', x'01', x'02', x'03', x'04', x'05', x'06', x'07', ?)`, id, id, id, now)
		exec(`INSERT INTO sessions(id, account_id, token_hash, device_name, created_at, last_seen_at, expires_at)
			VALUES (?, ?, ?, 'd', ?, ?, ?)`, "s-"+id, id, []byte("tok-"+id), now, now, now+1e9)
	}
	exec(`INSERT INTO projects(id, created_by, created_at, meta_enc, key_version) VALUES ('p', 'alice', ?, x'00', 1)`, now)
	for _, m := range []struct{ id, role string }{{"alice", "owner"}, {"mallory", "editor"}, {"eve", "editor"}} {
		exec(`INSERT INTO members(project_id, account_id, role, added_at) VALUES ('p', ?, ?, ?)`, m.id, m.role, now)
		exec(`INSERT INTO project_keys(project_id, key_version, account_id, wrapped_key, wrapped_by, created_at) VALUES ('p', 1, ?, x'00', 'alice', ?)`, m.id, now)
	}
	exec(`INSERT INTO invites(id, project_id, created_by, role, token_hash, key_version, key_blob_enc, created_at, expires_at)
		VALUES ('inv', 'p', 'alice', 'viewer', x'00', 1, x'01', ?, ?)`, now, now+1e9)
	if _, err := st.CreateSetupCode(ctx, "admin", false, time.Hour); err != nil {
		t.Fatal(err)
	}
	backup, err := st.Backup(ctx, filepath.Join(dir, BackupDir), "clowder", 0)
	if err != nil {
		t.Fatal(err)
	}

	// After the backup: Mallory is removed, Eve disabled, the invite used,
	// Alice changes her password.
	exec(`UPDATE members SET removed_at = ? WHERE account_id = 'mallory'`, now)
	exec(`DELETE FROM project_keys WHERE account_id = 'mallory'`)
	exec(`UPDATE accounts SET disabled_at = ? WHERE id = 'eve'`, now)
	exec(`UPDATE invites SET used_at = ?, used_by = 'alice'`, now)
	exec(`UPDATE accounts SET auth_verifier = x'99' WHERE id = 'alice'`)
	st.Close()

	if _, err := Restore(ctx, dir, backup, RestoreOptions{}); err != nil {
		t.Fatal(err)
	}
	st, err = Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	var removed sql.NullInt64
	st.DB.QueryRow(`SELECT removed_at FROM members WHERE account_id = 'mallory'`).Scan(&removed)
	if !removed.Valid {
		t.Error("the removed member is back")
	}
	var wraps int
	st.DB.QueryRow(`SELECT COUNT(*) FROM project_keys WHERE account_id = 'mallory'`).Scan(&wraps)
	if wraps != 0 {
		t.Error("the removed member has key wraps again")
	}
	var disabled sql.NullInt64
	st.DB.QueryRow(`SELECT disabled_at FROM accounts WHERE id = 'eve'`).Scan(&disabled)
	if !disabled.Valid {
		t.Error("the disabled account is enabled again")
	}
	var live int
	st.DB.QueryRow(`SELECT COUNT(*) FROM sessions WHERE revoked_at IS NULL`).Scan(&live)
	if live != 0 {
		t.Errorf("%d sessions still valid after restore", live)
	}
	var pending int
	st.DB.QueryRow(`SELECT COUNT(*) FROM invites WHERE used_at IS NULL AND revoked_at IS NULL`).Scan(&pending)
	if pending != 0 {
		t.Errorf("%d invites pending again", pending)
	}
	var codes int
	st.DB.QueryRow(`SELECT COUNT(*) FROM setup_codes WHERE used_at IS NULL AND expires_at > ?`, Now()).Scan(&codes)
	if codes != 0 {
		t.Errorf("%d setup codes usable again", codes)
	}
	var rotation int
	st.DB.QueryRow(`SELECT rotation_pending FROM projects WHERE id = 'p'`).Scan(&rotation)
	if rotation != 1 {
		t.Error("projects must be marked for key rotation")
	}
	var verifier []byte
	st.DB.QueryRow(`SELECT auth_verifier FROM accounts WHERE id = 'alice'`).Scan(&verifier)
	if string(verifier) != "\x99" {
		t.Error("the password change was rolled back")
	}
}

// L12: restore refuses while another command has the database open.
func TestRestoreRefusesWhileDatabaseOpen(t *testing.T) {
	ctx := context.Background()
	dir, backup := backupWithCodes(t)
	st, err := OpenExisting(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := Restore(ctx, dir, backup, RestoreOptions{}); !errors.Is(err, ErrDataDirBusy) {
		t.Fatalf("restore with the database open: %v, want ErrDataDirBusy", err)
	}
	if n := countRows(t, st, "setup_codes"); n != 2 {
		t.Fatalf("live database changed: %d codes", n)
	}
}

// L12: a command started during a restore waits and sees the restored data.
func TestOpenDuringRestoreWaits(t *testing.T) {
	ctx := context.Background()
	dir, backup := backupWithCodes(t)
	got := make(chan int, 1)
	restoreHook = func() {
		go func() {
			st, err := OpenExisting(ctx, dir)
			if err != nil {
				got <- -1
				return
			}
			defer st.Close()
			var n int
			st.DB.QueryRow(`SELECT COUNT(*) FROM setup_codes`).Scan(&n)
			got <- n
		}()
		time.Sleep(200 * time.Millisecond)
	}
	defer func() { restoreHook = nil }()
	if _, err := Restore(ctx, dir, backup, RestoreOptions{}); err != nil {
		t.Fatal(err)
	}
	select {
	case n := <-got:
		if n != 1 {
			t.Fatalf("a command during restore saw %d codes, want the restored 1", n)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the command never finished")
	}
}

// L27: maintenance commands neither create nor migrate the database.
func TestOpenExistingNeitherCreatesNorMigrates(t *testing.T) {
	ctx := context.Background()
	empty := t.TempDir()
	if st, err := OpenExisting(ctx, empty); err == nil {
		st.Close()
		t.Fatal("OpenExisting created a database")
	}
	if _, err := os.Stat(filepath.Join(empty, DBFileName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a database file appeared")
	}

	dir := t.TempDir()
	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	st.Close()
	saved := migrations
	migrations = append(append([]string{}, saved...), `CREATE TABLE future_table (x INTEGER)`)
	defer func() { migrations = saved }()
	if st, err := OpenExisting(ctx, dir); !errors.Is(err, ErrSchemaTooOld) {
		if st != nil {
			st.Close()
		}
		t.Fatalf("OpenExisting on an older schema: %v, want ErrSchemaTooOld", err)
	}
	migrations = saved
	st, err = Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if v, _ := st.DatabaseVersion(ctx); v != len(saved) {
		t.Fatalf("OpenExisting migrated the database to %d", v)
	}
}

// seedTeam: accounts alice (owner), mallory and eve (editors) of project p
// and of project q, each with a session and a wrap of key 1.
func seedTeam(t *testing.T, st *Store) func(q string, args ...any) {
	t.Helper()
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := st.DB.Exec(q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	now := Now()
	for _, id := range []string{"alice", "mallory", "eve"} {
		exec(`INSERT INTO accounts(id, username, display_name, server_role, can_create_projects, kdf, salt, auth_verifier,
			recovery_verifier, wrapped_account_key_pw, wrapped_account_key_recovery, box_pub, sign_pub, private_keys_enc, created_at)
			VALUES (?, ?, ?, 'user', 1, '{}', x'00', x'01', x'02', x'03', x'04', x'05', x'06', x'07', ?)`, id, id, id, now)
		exec(`INSERT INTO sessions(id, account_id, token_hash, device_name, created_at, last_seen_at, expires_at)
			VALUES (?, ?, ?, 'd', ?, ?, ?)`, "s-"+id, id, []byte("tok-"+id), now, now, now+1e9)
	}
	for _, p := range []string{"p", "q", "r"} {
		exec(`INSERT INTO projects(id, created_by, created_at, meta_enc, key_version) VALUES (?, 'alice', ?, x'00', 1)`, p, now)
		for _, m := range []struct{ id, role string }{{"alice", "owner"}, {"mallory", "editor"}, {"eve", "editor"}} {
			exec(`INSERT INTO members(project_id, account_id, role, added_at, key_binding_enc) VALUES (?, ?, ?, ?, x'0b')`, p, m.id, m.role, now)
			exec(`INSERT INTO project_keys(project_id, key_version, account_id, wrapped_key, wrapped_by, created_at) VALUES (?, 1, ?, x'00', 'alice', ?)`, p, m.id, now)
		}
	}
	return exec
}

func blobOf(t *testing.T, st *Store, q string, args ...any) string {
	t.Helper()
	var b []byte
	if err := st.DB.QueryRow(q, args...).Scan(&b); err != nil {
		t.Fatalf("%s: %v", q, err)
	}
	return string(b)
}

// R2-2: a restore keeps the account keys of the live database whole. After
// POST /v1/account/keys the account key, the private keys and the public
// keys all changed: mixing the live wraps of the account key with the
// snapshot's private keys would lock the account out of every project.
func TestRestoreKeepsAccountKeysWhole(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	exec := seedTeam(t, st)
	backup, err := st.Backup(ctx, filepath.Join(dir, BackupDir), "clowder", 0)
	if err != nil {
		t.Fatal(err)
	}
	// After the backup: Alice rekeys (lost laptop), eve's account is deleted.
	exec(`UPDATE accounts SET box_pub = x'15', sign_pub = x'16', private_keys_enc = x'17',
		wrapped_account_key_pw = x'13', wrapped_account_key_recovery = x'14' WHERE id = 'alice'`)
	exec(`UPDATE project_keys SET wrapped_key = x'aa', created_at = created_at + 1 WHERE account_id = 'alice'`)
	exec(`UPDATE members SET key_binding_enc = x'bb' WHERE account_id = 'alice'`)
	if err := st.DeleteAccount(ctx, "mallory"); err != nil {
		t.Fatal(err)
	}
	st.Close()

	if _, err := Restore(ctx, dir, backup, RestoreOptions{}); err != nil {
		t.Fatal(err)
	}
	st, err = Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	for col, want := range map[string]string{
		"box_pub": "\x15", "sign_pub": "\x16", "private_keys_enc": "\x17",
		"wrapped_account_key_pw": "\x13", "wrapped_account_key_recovery": "\x14",
	} {
		if got := blobOf(t, st, `SELECT `+col+` FROM accounts WHERE id = 'alice'`); got != want {
			t.Errorf("alice %s = %x, want the live %x", col, got, want)
		}
	}
	for _, p := range []string{"p", "q", "r"} {
		if got := blobOf(t, st, `SELECT wrapped_key FROM project_keys WHERE project_id = ? AND key_version = 1 AND account_id = 'alice'`, p); got != "\xaa" {
			t.Errorf("alice's wrap of %s key 1 = %x, want the live one", p, got)
		}
		if got := blobOf(t, st, `SELECT key_binding_enc FROM members WHERE project_id = ? AND account_id = 'alice'`, p); got != "\xbb" {
			t.Errorf("alice's key binding in %s = %x, want the live one", p, got)
		}
	}
	var name string
	st.DB.QueryRow(`SELECT username FROM accounts WHERE id = 'mallory'`).Scan(&name)
	if name != "deleted-mallory" {
		t.Errorf("the deleted account is back as %q", name)
	}
	if got := blobOf(t, st, `SELECT private_keys_enc FROM accounts WHERE id = 'mallory'`); got != "" {
		t.Errorf("the deleted account has its private keys back: %x", got)
	}
}

// R2-4: a restore keeps a project deleted after the snapshot deleted (and
// one purged since then, too); its key wraps stay gone. A snapshot restored
// on another server (no common account) marks nothing deleted (R2-6).
func TestRestoreKeepsDeletedProjects(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	exec := seedTeam(t, st)
	backup, err := st.Backup(ctx, filepath.Join(dir, BackupDir), "clowder", 0)
	if err != nil {
		t.Fatal(err)
	}
	// The owner deletes p (as handleProjectDelete: mark, drop the wraps) and q, then q is purged.
	for _, p := range []string{"p", "q"} {
		exec(`UPDATE projects SET deleted_at = ? WHERE id = ?`, Now()-1000, p)
		exec(`DELETE FROM project_keys WHERE project_id = ?`, p)
	}
	exec(`DELETE FROM items`)
	if n, err := st.PurgeDeleted(ctx, 0); err != nil || n != 2 {
		t.Fatalf("purge: %d %v", n, err)
	}
	exec(`INSERT INTO projects(id, created_by, created_at, meta_enc, key_version, deleted_at) VALUES ('p', 'alice', 1, x'00', 1, ?)`, Now()-1000)
	st.Close()

	res, err := Restore(ctx, dir, backup, RestoreOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Carried {
		t.Error("a restore over the same server must say the revocations were carried")
	}
	st, err = Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	for p, deleted := range map[string]bool{"p": true, "q": true, "r": false} {
		var at sql.NullInt64
		st.DB.QueryRow(`SELECT deleted_at FROM projects WHERE id = ?`, p).Scan(&at)
		if at.Valid != deleted {
			t.Errorf("project %s deleted=%v after restore, want %v", p, at.Valid, deleted)
		}
		var wraps int
		st.DB.QueryRow(`SELECT COUNT(*) FROM project_keys WHERE project_id = ?`, p).Scan(&wraps)
		if deleted && wraps != 0 {
			t.Errorf("deleted project %s has %d key wraps again", p, wraps)
		}
		if !deleted && wraps != 3 {
			t.Errorf("project %s lost its key wraps: %d", p, wraps)
		}
	}
	st.Close()

	// The same snapshot on a fresh server with other accounts.
	fresh := t.TempDir()
	st, err = Open(ctx, fresh)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB.Exec(`INSERT INTO accounts(id, username, display_name, server_role, can_create_projects, kdf, salt, auth_verifier,
		recovery_verifier, wrapped_account_key_pw, wrapped_account_key_recovery, box_pub, sign_pub, private_keys_enc, created_at)
		VALUES ('zed', 'zed', 'zed', 'admin', 1, '{}', x'00', x'01', x'02', x'03', x'04', x'05', x'06', x'07', 1)`); err != nil {
		t.Fatal(err)
	}
	st.Close()
	res, err = Restore(ctx, fresh, backup, RestoreOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if res.Carried {
		t.Error("a restore on another server must not claim the revocations were carried")
	}
	st, err = Open(ctx, fresh)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	var deleted int
	st.DB.QueryRow(`SELECT COUNT(*) FROM projects WHERE deleted_at IS NOT NULL`).Scan(&deleted)
	if deleted != 0 {
		t.Errorf("a restore on a fresh server marked %d projects deleted", deleted)
	}
}

// R2-5: a database copied with its -wal (cp of a running server, a disk
// snapshot) is restored with what the journal holds.
func TestRestoreFromFileWithWAL(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	st, err := Open(ctx, src)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := st.DB.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.ExecContext(ctx, `PRAGMA wal_autocheckpoint = 0`); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5; i++ {
		if _, err := conn.ExecContext(ctx, `INSERT INTO setup_codes(id, code_hash, server_role, can_create_projects, created_at, expires_at)
			VALUES (?, ?, 'user', 0, 1, ?)`, NewID(), RandomBytes(32), Now()+3600_000); err != nil {
			t.Fatal(err)
		}
	}
	// Copy the files while the server runs: the rows are in the journal only.
	copied := t.TempDir()
	file := filepath.Join(copied, "clowder.db")
	if err := copyFile(filepath.Join(src, DBFileName), file); err != nil {
		t.Fatal(err)
	}
	if err := copyFile(filepath.Join(src, DBFileName)+"-wal", file+"-wal"); err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(file + "-wal"); err != nil || fi.Size() == 0 {
		t.Fatalf("the copy has no journal: %v %v", fi, err)
	}
	conn.Close()
	st.Close()

	dir := t.TempDir()
	if _, err := Restore(ctx, dir, file, RestoreOptions{}); err != nil {
		t.Fatalf("restore: %v", err)
	}
	if fi, err := os.Stat(filepath.Join(dir, DBFileName)); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("restored database %v %v", fi, err)
	}
	st, err = Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if n := countRows(t, st, "setup_codes"); n != 5 {
		t.Fatalf("restored %d setup codes, want the 5 of the journal", n)
	}
}

// R2-1: install.sh rollback restores with the program it rolls back from,
// before the older one takes over: KeepSchema leaves the snapshot at its
// own (older) schema, which the older program opens, and still carries the
// revocations of the live database.
func TestRestoreKeepSchema(t *testing.T) {
	ctx := context.Background()
	saved := migrations
	defer func() { migrations = saved }()
	migrations = saved[:len(saved)-1] // the older program
	dir := t.TempDir()
	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	exec := seedTeam(t, st)
	backup, err := st.Backup(ctx, filepath.Join(dir, BackupDir), "pre-update", 0)
	if err != nil {
		t.Fatal(err)
	}
	st.Close()

	migrations = saved // the update
	st, err = Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	exec = func(q string, args ...any) {
		if _, err := st.DB.Exec(q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	exec(`UPDATE accounts SET disabled_at = ? WHERE id = 'eve'`, Now())
	exec(`UPDATE members SET removed_at = ? WHERE account_id = 'eve'`, Now())
	exec(`DELETE FROM project_keys WHERE account_id = 'eve'`)
	st.Close()

	res, err := Restore(ctx, dir, backup, RestoreOptions{KeepSchema: true})
	if err != nil {
		t.Fatal(err)
	}
	if !res.Carried {
		t.Error("revocations not carried")
	}
	migrations = saved[:len(saved)-1] // the older program opens it as is
	st, err = OpenExisting(ctx, dir)
	if err != nil {
		t.Fatalf("the older program cannot open the restored database: %v", err)
	}
	defer st.Close()
	var disabled sql.NullInt64
	st.DB.QueryRow(`SELECT disabled_at FROM accounts WHERE id = 'eve'`).Scan(&disabled)
	if !disabled.Valid {
		t.Error("the disabled account is enabled again")
	}
	var wraps, live int
	st.DB.QueryRow(`SELECT COUNT(*) FROM project_keys WHERE account_id = 'eve'`).Scan(&wraps)
	st.DB.QueryRow(`SELECT COUNT(*) FROM sessions WHERE revoked_at IS NULL`).Scan(&live)
	if wraps != 0 || live != 0 {
		t.Errorf("after restore: eve has %d wraps, %d sessions alive", wraps, live)
	}
}

// Review of the R2 fixes, S3: a project missing from the live database is
// not taken for purged. Restoring an older snapshot first and the right one
// after must not mark the projects made in between as deleted.
func TestRestoreOrderKeepsProjectsMadeLater(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	exec := seedTeam(t, st)
	older, err := st.Backup(ctx, filepath.Join(dir, BackupDir), "older", 0)
	if err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO projects(id, created_by, created_at, meta_enc, key_version) VALUES ('n', 'alice', 1, x'00', 1)`)
	exec(`INSERT INTO members(project_id, account_id, role, added_at) VALUES ('n', 'alice', 'owner', 1)`)
	exec(`INSERT INTO project_keys(project_id, key_version, account_id, wrapped_key, wrapped_by, created_at) VALUES ('n', 1, 'alice', x'00', 'alice', 1)`)
	newer, err := st.Backup(ctx, filepath.Join(dir, BackupDir), "newer", 0)
	if err != nil {
		t.Fatal(err)
	}
	st.Close()
	for _, b := range []string{older, newer} {
		if _, err := Restore(ctx, dir, b, RestoreOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	st, err = Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	var deleted sql.NullInt64
	var wraps int
	st.DB.QueryRow(`SELECT deleted_at FROM projects WHERE id = 'n'`).Scan(&deleted)
	st.DB.QueryRow(`SELECT COUNT(*) FROM project_keys WHERE project_id = 'n'`).Scan(&wraps)
	if deleted.Valid || wraps != 1 {
		t.Fatalf("a project never deleted came back deleted (%v) with %d wraps", deleted.Valid, wraps)
	}
}

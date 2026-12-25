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

func TestBackupRestore(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateSetupCode(ctx, "admin", false, time.Hour); err != nil {
		t.Fatal(err)
	}
	backups := filepath.Join(dir, BackupDir)
	path, err := st.Backup(ctx, backups, "clowder", 2)
	if err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(path); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("backup file %v %v", fi, err)
	}
	for i := 0; i < 3; i++ {
		if _, err := st.Backup(ctx, backups, "clowder", 2); err != nil {
			t.Fatal(err)
		}
	}
	if list, _ := ListBackups(backups, "clowder"); len(list) != 2 {
		t.Fatalf("pruning kept %d backups, want 2", len(list))
	}
	if _, err := st.Backup(ctx, backups, "pre-update", 0); err != nil {
		t.Fatal(err)
	}
	if list, _ := ListBackups(backups, "clowder"); len(list) != 2 {
		t.Fatalf("another prefix must not count: %d", len(list))
	}

	// Change the database after the backup, then restore it.
	if _, err := st.CreateSetupCode(ctx, "user", false, time.Hour); err != nil {
		t.Fatal(err)
	}
	before, _ := st.InstanceID(ctx)
	list, _ := ListBackups(backups, "clowder")

	// A running server holds the lock: restore refuses.
	unlock, err := Lock(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Restore(ctx, dir, list[0], RestoreOptions{}); !errors.Is(err, ErrServerRunning) {
		t.Fatalf("restore while running: %v", err)
	}
	unlock()
	st.Close()

	res, err := Restore(ctx, dir, list[0], RestoreOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(res.Kept); err != nil {
		t.Fatalf("previous database not kept: %v", err)
	}
	st, err = Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	var codes int
	st.DB.QueryRow(`SELECT COUNT(*) FROM setup_codes`).Scan(&codes)
	if codes != 1 {
		t.Fatalf("restored database has %d codes, want 1", codes)
	}
	if after, _ := st.InstanceID(ctx); after == before {
		t.Fatal("restore must give a new instance id")
	}
}

func TestRestoreRejectsGarbage(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	bad := filepath.Join(t.TempDir(), "bad.db")
	os.WriteFile(bad, []byte("not a database"), 0o600)
	if _, err := Restore(ctx, dir, bad, RestoreOptions{}); err == nil {
		t.Fatal("restore accepted a non-database")
	}
}

func TestStatsAndUsers(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if err := st.DisableAccount(ctx, "nobody", false); !errors.Is(err, ErrNoAccount) {
		t.Fatalf("disable unknown: %v", err)
	}
	if err := st.SetCanCreateProjects(ctx, "nobody", true); !errors.Is(err, ErrNoAccount) {
		t.Fatalf("allow unknown: %v", err)
	}
	s, err := st.Stats(ctx)
	if err != nil || s.Accounts != 0 || s.DBBytes == 0 {
		t.Fatalf("stats %+v %v", s, err)
	}
}

// R2-3: a snapshot that fails half-way (disk full) leaves no file: a cut
// file under a real name would keep the disk full, look like the newest
// backup to doctor and push real snapshots out of the pruning.
func TestFailedBackupLeavesNoFile(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	backups := filepath.Join(dir, BackupDir)
	vacuumIntoFn = func(ctx context.Context, db *sql.DB, path string) error {
		os.WriteFile(path, make([]byte, 64<<10), 0o644)
		os.WriteFile(path+"-journal", make([]byte, 512), 0o644)
		return errors.New("database or disk is full (13)")
	}
	defer func() { vacuumIntoFn = vacuumInto }()
	if _, err := st.Backup(ctx, backups, "clowder", 14); err == nil {
		t.Fatal("a failed snapshot reported success")
	}
	entries, _ := os.ReadDir(backups)
	for _, e := range entries {
		t.Errorf("left behind: %s", e.Name())
	}
	if list, _ := ListBackups(backups, "clowder"); len(list) != 0 {
		t.Fatalf("ListBackups: %v", list)
	}

	vacuumIntoFn = vacuumInto
	path, err := st.Backup(ctx, backups, "clowder", 14)
	if err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(path); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("snapshot %v %v", fi, err)
	}
	if entries, _ := os.ReadDir(backups); len(entries) != 1 {
		t.Fatalf("%d files after one snapshot", len(entries))
	}
}

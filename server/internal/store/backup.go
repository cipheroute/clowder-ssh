package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
)

// Backups: docs/clowder/server-design.md 8.3. A backup is a consistent
// snapshot made with VACUUM INTO while the server keeps running.

// BackupDir is the backup folder inside the data directory.
const BackupDir = "backups"

const lockFileName = "clowder.lock"

// ErrServerRunning: the data directory is locked by a running server.
var ErrServerRunning = errors.New("сервер работает с этой папкой данных: сначала остановите его (systemctl stop clowder-server)")

// Lock takes the data directory lock (held by "serve" for its lifetime).
// The returned function releases it.
func Lock(dataDir string) (func(), error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(dataDir, lockFileName), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrServerRunning
		}
		return nil, err
	}
	return func() {
		syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		f.Close()
	}, nil
}

// Backup writes a snapshot to dir as <prefix>-YYYYmmdd-HHMMSS.db and keeps
// the newest `keep` files with that prefix (keep <= 0 keeps all).
func (s *Store) Backup(ctx context.Context, dir, prefix string, keep int) (string, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	name := fmt.Sprintf("%s-%s.db", prefix, time.Now().UTC().Format("20060102-150405"))
	path := filepath.Join(dir, name)
	for i := 1; fileExists(path); i++ {
		path = filepath.Join(dir, fmt.Sprintf("%s-%s-%d.db", prefix, time.Now().UTC().Format("20060102-150405"), i))
	}
	// No snapshot keeps the key blob of an invite that can no longer be used
	// (used, revoked, expired, stale after a rotation, deleted project): an
	// old code from a chat would otherwise open the backup (L6).
	if _, err := s.DB.ExecContext(ctx, `UPDATE invites SET key_blob_enc = X'' WHERE length(key_blob_enc) > 0 AND (
		used_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at <= ?
		OR key_version <> (SELECT p.key_version FROM projects p WHERE p.id = invites.project_id)
		OR (SELECT p.deleted_at FROM projects p WHERE p.id = invites.project_id) IS NOT NULL)`, Now()); err != nil {
		return "", fmt.Errorf("backup: %w", err)
	}
	// Written under a temporary name and renamed when whole: a snapshot cut
	// short (disk full) must not lie there as the newest backup (R2-3).
	tmp := path + ".tmp"
	if err := vacuumIntoFn(ctx, s.DB, tmp); err != nil {
		removeDBFiles(tmp)
		os.Remove(tmp + "-journal")
		return "", fmt.Errorf("backup: %w", err)
	}
	if err := finishFile(tmp, path); err != nil {
		removeDBFiles(tmp)
		return "", fmt.Errorf("backup: %w", err)
	}
	if keep > 0 {
		if err := PruneBackups(dir, prefix, keep); err != nil {
			return path, err
		}
	}
	return path, nil
}

// ListBackups returns backup files with the prefix, newest first.
func ListBackups(dir, prefix string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range entries {
		n := e.Name()
		if !e.IsDir() && strings.HasPrefix(n, prefix+"-") && strings.HasSuffix(n, ".db") {
			out = append(out, filepath.Join(dir, n))
		}
	}
	// Names carry a sortable UTC timestamp.
	sort.Sort(sort.Reverse(sort.StringSlice(out)))
	return out, nil
}

// PruneBackups deletes all but the newest keep backups with the prefix.
func PruneBackups(dir, prefix string, keep int) error {
	files, err := ListBackups(dir, prefix)
	if err != nil {
		return err
	}
	for i, f := range files {
		if i >= keep {
			if err := os.Remove(f); err != nil {
				return err
			}
		}
	}
	return nil
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// CheckBackup opens a backup read-only and checks its integrity and schema.
func CheckBackup(ctx context.Context, file string) (int, error) {
	db, err := sql.Open("sqlite", "file:"+file+"?mode=ro&_pragma=busy_timeout(5000)")
	if err != nil {
		return 0, err
	}
	defer db.Close()
	var result string
	if err := db.QueryRowContext(ctx, `PRAGMA integrity_check`).Scan(&result); err != nil {
		return 0, fmt.Errorf("integrity check: %w", err)
	}
	if result != "ok" {
		return 0, fmt.Errorf("integrity check: %s", result)
	}
	v, err := currentVersion(db)
	if err != nil {
		return 0, fmt.Errorf("not a clowder-server database: %w", err)
	}
	if v > SchemaVersion() {
		return v, fmt.Errorf("%w: backup %d, server %d", ErrSchemaTooNew, v, SchemaVersion())
	}
	return v, nil
}

// Restore replaces the database in dataDir with a backup. The server must be
// stopped and no other command may have the database open (ErrServerRunning,
// ErrDataDirBusy).
//
// The backup is copied (through SQLite, with its -wal) to
// clowder.db.restoring and prepared there: migrated,
// given a new instance id (clients then see that the server went back in
// time) and made to keep every revocation of the live database (H3):
// removals, disabled accounts, password changes; all sessions end, open
// invites and setup codes are void, every project is marked for key
// rotation; projects deleted since stay deleted, the keys of every account
// stay those of the live database (R2-2, R2-4). Only then does it
// atomically replace the live database, which is
// kept as clowder.db.before-restore-<time>. A failure at any step leaves the
// live database as it was (M9).
//
// Restore never keeps going back to a state the live database revoked (R2-6
// tells when it could not: no live database or another server's).
func Restore(ctx context.Context, dataDir, file string, opts RestoreOptions) (res RestoreResult, err error) {
	unlock, err := Lock(dataDir)
	if err != nil {
		return res, err
	}
	defer unlock()
	dbUnlock, err := lockDB(dataDir, true)
	if err != nil {
		return res, err
	}
	defer dbUnlock()
	if _, err := CheckBackup(ctx, file); err != nil {
		return res, err
	}
	dbPath := filepath.Join(dataDir, DBFileName)
	tmp := dbPath + ".restoring"
	removeDBFiles(tmp)
	defer func() {
		if err != nil {
			removeDBFiles(tmp)
		}
	}()
	if err := snapshotFileFn(ctx, file, tmp); err != nil {
		return res, fmt.Errorf("копирование снимка: %w", err)
	}
	if restoreHook != nil {
		restoreHook()
	}
	live := ""
	if fileExists(dbPath) {
		if err := checkpoint(ctx, dbPath); err != nil {
			return res, fmt.Errorf("живая база не сложена в основной файл (checkpoint): %w", err)
		}
		live = dbPath
	}
	if res.Carried, err = prepareRestored(ctx, tmp, live, !opts.KeepSchema); err != nil {
		return res, fmt.Errorf("подготовка восстановленной базы: %w", err)
	}
	if fi, err := os.Stat(tmp + "-wal"); err == nil && fi.Size() > 0 {
		return res, errors.New("подготовка восстановленной базы: журнал WAL не сложен")
	}
	os.Remove(tmp + "-wal")
	os.Remove(tmp + "-shm")
	if live != "" {
		kept := dbPath + ".before-restore-" + time.Now().UTC().Format("20060102-150405")
		if err := os.Link(dbPath, kept); err != nil {
			if err := copyFile(dbPath, kept); err != nil {
				return res, fmt.Errorf("сохранение текущей базы: %w", err)
			}
		}
		if fi, err := os.Stat(dbPath + "-wal"); err == nil && fi.Size() > 0 {
			os.Rename(dbPath+"-wal", kept+"-wal")
		}
		os.Remove(dbPath + "-wal")
		os.Remove(dbPath + "-shm")
		res.Kept = kept
	}
	if err := os.Rename(tmp, dbPath); err != nil {
		return res, err
	}
	return res, syncDir(dataDir)
}

// RestoreOptions of Restore.
type RestoreOptions struct {
	// KeepSchema leaves the snapshot at its own schema instead of migrating
	// it: install.sh rollback restores with the program it rolls back from
	// (which carries the revocations), then the older program opens the
	// snapshot at the schema it knows (R2-1). The preparation touches only
	// columns of schema 1.
	KeepSchema bool
}

// RestoreResult of Restore: where the live database was kept and whether
// its revocations were carried into the restored one.
type RestoreResult struct {
	Kept    string
	Carried bool
}

// lockDB takes clowder.db.lock: shared and waiting for every command that
// opens the database, exclusive and failing at once for Restore (L12).
func lockDB(dataDir string, exclusive bool) (func(), error) {
	f, err := os.OpenFile(filepath.Join(dataDir, DBFileName+".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	how := syscall.LOCK_SH
	if exclusive {
		how = syscall.LOCK_EX | syscall.LOCK_NB
	}
	if err := syscall.Flock(int(f.Fd()), how); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrDataDirBusy
		}
		return nil, err
	}
	return func() {
		syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		f.Close()
	}, nil
}

// checkpoint folds the WAL of the database at path into its main file.
func checkpoint(ctx context.Context, path string) error {
	db, err := openDB(path, "rw")
	if err != nil {
		return err
	}
	defer db.Close()
	var busy, logFrames, done int
	if err := db.QueryRowContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`).Scan(&busy, &logFrames, &done); err != nil {
		return err
	}
	if busy != 0 {
		return errors.New("база занята")
	}
	return nil
}

// prepareRestored migrates the copy at path, carries the revocations of the
// live database forward and gives it a new instance id. carried is false
// when there was nothing to carry them from: no live database, or one of
// another server (no account in common, R2-6).
func prepareRestored(ctx context.Context, path, live string, migrate bool) (carried bool, err error) {
	st, err := openPath(ctx, path, migrate)
	if err != nil {
		return false, err
	}
	defer st.Close()
	conn, err := st.DB.Conn(ctx)
	if err != nil {
		return false, err
	}
	defer conn.Close()
	if live != "" {
		if _, err := conn.ExecContext(ctx, `ATTACH DATABASE ? AS kept`, "file:"+live+"?mode=ro"); err != nil {
			return false, err
		}
		if err := conn.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM main.accounts a JOIN kept.accounts k ON k.id = a.id)`).Scan(&carried); err != nil {
			return false, err
		}
	}
	hasTable := func(schema, table string) bool {
		var n int
		conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM `+schema+`.sqlite_master WHERE type = 'table' AND name = ?`, table).Scan(&n)
		return n > 0
	}
	keptPurged := live != "" && hasTable("kept", "purged_projects")
	mainPurged := hasTable("main", "purged_projects")
	hasEpoch := func(schema string) bool {
		var n int
		conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM pragma_table_info('projects', ?) WHERE name = 'members_epoch'`, schema).Scan(&n)
		return n > 0
	}
	mainEpoch := hasEpoch("main")
	keptEpoch := live != "" && hasEpoch("kept")
	hasKeyOwner := func(schema string) bool {
		var n int
		conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM pragma_table_info('members', ?) WHERE name = 'key_owner'`, schema).Scan(&n)
		return n > 0
	}
	mainKeyOwner := hasKeyOwner("main")
	keptKeyOwner := live != "" && hasKeyOwner("kept")
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	now := Now()
	var stmts []string
	if carried {
		stmts = append(stmts,
			`UPDATE main.members SET removed_at = k.removed_at FROM kept.members k
				WHERE k.project_id = members.project_id AND k.account_id = members.account_id
				AND k.removed_at IS NOT NULL AND members.removed_at IS NULL`,
			`UPDATE main.members SET role = k.role FROM kept.members k
				WHERE k.project_id = members.project_id AND k.account_id = members.account_id
				AND k.removed_at IS NULL AND members.removed_at IS NULL`,
			`UPDATE main.accounts SET disabled_at = k.disabled_at FROM kept.accounts k
				WHERE k.id = accounts.id AND k.disabled_at IS NOT NULL AND accounts.disabled_at IS NULL`,
			// The keys of an account always come from one database: a rekey
			// after the snapshot changed the account key, its wraps, the
			// private and the public keys together (R2-2). A deleted account
			// stays deleted under its freed name.
			`UPDATE main.accounts SET kdf = k.kdf, salt = k.salt, auth_verifier = k.auth_verifier,
				recovery_verifier = k.recovery_verifier, wrapped_account_key_pw = k.wrapped_account_key_pw,
				wrapped_account_key_recovery = k.wrapped_account_key_recovery,
				box_pub = k.box_pub, sign_pub = k.sign_pub, private_keys_enc = k.private_keys_enc,
				username = k.username, display_name = k.display_name,
				server_role = k.server_role, can_create_projects = k.can_create_projects
				FROM kept.accounts k WHERE k.id = accounts.id`,
			// The wrap of the same key for the same account, rewrapped by a
			// rekey: no new access, only the wrap its new keys open (R2-2).
			`UPDATE main.project_keys SET wrapped_key = k.wrapped_key, wrapped_by = k.wrapped_by, created_at = k.created_at
				FROM kept.project_keys k
				WHERE k.project_id = project_keys.project_id AND k.key_version = project_keys.key_version
				AND k.account_id = project_keys.account_id AND k.wrapped_key <> project_keys.wrapped_key`,
			// The key binding of an active member, made with the same project key.
			`UPDATE main.members SET key_binding_enc = k.key_binding_enc FROM kept.members k
				WHERE k.project_id = members.project_id AND k.account_id = members.account_id
				AND k.removed_at IS NULL AND members.removed_at IS NULL AND k.key_binding_enc IS NOT NULL
				AND (SELECT key_version FROM kept.projects WHERE id = members.project_id)
					= (SELECT key_version FROM main.projects WHERE id = members.project_id)`,
			// A deleted project stays deleted (R2-4).
			`UPDATE main.projects SET deleted_at = k.deleted_at FROM kept.projects k
				WHERE k.id = projects.id AND k.deleted_at IS NOT NULL AND projects.deleted_at IS NULL`,
		)
		if mainKeyOwner {
			stmts = append(stmts,
				`UPDATE main.members SET key_owner = 0 WHERE removed_at IS NOT NULL OR role <> 'owner'`,
			)
			if keptKeyOwner {
				stmts = append(stmts,
					`UPDATE main.members SET key_owner = k.key_owner FROM kept.members k
						WHERE k.project_id = members.project_id AND k.account_id = members.account_id
						AND k.removed_at IS NULL AND members.removed_at IS NULL AND members.role = 'owner'
						AND (SELECT key_version FROM kept.projects WHERE id = members.project_id)
							= (SELECT key_version FROM main.projects WHERE id = members.project_id)`,
				)
			}
		}
		// A purged one too, by the record purge-deleted left; a project that
		// is only missing (an older snapshot restored before) is not purged.
		if keptPurged {
			stmts = append(stmts, `UPDATE main.projects SET deleted_at = :now
				WHERE deleted_at IS NULL AND id IN (SELECT id FROM kept.purged_projects)`)
			if mainPurged {
				stmts = append(stmts, `INSERT OR IGNORE INTO main.purged_projects(id, purged_at) SELECT id, purged_at FROM kept.purged_projects`)
			}
		}
	}
	// members_epoch past both databases: a rotation prepared for members a
	// client saw before the restore never matches again (R2-15 holds).
	if mainEpoch && keptEpoch {
		stmts = append(stmts, `UPDATE main.projects SET members_epoch = members_epoch + 1
			+ COALESCE((SELECT k.members_epoch FROM kept.projects k WHERE k.id = projects.id), 0)`)
	} else if mainEpoch {
		stmts = append(stmts, `UPDATE main.projects SET members_epoch = members_epoch + 1`)
	}
	stmts = append(stmts,
		`DELETE FROM main.project_keys WHERE project_id IN (SELECT id FROM main.projects WHERE deleted_at IS NOT NULL)`,
		`DELETE FROM main.project_keys WHERE EXISTS (SELECT 1 FROM main.members m
			WHERE m.project_id = project_keys.project_id AND m.account_id = project_keys.account_id AND m.removed_at IS NOT NULL)`,
		`UPDATE main.sessions SET revoked_at = :now WHERE revoked_at IS NULL`,
		`UPDATE main.invites SET revoked_at = :now WHERE used_at IS NULL AND revoked_at IS NULL`,
		`UPDATE main.invites SET key_blob_enc = X'' WHERE length(key_blob_enc) > 0`,
		`UPDATE main.setup_codes SET expires_at = :now WHERE used_at IS NULL AND expires_at > :now`,
		`UPDATE main.projects SET rotation_pending = 1 WHERE deleted_at IS NULL`,
	)
	for _, q := range stmts {
		if _, err := tx.ExecContext(ctx, q, sql.Named("now", now)); err != nil {
			tx.Rollback()
			return false, err
		}
	}
	if _, err := tx.ExecContext(ctx, `UPDATE main.server_meta SET value = ? WHERE key = ?`, []byte(NewID()), metaInstanceID); err != nil {
		tx.Rollback()
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	if live != "" {
		if _, err := conn.ExecContext(ctx, `DETACH DATABASE kept`); err != nil {
			return false, err
		}
	}
	var busy, logFrames, done int
	if err := conn.QueryRowContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`).Scan(&busy, &logFrames, &done); err != nil {
		return false, err
	}
	if busy != 0 {
		return false, errors.New("копия занята")
	}
	return carried, nil
}

// snapshotFile writes a consistent copy of the database file at src to dst
// through SQLite, so a -wal next to src (a copy of a running server, a disk
// snapshot) is not lost the way a plain file copy loses it (R2-5).
func snapshotFile(ctx context.Context, src, dst string) error {
	db, err := sql.Open("sqlite", "file:"+src+"?mode=ro&_pragma=busy_timeout(5000)")
	if err != nil {
		return err
	}
	defer db.Close()
	if err := vacuumIntoFn(ctx, db, dst); err != nil {
		removeDBFiles(dst)
		os.Remove(dst + "-journal")
		return err
	}
	return finishFile(dst, dst)
}

// finishFile makes the file at tmp durable and private (0600), then puts it
// at path.
func finishFile(tmp, path string) error {
	f, err := os.OpenFile(tmp, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		return err
	}
	if tmp != path {
		if err := os.Rename(tmp, path); err != nil {
			return err
		}
	}
	return syncDir(filepath.Dir(path))
}

func removeDBFiles(path string) {
	for _, suffix := range []string{"", "-wal", "-shm"} {
		os.Remove(path + suffix)
	}
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Sync(); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// Stats for "status".
type Stats struct {
	Accounts, Projects, Items, Revisions, Sessions int64
	DBBytes                                        int64
}

// Stats counts rows and the database size.
func (s *Store) Stats(ctx context.Context) (Stats, error) {
	var st Stats
	for _, q := range []struct {
		sql string
		dst *int64
	}{
		{`SELECT COUNT(*) FROM accounts WHERE disabled_at IS NULL`, &st.Accounts},
		{`SELECT COUNT(*) FROM projects WHERE deleted_at IS NULL`, &st.Projects},
		{`SELECT COUNT(*) FROM items`, &st.Items},
		{`SELECT COUNT(*) FROM item_revisions`, &st.Revisions},
		{`SELECT COUNT(*) FROM sessions WHERE revoked_at IS NULL AND expires_at > ?`, &st.Sessions},
	} {
		var err error
		if strings.Contains(q.sql, "?") {
			err = s.DB.QueryRowContext(ctx, q.sql, Now()).Scan(q.dst)
		} else {
			err = s.DB.QueryRowContext(ctx, q.sql).Scan(q.dst)
		}
		if err != nil {
			return st, err
		}
	}
	for _, suffix := range []string{"", "-wal"} {
		if fi, err := os.Stat(s.Path + suffix); err == nil {
			st.DBBytes += fi.Size()
		}
	}
	return st, nil
}

func vacuumInto(ctx context.Context, db *sql.DB, path string) error {
	_, err := db.ExecContext(ctx, `VACUUM INTO ?`, path)
	return err
}

// Test seams.
var (
	snapshotFileFn = snapshotFile
	vacuumIntoFn   = vacuumInto
	restoreHook    func()
)

// ErrDataDirBusy: another clowder-server command is using the database.
var ErrDataDirBusy = errors.New("другая команда clowder-server работает с базой: дождитесь её и повторите")

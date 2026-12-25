// Package store owns the SQLite database of clowder-server: opening it,
// schema migrations, server metadata, backups and restores.
//
// The server stores only what clients send it. Every *_enc, ciphertext and
// wrapped_* column is an opaque blob encrypted on the client (see
// docs/clowder/server-design.md, sections 4 and 5).
package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite" // registers the "sqlite" driver
)

// DBFileName is the database file inside the data directory.
const DBFileName = "clowder.db"

// Store wraps the database handle.
type Store struct {
	DB *sql.DB
	// ReadDB runs read transactions (BEGIN DEFERRED, query_only): one
	// snapshot for several queries without taking the write lock.
	ReadDB *sql.DB
	Path   string
	unlock func()
}

// ErrSchemaTooNew means the database was migrated by a newer server
// (for example after a rollback of the program without the data).
var ErrSchemaTooNew = errors.New("схема базы новее этой версии сервера (верните новую программу или восстановите бэкап)")

// Open opens (creating if needed) the database in dataDir and applies
// pending migrations. Only "serve" (under its lock) and "migrate" use it;
// maintenance commands use OpenExisting.
func Open(ctx context.Context, dataDir string) (*Store, error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, fmt.Errorf("create data dir: %w", err)
	}
	unlock, err := lockDB(dataDir, false)
	if err != nil {
		return nil, err
	}
	s, err := openPath(ctx, filepath.Join(dataDir, DBFileName), true)
	if err != nil {
		unlock()
		return nil, err
	}
	s.unlock = unlock
	return s, nil
}

// ErrNoDatabase: the data directory has no database yet.
var ErrNoDatabase = errors.New("в папке данных нет базы: сначала установите сервер (install.sh install) или укажите --data")

// OpenExisting opens an existing database for maintenance commands
// (setup-code, backup, status, users): it neither creates the database nor
// migrates it, and refuses a schema other than this program's (L27).
func OpenExisting(ctx context.Context, dataDir string) (*Store, error) {
	path := filepath.Join(dataDir, DBFileName)
	if !fileExists(path) {
		return nil, fmt.Errorf("%w (%s)", ErrNoDatabase, dataDir)
	}
	unlock, err := lockDB(dataDir, false)
	if err != nil {
		return nil, err
	}
	s, err := openPath(ctx, path, false)
	if err != nil {
		unlock()
		return nil, err
	}
	s.unlock = unlock
	v, err := s.DatabaseVersion(ctx)
	if err == nil && v != SchemaVersion() {
		which := ErrSchemaTooOld
		if v > SchemaVersion() {
			which = ErrSchemaTooNew
		}
		err = fmt.Errorf("%w: база %d, программа %d. Команды обслуживания выполняйте установленной программой; обновление — install.sh update", which, v, SchemaVersion())
	}
	if err != nil {
		s.Close()
		return nil, err
	}
	return s, nil
}

// openPath opens the database file at path without the directory lock;
// with migrate it creates the file if needed and applies migrations.
func openPath(ctx context.Context, path string, migrate bool) (*Store, error) {
	mode := "rw"
	if migrate {
		mode = "rwc"
	}
	db, err := openDB(path, mode)
	if err != nil {
		return nil, err
	}
	s := &Store{DB: db, Path: path}
	if migrate {
		if err := s.migrate(ctx); err != nil {
			db.Close()
			return nil, err
		}
		if err := s.ensureMeta(ctx); err != nil {
			db.Close()
			return nil, err
		}
	}
	if s.ReadDB, err = openReadDB(path); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func openReadDB(path string) (*sql.DB, error) {
	q := url.Values{}
	q.Add("_pragma", "busy_timeout(10000)")
	q.Add("_pragma", "query_only(1)")
	q.Set("_txlock", "deferred")
	q.Set("mode", "rw")
	db, err := sql.Open("sqlite", "file:"+path+"?"+q.Encode())
	if err != nil {
		return nil, fmt.Errorf("open database: %w", err)
	}
	db.SetMaxOpenConns(4)
	return db, nil
}

// ReadTx runs fn in a read transaction: every query sees one snapshot.
func (s *Store) ReadTx(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := s.ReadDB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	return fn(tx)
}

func openDB(path, mode string) (*sql.DB, error) {
	q := url.Values{}
	q.Add("_pragma", "busy_timeout(10000)")
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", "foreign_keys(1)")
	q.Add("_pragma", "synchronous(FULL)")
	q.Set("_txlock", "immediate")
	q.Set("mode", mode)
	db, err := sql.Open("sqlite", "file:"+path+"?"+q.Encode())
	if err != nil {
		return nil, fmt.Errorf("open database: %w", err)
	}
	db.SetMaxOpenConns(4)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, fmt.Errorf("open database: %w", err)
	}
	return db, nil
}

// Close closes the database and releases the directory lock.
func (s *Store) Close() error {
	if s.ReadDB != nil {
		s.ReadDB.Close()
	}
	err := s.DB.Close()
	if s.unlock != nil {
		s.unlock()
		s.unlock = nil
	}
	return err
}

// Now is the current time in unix milliseconds, the unit of every *_at column.
func Now() int64 { return time.Now().UnixMilli() }

// NewID returns a random 128-bit id as 32 hex characters.
func NewID() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

// RandomBytes returns n random bytes.
func RandomBytes(n int) []byte {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return b
}

// Tx runs fn in a write transaction (BEGIN IMMEDIATE) and commits it when fn
// returns nil.
func (s *Store) Tx(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		tx.Rollback()
		return err
	}
	return tx.Commit()
}

// --- server metadata -------------------------------------------------------

const (
	metaInstanceID = "instance_id"
	metaSecret     = "secret"
)

func (s *Store) ensureMeta(ctx context.Context) error {
	return s.Tx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO server_meta(key, value) VALUES (?, ?)`,
			metaInstanceID, []byte(NewID())); err != nil {
			return err
		}
		_, err := tx.Exec(`INSERT OR IGNORE INTO server_meta(key, value) VALUES (?, ?)`,
			metaSecret, RandomBytes(32))
		return err
	})
}

func (s *Store) meta(ctx context.Context, key string) ([]byte, error) {
	var v []byte
	err := s.DB.QueryRowContext(ctx, `SELECT value FROM server_meta WHERE key = ?`, key).Scan(&v)
	return v, err
}

// InstanceID identifies this database. It changes after a restore from a
// backup, so clients notice that the server may have gone back in time.
func (s *Store) InstanceID(ctx context.Context) (string, error) {
	v, err := s.meta(ctx, metaInstanceID)
	return string(v), err
}

// Secret is a random server key (fake prelogin salts and the like).
func (s *Store) Secret(ctx context.Context) ([]byte, error) {
	return s.meta(ctx, metaSecret)
}

// RenewInstanceID gives the database a new instance id.
func (s *Store) RenewInstanceID(ctx context.Context) (string, error) {
	id := NewID()
	_, err := s.DB.ExecContext(ctx, `UPDATE server_meta SET value = ? WHERE key = ?`, []byte(id), metaInstanceID)
	return id, err
}

// ErrSchemaTooOld: the database has not been migrated to this program's schema.
var ErrSchemaTooOld = errors.New("схема базы старее этой программы")

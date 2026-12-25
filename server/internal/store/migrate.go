package store

import (
	"context"
	"database/sql"
	"fmt"
)

// migrations[i] brings the schema from version i to i+1. Never edit a
// migration that has shipped; append a new one.
var migrations = []string{
	// 1: the tables of docs/clowder/server-design.md, section 4.
	`
CREATE TABLE server_meta (
  key   TEXT PRIMARY KEY,
  value BLOB NOT NULL
);

-- One-time registration codes printed by the installer / "setup-code".
CREATE TABLE setup_codes (
  id                  TEXT PRIMARY KEY,
  code_hash           BLOB NOT NULL UNIQUE,
  server_role         TEXT NOT NULL CHECK (server_role IN ('admin', 'user')),
  can_create_projects INTEGER NOT NULL,
  created_at          INTEGER NOT NULL,
  expires_at          INTEGER NOT NULL,
  used_by             TEXT,
  used_at             INTEGER
);

CREATE TABLE accounts (
  id                           TEXT PRIMARY KEY,
  username                     TEXT NOT NULL UNIQUE,
  display_name                 TEXT NOT NULL,
  server_role                  TEXT NOT NULL CHECK (server_role IN ('admin', 'user')),
  can_create_projects          INTEGER NOT NULL DEFAULT 0,
  kdf                          TEXT NOT NULL,
  salt                         BLOB NOT NULL,
  auth_verifier                BLOB NOT NULL,
  recovery_verifier            BLOB NOT NULL,
  wrapped_account_key_pw       BLOB NOT NULL,
  wrapped_account_key_recovery BLOB NOT NULL,
  box_pub                      BLOB NOT NULL,
  sign_pub                     BLOB NOT NULL,
  private_keys_enc             BLOB NOT NULL,
  created_at                   INTEGER NOT NULL,
  disabled_at                  INTEGER
);

CREATE TABLE sessions (
  id           TEXT PRIMARY KEY,
  account_id   TEXT NOT NULL REFERENCES accounts(id),
  token_hash   BLOB NOT NULL UNIQUE,
  device_name  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  revoked_at   INTEGER
);
CREATE INDEX sessions_account ON sessions(account_id);

CREATE TABLE projects (
  id               TEXT PRIMARY KEY,
  created_by       TEXT NOT NULL REFERENCES accounts(id),
  created_at       INTEGER NOT NULL,
  meta_enc         BLOB NOT NULL,
  key_version      INTEGER NOT NULL,
  rotation_pending INTEGER NOT NULL DEFAULT 0,
  seq              INTEGER NOT NULL DEFAULT 0,
  deleted_at       INTEGER
);

CREATE TABLE members (
  project_id      TEXT NOT NULL REFERENCES projects(id),
  account_id      TEXT NOT NULL REFERENCES accounts(id),
  role            TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  added_by        TEXT,
  added_at        INTEGER NOT NULL,
  removed_at      INTEGER,
  key_binding_enc BLOB,
  PRIMARY KEY (project_id, account_id)
);
CREATE INDEX members_account ON members(account_id);

CREATE TABLE project_keys (
  project_id  TEXT NOT NULL REFERENCES projects(id),
  key_version INTEGER NOT NULL,
  account_id  TEXT NOT NULL REFERENCES accounts(id),
  wrapped_key BLOB NOT NULL,
  wrapped_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (project_id, key_version, account_id)
);

CREATE TABLE invites (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  created_by   TEXT NOT NULL REFERENCES accounts(id),
  role         TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  token_hash   BLOB NOT NULL,
  key_version  INTEGER NOT NULL,
  key_blob_enc BLOB NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  used_by      TEXT,
  used_at      INTEGER,
  revoked_at   INTEGER
);
CREATE INDEX invites_project ON invites(project_id);

-- Current version of every item.
CREATE TABLE items (
  project_id  TEXT NOT NULL REFERENCES projects(id),
  item_id     TEXT NOT NULL,
  revision    INTEGER NOT NULL,
  key_version INTEGER NOT NULL,
  ciphertext  BLOB NOT NULL,
  deleted     INTEGER NOT NULL,
  author_id   TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  seq         INTEGER NOT NULL,
  PRIMARY KEY (project_id, item_id)
);
CREATE INDEX items_seq ON items(project_id, seq);

-- Every revision ever written (history and rollback).
CREATE TABLE item_revisions (
  project_id    TEXT NOT NULL REFERENCES projects(id),
  item_id       TEXT NOT NULL,
  revision      INTEGER NOT NULL,
  key_version   INTEGER NOT NULL,
  ciphertext    BLOB NOT NULL,
  deleted       INTEGER NOT NULL,
  author_id     TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  seq           INTEGER NOT NULL,
  restored_from INTEGER,
  PRIMARY KEY (project_id, item_id, revision)
);

CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT,
  account_id TEXT,
  action     TEXT NOT NULL,
  target     TEXT,
  at         INTEGER NOT NULL,
  ip         TEXT
);
CREATE INDEX audit_project ON audit_log(project_id, id);
`,
	// 2: the stored history of a project, for its quota (M5).
	`
ALTER TABLE projects ADD COLUMN stored_bytes INTEGER NOT NULL DEFAULT 0;
UPDATE projects SET stored_bytes = (SELECT COALESCE(SUM(length(r.ciphertext) + length(r.item_id) + 128), 0)
  FROM item_revisions r WHERE r.project_id = projects.id);
`,
	// 3: owners are asked to rotate after a lost device or a recovery (L25);
	// separate from rotation_pending, which makes an owner's client rotate.
	`
ALTER TABLE projects ADD COLUMN rotation_suggested INTEGER NOT NULL DEFAULT 0;
`,
	// 4: accounts disabled before "users disable" ended memberships (M1) leave
	// their projects now, as disableTx does (R2-20): memberships end, wraps
	// go, open invites are revoked, the projects are marked for rotation.
	// disableTx's last-owner rule holds: the only enabled owner of a live
	// project stays (its admin decides: users disable --force or delete);
	// members lists and rotate leave disabled accounts out anyway.
	`
CREATE TEMP TABLE m4_leaving AS SELECT a.id FROM accounts a WHERE a.disabled_at IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM members m JOIN projects p ON p.id = m.project_id
  WHERE m.account_id = a.id AND m.role = 'owner' AND m.removed_at IS NULL AND p.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM members o JOIN accounts oa ON oa.id = o.account_id
    WHERE o.project_id = m.project_id AND o.account_id <> m.account_id AND o.role = 'owner'
    AND o.removed_at IS NULL AND oa.disabled_at IS NULL));
UPDATE projects SET rotation_pending = 1 WHERE id IN (SELECT project_id FROM members
  WHERE account_id IN (SELECT id FROM m4_leaving) AND removed_at IS NULL);
INSERT INTO audit_log(project_id, account_id, action, target, at)
  SELECT project_id, NULL, 'member.remove', account_id, CAST(strftime('%s', 'now') AS INTEGER) * 1000
  FROM members WHERE account_id IN (SELECT id FROM m4_leaving) AND removed_at IS NULL;
UPDATE members SET removed_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
  WHERE removed_at IS NULL AND account_id IN (SELECT id FROM m4_leaving);
DELETE FROM project_keys WHERE account_id IN (SELECT id FROM m4_leaving);
UPDATE invites SET revoked_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000, key_blob_enc = X''
  WHERE used_at IS NULL AND revoked_at IS NULL AND created_by IN (SELECT id FROM m4_leaving);
UPDATE sessions SET revoked_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
  WHERE revoked_at IS NULL AND account_id IN (SELECT id FROM accounts WHERE disabled_at IS NOT NULL);
DROP TABLE m4_leaving;
`,
	// 5: members_epoch counts the changes of a project's members (who, which
	// role, which key pair); a rotation names the one its client saw (R2-15).
	// Seeded from the clock: after a rollback to a program without it and a
	// new update, no epoch a client saw before comes back.
	`
ALTER TABLE projects ADD COLUMN members_epoch INTEGER NOT NULL DEFAULT 0;
UPDATE projects SET members_epoch = CAST(strftime('%s', 'now') AS INTEGER) * 1000;
`,
	// 6: purge-deleted leaves a record of each project it erased, so restore
	// keeps them deleted without guessing from what is missing.
	`
CREATE TABLE purged_projects (
  id        TEXT PRIMARY KEY,
  purged_at INTEGER NOT NULL
);
`,
	// 7: key_owner records which active owners are named in the current project
	// key (docs/clowder/server-design.md 5.2, 5.4 Risk 3): a promoted owner not
	// yet rotated into the key cannot rotate it, so leave/remove/demote/disable
	// must keep at least one active key-owner holding a current key wrap.
	`
ALTER TABLE members ADD COLUMN key_owner INTEGER NOT NULL DEFAULT 0;
UPDATE members SET key_owner = 1 WHERE role = 'owner' AND removed_at IS NULL;
`,
}

// HistoryRowOverhead is what a stored revision costs on top of its
// ciphertext and id (row, indexes) in the history quota.
const HistoryRowOverhead = 128

// SchemaVersion is the schema this server writes.
func SchemaVersion() int { return len(migrations) }

func (s *Store) migrate(ctx context.Context) error {
	if _, err := s.DB.ExecContext(ctx,
		`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`); err != nil {
		return fmt.Errorf("migrate: %w", err)
	}
	return s.Tx(ctx, func(tx *sql.Tx) error {
		current, err := currentVersion(tx)
		if err != nil {
			return err
		}
		if current > len(migrations) {
			return fmt.Errorf("%w: database %d, server %d", ErrSchemaTooNew, current, len(migrations))
		}
		for v := current; v < len(migrations); v++ {
			if _, err := tx.Exec(migrations[v]); err != nil {
				return fmt.Errorf("migration %d: %w", v+1, err)
			}
		}
		if current == len(migrations) {
			return nil
		}
		if _, err := tx.Exec(`DELETE FROM schema_version`); err != nil {
			return err
		}
		_, err = tx.Exec(`INSERT INTO schema_version(version) VALUES (?)`, len(migrations))
		return err
	})
}

func currentVersion(q interface {
	QueryRow(string, ...any) *sql.Row
}) (int, error) {
	var v sql.NullInt64
	if err := q.QueryRow(`SELECT MAX(version) FROM schema_version`).Scan(&v); err != nil {
		return 0, err
	}
	return int(v.Int64), nil
}

// DatabaseVersion is the schema version recorded in the database.
func (s *Store) DatabaseVersion(ctx context.Context) (int, error) {
	return currentVersion(s.DB)
}

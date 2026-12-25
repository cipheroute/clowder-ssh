package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"time"
)

// SetupCode is a one-time registration code (installer, "setup-code").
type SetupCode struct {
	ID        string
	Code      string // shown once; only its hash is stored
	Role      string
	ExpiresAt time.Time
}

// HashToken is the stored form of codes, tokens and verifiers.
func HashToken(raw []byte) []byte {
	h := sha256.Sum256(raw)
	return h[:]
}

// CreateSetupCode stores a new registration code. role is "admin" or "user".
func (s *Store) CreateSetupCode(ctx context.Context, role string, canCreateProjects bool, ttl time.Duration) (*SetupCode, error) {
	if role != "admin" && role != "user" {
		return nil, errors.New("role must be admin or user")
	}
	raw := RandomBytes(16)
	code := base64.RawURLEncoding.EncodeToString(raw)
	now := time.Now()
	expires := now.Add(ttl)
	id := NewID()
	create := 0
	if canCreateProjects || role == "admin" {
		create = 1
	}
	_, err := s.DB.ExecContext(ctx, `INSERT INTO setup_codes(id, code_hash, server_role, can_create_projects, created_at, expires_at)
		VALUES (?, ?, ?, ?, ?, ?)`, id, HashToken(raw), role, create, now.UnixMilli(), expires.UnixMilli())
	if err != nil {
		return nil, err
	}
	return &SetupCode{ID: id, Code: code, Role: role, ExpiresAt: expires}, nil
}

// ActiveSetupCodeCount returns the number of unused, unexpired setup codes.
func (s *Store) ActiveSetupCodeCount(ctx context.Context) (int64, error) {
	var n int64
	err := s.DB.QueryRowContext(ctx, `SELECT COUNT(*) FROM setup_codes WHERE used_at IS NULL AND expires_at > ?`, Now()).Scan(&n)
	return n, err
}

// Account is the public part of an account row (for the CLI).
type Account struct {
	ID                string
	Username          string
	DisplayName       string
	ServerRole        string
	CanCreateProjects bool
	CreatedAt         time.Time
	Disabled          bool
}

// ListAccounts lists accounts by username.
func (s *Store) ListAccounts(ctx context.Context) ([]Account, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT id, username, display_name, server_role, can_create_projects, created_at, disabled_at
		FROM accounts ORDER BY username`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Account
	for rows.Next() {
		var a Account
		var create int
		var created int64
		var disabled sql.NullInt64
		if err := rows.Scan(&a.ID, &a.Username, &a.DisplayName, &a.ServerRole, &create, &created, &disabled); err != nil {
			return nil, err
		}
		a.CanCreateProjects = create == 1
		a.CreatedAt = time.UnixMilli(created)
		a.Disabled = disabled.Valid
		out = append(out, a)
	}
	return out, rows.Err()
}

// ErrNoAccount: no account with this username.
var ErrNoAccount = errors.New("no such account")

// DisableAccount disables an account. Like removing it from all its projects
// (server-design.md 5.4): its memberships end, its key wraps are deleted, its
// open invites are revoked, the projects are marked for key rotation and
// every session ends. Refused with ErrLastOwner when the account is the only
// enabled owner of a live project, unless force.
func (s *Store) DisableAccount(ctx context.Context, username string, force bool) error {
	return s.Tx(ctx, func(tx *sql.Tx) error {
		id, err := accountID(tx, username)
		if err != nil {
			return err
		}
		return disableTx(tx, id, force)
	})
}

func accountID(tx *sql.Tx, username string) (string, error) {
	var id string
	err := tx.QueryRow(`SELECT id FROM accounts WHERE username = ?`, username).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNoAccount
	}
	return id, err
}

func disableTx(tx *sql.Tx, id string, force bool) error {
	if !force {
		var project string
		err := tx.QueryRow(`SELECT m.project_id FROM members m JOIN projects p ON p.id = m.project_id
			WHERE m.account_id = ? AND m.role = 'owner' AND m.removed_at IS NULL AND p.deleted_at IS NULL
			AND NOT EXISTS (SELECT 1 FROM members o JOIN accounts oa ON oa.id = o.account_id
				WHERE o.project_id = m.project_id AND o.account_id <> m.account_id AND o.role = 'owner'
				AND o.removed_at IS NULL AND oa.disabled_at IS NULL
				AND (m.key_owner = 0 OR (o.key_owner = 1 AND EXISTS (
					SELECT 1 FROM project_keys k
					WHERE k.project_id = m.project_id AND k.key_version = p.key_version AND k.account_id = o.account_id
				)))) LIMIT 1`, id).Scan(&project)
		if err == nil {
			return fmt.Errorf("%w %s (передайте --force, если проект остаётся без владельца)", ErrLastOwner, project)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
	}
	now := Now()
	if _, err := tx.Exec(`UPDATE accounts SET disabled_at = ? WHERE id = ? AND disabled_at IS NULL`, now, id); err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL`, now, id); err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE projects SET rotation_pending = 1, members_epoch = members_epoch + 1
		WHERE id IN (SELECT project_id FROM members WHERE account_id = ? AND removed_at IS NULL)`, id); err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT INTO audit_log(project_id, account_id, action, target, at)
		SELECT project_id, NULL, 'member.remove', account_id, ? FROM members WHERE account_id = ? AND removed_at IS NULL`, now, id); err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE members SET removed_at = ?, key_owner = 0 WHERE account_id = ? AND removed_at IS NULL`, now, id); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM project_keys WHERE account_id = ?`, id); err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE invites SET revoked_at = ?, key_blob_enc = X'' WHERE created_by = ? AND used_at IS NULL AND revoked_at IS NULL`, now, id); err != nil {
		return err
	}
	_, err := tx.Exec(`INSERT INTO audit_log(account_id, action, target, at) VALUES (NULL, 'account.disable', ?, ?)`, id, now)
	return err
}

// DeleteAccount deletes an account: like DisableAccount (refused for the
// only owner of a live project), then its name is freed and its key
// material and verifiers are wiped. The row stays (as "deleted-<id>")
// because the history names its author by id.
func (s *Store) DeleteAccount(ctx context.Context, username string) error {
	return s.Tx(ctx, func(tx *sql.Tx) error {
		id, err := accountID(tx, username)
		if err != nil {
			return err
		}
		if err := disableTx(tx, id, false); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE accounts SET username = ?, display_name = '', kdf = '{}', salt = X'',
			auth_verifier = ?, recovery_verifier = ?, wrapped_account_key_pw = X'', wrapped_account_key_recovery = X'',
			box_pub = X'', sign_pub = X'', private_keys_enc = X'', can_create_projects = 0 WHERE id = ?`,
			"deleted-"+id, RandomBytes(32), RandomBytes(32), id); err != nil {
			return err
		}
		_, err = tx.Exec(`INSERT INTO audit_log(account_id, action, target, at) VALUES (NULL, 'account.delete', ?, ?)`, id, Now())
		return err
	})
}

// EnableAccount re-enables an account. It does not give back any project:
// the account can rejoin by a new invite.
func (s *Store) EnableAccount(ctx context.Context, username string) error {
	res, err := s.DB.ExecContext(ctx, `UPDATE accounts SET disabled_at = NULL WHERE username = ?`, username)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNoAccount
	}
	return nil
}

// SetServerRole makes an account admin or user. Making it admin also allows
// creating projects (like admin codes do); making it user keeps that right
// as it is (allow-create changes it).
func (s *Store) SetServerRole(ctx context.Context, username, role string) error {
	if role != "admin" && role != "user" {
		return errors.New("role must be admin or user")
	}
	q := `UPDATE accounts SET server_role = ? WHERE username = ?`
	if role == "admin" {
		q = `UPDATE accounts SET server_role = ?, can_create_projects = 1 WHERE username = ?`
	}
	res, err := s.DB.ExecContext(ctx, q, role, username)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNoAccount
	}
	return nil
}

// SetCanCreateProjects allows or forbids creating projects.
func (s *Store) SetCanCreateProjects(ctx context.Context, username string, allow bool) error {
	v := 0
	if allow {
		v = 1
	}
	res, err := s.DB.ExecContext(ctx, `UPDATE accounts SET can_create_projects = ? WHERE username = ?`, v, username)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNoAccount
	}
	return nil
}

// ErrLastOwner: the account is the only active owner of a live project.
var ErrLastOwner = errors.New("учётка — единственный владелец проекта")

// HashTokenHex is a short hex fingerprint of a public value (journal targets).
func HashTokenHex(raw []byte) string {
	return fmt.Sprintf("%x", HashToken(raw)[:8])
}

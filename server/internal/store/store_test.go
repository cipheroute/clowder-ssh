package store

import (
	"context"
	"database/sql"
	"errors"
	"testing"
)

func TestOpenMigratesAndKeepsInstanceID(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	v, err := st.DatabaseVersion(ctx)
	if err != nil || v != SchemaVersion() {
		t.Fatalf("schema version %d, %v; want %d", v, err, SchemaVersion())
	}
	id1, _ := st.InstanceID(ctx)
	secret, _ := st.Secret(ctx)
	if len(id1) != 32 || len(secret) != 32 {
		t.Fatalf("instance id %q, secret %d bytes", id1, len(secret))
	}
	st.Close()

	st, err = Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if id2, _ := st.InstanceID(ctx); id2 != id1 {
		t.Fatalf("instance id changed on reopen: %s → %s", id1, id2)
	}
	if renewed, _ := st.RenewInstanceID(ctx); renewed == id1 {
		t.Fatal("RenewInstanceID kept the old id")
	}
}

func TestOpenRefusesNewerSchema(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB.Exec(`UPDATE schema_version SET version = ?`, SchemaVersion()+1); err != nil {
		t.Fatal(err)
	}
	st.Close()
	if _, err := Open(ctx, dir); !errors.Is(err, ErrSchemaTooNew) {
		t.Fatalf("want ErrSchemaTooNew, got %v", err)
	}
}

func TestForeignKeysAreOn(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	err = st.Tx(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO sessions(id, account_id, token_hash, device_name, created_at, last_seen_at, expires_at)
			VALUES ('s', 'no-such-account', x'00', 'd', 0, 0, 0)`)
		return err
	})
	if err == nil {
		t.Fatal("insert with a dangling account id succeeded: foreign keys are off")
	}
}

// M5: migration 2 counts the history already stored.
func TestMigration2BackfillsStoredBytes(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	saved := migrations
	migrations = saved[:1]
	st, err := Open(ctx, dir)
	if err != nil {
		migrations = saved
		t.Fatal(err)
	}
	st.DB.Exec(`INSERT INTO accounts(id, username, display_name, server_role, kdf, salt, auth_verifier, recovery_verifier,
		wrapped_account_key_pw, wrapped_account_key_recovery, box_pub, sign_pub, private_keys_enc, created_at)
		VALUES ('a', 'a', 'a', 'user', '{}', x'00', x'00', x'00', x'00', x'00', x'00', x'00', x'00', 0)`)
	st.DB.Exec(`INSERT INTO projects(id, created_by, created_at, meta_enc, key_version) VALUES ('p', 'a', 0, x'00', 1)`)
	for rev := 1; rev <= 3; rev++ {
		if _, err := st.DB.Exec(`INSERT INTO item_revisions(project_id, item_id, revision, key_version, ciphertext, deleted, author_id, created_at, seq)
			VALUES ('p', 'item', ?, 1, zeroblob(1000), 0, 'a', 0, ?)`, rev, rev); err != nil {
			migrations = saved
			t.Fatal(err)
		}
	}
	st.Close()
	migrations = saved
	st, err = Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	var stored int64
	if err := st.DB.QueryRow(`SELECT stored_bytes FROM projects WHERE id = 'p'`).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if want := int64(3 * (1000 + len("item") + HistoryRowOverhead)); stored != want {
		t.Fatalf("stored_bytes %d, want %d", stored, want)
	}
}

// L8: every connection writes with synchronous=FULL, so a commit the client
// was told about survives a host crash (with NORMAL, WAL loses the tail).
func TestSynchronousFull(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	var conns []*sql.Conn
	defer func() {
		for _, c := range conns {
			c.Close()
		}
	}()
	for i := 0; i < 3; i++ {
		c, err := st.DB.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		conns = append(conns, c)
		var mode int
		if err := c.QueryRowContext(ctx, `PRAGMA synchronous`).Scan(&mode); err != nil {
			t.Fatal(err)
		}
		if mode != 2 {
			t.Fatalf("connection %d: synchronous=%d, want 2 (FULL)", i, mode)
		}
	}
}

// R2-20: accounts disabled by 0.1.x (only disabled_at) leave their projects
// at the migration, as users disable does today: memberships end, wraps go,
// their open invites are revoked, the projects are marked for rotation.
func TestMigrationEndsOldDisables(t *testing.T) {
	ctx := context.Background()
	saved := migrations
	defer func() { migrations = saved }()
	migrations = saved[:3] // the schema of 0.3.0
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
	for _, id := range []string{"alice", "bob"} {
		exec(`INSERT INTO accounts(id, username, display_name, server_role, can_create_projects, kdf, salt, auth_verifier,
			recovery_verifier, wrapped_account_key_pw, wrapped_account_key_recovery, box_pub, sign_pub, private_keys_enc, created_at)
			VALUES (?, ?, ?, 'user', 1, '{}', x'00', x'01', x'02', x'03', x'04', x'05', x'06', x'07', 1)`, id, id, id)
	}
	exec(`UPDATE accounts SET disabled_at = 5 WHERE id = 'bob'`)
	exec(`INSERT INTO projects(id, created_by, created_at, meta_enc, key_version) VALUES ('p', 'alice', 1, x'00', 1)`)
	for _, m := range []struct{ id, role string }{{"alice", "owner"}, {"bob", "owner"}} {
		exec(`INSERT INTO members(project_id, account_id, role, added_at) VALUES ('p', ?, ?, 1)`, m.id, m.role)
		exec(`INSERT INTO project_keys(project_id, key_version, account_id, wrapped_key, wrapped_by, created_at) VALUES ('p', 1, ?, x'00', 'alice', 1)`, m.id)
	}
	exec(`INSERT INTO invites(id, project_id, created_by, role, token_hash, key_version, key_blob_enc, created_at, expires_at)
		VALUES ('inv', 'p', 'bob', 'viewer', x'00', 1, x'01', 1, ?)`, Now()+1e9)
	st.Close()

	migrations = saved
	if st, err = Open(ctx, dir); err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	var removed sql.NullInt64
	st.DB.QueryRow(`SELECT removed_at FROM members WHERE account_id = 'bob'`).Scan(&removed)
	var wraps, rotation, aliceWraps int
	st.DB.QueryRow(`SELECT COUNT(*) FROM project_keys WHERE account_id = 'bob'`).Scan(&wraps)
	st.DB.QueryRow(`SELECT COUNT(*) FROM project_keys WHERE account_id = 'alice'`).Scan(&aliceWraps)
	st.DB.QueryRow(`SELECT rotation_pending FROM projects WHERE id = 'p'`).Scan(&rotation)
	var revoked sql.NullInt64
	var blob []byte
	st.DB.QueryRow(`SELECT revoked_at, key_blob_enc FROM invites WHERE id = 'inv'`).Scan(&revoked, &blob)
	if !removed.Valid || wraps != 0 || rotation != 1 || !revoked.Valid || len(blob) != 0 {
		t.Fatalf("old disable not finished: removed %v, wraps %d, rotation %d, invite revoked %v blob %d", removed.Valid, wraps, rotation, revoked.Valid, len(blob))
	}
	if aliceWraps != 1 {
		t.Fatalf("the enabled owner lost her wrap: %d", aliceWraps)
	}
	if err := st.EnableAccount(ctx, "bob"); err != nil {
		t.Fatal(err)
	}
	st.DB.QueryRow(`SELECT removed_at FROM members WHERE account_id = 'bob'`).Scan(&removed)
	if !removed.Valid {
		t.Fatal("users enable gave the project back")
	}
}

// Review of the R2 fixes, S2: migration 4 keeps the last-owner rule of
// "users disable": the only (enabled) owner of a live project keeps its
// membership and wraps — the admin decides (users disable --force / delete);
// "users enable" then gives the project back.
func TestMigrationKeepsDisabledSoleOwner(t *testing.T) {
	ctx := context.Background()
	saved := migrations
	defer func() { migrations = saved }()
	migrations = saved[:3]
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
	exec(`INSERT INTO accounts(id, username, display_name, server_role, can_create_projects, kdf, salt, auth_verifier,
		recovery_verifier, wrapped_account_key_pw, wrapped_account_key_recovery, box_pub, sign_pub, private_keys_enc, created_at, disabled_at)
		VALUES ('bob', 'bob', 'bob', 'user', 1, '{}', x'00', x'01', x'02', x'03', x'04', x'05', x'06', x'07', 1, 5)`)
	exec(`INSERT INTO projects(id, created_by, created_at, meta_enc, key_version) VALUES ('solo', 'bob', 1, x'00', 1)`)
	exec(`INSERT INTO members(project_id, account_id, role, added_at) VALUES ('solo', 'bob', 'owner', 1)`)
	exec(`INSERT INTO project_keys(project_id, key_version, account_id, wrapped_key, wrapped_by, created_at) VALUES ('solo', 1, 'bob', x'00', 'bob', 1)`)
	st.Close()

	migrations = saved
	if st, err = Open(ctx, dir); err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	var removed sql.NullInt64
	var wraps int
	st.DB.QueryRow(`SELECT removed_at FROM members WHERE account_id = 'bob'`).Scan(&removed)
	st.DB.QueryRow(`SELECT COUNT(*) FROM project_keys WHERE account_id = 'bob'`).Scan(&wraps)
	if removed.Valid || wraps != 1 {
		t.Fatalf("the sole owner was taken out of the project: removed %v, wraps %d", removed.Valid, wraps)
	}
	if err := st.EnableAccount(ctx, "bob"); err != nil {
		t.Fatal(err)
	}
	st.DB.QueryRow(`SELECT COUNT(*) FROM project_keys WHERE account_id = 'bob'`).Scan(&wraps)
	if wraps != 1 {
		t.Fatal("users enable did not give the project back")
	}
}

// Review of the R2 fixes, S4: migration 5 seeds members_epoch from the
// clock, so an epoch a client saw before a rollback to a program without
// it never comes back after the next update.
func TestMigrationSeedsMembersEpoch(t *testing.T) {
	ctx := context.Background()
	saved := migrations
	defer func() { migrations = saved }()
	migrations = saved[:4]
	dir := t.TempDir()
	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB.Exec(`INSERT INTO accounts(id, username, display_name, server_role, can_create_projects, kdf, salt, auth_verifier,
		recovery_verifier, wrapped_account_key_pw, wrapped_account_key_recovery, box_pub, sign_pub, private_keys_enc, created_at)
		VALUES ('a', 'a', 'a', 'user', 1, '{}', x'00', x'01', x'02', x'03', x'04', x'05', x'06', x'07', 1)`); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB.Exec(`INSERT INTO projects(id, created_by, created_at, meta_enc, key_version) VALUES ('p', 'a', 1, x'00', 1)`); err != nil {
		t.Fatal(err)
	}
	st.Close()
	migrations = saved
	if st, err = Open(ctx, dir); err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	var epoch int64
	st.DB.QueryRow(`SELECT members_epoch FROM projects WHERE id = 'p'`).Scan(&epoch)
	if epoch < Now()-60_000 {
		t.Fatalf("members_epoch after migration 5: %d", epoch)
	}
}

func TestMigration7BackfillsKeyOwner(t *testing.T) {
	ctx := context.Background()
	saved := migrations
	defer func() { migrations = saved }()
	migrations = saved[:6]
	dir := t.TempDir()
	st, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"alice", "bob", "carol"} {
		if _, err := st.DB.Exec(`INSERT INTO accounts(id, username, display_name, server_role, can_create_projects, kdf, salt, auth_verifier,
			recovery_verifier, wrapped_account_key_pw, wrapped_account_key_recovery, box_pub, sign_pub, private_keys_enc, created_at)
			VALUES (?, ?, ?, 'user', 1, '{}', x'00', x'01', x'02', x'03', x'04', x'05', x'06', x'07', 1)`, id, id, id); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.DB.Exec(`INSERT INTO projects(id, created_by, created_at, meta_enc, key_version) VALUES ('p', 'alice', 1, x'00', 1)`); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB.Exec(`INSERT INTO members(project_id, account_id, role, added_at, removed_at) VALUES
		('p', 'alice', 'owner', 1, NULL),
		('p', 'bob', 'editor', 1, NULL),
		('p', 'carol', 'owner', 1, 5)`); err != nil {
		t.Fatal(err)
	}
	st.Close()

	migrations = saved
	st, err = Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	for id, want := range map[string]int{"alice": 1, "bob": 0, "carol": 0} {
		var got int
		if err := st.DB.QueryRow(`SELECT key_owner FROM members WHERE project_id = 'p' AND account_id = ?`, id).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Errorf("member %s key_owner = %d, want %d", id, got, want)
		}
	}
}

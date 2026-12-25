package api

import (
	"context"
	"errors"
	"testing"

	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// M1: disabling an account works like removing it from all its projects
// (server-design.md 5.4).
func TestDisableActsAsRemoval(t *testing.T) {
	e := newEnv(t)
	owner, editor, _, p := e.team()
	inv := e.invite(owner, p, "viewer")
	_ = inv
	if err := e.st.DisableAccount(context.Background(), "editor", false); err != nil {
		t.Fatal(err)
	}
	members := e.expect(e.do("GET", "/v1/projects/"+p+"/members", owner.token, nil), 200)
	for _, m := range members.body["members"].([]any) {
		if m.(map[string]any)["accountId"] == editor.id {
			t.Fatalf("a disabled account is still listed as a member: %s", members.raw)
		}
	}
	if members.body["rotationPending"] != true {
		t.Fatalf("rotation must be pending: %s", members.raw)
	}
	var wraps int
	e.st.DB.QueryRow(`SELECT COUNT(*) FROM project_keys WHERE account_id = ?`, editor.id).Scan(&wraps)
	if wraps != 0 {
		t.Fatalf("disabled account keeps %d key wraps", wraps)
	}
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, items: map[string]int64{}}), 400, "not_a_member")

	// Enabling gives the account back, not the project.
	if err := e.st.EnableAccount(context.Background(), "editor"); err != nil {
		t.Fatal(err)
	}
	tok := e.expect(e.login(editor, "again"), 200).str("token")
	e.expect(e.do("GET", "/v1/projects/"+p, tok, nil), 403, "removed")
}

func TestDisableSoleOwnerNeedsForce(t *testing.T) {
	e := newEnv(t)
	owner := e.register("owner", "admin")
	p := e.createProject(owner)
	err := e.st.DisableAccount(context.Background(), "owner", false)
	if !errors.Is(err, store.ErrLastOwner) {
		t.Fatalf("disabling the sole owner: %v, want ErrLastOwner", err)
	}
	var disabled any
	e.st.DB.QueryRow(`SELECT disabled_at FROM accounts WHERE id = ?`, owner.id).Scan(&disabled)
	if disabled != nil {
		t.Fatal("a refused disable changed the account")
	}
	if err := e.st.DisableAccount(context.Background(), "owner", true); err != nil {
		t.Fatalf("forced disable: %v", err)
	}
	var pending int
	e.st.DB.QueryRow(`SELECT rotation_pending FROM projects WHERE id = ?`, p).Scan(&pending)
	if pending != 1 {
		t.Fatal("forced disable must mark the project for rotation")
	}
}

func TestDisabledOwnerDoesNotCountAsOwner(t *testing.T) {
	e := newEnv(t)
	alice := e.register("alice", "admin")
	bob := e.register("bob", "user")
	p := e.createProject(alice)
	e.addMember(p, bob, "owner")
	if err := e.st.DisableAccount(context.Background(), "bob", false); err != nil {
		t.Fatal(err)
	}
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+alice.id, alice.token, nil), 409, "last_owner")
}

func TestDisableRevokesTheAccountsInvites(t *testing.T) {
	e := newEnv(t)
	alice := e.register("alice", "admin")
	bob := e.register("bob", "user")
	p := e.createProject(alice)
	e.addMember(p, bob, "owner")
	e.invite(bob, p, "viewer")
	if err := e.st.DisableAccount(context.Background(), "bob", false); err != nil {
		t.Fatal(err)
	}
	var open int
	e.st.DB.QueryRow(`SELECT COUNT(*) FROM invites WHERE created_by = ? AND revoked_at IS NULL AND used_at IS NULL`, bob.id).Scan(&open)
	if open != 0 {
		t.Fatalf("%d invites of a disabled account are still open", open)
	}
	var removals int
	e.st.DB.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE project_id = ? AND action = 'member.remove' AND target = ?`, p, bob.id).Scan(&removals)
	if removals != 1 {
		t.Fatalf("audit member.remove rows: %d", removals)
	}
}

// Review of the R2 fixes, S2: a disabled account that migration 4 left in a
// project (the sole owner) is not listed among the members: a rotation
// never wraps for it (rotate refuses disabled accounts).
func TestDisabledAccountNotListedAsMember(t *testing.T) {
	e := newEnv(t)
	owner, editor, _, p := e.team()
	if _, err := e.st.DB.Exec(`UPDATE accounts SET disabled_at = 1 WHERE id = ?`, editor.id); err != nil {
		t.Fatal(err)
	}
	m := e.expect(e.do("GET", "/v1/projects/"+p+"/members", owner.token, nil), 200)
	for _, x := range m.body["members"].([]any) {
		if x.(map[string]any)["accountId"] == editor.id {
			t.Fatalf("a disabled account is listed: %s", m.raw)
		}
	}
}

package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"testing"
	"time"
)

// invite is what the owner's client makes: token (to the server only as a
// hash) and the code it would hand to a colleague.
type invite struct {
	id    string
	token string
}

func (e *env) invite(owner *user, projectID, role string) invite {
	e.t.Helper()
	tok := make([]byte, 16)
	rand.Read(tok)
	hash := sha256.Sum256(tok)
	r := e.expect(e.do("POST", "/v1/projects/"+projectID+"/invites", owner.token, map[string]any{
		"role": role, "tokenHash": base64.RawURLEncoding.EncodeToString(hash[:]), "keyVersion": e.keyVersion(projectID),
		"keyBlobEnc": rb(120),
	}), http.StatusCreated)
	return invite{id: r.str("id"), token: base64.RawURLEncoding.EncodeToString(tok)}
}

func (e *env) keyVersion(projectID string) int {
	var v int
	e.st.DB.QueryRow(`SELECT key_version FROM projects WHERE id = ?`, projectID).Scan(&v)
	return v
}

func (e *env) accept(u *user, inv invite) resp {
	e.t.Helper()
	return e.do("POST", "/v1/invites/accept", u.token, map[string]any{"id": inv.id, "token": inv.token})
}

func TestInviteAcceptFlow(t *testing.T) {
	e := newEnv(t)
	owner := e.register("owner", "admin")
	ivan := e.register("ivan", "user")
	p := e.createProject(owner)

	inv := e.invite(owner, p, "editor")
	got := e.expect(e.accept(ivan, inv), 200)
	if got.str("projectId") != p || got.str("role") != "editor" || got.str("keyBlobEnc") == "" ||
		got.str("metaEnc") == "" || got.str("invitedBy") != owner.id || got.body["keyVersion"] != float64(1) {
		t.Fatalf("accept: %s", got.raw)
	}
	// The newcomer has no wrap yet; it puts its own.
	view := e.expect(e.do("GET", "/v1/projects/"+p, ivan.token, nil), 200)
	if view.str("role") != "editor" || view.body["wrappedKey"] != nil {
		t.Fatalf("view after accept: %s", view.raw)
	}
	e.expect(e.do("PUT", "/v1/projects/"+p+"/members/me/key", ivan.token, map[string]any{"keyVersion": 1, "wrappedKey": rb(80), "keyBindingEnc": rb(100)}), 204)
	if e.expect(e.do("GET", "/v1/projects/"+p, ivan.token, nil), 200).str("wrappedKey") == "" {
		t.Fatal("own wrap not stored")
	}

	// One-time; and an existing member cannot accept another invite.
	e.expect(e.accept(ivan, inv), 403, "invite_invalid")
	e.expect(e.accept(ivan, e.invite(owner, p, "viewer")), 409, "already_member")

	list := e.expect(e.do("GET", "/v1/projects/"+p+"/invites", owner.token, nil), 200)
	statuses := map[string]int{}
	for _, v := range list.body["invites"].([]any) {
		statuses[v.(map[string]any)["status"].(string)]++
	}
	if statuses["used"] != 1 || statuses["pending"] != 1 {
		t.Fatalf("invite statuses: %s", list.raw)
	}
	e.expect(e.do("GET", "/v1/projects/"+p+"/invites", ivan.token, nil), 403, "forbidden_role")
}

func TestInviteRules(t *testing.T) {
	e := newEnv(t)
	owner := e.register("owner", "admin")
	editor := e.register("editor", "user")
	p := e.createProject(owner)
	e.addMember(p, editor, "editor")

	// Only owners invite.
	e.expect(e.do("POST", "/v1/projects/"+p+"/invites", editor.token, map[string]any{
		"role": "viewer", "tokenHash": rb(32), "keyVersion": 1, "keyBlobEnc": rb(120),
	}), 403, "forbidden_role")
	e.expect(e.do("POST", "/v1/projects/"+p+"/invites", owner.token, map[string]any{
		"role": "viewer", "tokenHash": rb(32), "keyVersion": 2, "keyBlobEnc": rb(120),
	}), 409, "key_rotated")
	e.expect(e.do("POST", "/v1/projects/"+p+"/invites", owner.token, map[string]any{
		"role": "viewer", "tokenHash": rb(32), "keyVersion": 1, "keyBlobEnc": rb(120), "expiresInSeconds": 60,
	}), 400)

	a, b, c, d := e.register("aaa", "user"), e.register("bbb", "user"), e.register("ccc", "user"), e.register("ddd", "user")

	// Wrong token.
	inv := e.invite(owner, p, "viewer")
	e.expect(e.accept(a, invite{id: inv.id, token: rb(16)}), 403, "invite_invalid")
	e.expect(e.accept(a, invite{id: "nope", token: inv.token}), 403, "invite_invalid")

	// Revoked.
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/invites/"+inv.id, owner.token, nil), 204)
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/invites/"+inv.id, owner.token, nil), 404)
	e.expect(e.accept(a, inv), 403, "invite_invalid")

	// Expired.
	old := e.invite(owner, p, "viewer")
	e.advance(25 * time.Hour)
	e.expect(e.accept(b, old), 403, "invite_invalid")

	// Made before a key change.
	stale := e.invite(owner, p, "viewer")
	e.st.DB.Exec(`UPDATE projects SET key_version = 2 WHERE id = ?`, p)
	e.expect(e.accept(c, stale), 409, "invite_stale")
	e.st.DB.Exec(`UPDATE projects SET key_version = 1 WHERE id = ?`, p)

	// A removed member can be invited back.
	e.expect(e.accept(d, e.invite(owner, p, "viewer")), 200)
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+d.id, owner.token, nil), 204)
	back := e.expect(e.accept(d, e.invite(owner, p, "editor")), 200)
	if back.str("role") != "editor" {
		t.Fatalf("re-invite: %s", back.raw)
	}
}

func TestRegisterByInvite(t *testing.T) {
	e := newEnv(t)
	owner := e.register("owner", "admin")
	p := e.createProject(owner)
	inv := e.invite(owner, p, "viewer")

	body := registerBody("newcomer", rb(32), rb(32))
	body["invite"] = map[string]any{"id": inv.id, "token": inv.token}
	r := e.expect(e.do("POST", "/v1/auth/register", "", body), http.StatusCreated)
	joined := r.body["joined"].(map[string]any)
	if r.str("serverRole") != "user" || joined["projectId"] != p || joined["role"] != "viewer" {
		t.Fatalf("register by invite: %s", r.raw)
	}
	e.expect(e.do("GET", "/v1/projects/"+p, r.str("token"), nil), 200)
	// A plain user from an invite cannot create projects.
	e.expect(e.do("POST", "/v1/projects", r.str("token"), map[string]any{"metaEnc": rb(10), "wrappedKey": rb(80), "keyBindingEnc": rb(100)}), 403)

	// A used invite registers nobody, and the name stays free.
	body2 := registerBody("second", rb(32), rb(32))
	body2["invite"] = map[string]any{"id": inv.id, "token": inv.token}
	e.expect(e.do("POST", "/v1/auth/register", "", body2), 403, "invite_invalid")
	e.expect(e.do("POST", "/v1/auth/prelogin", "", map[string]string{"username": "second"}), 200)
	var n int
	e.st.DB.QueryRow(`SELECT COUNT(*) FROM accounts WHERE username = 'second'`).Scan(&n)
	if n != 0 {
		t.Fatal("a failed invite registration left an account behind")
	}

	// Both a setup code and an invite is not allowed.
	body3 := registerBody("third", rb(32), rb(32))
	body3["invite"] = map[string]any{"id": inv.id, "token": inv.token}
	body3["setupCode"] = e.setupCode("user")
	e.expect(e.do("POST", "/v1/auth/register", "", body3), 400)
}

func TestAcceptRateLimit(t *testing.T) {
	e := newEnv(t)
	owner := e.register("owner", "admin")
	u := e.register("ivan", "user")
	p := e.createProject(owner)
	for i := 0; i < acceptPerIPHour; i++ {
		e.expect(e.accept(u, invite{id: "x", token: rb(16)}), 403)
	}
	e.expect(e.accept(u, e.invite(owner, p, "viewer")), 429, "rate_limited")
	e.advance(time.Hour)
	e.expect(e.accept(u, e.invite(owner, p, "viewer")), 200)
}

// H1: an invite stops working once its author is no longer an active owner.
func TestInviteNeedsAnActiveOwnerAuthor(t *testing.T) {
	newProject := func(e *env) (alice, bob *user, p string) {
		alice = e.register("alice", "admin")
		bob = e.register("bob", "user")
		p = e.createProject(alice)
		e.addMember(p, bob, "owner")
		return
	}
	members := func(e *env, p string) int {
		var n int
		e.st.DB.QueryRow(`SELECT COUNT(*) FROM members WHERE project_id = ? AND removed_at IS NULL`, p).Scan(&n)
		return n
	}

	t.Run("demoted, left, accepts own invite", func(t *testing.T) {
		e := newEnv(t)
		alice, bob, p := newProject(e)
		inv := e.invite(alice, p, "owner")
		e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+alice.id, bob.token, map[string]string{"role": "viewer"}), 204)
		e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+alice.id, alice.token, nil), 204)
		e.expect(e.accept(alice, inv), 403, "invite_invalid")
		if n := members(e, p); n != 1 {
			t.Fatalf("active members %d, want 1 (bob)", n)
		}
	})

	t.Run("removed owner accepts own invite", func(t *testing.T) {
		e := newEnv(t)
		alice, bob, p := newProject(e)
		inv := e.invite(bob, p, "owner")
		e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+bob.id, alice.token, nil), 204)
		e.expect(e.accept(bob, inv), 403, "invite_invalid")
	})

	t.Run("disabled owner's invite registers nobody", func(t *testing.T) {
		e := newEnv(t)
		alice, bob, p := newProject(e)
		inv := e.invite(bob, p, "editor")
		if err := e.st.DisableAccount(context.Background(), bob.name, false); err != nil {
			t.Fatal(err)
		}
		body := registerBody("puppet", rb(32), rb(32))
		body["invite"] = map[string]any{"id": inv.id, "token": inv.token}
		e.expect(e.do("POST", "/v1/auth/register", "", body), 403, "invite_invalid")
		var n int
		e.st.DB.QueryRow(`SELECT COUNT(*) FROM accounts WHERE username = 'puppet'`).Scan(&n)
		if n != 0 {
			t.Fatal("an account was created by a disabled owner's invite")
		}
		_ = alice
	})

	t.Run("control: an active owner's invite works", func(t *testing.T) {
		e := newEnv(t)
		alice, _, p := newProject(e)
		carol := e.register("carol", "user")
		e.expect(e.accept(carol, e.invite(alice, p, "editor")), 200)
	})
}

// H1: the invite list shows invites of a former owner as revoked.
func TestFormerOwnersInvitesAreRevoked(t *testing.T) {
	e := newEnv(t)
	alice := e.register("alice", "admin")
	bob := e.register("bob", "user")
	p := e.createProject(alice)
	e.addMember(p, bob, "owner")
	e.invite(bob, p, "viewer")
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+bob.id, alice.token, map[string]string{"role": "editor"}), 204)
	list := e.expect(e.do("GET", "/v1/projects/"+p+"/invites", alice.token, nil), 200)
	if st := list.body["invites"].([]any)[0].(map[string]any)["status"]; st != "revoked" {
		t.Fatalf("former owner's invite status %v, want revoked", st)
	}
}

// I1: invites live at most 24 hours (server-design.md 5.3).
func TestInviteTTLIsAtMostOneDay(t *testing.T) {
	e := newEnv(t)
	owner := e.register("owner", "admin")
	p := e.createProject(owner)
	body := func(ttl int) map[string]any {
		return map[string]any{"role": "viewer", "tokenHash": rb(32), "keyVersion": 1, "keyBlobEnc": rb(120), "expiresInSeconds": ttl}
	}
	e.expect(e.do("POST", "/v1/projects/"+p+"/invites", owner.token, body(86401)), 400)
	e.expect(e.do("POST", "/v1/projects/"+p+"/invites", owner.token, body(86400)), 201)
}

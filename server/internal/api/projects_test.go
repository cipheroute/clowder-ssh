package api

import (
	"context"
	"net/http"
	"sync"
	"testing"
	"time"
)

// createProject makes a project owned by u and returns its id.
func (e *env) createProject(u *user) string {
	e.t.Helper()
	r := e.expect(e.do("POST", "/v1/projects", u.token, map[string]any{
		"id": projectID(), "metaEnc": rb(80), "wrappedKey": rb(80), "keyBindingEnc": rb(100),
	}), http.StatusCreated)
	return r.str("id")
}

// addMember puts an account into a project directly (before invites exist
// in a test) with a wrap of the current key.
func (e *env) addMember(projectID string, u *user, role string) {
	e.t.Helper()
	keyOwner := 0
	if role == "owner" {
		keyOwner = 1
	}
	if _, err := e.st.DB.Exec(`INSERT INTO members(project_id, account_id, role, added_by, added_at, key_owner) VALUES (?, ?, ?, NULL, 0, ?)`,
		projectID, u.id, role, keyOwner); err != nil {
		e.t.Fatal(err)
	}
	var v int
	e.st.DB.QueryRow(`SELECT key_version FROM projects WHERE id = ?`, projectID).Scan(&v)
	e.expect(e.do("PUT", "/v1/projects/"+projectID+"/members/me/key", u.token,
		map[string]any{"keyVersion": v, "wrappedKey": rb(80), "keyBindingEnc": rb(100)}), http.StatusNoContent)
}

func TestCreateProjectNeedsPermission(t *testing.T) {
	e := newEnv(t)
	admin := e.register("admin", "admin")
	plain := e.register("plain", "user")
	e.expect(e.do("POST", "/v1/projects", plain.token, map[string]any{"metaEnc": rb(10), "wrappedKey": rb(80), "keyBindingEnc": rb(100)}),
		403, "cannot_create_projects")
	if err := e.st.SetCanCreateProjects(context.Background(), "plain", true); err != nil {
		t.Fatal(err)
	}
	e.createProject(plain)

	r := e.expect(e.do("POST", "/v1/projects", admin.token, map[string]any{
		"id": "0123456789abcdef0123456789abcdef", "metaEnc": rb(10), "wrappedKey": rb(80), "keyBindingEnc": rb(100),
	}), http.StatusCreated)
	if r.str("id") != "0123456789abcdef0123456789abcdef" || r.str("role") != "owner" || r.body["keyVersion"] != float64(1) ||
		r.str("wrappedKey") == "" || r.body["seq"] != float64(0) {
		t.Fatalf("created: %s", r.raw)
	}
	e.expect(e.do("POST", "/v1/projects", admin.token, map[string]any{
		"id": "0123456789abcdef0123456789abcdef", "metaEnc": rb(10), "wrappedKey": rb(80), "keyBindingEnc": rb(100),
	}), 409, "project_exists")
	e.expect(e.do("POST", "/v1/projects", admin.token, map[string]any{"id": "../x", "metaEnc": rb(10), "wrappedKey": rb(80), "keyBindingEnc": rb(100)}), 400)
	e.expect(e.do("POST", "/v1/projects", admin.token, map[string]any{"id": projectID(), "metaEnc": rb(20 << 10), "wrappedKey": rb(80), "keyBindingEnc": rb(100)}), 400)
}

func TestProjectsAreInvisibleToOutsiders(t *testing.T) {
	e := newEnv(t)
	owner := e.register("owner", "admin")
	stranger := e.register("stranger", "user")
	p := e.createProject(owner)

	list := e.expect(e.do("GET", "/v1/projects", stranger.token, nil), 200)
	if len(list.body["projects"].([]any)) != 0 {
		t.Fatalf("stranger sees projects: %s", list.raw)
	}
	for _, path := range []string{"", "/members", "/keys"} {
		e.expect(e.do("GET", "/v1/projects/"+p+path, stranger.token, nil), 404, "not_found")
	}
	e.expect(e.do("GET", "/v1/projects/no-such-project-id", owner.token, nil), 404, "not_found")
	mine := e.expect(e.do("GET", "/v1/projects", owner.token, nil), 200)
	if len(mine.body["projects"].([]any)) != 1 {
		t.Fatalf("owner projects: %s", mine.raw)
	}
}

func TestRolesAndMembers(t *testing.T) {
	e := newEnv(t)
	owner := e.register("owner", "admin")
	ivan := e.register("ivan", "user")
	pyotr := e.register("pyotr", "user")
	p := e.createProject(owner)
	e.addMember(p, ivan, "editor")
	e.addMember(p, pyotr, "viewer")

	members := e.expect(e.do("GET", "/v1/projects/"+p+"/members", pyotr.token, nil), 200)
	if len(members.body["members"].([]any)) != 3 {
		t.Fatalf("members: %s", members.raw)
	}
	for _, m := range members.body["members"].([]any) {
		mm := m.(map[string]any)
		if mm["hasCurrentKey"] != true || mm["boxPub"] == "" {
			t.Fatalf("member: %v", mm)
		}
	}

	// Only the owner manages roles.
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+pyotr.id, ivan.token, map[string]string{"role": "editor"}), 403, "forbidden_role")
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+pyotr.id, owner.token, map[string]string{"role": "boss"}), 400)
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+pyotr.id, owner.token, map[string]string{"role": "editor"}), http.StatusNoContent)
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+stranger(e).id, owner.token, map[string]string{"role": "editor"}), 404)

	// The last owner stays an owner. Promoting ivan alone does not yet make ivan
	// a key-owner until a key rotation includes ivan (Risk 3 / U5).
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+owner.id, owner.token, map[string]string{"role": "editor"}), 409, "last_owner")
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+owner.id, owner.token, nil), 409, "last_owner")
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+ivan.id, owner.token, map[string]string{"role": "owner"}), http.StatusNoContent)
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+owner.id, owner.token, map[string]string{"role": "editor"}), 409, "last_owner")
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+owner.id, ivan.token, map[string]string{"role": "editor"}), 403, "not_key_owner")
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, ivan.id, pyotr.id}}), 200)
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+owner.id, ivan.token, map[string]string{"role": "editor"}), http.StatusNoContent)
	view := e.expect(e.do("GET", "/v1/projects/"+p, owner.token, nil), 200)
	if view.str("role") != "editor" {
		t.Fatalf("role after change: %s", view.raw)
	}
}

func stranger(e *env) *user { return e.register("x"+rb(4)[:5], "user") }

func TestRemoveMemberEndsAccessAndAsksForRotation(t *testing.T) {
	e := newEnv(t)
	owner := e.register("owner", "admin")
	ivan := e.register("ivan", "user")
	pyotr := e.register("pyotr", "user")
	p := e.createProject(owner)
	e.addMember(p, ivan, "editor")
	e.addMember(p, pyotr, "viewer")

	// A viewer cannot remove others but can leave.
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+ivan.id, pyotr.token, nil), 403, "forbidden_role")
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+pyotr.id, pyotr.token, nil), http.StatusNoContent)
	e.expect(e.do("GET", "/v1/projects/"+p, pyotr.token, nil), 403, "removed")

	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+ivan.id, owner.token, nil), http.StatusNoContent)
	e.expect(e.do("GET", "/v1/projects/"+p+"/keys", ivan.token, nil), 403, "removed")
	var wraps int
	e.st.DB.QueryRow(`SELECT COUNT(*) FROM project_keys WHERE project_id = ? AND account_id = ?`, p, ivan.id).Scan(&wraps)
	if wraps != 0 {
		t.Fatalf("removed member still has %d key wraps", wraps)
	}
	view := e.expect(e.do("GET", "/v1/projects/"+p, owner.token, nil), 200)
	if view.body["rotationPending"] != true {
		t.Fatalf("rotation must be pending: %s", view.raw)
	}
	members := e.expect(e.do("GET", "/v1/projects/"+p+"/members", owner.token, nil), 200)
	if len(members.body["members"].([]any)) != 1 {
		t.Fatalf("members after removal: %s", members.raw)
	}
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+ivan.id, owner.token, nil), 404)
}

func TestOwnKeyNeedsCurrentVersion(t *testing.T) {
	e := newEnv(t)
	owner := e.register("owner", "admin")
	p := e.createProject(owner)
	e.expect(e.do("PUT", "/v1/projects/"+p+"/members/me/key", owner.token, map[string]any{"keyVersion": 2, "wrappedKey": rb(80)}), 409, "key_rotated")
	e.expect(e.do("PUT", "/v1/projects/"+p+"/members/me/key", owner.token, map[string]any{"keyVersion": 1, "wrappedKey": rb(8)}), 400)
	e.expect(e.do("PUT", "/v1/projects/"+p+"/members/me/key", owner.token, map[string]any{"keyVersion": 1, "wrappedKey": rb(80)}), http.StatusNoContent)
	keys := e.expect(e.do("GET", "/v1/projects/"+p+"/keys", owner.token, nil), 200)
	if len(keys.body["keys"].([]any)) != 1 || keys.body["keyVersion"] != float64(1) {
		t.Fatalf("keys: %s", keys.raw)
	}
}

// L22: the right to create projects comes only from can_create_projects,
// for admins too; admin codes set it, allow-create --off takes it away.
func TestAdminRightToCreateFollowsTheColumn(t *testing.T) {
	e := newEnv(t)
	admin := e.register("admin", "admin")
	e.createProject(admin) // admin codes grant the right
	if err := e.st.SetCanCreateProjects(context.Background(), "admin", false); err != nil {
		t.Fatal(err)
	}
	e.expect(e.do("POST", "/v1/projects", admin.token, map[string]any{"id": projectID(), "metaEnc": rb(10), "wrappedKey": rb(80), "keyBindingEnc": rb(100)}),
		403, "cannot_create_projects")
	if acc := e.expect(e.do("GET", "/v1/account", admin.token, nil), 200); acc.body["canCreateProjects"] != false {
		t.Fatalf("account: %s", acc.raw)
	}
}

// R2-19: PUT members/me/key is limited (30 an hour per member) and a call
// that changes nothing leaves no journal row: a member cannot fill the disk
// with member.key rows.
func TestOwnKeyLimitedAndJournaledOnChange(t *testing.T) {
	e := newEnv(t)
	_, editor, _, p := e.team() // one PUT for the editor already
	rows := func() int {
		var n int
		e.st.DB.QueryRow(`SELECT COUNT(*) FROM audit_log WHERE project_id = ? AND action = 'member.key' AND account_id = ?`, p, editor.id).Scan(&n)
		return n
	}
	same := map[string]any{"keyVersion": 1, "wrappedKey": rb(80), "keyBindingEnc": rb(100)}
	before := rows()
	e.expect(e.do("PUT", "/v1/projects/"+p+"/members/me/key", editor.token, same), 204)
	e.expect(e.do("PUT", "/v1/projects/"+p+"/members/me/key", editor.token, same), 204)
	if n := rows() - before; n != 1 {
		t.Fatalf("two identical calls journaled %d rows", n)
	}
	for i := 0; i < 27; i++ {
		e.expect(e.do("PUT", "/v1/projects/"+p+"/members/me/key", editor.token, map[string]any{"keyVersion": 1, "wrappedKey": rb(80)}), 204)
	}
	e.expect(e.do("PUT", "/v1/projects/"+p+"/members/me/key", editor.token, same), 429, "rate_limited")
	e.advance(time.Hour)
	e.expect(e.do("PUT", "/v1/projects/"+p+"/members/me/key", editor.token, same), 204)
}

// GET /v1/projects runs inside a single ReadTx snapshot so concurrent project
// deletion never causes a spurious 404/403 mid-listing.
func TestProjectListAtomicSnapshotDuringDelete(t *testing.T) {
	e := newEnv(t)
	owner := e.register("owner", "admin")
	const total = 12
	ids := make([]string, total)
	for i := 0; i < total; i++ {
		ids[i] = e.createProject(owner)
	}

	done := make(chan struct{})
	errCh := make(chan string, 1)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-done:
				return
			default:
				r := e.do("GET", "/v1/projects", owner.token, nil)
				if r.status != 200 {
					select {
					case errCh <- string(r.raw):
					default:
					}
					return
				}
			}
		}
	}()

	for _, id := range ids {
		e.expect(e.do("DELETE", "/v1/projects/"+id, owner.token, nil), 204)
	}
	close(done)
	wg.Wait()

	select {
	case msg := <-errCh:
		t.Fatalf("GET /v1/projects failed during concurrent delete: %s", msg)
	default:
	}
	final := e.expect(e.do("GET", "/v1/projects", owner.token, nil), 200)
	if len(final.body["projects"].([]any)) != 0 {
		t.Fatalf("expected 0 remaining projects, got: %s", final.raw)
	}
}

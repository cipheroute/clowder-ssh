package api

import (
	"fmt"
	"net/http"
	"testing"
)

func put(id string, base int64, ct string) map[string]any {
	return map[string]any{"op": "put", "itemId": id, "baseRevision": base, "ciphertext": ct}
}

func del(id string, base int64) map[string]any {
	return map[string]any{"op": "delete", "itemId": id, "baseRevision": base, "ciphertext": rb(30)}
}

func (e *env) batch(u *user, p string, ops ...map[string]any) resp {
	e.t.Helper()
	return e.do("POST", "/v1/projects/"+p+"/batch", u.token, map[string]any{"keyVersion": e.keyVersion(p), "ops": ops})
}

// project with an owner, an editor and a viewer.
func (e *env) team() (owner, editor, viewer *user, p string) {
	owner = e.register("owner", "admin")
	editor = e.register("editor", "user")
	viewer = e.register("viewer", "user")
	p = e.createProject(owner)
	e.addMember(p, editor, "editor")
	e.addMember(p, viewer, "viewer")
	return
}

func TestBatchWritesRevisionsAndChanges(t *testing.T) {
	e := newEnv(t)
	_, editor, viewer, p := e.team()

	host1 := rb(200)
	r := e.expect(e.batch(editor, p, put("host-1", 0, host1), put("key-1", 0, rb(300))), 200)
	if r.body["seq"] != float64(2) {
		t.Fatalf("batch: %s", r.raw)
	}
	ch := e.expect(e.do("GET", "/v1/projects/"+p+"/changes?since=0", viewer.token, nil), 200)
	changes := ch.body["changes"].([]any)
	if len(changes) != 2 || ch.body["projectSeq"] != float64(2) || ch.body["more"] != false {
		t.Fatalf("changes: %s", ch.raw)
	}
	first := changes[0].(map[string]any)
	if first["itemId"] != "host-1" || first["ciphertext"] != host1 || first["revision"] != float64(1) ||
		first["authorId"] != editor.id || first["deleted"] != false || first["keyVersion"] != float64(1) {
		t.Fatalf("first change: %v", first)
	}

	// Edit and delete: the cursor sees only the latest version of each item.
	e.expect(e.batch(editor, p, put("host-1", 1, rb(200))), 200)
	e.expect(e.batch(editor, p, del("key-1", 1)), 200)
	ch = e.expect(e.do("GET", "/v1/projects/"+p+"/changes?since=2", viewer.token, nil), 200)
	changes = ch.body["changes"].([]any)
	if len(changes) != 2 || changes[1].(map[string]any)["deleted"] != true || ch.body["next"] != float64(4) {
		t.Fatalf("changes since 2: %s", ch.raw)
	}
	none := e.expect(e.do("GET", "/v1/projects/"+p+"/changes?since=4", viewer.token, nil), 200)
	if len(none.body["changes"].([]any)) != 0 || none.body["next"] != float64(4) {
		t.Fatalf("no changes: %s", none.raw)
	}

	revs := e.expect(e.do("GET", "/v1/projects/"+p+"/items/key-1/revisions", viewer.token, nil), 200)
	list := revs.body["revisions"].([]any)
	if len(list) != 2 || list[0].(map[string]any)["deleted"] != true || list[1].(map[string]any)["revision"] != float64(1) {
		t.Fatalf("revisions: %s", revs.raw)
	}
	e.expect(e.do("GET", "/v1/projects/"+p+"/items/nothing/revisions", viewer.token, nil), 404)
}

func TestBatchIsAllOrNothing(t *testing.T) {
	e := newEnv(t)
	owner, editor, _, p := e.team()
	e.expect(e.batch(editor, p, put("a", 0, rb(10))), 200)
	e.expect(e.batch(owner, p, put("a", 1, rb(10))), 200) // owner edits: now revision 2

	// The editor's edit is based on revision 1: conflict, and the new item
	// in the same batch is not written either.
	r := e.expect(e.batch(editor, p, put("b", 0, rb(10)), put("a", 1, rb(10))), 409, "conflict")
	conflicts := r.body["conflicts"].([]any)
	if len(conflicts) != 1 || conflicts[0].(map[string]any)["itemId"] != "a" || conflicts[0].(map[string]any)["revision"] != float64(2) {
		t.Fatalf("conflicts: %s", r.raw)
	}
	ch := e.expect(e.do("GET", "/v1/projects/"+p+"/changes", editor.token, nil), 200)
	if len(ch.body["changes"].([]any)) != 1 || ch.body["projectSeq"] != float64(2) {
		t.Fatalf("a failed batch wrote something: %s", ch.raw)
	}
	// Creating an item that already exists is a conflict too.
	e.expect(e.batch(editor, p, put("a", 0, rb(10))), 409, "conflict")
}

func TestBatchRights(t *testing.T) {
	e := newEnv(t)
	owner, editor, viewer, p := e.team()
	e.expect(e.batch(viewer, p, put("a", 0, rb(10))), 403, "forbidden_role")
	e.expect(e.batch(editor, p, put("a", 0, rb(10))), 200)
	e.expect(e.batch(owner, p, put("b", 0, rb(10))), 200)
	stranger := e.register("stranger", "user")
	e.expect(e.do("POST", "/v1/projects/"+p+"/batch", stranger.token, map[string]any{"keyVersion": 1, "ops": []any{put("c", 0, rb(10))}}), 404)
	e.expect(e.do("GET", "/v1/projects/"+p+"/changes", stranger.token, nil), 404)
	// A removed editor cannot write any more.
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+editor.id, owner.token, nil), 204)
	e.expect(e.batch(editor, p, put("d", 0, rb(10))), 403, "removed")
	// Old key version.
	e.expect(e.do("POST", "/v1/projects/"+p+"/batch", owner.token, map[string]any{"keyVersion": 0, "ops": []any{put("c", 0, rb(10))}}), 409, "key_rotated")
}

func TestBatchValidation(t *testing.T) {
	e := newEnv(t, func(c *Config) {
		c.Limits = Limits{MaxItemBytes: 1000, MaxProjectBytes: 2500, MaxBatchOps: 3, MaxMetaBytes: 1024}
	})
	_, editor, _, p := e.team()
	cases := []struct {
		name   string
		ops    []map[string]any
		status int
		code   string
	}{
		{"empty", nil, 400, "bad_request"},
		{"bad op", []map[string]any{{"op": "move", "itemId": "a", "baseRevision": 0, "ciphertext": rb(5)}}, 400, "bad_request"},
		{"bad id", []map[string]any{put("../etc", 0, rb(5))}, 400, "bad_request"},
		{"twice", []map[string]any{put("a", 0, rb(5)), put("a", 0, rb(5))}, 400, "bad_request"},
		{"delete nothing", []map[string]any{{"op": "delete", "itemId": "a", "baseRevision": 0, "ciphertext": rb(5)}}, 400, "bad_request"},
		{"no ciphertext", []map[string]any{{"op": "put", "itemId": "a", "baseRevision": 0}}, 400, "bad_request"},
		{"too many", []map[string]any{put("a", 0, rb(5)), put("b", 0, rb(5)), put("c", 0, rb(5)), put("d", 0, rb(5))}, 400, "bad_request"},
		{"item too large", []map[string]any{put("a", 0, rb(1001))}, 413, "item_too_large"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			ops := make([]any, len(c.ops))
			for i, op := range c.ops {
				ops[i] = op
			}
			e.expect(e.do("POST", "/v1/projects/"+p+"/batch", editor.token, map[string]any{"keyVersion": 1, "ops": ops}), c.status, c.code)
		})
	}
	// Project size: 2 x 1000 fits, a third does not; replacing shrinks.
	e.expect(e.batch(editor, p, put("x", 0, rb(1000)), put("y", 0, rb(1000))), 200)
	e.expect(e.batch(editor, p, put("z", 0, rb(1000))), 413, "project_too_large")
	e.expect(e.batch(editor, p, put("x", 1, rb(10)), put("z", 0, rb(1000))), 200)
}

func TestRestoreAndAudit(t *testing.T) {
	e := newEnv(t)
	owner, editor, viewer, p := e.team()
	v1 := rb(40)
	e.expect(e.batch(editor, p, put("h", 0, v1)), 200)
	e.expect(e.batch(editor, p, put("h", 1, rb(40))), 200)
	e.expect(e.batch(editor, p, del("h", 2)), 200)

	restore := put("h", 3, v1)
	restore["restoredFrom"] = 1
	e.expect(e.batch(owner, p, restore), 200)
	revs := e.expect(e.do("GET", "/v1/projects/"+p+"/items/h/revisions", viewer.token, nil), 200)
	latest := revs.body["revisions"].([]any)[0].(map[string]any)
	if latest["revision"] != float64(4) || latest["restoredFrom"] != float64(1) || latest["deleted"] != false || latest["authorId"] != owner.id {
		t.Fatalf("restored revision: %v", latest)
	}
	bad := put("h", 4, v1)
	bad["restoredFrom"] = 9
	e.expect(e.batch(owner, p, bad), 400)
	bad["restoredFrom"] = 0
	e.expect(e.batch(owner, p, bad), 400)

	audit := e.expect(e.do("GET", "/v1/projects/"+p+"/audit", owner.token, nil), 200)
	entries := audit.body["entries"].([]any)
	actions := []string{}
	for _, en := range entries {
		actions = append(actions, en.(map[string]any)["action"].(string))
	}
	want := []string{"item.restore", "item.delete", "item.write", "item.write"}
	if fmt.Sprint(actions[:4]) != fmt.Sprint(want) {
		t.Fatalf("audit actions %v, want prefix %v", actions, want)
	}
	if entries[0].(map[string]any)["target"] != "h@4" || entries[0].(map[string]any)["ip"] == nil {
		t.Fatalf("owner audit entry: %v", entries[0])
	}
	viewerAudit := e.expect(e.do("GET", "/v1/projects/"+p+"/audit?limit=2", viewer.token, nil), 200)
	ve := viewerAudit.body["entries"].([]any)
	if len(ve) != 2 || ve[0].(map[string]any)["ip"] != nil {
		t.Fatalf("viewer audit must hide IPs: %s", viewerAudit.raw)
	}
	older := e.expect(e.do("GET", fmt.Sprintf("/v1/projects/%s/audit?before=%v", p, ve[1].(map[string]any)["id"]), viewer.token, nil), 200)
	if len(older.body["entries"].([]any)) == 0 {
		t.Fatal("audit paging returned nothing")
	}
}

func TestChangesPaging(t *testing.T) {
	e := newEnv(t)
	_, editor, viewer, p := e.team()
	ops := []map[string]any{}
	for i := 0; i < 5; i++ {
		ops = append(ops, put(fmt.Sprintf("item-%d", i), 0, rb(10)))
	}
	e.expect(e.batch(editor, p, ops...), 200)
	since, seen := 0.0, 0
	for {
		r := e.expect(e.do("GET", fmt.Sprintf("/v1/projects/%s/changes?since=%v&limit=2", p, since), viewer.token, nil), 200)
		seen += len(r.body["changes"].([]any))
		since = r.body["next"].(float64)
		if r.body["more"] != true {
			break
		}
	}
	if seen != 5 || since != 5 {
		t.Fatalf("paging saw %d items, cursor %v", seen, since)
	}
	e.expect(e.do("GET", "/v1/projects/"+p+"/changes?limit=0", viewer.token, nil), 400)
	e.expect(e.do("GET", "/v1/projects/"+p+"/changes?since=-1", viewer.token, nil), 400)
}

func TestItemIDsWithColons(t *testing.T) {
	e := newEnv(t)
	_, editor, viewer, p := e.team()
	e.expect(e.batch(editor, p, put("gc:AbC_d-1", 0, rb(10)), put("prj.p1.key-1", 0, rb(10)), put("meta:paths", 0, rb(10))), 200)
	e.expect(e.do("GET", "/v1/projects/"+p+"/items/gc:AbC_d-1/revisions", viewer.token, nil), http.StatusOK)
}

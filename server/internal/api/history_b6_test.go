package api

import (
	"context"
	"fmt"
	"net/http"
	"testing"
)

// B6 history: GET /v1/projects/{p}/items/{id}/revisions/{rev} fetches a single
// revision's ciphertext and enforces per-key visibility (L18).
func TestRevisionGetEndpointAndKeyVisibility(t *testing.T) {
	e := newEnv(t)
	owner, editor, viewer, p := e.team()

	ct1, ct2, ct3, ct4 := rb(64), rb(80), rb(96), rb(64)
	e.expect(e.batch(editor, p, put("host-1", 0, ct1)), 200)
	e.expect(e.batch(owner, p, put("host-1", 1, ct2)), 200)
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id, viewer.id}, items: map[string]int64{"host-1": 2}}), 200)

	newcomer := e.register("newcomer", "user")
	e.expect(e.accept(newcomer, e.invite(owner, p, "viewer")), 200)
	e.expect(e.do("PUT", "/v1/projects/"+p+"/members/me/key", newcomer.token, map[string]any{"keyVersion": 2, "wrappedKey": rb(80)}), 204)

	e.expect(e.batch(editor, p, put("host-1", 2, ct3)), 200)
	e.expect(e.do("POST", "/v1/projects/"+p+"/items/host-1/restore", owner.token, map[string]any{
		"keyVersion": 2, "baseRevision": 3, "restoredFrom": 1, "ciphertext": ct4,
	}), 200)

	// Editor holds both v1 and v2 wraps: every revision returns full ciphertext.
	for rev, wantCT := range map[int]string{1: ct1, 2: ct2, 3: ct3, 4: ct4} {
		r := e.expect(e.do("GET", fmt.Sprintf("/v1/projects/%s/items/host-1/revisions/%d", p, rev), editor.token, nil), 200)
		if r.str("itemId") != "host-1" || r.body["revision"] != float64(rev) || r.str("ciphertext") != wantCT || r.body["noKey"] == true {
			t.Fatalf("editor rev %d: %s", rev, r.raw)
		}
		if rev == 4 && r.body["restoredFrom"] != float64(1) {
			t.Fatalf("rev 4 restoredFrom: %s", r.raw)
		}
	}

	// Newcomer holds only v2: v1 revisions omit ciphertext (noKey: true); v2 returns ciphertext.
	for _, rev := range []int{1, 2} {
		r := e.expect(e.do("GET", fmt.Sprintf("/v1/projects/%s/items/host-1/revisions/%d", p, rev), newcomer.token, nil), 200)
		if r.body["ciphertext"] != nil || r.body["noKey"] != true || r.body["keyVersion"] != float64(1) {
			t.Fatalf("newcomer rev %d leaked ciphertext: %s", rev, r.raw)
		}
	}
	for rev, wantCT := range map[int]string{3: ct3, 4: ct4} {
		r := e.expect(e.do("GET", fmt.Sprintf("/v1/projects/%s/items/host-1/revisions/%d", p, rev), newcomer.token, nil), 200)
		if r.str("ciphertext") != wantCT || r.body["noKey"] == true {
			t.Fatalf("newcomer rev %d: %s", rev, r.raw)
		}
	}

	// Validation and access control.
	e.expect(e.do("GET", "/v1/projects/"+p+"/items/host-1/revisions/0", viewer.token, nil), 400)
	e.expect(e.do("GET", "/v1/projects/"+p+"/items/host-1/revisions/-1", viewer.token, nil), 400)
	e.expect(e.do("GET", "/v1/projects/"+p+"/items/host-1/revisions/abc", viewer.token, nil), 400)
	e.expect(e.do("GET", "/v1/projects/"+p+"/items/host-1/revisions/99", viewer.token, nil), 404)
	e.expect(e.do("GET", "/v1/projects/"+p+"/items/missing/revisions/1", viewer.token, nil), 404)
	stranger := e.register("stranger", "user")
	e.expect(e.do("GET", "/v1/projects/"+p+"/items/host-1/revisions/1", stranger.token, nil), 404)
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+viewer.id, owner.token, nil), 204)
	e.expect(e.do("GET", "/v1/projects/"+p+"/items/host-1/revisions/1", viewer.token, nil), 403, "removed")
}

// B6 rollback: POST /v1/projects/{p}/items/{id}/restore creates a new revision
// with restoredFrom, writes item.restore to audit_log, emits SSE changes, and
// enforces rights, CAS conflicts, keyVersion, existence, and quotas.
func TestItemRestoreEndpoint(t *testing.T) {
	e := newEnv(t)
	owner, editor, viewer, p := e.team()

	ct1 := rb(50)
	e.expect(e.batch(editor, p, put("note:runbook", 0, ct1)), 200)
	e.expect(e.batch(editor, p, put("note:runbook", 1, rb(70))), 200)
	e.expect(e.batch(editor, p, del("note:runbook", 2)), 200)

	se := e.openStream(viewer)
	restoredCT := rb(55)
	r := e.expect(e.do("POST", "/v1/projects/"+p+"/items/note:runbook/restore", editor.token, map[string]any{
		"keyVersion": 1, "baseRevision": 3, "restoredFrom": 1, "ciphertext": restoredCT,
	}), http.StatusOK)
	if r.str("itemId") != "note:runbook" || r.body["revision"] != float64(4) || r.body["seq"] != float64(4) || r.body["restoredFrom"] != float64(1) {
		t.Fatalf("restore response: %s", r.raw)
	}
	if ev := se.next(t); ev.name != "changes" || ev.data["project"] != p {
		t.Fatalf("SSE after restore: %+v", ev)
	}

	// Current item reflects revision 4, not deleted; revision history records restoredFrom=1.
	ch := e.expect(e.do("GET", "/v1/projects/"+p+"/changes?since=3", viewer.token, nil), 200)
	items := ch.body["changes"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["ciphertext"] != restoredCT || items[0].(map[string]any)["deleted"] != false {
		t.Fatalf("changes after restore: %s", ch.raw)
	}
	rev4 := e.expect(e.do("GET", "/v1/projects/"+p+"/items/note:runbook/revisions/4", viewer.token, nil), 200)
	if rev4.body["restoredFrom"] != float64(1) || rev4.str("authorId") != editor.id {
		t.Fatalf("rev4: %s", rev4.raw)
	}

	// Restore to a tombstone revision (deleted: true) also works.
	r = e.expect(e.do("POST", "/v1/projects/"+p+"/items/note:runbook/restore", owner.token, map[string]any{
		"keyVersion": 1, "baseRevision": 4, "restoredFrom": 3, "ciphertext": rb(32), "deleted": true,
	}), http.StatusOK)
	if r.body["revision"] != float64(5) || r.body["restoredFrom"] != float64(3) {
		t.Fatalf("tombstone restore: %s", r.raw)
	}
	rev5 := e.expect(e.do("GET", "/v1/projects/"+p+"/items/note:runbook/revisions/5", viewer.token, nil), 200)
	if rev5.body["deleted"] != true || rev5.body["restoredFrom"] != float64(3) {
		t.Fatalf("rev5: %s", rev5.raw)
	}

	// Audit log recorded item.restore entries.
	aud := e.expect(e.do("GET", "/v1/projects/"+p+"/audit?limit=5", owner.token, nil), 200)
	entries := aud.body["entries"].([]any)
	if entries[0].(map[string]any)["action"] != "item.restore" || entries[0].(map[string]any)["target"] != "note:runbook@5" ||
		entries[1].(map[string]any)["action"] != "item.restore" || entries[1].(map[string]any)["target"] != "note:runbook@4" {
		t.Fatalf("audit entries: %s", aud.raw)
	}

	// Error handling: viewer, stale baseRevision (409 conflict), wrong keyVersion, missing item, invalid/pruned restoredFrom.
	e.expect(e.do("POST", "/v1/projects/"+p+"/items/note:runbook/restore", viewer.token, map[string]any{
		"keyVersion": 1, "baseRevision": 5, "restoredFrom": 1, "ciphertext": rb(40),
	}), 403, "forbidden_role")
	conf := e.expect(e.do("POST", "/v1/projects/"+p+"/items/note:runbook/restore", editor.token, map[string]any{
		"keyVersion": 1, "baseRevision": 3, "restoredFrom": 1, "ciphertext": rb(40),
	}), 409, "conflict")
	cs := conf.body["conflicts"].([]any)
	if len(cs) != 1 || cs[0].(map[string]any)["itemId"] != "note:runbook" || cs[0].(map[string]any)["revision"] != float64(5) {
		t.Fatalf("conflict payload: %s", conf.raw)
	}
	e.expect(e.do("POST", "/v1/projects/"+p+"/items/note:runbook/restore", editor.token, map[string]any{
		"keyVersion": 2, "baseRevision": 5, "restoredFrom": 1, "ciphertext": rb(40),
	}), 409, "key_rotated")
	e.expect(e.do("POST", "/v1/projects/"+p+"/items/no-such-item/restore", editor.token, map[string]any{
		"keyVersion": 1, "baseRevision": 1, "restoredFrom": 1, "ciphertext": rb(40),
	}), 404, "not_found")
	e.expect(e.do("POST", "/v1/projects/"+p+"/items/note:runbook/restore", editor.token, map[string]any{
		"keyVersion": 1, "baseRevision": 5, "restoredFrom": 6, "ciphertext": rb(40),
	}), 400, "bad_request")
	e.expect(e.do("POST", "/v1/projects/"+p+"/items/note:runbook/restore", editor.token, map[string]any{
		"keyVersion": 1, "baseRevision": 0, "restoredFrom": 1, "ciphertext": rb(40),
	}), 400, "bad_request")

	// Prune down to last 2 revisions (4 and 5): restoring from pruned rev 1 fails cleanly with 400.
	if _, err := e.st.PruneHistory(context.Background(), 2, p); err != nil {
		t.Fatal(err)
	}
	e.expect(e.do("POST", "/v1/projects/"+p+"/items/note:runbook/restore", owner.token, map[string]any{
		"keyVersion": 1, "baseRevision": 5, "restoredFrom": 1, "ciphertext": rb(40),
	}), 400, "bad_request")
	e.expect(e.do("POST", "/v1/projects/"+p+"/items/note:runbook/restore", owner.token, map[string]any{
		"keyVersion": 1, "baseRevision": 5, "restoredFrom": 4, "ciphertext": rb(40),
	}), 200)
}

// B6 bulk rollback ("rollback member edits after T"): a single atomic batch
// restores multiple modified items with restoredFrom and tombstones items that
// were newly created after T.
func TestBulkRollbackBatch(t *testing.T) {
	e := newEnv(t)
	owner, badEditor, viewer, p := e.team()

	// Baseline items by owner.
	h1v1, s1v1 := rb(40), rb(40)
	e.expect(e.batch(owner, p, put("host-1", 0, h1v1), put("snip-1", 0, s1v1)), 200)
	// Bad editor vandalizes both and adds a bogus item.
	e.expect(e.batch(badEditor, p,
		put("host-1", 1, rb(40)),
		del("snip-1", 1),
		put("bogus-1", 0, rb(40)),
	), 200)

	// Owner rolls back all three atomically in one batch.
	r1 := put("host-1", 2, h1v1)
	r1["restoredFrom"] = 1
	r2 := put("snip-1", 2, s1v1)
	r2["restoredFrom"] = 1
	r3 := del("bogus-1", 1)
	r3["restoredFrom"] = 1
	res := e.expect(e.batch(owner, p, r1, r2, r3), 200)
	if len(res.body["results"].([]any)) != 3 {
		t.Fatalf("bulk rollback results: %s", res.raw)
	}

	// Verify restoredFrom recorded on all three items.
	for _, tc := range []struct {
		id  string
		rev int
		del bool
	}{{"host-1", 3, false}, {"snip-1", 3, false}, {"bogus-1", 2, true}} {
		rv := e.expect(e.do("GET", fmt.Sprintf("/v1/projects/%s/items/%s/revisions/%d", p, tc.id, tc.rev), viewer.token, nil), 200)
		if rv.body["restoredFrom"] != float64(1) || rv.body["deleted"] != tc.del {
			t.Fatalf("%s@%d: %s", tc.id, tc.rev, rv.raw)
		}
	}
}

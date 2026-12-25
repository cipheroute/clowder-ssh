package api

import (
	"context"
	"sync"
	"testing"
)

// L5: a former member gets 403 removed (the client then drops the project
// space, rule C7); a stranger or an unknown id gets 404 (rule C1: ask).
func TestFormerMembersGetRemoved(t *testing.T) {
	e := newEnv(t)
	owner, editor, viewer, p := e.team()
	stranger := e.register("stranger", "user")

	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+viewer.id, owner.token, nil), 204)
	for _, path := range []string{"", "/changes", "/members"} {
		e.expect(e.do("GET", "/v1/projects/"+p+path, viewer.token, nil), 403, "removed")
	}
	e.expect(e.batch(viewer, p, put("x", 0, rb(10))), 403, "removed")
	e.expect(e.do("GET", "/v1/projects/"+p, stranger.token, nil), 404, "not_found")
	e.expect(e.do("GET", "/v1/projects/0123456789abcdef0123456789abcdef", viewer.token, nil), 404, "not_found")

	// A disabled account is removed from its projects; after enable it
	// sees 403 removed, not 404.
	if err := e.st.DisableAccount(context.Background(), "editor", false); err != nil {
		t.Fatal(err)
	}
	if err := e.st.EnableAccount(context.Background(), "editor"); err != nil {
		t.Fatal(err)
	}
	tok := e.expect(e.login(editor, "again"), 200).str("token")
	e.expect(e.do("GET", "/v1/projects/"+p, tok, nil), 403, "removed")

	// Invited back: 200 again.
	e.expect(e.accept(viewer, e.invite(owner, p, "viewer")), 200)
	e.expect(e.do("GET", "/v1/projects/"+p, viewer.token, nil), 200)
}

// L7: /changes reads the project and its items in one snapshot, so
// projectSeq is never behind next (no false "server went back" alarm).
func TestChangesProjectSeqIsNeverBehind(t *testing.T) {
	e := newEnv(t)
	_, editor, viewer, p := e.team()
	e.expect(e.batch(editor, p, put("a", 0, rb(10))), 200)
	var once sync.Once
	changesHook = func() {
		once.Do(func() { e.expect(e.batch(editor, p, put("b", 0, rb(10))), 200) })
	}
	defer func() { changesHook = nil }()
	r := e.expect(e.do("GET", "/v1/projects/"+p+"/changes?since=0", viewer.token, nil), 200)
	if r.body["projectSeq"].(float64) < r.body["next"].(float64) {
		t.Fatalf("projectSeq %v behind next %v", r.body["projectSeq"], r.body["next"])
	}
	for _, c := range r.body["changes"].([]any) {
		if c.(map[string]any)["keyVersion"].(float64) > r.body["keyVersion"].(float64) {
			t.Fatalf("an item under a newer key than keyVersion: %s", r.raw)
		}
	}
}

// L18: a revision under a key version the caller holds no wrap for comes
// without ciphertext: {ciphertext: null, keyVersion, noKey: true}.
func TestHistoryWithoutKeyHasNoCiphertext(t *testing.T) {
	e := newEnv(t)
	owner, editor, _, p := e.team()
	bob := e.register("bob", "user")
	e.addMember(p, bob, "editor")
	e.expect(e.batch(editor, p, put("h", 0, rb(20))), 200) // rev 1, v1, bob is a member
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+bob.id, owner.token, nil), 204)
	e.expect(e.batch(editor, p, put("h", 1, rb(20))), 200) // rev 2, v1, after bob left
	e.expect(e.batch(editor, p, put("h", 2, rb(20))), 200) // rev 3, v1
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, items: map[string]int64{"h": 3}}), 200)
	e.expect(e.accept(bob, e.invite(owner, p, "editor")), 200)
	e.expect(e.do("PUT", "/v1/projects/"+p+"/members/me/key", bob.token, map[string]any{"keyVersion": 2, "wrappedKey": rb(80)}), 204)
	e.expect(e.batch(editor, p, put("h", 3, rb(20))), 200) // rev 4, v2

	revs := e.expect(e.do("GET", "/v1/projects/"+p+"/items/h/revisions", bob.token, nil), 200)
	for _, rv := range revs.body["revisions"].([]any) {
		m := rv.(map[string]any)
		switch m["keyVersion"] {
		case float64(1):
			if m["ciphertext"] != nil || m["noKey"] != true {
				t.Fatalf("v1 revision for bob (no v1 wrap): %v", m)
			}
		case float64(2):
			if m["ciphertext"] == nil || m["noKey"] == true {
				t.Fatalf("v2 revision for bob: %v", m)
			}
		}
	}
	// The editor holds both wraps: the whole history comes with ciphertext.
	full := e.expect(e.do("GET", "/v1/projects/"+p+"/items/h/revisions", editor.token, nil), 200)
	for _, rv := range full.body["revisions"].([]any) {
		if m := rv.(map[string]any); m["ciphertext"] == nil || m["noKey"] == true {
			t.Fatalf("editor revision: %v", m)
		}
	}
}

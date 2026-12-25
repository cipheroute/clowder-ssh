package api

import "testing"

type rotation struct {
	from     int
	wraps    []string // account ids
	items    map[string]int64
	bindings []string
	ct       string // re-encrypted ciphertext of every item (default: 50 random bytes)
	epoch    *int   // membersEpoch the client saw (default: the current one)
}

func (e *env) membersEpoch(u *user, p string) int {
	e.t.Helper()
	m := e.expect(e.do("GET", "/v1/projects/"+p+"/members", u.token, nil), 200)
	v, _ := m.body["membersEpoch"].(float64)
	return int(v)
}

func (e *env) rotate(u *user, p string, rot rotation) resp {
	e.t.Helper()
	if rot.epoch == nil {
		epoch := 0
		if m := e.do("GET", "/v1/projects/"+p+"/members", u.token, nil); m.status == 200 {
			v, _ := m.body["membersEpoch"].(float64)
			epoch = int(v)
		}
		rot.epoch = &epoch
	}
	wraps := []any{}
	for _, id := range rot.wraps {
		wraps = append(wraps, map[string]any{"accountId": id, "wrappedKey": rb(80)})
	}
	bindings := []any{}
	for _, id := range rot.bindings {
		bindings = append(bindings, map[string]any{"accountId": id, "keyBindingEnc": rb(100)})
	}
	items := []any{}
	for id, rev := range rot.items {
		ct := rot.ct
		if ct == "" {
			ct = rb(50)
		}
		items = append(items, map[string]any{"itemId": id, "revision": rev, "ciphertext": ct})
	}
	return e.do("POST", "/v1/projects/"+p+"/rotate", u.token, map[string]any{
		"fromKeyVersion": rot.from, "membersEpoch": *rot.epoch, "metaEnc": rb(80), "wraps": wraps, "bindings": bindings, "items": items,
	})
}

func TestRotateAfterRemoval(t *testing.T) {
	e := newEnv(t)
	owner, editor, viewer, p := e.team()
	e.expect(e.batch(editor, p, put("a", 0, rb(20)), put("b", 0, rb(20))), 200)
	e.expect(e.batch(editor, p, del("b", 1)), 200)
	stale := e.invite(owner, p, "viewer")
	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+viewer.id, owner.token, nil), 204)

	items := map[string]int64{"a": 1, "b": 2}
	e.expect(e.rotate(editor, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, items: items}), 403, "forbidden_role")
	e.expect(e.rotate(owner, p, rotation{from: 2, wraps: []string{owner.id}, items: items}), 409, "key_rotated")
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, viewer.id}, items: items}), 400, "not_a_member")
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{editor.id}, items: items}), 400)
	// Every item at its current revision, nothing more, nothing less.
	r := e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, items: map[string]int64{"a": 1}}), 409, "conflict")
	if c := r.body["conflicts"].([]any); len(c) != 1 || c[0].(map[string]any)["itemId"] != "b" {
		t.Fatalf("missing item: %s", r.raw)
	}
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, items: map[string]int64{"a": 1, "b": 1}}), 409, "conflict")
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, items: map[string]int64{"a": 1, "b": 2, "c": 1}}), 409, "conflict")

	ok := e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, items: items, bindings: []string{editor.id}}), 200)
	if ok.body["keyVersion"] != float64(2) {
		t.Fatalf("rotate: %s", ok.raw)
	}
	view := e.expect(e.do("GET", "/v1/projects/"+p, editor.token, nil), 200)
	if view.body["keyVersion"] != float64(2) || view.body["rotationPending"] != false || view.str("wrappedKey") == "" {
		t.Fatalf("after rotate: %s", view.raw)
	}
	// Current versions are under the new key with the same revision; the
	// cursor did not move.
	ch := e.expect(e.do("GET", "/v1/projects/"+p+"/changes", editor.token, nil), 200)
	for _, c := range ch.body["changes"].([]any) {
		cm := c.(map[string]any)
		if cm["keyVersion"] != float64(2) {
			t.Fatalf("item not re-encrypted: %v", cm)
		}
	}
	if ch.body["projectSeq"] != float64(3) {
		t.Fatalf("rotation must not move the cursor: %s", ch.raw)
	}
	// History stays under the old key.
	revs := e.expect(e.do("GET", "/v1/projects/"+p+"/items/a/revisions", editor.token, nil), 200)
	if revs.body["revisions"].([]any)[0].(map[string]any)["keyVersion"] != float64(1) {
		t.Fatalf("history was rewritten: %s", revs.raw)
	}
	keys := e.expect(e.do("GET", "/v1/projects/"+p+"/keys", editor.token, nil), 200)
	if len(keys.body["keys"].([]any)) != 2 {
		t.Fatalf("editor keys: %s", keys.raw)
	}

	// Writes and invites under the old key are refused.
	e.expect(e.do("POST", "/v1/projects/"+p+"/batch", editor.token, map[string]any{"keyVersion": 1, "ops": []any{put("a", 1, rb(20))}}), 409, "key_rotated")
	e.expect(e.batch(editor, p, put("a", 1, rb(20))), 200)
	newcomer := e.register("newcomer", "user")
	e.expect(e.accept(newcomer, stale), 409, "invite_stale")
	e.expect(e.accept(newcomer, e.invite(owner, p, "viewer")), 200)
}

// R2-15: a rotation prepared before the members changed is refused (409
// members_changed) and leaves the flags: its wraps were made for the keys
// the owner's client saw. An editor who rekeys after losing a device would
// otherwise get the new key wrapped for the old, maybe stolen, key pair,
// with rotation_pending cleared. Every change of the members moves the
// epoch: a rekey, a new member, a role, a removal.
func TestRotateNeedsCurrentMembers(t *testing.T) {
	e := newEnv(t)
	owner, editor, viewer, p := e.team()
	m := e.expect(e.do("GET", "/v1/projects/"+p+"/members", owner.token, nil), 200)
	if _, ok := m.body["membersEpoch"].(float64); !ok {
		t.Fatalf("members without membersEpoch: %s", m.raw)
	}
	step := func(what string, change func()) {
		t.Helper()
		before := e.membersEpoch(owner, p)
		change()
		if after := e.membersEpoch(owner, p); after <= before {
			t.Errorf("%s: membersEpoch %d -> %d", what, before, after)
		}
	}
	step("removal", func() {
		e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+viewer.id, owner.token, nil), 204)
	})
	newcomer := e.register("newcomer", "user")
	step("invite accepted", func() { e.expect(e.accept(newcomer, e.invite(owner, p, "viewer")), 200) })
	step("role change", func() {
		e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+newcomer.id, owner.token, map[string]any{"role": "editor"}), 204)
	})

	seen := e.membersEpoch(owner, p)
	step("rekey", func() { e.expect(e.do("POST", "/v1/account/keys", editor.token, rekeyBody(editor)), 200) })
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, epoch: &seen}), 409, "members_changed")
	pr := e.expect(e.do("GET", "/v1/projects/"+p, owner.token, nil), 200)
	if pr.body["keyVersion"] != float64(1) || pr.body["rotationPending"] != true {
		t.Fatalf("a refused rotation changed the project: %s", pr.raw)
	}
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id, newcomer.id}}), 200)
	pr = e.expect(e.do("GET", "/v1/projects/"+p, owner.token, nil), 200)
	if pr.body["keyVersion"] != float64(2) || pr.body["rotationPending"] != false {
		t.Fatalf("rotation with the current members: %s", pr.raw)
	}
}

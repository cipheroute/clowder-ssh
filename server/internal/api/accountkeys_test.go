package api

import (
	"net/http"
	"testing"
)

// L25: ending a lost device's session (?lost=1) or recovering the account
// suggests key rotation to the owners of the account's projects; it is a
// separate flag from rotation_pending (owners are asked, nothing rotates by
// itself), and a rotation clears it.
func TestLostDeviceSuggestsRotation(t *testing.T) {
	e := newEnv(t)
	owner, editor, _, p := e.team()
	so := e.openStream(owner)
	laptop := e.expect(e.login(editor, "laptop"), 200)

	// A plain session cleanup suggests nothing.
	phone := e.expect(e.login(editor, "phone"), 200)
	e.expect(e.do("DELETE", "/v1/devices/"+phone.str("sessionId"), editor.token, nil), http.StatusNoContent)
	if v := e.expect(e.do("GET", "/v1/projects/"+p, owner.token, nil), 200); v.body["rotationSuggested"] == true {
		t.Fatalf("a plain revoke suggested rotation: %s", v.raw)
	}

	e.expect(e.do("DELETE", "/v1/devices/"+laptop.str("sessionId")+"?lost=1", editor.token, nil), http.StatusNoContent)
	v := e.expect(e.do("GET", "/v1/projects/"+p, owner.token, nil), 200)
	if v.body["rotationSuggested"] != true || v.body["rotationPending"] == true {
		t.Fatalf("after a lost device: %s", v.raw)
	}
	if ev := so.next(t); ev.name != "members" || ev.data["project"] != p {
		t.Fatalf("owner event: %+v", ev)
	}
	members := e.expect(e.do("GET", "/v1/projects/"+p+"/members", owner.token, nil), 200)
	if members.body["rotationSuggested"] != true {
		t.Fatalf("members: %s", members.raw)
	}
	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, items: map[string]int64{}}), 200)
	if v := e.expect(e.do("GET", "/v1/projects/"+p, owner.token, nil), 200); v.body["rotationSuggested"] == true {
		t.Fatalf("rotate must clear the suggestion: %s", v.raw)
	}

	// Recovery suggests too.
	start := e.expect(e.do("POST", "/v1/auth/recover/start", "", map[string]any{"username": "editor", "recoveryHash": editor.recovery}), 200)
	e.expect(e.do("POST", "/v1/auth/recover/finish", "", map[string]any{
		"recoveryToken": start.str("recoveryToken"), "kdf": map[string]any{"alg": "argon2id", "m": 65536, "t": 3, "p": 1},
		"salt": rb(16), "authHash": rb(32), "wrappedAccountKey": rb(60), "deviceName": "new",
	}), 200)
	if v := e.expect(e.do("GET", "/v1/projects/"+p, owner.token, nil), 200); v.body["rotationSuggested"] != true {
		t.Fatalf("after recovery: %s", v.raw)
	}
}

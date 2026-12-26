package api

import (
	"sync"
	"testing"
	"time"
)

func rekeyBody(u *user) map[string]any {
	return map[string]any{
		"authHash": u.authHash, "boxPub": rb(32), "signPub": rb(32), "privateKeysEnc": rb(150),
		"wrappedAccountKey": rb(60), "wrappedAccountKeyRecovery": rb(60),
	}
}

// L24: POST /v1/account/keys replaces the account key pair (after a lost
// device or a weak password), with project wraps in the same request.
func TestAccountKeysRotation(t *testing.T) {
	e := newEnv(t)
	owner, editor, _, p := e.team()
	other := e.expect(e.login(editor, "second"), 200).str("token")
	so := e.openStream(owner)

	// Wrong password: nothing changes.
	bad := rekeyBody(editor)
	bad["authHash"] = rb(32)
	e.expect(e.do("POST", "/v1/account/keys", editor.token, bad), 401, "invalid_credentials")
	// A wrap under a stale key version: nothing changes (atomic).
	stale := rekeyBody(editor)
	stale["wraps"] = []any{map[string]any{"projectId": p, "keyVersion": 7, "wrappedKey": rb(80)}}
	e.expect(e.do("POST", "/v1/account/keys", editor.token, stale), 409, "key_rotated")
	before := e.expect(e.do("GET", "/v1/account", editor.token, nil), 200)

	good := rekeyBody(editor)
	wrap := rb(80)
	good["wraps"] = []any{map[string]any{"projectId": p, "keyVersion": 1, "wrappedKey": wrap, "keyBindingEnc": rb(100)}}
	e.expect(e.do("POST", "/v1/account/keys", editor.token, good), 200)
	acc := e.expect(e.do("GET", "/v1/account", editor.token, nil), 200)
	if acc.str("boxPub") != good["boxPub"] || acc.str("signPub") != good["signPub"] ||
		acc.str("privateKeysEnc") != good["privateKeysEnc"] || acc.str("wrappedAccountKey") != good["wrappedAccountKey"] {
		t.Fatalf("keys not replaced: %s", acc.raw)
	}
	if before.str("boxPub") == acc.str("boxPub") {
		t.Fatal("the refused requests already changed the keys")
	}
	view := e.expect(e.do("GET", "/v1/projects/"+p, editor.token, nil), 200)
	if view.str("wrappedKey") != wrap || view.body["rotationPending"] != true {
		t.Fatalf("project after rekey: %s", view.raw)
	}
	if ev := so.next(t); ev.name != "members" || ev.data["project"] != p {
		t.Fatalf("owner event: %+v", ev)
	}
	// Other sessions end by default.
	e.expect(e.do("GET", "/v1/account", other, nil), 401)
	audit := e.expect(e.do("GET", "/v1/projects/"+p+"/audit", owner.token, nil), 200)
	if audit.body["entries"].([]any)[0].(map[string]any)["action"] != "account.rekey" {
		t.Fatalf("audit: %s", audit.raw)
	}

	// revokeOtherSessions=false keeps them; a wrap for a foreign project is refused.
	keep := e.expect(e.login(owner, "second"), 200).str("token")
	again := rekeyBody(owner)
	again["revokeOtherSessions"] = false
	e.expect(e.do("POST", "/v1/account/keys", owner.token, again), 200)
	e.expect(e.do("GET", "/v1/account", keep, nil), 200)
	foreign := rekeyBody(owner)
	foreign["wraps"] = []any{map[string]any{"projectId": projectID(), "keyVersion": 1, "wrappedKey": rb(80)}}
	e.expect(e.do("POST", "/v1/account/keys", owner.token, foreign), 404)
}

// R2-18: an account rekeys at most 3 times a day (each one makes every
// owner re-encrypt the project); a wrong password does not count, another
// account is not held back.
func TestRekeyLimitedPerDay(t *testing.T) {
	e := newEnv(t)
	owner, editor, _, _ := e.team()
	bad := rekeyBody(editor)
	bad["authHash"] = rb(32)
	e.expect(e.do("POST", "/v1/account/keys", editor.token, bad), 401, "invalid_credentials")
	for i := 0; i < 3; i++ {
		e.advance(time.Minute)
		e.expect(e.do("POST", "/v1/account/keys", editor.token, rekeyBody(editor)), 200)
	}
	e.advance(time.Minute)
	fourth := rekeyBody(editor)
	e.expect(e.do("POST", "/v1/account/keys", editor.token, fourth), 429, "rate_limited")
	if acc := e.expect(e.do("GET", "/v1/account", editor.token, nil), 200); acc.str("boxPub") == fourth["boxPub"] {
		t.Fatal("a refused rekey replaced the keys")
	}
	e.expect(e.do("POST", "/v1/account/keys", owner.token, rekeyBody(owner)), 200)
}

// Concurrent rekey requests must never race past rekeysPerDay.
func TestRekeyConcurrentLimit(t *testing.T) {
	e := newEnv(t)
	_, editor, _, _ := e.team()

	const n = 5 // within loginPerUserIP (5/min), above rekeysPerDay (3/day)
	start := make(chan struct{})
	res := make([]resp, n)
	var wg sync.WaitGroup
	wg.Add(n)
	for i := 0; i < n; i++ {
		i := i
		body := rekeyBody(editor)
		body["revokeOtherSessions"] = false
		go func() {
			defer wg.Done()
			<-start
			res[i] = e.do("POST", "/v1/account/keys", editor.token, body)
		}()
	}
	close(start)
	wg.Wait()

	okCount, limitedCount := 0, 0
	for _, r := range res {
		switch r.status {
		case 200:
			okCount++
		case 429:
			if r.str("error") != "rate_limited" {
				t.Fatalf("unexpected 429 error: %s", r.raw)
			}
			limitedCount++
		default:
			t.Fatalf("unexpected status %d: %s", r.status, r.raw)
		}
	}
	if okCount != rekeysPerDay || limitedCount != n-rekeysPerDay {
		t.Fatalf("concurrent rekeys: got %d ok and %d rate_limited, want %d and %d",
			okCount, limitedCount, rekeysPerDay, n-rekeysPerDay)
	}
}

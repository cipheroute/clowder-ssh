package api

import (
	"context"
	"net/http"
	"testing"
	"time"
)

func TestPreloginHidesWhetherTheNameExists(t *testing.T) {
	e := newEnv(t)
	a := e.expect(e.do("POST", "/v1/auth/prelogin", "", map[string]string{"username": "ghost"}), 200)
	b := e.expect(e.do("POST", "/v1/auth/prelogin", "", map[string]string{"username": "Ghost"}), 200)
	c := e.expect(e.do("POST", "/v1/auth/prelogin", "", map[string]string{"username": "other"}), 200)
	if a.str("salt") == "" || a.str("salt") != b.str("salt") {
		t.Fatalf("fake salt must be stable: %s vs %s", a.raw, b.raw)
	}
	if a.str("salt") == c.str("salt") {
		t.Fatal("fake salts of different names must differ")
	}
	kdf := a.body["kdf"].(map[string]any)
	if kdf["alg"] != "argon2id" || kdf["m"] != float64(65536) {
		t.Fatalf("fake kdf %v", kdf)
	}

	body := registerBody("ghost", rb(32), rb(32))
	body["setupCode"] = e.setupCode("user")
	e.expect(e.do("POST", "/v1/auth/register", "", body), http.StatusCreated)
	real := e.expect(e.do("POST", "/v1/auth/prelogin", "", map[string]string{"username": "ghost"}), 200)
	if real.str("salt") != body["salt"] || len(real.str("salt")) != len(a.str("salt")) ||
		string(mustJSON(real.body["kdf"])) != string(mustJSON(a.body["kdf"])) {
		t.Fatalf("prelogin of a real account must look like the fake one: %s vs %s", real.raw, a.raw)
	}
}

func TestRegisterWithSetupCode(t *testing.T) {
	e := newEnv(t)
	code := e.setupCode("admin")
	body := registerBody("owner", rb(32), rb(32))
	body["setupCode"] = code
	r := e.expect(e.do("POST", "/v1/auth/register", "", body), http.StatusCreated)
	if r.str("serverRole") != "admin" || r.str("token") == "" {
		t.Fatalf("register: %s", r.raw)
	}
	acc := e.expect(e.do("GET", "/v1/account", r.str("token"), nil), 200)
	if acc.str("username") != "owner" || acc.body["canCreateProjects"] != true || acc.str("wrappedAccountKey") != body["wrappedAccountKey"] {
		t.Fatalf("account: %s", acc.raw)
	}
	if _, ok := acc.body["authVerifier"]; ok {
		t.Fatal("the verifier must never leave the server")
	}

	// The code is one-time.
	again := registerBody("second", rb(32), rb(32))
	again["setupCode"] = code
	e.expect(e.do("POST", "/v1/auth/register", "", again), http.StatusForbidden, "code_invalid")

	// Expired codes do not work.
	late := registerBody("late", rb(32), rb(32))
	late["setupCode"] = e.setupCode("user")
	e.advance(2 * time.Hour)
	e.expect(e.do("POST", "/v1/auth/register", "", late), http.StatusForbidden, "code_invalid")
}

func TestRegisterValidation(t *testing.T) {
	e := newEnv(t)
	e.register("taken", "user")
	cases := []struct {
		name   string
		mutate func(map[string]any)
		status int
		code   string
	}{
		{"short username", func(b map[string]any) { b["username"] = "ab" }, 400, "bad_request"},
		{"bad characters", func(b map[string]any) { b["username"] = "иван" }, 400, "bad_request"},
		{"short authHash", func(b map[string]any) { b["authHash"] = rb(16) }, 400, "bad_request"},
		{"weak kdf", func(b map[string]any) { b["kdf"] = map[string]any{"alg": "argon2id", "m": 1024, "t": 1, "p": 1} }, 400, "bad_request"},
		{"other kdf", func(b map[string]any) { b["kdf"] = map[string]any{"alg": "pbkdf2", "m": 65536, "t": 3, "p": 1} }, 400, "bad_request"},
		{"bad base64", func(b map[string]any) { b["boxPub"] = "not base64!" }, 400, "bad_request"},
		{"no code", func(b map[string]any) { delete(b, "setupCode") }, 400, "bad_request"},
		{"taken name", func(b map[string]any) { b["username"] = "TAKEN" }, 409, "username_taken"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			body := registerBody("fresh", rb(32), rb(32))
			body["setupCode"] = e.setupCode("user")
			c.mutate(body)
			e.expect(e.do("POST", "/v1/auth/register", "", body), c.status, c.code)
		})
	}
}

func TestLoginAndSessions(t *testing.T) {
	e := newEnv(t)
	u := e.register("ivan", "user")

	wrong := e.expect(e.do("POST", "/v1/auth/login", "", map[string]any{"username": "ivan", "authHash": rb(32), "deviceName": "x"}), 401, "invalid_credentials")
	ghost := e.expect(e.do("POST", "/v1/auth/login", "", map[string]any{"username": "nobody", "authHash": rb(32), "deviceName": "x"}), 401, "invalid_credentials")
	if string(wrong.raw) != string(ghost.raw) {
		t.Fatalf("wrong password and unknown name must look the same: %s / %s", wrong.raw, ghost.raw)
	}

	second := e.expect(e.login(u, "laptop"), 200)
	if second.body["account"].(map[string]any)["username"] != "ivan" {
		t.Fatalf("login: %s", second.raw)
	}
	tok2 := second.str("token")

	devs := e.expect(e.do("GET", "/v1/devices", u.token, nil), 200)
	list := devs.body["devices"].([]any)
	if len(list) != 2 {
		t.Fatalf("devices: %s", devs.raw)
	}
	current := 0
	for _, d := range list {
		if d.(map[string]any)["current"] == true {
			current++
		}
	}
	if current != 1 {
		t.Fatalf("exactly one current device: %s", devs.raw)
	}

	// End the laptop session from the first device.
	e.expect(e.do("DELETE", "/v1/devices/"+second.str("sessionId"), u.token, nil), http.StatusNoContent)
	e.expect(e.do("GET", "/v1/account", tok2, nil), 401, "unauthorized")
	// Another account's session cannot be ended.
	other := e.register("pyotr", "user")
	otherDevs := e.expect(e.do("GET", "/v1/devices", other.token, nil), 200)
	otherID := otherDevs.body["devices"].([]any)[0].(map[string]any)["id"].(string)
	e.expect(e.do("DELETE", "/v1/devices/"+otherID, u.token, nil), 404)

	e.expect(e.do("POST", "/v1/auth/logout", u.token, nil), http.StatusNoContent)
	e.expect(e.do("GET", "/v1/account", u.token, nil), 401)
	e.expect(e.do("GET", "/v1/account", "", nil), 401)
	e.expect(e.do("GET", "/v1/account", "garbage", nil), 401)
}

func TestSessionsExpireAndExtend(t *testing.T) {
	e := newEnv(t)
	u := e.register("ivan", "user")
	e.advance(29 * 24 * time.Hour)
	e.expect(e.do("GET", "/v1/account", u.token, nil), 200) // extends to now + 30 days
	e.advance(29 * 24 * time.Hour)
	e.expect(e.do("GET", "/v1/account", u.token, nil), 200)
	e.advance(31 * 24 * time.Hour)
	e.expect(e.do("GET", "/v1/account", u.token, nil), 401)
}

func TestLoginRateLimit(t *testing.T) {
	e := newEnv(t)
	e.register("ivan", "user")
	for i := 0; i < loginPerUserIP; i++ {
		e.expect(e.do("POST", "/v1/auth/login", "", map[string]any{"username": "ivan", "authHash": rb(32), "deviceName": "x"}), 401)
	}
	e.expect(e.do("POST", "/v1/auth/login", "", map[string]any{"username": "ivan", "authHash": rb(32), "deviceName": "x"}), 429, "rate_limited")
	e.advance(time.Minute)
	e.expect(e.do("POST", "/v1/auth/login", "", map[string]any{"username": "ivan", "authHash": rb(32), "deviceName": "x"}), 401)
}

func TestPasswordChange(t *testing.T) {
	e := newEnv(t)
	u := e.register("ivan", "user")
	other := e.expect(e.login(u, "phone"), 200).str("token")
	newHash := rb(32)
	change := map[string]any{
		"authHash": rb(32), "kdf": map[string]any{"alg": "argon2id", "m": 65536, "t": 3, "p": 1},
		"salt": rb(16), "newAuthHash": newHash, "wrappedAccountKey": rb(60), "revokeOtherSessions": true,
	}
	e.expect(e.do("POST", "/v1/account/password", u.token, change), 401, "invalid_credentials")
	change["authHash"] = u.authHash
	e.expect(e.do("POST", "/v1/account/password", u.token, change), http.StatusNoContent)

	e.expect(e.do("GET", "/v1/account", other, nil), 401)
	e.expect(e.do("GET", "/v1/account", u.token, nil), 200)
	e.expect(e.login(u, "x"), 401)
	u.authHash = newHash
	e.expect(e.login(u, "x"), 200)
}

func TestRecovery(t *testing.T) {
	e := newEnv(t)
	u := e.register("ivan", "user")
	e.expect(e.do("POST", "/v1/auth/recover/start", "", map[string]any{"username": "ivan", "recoveryHash": rb(32)}), 401)
	start := e.expect(e.do("POST", "/v1/auth/recover/start", "", map[string]any{"username": "ivan", "recoveryHash": u.recovery}), 200)
	if start.str("wrappedAccountKeyRecovery") == "" || start.str("recoveryToken") == "" {
		t.Fatalf("recover/start: %s", start.raw)
	}
	newHash := rb(32)
	finish := map[string]any{
		"recoveryToken": start.str("recoveryToken"), "kdf": map[string]any{"alg": "argon2id", "m": 65536, "t": 3, "p": 1},
		"salt": rb(16), "authHash": newHash, "wrappedAccountKey": rb(60), "deviceName": "new laptop",
	}
	done := e.expect(e.do("POST", "/v1/auth/recover/finish", "", finish), 200)
	e.expect(e.do("GET", "/v1/account", u.token, nil), 401) // old sessions ended
	e.expect(e.do("GET", "/v1/account", done.str("token"), nil), 200)
	u.authHash = newHash
	e.expect(e.login(u, "x"), 200)
	// The ticket is one-time.
	e.expect(e.do("POST", "/v1/auth/recover/finish", "", finish), 403, "recovery_expired")

	// Tickets expire.
	start = e.expect(e.do("POST", "/v1/auth/recover/start", "", map[string]any{"username": "ivan", "recoveryHash": u.recovery}), 200)
	finish["recoveryToken"] = start.str("recoveryToken")
	e.advance(11 * time.Minute)
	e.expect(e.do("POST", "/v1/auth/recover/finish", "", finish), 403, "recovery_expired")
}

func TestDisabledAccount(t *testing.T) {
	e := newEnv(t)
	u := e.register("ivan", "user")
	if err := e.st.DisableAccount(context.Background(), "ivan", false); err != nil {
		t.Fatal(err)
	}
	e.expect(e.do("GET", "/v1/account", u.token, nil), 401)
	e.expect(e.login(u, "x"), 403, "account_disabled")
	if err := e.st.EnableAccount(context.Background(), "ivan"); err != nil {
		t.Fatal(err)
	}
	e.expect(e.login(u, "x"), 200)
}

func TestBodyLimit(t *testing.T) {
	e := newEnv(t)
	body := map[string]any{"username": string(make([]byte, authBodyLimit+10))}
	e.expect(e.do("POST", "/v1/auth/prelogin", "", body), http.StatusRequestEntityTooLarge, "too_large")
}

// R2-17: a password change from a new device can say the old one is lost
// (lostDevice): the owners are asked to rotate, as with ?lost=1. After a
// change that ended every other session there is no device left to mark.
func TestPasswordChangeMarksLostDevice(t *testing.T) {
	e := newEnv(t)
	owner, editor, _, p := e.team()
	change := func(lost bool) {
		t.Helper()
		newHash := rb(32)
		e.expect(e.do("POST", "/v1/account/password", editor.token, map[string]any{
			"authHash": editor.authHash, "kdf": map[string]any{"alg": "argon2id", "m": 65536, "t": 3, "p": 1},
			"salt": rb(16), "newAuthHash": newHash, "wrappedAccountKey": rb(60), "revokeOtherSessions": true, "lostDevice": lost,
		}), http.StatusNoContent)
		editor.authHash = newHash
	}
	suggested := func() any {
		return e.expect(e.do("GET", "/v1/projects/"+p+"/members", owner.token, nil), 200).body["rotationSuggested"]
	}
	change(false)
	if suggested() != false {
		t.Fatal("a plain password change suggested a rotation")
	}
	so := e.openStream(owner)
	e.advance(time.Minute)
	change(true)
	if suggested() != true {
		t.Fatal("lostDevice did not suggest a rotation")
	}
	if ev := so.next(t); ev.name != "members" || ev.data["project"] != p {
		t.Fatalf("owner event: %+v", ev)
	}
}

// R2-16: a recovery ticket issued before POST /v1/account/keys is void: it
// carries the old account key, and finishing it would wrap that key under
// the new password while the private keys are under the new account key.
func TestRecoveryTicketVoidAfterRekey(t *testing.T) {
	e := newEnv(t)
	u := e.register("ivan", "user")
	start := e.expect(e.do("POST", "/v1/auth/recover/start", "", map[string]any{"username": "ivan", "recoveryHash": u.recovery}), 200)
	e.expect(e.do("POST", "/v1/account/keys", u.token, rekeyBody(u)), 200)
	before := e.expect(e.do("GET", "/v1/account", u.token, nil), 200)
	e.expect(e.do("POST", "/v1/auth/recover/finish", "", map[string]any{
		"recoveryToken": start.str("recoveryToken"), "kdf": map[string]any{"alg": "argon2id", "m": 65536, "t": 3, "p": 1},
		"salt": rb(16), "authHash": rb(32), "wrappedAccountKey": rb(60), "deviceName": "second laptop",
		"recoveryHash": rb(32), "wrappedAccountKeyRecovery": rb(60),
	}), 403, "recovery_expired")
	after := e.expect(e.do("GET", "/v1/account", u.token, nil), 200)
	for _, k := range []string{"privateKeysEnc", "wrappedAccountKey", "boxPub"} {
		if before.str(k) != after.str(k) {
			t.Errorf("%s changed by a void ticket", k)
		}
	}
}

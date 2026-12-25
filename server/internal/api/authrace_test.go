package api

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func recoverStart(e *env, name, recovery string) string {
	e.t.Helper()
	return e.expect(e.do("POST", "/v1/auth/recover/start", "", map[string]any{"username": name, "recoveryHash": recovery}), 200).str("recoveryToken")
}

func recoverFinish(e *env, ticket, authHash string, newRecovery bool) resp {
	e.t.Helper()
	body := map[string]any{
		"recoveryToken": ticket, "kdf": map[string]any{"alg": "argon2id", "m": 65536, "t": 3, "p": 1},
		"salt": rb(16), "authHash": authHash, "wrappedAccountKey": rb(60), "deviceName": "x",
	}
	if newRecovery {
		body["recoveryHash"] = rb(32)
		body["wrappedAccountKeyRecovery"] = rb(60)
	}
	return e.do("POST", "/v1/auth/recover/finish", "", body)
}

// L2: a recovery ticket dies when the account's credentials change after it
// was issued, and when the account is disabled.
func TestRecoveryTicketDiesWithOldCredentials(t *testing.T) {
	e := newEnv(t)
	victim := e.register("victim", "user")
	attacker := recoverStart(e, "victim", victim.recovery) // a leaked recovery code

	// The victim notices and recovers with a new code and password.
	mine := recoverStart(e, "victim", victim.recovery)
	victimPassword := rb(32)
	e.expect(recoverFinish(e, mine, victimPassword, true), 200)

	e.expect(recoverFinish(e, attacker, rb(32), true), 403, "recovery_expired")
	victim.authHash = victimPassword
	e.expect(e.login(victim, "x"), 200)

	// Disabled after the ticket was issued: the ticket is void.
	other := e.register("other", "user")
	ticket := recoverStart(e, "other", other.recovery)
	if err := e.st.DisableAccount(context.Background(), "other", false); err != nil {
		t.Fatal(err)
	}
	e.expect(recoverFinish(e, ticket, rb(32), false), 403, "recovery_expired")
}

// L3: a login that checked the old password just before a password change
// (with sign-out elsewhere) committed must not get a session.
func TestLoginRechecksInsideTheTransaction(t *testing.T) {
	e := newEnv(t)
	u := e.register("ivan", "user")
	oldHash := u.authHash
	newHash := rb(32)
	loginHook = func() {
		loginHook = nil
		e.expect(e.do("POST", "/v1/account/password", u.token, map[string]any{
			"authHash": oldHash, "kdf": map[string]any{"alg": "argon2id", "m": 65536, "t": 3, "p": 1},
			"salt": rb(16), "newAuthHash": newHash, "wrappedAccountKey": rb(60), "revokeOtherSessions": true,
		}), 204)
	}
	defer func() { loginHook = nil }()
	e.expect(e.do("POST", "/v1/auth/login", "", map[string]any{"username": "ivan", "authHash": oldHash, "deviceName": "attacker"}), 401, "invalid_credentials")
	var attackers int
	e.st.DB.QueryRow(`SELECT COUNT(*) FROM sessions WHERE device_name = 'attacker'`).Scan(&attackers)
	if attackers != 0 {
		t.Fatal("the old password got a session after the change")
	}
}

// L11: limits key IPv6 clients by their /64, not by every single address.
func TestLimitsGroupIPv6By64(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.TrustProxy = true })
	e.register("ivan", "user")
	limited := false
	for i := 0; i < 300 && !limited; i++ {
		req, _ := http.NewRequest("POST", e.ts.URL+"/v1/auth/login", strings.NewReader(
			`{"username":"ivan","authHash":"`+rb(32)+`","deviceName":"x"}`))
		req.Header.Set("X-Forwarded-For", fmt.Sprintf("2001:db8:1:2::%x", i+1))
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode == 429 {
			limited = true
			if i < loginPerUserIP {
				t.Fatalf("limited after %d attempts", i)
			}
		}
	}
	if !limited {
		t.Fatal("300 logins from one /64 were never limited")
	}
	if got := limitIP("2001:db8:1:2:aaaa::1"); got != "2001:db8:1:2::/64" {
		t.Fatalf("limitIP: %q", got)
	}
	for _, v4 := range []string{"203.0.113.7", "::ffff:203.0.113.7"} {
		if got := limitIP(v4); got != "203.0.113.7" {
			t.Fatalf("limitIP(%s): %q", v4, got)
		}
	}
}

package api

import (
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"strings"
	"testing"
)

func projectID() string {
	b := make([]byte, 16)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// L20: the client chooses the project id (its key wraps bind it), exactly
// 128 random bits as 32 lowercase hex; the server checks the format and
// refuses a repeat.
func TestProjectIDFormat(t *testing.T) {
	e := newEnv(t)
	owner := e.register("owner", "admin")
	create := func(id any) resp {
		body := map[string]any{"metaEnc": rb(10), "wrappedKey": rb(80), "keyBindingEnc": rb(100)}
		if id != nil {
			body["id"] = id
		}
		return e.do("POST", "/v1/projects", owner.token, body)
	}
	for _, bad := range []any{nil, "", "AAAAAAAAAAAAAAAAAAAAAAAA", strings.ToUpper(projectID()), projectID() + "0", "0123456789abcdef0123456789abcdeg"} {
		e.expect(create(bad), http.StatusBadRequest)
	}
	id := projectID()
	e.expect(create(id), http.StatusCreated)
	e.expect(create(id), http.StatusConflict, "project_exists")
}

// L4/L23: only the allowed Argon2id profile (today one: m=65536, t=3, p=1)
// and 16-byte salts; prelogin of a real and of an unknown name look alike.
func TestOnlyTheDefaultKDFProfile(t *testing.T) {
	e := newEnv(t)
	for _, c := range []struct {
		name string
		edit func(map[string]any)
	}{
		{"stronger memory", func(b map[string]any) { b["kdf"] = map[string]any{"alg": "argon2id", "m": 131072, "t": 3, "p": 1} }},
		{"weaker", func(b map[string]any) { b["kdf"] = map[string]any{"alg": "argon2id", "m": 19456, "t": 1, "p": 1} }},
		{"more lanes", func(b map[string]any) { b["kdf"] = map[string]any{"alg": "argon2id", "m": 65536, "t": 3, "p": 2} }},
		{"32-byte salt", func(b map[string]any) { b["salt"] = rb(32) }},
	} {
		t.Run(c.name, func(t *testing.T) {
			body := registerBody("x"+projectID()[:6], rb(32), rb(32))
			body["setupCode"] = e.setupCode("user")
			c.edit(body)
			e.expect(e.do("POST", "/v1/auth/register", "", body), 400)
		})
	}
	u := e.register("real", "user")
	real := e.expect(e.do("POST", "/v1/auth/prelogin", "", map[string]string{"username": "real"}), 200)
	fake := e.expect(e.do("POST", "/v1/auth/prelogin", "", map[string]string{"username": "ghost"}), 200)
	if len(real.str("salt")) != len(fake.str("salt")) || string(mustJSONText(real.body["kdf"])) != string(mustJSONText(fake.body["kdf"])) {
		t.Fatalf("prelogin differs: real %s, fake %s", real.raw, fake.raw)
	}

	// The profile cannot be weakened by a password change or a recovery.
	change := map[string]any{"authHash": u.authHash, "kdf": map[string]any{"alg": "argon2id", "m": 19456, "t": 1, "p": 1},
		"salt": rb(16), "newAuthHash": rb(32), "wrappedAccountKey": rb(60)}
	e.expect(e.do("POST", "/v1/account/password", u.token, change), 400)
	change["kdf"] = map[string]any{"alg": "argon2id", "m": 65536, "t": 3, "p": 1}
	change["salt"] = rb(24)
	e.expect(e.do("POST", "/v1/account/password", u.token, change), 400)
	var kdf string
	e.st.DB.QueryRow(`SELECT kdf FROM accounts WHERE id = ?`, u.id).Scan(&kdf)
	if !strings.Contains(kdf, `"m":65536`) || !strings.Contains(kdf, `"t":3`) {
		t.Fatalf("stored kdf %s", kdf)
	}
}

func mustJSONText(v any) []byte { return mustJSON(v) }

// L1: registering with a bogus invite does not tell whether a name is taken:
// the invite is checked before the name.
func TestRegisterByInviteHidesTakenNames(t *testing.T) {
	e := newEnv(t)
	owner := e.register("owner", "admin")
	e.register("alice", "user")
	p := e.createProject(owner)
	bogus := map[string]any{"id": projectID(), "token": rb(16)}
	for _, name := range []string{"alice", "nobody"} {
		body := registerBody(name, rb(32), rb(32))
		body["invite"] = bogus
		e.expect(e.do("POST", "/v1/auth/register", "", body), 403, "invite_invalid")
	}
	// A real invite and a taken name: 409, and the invite stays unused.
	inv := e.invite(owner, p, "viewer")
	body := registerBody("alice", rb(32), rb(32))
	body["invite"] = map[string]any{"id": inv.id, "token": inv.token}
	e.expect(e.do("POST", "/v1/auth/register", "", body), 409, "username_taken")
	var used any
	e.st.DB.QueryRow(`SELECT used_at FROM invites WHERE id = ?`, inv.id).Scan(&used)
	if used != nil {
		t.Fatal("a failed registration used the invite")
	}
}

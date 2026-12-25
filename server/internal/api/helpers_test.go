package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// env is one server with a fresh database for a test.
type env struct {
	t   *testing.T
	st  *store.Store
	srv *Server
	ts  *httptest.Server

	mu    sync.Mutex
	clock time.Time
	stop  func()
}

func newEnv(t *testing.T, opts ...func(*Config)) *env {
	t.Helper()
	return newEnvAt(t, t.TempDir(), opts...)
}

// newEnvAt runs a server on the data directory dir (reopening an existing one).
func newEnvAt(t *testing.T, dir string, opts ...func(*Config)) *env {
	t.Helper()
	st, err := store.Open(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	e := &env{t: t, st: st, clock: time.Now()}
	cfg := Config{Version: "test", SSEKeepalive: 50 * time.Millisecond}
	for _, o := range opts {
		o(&cfg)
	}
	e.srv = New(st, cfg)
	e.srv.now = e.now
	e.ts = httptest.NewServer(e.srv.Handler())
	var once sync.Once
	e.stop = func() {
		once.Do(func() {
			e.srv.Shutdown()
			e.ts.Close()
			st.Close()
		})
	}
	t.Cleanup(e.stop)
	return e
}

func (e *env) now() time.Time {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.clock
}

// advance moves the server clock forward.
func (e *env) advance(d time.Duration) {
	e.mu.Lock()
	e.clock = e.clock.Add(d)
	e.mu.Unlock()
}

// rb returns n random bytes as a base64url string (a stand-in for anything
// the client encrypts or derives).
func rb(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

type resp struct {
	status int
	body   map[string]any
	raw    []byte
}

func (r resp) str(key string) string {
	v, _ := r.body[key].(string)
	return v
}

func (e *env) do(method, path, token string, body any) resp {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			e.t.Fatal(err)
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, e.ts.URL+path, rd)
	if err != nil {
		e.t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	out := resp{status: res.StatusCode, raw: raw}
	if len(raw) > 0 {
		json.Unmarshal(raw, &out.body)
	}
	return out
}

// expect fails the test unless r has the status (and error code, if given).
func (e *env) expect(r resp, status int, code ...string) resp {
	e.t.Helper()
	if r.status != status {
		e.t.Fatalf("status %d, want %d: %s", r.status, status, r.raw)
	}
	if len(code) > 0 && r.str("error") != code[0] {
		e.t.Fatalf("error %q, want %q: %s", r.str("error"), code[0], r.raw)
	}
	return r
}

func (e *env) setupCode(role string) string {
	e.t.Helper()
	c, err := e.st.CreateSetupCode(context.Background(), role, false, time.Hour)
	if err != nil {
		e.t.Fatal(err)
	}
	return c.Code
}

// user is a registered test account with its client-side secrets.
type user struct {
	id       string
	name     string
	token    string
	authHash string
	recovery string
}

func registerBody(name, authHash, recovery string) map[string]any {
	return map[string]any{
		"username":                  name,
		"displayName":               "User " + name,
		"kdf":                       map[string]any{"alg": "argon2id", "m": 65536, "t": 3, "p": 1},
		"salt":                      rb(16),
		"authHash":                  authHash,
		"recoveryHash":              recovery,
		"wrappedAccountKey":         rb(60),
		"wrappedAccountKeyRecovery": rb(60),
		"boxPub":                    rb(32),
		"signPub":                   rb(32),
		"privateKeysEnc":            rb(120),
		"deviceName":                "test device",
	}
}

// register creates an account with a setup code of the given server role.
func (e *env) register(name, role string) *user {
	e.t.Helper()
	u := &user{name: name, authHash: rb(32), recovery: rb(32)}
	body := registerBody(name, u.authHash, u.recovery)
	body["setupCode"] = e.setupCode(role)
	r := e.expect(e.do("POST", "/v1/auth/register", "", body), http.StatusCreated)
	u.id, u.token = r.str("accountId"), r.str("token")
	return u
}

func (e *env) login(u *user, device string) resp {
	e.t.Helper()
	return e.do("POST", "/v1/auth/login", "", map[string]any{"username": u.name, "authHash": u.authHash, "deviceName": device})
}

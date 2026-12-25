package api

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// Accounts and sessions: docs/clowder/server-design.md 5.1 and 5.5.
//
// The password never reaches the server. The client derives
// seed = Argon2id(password, salt) and from it authHash and wrapKey (HKDF).
// The server stores SHA-256(authHash) and the account key wrapped by
// wrapKey; it cannot derive wrapKey from authHash.

const (
	sessionTTL       = 30 * 24 * time.Hour
	sessionExtendGap = time.Hour
	recoveryTokenTTL = 10 * time.Minute
	authBodyLimit    = 64 << 10
)

// KDF parameters chosen by the client (Argon2id; m in KiB).
type KDF struct {
	Alg string `json:"alg"`
	M   int    `json:"m"`
	T   int    `json:"t"`
	P   int    `json:"p"`
}

// defaultKDF is the profile of new accounts and what prelogin answers for
// unknown usernames.
var defaultKDF = KDF{Alg: "argon2id", M: 65536, T: 3, P: 1}

// allowedKDFs: the only profiles an account may use (L4, L23). With one
// profile and one salt length a real prelogin answer looks like the fake
// one, and a password change cannot weaken the profile. Strengthening it
// later is a joint server and client release: add the new profile here,
// make it defaultKDF.
var allowedKDFs = []KDF{defaultKDF}

// saltLen is the only salt length accepted (the fake salt has it too).
const saltLen = 16

func (k KDF) validate() error {
	for _, allowed := range allowedKDFs {
		if k == allowed {
			return nil
		}
	}
	return badRequest("kdf must be argon2id m=65536 t=3 p=1")
}

var usernameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{2,31}$`)

func normalizeUsername(s string) string { return strings.ToLower(strings.TrimSpace(s)) }

func cleanLabel(s string, max int) (string, bool) {
	s = strings.TrimSpace(s)
	if s == "" || utf8.RuneCountInString(s) > max || !utf8.ValidString(s) {
		return "", false
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return "", false
		}
	}
	return s, true
}

func checkLen(name string, b []byte, min, max int) error {
	if len(b) < min || len(b) > max {
		return badRequest(name + " has a wrong length")
	}
	return nil
}

// authInfo is the authenticated caller.
type authInfo struct {
	AccountID  string
	SessionID  string
	Username   string
	ServerRole string
	CanCreate  bool
}

type ctxKey int

const authKey ctxKey = 1

func withAuth(ctx context.Context, a *authInfo) context.Context {
	return context.WithValue(ctx, authKey, a)
}

func authFrom(r *http.Request) *authInfo {
	a, _ := r.Context().Value(authKey).(*authInfo)
	return a
}

func bearerToken(r *http.Request) []byte {
	h := r.Header.Get("Authorization")
	if !strings.HasPrefix(h, "Bearer ") {
		return nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(h[len("Bearer "):]))
	if err != nil || len(raw) != 32 {
		return nil
	}
	return raw
}

// authenticate resolves the session token of r.
func (s *Server) authenticate(ctx context.Context, r *http.Request) (*authInfo, error) {
	token := bearerToken(r)
	if token == nil {
		return nil, errUnauthorized
	}
	now := s.nowMs()
	var a authInfo
	var create int
	var lastSeen int64
	err := s.st.DB.QueryRowContext(ctx, `SELECT s.id, s.last_seen_at, a.id, a.username, a.server_role, a.can_create_projects
		FROM sessions s JOIN accounts a ON a.id = s.account_id
		WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND a.disabled_at IS NULL`,
		store.HashToken(token), now).Scan(&a.SessionID, &lastSeen, &a.AccountID, &a.Username, &a.ServerRole, &create)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, errUnauthorized
	}
	if err != nil {
		return nil, err
	}
	// The column is the only source of the right, for admins too (L22);
	// admin codes set it.
	a.CanCreate = create == 1
	if now-lastSeen > sessionExtendGap.Milliseconds() {
		_, err := s.st.DB.ExecContext(ctx, `UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?`,
			now, now+sessionTTL.Milliseconds(), a.SessionID)
		if err != nil {
			return nil, err
		}
	}
	return &a, nil
}

// authed wraps a handler that needs a session.
func (s *Server) authed(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		a, err := s.authenticate(r.Context(), r)
		if err != nil {
			s.fail(w, r, err)
			return
		}
		h(w, r.WithContext(withAuth(r.Context(), a)))
	}
}

func (s *Server) routesAuth(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/auth/prelogin", s.handlePrelogin)
	mux.HandleFunc("POST /v1/auth/register", s.handleRegister)
	mux.HandleFunc("POST /v1/auth/login", s.handleLogin)
	mux.HandleFunc("POST /v1/auth/logout", s.authed(s.handleLogout))
	mux.HandleFunc("POST /v1/auth/recover/start", s.handleRecoverStart)
	mux.HandleFunc("POST /v1/auth/recover/finish", s.handleRecoverFinish)
	mux.HandleFunc("GET /v1/account", s.authed(s.handleAccount))
	mux.HandleFunc("POST /v1/account/password", s.authed(s.handlePassword))
	mux.HandleFunc("POST /v1/account/keys", s.authed(s.handleAccountKeys))
	mux.HandleFunc("GET /v1/devices", s.authed(s.handleDevices))
	mux.HandleFunc("DELETE /v1/devices/{id}", s.authed(s.handleDeviceRevoke))
}

// --- prelogin ----------------------------------------------------------------

func (s *Server) handlePrelogin(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Username string `json:"username"`
	}
	if err := decodeJSON(w, r, authBodyLimit, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	ip := s.clientIP(r)
	if !s.allowAll(limitCheck{"prelogin:ip:" + limitIP(ip), loginPerIP, time.Minute}) {
		writeError(w, errRateLimited)
		return
	}
	username := normalizeUsername(req.Username)
	var kdfJSON string
	var salt []byte
	err := s.st.DB.QueryRowContext(r.Context(), `SELECT kdf, salt FROM accounts WHERE username = ?`, username).Scan(&kdfJSON, &salt)
	if errors.Is(err, sql.ErrNoRows) {
		// A fake but stable answer: the response does not tell whether the
		// name exists.
		secret, err := s.st.Secret(r.Context())
		if err != nil {
			s.fail(w, r, err)
			return
		}
		mac := hmac.New(sha256.New, secret)
		mac.Write([]byte("prelogin:" + username))
		writeJSON(w, http.StatusOK, map[string]any{"kdf": defaultKDF, "salt": Blob(mac.Sum(nil)[:saltLen])})
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var kdf KDF
	if err := json.Unmarshal([]byte(kdfJSON), &kdf); err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"kdf": kdf, "salt": Blob(salt)})
}

// --- register ----------------------------------------------------------------

type inviteRef struct {
	ID    string `json:"id"`
	Token Blob   `json:"token"`
}

type registerRequest struct {
	Username                  string     `json:"username"`
	DisplayName               string     `json:"displayName"`
	SetupCode                 string     `json:"setupCode"`
	Invite                    *inviteRef `json:"invite"`
	KDF                       KDF        `json:"kdf"`
	Salt                      Blob       `json:"salt"`
	AuthHash                  Blob       `json:"authHash"`
	RecoveryHash              Blob       `json:"recoveryHash"`
	WrappedAccountKey         Blob       `json:"wrappedAccountKey"`
	WrappedAccountKeyRecovery Blob       `json:"wrappedAccountKeyRecovery"`
	BoxPub                    Blob       `json:"boxPub"`
	SignPub                   Blob       `json:"signPub"`
	PrivateKeysEnc            Blob       `json:"privateKeysEnc"`
	DeviceName                string     `json:"deviceName"`
}

func (req *registerRequest) validate() (username, displayName, device string, err error) {
	username = normalizeUsername(req.Username)
	if !usernameRe.MatchString(username) {
		return "", "", "", badRequest("username: 3–32 characters a-z, 0-9, '.', '_', '-'")
	}
	displayName, ok := cleanLabel(req.DisplayName, 64)
	if !ok {
		return "", "", "", badRequest("displayName: 1–64 characters")
	}
	device, ok = cleanLabel(req.DeviceName, 64)
	if !ok {
		return "", "", "", badRequest("deviceName: 1–64 characters")
	}
	if err := req.KDF.validate(); err != nil {
		return "", "", "", err
	}
	for _, c := range []struct {
		name     string
		b        []byte
		min, max int
	}{
		{"salt", req.Salt, saltLen, saltLen},
		{"authHash", req.AuthHash, 32, 32},
		{"recoveryHash", req.RecoveryHash, 32, 32},
		{"wrappedAccountKey", req.WrappedAccountKey, 16, 1024},
		{"wrappedAccountKeyRecovery", req.WrappedAccountKeyRecovery, 16, 1024},
		{"boxPub", req.BoxPub, 32, 32},
		{"signPub", req.SignPub, 32, 32},
		{"privateKeysEnc", req.PrivateKeysEnc, 16, 4096},
	} {
		if err := checkLen(c.name, c.b, c.min, c.max); err != nil {
			return "", "", "", err
		}
	}
	return username, displayName, device, nil
}

var errCodeInvalid = newError(http.StatusForbidden, "code_invalid", "registration code is invalid, used or expired")

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	var req registerRequest
	if err := decodeJSON(w, r, authBodyLimit, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	ip := s.clientIP(r)
	if !s.allowAll(limitCheck{"register:ip:" + limitIP(ip), registerPerIPHrs, time.Hour}) {
		writeError(w, errRateLimited)
		return
	}
	username, displayName, device, err := req.validate()
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if (req.SetupCode == "") == (req.Invite == nil) {
		s.fail(w, r, badRequest("exactly one of setupCode and invite is required"))
		return
	}
	kdfJSON, _ := json.Marshal(req.KDF)
	now := s.nowMs()
	accountID := store.NewID()
	var token []byte
	var sessionID string
	role := "user"
	var joined *acceptResult
	err = s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		create := 0
		if req.SetupCode != "" {
			raw, err := base64.RawURLEncoding.DecodeString(req.SetupCode)
			if err != nil {
				return errCodeInvalid
			}
			var codeID string
			err = tx.QueryRow(`SELECT id, server_role, can_create_projects FROM setup_codes
				WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`, store.HashToken(raw), now).Scan(&codeID, &role, &create)
			if errors.Is(err, sql.ErrNoRows) {
				return errCodeInvalid
			}
			if err != nil {
				return err
			}
			if _, err := tx.Exec(`UPDATE setup_codes SET used_by = ?, used_at = ? WHERE id = ?`, accountID, now, codeID); err != nil {
				return err
			}
		}
		// The invite before the name: a bogus invite must not tell whether
		// a name is taken (L1).
		if req.Invite != nil {
			if _, err := loadInvite(tx, now, req.Invite); err != nil {
				return err
			}
		}
		if exists, err := usernameTaken(tx, username); err != nil {
			return err
		} else if exists {
			return newError(http.StatusConflict, "username_taken", "this username is taken")
		}
		if _, err := tx.Exec(`INSERT INTO accounts(id, username, display_name, server_role, can_create_projects, kdf, salt,
			auth_verifier, recovery_verifier, wrapped_account_key_pw, wrapped_account_key_recovery, box_pub, sign_pub,
			private_keys_enc, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			accountID, username, displayName, role, create, string(kdfJSON), []byte(req.Salt),
			store.HashToken(req.AuthHash), store.HashToken(req.RecoveryHash), []byte(req.WrappedAccountKey),
			[]byte(req.WrappedAccountKeyRecovery), []byte(req.BoxPub), []byte(req.SignPub), []byte(req.PrivateKeysEnc), now); err != nil {
			return err
		}
		if err := audit(tx, now, "", accountID, "account.register", accountID, ip); err != nil {
			return err
		}
		// An invite code lets a newcomer register and join in one step
		// (server-design.md 5.3); if the invite is bad, nothing is created.
		if req.Invite != nil {
			res, err := s.acceptInvite(tx, now, accountID, req.Invite, ip)
			if err != nil {
				return err
			}
			joined = res
		}
		var err error
		sessionID, token, err = s.createSession(tx, now, accountID, device)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	body := map[string]any{
		"accountId":  accountID,
		"sessionId":  sessionID,
		"token":      Blob(token),
		"serverRole": role,
	}
	if joined != nil {
		body["joined"] = joined
		s.projectChanged(r, joined.ProjectID, "members")
	}
	writeJSON(w, http.StatusCreated, body)
}

func usernameTaken(tx *sql.Tx, username string) (bool, error) {
	var n int
	err := tx.QueryRow(`SELECT COUNT(*) FROM accounts WHERE username = ?`, username).Scan(&n)
	return n > 0, err
}

func (s *Server) createSession(tx *sql.Tx, now int64, accountID, device string) (string, []byte, error) {
	token := store.RandomBytes(32)
	id := store.NewID()
	_, err := tx.Exec(`INSERT INTO sessions(id, account_id, token_hash, device_name, created_at, last_seen_at, expires_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`, id, accountID, store.HashToken(token), device, now, now, now+sessionTTL.Milliseconds())
	return id, token, err
}

// --- login / logout ------------------------------------------------------------

var errBadCredentials = newError(http.StatusUnauthorized, "invalid_credentials", "wrong username or password")

type accountView struct {
	AccountID         string `json:"accountId"`
	Username          string `json:"username"`
	DisplayName       string `json:"displayName"`
	ServerRole        string `json:"serverRole"`
	CanCreateProjects bool   `json:"canCreateProjects"`
	KDF               KDF    `json:"kdf"`
	Salt              Blob   `json:"salt"`
	WrappedAccountKey Blob   `json:"wrappedAccountKey"`
	BoxPub            Blob   `json:"boxPub"`
	SignPub           Blob   `json:"signPub"`
	PrivateKeysEnc    Blob   `json:"privateKeysEnc"`
}

type accountRow struct {
	accountView
	authVerifier     []byte
	recoveryVerifier []byte
	wrappedRecovery  []byte
	disabled         bool
}

func loadAccount(q interface {
	QueryRow(string, ...any) *sql.Row
}, where string, arg any) (*accountRow, error) {
	var a accountRow
	var kdfJSON string
	var create int
	var disabled sql.NullInt64
	err := q.QueryRow(`SELECT id, username, display_name, server_role, can_create_projects, kdf, salt, auth_verifier,
		recovery_verifier, wrapped_account_key_pw, wrapped_account_key_recovery, box_pub, sign_pub, private_keys_enc, disabled_at
		FROM accounts WHERE `+where, arg).Scan(&a.AccountID, &a.Username, &a.DisplayName, &a.ServerRole, &create, &kdfJSON,
		(*[]byte)(&a.Salt), &a.authVerifier, &a.recoveryVerifier, (*[]byte)(&a.WrappedAccountKey), &a.wrappedRecovery,
		(*[]byte)(&a.BoxPub), (*[]byte)(&a.SignPub), (*[]byte)(&a.PrivateKeysEnc), &disabled)
	if err != nil {
		return nil, err
	}
	a.CanCreateProjects = create == 1
	a.disabled = disabled.Valid
	if err := json.Unmarshal([]byte(kdfJSON), &a.KDF); err != nil {
		return nil, err
	}
	return &a, nil
}

// verifierMatches compares SHA-256(secret) with the stored verifier in
// constant time.
func verifierMatches(stored, secret []byte) bool {
	return subtle.ConstantTimeCompare(stored, store.HashToken(secret)) == 1
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Username   string `json:"username"`
		AuthHash   Blob   `json:"authHash"`
		DeviceName string `json:"deviceName"`
	}
	if err := decodeJSON(w, r, authBodyLimit, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	ip := s.clientIP(r)
	username := normalizeUsername(req.Username)
	if !s.allowAll(limitCheck{"login:ip:" + limitIP(ip), loginPerIP, time.Minute}) {
		writeError(w, errRateLimited)
		return
	}
	// A name that cannot exist never becomes a limiter key (H2).
	if !usernameRe.MatchString(username) {
		verifierMatches(make([]byte, 32), req.AuthHash)
		writeError(w, errBadCredentials)
		return
	}
	if !s.allowAll(limitCheck{"login:user:" + username + "|" + limitIP(ip), loginPerUserIP, time.Minute}) {
		writeError(w, errRateLimited)
		return
	}
	device, ok := cleanLabel(req.DeviceName, 64)
	if !ok {
		s.fail(w, r, badRequest("deviceName: 1–64 characters"))
		return
	}
	acc, err := loadAccount(s.st.DB, "username = ?", username)
	if errors.Is(err, sql.ErrNoRows) {
		verifierMatches(make([]byte, 32), req.AuthHash) // same work as a real check
		writeError(w, errBadCredentials)
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if !verifierMatches(acc.authVerifier, req.AuthHash) {
		writeError(w, errBadCredentials)
		return
	}
	if acc.disabled {
		writeError(w, newError(http.StatusForbidden, "account_disabled", "this account is disabled"))
		return
	}
	if loginHook != nil {
		loginHook()
	}
	now := s.nowMs()
	var sessionID string
	var token []byte
	err = s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		// Check again under the write lock: a password change or a disable
		// that committed after the early check wins (L3). The early check
		// stays so that wrong passwords never take the lock.
		cur, err := loadAccount(tx, "id = ?", acc.AccountID)
		if err != nil {
			return err
		}
		if !verifierMatches(cur.authVerifier, req.AuthHash) {
			return errBadCredentials
		}
		if cur.disabled {
			return newError(http.StatusForbidden, "account_disabled", "this account is disabled")
		}
		acc = cur
		sessionID, token, err = s.createSession(tx, now, acc.AccountID, device)
		if err != nil {
			return err
		}
		return audit(tx, now, "", acc.AccountID, "login", sessionID, ip)
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sessionId": sessionID, "token": Blob(token), "account": acc.accountView})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	now := s.nowMs()
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		if _, err := tx.Exec(`UPDATE sessions SET revoked_at = ? WHERE id = ?`, now, a.SessionID); err != nil {
			return err
		}
		return audit(tx, now, "", a.AccountID, "logout", a.SessionID, s.clientIP(r))
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.hub.closeSession(a.SessionID)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleAccount(w http.ResponseWriter, r *http.Request) {
	acc, err := loadAccount(s.st.DB, "id = ?", authFrom(r).AccountID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, acc.accountView)
}

// --- password change -------------------------------------------------------------

func (s *Server) handlePassword(w http.ResponseWriter, r *http.Request) {
	var req struct {
		AuthHash            Blob `json:"authHash"`
		KDF                 KDF  `json:"kdf"`
		Salt                Blob `json:"salt"`
		NewAuthHash         Blob `json:"newAuthHash"`
		WrappedAccountKey   Blob `json:"wrappedAccountKey"`
		RevokeOtherSessions bool `json:"revokeOtherSessions"`
		// LostDevice: the change is because a device is lost (R2-17); the
		// owners are asked to rotate, as with DELETE devices/{id}?lost=1.
		LostDevice bool `json:"lostDevice"`
	}
	if err := decodeJSON(w, r, authBodyLimit, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	a := authFrom(r)
	ip := s.clientIP(r)
	if !s.allowAll(limitCheck{"login:user:" + a.Username + "|" + limitIP(ip), loginPerUserIP, time.Minute}) {
		writeError(w, errRateLimited)
		return
	}
	if err := req.KDF.validate(); err != nil {
		s.fail(w, r, err)
		return
	}
	for _, c := range []struct {
		name     string
		b        []byte
		min, max int
	}{{"salt", req.Salt, saltLen, saltLen}, {"newAuthHash", req.NewAuthHash, 32, 32}, {"wrappedAccountKey", req.WrappedAccountKey, 16, 1024}} {
		if err := checkLen(c.name, c.b, c.min, c.max); err != nil {
			s.fail(w, r, err)
			return
		}
	}
	kdfJSON, _ := json.Marshal(req.KDF)
	now := s.nowMs()
	var suggested []string
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		acc, err := loadAccount(tx, "id = ?", a.AccountID)
		if err != nil {
			return err
		}
		if !verifierMatches(acc.authVerifier, req.AuthHash) {
			return errBadCredentials
		}
		if _, err := tx.Exec(`UPDATE accounts SET kdf = ?, salt = ?, auth_verifier = ?, wrapped_account_key_pw = ? WHERE id = ?`,
			string(kdfJSON), []byte(req.Salt), store.HashToken(req.NewAuthHash), []byte(req.WrappedAccountKey), a.AccountID); err != nil {
			return err
		}
		if req.LostDevice {
			if suggested, err = suggestRotation(tx, now, a.AccountID, "device.lost", ip); err != nil {
				return err
			}
		}
		if req.RevokeOtherSessions {
			if _, err := tx.Exec(`UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND id <> ? AND revoked_at IS NULL`,
				now, a.AccountID, a.SessionID); err != nil {
				return err
			}
		}
		return audit(tx, now, "", a.AccountID, "account.password", a.AccountID, ip)
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if req.RevokeOtherSessions {
		s.hub.closeAccountExcept(a.AccountID, a.SessionID)
	}
	for _, p := range suggested {
		s.projectChanged(r, p, "members")
	}
	w.WriteHeader(http.StatusNoContent)
}

// --- recovery ----------------------------------------------------------------------

// recoveryTokens are short-lived tickets between recover/start and
// recover/finish (in memory).
type recoveryTokens struct {
	mu sync.Mutex
	m  map[string]recoveryTicket
}

// A ticket remembers the account's verifiers when it was issued: if the
// password or the recovery code changed since, the ticket is void (L2). It
// remembers the recovery wrap of the account key too: after POST
// /v1/account/keys the account key it handed out is not the account's any
// more (R2-16).
type recoveryTicket struct {
	accountID        string
	expires          time.Time
	authVerifier     []byte
	recoveryVerifier []byte
	wrappedRecovery  []byte
}

func newRecoveryTokens() *recoveryTokens { return &recoveryTokens{m: make(map[string]recoveryTicket)} }

func (t *recoveryTokens) issue(now time.Time, acc *accountRow) []byte {
	token := store.RandomBytes(32)
	t.mu.Lock()
	defer t.mu.Unlock()
	for k, v := range t.m {
		if now.After(v.expires) {
			delete(t.m, k)
		}
	}
	t.m[string(store.HashToken(token))] = recoveryTicket{accountID: acc.AccountID, expires: now.Add(recoveryTokenTTL),
		authVerifier: acc.authVerifier, recoveryVerifier: acc.recoveryVerifier, wrappedRecovery: acc.wrappedRecovery}
	return token
}

func (t *recoveryTokens) take(now time.Time, token []byte) (recoveryTicket, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	key := string(store.HashToken(token))
	v, ok := t.m[key]
	delete(t.m, key)
	if !ok || now.After(v.expires) {
		return recoveryTicket{}, false
	}
	return v, true
}

func (s *Server) handleRecoverStart(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Username     string `json:"username"`
		RecoveryHash Blob   `json:"recoveryHash"`
	}
	if err := decodeJSON(w, r, authBodyLimit, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	ip := s.clientIP(r)
	username := normalizeUsername(req.Username)
	if !s.allowAll(limitCheck{"login:ip:" + limitIP(ip), loginPerIP, time.Minute}) {
		writeError(w, errRateLimited)
		return
	}
	if !usernameRe.MatchString(username) {
		verifierMatches(make([]byte, 32), req.RecoveryHash)
		writeError(w, errBadCredentials)
		return
	}
	if !s.allowAll(limitCheck{"login:user:" + username + "|" + limitIP(ip), loginPerUserIP, time.Minute}) {
		writeError(w, errRateLimited)
		return
	}
	acc, err := loadAccount(s.st.DB, "username = ?", username)
	if errors.Is(err, sql.ErrNoRows) {
		verifierMatches(make([]byte, 32), req.RecoveryHash)
		writeError(w, errBadCredentials)
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if !verifierMatches(acc.recoveryVerifier, req.RecoveryHash) {
		writeError(w, errBadCredentials)
		return
	}
	if acc.disabled {
		writeError(w, newError(http.StatusForbidden, "account_disabled", "this account is disabled"))
		return
	}
	token := s.recover.issue(s.now(), acc)
	writeJSON(w, http.StatusOK, map[string]any{
		"recoveryToken":             Blob(token),
		"wrappedAccountKeyRecovery": Blob(acc.wrappedRecovery),
		"kdf":                       acc.KDF,
	})
}

func (s *Server) handleRecoverFinish(w http.ResponseWriter, r *http.Request) {
	var req struct {
		RecoveryToken             Blob   `json:"recoveryToken"`
		KDF                       KDF    `json:"kdf"`
		Salt                      Blob   `json:"salt"`
		AuthHash                  Blob   `json:"authHash"`
		WrappedAccountKey         Blob   `json:"wrappedAccountKey"`
		RecoveryHash              Blob   `json:"recoveryHash"`
		WrappedAccountKeyRecovery Blob   `json:"wrappedAccountKeyRecovery"`
		DeviceName                string `json:"deviceName"`
	}
	if err := decodeJSON(w, r, authBodyLimit, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if err := req.KDF.validate(); err != nil {
		s.fail(w, r, err)
		return
	}
	device, ok := cleanLabel(req.DeviceName, 64)
	if !ok {
		s.fail(w, r, badRequest("deviceName: 1–64 characters"))
		return
	}
	for _, c := range []struct {
		name     string
		b        []byte
		min, max int
	}{{"salt", req.Salt, saltLen, saltLen}, {"authHash", req.AuthHash, 32, 32}, {"wrappedAccountKey", req.WrappedAccountKey, 16, 1024}} {
		if err := checkLen(c.name, c.b, c.min, c.max); err != nil {
			s.fail(w, r, err)
			return
		}
	}
	newRecovery := req.RecoveryHash != nil || req.WrappedAccountKeyRecovery != nil
	if newRecovery {
		if err := checkLen("recoveryHash", req.RecoveryHash, 32, 32); err != nil {
			s.fail(w, r, err)
			return
		}
		if err := checkLen("wrappedAccountKeyRecovery", req.WrappedAccountKeyRecovery, 16, 1024); err != nil {
			s.fail(w, r, err)
			return
		}
	}
	errExpired := newError(http.StatusForbidden, "recovery_expired", "recovery ticket is invalid or expired")
	ticket, ok := s.recover.take(s.now(), req.RecoveryToken)
	if !ok {
		writeError(w, errExpired)
		return
	}
	accountID := ticket.accountID
	kdfJSON, _ := json.Marshal(req.KDF)
	now := s.nowMs()
	ip := s.clientIP(r)
	var sessionID string
	var token []byte
	var suggested []string
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		// The check and the write are one IMMEDIATE transaction (L2).
		acc, err := loadAccount(tx, "id = ?", accountID)
		if err != nil {
			return err
		}
		if acc.disabled || !bytes.Equal(acc.authVerifier, ticket.authVerifier) ||
			!bytes.Equal(acc.recoveryVerifier, ticket.recoveryVerifier) ||
			!bytes.Equal(acc.wrappedRecovery, ticket.wrappedRecovery) {
			return errExpired
		}
		if _, err := tx.Exec(`UPDATE accounts SET kdf = ?, salt = ?, auth_verifier = ?, wrapped_account_key_pw = ? WHERE id = ?`,
			string(kdfJSON), []byte(req.Salt), store.HashToken(req.AuthHash), []byte(req.WrappedAccountKey), accountID); err != nil {
			return err
		}
		// A forgotten password may mean a lost device: suggest rotation (L25).
		if suggested, err = suggestRotation(tx, now, accountID, "account.recover", ip); err != nil {
			return err
		}
		if newRecovery {
			if _, err := tx.Exec(`UPDATE accounts SET recovery_verifier = ?, wrapped_account_key_recovery = ? WHERE id = ?`,
				store.HashToken(req.RecoveryHash), []byte(req.WrappedAccountKeyRecovery), accountID); err != nil {
				return err
			}
		}
		// A forgotten password may mean a stolen device: end every session.
		if _, err := tx.Exec(`UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL`, now, accountID); err != nil {
			return err
		}
		sessionID, token, err = s.createSession(tx, now, accountID, device)
		if err != nil {
			return err
		}
		return audit(tx, now, "", accountID, "account.recover", accountID, ip)
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.hub.closeAccountExcept(accountID, sessionID)
	for _, p := range suggested {
		s.projectChanged(r, p, "members")
	}
	acc, err := loadAccount(s.st.DB, "id = ?", accountID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sessionId": sessionID, "token": Blob(token), "account": acc.accountView})
}

// --- devices -----------------------------------------------------------------------

func (s *Server) handleDevices(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	rows, err := s.st.DB.QueryContext(r.Context(), `SELECT id, device_name, created_at, last_seen_at, expires_at FROM sessions
		WHERE account_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC`, a.AccountID, s.nowMs())
	if err != nil {
		s.fail(w, r, err)
		return
	}
	defer rows.Close()
	type device struct {
		ID         string `json:"id"`
		DeviceName string `json:"deviceName"`
		CreatedAt  int64  `json:"createdAt"`
		LastSeenAt int64  `json:"lastSeenAt"`
		ExpiresAt  int64  `json:"expiresAt"`
		Current    bool   `json:"current"`
	}
	out := []device{}
	for rows.Next() {
		var d device
		if err := rows.Scan(&d.ID, &d.DeviceName, &d.CreatedAt, &d.LastSeenAt, &d.ExpiresAt); err != nil {
			s.fail(w, r, err)
			return
		}
		d.Current = d.ID == a.SessionID
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"devices": out})
}

// handleDeviceRevoke ends a session. With ?lost=1 (the device is lost, not
// just tidied up) the owners of the account's projects are asked to rotate
// the project keys: the device still holds them (5.5, L25).
func (s *Server) handleDeviceRevoke(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	id := r.PathValue("id")
	lost := r.URL.Query().Get("lost") == "1"
	now := s.nowMs()
	ip := s.clientIP(r)
	var suggested []string
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		res, err := tx.Exec(`UPDATE sessions SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL`, now, id, a.AccountID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return errNotFound
		}
		if lost {
			if suggested, err = suggestRotation(tx, now, a.AccountID, "device.lost", ip); err != nil {
				return err
			}
		}
		return audit(tx, now, "", a.AccountID, "session.revoke", id, ip)
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.hub.closeSession(id)
	for _, p := range suggested {
		s.projectChanged(r, p, "members")
	}
	w.WriteHeader(http.StatusNoContent)
}

// loginHook runs between the early password check and the login transaction (tests).
var loginHook func()

// Package api is the HTTP API of clowder-server (docs/clowder/server-design.md,
// section 6). Every route speaks JSON; binary fields are base64url without
// padding. The server never decrypts anything: it checks rights, revisions
// and sizes, stores blobs and notifies members.
package api

import (
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// APIVersion is the version in the /v1 path.
const APIVersion = 1

// MinClient is the oldest Clowder release that speaks this API.
const MinClient = "1.1.0"

// Limits from docs/clowder/server-design.md (section 4, "Решено по умолчанию").
type Limits struct {
	MaxItemBytes    int   // one item ciphertext
	MaxProjectBytes int64 // sum of current item ciphertexts of a project
	MaxBatchOps     int
	MaxMetaBytes    int
	MaxStoredBytes  int64 // all revisions of a project (history)
}

// DefaultLimits: 256 KiB plaintext + up to 64 B AEAD framing per item,
// 50 MiB per project, history 10× that.
var DefaultLimits = Limits{
	MaxItemBytes:    (256 << 10) + 64,
	MaxProjectBytes: 50 << 20,
	MaxBatchOps:     500,
	MaxMetaBytes:    16 << 10,
	MaxStoredBytes:  500 << 20,
}

// itemOverhead is what a current item row costs on top of its ciphertext and
// id in the project quota (M2): many tiny items with long ids add up.
const itemOverhead = 96

func itemCharge(id string, ct []byte) int64 { return int64(len(ct) + len(id) + itemOverhead) }

func historyCharge(id string, ct []byte) int64 {
	return int64(len(ct) + len(id) + store.HistoryRowOverhead)
}

// rotateBodyLimit: every project the quota accepts fits into one rotate
// (base64 grows data by 4/3; 4 MiB for JSON, meta, wraps and bindings).
func (s *Server) rotateBodyLimit() int64 { return s.cfg.Limits.MaxProjectBytes*4/3 + 4<<20 }

// Config of the API server.
type Config struct {
	Version string
	Limits  Limits
	// TrustProxy: take the client IP from X-Forwarded-For when the request
	// comes from loopback (Caddy on the same host).
	TrustProxy bool
	// SSEKeepalive between keepalive comments on /v1/events.
	SSEKeepalive time.Duration
	// MaxBigBodies: how many request bodies over 1 MiB are read at once
	// (default 2; one per account).
	MaxBigBodies int
	Logger       *log.Logger
}

// Server serves the API.
type Server struct {
	st      *store.Store
	cfg     Config
	now     func() time.Time
	limiter *rateLimiter
	recover *recoveryTokens
	hub     *Hub
	bigBody chan struct{}

	bigMu       sync.Mutex
	bigAccounts map[string]bool // accounts reading a big body now
}

// New creates the API server.
func New(st *store.Store, cfg Config) *Server {
	if cfg.Limits == (Limits{}) {
		cfg.Limits = DefaultLimits
	}
	if cfg.Limits.MaxStoredBytes == 0 {
		cfg.Limits.MaxStoredBytes = 10 * cfg.Limits.MaxProjectBytes
	}
	if cfg.SSEKeepalive == 0 {
		cfg.SSEKeepalive = 25 * time.Second
	}
	if cfg.Logger == nil {
		cfg.Logger = log.Default()
	}
	if cfg.Version == "" {
		cfg.Version = "dev"
	}
	if cfg.MaxBigBodies <= 0 {
		cfg.MaxBigBodies = 2
	}
	return &Server{
		st:      st,
		cfg:     cfg,
		now:     time.Now,
		limiter: newRateLimiter(),
		recover: newRecoveryTokens(),
		hub:     NewHub(),
		bigBody: make(chan struct{}, cfg.MaxBigBodies),

		bigAccounts: map[string]bool{},
	}
}

// Hub is the SSE hub.
func (s *Server) Hub() *Hub { return s.hub }

// Handler returns the router.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/info", s.handleInfo)
	s.routesAuth(mux)
	s.routesProjects(mux)
	s.routesInvites(mux)
	s.routesItems(mux)
	mux.HandleFunc("GET /v1/events", s.authed(s.handleEvents))
	return s.recoverPanics(mux)
}

func (s *Server) handleInfo(w http.ResponseWriter, r *http.Request) {
	id, err := s.st.InstanceID(r.Context())
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"name":       "clowder-server",
		"version":    s.cfg.Version,
		"apiVersion": APIVersion,
		"minClient":  MinClient,
		"instanceId": id,
		"limits": map[string]any{
			"maxItemBytes":    s.cfg.Limits.MaxItemBytes,
			"maxProjectBytes": s.cfg.Limits.MaxProjectBytes,
			"maxBatchOps":     s.cfg.Limits.MaxBatchOps,
			"maxMetaBytes":    s.cfg.Limits.MaxMetaBytes,
			"maxStoredBytes":  s.cfg.Limits.MaxStoredBytes,
		},
	})
}

func (s *Server) recoverPanics(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if v := recover(); v != nil {
				if v == http.ErrAbortHandler {
					panic(v)
				}
				s.cfg.Logger.Printf("panic %s %s: %v", r.Method, r.URL.Path, v)
				writeError(w, errInternal)
			}
		}()
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		next.ServeHTTP(w, r)
	})
}

// --- errors ----------------------------------------------------------------

// apiError is an error with an HTTP status and a stable code for clients.
type apiError struct {
	Status  int            `json:"-"`
	Code    string         `json:"error"`
	Message string         `json:"message,omitempty"`
	Extra   map[string]any `json:"-"`
}

func (e *apiError) Error() string { return e.Code + ": " + e.Message }

func newError(status int, code, message string) *apiError {
	return &apiError{Status: status, Code: code, Message: message}
}

var (
	errInternal     = newError(http.StatusInternalServerError, "internal", "internal error")
	errUnauthorized = newError(http.StatusUnauthorized, "unauthorized", "missing or invalid session")
	errNotFound     = newError(http.StatusNotFound, "not_found", "not found")
	errRateLimited  = newError(http.StatusTooManyRequests, "rate_limited", "too many requests, try again later")
	errForbidden    = newError(http.StatusForbidden, "forbidden", "not allowed")
)

func badRequest(message string) *apiError {
	return newError(http.StatusBadRequest, "bad_request", message)
}

func writeError(w http.ResponseWriter, e *apiError) {
	body := map[string]any{"error": e.Code}
	if e.Message != "" {
		body["message"] = e.Message
	}
	for k, v := range e.Extra {
		body[k] = v
	}
	writeJSON(w, e.Status, body)
}

// fail writes err: an *apiError as is, anything else as 500 (logged).
func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	var ae *apiError
	if errors.As(err, &ae) {
		writeError(w, ae)
		return
	}
	var mbe *http.MaxBytesError
	if errors.As(err, &mbe) {
		writeError(w, newError(http.StatusRequestEntityTooLarge, "too_large", "request body too large"))
		return
	}
	s.cfg.Logger.Printf("error %s %s: %v", r.Method, r.URL.Path, err)
	writeError(w, errInternal)
}

// --- JSON ------------------------------------------------------------------

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

var errReadTimeout = newError(http.StatusRequestTimeout, "timeout", "the request body took too long to arrive")

// decodeJSON reads a JSON body of at most maxBytes into v. Network errors
// are reported without details (L10): a timeout is a retryable 408.
func decodeJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, v any) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(v); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			return err
		}
		var ne net.Error
		if errors.As(err, &ne) {
			if ne.Timeout() {
				return errReadTimeout
			}
			return badRequest("could not read the request body")
		}
		return badRequest("invalid JSON: " + err.Error())
	}
	if dec.More() {
		return badRequest("invalid JSON: trailing data")
	}
	return nil
}

// Blob is binary data carried as base64url without padding.
type Blob []byte

// MarshalJSON encodes as base64url.
func (b Blob) MarshalJSON() ([]byte, error) {
	if b == nil {
		return []byte("null"), nil
	}
	return json.Marshal(base64.RawURLEncoding.EncodeToString(b))
}

// UnmarshalJSON decodes base64url (no padding) straight from the JSON bytes,
// without an intermediate string (a big blob costs one copy, not two).
func (b *Blob) UnmarshalJSON(data []byte) error {
	if string(data) == "null" {
		*b = nil
		return nil
	}
	if len(data) < 2 || data[0] != '"' || data[len(data)-1] != '"' {
		return fmt.Errorf("expected base64url string")
	}
	raw := data[1 : len(data)-1]
	out := make([]byte, base64.RawURLEncoding.DecodedLen(len(raw)))
	n, err := base64.RawURLEncoding.Decode(out, raw)
	if err != nil {
		return fmt.Errorf("invalid base64url")
	}
	*b = out[:n]
	return nil
}

// --- request helpers -------------------------------------------------------

// clientIP is the address of the client. Behind Caddy on the same host the
// connection comes from loopback and the real address is the last entry of
// X-Forwarded-For (the one Caddy added).
func (s *Server) clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if s.cfg.TrustProxy {
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
				parts := strings.Split(xff, ",")
				if last := strings.TrimSpace(parts[len(parts)-1]); net.ParseIP(last) != nil {
					return last
				}
			}
		}
	}
	return host
}

// audit appends a row to audit_log inside tx.
func audit(tx *sql.Tx, at int64, projectID, accountID, action, target, ip string) error {
	_, err := tx.Exec(`INSERT INTO audit_log(project_id, account_id, action, target, at, ip) VALUES (?, ?, ?, ?, ?, ?)`,
		nullString(projectID), nullString(accountID), action, nullString(target), at, nullString(ip))
	return err
}

func nullString(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func (s *Server) nowMs() int64 { return s.now().UnixMilli() }

// Shutdown ends long-lived streams (SSE) so the HTTP server can stop.
func (s *Server) Shutdown() { s.hub.closeAll() }

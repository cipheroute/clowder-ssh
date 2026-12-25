package api

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"
)

// Live notifications over SSE: docs/clowder/server-design.md 6.3.
//
// GET /v1/events streams small events with no project content:
//   changes {project, seq}, members {project}, rotated {project, keyVersion},
//   removed {project}
// and a keepalive comment every 25 s. The client fetches what changed
// (rights are checked there). A slow reader is disconnected and simply
// reconnects and re-fetches. Each keepalive re-checks the session, so a
// revoked session or a disabled account loses its stream within 25 s.

type event struct {
	name string
	data []byte
}

type subscriber struct {
	accountID string
	sessionID string
	ch        chan event
	done      chan struct{}
	once      sync.Once
}

func (s *subscriber) close() { s.once.Do(func() { close(s.done) }) }

// Hub fans events out to the streams of accounts.
type Hub struct {
	mu   sync.Mutex
	subs map[*subscriber]struct{}
}

// NewHub creates an empty hub.
func NewHub() *Hub { return &Hub{subs: make(map[*subscriber]struct{})} }

// maxStreamsPerAccount: a client keeps one stream per device; a few devices
// and reconnect overlaps fit, an endless pile of streams does not (M6).
const maxStreamsPerAccount = 16

// subscribe registers a stream, or returns nil when the account already has
// maxStreamsPerAccount streams.
func (h *Hub) subscribe(accountID, sessionID string) *subscriber {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for sub := range h.subs {
		if sub.accountID == accountID {
			n++
		}
	}
	if n >= maxStreamsPerAccount {
		return nil
	}
	sub := &subscriber{accountID: accountID, sessionID: sessionID, ch: make(chan event, 64), done: make(chan struct{})}
	h.subs[sub] = struct{}{}
	return sub
}

func (h *Hub) unsubscribe(sub *subscriber) {
	h.mu.Lock()
	delete(h.subs, sub)
	h.mu.Unlock()
	sub.close()
}

// send delivers ev to every stream of the given accounts.
func (h *Hub) send(accounts map[string]bool, ev event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for sub := range h.subs {
		if !accounts[sub.accountID] {
			continue
		}
		select {
		case sub.ch <- ev:
		default:
			sub.close() // too slow: it will reconnect and re-fetch
		}
	}
}

func (h *Hub) closeWhere(match func(*subscriber) bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for sub := range h.subs {
		if match(sub) {
			sub.close()
		}
	}
}

func (h *Hub) closeSession(sessionID string) {
	h.closeWhere(func(s *subscriber) bool { return s.sessionID == sessionID })
}

func (h *Hub) closeAccountExcept(accountID, keepSessionID string) {
	h.closeWhere(func(s *subscriber) bool { return s.accountID == accountID && s.sessionID != keepSessionID })
}

func (h *Hub) closeAll() { h.closeWhere(func(*subscriber) bool { return true }) }

// Count is the number of open streams.
func (h *Hub) Count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.subs)
}

func mustJSON(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}

func activeMembers(ctx context.Context, db *sql.DB, projectID string) (map[string]bool, error) {
	rows, err := db.QueryContext(ctx, `SELECT account_id FROM members WHERE project_id = ? AND removed_at IS NULL`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = true
	}
	return out, rows.Err()
}

// projectChanged notifies the active members of a project after a commit.
// event is "changes", "members" or "rotated".
func (s *Server) projectChanged(r *http.Request, projectID, name string) {
	ctx := context.WithoutCancel(r.Context())
	members, err := activeMembers(ctx, s.st.DB, projectID)
	if err != nil {
		s.cfg.Logger.Printf("notify %s: %v", projectID, err)
		return
	}
	data := map[string]any{"project": projectID}
	if name == "changes" || name == "rotated" {
		var seq int64
		var version int
		if err := s.st.DB.QueryRowContext(ctx, `SELECT seq, key_version FROM projects WHERE id = ?`, projectID).Scan(&seq, &version); err != nil {
			s.cfg.Logger.Printf("notify %s: %v", projectID, err)
			return
		}
		if name == "changes" {
			data["seq"] = seq
		} else {
			data["keyVersion"] = version
		}
	}
	s.hub.send(members, event{name: name, data: mustJSON(data)})
}

// memberRemoved tells the removed account, then the rest of the project.
func (s *Server) memberRemoved(r *http.Request, projectID, accountID string) {
	s.hub.send(map[string]bool{accountID: true}, event{name: "removed", data: mustJSON(map[string]any{"project": projectID})})
	s.projectChanged(r, projectID, "members")
}

// sessionValid re-checks a session for an open stream.
func (s *Server) sessionValid(ctx context.Context, sessionID string) bool {
	var n int
	err := s.st.DB.QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions s JOIN accounts a ON a.id = s.account_id
		WHERE s.id = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND a.disabled_at IS NULL`, sessionID, s.nowMs()).Scan(&n)
	return err == nil && n == 1
}

func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	rc := http.NewResponseController(w)
	// The server-wide write timeout must not cut a long-lived stream.
	if err := rc.SetWriteDeadline(time.Time{}); err != nil && !errors.Is(err, http.ErrNotSupported) {
		s.fail(w, r, err)
		return
	}
	instance, err := s.st.InstanceID(r.Context())
	if err != nil {
		s.fail(w, r, err)
		return
	}
	sub := s.hub.subscribe(a.AccountID, a.SessionID)
	if sub == nil {
		w.Header().Set("Retry-After", "30")
		writeError(w, newError(http.StatusTooManyRequests, "too_many_streams", "too many open event streams for this account"))
		return
	}
	defer s.hub.unsubscribe(sub)

	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache, no-store")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	write := func(ev event) bool {
		if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.name, ev.data); err != nil {
			return false
		}
		return rc.Flush() == nil
	}
	if !write(event{name: "hello", data: mustJSON(map[string]any{"instanceId": instance, "accountId": a.AccountID})}) {
		return
	}
	ticker := time.NewTicker(s.cfg.SSEKeepalive)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-sub.done:
			return
		case ev := <-sub.ch:
			if !write(ev) {
				return
			}
		case <-ticker.C:
			if !s.sessionValid(r.Context(), a.SessionID) {
				return
			}
			if _, err := fmt.Fprint(w, ": keepalive\n\n"); err != nil || rc.Flush() != nil {
				return
			}
		}
	}
}

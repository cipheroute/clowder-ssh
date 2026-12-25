package api

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

type sseEvent struct {
	name string
	data map[string]any
}

// stream is an open /v1/events connection read in the background.
type stream struct {
	events    chan sseEvent
	keepalive chan struct{}
	closed    chan struct{}
	cancel    context.CancelFunc
}

func (e *env) openStream(u *user) *stream {
	e.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "GET", e.ts.URL+"/v1/events", nil)
	req.Header.Set("Authorization", "Bearer "+u.token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		cancel()
		e.t.Fatal(err)
	}
	if res.StatusCode != 200 || !strings.HasPrefix(res.Header.Get("Content-Type"), "text/event-stream") {
		cancel()
		e.t.Fatalf("events: %d %s", res.StatusCode, res.Header.Get("Content-Type"))
	}
	s := &stream{events: make(chan sseEvent, 32), keepalive: make(chan struct{}, 64), closed: make(chan struct{}), cancel: cancel}
	go func() {
		defer close(s.closed)
		defer res.Body.Close()
		sc := bufio.NewScanner(res.Body)
		var name string
		for sc.Scan() {
			line := sc.Text()
			switch {
			case strings.HasPrefix(line, ": keepalive"):
				select {
				case s.keepalive <- struct{}{}:
				default:
				}
			case strings.HasPrefix(line, "event: "):
				name = strings.TrimPrefix(line, "event: ")
			case strings.HasPrefix(line, "data: "):
				var data map[string]any
				json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &data)
				s.events <- sseEvent{name: name, data: data}
			}
		}
	}()
	e.t.Cleanup(cancel)
	if ev := s.next(e.t); ev.name != "hello" || ev.data["instanceId"] == "" || ev.data["accountId"] != u.id {
		e.t.Fatalf("first event: %+v", ev)
	}
	return s
}

func (s *stream) next(t *testing.T) sseEvent {
	t.Helper()
	select {
	case ev := <-s.events:
		return ev
	case <-time.After(3 * time.Second):
		t.Fatal("no event within 3 s")
	}
	return sseEvent{}
}

// none checks that no event arrives for a short while.
func (s *stream) none(t *testing.T) {
	t.Helper()
	select {
	case ev := <-s.events:
		t.Fatalf("unexpected event %+v", ev)
	case <-time.After(150 * time.Millisecond):
	}
}

func (s *stream) waitClosed(t *testing.T) {
	t.Helper()
	select {
	case <-s.closed:
	case <-time.After(3 * time.Second):
		t.Fatal("stream was not closed")
	}
}

func TestEventsReachMembersOnly(t *testing.T) {
	e := newEnv(t)
	owner, editor, viewer, p := e.team()
	outsider := e.register("outsider", "admin")
	other := e.createProject(outsider)

	sv := e.openStream(viewer)
	so := e.openStream(outsider)

	e.expect(e.batch(editor, p, put("a", 0, rb(10))), 200)
	ev := sv.next(t)
	if ev.name != "changes" || ev.data["project"] != p || ev.data["seq"] != float64(1) {
		t.Fatalf("changes event: %+v", ev)
	}
	so.none(t)

	e.expect(e.batch(outsider, other, put("x", 0, rb(10))), 200)
	if ev := so.next(t); ev.name != "changes" || ev.data["project"] != other {
		t.Fatalf("outsider event: %+v", ev)
	}
	sv.none(t)

	// Role change → members.
	e.expect(e.do("PATCH", "/v1/projects/"+p+"/members/"+editor.id, owner.token, map[string]string{"role": "viewer"}), 204)
	if ev := sv.next(t); ev.name != "members" || ev.data["project"] != p {
		t.Fatalf("members event: %+v", ev)
	}
}

func TestEventsRemovedAndRotated(t *testing.T) {
	e := newEnv(t)
	owner, editor, viewer, p := e.team()
	sv := e.openStream(viewer)
	se := e.openStream(editor)

	e.expect(e.do("DELETE", "/v1/projects/"+p+"/members/"+viewer.id, owner.token, nil), 204)
	if ev := sv.next(t); ev.name != "removed" || ev.data["project"] != p {
		t.Fatalf("removed event: %+v", ev)
	}
	if ev := se.next(t); ev.name != "members" {
		t.Fatalf("editor event: %+v", ev)
	}

	e.expect(e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, items: map[string]int64{}}), 200)
	if ev := se.next(t); ev.name != "rotated" || ev.data["keyVersion"] != float64(2) {
		t.Fatalf("rotated event: %+v", ev)
	}
	// The removed viewer hears nothing more about the project.
	e.expect(e.batch(editor, p, put("a", 0, rb(10))), 200)
	se.next(t)
	sv.none(t)
}

func TestEventsKeepaliveAndClose(t *testing.T) {
	e := newEnv(t)
	u := e.register("ivan", "user")
	s := e.openStream(u)
	select {
	case <-s.keepalive:
	case <-time.After(2 * time.Second):
		t.Fatal("no keepalive")
	}
	if e.srv.Hub().Count() != 1 {
		t.Fatalf("hub streams: %d", e.srv.Hub().Count())
	}
	e.expect(e.do("POST", "/v1/auth/logout", u.token, nil), 204)
	s.waitClosed(t)

	// A disabled account loses its stream at the next keepalive check.
	v := e.register("pyotr", "user")
	sv := e.openStream(v)
	if err := e.st.DisableAccount(context.Background(), "pyotr", false); err != nil {
		t.Fatal(err)
	}
	sv.waitClosed(t)

	e.expect(e.do("GET", "/v1/events", "", nil), 401)
}

func TestShutdownEndsStreams(t *testing.T) {
	e := newEnv(t)
	u := e.register("ivan", "user")
	s := e.openStream(u)
	e.srv.Shutdown()
	s.waitClosed(t)
}

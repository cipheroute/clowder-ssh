package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"time"
)

// H2: anonymous logins with huge, ever-new names must not grow the limiter.
func TestLimiterStaysSmallUnderNameFlood(t *testing.T) {
	e := newEnv(t)
	for _, path := range []string{"/v1/auth/login", "/v1/auth/recover/start"} {
		for i := 0; i < 300; i++ {
			name := fmt.Sprintf("%06d", i) + strings.Repeat("x", 60<<10)
			body := map[string]any{"username": name, "authHash": rb(32), "recoveryHash": rb(32), "deviceName": "x"}
			e.do("POST", path, "", body)
		}
	}
	windows, keyBytes := e.srv.limiter.size()
	if windows > 35 || keyBytes >= 64<<10 {
		t.Fatalf("limiter grew to %d windows, %d key bytes", windows, keyBytes)
	}
}

func allocated() uint64 {
	runtime.GC()
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return m.TotalAlloc
}

func (e *env) raw(method, path, token string, body io.Reader, length int64) (*http.Response, []byte) {
	e.t.Helper()
	req, _ := http.NewRequest(method, e.ts.URL+path, body)
	req.ContentLength = length
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res, b
}

// M3: a big body from someone without rights is refused before it is read.
func TestBigBodiesAreRefusedBeforeDecoding(t *testing.T) {
	e := newEnv(t)
	_, _, viewer, p := e.team()
	outsider := e.register("outsider", "user")
	other := e.register("other", "admin")
	foreign := e.createProject(other)
	huge := bytes.Repeat([]byte("A"), 30<<20)
	rotate := append(append([]byte(`{"fromKeyVersion":1,"metaEnc":"`), huge...), []byte(`","wraps":[],"items":[]}`)...)
	batch := append(append([]byte(`{"keyVersion":1,"ops":[{"op":"put","itemId":"x","baseRevision":0,"ciphertext":"`), huge...), []byte(`"}]}`)...)
	cases := []struct {
		name, path, token string
		body              []byte
		status            int
	}{
		{"rotate, no such project", "/v1/projects/0123456789abcdef0123456789abcdef/rotate", outsider.token, rotate, 404},
		{"rotate, foreign project", "/v1/projects/" + foreign + "/rotate", outsider.token, rotate, 404},
		{"batch from a viewer", "/v1/projects/" + p + "/batch", viewer.token, batch, 403},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			before := allocated()
			res, _ := e.raw("POST", c.path, c.token, bytes.NewReader(c.body), int64(len(c.body)))
			grew := allocated() - before
			if res.StatusCode != c.status {
				t.Fatalf("status %d, want %d", res.StatusCode, c.status)
			}
			if grew > 8<<20 {
				t.Fatalf("the server allocated %d MiB for a refused request", grew>>20)
			}
		})
	}
}

// M3: big bodies are read one at a time; the next one gets 503 busy.
func TestBigBodiesAreLimited(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.MaxBigBodies = 1 })
	_, editor, _, p := e.team()
	pr, pw := io.Pipe()
	defer pw.CloseWithError(errors.New("test ended"))
	first := make(chan int, 1)
	go func() {
		req, _ := http.NewRequest("POST", e.ts.URL+"/v1/projects/"+p+"/batch", pr)
		req.ContentLength = -1
		req.Header.Set("Authorization", "Bearer "+editor.token)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			first <- 0
			return
		}
		res.Body.Close()
		first <- res.StatusCode
	}()
	pw.Write([]byte(`{"keyVersion":1,"ops":[{"op":"put","itemId":"slow","baseRevision":0,"ciphertext":"`))
	time.Sleep(200 * time.Millisecond)

	// A valid batch over 1 MiB: six items of 200 KiB.
	var ops []string
	for i := 0; i < 6; i++ {
		ops = append(ops, fmt.Sprintf(`{"op":"put","itemId":"b%d","baseRevision":0,"ciphertext":"%s"}`, i, strings.Repeat("A", 200<<10)))
	}
	big := []byte(`{"keyVersion":1,"ops":[` + strings.Join(ops, ",") + `]}`)
	res, body := e.raw("POST", "/v1/projects/"+p+"/batch", editor.token, bytes.NewReader(big), int64(len(big)))
	if res.StatusCode != 503 || !strings.Contains(string(body), "busy") || res.Header.Get("Retry-After") == "" {
		t.Fatalf("second big body: %d %s (Retry-After %q)", res.StatusCode, body, res.Header.Get("Retry-After"))
	}
	pw.Write([]byte(`QUJD"}]}`))
	pw.Close()
	if st := <-first; st != 200 {
		t.Fatalf("first big body: %d", st)
	}
	small := e.batch(editor, p, put("small", 0, rb(10)))
	e.expect(small, 200)
	res, _ = e.raw("POST", "/v1/projects/"+p+"/batch", editor.token, bytes.NewReader(big), int64(len(big)))
	if res.StatusCode != 200 {
		t.Fatalf("a big body after the slot freed: %d", res.StatusCode)
	}
}

// M4: item history comes in pages bounded by rows and bytes.
func TestRevisionsArePaged(t *testing.T) {
	e := newEnv(t)
	_, editor, viewer, p := e.team()
	const n = 40
	for i := 0; i < n; i++ {
		e.expect(e.batch(editor, p, put("meta:paths", int64(i), rb(256<<10))), 200)
	}
	seen := map[float64]bool{}
	path := "/v1/projects/" + p + "/items/meta:paths/revisions"
	first := true
	for {
		r := e.expect(e.do("GET", path, viewer.token, nil), 200)
		revs := r.body["revisions"].([]any)
		var size int
		for _, rv := range revs {
			m := rv.(map[string]any)
			if seen[m["revision"].(float64)] {
				t.Fatalf("revision %v twice", m["revision"])
			}
			seen[m["revision"].(float64)] = true
			size += len(m["ciphertext"].(string)) * 3 / 4
		}
		if first && (r.body["more"] != true || len(revs) > 50 || size > 8<<20+256<<10) {
			t.Fatalf("first page: %d revisions, %d bytes, more=%v", len(revs), size, r.body["more"])
		}
		first = false
		if r.body["more"] != true {
			break
		}
		path = fmt.Sprintf("/v1/projects/%s/items/meta:paths/revisions?before=%v", p, r.body["next"])
	}
	if len(seen) != n {
		t.Fatalf("paging returned %d revisions, want %d", len(seen), n)
	}
}

// M7: a page of changes is bounded by bytes too.
func TestChangesPagesAreBoundedByBytes(t *testing.T) {
	e := newEnv(t)
	_, editor, viewer, p := e.team()
	const n = 40
	for i := 0; i < n; i++ {
		e.expect(e.batch(editor, p, put(fmt.Sprintf("big-%02d", i), 0, rb(256<<10))), 200)
	}
	r := e.expect(e.do("GET", "/v1/projects/"+p+"/changes?since=0&limit=1000", viewer.token, nil), 200)
	if got := len(r.body["changes"].([]any)); got > 17 || r.body["more"] != true {
		t.Fatalf("first page: %d items, more=%v", got, r.body["more"])
	}
	seen := map[string]int{}
	since := 0.0
	for {
		r := e.expect(e.do("GET", fmt.Sprintf("/v1/projects/%s/changes?since=%v&limit=1000", p, since), viewer.token, nil), 200)
		for _, c := range r.body["changes"].([]any) {
			seen[c.(map[string]any)["itemId"].(string)]++
		}
		since = r.body["next"].(float64)
		if r.body["more"] != true {
			break
		}
	}
	if len(seen) != n {
		t.Fatalf("paging saw %d items, want %d", len(seen), n)
	}
	for id, k := range seen {
		if k != 1 {
			t.Fatalf("%s seen %d times", id, k)
		}
	}
}

// M6: an account can hold at most 16 event streams.
func TestEventStreamsPerAccountAreLimited(t *testing.T) {
	e := newEnv(t)
	u := e.register("ivan", "user")
	var streams []*stream
	for i := 0; i < 16; i++ {
		streams = append(streams, e.openStream(u))
	}
	if st := e.streamStatus(u); st != 429 {
		t.Fatalf("17th stream: %d, want 429", st)
	}
	other := e.register("pyotr", "user")
	e.openStream(other)
	streams[0].cancel()
	streams[0].waitClosed(t)
	deadline := time.Now().Add(2 * time.Second)
	for e.srv.Hub().Count() > 16 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	e.openStream(u)
}

var _ = json.Marshal

// streamStatus opens /v1/events and returns the status without reading the stream.
func (e *env) streamStatus(u *user) int {
	e.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", e.ts.URL+"/v1/events", nil)
	req.Header.Set("Authorization", "Bearer "+u.token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	res.Body.Close()
	return res.StatusCode
}

// R2-13: one account reads at most one big body at a time, and there is
// more than one slot: an editor who keeps a slow batch going (and opens
// more) cannot keep the owner of another project from rotating its key.
func TestBigBodySlotPerAccount(t *testing.T) {
	e := newEnv(t) // the default number of slots
	_, editor, _, a := e.team()
	other := e.register("other", "admin")
	b := e.createProject(other)
	items := map[string]int64{}
	var ops []map[string]any
	for i := 0; i < 6; i++ {
		id := fmt.Sprintf("b%d", i)
		ops = append(ops, put(id, 0, strings.Repeat("A", 200<<10)))
		items[id] = 1
	}
	e.expect(e.batch(other, b, ops...), 200)

	pr, pw := io.Pipe()
	defer pw.CloseWithError(errors.New("test ended"))
	first := make(chan int, 1)
	go func() {
		req, _ := http.NewRequest("POST", e.ts.URL+"/v1/projects/"+a+"/batch", pr)
		req.ContentLength = -1
		req.Header.Set("Authorization", "Bearer "+editor.token)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			first <- 0
			return
		}
		res.Body.Close()
		first <- res.StatusCode
	}()
	pw.Write([]byte(`{"keyVersion":1,"ops":[{"op":"put","itemId":"slow","baseRevision":0,"ciphertext":"`))
	time.Sleep(200 * time.Millisecond)

	var big []string
	for i := 0; i < 6; i++ {
		big = append(big, fmt.Sprintf(`{"op":"put","itemId":"e%d","baseRevision":0,"ciphertext":"%s"}`, i, strings.Repeat("A", 200<<10)))
	}
	body := []byte(`{"keyVersion":1,"ops":[` + strings.Join(big, ",") + `]}`)
	res, out := e.raw("POST", "/v1/projects/"+a+"/batch", editor.token, bytes.NewReader(body), int64(len(body)))
	if res.StatusCode != 503 || !strings.Contains(string(out), "busy") {
		t.Fatalf("a second big body of the same account: %d %s", res.StatusCode, out)
	}
	e.expect(e.rotate(other, b, rotation{from: 1, wraps: []string{other.id}, items: items, ct: strings.Repeat("B", 200<<10)}), 200)

	pw.Write([]byte(`QUJD"}]}`))
	pw.Close()
	if st := <-first; st != 200 {
		t.Fatalf("the slow batch: %d", st)
	}
}

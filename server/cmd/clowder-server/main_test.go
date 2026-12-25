package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/api"
	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

type live struct {
	t     *testing.T
	base  string
	token string
	p     string
}

// startLive runs the real HTTP server (newHTTPServer) on a free port.
func startLive(t *testing.T, timeouts serverTimeouts) *live {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	srv := api.New(st, api.Config{Version: "test", SSEKeepalive: 50 * time.Millisecond})
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	hs := newHTTPServer(l.Addr().String(), srv.Handler(), timeouts)
	go hs.Serve(l)
	t.Cleanup(func() {
		srv.Shutdown()
		hs.Close()
		st.Close()
	})
	lv := &live{t: t, base: "http://" + l.Addr().String()}
	code, err := st.CreateSetupCode(context.Background(), "admin", false, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	b := func(n int) string { return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, n)) }
	reg := lv.call("POST", "/v1/auth/register", map[string]any{"username": "owner", "displayName": "O", "setupCode": code.Code,
		"kdf": map[string]any{"alg": "argon2id", "m": 65536, "t": 3, "p": 1}, "salt": b(16), "authHash": b(32),
		"recoveryHash": b(32), "wrappedAccountKey": b(60), "wrappedAccountKeyRecovery": b(60), "boxPub": b(32),
		"signPub": b(32), "privateKeysEnc": b(120), "deviceName": "t"}, 201)
	lv.token = reg["token"].(string)
	lv.p = lv.call("POST", "/v1/projects", map[string]any{"id": "00112233445566778899aabbccddeeff", "metaEnc": b(40), "wrappedKey": b(80), "keyBindingEnc": b(100)}, 201)["id"].(string)
	return lv
}

func (lv *live) call(method, path string, body any, want int) map[string]any {
	lv.t.Helper()
	raw, _ := json.Marshal(body)
	req, _ := http.NewRequest(method, lv.base+path, bytes.NewReader(raw))
	if lv.token != "" {
		req.Header.Set("Authorization", "Bearer "+lv.token)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		lv.t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	json.NewDecoder(res.Body).Decode(&out)
	if res.StatusCode != want {
		lv.t.Fatalf("%s %s: %d, want %d: %v", method, path, res.StatusCode, want, out)
	}
	return out
}

// slow sends body in pieces over the given time.
func (lv *live) slow(path string, body []byte, over time.Duration) (int, string) {
	lv.t.Helper()
	pr, pw := io.Pipe()
	go func() {
		parts := 10
		step := len(body) / parts
		for i := 0; i < parts; i++ {
			end := (i + 1) * step
			if i == parts-1 {
				end = len(body)
			}
			if _, err := pw.Write(body[i*step : end]); err != nil {
				return
			}
			time.Sleep(over / time.Duration(parts))
		}
		pw.Close()
	}()
	req, _ := http.NewRequest("POST", lv.base+path, pr)
	req.Header.Set("Authorization", "Bearer "+lv.token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err.Error()
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

// L9: responses have a write deadline; event streams are exempt.
func TestServerHasWriteTimeoutAndSSESurvivesIt(t *testing.T) {
	if d := defaultTimeouts().Write; d < 5*time.Minute {
		t.Fatalf("default WriteTimeout %v: a client that does not read holds a response forever", d)
	}
	timeouts := defaultTimeouts()
	timeouts.Write = time.Second
	lv := startLive(t, timeouts)
	req, _ := http.NewRequest("GET", lv.base+"/v1/events", nil)
	req.Header.Set("Authorization", "Bearer "+lv.token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	sc := bufio.NewScanner(res.Body)
	start := time.Now()
	for sc.Scan() {
		if time.Since(start) > 2500*time.Millisecond {
			return // still streaming well past the write timeout
		}
	}
	t.Fatalf("the event stream ended after %v", time.Since(start))
}

// L10: batch and rotate may take long to upload; elsewhere a slow body is a
// clean 408 that does not reveal internal addresses.
func TestSlowBodies(t *testing.T) {
	timeouts := defaultTimeouts()
	timeouts.Read = time.Second
	lv := startLive(t, timeouts)
	batch := []byte(`{"keyVersion":1,"ops":[{"op":"put","itemId":"slow","baseRevision":0,"ciphertext":"` + strings.Repeat("A", 4000) + `"}]}`)
	if st, body := lv.slow("/v1/projects/"+lv.p+"/batch", batch, 2500*time.Millisecond); st != 200 {
		t.Fatalf("slow batch: %d %s", st, body)
	}
	create := []byte(`{"metaEnc":"` + strings.Repeat("A", 4000) + `","wrappedKey":"` + strings.Repeat("B", 100) + `","keyBindingEnc":"` + strings.Repeat("C", 100) + `"}`)
	st, body := lv.slow("/v1/projects", create, 2500*time.Millisecond)
	if st != http.StatusRequestTimeout || !strings.Contains(body, "timeout") || strings.Contains(body, "127.0.0.1") {
		t.Fatalf("slow body elsewhere: %d %s", st, body)
	}
}

// R2-14: a batch whose body takes longer than the write timeout still gets
// its answer: the write deadline moves with the read deadline, or the
// revision is stored while the client sees the connection drop.
func TestSlowBodyGetsItsAnswer(t *testing.T) {
	timeouts := defaultTimeouts()
	timeouts.Read = 500 * time.Millisecond
	timeouts.Write = time.Second
	lv := startLive(t, timeouts)
	batch := []byte(`{"keyVersion":1,"ops":[{"op":"put","itemId":"slow","baseRevision":0,"ciphertext":"` + strings.Repeat("A", 4000) + `"}]}`)
	if st, body := lv.slow("/v1/projects/"+lv.p+"/batch", batch, 2500*time.Millisecond); st != 200 {
		t.Fatalf("slow batch: %d %s", st, body)
	}
}

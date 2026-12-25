package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

func TestInfo(t *testing.T) {
	st, err := store.Open(context.Background(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ts := httptest.NewServer(New(st, Config{Version: "9.9.9"}).Handler())
	defer ts.Close()

	res, err := http.Get(ts.URL + "/v1/info")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var body map[string]any
	json.NewDecoder(res.Body).Decode(&body)
	if res.StatusCode != 200 || body["name"] != "clowder-server" || body["version"] != "9.9.9" ||
		body["apiVersion"] != float64(1) || body["instanceId"] == "" {
		t.Fatalf("info: %d %v", res.StatusCode, body)
	}
	limits, ok := body["limits"].(map[string]any)
	if !ok || limits["maxItemBytes"] != float64(DefaultLimits.MaxItemBytes) ||
		limits["maxProjectBytes"] != float64(DefaultLimits.MaxProjectBytes) ||
		limits["maxBatchOps"] != float64(DefaultLimits.MaxBatchOps) ||
		limits["maxMetaBytes"] != float64(DefaultLimits.MaxMetaBytes) ||
		limits["maxStoredBytes"] != float64(DefaultLimits.MaxStoredBytes) {
		t.Fatalf("info limits: %v", body["limits"])
	}
	if res.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control %q", res.Header.Get("Cache-Control"))
	}
}

func TestBlobRoundTrip(t *testing.T) {
	var v struct{ B Blob }
	if err := json.Unmarshal([]byte(`{"B":"AQID_w"}`), &v); err != nil || string(v.B) != "\x01\x02\x03\xff" {
		t.Fatalf("decode: %v %x", err, v.B)
	}
	if err := json.Unmarshal([]byte(`{"B":"AQID/w=="}`), &v); err == nil {
		t.Fatal("standard base64 with padding must be rejected")
	}
	out, _ := json.Marshal(struct{ B Blob }{Blob{1, 2, 3, 255}})
	if string(out) != `{"B":"AQID_w"}` {
		t.Fatalf("encode: %s", out)
	}
}

package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"testing"

	"github.com/cipheroute/clowder-ssh/server/internal/api"
	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// doctor exits 1 when a check fails (here: no service on the port).
func TestDoctorFailsWhenTheServiceIsDown(t *testing.T) {
	dir := dataDir(t)
	t.Setenv("CLOWDER_S3_CONFIG", dir+"/none.env")
	if err := cmdDoctor([]string{"--data", dir, "--listen", "127.0.0.1:1", "--url", ""}); !errors.Is(err, errUnhealthy) {
		t.Fatalf("doctor with the service down: %v", err)
	}
	if free, err := freeSpace(dir); err != nil || free == 0 {
		t.Fatalf("freeSpace: %d %v", free, err)
	}
}

func TestDoctorJSONOutput(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.Backup(context.Background(), filepath.Join(dir, store.BackupDir), "clowder", 14); err != nil {
		t.Fatal(err)
	}
	srv := api.New(st, api.Config{Version: version})
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	hs := newHTTPServer(ln.Addr().String(), srv.Handler(), defaultTimeouts())
	go hs.Serve(ln)
	t.Cleanup(func() {
		srv.Shutdown()
		hs.Close()
		st.Close()
	})
	t.Setenv("CLOWDER_S3_CONFIG", filepath.Join(dir, "none.env"))

	// Healthy server with ufw ok.
	out, err := captureStdout(t, func() error {
		return cmdDoctor([]string{"--json", "--data", dir, "--listen", ln.Addr().String(), "--url", "", "--ufw", "ok"})
	})
	if err != nil {
		t.Fatalf("healthy doctor --json: %v\n%s", err, out)
	}
	var rep doctorReportJSON
	if err := json.Unmarshal([]byte(out), &rep); err != nil {
		t.Fatalf("invalid JSON: %v\n%s", err, out)
	}
	if !rep.Installed || !rep.Healthy || !rep.SetupCodeReady || rep.Version != version || rep.Listen != ln.Addr().String() {
		t.Fatalf("unexpected healthy report: %+v", rep)
	}
	if rep.Summary.Fail != 0 || len(rep.Checks) == 0 {
		t.Fatalf("unexpected summary/checks: %+v", rep)
	}

	// Unhealthy server (service down): returns silent errUnhealthy and still emits valid JSON.
	out, err = captureStdout(t, func() error {
		return cmdDoctor([]string{"--json", "--data", dir, "--listen", "127.0.0.1:1", "--url", "https://203-0-113-10.sslip.io", "--ufw", "missing:443/tcp"})
	})
	var se *silentExitError
	if !errors.Is(err, errUnhealthy) || !errors.As(err, &se) {
		t.Fatalf("unhealthy doctor --json err = %v, want silent errUnhealthy", err)
	}
	rep = doctorReportJSON{}
	if err := json.Unmarshal([]byte(out), &rep); err != nil {
		t.Fatalf("invalid JSON on unhealthy: %v\n%s", err, out)
	}
	if !rep.Installed || rep.Healthy || rep.SetupCodeReady || rep.Domain != "203-0-113-10.sslip.io" || rep.Summary.Fail == 0 {
		t.Fatalf("unexpected unhealthy report: %+v", rep)
	}
	foundUFW := false
	for _, ch := range rep.Checks {
		if ch.Check == "ufw" && ch.Level == "fail" {
			foundUFW = true
		}
	}
	if !foundUFW {
		t.Fatalf("missing ufw fail check in %+v", rep.Checks)
	}

	// Empty dir (not installed): installed=false, healthy=false, valid JSON.
	empty := t.TempDir()
	out, err = captureStdout(t, func() error {
		return cmdDoctor([]string{"--json", "--data", empty, "--listen", "127.0.0.1:1", "--url", ""})
	})
	if !errors.Is(err, errUnhealthy) {
		t.Fatalf("empty dir doctor --json err = %v, want errUnhealthy", err)
	}
	rep = doctorReportJSON{}
	if err := json.Unmarshal([]byte(out), &rep); err != nil {
		t.Fatalf("invalid JSON on empty dir: %v\n%s", err, out)
	}
	if rep.Installed || rep.Healthy || rep.SetupCodeReady {
		t.Fatalf("empty dir report: %+v", rep)
	}
	_ = os.Stat
}

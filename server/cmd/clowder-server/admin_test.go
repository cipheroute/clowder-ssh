package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/api"
	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// L13: flags may come before or after the name.
func TestUsersArgsInAnyOrder(t *testing.T) {
	for _, args := range [][]string{{"bob", "--off"}, {"--off", "bob"}} {
		o, name, err := parseUsersArgs("allow-create", args)
		if err != nil || !o.off || name != "bob" {
			t.Fatalf("%v: off=%v name=%q err=%v", args, o.off, name, err)
		}
	}
	o, name, err := parseUsersArgs("disable", []string{"bob", "--data", "/tmp/T", "--force"})
	if err != nil || o.data != "/tmp/T" || !o.force || name != "bob" {
		t.Fatalf("data/force after the name: %+v %q %v", o, name, err)
	}
	if _, _, err := parseUsersArgs("disable", []string{"bob", "alice"}); err == nil {
		t.Fatal("two names must be an error")
	}
}

func dataDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	st.Close()
	return dir
}

func codes(t *testing.T, dir string) (total int, roles []string) {
	t.Helper()
	st, err := store.Open(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	rows, err := st.DB.Query(`SELECT server_role FROM setup_codes`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var r string
		rows.Scan(&r)
		roles = append(roles, r)
	}
	return len(roles), roles
}

// L14: --out never overwrites an existing file (whose mode would be kept)
// and never leaves a code nobody saw.
func TestSetupCodeOutIsExclusive(t *testing.T) {
	dir := dataDir(t)
	existing := filepath.Join(t.TempDir(), "code.txt")
	os.WriteFile(existing, []byte("old\n"), 0o644)
	if err := cmdSetupCode([]string{"--data", dir, "--role", "admin", "--out", existing}); err == nil {
		t.Fatal("setup-code overwrote an existing file")
	}
	if b, _ := os.ReadFile(existing); string(b) != "old\n" {
		t.Fatalf("existing file changed: %q", b)
	}
	if n, _ := codes(t, dir); n != 0 {
		t.Fatalf("a refused --out left %d codes", n)
	}
	fresh := filepath.Join(t.TempDir(), "new.txt")
	if err := cmdSetupCode([]string{"--data", dir, "--role", "admin", "--out", fresh}); err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(fresh); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("new file: %v %v", fi, err)
	}
}

// L22: setup-code without --role gives a plain account; an admin code must
// be asked for.
func TestSetupCodeDefaultsToUser(t *testing.T) {
	dir := dataDir(t)
	out := filepath.Join(t.TempDir(), "c.txt")
	if err := cmdSetupCode([]string{"--data", dir, "--out", out}); err != nil {
		t.Fatal(err)
	}
	if _, roles := codes(t, dir); len(roles) != 1 || roles[0] != "user" {
		t.Fatalf("default role: %v", roles)
	}
	if !strings.Contains(usage, "set-role") {
		t.Fatal("usage does not mention users set-role")
	}
}

// captureStdout runs fn with os.Stdout going to a pipe and returns what it printed.
func captureStdout(t *testing.T, fn func() error) (string, error) {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	saved := os.Stdout
	os.Stdout = w
	out := make(chan string)
	go func() {
		b, _ := io.ReadAll(r)
		out <- string(b)
	}()
	ferr := fn()
	os.Stdout = saved
	w.Close()
	return <-out, ferr
}

func addAccount(t *testing.T, dir, id string) {
	t.Helper()
	st, err := store.Open(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := st.DB.Exec(`INSERT INTO accounts(id, username, display_name, server_role, can_create_projects, kdf, salt, auth_verifier,
		recovery_verifier, wrapped_account_key_pw, wrapped_account_key_recovery, box_pub, sign_pub, private_keys_enc, created_at)
		VALUES (?, ?, ?, 'user', 0, '{}', x'00', x'01', x'02', x'03', x'04', x'05', x'06', x'07', 1)`, id, id, id); err != nil {
		t.Fatal(err)
	}
}

// R2-6: restore says the revocations made after the snapshot were kept only
// when it could carry them (the same server); on a new server it warns.
func TestRestoreSaysWhetherRevocationsWereKept(t *testing.T) {
	old := dataDir(t)
	addAccount(t, old, "alice")
	st, err := store.Open(context.Background(), old)
	if err != nil {
		t.Fatal(err)
	}
	backup, err := st.Backup(context.Background(), filepath.Join(old, store.BackupDir), "clowder", 0)
	st.Close()
	if err != nil {
		t.Fatal(err)
	}

	fresh := dataDir(t)
	addAccount(t, fresh, "bob")
	out, err := captureStdout(t, func() error { return cmdRestore([]string{"--data", fresh, backup}) })
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out, "сохранены") || !strings.Contains(out, "не перенесены") {
		t.Fatalf("restore on a new server:\n%s", out)
	}

	out, err = captureStdout(t, func() error { return cmdRestore([]string{"--data", old, backup}) })
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "сохранены") || strings.Contains(out, "не перенесены") {
		t.Fatalf("restore on the same server:\n%s", out)
	}
}

func TestStatusJSONOutput(t *testing.T) {
	// Missing database: installed=false, valid JSON, silent exit error.
	empty := t.TempDir()
	out, err := captureStdout(t, func() error {
		return cmdStatus([]string{"--json", "--data", empty, "--listen", "127.0.0.1:1", "--url", "https://clowder.example.com"})
	})
	var se *silentExitError
	if !errors.Is(err, store.ErrNoDatabase) || !errors.As(err, &se) {
		t.Fatalf("empty status --json err = %v, want silent ErrNoDatabase", err)
	}
	var rep statusReportJSON
	if err := json.Unmarshal([]byte(out), &rep); err != nil {
		t.Fatalf("invalid JSON: %v\n%s", err, out)
	}
	if rep.Installed || rep.Healthy || rep.SetupCodeReady || rep.Domain != "clowder.example.com" || rep.Error == "" {
		t.Fatalf("empty status report: %+v", rep)
	}

	// Live server with an active setup code.
	dir := t.TempDir()
	st, err := store.Open(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateSetupCode(context.Background(), "admin", true, time.Hour); err != nil {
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

	out, err = captureStdout(t, func() error {
		return cmdStatus([]string{"--json", "--data", dir, "--listen", ln.Addr().String(), "--url", "https://203-0-113-10.sslip.io"})
	})
	if err != nil {
		t.Fatalf("live status --json: %v\n%s", err, out)
	}
	rep = statusReportJSON{}
	if err := json.Unmarshal([]byte(out), &rep); err != nil {
		t.Fatalf("invalid JSON: %v\n%s", err, out)
	}
	if !rep.Installed || !rep.Healthy || !rep.SetupCodeReady || rep.Domain != "203-0-113-10.sslip.io" ||
		rep.Listen != ln.Addr().String() || rep.ActiveSetupCodes != 1 || rep.SchemaVersion != store.SchemaVersion() {
		t.Fatalf("live status report: %+v", rep)
	}

	// Same DB with stopped/unreachable listen port -> healthy=false, setupCodeReady=false, exit 0.
	out, err = captureStdout(t, func() error {
		return cmdStatus([]string{"--json", "--data", dir, "--listen", "127.0.0.1:1", "--url", "https://203-0-113-10.sslip.io"})
	})
	if err != nil {
		t.Fatalf("stopped status --json: %v\n%s", err, out)
	}
	rep = statusReportJSON{}
	if err := json.Unmarshal([]byte(out), &rep); err != nil {
		t.Fatalf("invalid JSON: %v\n%s", err, out)
	}
	if !rep.Installed || rep.Healthy || rep.SetupCodeReady {
		t.Fatalf("stopped status report: %+v", rep)
	}
}

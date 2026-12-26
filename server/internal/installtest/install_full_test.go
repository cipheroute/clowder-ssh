package installtest

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// L15: a bad email is refused before anything changes.
func TestInstallRefusesBadEmailBeforeChanges(t *testing.T) {
	es := newEmptySandbox(t)
	out, code := es.install(nil, es.installArgs("--email", "me @example.com")...)
	if code == 0 {
		t.Fatalf("install accepted a bad email:\n%s", out)
	}
	if exists(es.path("opt/clowder/bin/clowder-server")) || exists(es.path("etc/caddy/Caddyfile")) {
		t.Fatalf("a refused install changed the system:\n%s", out)
	}
}

// L15: a Caddyfile that does not validate never replaces the live one, and
// a failed install can be run again to the end.
func TestInstallCaddyValidationAndRerun(t *testing.T) {
	es := newEmptySandbox(t)
	os.WriteFile(es.path("etc/caddy/Caddyfile"), []byte(packageCaddyfile), 0o644)
	out, code := es.install([]string{"FAKE_CADDY_INVALID=1"}, es.installArgs()...)
	if code == 0 {
		t.Fatalf("install went on after caddy validate failed:\n%s", out)
	}
	if got := es.read("etc/caddy/Caddyfile"); got != packageCaddyfile {
		t.Fatalf("the live Caddyfile was replaced by an invalid one:\n%s", got)
	}
	out, code = es.install(nil, es.installArgs()...)
	if code != 0 {
		t.Fatalf("install after a failed install: exit %d\n%s", code, out)
	}
	if !strings.Contains(es.read("etc/caddy/Caddyfile"), es.domain+" {") {
		t.Fatalf("Caddyfile after the rerun:\n%s", es.read("etc/caddy/Caddyfile"))
	}
	if !exists(es.path("root-setup-code.txt")) {
		t.Fatal("the rerun did not issue the setup code")
	}
	es.waitUp()
}

// L16: someone else's Caddy sites survive; Clowder is added by import and
// uninstall removes exactly that.
func TestInstallKeepsForeignCaddySites(t *testing.T) {
	es := newEmptySandbox(t)
	foreign := "other.example.org {\n\treverse_proxy 127.0.0.1:9000\n}\n"
	os.WriteFile(es.path("etc/caddy/Caddyfile"), []byte(foreign), 0o644)
	out, code := es.install(nil, es.installArgs("--email", "ops@example.com")...)
	if code != 0 {
		t.Fatalf("install: exit %d\n%s", code, out)
	}
	caddyfile := es.read("etc/caddy/Caddyfile")
	if !strings.HasPrefix(caddyfile, foreign) || strings.Count(caddyfile, "import clowder.caddy") != 1 {
		t.Fatalf("Caddyfile after install:\n%s", caddyfile)
	}
	site := es.read("etc/caddy/clowder.caddy")
	if !strings.Contains(site, es.domain+" {") || !strings.Contains(site, "tls ops@example.com") {
		t.Fatalf("clowder.caddy:\n%s", site)
	}
	out, code = es.install(nil, "uninstall")
	if code != 0 {
		t.Fatalf("uninstall: exit %d\n%s", code, out)
	}
	if got := es.read("etc/caddy/Caddyfile"); got != foreign {
		t.Fatalf("Caddyfile after uninstall:\n%q", got)
	}
	if exists(es.path("etc/caddy/clowder.caddy")) {
		t.Fatal("clowder.caddy left after uninstall")
	}
}

// L28: Caddy from its own repository gets security updates too.
func TestInstallEnablesUnattendedUpgradesForCaddy(t *testing.T) {
	es := newEmptySandbox(t)
	out, code := es.install(nil, es.installArgs()...)
	if code != 0 {
		t.Fatalf("install: exit %d\n%s", code, out)
	}
	if !strings.Contains(es.read("etc/apt/apt.conf.d/51clowder-unattended"), `"origin=cloudsmith/caddy/stable"`) {
		t.Fatalf("51clowder-unattended:\n%s", es.read("etc/apt/apt.conf.d/51clowder-unattended"))
	}
	if !strings.Contains(es.read("etc/apt/apt.conf.d/20auto-upgrades"), `APT::Periodic::Unattended-Upgrade "1"`) {
		t.Fatal("20auto-upgrades missing")
	}
	if !strings.Contains(es.read("run/systemctl.log"), "apt-daily-upgrade.timer") {
		t.Fatal("the apt timers were not enabled")
	}
	es.install(nil, "uninstall")
	if exists(es.path("etc/apt/apt.conf.d/51clowder-unattended")) {
		t.Fatal("uninstall left 51clowder-unattended")
	}
}

// L19: a release from a URL is run only after its hash matches one given
// through an independent channel (--sha256); the host alone is not trusted.
func TestReleaseURLNeedsIndependentHash(t *testing.T) {
	sb := newSandbox(t)
	marker := filepath.Join(sb.root, "release-ran")
	fake := []byte("#!/bin/sh\ntouch " + marker + "\necho 9.9.9\n[ \"$1\" = version ] || exit 1\n")
	sum := sha256.Sum256(fake)
	sums := hex.EncodeToString(sum[:]) + "  clowder-server-linux-amd64\n"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch filepath.Base(r.URL.Path) {
		case "clowder-server-linux-amd64":
			w.Write(fake)
		case "SHA256SUMS":
			w.Write([]byte(sums))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	env := []string{"CLOWDER_INSTALL_RELEASE_PROTO==http"}

	if out, code := sb.install(env, "update", "--release-url", srv.URL); code == 0 || exists(marker) {
		t.Fatalf("a release without --sha256 was run (exit %d):\n%s", code, out)
	}
	if out, code := sb.install(env, "update", "--release-url", srv.URL, "--sha256", strings.Repeat("0", 64)); code == 0 || exists(marker) {
		t.Fatalf("a release with a wrong --sha256 was run (exit %d):\n%s", code, out)
	}
	out, _ := sb.install(env, "update", "--release-url", srv.URL, "--sha256", hex.EncodeToString(sum[:]))
	if !exists(marker) || !strings.Contains(out, "clowder-server 9.9.9") {
		t.Fatalf("a release with the right --sha256 was not accepted:\n%s", out)
	}
}

// Automated SSH deployment: --domain-auto-sslip converts public IPv4 to
// <ip-with-dashes>.sslip.io, runs non-interactively, emits ordered
// [CLOWDER_STEP:...] markers, and keeps the setup code out of stdout when
// --setup-code-file is used.
func TestInstallAutoSslipAndProgressMarkers(t *testing.T) {
	es := newEmptySandbox(t)
	codePath := es.path("root-setup-code.txt")
	out, code := es.install(
		[]string{"CLOWDER_INSTALL_PUBLIC_IP=203.0.113.10"},
		"install", "--domain-auto-sslip", "--non-interactive",
		"--binary", es.v011,
		"--setup-code-file", codePath,
	)
	if code != 0 {
		t.Fatalf("install --domain-auto-sslip: exit %d\n%s", code, out)
	}
	wantDomain := "203-0-113-10.sslip.io"
	if !strings.Contains(es.read("etc/caddy/Caddyfile"), wantDomain+" {") {
		t.Fatalf("Caddyfile missing auto-sslip domain %s:\n%s", wantDomain, es.read("etc/caddy/Caddyfile"))
	}
	if !strings.Contains(es.read("etc/clowder/install.state"), "domain="+wantDomain+"\n") {
		t.Fatalf("install.state:\n%s", es.read("etc/clowder/install.state"))
	}
	if !strings.Contains(es.read("etc/clowder/server.env"), "CLOWDER_URL=https://"+wantDomain+"\n") {
		t.Fatalf("server.env:\n%s", es.read("etc/clowder/server.env"))
	}
	// Structured progress markers appear in strict order.
	markers := []string{
		"[CLOWDER_STEP:preflight]",
		"[CLOWDER_STEP:install]",
		"[CLOWDER_STEP:https]",
		"[CLOWDER_STEP:ready]",
	}
	prev := -1
	for _, m := range markers {
		idx := strings.Index(out, m)
		if idx < 0 || idx <= prev {
			t.Fatalf("marker %s missing or out of order (prev=%d, idx=%d):\n%s", m, prev, idx, out)
		}
		prev = idx
	}
	// Setup code is in the 0600 file and NEVER leaked to stdout.
	fi, err := os.Stat(codePath)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("setup code file: %v %v", fi, err)
	}
	secret := strings.TrimSpace(es.read("root-setup-code.txt"))
	if !strings.HasPrefix(secret, "clowder:setup:1:") {
		t.Fatalf("setup code format: %q", secret)
	}
	if strings.Contains(out, secret) {
		t.Fatalf("setup code leaked into stdout:\n%s", out)
	}
	es.waitUp()
}

// --domain-auto-sslip rejects private/loopback/CGNAT IPs and conflicting
// --domain before making any filesystem changes.
func TestInstallAutoSslipRejectsPrivateIPsAndConflict(t *testing.T) {
	for _, badIP := range []string{"127.0.0.1", "10.0.0.5", "172.16.0.1", "192.168.1.20", "100.64.0.1", "0.0.0.0", "224.0.0.1", "999.1.1.1", "not-an-ip"} {
		es := newEmptySandbox(t)
		out, code := es.install(
			[]string{"CLOWDER_INSTALL_PUBLIC_IP=" + badIP},
			"install", "--domain-auto-sslip", "--non-interactive",
			"--binary", es.v011,
		)
		if code == 0 {
			t.Fatalf("bad IP %s accepted:\n%s", badIP, out)
		}
		if exists(es.path("opt/clowder/bin/clowder-server")) || exists(es.path("etc/caddy/Caddyfile")) {
			t.Fatalf("rejected IP %s modified system:\n%s", badIP, out)
		}
	}
	// Both --domain and --domain-auto-sslip together must be refused.
	es := newEmptySandbox(t)
	out, code := es.install(
		[]string{"CLOWDER_INSTALL_PUBLIC_IP=203.0.113.10"},
		"install", "--domain", "clowder.test", "--domain-auto-sslip", "--binary", es.v011,
	)
	if code == 0 || exists(es.path("opt/clowder/bin/clowder-server")) {
		t.Fatalf("conflicting --domain + --domain-auto-sslip accepted (exit %d):\n%s", code, out)
	}
}

// Machine-readable JSON output for install.sh status --json and doctor --json
// before install, while running, and when stopped.
func TestInstallStatusAndDoctorJSON(t *testing.T) {
	es := newEmptySandbox(t)

	// Before install: status --json exits 0 with installed=false; doctor --json exits 1 with installed=false.
	out, code := es.install(nil, "status", "--json")
	if code != 0 {
		t.Fatalf("status --json before install: exit %d\n%s", code, out)
	}
	var st struct {
		Installed         bool   `json:"installed"`
		InstallIncomplete bool   `json:"installIncomplete"`
		Version           string `json:"version"`
		Domain            string `json:"domain"`
		URL               string `json:"url"`
		Listen            string `json:"listen"`
		Healthy           bool   `json:"healthy"`
		LocalHealthy      bool   `json:"localHealthy"`
		HTTPSHealthy      bool   `json:"httpsHealthy"`
		ServiceActive     bool   `json:"serviceActive"`
		CaddyActive       bool   `json:"caddyActive"`
		SetupCodeReady    bool   `json:"setupCodeReady"`
	}
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatalf("invalid status --json before install: %v\n%s", err, out)
	}
	if st.Installed || st.Healthy || st.SetupCodeReady || st.Version != "" {
		t.Fatalf("unexpected pre-install status: %+v", st)
	}

	out, code = es.install(nil, "doctor", "--json")
	if code != 1 {
		t.Fatalf("doctor --json before install: exit %d, want 1\n%s", code, out)
	}
	var doc struct {
		Installed      bool   `json:"installed"`
		Version        string `json:"version"`
		Domain         string `json:"domain"`
		URL            string `json:"url"`
		Listen         string `json:"listen"`
		Healthy        bool   `json:"healthy"`
		SetupCodeReady bool   `json:"setupCodeReady"`
		Summary        struct {
			OK   int `json:"ok"`
			Warn int `json:"warn"`
			Fail int `json:"fail"`
			Skip int `json:"skip"`
		} `json:"summary"`
		Checks []struct {
			Check   string `json:"check"`
			Level   string `json:"level"`
			Message string `json:"message"`
		} `json:"checks"`
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatalf("invalid doctor --json before install: %v\n%s", err, out)
	}
	if doc.Installed || doc.Healthy || doc.SetupCodeReady || doc.Summary.Fail == 0 {
		t.Fatalf("unexpected pre-install doctor: %+v", doc)
	}

	// Install using --domain-auto-sslip.
	out, code = es.install(
		[]string{"CLOWDER_INSTALL_PUBLIC_IP=203.0.113.10"},
		"install", "--domain-auto-sslip", "--non-interactive",
		"--binary", es.v011,
		"--setup-code-file", es.path("root-setup-code.txt"),
	)
	if code != 0 {
		t.Fatalf("install failed: exit %d\n%s", code, out)
	}
	es.waitUp()

	// After install (service running): status --json reports installed=true, healthy=true, setupCodeReady=true.
	out, code = es.install(nil, "status", "--json")
	if code != 0 {
		t.Fatalf("status --json after install: exit %d\n%s", code, out)
	}
	st = struct {
		Installed         bool   `json:"installed"`
		InstallIncomplete bool   `json:"installIncomplete"`
		Version           string `json:"version"`
		Domain            string `json:"domain"`
		URL               string `json:"url"`
		Listen            string `json:"listen"`
		Healthy           bool   `json:"healthy"`
		LocalHealthy      bool   `json:"localHealthy"`
		HTTPSHealthy      bool   `json:"httpsHealthy"`
		ServiceActive     bool   `json:"serviceActive"`
		CaddyActive       bool   `json:"caddyActive"`
		SetupCodeReady    bool   `json:"setupCodeReady"`
	}{}
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatalf("invalid status --json after install: %v\n%s", err, out)
	}
	if !st.Installed || st.InstallIncomplete || st.Version != "0.1.1" || st.Domain != "203-0-113-10.sslip.io" ||
		st.URL != "https://203-0-113-10.sslip.io" || st.Listen != es.listen || !st.Healthy || !st.LocalHealthy ||
		!st.ServiceActive || !st.SetupCodeReady {
		t.Fatalf("unexpected post-install status: %+v", st)
	}

	// install.sh doctor --json outputs pure valid JSON (no localized plain-text lines) including ufw check.
	out, _ = es.install(nil, "doctor", "--json")
	doc = struct {
		Installed      bool   `json:"installed"`
		Version        string `json:"version"`
		Domain         string `json:"domain"`
		URL            string `json:"url"`
		Listen         string `json:"listen"`
		Healthy        bool   `json:"healthy"`
		SetupCodeReady bool   `json:"setupCodeReady"`
		Summary        struct {
			OK   int `json:"ok"`
			Warn int `json:"warn"`
			Fail int `json:"fail"`
			Skip int `json:"skip"`
		} `json:"summary"`
		Checks []struct {
			Check   string `json:"check"`
			Level   string `json:"level"`
			Message string `json:"message"`
		} `json:"checks"`
	}{}
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatalf("install.sh doctor --json produced non-JSON output: %v\n%s", err, out)
	}
	if !doc.Installed || doc.Version != "0.1.1" || doc.Domain != "203-0-113-10.sslip.io" || doc.Listen != es.listen || !doc.SetupCodeReady {
		t.Fatalf("unexpected doctor --json report: %+v", doc)
	}
	hasUFW := false
	for _, ch := range doc.Checks {
		if ch.Check == "ufw" {
			hasUFW = true
		}
	}
	if !hasUFW {
		t.Fatalf("doctor --json missing ufw check: %+v", doc.Checks)
	}

	// After stopping service: status --json still exits 0 with installed=true, healthy=false, setupCodeReady=false.
	es.systemctl("stop", "clowder-server")
	out, code = es.install(nil, "status", "--json")
	if code != 0 {
		t.Fatalf("status --json when stopped: exit %d\n%s", code, out)
	}
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatalf("invalid status --json when stopped: %v\n%s", err, out)
	}
	if !st.Installed || st.Healthy || st.LocalHealthy || st.ServiceActive || st.SetupCodeReady {
		t.Fatalf("unexpected stopped status: %+v", st)
	}
}

// UFW doctor accepts 80/443 without /tcp suffix and http/https service names,
// and non-JSON status reads CLOWDER_LISTEN from server.env instead of default :8787.
func TestDoctorUFWRulesAndPlainStatusListen(t *testing.T) {
	es := newEmptySandbox(t)
	// Avoid hanging on external TLS probes during plain `install.sh status`.
	if err := os.WriteFile(es.path("stubs/openssl"), []byte("#!/bin/bash\n[[ \"${1:-}\" == s_client ]] && exit 1\nexec /usr/bin/openssl \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	out, code := es.install(nil, es.installArgs()...)
	if code != 0 {
		t.Fatalf("install failed: exit %d\n%s", code, out)
	}
	es.waitUp()

	// Non-JSON status reads CLOWDER_LISTEN from server.env even when CLOWDER_INSTALL_LISTEN is unset.
	statusOut, statusCode := es.install([]string{"CLOWDER_INSTALL_LISTEN=127.0.0.1:8787"}, "status")
	if statusCode != 0 {
		t.Fatalf("plain status failed: exit %d\n%s", statusCode, statusOut)
	}
	if !strings.Contains(statusOut, `"name":"clowder-server"`) || strings.Contains(statusOut, "локально:      не отвечает") {
		t.Fatalf("plain status did not probe CLOWDER_LISTEN from server.env:\n%s", statusOut)
	}

	writeUFW := func(body string) {
		t.Helper()
		script := "#!/bin/bash\n[[ \"${1:-}\" == status ]] && cat <<'EOF'\n" + body + "\nEOF\nexit 0\n"
		if err := os.WriteFile(es.path("stubs/ufw"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	for _, tc := range []struct {
		name   string
		output string
		wantOK bool
	}{
		{"bare_ports", "Status: active\n80                         ALLOW       Anywhere\n443                        ALLOW       Anywhere", true},
		{"http_https", "Status: active\nhttp                       ALLOW       Anywhere\nhttps                      ALLOW       Anywhere", true},
		{"tcp_ports", "Status: active\n80/tcp                     ALLOW       Anywhere\n443/tcp                    ALLOW       Anywhere", true},
		{"missing_443", "Status: active\n80                         ALLOW       Anywhere\n8080                       ALLOW       Anywhere", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			writeUFW(tc.output)
			docOut, _ := es.install(nil, "doctor", "--json")
			var doc struct {
				Checks []struct {
					Check   string `json:"check"`
					Level   string `json:"level"`
					Message string `json:"message"`
				} `json:"checks"`
			}
			if err := json.Unmarshal([]byte(docOut), &doc); err != nil {
				t.Fatalf("doctor --json parse: %v\n%s", err, docOut)
			}
			found := ""
			for _, ch := range doc.Checks {
				if ch.Check == "ufw" {
					found = ch.Level
				}
			}
			wantLevel := "fail"
			if tc.wantOK {
				wantLevel = "ok"
			}
			if found != wantLevel {
				t.Fatalf("ufw check level = %q, want %q (checks=%+v)", found, wantLevel, doc.Checks)
			}
		})
	}
}

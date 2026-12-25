package doctor

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/s3"
	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// world is a healthy server: a database, a fresh backup, the service and
// HTTPS answering with the same instance, a certificate with 60 days left.
type world struct {
	t       *testing.T
	env     Env
	data    string
	info    map[string]any
	expires time.Time
}

func newWorld(t *testing.T) *world {
	t.Helper()
	w := &world{t: t, data: t.TempDir(), expires: time.Now().Add(60 * 24 * time.Hour)}
	st, err := store.Open(context.Background(), w.data)
	if err != nil {
		t.Fatal(err)
	}
	id, _ := st.InstanceID(context.Background())
	if _, err := st.Backup(context.Background(), filepath.Join(w.data, store.BackupDir), "clowder", 14); err != nil {
		t.Fatal(err)
	}
	st.Close()
	// As install.sh leaves them (the service runs with umask 077).
	os.Chmod(w.data, 0o700)
	files, _ := filepath.Glob(filepath.Join(w.data, store.DBFileName+"*"))
	for _, f := range files {
		os.Chmod(f, 0o600)
	}
	w.info = map[string]any{"version": "0.2.3", "instanceId": id}
	infoHandler := http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		json.NewEncoder(rw).Encode(w.info)
	})
	local := httptest.NewServer(infoHandler)
	t.Cleanup(local.Close)

	// HTTPS with a certificate whose end the test chooses: a test CA signs
	// a fresh one for each connection.
	caKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	caTmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{Organization: []string{"Test"}, CommonName: "Test CA"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(365 * 24 * time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	caDER, _ := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	ca, _ := x509.ParseCertificate(caDER)
	pool := x509.NewCertPool()
	pool.AddCert(ca)
	leafKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	public := httptest.NewUnstartedServer(infoHandler)
	// GetConfigForClient, not GetCertificate: without SNI (an IP address)
	// Go would serve httptest's own certificate.
	public.TLS = &tls.Config{GetConfigForClient: func(*tls.ClientHelloInfo) (*tls.Config, error) {
		tmpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: "127.0.0.1"},
			NotBefore: time.Now().Add(-time.Hour), NotAfter: w.expires, IPAddresses: []net.IP{net.ParseIP("127.0.0.1")},
			ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, KeyUsage: x509.KeyUsageDigitalSignature}
		der, err := x509.CreateCertificate(rand.Reader, tmpl, ca, &leafKey.PublicKey, caKey)
		if err != nil {
			return nil, err
		}
		return &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: leafKey}}}, nil
	}}
	public.StartTLS()
	t.Cleanup(public.Close)
	plain := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		http.Redirect(rw, r, "https://example/", http.StatusPermanentRedirect)
	}))
	t.Cleanup(plain.Close)

	w.env = Env{
		Version:   "0.2.3",
		KeyLine:   "519ec61eb76c40bf45603bfd590ede3fca0e8cf60dc05914e6acabab6ffdfcff",
		DataDir:   w.data,
		Listen:    strings.TrimPrefix(local.URL, "http://"),
		URL:       public.URL,
		PlainURL:  plain.URL,
		S3Config:  filepath.Join(t.TempDir(), "s3.env"),
		AptConf:   t.TempDir(),
		HTTP:      &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool}, DisableKeepAlives: true}},
		Now:       time.Now,
		FreeSpace: func(string) (uint64, error) { return 50 << 30, nil },
	}
	os.WriteFile(filepath.Join(w.env.AptConf, "51clowder-unattended"), []byte("x"), 0o644)
	os.WriteFile(filepath.Join(w.env.AptConf, "20auto-upgrades"), []byte("APT::Periodic::Update-Package-Lists \"1\";\nAPT::Periodic::Unattended-Upgrade \"1\";\n"), 0o644)
	return w
}

func (w *world) run() map[string]Result {
	w.t.Helper()
	out := map[string]Result{}
	for _, r := range Run(context.Background(), w.env) {
		out[r.Check] = r
	}
	return out
}

func (w *world) expect(check string, level Level, contains string) {
	w.t.Helper()
	r, ok := w.run()[check]
	if !ok {
		w.t.Fatalf("no %q check", check)
	}
	if r.Level != level || !strings.Contains(r.Message, contains) {
		w.t.Fatalf("%s: %v %q, want %v containing %q", check, r.Level, r.Message, level, contains)
	}
}

func TestHealthyServer(t *testing.T) {
	w := newWorld(t)
	results := Run(context.Background(), w.env)
	for _, r := range results {
		if r.Level == Fail || r.Level == Warn {
			t.Errorf("%s: %v %s", r.Check, r.Level, r.Message)
		}
	}
	if !Healthy(results) {
		t.Fatal("Healthy is false")
	}
	w.expect("сертификат", OK, "через 59")
	w.expect("S3", Skip, "не настроена")
}

func TestCertificateEnds(t *testing.T) {
	w := newWorld(t)
	w.expires = time.Now().Add(10 * 24 * time.Hour)
	w.expect("сертификат", Warn, "через 9")
	w.expires = time.Now().Add(2 * 24 * time.Hour)
	w.expect("сертификат", Fail, "через 1")
}

func TestOtherServerBehindTheDomain(t *testing.T) {
	w := newWorld(t)
	w.info["instanceId"] = "someone-else"
	w.expect("https", Fail, "другой")
}

func TestServiceRunsOtherVersion(t *testing.T) {
	w := newWorld(t)
	w.info["version"] = "0.2.2"
	w.expect("служба", Warn, "0.2.2")
}

func TestServiceDown(t *testing.T) {
	w := newWorld(t)
	w.env.Listen = "127.0.0.1:1"
	w.expect("служба", Fail, "не отвечает")
	if Healthy(Run(context.Background(), w.env)) {
		t.Fatal("Healthy with the service down")
	}
}

func TestPort80(t *testing.T) {
	w := newWorld(t)
	w.env.PlainURL = "http://127.0.0.1:1/"
	w.expect("порт 80", Warn, "не отвечает")
}

func TestBackupAge(t *testing.T) {
	w := newWorld(t)
	files, _ := filepath.Glob(filepath.Join(w.data, store.BackupDir, "clowder-*.db"))
	old := time.Now().Add(-30 * time.Hour)
	os.Chtimes(files[0], old, old)
	w.expect("бэкап", Warn, "30 ч")
	old = time.Now().Add(-80 * time.Hour)
	os.Chtimes(files[0], old, old)
	w.expect("бэкап", Fail, "80 ч")
	os.Remove(files[0])
	w.expect("бэкап", Warn, "нет")
}

func TestDiskSpace(t *testing.T) {
	w := newWorld(t)
	w.env.FreeSpace = func(string) (uint64, error) { return 512 << 20, nil }
	w.expect("место", Warn, "512")
	w.env.FreeSpace = func(string) (uint64, error) { return 10 << 10, nil }
	w.expect("место", Fail, "меньше базы")
}

func TestDatabaseAndPermissions(t *testing.T) {
	w := newWorld(t)
	w.expect("база", OK, "схема")
	os.Chmod(w.data, 0o755)
	w.expect("права", Warn, "0755")
	os.Chmod(w.data, 0o700)
	os.Chmod(filepath.Join(w.data, store.DBFileName), 0o644)
	w.expect("права", Warn, "0644")
}

func writeS3(t *testing.T, w *world, mode os.FileMode) {
	t.Helper()
	os.WriteFile(w.env.S3Config, []byte("CLOWDER_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com\nCLOWDER_S3_BUCKET=team-backups\n"+
		"CLOWDER_S3_ACCESS_KEY_ID=id\nCLOWDER_S3_SECRET_ACCESS_KEY=secret\n"), mode)
	os.Chmod(w.env.S3Config, mode)
}

func TestS3Checks(t *testing.T) {
	w := newWorld(t)
	writeS3(t, w, 0o640)
	w.expect("S3", Warn, "ещё не было")

	status := 403
	bucket := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) { rw.WriteHeader(status) }))
	defer bucket.Close()
	dir := filepath.Join(w.data, store.BackupDir)
	s3.WriteStatus(dir, s3.Status{At: time.Now().Add(-2 * time.Hour), OK: true, Bucket: "team-backups", Key: "clowder/x.db", URL: bucket.URL + "/team-backups/clowder/x.db"})
	w.expect("S3", OK, "2 ч")
	status = 200
	w.expect("S3", Fail, "публичн")
	status = 403

	s3.WriteStatus(dir, s3.Status{At: time.Now().Add(-time.Hour), Bucket: "team-backups", Error: "S3 PutObject: 403 InvalidAccessKeyId"})
	w.expect("S3", Fail, "InvalidAccessKeyId")
	s3.WriteStatus(dir, s3.Status{At: time.Now().Add(-40 * time.Hour), OK: true, Bucket: "team-backups", URL: bucket.URL + "/x"})
	w.expect("S3", Warn, "40 ч")

	// Deleting old snapshots failed after the upload: shown, not hidden.
	s3.WriteStatus(dir, s3.Status{At: time.Now().Add(-time.Hour), OK: true, Bucket: "team-backups", URL: bucket.URL + "/x",
		PruneError: "S3 DeleteObject: 403 AccessDenied"})
	w.expect("S3", Warn, "AccessDenied")
	// Privacy that could not be checked is not claimed.
	s3.WriteStatus(dir, s3.Status{At: time.Now().Add(-time.Hour), OK: true, Bucket: "team-backups", URL: "http://127.0.0.1:1/x"})
	w.expect("S3", Warn, "не проверить")

	writeS3(t, w, 0o644)
	w.expect("S3", Fail, "chmod 0640")
}

// A failed nightly run shows even though the timer itself is active.
func TestFailedBackupRun(t *testing.T) {
	w := newWorld(t)
	stub := filepath.Join(t.TempDir(), "systemctl")
	os.WriteFile(stub, []byte("#!/bin/sh\ncase \"$1 $2\" in \"is-failed clowder-backup.service\") echo failed;; \"is-failed \"*) echo active; exit 1;; *) echo active;; esac\n"), 0o755)
	w.env.Systemctl = stub
	w.expect("systemd", Warn, "clowder-backup.service")
}

func TestSystemdUnits(t *testing.T) {
	w := newWorld(t)
	stub := filepath.Join(t.TempDir(), "systemctl")
	os.WriteFile(stub, []byte("#!/bin/sh\n[ \"$1\" = is-active ] || exit 1\ncase \"$2\" in clowder-backup.timer) echo inactive; exit 3;; *) echo active;; esac\n"), 0o755)
	w.env.Systemctl = stub
	w.expect("systemd", Warn, "clowder-backup.timer")
}

func TestClock(t *testing.T) {
	w := newWorld(t)
	stub := filepath.Join(t.TempDir(), "timedatectl")
	os.WriteFile(stub, []byte("#!/bin/sh\necho no\n"), 0o755)
	w.env.Timedatectl = stub
	w.expect("часы", Warn, "не синхронизир")
}

func TestAutoUpdates(t *testing.T) {
	w := newWorld(t)
	os.Remove(filepath.Join(w.env.AptConf, "51clowder-unattended"))
	w.expect("автообновления", Warn, "51clowder-unattended")
}

// R2-21: «автообновления OK» only when they are on: the setting itself
// (the last file that sets APT::Periodic::Unattended-Upgrade) and the timer.
func TestAutoUpdatesReallyOn(t *testing.T) {
	w := newWorld(t)
	conf := func(name, body string) {
		os.WriteFile(filepath.Join(w.env.AptConf, name), []byte(body), 0o644)
	}
	conf("20auto-upgrades", "APT::Periodic::Update-Package-Lists \"1\";\nAPT::Periodic::Unattended-Upgrade \"0\";\n")
	w.expect("автообновления", Warn, "выключены")
	conf("20auto-upgrades", "APT::Periodic::Unattended-Upgrade \"1\";\n")
	conf("99local", "APT::Periodic::Unattended-Upgrade \"0\";\n")
	w.expect("автообновления", Warn, "99local")
	os.Remove(filepath.Join(w.env.AptConf, "99local"))
	w.expect("автообновления", OK, "unattended-upgrades")

	timer := func(state string) {
		stub := filepath.Join(t.TempDir(), "systemctl")
		os.WriteFile(stub, []byte("#!/bin/sh\n[ \"$1 $2\" = \"is-enabled apt-daily-upgrade.timer\" ] && { echo "+state+"; exit 0; }\necho active\n"), 0o755)
		w.env.Systemctl = stub
	}
	timer("enabled")
	w.expect("автообновления", OK, "unattended-upgrades")
	timer("disabled")
	w.expect("автообновления", Warn, "apt-daily-upgrade.timer")
}

// Review of the R2 fixes, S5: what apt itself reads (apt-config: every
// file, *.conf, scoped forms, apt.conf) decides, any value but "0" or
// nothing is on (it is an interval in days, or "always"), and the program
// unattended-upgrade must be there at all.
func TestAutoUpdatesAsAptReadsThem(t *testing.T) {
	w := newWorld(t)
	value := func(v string) {
		stub := filepath.Join(t.TempDir(), "apt-config")
		body := "#!/bin/sh\n"
		if v != "-" {
			body += "echo \"UU='" + v + "'\"\n"
		}
		os.WriteFile(stub, []byte(body), 0o755)
		w.env.AptConfig = stub
	}
	bin := filepath.Join(t.TempDir(), "unattended-upgrade")
	os.WriteFile(bin, []byte("#!/bin/sh\n"), 0o755)
	w.env.UnattendedUpgrade = bin

	value("0")
	w.expect("автообновления", Warn, "выключены")
	value("-")
	w.expect("автообновления", Warn, "выключены")
	value("7")
	w.expect("автообновления", OK, "unattended-upgrades")
	value("always")
	w.expect("автообновления", OK, "unattended-upgrades")

	os.Remove(bin)
	w.expect("автообновления", Warn, "unattended-upgrades не установлен")

	// Without apt-config: a *.conf file counts too.
	w.env.AptConfig = ""
	os.WriteFile(bin, []byte("#!/bin/sh\n"), 0o755)
	os.WriteFile(filepath.Join(w.env.AptConf, "99-no-auto-upgrades.conf"), []byte("APT::Periodic::Unattended-Upgrade \"0\";\n"), 0o644)
	w.expect("автообновления", Warn, "выключены")
}

func TestUFWCheckAndLevelCodes(t *testing.T) {
	if OK.Code() != "ok" || Skip.Code() != "skip" || Warn.Code() != "warn" || Fail.Code() != "fail" {
		t.Fatalf("unexpected level codes: %q %q %q %q", OK.Code(), Skip.Code(), Warn.Code(), Fail.Code())
	}
	w := newWorld(t)
	w.env.UFWStatus = "ok"
	w.expect("ufw", OK, "80/tcp и 443/tcp открыты")
	if !Healthy(Run(context.Background(), w.env)) {
		t.Fatal("expected Healthy with ufw ok")
	}
	w.env.UFWStatus = "missing:80/tcp 443/tcp"
	w.expect("ufw", Fail, "80/tcp 443/tcp")
	if Healthy(Run(context.Background(), w.env)) {
		t.Fatal("expected unhealthy with missing ufw ports")
	}
}

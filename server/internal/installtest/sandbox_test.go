package installtest

import (
	"bytes"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

var (
	buildOnce sync.Once
	buildDir  string
	buildErr  error
)

// builds returns paths of clowder-server 0.1.1 and 0.1.2 built for this host.
func builds(t *testing.T) (v011, v012 string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("install.sh needs a Unix shell")
	}
	buildOnce.Do(func() {
		buildDir, buildErr = os.MkdirTemp("", "clowder-installtest-")
		if buildErr != nil {
			return
		}
		for _, v := range []string{"0.1.1", "0.1.2"} {
			out := filepath.Join(buildDir, "clowder-server-"+v)
			// No release key, whatever key.go holds: the tests that need one
			// build with their own (buildWithKey).
			ldflags := "-X main.version=" + v + " -X github.com/cipheroute/clowder-ssh/server/internal/release.publicKey="
			cmd := exec.Command("go", "build", "-ldflags", ldflags, "-o", out, "../../cmd/clowder-server")
			if b, err := cmd.CombinedOutput(); err != nil {
				buildErr = fmt.Errorf("go build: %v: %s", err, b)
				return
			}
		}
	})
	if buildErr != nil {
		t.Fatal(buildErr)
	}
	return filepath.Join(buildDir, "clowder-server-0.1.1"), filepath.Join(buildDir, "clowder-server-0.1.2")
}

const systemctlStub = `#!/bin/bash
# systemctl stub: manages "clowder-server" as a background "serve" process.
R="$CLOWDER_INSTALL_ROOT"
pidf="$R/run/clowder-server.pid"
action="${1:-}"
[[ $# -gt 0 ]] && shift
running() { [[ -f "$pidf" ]] && kill -0 "$(cat "$pidf")" 2>/dev/null; }
stop_server() {
  sleep "${FAKE_STOP_DELAY:-0}"
  if running; then
    kill "$(cat "$pidf")" 2>/dev/null
    while running; do sleep 0.05; done
  fi
  rm -f "$pidf"
}
start_server() {
  set -a; . "$R/etc/clowder/server.env"; set +a
  "$R/opt/clowder/bin/clowder-server" serve >>"$R/run/serve.log" 2>&1 &
  echo $! >"$pidf"
}
echo "$action $*" >>"$R/run/systemctl.log"
now=0
if [[ "$action" == enable && "${1:-}" == --now ]]; then now=1; shift; fi
case "$action" in
  daemon-reload) [[ -n "${FAKE_DAEMON_RELOAD_FAIL:-}" ]] && exit 1; exit 0 ;;
  disable|reload|is-enabled|show) exit 0 ;;
  enable) if ((now == 0)); then exit 0; fi; action=start ;;
  is-active) if running; then echo active; exit 0; fi; echo inactive; exit 3 ;;
esac
for unit in "$@"; do
  case "$unit" in
    clowder-server|clowder-server.service) ;;
    *) continue ;;
  esac
  case "$action" in
    stop) stop_server ;;
    start) running || start_server ;;
    restart) stop_server; start_server ;;
    try-restart) if running; then stop_server; start_server; fi ;;
  esac
done
exit 0
`

var stubs = map[string]string{
	"systemctl": systemctlStub,
	// runuser refuses a group that does not exist, as util-linux does
	// (clowder always exists; others only after groupadd).
	"runuser": `#!/bin/bash
echo "$*" >>"$CLOWDER_INSTALL_ROOT/run/runuser.log"
while [[ $# -gt 0 && "$1" != -- ]]; do
  if [[ "$1" == -g || "$1" == -G ]]; then
    if [[ "$2" != clowder ]] && ! grep -qx "$2" "$CLOWDER_INSTALL_ROOT/run/groups" 2>/dev/null; then
      echo "runuser: group $2 does not exist" >&2
      exit 1
    fi
    shift
  fi
  shift
done
shift
exec "$@"
`,
	"id":      "#!/bin/bash\n[[ \"${1:-}\" == -u ]] && { echo 0; exit 0; }\nexit 0\n",
	"dpkg":    "#!/bin/bash\necho amd64\n",
	"apt-get": "#!/bin/bash\nexit 0\n",
	"gpg":     "#!/bin/bash\nexit 0\n",
	"ss":      "#!/bin/bash\nexit 0\n",
	"getent": `#!/bin/bash
if [[ "${1:-}" == group ]] && grep -qx "${2:-}" "$CLOWDER_INSTALL_ROOT/run/groups" 2>/dev/null; then echo "$2:x:999:"; exit 0; fi
exit 2
`,
	"ip":  "#!/bin/bash\nexit 0\n",
	"ufw": "#!/bin/bash\n[[ \"${1:-}\" == status ]] && echo 'Status: active'\nexit 0\n",
	"caddy": `#!/bin/bash
case "${1:-}" in
  version) echo "v2.11.7 h1:sandbox" ;;
  validate) [[ -n "${FAKE_CADDY_INVALID:-}" ]] && { echo "Error: invalid Caddyfile" >&2; exit 1; }
    while [[ $# -gt 0 && "$1" != --config ]]; do shift; done; [[ -f "${2:-}" ]] ;;
esac
`,
	"dpkg-query": "#!/bin/bash\necho \" /etc/caddy/Caddyfile ${FAKE_CADDY_DEFAULT_MD5:-none}\"\n",
	"md5sum":     "#!/bin/bash\nfor f in \"$@\"; do python3 -c 'import hashlib,sys;print(hashlib.md5(open(sys.argv[1],\"rb\").read()).hexdigest(), sys.argv[1])' \"$f\"; done\n",
	"sha256sum": `#!/bin/bash
if [[ "${1:-}" == -c ]]; then
  python3 -c '
import hashlib, sys
ok = True
for line in sys.stdin:
    want, name = line.split()
    ok = ok and hashlib.sha256(open(name, "rb").read()).hexdigest() == want
sys.exit(0 if ok else 1)
'
  exit $?
fi
for f in "$@"; do python3 -c 'import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest()+"  "+sys.argv[1])' "$f"; done
`,
	"chown":    "#!/bin/bash\necho \"$*\" >>\"$CLOWDER_INSTALL_ROOT/run/chown.log\"\nexit 0\n",
	"groupadd": "#!/bin/bash\necho \"$*\" >>\"$CLOWDER_INSTALL_ROOT/run/groupadd.log\"\necho \"${@: -1}\" >>\"$CLOWDER_INSTALL_ROOT/run/groups\"\nexit 0\n",
	"install": `#!/bin/bash
args=()
while [[ $# -gt 0 ]]; do
  case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac
done
# FAKE_INSTALL_FAIL: a copy to a destination containing it stops half way (disk full).
dst="${args[${#args[@]}-1]}"
if [[ -n "${FAKE_INSTALL_FAIL:-}" && "$dst" == *"$FAKE_INSTALL_FAIL"* ]]; then
  head -c 4096 "${args[${#args[@]}-2]}" >"$dst"
  echo "install: write error: No space left on device" >&2
  exit 1
fi
exec /usr/bin/install "${args[@]}"
`,
}

// sandbox is an "installed" clowder-server 0.1.1 under a temporary root.
type sandbox struct {
	t       *testing.T
	root    string
	listen  string
	base    string
	v011    string
	v012    string
	token   string
	project string
	env     []string
	script  string // install.sh to run (default ../../install.sh)
}

func freePort(t *testing.T) int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

func newSandbox(t *testing.T) *sandbox {
	t.Helper()
	v011, v012 := builds(t)
	root := t.TempDir()
	sb := &sandbox{t: t, root: root, v011: v011, v012: v012}
	sb.listen = fmt.Sprintf("127.0.0.1:%d", freePort(t))
	sb.base = "http://" + sb.listen
	for _, d := range []string{"stubs", "run", "opt/clowder/bin", "var/lib/clowder/backups", "etc/clowder",
		"usr/local/bin", "etc/systemd/system"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for name, body := range stubs {
		if err := os.WriteFile(filepath.Join(root, "stubs", name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write := func(rel, body string, mode os.FileMode) {
		if err := os.WriteFile(filepath.Join(root, rel), []byte(body), mode); err != nil {
			t.Fatal(err)
		}
	}
	write("etc/os-release", "ID=ubuntu\nVERSION_ID=24.04\nPRETTY_NAME=\"Ubuntu 24.04 (sandbox)\"\n", 0o644)
	data := filepath.Join(root, "var/lib/clowder")
	write("etc/clowder/server.env", fmt.Sprintf("CLOWDER_DATA=%s\nCLOWDER_LISTEN=%s\nCLOWDER_URL=%s\n", data, sb.listen, sb.base), 0o640)
	write("etc/clowder/install.state", fmt.Sprintf("domain=sandbox\nurl=%s\nversion=0.1.1\n", sb.base), 0o600)
	copyFile(t, v011, filepath.Join(root, "opt/clowder/bin/clowder-server"))

	sb.env = append(os.Environ(),
		"PATH="+filepath.Join(root, "stubs")+string(os.PathListSeparator)+os.Getenv("PATH"),
		"CLOWDER_INSTALL_ROOT="+root,
		"CLOWDER_INSTALL_LISTEN="+sb.listen,
		"CLOWDER_INSTALL_HEALTH_WAIT=10",
		"CLOWDER_DATA="+data,
		"LC_ALL=C.UTF-8",
	)
	sb.cli("migrate")
	sb.systemctl("start", "clowder-server")
	t.Cleanup(func() { sb.systemctl("stop", "clowder-server") })
	sb.waitUp()

	// An admin, a project and one item at revision 1.
	const authHash = "c2FuZGJveC1hdXRoLWhhc2gtMzItYnl0ZXMtbG9uZyE"
	code := strings.TrimSpace(sb.cli("setup-code", "--role", "admin", "--plain"))
	reg := sb.call("POST", "/v1/auth/register", "", map[string]any{
		"username": "owner", "displayName": "Owner", "setupCode": code,
		"kdf": map[string]any{"alg": "argon2id", "m": 65536, "t": 3, "p": 1}, "salt": b64(16),
		"authHash": authHash, "recoveryHash": b64(32), "wrappedAccountKey": b64(60), "wrappedAccountKeyRecovery": b64(60),
		"boxPub": b64(32), "signPub": b64(32), "privateKeysEnc": b64(120), "deviceName": "sandbox",
	}, 201)
	sb.token = reg["token"].(string)
	proj := sb.call("POST", "/v1/projects", sb.token, map[string]any{"id": "00112233445566778899aabbccddeeff", "metaEnc": b64(40), "wrappedKey": b64(80), "keyBindingEnc": b64(100)}, 201)
	sb.project = proj["id"].(string)
	sb.put("h", 0, 200)
	return sb
}

func copyFile(t *testing.T, src, dst string) {
	t.Helper()
	b, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	// Rename over dst so a still-exiting process running it cannot fail the write with ETXTBSY.
	tmp := dst + ".copy-tmp"
	if err := os.WriteFile(tmp, b, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, dst); err != nil {
		t.Fatal(err)
	}
}

func b64(n int) string {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i*7 + n)
	}
	return strings.TrimRight(strings.NewReplacer("+", "-", "/", "_").Replace(
		base64Std(b)), "=")
}

func (sb *sandbox) cmd(name string, args ...string) *exec.Cmd {
	c := exec.Command(name, args...)
	c.Env = sb.env
	return c
}

// cli runs the installed program as the "service user".
func (sb *sandbox) cli(args ...string) string {
	sb.t.Helper()
	out, err := sb.cmd(filepath.Join(sb.root, "opt/clowder/bin/clowder-server"), args...).CombinedOutput()
	if err != nil {
		sb.t.Fatalf("clowder-server %v: %v: %s", args, err, out)
	}
	return string(out)
}

func (sb *sandbox) systemctl(args ...string) {
	sb.cmd(filepath.Join(sb.root, "stubs/systemctl"), args...).Run()
}

// install runs install.sh and returns its output and exit code.
func (sb *sandbox) install(extraEnv []string, args ...string) (string, int) {
	sb.t.Helper()
	script := sb.script
	if script == "" {
		script = "../../install.sh"
	}
	c := sb.cmd("bash", append([]string{script}, args...)...)
	c.Env = append(c.Env, extraEnv...)
	out, err := c.CombinedOutput()
	code := 0
	if ee, ok := err.(*exec.ExitError); ok {
		code = ee.ExitCode()
	} else if err != nil {
		sb.t.Fatal(err)
	}
	return string(out), code
}

func (sb *sandbox) waitUp() {
	sb.t.Helper()
	for i := 0; i < 100; i++ {
		if res, err := http.Get(sb.base + "/v1/info"); err == nil {
			res.Body.Close()
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	sb.t.Fatal("server did not come up")
}

func (sb *sandbox) info() map[string]any {
	sb.t.Helper()
	return sb.call("GET", "/v1/info", "", nil, 200)
}

func (sb *sandbox) request(method, path, token string, body any) (int, map[string]any, error) {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, sb.base+path, rd)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	var out map[string]any
	json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out, nil
}

func (sb *sandbox) call(method, path, token string, body any, want int) map[string]any {
	sb.t.Helper()
	status, out, err := sb.request(method, path, token, body)
	if err != nil {
		sb.t.Fatal(err)
	}
	if status != want {
		sb.t.Fatalf("%s %s: %d, want %d: %v", method, path, status, want, out)
	}
	return out
}

func (sb *sandbox) put(item string, base int, want int) {
	sb.t.Helper()
	sb.call("POST", "/v1/projects/"+sb.project+"/batch", sb.token, map[string]any{"keyVersion": 1,
		"ops": []any{map[string]any{"op": "put", "itemId": item, "baseRevision": base, "ciphertext": b64(20)}}}, want)
}

// items returns the current revision of every item.
func (sb *sandbox) items() map[string]int {
	sb.t.Helper()
	out := map[string]int{}
	since := 0.0
	for {
		r := sb.call("GET", fmt.Sprintf("/v1/projects/%s/changes?since=%v&limit=1000", sb.project, since), sb.token, nil, 200)
		for _, c := range r["changes"].([]any) {
			cm := c.(map[string]any)
			out[cm["itemId"].(string)] = int(cm["revision"].(float64))
		}
		since = r["next"].(float64)
		if r["more"] != true {
			return out
		}
	}
}

// relogin gets a new session (a restore ends every session).
func (sb *sandbox) relogin() {
	sb.t.Helper()
	r := sb.call("POST", "/v1/auth/login", "", map[string]any{"username": "owner",
		"authHash": "c2FuZGJveC1hdXRoLWhhc2gtMzItYnl0ZXMtbG9uZyE", "deviceName": "sandbox"}, 200)
	sb.token = r["token"].(string)
}

// emptySandbox is a fresh machine for "install.sh install" (nothing installed).
type emptySandbox struct {
	*sandbox
	domain string
}

const packageCaddyfile = "# The Caddyfile is an easy way to configure your Caddy web server.\n:80 {\n\troot * /usr/share/caddy\n\tfile_server\n}\n"

func newEmptySandbox(t *testing.T) *emptySandbox {
	t.Helper()
	v011, v012 := builds(t)
	root := t.TempDir()
	sb := &sandbox{t: t, root: root, v011: v011, v012: v012}
	sb.listen = fmt.Sprintf("127.0.0.1:%d", freePort(t))
	sb.base = "http://" + sb.listen
	for _, d := range []string{"stubs", "run", "etc/caddy", "etc/apt/apt.conf.d"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for name, body := range stubs {
		if err := os.WriteFile(filepath.Join(root, "stubs", name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	os.WriteFile(filepath.Join(root, "etc/os-release"), []byte("ID=ubuntu\nVERSION_ID=24.04\nPRETTY_NAME=\"Ubuntu 24.04 (sandbox)\"\n"), 0o644)
	sb.env = append(os.Environ(),
		"PATH="+filepath.Join(root, "stubs")+string(os.PathListSeparator)+os.Getenv("PATH"),
		"CLOWDER_INSTALL_ROOT="+root,
		"CLOWDER_INSTALL_LISTEN="+sb.listen,
		"CLOWDER_INSTALL_HEALTH_WAIT=10",
		"CLOWDER_INSTALL_HTTPS_WAIT=1",
		"CLOWDER_DATA="+filepath.Join(root, "var/lib/clowder"),
		"FAKE_CADDY_DEFAULT_MD5="+md5hex(packageCaddyfile),
		"LC_ALL=C.UTF-8",
	)
	t.Cleanup(func() { sb.systemctl("stop", "clowder-server") })
	return &emptySandbox{sandbox: sb, domain: "clowder.test"}
}

func (es *emptySandbox) path(rel string) string { return filepath.Join(es.root, rel) }

func (es *emptySandbox) read(rel string) string {
	b, _ := os.ReadFile(es.path(rel))
	return string(b)
}

func (es *emptySandbox) installArgs(extra ...string) []string {
	return append([]string{"install", "--domain", es.domain, "--binary", es.v011,
		"--setup-code-file", es.path("root-setup-code.txt")}, extra...)
}

func md5hex(s string) string {
	sum := md5.Sum([]byte(s))
	return hex.EncodeToString(sum[:])
}

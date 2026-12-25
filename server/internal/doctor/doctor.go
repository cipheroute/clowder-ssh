// Package doctor checks a running Clowder server the way its owner would
// (docs/clowder/server-design.md 8.3: certificate, ports, disk space, backup
// age), plus the database, the S3 copy and the units. Every outside contact
// goes through Env, so the checks are tested without a real server.
package doctor

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/s3"
	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// Level of a check result.
type Level int

const (
	OK Level = iota
	Skip
	Warn
	Fail
)

func (l Level) String() string {
	return [...]string{"ОК", "—", "ВНИМАНИЕ", "ОШИБКА"}[l]
}

// Code is the stable machine-readable level name for JSON output.
func (l Level) Code() string {
	return [...]string{"ok", "skip", "warn", "fail"}[l]
}

// Result of one check.
type Result struct {
	Check   string
	Level   Level
	Message string
}

// Env is what doctor looks at.
type Env struct {
	Version   string // this program
	KeyLine   string // its release key, as status prints it
	DataDir   string
	Listen    string // CLOWDER_LISTEN, host:port
	URL       string // CLOWDER_URL, https://domain
	PlainURL  string // http://domain/ (empty: from URL)
	S3Config  string
	AptConf   string // /etc/apt/apt.conf.d
	HTTP      *http.Client
	Now       func() time.Time
	FreeSpace func(path string) (uint64, error)
	// Optional tools (empty: the check is skipped).
	Systemctl   string
	Timedatectl string
	// apt-config (empty: apt.conf.d is read by hand) and the program
	// unattended-upgrade (empty: not checked).
	AptConfig         string
	UnattendedUpgrade string
	// UFWStatus: optional firewall check result passed by root (install.sh doctor):
	// "ok" or "missing:<ports>". Empty skips the check.
	UFWStatus string
}

// Healthy: no check failed (warnings allowed).
func Healthy(rs []Result) bool {
	for _, r := range rs {
		if r.Level == Fail {
			return false
		}
	}
	return true
}

type info struct {
	Version    string `json:"version"`
	InstanceID string `json:"instanceId"`
}

// Run makes every check.
func Run(ctx context.Context, e Env) []Result {
	var out []Result
	add := func(check string, level Level, format string, a ...any) {
		out = append(out, Result{check, level, fmt.Sprintf(format, a...)})
	}

	if strings.HasPrefix(e.KeyLine, "нет") || strings.HasPrefix(e.KeyLine, "ошибка") {
		add("программа", Warn, "%s; ключ релизов: %s", e.Version, e.KeyLine)
	} else {
		add("программа", OK, "%s; ключ релизов %s", e.Version, e.KeyLine)
	}

	instance, dbBytes := checkDatabase(ctx, e, add)
	checkPermissions(e, add)
	checkSpace(e, dbBytes, add)
	checkBackup(e, add)
	checkS3(ctx, e, add)
	checkService(ctx, e, instance, add)
	checkHTTPS(ctx, e, instance, add)
	checkPort80(ctx, e, add)
	checkClock(ctx, e, add)
	checkUnits(ctx, e, add)
	checkAutoUpdates(ctx, e, add)
	checkUFW(e, add)
	return out
}

func checkUFW(e Env, add adder) {
	if e.UFWStatus == "" {
		return
	}
	if e.UFWStatus == "ok" {
		add("ufw", OK, "80/tcp и 443/tcp открыты")
		return
	}
	if missing, ok := strings.CutPrefix(e.UFWStatus, "missing:"); ok {
		missing = strings.TrimSpace(missing)
		add("ufw", Fail, "ufw не пускает %s: ufw allow 80/tcp; ufw allow 443/tcp", missing)
		return
	}
	add("ufw", Warn, "%s", e.UFWStatus)
}

type adder func(check string, level Level, format string, a ...any)

func checkDatabase(ctx context.Context, e Env, add adder) (instance string, size int64) {
	st, err := store.OpenExisting(ctx, e.DataDir)
	if err != nil {
		add("база", Fail, "%v", err)
		return "", 0
	}
	defer st.Close()
	instance, _ = st.InstanceID(ctx)
	v, _ := st.DatabaseVersion(ctx)
	stats, err := st.Stats(ctx)
	if err != nil {
		add("база", Fail, "%v", err)
		return instance, 0
	}
	var check string
	if err := st.ReadDB.QueryRowContext(ctx, `PRAGMA quick_check`).Scan(&check); err != nil {
		add("база", Fail, "quick_check: %v", err)
		return instance, stats.DBBytes
	}
	if check != "ok" {
		add("база", Fail, "quick_check: %s — восстановите из бэкапа (clowder-server restore)", check)
		return instance, stats.DBBytes
	}
	if v != store.SchemaVersion() {
		add("база", Fail, "схема %d, программа ждёт %d (install.sh update выполняет миграции)", v, store.SchemaVersion())
		return instance, stats.DBBytes
	}
	add("база", OK, "схема %d, целостность в порядке, %s, учёток %d, проектов %d", v, mb(stats.DBBytes), stats.Accounts, stats.Projects)
	return instance, stats.DBBytes
}

func checkPermissions(e Env, add adder) {
	var problems []string
	if fi, err := os.Stat(e.DataDir); err == nil && fi.Mode().Perm()&0o077 != 0 {
		problems = append(problems, fmt.Sprintf("%s %04o (нужно 0700)", e.DataDir, fi.Mode().Perm()))
	}
	files, _ := filepath.Glob(filepath.Join(e.DataDir, store.DBFileName+"*"))
	backups, _ := filepath.Glob(filepath.Join(e.DataDir, store.BackupDir, "*.db"))
	for _, f := range append(files, backups...) {
		if fi, err := os.Stat(f); err == nil && !fi.IsDir() && fi.Mode().Perm()&0o077 != 0 {
			problems = append(problems, fmt.Sprintf("%s %04o (нужно 0600)", filepath.Base(f), fi.Mode().Perm()))
		}
	}
	if len(problems) > 0 {
		add("права", Warn, "%s", strings.Join(problems, "; "))
		return
	}
	add("права", OK, "данные доступны только пользователю службы")
}

func checkSpace(e Env, dbBytes int64, add adder) {
	free, err := e.FreeSpace(e.DataDir)
	if err != nil {
		add("место", Warn, "не узнать: %v", err)
		return
	}
	db := uint64(max(dbBytes, 0))
	switch {
	case free < db:
		// VACUUM INTO and restore need a full copy of the database.
		add("место", Fail, "свободно %s — меньше базы (%s): бэкап и restore не пройдут", mb(int64(free)), mb(dbBytes))
	case free < max(2*db, 1<<30):
		add("место", Warn, "свободно %s (база %s): освободите место (df -h %s)", mb(int64(free)), mb(dbBytes), e.DataDir)
	default:
		add("место", OK, "свободно %s, база %s", mb(int64(free)), mb(dbBytes))
	}
}

func checkBackup(e Env, add adder) {
	backups, err := store.ListBackups(filepath.Join(e.DataDir, store.BackupDir), "clowder")
	if err != nil {
		add("бэкап", Fail, "%v", err)
		return
	}
	if len(backups) == 0 {
		add("бэкап", Warn, "ночных бэкапов нет: первый будет в 03:30 (сейчас: clowder-server backup)")
		return
	}
	newest, at := "", time.Time{}
	for _, b := range backups {
		if fi, err := os.Stat(b); err == nil && fi.ModTime().After(at) {
			newest, at = b, fi.ModTime()
		}
	}
	age := e.Now().Sub(at)
	msg := fmt.Sprintf("последний %s назад (%s), всего %d", ago(age), filepath.Base(newest), len(backups))
	switch {
	case age > 72*time.Hour:
		add("бэкап", Fail, "%s: таймер не работает? (systemctl status clowder-backup.timer)", msg)
	case age > 26*time.Hour:
		add("бэкап", Warn, "%s: ночной бэкап пропущен (journalctl -u clowder-backup)", msg)
	default:
		add("бэкап", OK, "%s", msg)
	}
}

func checkS3(ctx context.Context, e Env, add adder) {
	cfg, err := s3.LoadConfig(e.S3Config)
	if errors.Is(err, s3.ErrNotConfigured) {
		add("S3", Skip, "выгрузка не настроена (install.sh s3)")
		return
	}
	if err != nil {
		add("S3", Fail, "%v", err)
		return
	}
	where := cfg.Bucket + "/" + cfg.Prefix
	st, err := s3.ReadStatus(filepath.Join(e.DataDir, store.BackupDir))
	if errors.Is(err, os.ErrNotExist) {
		add("S3", Warn, "%s: выгрузок ещё не было (clowder-server backup --s3)", where)
		return
	}
	if err != nil {
		add("S3", Fail, "%v", err)
		return
	}
	age := e.Now().Sub(st.At)
	if !st.OK {
		add("S3", Fail, "%s: последняя выгрузка %s назад не удалась: %s", where, ago(age), st.Error)
		return
	}
	// Anyone may fetch an object of a public bucket: the snapshot shows
	// account names, the journal and IP addresses.
	privacy, privacyErr := "", error(nil)
	if st.URL != "" {
		code, err := anonymousGet(ctx, e.HTTP, st.URL)
		switch {
		case err != nil:
			privacyErr = err
		case code/100 == 2:
			add("S3", Fail, "%s: снимок открывается без ключа (HTTP %d) — бакет публичный, сделайте его приватным", where, code)
			return
		default:
			privacy = ", бакет без ключа не читается"
		}
	}
	msg := fmt.Sprintf("%s: последняя выгрузка %s назад (%s)", where, ago(age), mb(st.Bytes))
	switch {
	case age > 72*time.Hour:
		add("S3", Fail, "%s: давно не было", msg)
	case age > 26*time.Hour:
		add("S3", Warn, "%s: ночная выгрузка пропущена", msg)
	case st.PruneError != "":
		add("S3", Warn, "%s, но старые снимки не удалены: %s", msg, st.PruneError)
	case privacyErr != nil:
		add("S3", Warn, "%s; не проверить, публичен ли бакет: %v", msg, privacyErr)
	default:
		add("S3", OK, "%s%s", msg, privacy)
	}
}

func anonymousGet(ctx context.Context, c *http.Client, u string) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Range", "bytes=0-0")
	res, err := c.Do(req)
	if err != nil {
		return 0, err
	}
	res.Body.Close()
	return res.StatusCode, nil
}

func getInfo(ctx context.Context, c *http.Client, u string) (info, *http.Response, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return info{}, nil, err
	}
	res, err := c.Do(req)
	if err != nil {
		return info{}, nil, err
	}
	defer res.Body.Close()
	var i info
	if res.StatusCode != http.StatusOK {
		return i, res, fmt.Errorf("HTTP %d", res.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<16)).Decode(&i); err != nil {
		return i, res, fmt.Errorf("не /v1/info Clowder: %v", err)
	}
	return i, res, nil
}

func checkService(ctx context.Context, e Env, instance string, add adder) {
	i, _, err := getInfo(ctx, e.HTTP, "http://"+e.Listen+"/v1/info")
	switch {
	case err != nil:
		add("служба", Fail, "не отвечает на %s: %v (systemctl status clowder-server)", e.Listen, err)
	case instance != "" && i.InstanceID != instance:
		add("служба", Fail, "на %s отвечает сервер с другой базой (instanceId %s, а не %s)", e.Listen, i.InstanceID, instance)
	case i.Version != e.Version:
		add("служба", Warn, "работает версия %s, а эта программа %s: перезапустите службу (systemctl restart clowder-server)", i.Version, e.Version)
	default:
		add("служба", OK, "отвечает на %s, версия %s", e.Listen, i.Version)
	}
}

func checkHTTPS(ctx context.Context, e Env, instance string, add adder) {
	if e.URL == "" {
		add("https", Skip, "адрес сервера не задан (CLOWDER_URL)")
		add("сертификат", Skip, "адрес сервера не задан")
		return
	}
	i, res, err := getInfo(ctx, e.HTTP, strings.TrimRight(e.URL, "/")+"/v1/info")
	if res != nil && res.TLS != nil && len(res.TLS.PeerCertificates) > 0 {
		cert := res.TLS.PeerCertificates[0]
		left := cert.NotAfter.Sub(e.Now())
		issuer := cert.Issuer.CommonName
		if len(cert.Issuer.Organization) > 0 {
			issuer = cert.Issuer.Organization[0] + " " + issuer
		}
		msg := fmt.Sprintf("истекает %s, через %d дн. (%s)", cert.NotAfter.Local().Format("02.01.2006"), int(left.Hours()/24), issuer)
		switch {
		// Caddy renews 30 days before the end: 21 days left means it is failing.
		case left < 7*24*time.Hour:
			add("сертификат", Fail, "%s: Caddy не продлевает (journalctl -u caddy, порты 80/443, DNS)", msg)
		case left < 21*24*time.Hour:
			add("сертификат", Warn, "%s: продление не проходит? (journalctl -u caddy)", msg)
		default:
			add("сертификат", OK, "%s", msg)
		}
	} else if err != nil {
		add("сертификат", Fail, "не проверить: %v", err)
	}
	// Asked from this machine: the request to its own address may never
	// leave it, so a closed outside firewall does not show here.
	switch {
	case err != nil:
		add("https", Fail, "%s не отвечает даже отсюда: %v", e.URL, err)
	case instance != "" && i.InstanceID != instance:
		add("https", Fail, "по %s отвечает другой сервер (instanceId %s): DNS указывает не сюда?", e.URL, i.InstanceID)
	default:
		add("https", OK, "%s отвечает (проверено с самого сервера), это этот сервер", e.URL)
	}
}

func checkPort80(ctx context.Context, e Env, add adder) {
	plain := e.PlainURL
	if plain == "" {
		u, err := url.Parse(e.URL)
		if err != nil || u.Hostname() == "" {
			add("порт 80", Skip, "адрес сервера не задан")
			return
		}
		plain = "http://" + u.Hostname() + "/"
	}
	c := *e.HTTP
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	code, err := anonymousGet(ctx, &c, plain)
	// As for https: from this machine, the outside firewall is not seen
	// (install.sh doctor also reads the ufw rules).
	switch {
	case err != nil:
		// Caddy also proves the domain over 443 (TLS-ALPN), so not fatal.
		add("порт 80", Warn, "%s не отвечает даже отсюда: %v — Caddy слушает 80? (Let's Encrypt, продление)", plain, err)
	case code/100 == 3:
		add("порт 80", OK, "Caddy отвечает и перенаправляет на https (проверено с самого сервера)")
	default:
		add("порт 80", Warn, "%s отвечает %d вместо перенаправления на https", plain, code)
	}
}

func checkClock(ctx context.Context, e Env, add adder) {
	if e.Timedatectl == "" {
		add("часы", Skip, "timedatectl нет")
		return
	}
	out, err := exec.CommandContext(ctx, e.Timedatectl, "show", "-p", "NTPSynchronized", "--value").Output()
	switch v := strings.TrimSpace(string(out)); {
	case err != nil:
		add("часы", Skip, "timedatectl: %v", err)
	case v == "yes":
		add("часы", OK, "синхронизированы (NTP)")
	default:
		// Off clocks break S3 signatures (15 min) and certificate checks.
		add("часы", Warn, "не синхронизированы по NTP (timedatectl set-ntp true)")
	}
}

func checkUnits(ctx context.Context, e Env, add adder) {
	if e.Systemctl == "" {
		add("systemd", Skip, "systemctl нет")
		return
	}
	var bad []string
	for _, unit := range []string{"clowder-server", "clowder-backup.timer", "caddy"} {
		out, _ := exec.CommandContext(ctx, e.Systemctl, "is-active", unit).Output()
		if s := strings.TrimSpace(string(out)); s != "active" {
			bad = append(bad, unit+": "+s)
		}
	}
	// The timer stays active when its run fails: ask the run itself.
	if out, _ := exec.CommandContext(ctx, e.Systemctl, "is-failed", "clowder-backup.service").Output(); strings.TrimSpace(string(out)) == "failed" {
		bad = append(bad, "clowder-backup.service: последний запуск завершился ошибкой (journalctl -u clowder-backup -n 30)")
	}
	if len(bad) > 0 {
		add("systemd", Warn, "%s", strings.Join(bad, "; "))
		return
	}
	add("systemd", OK, "clowder-server, clowder-backup.timer и caddy работают")
}

// checkAutoUpdates: Caddy's origin is allowed (51clowder-unattended), the
// program unattended-upgrade is there, the updates are on as apt reads its
// configuration (APT::Periodic::Unattended-Upgrade is an interval in days or
// "always": anything but "0" or nothing) and their timer is enabled (R2-21):
// install.sh keeps a cloud image's "0" and only warns once.
func checkAutoUpdates(ctx context.Context, e Env, add adder) {
	if _, err := os.Stat(filepath.Join(e.AptConf, "51clowder-unattended")); err != nil {
		add("автообновления", Warn, "нет %s: Caddy не обновляется сам (install.sh update настроит)", filepath.Join(e.AptConf, "51clowder-unattended"))
		return
	}
	if e.UnattendedUpgrade != "" {
		if _, err := os.Stat(e.UnattendedUpgrade); err != nil {
			add("автообновления", Warn, "пакет unattended-upgrades не установлен (%s): apt install unattended-upgrades", e.UnattendedUpgrade)
			return
		}
	}
	value, from := unattendedSetting(ctx, e)
	if value == "" || value == "0" {
		add("автообновления", Warn, "выключены (%s: APT::Periodic::Unattended-Upgrade «%s»): Caddy и система не получают исправлений сами", from, value)
		return
	}
	if e.Systemctl != "" {
		out, _ := exec.CommandContext(ctx, e.Systemctl, "is-enabled", "apt-daily-upgrade.timer").Output()
		if st := strings.TrimSpace(string(out)); st != "enabled" {
			add("автообновления", Warn, "apt-daily-upgrade.timer: %s — автообновления не запускаются (systemctl enable --now apt-daily-upgrade.timer)", st)
			return
		}
	}
	add("автообновления", OK, "unattended-upgrades обновляет систему и Caddy")
}

var aptShellRe = regexp.MustCompile(`^UU='(.*)'$`)

// unattendedSetting: APT::Periodic::Unattended-Upgrade as apt reads it
// (apt-config), or, without apt-config, from apt.conf.d by hand.
func unattendedSetting(ctx context.Context, e Env) (value, from string) {
	if e.AptConfig != "" {
		out, err := exec.CommandContext(ctx, e.AptConfig, "shell", "UU", "APT::Periodic::Unattended-Upgrade").Output()
		if err == nil {
			for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
				if m := aptShellRe.FindStringSubmatch(strings.TrimSpace(line)); m != nil {
					value = m[1]
				}
			}
			return value, "apt-config"
		}
	}
	value, file := aptSetting(e.AptConf, "APT::Periodic::Unattended-Upgrade")
	if file == "" {
		return value, "не задано в " + e.AptConf
	}
	return value, filepath.Join(e.AptConf, file)
}

var aptLineRe = regexp.MustCompile(`^\s*([A-Za-z0-9:_-]+)\s+"([^"]*)"\s*;`)

// aptSetting: the value of a plain "Name "value";" line as apt reads
// apt.conf.d (files without an extension or *.conf, in name order, the
// last one wins; names compared without case), and the file.
func aptSetting(dir, name string) (value, from string) {
	entries, _ := os.ReadDir(dir)
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	for _, en := range entries {
		base := strings.TrimSuffix(en.Name(), ".conf")
		// apt ignores other names (backups, .dpkg-old).
		if en.IsDir() || base == "" || strings.Trim(base, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") != "" {
			continue
		}
		b, err := os.ReadFile(filepath.Join(dir, en.Name()))
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(b), "\n") {
			if m := aptLineRe.FindStringSubmatch(line); m != nil && strings.EqualFold(m[1], name) {
				value, from = m[2], en.Name()
			}
		}
	}
	return value, from
}

func mb(n int64) string {
	switch {
	case n >= 1<<30:
		return fmt.Sprintf("%.1f ГБ", float64(n)/(1<<30))
	default:
		return fmt.Sprintf("%.1f МБ", float64(n)/(1<<20))
	}
}

func ago(d time.Duration) string { return Ago(d) }

// Ago: "меньше минуты", "5 мин", "27 ч", "3 дн. (80 ч)".
func Ago(d time.Duration) string {
	switch {
	case d < time.Minute:
		return "меньше минуты"
	case d < time.Hour:
		return fmt.Sprintf("%d мин", int(d.Minutes()))
	case d < 72*time.Hour:
		return fmt.Sprintf("%d ч", int(d.Hours()))
	default:
		return fmt.Sprintf("%d дн. (%d ч)", int(d.Hours()/24), int(d.Hours()))
	}
}

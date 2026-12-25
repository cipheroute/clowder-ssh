package s3

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
)

// Config is where backups go. It is read from a KEY=VALUE file
// (/etc/clowder/s3/s3.env, 0640 root:clowder-s3) that only the backup
// command reads; the always-running server has neither the group nor the
// folder, so it never sees the secret.
type Config struct {
	Endpoint        string // https://s3.eu-central-003.backblazeb2.com
	Region          string // from the endpoint when not given
	Bucket          string
	Prefix          string // "clowder/" by default; ends with "/"
	AccessKeyID     string
	SecretAccessKey string
	// Keep > 0: after an upload delete all but the newest Keep nightly
	// snapshots under Prefix (needs list and delete rights). 0 (default):
	// never delete — the key may be write-only, and retention is the
	// bucket's lifecycle rules, so a broken-into server cannot wipe them.
	Keep int
}

// ErrNotConfigured: there is no S3 settings file.
var ErrNotConfigured = errors.New("выгрузка в S3 не настроена")

var configKeys = map[string]func(*Config, string) error{
	"CLOWDER_S3_ENDPOINT":          func(c *Config, v string) error { c.Endpoint = v; return nil },
	"CLOWDER_S3_REGION":            func(c *Config, v string) error { c.Region = v; return nil },
	"CLOWDER_S3_BUCKET":            func(c *Config, v string) error { c.Bucket = v; return nil },
	"CLOWDER_S3_PREFIX":            func(c *Config, v string) error { c.Prefix = v; return nil },
	"CLOWDER_S3_ACCESS_KEY_ID":     func(c *Config, v string) error { c.AccessKeyID = v; return nil },
	"CLOWDER_S3_SECRET_ACCESS_KEY": func(c *Config, v string) error { c.SecretAccessKey = v; return nil },
	"CLOWDER_S3_KEEP": func(c *Config, v string) error {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 {
			return fmt.Errorf("CLOWDER_S3_KEEP: нужно число ≥ 0, а не %q", v)
		}
		c.Keep = n
		return nil
	},
}

// LoadConfig reads the settings file (ErrNotConfigured if there is none).
// A file anyone may read is refused: it holds the secret key.
func LoadConfig(path string) (Config, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return Config{}, ErrNotConfigured
	}
	if err != nil {
		return Config{}, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return Config{}, err
	}
	if fi.Mode().Perm()&0o007 != 0 {
		return Config{}, fmt.Errorf("%s доступен всем (%v): в нём секретный ключ — chmod 0640 %s", path, fi.Mode().Perm(), path)
	}
	c := Config{Prefix: "clowder/"}
	sc := bufio.NewScanner(f)
	for n := 1; sc.Scan(); n++ {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			return Config{}, fmt.Errorf("%s:%d: нужна строка КЛЮЧ=ЗНАЧЕНИЕ", path, n)
		}
		k, v = strings.TrimSpace(k), strings.TrimSpace(v)
		if len(v) >= 2 && (v[0] == '"' || v[0] == '\'') && v[len(v)-1] == v[0] {
			v = v[1 : len(v)-1]
		}
		set, known := configKeys[k]
		if !known {
			return Config{}, fmt.Errorf("%s:%d: неизвестный ключ %s", path, n, k)
		}
		if err := set(&c, v); err != nil {
			return Config{}, fmt.Errorf("%s:%d: %w", path, n, err)
		}
	}
	if err := sc.Err(); err != nil {
		return Config{}, err
	}
	if err := c.validate(); err != nil {
		return Config{}, fmt.Errorf("%s: %w", path, err)
	}
	return c, nil
}

var (
	// S3 bucket names (B2's S3 API too): lower case, 3–63, no "..", not an IP.
	bucketRe = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`)
	// s3.<region>.backblazeb2.com, s3.<region>.amazonaws.com
	regionHostRe = regexp.MustCompile(`^s3[.-]([a-z0-9-]+)\.(?:backblazeb2|amazonaws)\.com$`)
)

// validate checks c and fills in the region and the prefix's "/".
func (c *Config) validate() error {
	for _, f := range []struct{ name, v string }{
		{"CLOWDER_S3_ENDPOINT", c.Endpoint}, {"CLOWDER_S3_BUCKET", c.Bucket},
		{"CLOWDER_S3_ACCESS_KEY_ID", c.AccessKeyID}, {"CLOWDER_S3_SECRET_ACCESS_KEY", c.SecretAccessKey},
	} {
		if f.v == "" {
			return fmt.Errorf("не задан %s", f.name)
		}
	}
	u, err := url.Parse(c.Endpoint)
	if err != nil || u.Host == "" || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.User != nil {
		return fmt.Errorf("CLOWDER_S3_ENDPOINT: нужен адрес вида https://s3.eu-central-003.backblazeb2.com, а не %q", c.Endpoint)
	}
	// Plain HTTP only to this machine (a test MinIO): the snapshot is not
	// sent unencrypted over a network.
	if u.Scheme != "https" && !(u.Scheme == "http" && isLoopback(u.Hostname())) {
		return fmt.Errorf("CLOWDER_S3_ENDPOINT: только https:// (http — лишь для 127.0.0.1), а не %q", c.Endpoint)
	}
	c.Endpoint = u.Scheme + "://" + u.Host
	if !bucketRe.MatchString(c.Bucket) || strings.Contains(c.Bucket, "..") || net.ParseIP(c.Bucket) != nil {
		return fmt.Errorf("CLOWDER_S3_BUCKET: недопустимое имя бакета %q", c.Bucket)
	}
	if c.Region == "" {
		c.Region = "us-east-1"
		if m := regionHostRe.FindStringSubmatch(strings.ToLower(u.Hostname())); m != nil {
			c.Region = m[1]
		}
	}
	if strings.HasPrefix(c.Prefix, "/") || strings.Contains(c.Prefix, "//") || strings.ContainsAny(c.Prefix, "\x00\r\n\\") {
		return fmt.Errorf("CLOWDER_S3_PREFIX: недопустимый префикс %q", c.Prefix)
	}
	if c.Prefix != "" && !strings.HasSuffix(c.Prefix, "/") {
		c.Prefix += "/"
	}
	return nil
}

func isLoopback(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

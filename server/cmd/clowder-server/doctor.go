package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"text/tabwriter"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/doctor"
	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// errUnhealthy: doctor found errors (exit 1).
var errUnhealthy = errors.New("doctor нашёл ошибки (см. выше)")

type doctorCheckJSON struct {
	Check   string `json:"check"`
	Level   string `json:"level"`
	Message string `json:"message"`
}

type doctorSummaryJSON struct {
	OK   int `json:"ok"`
	Warn int `json:"warn"`
	Fail int `json:"fail"`
	Skip int `json:"skip"`
}

type doctorReportJSON struct {
	Installed      bool              `json:"installed"`
	Version        string            `json:"version"`
	Domain         string            `json:"domain"`
	URL            string            `json:"url"`
	Listen         string            `json:"listen"`
	Healthy        bool              `json:"healthy"`
	SetupCodeReady bool              `json:"setupCodeReady"`
	Summary        doctorSummaryJSON `json:"summary"`
	Checks         []doctorCheckJSON `json:"checks"`
}

func domainFromURL(raw string) string {
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return u.Hostname()
}

func cmdDoctor(args []string) error {
	fs := flag.NewFlagSet("doctor", flag.ExitOnError)
	data := dataFlag(fs)
	listen := fs.String("listen", envOr("CLOWDER_LISTEN", "127.0.0.1:8787"), "адрес службы")
	rawURL := fs.String("url", os.Getenv("CLOWDER_URL"), "адрес сервера (https://…)")
	asJSON := fs.Bool("json", false, "вывести отчёт в формате JSON")
	ufwStatus := fs.String("ufw", os.Getenv("CLOWDER_DOCTOR_UFW"), "статус ufw (для install.sh doctor)")
	fs.Parse(args)
	env := doctor.Env{
		Version:   version,
		KeyLine:   releaseKeyLine(),
		DataDir:   *data,
		Listen:    *listen,
		URL:       *rawURL,
		S3Config:  s3ConfigPath(),
		AptConf:   "/etc/apt/apt.conf.d",
		HTTP:      &http.Client{Timeout: 20 * time.Second},
		Now:       time.Now,
		FreeSpace: freeSpace,
		UFWStatus: *ufwStatus,
	}
	if p, err := exec.LookPath("systemctl"); err == nil {
		env.Systemctl = p
	}
	if p, err := exec.LookPath("timedatectl"); err == nil {
		env.Timedatectl = p
	}
	if p, err := exec.LookPath("apt-config"); err == nil {
		env.AptConfig = p
		env.UnattendedUpgrade = "/usr/bin/unattended-upgrade"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	results := doctor.Run(ctx, env)
	counts := map[doctor.Level]int{}
	dbOK := false
	svcOK := false
	for _, r := range results {
		counts[r.Level]++
		if r.Check == "база" && r.Level == doctor.OK {
			dbOK = true
		}
		if r.Check == "служба" && r.Level != doctor.Fail {
			svcOK = true
		}
	}
	healthy := doctor.Healthy(results)
	if *asJSON {
		_, statErr := os.Stat(filepath.Join(*data, store.DBFileName))
		checks := make([]doctorCheckJSON, 0, len(results))
		for _, r := range results {
			checks = append(checks, doctorCheckJSON{
				Check:   r.Check,
				Level:   r.Level.Code(),
				Message: r.Message,
			})
		}
		report := doctorReportJSON{
			Installed:      statErr == nil,
			Version:        version,
			Domain:         domainFromURL(*rawURL),
			URL:            *rawURL,
			Listen:         *listen,
			Healthy:        healthy,
			SetupCodeReady: statErr == nil && dbOK && svcOK,
			Summary: doctorSummaryJSON{
				OK:   counts[doctor.OK],
				Warn: counts[doctor.Warn],
				Fail: counts[doctor.Fail],
				Skip: counts[doctor.Skip],
			},
			Checks: checks,
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(report); err != nil {
			return err
		}
		if !healthy {
			return &silentExitError{err: errUnhealthy}
		}
		return nil
	}
	tw := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintf(tw, "clowder-server doctor %s\n", version)
	for _, r := range results {
		fmt.Fprintf(tw, "  %s\t%s\t%s\n", r.Level, r.Check, r.Message)
	}
	tw.Flush()
	fmt.Printf("Итого: ОК %d, внимание %d, ошибок %d\n", counts[doctor.OK], counts[doctor.Warn], counts[doctor.Fail])
	if !healthy {
		return errUnhealthy
	}
	return nil
}

// freeSpace: bytes an unprivileged user may still write on the file system of path.
func freeSpace(path string) (uint64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, err
	}
	return st.Bavail * uint64(st.Bsize), nil
}

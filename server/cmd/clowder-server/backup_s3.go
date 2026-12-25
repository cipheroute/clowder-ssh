package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/doctor"
	"github.com/cipheroute/clowder-ssh/server/internal/s3"
)

// defaultS3Config is where install.sh s3 writes the settings (0640
// root:clowder-s3, in a folder serve's unit hides and whose group serve
// does not have): read by backup only.
const defaultS3Config = "/etc/clowder/s3/s3.env"

func s3ConfigPath() string { return envOr("CLOWDER_S3_CONFIG", defaultS3Config) }

// uploadBackup sends the snapshot at path to S3, records the outcome in the
// backup folder for doctor and, with CLOWDER_S3_KEEP > 0, deletes older
// nightly snapshots there. Messages go to stderr: stdout is the path.
func uploadBackup(cfg s3.Config, path string) error {
	c, err := s3.New(cfg)
	if err != nil {
		return err
	}
	// Generous: a few GB over a slow link; each part has its own timeout.
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Hour)
	defer cancel()
	dir := filepath.Dir(path)
	key := c.Key(filepath.Base(path))
	st := s3.Status{At: time.Now().UTC(), Bucket: cfg.Bucket, Key: key, URL: c.ObjectURL(key)}
	up, err := c.PutFile(ctx, key, path)
	if err != nil {
		st.Error = err.Error()
		if werr := s3.WriteStatus(dir, st); werr != nil {
			fmt.Fprintln(os.Stderr, "внимание:", werr)
		}
		return fmt.Errorf("снимок сохранён здесь (%s), но в S3 не выгружен: %w", path, err)
	}
	st.OK, st.Bytes, st.Parts = true, up.Bytes, up.Parts
	if err := s3.WriteStatus(dir, st); err != nil {
		fmt.Fprintln(os.Stderr, "внимание:", err)
	}
	fmt.Fprintf(os.Stderr, "Выгружено в S3: %s/%s (%.1f МБ", cfg.Bucket, key, float64(up.Bytes)/(1<<20))
	if up.Parts > 1 {
		fmt.Fprintf(os.Stderr, ", %d частей", up.Parts)
	}
	fmt.Fprintln(os.Stderr, ")")
	if cfg.Keep > 0 {
		deleted, err := c.Prune(ctx, cfg.Keep)
		if len(deleted) > 0 {
			fmt.Fprintf(os.Stderr, "В S3 удалены старые снимки: %d (хранится %d)\n", len(deleted), cfg.Keep)
		}
		if err != nil {
			// Shown by status and doctor, not only in the journal.
			st.PruneError = err.Error()
			if werr := s3.WriteStatus(dir, st); werr != nil {
				fmt.Fprintln(os.Stderr, "внимание:", werr)
			}
			return fmt.Errorf("снимок выгружен, но старые в S3 не удалены: %w", err)
		}
	}
	return nil
}

// probeName is the object s3-check writes (not a snapshot name: Prune never touches it).
const probeName = "clowder-s3-check.txt"

// cmdS3Check tries the settings without a snapshot and without touching the
// upload status: install.sh s3 runs it on new settings before they replace
// the ones in use. It writes a small object; with CLOWDER_S3_KEEP > 0 it
// also lists the prefix and deletes the object (the rights Prune needs).
func cmdS3Check(args []string) error {
	fs := flag.NewFlagSet("s3-check", flag.ExitOnError)
	fs.Parse(args)
	cfg, err := s3.LoadConfig(s3ConfigPath())
	if err != nil {
		return err
	}
	c, err := s3.New(cfg)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	key := c.Key(probeName)
	host, _ := os.Hostname()
	body := fmt.Sprintf("clowder-server %s, %s, %s: проверка записи (install.sh s3)\n", version, host, time.Now().UTC().Format(time.RFC3339))
	if err := c.PutBytes(ctx, key, []byte(body)); err != nil {
		return fmt.Errorf("запись в %s: %w", cfg.Bucket, err)
	}
	rights := "запись"
	if cfg.Keep > 0 {
		if _, err := c.List(ctx, cfg.Prefix); err != nil {
			return fmt.Errorf("CLOWDER_S3_KEEP=%d: нужен список объектов: %w", cfg.Keep, err)
		}
		if err := c.Delete(ctx, key); err != nil {
			return fmt.Errorf("CLOWDER_S3_KEEP=%d: нужно удаление: %w", cfg.Keep, err)
		}
		rights = "запись, список и удаление"
	}
	fmt.Printf("S3 в порядке: %s/%s (%s).\n", cfg.Bucket, cfg.Prefix, rights)
	return nil
}

// s3Status describes the S3 settings and the last upload for status.
func s3Status(backupDir string) string {
	cfg, err := s3.LoadConfig(s3ConfigPath())
	if errors.Is(err, s3.ErrNotConfigured) {
		return "не настроена (install.sh s3)"
	}
	if err != nil {
		return "ошибка настроек: " + err.Error()
	}
	line := cfg.Bucket + "/" + cfg.Prefix
	st, err := s3.ReadStatus(backupDir)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return line + ", выгрузок ещё не было"
	case err != nil:
		return line + ", " + err.Error()
	case st.OK:
		return fmt.Sprintf("%s, последняя выгрузка %s назад (%s)", line, doctor.Ago(time.Since(st.At)), filepath.Base(st.Key))
	default:
		return fmt.Sprintf("%s, последняя выгрузка НЕ удалась %s назад: %s", line, doctor.Ago(time.Since(st.At)), st.Error)
	}
}

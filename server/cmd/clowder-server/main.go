// Command clowder-server is the Clowder project server (stage B): a small
// HTTPS-behind-Caddy service that stores end-to-end encrypted project data.
//
// Usage: clowder-server <command> [flags]. Run "clowder-server help".
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/api"
	"github.com/cipheroute/clowder-ssh/server/internal/release"
	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// version is set at build time: -ldflags "-X main.version=1.0.0".
var version = "dev"

const usage = `clowder-server — сервер проектов Clowder

Команды:
  serve                      запустить сервер (--listen, --data)
  setup-code                 одноразовый код регистрации (--role user|admin, по умолчанию user;
                             --create-projects, --ttl 24h, --url https://…, --out ФАЙЛ, --plain)
  backup                     снимок базы в <data>/backups (--keep 14, --prefix clowder); если есть
                             настройки S3 (CLOWDER_S3_CONFIG, по умолчанию /etc/clowder/s3/s3.env) —
                             и в S3 (--s3 — обязательно, --no-s3 — нет)
  restore ФАЙЛ               восстановить базу из снимка (служба должна быть остановлена)
  status                     версия, схема, число учёток/проектов/предметов, последний бэкап (--json)
  s3-check                   проверить настройки S3 записью маленького объекта (без снимка)
  doctor                     проверка: база, права, место, бэкап и S3, служба, HTTPS и сертификат,
                             порт 80, часы, systemd, автообновления (--json; код 1 — есть ошибки)
  users list                 учётные записи
  users disable ИМЯ [--force] отключить: как удаление из всех проектов (--force — и единственного владельца)
  users enable ИМЯ           включить (в проекты — только по новому приглашению)
  users allow-create ИМЯ     разрешить создавать проекты (--off — запретить; и для admin)
  users set-role ИМЯ --role admin|user   сменить роль на сервере
  prune --keep N [--project P]  оставить N последних ревизий каждого предмета (текущую всегда), сжать базу
  purge-deleted [--older-than 720h]  стереть данные удалённых проектов
  users delete ИМЯ           удалить учётку (как disable, плюс имя свободно и ключи стёрты)
  migrate                    применить миграции и выйти
  verify-release ПАПКА [ФАЙЛ…]  проверить подпись SHA256SUMS ключом релизов этой программы
                             и суммы файлов (код 3 — в программе нет ключа)
  version                    показать версию

Флаги по умолчанию берутся из окружения: CLOWDER_DATA (папка данных,
по умолчанию /var/lib/clowder), CLOWDER_LISTEN (адрес, по умолчанию 127.0.0.1:8787).
`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	cmd, args := os.Args[1], os.Args[2:]
	var err error
	switch cmd {
	case "serve":
		err = cmdServe(args)
	case "setup-code":
		err = cmdSetupCode(args)
	case "backup":
		err = cmdBackup(args)
	case "restore":
		err = cmdRestore(args)
	case "status":
		err = cmdStatus(args)
	case "doctor":
		err = cmdDoctor(args)
	case "s3-check":
		err = cmdS3Check(args)
	case "users":
		err = cmdUsers(args)
	case "migrate":
		err = cmdMigrate(args)
	case "prune":
		err = cmdPrune(args)
	case "purge-deleted":
		err = cmdPurgeDeleted(args)
	case "verify-release":
		err = cmdVerifyRelease(args)
	case "version", "--version", "-v":
		fmt.Println(version)
	case "help", "--help", "-h":
		fmt.Print(usage)
	default:
		fmt.Fprintf(os.Stderr, "неизвестная команда %q\n\n%s", cmd, usage)
		os.Exit(2)
	}
	if err != nil {
		var se *silentExitError
		if !errors.As(err, &se) {
			fmt.Fprintln(os.Stderr, "ошибка:", err)
		}
		if errors.Is(err, release.ErrNoKey) {
			os.Exit(exitNoKey)
		}
		os.Exit(1)
	}
}

// silentExitError marks an error whose machine-readable output was already
// written (e.g. --json), so main exits 1 without appending text to stderr.
type silentExitError struct{ err error }

func (e *silentExitError) Error() string { return e.err.Error() }
func (e *silentExitError) Unwrap() error { return e.err }

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func envInt(key string, def int64) int64 {
	if v, err := strconv.ParseInt(os.Getenv(key), 10, 64); err == nil && v > 0 {
		return v
	}
	return def
}

func dataFlag(fs *flag.FlagSet) *string {
	return fs.String("data", envOr("CLOWDER_DATA", "/var/lib/clowder"), "папка данных (база, бэкапы)")
}

func cmdServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	data := dataFlag(fs)
	listen := fs.String("listen", envOr("CLOWDER_LISTEN", "127.0.0.1:8787"), "адрес HTTP (за Caddy)")
	trustProxy := fs.Bool("trust-proxy", true, "брать IP клиента из X-Forwarded-For для запросов с loopback")
	projectMB := fs.Int64("max-project-mb", envInt("CLOWDER_MAX_PROJECT_MB", 50), "квота проекта (текущие версии), МБ")
	historyMB := fs.Int64("max-history-mb", envInt("CLOWDER_MAX_HISTORY_MB", 500), "квота истории проекта (все ревизии), МБ")
	fs.Parse(args)
	limits := api.DefaultLimits
	limits.MaxProjectBytes = *projectMB << 20
	limits.MaxStoredBytes = *historyMB << 20

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	unlock, err := store.Lock(*data)
	if err != nil {
		return err
	}
	defer unlock()
	st, err := store.Open(ctx, *data)
	if err != nil {
		return err
	}
	defer st.Close()

	logger := log.New(os.Stderr, "", log.LstdFlags)
	srv := api.New(st, api.Config{Version: version, TrustProxy: *trustProxy, Logger: logger, Limits: limits})
	httpSrv := newHTTPServer(*listen, srv.Handler(), defaultTimeouts())
	errCh := make(chan error, 1)
	go func() {
		logger.Printf("clowder-server %s: %s, данные %s", version, *listen, *data)
		errCh <- httpSrv.ListenAndServe()
	}()
	select {
	case err := <-errCh:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	case <-ctx.Done():
		logger.Printf("остановка")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		srv.Shutdown()
		if err := httpSrv.Shutdown(shutdownCtx); err != nil {
			return err
		}
	}
	return nil
}

// serverTimeouts of the HTTP server.
type serverTimeouts struct {
	ReadHeader, Read, Write, Idle time.Duration
}

func defaultTimeouts() serverTimeouts {
	// Write bounds a response to a client that stops reading (L9); the event
	// stream clears its own deadline. batch and rotate extend Read for their
	// bodies (api.admitBody).
	return serverTimeouts{ReadHeader: 10 * time.Second, Read: 2 * time.Minute, Write: 10 * time.Minute, Idle: 2 * time.Minute}
}

func newHTTPServer(addr string, h http.Handler, t serverTimeouts) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           h,
		ReadHeaderTimeout: t.ReadHeader,
		ReadTimeout:       t.Read,
		WriteTimeout:      t.Write,
		IdleTimeout:       t.Idle,
		MaxHeaderBytes:    32 << 10,
	}
}

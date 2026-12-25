package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/s3"
	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// Maintenance commands (docs/clowder/server-design.md 8.2–8.3). They work on
// the same database as the running server (SQLite WAL), except "restore",
// which needs the server stopped.

// openStore opens the existing database without creating or migrating it
// (L27): a new release run by hand must not upgrade the schema under the
// running server.
func openStore(data string) (*store.Store, error) {
	return store.OpenExisting(context.Background(), data)
}

// setupPasteCode is what the user pastes into Clowder: the server URL and
// the code in one string (the same field as invites, told apart by prefix).
func setupPasteCode(url, code string) string {
	b, _ := json.Marshal(map[string]string{"url": url, "code": code})
	return "clowder:setup:1:" + base64.RawURLEncoding.EncodeToString(b)
}

func cmdSetupCode(args []string) error {
	fs := flag.NewFlagSet("setup-code", flag.ExitOnError)
	data := dataFlag(fs)
	role := fs.String("role", "user", "роль на сервере: user (по умолчанию) или admin")
	create := fs.Bool("create-projects", false, "разрешить создавать проекты (коды admin разрешают всегда)")
	ttl := fs.Duration("ttl", 24*time.Hour, "срок действия")
	url := fs.String("url", os.Getenv("CLOWDER_URL"), "адрес сервера для кода вставки (https://…)")
	out := fs.String("out", "", "записать код в файл (0600) вместо вывода на экран; файл пишет пользователь службы")
	plain := fs.Bool("plain", false, "вывести только код (для перенаправления: setup-code --plain > файл)")
	fs.Parse(args)
	// Open --out exclusively before making the code: an existing file (and
	// its mode) is never reused, and a refusal leaves no code nobody saw (L14).
	var outFile *os.File
	if *out != "" {
		f, err := os.OpenFile(*out, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return fmt.Errorf("--out: %w", err)
		}
		outFile = f
		defer func() {
			if outFile != nil {
				outFile.Close()
				os.Remove(*out)
			}
		}()
	}
	st, err := openStore(*data)
	if err != nil {
		return err
	}
	defer st.Close()
	code, err := st.CreateSetupCode(context.Background(), *role, *create, *ttl)
	if err != nil {
		return err
	}
	text := code.Code
	if *url != "" {
		text = setupPasteCode(strings.TrimRight(*url, "/"), code.Code)
	}
	if *plain {
		fmt.Println(text)
		return nil
	}
	if outFile != nil {
		_, err := outFile.WriteString(text + "\n")
		if cerr := outFile.Close(); err == nil {
			err = cerr
		}
		outFile = nil
		if err != nil {
			return err
		}
		fmt.Printf("Код (%s, до %s) записан в %s\n", code.Role, code.ExpiresAt.Local().Format("02.01.2006 15:04"), *out)
		return nil
	}
	fmt.Printf("Одноразовый код регистрации (%s), действует до %s:\n\n  %s\n\n", code.Role,
		code.ExpiresAt.Local().Format("02.01.2006 15:04"), text)
	fmt.Println("Вставьте его в Clowder → Проекты → «Вставить приглашение».")
	return nil
}

func cmdBackup(args []string) error {
	fs := flag.NewFlagSet("backup", flag.ExitOnError)
	data := dataFlag(fs)
	keep := fs.Int("keep", 14, "сколько последних снимков с этим префиксом хранить (0 — все)")
	prefix := fs.String("prefix", "clowder", "префикс имени файла")
	mustS3 := fs.Bool("s3", false, "выгрузить снимок в S3; ошибка, если выгрузка не настроена (по умолчанию — выгрузить, если настроена)")
	noS3 := fs.Bool("no-s3", false, "не выгружать в S3, даже если настроено")
	fs.Parse(args)
	if *mustS3 && *noS3 {
		return errors.New("--s3 и --no-s3 вместе")
	}
	// The local snapshot comes first: broken S3 settings are reported after it.
	var cfg s3.Config
	upload, cfgErr := false, error(nil)
	if !*noS3 {
		c, err := s3.LoadConfig(s3ConfigPath())
		switch {
		case err == nil:
			cfg, upload = c, true
		case errors.Is(err, s3.ErrNotConfigured):
			if *mustS3 {
				cfgErr = fmt.Errorf("--s3: нет настроек %s (install.sh s3)", s3ConfigPath())
			}
		default:
			cfgErr = err
		}
	}
	st, err := openStore(*data)
	if err != nil {
		return err
	}
	path, err := st.Backup(context.Background(), filepath.Join(*data, store.BackupDir), *prefix, *keep)
	// The upload reads only the finished file: let the database go first,
	// or restore would be refused for as long as a big upload takes.
	st.Close()
	if err != nil {
		return err
	}
	fmt.Println(path)
	if cfgErr != nil {
		return fmt.Errorf("снимок сохранён, но в S3 не выгружен: %w", cfgErr)
	}
	if upload {
		return uploadBackup(cfg, path)
	}
	return nil
}

func cmdRestore(args []string) error {
	fs := flag.NewFlagSet("restore", flag.ExitOnError)
	data := dataFlag(fs)
	keepSchema := fs.Bool("keep-schema", false, "оставить схему снимка (install.sh rollback: базу затем откроет прежняя программа)")
	fs.Parse(args)
	if fs.NArg() != 1 {
		return errors.New("укажите файл снимка: clowder-server restore [--keep-schema] <файл>")
	}
	res, err := store.Restore(context.Background(), *data, fs.Arg(0), store.RestoreOptions{KeepSchema: *keepSchema})
	if err != nil {
		if res.Kept != "" {
			fmt.Fprintf(os.Stderr, "Прежняя база сохранена: %s\n", res.Kept)
		}
		return err
	}
	fmt.Printf("База восстановлена из %s.\n", fs.Arg(0))
	if res.Kept != "" {
		fmt.Printf("Прежняя база сохранена: %s\n", res.Kept)
	}
	if res.Carried {
		fmt.Println("Удаления участников и проектов, отключения учёток, смены паролей и ключей, сделанные после снимка, сохранены.")
	} else {
		fmt.Println("ВНИМАНИЕ: изменения участников после снимка не перенесены: живой базы этого сервера нет.")
		fmt.Println("Удаления участников, отключения учёток и смены паролей после снимка не действуют:")
		fmt.Println("владельцам проверить участников до смены ключа.")
	}
	fmt.Println("Все сессии завершены, открытые приглашения и коды первого входа отменены,")
	fmt.Println("владельцам всех проектов будет предложено сменить ключ.")
	fmt.Println("У сервера новый instanceId: клиенты увидят, что данные вернулись назад, и спросят, прежде чем что-то менять.")
	return nil
}

type statusReportJSON struct {
	Installed        bool   `json:"installed"`
	Version          string `json:"version"`
	Domain           string `json:"domain"`
	URL              string `json:"url"`
	Listen           string `json:"listen"`
	Healthy          bool   `json:"healthy"`
	SetupCodeReady   bool   `json:"setupCodeReady"`
	SchemaVersion    int    `json:"schemaVersion"`
	InstanceID       string `json:"instanceId"`
	Accounts         int64  `json:"accounts"`
	Projects         int64  `json:"projects"`
	Items            int64  `json:"items"`
	Revisions        int64  `json:"revisions"`
	Sessions         int64  `json:"sessions"`
	DBBytes          int64  `json:"dbBytes"`
	ActiveSetupCodes int64  `json:"activeSetupCodes"`
	Backups          int    `json:"backups"`
	Error            string `json:"error,omitempty"`
}

func probeLocalInfo(ctx context.Context, listen, wantInstance string) bool {
	if listen == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+listen+"/v1/info", nil)
	if err != nil {
		return false
	}
	res, err := (&http.Client{Timeout: 3 * time.Second}).Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return false
	}
	var info struct {
		InstanceID string `json:"instanceId"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<16)).Decode(&info); err != nil {
		return false
	}
	return wantInstance == "" || info.InstanceID == wantInstance
}

func cmdStatus(args []string) error {
	fs := flag.NewFlagSet("status", flag.ExitOnError)
	data := dataFlag(fs)
	listen := fs.String("listen", envOr("CLOWDER_LISTEN", "127.0.0.1:8787"), "адрес службы")
	rawURL := fs.String("url", os.Getenv("CLOWDER_URL"), "адрес сервера (https://…)")
	asJSON := fs.Bool("json", false, "вывести состояние в формате JSON")
	fs.Parse(args)
	st, err := openStore(*data)
	if err != nil {
		if *asJSON {
			rep := statusReportJSON{
				Installed: false,
				Version:   version,
				Domain:    domainFromURL(*rawURL),
				URL:       *rawURL,
				Listen:    *listen,
				Error:     err.Error(),
			}
			enc := json.NewEncoder(os.Stdout)
			enc.SetEscapeHTML(false)
			_ = enc.Encode(rep)
			return &silentExitError{err: err}
		}
		return err
	}
	defer st.Close()
	ctx := context.Background()
	id, _ := st.InstanceID(ctx)
	schema, _ := st.DatabaseVersion(ctx)
	stats, err := st.Stats(ctx)
	if err != nil {
		return err
	}
	backups, _ := store.ListBackups(filepath.Join(*data, store.BackupDir), "clowder")
	if *asJSON {
		activeCodes, _ := st.ActiveSetupCodeCount(ctx)
		healthy := probeLocalInfo(ctx, *listen, id)
		rep := statusReportJSON{
			Installed:        true,
			Version:          version,
			Domain:           domainFromURL(*rawURL),
			URL:              *rawURL,
			Listen:           *listen,
			Healthy:          healthy,
			SetupCodeReady:   healthy,
			SchemaVersion:    schema,
			InstanceID:       id,
			Accounts:         stats.Accounts,
			Projects:         stats.Projects,
			Items:            stats.Items,
			Revisions:        stats.Revisions,
			Sessions:         stats.Sessions,
			DBBytes:          stats.DBBytes,
			ActiveSetupCodes: activeCodes,
			Backups:          len(backups),
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetEscapeHTML(false)
		return enc.Encode(rep)
	}
	fmt.Printf("версия программы: %s\n", version)
	fmt.Printf("ключ релизов:     %s\n", releaseKeyLine())
	fmt.Printf("схема базы:       %d\n", schema)
	fmt.Printf("instanceId:       %s\n", id)
	fmt.Printf("база:             %s (%.1f МБ)\n", st.Path, float64(stats.DBBytes)/(1<<20))
	fmt.Printf("учётных записей:  %d, сессий: %d\n", stats.Accounts, stats.Sessions)
	fmt.Printf("проектов:         %d, предметов: %d, ревизий: %d\n", stats.Projects, stats.Items, stats.Revisions)
	fmt.Printf("выгрузка в S3:    %s\n", s3Status(filepath.Join(*data, store.BackupDir)))
	if len(backups) == 0 {
		fmt.Println("последний бэкап:  нет")
	} else if fi, err := os.Stat(backups[0]); err == nil {
		fmt.Printf("последний бэкап:  %s (%s назад), всего %d\n", filepath.Base(backups[0]),
			time.Since(fi.ModTime()).Round(time.Minute), len(backups))
	}
	return nil
}

func cmdUsers(args []string) error {
	if len(args) == 0 {
		return errors.New("users list | disable ИМЯ | enable ИМЯ | allow-create ИМЯ [--off]")
	}
	sub, rest := args[0], args[1:]
	opts, name, err := parseUsersArgs(sub, rest)
	if err != nil {
		return err
	}
	data, off, force := &opts.data, &opts.off, &opts.force
	st, err := openStore(*data)
	if err != nil {
		return err
	}
	defer st.Close()
	ctx := context.Background()
	switch sub {
	case "list":
		accounts, err := st.ListAccounts(ctx)
		if err != nil {
			return err
		}
		tw := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
		fmt.Fprintln(tw, "ИМЯ\tОТОБРАЖАЕМОЕ\tРОЛЬ\tПРОЕКТЫ\tСОСТОЯНИЕ\tСОЗДАН")
		for _, a := range accounts {
			create, state := "нет", "активна"
			if a.CanCreateProjects {
				create = "может создавать"
			}
			if a.Disabled {
				state = "отключена"
			}
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n", a.Username, a.DisplayName, a.ServerRole, create, state, a.CreatedAt.Format("02.01.2006"))
		}
		return tw.Flush()
	case "delete":
		if name == "" {
			return errors.New("укажите имя учётной записи")
		}
		if err := st.DeleteAccount(ctx, name); err != nil {
			return err
		}
		fmt.Printf("%s удалена: удалена из своих проектов, ключи и проверочные данные стёрты, имя свободно.\n", name)
		return nil
	case "disable", "enable":
		if name == "" {
			return errors.New("укажите имя учётной записи")
		}
		if sub == "disable" {
			if err := st.DisableAccount(ctx, name, *force); err != nil {
				return err
			}
			fmt.Printf("%s отключена: сессии завершены, она удалена из своих проектов (обёртки ключей и её приглашения отозваны),\n", name)
			fmt.Println("владельцам этих проектов будет предложено сменить ключ. Потоки SSE закроются в течение 25 с.")
			return nil
		}
		if err := st.EnableAccount(ctx, name); err != nil {
			return err
		}
		fmt.Printf("%s включена. В проекты она не возвращается: нужно новое приглашение.\n", name)
		return nil
	case "allow-create":
		if name == "" {
			return errors.New("укажите имя учётной записи")
		}
		if err := st.SetCanCreateProjects(ctx, name, !*off); err != nil {
			return err
		}
		if *off {
			fmt.Printf("%s: создание проектов запрещено.\n", name)
		} else {
			fmt.Printf("%s: создание проектов разрешено.\n", name)
		}
		return nil
	case "set-role":
		role := opts.role
		if name == "" || (role != "admin" && role != "user") {
			return errors.New("users set-role ИМЯ --role admin|user")
		}
		if err := st.SetServerRole(ctx, name, role); err != nil {
			return err
		}
		fmt.Printf("%s: роль на сервере — %s.\n", name, role)
		return nil
	default:
		return fmt.Errorf("неизвестная подкоманда users %q", sub)
	}
}

func cmdPrune(args []string) error {
	fs := flag.NewFlagSet("prune", flag.ExitOnError)
	data := dataFlag(fs)
	keep := fs.Int("keep", 0, "сколько последних ревизий каждого предмета оставить (≥ 1)")
	project := fs.String("project", "", "только этот проект (по умолчанию все)")
	fs.Parse(args)
	if *keep < 1 {
		return errors.New("укажите --keep N (N ≥ 1)")
	}
	st, err := openStore(*data)
	if err != nil {
		return err
	}
	defer st.Close()
	n, err := st.PruneHistory(context.Background(), *keep, *project)
	if err != nil {
		return err
	}
	fmt.Printf("Удалено ревизий: %d; база сжата.\n", n)
	return nil
}

func cmdPurgeDeleted(args []string) error {
	fs := flag.NewFlagSet("purge-deleted", flag.ExitOnError)
	data := dataFlag(fs)
	older := fs.Duration("older-than", 30*24*time.Hour, "удалённые не меньше этого времени назад")
	fs.Parse(args)
	st, err := openStore(*data)
	if err != nil {
		return err
	}
	defer st.Close()
	n, err := st.PurgeDeleted(context.Background(), *older)
	if err != nil {
		return err
	}
	fmt.Printf("Стёрто удалённых проектов: %d.\n", n)
	return nil
}

func cmdMigrate(args []string) error {
	fs := flag.NewFlagSet("migrate", flag.ExitOnError)
	data := dataFlag(fs)
	fs.Parse(args)
	// Never migrate under a running server.
	unlock, err := store.Lock(*data)
	if err != nil {
		return err
	}
	defer unlock()
	st, err := store.Open(context.Background(), *data)
	if err != nil {
		return err
	}
	defer st.Close()
	v, err := st.DatabaseVersion(context.Background())
	if err != nil {
		return err
	}
	fmt.Printf("схема базы: %d\n", v)
	return nil
}

type usersOpts struct {
	data       string
	role       string
	off, force bool
}

// parseUsersArgs parses the arguments of "users SUB".
func parseUsersArgs(sub string, rest []string) (usersOpts, string, error) {
	var o usersOpts
	fs := flag.NewFlagSet("users "+sub, flag.ContinueOnError)
	fs.StringVar(&o.data, "data", envOr("CLOWDER_DATA", "/var/lib/clowder"), "папка данных (база, бэкапы)")
	fs.BoolVar(&o.off, "off", false, "для allow-create: запретить")
	fs.BoolVar(&o.force, "force", false, "для disable: отключить и единственного владельца проекта")
	fs.StringVar(&o.role, "role", "", "для set-role: admin или user")
	// The flag package stops at the first non-flag: parse again after each
	// name so "users allow-create bob --off" works (L13).
	var names []string
	for {
		if err := fs.Parse(rest); err != nil {
			return o, "", err
		}
		if fs.NArg() == 0 {
			break
		}
		names = append(names, fs.Arg(0))
		rest = fs.Args()[1:]
	}
	if len(names) > 1 {
		return o, "", fmt.Errorf("лишние аргументы: %q", names[1:])
	}
	name := ""
	if len(names) == 1 {
		name = strings.ToLower(names[0])
	}
	return o, name, nil
}

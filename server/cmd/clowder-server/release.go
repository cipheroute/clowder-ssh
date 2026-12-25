package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"

	"github.com/cipheroute/clowder-ssh/server/internal/release"
)

// exitNoKey: verify-release in a program built without a release key. install.sh
// tells it apart from a bad signature (exit 1).
const exitNoKey = 3

// cmdVerifyRelease checks DIR/SHA256SUMS.sig with the release key built into
// this program, then each named file against SHA256SUMS. install.sh runs the
// installed program on a downloaded release: trust stays with the key that
// came with the release already running, even if install.sh was swapped.
func cmdVerifyRelease(args []string) error {
	fs := flag.NewFlagSet("verify-release", flag.ExitOnError)
	fs.Parse(args)
	if fs.NArg() < 1 {
		return errors.New("verify-release ПАПКА [ФАЙЛ…]: папка с SHA256SUMS и SHA256SUMS.sig")
	}
	dir := fs.Arg(0)
	fp, err := release.Fingerprint()
	if err != nil {
		return err
	}
	sums, err := os.ReadFile(filepath.Join(dir, "SHA256SUMS"))
	if err != nil {
		return err
	}
	sig, err := os.ReadFile(filepath.Join(dir, "SHA256SUMS.sig"))
	if err != nil {
		return err
	}
	if err := release.VerifySums(sums, sig); err != nil {
		return fmt.Errorf("%w (ключ релизов %s)", err, fp)
	}
	fmt.Printf("Подпись SHA256SUMS верна (ключ релизов %s).\n", fp)
	for _, name := range fs.Args()[1:] {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			return err
		}
		if err := release.CheckFile(sums, name, data); err != nil {
			return err
		}
		fmt.Printf("%s: совпадает с SHA256SUMS.\n", name)
	}
	return nil
}

// releaseKeyLine describes the built-in release key for status and doctor.
func releaseKeyLine() string {
	fp, err := release.Fingerprint()
	if errors.Is(err, release.ErrNoKey) {
		return "нет (сборка без ключа: релизы проверяются только по --sha256)"
	}
	if err != nil {
		return "ошибка: " + err.Error()
	}
	return fp
}

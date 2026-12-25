package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cipheroute/clowder-ssh/server/internal/release"
)

// A program built without a release key says so (exit 3 in main), so
// install.sh does not take it for a bad signature. The signed paths are
// tested end to end with keyed builds in internal/installtest.
func TestVerifyReleaseWithoutKey(t *testing.T) {
	if _, err := release.PublicKey(); !errors.Is(err, release.ErrNoKey) {
		t.Skip("this build has a release key")
	}
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "SHA256SUMS"), []byte("x"), 0o644)
	os.WriteFile(filepath.Join(dir, "SHA256SUMS.sig"), make([]byte, 64), 0o644)
	if err := cmdVerifyRelease([]string{dir}); !errors.Is(err, release.ErrNoKey) {
		t.Fatalf("verify-release without a key: %v", err)
	}
	if line := releaseKeyLine(); !strings.HasPrefix(line, "нет") {
		t.Fatalf("status line: %q", line)
	}
}

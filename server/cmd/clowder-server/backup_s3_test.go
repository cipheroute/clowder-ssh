package main

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// The upload only reads the finished snapshot: the database is let go
// first, so restore is not refused for the hours a big upload may take.
func TestBackupReleasesTheDatabaseDuringUpload(t *testing.T) {
	dir := dataDir(t)
	arrived, release := make(chan struct{}, 1), make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case arrived <- struct{}{}:
		default:
		}
		<-release
	}))
	defer srv.Close()
	conf := filepath.Join(t.TempDir(), "s3.env")
	os.WriteFile(conf, []byte("CLOWDER_S3_ENDPOINT="+srv.URL+"\nCLOWDER_S3_BUCKET=team-backups\nCLOWDER_S3_ACCESS_KEY_ID=id\nCLOWDER_S3_SECRET_ACCESS_KEY=secret\n"), 0o600)
	t.Setenv("CLOWDER_S3_CONFIG", conf)
	done := make(chan error, 1)
	go func() { done <- cmdBackup([]string{"--data", dir, "--no-s3=false"}) }()
	select {
	case <-arrived:
	case err := <-done:
		t.Fatalf("backup ended before uploading: %v", err)
	case <-time.After(20 * time.Second):
		t.Fatal("no upload")
	}
	// Restore takes the database lock exclusively and at once: busy means
	// backup still holds it. (The bogus file then fails the check.)
	_, err := store.Restore(t.Context(), dir, filepath.Join(dir, "no-such-backup.db"), store.RestoreOptions{})
	close(release)
	<-done
	if errors.Is(err, store.ErrDataDirBusy) {
		t.Fatal("restore refused while backup was only uploading")
	}
}

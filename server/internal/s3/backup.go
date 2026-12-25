package s3

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// nightly matches the names of the nightly snapshots (backup --prefix
// clowder): only those are ever deleted by Prune.
var nightly = regexp.MustCompile(`^clowder-[0-9]{8}-[0-9]{6}(-[0-9]+)?\.db$`)

// Prune deletes all but the newest keep nightly snapshots under the
// prefix and returns the deleted keys. Other objects are left alone.
func (c *Client) Prune(ctx context.Context, keep int) ([]string, error) {
	if keep <= 0 {
		return nil, nil
	}
	objects, err := c.List(ctx, c.cfg.Prefix)
	if err != nil {
		return nil, err
	}
	var keys []string
	for _, o := range objects {
		if nightly.MatchString(strings.TrimPrefix(o.Key, c.cfg.Prefix)) {
			keys = append(keys, o.Key)
		}
	}
	// Names carry a sortable UTC timestamp.
	sort.Sort(sort.Reverse(sort.StringSlice(keys)))
	var deleted []string
	for i := keep; i < len(keys); i++ {
		if err := c.Delete(ctx, keys[i]); err != nil {
			return deleted, err
		}
		deleted = append(deleted, keys[i])
	}
	return deleted, nil
}

// StatusFile, in the backup folder, records the last upload for doctor.
const StatusFile = "s3-last.json"

// Status of the last upload attempt.
type Status struct {
	At     time.Time `json:"at"`
	OK     bool      `json:"ok"`
	Bucket string    `json:"bucket"`
	Key    string    `json:"key,omitempty"`
	URL    string    `json:"url,omitempty"` // the object's plain URL (doctor checks it is not public)
	Bytes  int64     `json:"bytes,omitempty"`
	Parts  int       `json:"parts,omitempty"`
	Error  string    `json:"error,omitempty"`
	// PruneError: the upload worked, deleting old snapshots did not.
	PruneError string `json:"pruneError,omitempty"`
}

// WriteStatus replaces the status file in dir.
func WriteStatus(dir string, st Status) error {
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := filepath.Join(dir, StatusFile+".tmp")
	if err := os.WriteFile(tmp, append(b, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(dir, StatusFile))
}

// ReadStatus reads the status file in dir (os.ErrNotExist: never uploaded).
func ReadStatus(dir string) (Status, error) {
	var st Status
	b, err := os.ReadFile(filepath.Join(dir, StatusFile))
	if err != nil {
		return st, err
	}
	if err := json.Unmarshal(b, &st); err != nil {
		return st, errors.New(StatusFile + ": " + err.Error())
	}
	return st, nil
}

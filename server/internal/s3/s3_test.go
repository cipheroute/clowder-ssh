package s3

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeS3 is a small path-style S3 for one bucket. It checks what a real
// one checks besides the signature (that is MinIO's job in minio_test.go):
// Content-Length, x-amz-content-sha256 and Content-MD5 against the body.
type fakeS3 struct {
	t      *testing.T
	bucket string

	mu       sync.Mutex
	objects  map[string][]byte
	uploads  map[string]map[int][]byte
	aborted  int
	requests []string
	// fail, if set, may answer a request instead of the fake (status, code).
	fail func(method, key string, q map[string][]string) (int, string)
	// completeError: CompleteMultipartUpload answers 200 with an <Error>.
	completeError bool
	pageSize      int
}

func newFake(t *testing.T) (*fakeS3, *Client) {
	f := &fakeS3{t: t, bucket: "team-backups", objects: map[string][]byte{}, uploads: map[string]map[int][]byte{}, pageSize: 2}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	c, err := New(Config{Endpoint: srv.URL, Bucket: f.bucket, Prefix: "clowder/", AccessKeyID: "id", SecretAccessKey: "secret"})
	if err != nil {
		t.Fatal(err)
	}
	c.backoff = func(int) time.Duration { return time.Millisecond }
	return f, c
}

func (f *fakeS3) errorXML(w http.ResponseWriter, status int, code string) {
	w.WriteHeader(status)
	fmt.Fprintf(w, "<Error><Code>%s</Code><Message>fake %s</Message></Error>", code, code)
}

func (f *fakeS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	path := strings.TrimPrefix(r.URL.Path, "/"+f.bucket)
	key := strings.TrimPrefix(path, "/")
	q := r.URL.Query()
	f.requests = append(f.requests, r.Method+" "+key+" "+r.URL.RawQuery)
	if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 Credential=id/") {
		f.errorXML(w, 403, "AccessDenied")
		return
	}
	if f.fail != nil {
		if status, code := f.fail(r.Method, key, q); status != 0 {
			f.errorXML(w, status, code)
			return
		}
	}
	body, _ := io.ReadAll(r.Body)
	if r.ContentLength != int64(len(body)) || len(r.TransferEncoding) > 0 {
		f.errorXML(w, 411, "MissingContentLength")
		return
	}
	sha := sha256.Sum256(body)
	if r.Header.Get("x-amz-content-sha256") != hex.EncodeToString(sha[:]) {
		f.errorXML(w, 400, "XAmzContentSHA256Mismatch")
		return
	}
	if m := r.Header.Get("Content-MD5"); m != "" {
		sum := md5.Sum(body)
		if m != base64.StdEncoding.EncodeToString(sum[:]) {
			f.errorXML(w, 400, "BadDigest")
			return
		}
	}
	md5hex := func(b []byte) string { s := md5.Sum(b); return `"` + hex.EncodeToString(s[:]) + `"` }
	switch {
	case r.Method == "PUT" && q.Has("partNumber"):
		parts := f.uploads[q.Get("uploadId")]
		if parts == nil {
			f.errorXML(w, 404, "NoSuchUpload")
			return
		}
		n, _ := strconv.Atoi(q.Get("partNumber"))
		parts[n] = body
		w.Header().Set("ETag", md5hex(body))
	case r.Method == "PUT":
		f.objects[key] = body
		w.Header().Set("ETag", md5hex(body))
	case r.Method == "POST" && q.Has("uploads"):
		id := fmt.Sprintf("upload-%d", len(f.uploads)+1)
		f.uploads[id] = map[int][]byte{}
		fmt.Fprintf(w, "<InitiateMultipartUploadResult><UploadId>%s</UploadId></InitiateMultipartUploadResult>", id)
	case r.Method == "POST" && q.Has("uploadId"):
		parts := f.uploads[q.Get("uploadId")]
		var doc struct {
			Parts []struct {
				Number int    `xml:"PartNumber"`
				ETag   string `xml:"ETag"`
			} `xml:"Part"`
		}
		if parts == nil || xml.Unmarshal(body, &doc) != nil {
			f.errorXML(w, 400, "MalformedXML")
			return
		}
		if f.completeError {
			fmt.Fprint(w, "<Error><Code>InternalError</Code><Message>failed after 200</Message></Error>")
			return
		}
		var all []byte
		for i, p := range doc.Parts {
			if p.Number != i+1 || p.ETag != md5hex(parts[p.Number]) {
				f.errorXML(w, 400, "InvalidPart")
				return
			}
			all = append(all, parts[p.Number]...)
		}
		f.objects[key] = all
		delete(f.uploads, q.Get("uploadId"))
		fmt.Fprint(w, "<CompleteMultipartUploadResult><Key>k</Key></CompleteMultipartUploadResult>")
	case r.Method == "DELETE" && q.Has("uploadId"):
		delete(f.uploads, q.Get("uploadId"))
		f.aborted++
		w.WriteHeader(204)
	case r.Method == "DELETE":
		delete(f.objects, key)
		w.WriteHeader(204)
	case r.Method == "HEAD":
		b, ok := f.objects[key]
		if !ok {
			w.WriteHeader(404)
			return
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(b)))
	case r.Method == "GET" && q.Get("list-type") == "2":
		var keys []string
		for k := range f.objects {
			if strings.HasPrefix(k, q.Get("prefix")) && k > q.Get("continuation-token") {
				keys = append(keys, k)
			}
		}
		sort.Strings(keys)
		more := len(keys) > f.pageSize
		if more {
			keys = keys[:f.pageSize]
		}
		fmt.Fprint(w, "<ListBucketResult>")
		for _, k := range keys {
			fmt.Fprintf(w, "<Contents><Key>%s</Key><Size>%d</Size><LastModified>2026-10-17T03:30:00.000Z</LastModified></Contents>", k, len(f.objects[k]))
		}
		if more {
			fmt.Fprintf(w, "<IsTruncated>true</IsTruncated><NextContinuationToken>%s</NextContinuationToken>", keys[len(keys)-1])
		}
		fmt.Fprint(w, "</ListBucketResult>")
	default:
		f.errorXML(w, 405, "MethodNotAllowed")
	}
}

func tempFile(t *testing.T, size int) (string, []byte) {
	t.Helper()
	b := make([]byte, size)
	rand.Read(b)
	path := filepath.Join(t.TempDir(), "clowder-20261017-033000.db")
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	return path, b
}

func TestPutSingle(t *testing.T) {
	f, c := newFake(t)
	path, data := tempFile(t, 300<<10)
	up, err := c.PutFile(context.Background(), c.Key("clowder-20261017-033000.db"), path)
	if err != nil {
		t.Fatal(err)
	}
	if up.Parts != 1 || up.Bytes != int64(len(data)) || !bytes.Equal(f.objects["clowder/clowder-20261017-033000.db"], data) {
		t.Fatalf("upload %+v; stored %d bytes", up, len(f.objects["clowder/clowder-20261017-033000.db"]))
	}
	if n, err := c.Head(context.Background(), up.Key); err != nil || n != int64(len(data)) {
		t.Fatalf("Head: %d %v", n, err)
	}
	// An empty file goes up as an empty object.
	empty := filepath.Join(t.TempDir(), "e.db")
	os.WriteFile(empty, nil, 0o600)
	if _, err := c.PutFile(context.Background(), "clowder/e.db", empty); err != nil {
		t.Fatalf("empty file: %v", err)
	}
}

func TestPutMultipart(t *testing.T) {
	f, c := newFake(t)
	c.multipartAbove, c.partSize = 1<<20, 400<<10
	path, data := tempFile(t, 1<<20+5)
	up, err := c.PutFile(context.Background(), "clowder/big.db", path)
	if err != nil {
		t.Fatal(err)
	}
	if up.Parts != 3 || !bytes.Equal(f.objects["clowder/big.db"], data) {
		t.Fatalf("multipart %+v, stored %d of %d bytes", up, len(f.objects["clowder/big.db"]), len(data))
	}
}

func TestRetriesTransientErrors(t *testing.T) {
	f, c := newFake(t)
	c.multipartAbove, c.partSize = 1<<20, 400<<10
	failures := map[string]int{}
	f.fail = func(method, key string, q map[string][]string) (int, string) {
		id := method + strings.Join(q["partNumber"], "")
		if failures[id] < 2 { // each request fails twice, then works
			failures[id]++
			return 503, "SlowDown"
		}
		return 0, ""
	}
	path, data := tempFile(t, 1<<20+5)
	if _, err := c.PutFile(context.Background(), "clowder/big.db", path); err != nil {
		t.Fatalf("after transient errors: %v", err)
	}
	if !bytes.Equal(f.objects["clowder/big.db"], data) {
		t.Fatal("stored object differs")
	}
}

func TestFailedMultipartIsAborted(t *testing.T) {
	f, c := newFake(t)
	c.multipartAbove, c.partSize = 1<<20, 400<<10
	f.fail = func(method, key string, q map[string][]string) (int, string) {
		if method == "PUT" && strings.Join(q["partNumber"], "") == "2" {
			return 403, "AccessDenied"
		}
		return 0, ""
	}
	path, _ := tempFile(t, 1<<20+5)
	_, err := c.PutFile(context.Background(), "clowder/big.db", path)
	var e *Error
	if !errors.As(err, &e) || e.Code != "AccessDenied" {
		t.Fatalf("error %v", err)
	}
	if f.aborted != 1 || len(f.uploads) != 0 {
		t.Fatalf("aborted %d, open uploads %d", f.aborted, len(f.uploads))
	}
	// A 403 is not retried.
	n := 0
	for _, r := range f.requests {
		if strings.Contains(r, "partNumber=2") {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("part 2 sent %d times", n)
	}

	// 200 with an <Error> body is a failure too.
	f.fail = nil
	f.completeError = true
	if _, err := c.PutFile(context.Background(), "clowder/big.db", path); err == nil || !strings.Contains(err.Error(), "InternalError") {
		t.Fatalf("complete with an error body: %v", err)
	}
	if _, ok := f.objects["clowder/big.db"]; ok || f.aborted != 2 {
		t.Fatalf("object stored or upload not aborted (%d)", f.aborted)
	}
}

func TestListAndPrune(t *testing.T) {
	f, c := newFake(t)
	for _, k := range []string{
		"clowder/clowder-20261013-033000.db", "clowder/clowder-20261014-033000.db",
		"clowder/clowder-20261015-033000.db", "clowder/clowder-20261016-033000.db",
		"clowder/clowder-20261016-033000-1.db", "clowder/pre-update-20261010-120000.db",
		"clowder/notes.txt", "other/clowder-20261001-033000.db",
	} {
		f.objects[k] = []byte(k)
	}
	objects, err := c.List(context.Background(), "clowder/")
	if err != nil || len(objects) != 7 { // three pages of two, then one
		t.Fatalf("List: %d objects, %v", len(objects), err)
	}
	deleted, err := c.Prune(context.Background(), 2)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"clowder/clowder-20261015-033000.db", "clowder/clowder-20261014-033000.db", "clowder/clowder-20261013-033000.db"}
	if strings.Join(deleted, " ") != strings.Join(want, " ") {
		t.Fatalf("pruned %v, want %v", deleted, want)
	}
	for _, k := range []string{"clowder/clowder-20261016-033000-1.db", "clowder/clowder-20261016-033000.db",
		"clowder/pre-update-20261010-120000.db", "clowder/notes.txt", "other/clowder-20261001-033000.db"} {
		if _, ok := f.objects[k]; !ok {
			t.Fatalf("%s was deleted", k)
		}
	}
	if d, err := c.Prune(context.Background(), 0); d != nil || err != nil {
		t.Fatalf("keep 0 must delete nothing: %v %v", d, err)
	}
}

func writeConfig(t *testing.T, body string, mode os.FileMode) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "s3.env")
	if err := os.WriteFile(path, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
	os.Chmod(path, mode)
	return path
}

func TestLoadConfig(t *testing.T) {
	good := `# Backblaze B2
CLOWDER_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com/
CLOWDER_S3_BUCKET=team-backups
CLOWDER_S3_PREFIX=vps1
CLOWDER_S3_ACCESS_KEY_ID="003abc"
CLOWDER_S3_SECRET_ACCESS_KEY=K003/se+cret=
CLOWDER_S3_KEEP=30
`
	c, err := LoadConfig(writeConfig(t, good, 0o640))
	if err != nil {
		t.Fatal(err)
	}
	if c.Endpoint != "https://s3.eu-central-003.backblazeb2.com" || c.Region != "eu-central-003" || c.Prefix != "vps1/" ||
		c.AccessKeyID != "003abc" || c.SecretAccessKey != "K003/se+cret=" || c.Keep != 30 {
		t.Fatalf("config %+v", c)
	}
	if _, err := LoadConfig(filepath.Join(t.TempDir(), "none")); !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("missing file: %v", err)
	}
	if _, err := LoadConfig(writeConfig(t, good, 0o644)); err == nil || !strings.Contains(err.Error(), "chmod 0640") {
		t.Fatalf("world-readable file: %v", err)
	}
	for _, bad := range []string{
		strings.Replace(good, "CLOWDER_S3_BUCKET", "CLOWDER_S3_BUCKT", 1),      // typo
		strings.Replace(good, "https://s3.eu", "http://s3.eu", 1),              // no TLS
		strings.Replace(good, "backblazeb2.com/", "backblazeb2.com/bucket", 1), // a path
		strings.Replace(good, "team-backups", "Team-Backups", 1),               // S3 names are lower case
		strings.Replace(good, "team-backups", "10.0.0.1", 1),
		strings.Replace(good, "KEEP=30", "KEEP=-1", 1),
		strings.Replace(good, "PREFIX=vps1", "PREFIX=/vps1", 1),
		strings.Replace(good, "CLOWDER_S3_SECRET_ACCESS_KEY=K003/se+cret=\n", "", 1),
		good + "not a line\n",
	} {
		if _, err := LoadConfig(writeConfig(t, bad, 0o640)); err == nil {
			t.Errorf("accepted:\n%s", bad)
		}
	}
	// Plain HTTP only to this machine.
	local := strings.Replace(good, "https://s3.eu-central-003.backblazeb2.com/", "http://127.0.0.1:9000", 1)
	if c, err := LoadConfig(writeConfig(t, local, 0o600)); err != nil || c.Region != "us-east-1" {
		t.Fatalf("local MinIO: %+v %v", c, err)
	}
}

func TestStatusFile(t *testing.T) {
	dir := t.TempDir()
	if _, err := ReadStatus(dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("no file: %v", err)
	}
	st := Status{At: time.Date(2026, 10, 17, 3, 30, 0, 0, time.UTC), OK: true, Bucket: "b", Key: "clowder/x.db", Bytes: 42}
	if err := WriteStatus(dir, st); err != nil {
		t.Fatal(err)
	}
	got, err := ReadStatus(dir)
	if err != nil || got != st {
		t.Fatalf("read back %+v %v", got, err)
	}
	if fi, _ := os.Stat(filepath.Join(dir, StatusFile)); fi.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", fi.Mode().Perm())
	}
}

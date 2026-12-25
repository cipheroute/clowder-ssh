package s3

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// Real S3 servers check every signature, Content-MD5 and payload hash:
// set CLOWDER_TEST_MINIO and/or CLOWDER_TEST_VERSITYGW to their binaries
// (MinIO no longer ships binaries; see server/README.md). Both run with a
// region, so a wrong one is refused as on B2 and AWS.

const testRegion = "eu-central-003"

type realServer struct {
	name, endpoint, keyID, secret string
}

func freeAddr(t *testing.T) string {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().String()
}

func throwaway() string {
	b := make([]byte, 12)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func startServer(t *testing.T, name, bin string, env []string, args ...string) {
	t.Helper()
	cmd := exec.Command(bin, args...)
	cmd.Env = append(os.Environ(), env...)
	log, _ := os.Create(filepath.Join(t.TempDir(), name+".log"))
	cmd.Stdout, cmd.Stderr = log, log
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
}

func waitTCP(t *testing.T, addr string) {
	t.Helper()
	for i := 0; i < 200; i++ {
		if c, err := net.Dial("tcp", addr); err == nil {
			c.Close()
			time.Sleep(200 * time.Millisecond)
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("server on %s did not start", addr)
}

func realServers(t *testing.T) []realServer {
	var out []realServer
	if bin := os.Getenv("CLOWDER_TEST_MINIO"); bin != "" {
		addr, user, pass := freeAddr(t), "clowdertest", throwaway()
		startServer(t, "minio", bin, []string{"MINIO_ROOT_USER=" + user, "MINIO_ROOT_PASSWORD=" + pass,
			"MINIO_BROWSER=off", "MINIO_SITE_REGION=" + testRegion},
			"server", t.TempDir(), "--address", addr, "--console-address", freeAddr(t))
		waitTCP(t, addr)
		out = append(out, realServer{"minio", "http://" + addr, user, pass})
	}
	if bin := os.Getenv("CLOWDER_TEST_VERSITYGW"); bin != "" {
		addr, user, pass := freeAddr(t), "clowdertest", throwaway()
		startServer(t, "versitygw", bin, []string{"ROOT_ACCESS_KEY=" + user, "ROOT_SECRET_KEY=" + pass},
			"--port", addr, "--region", testRegion, "posix", t.TempDir())
		waitTCP(t, addr)
		out = append(out, realServer{"versitygw", "http://" + addr, user, pass})
	}
	if len(out) == 0 {
		t.Skip("set CLOWDER_TEST_MINIO or CLOWDER_TEST_VERSITYGW to a server binary")
	}
	return out
}

func TestRealS3(t *testing.T) {
	for _, srv := range realServers(t) {
		t.Run(srv.name, func(t *testing.T) { exerciseReal(t, srv) })
	}
}

func exerciseReal(t *testing.T, srv realServer) {
	ctx := context.Background()
	cfg := Config{Endpoint: srv.endpoint, Region: testRegion, Bucket: "clowder-test", Prefix: "vps1/",
		AccessKeyID: srv.keyID, SecretAccessKey: srv.secret}
	c, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	c.backoff = func(int) time.Duration { return 100 * time.Millisecond }
	// Make the bucket (the client has no call for it: the owner makes it).
	if _, err := c.do(ctx, request{op: "CreateBucket", method: http.MethodPut}); err != nil {
		t.Fatalf("create bucket: %v", err)
	}

	get := func(key string) []byte {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, c.objectURL(key, nil).String(), nil)
		c.s.sign(req, emptySHA256, time.Now())
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		if res.StatusCode != 200 {
			t.Fatalf("GET %s: %d %s", key, res.StatusCode, b)
		}
		return b
	}

	// A single PUT, with a key that needs every kind of escaping.
	path, data := tempFile(t, 3<<20)
	key := c.Key("clowder-20261017-033000 a+b$=дата.db")
	if up, err := c.PutFile(ctx, key, path); err != nil || up.Parts != 1 {
		t.Fatalf("PutFile: %+v %v", up, err)
	}
	if !bytes.Equal(get(key), data) {
		t.Fatal("single PUT: stored bytes differ")
	}

	// Multipart: 5 MiB parts (the smallest S3 allows), the last one short.
	c.multipartAbove, c.partSize = 6<<20, 5<<20
	big, bigData := tempFile(t, 11<<20+7)
	if up, err := c.PutFile(ctx, c.Key("big.db"), big); err != nil || up.Parts != 3 {
		t.Fatalf("multipart: %+v %v", up, err)
	}
	if n, err := c.Head(ctx, c.Key("big.db")); err != nil || n != int64(len(bigData)) {
		t.Fatalf("Head big.db: %d %v", n, err)
	}
	if !bytes.Equal(get(c.Key("big.db")), bigData) {
		t.Fatal("multipart: stored bytes differ")
	}

	// List across pages and prune the nightly snapshots.
	small, _ := tempFile(t, 10)
	for i := 1; i <= 3; i++ {
		if _, err := c.PutFile(ctx, c.Key(fmt.Sprintf("clowder-2026101%d-033000.db", i)), small); err != nil {
			t.Fatal(err)
		}
	}
	deleted, err := c.Prune(ctx, 1)
	if err != nil || len(deleted) != 2 {
		t.Fatalf("Prune: %v %v", deleted, err)
	}
	objects, err := c.List(ctx, "vps1/")
	if err != nil || len(objects) != 3 { // the escaped key (not a nightly name), big.db, the newest nightly
		t.Fatalf("List after prune: %d %v (%v)", len(objects), err, objects)
	}

	// Nobody reads the bucket without a signature.
	res, err := http.Get(c.ObjectURL(key))
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode/100 == 2 {
		t.Fatalf("anonymous GET: %d", res.StatusCode)
	}

	// Wrong secret, wrong region: refused, not retried forever.
	for _, bad := range []Config{
		{Endpoint: cfg.Endpoint, Region: testRegion, Bucket: cfg.Bucket, AccessKeyID: cfg.AccessKeyID, SecretAccessKey: "wrong-" + srv.secret},
		{Endpoint: cfg.Endpoint, Region: "us-west-004", Bucket: cfg.Bucket, AccessKeyID: cfg.AccessKeyID, SecretAccessKey: srv.secret},
	} {
		bc, _ := New(bad)
		_, err := bc.PutFile(ctx, "vps1/x.db", small)
		var e *Error
		if !errors.As(err, &e) || e.Status/100 != 4 {
			t.Fatalf("bad config %s accepted or odd error: %v", bad.Region, err)
		}
		t.Logf("%s refused: %v", srv.name, err)
	}
}

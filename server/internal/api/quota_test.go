package api

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// M2: every row counts against the quota — ids and per-row overhead, not
// only ciphertext — so a project the quota accepts always fits in one rotate.
func TestQuotaCountsRowsAndRotateFits(t *testing.T) {
	e := newEnv(t, func(c *Config) {
		c.Limits = Limits{MaxItemBytes: 256 << 10, MaxProjectBytes: 1 << 20, MaxBatchOps: 500, MaxMetaBytes: 16 << 10}
	})
	owner, editor, _, p := e.team()
	written := map[string]int64{}
	hit := false
	for b := 0; b < 16 && !hit; b++ {
		var ops []map[string]any
		for i := 0; i < 500; i++ {
			id := fmt.Sprintf("%04d-%03d-", b, i) + strings.Repeat("x", 191)
			ops = append(ops, put(id, 0, "AA"))
		}
		r := e.batch(editor, p, ops...)
		switch r.status {
		case 200:
			for _, op := range ops {
				written[op["itemId"].(string)] = 1
			}
		case 413:
			if r.str("error") != "project_too_large" {
				t.Fatalf("413: %s", r.raw)
			}
			hit = true
		default:
			t.Fatalf("batch: %d %s", r.status, r.raw)
		}
	}
	if !hit {
		t.Fatalf("%d items with 200-character ids and 1-byte ciphertexts fit in a 1 MiB quota", len(written))
	}
	// An honest rotate carries every row and must be accepted.
	r := e.rotate(owner, p, rotation{from: 1, wraps: []string{owner.id, editor.id}, items: written, ct: "AA"})
	if r.status != 200 {
		t.Fatalf("rotate of a project the quota accepted: %d %s", r.status, r.raw)
	}
}

// M2: the rotate body limit follows the quota.
func TestRotateBodyLimitFollowsQuota(t *testing.T) {
	e := newEnv(t, func(c *Config) {
		c.Limits = Limits{MaxItemBytes: 256 << 10, MaxProjectBytes: 1 << 20, MaxBatchOps: 500, MaxMetaBytes: 16 << 10}
	})
	owner, _, _, p := e.team()
	body := []byte(`{"fromKeyVersion":1,"metaEnc":"AA","wraps":[],"items":[],"pad":"` + strings.Repeat("A", 8<<20) + `"}`)
	res, raw := e.raw("POST", "/v1/projects/"+p+"/rotate", owner.token, strings.NewReader(string(body)), int64(len(body)))
	if res.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("an 8 MiB rotate for a 1 MiB project: %d %s", res.StatusCode, raw)
	}
}

// M5: the stored history of a project is bounded; prune frees it.
func TestHistoryQuotaAndPrune(t *testing.T) {
	e := newEnv(t, func(c *Config) {
		c.Limits = Limits{MaxItemBytes: 256 << 10, MaxProjectBytes: 50 << 20, MaxBatchOps: 500, MaxMetaBytes: 16 << 10, MaxStoredBytes: 4 << 20}
	})
	_, editor, viewer, p := e.team()
	rev := int64(0)
	full := false
	for i := 0; i < 30; i++ {
		r := e.batch(editor, p, put("meta:paths", rev, rb(256<<10)))
		if r.status == 507 {
			if r.str("error") != "project_history_full" {
				t.Fatalf("507: %s", r.raw)
			}
			full = true
			break
		}
		e.expect(r, 200)
		rev++
	}
	if !full {
		t.Fatalf("%d revisions of 256 KiB fit in a 4 MiB history", rev)
	}
	var before int64
	e.st.DB.QueryRow(`SELECT stored_bytes FROM projects WHERE id = ?`, p).Scan(&before)
	if _, err := e.st.PruneHistory(context.Background(), 2, ""); err != nil {
		t.Fatal(err)
	}
	var after int64
	e.st.DB.QueryRow(`SELECT stored_bytes FROM projects WHERE id = ?`, p).Scan(&after)
	if after >= before {
		t.Fatalf("stored_bytes %d → %d after prune", before, after)
	}
	revs := e.expect(e.do("GET", "/v1/projects/"+p+"/items/meta:paths/revisions", viewer.token, nil), 200)
	if n := len(revs.body["revisions"].([]any)); n != 2 {
		t.Fatalf("%d revisions left, want 2", n)
	}
	if top := revs.body["revisions"].([]any)[0].(map[string]any)["revision"]; top != float64(rev) {
		t.Fatalf("the current revision is gone: top %v, want %d", top, rev)
	}
	e.expect(e.batch(editor, p, put("meta:paths", rev, rb(256<<10))), 200)
}

// L26: an owner deletes a project; members are told; the data can be purged.
func TestDeleteAndPurgeProject(t *testing.T) {
	e := newEnv(t)
	owner, editor, viewer, p := e.team()
	e.expect(e.batch(editor, p, put("h", 0, rb(20))), 200)
	inv := e.invite(owner, p, "viewer")
	se := e.openStream(editor)

	e.expect(e.do("DELETE", "/v1/projects/"+p, viewer.token, nil), 403, "forbidden_role")
	e.expect(e.do("DELETE", "/v1/projects/"+p, owner.token, nil), 204)
	if ev := se.next(t); ev.name != "removed" || ev.data["project"] != p {
		t.Fatalf("editor event: %+v", ev)
	}
	for _, path := range []string{"", "/changes", "/members"} {
		e.expect(e.do("GET", "/v1/projects/"+p+path, owner.token, nil), 404)
	}
	newcomer := e.register("newcomer", "user")
	e.expect(e.accept(newcomer, inv), 403, "invite_invalid")
	var blob []byte
	e.st.DB.QueryRow(`SELECT key_blob_enc FROM invites WHERE id = ?`, inv.id).Scan(&blob)
	if len(blob) != 0 {
		t.Fatal("a deleted project's invite keeps its key blob")
	}

	if n, err := e.st.PurgeDeleted(context.Background(), 0); err != nil || n != 1 {
		t.Fatalf("purge: %d, %v", n, err)
	}
	for _, table := range []string{"items", "item_revisions", "project_keys", "invites", "members", "audit_log", "projects"} {
		col := "project_id"
		if table == "projects" {
			col = "id"
		}
		var n int
		e.st.DB.QueryRow(`SELECT COUNT(*) FROM `+table+` WHERE `+col+` = ?`, p).Scan(&n)
		if n != 0 {
			t.Fatalf("%s still has %d rows of the purged project", table, n)
		}
	}
}

// L26: an account can be deleted (its key material wiped), but not while it
// is the only owner of a live project.
func TestDeleteAccount(t *testing.T) {
	e := newEnv(t)
	owner, editor, _, p := e.team()
	if err := e.st.DeleteAccount(context.Background(), "owner"); !errors.Is(err, store.ErrLastOwner) {
		t.Fatalf("deleting the sole owner: %v", err)
	}
	if err := e.st.DeleteAccount(context.Background(), "editor"); err != nil {
		t.Fatal(err)
	}
	var username string
	var boxPub, wrapped []byte
	var disabled sql.NullInt64
	e.st.DB.QueryRow(`SELECT username, box_pub, wrapped_account_key_pw, disabled_at FROM accounts WHERE id = ?`, editor.id).
		Scan(&username, &boxPub, &wrapped, &disabled)
	if username == "editor" || len(boxPub) != 0 || len(wrapped) != 0 || !disabled.Valid {
		t.Fatalf("deleted account: %q, %d, %d, %v", username, len(boxPub), len(wrapped), disabled.Valid)
	}
	members := e.expect(e.do("GET", "/v1/projects/"+p+"/members", owner.token, nil), 200)
	if len(members.body["members"].([]any)) != 2 {
		t.Fatalf("members after delete: %s", members.raw)
	}
	// The name is free again.
	body := registerBody("editor", rb(32), rb(32))
	body["setupCode"] = e.setupCode("user")
	e.expect(e.do("POST", "/v1/auth/register", "", body), 201)
	_ = time.Now
}

// Verify a full 256 KiB plaintext sealed with AES-256-GCM framing (+29 B:
// version + 12 B nonce + 16 B tag = 262,173 B) is accepted by batch, rotate,
// and restore without false 413 errors, while oversized items fail with
// structured item_too_large fields.
func TestFull256KiBSealedItemFitsAllEndpoints(t *testing.T) {
	e := newEnv(t)
	owner, editor, _, p := e.team()

	const sealed256KiB = (256 << 10) + 29
	bigCT := rb(sealed256KiB)
	e.expect(e.batch(editor, p, put("note:large-markdown", 0, bigCT)), 200)
	e.expect(e.rotate(owner, p, rotation{
		from:  1,
		wraps: []string{owner.id, editor.id},
		items: map[string]int64{"note:large-markdown": 1},
		ct:    rb(sealed256KiB),
	}), 200)
	e.expect(e.do("POST", "/v1/projects/"+p+"/items/note:large-markdown/restore", owner.token, map[string]any{
		"keyVersion": 2, "baseRevision": 1, "restoredFrom": 1, "ciphertext": rb(sealed256KiB),
	}), 200)

	tooBig := rb(DefaultLimits.MaxItemBytes + 1)
	r := e.expect(e.batch(editor, p, put("note:too-big", 0, tooBig)), 413, "item_too_large")
	if r.str("itemId") != "note:too-big" || r.body["size"] != float64(DefaultLimits.MaxItemBytes+1) || r.body["maxItemBytes"] != float64(DefaultLimits.MaxItemBytes) {
		t.Fatalf("item_too_large extra fields: %s", r.raw)
	}
	r = e.expect(e.do("POST", "/v1/projects/"+p+"/items/note:large-markdown/restore", editor.token, map[string]any{
		"keyVersion": 2, "baseRevision": 2, "restoredFrom": 1, "ciphertext": tooBig,
	}), 413, "item_too_large")
	if r.str("itemId") != "note:large-markdown" || r.body["maxItemBytes"] != float64(DefaultLimits.MaxItemBytes) {
		t.Fatalf("restore item_too_large extra fields: %s", r.raw)
	}
}

// Verify all 6 new Clowder v2 sync categories (notes, portForwarding,
// knownHosts, sftpBookmarks, snippets, aiRules) alongside hosts/credentials
// sync smoothly and return structured quota error details when exceeded.
func TestMultiCategorySyncAndStructuredQuotaErrors(t *testing.T) {
	e := newEnv(t, func(c *Config) {
		c.Limits = Limits{
			MaxItemBytes:    DefaultLimits.MaxItemBytes,
			MaxProjectBytes: 4096,
			MaxBatchOps:     500,
			MaxMetaBytes:    16 << 10,
			MaxStoredBytes:  6144,
		}
	})
	owner, editor, viewer, p := e.team()

	categoryIDs := []string{
		"host-uuid-1",
		"key-uuid-1",
		"note:550e8400-e29b-41d4-a716-446655440000",
		"pf:rule-01",
		"kh:192.0.2.10_22",
		"sftp:bookmark-prod-logs",
		"snip:deploy-pkg-1",
		"ai:rules.v1",
		"gc:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		"meta:paths",
	}
	ops := make([]map[string]any, 0, len(categoryIDs))
	for _, id := range categoryIDs {
		ops = append(ops, put(id, 0, rb(120)))
	}
	e.expect(e.batch(editor, p, ops...), 200)

	ch := e.expect(e.do("GET", "/v1/projects/"+p+"/changes?since=0", viewer.token, nil), 200)
	if got := len(ch.body["changes"].([]any)); got != len(categoryIDs) {
		t.Fatalf("synced %d items, want %d", got, len(categoryIDs))
	}

	// Exceeding MaxProjectBytes returns structured projectedBytes & maxProjectBytes.
	overProj := e.expect(e.batch(editor, p, put("note:huge", 0, rb(3000))), 413, "project_too_large")
	if overProj.body["maxProjectBytes"] != float64(4096) || overProj.body["projectedBytes"].(float64) <= 4096 {
		t.Fatalf("project_too_large details: %s", overProj.raw)
	}

	// Exceeding MaxStoredBytes returns 507 project_history_full with storedBytes & maxStoredBytes.
	var hitHistory bool
	for rev := int64(1); rev < 20; rev++ {
		r := e.batch(owner, p, put("note:550e8400-e29b-41d4-a716-446655440000", rev, rb(900)))
		if r.status == 507 {
			if r.str("error") != "project_history_full" || r.body["maxStoredBytes"] != float64(6144) || r.body["storedBytes"].(float64) <= 6144 {
				t.Fatalf("project_history_full details: %s", r.raw)
			}
			hitHistory = true
			break
		}
		e.expect(r, 200)
	}
	if !hitHistory {
		t.Fatal("expected project_history_full")
	}
}

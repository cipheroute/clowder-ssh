package api

import (
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"strconv"
)

// Items, revisions, history and the project journal:
// docs/clowder/server-design.md 6.1 and 6.4.
//
// An item is an opaque ciphertext (its kind is inside). Writes are batches
// of put/delete operations, each with the revision it was based on; the
// whole batch is applied or nothing is. A missing item is never "deleted":
// only an explicit delete (a tombstone revision) deletes. Every revision is
// kept; a rollback is a new revision with restoredFrom set.

const batchBodyLimit = 64 << 20

// Pages of /changes and /revisions are bounded by bytes as well as rows, so
// a page of big items cannot take hundreds of MiB (M4, M7). A page always
// has at least one row.
const (
	changesPageBytes   = 4 << 20
	revisionsPageBytes = 8 << 20
)

// Item ids come from clients (Clowder UUIDs, "prj.<p>.<id>" copies,
// "gc:<hmac>" group configs, "meta:paths").
var itemIDRe = regexp.MustCompile(`^[A-Za-z0-9._:~-]{1,200}$`)

func (s *Server) routesItems(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/projects/{p}/changes", s.authed(s.handleChanges))
	mux.HandleFunc("POST /v1/projects/{p}/batch", s.authed(s.handleBatch))
	mux.HandleFunc("GET /v1/projects/{p}/items/{id}/revisions", s.authed(s.handleRevisions))
	mux.HandleFunc("GET /v1/projects/{p}/items/{id}/revisions/{rev}", s.authed(s.handleRevisionGet))
	mux.HandleFunc("POST /v1/projects/{p}/items/{id}/restore", s.authed(s.handleItemRestore))
	mux.HandleFunc("GET /v1/projects/{p}/audit", s.authed(s.handleAudit))
	mux.HandleFunc("POST /v1/projects/{p}/rotate", s.authed(s.handleRotate))
}

type batchOp struct {
	Op           string `json:"op"`
	ItemID       string `json:"itemId"`
	BaseRevision int64  `json:"baseRevision"`
	Ciphertext   Blob   `json:"ciphertext"`
	RestoredFrom *int64 `json:"restoredFrom,omitempty"`
}

type conflict struct {
	ItemID   string `json:"itemId"`
	Revision int64  `json:"revision"`
}

type batchResult struct {
	ItemID   string `json:"itemId"`
	Revision int64  `json:"revision"`
	Seq      int64  `json:"seq"`
}

func (s *Server) validateOps(ops []batchOp) error {
	if len(ops) == 0 {
		return badRequest("ops is empty")
	}
	if len(ops) > s.cfg.Limits.MaxBatchOps {
		return badRequest("too many ops in one batch")
	}
	seen := make(map[string]bool, len(ops))
	for _, op := range ops {
		if op.Op != "put" && op.Op != "delete" {
			return badRequest("op must be put or delete")
		}
		// "." and ".." are dropped from URL paths by clients and the router:
		// such an item's history would be unreachable (L29).
		if !itemIDRe.MatchString(op.ItemID) || op.ItemID == "." || op.ItemID == ".." {
			return badRequest("invalid itemId")
		}
		if seen[op.ItemID] {
			return badRequest("an item appears twice in one batch: " + op.ItemID)
		}
		seen[op.ItemID] = true
		if op.BaseRevision < 0 {
			return badRequest("baseRevision must be >= 0")
		}
		if op.Op == "delete" && op.BaseRevision == 0 {
			return badRequest("nothing to delete: " + op.ItemID)
		}
		if len(op.Ciphertext) == 0 {
			return badRequest("ciphertext is required (a delete carries an encrypted tombstone)")
		}
		if len(op.Ciphertext) > s.cfg.Limits.MaxItemBytes {
			e := newError(http.StatusRequestEntityTooLarge, "item_too_large", "an item is larger than the server allows")
			e.Extra = map[string]any{"itemId": op.ItemID, "size": len(op.Ciphertext), "maxItemBytes": s.cfg.Limits.MaxItemBytes}
			return e
		}
		if op.RestoredFrom != nil && (*op.RestoredFrom < 1 || *op.RestoredFrom > op.BaseRevision) {
			return badRequest("restoredFrom must name an earlier revision of the item")
		}
	}
	return nil
}

func (s *Server) handleBatch(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	// Rights first: a body is read only for someone allowed to write (M3).
	if p, err := membership(s.st.DB, r.PathValue("p"), a.AccountID); err != nil {
		s.fail(w, r, err)
		return
	} else if err := requireRole(p, "owner", "editor"); err != nil {
		s.fail(w, r, err)
		return
	}
	release := s.admitBody(w, r)
	if release == nil {
		return
	}
	defer release()
	var req struct {
		KeyVersion int       `json:"keyVersion"`
		Ops        []batchOp `json:"ops"`
	}
	if err := decodeJSON(w, r, batchBodyLimit, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if err := s.validateOps(req.Ops); err != nil {
		s.fail(w, r, err)
		return
	}
	now := s.nowMs()
	ip := s.clientIP(r)
	var projectID string
	var seq int64
	results := make([]batchResult, 0, len(req.Ops))
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		p, err := membership(tx, r.PathValue("p"), a.AccountID)
		if err != nil {
			return err
		}
		projectID = p.ID
		if err := requireRole(p, "owner", "editor"); err != nil {
			return err
		}
		if req.KeyVersion != p.KeyVersion {
			return errKeyRotated
		}
		var conflicts []conflict
		var oldBytes, newBytes, historyBytes int64
		for _, op := range req.Ops {
			var rev, size int64
			err := tx.QueryRow(`SELECT revision, length(ciphertext) + length(item_id) + ? FROM items WHERE project_id = ? AND item_id = ?`,
				itemOverhead, p.ID, op.ItemID).Scan(&rev, &size)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if rev != op.BaseRevision {
				conflicts = append(conflicts, conflict{ItemID: op.ItemID, Revision: rev})
				continue
			}
			oldBytes += size
			newBytes += itemCharge(op.ItemID, op.Ciphertext)
			historyBytes += historyCharge(op.ItemID, op.Ciphertext)
			if op.RestoredFrom != nil {
				var n int
				if err := tx.QueryRow(`SELECT COUNT(*) FROM item_revisions WHERE project_id = ? AND item_id = ? AND revision = ?`,
					p.ID, op.ItemID, *op.RestoredFrom).Scan(&n); err != nil {
					return err
				}
				if n == 0 {
					return badRequest("restoredFrom: no such revision of " + op.ItemID)
				}
			}
		}
		if len(conflicts) > 0 {
			e := newError(http.StatusConflict, "conflict", "some items changed on the server since your base revision")
			e.Extra = map[string]any{"conflicts": conflicts}
			return e
		}
		var total, stored int64
		if err := tx.QueryRow(`SELECT COALESCE(SUM(length(ciphertext) + length(item_id) + ?), 0) FROM items WHERE project_id = ?`,
			itemOverhead, p.ID).Scan(&total); err != nil {
			return err
		}
		if total-oldBytes+newBytes > s.cfg.Limits.MaxProjectBytes {
			e := newError(http.StatusRequestEntityTooLarge, "project_too_large", "the project would exceed the server size limit")
			e.Extra = map[string]any{"projectedBytes": total - oldBytes + newBytes, "maxProjectBytes": s.cfg.Limits.MaxProjectBytes}
			return e
		}
		// History is kept whole; its total is bounded too (M5).
		if err := tx.QueryRow(`SELECT stored_bytes FROM projects WHERE id = ?`, p.ID).Scan(&stored); err != nil {
			return err
		}
		if stored+historyBytes > s.cfg.Limits.MaxStoredBytes {
			e := newError(http.StatusInsufficientStorage, "project_history_full",
				"the project history is full: the server admin must run clowder-server prune")
			e.Extra = map[string]any{"storedBytes": stored + historyBytes, "maxStoredBytes": s.cfg.Limits.MaxStoredBytes}
			return e
		}
		seq = p.Seq
		for _, op := range req.Ops {
			seq++
			rev := op.BaseRevision + 1
			deleted := 0
			action := "item.write"
			if op.Op == "delete" {
				deleted, action = 1, "item.delete"
			}
			var restored any
			if op.RestoredFrom != nil {
				restored, action = *op.RestoredFrom, "item.restore"
			}
			if _, err := tx.Exec(`INSERT INTO item_revisions(project_id, item_id, revision, key_version, ciphertext, deleted, author_id, created_at, seq, restored_from)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, p.ID, op.ItemID, rev, p.KeyVersion, []byte(op.Ciphertext), deleted, a.AccountID, now, seq, restored); err != nil {
				return err
			}
			if _, err := tx.Exec(`INSERT INTO items(project_id, item_id, revision, key_version, ciphertext, deleted, author_id, updated_at, seq)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(project_id, item_id) DO UPDATE SET revision = excluded.revision, key_version = excluded.key_version,
					ciphertext = excluded.ciphertext, deleted = excluded.deleted, author_id = excluded.author_id,
					updated_at = excluded.updated_at, seq = excluded.seq`,
				p.ID, op.ItemID, rev, p.KeyVersion, []byte(op.Ciphertext), deleted, a.AccountID, now, seq); err != nil {
				return err
			}
			if err := audit(tx, now, p.ID, a.AccountID, action, op.ItemID+"@"+strconv.FormatInt(rev, 10), ip); err != nil {
				return err
			}
			results = append(results, batchResult{ItemID: op.ItemID, Revision: rev, Seq: seq})
		}
		_, err = tx.Exec(`UPDATE projects SET seq = ?, stored_bytes = stored_bytes + ? WHERE id = ?`, seq, historyBytes, p.ID)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.projectChanged(r, projectID, "changes")
	writeJSON(w, http.StatusOK, map[string]any{"seq": seq, "results": results})
}

type itemView struct {
	ItemID     string `json:"itemId"`
	Revision   int64  `json:"revision"`
	KeyVersion int    `json:"keyVersion"`
	Ciphertext Blob   `json:"ciphertext"`
	Deleted    bool   `json:"deleted"`
	AuthorID   string `json:"authorId"`
	UpdatedAt  int64  `json:"updatedAt"`
	Seq        int64  `json:"seq"`
}

func queryInt(r *http.Request, name string, def, min, max int64) (int64, error) {
	v := r.URL.Query().Get(name)
	if v == "" {
		return def, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < min || n > max {
		return 0, badRequest(name + " is out of range")
	}
	return n, nil
}

// handleChanges returns current versions changed after the cursor `since`
// (a project seq), oldest first.
func (s *Server) handleChanges(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	since, err := queryInt(r, "since", 0, 0, 1<<62)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	limit, err := queryInt(r, "limit", 500, 1, 1000)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	// One snapshot for the project and its items: projectSeq >= next and
	// keyVersion >= every item's key version (L7).
	var p *project
	out := []itemView{}
	more := false
	err = s.st.ReadTx(r.Context(), func(tx *sql.Tx) error {
		var err error
		p, err = membership(tx, r.PathValue("p"), a.AccountID)
		if err != nil {
			return err
		}
		if changesHook != nil {
			changesHook()
		}
		rows, err := tx.Query(`SELECT item_id, revision, key_version, ciphertext, deleted, author_id, updated_at, seq
			FROM items WHERE project_id = ? AND seq > ? ORDER BY seq LIMIT ?`, p.ID, since, limit+1)
		if err != nil {
			return err
		}
		defer rows.Close()
		pageBytes := 0
		for rows.Next() {
			if int64(len(out)) == limit || pageBytes >= changesPageBytes {
				more = true
				break
			}
			var it itemView
			var deleted int
			if err := rows.Scan(&it.ItemID, &it.Revision, &it.KeyVersion, (*[]byte)(&it.Ciphertext), &deleted, &it.AuthorID, &it.UpdatedAt, &it.Seq); err != nil {
				return err
			}
			it.Deleted = deleted == 1
			pageBytes += len(it.Ciphertext)
			out = append(out, it)
		}
		return rows.Err()
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	next := since
	if len(out) > 0 {
		next = out[len(out)-1].Seq
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"changes": out, "next": next, "more": more, "projectSeq": p.Seq, "keyVersion": p.KeyVersion,
	})
}

type revisionView struct {
	Revision     int64  `json:"revision"`
	KeyVersion   int    `json:"keyVersion"`
	Ciphertext   Blob   `json:"ciphertext"`
	Deleted      bool   `json:"deleted"`
	AuthorID     string `json:"authorId"`
	CreatedAt    int64  `json:"createdAt"`
	Seq          int64  `json:"seq"`
	RestoredFrom *int64 `json:"restoredFrom,omitempty"`
	NoKey        bool   `json:"noKey,omitempty"`
}

// handleRevisions returns an item's history, newest first, in pages:
// ?before=<revision>&limit=<1..200>; the answer has more and next (the
// before of the next page).
func (s *Server) handleRevisions(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	before, err := queryInt(r, "before", 1<<62, 1, 1<<62)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	limit, err := queryInt(r, "limit", 50, 1, 200)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	itemID := r.PathValue("id")
	out := []revisionView{}
	more := false
	err = s.st.ReadTx(r.Context(), func(tx *sql.Tx) error {
		p, err := membership(tx, r.PathValue("p"), a.AccountID)
		if err != nil {
			return err
		}
		// A revision under a key version the caller holds no wrap for comes
		// without ciphertext (L18): a newcomer does not get old secrets, a
		// returning member does not read what was written while away.
		rows, err := tx.Query(`SELECT ir.revision, ir.key_version,
				CASE WHEN ir.key_version = ? OR EXISTS (SELECT 1 FROM project_keys k WHERE k.project_id = ir.project_id
					AND k.key_version = ir.key_version AND k.account_id = ?) THEN ir.ciphertext END,
				ir.deleted, ir.author_id, ir.created_at, ir.seq, ir.restored_from
			FROM item_revisions ir WHERE ir.project_id = ? AND ir.item_id = ? AND ir.revision < ? ORDER BY ir.revision DESC LIMIT ?`,
			p.KeyVersion, a.AccountID, p.ID, itemID, before, limit+1)
		if err != nil {
			return err
		}
		defer rows.Close()
		pageBytes := 0
		for rows.Next() {
			if int64(len(out)) == limit || pageBytes >= revisionsPageBytes {
				more = true
				break
			}
			var v revisionView
			var deleted int
			var restored sql.NullInt64
			if err := rows.Scan(&v.Revision, &v.KeyVersion, (*[]byte)(&v.Ciphertext), &deleted, &v.AuthorID, &v.CreatedAt, &v.Seq, &restored); err != nil {
				return err
			}
			v.Deleted = deleted == 1
			v.NoKey = v.Ciphertext == nil
			if restored.Valid {
				v.RestoredFrom = &restored.Int64
			}
			pageBytes += len(v.Ciphertext)
			out = append(out, v)
		}
		return rows.Err()
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if len(out) == 0 && r.URL.Query().Get("before") == "" {
		s.fail(w, r, errNotFound)
		return
	}
	next := int64(0)
	if len(out) > 0 {
		next = out[len(out)-1].Revision
	}
	writeJSON(w, http.StatusOK, map[string]any{"itemId": itemID, "revisions": out, "more": more, "next": next})
}

// handleRevisionGet fetches a single revision of an item (for B6 history
// inspection and rollback), applying the same per-key visibility rule (L18).
func (s *Server) handleRevisionGet(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	rev, err := strconv.ParseInt(r.PathValue("rev"), 10, 64)
	if err != nil || rev < 1 {
		s.fail(w, r, badRequest("revision must be >= 1"))
		return
	}
	itemID := r.PathValue("id")
	var v revisionView
	err = s.st.ReadTx(r.Context(), func(tx *sql.Tx) error {
		p, err := membership(tx, r.PathValue("p"), a.AccountID)
		if err != nil {
			return err
		}
		var deleted int
		var restored sql.NullInt64
		err = tx.QueryRow(`SELECT ir.revision, ir.key_version,
				CASE WHEN ir.key_version = ? OR EXISTS (SELECT 1 FROM project_keys k WHERE k.project_id = ir.project_id
					AND k.key_version = ir.key_version AND k.account_id = ?) THEN ir.ciphertext END,
				ir.deleted, ir.author_id, ir.created_at, ir.seq, ir.restored_from
			FROM item_revisions ir WHERE ir.project_id = ? AND ir.item_id = ? AND ir.revision = ?`,
			p.KeyVersion, a.AccountID, p.ID, itemID, rev).
			Scan(&v.Revision, &v.KeyVersion, (*[]byte)(&v.Ciphertext), &deleted, &v.AuthorID, &v.CreatedAt, &v.Seq, &restored)
		if errors.Is(err, sql.ErrNoRows) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		v.Deleted = deleted == 1
		v.NoKey = v.Ciphertext == nil
		if restored.Valid {
			v.RestoredFrom = &restored.Int64
		}
		return nil
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	resp := map[string]any{
		"itemId":     itemID,
		"revision":   v.Revision,
		"keyVersion": v.KeyVersion,
		"ciphertext": v.Ciphertext,
		"deleted":    v.Deleted,
		"authorId":   v.AuthorID,
		"createdAt":  v.CreatedAt,
		"seq":        v.Seq,
	}
	if v.RestoredFrom != nil {
		resp["restoredFrom"] = *v.RestoredFrom
	}
	if v.NoKey {
		resp["noKey"] = true
	}
	writeJSON(w, http.StatusOK, resp)
}

const restoreBodyLimit = 512 << 10

// handleItemRestore creates a new revision (baseRevision + 1) restoring an
// earlier revision of an item with restored_from set (docs/clowder/server-design.md 6.4).
// Because items are E2E-encrypted with AAD binding revision and keyVersion,
// the client re-encrypts the restored payload under the current key for
// baseRevision + 1.
func (s *Server) handleItemRestore(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	if p, err := membership(s.st.DB, r.PathValue("p"), a.AccountID); err != nil {
		s.fail(w, r, err)
		return
	} else if err := requireRole(p, "owner", "editor"); err != nil {
		s.fail(w, r, err)
		return
	}
	itemID := r.PathValue("id")
	if !itemIDRe.MatchString(itemID) || itemID == "." || itemID == ".." {
		s.fail(w, r, badRequest("invalid itemId"))
		return
	}
	var req struct {
		KeyVersion   int   `json:"keyVersion"`
		BaseRevision int64 `json:"baseRevision"`
		RestoredFrom int64 `json:"restoredFrom"`
		Ciphertext   Blob  `json:"ciphertext"`
		Deleted      bool  `json:"deleted"`
	}
	if err := decodeJSON(w, r, restoreBodyLimit, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if req.BaseRevision < 1 {
		s.fail(w, r, badRequest("baseRevision must be >= 1"))
		return
	}
	if req.RestoredFrom < 1 || req.RestoredFrom > req.BaseRevision {
		s.fail(w, r, badRequest("restoredFrom must name an earlier revision of the item"))
		return
	}
	if len(req.Ciphertext) == 0 {
		s.fail(w, r, badRequest("ciphertext is required"))
		return
	}
	if len(req.Ciphertext) > s.cfg.Limits.MaxItemBytes {
		e := newError(http.StatusRequestEntityTooLarge, "item_too_large", "an item is larger than the server allows")
		e.Extra = map[string]any{"itemId": itemID, "size": len(req.Ciphertext), "maxItemBytes": s.cfg.Limits.MaxItemBytes}
		s.fail(w, r, e)
		return
	}
	now := s.nowMs()
	ip := s.clientIP(r)
	var projectID string
	var newRev, seq int64
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		p, err := membership(tx, r.PathValue("p"), a.AccountID)
		if err != nil {
			return err
		}
		projectID = p.ID
		if err := requireRole(p, "owner", "editor"); err != nil {
			return err
		}
		if req.KeyVersion != p.KeyVersion {
			return errKeyRotated
		}
		var curRev, oldBytes int64
		err = tx.QueryRow(`SELECT revision, length(ciphertext) + length(item_id) + ? FROM items WHERE project_id = ? AND item_id = ?`,
			itemOverhead, p.ID, itemID).Scan(&curRev, &oldBytes)
		if errors.Is(err, sql.ErrNoRows) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		if curRev != req.BaseRevision {
			e := newError(http.StatusConflict, "conflict", "the item changed on the server since your base revision")
			e.Extra = map[string]any{"conflicts": []conflict{{ItemID: itemID, Revision: curRev}}}
			return e
		}
		var exists int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM item_revisions WHERE project_id = ? AND item_id = ? AND revision = ?`,
			p.ID, itemID, req.RestoredFrom).Scan(&exists); err != nil {
			return err
		}
		if exists == 0 {
			return badRequest("restoredFrom: no such revision of " + itemID)
		}
		newBytes := itemCharge(itemID, req.Ciphertext)
		historyBytes := historyCharge(itemID, req.Ciphertext)
		var total, stored int64
		if err := tx.QueryRow(`SELECT COALESCE(SUM(length(ciphertext) + length(item_id) + ?), 0) FROM items WHERE project_id = ?`,
			itemOverhead, p.ID).Scan(&total); err != nil {
			return err
		}
		if total-oldBytes+newBytes > s.cfg.Limits.MaxProjectBytes {
			e := newError(http.StatusRequestEntityTooLarge, "project_too_large", "the project would exceed the server size limit")
			e.Extra = map[string]any{"projectedBytes": total - oldBytes + newBytes, "maxProjectBytes": s.cfg.Limits.MaxProjectBytes}
			return e
		}
		if err := tx.QueryRow(`SELECT stored_bytes FROM projects WHERE id = ?`, p.ID).Scan(&stored); err != nil {
			return err
		}
		if stored+historyBytes > s.cfg.Limits.MaxStoredBytes {
			e := newError(http.StatusInsufficientStorage, "project_history_full",
				"the project history is full: the server admin must run clowder-server prune")
			e.Extra = map[string]any{"storedBytes": stored + historyBytes, "maxStoredBytes": s.cfg.Limits.MaxStoredBytes}
			return e
		}
		seq = p.Seq + 1
		newRev = req.BaseRevision + 1
		deleted := 0
		if req.Deleted {
			deleted = 1
		}
		if _, err := tx.Exec(`INSERT INTO item_revisions(project_id, item_id, revision, key_version, ciphertext, deleted, author_id, created_at, seq, restored_from)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			p.ID, itemID, newRev, p.KeyVersion, []byte(req.Ciphertext), deleted, a.AccountID, now, seq, req.RestoredFrom); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE items SET revision = ?, key_version = ?, ciphertext = ?, deleted = ?, author_id = ?, updated_at = ?, seq = ?
			WHERE project_id = ? AND item_id = ?`,
			newRev, p.KeyVersion, []byte(req.Ciphertext), deleted, a.AccountID, now, seq, p.ID, itemID); err != nil {
			return err
		}
		if err := audit(tx, now, p.ID, a.AccountID, "item.restore", itemID+"@"+strconv.FormatInt(newRev, 10), ip); err != nil {
			return err
		}
		_, err = tx.Exec(`UPDATE projects SET seq = ?, stored_bytes = stored_bytes + ? WHERE id = ?`, seq, historyBytes, p.ID)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.projectChanged(r, projectID, "changes")
	writeJSON(w, http.StatusOK, map[string]any{
		"itemId":       itemID,
		"revision":     newRev,
		"seq":          seq,
		"restoredFrom": req.RestoredFrom,
	})
}

// handleAudit lists the project journal, newest first. IP addresses are
// shown to owners only.
func (s *Server) handleAudit(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	before, err := queryInt(r, "before", 1<<62, 1, 1<<62)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	limit, err := queryInt(r, "limit", 100, 1, 500)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	p, err := membership(s.st.DB, r.PathValue("p"), a.AccountID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	rows, err := s.st.DB.QueryContext(r.Context(), `SELECT id, COALESCE(account_id, ''), action, COALESCE(target, ''), at, COALESCE(ip, '')
		FROM audit_log WHERE project_id = ? AND id < ? ORDER BY id DESC LIMIT ?`, p.ID, before, limit)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	defer rows.Close()
	type entry struct {
		ID        int64  `json:"id"`
		AccountID string `json:"accountId"`
		Action    string `json:"action"`
		Target    string `json:"target"`
		At        int64  `json:"at"`
		IP        string `json:"ip,omitempty"`
	}
	out := []entry{}
	for rows.Next() {
		var e entry
		if err := rows.Scan(&e.ID, &e.AccountID, &e.Action, &e.Target, &e.At, &e.IP); err != nil {
			s.fail(w, r, err)
			return
		}
		if p.Role != "owner" {
			e.IP = ""
		}
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"entries": out})
}

// changesHook runs between reading the project and its items (tests).
var changesHook func()

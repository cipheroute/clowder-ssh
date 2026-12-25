package api

import (
	"database/sql"
	"net/http"
	"strconv"
)

// Project key rotation: docs/clowder/server-design.md 5.4.
//
// After a member is removed the project is marked rotation_pending. An
// owner's client makes key N+1 and sends, in one request: the new key wrapped
// for each remaining member (only those whose key binding it verified), new
// key bindings, the project meta and the current version of every item
// re-encrypted under N+1 with the same revision. The server accepts only if
// the item set and revisions match what it has, so no edit is lost. History
// stays under the old keys.

func (s *Server) handleRotate(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	// Rights first: a body is read only for an owner (M3).
	if p, err := membership(s.st.DB, r.PathValue("p"), a.AccountID); err != nil {
		s.fail(w, r, err)
		return
	} else if err := requireRole(p, "owner"); err != nil {
		s.fail(w, r, err)
		return
	}
	release := s.admitBody(w, r)
	if release == nil {
		return
	}
	defer release()
	var req struct {
		FromKeyVersion int      `json:"fromKeyVersion"`
		MembersEpoch   *int64   `json:"membersEpoch"`
		MetaEnc        Blob     `json:"metaEnc"`
		KeyOwners      []string `json:"keyOwners,omitempty"`
		Wraps          []struct {
			AccountID  string `json:"accountId"`
			WrappedKey Blob   `json:"wrappedKey"`
		} `json:"wraps"`
		Bindings []struct {
			AccountID     string `json:"accountId"`
			KeyBindingEnc Blob   `json:"keyBindingEnc"`
		} `json:"bindings"`
		Items []struct {
			ItemID     string `json:"itemId"`
			Revision   int64  `json:"revision"`
			Ciphertext Blob   `json:"ciphertext"`
		} `json:"items"`
	}
	if err := decodeJSON(w, r, s.rotateBodyLimit(), &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if err := checkLen("metaEnc", req.MetaEnc, 1, s.cfg.Limits.MaxMetaBytes); err != nil {
		s.fail(w, r, err)
		return
	}
	if len(req.Wraps) == 0 {
		s.fail(w, r, badRequest("wraps is empty"))
		return
	}
	if req.MembersEpoch == nil {
		s.fail(w, r, badRequest("membersEpoch is required (GET members)"))
		return
	}
	var total int64
	for _, it := range req.Items {
		if len(it.Ciphertext) == 0 {
			s.fail(w, r, badRequest("ciphertext is required for every item"))
			return
		}
		if len(it.Ciphertext) > s.cfg.Limits.MaxItemBytes {
			e := newError(http.StatusRequestEntityTooLarge, "item_too_large", "an item is larger than the server allows")
			e.Extra = map[string]any{"itemId": it.ItemID, "size": len(it.Ciphertext), "maxItemBytes": s.cfg.Limits.MaxItemBytes}
			s.fail(w, r, e)
			return
		}
		total += itemCharge(it.ItemID, it.Ciphertext)
	}
	if total > s.cfg.Limits.MaxProjectBytes {
		e := newError(http.StatusRequestEntityTooLarge, "project_too_large", "the project would exceed the server size limit")
		e.Extra = map[string]any{"projectedBytes": total, "maxProjectBytes": s.cfg.Limits.MaxProjectBytes}
		s.fail(w, r, e)
		return
	}
	now := s.nowMs()
	ip := s.clientIP(r)
	var projectID string
	var newVersion int
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		p, err := membership(tx, r.PathValue("p"), a.AccountID)
		if err != nil {
			return err
		}
		projectID = p.ID
		if err := requireRole(p, "owner"); err != nil {
			return err
		}
		if err := requireKeyOwner(tx, p, a.AccountID); err != nil {
			return err
		}
		if req.FromKeyVersion != p.KeyVersion {
			return errKeyRotated
		}
		// The wraps are for the members (and key pairs) the client saw: a
		// rekey, a new member or a removal since makes them stale (R2-15).
		if *req.MembersEpoch != p.MembersEpoch {
			return newError(http.StatusConflict, "members_changed", "the members changed: read them again and redo the wraps")
		}
		newVersion = p.KeyVersion + 1

		// Wraps and bindings only for active members; the caller must keep a key.
		active := map[string]string{}
		rows, err := tx.Query(`SELECT m.account_id, m.role FROM members m JOIN accounts a ON a.id = m.account_id
			WHERE m.project_id = ? AND m.removed_at IS NULL AND a.disabled_at IS NULL`, p.ID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id, role string
			if err := rows.Scan(&id, &role); err != nil {
				rows.Close()
				return err
			}
			active[id] = role
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()
		seen := map[string]bool{}
		for _, wr := range req.Wraps {
			if _, ok := active[wr.AccountID]; !ok {
				return newError(http.StatusBadRequest, "not_a_member", "a wrap is for someone who is not a member: "+wr.AccountID)
			}
			if seen[wr.AccountID] {
				return badRequest("two wraps for one member")
			}
			seen[wr.AccountID] = true
			if err := checkLen("wrappedKey", wr.WrappedKey, 16, 1024); err != nil {
				return err
			}
		}
		if !seen[a.AccountID] {
			return badRequest("the new key must be wrapped for you too")
		}
		for _, b := range req.Bindings {
			if _, ok := active[b.AccountID]; !ok {
				return newError(http.StatusBadRequest, "not_a_member", "a binding is for someone who is not a member: "+b.AccountID)
			}
			if err := checkLen("keyBindingEnc", b.KeyBindingEnc, 16, 4096); err != nil {
				return err
			}
		}
		nextKeyOwners := map[string]bool{}
		if len(req.KeyOwners) > 0 {
			for _, id := range req.KeyOwners {
				if nextKeyOwners[id] {
					return badRequest("duplicate account in keyOwners: " + id)
				}
				if active[id] != "owner" {
					return badRequest("keyOwners may name active owners only: " + id)
				}
				if !seen[id] {
					return badRequest("every keyOwner must receive a key wrap: " + id)
				}
				nextKeyOwners[id] = true
			}
			if !nextKeyOwners[a.AccountID] {
				return badRequest("keyOwners must include you")
			}
		} else {
			for id := range seen {
				if active[id] == "owner" {
					nextKeyOwners[id] = true
				}
			}
		}

		// Every current item, at its current revision.
		current := map[string]int64{}
		rows, err = tx.Query(`SELECT item_id, revision FROM items WHERE project_id = ?`, p.ID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			var rev int64
			if err := rows.Scan(&id, &rev); err != nil {
				rows.Close()
				return err
			}
			current[id] = rev
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()
		var conflicts []conflict
		given := map[string]bool{}
		for _, it := range req.Items {
			rev, ok := current[it.ItemID]
			if given[it.ItemID] {
				return badRequest("an item appears twice: " + it.ItemID)
			}
			given[it.ItemID] = true
			if !ok || rev != it.Revision {
				conflicts = append(conflicts, conflict{ItemID: it.ItemID, Revision: rev})
			}
		}
		for id, rev := range current {
			if !given[id] {
				conflicts = append(conflicts, conflict{ItemID: id, Revision: rev})
			}
		}
		if len(conflicts) > 0 {
			e := newError(http.StatusConflict, "conflict", "the project changed: re-encrypt the current items and try again")
			e.Extra = map[string]any{"conflicts": conflicts}
			return e
		}

		for _, wr := range req.Wraps {
			if _, err := tx.Exec(`INSERT INTO project_keys(project_id, key_version, account_id, wrapped_key, wrapped_by, created_at)
				VALUES (?, ?, ?, ?, ?, ?)`, p.ID, newVersion, wr.AccountID, []byte(wr.WrappedKey), a.AccountID, now); err != nil {
				return err
			}
		}
		for _, b := range req.Bindings {
			if _, err := tx.Exec(`UPDATE members SET key_binding_enc = ? WHERE project_id = ? AND account_id = ?`,
				[]byte(b.KeyBindingEnc), p.ID, b.AccountID); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(`UPDATE members SET key_owner = 0 WHERE project_id = ?`, p.ID); err != nil {
			return err
		}
		for id := range nextKeyOwners {
			if _, err := tx.Exec(`UPDATE members SET key_owner = 1 WHERE project_id = ? AND account_id = ?`, p.ID, id); err != nil {
				return err
			}
		}
		for _, it := range req.Items {
			if _, err := tx.Exec(`UPDATE items SET ciphertext = ?, key_version = ? WHERE project_id = ? AND item_id = ?`,
				[]byte(it.Ciphertext), newVersion, p.ID, it.ItemID); err != nil {
				return err
			}
			// The server checks only revisions: journal every re-encrypted
			// item so a content change hidden in a rotation leaves a trace (L21).
			if err := audit(tx, now, p.ID, a.AccountID, "item.rekey", it.ItemID+"@"+strconv.FormatInt(it.Revision, 10), ip); err != nil {
				return err
			}
		}
		// Invites under the old key can never be accepted: drop their key blobs (L6).
		if _, err := tx.Exec(`UPDATE invites SET key_blob_enc = X'' WHERE project_id = ? AND key_version <> ?`, p.ID, newVersion); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE projects SET key_version = ?, rotation_pending = 0, rotation_suggested = 0, meta_enc = ? WHERE id = ?`,
			newVersion, []byte(req.MetaEnc), p.ID); err != nil {
			return err
		}
		return audit(tx, now, p.ID, a.AccountID, "key.rotate", "v"+strconv.Itoa(newVersion), ip)
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.projectChanged(r, projectID, "rotated")
	writeJSON(w, http.StatusOK, map[string]any{"keyVersion": newVersion})
}

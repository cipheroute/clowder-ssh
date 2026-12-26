package api

import (
	"database/sql"
	"net/http"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// Replacing the account key pair (L24): after a lost device or a weak
// password a new password alone does not help, because every snapshot of the
// database keeps the account key wrapped under the old password and the old
// X25519 key opens every project key wrapped to it. The client makes a new
// account key and key pair and sends, in one request:
//
//	{authHash, boxPub, signPub, privateKeysEnc, wrappedAccountKey,
//	 wrappedAccountKeyRecovery, wraps?: [{projectId, keyVersion, wrappedKey,
//	 keyBindingEnc?}], revokeOtherSessions? (default true)}
//
// The password is checked again. Project wraps for the new key pair come in
// the same request (atomically) or right after through PUT members/me/key.
// Every project of the account is marked for key rotation (its old key pair
// may be compromised), the change is journaled (account.rekey) and owners
// get SSE members, to re-check the member's binding and fingerprint.

type rekeyWrap struct {
	ProjectID     string `json:"projectId"`
	KeyVersion    int    `json:"keyVersion"`
	WrappedKey    Blob   `json:"wrappedKey"`
	KeyBindingEnc Blob   `json:"keyBindingEnc"`
}

func (s *Server) handleAccountKeys(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	var req struct {
		AuthHash                  Blob        `json:"authHash"`
		BoxPub                    Blob        `json:"boxPub"`
		SignPub                   Blob        `json:"signPub"`
		PrivateKeysEnc            Blob        `json:"privateKeysEnc"`
		WrappedAccountKey         Blob        `json:"wrappedAccountKey"`
		WrappedAccountKeyRecovery Blob        `json:"wrappedAccountKeyRecovery"`
		Wraps                     []rekeyWrap `json:"wraps"`
		RevokeOtherSessions       *bool       `json:"revokeOtherSessions"`
	}
	if err := decodeJSON(w, r, projectBodyLimit, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	ip := s.clientIP(r)
	if !s.allowAll(limitCheck{"login:user:" + a.Username + "|" + limitIP(ip), loginPerUserIP, time.Minute}) {
		writeError(w, errRateLimited)
		return
	}
	if err := firstErr(
		checkLen("boxPub", req.BoxPub, 32, 32),
		checkLen("signPub", req.SignPub, 32, 32),
		checkLen("privateKeysEnc", req.PrivateKeysEnc, 16, 4096),
		checkLen("wrappedAccountKey", req.WrappedAccountKey, 16, 1024),
		checkLen("wrappedAccountKeyRecovery", req.WrappedAccountKeyRecovery, 16, 1024),
	); err != nil {
		s.fail(w, r, err)
		return
	}
	if len(req.Wraps) > 1000 {
		s.fail(w, r, badRequest("too many wraps"))
		return
	}
	seen := map[string]bool{}
	for _, wr := range req.Wraps {
		if seen[wr.ProjectID] {
			s.fail(w, r, badRequest("two wraps for one project"))
			return
		}
		seen[wr.ProjectID] = true
		if err := checkLen("wrappedKey", wr.WrappedKey, 16, 1024); err != nil {
			s.fail(w, r, err)
			return
		}
		if wr.KeyBindingEnc != nil {
			if err := checkLen("keyBindingEnc", wr.KeyBindingEnc, 16, 4096); err != nil {
				s.fail(w, r, err)
				return
			}
		}
	}
	revokeOthers := req.RevokeOtherSessions == nil || *req.RevokeOtherSessions
	now := s.nowMs()
	var projects []string
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		acc, err := loadAccount(tx, "id = ?", a.AccountID)
		if err != nil {
			return err
		}
		if !verifierMatches(acc.authVerifier, req.AuthHash) {
			return errBadCredentials
		}
		// Each rekey makes every owner re-encrypt the project: at most
		// rekeysPerDay, counted when one is done (R2-18).
		if !s.limiter.room(s.now(), "rekey:acct:"+a.AccountID, rekeysPerDay, 24*time.Hour) {
			return errRateLimited
		}
		for _, wr := range req.Wraps {
			p, err := membership(tx, wr.ProjectID, a.AccountID)
			if err != nil {
				return err
			}
			if wr.KeyVersion != p.KeyVersion {
				return errKeyRotated
			}
			if _, err := tx.Exec(`INSERT INTO project_keys(project_id, key_version, account_id, wrapped_key, wrapped_by, created_at)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(project_id, key_version, account_id) DO UPDATE SET wrapped_key = excluded.wrapped_key,
					wrapped_by = excluded.wrapped_by, created_at = excluded.created_at`,
				p.ID, p.KeyVersion, a.AccountID, []byte(wr.WrappedKey), a.AccountID, now); err != nil {
				return err
			}
			if wr.KeyBindingEnc != nil {
				if _, err := tx.Exec(`UPDATE members SET key_binding_enc = ? WHERE project_id = ? AND account_id = ?`,
					[]byte(wr.KeyBindingEnc), p.ID, a.AccountID); err != nil {
					return err
				}
			}
		}
		if _, err := tx.Exec(`UPDATE accounts SET box_pub = ?, sign_pub = ?, private_keys_enc = ?, wrapped_account_key_pw = ?,
			wrapped_account_key_recovery = ? WHERE id = ?`, []byte(req.BoxPub), []byte(req.SignPub), []byte(req.PrivateKeysEnc),
			[]byte(req.WrappedAccountKey), []byte(req.WrappedAccountKeyRecovery), a.AccountID); err != nil {
			return err
		}
		rows, err := tx.Query(`SELECT m.project_id FROM members m JOIN projects p ON p.id = m.project_id
			WHERE m.account_id = ? AND m.removed_at IS NULL AND p.deleted_at IS NULL`, a.AccountID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			projects = append(projects, id)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()
		for _, id := range projects {
			if _, err := tx.Exec(`UPDATE projects SET rotation_pending = 1, members_epoch = members_epoch + 1 WHERE id = ?`, id); err != nil {
				return err
			}
			if err := audit(tx, now, id, a.AccountID, "account.rekey", a.AccountID, ip); err != nil {
				return err
			}
		}
		if revokeOthers {
			if _, err := tx.Exec(`UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND id <> ? AND revoked_at IS NULL`,
				now, a.AccountID, a.SessionID); err != nil {
				return err
			}
		}
		if err := audit(tx, now, "", a.AccountID, "account.rekey", store.HashTokenHex(req.BoxPub), ip); err != nil {
			return err
		}
		// Claim the daily rekey slot while holding the BEGIN IMMEDIATE write
		// lock so concurrent requests cannot race past rekeysPerDay.
		if !s.limiter.allow(s.now(), "rekey:acct:"+a.AccountID, rekeysPerDay, 24*time.Hour) {
			return errRateLimited
		}
		return nil
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if revokeOthers {
		s.hub.closeAccountExcept(a.AccountID, a.SessionID)
	}
	for _, id := range projects {
		s.projectChanged(r, id, "members")
	}
	if projects == nil {
		projects = []string{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"rotationPending": projects})
}

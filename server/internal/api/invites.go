package api

import (
	"crypto/subtle"
	"database/sql"
	"errors"
	"net/http"
	"time"

	"github.com/cipheroute/clowder-ssh/server/internal/store"
)

// Invites: docs/clowder/server-design.md 5.3.
//
// The owner's client makes inviteToken and inviteSecret. The server gets
// hash(inviteToken) and key_blob_enc = the project key encrypted with a key
// derived from inviteSecret, which the server never sees. The invite code
// (url, id, token, secret) travels outside the server. Accepting checks the
// token, makes the caller a member with the invite's role and returns the
// key blob, all in one transaction. Invites are one-time.

const (
	inviteDefaultTTL = 24 * time.Hour
	inviteMinTTL     = 5 * time.Minute
	inviteMaxTTL     = 24 * time.Hour // the main defence against an intercepted code (5.3, 7)
)

var (
	errInviteInvalid = newError(http.StatusForbidden, "invite_invalid", "the invite is invalid, used, revoked or expired")
	errInviteStale   = newError(http.StatusConflict, "invite_stale", "the project key changed after this invite was made; ask for a new invite")
	errAlreadyMember = newError(http.StatusConflict, "already_member", "you are already a member of this project")
)

func (s *Server) routesInvites(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/projects/{p}/invites", s.authed(s.handleInviteCreate))
	mux.HandleFunc("GET /v1/projects/{p}/invites", s.authed(s.handleInviteList))
	mux.HandleFunc("DELETE /v1/projects/{p}/invites/{id}", s.authed(s.handleInviteRevoke))
	mux.HandleFunc("POST /v1/invites/accept", s.authed(s.handleInviteAccept))
}

func (s *Server) handleInviteCreate(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	var req struct {
		Role             string `json:"role"`
		TokenHash        Blob   `json:"tokenHash"`
		KeyVersion       int    `json:"keyVersion"`
		KeyBlobEnc       Blob   `json:"keyBlobEnc"`
		ExpiresInSeconds int64  `json:"expiresInSeconds"`
	}
	if err := decodeJSON(w, r, projectBodyLimit, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if !validRole(req.Role) {
		s.fail(w, r, badRequest("role must be owner, editor or viewer"))
		return
	}
	if err := firstErr(checkLen("tokenHash", req.TokenHash, 32, 32), checkLen("keyBlobEnc", req.KeyBlobEnc, 16, 8192)); err != nil {
		s.fail(w, r, err)
		return
	}
	ttl := inviteDefaultTTL
	if req.ExpiresInSeconds != 0 {
		ttl = time.Duration(req.ExpiresInSeconds) * time.Second
		if ttl < inviteMinTTL || ttl > inviteMaxTTL {
			s.fail(w, r, badRequest("expiresInSeconds: from 5 minutes to 24 hours"))
			return
		}
	}
	now := s.nowMs()
	id := store.NewID()
	expires := now + ttl.Milliseconds()
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		p, err := membership(tx, r.PathValue("p"), a.AccountID)
		if err != nil {
			return err
		}
		if err := requireRole(p, "owner"); err != nil {
			return err
		}
		if err := requireKeyOwner(tx, p, a.AccountID); err != nil {
			return err
		}
		if req.KeyVersion != p.KeyVersion {
			return errKeyRotated
		}
		if _, err := tx.Exec(`INSERT INTO invites(id, project_id, created_by, role, token_hash, key_version, key_blob_enc, created_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, p.ID, a.AccountID, req.Role, []byte(req.TokenHash), p.KeyVersion,
			[]byte(req.KeyBlobEnc), now, expires); err != nil {
			return err
		}
		return audit(tx, now, p.ID, a.AccountID, "invite.create", id+":"+req.Role, s.clientIP(r))
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"id": id, "role": req.Role, "keyVersion": req.KeyVersion, "expiresAt": expires})
}

func (s *Server) handleInviteList(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	p, err := membership(s.st.DB, r.PathValue("p"), a.AccountID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if err := requireRole(p, "owner"); err != nil {
		s.fail(w, r, err)
		return
	}
	rows, err := s.st.DB.QueryContext(r.Context(), `SELECT id, created_by, role, key_version, created_at, expires_at,
		COALESCE(used_by, ''), used_at, revoked_at FROM invites WHERE project_id = ? ORDER BY created_at DESC`, p.ID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	defer rows.Close()
	type inviteView struct {
		ID         string `json:"id"`
		CreatedBy  string `json:"createdBy"`
		Role       string `json:"role"`
		KeyVersion int    `json:"keyVersion"`
		CreatedAt  int64  `json:"createdAt"`
		ExpiresAt  int64  `json:"expiresAt"`
		UsedBy     string `json:"usedBy,omitempty"`
		UsedAt     *int64 `json:"usedAt,omitempty"`
		RevokedAt  *int64 `json:"revokedAt,omitempty"`
		Status     string `json:"status"`
	}
	now := s.nowMs()
	out := []inviteView{}
	for rows.Next() {
		var v inviteView
		var used, revoked sql.NullInt64
		if err := rows.Scan(&v.ID, &v.CreatedBy, &v.Role, &v.KeyVersion, &v.CreatedAt, &v.ExpiresAt, &v.UsedBy, &used, &revoked); err != nil {
			s.fail(w, r, err)
			return
		}
		switch {
		case used.Valid:
			v.Status, v.UsedAt = "used", &used.Int64
		case revoked.Valid:
			v.Status, v.RevokedAt = "revoked", &revoked.Int64
		case v.ExpiresAt <= now:
			v.Status = "expired"
		case v.KeyVersion != p.KeyVersion:
			v.Status = "stale"
		default:
			v.Status = "pending"
		}
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"invites": out})
}

func (s *Server) handleInviteRevoke(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	now := s.nowMs()
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		p, err := membership(tx, r.PathValue("p"), a.AccountID)
		if err != nil {
			return err
		}
		if err := requireRole(p, "owner"); err != nil {
			return err
		}
		if err := requireKeyOwner(tx, p, a.AccountID); err != nil {
			return err
		}
		id := r.PathValue("id")
		res, err := tx.Exec(`UPDATE invites SET revoked_at = ?, key_blob_enc = X'' WHERE id = ? AND project_id = ? AND used_at IS NULL AND revoked_at IS NULL`,
			now, id, p.ID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return errNotFound
		}
		return audit(tx, now, p.ID, a.AccountID, "invite.revoke", id, s.clientIP(r))
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// acceptResult is what a new member needs to read the project.
type acceptResult struct {
	ProjectID  string `json:"projectId"`
	Role       string `json:"role"`
	KeyVersion int    `json:"keyVersion"`
	KeyBlobEnc Blob   `json:"keyBlobEnc"`
	MetaEnc    Blob   `json:"metaEnc"`
	InvitedBy  string `json:"invitedBy"`
}

// loadInvite reads invite ref and checks everything that makes it usable:
// the token, not used, not revoked, not expired, the project alive, the
// author still an active owner (H1), the key version current. It changes
// nothing, so registration can check the invite before the name (L1).
func loadInvite(tx *sql.Tx, now int64, ref *inviteRef) (*acceptResult, error) {
	if ref == nil || ref.ID == "" || len(ref.Token) == 0 {
		return nil, errInviteInvalid
	}
	var res acceptResult
	var tokenHash []byte
	var inviteVersion, creatorOwner int
	var used, revoked, deleted sql.NullInt64
	var expires int64
	// The author must still be an active, enabled owner: an invite made by
	// someone who was since demoted, removed, left or disabled is void (H1).
	err := tx.QueryRow(`SELECT i.project_id, i.created_by, i.role, i.token_hash, i.key_version, i.key_blob_enc, i.expires_at,
			i.used_at, i.revoked_at, p.key_version, p.meta_enc, p.deleted_at,
			EXISTS(SELECT 1 FROM members m JOIN accounts c ON c.id = m.account_id
				WHERE m.project_id = i.project_id AND m.account_id = i.created_by
				AND m.role = 'owner' AND m.removed_at IS NULL AND c.disabled_at IS NULL)
		FROM invites i JOIN projects p ON p.id = i.project_id WHERE i.id = ?`, ref.ID).
		Scan(&res.ProjectID, &res.InvitedBy, &res.Role, &tokenHash, &inviteVersion, (*[]byte)(&res.KeyBlobEnc), &expires,
			&used, &revoked, &res.KeyVersion, (*[]byte)(&res.MetaEnc), &deleted, &creatorOwner)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, errInviteInvalid
	}
	if err != nil {
		return nil, err
	}
	if subtle.ConstantTimeCompare(tokenHash, store.HashToken(ref.Token)) != 1 ||
		used.Valid || revoked.Valid || deleted.Valid || expires <= now || creatorOwner != 1 {
		return nil, errInviteInvalid
	}
	if inviteVersion != res.KeyVersion {
		return nil, errInviteStale
	}
	return &res, nil
}

// acceptInvite makes accountID a member by invite ref inside tx.
func (s *Server) acceptInvite(tx *sql.Tx, now int64, accountID string, ref *inviteRef, ip string) (*acceptResult, error) {
	res, err := loadInvite(tx, now, ref)
	if err != nil {
		return nil, err
	}
	var removed sql.NullInt64
	err = tx.QueryRow(`SELECT removed_at FROM members WHERE project_id = ? AND account_id = ?`, res.ProjectID, accountID).Scan(&removed)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		if _, err := tx.Exec(`INSERT INTO members(project_id, account_id, role, added_by, added_at, key_owner) VALUES (?, ?, ?, ?, ?, 0)`,
			res.ProjectID, accountID, res.Role, res.InvitedBy, now); err != nil {
			return nil, err
		}
	case err != nil:
		return nil, err
	case !removed.Valid:
		return nil, errAlreadyMember
	default:
		// A removed member comes back: a fresh membership, no old binding.
		if _, err := tx.Exec(`UPDATE members SET role = ?, added_by = ?, added_at = ?, removed_at = NULL, key_binding_enc = NULL, key_owner = 0
			WHERE project_id = ? AND account_id = ?`, res.Role, res.InvitedBy, now, res.ProjectID, accountID); err != nil {
			return nil, err
		}
	}
	if err := membersChanged(tx, res.ProjectID); err != nil {
		return nil, err
	}
	// The blob is in res already; the database keeps no key for a used code (L6).
	if _, err := tx.Exec(`UPDATE invites SET used_by = ?, used_at = ?, key_blob_enc = X'' WHERE id = ?`, accountID, now, ref.ID); err != nil {
		return nil, err
	}
	if err := audit(tx, now, res.ProjectID, accountID, "invite.use", ref.ID, ip); err != nil {
		return nil, err
	}
	if err := audit(tx, now, res.ProjectID, accountID, "member.add", accountID+":"+res.Role, ip); err != nil {
		return nil, err
	}
	return res, nil
}

func (s *Server) handleInviteAccept(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	var ref inviteRef
	if err := decodeJSON(w, r, authBodyLimit, &ref); err != nil {
		s.fail(w, r, err)
		return
	}
	ip := s.clientIP(r)
	if !s.allowAll(limitCheck{"accept:ip:" + limitIP(ip), acceptPerIPHour, time.Hour}) {
		writeError(w, errRateLimited)
		return
	}
	var res *acceptResult
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		var err error
		res, err = s.acceptInvite(tx, s.nowMs(), a.AccountID, &ref, ip)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.projectChanged(r, res.ProjectID, "members")
	writeJSON(w, http.StatusOK, res)
}

// revokeInvitesBy revokes the open invites a member made in a project, when
// the member stops being an owner there (so the invite list tells the truth;
// acceptInvite refuses them anyway).
func revokeInvitesBy(tx *sql.Tx, now int64, projectID, accountID string) error {
	_, err := tx.Exec(`UPDATE invites SET revoked_at = ?, key_blob_enc = X'' WHERE project_id = ? AND created_by = ? AND used_at IS NULL AND revoked_at IS NULL`,
		now, projectID, accountID)
	return err
}

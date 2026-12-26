package api

import (
	"bytes"
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"time"
)

// Projects, members, roles and wrapped project keys:
// docs/clowder/server-design.md 4, 5.2, 5.4.
//
// A project key exists only on clients. The server stores it wrapped for
// each member (project_keys) and the member's key binding (members.
// key_binding_enc), both opaque. Rights are checked here: owner manages
// members, owner and editor write, viewer only reads.

const projectBodyLimit = 256 << 10

// The client chooses the project id: it is bound into the key wraps and item
// AAD before the project exists on the server (5.2). Exactly 128 random bits
// as 32 lowercase hex (L20); never derived from a bucket project's id. A 409
// on create tells only someone who already knows the id and may create
// projects that it is taken.
var projectIDRe = regexp.MustCompile(`^[0-9a-f]{32}$`)

var (
	errRemoved     = newError(http.StatusForbidden, "removed", "you were removed from this project")
	errLastOwner   = newError(http.StatusConflict, "last_owner", "a project needs at least one owner")
	errNotKeyOwner = newError(http.StatusForbidden, "not_key_owner", "the current project key does not name you as an owner")
	errKeyRotated  = newError(http.StatusConflict, "key_rotated", "the project key has changed: fetch the new key and re-encrypt")
)

func validRole(role string) bool { return role == "owner" || role == "editor" || role == "viewer" }

// project is a projects row plus the caller's role.
type project struct {
	ID                string
	CreatedBy         string
	CreatedAt         int64
	MetaEnc           []byte
	KeyVersion        int
	RotationPending   bool
	RotationSuggested bool
	Seq               int64
	Role              string
	MembersEpoch      int64
}

type queryer interface {
	QueryRow(string, ...any) *sql.Row
}

// membership loads project p for an active member. A former member of a live
// project (removed, left, or removed by disabling the account) gets 403
// removed: the client then drops the project space (rule C7). Anyone else
// gets 404, so a stranger cannot tell whether a project id exists (L5).
func membership(q queryer, projectID, accountID string) (*project, error) {
	var p project
	var pending, suggested int
	err := q.QueryRow(`SELECT p.id, p.created_by, p.created_at, p.meta_enc, p.key_version, p.rotation_pending,
			p.rotation_suggested, p.seq, m.role, p.members_epoch
		FROM projects p JOIN members m ON m.project_id = p.id
		WHERE p.id = ? AND m.account_id = ? AND m.removed_at IS NULL AND p.deleted_at IS NULL`, projectID, accountID).
		Scan(&p.ID, &p.CreatedBy, &p.CreatedAt, &p.MetaEnc, &p.KeyVersion, &pending, &suggested, &p.Seq, &p.Role, &p.MembersEpoch)
	if errors.Is(err, sql.ErrNoRows) {
		var former int
		if err := q.QueryRow(`SELECT COUNT(*) FROM members m JOIN projects p ON p.id = m.project_id
			WHERE m.project_id = ? AND m.account_id = ? AND m.removed_at IS NOT NULL AND p.deleted_at IS NULL`,
			projectID, accountID).Scan(&former); err != nil {
			return nil, err
		}
		if former > 0 {
			return nil, errRemoved
		}
		return nil, errNotFound
	}
	if err != nil {
		return nil, err
	}
	p.RotationPending = pending == 1
	p.RotationSuggested = suggested == 1
	return &p, nil
}

func requireRole(p *project, roles ...string) error {
	for _, r := range roles {
		if p.Role == r {
			return nil
		}
	}
	return newError(http.StatusForbidden, "forbidden_role", "your role in this project does not allow this")
}

func (s *Server) routesProjects(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/projects", s.authed(s.handleProjectCreate))
	mux.HandleFunc("GET /v1/projects", s.authed(s.handleProjectList))
	mux.HandleFunc("GET /v1/projects/{p}", s.authed(s.handleProjectGet))
	mux.HandleFunc("DELETE /v1/projects/{p}", s.authed(s.handleProjectDelete))
	mux.HandleFunc("GET /v1/projects/{p}/keys", s.authed(s.handleProjectKeys))
	mux.HandleFunc("PUT /v1/projects/{p}/members/me/key", s.authed(s.handleOwnKey))
	mux.HandleFunc("GET /v1/projects/{p}/members", s.authed(s.handleMembers))
	mux.HandleFunc("PATCH /v1/projects/{p}/members/{a}", s.authed(s.handleMemberRole))
	mux.HandleFunc("DELETE /v1/projects/{p}/members/{a}", s.authed(s.handleMemberRemove))
}

type projectView struct {
	ID              string `json:"id"`
	Role            string `json:"role"`
	MetaEnc         Blob   `json:"metaEnc"`
	KeyVersion      int    `json:"keyVersion"`
	RotationPending bool   `json:"rotationPending"`
	// RotationSuggested: offer the owner "Rotate project keys" (a member's
	// device was lost or the account recovered); unlike rotationPending the
	// client does not rotate by itself.
	RotationSuggested bool   `json:"rotationSuggested"`
	Seq               int64  `json:"seq"`
	CreatedBy         string `json:"createdBy"`
	CreatedAt         int64  `json:"createdAt"`
	// The caller's wrapped key for KeyVersion (null until the caller has
	// put one, e.g. right after accepting an invite).
	WrappedKey Blob   `json:"wrappedKey"`
	WrappedBy  string `json:"wrappedBy,omitempty"`
}

func ownWrap(q queryer, projectID string, version int, accountID string) (Blob, string, error) {
	var key []byte
	var by string
	err := q.QueryRow(`SELECT wrapped_key, wrapped_by FROM project_keys WHERE project_id = ? AND key_version = ? AND account_id = ?`,
		projectID, version, accountID).Scan(&key, &by)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, "", nil
	}
	return key, by, err
}

func viewOf(q queryer, p *project, accountID string) (projectView, error) {
	v := projectView{ID: p.ID, Role: p.Role, MetaEnc: p.MetaEnc, KeyVersion: p.KeyVersion, RotationPending: p.RotationPending,
		RotationSuggested: p.RotationSuggested, Seq: p.Seq, CreatedBy: p.CreatedBy, CreatedAt: p.CreatedAt}
	var err error
	v.WrappedKey, v.WrappedBy, err = ownWrap(q, p.ID, p.KeyVersion, accountID)
	return v, err
}

func (s *Server) handleProjectCreate(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	if !a.CanCreate {
		writeError(w, newError(http.StatusForbidden, "cannot_create_projects", "ask the server admin to allow creating projects"))
		return
	}
	var req struct {
		ID            string `json:"id"`
		MetaEnc       Blob   `json:"metaEnc"`
		WrappedKey    Blob   `json:"wrappedKey"`
		KeyBindingEnc Blob   `json:"keyBindingEnc"`
	}
	if err := decodeJSON(w, r, projectBodyLimit, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if !projectIDRe.MatchString(req.ID) {
		s.fail(w, r, badRequest("id is required: 128 random bits as 32 lowercase hex characters"))
		return
	}
	if err := firstErr(
		checkLen("metaEnc", req.MetaEnc, 1, s.cfg.Limits.MaxMetaBytes),
		checkLen("wrappedKey", req.WrappedKey, 16, 1024),
		checkLen("keyBindingEnc", req.KeyBindingEnc, 16, 4096),
	); err != nil {
		s.fail(w, r, err)
		return
	}
	now := s.nowMs()
	var view projectView
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		var n int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM projects WHERE id = ?`, req.ID).Scan(&n); err != nil {
			return err
		}
		if n > 0 {
			return newError(http.StatusConflict, "project_exists", "a project with this id exists")
		}
		if _, err := tx.Exec(`INSERT INTO projects(id, created_by, created_at, meta_enc, key_version) VALUES (?, ?, ?, ?, 1)`,
			req.ID, a.AccountID, now, []byte(req.MetaEnc)); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO members(project_id, account_id, role, added_by, added_at, key_binding_enc, key_owner) VALUES (?, ?, 'owner', ?, ?, ?, 1)`,
			req.ID, a.AccountID, a.AccountID, now, []byte(req.KeyBindingEnc)); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO project_keys(project_id, key_version, account_id, wrapped_key, wrapped_by, created_at) VALUES (?, 1, ?, ?, ?, ?)`,
			req.ID, a.AccountID, []byte(req.WrappedKey), a.AccountID, now); err != nil {
			return err
		}
		if err := audit(tx, now, req.ID, a.AccountID, "project.create", req.ID, s.clientIP(r)); err != nil {
			return err
		}
		p, err := membership(tx, req.ID, a.AccountID)
		if err != nil {
			return err
		}
		view, err = viewOf(tx, p, a.AccountID)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, view)
}

func (s *Server) handleProjectList(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	out := []projectView{}
	err := s.st.ReadTx(r.Context(), func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(r.Context(), `SELECT p.id FROM projects p JOIN members m ON m.project_id = p.id
			WHERE m.account_id = ? AND m.removed_at IS NULL AND p.deleted_at IS NULL ORDER BY p.created_at`, a.AccountID)
		if err != nil {
			return err
		}
		var ids []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			ids = append(ids, id)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()
		for _, id := range ids {
			p, err := membership(tx, id, a.AccountID)
			if err != nil {
				return err
			}
			v, err := viewOf(tx, p, a.AccountID)
			if err != nil {
				return err
			}
			out = append(out, v)
		}
		return nil
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"projects": out})
}

func (s *Server) handleProjectGet(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	p, err := membership(s.st.DB, r.PathValue("p"), a.AccountID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	v, err := viewOf(s.st.DB, p, a.AccountID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, v)
}

// handleProjectKeys lists every key version wrapped for the caller (to read
// history written under earlier keys).
func (s *Server) handleProjectKeys(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	p, err := membership(s.st.DB, r.PathValue("p"), a.AccountID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	rows, err := s.st.DB.QueryContext(r.Context(), `SELECT key_version, wrapped_key, wrapped_by, created_at FROM project_keys
		WHERE project_id = ? AND account_id = ? ORDER BY key_version`, p.ID, a.AccountID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	defer rows.Close()
	type wrap struct {
		KeyVersion int    `json:"keyVersion"`
		WrappedKey Blob   `json:"wrappedKey"`
		WrappedBy  string `json:"wrappedBy"`
		CreatedAt  int64  `json:"createdAt"`
	}
	out := []wrap{}
	for rows.Next() {
		var k wrap
		if err := rows.Scan(&k.KeyVersion, (*[]byte)(&k.WrappedKey), &k.WrappedBy, &k.CreatedAt); err != nil {
			s.fail(w, r, err)
			return
		}
		out = append(out, k)
	}
	if err := rows.Err(); err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"keyVersion": p.KeyVersion, "keys": out})
}

// handleOwnKey stores the caller's own wrap of the current project key and
// key binding (after accepting an invite, or re-wrapping on a new device key).
func (s *Server) handleOwnKey(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	var req struct {
		KeyVersion    int  `json:"keyVersion"`
		WrappedKey    Blob `json:"wrappedKey"`
		KeyBindingEnc Blob `json:"keyBindingEnc"`
	}
	if err := decodeJSON(w, r, projectBodyLimit, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if err := checkLen("wrappedKey", req.WrappedKey, 16, 1024); err != nil {
		s.fail(w, r, err)
		return
	}
	if req.KeyBindingEnc != nil {
		if err := checkLen("keyBindingEnc", req.KeyBindingEnc, 16, 4096); err != nil {
			s.fail(w, r, err)
			return
		}
	}
	now := s.nowMs()
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		p, err := membership(tx, r.PathValue("p"), a.AccountID)
		if err != nil {
			return err
		}
		// A member, not anyone: windows only for real memberships (R2-19).
		if !s.allowAll(limitCheck{"ownkey:" + a.AccountID + "|" + p.ID, ownKeyPerHour, time.Hour}) {
			return errRateLimited
		}
		if req.KeyVersion != p.KeyVersion {
			return errKeyRotated
		}
		var oldWrap, oldBinding []byte
		if err := tx.QueryRow(`SELECT wrapped_key FROM project_keys WHERE project_id = ? AND key_version = ? AND account_id = ?`,
			p.ID, p.KeyVersion, a.AccountID).Scan(&oldWrap); err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err := tx.QueryRow(`SELECT key_binding_enc FROM members WHERE project_id = ? AND account_id = ?`,
			p.ID, a.AccountID).Scan(&oldBinding); err != nil {
			return err
		}
		changed := !bytes.Equal(oldWrap, req.WrappedKey) || (req.KeyBindingEnc != nil && !bytes.Equal(oldBinding, req.KeyBindingEnc))
		if _, err := tx.Exec(`INSERT INTO project_keys(project_id, key_version, account_id, wrapped_key, wrapped_by, created_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(project_id, key_version, account_id) DO UPDATE SET wrapped_key = excluded.wrapped_key,
				wrapped_by = excluded.wrapped_by, created_at = excluded.created_at`,
			p.ID, p.KeyVersion, a.AccountID, []byte(req.WrappedKey), a.AccountID, now); err != nil {
			return err
		}
		if req.KeyBindingEnc != nil {
			if _, err := tx.Exec(`UPDATE members SET key_binding_enc = ? WHERE project_id = ? AND account_id = ?`,
				[]byte(req.KeyBindingEnc), p.ID, a.AccountID); err != nil {
				return err
			}
		}
		if !changed {
			return nil // a repeat leaves no journal row (R2-19)
		}
		return audit(tx, now, p.ID, a.AccountID, "member.key", a.AccountID, s.clientIP(r))
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type memberView struct {
	AccountID     string `json:"accountId"`
	Username      string `json:"username"`
	DisplayName   string `json:"displayName"`
	Role          string `json:"role"`
	AddedBy       string `json:"addedBy"`
	AddedAt       int64  `json:"addedAt"`
	BoxPub        Blob   `json:"boxPub"`
	SignPub       Blob   `json:"signPub"`
	KeyBindingEnc Blob   `json:"keyBindingEnc"`
	HasCurrentKey bool   `json:"hasCurrentKey"`
	KeyOwner      bool   `json:"keyOwner"`
}

func listMembers(q interface {
	Query(string, ...any) (*sql.Rows, error)
}, p *project) ([]memberView, error) {
	rows, err := q.Query(`SELECT m.account_id, a.username, a.display_name, m.role, COALESCE(m.added_by, ''), m.added_at,
			a.box_pub, a.sign_pub, m.key_binding_enc,
			EXISTS(SELECT 1 FROM project_keys k WHERE k.project_id = m.project_id AND k.account_id = m.account_id AND k.key_version = ?),
			m.key_owner
		FROM members m JOIN accounts a ON a.id = m.account_id
		WHERE m.project_id = ? AND m.removed_at IS NULL AND a.disabled_at IS NULL ORDER BY m.added_at`, p.KeyVersion, p.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []memberView{}
	for rows.Next() {
		var m memberView
		var has, keyOwner int
		if err := rows.Scan(&m.AccountID, &m.Username, &m.DisplayName, &m.Role, &m.AddedBy, &m.AddedAt,
			(*[]byte)(&m.BoxPub), (*[]byte)(&m.SignPub), (*[]byte)(&m.KeyBindingEnc), &has, &keyOwner); err != nil {
			return nil, err
		}
		m.HasCurrentKey = has == 1
		m.KeyOwner = keyOwner == 1
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Server) handleMembers(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	p, err := membership(s.st.DB, r.PathValue("p"), a.AccountID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	members, err := listMembers(s.st.DB, p)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"members": members, "keyVersion": p.KeyVersion,
		"rotationPending": p.RotationPending, "rotationSuggested": p.RotationSuggested, "membersEpoch": p.MembersEpoch})
}

func activeRole(tx *sql.Tx, projectID, accountID string) (string, error) {
	var role string
	err := tx.QueryRow(`SELECT role FROM members WHERE project_id = ? AND account_id = ? AND removed_at IS NULL`, projectID, accountID).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", errNotFound
	}
	return role, err
}

// requireKeyOwner enforces inside a write transaction that member-management
// and key-rotation actions are performed by an owner named in the current key
// whenever the project has at least one active key-owner (server-design.md 5.2,
// B5 recheck U5/NEW-1).
func requireKeyOwner(tx *sql.Tx, p *project, accountID string) error {
	var callerKeyOwner int
	if err := tx.QueryRow(`SELECT key_owner FROM members WHERE project_id = ? AND account_id = ? AND removed_at IS NULL`,
		p.ID, accountID).Scan(&callerKeyOwner); err != nil {
		return err
	}
	if callerKeyOwner == 1 {
		return nil
	}
	var anyKeyOwner int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM members m JOIN accounts a ON a.id = m.account_id
		WHERE m.project_id = ? AND m.role = 'owner' AND m.key_owner = 1
		AND m.removed_at IS NULL AND a.disabled_at IS NULL`, p.ID).Scan(&anyKeyOwner); err != nil {
		return err
	}
	if anyKeyOwner > 0 {
		return errNotKeyOwner
	}
	return nil
}

// canLoseOwner checks atomically inside a BEGIN IMMEDIATE transaction that
// removing or demoting targetID (an active owner) never leaves the project
// without an active owner — and, when targetID is a key-owner, never leaves
// the project without an active key-owner holding a wrap of the current key
// version (server-design.md 5.4 Risk 3).
func canLoseOwner(tx *sql.Tx, p *project, targetID string) error {
	var targetKeyOwner int
	if err := tx.QueryRow(`SELECT key_owner FROM members WHERE project_id = ? AND account_id = ? AND removed_at IS NULL`,
		p.ID, targetID).Scan(&targetKeyOwner); err != nil {
		return err
	}
	var otherOwners int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM members m JOIN accounts a ON a.id = m.account_id
		WHERE m.project_id = ? AND m.account_id <> ? AND m.role = 'owner'
		AND m.removed_at IS NULL AND a.disabled_at IS NULL`, p.ID, targetID).Scan(&otherOwners); err != nil {
		return err
	}
	if otherOwners == 0 {
		return errLastOwner
	}
	if targetKeyOwner == 1 {
		var otherKeyOwners int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM members m JOIN accounts a ON a.id = m.account_id
			WHERE m.project_id = ? AND m.account_id <> ? AND m.role = 'owner' AND m.key_owner = 1
			AND m.removed_at IS NULL AND a.disabled_at IS NULL
			AND EXISTS (SELECT 1 FROM project_keys k
				WHERE k.project_id = m.project_id AND k.key_version = ? AND k.account_id = m.account_id)`,
			p.ID, targetID, p.KeyVersion).Scan(&otherKeyOwners); err != nil {
			return err
		}
		if otherKeyOwners == 0 {
			e := newError(http.StatusConflict, "last_owner",
				"a project needs at least one active key-owner holding the current project key (rotate the key to name another owner first)")
			e.Extra = map[string]any{"reason": "last_key_owner"}
			return e
		}
	}
	return nil
}

func (s *Server) handleMemberRole(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	var req struct {
		Role string `json:"role"`
	}
	if err := decodeJSON(w, r, projectBodyLimit, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	if !validRole(req.Role) {
		s.fail(w, r, badRequest("role must be owner, editor or viewer"))
		return
	}
	target := r.PathValue("a")
	now := s.nowMs()
	var projectID string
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
		current, err := activeRole(tx, p.ID, target)
		if err != nil {
			return err
		}
		if current == req.Role {
			return nil
		}
		if current == "owner" {
			if err := canLoseOwner(tx, p, target); err != nil {
				return err
			}
		}
		if current == "owner" {
			if _, err := tx.Exec(`UPDATE members SET role = ?, key_owner = 0 WHERE project_id = ? AND account_id = ?`, req.Role, p.ID, target); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec(`UPDATE members SET role = ? WHERE project_id = ? AND account_id = ?`, req.Role, p.ID, target); err != nil {
				return err
			}
		}
		if err := membersChanged(tx, p.ID); err != nil {
			return err
		}
		if current == "owner" {
			if err := revokeInvitesBy(tx, now, p.ID, target); err != nil {
				return err
			}
		}
		return audit(tx, now, p.ID, a.AccountID, "role.change", target+":"+req.Role, s.clientIP(r))
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.projectChanged(r, projectID, "members")
	w.WriteHeader(http.StatusNoContent)
}

// handleMemberRemove removes a member (an owner removes anyone, a member can
// leave). Access ends at once: the member's key wraps are deleted and the
// project is marked for key rotation (server-design.md 5.4).
func (s *Server) handleMemberRemove(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	target := r.PathValue("a")
	now := s.nowMs()
	var projectID string
	err := s.st.Tx(r.Context(), func(tx *sql.Tx) error {
		p, err := membership(tx, r.PathValue("p"), a.AccountID)
		if err != nil {
			return err
		}
		projectID = p.ID
		if target != a.AccountID {
			if err := requireRole(p, "owner"); err != nil {
				return err
			}
			if err := requireKeyOwner(tx, p, a.AccountID); err != nil {
				return err
			}
		}
		role, err := activeRole(tx, p.ID, target)
		if err != nil {
			return err
		}
		if role == "owner" {
			if err := canLoseOwner(tx, p, target); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(`UPDATE members SET removed_at = ?, key_owner = 0 WHERE project_id = ? AND account_id = ?`, now, p.ID, target); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM project_keys WHERE project_id = ? AND account_id = ?`, p.ID, target); err != nil {
			return err
		}
		if err := revokeInvitesBy(tx, now, p.ID, target); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE projects SET rotation_pending = 1, members_epoch = members_epoch + 1 WHERE id = ?`, p.ID); err != nil {
			return err
		}
		return audit(tx, now, p.ID, a.AccountID, "member.remove", target, s.clientIP(r))
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.memberRemoved(r, projectID, target)
	w.WriteHeader(http.StatusNoContent)
}

// handleProjectDelete deletes a project (owner). Members lose it at once:
// key wraps go, open invites are revoked and lose their key blobs, members
// get "removed". The data stays until "clowder-server purge-deleted" (L26).
func (s *Server) handleProjectDelete(w http.ResponseWriter, r *http.Request) {
	a := authFrom(r)
	now := s.nowMs()
	var projectID string
	var members []string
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
		projectID = p.ID
		rows, err := tx.Query(`SELECT account_id FROM members WHERE project_id = ? AND removed_at IS NULL`, p.ID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			members = append(members, id)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()
		if _, err := tx.Exec(`UPDATE projects SET deleted_at = ? WHERE id = ?`, now, p.ID); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE invites SET revoked_at = COALESCE(revoked_at, ?), key_blob_enc = X''
			WHERE project_id = ? AND used_at IS NULL`, now, p.ID); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE invites SET key_blob_enc = X'' WHERE project_id = ? AND used_at IS NOT NULL`, p.ID); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM project_keys WHERE project_id = ?`, p.ID); err != nil {
			return err
		}
		return audit(tx, now, p.ID, a.AccountID, "project.delete", p.ID, s.clientIP(r))
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	accounts := map[string]bool{}
	for _, id := range members {
		accounts[id] = true
	}
	s.hub.send(accounts, event{name: "removed", data: mustJSON(map[string]any{"project": projectID})})
	w.WriteHeader(http.StatusNoContent)
}

// membersChanged moves the members epoch of a project: a rotation prepared
// for the members before is refused (R2-15).
func membersChanged(tx *sql.Tx, projectID string) error {
	_, err := tx.Exec(`UPDATE projects SET members_epoch = members_epoch + 1 WHERE id = ?`, projectID)
	return err
}

// suggestRotation marks the live projects of an account for a suggested key
// rotation and journals why; it returns the projects to notify (L25).
func suggestRotation(tx *sql.Tx, now int64, accountID, reason, ip string) ([]string, error) {
	rows, err := tx.Query(`SELECT m.project_id FROM members m JOIN projects p ON p.id = m.project_id
		WHERE m.account_id = ? AND m.removed_at IS NULL AND p.deleted_at IS NULL`, accountID)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	for _, id := range ids {
		if _, err := tx.Exec(`UPDATE projects SET rotation_suggested = 1 WHERE id = ?`, id); err != nil {
			return nil, err
		}
		if err := audit(tx, now, id, accountID, "rotation.suggest", reason, ip); err != nil {
			return nil, err
		}
	}
	return ids, nil
}

func firstErr(errs ...error) error {
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

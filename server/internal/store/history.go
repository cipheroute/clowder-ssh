package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// PruneHistory keeps the newest keep revisions of every item (the current
// one always) in one project or, with projectID "", in all; recounts the
// stored history and compacts the file (M5). Returns deleted revisions.
func (s *Store) PruneHistory(ctx context.Context, keep int, projectID string) (int64, error) {
	if keep < 1 {
		return 0, errors.New("--keep: хотя бы 1 (текущая версия)")
	}
	var deleted int64
	err := s.Tx(ctx, func(tx *sql.Tx) error {
		res, err := tx.Exec(`DELETE FROM item_revisions WHERE (project_id, item_id, revision) IN (
			SELECT project_id, item_id, revision FROM (
				SELECT project_id, item_id, revision,
					ROW_NUMBER() OVER (PARTITION BY project_id, item_id ORDER BY revision DESC) AS rn
				FROM item_revisions WHERE ? = '' OR project_id = ?)
			WHERE rn > ?)`, projectID, projectID, keep)
		if err != nil {
			return err
		}
		deleted, _ = res.RowsAffected()
		if _, err := tx.Exec(`UPDATE projects SET stored_bytes = (SELECT COALESCE(SUM(length(r.ciphertext) + length(r.item_id) + ?), 0)
			FROM item_revisions r WHERE r.project_id = projects.id) WHERE ? = '' OR id = ?`, HistoryRowOverhead, projectID, projectID); err != nil {
			return err
		}
		_, err = tx.Exec(`INSERT INTO audit_log(project_id, action, target, at)
			SELECT id, 'history.prune', ?, ? FROM projects WHERE deleted_at IS NULL AND (? = '' OR id = ?)`,
			fmt.Sprintf("keep %d", keep), Now(), projectID, projectID)
		return err
	})
	if err != nil {
		return 0, err
	}
	_, err = s.DB.ExecContext(ctx, `VACUUM`)
	return deleted, err
}

// PurgeDeleted removes every row of projects deleted at least olderThan ago
// and compacts the file (L26). Returns the number of projects purged.
func (s *Store) PurgeDeleted(ctx context.Context, olderThan time.Duration) (int, error) {
	var ids []string
	err := s.Tx(ctx, func(tx *sql.Tx) error {
		rows, err := tx.Query(`SELECT id FROM projects WHERE deleted_at IS NOT NULL AND deleted_at <= ?`, Now()-olderThan.Milliseconds())
		if err != nil {
			return err
		}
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
			for _, table := range []string{"items", "item_revisions", "project_keys", "invites", "members", "audit_log"} {
				if _, err := tx.Exec(`DELETE FROM `+table+` WHERE project_id = ?`, id); err != nil {
					return err
				}
			}
			if _, err := tx.Exec(`DELETE FROM projects WHERE id = ?`, id); err != nil {
				return err
			}
			if _, err := tx.Exec(`INSERT OR IGNORE INTO purged_projects(id, purged_at) VALUES (?, ?)`, id, Now()); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil || len(ids) == 0 {
		return len(ids), err
	}
	_, err = s.DB.ExecContext(ctx, `VACUUM`)
	return len(ids), err
}

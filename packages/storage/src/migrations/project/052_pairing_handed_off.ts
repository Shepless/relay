// A pairing conversation stays read-only for good once its slice is handed to review and merge. The moment is stamped
// when the linked slice first leaves `planned`, in the same write that moves it, so putting the slice back or deleting
// it never re-opens the conversation. Rows whose slice already left `planned` are stamped on upgrade.
export default `
ALTER TABLE worktree_sessions ADD COLUMN handed_off_at INTEGER;
UPDATE worktree_sessions SET handed_off_at = (SELECT updated_at FROM slices WHERE id = worktree_sessions.slice_id)
  WHERE slice_id IN (SELECT id FROM slices WHERE state <> 'planned');
CREATE TRIGGER slices_pairing_handed_off AFTER UPDATE OF state ON slices WHEN OLD.state = 'planned' AND NEW.state <> 'planned' BEGIN
  UPDATE worktree_sessions SET handed_off_at = NEW.updated_at WHERE slice_id = NEW.id AND handed_off_at IS NULL;
END;
`;

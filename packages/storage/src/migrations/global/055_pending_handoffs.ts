// Only preview failures need a queue. The sequence also identifies the failure in Inbox and must
// never repeat after the project acknowledges and deletes the entire pending prefix.
export default `
CREATE TABLE pending_handoffs (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT CHECK (sequence > 0),
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
  detail TEXT NOT NULL CHECK (length(CAST(detail AS BLOB)) <= 2048),
  due_at INTEGER NOT NULL CHECK (due_at >= 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
) STRICT;
CREATE INDEX pending_handoffs_project ON pending_handoffs (project_id, sequence);
CREATE INDEX pending_handoffs_due ON pending_handoffs (due_at, project_id, sequence);
CREATE TRIGGER pending_handoffs_immutable BEFORE UPDATE OF sequence, project_id, occurred_at, detail ON pending_handoffs
BEGIN
  SELECT RAISE(ABORT, 'Pending preview failure is immutable');
END;

ALTER TABLE previews ADD COLUMN failure_occurrence INTEGER NOT NULL DEFAULT 0 CHECK (failure_occurrence >= 0);
CREATE TRIGGER previews_failure_monotonic BEFORE UPDATE OF failure_occurrence ON previews
WHEN NEW.failure_occurrence < OLD.failure_occurrence
BEGIN
  SELECT RAISE(ABORT, 'Preview failure occurrence cannot decrease');
END;

-- Clearing the due time acknowledges a sync without recycling its generation.
ALTER TABLE github_pulls ADD COLUMN sync_generation INTEGER NOT NULL DEFAULT 0 CHECK (sync_generation >= 0);
ALTER TABLE github_pulls ADD COLUMN sync_due_at INTEGER
  CHECK (sync_due_at IS NULL OR (sync_due_at >= 0 AND sync_generation > 0));
CREATE INDEX github_pulls_sync_due ON github_pulls (sync_due_at, project_id, pr_number) WHERE sync_due_at IS NOT NULL;

-- A live child keeps a recovery deadline in the existing wake scheduler until its final drain.
ALTER TABLE trigger_wake_hints ADD COLUMN child_generation INTEGER CHECK (child_generation > 0);
ALTER TABLE trigger_wake_hints ADD COLUMN unclean_since INTEGER
  CHECK ((unclean_since IS NULL) = (child_generation IS NULL)
    AND (unclean_since IS NULL OR (unclean_since >= 0 AND next_schedule_at IS NOT NULL)));
CREATE INDEX trigger_wake_unclean ON trigger_wake_hints (unclean_since, project_id) WHERE unclean_since IS NOT NULL;
`;

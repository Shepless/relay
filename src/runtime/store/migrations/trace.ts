import type { Migration } from '../migrations';

export const TRACE_MIGRATIONS: readonly Migration[] = [
  {
    // What was looked into for a milestone, and what was decided: one row for each question (with its answer once it has
    // one) and one for each decision, kept apart by project (a milestone id is only unique inside its project). A helper's chat,
    // time and tokens are not copied here: they are read from its task (`task_id`) when shown; `agent` is who was asked
    // when there is no task yet. Rows stay when their milestone is deleted; they are simply no longer shown.
    version: 70,
    sql: `
CREATE TABLE IF NOT EXISTS investigations (
  id TEXT NOT NULL,
  project TEXT NOT NULL,
  milestone TEXT NOT NULL,
  n INTEGER NOT NULL,
  question TEXT NOT NULL,
  mode TEXT NOT NULL,
  task_id TEXT,
  agent TEXT,
  asked_in TEXT,
  answer TEXT,
  short_answer TEXT,
  report_path TEXT,
  created_at INTEGER NOT NULL,
  answered_at INTEGER,
  PRIMARY KEY (project, id),
  UNIQUE (project, milestone, n)
);
CREATE INDEX IF NOT EXISTS investigations_milestone ON investigations (project, milestone);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT NOT NULL,
  project TEXT NOT NULL,
  milestone TEXT NOT NULL,
  n INTEGER NOT NULL,
  decided_on TEXT NOT NULL,
  sentence TEXT NOT NULL,
  reason TEXT NOT NULL,
  investigation_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project, id),
  UNIQUE (project, milestone, n)
);
CREATE INDEX IF NOT EXISTS decisions_milestone ON decisions (project, milestone);
`,
  },
];

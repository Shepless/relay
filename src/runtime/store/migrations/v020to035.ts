import type { Migration } from '../migrationParts';

export const V020_TO_035_MIGRATIONS: readonly Migration[] = [
  {
    // The owner's own review of an outcome (stage D). A revision knows the build-and-review that put it up, and
    // what the owner said of it; a milestone knows when the owner approved it.
    version: 20,
    sql: `
ALTER TABLE slice_revisions ADD COLUMN loop_id TEXT;
ALTER TABLE slice_revisions ADD COLUMN outcome TEXT;
ALTER TABLE slice_revisions ADD COLUMN outcome_at INTEGER;
ALTER TABLE slice_revisions ADD COLUMN outcome_text TEXT;
ALTER TABLE milestones ADD COLUMN approved_at INTEGER;
`,
  },
  {
    // What a reviewer said with its verdict, kept so a slice sent back by its review can show what was asked for.
    // And what a failure leaves for whoever reads it: the end of a failed test run's output, and, on a milestone
    // that could not be merged, that output with what an agent tried before the owner was asked.
    version: 21,
    sql: `
ALTER TABLE reviews ADD COLUMN said TEXT;
ALTER TABLE checks ADD COLUMN tail TEXT;
ALTER TABLE milestones ADD COLUMN detail_json TEXT;
`,
  },
  {
    // Version 21 was changed after it had first been run: a store that ran it early has what a reviewer said, but
    // not the end of a failed test run's output or a milestone's failure detail. Both are made sure of here, so
    // every store ends the same whichever version 21 it met. A version, once run anywhere, is never changed again.
    version: 22,
    sql: '',
    columns: [
      { table: 'checks', name: 'tail', type: 'TEXT' },
      { table: 'milestones', name: 'detail_json', type: 'TEXT' },
    ],
  },
  {
    // A slice an agent (or the owner) marked by hand, against what its job's own facts say: done when its work is
    // in without having been merged by Relay, or not done when what was merged turned out not to work. Kept with
    // who said so and why, for the job it was said of; a later build of the slice starts clean.
    version: 23,
    sql: `
ALTER TABLE slices ADD COLUMN marked_json TEXT;
`,
  },
  {
    // Small things remembered for one project between runs, each under its own key, as one JSON value: what the
    // VS Code extension kept in its workspace state (the said history, the knowledge queue, runs already seen…).
    // The app keeps them in the project's own store (docs/plans/relay-app.md, A.2).
    version: 24,
    sql: `
CREATE TABLE project_state (
  key TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  at INTEGER NOT NULL
);
`,
  },
  {
    // The record of the work (stage 3, full visibility): each file an agent changed in one of its turns for a slice's job,
    // with its lines, the task the turn was for, and the reason the agent gave in its report (null: none given). Kept
    // when the chat is deleted: it is what a slice's Activity and a file's history read. And who did each thing Relay
    // records of a slice and with git: an agent's name, 'relay' or 'owner'.
    version: 25,
    sql: `
CREATE TABLE file_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  slice_id TEXT,
  run_id TEXT NOT NULL,
  task_id TEXT,
  turn_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  path TEXT NOT NULL,
  added INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  why TEXT,
  at INTEGER NOT NULL,
  UNIQUE (turn_id, path)
);
CREATE INDEX file_changes_slice ON file_changes (slice_id, id);
CREATE INDEX file_changes_path ON file_changes (project, path);
CREATE INDEX file_changes_task ON file_changes (task_id);
ALTER TABLE slice_events ADD COLUMN actor TEXT NOT NULL DEFAULT 'relay';
ALTER TABLE git_actions ADD COLUMN actor TEXT NOT NULL DEFAULT 'relay';
`,
  },
  {
    // How big a check a slice's build gets (stage 4, proven by tests): small, normal, ui or risky, as `riskOf` decided it
    // before the build and again after it (the higher counts). Kept so the thresholds can be tuned from real results.
    version: 26,
    sql: `
ALTER TABLE slices ADD COLUMN tier TEXT;
`,
  },
  {
    // What a check found (stage 4, D.5): each point a reviewer raised, must or small, with the Coder's answer (fixed, or
    // disputed with why) and how it was settled. Only the reviewer that raised a point settles it.
    version: 27,
    sql: `
CREATE TABLE review_findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  loop_id TEXT NOT NULL,
  reviewer_agent TEXT NOT NULL,
  shard TEXT NOT NULL DEFAULT '',
  round INTEGER NOT NULL,
  text TEXT NOT NULL,
  severity TEXT NOT NULL,
  file TEXT,
  line INTEGER,
  state TEXT NOT NULL DEFAULT 'open',
  answer TEXT,
  answer_why TEXT,
  ruling TEXT,
  tree_stamp TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER
);
CREATE INDEX review_findings_loop ON review_findings (loop_id, id);
CREATE INDEX review_findings_run ON review_findings (run_id, id);
`,
  },
  {
    // The full test run, timed by Relay when the project is idle (stage 4, D.6), so the suite never grows into a slow
    // release: its command, how long it took, how many passed and failed, and its slowest tests when the runner says.
    version: 28,
    sql: `
CREATE TABLE test_runs (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  command TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  passed INTEGER,
  failed INTEGER,
  slowest_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX test_runs_project ON test_runs (project, started_at);
`,
  },
  {
    // Delivered (stage 5, Part E): what a done slice does now, in its builder's one sentence; and when the owner first
    // opened each done slice, so Home's Done rows show which they have not looked at yet. Slices done before this are
    // taken as seen: the owner is not handed a dot on every one at once.
    version: 29,
    sql: `
ALTER TABLE slices ADD COLUMN does_now TEXT;
CREATE TABLE delivered_seen (
  slice_id TEXT PRIMARY KEY,
  seen_at INTEGER NOT NULL
);
INSERT INTO delivered_seen (slice_id, seen_at) SELECT id, COALESCE(merged_at, updated_at) FROM slices WHERE state = 'done';
`,
  },
  {
    // A reply's items are read by their turn many times a reply (its summary, its questions, what it ran): found by
    // an index, not by reading every item in the store (docs/plans/performance.md, item 4).
    version: 30,
    sql: `
CREATE INDEX items_turn ON items (turn_id, ordinal);
`,
  },
  {
    // A milestone's short tag ("M5"), given once and kept (`MilestoneTags`): the number each milestone of a project was
    // given the first time it was seen. A row is never changed or removed, so a number is never given twice, whatever
    // is later added to, moved in or taken out of the roadmap.
    version: 31,
    sql: `
CREATE TABLE milestone_tags (
  project TEXT NOT NULL,
  milestone_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project, milestone_id)
);
`,
  },
  {
    // The project's own chat with the agent in charge (`ProjectChats`): which chat it is, one for each project, kept
    // for good. The one place that says so: a chat is the project's chat when, and only when, its row is here.
    version: 32,
    sql: `
CREATE TABLE project_chats (
  project TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`,
  },  {
    // Nothing waits for the owner before a merge (docs/plans/relay-core.md, decisions 1 and 7; 2026-11-29): the state in
    // which a slice, or a milestone, waited for their review is gone. One that was waiting is carried on: a slice is
    // merged as any approved slice is (`SliceRecords.sync`), a milestone's branch is brought in (`Milestones.sync`).
    // What their history says of the wait is kept as it happened.
    version: 33,
    sql: `
UPDATE slices SET state = 'merging', reason = NULL WHERE state = 'awaiting';
UPDATE milestones SET state = 'open', reason = NULL WHERE state = 'awaiting';
`,
  },
  {
    // A milestone's release (docs/plans/relay-core.md, rule 7; `Releases`): one row for each milestone, made when its
    // last slice is merged. Its notes, the version it would be and what the recipe runs; then how releasing it went.
    version: 34,
    sql: `
CREATE TABLE releases (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  milestone TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL,
  version TEXT,
  notes TEXT NOT NULL DEFAULT '',
  runs TEXT NOT NULL DEFAULT '',
  not_yet INTEGER NOT NULL DEFAULT 0,
  slices_json TEXT NOT NULL DEFAULT '[]',
  output TEXT,
  found TEXT,
  safe INTEGER,
  already TEXT,
  commit_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  released_at INTEGER,
  UNIQUE (project, milestone)
);
`,
  },
  {
    // A slice's pull request (pull-request mode, decision 6; `PullRequests`): one for each job whose work was pushed
    // as a branch and put up for the project's own checks, in place of being merged by Relay.
    version: 35,
    sql: `
CREATE TABLE slice_prs (
  run_id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  spec_path TEXT NOT NULL,
  branch TEXT NOT NULL,
  number INTEGER,
  url TEXT,
  state TEXT NOT NULL,
  merge_commit TEXT,
  opened_at INTEGER NOT NULL,
  checked_at INTEGER
);
`,
  },
];

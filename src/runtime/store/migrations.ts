/**
 * Forward-only migrations. A released migration is never edited: a change to the schema is a new
 * entry with the next version. Times are milliseconds since the epoch; `*_json` columns hold JSON text.
 */
import { PLAN_MIGRATIONS } from './planMigrations';

/** How much of what a chat was first asked is kept on the chat (`first_line`): enough for any list's line. */
export const FIRST_LINE_CHARS = 400;
/** Fills `first_line` and `first_at` of every chat from its first message: migration 64, for the chats there were. */
export const FIRST_LINE_BACKFILL = `UPDATE sessions SET
  first_line = (SELECT substr(trim(coalesce(json_extract(items.payload_json, '$.text'), '')), 1, ${FIRST_LINE_CHARS}) FROM items WHERE items.session_id = sessions.id AND items.kind = 'user_message' ORDER BY items.ordinal LIMIT 1),
  first_at = (SELECT items.created_at FROM items WHERE items.session_id = sessions.id AND items.kind = 'user_message' ORDER BY items.ordinal LIMIT 1);`;

export interface Migration {
  version: number;
  sql: string;
  /** Columns this version makes sure of: each is added only where it is not there already. */
  columns?: readonly { table: string; name: string; type: string }[];
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  agent_name TEXT NOT NULL,
  runner_kind TEXT NOT NULL,
  runner_session_id TEXT,
  worktree_id TEXT,
  parent_session_id TEXT REFERENCES sessions(id),
  dispatch_id TEXT,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX sessions_parent ON sessions(parent_session_id);

CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  ordinal INTEGER NOT NULL,
  source TEXT NOT NULL,
  state TEXT NOT NULL,
  stop_reason TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  UNIQUE (session_id, ordinal)
);
CREATE INDEX turns_state ON turns(state);

CREATE TABLE items (
  session_id TEXT NOT NULL REFERENCES sessions(id),
  item_id TEXT NOT NULL,
  turn_id TEXT REFERENCES turns(id),
  ordinal INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, item_id),
  UNIQUE (session_id, ordinal)
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  objective TEXT NOT NULL,
  coordinator_session_id TEXT NOT NULL REFERENCES sessions(id),
  spec_path TEXT,
  worktree_id TEXT,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  title TEXT NOT NULL,
  spec TEXT NOT NULL,
  role TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  state TEXT NOT NULL,
  result_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX tasks_run ON tasks(run_id);

CREATE TABLE dispatches (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  attempt INTEGER NOT NULL,
  agent_name TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id),
  worktree_id TEXT,
  state TEXT NOT NULL,
  outcome TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER,
  UNIQUE (task_id, attempt)
);

CREATE TABLE messages (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL REFERENCES runs(id),
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  type TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  payload_json TEXT,
  thread_id TEXT,
  read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE INDEX messages_recipient ON messages(recipient, read, sequence);

CREATE TABLE gates (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  question TEXT NOT NULL,
  options_json TEXT NOT NULL,
  state TEXT NOT NULL,
  resolution TEXT,
  resolved_by TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX gates_task ON gates(task_id);

CREATE TABLE checks (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  command TEXT NOT NULL,
  tree_stamp TEXT NOT NULL,
  state TEXT NOT NULL,
  exit_code INTEGER,
  pass_count INTEGER,
  fail_count INTEGER,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX checks_run ON checks(run_id);

CREATE TABLE reviews (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  dispatch_id TEXT REFERENCES dispatches(id),
  reviewer_agent TEXT NOT NULL,
  shard TEXT NOT NULL DEFAULT '',
  round INTEGER NOT NULL,
  verdict TEXT NOT NULL,
  tree_stamp TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX reviews_run ON reviews(run_id);

CREATE TABLE processes (
  id TEXT PRIMARY KEY,
  pid INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  command_hash TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id),
  state TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  closed_at INTEGER,
  UNIQUE (pid, started_at)
);
CREATE INDEX processes_session ON processes(session_id);

CREATE TABLE knowledge_deliveries (
  session_id TEXT NOT NULL REFERENCES sessions(id),
  pack_name TEXT NOT NULL,
  pack_hash TEXT NOT NULL,
  delivered_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, pack_name, pack_hash)
);
`,
  },
  {
    // Where a session runs and what its runner reported (capabilities, options): needed to resume it
    version: 2,
    sql: `
ALTER TABLE sessions ADD COLUMN cwd TEXT;
ALTER TABLE sessions ADD COLUMN runner_json TEXT;
`,
  },
  {
    // Snapshots of the session's folder (git tree ids): where a session started, and each turn's before and after
    version: 3,
    sql: `
ALTER TABLE sessions ADD COLUMN base_tree TEXT;
ALTER TABLE turns ADD COLUMN tree_before TEXT;
ALTER TABLE turns ADD COLUMN tree_after TEXT;
`,
  },
  {
    // What the user has typed into a chat's composer and not sent yet
    version: 4,
    sql: `
CREATE TABLE drafts (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id),
  text TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`,
  },
  {
    // Worktrees made for runs, and answers the user gave once to stand for later (for example: run this command)
    version: 5,
    sql: `
CREATE TABLE worktrees (
  id TEXT PRIMARY KEY,
  repo_root TEXT NOT NULL,
  path TEXT NOT NULL,
  branch TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  base_tree TEXT,
  run_id TEXT REFERENCES runs(id),
  state TEXT NOT NULL,
  step TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  removed_at INTEGER
);
CREATE TABLE standing_answers (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`,
  },
  {
    // Review loops (a runtime procedure over tasks), and where each run's receipt was written
    version: 6,
    sql: `
CREATE TABLE loops (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  caller_session_id TEXT NOT NULL REFERENCES sessions(id),
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL,
  round INTEGER NOT NULL,
  max_rounds INTEGER NOT NULL,
  config_json TEXT NOT NULL,
  ended_reason TEXT,
  receipt_path TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX loops_run ON loops(run_id);
ALTER TABLE reviews ADD COLUMN reason TEXT;
`,
  },
  {
    // Usage limits per runner; and what Relay sent, so that "cheaper" can be shown rather than claimed
    version: 7,
    sql: `
CREATE TABLE usage_limits (
  runner_kind TEXT NOT NULL,
  label TEXT NOT NULL,
  used_percent REAL NOT NULL,
  resets_at INTEGER,
  status TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (runner_kind, label)
);
ALTER TABLE turns ADD COLUMN sent_chars INTEGER;
ALTER TABLE turns ADD COLUMN preamble_chars INTEGER;
ALTER TABLE knowledge_deliveries ADD COLUMN characters INTEGER NOT NULL DEFAULT 0;
ALTER TABLE knowledge_deliveries ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    // Chats Relay opens for its own housekeeping (reading usage): never listed, never on the board
    version: 8,
    sql: `
ALTER TABLE sessions ADD COLUMN internal INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    // When the user marked a chat as done. Separate from whether its AI tool is running: a chat is
    // open until the user says otherwise, whatever its process is doing.
    version: 9,
    sql: `
ALTER TABLE sessions ADD COLUMN done_at INTEGER;
`,
  },
  {
    // What agents suggest be added to the project's knowledge: a note for a topic, or a new topic.
    // Nothing is written to a knowledge file until the user accepts one.
    version: 10,
    sql: `
CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  agent TEXT NOT NULL,
  session_id TEXT,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX proposals_state ON proposals(state);
`,
  },
  {
    // How a task's agent is to be started (only looking, on a given model, differing from another chat),
    // kept so a task restarted after the window closed is started the same way.
    version: 11,
    sql: `
ALTER TABLE tasks ADD COLUMN options_json TEXT;
`,
  },
  {
    // How adding a job's work to the project went, kept with the job: the one record of it, which the
    // Plan reads. A job whose work was added is completed.
    version: 12,
    sql: `
ALTER TABLE runs ADD COLUMN landing_json TEXT;
ALTER TABLE runs ADD COLUMN landed_at INTEGER;
`,
  },
  {
    // Everything Relay does with git, in the user's checkout or a job's copy, so the user can see it:
    // a copy made, work committed, added, refused (with what git said), changes set aside and put back.
    version: 13,
    sql: `
CREATE TABLE git_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  repo_root TEXT NOT NULL,
  place TEXT NOT NULL,
  kind TEXT NOT NULL,
  outcome TEXT NOT NULL,
  text TEXT NOT NULL,
  detail TEXT,
  ref TEXT,
  run_id TEXT,
  worktree_id TEXT
);
CREATE INDEX git_actions_repo ON git_actions(repo_root, at);
`,
  },
  {
    // One record per roadmap slice, the only truth about where it is: building, checking, merging, done
    // (merged, and nothing else), or failed with one reason. Slices whose work was already merged are
    // recorded as done; anything unmerged from before is rebuilt, not converted.
    version: 14,
    sql: `
CREATE TABLE slices (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  spec_path TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  run_id TEXT,
  merge_commit TEXT,
  merged_into TEXT,
  merged_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project, spec_path)
);
INSERT OR IGNORE INTO slices (id, project, spec_path, state, run_id, merged_at, created_at, updated_at)
  SELECT lower(hex(randomblob(16))), s.cwd, replace(r.spec_path, '\\', '/'), 'done', r.id, r.landed_at, r.created_at, r.landed_at
  FROM runs r JOIN sessions s ON s.id = r.coordinator_session_id
  WHERE r.spec_path IS NOT NULL AND r.landed_at IS NOT NULL
  ORDER BY r.landed_at DESC;
`,
  },
  {
    // The branch model of the slice workflow: main → milestone/<name> → slice/<name>. A worktree knows
    // what it is (a job's, or a milestone's own) and which worktree its work is merged into (none: the
    // user's own checkout). A milestone has one record: its branch, the branch it is merged into when all
    // its slices are done, and how that went.
    version: 15,
    sql: `
ALTER TABLE worktrees ADD COLUMN kind TEXT NOT NULL DEFAULT 'job';
ALTER TABLE worktrees ADD COLUMN target_id TEXT;
CREATE TABLE milestones (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  branch TEXT NOT NULL,
  base_branch TEXT,
  worktree_id TEXT,
  state TEXT NOT NULL,
  reason TEXT,
  merge_commit TEXT,
  merged_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project, key)
);
`,
  },
  {
    // Running the product for the owner to test: what is running for a project now (main, or a milestone's
    // work so far), where, and how starting it went. One per project: one thing runs at a time.
    version: 16,
    sql: `
CREATE TABLE product_runs (
  project TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  folder TEXT NOT NULL,
  state TEXT NOT NULL,
  url TEXT,
  reason TEXT,
  log TEXT,
  copied INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL
);
`,
  },
  {
    // What happened to a slice, and when: each change of where it is, a clash settled, a retry. A slice's
    // record says where it is now; this is how it got there, for its timeline. A slice that was already
    // under way starts its history with where it is now.
    version: 17,
    sql: `
CREATE TABLE slice_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  slice_id TEXT NOT NULL,
  run_id TEXT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  state TEXT,
  text TEXT NOT NULL DEFAULT ''
);
CREATE INDEX slice_events_slice ON slice_events (slice_id, seq);
INSERT INTO slice_events (slice_id, run_id, at, kind, state, text)
  SELECT id, run_id, updated_at, 'state', state, coalesce(reason, '') FROM slices;
`,
  },
  {
    // Where each check of a slice stands, each on its own: met, not met, or not known, as last ruled from
    // what its reviewers said and showed. Kept by the check's id, never its words (they are in its plan).
    // And the tasks of its plan its builder has ticked as done, by their place in the plan's list. A slice built
    // again starts with neither.
    version: 18,
    sql: `
CREATE TABLE slice_checks (
  slice_id TEXT NOT NULL,
  check_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  evidence TEXT NOT NULL DEFAULT '[]',
  spec TEXT NOT NULL,
  run_id TEXT,
  ruled_by TEXT NOT NULL DEFAULT '',
  ruled_at INTEGER NOT NULL,
  PRIMARY KEY (slice_id, check_id)
);
CREATE TABLE slice_tasks (
  slice_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  done_by TEXT NOT NULL DEFAULT '',
  done_at INTEGER NOT NULL,
  PRIMARY KEY (slice_id, n)
);
`,
  },
  {
    // Evidence: what was recorded for a slice, and for which of its checks: a run of the tests by Relay, what a
    // reviewer ruled, what an agent showed. Each names the code it was recorded on (a fingerprint of the
    // slice's files as they were), so evidence from older code is kept and never counted. And revisions: the
    // code put up at one commit each time a slice's build is approved (R1, R2…). A slice knows the code it is
    // at now, and each check's standing knows the code it was ruled on.
    version: 19,
    sql: `
ALTER TABLE slices ADD COLUMN stamp TEXT;
ALTER TABLE slice_checks ADD COLUMN stamp TEXT;
CREATE TABLE slice_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slice_id TEXT NOT NULL,
  check_id TEXT,
  kind TEXT NOT NULL,
  result TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  files TEXT NOT NULL DEFAULT '[]',
  stamp TEXT,
  phase TEXT NOT NULL DEFAULT '',
  recorded_by TEXT NOT NULL DEFAULT '',
  run_id TEXT,
  source TEXT UNIQUE,
  at INTEGER NOT NULL
);
CREATE INDEX slice_evidence_slice ON slice_evidence (slice_id, id);
CREATE TABLE slice_revisions (
  slice_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  commit_id TEXT,
  stamp TEXT,
  run_id TEXT,
  met INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL,
  PRIMARY KEY (slice_id, n)
);
`,
  },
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
  {
    // The new core's baseline (docs/plans/relay-core.md, rule 4; `NewCore`): ONE record for each project, written over
    // by each run. The recipe that was run (install, test, what a copy is given, ports, data), how it went, when, how
    // long, the end of the output, and the fingerprint of what the recipe was worked out from (`inputs`: when that
    // changes, it is run again). `running_since` is set while a run is under way; the rest is the last finished one.
    // (Numbered from 40: the versions below it are left for work under way on another branch; a gap is fine, versions
    // are applied in order of their number.)
    version: 40,
    sql: `
CREATE TABLE baselines (
  project TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  recipe_json TEXT,
  inputs TEXT,
  commit_sha TEXT,
  at INTEGER,
  took_ms INTEGER,
  tail TEXT,
  missing_json TEXT NOT NULL DEFAULT '[]',
  hooks_json TEXT NOT NULL DEFAULT '[]',
  running_since INTEGER
);
`,
  },
  {
    // A slice's event list (docs/plans/relay-core.md, rule 2; `SliceLog` in src/runtime/core/sliceLog.ts): everything
    // that happens to a slice of a project on the new core, in order, only ever added to. Its state, what holds it, its
    // tries, its proof, its times and its Activity are all read from these rows; a row is never changed or removed
    // (but with its slice, when the owner deletes that).
    version: 41,
    sql: `
CREATE TABLE slice_log (
  slice_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (slice_id, seq)
);
`,
  },
  // (the plan's own tables, from 60: kept in a file of their own, `planMigrations.ts`)
  ...PLAN_MIGRATIONS,
  {
    // 41 and 60 were written on two branches. A store that reached 60 before the two were joined never ran 41, since
    // a version at or below the store's own is passed over: the slice's event list is made here for it. A store that
    // ran 41 has the table, and this does nothing.
    version: 61,
    sql: `
CREATE TABLE IF NOT EXISTS slice_log (
  slice_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (slice_id, seq)
);
`,
  },
  {
    // What the lists of chats and slices show of a chat (its open questions, its summary, what was first asked) is
    // found by the kind of item, not by reading every item of every chat at each change: on a 500 MB store that read
    // took the engine 2 to 86 s, dozens of times a build (docs/plans/performance.md, item 14).
    version: 62,
    sql: `
CREATE INDEX items_kind ON items (session_id, kind, ordinal);
`,
  },
  {
    // A start of the product, step by step (the Run page, docs/design/mockups/run-starting.html): when it began (no
    // longer lost when its state changes), its steps and how it ended, how long the last good start took, and when
    // Relay's own run was last seen up (said when it is found stopped outside Relay).
    version: 63,
    sql: '',
    columns: [
      { table: 'product_runs', name: 'began_at', type: 'INTEGER' },
      { table: 'product_runs', name: 'good_ms', type: 'INTEGER' },
      { table: 'product_runs', name: 'start_json', type: 'TEXT' },
      { table: 'product_runs', name: 'seen_up_at', type: 'INTEGER' },
      { table: 'product_runs', name: 'gone_at', type: 'INTEGER' },
    ],
  },
  {
    // What a chat was first asked, kept on the chat once (its first line, and when): the lists of chats read it from
    // here instead of opening its first message, which a pasted picture made up to 1.4 MB, for every chat at every
    // build (the owner's morning, docs/plans/performance.md)
    version: 64,
    sql: `
ALTER TABLE sessions ADD COLUMN first_line TEXT;
ALTER TABLE sessions ADD COLUMN first_at INTEGER;
${FIRST_LINE_BACKFILL}
`,
  },
  {
    // When the last full reading of an AI tool's usage reported each limit (null: the limit was only ever said by
    // itself, as Claude Code does when a reply is cut off). A limit the newest full reading no longer reports is not
    // current, and one only said by itself ends at its reset (`UsageService`, `limitIsCurrent`): a rejection kept from
    // 12:59 made the owner's whole Claude Code look out for hours after only Fable ran out (2026-11-30). Limits kept
    // before this had no status when read in full (a limit said by itself always has one).
    version: 65,
    sql: `
ALTER TABLE usage_limits ADD COLUMN read_at INTEGER;
UPDATE usage_limits SET read_at = updated_at WHERE status IS NULL;
`,
  },
  {
    // The Relay home that started each process (`RELAY_HOME`, else ~/.relay). A Relay started on a copy of another
    // home's store (2026-12-01: a throwaway one on a copy of wan-editor's) read its processes table at start and ended
    // the owner's live agents by their pids. A process is now ended at start only when its record is this home's and
    // the live process carries this home in its environment (`ProcessRegistry.reconcile`). Records from before have none.
    version: 66,
    sql: '',
    columns: [{ table: 'processes', name: 'home', type: 'TEXT' }],
  },
  {
    // Indexes for hot queries: open questions across chats, incremental transcript catch-up (`listItemsSince`),
    // runs by coordinator chat, dispatches by worker chat, and worktrees by run.
    version: 67,
    sql: `
CREATE INDEX IF NOT EXISTS items_open_questions ON items (session_id, created_at, ordinal) WHERE kind = 'question';
CREATE INDEX IF NOT EXISTS items_session_updated ON items (session_id, updated_at, revision);
CREATE INDEX IF NOT EXISTS runs_coordinator ON runs (coordinator_session_id);
CREATE INDEX IF NOT EXISTS dispatches_session ON dispatches (session_id);
CREATE INDEX IF NOT EXISTS worktrees_run ON worktrees (run_id);
`,
  },
  {
    // What each reply cost in tokens, as its AI tool reported it once the reply settled (`SessionManager`): the input,
    // the part of it read from the tool's cache, and the output. Null where the tool reported nothing.
    version: 68,
    sql: '',
    columns: [
      { table: 'turns', name: 'input_tokens', type: 'INTEGER' },
      { table: 'turns', name: 'cache_read_tokens', type: 'INTEGER' },
      { table: 'turns', name: 'output_tokens', type: 'INTEGER' },
    ],
  },
];

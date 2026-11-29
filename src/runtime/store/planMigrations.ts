import type { Migration } from './migrations';

/**
 * The plan in Relay's store (docs/plans/relay-core.md, rule 2, stage 4): the tables a project's roadmap, milestones,
 * lists of slices and slice plans are kept in once it has been moved over (`src/plan/PlanStore.ts`). Numbered from
 * 60: 41 to 59 are left for work under way on another branch; versions are applied in the order of their numbers.
 */
export const PLAN_MIGRATIONS: readonly Migration[] = [
  {
    // One row for each project whose plan is in the store. `moved_at` is the durable flag: null while a move is being
    // checked (its rows are read back and compared with the files before anything is switched), set once it is.
    // `plan_milestones`: the sections of the roadmap page, in order. `plan_lists`: a milestone's list, by its path.
    // `plan_slices`: the lines of a list, in order; `slice_id` is given once and kept, `spec_path` is the key every
    // other record of a slice already uses. `plan_specs`: a slice's plan, by that path, with its words as written
    // (`front`, `body`) and a revision raised when they change. `plan_checks` and `plan_tasks`: its checks and tasks,
    // in order. `plan_exports`: the fingerprint of each page as Relay last wrote it, so a page changed by hand is told
    // from one Relay wrote.
    version: 60,
    sql: `
CREATE TABLE plan_projects (
  project TEXT PRIMARY KEY,
  moved_at INTEGER,
  has_roadmap INTEGER NOT NULL,
  problem TEXT,
  title TEXT NOT NULL DEFAULT '',
  updated TEXT,
  head TEXT NOT NULL DEFAULT '',
  errors_json TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
CREATE TABLE plan_milestones (
  project TEXT NOT NULL,
  position INTEGER NOT NULL,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT,
  sub_roadmap TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  summary_json TEXT NOT NULL DEFAULT '[]',
  line INTEGER NOT NULL,
  section TEXT NOT NULL,
  PRIMARY KEY (project, position)
);
CREATE TABLE plan_lists (
  project TEXT NOT NULL,
  path TEXT NOT NULL,
  problem TEXT,
  present INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL DEFAULT '',
  milestone TEXT,
  own_title TEXT,
  planned_slices INTEGER,
  errors_json TEXT NOT NULL DEFAULT '[]',
  tail TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (project, path)
);
CREATE TABLE plan_slices (
  project TEXT NOT NULL,
  list_path TEXT NOT NULL,
  position INTEGER NOT NULL,
  slice_id TEXT NOT NULL,
  spec_file TEXT NOT NULL,
  spec_path TEXT NOT NULL,
  title TEXT NOT NULL,
  checked INTEGER NOT NULL,
  depends_json TEXT NOT NULL DEFAULT '[]',
  lanes_json TEXT NOT NULL DEFAULT '[]',
  line INTEGER NOT NULL,
  lead TEXT NOT NULL DEFAULT '',
  line_text TEXT NOT NULL,
  PRIMARY KEY (project, list_path, position)
);
CREATE INDEX plan_slices_spec ON plan_slices (project, spec_path);
CREATE TABLE plan_specs (
  project TEXT NOT NULL,
  path TEXT NOT NULL,
  problem TEXT,
  title TEXT NOT NULL DEFAULT '',
  milestone TEXT,
  slice TEXT,
  issue TEXT,
  agreed_hash TEXT,
  lanes_json TEXT NOT NULL DEFAULT '[]',
  reviewers_json TEXT NOT NULL DEFAULT '[]',
  follows TEXT,
  reverts TEXT,
  restore_data TEXT,
  outcome TEXT,
  body_hash TEXT NOT NULL DEFAULT '',
  errors_json TEXT NOT NULL DEFAULT '[]',
  front TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project, path)
);
CREATE TABLE plan_checks (
  project TEXT NOT NULL,
  spec_path TEXT NOT NULL,
  position INTEGER NOT NULL,
  check_id TEXT NOT NULL,
  text TEXT NOT NULL,
  kind TEXT,
  checked INTEGER NOT NULL,
  PRIMARY KEY (project, spec_path, position)
);
CREATE TABLE plan_tasks (
  project TEXT NOT NULL,
  spec_path TEXT NOT NULL,
  position INTEGER NOT NULL,
  text TEXT NOT NULL,
  checked INTEGER NOT NULL,
  PRIMARY KEY (project, spec_path, position)
);
CREATE TABLE plan_exports (
  project TEXT NOT NULL,
  path TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (project, path)
);
`,
  },
];

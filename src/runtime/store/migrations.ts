/**
 * Forward-only migrations. A released migration is never edited: a change to the schema is a new
 * entry with the next version. Times are milliseconds since the epoch; `*_json` columns hold JSON text.
 */
import { PLAN_MIGRATIONS } from './planMigrations';
import { CACHE_WRITE_MIGRATIONS } from './migrations/cacheWrite';
import { V001_MIGRATIONS } from './migrations/v001';
import { V002_TO_019_MIGRATIONS } from './migrations/v002to019';
import { V020_TO_035_MIGRATIONS } from './migrations/v020to035';
import { FIRST_LINE_BACKFILL, type Migration } from './migrationParts';

export { FIRST_LINE_CHARS, FIRST_LINE_BACKFILL, type Migration } from './migrationParts';

export const MIGRATIONS: readonly Migration[] = [
  ...V001_MIGRATIONS,
  ...V002_TO_019_MIGRATIONS,
  ...V020_TO_035_MIGRATIONS,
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
    // Indexes for hot queries: open questions, transcript catch-up (`listItemsSince`), runs, dispatches and worktrees.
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
    // What each reply cost in tokens, as its AI tool reported it once it settled: input, cache read and output; null if none.
    version: 68,
    sql: '',
    columns: [
      { table: 'turns', name: 'input_tokens', type: 'INTEGER' },
      { table: 'turns', name: 'cache_read_tokens', type: 'INTEGER' },
      { table: 'turns', name: 'output_tokens', type: 'INTEGER' },
    ],
  },
  ...CACHE_WRITE_MIGRATIONS,
];

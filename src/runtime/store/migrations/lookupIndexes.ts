import type { Migration } from '../migrations';

export const LOOKUP_INDEX_MIGRATIONS: readonly Migration[] = [
  {
    // The lookups Relay makes most often find their rows through an index, not by reading the whole table (register
    // row 23). Each index was checked with EXPLAIN QUERY PLAN against the query named beside it.
    version: 75,
    sql: `
-- open questions across chats (JournalStore.allOpenQuestions): only open ones, in the order they are read
DROP INDEX IF EXISTS items_open_questions;
CREATE INDEX IF NOT EXISTS items_open_questions ON items (created_at, ordinal, session_id) WHERE kind = 'question' AND json_extract(payload_json, '$.state') = 'open';
-- a run's slice record (pipeline, sliceEnd)
CREATE INDEX IF NOT EXISTS slices_run ON slices (run_id);
-- a project's slices in one state, in the order they were made (planSettle, planBuild)
CREATE INDEX IF NOT EXISTS slices_project_state ON slices (project, state, created_at);
-- the newest record for a plan file (wiring/slices.ts)
CREATE INDEX IF NOT EXISTS slices_spec ON slices (spec_path, updated_at);
-- the count of working chats (Runtime), the chat list (JournalStore.listSessions, listInternalSessions)
CREATE INDEX IF NOT EXISTS sessions_internal_state ON sessions (internal, state);
CREATE INDEX IF NOT EXISTS sessions_internal_created ON sessions (internal, created_at);
-- a run's messages (board/measures.ts); a reader's mail after a sequence (orchestrationMail.ts)
CREATE INDEX IF NOT EXISTS messages_run ON messages (run_id);
CREATE INDEX IF NOT EXISTS messages_recipient_sequence ON messages (recipient, sequence);
-- a run's file changes and git actions, in order (FileChanges, GitActivity)
CREATE INDEX IF NOT EXISTS file_changes_run ON file_changes (run_id, at, id);
CREATE INDEX IF NOT EXISTS git_actions_run ON git_actions (run_id, at, id);
-- processes by state, in order (listProcesses, the clean-up of exited ones)
CREATE INDEX IF NOT EXISTS processes_state ON processes (state, recorded_at);
-- the plan line of a slice record (Efficiency): version 60 made it without list_path, so it is made again
DROP INDEX IF EXISTS plan_slices_spec;
CREATE INDEX IF NOT EXISTS plan_slices_spec ON plan_slices (project, spec_path, list_path);
-- knowledge totals per pack, read from the index alone (OrchestrationStore.knowledgeUse)
CREATE INDEX IF NOT EXISTS knowledge_deliveries_pack ON knowledge_deliveries (pack_name, delivered_at, skipped, characters);
`,
  },
];

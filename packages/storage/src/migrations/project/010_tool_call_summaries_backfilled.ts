// project.db 010: records that every blob-held tool call has its inline summary, so `backfillToolCallSummaries` runs once
// per project and afterwards costs one lookup by primary key. Existing stores start at 0 and are backfilled on the
// engine's next start. Forward-only: never edited.
export default `
ALTER TABLE project_settings ADD COLUMN tool_call_summaries_backfilled INTEGER NOT NULL DEFAULT 0
  CHECK (tool_call_summaries_backfilled IN (0, 1));
`;

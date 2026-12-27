// global.db 041: stored Inbox heads are ordered and counted by priority alone, so the bucket and its three counts go. The
// heads are only a cache: one saved before cards said what they show, or before High was counted, is dropped whole, to
// read as "not reported yet" until its engine reports again. Forward-only: once shipped, never edited.
export default `
DELETE FROM inbox_head_meta WHERE (synced_at IS NOT NULL AND high_count IS NULL)
  OR project_id IN (SELECT project_id FROM inbox_head WHERE capability_json IS NULL);
DELETE FROM inbox_head WHERE project_id NOT IN (SELECT project_id FROM inbox_head_meta);
ALTER TABLE inbox_head DROP COLUMN bucket;
ALTER TABLE inbox_head_meta DROP COLUMN needs_count;
ALTER TABLE inbox_head_meta DROP COLUMN ready_count;
ALTER TABLE inbox_head_meta DROP COLUMN unread_count;
`;

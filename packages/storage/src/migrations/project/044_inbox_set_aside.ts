// project.db 044: what the Inbox's Done tab lists, newest first, whatever the size of the history behind it.
//   - `inbox_state_archived` seeks the items the owner marked done.
//   - `items_answered_recent` seeks the question and approval cards they answered. A query spells its predicate exactly.
// Forward-only: never edited.
export default `
CREATE INDEX inbox_state_archived ON inbox_state (archived_at DESC) WHERE archived_at IS NOT NULL;
CREATE INDEX items_answered_recent ON items (updated_at DESC, id DESC)
  WHERE kind = 'question' AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.state') END = 'answered';
`;

// project.db 018: the chat cards still waiting on the owner, found by seeking instead of scanning every chat item.
//   - `items_open_questions` holds only `question` items whose payload is not yet settled, so a project-wide or per-chat
//     read of open cards costs O(open), however many items the chats have grown to.
//   - A payload counts as open when it is stored in a blob (NULL), is not JSON, or has no `state` / `state = 'open'`;
//     `NOT json_valid` is checked first so a non-JSON payload is indexed rather than failing the write.
//   - Queries must spell this predicate exactly for the planner to use the partial index.
// Forward-only: never edited.
export default `
CREATE INDEX items_open_questions ON items (kind, session_id, id)
  WHERE kind = 'question'
    AND (payload_json IS NULL
      OR NOT json_valid(payload_json)
      OR json_extract(payload_json, '$.state') IS NULL
      OR json_extract(payload_json, '$.state') = 'open');
`;

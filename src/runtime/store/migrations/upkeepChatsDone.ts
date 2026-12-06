import type { Migration } from '../migrations';

export const UPKEEP_CHATS_DONE_MIGRATIONS: readonly Migration[] = [
  {
    // A knowledge-upkeep chat (its runner carries `upkeep`) whose last turn ended cleanly is done, at its last update
    // (as Upkeep now marks it when it ends): only where not marked yet. One whose last turn failed, was stopped or cut
    // off, or one still asking the owner something, is left as it is, so it still shows; nothing is deleted.
    version: 76,
    sql: `UPDATE sessions SET done_at = updated_at WHERE done_at IS NULL AND json_extract(runner_json, '$.upkeep') IS NOT NULL AND (
  SELECT t.state FROM turns t WHERE t.session_id = sessions.id ORDER BY t.ordinal DESC LIMIT 1
) = 'ended' AND NOT EXISTS (
  SELECT 1 FROM items i WHERE i.session_id = sessions.id AND i.kind = 'question' AND json_extract(i.payload_json, '$.state') = 'open'
);`,
  },
];

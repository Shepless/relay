// global.db 040: the Priority Inbox. Stored heads gain a priority (the rows already there keep their place: needs_you is
// High, ready_to_land Normal, activity Low), what each card shows and allows, and the engine's exact High count.
// `host_inbox_state` remembers what the owner did with a host or preview alert and whether it was sent, `subscriptions`
// when a sign-in was lost, and `settings` the owner's changes to the per-type alert switches. Forward-only: once shipped,
// never edited.
export default `
ALTER TABLE inbox_head ADD COLUMN priority TEXT NOT NULL DEFAULT 'low' CHECK (priority IN ('high', 'normal', 'low'));
UPDATE inbox_head SET priority = CASE bucket WHEN 'needs_you' THEN 'high' WHEN 'ready_to_land' THEN 'normal' ELSE 'low' END;
ALTER TABLE inbox_head ADD COLUMN capability_json TEXT;
ALTER TABLE inbox_head_meta ADD COLUMN high_count INTEGER;

CREATE TABLE host_inbox_state (
  kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  project_id TEXT REFERENCES projects (id) ON DELETE CASCADE,
  occurrence TEXT NOT NULL,
  snoozed_until INTEGER,
  dismissed_at INTEGER,
  alerted_at INTEGER,
  PRIMARY KEY (kind, entity_id)
) STRICT;

CREATE INDEX host_inbox_state_project ON host_inbox_state (project_id);

ALTER TABLE subscriptions ADD COLUMN auth_lost_at INTEGER;
ALTER TABLE settings ADD COLUMN notify_inbox_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(notify_inbox_json));
`;

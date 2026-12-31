// Match the reserved name after JavaScript trim, including non-ASCII whitespace.
const reserved = (name: string) => `lower(trim(${name}, char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,
  8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))) = 'lead'`;
const primary = '(SELECT id FROM sessions WHERE is_primary_lead = 1)';
const unpaired = (id: string) => `NOT EXISTS (SELECT 1 FROM worktree_sessions WHERE session_id = ${id})`;
const valid = `NEW.agent_name = 'Lead' AND NEW.parent_session_id IS NULL AND NEW.dispatch_id IS NULL
  AND NEW.ended_at IS NULL AND NEW.archived_at IS NULL AND NEW.state <> 'closed' AND ${unpaired('NEW.id')}`;
const identity = `SELECT RAISE(ABORT, 'Invalid primary Lead identity')
  WHERE CASE WHEN NEW.is_primary_lead = 1 THEN NOT (${valid}) ELSE ${reserved('NEW.agent_name')} END;`;
const liveSlices = "(state IN ('queued', 'active', 'completed') OR hold_code IS NOT NULL)";

const liveLeads = 'SELECT id FROM lead_candidates WHERE unended AND visible';
const unendedLeads = 'SELECT id FROM lead_candidates WHERE unended';
// Archiving hides a chat without ending it, so its reminders still fire; their unread mail must follow.
const movedMail = `read_at IS NULL AND (recipient_session_id IN (${liveLeads})
  OR (kind = 'reminder' AND recipient_session_id IN (${unendedLeads})))`;
const ownsSharedTurn = (session: string) => `EXISTS (
  SELECT 1 FROM turns t JOIN items i ON i.turn_id = t.id
  WHERE t.session_id = ${session} AND i.session_id <> t.session_id)`;
const replacesProtected = `EXISTS (SELECT 1 FROM sessions s WHERE (s.id = NEW.id OR s.rowid = NEW.rowid)
  AND (s.is_primary_lead = 1 OR ${ownsSharedTurn('s.id')}))`;

export default `
-- Keep a valid incumbent ahead of newer conversations. Pairing and worker aliases never confer authority.
CREATE TEMP TABLE lead_check (ok INTEGER NOT NULL CHECK (ok = 1)) STRICT;
CREATE TEMP TABLE lead_candidates AS
  SELECT id, is_primary_lead, updated_at, ended_at IS NULL AND state <> 'closed' AS unended, archived_at IS NULL AS visible
  FROM sessions WHERE (is_primary_lead = 1 OR ${reserved('agent_name')})
    AND parent_session_id IS NULL AND dispatch_id IS NULL AND ${unpaired('sessions.id')};
UPDATE sessions SET is_primary_lead = 0 WHERE is_primary_lead = 1;
UPDATE sessions SET agent_name = 'Lead', is_primary_lead = 1 WHERE id = (
  ${liveLeads} ORDER BY is_primary_lead DESC, updated_at DESC, id LIMIT 1);
-- A pristine database gets its first conversation at bootstrap, in the same write as first use.
INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at)
  SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)),2)
    || '-8' || substr(hex(randomblob(2)),2) || '-' || hex(randomblob(6))),
    'Lead', 'claude', 1, 'idle', unixepoch()*1000, unixepoch()*1000
  WHERE EXISTS (SELECT 1 FROM sessions) AND ${primary} IS NULL;
INSERT INTO lead_check SELECT ${primary} IS NOT NULL OR NOT EXISTS (SELECT 1 FROM sessions);
DELETE FROM lead_candidates WHERE id = ${primary};
UPDATE sessions SET agent_name = CASE WHEN parent_session_id IS NOT NULL OR dispatch_id IS NOT NULL
    THEN 'Lead assistant' ELSE 'Pair' END
  WHERE is_primary_lead = 0 AND ${reserved('agent_name')} AND id NOT IN (SELECT id FROM lead_candidates);

CREATE TEMP TABLE lead_runs AS
  SELECT id FROM runs WHERE lead_session_id IN (SELECT id FROM lead_candidates) AND (
    ended_at IS NULL OR (slice_id IS NULL AND release_id IS NULL AND workflow_kind = 'delivery'
      AND CASE WHEN json_valid(pipeline_json) THEN json_type(pipeline_json, '$.card.decision') = 'null' END)
    OR id IN (SELECT p.run_id FROM pipeline_runtime p JOIN slices s ON s.id = p.slice_id WHERE s.hold_code IS NOT NULL));

-- Move records in place. In particular answeredBy points to the user_message id, and snoozes and
-- blob references point to the question id. Completed question turns keep their original attribution.
CREATE TEMP TABLE lead_turns AS
  SELECT id, (SELECT coalesce(max(ordinal),0) FROM turns WHERE session_id = ${primary})
    + row_number() OVER (ORDER BY created_at, session_id, ordinal) AS position
  FROM turns WHERE (state IN ('queued','running') AND session_id IN (${liveLeads}))
    -- Archiving can hide a stopped owner's queue. Preserve it with the stop flag, without replaying wakes.
    OR (state = 'queued' AND source <> 'system' AND session_id IN (${unendedLeads}));
-- Notices address one shared job by key. Keep the primary copy or the newest incoming one.
-- Questions and messages have independent IDs, so only their conflicting keys change.
CREATE TEMP TABLE lead_items AS
WITH ranked AS (
  SELECT id, session_id, item_key, kind, created_at, ordinal,
    row_number() OVER (PARTITION BY item_key ORDER BY kind = 'notice' DESC, updated_at DESC, id DESC) AS priority
  FROM items WHERE session_id IN (SELECT id FROM lead_candidates) AND (
    turn_id IN (SELECT id FROM lead_turns)
    OR (kind = 'question' AND CASE WHEN json_valid(payload_json) THEN payload_json ->> 'answeredBy' IN (
      SELECT id FROM items WHERE turn_id IN (SELECT id FROM lead_turns)) END)
    -- Archived chats keep answerable cards, so every unended candidate hands its open cards over.
    OR (kind = 'question' AND session_id IN (${unendedLeads})
      AND CASE WHEN json_valid(payload_json) THEN coalesce(payload_json ->> 'state','open') = 'open'
      OR (json_type(payload_json,'$.approval') = 'object' AND payload_json ->> '$.approval.settledAt' IS NULL)
      ELSE 1 END)
    OR (kind = 'notice' AND (item_key IN (SELECT 'playbook:' || id FROM lead_runs)
      OR item_key IN (SELECT 'abtest:' || id FROM lead_runs)
      OR item_key IN (SELECT 'architecture:' || work_key FROM lead_watch WHERE kind = 'review' AND session_id IN (SELECT id FROM lead_candidates)))))
), keyed AS (
  SELECT *, priority > 1 OR EXISTS (SELECT 1 FROM items dest
    WHERE dest.session_id = ${primary} AND dest.item_key = ranked.item_key) AS collision
  FROM ranked
)
SELECT id, CASE WHEN collision THEN item_key || ':migrated:' || id ELSE item_key END AS new_key,
  (SELECT coalesce(max(ordinal),0) FROM items WHERE session_id = ${primary})
    + row_number() OVER (ORDER BY created_at, session_id, ordinal) AS position
FROM keyed WHERE kind <> 'notice' OR NOT collision;
UPDATE turns SET session_id = ${primary}, ordinal = position FROM lead_turns WHERE turns.id = lead_turns.id;
UPDATE items SET session_id = ${primary}, ordinal = position, item_key = new_key FROM lead_items WHERE items.id = lead_items.id;
UPDATE items_fts SET session_id = ${primary} WHERE rowid IN (SELECT id FROM lead_items);

UPDATE runs SET lead_session_id = ${primary} WHERE id IN (SELECT id FROM lead_runs);
UPDATE slices SET queued_by_session_id = ${primary} WHERE queued_by_session_id IN (SELECT id FROM lead_candidates) AND ${liveSlices};
INSERT INTO lead_watch (kind, work_key, session_id)
  SELECT DISTINCT kind, work_key, ${primary} FROM lead_watch WHERE session_id IN (SELECT id FROM lead_candidates)
  ON CONFLICT DO NOTHING;
DELETE FROM lead_watch AS old WHERE session_id IN (SELECT id FROM lead_candidates)
  AND EXISTS (SELECT 1 FROM lead_watch dest WHERE dest.session_id = ${primary}
    AND dest.kind = old.kind AND dest.work_key = old.work_key);
UPDATE chat_reminders SET session_id = ${primary} WHERE session_id IN (SELECT id FROM lead_candidates) AND enabled = 1;
UPDATE agent_mail SET recipient_session_id = ${primary}, wake_turn_id = NULL WHERE ${movedMail};

CREATE TEMP TABLE incoming AS
  SELECT group_concat(nullif(draft_text,''), char(10,10) ORDER BY updated_at,id) AS draft,
    max(stopped_by_owner) AS stopped, max(wake_failures) AS failures
  FROM sessions WHERE id IN (${unendedLeads});
UPDATE sessions SET draft_text = concat_ws(char(10,10), nullif(draft_text,''), draft),
    draft_revision = draft_revision + (draft IS NOT NULL),
    stopped_by_owner = max(stopped_by_owner, stopped), wake_failures = max(wake_failures, failures)
  FROM incoming WHERE is_primary_lead = 1 AND stopped IS NOT NULL;
INSERT INTO lead_check SELECT changes() = (SELECT stopped IS NOT NULL FROM incoming);
DROP TABLE incoming;
UPDATE sessions SET state = 'needs_user' WHERE is_primary_lead = 1 AND state IN ('idle','open') AND EXISTS (
  SELECT 1 FROM items WHERE id IN (SELECT id FROM lead_items) AND kind = 'question' AND hidden = 0
    AND CASE WHEN json_valid(payload_json) THEN coalesce(payload_json ->> 'state','open') = 'open' ELSE 1 END);
UPDATE sessions SET agent_name = 'Lead history', state = 'closed', ended_at = coalesce(ended_at,sessions.updated_at),
    archived_at = coalesce(archived_at,sessions.updated_at), draft_text = CASE WHEN unended THEN '' ELSE draft_text END
  FROM lead_candidates c WHERE sessions.id = c.id;

-- An ignored transfer must fail the same transaction as a constraint error.
INSERT INTO lead_check SELECT changes() = (SELECT count(*) FROM lead_candidates);
INSERT INTO lead_check SELECT NOT EXISTS (
  SELECT 1 FROM lead_items m LEFT JOIN items i ON i.id = m.id WHERE i.session_id IS NOT ${primary}
  UNION ALL SELECT 1 FROM lead_turns m LEFT JOIN turns t ON t.id = m.id WHERE t.session_id IS NOT ${primary}
  UNION ALL SELECT 1 FROM runs WHERE id IN (SELECT id FROM lead_runs) AND lead_session_id IS NOT ${primary}
  UNION ALL SELECT 1 FROM slices WHERE queued_by_session_id IN (SELECT id FROM lead_candidates) AND ${liveSlices}
  UNION ALL SELECT 1 FROM lead_watch WHERE session_id IN (SELECT id FROM lead_candidates)
  UNION ALL SELECT 1 FROM chat_reminders WHERE session_id IN (SELECT id FROM lead_candidates) AND enabled = 1
  UNION ALL SELECT 1 FROM agent_mail WHERE ${movedMail}
  UNION ALL SELECT 1 FROM sessions WHERE is_primary_lead = 0 AND ${reserved('agent_name')});
DROP TABLE lead_check;
DROP TABLE lead_items;
DROP TABLE lead_turns;
DROP TABLE lead_runs;
DROP TABLE lead_candidates;

-- The partial unique index prevents two primaries. The deferred reference prevents zero at commit,
-- while allowing handover to retire its source before inserting its successor.
ALTER TABLE sessions ADD COLUMN primary_slot INTEGER GENERATED ALWAYS AS (nullif(is_primary_lead,0)) VIRTUAL;
CREATE UNIQUE INDEX sessions_slot ON sessions(primary_slot);
CREATE TABLE primary_lead_required (
  slot INTEGER PRIMARY KEY CHECK (slot = 1) REFERENCES sessions(primary_slot) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
) STRICT;
INSERT INTO primary_lead_required SELECT 1 FROM sessions WHERE is_primary_lead = 1;
CREATE TRIGGER keep_lead_requirement BEFORE DELETE ON primary_lead_required BEGIN
  SELECT RAISE(ABORT, 'Cannot remove primary Lead requirement');
END;
CREATE TRIGGER require_primary AFTER INSERT ON sessions WHEN NEW.is_primary_lead = 1 BEGIN
  INSERT INTO primary_lead_required SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM primary_lead_required);
END;

-- SQLite REPLACE can silently delete a conflicting row without firing its DELETE trigger.
CREATE TRIGGER lead_insert BEFORE INSERT ON sessions BEGIN
  ${identity}
  SELECT RAISE(ABORT, 'Cannot replace primary Lead') WHERE
    (NEW.is_primary_lead = 1 AND ${primary} IS NOT NULL) OR ${replacesProtected};
END;
CREATE TRIGGER lead_update BEFORE UPDATE ON sessions
  WHEN OLD.is_primary_lead = 1 OR NEW.is_primary_lead = 1 OR NEW.agent_name <> OLD.agent_name
    OR OLD.agent_name = 'Lead history' OR NEW.id <> OLD.id OR NEW.rowid <> OLD.rowid BEGIN
  ${identity}
  SELECT RAISE(ABORT, 'Cannot change primary Lead') WHERE
    ((NEW.id <> OLD.id OR NEW.rowid <> OLD.rowid) AND (OLD.is_primary_lead = 1 OR ${replacesProtected}))
    OR NEW.is_primary_lead > OLD.is_primary_lead
    OR (OLD.is_primary_lead = 1 AND NEW.is_primary_lead = 0 AND NOT (
      NEW.agent_name = 'Lead history' AND NEW.state = 'closed' AND NEW.ended_at IS NOT NULL AND NEW.archived_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM lead_handover WHERE source = OLD.id AND phase = 'preparing')))
    OR (OLD.agent_name = 'Lead history' AND OLD.ended_at IS NOT NULL AND (NEW.agent_name <> OLD.agent_name OR NEW.ended_at IS NULL
      OR (OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL) OR NEW.state <> OLD.state
      OR (NEW.draft_text <> OLD.draft_text AND NEW.draft_text <> '')));
END;
CREATE TRIGGER lead_delete BEFORE DELETE ON sessions WHEN OLD.is_primary_lead = 1 OR ${ownsSharedTurn('OLD.id')} BEGIN
  SELECT RAISE(ABORT, 'Cannot delete primary Lead');
END;
CREATE TRIGGER shared_turn_delete BEFORE DELETE ON turns
  WHEN EXISTS (SELECT 1 FROM items WHERE turn_id = OLD.id AND session_id <> OLD.session_id) BEGIN
  SELECT RAISE(ABORT, 'Cannot delete a turn supporting primary Lead cards');
END;
${['INSERT', 'UPDATE OF id, rowid, session_id, ordinal'].map((event, index) => `
CREATE TRIGGER shared_turn_replace_${index} BEFORE ${event} ON turns WHEN EXISTS (
  SELECT 1 FROM turns t JOIN items i ON i.turn_id = t.id
  WHERE (t.id = NEW.id OR (t.session_id = NEW.session_id AND t.ordinal = NEW.ordinal))
    AND i.session_id <> t.session_id) BEGIN
  SELECT RAISE(ABORT, 'Cannot replace a turn supporting primary Lead cards');
END;`).join('')}
CREATE TRIGGER history_read_only BEFORE INSERT ON turns
  WHEN NEW.state IN ('queued','running') AND EXISTS (SELECT 1 FROM sessions WHERE id = NEW.session_id AND agent_name = 'Lead history' AND ended_at IS NOT NULL) BEGIN
  SELECT RAISE(ABORT, 'Cannot write to primary Lead history');
END;
${['INSERT', 'UPDATE OF session_id'].map((event, index) => `
CREATE TRIGGER lead_pair_${index} BEFORE ${event} ON worktree_sessions WHEN NEW.session_id = ${primary} BEGIN
  SELECT RAISE(ABORT, 'Cannot pair primary Lead');
END;`).join('')}
`;

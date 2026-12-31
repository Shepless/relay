// A wait belongs to the entity, even when two visits share a clock tick. Edits within a wait keep its identity.
function waitGeneration(table: string, column: string, waiting: string): string {
  return `
ALTER TABLE ${table} ADD COLUMN wait_generation INTEGER NOT NULL DEFAULT 0 CHECK (wait_generation >= 0);
UPDATE ${table} SET wait_generation = 1 WHERE ${column} ${waiting};
CREATE TRIGGER ${table}_new_wait AFTER UPDATE OF ${column} ON ${table}
WHEN NEW.${column} ${waiting} AND NEW.${column} IS NOT OLD.${column} BEGIN
  UPDATE ${table} SET wait_generation = OLD.wait_generation + 1 WHERE id = NEW.id;
END;`;
}

export default `
${waitGeneration('slices', 'hold_code', 'IS NOT NULL')}
${waitGeneration('runs', 'state', "= 'awaiting_gate'")}
${waitGeneration('releases', 'state', "IN ('held', 'awaiting_gate')")}

ALTER TABLE milestones ADD COLUMN landing_status TEXT CHECK (landing_status IN ('succeeded','failed','interrupted'));
ALTER TABLE milestones ADD COLUMN landing_message TEXT CHECK (length(landing_message) BETWEEN 1 AND 2048);
ALTER TABLE milestones ADD COLUMN landing_finished_at INTEGER CHECK (
  landing_finished_at >= 0 AND (landing_finished_at IS NULL) = (landing_status IS NULL)
  AND (landing_finished_at IS NULL) = (landing_message IS NULL)
);

-- A commit can be checked again in place. Allocate on the accepted write, including an identical upsert.
ALTER TABLE baselines ADD COLUMN accepted_order INTEGER NOT NULL DEFAULT 0 CHECK (accepted_order >= 0);
WITH ranked AS (
  SELECT id, row_number() OVER (ORDER BY created_at, check_run_id, id) AS n FROM baselines
)
UPDATE baselines SET accepted_order = ranked.n FROM ranked WHERE baselines.id = ranked.id;
CREATE UNIQUE INDEX baselines_accepted_order ON baselines (accepted_order);
${['INSERT', 'UPDATE OF outcome'].map((event, i) => `
CREATE TRIGGER baseline_accepted_${i} AFTER ${event} ON baselines BEGIN
  UPDATE baselines SET accepted_order = (SELECT max(accepted_order) + 1 FROM baselines) WHERE id = NEW.id;
END;`).join('\n')}

-- Only open waves have membership. NULL queue origin means the owner, separate from every chat.
ALTER TABLE slices ADD COLUMN batch_id TEXT CHECK (batch_id <> '');
CREATE INDEX slices_batch ON slices (batch_id) WHERE batch_id IS NOT NULL;
CREATE INDEX slices_batch_origin ON slices (queued_by_session_id, batch_id) WHERE batch_id IS NOT NULL;

-- Keep every queue occurrence for overlap, but assign membership only from the latest.
-- Before the first queue a prerequisite is planned. Imports without events use their stored state.
WITH RECURSIVE events AS (
  SELECT id AS seq, slice_id AS id, kind, to_state FROM pipeline_events WHERE kind <> 'released'
  UNION ALL SELECT 0, id, NULL, 'planned' FROM slices
), history AS (
  SELECT *, lead(kind) OVER w AS following, lead(seq, 1, 9223372036854775807) OVER w AS until_seq,
    max(seq) FILTER (WHERE kind = 'queued') OVER w AS queued,
    max(seq) FILTER (WHERE kind = 'queued') OVER (PARTITION BY id) AS latest
  FROM events WINDOW w AS (PARTITION BY id ORDER BY seq)
), intervals AS MATERIALIZED (
  SELECT h.id, seq, until_seq, queued, latest,
    CASE WHEN following IS NULL THEN s.state ELSE to_state END AS state,
    CASE WHEN following IS NULL THEN coalesce(s.hold_code, 'quota') <> 'quota'
      -- Legacy hold + carry_on cannot distinguish quota from no_model/no_reviewer.
      -- Keep earlier finished siblings in both cases. An explicit gate still breaks the wave.
      WHEN kind = 'hold' THEN following <> 'carry_on'
      ELSE kind IN ('gate','gate_refused','stopped') END AS held
  FROM history h JOIN slices s ON s.id = h.id
), blocked(id, start, finish) AS (
  SELECT id, seq, until_seq FROM intervals WHERE state = 'planned' OR held
  UNION
  -- Intersect each pause with unfinished dependents, even across queue origins.
  SELECT i.id, max(b.start, i.seq), min(b.finish, i.until_seq)
  FROM blocked b JOIN slice_dependencies d ON d.depends_on_id = b.id
    JOIN intervals i ON i.id = d.slice_id AND i.state IN ('queued','active')
  WHERE b.start < i.until_seq AND i.seq < b.finish
), changes AS (
  -- A dependent may have no event of its own when a prerequisite stops or resumes.
  -- Apply all blocker changes at the same event together before testing movement.
  SELECT id, seq, seq AS event, 0 AS delta FROM intervals
  UNION ALL SELECT id, start, NULL, 1 FROM blocked
  UNION ALL SELECT id, finish, NULL, -1 FROM blocked WHERE finish < 9223372036854775807
), points AS (
  SELECT id, seq, max(max(event)) OVER w AS event, sum(sum(delta)) OVER w AS blockers,
    lead(seq, 1, 9223372036854775807) OVER w AS until_seq
  FROM changes GROUP BY id, seq WINDOW w AS (PARTITION BY id ORDER BY seq)
), participation AS (
  -- Only Lead queues carried a batch tag. Its value was mutable, so use only its presence
  -- for superseded queues. The latest queue has authoritative attribution on the slice.
  SELECT p.id, p.seq, i.queued, i.latest,
    CASE WHEN i.queued IS i.latest THEN s.queued_by_session_id
      WHEN (CASE WHEN json_valid(q.data_json) THEN q.data_json ->> '$.batch' END) IS NOT NULL
        THEN (SELECT id FROM sessions WHERE is_primary_lead = 1) END AS origin,
    CASE WHEN NOT i.held AND (i.state = 'active' OR (i.state = 'queued' AND blockers = 0))
      THEN p.until_seq END AS moving_until
  FROM points p JOIN intervals i ON i.id = p.id AND i.seq = p.event
    JOIN slices s ON s.id = p.id LEFT JOIN milestones m ON m.id = s.milestone_id
    LEFT JOIN pipeline_events q ON q.id = i.queued
  WHERE s.archived_at IS NULL AND m.archived_at IS NULL
), spans AS (
  SELECT *, max(moving_until) OVER (PARTITION BY origin ORDER BY seq
    GROUPS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_end
  FROM participation WHERE queued IS NOT NULL
), open AS (
  SELECT origin, max(seq) FILTER (WHERE moving_until IS NOT NULL AND coalesce(prior_end, 0) < seq) AS start
  FROM spans GROUP BY origin HAVING max(moving_until) = 9223372036854775807
), members AS (
  SELECT id, spans.origin, latest FROM spans JOIN open ON spans.origin IS open.origin
  WHERE queued = latest AND seq >= start AND (moving_until IS NOT NULL OR seq = queued)
  UNION
  -- Older imports can lack a queue record. Attach live work without inferring any past completions.
  SELECT id, origin, latest FROM participation WHERE latest IS NULL AND moving_until = 9223372036854775807
), batches AS (
  SELECT id, coalesce('legacy-' || min(latest) OVER w, 'import-' || min(id) OVER w) AS batch
  FROM members WINDOW w AS (PARTITION BY origin)
)
UPDATE slices SET batch_id = batches.batch FROM batches WHERE slices.id = batches.id;
`;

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

-- Propagate blockers through unfinished dependencies only. A quota wait recovers automatically.
CREATE TEMP TABLE delivery_live (id TEXT PRIMARY KEY) STRICT;
WITH RECURSIVE blocked(id) AS (
  SELECT id FROM slices WHERE state = 'planned' OR (state IN ('queued','active') AND hold_code <> 'quota')
  UNION
  SELECT d.slice_id FROM blocked b JOIN slice_dependencies d ON d.depends_on_id = b.id
    JOIN slices s ON s.id = d.slice_id WHERE s.state IN ('queued','active')
)
INSERT INTO delivery_live
SELECT s.id FROM slices s LEFT JOIN milestones m ON m.id = s.milestone_id
WHERE s.archived_at IS NULL AND m.archived_at IS NULL AND coalesce(s.hold_code, 'quota') = 'quota'
  AND (s.state = 'active' OR (s.state = 'queued' AND s.id NOT IN blocked));

-- Reconstruct overlapping intervals from the last queue of each slice. The old batch tag was mutable
-- and absent on owner queues. Event order, unlike clock time, also separates a gate from its answer.
WITH origins AS (
  SELECT DISTINCT queued_by_session_id AS origin FROM slices WHERE id IN delivery_live
), latest AS (
  SELECT s.id, o.origin, max(e.id) AS queued
  FROM origins o CROSS JOIN slices s ON s.queued_by_session_id IS o.origin
    JOIN pipeline_events e ON e.slice_id = s.id AND e.kind = 'queued'
    LEFT JOIN milestones m ON m.id = s.milestone_id
  WHERE s.archived_at IS NULL AND m.archived_at IS NULL
  GROUP BY s.id
), history AS (
  SELECT s.id, s.origin, e.id AS seq, e.kind, e.to_state,
    lead(e.kind) OVER w AS following, lead(e.id) OVER w AS until_seq,
    live.id IS NOT NULL AS moving
  FROM latest s JOIN pipeline_events e ON e.slice_id = s.id AND e.id >= s.queued
    LEFT JOIN delivery_live live ON live.id = s.id
  WHERE e.kind <> 'released'
  WINDOW w AS (PARTITION BY s.id ORDER BY e.id)
), intervals AS (
  SELECT *, CASE
    WHEN following IS NULL THEN moving
    WHEN kind IN ('gate','gate_refused','stopped','complete','put_back','unqueued') OR to_state IN ('planned','completed','released') THEN 0
    -- Legacy hold + carry_on has no code distinguishing quota from no_model/no_reviewer.
    -- Keep earlier finished siblings in both cases. An explicit gate still breaks the wave.
    WHEN kind = 'hold' THEN following = 'carry_on'
    ELSE 1 END AS running
  FROM history
), spans AS (
  SELECT *, max(CASE WHEN running THEN coalesce(until_seq, 9223372036854775807) END)
    OVER (PARTITION BY origin ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_end
  FROM intervals
), waves AS (
  SELECT *, max(seq) FILTER (WHERE running AND coalesce(prior_end, 0) < seq)
    OVER (PARTITION BY origin ORDER BY seq) AS wave
  FROM spans
), open AS (
  SELECT DISTINCT wave FROM waves WHERE following IS NULL AND moving
)
UPDATE slices SET batch_id = 'legacy-' || waves.wave
FROM waves JOIN open USING (wave) WHERE slices.id = waves.id AND waves.following IS NULL;
-- Older imports can lack a queue record. Attach live work without inferring any past completions.
WITH origins AS MATERIALIZED (
  SELECT queued_by_session_id AS origin, coalesce(max(batch_id), 'import-' || min(id)) AS batch
  FROM slices WHERE id IN delivery_live GROUP BY queued_by_session_id
)
UPDATE slices SET batch_id = origins.batch FROM origins
WHERE queued_by_session_id IS origins.origin AND id IN delivery_live AND batch_id IS NULL;
DROP TABLE delivery_live;
`;

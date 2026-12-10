// project.db 007: one hold on a slice, stated once. A held slice carries a `HoldCode` (`hold_code`), plain words for the
// owner (`hold_message`), when the hold began (`hold_since`) and, when the legacy reason was structured, its JSON
// (`hold_detail_json`, its `code` the unified one); the four are set together or not at all. Legacy `hold_kind`/`hold_reason` rows are carried
// over and cleared, a scheduled retry stops being a hold (the runtime's `next_retry_at` says it), `awaiting_gate`
// folds into `active` waiting on the owner, and the slice hot indexes are rebuilt on the hold code.
// The CHECK lists the contract's `HOLD_CODES`; a code the contract adds needs a numbered migration. Forward-only: never edited.
/** The legacy reason's own words, where its shape carries some. */
const DETAIL_WORDS = `CASE code
  WHEN 'owner_requested' THEN nullif(trim(detail ->> '$.message'), '')
  WHEN 'needs_decision' THEN nullif(trim(detail ->> '$.summary'), '')
  WHEN 'baseline_failing' THEN nullif(trim(detail ->> '$.summary'), '')
END`;

/** A plain sentence for each code, when the legacy row has no words of its own. */
const DEFAULT_WORDS = `CASE code
  WHEN 'stopped' THEN 'Stopped by the owner'
  WHEN 'quota' THEN 'Every runner that can do this step is out of quota'
  WHEN 'baseline_failing' THEN 'The main branch fails its checks'
  WHEN 'no_model' THEN 'No model is available for this step'
  WHEN 'no_reviewer' THEN 'No reviewer from another model family is available'
  WHEN 'needs_decision' THEN 'A decision is needed before the slice can go on'
  WHEN 'escalation_exhausted' THEN 'Every retry of this step failed'
  WHEN 'owner_requested' THEN 'Held at the owner''s request'
END`;

export default `
ALTER TABLE slices ADD COLUMN hold_code TEXT;
ALTER TABLE slices ADD COLUMN hold_message TEXT;
ALTER TABLE slices ADD COLUMN hold_since INTEGER;
ALTER TABLE slices ADD COLUMN hold_detail_json TEXT CHECK (
  (hold_code IS NULL AND hold_message IS NULL AND hold_since IS NULL AND hold_detail_json IS NULL)
  OR (hold_code IS NOT NULL AND hold_code IN ('waiting_owner', 'owner_requested', 'needs_decision', 'no_model', 'no_reviewer',
      'escalation_exhausted', 'check_did_not_run', 'merge_failed', 'quota', 'baseline_failing', 'stopped')
    AND hold_message IS NOT NULL AND hold_message <> '' AND hold_since IS NOT NULL
    AND (hold_detail_json IS NULL OR json_valid(hold_detail_json)))
);

-- 1. Each legacy hold but a scheduled retry becomes its code, words, start and structured detail, in one write per row.
--    Any other owner hold is the owner's request, never a gate. The detail carries the unified code, and only for a
--    code whose detail has a shape of its own; the owner's words live in hold_message.
WITH parsed AS MATERIALIZED (
  SELECT id, hold_kind AS kind, updated_at,
    CASE WHEN json_valid(hold_reason) AND json_type(hold_reason) = 'object' THEN json(hold_reason) END AS detail,
    CASE WHEN NOT json_valid(hold_reason) THEN nullif(trim(hold_reason), '') END AS text
  FROM slices WHERE hold_kind IS NOT NULL AND hold_kind <> 'retrying'
), coded AS MATERIALIZED (
  SELECT id, updated_at, detail, text, CASE kind
    WHEN 'stopped' THEN 'stopped'
    WHEN 'usage' THEN 'quota'
    WHEN 'baseline' THEN 'baseline_failing'
    ELSE CASE detail ->> '$.code'
      WHEN 'no_available_model' THEN 'no_model'
      WHEN 'no_cross_family_reviewer' THEN 'no_reviewer'
      WHEN 'quota_exhausted' THEN 'quota'
      WHEN 'needs_decision' THEN 'needs_decision'
      WHEN 'escalation_exhausted' THEN 'escalation_exhausted'
      WHEN 'baseline_failing' THEN 'baseline_failing'
      ELSE 'owner_requested'
    END
  END AS code
  FROM parsed
)
UPDATE slices SET hold_code = coded.code, hold_message = coalesce(${DETAIL_WORDS}, coded.text, ${DEFAULT_WORDS}),
  hold_since = coded.updated_at,
  hold_detail_json = CASE WHEN coded.code NOT IN ('owner_requested', 'stopped') THEN json_set(coded.detail, '$.code', coded.code) END
FROM coded WHERE slices.id = coded.id;

-- 2. A slice at the gate is active and waits on the owner, keeping a stop or refusal it already carried.
UPDATE slices SET state = 'active', hold_code = coalesce(hold_code, 'waiting_owner'),
  hold_message = coalesce(hold_message, 'Waiting for the owner'), hold_since = coalesce(hold_since, updated_at)
WHERE state = 'awaiting_gate';

-- 3. The legacy columns stay (additive) but hold nothing.
UPDATE slices SET hold_kind = NULL, hold_reason = NULL WHERE hold_kind IS NOT NULL OR hold_reason IS NOT NULL;

-- 4. The hot reads: work by state and hold (building, queued), and held work by code.
DROP INDEX slices_active;
DROP INDEX slices_held;
CREATE INDEX slices_active ON slices (state, hold_code, updated_at);
CREATE INDEX slices_held ON slices (hold_code, updated_at) WHERE hold_code IS NOT NULL;
`;

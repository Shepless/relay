// A one-time repair of history: dollars saved from a runner's cumulative counter, or at old rates, are recalculated
// from each turn's own saved tokens. The model is the turn's, else its step's, else its session's. A turn with no
// tokens or an unlisted model keeps what it has, and token counts are never written. `slices.cost_usd` has no reader.
import { CREATE_FLAT_RATES, flatCostUsd, flatRateName } from '../flat-rates';

const MODEL = `coalesce(t.model_id,
  (SELECT d.model_id FROM step_dispatches AS d WHERE d.id = t.dispatch_id),
  (SELECT s.model_id FROM sessions AS s WHERE s.id = t.session_id))`;

export default `
${CREATE_FLAT_RATES}

CREATE TEMP TABLE repriced AS
  SELECT t.id AS turn_id, t.dispatch_id, ${flatCostUsd('t', 'r')} AS cost_usd
  FROM turns AS t CROSS JOIN flat_rates AS r ON r.name = ${flatRateName(MODEL)}
  WHERE t.input_tokens + t.output_tokens + t.cache_read_tokens + t.cache_write_tokens > 0;

UPDATE turns SET cost_usd = p.cost_usd, cost_source = 'estimated' FROM repriced AS p WHERE turns.id = p.turn_id;

-- A finished step with a repriced turn is the sum of its turns; 'mixed' when an unlisted one still holds a reported figure.
UPDATE step_dispatches SET (cost_usd, cost_source) = (
    SELECT total(t.cost_usd), CASE WHEN count(DISTINCT t.cost_source) > 1 THEN 'mixed' ELSE max(t.cost_source) END
    FROM turns AS t WHERE t.dispatch_id = step_dispatches.id)
  WHERE ended_at IS NOT NULL AND id IN (SELECT dispatch_id FROM repriced);

DROP TABLE repriced;
DROP TABLE flat_rates;
`;

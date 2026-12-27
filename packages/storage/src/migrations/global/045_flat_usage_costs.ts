// A one-time repair of history: the daily ledger's dollars are recalculated from each bucket's own saved tokens, so
// 30 and 90 day totals stop carrying old figures. A bucket with no tokens or an unlisted model keeps what it has,
// and token counts are never written.
import { CREATE_FLAT_RATES, flatCostUsd, flatRateName } from '../flat-rates';

export default `
${CREATE_FLAT_RATES}

UPDATE token_usage_daily SET cost_usd = ${flatCostUsd('token_usage_daily', 'r')}
  FROM flat_rates AS r
  WHERE r.name = ${flatRateName('token_usage_daily.model')}
    AND input_tokens + output_tokens + cache_read_tokens + cache_write_tokens > 0;

DROP TABLE flat_rates;
`;

// global.db 028: a quota window may be metered (credits, requests, USD) or uncapped, not only a percentage. Purely
// additive, so every stored percent window reads back unchanged. Forward-only: once shipped, never edited.
export default `
ALTER TABLE subscription_quota_windows ADD COLUMN used_value REAL CHECK (used_value IS NULL OR used_value >= 0);
ALTER TABLE subscription_quota_windows ADD COLUMN limit_value REAL CHECK (limit_value IS NULL OR limit_value >= 0);
ALTER TABLE subscription_quota_windows ADD COLUMN unit TEXT NOT NULL DEFAULT 'percent' CHECK (unit IN ('percent', 'credits', 'requests', 'usd'));
ALTER TABLE subscription_quota_windows ADD COLUMN unlimited INTEGER NOT NULL DEFAULT 0 CHECK (unlimited IN (0, 1));
ALTER TABLE subscription_quota_windows ADD COLUMN note TEXT;
`;

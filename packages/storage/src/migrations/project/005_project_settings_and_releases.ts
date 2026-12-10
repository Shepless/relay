// project.db 005: the project's house rules and release settings, kept on its one settings row, and the index the
// release list reads shipped releases through, newest first, however many there are, and the ones the project's and a
// chat's runs lists read their newest runs through. Forward-only: never edited.
export default `
-- 1. House rules: NULL until the owner sets them (the repository's .relay/rules.md stands until then); '' clears them.
ALTER TABLE project_settings ADD COLUMN house_rules TEXT;

-- 2. Release settings: release a finished milestone by itself, and ship through pull requests.
ALTER TABLE project_settings ADD COLUMN release_by_itself INTEGER NOT NULL DEFAULT 0 CHECK (release_by_itself IN (0, 1));
ALTER TABLE project_settings ADD COLUMN merge_pull_requests INTEGER NOT NULL DEFAULT 0 CHECK (merge_pull_requests IN (0, 1));

-- 3. Shipped releases, newest first; open ones are read through releases_open.
CREATE INDEX releases_recent ON releases (released_at DESC, id DESC) WHERE released_at IS NOT NULL;

-- 4. The project's runs and a chat's runs, newest first, for the runs lists that name no slice.
CREATE INDEX runs_created ON runs (created_at DESC, id DESC);
CREATE INDEX runs_session ON runs (lead_session_id, created_at DESC, id DESC);
-- The chat's own index is a prefix of runs_session, which keeps the foreign key indexed: one index maintained, not two.
DROP INDEX runs_lead_session;
`;

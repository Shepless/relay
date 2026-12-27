// Auto-push to remote: whether work that lands locally is also pushed to `origin`. On for new and existing projects.
export default `
ALTER TABLE project_settings ADD COLUMN auto_push INTEGER NOT NULL DEFAULT 1 CHECK (auto_push IN (0, 1));
`;

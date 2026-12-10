// project.db 023: which integration serves each Area of this project (`work`, `deployment`, `preview`, `events`), one
// row per Area, with the integration's own settings in `config_json`. A new Area needs no migration.
//   - `connection_id` names a host connection in global.db's `integration_connections`; it cannot be a foreign key
//     across files, so a removed connection is caught where the binding is read and a release fails before it starts.
//   - The deployment binding is carried over from `project_settings.release_target` as the engine reads it today:
//     empty or `none`, `tag`, a plain command, or a typed recipe (`{"kind":...}`), a registry recipe becoming a
//     `local-docker` binding. A NULL target is left out so the repository's recipe is still detected; JSON that is not
//     a whole recipe is left out so the engine's legacy reading still shows the owner its problem.
//   - `release_target` itself stays as it is: forward-only, and the v2 import still writes it.
// Forward-only: never edited.
export default `
CREATE TABLE project_integrations (
  area TEXT PRIMARY KEY,
  integration_key TEXT NOT NULL,
  connection_id TEXT,
  config_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX project_integrations_key ON project_integrations (integration_key);
CREATE INDEX project_integrations_connection ON project_integrations (connection_id) WHERE connection_id IS NOT NULL;

-- The kind is read only from valid JSON (a CASE never evaluates a branch it does not take): corrupt JSON must not abort the migration.
INSERT INTO project_integrations (area, integration_key, connection_id, config_json, updated_at)
SELECT
  'deployment',
  CASE WHEN kind = 'registry' THEN 'local-docker' ELSE 'relay' END,
  NULL,
  CASE
    WHEN target IN ('', 'none') OR kind = 'none' THEN '{"mode":"none"}'
    WHEN target = 'tag' OR kind = 'tag' THEN '{"mode":"tag"}'
    WHEN kind IS NULL THEN json_object('mode', 'command', 'command', target)
    WHEN kind = 'command' THEN json_object('mode', 'command', 'command', target ->> '$.command')
    ELSE json_remove(target, '$.kind')
  END,
  CAST(unixepoch('subsec') * 1000 AS INTEGER)
FROM (
  SELECT release_target AS target,
    CASE WHEN release_target LIKE '{%' AND json_valid(release_target) THEN release_target ->> '$.kind' END AS kind,
    release_target LIKE '{%' AS isJson
  FROM project_settings WHERE id = 1 AND release_target IS NOT NULL
)
WHERE NOT isJson
  OR kind IN ('none', 'tag')
  OR (kind = 'command' AND json_type(target, '$.command') = 'text')
  OR (kind = 'registry' AND json_type(target, '$.registry') = 'text' AND json_type(target, '$.image') = 'text');
`;

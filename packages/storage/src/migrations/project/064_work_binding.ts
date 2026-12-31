// Legacy local was the default even when the owner had selected a different integration.
// Leave saved bindings alone unless an explicit choice replaces an unconfigured local row.
export default `
INSERT INTO project_integrations (area, integration_key, updated_at)
SELECT 'work', work_source, CAST(unixepoch('subsec') * 1000 AS INTEGER)
FROM project_settings WHERE id = 1 AND work_source <> 'local'
ON CONFLICT (area) DO UPDATE SET integration_key = excluded.integration_key, updated_at = excluded.updated_at
WHERE integration_key = 'relay-local' AND connection_id IS NULL AND json(config_json) = '{}';

CREATE TEMP TABLE work_binding_check (
  ok INTEGER NOT NULL CONSTRAINT conflicting_work_binding CHECK (ok = 1)
) STRICT;
INSERT INTO work_binding_check
SELECT EXISTS (
  SELECT 1 FROM project_settings WHERE id = 1 AND (
    work_source = 'local' OR work_source = (SELECT integration_key FROM project_integrations WHERE area = 'work')
  )
);
DROP TABLE work_binding_check;
ALTER TABLE project_settings DROP COLUMN work_source;
`;

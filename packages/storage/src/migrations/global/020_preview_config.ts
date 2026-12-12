// global.db 020: each project's preview carries its run as a structured `PreviewConfig` (JSON in `config_json`) beside
// the legacy `recipe` text. Saved recipes are backfilled the way the contract's `legacyRecipeToConfig` reads them: a
// Docker Compose command or file becomes a `web-compose` config, any other command one `web-process` service on `$PORT`.
// `recipe` stays, rewritten as a short summary on every save, so a rolled-back release still finds a command to run.
// Forward-only: once shipped, never edited.
export default `
ALTER TABLE previews ADD COLUMN config_json TEXT;

UPDATE previews
SET config_json = CASE
  WHEN lower(recipe) LIKE '%docker compose%'
    OR lower(recipe) LIKE '%docker-compose%'
    OR lower(recipe) LIKE '%compose.yml%'
    OR lower(recipe) LIKE '%compose.yaml%'
  THEN json_object(
    'kind', 'web-compose',
    'composeFile', CASE
      WHEN instr(trim(recipe), ' ') = 0 AND (lower(trim(recipe)) LIKE '%.yml' OR lower(trim(recipe)) LIKE '%.yaml')
      THEN trim(recipe)
      ELSE 'docker-compose.yml'
    END,
    'devBridge', json('false')
  )
  ELSE json_object(
    'kind', 'web-process',
    'services', json_array(json_object('name', 'web', 'command', trim(recipe), 'port', 'auto', 'entry', json('true'))),
    'devBridge', json('false')
  )
END
WHERE recipe IS NOT NULL AND trim(recipe) <> '';
`;

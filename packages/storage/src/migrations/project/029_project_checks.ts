// project.db 029: `project_checks` is the one place the project's checks live: an ordered list of `{ cwd, command }`
// (0..32 rows, read by primary key, so never sorted). It replaces `project_settings.check_command`, whose value is
// backfilled as the root check and whose column is dropped so two settings can never drift. `check_runs.cwd` records the
// folder each run executed in (older runs ran at the root). `baselines.failures_json` already exists since 001.
// The folder rule is stated once and used by both tables: a POSIX path relative to the repository, never leaving it.
// Forward-only: never edited.
const CWD_CHECK = `cwd = '.' OR (
    cwd <> ''
    AND cwd NOT LIKE '/%'
    AND cwd NOT LIKE '%/'
    AND cwd NOT LIKE '%\\%'
    AND cwd NOT LIKE '%//%'
    AND cwd <> '..'
    AND cwd NOT LIKE '../%'
    AND cwd NOT LIKE '%/..'
    AND cwd NOT LIKE '%/../%'
    AND cwd NOT LIKE './%'
    AND cwd NOT LIKE '%/.'
    AND cwd NOT LIKE '%/./%'
    AND instr(cwd, char(0)) = 0
  )`;

export default `
CREATE TABLE project_checks (
  position INTEGER PRIMARY KEY CHECK (position >= 0),
  cwd TEXT NOT NULL DEFAULT '.' CHECK (${CWD_CHECK}),
  command TEXT NOT NULL CHECK (trim(command) <> ''),
  UNIQUE (cwd, command)
) STRICT;

INSERT INTO project_checks (position, cwd, command)
  SELECT 0, '.', trim(check_command) FROM project_settings WHERE id = 1 AND check_command IS NOT NULL AND trim(check_command) <> '';

ALTER TABLE project_settings DROP COLUMN check_command;

ALTER TABLE check_runs ADD COLUMN cwd TEXT NOT NULL DEFAULT '.' CHECK (${CWD_CHECK});
`;

// project.db 059: a project's machine setup, workspace setup command, local files to copy and one-time legacy import state live
// directly in project_settings. Forward-only; existing rows keep every setting and get empty defaults.
export default `
ALTER TABLE project_settings ADD COLUMN machine_setup_json TEXT CHECK (machine_setup_json IS NULL OR (json_valid(machine_setup_json) AND json_type(machine_setup_json) = 'object'));
ALTER TABLE project_settings ADD COLUMN workspace_setup_command TEXT CHECK (workspace_setup_command IS NULL OR trim(workspace_setup_command) <> '');
ALTER TABLE project_settings ADD COLUMN local_files_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(local_files_json) AND json_type(local_files_json) = 'array');
ALTER TABLE project_settings ADD COLUMN legacy_setup TEXT NOT NULL DEFAULT 'pending' CHECK (legacy_setup IN ('pending', 'imported'));
`;

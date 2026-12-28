// global.db 047: the AI tools the owner leaves signed out on each machine, for remote workers and for this computer
// (which has no worker row, so its choice sits on the settings singleton). Forward-only: once shipped, never edited.
export default `
ALTER TABLE workers ADD COLUMN ignored_tools_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(ignored_tools_json));
ALTER TABLE settings ADD COLUMN local_ignored_tools_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(local_ignored_tools_json));
`;

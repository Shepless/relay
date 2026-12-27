// global.db 046: the labels the owner gives each machine (hardware, licences), for remote workers and for this computer
// (which has no worker row, so its labels sit on the settings singleton). Forward-only: once shipped, never edited.
export default `
ALTER TABLE workers ADD COLUMN labels_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(labels_json));
ALTER TABLE settings ADD COLUMN local_labels_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(local_labels_json));
`;

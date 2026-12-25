// global.db 038: `settings.architecture_reader_model_*` holds the model the Deep audit's code readers run on (null: not
// set). Forward-only: once shipped, never edited.
export default `
ALTER TABLE settings ADD COLUMN architecture_reader_model_runner TEXT CHECK (architecture_reader_model_runner IS NULL OR architecture_reader_model_runner <> '');
ALTER TABLE settings ADD COLUMN architecture_reader_model_model TEXT CHECK (architecture_reader_model_model IS NULL OR architecture_reader_model_model <> '');
ALTER TABLE settings ADD COLUMN architecture_reader_model_effort TEXT;
ALTER TABLE settings ADD COLUMN architecture_reader_model_speed TEXT;
`;

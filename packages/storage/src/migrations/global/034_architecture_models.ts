// global.db 034: `settings.architecture_model_*` and `settings.architecture_deep_model_*` hold the models that run
// Architecture reviews and Deep audits (null: not set, so the Lead default applies). Forward-only: once shipped, never edited.
export default `
ALTER TABLE settings ADD COLUMN architecture_model_runner TEXT CHECK (architecture_model_runner IS NULL OR architecture_model_runner <> '');
ALTER TABLE settings ADD COLUMN architecture_model_model TEXT CHECK (architecture_model_model IS NULL OR architecture_model_model <> '');
ALTER TABLE settings ADD COLUMN architecture_model_effort TEXT;
ALTER TABLE settings ADD COLUMN architecture_model_speed TEXT;
ALTER TABLE settings ADD COLUMN architecture_deep_model_runner TEXT CHECK (architecture_deep_model_runner IS NULL OR architecture_deep_model_runner <> '');
ALTER TABLE settings ADD COLUMN architecture_deep_model_model TEXT CHECK (architecture_deep_model_model IS NULL OR architecture_deep_model_model <> '');
ALTER TABLE settings ADD COLUMN architecture_deep_model_effort TEXT;
ALTER TABLE settings ADD COLUMN architecture_deep_model_speed TEXT;
`;

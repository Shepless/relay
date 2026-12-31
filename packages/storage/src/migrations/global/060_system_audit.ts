// A partial selection cannot safely inherit options from a different model.
export default `
UPDATE settings SET
  architecture_model_runner = architecture_deep_model_runner,
  architecture_model_model = architecture_deep_model_model,
  architecture_model_effort = architecture_deep_model_effort,
  architecture_model_speed = architecture_deep_model_speed
WHERE trim(architecture_deep_model_runner) <> '' AND trim(architecture_deep_model_model) <> '';

ALTER TABLE settings DROP COLUMN architecture_deep_model_runner;
ALTER TABLE settings DROP COLUMN architecture_deep_model_model;
ALTER TABLE settings DROP COLUMN architecture_deep_model_effort;
ALTER TABLE settings DROP COLUMN architecture_deep_model_speed;
ALTER TABLE settings DROP COLUMN architecture_reader_model_runner;
ALTER TABLE settings DROP COLUMN architecture_reader_model_model;
ALTER TABLE settings DROP COLUMN architecture_reader_model_effort;
ALTER TABLE settings DROP COLUMN architecture_reader_model_speed;
`;

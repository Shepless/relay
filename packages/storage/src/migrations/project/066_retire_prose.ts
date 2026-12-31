// Keep the original setup payload and any blob reference outside the setup namespace.
// A key conflict must abort the whole upgrade, including the rename.
export default `
UPDATE standing_consents SET key = 'archive:setup:rules' WHERE key = 'setup:rules';

-- Keep the final text inline until the engine can durably store large values in blobs.
-- An explicit empty string is a saved choice. NULL means no rules were saved.
INSERT INTO standing_consents (key, label, value, created_at)
SELECT 'archive:house_rules', 'Archived project house rules', house_rules, 0
FROM project_settings WHERE id = 1 AND house_rules IS NOT NULL;

ALTER TABLE project_settings DROP COLUMN house_rules;
`;

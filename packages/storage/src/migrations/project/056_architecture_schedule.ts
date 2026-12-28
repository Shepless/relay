// project.db 056: the owner's chosen Deep audit schedule (JSON, validated in the contract). NULL means "never chosen":
// the old `architecture_auto_refresh` toggle keeps deciding until the owner picks a schedule. Forward-only.
export default `
ALTER TABLE project_settings ADD COLUMN architecture_schedule_json TEXT;
ALTER TABLE project_settings ADD COLUMN architecture_schedule_updated_at INTEGER;
`;

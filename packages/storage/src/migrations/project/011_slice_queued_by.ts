// project.db 011: the Lead session that queued a slice, kept from the moment it is queued, so a restart between queueing
// and the run opening (or a hold before any run exists) still knows whom to tell; the run copies it into
// `runs.lead_session_id` when it opens. Forward-only: never edited.
export default `
ALTER TABLE slices ADD COLUMN queued_by_session_id TEXT REFERENCES sessions (id) ON DELETE SET NULL;
CREATE INDEX slices_queued_by ON slices (queued_by_session_id);
`;

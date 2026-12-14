// project.db 028: a step's inter-step handoff over ~2 KB lives in `blobs/`, named by `step_dispatches.handoff_blob_hash`
// (64-char sha256). The partial covering index lets `sweepOrphanBlobs` probe one hash without reading `config_json`.
// Forward-only: never edited.
export default `
ALTER TABLE step_dispatches ADD COLUMN handoff_blob_hash TEXT CHECK (handoff_blob_hash IS NULL OR length(handoff_blob_hash) = 64);
CREATE INDEX step_dispatches_handoff_hash ON step_dispatches (handoff_blob_hash) WHERE handoff_blob_hash IS NOT NULL;
`;

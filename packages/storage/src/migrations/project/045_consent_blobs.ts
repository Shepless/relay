// project.db 045: a kept record whose text is too long for its row (a Check Health history of a long command or file
// path) names it in `blobs/` by `standing_consents.blob_hash` (64-char sha256). The partial index lets
// `sweepOrphanBlobs` probe one hash. Forward-only: once shipped, never edited.
export default `
ALTER TABLE standing_consents ADD COLUMN blob_hash TEXT CHECK (blob_hash IS NULL OR length(blob_hash) = 64);
CREATE INDEX standing_consents_blob_hash ON standing_consents (blob_hash) WHERE blob_hash IS NOT NULL;
`;

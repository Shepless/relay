// project.db 038: a Deep audit's journal, one row per finished folder-group slot, so completed work survives a crash
// without rewriting the snapshot blob. Each row names the slot's replies in BlobStore; `sweepOrphanBlobs` probes
// `architecture_audit_slots_hash` to keep them. Forward-only: once shipped, never edited.
export default `
CREATE TABLE architecture_audit_slots (
  window_days INTEGER NOT NULL CHECK (window_days IN (7, 30, 90)),
  slot_key TEXT NOT NULL CHECK (length(slot_key) BETWEEN 1 AND 64),
  plan_id TEXT NOT NULL CHECK (length(plan_id) = 64),
  blob_hash TEXT NOT NULL CHECK (length(blob_hash) = 64),
  PRIMARY KEY (window_days, slot_key)
) STRICT;
CREATE INDEX architecture_audit_slots_hash ON architecture_audit_slots (blob_hash);
`;

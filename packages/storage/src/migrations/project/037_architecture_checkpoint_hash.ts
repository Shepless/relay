// project.db 037: a partial Deep audit's saved replies live in one blob, named by `review.completedPasses.replyHash` in
// the snapshot. The partial index lets `sweepOrphanBlobs` probe one hash without reading every snapshot's JSON; the
// sweep must use this exact expression. Forward-only: once shipped, never edited.
export default `
CREATE INDEX architecture_checkpoint_hash ON architecture_snapshots (json_extract(snapshot_json, '$.review.completedPasses.replyHash'))
  WHERE json_extract(snapshot_json, '$.review.completedPasses.replyHash') IS NOT NULL;
`;

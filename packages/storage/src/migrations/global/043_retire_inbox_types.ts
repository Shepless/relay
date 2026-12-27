// global.db 043: stored Inbox heads drop the items of retired alert types, which the views would refuse. A head is only a
// cache of what an engine reports, and none of these counted towards High. Forward-only: once shipped, never edited.
export default `
DELETE FROM inbox_head WHERE json_extract(capability_json, '$.alertKey') IN (
  'normalReadyToCut', 'normalReport', 'normalCheckHealth', 'normalReply', 'normalHostUpdate', 'normalHighLoad',
  'lowMilestoneDone', 'lowQuickTask', 'lowShipped');
`;

// global.db 009: the owner's overrides of the resource governor's core partition (reserved cores, test slots, cores
// per test slot). NULL lets the governor size each from the host's cores. Forward-only: never edited. As in 003, the
// bounds the contract enforces are not repeated as CHECKs.
export default `
ALTER TABLE settings ADD COLUMN governor_reserved_cores INTEGER;
ALTER TABLE settings ADD COLUMN governor_test_slots INTEGER;
ALTER TABLE settings ADD COLUMN governor_cores_per_test INTEGER;
`;

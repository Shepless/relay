// global.db 036: the owner's override of how many slices one project builds at once. NULL lets the governor size it
// from the host. Forward-only: never edited.
export default `
ALTER TABLE settings ADD COLUMN governor_max_parallel_slices INTEGER;
`;

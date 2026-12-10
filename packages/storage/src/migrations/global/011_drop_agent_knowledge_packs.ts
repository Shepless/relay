// global.db 011: knowledge packs are project-scoped, so host-wide agents no longer name them. `knowledge_packs_json`
// has no index, CHECK or reference, so a plain DROP COLUMN keeps every row and the `agents_name_lower` index.
// Forward-only: once shipped, never edited.
export default `
ALTER TABLE agents DROP COLUMN knowledge_packs_json;
`;

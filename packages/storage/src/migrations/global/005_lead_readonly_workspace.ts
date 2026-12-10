// global.db 005: the built-in Lead and UIDesigner only read the project's files, so their workspace access becomes
// read-only on hosts seeded before the defaults changed. An owner's own agents are left alone. Forward-only: never edited.
export default `
UPDATE agents SET read_only = 1 WHERE custom = 0 AND name IN ('Lead', 'UIDesigner');
`;

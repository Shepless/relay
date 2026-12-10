// global.db 007: drop `read_only` (and its CHECK) from `agents` by rebuilding the table while preserving every row
// and all remaining columns. Forward-only: once shipped, never edited.
export default `
CREATE TABLE agents_next (
  name TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role <> ''),
  instructions TEXT NOT NULL,
  tools_json TEXT NOT NULL DEFAULT '[]',
  knowledge_packs_json TEXT NOT NULL DEFAULT '[]',
  custom INTEGER NOT NULL DEFAULT 0 CHECK (custom IN (0, 1)),
  updated_at INTEGER NOT NULL
) STRICT;

INSERT INTO agents_next (name, role, instructions, tools_json, knowledge_packs_json, custom, updated_at)
SELECT name, role, instructions, tools_json, knowledge_packs_json, custom, updated_at FROM agents;

DROP TABLE agents;
ALTER TABLE agents_next RENAME TO agents;
`;

// global.db 008: the v2 migrator stored a built-in agent's prose `description` as its `role`, so workflow steps that
// find their worker by role found none. Puts each built-in row (`custom = 0`) back on its canonical slug, leaving its
// instructions, tools, packs and every custom agent untouched. The slugs are frozen here, not read from
// `DEFAULT_AGENTS`, because a shipped migration never changes. Also indexes names case-blind, so saving an agent finds
// one named the same in another case without a scan. Forward-only: once shipped, never edited.
export default `
WITH canonical (name, role) AS (VALUES
  ('Lead', 'lead'), ('Architect', 'architect'), ('Coder', 'coder'), ('Reviewer', 'reviewer'),
  ('Researcher', 'researcher'), ('UIDesigner', 'ui-designer'), ('Security', 'security'), ('Writer', 'writer'))
UPDATE agents SET role = canonical.role
FROM canonical
WHERE agents.name = canonical.name AND agents.custom = 0 AND agents.role <> canonical.role;

CREATE INDEX agents_name_lower ON agents (lower(name));
`;

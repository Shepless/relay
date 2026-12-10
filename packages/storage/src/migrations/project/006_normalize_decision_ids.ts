// project.db 006: legacy ids and codes brought to the live contract's forms. A decision whose id is not a canonical
// lowercase UUID (a migrated v2 `<milestoneId>/dN`) takes one, its milestone and number `n` kept; a milestone with no
// code takes the next `M<n>`, in roadmap order. Nothing references a decision's id, so no link is rewritten.
// Forward-only: never edited.

/** A GLOB matching a canonical lowercase UUID: 8-4-4-4-12 lowercase hex digits. */
const UUID_GLOB = [8, 4, 4, 4, 12].map((digits) => '[0-9a-f]'.repeat(digits)).join('-');

export default `
-- 1. Each legacy decision id becomes a UUIDv4-formatted id made from its row number: deterministic and unique.
UPDATE decisions SET id = printf('dec00000-0000-4000-8000-%012x', rowid) WHERE id NOT GLOB '${UUID_GLOB}';

-- 2. Each milestone with no code takes the next M<n> past the highest in use, in roadmap order (position, then id).
WITH top AS MATERIALIZED (
  SELECT coalesce(max(CAST(substr(code, 2) AS INTEGER)), 0) AS n FROM milestones WHERE code GLOB 'M[0-9]*'
), uncoded AS MATERIALIZED (
  SELECT id, row_number() OVER (ORDER BY position, id) AS k FROM milestones WHERE code IS NULL
)
UPDATE milestones SET code = 'M' || (top.n + uncoded.k) FROM top, uncoded WHERE milestones.id = uncoded.id;
`;

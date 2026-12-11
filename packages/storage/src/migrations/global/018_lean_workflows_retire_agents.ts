// global.db 018: the standalone agents are retired and a model step's own `brief` is where its craft guidance lives.
// (1) A host's own agent, or a built-in one the owner rewrote (its text is no longer what 017 left), is kept: its
// instructions become the `brief` of every model step that names its role and has none yet, clipped to the contract's
// 4000 characters, so nothing an owner wrote is lost. (2) A built-in workflow's model steps that still have no brief get
// the one their template now ships. (3) The built-in feature/bugfix `knowledge` and release `post_release_verify` steps
// no workflow runs any more are deleted where an owner never enabled them, and the steps behind them close up so
// `position` stays 0..N-1. The `agents` table and its rows stay untouched: the history is kept, only unused. The briefs
// are frozen here, not read from the contract's templates, because a shipped migration never changes.
// Forward-only: once shipped, never edited.
import retireCoordWorkers from './017_retire_coord_workers';

const BUILD = `Read the surrounding modules, callers, types and tests before writing, so the change fits what is there. Change only the files your task allows. Follow any attached spec or UI mock-up faithfully, and reuse existing primitives and semantic design tokens instead of writing new ones. Verify with targeted checks, then prune duplicate or superfluous tests.`;
const DOCS = `Ground every statement in the real code, flags and paths, and read them rather than recalling them. Keep the project's terminology and heading style. Edit only the files your task allows.`;
const REVERT = `Revert cleanly: leave no dead exports, broken imports or orphaned tests behind. Verify with targeted checks that nothing still refers to what was removed.`;
const REVIEW = `Read the whole diff with its callers, types and the slice plan. Hunt real defects: logic errors, boundary cases, races, leaks, stale state, contract drift, missing error handling, broken compatibility and tests that only assert mocks. For each, cite the file and line, the concrete failure and the minimal fix, and mark it must-fix or small. Skip what linters and the type checker already cover.`;
const REPAIR = `Fix the exact root causes the failing check or reviewer findings report, without redoing what is sound. Keep every edit strictly in scope and verify with targeted checks.`;
const RESEARCH = `Scope the question by the decision that depends on it. Honour any stop rule, and list what you did not examine. Trace primary sources in code, configs and official docs, and separate confirmed facts from inferences with a file:line or URL and version for each. Lead with the direct answer, then the evidence, the trade-offs and a recommendation.`;
const ARCHITECTURE = `Never write implementation code or edit files. Inspect the real code, schemas and patterns first, and honour any stop rule on a diagnosis. Weigh the viable shapes on complexity, failure modes, migration cost and testability, then commit to one recommendation. Define the exact contracts, disjoint file ownership, state transitions, errors, invariants and verifiable acceptance checks, giving each spec as a fenced Markdown block.`;
const UI_DESIGN = `Never edit project source files. Read the spec, the design tokens and the component library so the new view feels native: extend existing primitives and use semantic tokens. Show realistic content and every applicable state (default, hover, focus, disabled, empty, loading, error). After saving and verifying the mock-up with visual_qa, give a concise spec of the primitives, tokens, responsive layout down to 390px and accessibility notes.`;

const quoted = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/** What 017 left on each built-in agent that nobody rewrote: any other text on a built-in agent is the owner's own. */
const UNEDITED = Array.from(
  retireCoordWorkers.matchAll(/SET instructions = ('(?:[^']|'')*')\s+WHERE name = ('\w+') AND custom = 0/g),
  (match) => `(${match[2]}, ${match[1]})`,
);

const BRIEFS: readonly (readonly [slug: string, step: string, brief: string])[] = [
  ...['feature', 'bugfix'].flatMap((slug) => [[slug, 'build', BUILD], [slug, 'review', REVIEW], [slug, 'repair', REPAIR]] as const),
  ['docs', 'build', DOCS], ['docs', 'repair', REPAIR], ['revert', 'build', REVERT], ['revert', 'repair', REPAIR],
  ['research', 'investigate', RESEARCH], ['architecture', 'design', ARCHITECTURE], ['ui_design', 'design', UI_DESIGN],
];

// Whitespace the contract's trim() also strips, so a text of blanks is never kept as a brief.
const BLANK = 'char(32, 9, 10, 13)';
// `position` is CHECKed >= 0 and UNIQUE per workflow, so closing a gap lifts the rows far out of the way first.
const LIFT = 1_000_000;

export default `
WITH unedited (name, instructions) AS (VALUES ${UNEDITED.join(', ')}),
kept AS (
  SELECT name, lower(name) AS name_key, lower(role) AS role_key, custom, updated_at,
         substr(trim(instructions, ${BLANK}), 1, 4000) AS brief
  FROM agents
  WHERE trim(instructions, ${BLANK}) <> ''
    AND (custom = 1 OR NOT EXISTS (SELECT 1 FROM unedited WHERE unedited.name = agents.name AND unedited.instructions = agents.instructions))
)
UPDATE workflow_steps SET brief = (
  SELECT kept.brief FROM kept
  WHERE kept.role_key = lower(workflow_steps.role) OR kept.name_key = lower(workflow_steps.role)
  ORDER BY kept.custom DESC, kept.updated_at DESC, kept.name LIMIT 1)
WHERE brief IS NULL AND role IS NOT NULL AND step_type IN ('agent', 'review', 'repair');

WITH shipped (slug, step_name, brief) AS (VALUES ${BRIEFS.map(([slug, step, brief]) => `(${quoted(slug)}, ${quoted(step)}, ${quoted(brief)})`).join(', ')})
UPDATE workflow_steps SET brief = shipped.brief
FROM shipped
JOIN workflows AS w ON w.slug = shipped.slug AND w.built_in = 1
WHERE workflow_steps.workflow_id = w.id AND workflow_steps.step_name = shipped.step_name
  AND workflow_steps.step_type IN ('agent', 'review', 'repair') AND workflow_steps.brief IS NULL;

DELETE FROM workflow_steps
WHERE enabled = 0 AND (
  (step_name = 'knowledge' AND step_type = 'agent'
    AND workflow_id IN (SELECT id FROM workflows WHERE built_in = 1 AND slug IN ('feature', 'bugfix')))
  OR (step_name = 'post_release_verify' AND step_type = 'command' AND adapter = 'post-release-check'
    AND workflow_id IN (SELECT id FROM workflows WHERE built_in = 1 AND slug = 'release')));

UPDATE workflow_steps SET position = position + ${LIFT}
WHERE workflow_id IN (SELECT id FROM workflows WHERE built_in = 1 AND slug IN ('feature', 'bugfix', 'release'))
  AND workflow_id IN (SELECT workflow_id FROM workflow_steps GROUP BY workflow_id HAVING max(position) + 1 <> count(*));

WITH ranked AS MATERIALIZED (
  SELECT id, row_number() OVER (PARTITION BY workflow_id ORDER BY position) - 1 AS position
  FROM workflow_steps WHERE position >= ${LIFT}
)
UPDATE workflow_steps SET position = (SELECT ranked.position FROM ranked WHERE ranked.id = workflow_steps.id)
WHERE position >= ${LIFT};
`;

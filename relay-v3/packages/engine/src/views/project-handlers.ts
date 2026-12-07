// The project's roadmap, pipeline, efficiency and knowledge procedures, answered from `project.db` (and the knowledge
// folder) through the stores that already own each table. Procedures whose data or runtime this engine does not hold
// yet (`roadmap.answers`, `roadmap.setup`, `roadmap.sliceFollowUp`, building, gates, knowledge edits) stay unanswered.
import type { RpcHandlerMap, RpcInput, RpcOutput } from '@relay-v3/contract';
import { EfficiencyStore, RoadmapStore, type SqlConnection } from '@relay-v3/storage';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadPacks } from '../knowledge/packs';
import { KnowledgeProposals } from '../knowledge/proposals';
import { checkPacks } from '../knowledge/upkeep';

type Target = RpcInput<'roadmap.item'>;
type SliceDetail = RpcOutput<'pipeline.slice'>;

const DONE = { ok: true } as const;
/** How many events a `pipeline.slice` page holds when the caller names no `limit`. */
const EVENT_PAGE = 50;
/** A pack's opening file, first in its file list as `loadPacks` reads it. */
const PACK_FILE = 'pack.md';

const ITEM = {
  slice: 'SELECT title, spec_markdown AS plan, revision FROM slices WHERE id = ?',
  milestone: 'SELECT title, goal AS plan, revision FROM milestones WHERE id = ?',
} as const;
const SLICE = `SELECT id AS sliceId, state, hold_kind AS holdKind, hold_reason AS holdReason,
    coalesce(workflow_slug, slice_kind) AS workflowSlug, current_step AS currentStep FROM slices WHERE id = ?`;
const TASKS_DONE = 'SELECT position FROM slice_checklist WHERE slice_id = ? AND done = 1 ORDER BY position';
const TASK = 'SELECT c.id, s.revision FROM slice_checklist AS c JOIN slices AS s ON s.id = c.slice_id WHERE c.slice_id = ? AND c.position = ?';
/**
 * The slice's newest events (before `before`, an event time, when given), newest first, through the slice's event
 * index: two constant statements, so the cursor bounds the seek rather than an `IS NULL OR` filter.
 */
const EVENTS_SELECT = `SELECT at, kind, coalesce(json_extract(data_json, '$.text'), to_state, '') AS detail FROM pipeline_events`;
const EVENTS = `${EVENTS_SELECT} WHERE slice_id = ? ORDER BY id DESC LIMIT ?`;
const EVENTS_BEFORE = `${EVENTS_SELECT} WHERE slice_id = ? AND at < ? ORDER BY id DESC LIMIT ?`;

type ProjectProcedures = Pick<RpcHandlerMap,
  'roadmap.item' | 'roadmap.remove' | 'roadmap.tick' | 'pipeline.slice' | 'efficiency.stepRankings' | 'efficiency.runMeasures'>;

export function projectHandlers(conn: SqlConnection, now: () => number): ProjectProcedures {
  const roadmap = new RoadmapStore(conn, now);
  const efficiency = new EfficiencyStore(conn, now);
  const item = (target: Target): { title: string; plan: string; revision: number } => {
    const [sql, id] = target.target === 'slice' ? [ITEM.slice, target.sliceId] : [ITEM.milestone, target.milestoneId];
    const row = conn.prepare(sql).get(id) as { title: string; plan: string; revision: number } | undefined;
    if (!row) throw new Error(`No ${target.target} ${id}`);
    return row;
  };
  return {
    'roadmap.item': (target) => {
      const { title, plan } = item(target);
      return Promise.resolve({ title, plan });
    },
    'roadmap.remove': (target) => {
      const { revision } = item(target);
      if (target.target === 'slice') roadmap.removeSlice(target.sliceId, revision);
      else roadmap.removeMilestone(target.milestoneId, revision);
      return Promise.resolve(DONE);
    },
    'roadmap.tick': ({ sliceId, task, done }) => {
      const row = conn.prepare(TASK).get(sliceId, task) as { id: number; revision: number } | undefined;
      if (!row) throw new Error(`Slice ${sliceId} has no task ${task}`);
      roadmap.updateChecklistItem(sliceId, row.revision, row.id, { done });
      return Promise.resolve(DONE);
    },
    'pipeline.slice': (input) => Promise.resolve(sliceDetail(conn, input)),
    'efficiency.stepRankings': (filter) => Promise.resolve({ rows: efficiency.stepRankings(filter) }),
    'efficiency.runMeasures': ({ runId }) => Promise.resolve(efficiency.runMeasures(runId)),
  };
}

/**
 * Where one slice stands, its ticked tasks and a page of its events. Its steps, checks, evidence and revisions are
 * written by the pipeline runtime once it runs in this engine; until then they are empty.
 */
function sliceDetail(conn: Pick<SqlConnection, 'prepare'>, { sliceId, before, limit = EVENT_PAGE }: RpcInput<'pipeline.slice'>): SliceDetail {
  const row = conn.prepare(SLICE).get(sliceId) as (Omit<SliceDetail, 'holdReason'> & { holdReason: string | null }) | undefined;
  if (!row) throw new Error(`No slice ${sliceId}`);
  const tasks = conn.prepare(TASKS_DONE).all(sliceId) as { position: number }[];
  const events = (before === undefined
    ? conn.prepare(EVENTS).all(sliceId, limit + 1)
    : conn.prepare(EVENTS_BEFORE).all(sliceId, before, limit + 1)) as unknown as SliceDetail['events'];
  return {
    sliceId: row.sliceId,
    state: row.state,
    holdKind: row.holdKind,
    holdReason: row.holdReason === null ? null : JSON.parse(row.holdReason) as SliceDetail['holdReason'],
    workflowSlug: row.workflowSlug,
    currentStep: row.currentStep,
    steps: [],
    checks: [],
    evidence: [],
    revisions: [],
    tasksDone: tasks.map((task) => task.position),
    events: events.slice(0, limit),
    more: events.length > limit,
  };
}

/** Where the knowledge packs are, and the repository their standing is checked against. */
export interface KnowledgePlaces {
  readonly dir: string;
  readonly repoDir: string;
}

type KnowledgeProcedures = Pick<RpcHandlerMap, 'knowledge.list' | 'knowledge.read' | 'knowledge.proposals'>;

/** A pack's Markdown files, `pack.md` first, then the rest alphabetically, as `loadPacks` reads them. */
const packFiles = (dir: string, pack: string): string[] =>
  [PACK_FILE, ...readdirSync(join(dir, pack)).filter((file) => file.endsWith('.md') && file !== PACK_FILE).sort()];

/**
 * The knowledge procedures: `knowledge.proposals` from `project.db`, and `knowledge.list` and `knowledge.read` from the
 * packs in `places` when this engine is told where they are.
 */
export function knowledgeHandlers(conn: SqlConnection, places: KnowledgePlaces | undefined, now: () => number): Partial<KnowledgeProcedures> {
  const proposals = new KnowledgeProposals(conn, now);
  const pending: Pick<KnowledgeProcedures, 'knowledge.proposals'> = {
    'knowledge.proposals': () => Promise.resolve({ proposals: proposals.pending() }),
  };
  return places === undefined ? pending : { ...pending, ...packHandlers(places) };
}

function packHandlers(places: KnowledgePlaces): Pick<KnowledgeProcedures, 'knowledge.list' | 'knowledge.read'> {
  const pack = (name: string) => {
    const found = loadPacks(places.dir).packs.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`No knowledge pack named "${name}"`);
    return found;
  };
  return {
    'knowledge.list': async () => {
      const { packs } = loadPacks(places.dir);
      const standing = new Map((await checkPacks(places.repoDir, packs)).map((entry) => [entry.pack, entry.standing]));
      return {
        packs: packs.map((entry) => ({
          pack: entry.name,
          title: entry.title,
          standing: standing.get(entry.name) ?? 'missing',
          files: packFiles(places.dir, entry.name),
        })),
      };
    },
    'knowledge.read': ({ pack: name, file }) => {
      const found = pack(name);
      if (file === undefined) return Promise.resolve({ pack: found.name, text: found.text, links: [] });
      if (!packFiles(places.dir, found.name).includes(file)) throw new Error(`Knowledge pack "${name}" has no file "${file}"`);
      return Promise.resolve({ pack: found.name, text: readFileSync(join(places.dir, found.name, file), 'utf8'), links: [] });
    },
  };
}

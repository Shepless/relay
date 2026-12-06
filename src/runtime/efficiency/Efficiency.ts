import type { MilestoneReport as EfficiencyReport, MilestoneRow as EfficiencyRow, SliceUsage as EfficiencyUsage } from '../../shared/contracts/efficiency';
import { measuresOf } from '../../shared/efficiency';
import { SIDE_REQUESTS, type SliceTokens, type TokenSum } from '../../shared/contracts/slices';
import { SliceLog, stateOf, timesOf, type LogEvent } from '../core/sliceLog';
import { MilestoneTags } from '../slices/MilestoneTags';
import type { StoreCore } from '../store/StoreCore';
import { deriveUsage, type Derived } from './derive';

export type { EfficiencyReport, EfficiencyRow, EfficiencyUsage };

interface TurnRow {
  role: string;
  at: number;
  input: number;
  cacheRead: number;
  written: number;
  output: number;
}
interface SliceRow {
  id: string;
  project: string;
  specPath: string;
  state: string;
  runId: string | null;
  mergedAt: number | null;
  listPath: string | null;
  title: string | null;
}
interface SliceMilestone extends Omit<SliceRow, 'listPath'> {
  milestone: string | null;
}
interface Measured {
  row: Omit<SliceMilestone, 'title'> & { title: string };
  merged: boolean;
  /** Absent for a slice built by the old loop (no event list). */
  derived: Derived | null;
  turns: TurnRow[];
  mergedAt: number | null;
}

const sumOf = (turns: readonly TurnRow[]): TokenSum & { written: number } => {
  const input = turns.reduce((n, turn) => n + turn.input, 0);
  const cacheRead = turns.reduce((n, turn) => n + turn.cacheRead, 0);
  const written = turns.reduce((n, turn) => n + turn.written, 0);
  const output = turns.reduce((n, turn) => n + turn.output, 0);
  return { input, cacheRead, written, output, total: input + cacheRead + written + output };
};
const split = (sum: TokenSum & { written: number }) => ({ input: sum.input, cached: sum.cacheRead, written: sum.written, output: sum.output });
const addTokens = (a: ReturnType<typeof split>, b: ReturnType<typeof split>) => ({ input: a.input + b.input, cached: a.cached + b.cached, written: a.written + b.written, output: a.output + b.output });
const none = { input: 0, cached: 0, written: 0, output: 0 };
const noSteps = { build: 0, test: 0, review: 0, merge: 0 };

/**
 * What a project's slices cost, answered from what Relay already records (`slice_log`, `turns`): nothing is stored, a
 * report is computed on read. The only SQL of the efficiency feature; every rule is `derive.ts`'s.
 */
export class Efficiency {
  private readonly log: SliceLog;
  private readonly tags: MilestoneTags;

  constructor(private readonly core: StoreCore) {
    this.log = new SliceLog(core);
    this.tags = new MilestoneTags(core);
  }

  /**
   * What a job spent in tokens: every recorded reply of the chats its tasks ran in, each counted once, for the task that
   * chat was on when the reply began (a chat kept for a later task, its builder's for "what it does now", counts
   * there). Nothing while no reply of the job recorded any. (Read through `tokensOf`, the one rule.)
   */
  tokens(runId: string): SliceTokens | undefined {
    return this.tokensOf([runId]).get(runId);
  }

  /** `tokens` for many jobs from one query, keyed by job: a job none of whose replies recorded any is absent. */
  tokensOf(runIds: readonly string[]): Map<string, SliceTokens> {
    const found = new Map<string, SliceTokens>();
    if (!runIds.length) {
      return found;
    }
    const ids = JSON.stringify([...new Set(runIds)]);
    const rows = this.core.all<{ runId: string; role: string; input: number; cacheRead: number; output: number }>(
      `SELECT tasks.run_id AS runId, tasks.role AS role, SUM(COALESCE(turns.input_tokens, 0)) AS input, SUM(COALESCE(turns.cache_read_tokens, 0)) AS cacheRead, SUM(COALESCE(turns.output_tokens, 0)) AS output
       FROM turns
       JOIN dispatches ON dispatches.id = COALESCE(
         (SELECT d.id FROM dispatches d WHERE d.session_id = turns.session_id AND d.created_at <= turns.created_at ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1),
         (SELECT d.id FROM dispatches d WHERE d.session_id = turns.session_id ORDER BY d.created_at, d.rowid LIMIT 1))
       JOIN tasks ON tasks.id = dispatches.task_id
       WHERE tasks.run_id IN (SELECT value FROM json_each(?)) AND turns.session_id IN (SELECT d.session_id FROM dispatches d JOIN tasks t ON t.id = d.task_id WHERE t.run_id IN (SELECT value FROM json_each(?)) AND d.session_id IS NOT NULL)
         AND (turns.input_tokens IS NOT NULL OR turns.output_tokens IS NOT NULL)
       GROUP BY tasks.run_id, tasks.role`,
      ids,
      ids,
    );
    const sum = (of: typeof rows): TokenSum => {
      const input = of.reduce((n, row) => n + row.input, 0);
      const cacheRead = of.reduce((n, row) => n + row.cacheRead, 0);
      const output = of.reduce((n, row) => n + row.output, 0);
      return { input, cacheRead, output, total: input + cacheRead + output };
    };
    for (const runId of new Set(rows.map((row) => row.runId))) {
      const mine = rows.filter((row) => row.runId === runId);
      const build = mine.filter((row) => row.role === 'build');
      const review = mine.filter((row) => row.role === 'review');
      found.set(runId, { ...sum(mine), byRole: { ...(build.length ? { build: sum(build) } : {}), ...(review.length ? { review: sum(review) } : {}) } });
    }
    return found;
  }

  /** What one task's chat replies cost in all (input, cache read, cache write and output, as the report counts them); null while none recorded any. */
  taskTokens(taskId: string): number | null {
    const row = this.core.get<{ total: number | null }>(
      `SELECT SUM(COALESCE(turns.input_tokens, 0) + COALESCE(turns.cache_read_tokens, 0) + COALESCE(turns.cache_write_tokens, 0) + COALESCE(turns.output_tokens, 0)) AS total
       FROM turns
       JOIN dispatches ON dispatches.id = COALESCE(
         (SELECT d.id FROM dispatches d WHERE d.session_id = turns.session_id AND d.created_at <= turns.created_at ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1),
         (SELECT d.id FROM dispatches d WHERE d.session_id = turns.session_id ORDER BY d.created_at, d.rowid LIMIT 1))
       WHERE dispatches.task_id = ? AND (turns.input_tokens IS NOT NULL OR turns.output_tokens IS NOT NULL)
         AND turns.session_id IN (SELECT d.session_id FROM dispatches d WHERE d.task_id = ? AND d.session_id IS NOT NULL)`,
      taskId, taskId,
    );
    return row?.total ?? null;
  }

  /**
   * What a view of this feature answers, by what follows `efficiency:` in its name: `milestones`, `report:<milestone id>`
   * or `slice:<spec path>` (the first colon splits it, so an id may hold more).
   */
  answer(of: string | undefined): EfficiencyRow[] | EfficiencyReport | EfficiencyUsage | null | undefined {
    if (of === 'milestones') {
      return this.milestones();
    }
    const colon = of?.indexOf(':') ?? -1;
    const id = of?.slice(colon + 1) ?? '';
    const what = colon > 0 ? of?.slice(0, colon) : undefined;
    return what === 'report' ? this.report(id) : what === 'slice' ? this.slice(id) : undefined;
  }

  /** The milestones that have a merged slice, in the order they finished, Side Requests left out. */
  milestones(): EfficiencyRow[] {
    const measured = this.measure();
    const names = new Map(this.core.all<{ id: string; title: string }>('SELECT DISTINCT id, title FROM plan_milestones').map((row) => [row.id, row.title]));
    const lists = this.listMilestones();
    const planned = new Map<string, number>();
    for (const row of this.core.all<{ project: string; listPath: string }>('SELECT project, list_path AS listPath FROM plan_slices')) {
      const id = lists.get(`${row.project}\n${row.listPath}`);
      if (id) {
        planned.set(id, (planned.get(id) ?? 0) + 1);
      }
    }
    const planIds = new Map<string, string[]>();
    for (const row of this.core.all<{ project: string; id: string }>('SELECT project, id FROM plan_milestones ORDER BY project, position')) {
      planIds.set(row.project, [...(planIds.get(row.project) ?? []), row.id]);
    }
    const rows: EfficiencyRow[] = [];
    for (const [milestoneId, slices] of groupBy(measured.filter((m) => m.row.milestone && m.row.milestone !== SIDE_REQUESTS.id), (m) => m.row.milestone ?? '')) {
      const merged = slices.filter((m) => m.merged);
      if (!merged.length) {
        continue;
      }
      const logged = merged.filter((m) => m.derived);
      const project = merged[0].row.project;
      rows.push({
        projectId: project,
        milestoneId,
        name: names.get(milestoneId) ?? milestoneId,
        finishedAt: Math.max(...merged.map((m) => m.mergedAt ?? 0)),
        slicesMerged: merged.length,
        firstTryMerged: logged.filter((m) => m.derived?.retries === 0).length,
        minutesTotal: logged.reduce((n, m) => n + (m.derived?.minutes ?? 0), 0),
        tokens: merged.reduce((sum, m) => addTokens(sum, split(sumOf(m.turns))), none),
        tag: this.tags.of(project, [...new Set([...(planIds.get(project) ?? []), milestoneId])]).get(milestoneId) ?? milestoneId,
        allMerged: merged.length >= (planned.get(milestoneId) ?? 0),
        measures: measuresOf(merged.map((m) => ({ tokens: m.turns.length ? sumOf(m.turns).total : null, retries: m.derived?.retries ?? null, minutes: m.derived?.minutes ?? null }))),
      });
    }
    return rows.sort((a, b) => a.finishedAt - b.finishedAt);
  }

  /** One milestone's report; null when no slice of it has a record. */
  report(milestoneId: string): EfficiencyReport | null {
    const slices = this.measure().filter((m) => m.row.milestone === milestoneId);
    if (!slices.length) {
      return null;
    }
    // (its totals, like the list's headline, are of the slices merged; `slices` lists every one)
    const merged = slices.filter((m) => m.merged);
    return {
      projectId: slices[0].row.project,
      milestoneId,
      tokens: merged.reduce((sum, m) => addTokens(sum, split(sumOf(m.turns))), none),
      stepMinutes: merged.reduce((sum, m) => ({ build: sum.build + (m.derived?.stepMinutes.build ?? 0), test: sum.test + (m.derived?.stepMinutes.test ?? 0), review: sum.review + (m.derived?.stepMinutes.review ?? 0), merge: sum.merge + (m.derived?.stepMinutes.merge ?? 0) }), noSteps),
      slices: slices.map((m) => ({ sliceId: m.row.id, specPath: m.row.specPath, title: m.row.title, tokensTotal: sumOf(m.turns).total, tokensRecorded: m.turns.length > 0, minutes: m.derived?.minutes ?? 0, retries: m.derived?.retries ?? 0 })),
    };
  }

  /** One slice's usage by its plan's path; null when there is no such slice. */
  slice(specPath: string): EfficiencyUsage | null {
    const found = this.measure(specPath.replace(/\\/g, '/'))[0];
    if (!found) {
      return null;
    }
    const derived = found.derived ?? deriveUsage([], this.core.clock.now());
    const last = derived.tries.length - 1;
    return {
      sliceId: found.row.id,
      tokens: split(sumOf(found.turns)),
      tokensRecorded: found.turns.length > 0,
      stepMinutes: derived.stepMinutes,
      minutes: derived.minutes,
      heldMinutes: derived.heldMinutes,
      retries: derived.retries,
      tries: derived.tries.map((t, i) => ({
        n: t.n,
        // (a try's tokens are its turns inside its window; the last try runs on, to whatever is said after the merge)
        tokens: sumOf(found.turns.filter((turn) => turn.at >= t.startedAt && (i === last || turn.at < t.endedAt))).total,
        minutes: (t.endedAt - t.startedAt) / 60_000,
        outcome: t.outcome,
      })),
      findings: derived.findings,
    };
  }

  /** The milestone each list of the plan belongs to, by project and list path: the one the list names, else its folder's name. */
  private listMilestones(): Map<string, string> {
    return new Map(
      this.core
        .all<{ project: string; path: string; milestone: string | null }>('SELECT project, path, milestone FROM plan_lists')
        .map((row) => [`${row.project}\n${row.path}`, row.milestone || row.path.split('/').slice(-2, -1)[0] || ''] as const),
    );
  }

  /** The slices of a project's plan that have a record (all, or the one at `specPath`), measured. */
  private measure(specPath?: string): Measured[] {
    const rows = this.core.all<SliceRow>(
      `SELECT s.id AS id, s.project AS project, s.spec_path AS specPath, s.state AS state, s.run_id AS runId, s.merged_at AS mergedAt, psl.list_path AS listPath, ps.title AS title
       FROM slices s LEFT JOIN plan_specs ps ON ps.project = s.project AND ps.path = s.spec_path
       LEFT JOIN plan_slices psl ON psl.project = s.project AND psl.spec_path = s.spec_path
         AND psl.list_path = (SELECT MIN(list_path) FROM plan_slices WHERE project = s.project AND spec_path = s.spec_path)
       ${specPath ? 'WHERE s.spec_path = ?' : ''}
       ORDER BY s.updated_at DESC`,
      ...(specPath ? [specPath] : []),
    );
    const now = this.core.clock.now();
    const lists = this.listMilestones();
    return (specPath ? rows.slice(0, 1) : rows).map(({ listPath, ...slice }) => {
      const row = { ...slice, milestone: listPath ? lists.get(`${slice.project}\n${listPath}`) || null : null };
      const events = this.log.of(row.id);
      const logged = events.length > 0;
      const state = logged ? stateOf(events) : null;
      const merged = logged ? state === 'merged' || state === 'released' : row.state === 'done';
      const runs = logged ? runsOf(events, row.runId) : row.runId ? [row.runId] : [];
      return { row: { ...row, title: row.title || row.specPath.split('/').pop() || row.specPath }, merged, derived: logged ? deriveUsage(events, now) : null, turns: this.turnsOf(runs), mergedAt: logged ? timesOf(events, now).mergedAt : row.mergedAt };
    });
  }

  /** Every recorded reply of the chats the jobs' tasks ran in, each once, with the role of the task its chat was on. */
  private turnsOf(runIds: readonly string[]): TurnRow[] {
    if (!runIds.length) {
      return [];
    }
    const marks = runIds.map(() => '?').join(', ');
    return this.core.all<TurnRow>(
      `SELECT tasks.role AS role, turns.created_at AS at, COALESCE(turns.input_tokens, 0) AS input, COALESCE(turns.cache_read_tokens, 0) AS cacheRead, COALESCE(turns.cache_write_tokens, 0) AS written, COALESCE(turns.output_tokens, 0) AS output
       FROM turns
       JOIN dispatches ON dispatches.id = COALESCE(
         (SELECT d.id FROM dispatches d WHERE d.session_id = turns.session_id AND d.created_at <= turns.created_at ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1),
         (SELECT d.id FROM dispatches d WHERE d.session_id = turns.session_id ORDER BY d.created_at, d.rowid LIMIT 1))
       JOIN tasks ON tasks.id = dispatches.task_id
       WHERE tasks.run_id IN (${marks}) AND turns.session_id IN (SELECT d.session_id FROM dispatches d JOIN tasks t ON t.id = d.task_id WHERE t.run_id IN (${marks}) AND d.session_id IS NOT NULL)
         AND (turns.input_tokens IS NOT NULL OR turns.output_tokens IS NOT NULL)`,
      ...runIds,
      ...runIds,
    );
  }
}

/** Every job a slice was built on: each distinct run of its `begun` events, and its current one. */
function runsOf(events: readonly LogEvent[], current: string | null): string[] {
  const runs = new Set(events.flatMap((event) => (event.kind === 'begun' ? [event.data.runId] : [])));
  if (current) {
    runs.add(current);
  }
  return [...runs];
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  }
  return groups;
}

import type { Decision, Investigation, Trace as TraceView } from '../../shared/contracts/trace';
import type { Dispatch } from '../../shared/contracts/orchestration';
import { isWorking } from '../activity';
import type { Efficiency } from '../efficiency/Efficiency';
import type { StoreCore } from '../store/StoreCore';

interface InvestigationRow {
  id: string;
  agent: string | null;
  n: number;
  question: string;
  mode: 'look' | 'spike';
  taskId: string | null;
  askedIn: string | null;
  answer: string | null;
  shortAnswer: string | null;
  reportPath: string | null;
  createdAt: number;
  answeredAt: number | null;
}
interface DispatchRow {
  agent: string;
  sessionId: string | null;
  state: Dispatch['state'];
  createdAt: number;
  endedAt: number | null;
  updatedAt: number;
}

/**
 * What was looked into for a milestone and what was decided. The only SQL of the `investigations` and `decisions`
 * tables. A helper's agent, chat, time and tokens are not stored: they are read from its task when shown.
 */
export class Trace {
  constructor(
    private readonly core: StoreCore,
    private readonly efficiency: Efficiency,
  ) {}

  /** Records a question (with the task that looks into it, when there is one, and who was asked); returns its id, "<milestone>/i<n>". */
  ask(input: { project: string; milestone: string; question: string; mode: 'look' | 'spike'; taskId?: string; agent?: string; askedIn?: string }): string {
    const id = this.core.transaction(() => {
      const n = (this.core.get<{ n: number | null }>('SELECT MAX(n) AS n FROM investigations WHERE project = ? AND milestone = ?', input.project, input.milestone)?.n ?? 0) + 1;
      const made = `${input.milestone}/i${n}`;
      this.core.run(
        'INSERT INTO investigations (id, project, milestone, n, question, mode, task_id, agent, asked_in, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        made, input.project, input.milestone, n, input.question, input.mode, input.taskId ?? null, input.agent ?? null, input.askedIn ?? null, this.core.clock.now(),
      );
      this.core.emit({ table: 'investigations', op: 'insert', id: made });
      return made;
    });
    return id;
  }

  /** Sets what was found: its answer, a one-line answer and where its report is. False when there is no such question. */
  answer(project: string, id: string, found: { answer: string; shortAnswer?: string; reportPath?: string }): boolean {
    const changed = this.core.run('UPDATE investigations SET answer = ?, short_answer = ?, report_path = ?, answered_at = ? WHERE project = ? AND id = ?', found.answer, found.shortAnswer ?? null, found.reportPath ?? null, this.core.clock.now(), project, id).changes;
    if (changed) {
      this.core.emit({ table: 'investigations', op: 'update', id });
    }
    return changed > 0;
  }

  /**
   * Adds a decision (numbered within its milestone), or changes the one numbered `n` (what is not given stays as it was).
   * Returns its id, "<milestone>/d<n>"; an `n` that names no decision is refused.
   */
  decide(input: { project: string; milestone: string; n?: number; decidedOn?: string; sentence: string; reason: string; investigationId?: string }): string {
    return this.core.transaction(() => {
      if (input.n !== undefined) {
        const id = `${input.milestone}/d${input.n}`;
        const changed = this.core.run(
          'UPDATE decisions SET decided_on = COALESCE(?, decided_on), sentence = ?, reason = ?, investigation_id = COALESCE(?, investigation_id) WHERE project = ? AND id = ?',
          input.decidedOn ?? null, input.sentence, input.reason, input.investigationId ?? null, input.project, id,
        ).changes;
        if (!changed) {
          throw new Error(`There is no decision ${id} to change.`);
        }
        this.core.emit({ table: 'decisions', op: 'update', id });
        return id;
      }
      const date = input.decidedOn ?? new Date(this.core.clock.now()).toISOString().slice(0, 10);
      const n = (this.core.get<{ n: number | null }>('SELECT MAX(n) AS n FROM decisions WHERE project = ? AND milestone = ?', input.project, input.milestone)?.n ?? 0) + 1;
      const id = `${input.milestone}/d${n}`;
      this.core.run('INSERT INTO decisions (id, project, milestone, n, decided_on, sentence, reason, investigation_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', id, input.project, input.milestone, n, date, input.sentence, input.reason, input.investigationId ?? null, this.core.clock.now());
      this.core.emit({ table: 'decisions', op: 'insert', id });
      return id;
    });
  }

  /** Whether a question or a decision of this id is kept. */
  has(project: string, id: string): boolean {
    return !!this.core.get('SELECT id FROM investigations WHERE project = ? AND id = ? UNION ALL SELECT id FROM decisions WHERE project = ? AND id = ?', project, id, project, id);
  }

  /** One milestone's questions (in the order asked) and decisions (newest first). */
  of(project: string, milestoneId: string): TraceView {
    const rows = this.core.all<InvestigationRow>(
      `SELECT id, n, agent, question, mode, task_id AS taskId, asked_in AS askedIn, answer, short_answer AS shortAnswer, report_path AS reportPath, created_at AS createdAt, answered_at AS answeredAt
       FROM investigations WHERE project = ? AND milestone = ? ORDER BY n`,
      project, milestoneId,
    );
    const investigations = rows.map((row) => this.investigation(row));
    const recorded = investigations.filter((item) => item.tokens !== null);
    const decisions = this.core
      .all<Decision>(
        `SELECT id, n, decided_on AS date, sentence, reason, investigation_id AS investigationId FROM decisions WHERE project = ? AND milestone = ? ORDER BY decided_on DESC, n DESC`,
        project, milestoneId,
      )
      .map((row) => ({ ...row }));
    return { investigations, decisions, investigationTokens: recorded.length ? recorded.reduce((sum, item) => sum + (item.tokens ?? 0), 0) : null };
  }

  /** What the view `trace:<project>:<milestone id>` answers (the milestone id is what follows the last colon). */
  answerFor(key: string): TraceView | undefined {
    const at = key.lastIndexOf(':');
    return at > 0 ? this.of(key.slice(0, at), key.slice(at + 1)) : undefined;
  }

  /** The agent, chat, whether it is at work, minutes and tokens of a question come from its task; null for a question with none. */
  private investigation(row: InvestigationRow): Investigation {
    const base = {
      id: row.id,
      n: row.n,
      question: row.question,
      mode: row.mode,
      state: row.answeredAt === null ? ('running' as const) : ('answered' as const),
      askedIn: row.askedIn,
      answer: row.answer,
      shortAnswer: row.shortAnswer,
      reportPath: row.reportPath,
      startedAt: row.createdAt,
      answeredAt: row.answeredAt,
    };
    const dispatches = row.taskId
      ? this.core.all<DispatchRow>('SELECT agent_name AS agent, session_id AS sessionId, state, created_at AS createdAt, ended_at AS endedAt, updated_at AS updatedAt FROM dispatches WHERE task_id = ? ORDER BY created_at, rowid', row.taskId)
      : [];
    const last = dispatches[dispatches.length - 1];
    if (!row.taskId || !last) {
      return { ...base, agent: row.agent, working: null, sessionId: null, tokens: row.taskId ? this.efficiency.taskTokens(row.taskId) : null, minutes: null };
    }
    const working = isWorking(last);
    const end = row.answeredAt ?? (working ? this.core.clock.now() : (last.endedAt ?? last.updatedAt));
    return { ...base, agent: last.agent, working, sessionId: last.sessionId, tokens: this.efficiency.taskTokens(row.taskId), minutes: Math.max(0, end - dispatches[0].createdAt) / 60_000 };
  }
}

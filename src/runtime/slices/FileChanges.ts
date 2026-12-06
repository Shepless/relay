import * as path from 'node:path';
import type { FileChange } from '../../shared/contracts/changes';
import type { FileChangeRow } from '../../shared/contracts/slices';
import type { Dispatch, Run, Task } from '../../shared/contracts/orchestration';
import type { Session, Turn } from '../../shared/contracts/journal';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';

const COLUMNS = 'id, project, slice_id AS sliceId, run_id AS runId, task_id AS taskId, turn_id AS turnId, session_id AS sessionId, agent, path, added, removed, why, at';

const norm = (file: string) => file.replace(/\\/g, '/').replace(/^\.\//, '');

/** One file and why it was changed, as a builder gives it in its report. */
export interface Reason {
  file: string;
  why: string;
}

/**
 * The record of the work (stage 3, full visibility; docs/plans/relay-app.md, C.4): every file an agent changed in one
 * of its turns for a job, with its lines, the task the turn was for, and the reason the agent gave in its report.
 * Written from the change Relay already measures after every turn in a job's own copy (the turn's `edits`), never from what the agent
 * says it did: a file it names but did not change is left out, and a file it changed but did not explain has no
 * reason ("no reason given"). Nothing waits for a reason, and nothing is sent back for one.
 */
export class FileChanges {
  constructor(private readonly deps: { core: StoreCore; store: OrchestrationStore; journal: JournalStore; log: RuntimeLog }) {}

  /** A turn has ended: what it changed is recorded against the job and task it was for, when it was for one. */
  turnEnded(session: Session, turn: Turn): void {
    const { core, journal } = this.deps;
    // (only work in a job's own copy: in the owner's own folder a turn's change cannot be told from theirs, or from a merge)
    const found = session.worktreeId ? this.workOf(session, turn) : null;
    if (!found) {
      return;
    }
    const edits = journal.getItem(session.id, `${turn.id}:edits`);
    const files = ((edits?.payload.files ?? []) as FileChange[]).filter((file) => !norm(file.path).startsWith('.relay/'));
    const { run, task } = found;
    const project = journal.getSession(run.coordinatorSessionId)?.cwd ?? session.cwd ?? '';
    const sliceId = run.specPath ? (core.get<{ id: string }>('SELECT id FROM slices WHERE project = ? AND spec_path = ?', project, norm(run.specPath))?.id ?? null) : null;
    const at = turn.endedAt ?? core.clock.now();
    // (the files, their reasons and the notice are one write: a failure part-way keeps none of it and tells no screen)
    core.transaction(() => {
      for (const file of files) {
        core.run(
          `INSERT INTO file_changes (project, slice_id, run_id, task_id, turn_id, session_id, agent, path, added, removed, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (turn_id, path) DO UPDATE SET added = excluded.added, removed = excluded.removed`,
          project,
          sliceId,
          run.id,
          task?.id ?? null,
          turn.id,
          session.id,
          session.agentName,
          norm(file.path),
          file.added ?? 0,
          file.removed ?? 0,
          at,
        );
      }
      // (a report given in this turn explains this turn's files and the task's earlier ones)
      if (task) {
        this.explain(task.id, this.reasonsOf(task.id), session.cwd ?? project);
      }
      if (files.length) {
        core.emit({ table: 'file_changes', op: 'insert', id: turn.id, runId: run.id });
      }
    });
    if (files.length) {
      this.deps.log.info('file_changes.recorded', { runId: run.id, taskId: task?.id ?? null, turnId: turn.id, files: files.length });
    }
  }

  /** The reasons a task's report gave, as kept with its result. */
  reasonsOf(taskId: string): Reason[] {
    const result = this.deps.store.getTask(taskId)?.result as { changes?: unknown } | null | undefined;
    return Array.isArray(result?.changes) ? (result.changes as Reason[]).filter((one) => typeof one?.file === 'string' && typeof one?.why === 'string' && one.why.trim()) : [];
  }

  /** Fills the reasons of a task's files that have none yet. A reason for a file it did not change is left out. */
  explain(taskId: string, reasons: Reason[], folder: string): void {
    if (!reasons.length) {
      return;
    }
    const { core } = this.deps;
    const rows = core.all<{ id: number; path: string }>('SELECT id, path FROM file_changes WHERE task_id = ? AND why IS NULL', taskId);
    for (const row of rows) {
      const said = reasons.find((reason) => {
        const named = norm(path.isAbsolute(reason.file) ? path.relative(folder, reason.file) : reason.file);
        return named === row.path || row.path.endsWith(`/${named}`);
      });
      if (said) {
        core.run('UPDATE file_changes SET why = ? WHERE id = ?', said.why.trim().split('\n')[0].slice(0, 300), row.id);
      }
    }
  }

  /** What a job changed, turn by turn, oldest first. */
  ofRun(runId: string): FileChangeRow[] {
    return this.deps.core.all<FileChangeRow>(`SELECT ${COLUMNS} FROM file_changes WHERE run_id = ? ORDER BY at, id`, runId);
  }

  /** What was changed for a slice, over every build of it, oldest first. */
  ofSlice(sliceId: string): FileChangeRow[] {
    return this.deps.core.all<FileChangeRow>(`SELECT ${COLUMNS} FROM file_changes WHERE slice_id = ? ORDER BY at, id`, sliceId);
  }

  /** Every recorded change to one file of a project, newest first. */
  ofPath(project: string, file: string): FileChangeRow[] {
    return this.deps.core.all<FileChangeRow>(`SELECT ${COLUMNS} FROM file_changes WHERE project = ? AND path = ? ORDER BY at DESC, id DESC`, project, norm(file));
  }

  /**
   * The message of a slice's one commit as it is added: its title, then each file it changed with who changed it and
   * why, one line each (a file changed in more than one try has each try's reason). The title alone when nothing
   * was recorded (work from before this was kept).
   */
  commitMessage(runId: string, title: string): string {
    const body = this.commitBody(runId);
    return body ? `${title}\n\n${body}` : title;
  }

  /** What a slice's commit says under its subject: each file it changed with who changed it and why. Empty when nothing was recorded. */
  commitBody(runId: string): string {
    return [...this.reasons(runId)].map(([file, one]) => `- ${file} (${one.who}): ${one.why ?? 'no reason given'}`).join('\n');
  }

  /**
   * Each file a job changed, once: who changed it, and why (each try's reason after the first headed "Try 2:"; null
   * when none was given). What the slice's commit and its Changes say of each file.
   */
  reasons(runId: string): Map<string, { who: string; why: string | null }> {
    const byPath = new Map<string, { agents: string[]; whys: string[] }>();
    for (const row of this.ofRun(runId)) {
      const file = byPath.get(row.path) ?? { agents: [], whys: [] };
      if (!file.agents.includes(row.agent)) {
        file.agents.push(row.agent);
      }
      const n = this.tryOf(row.runId, row.at);
      const why = row.why ? `${n > 1 ? `Try ${n}: ` : ''}${row.why}` : '';
      if (why && !file.whys.includes(why)) {
        file.whys.push(why);
      }
      byPath.set(row.path, file);
    }
    return new Map([...byPath].map(([file, one]) => [file, { who: one.agents.join(', '), why: one.whys.join(' ') || null }]));
  }

  /** Which try of a job's build a moment belongs to: one for each time its builder was given the work, the first being 1. */
  tryOf(runId: string, at: number): number {
    return Math.max(1, this.deps.store.listTasks(runId).filter((task) => task.role === 'build' && task.createdAt <= at).length);
  }

  /**
   * The job and task a turn was for: a worker's go at a task (its latest given before the turn began, so a reused
   * worker's later turns carry the later task), or the chat in charge of a slice's job. Null for any other chat.
   */
  private workOf(session: Session, turn: Turn): { run: Run; task: Task | null } | null {
    const { core, store } = this.deps;
    const began = turn.startedAt ?? turn.createdAt;
    const dispatch = core.get<{ id: string }>('SELECT id FROM dispatches WHERE session_id = ? AND created_at <= ? ORDER BY created_at DESC, attempt DESC LIMIT 1', session.id, began);
    const given = dispatch ? (store.getDispatch(dispatch.id) as Dispatch) : undefined;
    const task = given ? store.getTask(given.taskId) : undefined;
    const run = task ? store.getRun(task.runId) : undefined;
    if (task && run) {
      return { run, task };
    }
    const led = core.get<{ id: string }>('SELECT id FROM runs WHERE coordinator_session_id = ? AND spec_path IS NOT NULL AND created_at <= ? ORDER BY created_at DESC LIMIT 1', session.id, began);
    const own = led ? store.getRun(led.id) : undefined;
    return own && own.worktreeId === session.worktreeId ? { run: own, task: null } : null;
  }
}

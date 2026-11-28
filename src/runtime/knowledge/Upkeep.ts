import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { Run } from '../../shared/contracts/orchestration';
import type { Changes } from '../changes/Changes';
import type { Orchestrator } from '../orchestration/Orchestrator';
import type { SessionManager, SessionRoute } from '../sessions/SessionManager';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import type { RuntimeLog } from '../store/StoreCore';
import { titleFrom } from '../../shared/title';
import type { Worktrees } from '../worktrees/Worktrees';

/** One piece of knowledge upkeep for an agent: a quick check of a topic, or researching it properly. */
export interface UpkeepTask {
  topic: string;
  kind: 'quick' | 'deep';
  /** The agent that does it. */
  agent: string;
  title: string;
  spec: string;
  /** The folder its edits must stay inside, relative to the folder it works in. */
  dir: string;
  /** What it runs on, when that is not simply the agent's own. */
  route?: SessionRoute;
}

/** How an upkeep task came out. */
export type UpkeepResult = 'still_true' | 'updated' | 'needs_deep' | 'failed';

/** What the host knows and decides about knowledge: where it is kept, what is out of date, how automatic upkeep is. */
export interface UpkeepHost {
  /**
   * Called when a job's build is approved, with the folder it worked in and what it changed.
   * Renamed paths are corrected by the host itself there and then (no AI); what comes back is how
   * automatic upkeep is set to be and the tasks that remain for an agent.
   */
  afterJob(input: { folder: string; changed: string[]; renames: { from: string; to: string }[] }): Promise<{ mode: 'automatic' | 'ask' | 'off'; fixed: string[]; tasks: UpkeepTask[] }>;
  /** Called when a task is about to start (and again with its chat, once that is open), so the topic can show that it is being worked on. */
  started?(input: { task: UpkeepTask; sessionId?: string }): void;
  /** Called when a task has ended and its edits have been checked: the host records the result (the confirmed date, what is still out of date). */
  finished(input: { folder: string; task: UpkeepTask; result: UpkeepResult }): Promise<void>;
  /** The line an upkeep agent ends its reply with, read back. */
  resultOf(reply: string): UpkeepResult | undefined;
}

export interface UpkeepDeps {
  journal: JournalStore;
  store: OrchestrationStore;
  sessions: SessionManager;
  orchestrator: Orchestrator;
  changes: Changes;
  worktrees: Worktrees | undefined;
  log: RuntimeLog;
  agents(): { name: string; runnerKind: string }[];
  host: UpkeepHost | undefined;
  /** A knowledge task changed files that are not knowledge: noted in Health (see SessionManagerDeps.guarded). */
  guarded?(sessionId: string): void;
}

/** A topic kept outside the folder the agent works in (in Relay's records): its AI tool is told it may work there too. */
function foldersOf(task: UpkeepTask): string[] | undefined {
  return isAbsolute(task.dir) ? [task.dir] : undefined;
}

/**
 * Knowledge upkeep as work the runtime runs (design, section 9). After a job's build is approved,
 * the topics its changes made out of date are checked by an agent in the job's own folder, so the
 * knowledge edit travels with the code that caused it. A topic can also be checked or researched by
 * itself. Either way the agent is held to the knowledge folder: anything else it changes is put back.
 */
export class Upkeep {
  private readonly running = new Set<Promise<unknown>>();
  /** Upkeep under way for each job, which works in the job's own folder: the job's work is not added to the project until it ends. */
  private readonly forRuns = new Map<string, Set<Promise<unknown>>>();

  constructor(private readonly deps: UpkeepDeps) {}

  /** Resolves when no upkeep is under way. For tests and shutdown. */
  async quiet(): Promise<void> {
    while (this.running.size) {
      await Promise.all([...this.running]);
    }
  }

  /** Resolves when no upkeep for this job is under way. */
  async quietFor(runId: string): Promise<void> {
    let pending = this.forRuns.get(runId);
    while (pending?.size) {
      await Promise.all([...pending]);
      pending = this.forRuns.get(runId);
    }
  }

  private track<T>(work: Promise<T>, runId?: string): Promise<T> {
    const tracked = work.finally(() => {
      this.running.delete(tracked);
      const own = runId ? this.forRuns.get(runId) : undefined;
      own?.delete(tracked);
      if (runId && own && !own.size) {
        this.forRuns.delete(runId);
      }
    });
    this.running.add(tracked);
    if (runId) {
      this.forRuns.set(runId, (this.forRuns.get(runId) ?? new Set()).add(tracked));
    }
    return tracked;
  }

  /** After a job's build is approved. Returns at once; what follows runs by itself. */
  afterApproved(run: Run): void {
    if (this.deps.host) {
      void this.track(this.forJob(run).catch(() => this.deps.log.warn('upkeep.failed', { runId: run.id })), run.id);
    }
  }

  private async forJob(run: Run): Promise<void> {
    const { store, worktrees, journal, log, host } = this.deps;
    const current = store.getRun(run.id) as Run;
    const worktree = current.worktreeId ? worktrees?.get(current.worktreeId) : undefined;
    const folder = worktree?.state === 'ready' ? worktree.path : journal.getSession(run.coordinatorSessionId)?.cwd;
    if (!host || !folder) {
      return;
    }
    const diff = current.worktreeId ? await worktrees?.diff(current.worktreeId) : undefined;
    const changed = diff?.ok ? diff.value.map((file) => file.path) : [];
    if (!changed.length) {
      return;
    }
    const renames = worktree?.baseTree ? await this.deps.changes.renames(folder, worktree.baseTree) : [];
    const plan = await host.afterJob({ folder, changed, renames });
    log.info('upkeep.planned', { runId: run.id, mode: plan.mode, fixed: plan.fixed.length, tasks: plan.tasks.length });
    if (plan.fixed.length) {
      journal.upsertItem({ sessionId: run.coordinatorSessionId, kind: 'notice', payload: { noticeKind: 'knowledge_fixed', text: `Relay corrected ${plan.fixed.length} knowledge file${plan.fixed.length === 1 ? '' : 's'} that pointed to files this job renamed. No AI was used.` } });
    }
    if (!plan.tasks.length || plan.mode === 'off') {
      return;
    }
    if (plan.mode === 'ask') {
      // Nothing in a topic changes until the card is answered
      const names = [...new Set(plan.tasks.map((task) => task.topic))];
      this.deps.sessions.askUser(run.coordinatorSessionId, {
        title: `This job changed things that ${names.length} knowledge topic${names.length === 1 ? ' describes' : 's describe'} (${names.join(', ')}). Update ${names.length === 1 ? 'it' : 'them'}?`,
        options: [
          { id: 'update', label: 'Update' },
          { id: 'leave', label: 'Leave as is' },
        ],
        context: { upkeep: { runId: run.id, folder, tasks: plan.tasks } },
      });
      return;
    }
    await this.runInJob(run.id, folder, plan.tasks);
  }

  /** The user answered "update" on a job's card. */
  answered(payload: { runId?: unknown; folder?: unknown; tasks?: unknown }): void {
    if (typeof payload.runId === 'string' && typeof payload.folder === 'string' && Array.isArray(payload.tasks)) {
      void this.track(this.runInJob(payload.runId, payload.folder, payload.tasks as UpkeepTask[]), payload.runId);
    }
  }

  /** One after another, in the job's folder: each task's edits are checked before the next starts. */
  private async runInJob(runId: string, folder: string, tasks: UpkeepTask[]): Promise<void> {
    const { store, orchestrator, journal } = this.deps;
    for (const task of tasks) {
      const run = store.getRun(runId);
      if (!run || run.state !== 'active' || !existsSync(folder)) {
        // the job was finished or stopped meanwhile, or its work was already added and its copy removed:
        // its knowledge stays as it is, and health will flag it
        this.deps.log.info('upkeep.skipped', { runId, tasks: tasks.length });
        return;
      }
      const before = await this.deps.changes.snapshot(folder, { runId });
      this.deps.host?.started?.({ task });
      const started = orchestrator.startTask(run, { title: task.title, spec: task.spec, role: 'other', agent: task.agent, route: task.route, mayChange: true, folders: foldersOf(task) });
      if (!started.ok) {
        await this.finish(folder, task, 'failed');
        continue;
      }
      const event = await started.value.ended;
      const sessionId = event.kind === 'reported' ? event.sessionId : store.getDispatch(started.value.dispatchId)?.sessionId;
      if (sessionId) {
        await this.deps.sessions.settled(sessionId);
      }
      const reply = event.kind === 'reported' ? event.summary : '';
      const said = sessionId ? this.lastReply(sessionId) : '';
      await this.guard(folder, task, before, sessionId ?? run.coordinatorSessionId, !!run.worktreeId && this.deps.worktrees?.get(run.worktreeId)?.path === folder);
      await this.finish(folder, task, event.kind === 'reported' && event.outcome === 'succeeded' ? (this.deps.host?.resultOf(`${reply}\n${said}`) ?? 'updated') : 'failed');
      void journal;
    }
    // What it corrected (and the date it was confirmed) is in the job's copy: it goes to the project's own knowledge
    // now, the one place it is kept, whatever becomes of the job
    const worktreeId = store.getRun(runId)?.worktreeId;
    if (worktreeId && this.deps.worktrees?.get(worktreeId)?.path === folder) {
      await this.deps.worktrees.relayFrom(worktreeId).catch(() => undefined);
    }
  }

  /**
   * A topic checked or researched by itself, in a chat of its own in the project's folder. Returns
   * once the chat is open; the work carries on. Its edits are that chat's changes, to keep or undo.
   */
  async startAlone(task: UpkeepTask, cwd: string): Promise<Session | undefined> {
    const { sessions, journal, log } = this.deps;
    const agent = this.deps.agents().find((candidate) => candidate.name === task.agent);
    const opened = await sessions.open({ agentName: task.agent, runnerKind: task.route?.runnerKind ?? agent?.runnerKind ?? 'generic', cwd, route: task.route, mayChange: true, folders: foldersOf(task) });
    if (!opened.ok) {
      log.warn('upkeep.not_started', { topic: task.topic });
      await this.finish(cwd, task, 'failed');
      return undefined;
    }
    const session = opened.value;
    this.deps.host?.started?.({ task, sessionId: session.id });
    journal.setRunnerInfo(session.id, { runner: { ...(journal.getSession(session.id)?.runner ?? {}), title: titleFrom(task.title), upkeep: { topic: task.topic, kind: task.kind } } });
    const before = await this.deps.changes.snapshot(cwd, { sessionId: session.id });
    const sent = sessions.send(session.id, { source: 'system', from: 'Relay', text: task.spec });
    if (!sent.ok) {
      await this.finish(cwd, task, 'failed');
      return session;
    }
    void this.track(
      (async () => {
        await sessions.settled(session.id);
        const turn = journal.getTurn(sent.value.id);
        await this.guard(cwd, task, before, session.id, false);
        // What it wrote in the topic is Relay's own: committed by Relay, not left as a change of the user's
        const after = before ? await this.deps.changes.snapshot(cwd, { sessionId: session.id }) : undefined;
        const inside = `${task.dir.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
        const written = before && after ? (await this.deps.changes.diff(cwd, before, after)).map((file) => file.path).filter((file) => file.startsWith(inside)) : [];
        // (kept committed with the rest of Relay's folder)
        const root = written.length ? await this.deps.worktrees?.repoRootOf(cwd) : undefined;
        if (root) {
          await this.deps.worktrees?.keepRelay(root).catch(() => false);
        }
        await this.finish(cwd, task, turn?.state === 'ended' ? (this.deps.host?.resultOf(this.lastReply(session.id)) ?? 'updated') : 'failed');
      })().catch(() => this.deps.log.warn('upkeep.failed', { topic: task.topic })),
    );
    return journal.getSession(session.id);
  }

  private lastReply(sessionId: string): string {
    return this.deps.journal
      .listItems(sessionId)
      .filter((item) => item.kind === 'assistant_message' || item.kind === 'summary')
      .map((item) => String(item.payload.text ?? ''))
      .join('\n');
  }

  /**
   * Holds an upkeep agent to the knowledge folder. In a job's own copy of the project nobody else works
   * during its reply, so any other file that changed is put back as it was. In the user's own folder
   * Relay cannot tell the agent's change from one the user (or another chat) made meanwhile, so the
   * files are named in its chat and left alone: its edits can be undone there with one click.
   */
  private async guard(folder: string, task: UpkeepTask, before: string | undefined, sessionId: string, ownCopy: boolean): Promise<void> {
    if (!before) {
      return;
    }
    const after = await this.deps.changes.snapshot(folder, { sessionId });
    const inside = `${task.dir.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
    const outside = after ? (await this.deps.changes.diff(folder, before, after)).filter((file) => !file.path.startsWith(inside)) : [];
    if (ownCopy) {
      for (const file of outside) {
        await this.deps.changes.restoreFile(folder, before, file.path);
      }
    }
    if (outside.length) {
      const named = outside.map((file) => file.path).join(', ');
      const one = outside.length === 1;
      const text = ownCopy
        ? `This task may only change knowledge files. It also changed ${named}; Relay put ${one ? 'that file' : 'those files'} back.`
        : `This task may only change knowledge files. While it worked, ${named} also changed. Relay cannot tell whether it or you changed ${one ? 'it' : 'them'}, so ${one ? 'it is' : 'they are'} left as ${one ? 'it is' : 'they are'}; undo ${one ? 'it' : 'them'} from this chat's changes if the task did it.`;
      this.deps.journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'knowledge_outside', text } });
      this.deps.guarded?.(sessionId);
      this.deps.log.warn('upkeep.outside_knowledge', { sessionId, files: outside.length, putBack: ownCopy });
    }
  }

  private async finish(folder: string, task: UpkeepTask, result: UpkeepResult): Promise<void> {
    this.deps.log.info('upkeep.ended', { topicKind: task.kind, result });
    await this.deps.host?.finished({ folder, task, result });
  }
}

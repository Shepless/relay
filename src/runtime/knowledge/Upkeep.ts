import { isAbsolute } from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { Changes } from '../changes/Changes';
import type { SessionManager, SessionRoute } from '../sessions/SessionManager';
import type { JournalStore } from '../store/JournalStore';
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

/** What the host knows about knowledge: where it is kept and what is out of date. */
export interface UpkeepHost {
  /**
   * Called when a slice's work has been merged, with the project's folder and what the merge changed.
   * Renamed paths are corrected by the host itself there and then (no AI); what comes back is the tasks
   * that remain for an agent: a quick check of each topic that covers a file the merge changed.
   */
  afterJob(input: { folder: string; changed: string[]; renames: { from: string; to: string }[] }): Promise<{ fixed: string[]; tasks: UpkeepTask[] }>;
  /** Called when a task is about to start (and again with its chat, once that is open), so the topic can show that it is being worked on. */
  started?(input: { task: UpkeepTask; sessionId?: string }): void;
  /** Called when a task has ended and its edits have been checked: the host records the result (the confirmed date, what is still out of date). */
  finished(input: { folder: string; task: UpkeepTask; result: UpkeepResult }): Promise<void>;
  /** The line an upkeep agent ends its reply with, read back. */
  resultOf(reply: string): UpkeepResult | undefined;
}

/** How the knowledge was kept up after one merge: what a slice's Activity says of it. */
export interface UpkeepOutcome {
  /** Topics an agent checked against the merged code. */
  checked: number;
  /** Of those, how many it corrected. */
  updated: number;
  /** Of those, how many could not be checked, even when tried again. */
  failed: number;
  /** Knowledge files corrected with no AI: they pointed to files the merge renamed. */
  fixed: number;
}

/** The slice's Activity line for it ("Knowledge: 2 topics checked, 1 updated"), or nothing when there was nothing to keep up. */
export function upkeepLine(outcome: UpkeepOutcome): string | undefined {
  const parts = [
    outcome.checked ? `${outcome.checked} topic${outcome.checked === 1 ? '' : 's'} checked` : '',
    outcome.checked ? `${outcome.updated} updated` : '',
    outcome.fixed ? `${outcome.fixed} file${outcome.fixed === 1 ? '' : 's'} corrected for renamed paths` : '',
    outcome.failed ? `${outcome.failed} could not be checked` : '',
  ].filter(Boolean);
  return parts.length ? `Knowledge: ${parts.join(', ')}` : undefined;
}

export interface UpkeepDeps {
  journal: JournalStore;
  sessions: SessionManager;
  changes: Changes;
  worktrees: Worktrees | undefined;
  log: RuntimeLog;
  agents(): { name: string; runnerKind: string }[];
  host: UpkeepHost | undefined;
  /** A knowledge task changed files that are not knowledge: noted in Health (see SessionManagerDeps.guarded). */
  guarded?(sessionId: string): void;
  /**
   * The folder is a project of the new core: what a chat's own steps change in it is put back after each reply by
   * the folder's seal (core/seal.ts), and Relay's merges move it forward during any reply. There is no guard of
   * upkeep's own there: it would take a merge's files for the agent's and offer to undo them.
   */
  sealed?(folder: string): boolean;
  /** How long after a check failed it is tried once more (ten minutes when not given). */
  retryMs?: number;
}

/** A topic kept outside the folder the agent works in (in Relay's records): its AI tool is told it may work there too. */
function foldersOf(task: UpkeepTask): string[] | undefined {
  return isAbsolute(task.dir) ? [task.dir] : undefined;
}

/**
 * Knowledge keeps itself up to date (docs/plans/relay-core.md, decision 7): after a slice's work is merged, the topics
 * that cover the files it changed are checked against the merged code by an agent, each in a chat of its own, and
 * what is out of date is corrected. Nobody is asked: the topics are Relay's records, not the project. It never holds
 * a slice up (it starts once the merge is in), one check runs at a time in a project, and a check that fails is tried
 * once more later and then only logged. A topic can also be checked or researched by itself. Either way the agent is
 * held to the knowledge folder: anything else it changes is named, or put back.
 */
export class Upkeep {
  private readonly running = new Set<Promise<unknown>>();
  /** One check at a time in a project: what is under way there, and what waits behind it. */
  private readonly lines = new Map<string, Promise<unknown>>();
  private readonly retries = new Set<NodeJS.Timeout>();

  constructor(private readonly deps: UpkeepDeps) {}

  /** Resolves when no upkeep is under way. For tests and shutdown. */
  async quiet(): Promise<void> {
    while (this.running.size) {
      await Promise.all([...this.running]);
    }
  }

  /** (Nothing is kept up in a job's own copy any more: upkeep starts after the merge, and never holds one.) */
  async quietFor(_runId: string): Promise<void> {
    return undefined;
  }

  /** Stops what was to be tried again later. For shutdown. */
  stop(): void {
    this.retries.forEach((timer) => clearTimeout(timer));
    this.retries.clear();
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => this.running.delete(tracked));
    this.running.add(tracked);
    return tracked;
  }

  /** Runs `work` once nothing else of this project's upkeep is under way. */
  private inLine<T>(project: string, work: () => Promise<T>): Promise<T> {
    const before = this.lines.get(project) ?? Promise.resolve();
    const next = before.then(work, work);
    const held = next.catch(() => undefined).finally(() => this.lines.get(project) === held && this.lines.delete(project));
    this.lines.set(project, held);
    return next;
  }

  /**
   * A slice's work was merged into the project: the topics that cover what it changed are checked, one after
   * another, and corrected where they are out of date. Returns at once; `done` is told how it went, when there was
   * anything to keep up (the slice's Activity says it).
   */
  afterMerged(input: { project: string; changed: string[]; renames: { from: string; to: string }[]; done?(outcome: UpkeepOutcome): void }): void {
    const { host, log } = this.deps;
    if (!host || !input.changed.length) {
      return;
    }
    void this.track(
      this.inLine(input.project, async () => {
        const plan = await host.afterJob({ folder: input.project, changed: input.changed, renames: input.renames });
        log.info('upkeep.planned', { fixed: plan.fixed.length, tasks: plan.tasks.length });
        const outcome: UpkeepOutcome = { checked: 0, updated: 0, failed: 0, fixed: plan.fixed.length };
        const again: UpkeepTask[] = [];
        for (const task of plan.tasks) {
          const result = await this.check(task, input.project);
          if (result === 'failed') {
            again.push(task);
          } else {
            outcome.checked += 1;
            outcome.updated += result === 'updated' ? 1 : 0;
          }
        }
        if (!again.length) {
          input.done?.(outcome);
          return;
        }
        // A check that failed (its agent could not be started, or was cut off) is tried once more, later: never a card
        log.warn('upkeep.retry_later', { tasks: again.length });
        const timer = setTimeout(() => {
          this.retries.delete(timer);
          void this.track(
            this.inLine(input.project, async () => {
              for (const task of again) {
                const result = await this.check(task, input.project);
                if (result === 'failed') {
                  outcome.failed += 1;
                  log.warn('upkeep.gave_up', { topicKind: task.kind });
                } else {
                  outcome.checked += 1;
                  outcome.updated += result === 'updated' ? 1 : 0;
                }
              }
              input.done?.(outcome);
            }).catch(() => log.warn('upkeep.failed', {})),
          );
        }, this.deps.retryMs ?? 10 * 60_000);
        timer.unref?.();
        this.retries.add(timer);
      }).catch(() => log.warn('upkeep.failed', {})),
    );
  }

  /** One topic checked in a chat of its own, to its end: how it came out. */
  private async check(task: UpkeepTask, cwd: string): Promise<UpkeepResult> {
    const started = await this.begin(task, cwd);
    return started ? started.ended : 'failed';
  }

  /**
   * A topic checked or researched by itself, in a chat of its own in the project's folder. Returns
   * once the chat is open; the work carries on, behind any other upkeep of the project that is under way.
   */
  async startAlone(task: UpkeepTask, cwd: string): Promise<Session | undefined> {
    const started = await this.begin(task, cwd);
    if (started) {
      // (what is merged meanwhile waits for it: one check at a time in a project)
      void this.inLine(cwd, () => started.ended);
    }
    return started?.session;
  }

  /** Opens the chat of one piece of upkeep and gives it its task: the chat, and how it came out once it has ended. */
  private async begin(task: UpkeepTask, cwd: string): Promise<{ session: Session; ended: Promise<UpkeepResult> } | undefined> {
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
      return { session, ended: Promise.resolve('failed') };
    }
    const ended = this.track(
      (async (): Promise<UpkeepResult> => {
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
        const result: UpkeepResult = turn?.state === 'ended' ? (this.deps.host?.resultOf(this.lastReply(session.id)) ?? 'updated') : 'failed';
        await this.finish(cwd, task, result);
        // (its work is over: its AI tool is closed now, not left warm until the trim. Its chat and history stay)
        await sessions.close(session.id).catch(() => undefined);
        // A chat that ended cleanly is done (off "Your turn"); one that failed, or still asks the owner something, is left as it is, so it still shows
        if (result !== 'failed' && journal.openQuestions(session.id).length === 0) {
          journal.setDone(session.id, journal.core.clock.now());
        }
        return result;
      })().catch((): UpkeepResult => {
        this.deps.log.warn('upkeep.failed', { topic: task.topic });
        return 'failed';
      }),
    );
    return { session: journal.getSession(session.id) ?? session, ended };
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
    // (on the new core the seal is the guard: it puts back only what this chat's own steps named, never a merge's files)
    if (!before || this.deps.sealed?.(folder)) {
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

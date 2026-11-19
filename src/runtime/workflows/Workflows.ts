import type { Item, Session } from '../../shared/contracts/journal';
import type { Run } from '../../shared/contracts/orchestration';
import type { Checks } from '../checks/Checks';
import type { Orchestrator, TaskEvent } from '../orchestration/Orchestrator';
import type { ReviewLoop } from '../review/ReviewLoop';
import type { QuestionAnswer } from '../../shared/contracts/items';
import type { SessionManager } from '../sessions/SessionManager';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import { ok, refuse, type Outcome, type RuntimeLog } from '../store/StoreCore';

/** A workflow as its file describes it (`.relay/workflows/*.md`): named stages, run in order. */
export interface WorkflowDef {
  name: string;
  description?: string;
  /** Typed as /<command> in a chat. */
  command: string;
  stages: StageDef[];
}

export interface StageDef {
  name: string;
  agent: string;
  /** What lets the work move on: nothing, the user, a verdict in the reply, a command that must pass, or a yes before the stage starts. */
  gate: { kind: 'none' } | { kind: 'you' } | { kind: 'verdict' } | { kind: 'check'; command: string } | { kind: 'paid' } | { kind: 'confirm' };
  /** The stage a failed gate goes back to (default: this one). */
  onFail?: string;
  maxRounds: number;
  loop?: 'review' | 'signoff';
  critic?: string;
  check?: string;
  instructions: string;
}

interface Deps {
  store: OrchestrationStore;
  journal: JournalStore;
  orchestrator: Orchestrator;
  sessions: SessionManager;
  reviewLoop: ReviewLoop;
  checks: Checks;
  log: RuntimeLog;
  /** The folder a run works in (its own copy of the project, or the chat's folder). */
  folderOf(run: Run): string;
}

const firstLines = (text: string, lines = 6): string => text.trim().split('\n').slice(0, lines).join('\n');
const APPROVED = /\bVERDICT\s*:\s*APPROVED\b/i;

/**
 * Runs a workflow: its stages in order, each given to its agent as a task (or run as a build, check
 * and review), with the gate between stages deciding whether the work moves on, goes back, or
 * waits for the user. It returns at once; everything it does shows in the chat it was started
 * from, and the agent of that chat hears once, at the end.
 */
export class Workflows {
  private readonly running = new Set<Promise<void>>();
  private readonly asked = new Map<string, (optionId: string) => void>();

  constructor(private readonly deps: Deps) {
    deps.sessions.onRuntimeAnswer((_sessionId, question: Item, answer: QuestionAnswer) => {
      const resume = this.asked.get(question.itemId);
      if (resume) {
        this.asked.delete(question.itemId);
        resume('optionId' in answer ? answer.optionId : 'stop');
      }
    });
  }

  /** Settles when no workflow is under way (for tests and for a clean shutdown). */
  async quiet(): Promise<void> {
    while (this.running.size) {
      await Promise.all([...this.running]);
    }
  }

  private closing = false;

  /** The host is shutting down: nobody will answer the open cards, and what is under way is cut off, not finished. */
  cancelWaiting(): void {
    this.closing = true;
    for (const [id, resume] of [...this.asked]) {
      this.asked.delete(id);
      resume('stop');
    }
  }

  /** Starts a workflow from the chat `caller`, which becomes the chat in charge of its job. */
  start(caller: string, workflow: WorkflowDef, request: string): Outcome<{ runId: string; name: string }> {
    const { journal, orchestrator, store } = this.deps;
    const session = journal.getSession(caller);
    if (!session || session.parentSessionId) {
      return refuse('conflict', 'a workflow is started from a chat you started yourself');
    }
    if (!workflow.stages.length) {
      return refuse('conflict', `the workflow "${workflow.name}" has no stages`);
    }
    if (session.runner?.workflow) {
      return refuse('conflict', 'a workflow is already under way in this chat; wait for it, or stop it first');
    }
    const created = orchestrator.runCreate(caller, { objective: `${workflow.name}${request ? `: ${request}` : ''}` });
    if (!created.ok) {
      return created;
    }
    const run = store.getRun(created.value.runId as string) as Run;
    // What the user typed is shown as theirs, though no agent is sent it: the workflow takes it from here
    journal.upsertItem({ sessionId: caller, kind: 'user_message', payload: { text: `/${workflow.command}${request ? ` ${request}` : ''}` } });
    this.mark(caller, { command: workflow.command, name: workflow.name, runId: run.id, stage: workflow.stages[0].name });
    this.deps.log.info('workflow.started', { runId: run.id, stages: workflow.stages.length });
    const driving = this.drive(session, run, workflow, request)
      .catch(() => this.finish(session, run, workflow, 'failed', 'Something went wrong inside Relay while running it.', []))
      .finally(() => this.running.delete(driving));
    this.running.add(driving);
    return ok({ runId: run.id, name: workflow.name });
  }

  /**
   * After a restart: a workflow that was under way has nothing driving it any more. Its chat is told
   * so, plainly, and the mark is cleared so it can be started again.
   */
  recover(): void {
    for (const session of this.deps.journal.listSessions()) {
      const mark = session.runner?.workflow as { name?: string; command?: string; stage?: string } | undefined;
      if (mark) {
        this.mark(session.id, undefined);
        this.say(session.id, `The workflow "${mark.name ?? mark.command}" was cut off at the stage "${mark.stage ?? '?'}" when the window closed. Type /${mark.command ?? ''} again to start it over; what was already done is still in the files.`);
      }
    }
  }

  private mark(sessionId: string, workflow: Record<string, unknown> | undefined): void {
    const session = this.deps.journal.getSession(sessionId);
    if (session) {
      const { workflow: _gone, ...rest } = (session.runner ?? {}) as Record<string, unknown>;
      this.deps.journal.setRunnerInfo(sessionId, { runner: workflow ? { ...rest, workflow } : rest });
    }
  }

  private say(sessionId: string, text: string): void {
    this.deps.journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'workflow', text } });
  }

  /** Asks the user in the workflow's chat; resolves with the option they chose ('stop' when nobody can answer). */
  private ask(sessionId: string, title: string, options: { id: string; label: string }[]): Promise<string> {
    return new Promise((resolve) => {
      const asked = this.deps.sessions.askUser(sessionId, { title, options, context: { workflow: true } });
      if (!asked.ok) {
        return resolve('stop');
      }
      this.asked.set(asked.value.itemId, resolve);
    });
  }

  private async drive(session: Session, run: Run, workflow: WorkflowDef, request: string): Promise<void> {
    const { orchestrator, reviewLoop, checks, store } = this.deps;
    const done: { stage: string; summary: string }[] = [];
    const rounds = new Map<string, number>();
    let findings = '';
    let index = 0;
    while (index < workflow.stages.length) {
      const stage = workflow.stages[index];
      this.mark(session.id, { command: workflow.command, name: workflow.name, runId: run.id, stage: stage.name });
      // A stage that spends money or cannot be undone asks before it starts
      if (stage.gate.kind === 'confirm' || stage.gate.kind === 'paid') {
        const go = await this.ask(session.id, `${workflow.name}: the next stage is "${stage.name}"${stage.gate.kind === 'paid' ? ', which may cost money' : ''}. Go ahead?\n\n${firstLines(stage.instructions, 4)}`, [
          { id: 'go', label: 'Go ahead' },
          { id: 'stop', label: 'Stop here' },
        ]);
        if (go !== 'go') {
          return this.finish(session, run, workflow, 'stopped', `Stopped before "${stage.name}".`, done);
        }
      }
      const round = (rounds.get(stage.name) ?? 0) + 1;
      rounds.set(stage.name, round);
      const spec = [
        `This is the stage "${stage.name}" of the workflow "${workflow.name}".`,
        request ? `What was asked for:\n\n${request}` : '',
        stage.instructions,
        done.length ? `What the earlier stages reported:\n\n${done.map((entry) => `${entry.stage}:\n${entry.summary}`).join('\n\n')}` : '',
        findings ? `This stage is being done again. What must change:\n\n${findings}` : '',
        stage.gate.kind === 'verdict' ? 'End the summary of your report with a line that says "VERDICT: APPROVED" when the work passes, or "VERDICT: CHANGES NEEDED" with what must change when it does not.' : '',
        'Report with report_done when the stage is done.',
      ]
        .filter(Boolean)
        .join('\n\n');
      findings = '';
      let summary = '';
      let passed = true;
      if (stage.loop === 'review') {
        // A build, check and review of its own: Relay runs the tests and the reviewers, round after round
        const started = reviewLoop.start(session.id, { runId: run.id, title: `${workflow.name}: ${stage.name}`, spec, builder: stage.agent, reviewers: [{ agent: stage.critic ?? 'Reviewer' }], maxRounds: stage.maxRounds, check: stage.check && !/^(auto|none)$/i.test(stage.check) ? stage.check : undefined, silent: true });
        if (!started.ok) {
          return this.finish(session, run, workflow, 'failed', `The stage "${stage.name}" could not be started: ${started.detail}`, done);
        }
        const loop = await reviewLoop.whenEnded(started.value.loopId as string);
        passed = loop?.state === 'approved';
        summary = passed ? `Built, tested and approved${(loop?.round ?? 1) > 1 ? ` on try ${loop?.round}` : ''}.` : `Not approved after ${loop?.round ?? 1} ${loop?.round === 1 ? 'try' : 'tries'} (${(loop?.endedReason ?? loop?.state ?? 'ended').replace(/_/g, ' ')}).`;
      } else {
        const started = orchestrator.startTask(run, { title: `${workflow.name}: ${stage.name}`, spec, role: 'other', agent: stage.agent });
        if (!started.ok) {
          return this.finish(session, run, workflow, 'failed', `The stage "${stage.name}" could not be given to ${stage.agent}: ${started.detail}`, done);
        }
        const event: TaskEvent = await started.value.ended;
        if (event.kind !== 'reported') {
          return this.finish(session, run, workflow, 'failed', `${stage.agent} did not finish the stage "${stage.name}" (${event.reason.replace(/_/g, ' ')}).`, done);
        }
        summary = event.summary;
        if (stage.gate.kind === 'verdict') {
          passed = event.verdict === 'approved' || (event.verdict === undefined && APPROVED.test(summary));
        } else if (stage.gate.kind === 'check') {
          const checked = await checks.run({ runId: run.id, cwd: this.deps.folderOf(store.getRun(run.id) as Run), askSessionId: session.id, command: stage.gate.command });
          passed = checked.kind === 'ran' ? checked.check.state === 'passed' : checked.kind === 'none';
          if (!passed) {
            summary = `${summary}\n\nThe check \`${stage.gate.command}\` ${checked.kind === 'ran' ? `failed:\n\n${checked.tail.slice(-1500)}` : 'was not allowed to run.'}`;
          }
        }
      }
      if (stage.gate.kind === 'you' && passed) {
        const answer = await this.ask(session.id, `${workflow.name}: "${stage.name}" is done.\n\n${firstLines(summary, 12)}\n\nCarry on?`, [
          { id: 'go', label: index === workflow.stages.length - 1 ? 'Accept' : 'Carry on' },
          { id: 'again', label: 'Do it again' },
          { id: 'stop', label: 'Stop here' },
        ]);
        if (answer === 'stop') {
          return this.finish(session, run, workflow, 'stopped', `Stopped after "${stage.name}".`, [...done, { stage: stage.name, summary }]);
        }
        if (answer === 'again') {
          findings = 'The user asked for this stage to be done again.';
          continue;
        }
      }
      if (!passed) {
        // The gate did not pass: back to the stage it names (or this one), until its tries run out; then the user decides
        if (round >= Math.max(1, stage.maxRounds)) {
          const answer = await this.ask(session.id, `${workflow.name}: "${stage.name}" has not passed after ${round} ${round === 1 ? 'try' : 'tries'}.\n\n${firstLines(summary, 12)}\n\nWhat now?`, [
            { id: 'again', label: 'Try again' },
            { id: 'go', label: 'Carry on anyway' },
            { id: 'stop', label: 'Stop here' },
          ]);
          if (answer === 'stop') {
            return this.finish(session, run, workflow, 'stopped', `Stopped at "${stage.name}", which did not pass.`, [...done, { stage: stage.name, summary }]);
          }
          if (answer === 'go') {
            done.push({ stage: stage.name, summary: `${summary}\n\n(Did not pass; the user chose to carry on.)` });
            index++;
            continue;
          }
          rounds.set(stage.name, 0);
        }
        findings = summary;
        const back = stage.onFail ? workflow.stages.findIndex((candidate) => candidate.name.toLowerCase() === stage.onFail?.toLowerCase()) : index;
        index = back >= 0 ? back : index;
        continue;
      }
      done.push({ stage: stage.name, summary });
      index++;
    }
    return this.finish(session, run, workflow, 'finished', '', done);
  }

  private finish(session: Session, run: Run, workflow: WorkflowDef, state: 'finished' | 'stopped' | 'failed', why: string, done: { stage: string; summary: string }[]): void {
    // Cut off by the window closing: it did not fail or stop. Its mark stays, so its chat is told when Relay is back.
    if (this.closing) {
      return;
    }
    this.mark(session.id, undefined);
    this.deps.log.info('workflow.ended', { runId: run.id, state, stages: done.length });
    const current = this.deps.store.getRun(run.id);
    if (!current || current.state !== 'active') {
      return;
    }
    // The agent in charge hears once, with what each stage reported, and tells the user how it went
    this.deps.orchestrator.notifyCoordinator(current, session.id, {
      subject: `Workflow ${state === 'finished' ? 'finished' : state}: ${workflow.name}`,
      body: [why, done.length ? `Stages done:\n\n${done.map((entry) => `${entry.stage}:\n${firstLines(entry.summary, 20)}`).join('\n\n')}` : 'No stage was completed.', 'Tell the user briefly how it went and what, if anything, is left for them. Do not start the work again. Then close the run with run_finish.'].filter(Boolean).join('\n\n'),
      payload: { workflow: workflow.command, state },
    });
  }
}

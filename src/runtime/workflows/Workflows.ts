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
  /** The workflows a chat in a folder can start: needed again to carry one on after a restart. */
  workflowsFor(cwd: string | null): WorkflowDef[];
  /** Marks a spec as agreed, as it stands (`loop: signoff`). Returns what went wrong, if anything. */
  agreeSpec?(input: { root: string; specPath: string }): string | undefined;
}

/**
 * Where a workflow has got to. Saved in its chat at every step (ids, names and what the stages
 * reported), so a restart can carry it on from the stage it was in and not from the beginning.
 */
interface Progress {
  command: string;
  name: string;
  request: string;
  runId: string;
  index: number;
  /** The stage's name, for saying where it is. */
  stage: string;
  rounds: Record<string, number>;
  done: { stage: string; summary: string }[];
  findings: string;
  /** The work it is waiting on right now, and which part of the stage that is. */
  waiting?: { kind: 'task' | 'loop'; id: string; part: string };
  /** A sign-off stage's own steps: the spec it drafted, and what the reviewer objected to. */
  signoff?: { specPath?: string; objections?: string; revised?: boolean; approved?: boolean };
  /** The stage's work is done and this is how it came out; only its gate is left. */
  after?: { summary: string; passed: boolean };
}

const firstLines = (text: string, lines = 6): string => text.trim().split('\n').slice(0, lines).join('\n');
const APPROVED = /\bVERDICT\s*:\s*APPROVED\b/i;
const SPEC_PATH = /^\s*SPEC\s*:\s*`?([^\s`]+\.md)`?\s*$/im;

/**
 * Runs a workflow: its stages in order, each given to its agent as a task (or run as a build, check
 * and review, or as a spec sign-off), with the gate between stages deciding whether the work moves
 * on, goes back, or waits for the user. It returns at once; everything it does shows in the chat it
 * was started from, and the agent of that chat hears once, at the end. It is carried on after a
 * restart from the stage it was in.
 */
export class Workflows {
  private readonly running = new Set<Promise<void>>();
  private readonly asked = new Map<string, (optionId: string) => void>();
  private closing = false;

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

  /** Whether a workflow waits on the answer to this card now (resumed workflows ask again). */
  waitsOn(itemId: string): boolean {
    return this.asked.has(itemId);
  }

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
    const progress: Progress = { command: workflow.command, name: workflow.name, request, runId: run.id, index: 0, stage: workflow.stages[0].name, rounds: {}, done: [], findings: '' };
    this.save(caller, progress);
    this.deps.log.info('workflow.started', { runId: run.id, stages: workflow.stages.length });
    this.go(session, run, workflow, progress);
    return ok({ runId: run.id, name: workflow.name });
  }

  private go(session: Session, run: Run, workflow: WorkflowDef, progress: Progress): void {
    const driving = this.drive(session, run, workflow, progress)
      .catch(() => this.finish(session, run, workflow, 'failed', 'Something went wrong inside Relay while running it.', progress.done))
      .finally(() => this.running.delete(driving));
    this.running.add(driving);
  }

  /**
   * After a restart, before the chats that were cut off are continued: each workflow that was under
   * way is carried on from the stage it was in. It waits again on the task or the build it had
   * started, and asks again what it had asked. `carryOn` false (the setting is off), or a workflow
   * whose file or job is gone: its chat is told it was cut off, and it can be started again.
   */
  resume(carryOn: boolean): void {
    this.closing = false;
    for (const session of this.deps.journal.listSessions()) {
      const progress = session.runner?.workflow as Progress | undefined;
      if (!progress) {
        continue;
      }
      const workflow = this.deps.workflowsFor(session.cwd).find((candidate) => candidate.command === progress.command);
      const run = this.deps.store.getRun(progress.runId);
      // (a card left open by the workflow can no longer be answered: it is asked again where that is needed)
      for (const card of this.deps.journal.openQuestions(session.id).filter((item) => item.payload.workflow === true)) {
        this.deps.journal.upsertItem({ sessionId: session.id, itemId: card.itemId, kind: 'question', mode: 'merge', payload: { state: 'cancelled' } });
      }
      if (!carryOn || !workflow || !run || run.state !== 'active' || !workflow.stages[progress.index]) {
        this.save(session.id, undefined);
        this.say(session.id, `The workflow "${progress.name ?? progress.command}" was cut off at the stage "${progress.stage ?? '?'}" when the window closed. Type /${progress.command ?? ''} again to start it over; what was already done is still in the files.`);
        continue;
      }
      this.say(session.id, `The workflow "${progress.name}" was cut off when the window closed. Relay is carrying it on from the stage "${progress.stage}".`);
      this.deps.log.info('workflow.resumed', { runId: run.id, stage: progress.index });
      this.go(session, run, workflow, progress);
    }
  }

  private save(sessionId: string, workflow: Progress | undefined): void {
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
      if (this.closing) {
        return resolve('stop');
      }
      const asked = this.deps.sessions.askUser(sessionId, { title, options, context: { workflow: true } });
      if (!asked.ok) {
        return resolve('stop');
      }
      this.asked.set(asked.value.itemId, resolve);
    });
  }

  /** How a task the workflow was waiting on stands, when it came to rest while nothing was watching. */
  private settled(taskId: string): TaskEvent | undefined {
    const task = this.deps.store.getTask(taskId);
    const dispatch = this.deps.store.listDispatches(taskId).at(-1);
    if (!task || !dispatch) {
      return { kind: 'ended', reason: 'lost' };
    }
    if (task.state === 'completed' && dispatch.sessionId) {
      const verdict = task.result?.verdict === 'approved' || task.result?.verdict === 'changes_needed' ? task.result.verdict : undefined;
      return { kind: 'reported', outcome: 'succeeded', summary: String(task.result?.summary ?? ''), files: [], verdict, dispatchId: dispatch.id, sessionId: dispatch.sessionId };
    }
    if (task.state === 'failed') {
      return { kind: 'ended', reason: String(task.result?.reason ?? 'failed') };
    }
    // Its last go came to rest without a report (stopped, failed or abandoned): nobody will ever say more about it
    return ['stopped', 'failed', 'abandoned', 'stop_unknown'].includes(dispatch.state) ? { kind: 'ended', reason: dispatch.state } : undefined;
  }

  /**
   * One task of a stage, given to an agent, and its end. `part` names which part of the stage it
   * is, so that after a restart the task already under way is waited on again and not given twice.
   */
  private async task(session: Session, run: Run, progress: Progress, part: string, input: { title: string; spec: string; agent: string; role?: 'review' | 'other'; lookOnly?: boolean }): Promise<TaskEvent> {
    let ended: Promise<TaskEvent>;
    if (progress.waiting?.kind === 'task' && progress.waiting.part === part) {
      const rested = this.settled(progress.waiting.id);
      ended = rested ? Promise.resolve(rested) : this.deps.orchestrator.observe(progress.waiting.id);
    } else {
      // (a workflow's stage only looks and reports, in the project's own folder: a change to the project is a slice (stage 2))
      const started = this.deps.orchestrator.startTask(run, { title: input.title, spec: input.spec, role: input.role ?? 'other', agent: input.agent, lookOnly: true });
      if (!started.ok) {
        return { kind: 'ended', reason: `not started: ${started.detail}` };
      }
      progress.waiting = { kind: 'task', id: started.value.taskId, part };
      this.save(session.id, progress);
      ended = started.value.ended;
    }
    // (it stays the thing waited on until what comes of it is saved: a restart in between reads its
    // report again, and does not give the work to anyone a second time)
    return ended;
  }

  /**
   * A stage that agrees a spec (`loop: signoff`): its agent drafts the spec into the project's
   * .relay folder, a reviewer that did not write it objects once, the agent revises it once, and
   * what is still open is the user's to decide. Agreed, Relay marks it so, as it stands.
   */
  private async signoff(session: Session, run: Run, workflow: WorkflowDef, stage: StageDef, progress: Progress, spec: string): Promise<{ summary: string; passed: boolean } | 'stop'> {
    const critic = stage.critic ?? 'Reviewer';
    const state = (progress.signoff ??= {});
    const title = `${workflow.name}: ${stage.name}`;
    if (!state.specPath) {
      const drafted = await this.task(session, run, progress, 'draft', { title, agent: stage.agent, spec: [spec, 'Write the spec as one markdown file inside the project\'s .relay folder (for example .relay/specs/<short-name>.md), with a "## Acceptance" list of checkable items ("- [ ] ...") that say what done means. End the summary of your report with a line that gives its path from the project\'s top folder, exactly like this: SPEC: .relay/specs/<short-name>.md'].join('\n\n') });
      if (this.closing) {
        return 'stop';
      }
      const found = drafted.kind === 'reported' && drafted.outcome === 'succeeded' ? SPEC_PATH.exec(drafted.summary)?.[1] : undefined;
      if (!found) {
        return { summary: drafted.kind === 'reported' ? `${stage.agent} did not say where it wrote the spec (a line "SPEC: <path>").\n\n${drafted.summary}` : `${stage.agent} did not finish drafting the spec (${drafted.reason}).`, passed: false };
      }
      state.specPath = found;
      this.save(session.id, progress);
    }
    const review = async (part: string) =>
      this.task(session, run, progress, part, {
        title: `Sign off: ${state.specPath}`,
        agent: critic,
        role: 'review',
        lookOnly: true,
        spec: [`Read the spec at ${state.specPath} and decide whether it is ready to build from: clear scope, testable acceptance items, nothing missing that a builder would have to guess. Do not change any file.`, request(progress), 'Report with report_done and a verdict: "approved", or "changes_needed" with what must change, as a short list, in your summary.'].filter(Boolean).join('\n\n'),
      });
    if (state.approved === undefined && !state.objections) {
      const first = await review('critic');
      if (this.closing) {
        return 'stop';
      }
      if (first.kind === 'reported' && first.outcome === 'succeeded' && first.verdict === 'approved') {
        state.approved = true;
      } else {
        state.objections = first.kind === 'reported' ? first.summary : `${critic} gave no verdict (${first.reason}).`;
      }
      this.save(session.id, progress);
    }
    if (!state.approved && !state.revised) {
      // One revision: the objections go back to the agent that wrote it
      await this.task(session, run, progress, 'revise', { title: `${title}: revise`, agent: stage.agent, spec: [`${critic} read the spec at ${state.specPath} and asks for changes. Revise the spec to settle them; keep its path. Where you disagree with one, say why in your report.`, state.objections ?? ''].join('\n\n') });
      if (this.closing) {
        return 'stop';
      }
      state.revised = true;
      this.save(session.id, progress);
    }
    if (!state.approved) {
      // What is still open after one revision is the user's to decide
      const answer = await this.ask(session.id, `${workflow.name}: the spec at ${state.specPath} was revised once after ${critic} asked for changes:\n\n${firstLines(state.objections ?? '', 14)}\n\nAgree it as it stands now?`, [
        { id: 'go', label: 'Agree it' },
        { id: 'again', label: 'Send it back again' },
        { id: 'stop', label: 'Stop here' },
      ]);
      if (this.closing || answer === 'stop') {
        return 'stop';
      }
      if (answer === 'again') {
        return { summary: `The user sent the spec at ${state.specPath} back.\n\n${state.objections ?? ''}`, passed: false };
      }
    }
    const problem = this.deps.agreeSpec?.({ root: this.deps.folderOf(this.deps.store.getRun(run.id) as Run), specPath: state.specPath });
    return problem ? { summary: `The spec at ${state.specPath} could not be marked as agreed: ${problem}`, passed: false } : { summary: `The spec at ${state.specPath} is agreed${state.objections ? `, after one revision (${critic} had asked for changes)` : ` (${critic} approved it as drafted)`}.\n\nSPEC: ${state.specPath}`, passed: true };
  }

  private async drive(session: Session, run: Run, workflow: WorkflowDef, progress: Progress): Promise<void> {
    const { reviewLoop, checks, store } = this.deps;
    while (progress.index < workflow.stages.length) {
      if (this.closing) {
        return;
      }
      const stage = workflow.stages[progress.index];
      progress.stage = stage.name;
      this.save(session.id, progress);
      let work = progress.after;
      if (!work) {
        const fresh = !progress.waiting && !progress.signoff;
        // A stage that spends money or cannot be undone asks before it starts
        if (fresh && (stage.gate.kind === 'confirm' || stage.gate.kind === 'paid')) {
          const go = await this.ask(session.id, `${workflow.name}: the next stage is "${stage.name}"${stage.gate.kind === 'paid' ? ', which may cost money' : ''}. Go ahead?\n\n${firstLines(stage.instructions, 4)}`, [
            { id: 'go', label: 'Go ahead' },
            { id: 'stop', label: 'Stop here' },
          ]);
          if (go !== 'go') {
            return this.finish(session, run, workflow, 'stopped', `Stopped before "${stage.name}".`, progress.done);
          }
        }
        if (fresh) {
          progress.rounds[stage.name] = (progress.rounds[stage.name] ?? 0) + 1;
        }
        const spec = [
          `This is the stage "${stage.name}" of the workflow "${workflow.name}".`,
          request(progress),
          stage.instructions,
          progress.done.length ? `What the earlier stages reported:\n\n${progress.done.map((entry) => `${entry.stage}:\n${entry.summary}`).join('\n\n')}` : '',
          progress.findings ? `This stage is being done again. What must change:\n\n${progress.findings}` : '',
          stage.gate.kind === 'verdict' ? 'End the summary of your report with a line that says "VERDICT: APPROVED" when the work passes, or "VERDICT: CHANGES NEEDED" with what must change when it does not.' : '',
          'Report with report_done when the stage is done.',
        ]
          .filter(Boolean)
          .join('\n\n');
        if (stage.loop === 'signoff') {
          const agreed = await this.signoff(session, run, workflow, stage, progress, spec);
          if (this.closing) {
            return;
          }
          if (agreed === 'stop') {
            return this.finish(session, run, workflow, 'stopped', `Stopped at "${stage.name}".`, progress.done);
          }
          work = agreed;
        } else if (stage.loop === 'review') {
          // A build, check and review of its own: Relay runs the tests and the reviewers, round after round
          let loopId = progress.waiting?.kind === 'loop' ? progress.waiting.id : undefined;
          if (!loopId) {
            const started = reviewLoop.start(session.id, { runId: run.id, title: `${workflow.name}: ${stage.name}`, spec, builder: stage.agent, reviewers: [{ agent: stage.critic ?? 'Reviewer' }], maxRounds: stage.maxRounds, check: stage.check && !/^(auto|none)$/i.test(stage.check) ? stage.check : undefined, silent: true });
            if (!started.ok) {
              return this.finish(session, run, workflow, 'failed', `The stage "${stage.name}" could not be started: ${started.detail}`, progress.done);
            }
            loopId = started.value.loopId as string;
            progress.waiting = { kind: 'loop', id: loopId, part: 'loop' };
            this.save(session.id, progress);
          }
          const loop = await reviewLoop.whenEnded(loopId);
          if (this.closing) {
            return;
          }
          const passed = loop?.state === 'approved';
          work = { passed, summary: passed ? `Built, tested and approved${(loop?.round ?? 1) > 1 ? ` on try ${loop?.round}` : ''}.` : `Not approved after ${loop?.round ?? 1} ${loop?.round === 1 ? 'try' : 'tries'} (${(loop?.endedReason ?? loop?.state ?? 'ended').replace(/_/g, ' ')}).` };
        } else {
          const event = await this.task(session, run, progress, 'work', { title: `${workflow.name}: ${stage.name}`, spec, agent: stage.agent });
          if (this.closing) {
            return;
          }
          if (event.kind !== 'reported') {
            return this.finish(session, run, workflow, 'failed', `${stage.agent} did not finish the stage "${stage.name}" (${event.reason.replace(/_/g, ' ')}).`, progress.done);
          }
          let summary = event.summary;
          // An agent that reports it could not do the stage has not passed it, whatever the gate
          let passed = event.outcome === 'succeeded';
          if (!passed) {
            summary = `${stage.agent} reported that it could not do this stage.\n\n${summary}`;
          } else if (stage.gate.kind === 'verdict') {
            passed = event.verdict === 'approved' || (event.verdict === undefined && APPROVED.test(summary));
          } else if (stage.gate.kind === 'check') {
            const checked = await checks.run({ runId: run.id, cwd: this.deps.folderOf(store.getRun(run.id) as Run), askSessionId: session.id, command: stage.gate.command, find: false });
            if (this.closing) {
              return;
            }
            passed = checked.kind === 'ran' ? checked.check.state === 'passed' : checked.kind === 'none';
            if (!passed) {
              summary = `${summary}\n\nThe check \`${stage.gate.command}\` ${checked.kind === 'ran' ? `failed:\n\n${checked.tail.slice(-1500)}` : 'was not allowed to run.'}`;
            }
          }
          work = { summary, passed };
        }
        // The stage's work is done: saved, so a restart from here only asks its gate again
        progress.waiting = undefined;
        progress.signoff = undefined;
        progress.findings = '';
        progress.after = work;
        this.save(session.id, progress);
      }
      const { summary, passed } = work;
      const round = progress.rounds[stage.name] ?? 1;
      const again = (why: string, to = progress.index) => {
        progress.after = undefined;
        progress.findings = why;
        // (the stages from there on are done again: what they reported before no longer stands)
        const redone = new Set(workflow.stages.slice(to).map((entry) => entry.name));
        progress.done = progress.done.filter((entry) => !redone.has(entry.stage));
        progress.index = to;
        this.save(session.id, progress);
      };
      if (stage.gate.kind === 'you' && passed) {
        const answer = await this.ask(session.id, `${workflow.name}: "${stage.name}" is done.\n\n${firstLines(summary, 12)}\n\nCarry on?`, [
          { id: 'go', label: progress.index === workflow.stages.length - 1 ? 'Accept' : 'Carry on' },
          { id: 'again', label: 'Do it again' },
          { id: 'stop', label: 'Stop here' },
        ]);
        if (this.closing) {
          return;
        }
        if (answer === 'stop') {
          return this.finish(session, run, workflow, 'stopped', `Stopped after "${stage.name}".`, [...progress.done, { stage: stage.name, summary }]);
        }
        if (answer === 'again') {
          again('The user asked for this stage to be done again.');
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
          if (this.closing) {
            return;
          }
          if (answer === 'stop') {
            return this.finish(session, run, workflow, 'stopped', `Stopped at "${stage.name}", which did not pass.`, [...progress.done, { stage: stage.name, summary }]);
          }
          if (answer === 'go') {
            progress.done.push({ stage: stage.name, summary: `${summary}\n\n(Did not pass; the user chose to carry on.)` });
            progress.after = undefined;
            progress.index++;
            this.save(session.id, progress);
            continue;
          }
          progress.rounds[stage.name] = 0;
        }
        const back = stage.onFail ? workflow.stages.findIndex((candidate) => candidate.name.toLowerCase() === stage.onFail?.toLowerCase()) : progress.index;
        again(summary, back >= 0 ? back : progress.index);
        continue;
      }
      progress.done.push({ stage: stage.name, summary });
      progress.after = undefined;
      // (its tries are counted afresh if a later stage sends the work back here)
      delete progress.rounds[stage.name];
      progress.index++;
      this.save(session.id, progress);
    }
    return this.finish(session, run, workflow, 'finished', '', progress.done);
  }

  private finish(session: Session, run: Run, workflow: WorkflowDef, state: 'finished' | 'stopped' | 'failed', why: string, done: { stage: string; summary: string }[]): void {
    // Cut off by the window closing: it did not fail or stop. Its progress stays saved, so it is carried on when Relay is back.
    if (this.closing) {
      return;
    }
    this.save(session.id, undefined);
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

const request = (progress: Progress): string => (progress.request ? `What was asked for:\n\n${progress.request}` : '');

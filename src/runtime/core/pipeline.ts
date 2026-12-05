import * as fs from 'node:fs';
import type { Session } from '../../shared/contracts/journal';
import type { Run, Task } from '../../shared/contracts/orchestration';
import type { AgentInfo } from '../../shared/contracts/runtimeApi';
import type { SliceRecord } from '../../shared/contracts/slices';
import type { Worktree } from '../../shared/contracts/worktrees';
import type { Changes } from '../changes/Changes';
import type { Checks } from '../checks/Checks';
import { oversized, rulesOf, sizeBrief } from '../checks/fileSizes';
import type { GitRunner } from '../git/Git';
import type { Orchestrator, ReportedProof } from '../orchestration/Orchestrator';
import { recordPath } from '../records';
import { higherTier, riskOf, type RiskRules, type Tier } from '../review/risk';
import { reviewersFor, SECOND_OPINION } from '../review/verdict';
import { cutOffByUsage } from '../sessions/limits';
import type { SessionManager, SessionRoute } from '../sessions/SessionManager';
import type { RunnerOption } from '../runners/RunnerAdapter';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import { ok, refuse, type Outcome, type RuntimeLog, type StoreCore } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import type { NewCore } from './NewCore';
import { afterChanges, afterNoChange, afterTestsFailed, approvedOf, checkQuestion, findingsOf, flakyNote, gaveWayOf, isWait, lastFindingsOf, goOf, heldOf, LIMITS, nextAsk, noVerdictIs, openSteps, outcomeOf, planOf, restartsOf, seatKey, SliceLog, stateOf, triesOf, type BuildReason, type CoreFinding, type CoreVerdict, type LogData, type LogEvent, type LogKind, type Seat } from './sliceLog';
import type { TestSlots } from './testSlots';

export interface PipelineInput {
  runId: string;
  title: string;
  /** The whole build task. */
  spec: string;
  builder: string;
  reviewers: { agent: string }[];
  lanes?: string[];
  specPath: string;
}

export interface PipelineDeps {
  core: StoreCore;
  store: OrchestrationStore;
  journal: JournalStore;
  orchestrator: Orchestrator;
  sessions: SessionManager;
  checks: Checks;
  changes: Changes;
  git: GitRunner;
  worktrees: Worktrees | undefined;
  newCore: NewCore;
  log: RuntimeLog;
  agents(): AgentInfo[];
  /** The slice's record (what today's screens read), by its id and by its job. */
  slice(sliceId: string): SliceRecord | undefined;
  /** Makes sure the job's slice has its record, and returns it. */
  attach(run: Run): SliceRecord | undefined;
  /** Brings the records' `state` column in step with the event list (see `shownAs`). */
  sync(): void;
  /**
   * The merge of stage 1 (`Runtime.land`, which is `landCore` for these projects). In a project that opens pull
   * requests instead of merging (decision 6) its work is put up as one, once: `pr_open` while that is open,
   * `pr_closed` when it was closed without being merged; merged on the remote, the folder is brought up to date from
   * there and it is `added` like any merge.
   */
  land(runId: string): Promise<{ state: string; files: string[]; text: string; tried?: { agent: string; said: string }[]; number?: number | null; url?: string | null; /** It let go of the merge lock: its merged result failed twice, or a clash needs its builder. It goes back to its own copy (`giveWay`). */ gaveWay?: 'tests' | 'clash' }>;
  /** The app-wide test slots (`TestSlots`): every run of the project's tests Relay makes takes one. Without it, runs are not held back. */
  testSlots?: TestSlots;
  /** A job's slice as a line names it ("M2 11"), for what another run waiting on its tests says. */
  nameOf?(runId: string): string | undefined;
  /** What Relay did in the project folder by itself for a job's merge, since a time: outside changes committed, the folder put right. One sentence each. */
  folderNotes?(runId: string, since: number): string[];
  /** Whether a chat is still stopped by a usage limit with nothing else to run on (the one rule, `stoppedByLimit`). */
  usageOut?(sessionId: string): boolean;
  /** What it does now, kept on its record for the done card. */
  saidDoesNow(sliceId: string, text: string): void;
  /** It was put back to Planned: its record no longer stands for a build (it reads as Planned until it is built again). */
  putBack?(sliceId: string): void;
  tiered(runId: string, tier: Tier): void;
  /** What the slice's plan says of it. */
  planOf?(cwd: string, specPath: string): { title?: string; outcome?: string } | undefined;
  riskRules?(project: string): RiskRules;
  requiredReviewersFor?(files: string[], folder: string): { agent: string; reason: string }[];
  /** Where a new chat for an agent runs (the existing routing): asked with `step: 'fix'` for the small fixes after an approval, which only the Fast tier answers. */
  routeFor?(agentName: string, need: { step?: 'build' | 'fix' }): SessionRoute | undefined;
  /** What an agent runs on next when it is out of allowance (the existing routing). */
  fallbackFor?(session: Session, tried?: { runner: string; model?: string }[]): (SessionRoute & { from?: { runner: string; model?: string } }) | undefined;
  /** How often every unfinished slice is looked at again as a safety net, how long an agent may sit idle on its step, how long before something blocked is tried again. */
  timing?: { tickMs?: number; staleMs?: number; retryMs?: number; /** How long an agent's question to Lead may go unanswered, with Lead's chat at rest, before Relay answers in its place. */ answerMs?: number; /** How long an agent may be in the middle of a reply with nothing written in its chat before Relay stops the reply and gives the step again. */ silentMs?: number };
}

/** A crash, as a test injects one: thrown at a named point of a step, as if Relay had died there. */
export class Crash extends Error {}

/** Everything `once` needs of a slice, read fresh each time. */
interface At {
  sliceId: string;
  events: LogEvent[];
  record: SliceRecord;
  run: Run;
  begun: LogEvent<'begun'>;
  project: string;
  copy: Worktree | undefined;
}

/**
 * The life of a slice of a project on the new core (docs/plans/relay-core.md, rule 3): Planned → Building → Testing →
 * Checking → Merged, and no other state. It is Relay's code that moves a slice, from what Relay measures: whether
 * the copy changed, an exit code, one verdict field. Agents only produce content; nothing an agent words wrongly can
 * fail a slice.
 *
 * The machine is one function, `advance`: it reads the slice's event list (`SliceLog`) and the world as it is (is
 * there a copy, did the task end, what is the copy's fingerprint, is it merged), does the next thing, and writes what
 * happened to the list. It keeps nothing else: called again after a crash at any point, it finds what was done and
 * does the next thing, so every step can be run again safely. It is called when a build begins, whenever an agent's
 * turn, a test run or a merge ends, when a baseline changes, at every start for each slice not merged, and every
 * minute as a safety net. Two advances of one slice never run at once.
 *
 * Nothing here asks the owner anything, but the one plain question a slice ends with when Relay has nothing left to
 * try (rule 5). Everything else is a line in the slice's Activity.
 */
export class Pipeline {
  readonly log: SliceLog;
  private readonly advancing = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private readonly pokes = new Map<string, ReturnType<typeof setTimeout>>();
  /** When an agent was first seen sitting idle on its step, and when something blocked was last tried (this run of Relay only). */
  private readonly idleSince = new Map<string, number>();
  private readonly triedAt = new Map<string, number>();
  /** Since when an agent's question to Lead has been waiting with Lead's chat at rest (this run of Relay only). */
  private readonly askedSince = new Map<string, number>();
  /** For an agent in the middle of a reply: what was newest in its chat when it was last looked at, and since when that has not changed (this run of Relay only). */
  private readonly quietSince = new Map<string, { mark: string; since: number }>();
  /** Routes already tried per step/round (`sliceId:build` or `sliceId:review:round:key`) so exhausted fallbacks do not ping-pong. */
  private readonly triedRoutes = new Map<string, { runner: string; model?: string }[]>();
  /** Specific turn id created for each `replan:asked` event (`sliceId:seq`), so `replanning()` tracks that turn rather than any later turn. */
  private readonly replanTurns = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopListening: (() => void)[] = [];
  private stopped = true;
  /** For tests: says whether Relay "dies" at a named point of a step. */
  crashAt: ((point: string, sliceId: string) => boolean) | undefined;

  constructor(private readonly deps: PipelineDeps) {
    this.log = new SliceLog(deps.core);
  }

  // ---- When it runs --------------------------------------------------------------------------------

  /** Engine start: every slice not merged is looked at, and from now on whenever something of its job changes. */
  start(): void {
    this.stopped = false;
    const { core, sessions, store, orchestrator } = this.deps;
    this.stopListening.push(
      core.onChange((event) => {
        if (event.table === 'baselines') {
          for (const sliceId of this.log.unfinished()) {
            this.poke(sliceId);
          }
        } else if ((event.table === 'tasks' || event.table === 'dispatches' || event.table === 'runs') && event.runId) {
          this.pokeRun(event.runId);
        }
      }),
      sessions.onTurnEnded(({ session }) => {
        const dispatch = session.dispatchId ? orchestrator.currentDispatch(session.id) : undefined;
        const runId = dispatch ? store.getTask(dispatch.taskId)?.runId : undefined;
        for (const run of runId ? [runId] : store.listRuns().filter((one) => one.coordinatorSessionId === session.id && one.state === 'active').map((one) => one.id)) {
          this.pokeRun(run);
        }
      }),
      sessions.onRuntimeAnswer((_sessionId, question, answer) => {
        const hold = question.payload.coreHold as { sliceId?: unknown } | undefined;
        if (hold && typeof hold.sliceId === 'string' && 'optionId' in answer) {
          void this.answered(hold.sliceId, answer.optionId);
        }
      }),
    );
    this.timer = setInterval(() => this.all(), this.deps.timing?.tickMs ?? 60_000);
    this.timer.unref?.();
    this.all();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    for (const stop of this.stopListening.splice(0)) {
      stop();
    }
    for (const timer of this.pokes.values()) {
      clearTimeout(timer);
    }
    this.pokes.clear();
  }

  /** Resolves when no advance is under way and none is about to begin. For tests and shutdown. */
  async quiet(): Promise<void> {
    while (this.advancing.size || this.pokes.size) {
      await Promise.allSettled([...this.advancing.values()]);
      if (this.pokes.size) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }

  private all(): void {
    for (const sliceId of this.log.unfinished()) {
      this.poke(sliceId);
    }
  }

  private pokeRun(runId: string): void {
    const record = this.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
    if (record && this.log.has(record.id)) {
      this.poke(record.id);
    }
  }

  /** Looks at a slice again in a moment (several reasons to look, close together, are one look). */
  poke(sliceId: string, inMs = 20): void {
    if (this.stopped || this.pokes.has(sliceId)) {
      return;
    }
    const timer = setTimeout(() => {
      this.pokes.delete(sliceId);
      void this.advance(sliceId);
    }, inMs);
    timer.unref?.();
    this.pokes.set(sliceId, timer);
  }

  /**
   * Does the next thing for a slice, and the next, until it waits on something (an agent at work, a baseline, the
   * owner). Asked while it is already advancing, it is looked at once more when that ends: never two at once.
   */
  advance(sliceId: string): Promise<void> {
    const under = this.advancing.get(sliceId);
    if (under) {
      this.again.add(sliceId);
      return under;
    }
    const work = (async () => {
      do {
        this.again.delete(sliceId);
        for (let steps = 0; steps < 40 && !this.stopped; steps++) {
          const before = this.log.of(sliceId).length;
          const moved = await this.once(sliceId);
          if (this.log.of(sliceId).length !== before) {
            this.deps.sync();
          }
          if (!moved) {
            break;
          }
        }
      } while (this.again.has(sliceId) && !this.stopped);
    })()
      .catch((error: unknown) => {
        if (!(error instanceof Crash) && !this.stopped) {
          this.deps.log.warn('pipeline.advance_failed', { sliceId, message: error instanceof Error ? error.message : String(error) });
        }
      })
      .finally(() => {
        this.advancing.delete(sliceId);
        this.again.delete(sliceId);
      });
    this.advancing.set(sliceId, work);
    return work;
  }

  /** A named point of a step: a test may have Relay die here. */
  private at(point: string, sliceId: string): void {
    if (this.crashAt?.(point, sliceId)) {
      throw new Crash(point);
    }
  }

  private add<K extends LogKind>(at: Pick<At, 'sliceId' | 'run'>, kind: K, data: LogData[K]): LogEvent<K> {
    return this.log.add(at.sliceId, kind, data, at.run.id);
  }

  // ---- What the rest of Relay asks -----------------------------------------------------------------

  /** A build of a slice begins on a job (called in place of the old build, check and review, for a project the new core is on for). */
  begin(caller: string, input: PipelineInput): Outcome<Record<string, unknown>> {
    const run = this.deps.store.getRun(input.runId);
    if (!run || run.coordinatorSessionId !== caller || run.state !== 'active') {
      return refuse('conflict', `run ${input.runId} is not an active run of yours`);
    }
    const record = this.deps.attach(run);
    if (!record) {
      return refuse('conflict', 'the job is not for a slice of a project');
    }
    const named = input.reviewers.map((reviewer) => reviewer.agent);
    // (the commit of main its copy starts from, when its copy is there already: the merge says what was merged since)
    const base = run.worktreeId ? this.deps.worktrees?.get(run.worktreeId)?.baseCommit : undefined;
    this.clearTriedFor(record.id);
    this.log.add(record.id, 'begun', { runId: run.id, title: input.title, builder: input.builder, spec: input.spec, specPath: input.specPath, lanes: input.lanes ?? [], reviewers: named, ...(base ? { base } : {}) }, run.id);
    this.log.add(record.id, 'state', { to: 'building', why: 'build' }, run.id);
    this.deps.log.info('pipeline.begun', { sliceId: record.id, runId: run.id });
    this.deps.sync();
    this.poke(record.id, 0);
    const test = this.deps.newCore.testCommand(record.project);
    return ok({ runId: run.id, state: 'running', tests: test && test !== 'none' ? `Relay will run \`${test}\` after each build.` : 'This project has no tests for Relay to run.', next: 'Relay builds, tests, checks and merges it by itself.' });
  }

  /** Whether a slice is the pipeline's (it has an event list). */
  owns(sliceId: string): boolean {
    return this.log.has(sliceId);
  }

  /** Whether a job is the one a slice of the pipeline's is on now. */
  ownsRun(runId: string): boolean {
    const record = this.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
    return !!record && this.log.has(record.id) && goOf(this.log.of(record.id)).some((event) => event.kind === 'begun' && event.data.runId === runId);
  }

  /** For a job of the pipeline's: whether Relay is at work on it (true), or it rests held for the owner, stopped, put up as a pull request or merged (false). Undefined: not the pipeline's. */
  atWork(runId: string): boolean | undefined {
    const record = this.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
    if (!record || !this.log.has(record.id)) {
      return undefined;
    }
    const events = this.log.of(record.id);
    if (!goOf(events).some((event) => event.kind === 'begun' && event.data.runId === runId)) {
      return undefined;
    }
    const held = heldOf(events);
    const state = stateOf(events);
    // (put up as a pull request: it waits on the project's own checks, perhaps for days, and takes no place among the builds under way)
    const putUp = planOf(events).filter((event): event is LogEvent<'merge'> => event.kind === 'merge' && !isWait(event)).at(-1)?.data.step === 'put_up';
    return state !== 'merged' && state !== 'released' && held?.kind !== 'owner' && held?.kind !== 'stopped' && !putUp;
  }

  /** The agent that builds a job's slice. */
  builderOf(runId: string): string | undefined {
    const record = this.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
    return record ? this.log.of(record.id).filter((event): event is LogEvent<'begun'> => event.kind === 'begun' && event.data.runId === runId).at(-1)?.data.builder : undefined;
  }

  /** The title of the slice a job builds: what its one commit on main is named. */
  titleOf(runId: string): string | undefined {
    const record = this.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
    return record ? this.log.of(record.id).filter((event): event is LogEvent<'begun'> => event.kind === 'begun' && event.data.runId === runId).at(-1)?.data.title : undefined;
  }

  /** Something said about a slice from outside the pipeline (its knowledge was kept up to date): a line of its Activity. Said once. */
  said(sliceId: string, text: string): void {
    if (!this.log.has(sliceId) || this.log.of(sliceId).some((event) => event.kind === 'note' && event.data.text === text)) {
      return;
    }
    this.log.add(sliceId, 'note', { text }, this.deps.slice(sliceId)?.runId);
  }

  /** Something about a job changed that no table says (its pull request was merged or closed on the remote): its slice is looked at now. */
  look(runId: string): void {
    this.pokeRun(runId);
  }

  /** Whether any unfinished pipeline slice is currently held for usage waiting on `sessionId`. */
  waitingForUsage(sessionId: string): boolean {
    return this.log.unfinished().some((sliceId) => {
      const held = heldOf(this.log.of(sliceId));
      return held?.kind === 'usage' && held.sessionId === sessionId;
    });
  }

  /**
   * Usage is back for a chat a limit stopped (its limit started again, or the owner said "Carry on now"): a slice
   * that waits for it carries on, by its step being given again in that chat. True when a slice was waiting on it:
   * nothing else is then to be said to that chat.
   */
  carryOn(sessionId: string): boolean {
    let carried = false;
    for (const sliceId of this.log.unfinished()) {
      const held = heldOf(this.log.of(sliceId));
      if (held?.kind === 'usage' && held.sessionId === sessionId) {
        this.clearTriedFor(sliceId);
        this.log.add(sliceId, 'released', { why: USAGE_BACK }, this.deps.slice(sliceId)?.runId);
        this.deps.sync();
        this.poke(sliceId, 0);
        carried = true;
      }
    }
    return carried;
  }

  /** Clears tracked fallback routes for a slice when a fresh go/usage window starts or the slice settles. */
  private clearTriedFor(sliceId: string): void {
    const prefix = `${sliceId}:`;
    for (const key of [...this.triedRoutes.keys()]) {
      if (key.startsWith(prefix)) {
        this.triedRoutes.delete(key);
      }
    }
  }

  /** Clears stale `runner.limited` flags on all helper sessions recorded for a slice once it settles. */
  private clearSliceLimits(events: readonly LogEvent[]): void {
    const seen = new Set<string>();
    for (const event of events) {
      const sid = event.kind === 'agent_ended' ? event.data.sessionId : event.kind === 'held' ? event.data.sessionId : undefined;
      if (sid && !seen.has(sid)) {
        seen.add(sid);
        this.deps.sessions.clearLimited(sid);
      }
    }
  }

  /**
   * Picks the next unused fallback route for a step/round without ping-ponging back to already-tried `(runner, model)` pairs.
   * When `commit` is true, records both the exhausted current route and the chosen route in `triedRoutes`.
   */
  private pickFallback(scopeKey: string, session: Session, commit: boolean): SessionRoute | undefined {
    const tried = [...(this.triedRoutes.get(scopeKey) ?? [])];
    const has = (list: { runner: string; model?: string }[], entry: { runner: string; model?: string }) =>
      list.some((item) => item.runner === entry.runner && item.model === entry.model);
    const next = this.deps.fallbackFor?.(session, tried);
    if (!next) {
      return undefined;
    }
    const { from, ...route } = next;
    const current = from ?? ((session.runner?.route as { runner?: string; model?: string } | undefined)?.runner ? { runner: (session.runner?.route as { runner: string; model?: string }).runner, model: (session.runner?.route as { runner: string; model?: string }).model } : undefined);
    if (has(tried, { runner: route.runner, model: route.model })) {
      return undefined;
    }
    if (commit) {
      if (current && !has(tried, current)) {
        tried.push(current);
      }
      tried.push({ runner: route.runner, model: route.model });
      this.triedRoutes.set(scopeKey, tried);
    }
    return route;
  }

  /**
   * The tests Relay ran on a job's merged result, in the merge copy (the merge's step c): written to the slice's list
   * as they end, so its Activity and its proof show what was run there and not only what was run on its builder's copy.
   */
  mergeTested(runId: string, ran: Omit<LogData['test'], 'merged'>): void {
    this.mergeLogged(runId, 'test', { ...ran, merged: true });
  }

  /** Something Relay did for a job while merging it, said in its slice's list. */
  mergeNoted(runId: string, text: string): void {
    this.mergeLogged(runId, 'note', { text });
  }

  /**
   * What happened during a job's merge, outside the pipeline's own steps (`Runtime.landCore`): main had moved on, a
   * clash was found or settled, the tests began on the merged result, an agent was given the clash or the failure and
   * how its go ended. Written to its slice's list as it happens, so its "Now:" line and its timeline say it while it
   * is under way. The one way the merge writes to a slice's list; nothing for a job that is not the pipeline's.
   */
  mergeLogged<K extends 'merge' | 'merge_step' | 'test' | 'note' | 'agent_started' | 'agent_ended'>(runId: string, kind: K, data: LogData[K]): void {
    const record = this.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
    if (record && this.ownsRun(runId)) {
      this.log.add(record.id, kind, data, runId);
    }
  }

  /** The commit a job's slice was built from, as its list has it (`begun.base`). */
  baseOf(runId: string): string | undefined {
    const record = this.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
    return record ? this.log.of(record.id).filter((event): event is LogEvent<'begun'> => event.kind === 'begun' && event.data.runId === runId).at(-1)?.data.base : undefined;
  }

  /**
   * The slice's latest clean non-merged, non-`none` passing test run in the current plan (`base` commit on `main`
   * and exact `tree` stamp), so the merge can skip re-running the identical suite when `main` has not moved.
   */
  preTestedOf(runId: string): { base: string; tree: string } | undefined {
    const record = this.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
    if (!record) {
      return undefined;
    }
    const events = this.log.of(record.id);
    const lastTest = planOf(events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
    if (!lastTest || lastTest.data.exit !== 0 || lastTest.data.cannotStart || lastTest.data.none || !lastTest.data.stamp) {
      return undefined;
    }
    const begun = events.filter((event): event is LogEvent<'begun'> => event.kind === 'begun' && event.data.runId === runId).at(-1);
    const worktreeId = this.deps.store.getRun(runId)?.worktreeId;
    const base = lastTest.data.base || begun?.data.base || (worktreeId ? this.deps.worktrees?.get(worktreeId)?.baseCommit : undefined);
    return base ? { base, tree: lastTest.data.stamp } : undefined;
  }

  /** One of the merge's own steps ended for a job, with how long it took: recorded in its slice's list (`merge_step`). */
  mergeStep(runId: string, name: LogData['merge_step']['name'], ms: number): void {
    this.mergeLogged(runId, 'merge_step', { name, ms: Math.max(0, Math.round(ms)) });
  }

  /** A job's slice waits its turn (for the merge lock, or a test slot), or its wait ended (`ms`): written to its list, so its line and its times say it. */
  waited(runId: string, on: 'merge' | 'tests', behind: string | null, ms?: number): void {
    this.mergeLogged(runId, 'merge', { step: on === 'merge' ? 'waiting_lock' : 'waiting_slot', behind, ...(ms !== undefined ? { ms: Math.max(0, Math.round(ms)) } : {}) });
  }

  /** What another run waiting on a job's tests is told they are: "the tests of M2 11". */
  testsLabel(runId: string): string {
    return `the tests of ${this.deps.nameOf?.(runId) ?? this.titleOf(runId)?.slice(0, 60) ?? 'another slice'}`;
  }

  /**
   * Runs one of Relay's test runs for a job in a test slot (`TestSlots`: at most N at once on this computer, across
   * every project). Waiting for one is in its slice's list: when it begins, whom it waits for, and how long it took.
   */
  async inTestSlot<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const slots = this.deps.testSlots;
    if (!slots) {
      return work();
    }
    let since: number | undefined;
    let behind: string | null = null;
    const release = await slots.take(this.testsLabel(runId), (who) => {
      since ??= Date.now();
      behind = who;
      this.waited(runId, 'tests', who);
    });
    if (since !== undefined) {
      this.waited(runId, 'tests', behind, Date.now() - since);
    }
    try {
      return await work();
    } finally {
      release();
    }
  }

  /** The owner stops a slice: it is held as stopped, its work kept. Returns its job, for the caller to stop its agents; undefined when there is nothing to stop. */
  stop_(sliceId: string): { runId: string } | undefined {
    const events = this.log.of(sliceId);
    const state = stateOf(events);
    const begun = events.filter((event): event is LogEvent<'begun'> => event.kind === 'begun').at(-1);
    if (!begun || state === 'planned' || state === 'merged' || state === 'released' || heldOf(events)?.kind === 'stopped') {
      return undefined;
    }
    this.clearTriedFor(sliceId);
    this.clearSliceLimits(events);
    this.log.add(sliceId, 'held', { kind: 'stopped', text: 'Stopped by you; its work is kept.', will: 'Build it again to carry on from that work.', tried: [] }, begun.data.runId);
    this.deps.sync();
    return { runId: begun.data.runId };
  }

  /**
   * Merges a slice that passed its check, now, through its normal merge (the owner removes the project and asked for
   * what is finished to be merged first). Null once it is merged; else why not, in a plain sentence. A slice that
   * waits to try again, or for usage, is let go first; one held for the owner or stopped is not merged.
   */
  async mergeNow(sliceId: string): Promise<string | null> {
    const events = this.log.of(sliceId);
    const begun = events.filter((event): event is LogEvent<'begun'> => event.kind === 'begun').at(-1);
    if (!begun || !approvedOf(events)) {
      return 'it has not passed its check';
    }
    const state = stateOf(events);
    if (state === 'merged' || state === 'released') {
      return null;
    }
    const held = heldOf(events);
    if (held && held.kind !== 'retrying' && held.kind !== 'usage') {
      return held.text;
    }
    if (held) {
      this.log.add(sliceId, 'released', { why: 'merged before the project is removed from Relay' }, begun.data.runId);
    }
    await this.advance(sliceId);
    const after = this.log.of(sliceId);
    return stateOf(after) === 'merged' || stateOf(after) === 'released' ? null : (heldOf(after)?.text ?? 'it could not be merged');
  }

  /** The owner says to try a held slice again, from where it is. False when nothing holds it for them. */
  retry(sliceId: string, why = ''): boolean {
    const events = this.log.of(sliceId);
    const held = heldOf(events);
    const begun = events.filter((event): event is LogEvent<'begun'> => event.kind === 'begun').at(-1);
    if (!begun || held?.kind !== 'owner') {
      return false;
    }
    const approved = approvedOf(events) ? events.filter((event): event is LogEvent<'approved'> => event.kind === 'approved').at(-1) : undefined;
    this.clearTriedFor(sliceId);
    this.log.add(sliceId, 'retried', { by: 'owner', why }, begun.data.runId);
    // (its check stands: tried again, it goes on from the merge, not through its check a second time)
    if (approved) {
      this.log.add(sliceId, 'approved', approved.data, begun.data.runId);
    }
    // (held on a check that would not be satisfied: the go-ahead is "build it again from a new plan", so Lead is
    // asked for one first, whichever button said it: the question's, or the slice's own on the Board)
    if (held.again === 'replan' && !approved) {
      const chat = this.deps.store.getRun(begun.data.runId)?.coordinatorSessionId;
      const failing = goOf(events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
      const why = failing && failing.data.exit !== 0 && !failing.data.none ? 'its tests still fail and its builder could not find why, and you asked Lead to look at it' : 'its check was still not satisfied, and you asked for a new plan';
      this.log.add(sliceId, 'replan', { step: 'asked', why, turns: chat ? this.deps.journal.listTurns(chat).length : 0 }, begun.data.runId);
    }
    this.closeQuestion(begun.data.runId, sliceId);
    this.deps.sync();
    this.poke(sliceId, 0);
    return true;
  }

  private async answered(sliceId: string, optionId: string): Promise<void> {
    if (optionId === 'again') {
      this.retry(sliceId);
      return;
    }
    if (optionId === 'planned') {
      await this.putBack(sliceId);
      return;
    }
    const stopping = optionId === 'stop' ? this.stop_(sliceId) : undefined;
    if (stopping) {
      await this.deps.orchestrator.stopRun(stopping.runId);
      this.deps.sync();
    }
  }

  /** A question of the pipeline's that is still open for a slice is closed: it was answered some other way (Try again on its card). */
  private closeQuestion(runId: string, sliceId: string, optionId = 'again'): void {
    const { journal, store } = this.deps;
    const chat = store.getRun(runId)?.coordinatorSessionId;
    for (const item of chat ? journal.openQuestions(chat).filter((one) => (one.payload.coreHold as { sliceId?: string } | undefined)?.sliceId === sliceId) : []) {
      journal.upsertItem({ sessionId: item.sessionId, itemId: item.itemId, kind: 'question', mode: 'merge', payload: { state: 'answered', answer: { optionId }, automatic: true } });
    }
  }

  // ---- The machine ---------------------------------------------------------------------------------

  /** One look at a slice: does the next thing. True when there may be more to do at once; false when it now waits. */
  private async once(sliceId: string): Promise<boolean> {
    const { store, newCore } = this.deps;
    const events = this.log.of(sliceId);
    const state = stateOf(events);
    const begun = events.filter((event): event is LogEvent<'begun'> => event.kind === 'begun').at(-1);
    const record = this.deps.slice(sliceId);
    const run = begun ? store.getRun(begun.data.runId) : undefined;
    if (!begun || !record || !run || state === 'planned' || state === 'merged' || state === 'released') {
      return false;
    }
    const copy = run.worktreeId ? this.deps.worktrees?.get(run.worktreeId) : undefined;
    const at: At = { sliceId, events, record, run, begun, project: record.project, copy: copy?.state === 'ready' ? copy : undefined };
    const held = heldOf(events);
    if (held?.kind === 'owner' || held?.kind === 'stopped') {
      return false;
    }
    // (in the project already, and what follows was cut short: said now, whatever became of its job since)
    if (store.landedAt(run.id) !== null && approvedOf(events)) {
      return this.merging(at);
    }
    if (run.state !== 'active') {
      // (its job was stopped or closed from outside the pipeline: it is where it is, and says so)
      this.add(at, 'held', { kind: 'stopped', text: 'Its job was stopped; its work is kept.', will: 'Build it again to carry on from that work.', tried: [] });
      return false;
    }
    if (held?.kind === 'baseline') {
      // It carries on when a baseline run that ended after it was held has passed: the one before the hold says nothing new
      const baseline = newCore.baselineOf(at.project);
      const since = baseline && !baseline.running && (baseline.at ?? 0) > held.since;
      // (nobody has run it since: it is run now. One that failed has said so already, and is run again by its own rules)
      if (!since && !baseline?.running && newCore.passing(at.project)) {
        void newCore.runBaseline(at.project).catch(() => undefined);
      }
      if (!since || !newCore.passing(at.project)) {
        return false;
      }
      this.add(at, 'released', { why: 'the project installs and its tests run again' });
      return true;
    }
    if (held?.kind === 'usage') {
      // It carries on when usage is back (`carryOn`). The safety net: its chat is no longer one a limit has stopped
      // (it is gone, or something was said in it since), looked at no sooner than something blocked is tried again
      const chat = held.sessionId ? this.deps.journal.getSession(held.sessionId) : undefined;
      if (chat && (this.deps.usageOut?.(chat.id) !== false || Date.now() - (this.triedAt.get(sliceId) ?? 0) < (this.deps.timing?.retryMs ?? 60_000))) {
        return false;
      }
      this.add(at, 'released', { why: USAGE_BACK });
      return true;
    }
    if (held?.kind === 'retrying') {
      const waited = Date.now() - (this.triedAt.get(sliceId) ?? 0);
      const wait = this.deps.timing?.retryMs ?? 60_000;
      if (waited < wait) {
        this.poke(sliceId, wait - waited + 5);
        return false;
      }
      this.add(at, 'released', { why: 'trying again' });
      return true;
    }
    // Lead is re-planning it: nothing else happens to it until that is done
    const replan = goOf(events).filter((event): event is LogEvent<'replan'> => event.kind === 'replan').at(-1);
    if (replan?.data.step === 'asked') {
      return this.replanning(at, replan);
    }
    if (state === 'building') {
      return this.building(at);
    }
    if (state === 'testing') {
      return this.testing(at);
    }
    return approvedOf(events) ? this.merging(at) : this.checking(at);
  }

  // ---- Building ------------------------------------------------------------------------------------

  private async building(at: At): Promise<boolean> {
    const { events } = at;
    const open = openSteps(events).find((step) => step.data.role === 'build');
    if (open) {
      return this.watch(at, open);
    }
    const entered = events.filter((event): event is LogEvent<'state'> => event.kind === 'state' && event.data.to === 'building').at(-1) as LogEvent<'state'>;
    const since = events.filter((event) => event.seq > entered.seq);
    const reason = (entered.data.why ?? 'build') as BuildReason;
    const last = since.filter((event): event is LogEvent<'agent_ended'> | LogEvent<'diff'> => (event.kind === 'agent_ended' && event.data.role === 'build') || event.kind === 'diff').at(-1);
    if (!last) {
      // Back from the merge, which it gave way at: main is brought into its copy first, by Relay, so its builder sees
      // what the merged result's tests saw (or the clash, left marked)
      const back = entered.data.from === 'merge' ? await this.backInCopy(at, reason) : undefined;
      return back ?? this.startBuilder(at, reason);
    }
    if (last.kind === 'agent_ended') {
      const given = since.filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.taskId === last.data.taskId).at(-1);
      const why = (given?.data.reason ?? reason) as BuildReason;
      if (last.data.ok) {
        return this.measure(at, why, given?.data.stamp, given?.data.syncHead);
      }
      return this.builderDidNotFinish(at, why, last);
    }
    // Its builder's turn ended and the copy is as it started: asked again once, then Lead re-plans once, then one question
    if (last.data.files === 0 && last.data.reason !== 'tests') {
      const tries = triesOf(events);
      const next = afterNoChange(tries);
      if (next === 'again') {
        return this.startBuilder(at, 'nochange');
      }
      const why = `its builder was asked ${tries.noChange} times and changed nothing`;
      if (next === 'replan') {
        return this.askReplan(at, why);
      }
      return this.askOwner(at, `Relay asked ${at.begun.data.builder} to build "${at.begun.data.title}" ${tries.noChange} times${tries.replans ? ', and had Lead re-plan it in between' : ''}, and nothing in the project was changed. It may already do what its plan asks, or its plan may ask for something that cannot be built as written. Try it again, or stop it?`, [`Asked ${at.begun.data.builder} to build it, ${tries.noChange} times: nothing was changed.`, ...(tries.replans ? ['Had Lead re-plan it once.'] : [])]);
    }
    // Back from the merge to fix what failed on the merged result, it changed nothing: its own tests are run on its copy
    // as it is now (main brought in), and a pass takes it back to the merge queue. Bounded by `LIMITS.gaveWay`
    if (last.data.reason === 'tests' && last.data.files === 0 && entered.data.from === 'merge') {
      this.add(at, 'state', { to: 'testing' });
      return true;
    }
    // Asked to fix failing tests, it changed nothing. The tests are run ONCE more on the same files: a flaky test passes
    // the second time, and the slice carries on with a note naming it (`testing`). Failing again, its builder is given
    // the failing tests by name once more, plainly; changing nothing again after that, the owner is asked, with what fails
    const failedRun = planOf(events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
    // (unless the project itself was proven again since that run, its baseline held and released: then the same files may pass)
    const reproven = events.some((event) => event.kind === 'released' && event.seq > (failedRun?.seq ?? 0));
    if (last.data.reason === 'tests' && last.data.files === 0 && !reproven) {
      if (!failedRun?.data.rerun) {
        this.add(at, 'state', { to: 'testing', why: 'rerun' });
        return true;
      }
      const names = failedRun.data.failures ?? [];
      const what = names.length ? (names.length === 1 ? `the test "${names[0]}"` : `${names.length} tests (${names.slice(0, 3).map((name) => `"${name}"`).join(', ')}${names.length > 3 ? ' and more' : ''})`) : 'the project\'s tests';
      return this.askOwner(
        at,
        `"${at.begun.data.title}" is built, but ${what} still fail${names.length === 1 ? 's' : ''} on it, and ${at.begun.data.builder} could not find why: it changed nothing, the tests failed again on the same files, and given them by name it changed nothing again. Let Lead look at it, or stop this slice?`,
        [`Gave ${at.begun.data.builder} what failed, with the whole output; it changed nothing.`, 'Ran the tests again on the same files: they failed the same way, so it is not a flaky test.', `Gave ${at.begun.data.builder} the failing tests by name once more; it changed nothing again.`],
        { again: 'replan', label: 'Let Lead look at it' },
      );
    }
    // (changed, and the move to Testing was cut short: made now)
    this.add(at, 'state', { to: 'testing' });
    return true;
  }

  /** The copy measured against where it started (the build itself), or against where this fix began. Changed: on to the tests. */
  private async measure(at: At, reason: BuildReason, stamp: string | undefined, syncHead?: string): Promise<boolean> {
    const { worktrees, changes } = this.deps;
    let files: { path: string; added: number; removed: number }[] = [];
    const whole = reason === 'build' || reason === 'nochange' || reason === 'replanned';
    if (at.copy && worktrees) {
      if (whole || !stamp) {
        const diff = await worktrees.diff(at.copy.id);
        files = diff.ok ? diff.value.map((file) => ({ path: file.path, added: file.added ?? 0, removed: file.removed ?? 0 })) : [];
      } else {
        const now = await changes.snapshot(at.copy.path, { runId: at.run.id });
        files = now && now !== stamp ? (await changes.diff(at.copy.path, stamp, now)).map((file) => ({ path: file.path, added: file.added ?? 0, removed: file.removed ?? 0 })) : [];
      }
    }
    // A clash its builder was to settle in its copy: whether it is settled is measured (`Worktrees.settled`: no marker
    // left, main part of its branch), never taken from what it said. Not settled: the one question
    if (reason === 'clash' && at.copy && worktrees) {
      const named = await this.clashFiles(at);
      if (!(await worktrees.settled(at.copy.id, syncHead))) {
        // (left unsettled, the merge in its copy is undone: brought in again and asked once more, then the one question)
        if (goOf(at.events).filter((event) => event.kind === 'agent_started' && event.data.reason === 'clash').length < 2) {
          this.add(at, 'note', { text: `${at.begun.data.builder} left the clash unsettled: Relay brings main into its copy again and asks once more` });
          this.add(at, 'state', { to: 'building', why: 'clash', from: 'merge' });
          return true;
        }
        this.add(at, 'merge', { step: 'clash', files: named });
        return this.askOwner(at, `"${at.begun.data.title}" is built and checked, but it changes the same lines as other work that was merged first, and ${at.begun.data.builder} could not bring the two together. Try it again, or stop it?`, [`Asked ${at.begun.data.builder} to settle the overlap in its own copy.`]);
      }
      const said = `it changes ${named.slice(0, 3).join(', ')}${named.length > 3 ? ` and ${named.length - 3} more` : ''}, which work merged before it changed too: ${at.begun.data.builder} settled the clash in its own copy`;
      if (named.length && !at.events.some((event) => event.kind === 'note' && event.data.text === said)) {
        this.add(at, 'note', { text: said });
      }
    }
    this.at('measured', at.sliceId);
    // (how its copy was made ready, said once: measured, so a slow copy is seen)
    const ready = at.copy && !goOf(at.events).some((event) => event.kind === 'copy') ? this.deps.newCore.readiness(at.copy.path) : undefined;
    if (ready) {
      this.add(at, 'copy', { ms: ready.ms, steps: ready.steps, ...(ready.spare ? { spare: true } : {}) });
    }
    this.add(at, 'diff', { reason, files: files.length, added: files.reduce((sum, file) => sum + file.added, 0), removed: files.reduce((sum, file) => sum + file.removed, 0), paths: files.slice(0, 60).map((file) => file.path) });
    // (a fix that changed nothing still goes on: the tests say whether it stands, and its reviewers look again. Not one
    // for failing tests: `building` decides, the tests run once more on the same files to tell a flaky test)
    if (files.length || (!whole && reason !== 'tests')) {
      this.add(at, 'state', { to: 'testing' });
    }
    return true;
  }

  private async builderDidNotFinish(at: At, reason: BuildReason, ended: LogEvent<'agent_ended'>): Promise<boolean> {
    const { newCore, journal } = this.deps;
    const why = ended.data.why ?? 'failed';
    if (why === 'stopped') {
      this.add(at, 'held', { kind: 'stopped', text: 'Its builder was stopped; its work is kept.', will: 'Build it again to carry on from that work.', tried: [] });
      return false;
    }
    if (why === 'declined' || why === 'reported_failed') {
      return this.builderReportedFailed(at, reason, ended);
    }
    // Its copy could not be made ready: that is the project's recipe, not this slice (rule 4)
    if (!at.copy && (!newCore.passing(at.project) || newCore.baselineOf(at.project)?.running)) {
      // (the slice made to fix that baseline would wait for itself: the owner is asked)
      if (this.exempt(at)) {
        return this.askOwner(at, `"${at.begun.data.title}" is the slice that puts the project's set-up right, but its own copy of the project could not be made ready to build in. Try it again, or stop it?`, ['Tried to make its copy of the project ready.']);
      }
      return this.holdForBaseline(at, 'Its copy of the project could not be made ready to build in.');
    }
    const session = ended.data.sessionId ? journal.getSession(ended.data.sessionId) : undefined;
    const triedKey = `${at.sliceId}:build`;
    if (why === 'out_of_usage') {
      // Usage is back since: the step is given again in the chat that has the work so far
      if (at.events.some((event) => event.kind === 'released' && event.seq > ended.seq)) {
        this.triedRoutes.delete(triedKey);
        return this.startBuilder(at, reason);
      }
      // Nothing else for it to run on: it waits for usage, and is not failed (the limit is one thing in "Needs you")
      if (!(session && this.pickFallback(triedKey, session, false))) {
        return this.holdForUsage(at, at.begun.data.builder, ended.data.sessionId);
      }
    }
    const restarts = restartsOf(sinceUsage(at.events), 'build');
    if (restarts >= LIMITS.restarts) {
      return this.askOwner(at, `Relay could not keep an agent running to build "${at.begun.data.title}": it started ${at.begun.data.builder} ${restarts} times and each time it ended before it finished. Try it again, or stop it?`, [`Started ${at.begun.data.builder} ${restarts} times; the last one ended because ${plain(why)}.`]);
    }
    // Out of allowance, or failed once already: on what the agent runs on next, when it has something
    const route = session && (why === 'out_of_usage' || restarts > 1) ? this.pickFallback(triedKey, session, true) : undefined;
    if (route && session) {
      this.deps.sessions.clearLimited(session.id);
    }
    return this.startBuilder(at, reason, { route, fresh: !!route || why === 'out_of_usage' });
  }

  /** True only when no ready copy exists or `worktrees.diff` succeeds with zero changed files. Fails safe on diff errors. */
  private async isWorktreeUnbuilt(at: At): Promise<boolean> {
    if (!at.copy || !this.deps.worktrees) {
      return true;
    }
    const diff = await this.deps.worktrees.diff(at.copy.id);
    return diff.ok && diff.value.length === 0;
  }

  /**
   * Handles a builder that explicitly called `report_done(outcome: 'failed')`: only an initial build step with zero
   * measured worktree changes is treated as `declined`. Follow-up steps and partial builds preserve all worktree edits,
   * automatically rerun un-rerun test failures on unchanged files once to filter out flakes, and otherwise hold
   * non-destructively with the builder's full summary.
   */
  private async builderReportedFailed(at: At, reason: BuildReason, ended: LogEvent<'agent_ended'>): Promise<boolean> {
    const entered = at.events.filter((event): event is LogEvent<'state'> => event.kind === 'state' && event.data.to === 'building').at(-1);
    if (at.events.some((event) => event.kind === 'retried' && event.seq > ended.seq)) {
      const back = entered?.data.from === 'merge' ? await this.backInCopy(at, reason) : undefined;
      return back ?? this.startBuilder(at, reason);
    }
    if (isInitialBuild(reason) && (await this.isWorktreeUnbuilt(at))) {
      return this.declined(at, ended);
    }
    const failedRun = planOf(at.events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
    const said = briefSummary(this.declinedSaid(ended.data.taskId));
    const sameFiles = !!(at.copy && failedRun?.data.stamp && (await this.deps.changes.snapshot(at.copy.path, { runId: at.run.id })) === failedRun.data.stamp);
    if (reason === 'tests' && entered?.data.from !== 'merge' && failedRun && failedRun.data.exit !== 0 && !failedRun.data.cannotStart && !failedRun.data.none && !failedRun.data.rerun && sameFiles) {
      this.add(at, 'note', { text: `reported it could not fix the failing tests${said ? `: ${said}` : ''}; Relay runs the tests again on the same files`, by: at.begun.data.builder });
      this.add(at, 'state', { to: 'testing', why: 'rerun' });
      return true;
    }
    return this.holdBlockedBuilder(at, reason, {
      said,
      fromMerge: entered?.data.from === 'merge',
      rerunFailed: !!failedRun?.data.rerun,
    });
  }

  /**
   * Its builder did not build it on an initial unbuilt step, on purpose, and said why (it reported `failed`).
   * Relay does not start it again: the slice is held for the owner, with the builder's own first sentence as the
   * question, and two named answers: put it back to Planned, or build it again.
   */
  private declined(at: At, ended: LogEvent<'agent_ended'>): boolean {
    const said = first(this.declinedSaid(ended.data.taskId));
    const { builder, title } = at.begun.data;
    this.add(at, 'note', { text: `did not build it, on purpose${said ? `: ${said}` : ''}`, by: builder });
    return this.askOwner(at, `${builder} did not build "${title}", on purpose${said ? `: ${said.replace(/[.!]$/, '')}` : ''}. Put it back to Planned, or build it again?`, [], { declined: true });
  }

  /** Holds an already-built or partially built slice non-destructively when its builder reported `failed`. */
  private holdBlockedBuilder(at: At, reason: BuildReason, info: { said: string; fromMerge: boolean; rerunFailed: boolean; emitNote?: boolean }): boolean {
    const { builder, title } = at.begun.data;
    const { said, fromMerge, rerunFailed, emitNote = true } = info;
    const detail = said ? `: ${said.replace(/[.!?]+$/, '')}${said.endsWith('…') ? '' : '.'}` : '.';
    const noteSuffix = said ? `: ${said}` : '';
    const plan =
      reason === 'tests' && fromMerge
        ? {
            note: 'reported it could not fix what fails on the merged result',
            text: `"${title}" is built and checked, but ${builder} could not fix what fails on the merged result${detail} Its work is kept. Try it again, or stop it?`,
            tried: [`Ran the tests on the merged result and gave the failure to ${builder}.`],
          }
        : reason === 'tests'
          ? {
              note: 'reported it could not fix the failing tests',
              text: `"${title}" is built, but the project's tests still fail on it and ${builder} could not fix them${detail} Let Lead look at it, or stop this slice?`,
              tried: [
                `Gave ${builder} what failed; it reported it could not fix the tests.`,
                ...(rerunFailed ? ['Ran the tests again on the same files: they still failed, so it is not a flaky test.'] : []),
              ],
              go: { again: 'replan' as const, label: 'Let Lead look at it' },
            }
          : reason === 'review' || reason === 'small'
            ? {
                note: `reported it could not ${reason === 'small' ? 'make the small fixes' : 'make the changes the check asked for'}`,
                text: `"${title}" is built, but ${builder} could not ${reason === 'small' ? 'make the small fixes the check asked for' : 'make the changes the check asked for'}${detail} Let Lead look at it, or stop this slice?`,
                tried: [`Sent what the check found to ${builder}; it reported it could not finish those changes.`],
                go: { again: 'replan' as const, label: 'Let Lead look at it' },
              }
            : reason === 'clash'
              ? {
                  note: 'reported it could not settle the clash',
                  text: `"${title}" is built and checked, but ${builder} could not settle the overlap with work merged before it${detail} Its work is kept. Try it again, or stop it?`,
                  tried: [`Asked ${builder} to settle the overlap in its own copy.`],
                }
              : {
                  note: 'reported it could not finish after making changes',
                  text: `"${title}" already has changes in its copy, and ${builder} reported it could not finish${detail} Its changes are kept. Try it again, or stop it?`,
                  tried: [`Started ${builder} on it; it made changes in its copy before reporting it could not finish.`],
                };
    if (emitNote) {
      this.add(at, 'note', { text: `${plan.note}${noteSuffix}`, by: builder });
    }
    return this.askOwner(at, plan.text, plan.tried, plan.go);
  }

  /** What a builder said when it reported that it did not build its slice: its report's summary. */
  private declinedSaid(taskId: string): string {
    return String((this.deps.store.getTask(taskId)?.result as { summary?: unknown } | null)?.summary ?? '').trim();
  }

  /**
   * Puts a slice back to Planned (the owner's "Put it back to Planned", or an agent's `slice_mark not_done` on a slice
   * not yet merged): its job is stopped and its copy removed, and it waits, unbuilt, for a new build, which starts
   * from its plan as it is then. Its list is kept, so its page still shows what happened. A plain reason when it
   * cannot be, else null.
   */
  async putBack(sliceId: string, by = 'You'): Promise<string | null> {
    const events = this.log.of(sliceId);
    const state = stateOf(events);
    const begun = events.filter((event): event is LogEvent<'begun'> => event.kind === 'begun').at(-1);
    if (!begun || state === 'planned') {
      return 'it is not being built: it is Planned already';
    }
    if (state === 'merged' || state === 'released') {
      return 'it is merged, so it cannot go back to Planned. Revert it from its page, or add a slice for what should change';
    }
    if (approvedOf(events) && this.deps.store.landedAt(begun.data.runId) !== null) {
      return 'it is being merged now';
    }
    const runId = begun.data.runId;
    this.clearTriedFor(sliceId);
    this.clearSliceLimits(events);
    this.closeQuestion(runId, sliceId, 'planned');
    this.log.add(sliceId, 'state', { to: 'planned', why: by }, runId);
    this.deps.log.info('pipeline.put_back', { sliceId, runId, by });
    await this.deps.orchestrator.stopRun(runId);
    const copy = this.deps.store.getRun(runId)?.worktreeId;
    if (copy) {
      await this.deps.worktrees?.remove(copy, { discard: true }).catch(() => undefined);
    }
    this.deps.putBack?.(sliceId);
    this.deps.sync();
    return null;
  }

  /** Whether a slice's plan may be changed now (`slice_save` with a plan): Planned, held for the owner, stopped, or while Lead is asked to re-plan it. */
  planMayChange(sliceId: string): boolean {
    const events = this.log.of(sliceId);
    const state = stateOf(events);
    if (state === 'planned') {
      return true;
    }
    if (state === 'merged' || state === 'released') {
      return false;
    }
    const held = heldOf(events);
    const replan = goOf(events).filter((event): event is LogEvent<'replan'> => event.kind === 'replan').at(-1);
    return held?.kind === 'owner' || held?.kind === 'stopped' || replan?.data.step === 'asked';
  }

  /** The id of the backup of the owner's data taken just before a slice's merge (Revert offers it back), when one was. */
  backupOf(sliceId: string): { id: string; at: number } | undefined {
    return this.log.of(sliceId).filter((event): event is LogEvent<'backup'> => event.kind === 'backup').at(-1)?.data;
  }

  /** The backup of the owner's data taken before a job's merge: written to its slice's list as it is taken. */
  backedUp(runId: string, backup: { id: string; at: number }): void {
    const record = this.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
    if (record && this.ownsRun(runId)) {
      this.log.add(record.id, 'backup', backup, runId);
    }
  }

  /** The running product was brought up to date after a job's merge (`ProductRefresh`): written to its slice's list as "product refreshed". */
  refreshed(runId: string, refreshed: { ok: boolean; text: string; ms: number }): void {
    const record = this.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
    if (record && this.ownsRun(runId)) {
      this.log.add(record.id, 'refreshed', refreshed, runId);
    }
  }

  /** Gives the build, or a fix, to the builder. A step begun before a crash is found again by its name, never given twice. */
  private async startBuilder(at: At, reason: BuildReason, how: { route?: SessionRoute; fresh?: boolean } = {}): Promise<boolean> {
    const { orchestrator, changes, journal } = this.deps;
    const { events, begun, run } = at;
    const n = events.filter((event) => event.kind === 'agent_started' && event.data.role === 'build').length + 1;
    const step = `build#${n}`;
    const adopted = this.adopt(at, step);
    // A rebuild after a check's changes, a clash or a new plan starts in a fresh compact chat, told where the work stands;
    // a quick fix of failing tests or small points goes on in the warm chat that has the work so far
    const heavy = reason === 'review' || reason === 'clash' || reason === 'replanned';
    const stamp = at.copy ? await changes.snapshot(at.copy.path, { runId: run.id }) : undefined;
    const syncHead = reason === 'clash' && at.copy ? (await this.deps.git.run(at.copy.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).stdout.trim() || undefined : undefined;
    if (adopted) {
      this.add(at, 'agent_started', { role: 'build', step, taskId: adopted.id, agent: begun.data.builder, reason, stamp, brief: adopted.spec, ...(syncHead ? { syncHead } : {}) });
      return true;
    }
    // The same chat, which has the work so far, unless it is out of allowance or its folder is gone
    const before = events.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build' && !!event.data.sessionId && goOf(events).includes(event)).at(-1)?.data.sessionId;
    const warm = before && !how.fresh && !heavy ? journal.getSession(before) : undefined;
    const usable = warm && warm.agentName === begun.data.builder && (!warm.cwd || fs.existsSync(warm.cwd)) ? warm : undefined;
    // The small fixes after an approval run on the Fast tier when the tiers are set: in the same chat when that is on
    // the Fast route's AI tool (its model switched there), else in a fresh chat on it told where the work stands
    const fast = reason === 'small' && !how.route ? this.deps.routeFor?.(begun.data.builder, { step: 'fix' }) : undefined;
    const moved = fast ? await this.onFastRoute(usable, fast) : undefined;
    // (a chat moved to the Fast tier for small fixes is not where a later build turn goes on)
    const chat = moved === 'fresh' || (reason !== 'small' && fixChat(usable)) ? undefined : usable;
    const route: SessionRoute | undefined = fast && moved === 'fresh' ? { ...fast, step: 'fix' } : how.route;
    const said = this.buildBrief(at, reason, reason === 'clash' ? await this.clashFiles(at) : []);
    const compact = heavy || (!chat && (moved === 'fresh' || fixChat(usable)));
    const brief = compact ? [said, await this.freshContext(at, reason, syncHead)].filter(Boolean).join('\n\n') : said;
    const sessionId = chat?.id;
    const title = reason === 'build' ? begun.data.title : `${begun.data.title}: ${reason === 'tests' ? 'fix the failing tests' : reason === 'review' ? 'what the check asks for' : reason === 'small' ? 'the small fixes' : reason === 'nochange' ? 'nothing was changed' : reason === 'replanned' ? 'the new plan' : 'settle a clash'} (try ${n})`;
    const started = orchestrator.startTask(run, { title, spec: brief, role: 'build', agent: begun.data.builder, sessionId, route, core: { ends: 'turn', step } });
    if (!started.ok) {
      return this.holdToRetry(at, `Relay could not start ${begun.data.builder} on it yet (${started.detail ?? 'no reason given'}).`);
    }
    this.at('builder_started', at.sliceId);
    this.add(at, 'agent_started', { role: 'build', step, taskId: started.value.taskId, agent: begun.data.builder, reason, stamp, brief, ...(syncHead ? { syncHead } : {}) });
    return false;
  }

  /**
   * Whether the builder's warm chat can make the small fixes on a Fast route: `same` when it already runs there, or its
   * AI tool is the route's and takes the route's model (switched in the chat, as the owner's model pick is); `fresh`
   * when there is no warm chat, it is on another AI tool, or that tool would not switch.
   */
  private async onFastRoute(chat: Session | undefined, fast: SessionRoute): Promise<'same' | 'fresh'> {
    if (!chat || chat.runnerKind !== fast.runnerKind) {
      return 'fresh';
    }
    const runner = chat.runner ?? {};
    const on = runner.route as SessionRoute | undefined;
    if (on && on.runner !== fast.runner) {
      return 'fresh';
    }
    const model = (runner.chosen as { model?: string } | undefined)?.model ?? on?.model;
    if (!fast.model || model === fast.model) {
      return 'same';
    }
    const models = ((runner.options ?? []) as RunnerOption[]).find((option) => option.category === 'model');
    const lower = fast.model.toLowerCase();
    const value = models?.values.find((candidate) => candidate.id === fast.model || candidate.id.toLowerCase() === lower || candidate.label.toLowerCase() === lower);
    if (!models || !value) {
      return 'fresh';
    }
    const set = await this.deps.sessions.setOption(chat.id, models.id, value.id);
    if (!set.ok) {
      return 'fresh';
    }
    // (kept on the chat, so a later build turn does not go on in it on the Fast model)
    this.deps.journal.setRunnerInfo(chat.id, { runner: { ...(this.deps.journal.getSession(chat.id)?.runner ?? {}), fixOn: fast.model } });
    return 'same';
  }

  /** A task of the job that is this step, started before a crash that came before it was written down. */
  private adopt(at: At, step: string): Task | undefined {
    const known = new Set(at.events.filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started').map((event) => event.data.taskId));
    return this.deps.store.listTasks(at.run.id).find((task) => !known.has(task.id) && this.deps.orchestrator.coreStep(task.id)?.step === step);
  }

  /**
   * Back in its own copy after giving way at the merge, before its builder is given the step: main is brought into the
   * copy by Relay (`Worktrees.sync`). For failing tests, a clash on the way makes it a clash to settle; for a clash, it
   * is left marked in the files for its builder, and when nothing clashes any more it goes straight to its tests.
   * Undefined: its builder is given the step now. Safe to run again: a clash already left marked is left as it is.
   */
  private async backInCopy(at: At, reason: BuildReason): Promise<boolean | undefined> {
    const { worktrees, git } = this.deps;
    if (!at.copy || !worktrees) {
      return this.holdToRetry(at, 'Its copy of the project is not there to bring main into.');
    }
    if ((await git.run(at.copy.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0) {
      return undefined;
    }
    const synced = await worktrees.sync(at.copy.id, { keep: reason === 'clash' });
    if (!synced.ok) {
      return this.holdToRetry(at, `Relay could not bring main into its copy (${synced.detail}).`);
    }
    if (synced.value.clash.length && reason !== 'clash') {
      this.add(at, 'state', { to: 'building', why: 'clash', from: 'merge' });
      return true;
    }
    if (!synced.value.clash.length && reason === 'clash') {
      this.add(at, 'state', { to: 'testing' });
      return true;
    }
    return undefined;
  }

  /** The files a clash in its copy is in (git's own list while a merge is under way there), else the ones the merge named. */
  private async clashFiles(at: At): Promise<string[]> {
    const marked = at.copy ? (await this.deps.git.run(at.copy.path, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [];
    return marked.length ? marked : (goOf(at.events).filter((event): event is LogEvent<'merge'> => event.kind === 'merge' && event.data.step === 'gave_way').at(-1)?.data.files ?? []);
  }

  /** What a builder starting a heavy retry in a fresh chat is told of the work so far: its plan, its lanes and the `git diff --stat`. */
  private async freshContext(at: At, reason: BuildReason, syncHead?: string): Promise<string> {
    const { begun, project } = at;
    const packed = await this.packDiff(at, false, syncHead);
    return [
      'You start this in a fresh session, without the earlier chat: what you need is here and in this folder.',
      reason === 'replanned' ? '' : `The slice's plan is at ${recordPath(project, begun.data.specPath)}.`,
      reason === 'replanned' || !begun.data.lanes.length ? '' : `You may change files only under: ${begun.data.lanes.join(', ')}.`,
      packed?.stat
        ? syncHead
          ? `Your own work, as committed before main was brought in (\`git diff --stat\` of your side against where it began). The other files main brings in are not yours to rework:\n\n\`\`\`\n${packed.stat}\n\`\`\``
          : `The work in this folder so far (\`git diff --stat\` against where it began):\n\n\`\`\`\n${packed.stat}\n\`\`\``
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /** Where the work in its copy began: the base its tests passed on, else where its copy started from main. */
  private diffBase(at: At): string | undefined {
    const tested = planOf(at.events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged && !!event.data.base).at(-1)?.data.base;
    return tested || at.begun.data.base || at.copy?.baseCommit;
  }

  /**
   * The work in its copy against where it began, packed for a brief: its `git diff --stat` (new files not yet added
   * included), and its unified diff whole when it is at most `DIFF_INLINE_MAX`, else capped excerpts of each file.
   * Undefined when there is no copy or git cannot say. While main is being brought in (`syncHead`, its MERGE_HEAD), only
   * its own side is measured: HEAD against where it forked from what is coming in, so main's files are not listed as its work.
   */
  private async packDiff(at: At, withDiff = true, syncHead?: string): Promise<Packed | undefined> {
    const { git } = this.deps;
    if (!at.copy) {
      return undefined;
    }
    const cwd = at.copy.path;
    const forked = syncHead ? (await git.run(cwd, ['merge-base', 'HEAD', syncHead])).stdout.trim() : '';
    const base = forked || this.diffBase(at);
    if (!base) {
      return undefined;
    }
    const range = syncHead ? [base, 'HEAD'] : [base];
    const [stat, untracked] = await Promise.all([git.run(cwd, ['diff', '--stat=120', ...range, '--']), syncHead ? Promise.resolve(undefined) : git.run(cwd, ['ls-files', '--others', '--exclude-standard'])]);
    if (stat.code !== 0) {
      return undefined;
    }
    const added = untracked?.code === 0 ? untracked.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [];
    const statText = [capStat(stat.stdout), ...added.slice(0, 60).map((file) => ` ${file} (new file)`), added.length > 60 ? ` and ${added.length - 60} more new files` : ''].filter(Boolean).join('\n');
    if (!withDiff) {
      return { stat: statText, diff: '', truncated: false };
    }
    const parts: string[] = [];
    const tracked = await git.run(cwd, ['diff', '--no-color', '--no-ext-diff', ...range, '--']);
    if (tracked.code === 0 && tracked.stdout.trim()) {
      parts.push(...splitDiff(tracked.stdout));
    }
    let size = parts.reduce((sum, part) => sum + part.length, 0);
    for (const file of added) {
      if (size > DIFF_INLINE_MAX * 2) {
        break;
      }
      // (exit code 1: the files differ, which is what is asked)
      const fresh = await git.run(cwd, ['diff', '--no-color', '--no-ext-diff', '--no-index', '--', '/dev/null', file]);
      if (fresh.stdout.trim()) {
        parts.push(fresh.stdout.endsWith('\n') ? fresh.stdout : `${fresh.stdout}\n`);
        size += fresh.stdout.length;
      }
    }
    return { stat: statText, ...capDiff(parts) };
  }

  private buildBrief(at: At, reason: BuildReason, clash: string[] = []): string {
    const { begun, events, project } = at;
    const test = this.deps.newCore.testCommand(project);
    const sizes = sizeBrief(rulesOf(project, at.copy?.path ?? project));
    const tests =
      test && test !== 'none'
        ? `Relay runs the project's full test suite itself (\`${test}\`) on exactly what you leave in this folder, as soon as your reply ends. Do not run the whole suite yourself; before ending your turn, run fast targeted checks for the area you modified (type-check, lint, and the specific test files you touched or added). ${sizes}`
        : `This project has no tests Relay can run. Before ending your turn, run fast targeted checks (type-check, lint, and whatever tests or commands prove the area you modified). ${sizes}`;
    const where = `The slice's plan, as it is now, is at ${recordPath(project, begun.data.specPath)}. Read it there.`;
    const lanes = begun.data.lanes.length ? `You may change files only under: ${begun.data.lanes.join(', ')}.` : '';
    const doesNow = 'If you call report_done, give doesNow: one plain sentence for the owner on what the project does now ("Each note has a Delete button, and Undo brings it back for 8 seconds"). Say what it does, not what you did.';
    const lastTest = events.filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
    // (it did not build it before, on purpose, and the owner has read why and said to build it: it is not asked again)
    const declined = events.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build' && event.data.why === 'declined').at(-1);
    const overruled = declined && events.some((event) => event.kind === 'held' && event.data.declined && event.seq > declined.seq) && events.some((event) => event.kind === 'retried' && event.data.by === 'owner' && event.seq > declined.seq) && !events.some((event) => event.kind === 'agent_started' && event.data.role === 'build' && event.seq > declined.seq) ? `Last time you did not build this, on purpose, and said: "${first(this.declinedSaid(declined.data.taskId))}" The owner has read that and asked for it to be built. Do not ask them about it again: build it.` : '';
    switch (reason) {
      case 'build':
        return [overruled, begun.data.spec, where, lanes, tests, doesNow].filter(Boolean).join('\n\n');
      case 'nochange':
        return ['You changed nothing: when your reply ended, this folder was exactly as it was when you started. The slice is built by changing files here. Build what its plan asks for now. If you think nothing needs to change, say exactly why in one short paragraph, and change nothing.', where, lanes, tests].filter(Boolean).join('\n\n');
      case 'replanned': {
        // (the new plan itself, as Lead saved it: its page is written from the store after every change)
        const page = ((file) => {
          try {
            return fs.readFileSync(file, 'utf8');
          } catch {
            return '';
          }
        })(recordPath(project, begun.data.specPath));
        return ['The plan of this slice was rewritten by Lead. Build what it now asks for, changing what is already in this folder; do not start again from nothing.', page ? `The new plan:\n\n${page.trim()}` : '', where, lanes, tests, doesNow].filter(Boolean).join('\n\n');
      }
      case 'tests': {
        // Back from the merge: what failed is the merged result's, run twice (it is not a flaky test), and main is in its copy now
        const entered = events.filter((event): event is LogEvent<'state'> => event.kind === 'state' && event.data.to === 'building').at(-1);
        const mergedRun = entered?.data.from === 'merge' ? events.filter((event): event is LogEvent<'test'> => event.kind === 'test' && !!event.data.merged && event.data.exit !== 0 && event.seq < entered.seq).at(-1) : undefined;
        if (mergedRun) {
          const failing = mergedRun.data.failures ?? [];
          return [
            `Your work passed its tests in this folder, but combined with what was merged into main since, the project's tests fail on the merged result (\`${mergedRun.data.command}\`). They were run twice there and failed both times, so it is not a flaky test.${failing.length ? ` What fails: ${failing.slice(0, 5).join(', ')}${failing.length > 5 ? ' and more' : ''}.` : ''}`,
            'Relay has brought main into this folder, so it now holds what the merged result held. Find why the tests fail on it and fix it here. Do not start the work again, and change no more than the fix needs.',
            '```',
            (mergedRun.data.tail ?? '').slice(-8000),
            '```',
            `${tests} When they pass, Relay merges it again.`,
          ].join('\n\n');
        }
        // (what failed, found in the whole output: the failing tests by name first, then the start and end, and the file)
        const names = lastTest?.data.failures ?? [];
        const again = lastTest?.data.rerun
          ? `You changed nothing, so Relay ran the tests again on the same files, and they failed the same way: it is not a flaky test. What fails${names.length ? `: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ' and more' : ''}` : ' is below'}. Read what failed below, and the whole output in its file. Find the failing test, find why it fails, and change the code (or the test, when the test is what is wrong). If you cannot find it, say exactly what you looked at and what you found.`
          : `The project's tests failed on what you left (\`${lastTest?.data.command ?? test ?? 'the tests'}\`, exit code ${lastTest?.data.exit ?? 'none'}). Fix it. Relay runs them again when your reply ends.`;
        return [again, '```', (lastTest?.data.tail ?? '').slice(-8000), '```', tests].join('\n\n');
      }
      case 'review':
      case 'small': {
        const round = events.filter((event): event is LogEvent<'round'> => event.kind === 'round').at(-1)?.data.round ?? 1;
        const points = findingsOf(events, round);
        return [reason === 'small' ? 'The check approved your work with small fixes. Make them. There is no second check; Relay runs the tests again and merges it.' : 'The check asks for changes. Make them. Relay then runs the tests again, and the same reviewers look at their own points once more.', `The points:\n${points.map((point) => `${point.n}. [${point.severity === 'must' ? 'Must' : 'Small'}] ${point.file ? `${point.file}${point.line ? `:${point.line}` : ''}: ` : ''}${point.text} (from ${point.agent})`).join('\n')}`, 'If a point is wrong, leave it and say why in a sentence in your reply.', tests].join('\n\n');
      }
      case 'clash':
        return [
          `Other work was merged into main before this was, and both changed ${clash.length ? clash.join(', ') : 'the same files'}. Relay has begun bringing main into this folder: ${clash.length === 1 ? 'that file holds' : 'those files hold'} git's conflict markers (<<<<<<<, =======, >>>>>>>).`,
          'Settle each clash so that what BOTH changes were for is kept, and remove every marker. Change nothing else, and do not start the work again.',
          'When the files are right, stage them with `git add` and finish the merge with `git commit --no-edit`. Then end your reply. If you cannot settle it, say why in your reply.',
          `${tests} When they pass, Relay merges it again.`,
        ].join('\n\n');
    }
  }

  /**
   * An agent is on a step: how its task stands now. Ended: written down, and the next thing follows. Still at it:
   * nothing to do but wait, unless its agent is no longer there at all (its reply was cut off by a usage limit and
   * nothing picked it up, its AI tool went away): then the go is given up, and the step is given again.
   */
  private async watch(at: At, open: LogEvent<'agent_started'>): Promise<boolean> {
    const { store, journal, sessions, orchestrator } = this.deps;
    const { role, step, taskId, agent, round, key } = open.data;
    const task = store.getTask(taskId);
    const dispatch = task ? store.listDispatches(task.id).at(-1) : undefined;
    const end = (ok: boolean, why?: string) => {
      this.idleSince.delete(taskId);
      this.quietSince.delete(taskId);
      this.add(at, 'agent_ended', { role, step, taskId, agent, ok, ...(why ? { why } : {}), ...(dispatch?.sessionId ? { sessionId: dispatch.sessionId } : {}), ...(round !== undefined ? { round } : {}), ...(key !== undefined ? { key } : {}) });
      return true;
    };
    if (!task || !dispatch) {
      return end(false, 'lost');
    }
    if (task.state === 'completed') {
      // (its reply has ended and been checked before anything is measured: a report comes before the reply's end)
      if (dispatch.sessionId) {
        await sessions.settled(dispatch.sessionId);
      }
      this.at('agent_ended', at.sliceId);
      return end(true);
    }
    if (task.state === 'failed' || task.state === 'ready') {
      // A builder that reported `failed` itself meant to stop: only an unbuilt initial step with no worktree
      // changes is `declined`; otherwise (`tests`, `review`, `small`, `clash`, or existing changes) it is a reported
      // failure whose work is kept. Neither is treated as a crash to restart blindly.
      if (role === 'build' && task.state === 'failed' && dispatch.outcome === 'failed') {
        if (dispatch.sessionId) {
          await sessions.settled(dispatch.sessionId);
        }
        const reason = (open.data.reason ?? 'build') as BuildReason;
        const unbuilt = isInitialBuild(reason) && (await this.isWorktreeUnbuilt(at));
        return end(false, unbuilt ? 'declined' : 'reported_failed');
      }
      const why = String((task.result as { reason?: unknown } | null)?.reason ?? dispatch.lastError ?? (task.state === 'ready' ? 'stopped' : 'failed'));
      return end(false, why === 'host_restart' ? 'interrupted' : why);
    }
    // Still its task. Is its agent still there?
    if (dispatch.state === 'ready' && dispatch.sessionId) {
      const turns = journal.listTurns(dispatch.sessionId);
      const mine = turns.filter((turn) => (turn.startedAt ?? turn.createdAt) >= dispatch.createdAt);
      const busy = turns.some((turn) => turn.state === 'queued' || turn.state === 'running');
      // An agent in the middle of a reply that has written nothing in its chat for a long time is not left there: it
      // waits on a command of its own that hangs, or its AI tool stopped answering (tiktok, 2026-11-30: a reviewer
      // waited 45 minutes on a test run in containers that never ended, and its slice sat in Checking). Relay ends
      // that go itself, and the step is given again like any other go that did not finish
      const replying = turns.find((turn) => turn.state === 'running');
      if (replying) {
        const silentMs = this.deps.timing?.silentMs ?? SILENT_MS;
        // (timed by this run of Relay from when it last saw the chat change: what is newest in the chat, and when it was first seen so)
        const mark = `${replying.id}:${journal.lastWrittenAt(dispatch.sessionId) ?? ''}`;
        const seen = this.quietSince.get(taskId);
        const last = seen?.mark === mark ? seen.since : Date.now();
        this.quietSince.set(taskId, { mark, since: last });
        // (never one that waits on the owner in the middle of its reply: a permission it asked for, a question of its own. That wait is the owner's to end)
        const asking = () => journal.getSession(dispatch.sessionId as string)?.state === 'needs_user' || journal.openQuestions(dispatch.sessionId as string).length > 0;
        if (Date.now() - last > silentMs && asking()) {
          // (and the silence is counted again from its answer, not from before it asked)
          this.quietSince.set(taskId, { mark, since: Date.now() });
        } else if (Date.now() - last > silentMs) {
          this.quietSince.delete(taskId);
          this.add(at, 'note', { text: `${agent} was in the middle of a reply and had done nothing for ${Math.max(1, Math.round(silentMs / 60_000))} minutes: Relay ended that go, and gives the step again` });
          this.deps.log.info('pipeline.silent', { sliceId: at.sliceId, taskId, role, agent });
          orchestrator.giveUp(dispatch.id, 'silent');
          // (its AI tool is closed with whatever it was waiting on; the next go starts in a chat of its own)
          await sessions.close(dispatch.sessionId).catch(() => undefined);
          // (and the containers it started in its copy, which it may have been waiting on, are taken down: the next go does not wait on them too)
          await this.deps.newCore.containersDown(journal.getSession(dispatch.sessionId)?.cwd ?? '').catch(() => undefined);
          return true;
        }
        // (looked at again by the pipeline's own tick: a look asked for here, a minute off, would hold back every nearer one)
      } else {
        this.quietSince.delete(taskId);
      }
      // An agent that ended its reply to wait for an answer is not idle: it is still at its step. One that waits on the
      // owner waits as long as that takes (its question is with them). One that asked Lead is answered by Lead's chat,
      // which the question woke; when that chat's reply has ended and it gave no answer, Relay answers in its place,
      // so nobody waits on nobody
      const waiting = busy || !mine.length ? undefined : orchestrator.waitingOn(dispatch.sessionId, dispatch);
      if (waiting?.on === 'lead') {
        const lead = journal.listTurns(at.run.coordinatorSessionId);
        const answering = lead.some((turn) => turn.state === 'queued' || turn.state === 'running');
        const since = answering ? Date.now() : (this.askedSince.get(taskId) ?? Date.now());
        this.askedSince.set(taskId, since);
        const wait = this.deps.timing?.answerMs ?? 120_000;
        if (answering || Date.now() - since < wait) {
          this.poke(at.sliceId, Math.min(wait, 5000));
          return false;
        }
        this.askedSince.delete(taskId);
        orchestrator.answerForLead(waiting.question, 'Nobody could answer your question in time. Decide it yourself, the way that fits the slice\'s plan best, say in your reply what you chose and why, and carry on with your task.');
        this.deps.log.info('pipeline.answered_for_lead', { sliceId: at.sliceId, taskId });
        return false;
      }
      this.askedSince.delete(taskId);
      const session = journal.getSession(dispatch.sessionId);
      const live = sessions.isLive(dispatch.sessionId);
      const goneBeforeTurn = !mine.length && (!live || session?.state === 'failed');
      if (busy || waiting || (!mine.length && !goneBeforeTurn)) {
        this.idleSince.delete(taskId);
        return false;
      }
      const since = this.idleSince.get(taskId) ?? Date.now();
      this.idleSince.set(taskId, since);
      const stale = this.deps.timing?.staleMs ?? 5000;
      if (Date.now() - since < stale) {
        this.poke(at.sliceId, stale - (Date.now() - since) + 5);
        return false;
      }
      const lastTurn = mine.at(-1);
      const lastItems = lastTurn ? journal.listTurnItems(lastTurn.id) : [];
      const said = lastItems.filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text ?? '')).join('');
      const failedError = lastItems.find((item) => item.kind === 'notice' && item.payload.noticeKind === 'turn_failed')?.payload.text;
      const limitEnd =
        lastTurn?.state === 'failed'
          ? { state: 'failed' as const, stopReason: lastTurn.stopReason ?? 'runner_error', error: typeof failedError === 'string' ? failedError : '' }
          : { state: 'ended' as const, stopReason: lastTurn?.stopReason ?? 'end_turn' };
      const why = cutOffByUsage(limitEnd, said) ? 'out_of_usage' : live && session?.state !== 'failed' ? 'no_reply' : 'gone';
      orchestrator.giveUp(dispatch.id, why);
      return true;
    }
    return false;
  }

  // ---- Lead re-plans -------------------------------------------------------------------------------

  private askReplan(at: At, why: string): Promise<boolean> {
    const asked = this.add(at, 'replan', { step: 'asked', why, turns: this.deps.journal.listTurns(at.run.coordinatorSessionId).length });
    this.at('replan_asked', at.sliceId);
    return this.replanning(at, asked);
  }

  /**
   * Lead is asked, in the slice's own chat, to rewrite its plan: once the message has been sent and that chat's
   * reply has ended, the slice is built again from the new plan, in the copy it has. A chat that cannot be reached
   * means it could not be re-planned, and the owner is asked the one question instead.
   */
  private async replanning(at: At, asked: LogEvent<'replan'>): Promise<boolean> {
    const { journal, sessions } = this.deps;
    const lead = at.run.coordinatorSessionId;
    const replanKey = `${at.sliceId}:${asked.seq}`;
    const unavailable = () => {
      this.replanTurns.delete(replanKey);
      this.add(at, 'replan', { step: 'unavailable', why: asked.data.why });
      return this.askOwner(at, `"${at.begun.data.title}" could not be finished as it is planned (${asked.data.why}), and Relay could not reach Lead to re-plan it. Try it again, or stop it?`, [capital(asked.data.why) + '.', 'Tried to have Lead re-plan it: its chat could not be reached.']);
    };
    const leadSession = journal.getSession(lead);
    if (!leadSession) {
      return unavailable();
    }
    const lastReleased = goOf(at.events).filter((event) => event.kind === 'released' && event.seq > asked.seq).at(-1);
    const sinceAt = lastReleased ? lastReleased.at : asked.at;
    const marker = `The slice "${at.begun.data.title}" (${at.begun.data.specPath}) cannot be finished as it is planned:`;
    const turns = journal.listTurns(lead);
    const trackedId = asked.data.turnId ?? this.replanTurns.get(replanKey);
    let turn = trackedId ? turns.find((candidate) => candidate.id === trackedId) : undefined;
    if (!turn) {
      turn = turns
        .slice(asked.data.turns ?? 0)
        .filter((candidate) => candidate.source === 'system' && candidate.createdAt >= sinceAt)
        .find((candidate) => journal.listTurnItems(candidate.id).some((item) => item.kind === 'user_message' && typeof item.payload.text === 'string' && item.payload.text.startsWith(marker)));
      if (turn) {
        this.replanTurns.set(replanKey, turn.id);
      }
    }
    if (!turn) {
      if (!sessions.isLive(lead)) {
        const resumed = await sessions.resume(lead).catch(() => undefined);
        if (!resumed?.ok) {
          return this.stopped ? false : unavailable();
        }
      }
      // (asked for by the owner after a hold: the points, failing tests, and builder report are those of the plan before `retried`)
      const now = findingsOf(at.events, triesOf(at.events).round);
      const points = now.length ? now : lastFindingsOf(at.events);
      const prior = at.events.filter((event) => event.seq < asked.seq);
      let priorFrom = 0;
      prior.forEach((event, index) => {
        if (event.kind === 'begun' || (event.kind === 'replan' && event.data.step === 'done')) {
          priorFrom = index;
        }
      });
      const priorPlan = prior.slice(priorFrom);
      const currentPlan = planOf(at.events);
      const failing =
        currentPlan.filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1) ??
        priorPlan.filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
      const lastBuildEnd =
        currentPlan.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build').at(-1) ??
        priorPlan.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build').at(-1);
      const builderSaid = lastBuildEnd?.data.why === 'reported_failed' ? briefSummary(this.declinedSaid(lastBuildEnd.data.taskId)) : '';
      const sent = sessions.send(lead, {
        source: 'system',
        from: 'Relay',
        text: [
          `${marker} ${asked.data.why}.`,
          points.length ? `What its reviewers still ask for:\n${points.map((point) => `- ${point.agent}: ${point.text}`).join('\n')}` : '',
          builderSaid ? `What ${at.begun.data.builder} reported:\n${builderSaid}` : '',
          // (its tests failing: what failed, found in the whole output, for Lead to look at)
          failing && failing.data.exit !== 0 && !failing.data.none && failing.data.tail ? `What fails:\n\n${failing.data.tail.slice(-6000)}` : '',
          'Re-plan the slice so it can be finished: read its plan, decide what it should ask for, and rewrite the plan with slice_save as a new revision (its checks and tasks as they should now be). Do not build anything, and do not edit the code.',
          'Then say, in plain words, what you changed in the plan and why. When your reply ends, Relay builds the slice again from the new plan.',
        ]
          .filter(Boolean)
          .join('\n\n'),
      });
      if (!sent.ok) {
        return unavailable();
      }
      this.replanTurns.set(replanKey, sent.value.id);
      // Unhold Lead's queue if a previous stop or restart left it held so the replan turn actually runs
      sessions.continueQueue(lead);
      return false;
    }
    if (turn.state === 'queued' || turn.state === 'running') {
      if (turn.state === 'queued') {
        if (!sessions.isLive(lead)) {
          const resumed = await sessions.resume(lead).catch(() => undefined);
          if (!resumed?.ok) {
            return this.stopped ? false : unavailable();
          }
        }
        sessions.continueQueue(lead);
      }
      return false;
    }
    const items = journal.listTurnItems(turn.id);
    const said = items.filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text ?? '')).join('');
    const failedError = items.find((item) => item.kind === 'notice' && item.payload.noticeKind === 'turn_failed')?.payload.text;
    const limitEnd =
      turn.state === 'failed'
        ? { state: 'failed' as const, stopReason: turn.stopReason ?? 'runner_error', error: typeof failedError === 'string' ? failedError : '' }
        : { state: 'ended' as const, stopReason: turn.stopReason ?? 'end_turn' };
    if (cutOffByUsage(limitEnd, said)) {
      this.replanTurns.delete(replanKey);
      const followUp = turns.find((candidate) => candidate.ordinal > turn.ordinal && (candidate.state === 'queued' || candidate.state === 'running'));
      if (followUp) {
        this.replanTurns.set(replanKey, followUp.id);
        return false;
      }
      return this.holdForUsage(at, leadSession.agentName, lead);
    }
    if (turn.state !== 'ended') {
      return unavailable();
    }
    this.replanTurns.delete(replanKey);
    await sessions.settled(lead);
    this.at('replanned', at.sliceId);
    this.add(at, 'replan', { step: 'done', why: asked.data.why });
    this.add(at, 'state', { to: 'building', why: 'replanned' });
    return true;
  }

  // ---- Testing -------------------------------------------------------------------------------------

  private async testing(at: At): Promise<boolean> {
    const { checks, changes, newCore } = this.deps;
    const { events, project, run } = at;
    const plan = planOf(events);
    if (!at.copy) {
      return this.holdToRetry(at, 'Its copy of the project is not there to test.');
    }
    const stamp = (await changes.snapshot(at.copy.path, { runId: run.id })) ?? '';
    const lastTest = plan.filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
    const entered = events.filter((event): event is LogEvent<'state'> => event.kind === 'state' && event.data.to === 'testing').at(-1) as LogEvent<'state'>;
    // (run again on the same files, its builder having changed nothing: once, to tell a flaky test from a real failure, `building`)
    const rerun = entered.data.why === 'rerun';
    // (already run on exactly these files and passed: not run twice)
    const passed = lastTest && (lastTest.data.exit === 0 || lastTest.data.none) && lastTest.data.stamp === stamp;
    if (!passed && lastTest && lastTest.seq > entered.seq && !lastTest.data.cannotStart && lastTest.data.stamp === stamp) {
      // (it failed in this stay, and what followed was cut short: decided again from the same run)
      return rerun ? this.rerunFailed(at) : this.testsFailed(at, lastTest);
    }
    if (!passed) {
      // Its packages are made to fit its files first, by Relay (a slice that added a dependency, a copy brought up to
      // date on main): the tests never depend on whether an agent remembered to install
      const packages = await newCore.ensureInstalled(project, at.copy.path);
      if (this.stopped || this.deps.sessions.closing) {
        return false;
      }
      if (packages.failed) {
        // (the install its own files ask for does not go through: said as a failed run, with the output, like any other)
        return this.testsFailed(at, this.add(at, 'test', { command: packages.failed.command, exit: 1, stamp, tail: packages.failed.output.slice(-4000) }));
      }
      if (packages.changed) {
        this.add(at, 'note', { text: `packages changed: ${packages.how === 'installed' ? `installed in ${(packages.ms / 1000).toFixed(1)} s` : `${packages.how} in ${(packages.ms / 1000).toFixed(1)} s`}` });
      }
      const command = newCore.testCommand(project);
      // (files left too big fail like a test, in the same run's event: `fileSizes`)
      const sizes = await this.sizesOf(at);
      if (!command || command === 'none') {
        if (sizes.length) {
          return this.testsFailed(at, this.add(at, 'test', withSizes({ command: 'file size', exit: 0, stamp }, sizes)));
        }
        this.add(at, 'test', { command: '', exit: 0, stamp, none: true });
      } else {
        const copyPath = at.copy.path;
        // (in a test slot: at most N of Relay's test runs at once on this computer, `TestSlots`)
        const ran = await this.inTestSlot(run.id, () => checks.run({ runId: run.id, cwd: copyPath, askSessionId: run.coordinatorSessionId, project, find: false }));
        // (Relay is quitting: its command was cut short, which says nothing of the slice)
        if (this.stopped || this.deps.sessions.closing) {
          return false;
        }
        this.at('tests_ran', at.sliceId);
        if (ran.kind === 'none') {
          if (sizes.length) {
            return this.testsFailed(at, this.add(at, 'test', withSizes({ command: 'file size', exit: 0, stamp }, sizes)));
          }
          this.add(at, 'test', { command, exit: 0, stamp, none: true });
        } else if (ran.kind !== 'ran') {
          return ran.kind === 'refused' ? this.askOwner(at, `Relay is not allowed to run this project's tests (\`${command}\`), so "${at.begun.data.title}" cannot be proven. Allow the tests in Settings, then try it again; or stop it.`, ['Tried to run the tests: not allowed.']) : this.holdToRetry(at, 'Relay could not take stock of the files in its copy to test them.');
        } else {
          const check = ran.check;
          let testedBase: string | undefined;
          if (check.state === 'passed') {
            const main = await newCore.mainOf(project);
            const mergeBase = main ? await this.deps.git.run(copyPath, ['merge-base', `refs/heads/${main}`, 'HEAD']) : undefined;
            if (this.stopped || this.deps.sessions.closing) {
              return false;
            }
            testedBase = (mergeBase?.code === 0 ? mergeBase.stdout.trim() : '') || at.begun.data.base || at.copy.baseCommit;
          }
          // (what failed is found in the whole output, not its end: the failing tests by name, where each failed, and the file of all of it)
          const data: LogData['test'] = { command: check.command, exit: check.exitCode ?? null, stamp: check.treeStamp || stamp, ...(testedBase ? { base: testedBase } : {}), ...(rerun ? { rerun: true } : {}), ...(check.state === 'not_started' ? { cannotStart: true } : {}), passed: check.passCount, failed: check.failCount, ...(check.state === 'passed' ? {} : { tail: ran.report, ...(ran.failures.length ? { failures: ran.failures.slice(0, 50) } : {}), ...(ran.output ? { output: ran.output } : {}) }) };
          const test = this.add(at, 'test', check.state === 'not_started' ? data : withSizes(data, sizes));
          if (check.state === 'not_started') {
            // The command never ran the tests: the recipe's fault, not the slice's (rule 4). Never looked for again from here
            void newCore.runBaseline(project).catch(() => undefined);
            const cannot = goOf(at.events.concat(at.events.includes(test) ? [] : [test])).filter((event) => event.kind === 'test' && event.data.cannotStart).length;
            if (this.exempt(at)) {
              // (the slice made to fix the set-up is never held for it: its builder is given it, 3 tries in all, then the owner is asked)
              if (cannot < 3) {
                this.add(at, 'state', { to: 'building', why: 'tests' });
                return true;
              }
              return this.askOwner(at, `"${at.begun.data.title}" is the slice that puts the project's set-up right, but the project's tests still cannot start in its copy after ${cannot} tries (\`${check.command}\`). Try it again, or stop it?`, [`Ran \`${check.command}\` ${cannot} times; it could not start.`]);
            }
            // (held for the baseline, released when it passes, and still the command cannot start in its copy: not held for ever.
            // After 3 tries the owner is asked, with what each button does)
            if (cannot >= BASELINE_TRIES) {
              return this.askOwner(
                at,
                `The project's tests could not start in "${at.begun.data.title}"'s copy, ${cannot} times (\`${check.command}\`), though they start on the project itself. Let Lead look at it, or stop this slice?`,
                [`Ran \`${check.command}\` in its copy ${cannot} times; it could not start.`, 'Checked the project itself each time in between: its tests start there.'],
                { again: 'replan', label: 'Let Lead look at it' },
              );
            }
            return this.holdForBaseline(at, `The project's tests could not be run in its copy: \`${check.command}\` could not start.`);
          }
          if (check.state !== 'passed' || test.data.exit !== 0) {
            return rerun ? this.rerunFailed(at) : this.testsFailed(at, test);
          }
          if (rerun) {
            // (they failed before on exactly these files, and pass now: a flaky test, named in the slice's list; it carries on)
            const before = plan.filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged && event.data.exit !== 0 && event.seq < test.seq).at(-1);
            this.add(at, 'note', { text: flakyNote(before?.data.failures ?? []) });
          }
        }
      }
    }
    // Passed. After the small fixes of an approval there is no second check: it is approved
    const round = plan.filter((event): event is LogEvent<'round'> => event.kind === 'round').at(-1);
    this.add(at, 'state', { to: 'checking' });
    if (round?.data.outcome === 'fixes') {
      this.add(at, 'approved', { why: 'fixes_made' });
    }
    return true;
  }

  /** What is wrong with the sizes of the files its copy changed (`fileSizes`); nothing when its diff cannot be had. */
  private async sizesOf(at: At): Promise<string[]> {
    const diff = at.copy && this.deps.worktrees ? await this.deps.worktrees.diff(at.copy.id) : undefined;
    if (!at.copy || !diff?.ok) {
      return [];
    }
    return oversized({ cwd: at.copy.path, files: diff.value, rules: rulesOf(at.project, at.copy.path) });
  }

  /** The tests run again on the same files failed again: not a flaky test. When the rerun followed a builder `reported_failed` report, hold immediately with its explanation; otherwise send back to the builder by name once more. */
  private rerunFailed(at: At): boolean {
    const plan = planOf(this.log.of(at.sliceId));
    const lastBuild = plan.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build').at(-1);
    if (lastBuild?.data.why === 'reported_failed' && !plan.some((event) => event.kind === 'agent_started' && event.data.role === 'build' && event.seq > lastBuild.seq)) {
      return this.holdBlockedBuilder(at, 'tests', {
        said: briefSummary(this.declinedSaid(lastBuild.data.taskId)),
        fromMerge: false,
        rerunFailed: true,
        emitNote: false,
      });
    }
    this.add(at, 'state', { to: 'building', why: 'tests' });
    return true;
  }

  /** The tests failed on what the builder left. The baseline is asked first whether main fails too; then the builder, 3 tries in all; then one question. */
  private async testsFailed(at: At, test: LogEvent<'test'>): Promise<boolean> {
    // (the slice made to fix a failing baseline is never held for that same baseline: its failure goes back to its builder)
    if (!this.exempt(at) && await this.recipeAtFault(at.project)) {
      return this.stopped ? false : this.holdForBaseline(at, 'The project\'s tests fail on the project as it is, before this slice.');
    }
    if (this.stopped) {
      return false;
    }
    const tries = triesOf(at.events.concat(at.events.includes(test) ? [] : [test]));
    if (afterTestsFailed(tries) === 'builder') {
      this.add(at, 'state', { to: 'building', why: 'tests' });
      return true;
    }
    return this.askOwner(at, `"${at.begun.data.title}" is built, but the project's tests still fail on it after ${tries.testsFailed} tries by ${at.begun.data.builder}, and they pass on the project without it. Try it again, or stop it?`, [`Ran the tests ${tries.testsFailed} times, and gave ${at.begun.data.builder} the output each time.`, 'Ran the tests on the project without this slice: they pass.']);
  }

  /**
   * Whether a failure is the recipe's and not a slice's: the baseline does not pass on main as it is now. A baseline
   * proven on main's current commit says it is the slice's; one from an older commit is run again first.
   */
  private async recipeAtFault(project: string): Promise<boolean> {
    const { newCore, git } = this.deps;
    if (!newCore.passing(project)) {
      return true;
    }
    const main = await newCore.mainOf(project);
    const head = main ? (await git.run(project, ['rev-parse', '-q', '--verify', `refs/heads/${main}^{commit}`])).stdout.trim() : '';
    if (!head || newCore.baselineOf(project)?.commit === head.slice(0, 7)) {
      return false;
    }
    await newCore.runBaseline(project).catch(() => undefined);
    return !this.stopped && !newCore.passing(project);
  }

  // ---- Checking ------------------------------------------------------------------------------------

  private async checking(at: At): Promise<boolean> {
    const { events, begun, run } = at;
    const plan = planOf(events);
    const rounds = plan.filter((event): event is LogEvent<'round'> => event.kind === 'round');
    const closed = rounds.at(-1);
    const fixedSince = closed ? plan.some((event) => event.kind === 'diff' && event.seq > closed.seq && (event.data.reason === 'review' || event.data.reason === 'small')) : false;
    if (closed && !(closed.data.outcome === 'changes' && fixedSince)) {
      // A round is over, and what follows it was cut short: decided again from the same round
      return this.afterRound(at, closed);
    }
    const round = closed ? closed.data.round + 1 : 1;
    // Who checks it, by the size of the change: decided once for a round
    let check = plan.filter((event): event is LogEvent<'check'> => event.kind === 'check' && event.data.round === round).at(-1);
    if (!check) {
      const first = plan.filter((event): event is LogEvent<'check'> => event.kind === 'check').at(0);
      if (round > 1 && first) {
        // (the second look: the reviewers that asked for changes, at their own points)
        const asking = new Set(plan.filter((event): event is LogEvent<'verdict'> => event.kind === 'verdict' && event.data.round === round - 1 && event.data.verdict === 'changes_needed').map((event) => event.data.key));
        const before = plan.filter((event): event is LogEvent<'check'> => event.kind === 'check' && event.data.round === round - 1).at(-1) ?? first;
        check = this.add(at, 'check', { round, tier: first.data.tier, why: first.data.why, seats: before.data.seats.filter((seat) => asking.has(seatKey(seat))) });
      } else {
        check = this.add(at, 'check', { round, ...(await this.sizeOf(at)) });
        this.deps.tiered(run.id, check.data.tier as Tier);
      }
    }
    const seats = check.data.seats;
    if (!seats.length) {
      this.add(at, 'approved', { why: 'not_reviewed' });
      return true;
    }
    const opened = check.seq;
    const verdicts = () => this.log.of(at.sliceId).filter((event): event is LogEvent<'verdict'> => event.kind === 'verdict' && event.data.round === round && event.seq > opened);
    let moved = false;
    let packed: Promise<Packed | undefined> | undefined;
    for (const seat of seats) {
      const key = seatKey(seat);
      if (verdicts().some((verdict) => verdict.data.key === key)) {
        continue;
      }
      const now = this.log.of(at.sliceId);
      const open = openSteps(now).find((step) => step.data.role === 'review' && step.data.round === round && step.data.key === key);
      if (open) {
        moved = (await this.watchReviewer({ ...at, events: now }, open)) || moved;
        continue;
      }
      const every = now.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'review' && event.data.round === round && event.data.key === key && event.seq > opened);
      const triedKey = `${at.sliceId}:review:${round}:${key}`;
      // Cut off by a usage limit with nothing else to run on: it waits for usage, and is asked afresh when that is back
      const cut = every.at(-1)?.data.why === 'out_of_usage' ? every.at(-1) : undefined;
      const cutChat = cut?.data.sessionId ? this.deps.journal.getSession(cut.data.sessionId) : undefined;
      if (cut && now.some((event) => event.kind === 'released' && event.seq > cut.seq)) {
        this.triedRoutes.delete(triedKey);
      }
      if (cut && !now.some((event) => event.kind === 'released' && event.seq > cut.seq) && !(cutChat && this.pickFallback(triedKey, cutChat, false))) {
        return this.holdForUsage({ ...at, events: now }, seat.agent, cut.data.sessionId);
      }
      const waited = sinceUsage(now)[0]?.seq ?? 0;
      const ended = every.filter((event) => event.seq >= waited);
      const priorWhy = ended.at(-1)?.data.why;
      const triedFallback = now.some((event) => event.kind === 'agent_started' && event.data.role === 'review' && event.data.round === round && event.data.key === key && event.seq > opened && event.seq >= waited && event.data.ask === 'fallback');
      // If a reviewer never started or ran out of usage, do not ask that same dead/exhausted chat for a verdict:
      // jump straight to its fallback option once, and stop if that fails too.
      const ask =
        ended.length > 0 && (priorWhy === 'runner_start_failed' || priorWhy === 'out_of_usage')
          ? triedFallback
            ? 'none'
            : 'fallback'
          : nextAsk(ended.length);
      if (ask !== 'none') {
        // (the diff is the same for every seat of the round: packed once, for the first that needs it)
        packed ??= ask !== 'verdict' && round === 1 ? this.packDiff(at).catch(() => undefined) : undefined;
        moved = (await this.startReviewer({ ...at, events: now }, seat, round, ask, check.data.tier as Tier, ended.at(-1), packed)) || moved;
        continue;
      }
      // If every attempt was cut off by a usage limit, never silently auto-approve: hold for usage instead.
      if (ended.length > 0 && ended.every((event) => event.data.why === 'out_of_usage')) {
        return this.holdForUsage({ ...at, events: now }, seat.agent, ended.at(-1)?.data.sessionId);
      }
      // If every attempt failed to start, never silently auto-approve or claim "said neither yes nor no": surface the real start failure.
      if (ended.length > 0 && ended.every((event) => event.data.why === 'runner_start_failed')) {
        const lastSid = [...ended].reverse().find((event) => event.data.sessionId)?.data.sessionId;
        const noticeProblem = lastSid
          ? this.deps.journal.listItems(lastSid).filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'runner_start_failed').at(-1)?.payload.text
          : undefined;
        const taskProblem = [...ended]
          .reverse()
          .map((event) => (this.deps.store.getTask(event.data.taskId)?.result as { summary?: unknown } | null)?.summary)
          .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
        const rawDetail = typeof noticeProblem === 'string' && noticeProblem.trim() ? noticeProblem.trim() : taskProblem?.trim();
        const detail = rawDetail || `${seat.agent}'s AI tool could not be started.`;
        return this.askOwner(at, `"${begun.data.title}" is built and its tests pass, but its check could not start: ${detail} Try its check again, or stop it?`, [`Tried to start ${seat.agent} for its check: ${detail}`]);
      }
      // Asked three ways and no verdict: no objection for a small or normal check; a UI or risky one is held
      if (noVerdictIs(check.data.tier) === 'held') {
        return this.askOwner(at, `"${begun.data.title}" is built and its tests pass, but its check gave no verdict: ${seat.agent} was asked three ways and said neither yes nor no, and this change is too large to add unchecked. Try its check again, or stop it?`, [`Asked ${seat.agent} for its check, once more for just a verdict, and then on another model: no verdict.`]);
      }
      this.add(at, 'verdict', { round, key, agent: seat.agent, verdict: 'approve', findings: [], assumed: true });
      moved = true;
    }
    const given = verdicts();
    if (seats.every((seat) => given.some((verdict) => verdict.data.key === seatKey(seat)))) {
      // A check only looks. What changed in the copy while it was checked is put back before anything follows
      await this.setAside(at);
      this.at('verdicts_in', at.sliceId);
      const outcome = outcomeOf(seats.map((seat) => (given.filter((verdict) => verdict.data.key === seatKey(seat)).at(-1) as LogEvent<'verdict'>).data.verdict));
      this.add(at, 'round', { round, outcome });
      return true;
    }
    return moved;
  }

  /**
   * A check only looks: what was tested is what is merged. A reviewer that is read only has its edits put back by its
   * own chat as its reply ends; one that is not (an agent of the owner's own) could leave them in the copy, where
   * they would be merged unseen by any test. So when the verdicts are in, the copy is measured against the state
   * the tests passed on, and every file that differs is put back as it was then, and said. The verdicts stand.
   */
  private async setAside(at: At): Promise<void> {
    const { changes } = this.deps;
    const tested = planOf(at.events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged && (event.data.exit === 0 || !!event.data.none)).at(-1)?.data.stamp;
    if (!at.copy || !tested) {
      return;
    }
    const now = await changes.snapshot(at.copy.path, { runId: at.run.id });
    if (!now || now === tested) {
      return;
    }
    const back: string[] = [];
    for (const file of await changes.diff(at.copy.path, tested, now)) {
      if (await changes.restoreFile(at.copy.path, tested, file.path)) {
        back.push(file.path);
      }
    }
    if (back.length) {
      this.add(at, 'note', { text: `${back.length} file${back.length === 1 ? ' was' : 's were'} changed in its copy during its check (${back.slice(0, 5).join(', ')}${back.length > 5 ? `, and ${back.length - 5} more` : ''}): put back as ${back.length === 1 ? 'it was' : 'they were'} when the tests passed. A check only looks` });
      this.deps.log.warn('pipeline.check_changed_files', { sliceId: at.sliceId, files: back.length });
    }
  }

  /** What a finished round of the check leads to: the merge, the small fixes, the builder, Lead, or the one question. */
  private async afterRound(at: At, closed: LogEvent<'round'>): Promise<boolean> {
    const { begun, events } = at;
    if (closed.data.outcome === 'approve') {
      this.add(at, 'approved', { why: 'approve' });
      return true;
    }
    if (closed.data.outcome === 'fixes') {
      this.add(at, 'state', { to: 'building', why: 'small' });
      return true;
    }
    const tries = triesOf(events);
    const next = afterChanges(tries, closed.data.round);
    if (next === 'builder') {
      this.add(at, 'state', { to: 'building', why: 'review' });
      return true;
    }
    const why = `its reviewers still ask for changes after ${closed.data.round} rounds`;
    if (next === 'replan') {
      return this.askReplan(at, why);
    }
    // (the one question, worded in one place: `checkQuestion`. Never a finding quoted: those are in its list)
    const question = checkQuestion(this.log.of(at.sliceId), begun.data.title);
    return this.askOwner(at, question.text, question.tried, { again: question.again, label: question.label });
  }

  /** How big its check is (`riskOf`, unchanged), and who is asked (`reviewersFor`, the one rule). */
  private async sizeOf(at: At): Promise<{ tier: Tier; why: string; seats: Seat[] }> {
    const { worktrees, newCore, orchestrator } = this.deps;
    const { begun, project } = at;
    const diff = at.copy && worktrees ? await worktrees.diff(at.copy.id) : undefined;
    const files = diff?.ok ? diff.value.map((file) => ({ path: file.path, added: file.added ?? 0, removed: file.removed ?? 0 })) : [];
    const folder = at.copy?.path ?? project;
    const own = this.deps.riskRules?.(project) ?? {};
    const required = files
      .map((file) => ({ path: file.path, agents: (this.deps.requiredReviewersFor?.([file.path], folder) ?? []).map((entry) => entry.agent) }))
      .filter((entry) => entry.agents.length > 0);
    const test = newCore.testCommand(project);
    const sized = riskOf({ files }, { ...own, ...(required.length ? { required: [...(own.required ?? []), ...required] } : {}), noTests: !test || test === 'none', namedReviewers: begun.data.reviewers.length });
    const planned = riskOf({ files: begun.data.lanes.map((path) => ({ path })), planned: true }, { ...own, namedReviewers: begun.data.reviewers.length });
    const tier = higherTier(planned.tier, sized.tier);
    const named = (begun.data.reviewers.length ? begun.data.reviewers : orchestrator.hasAgent('Reviewer') ? ['Reviewer'] : []).filter((agent) => orchestrator.hasAgent(agent)).map((agent) => ({ agent, shard: '', reason: begun.data.reviewers.length ? 'named in its plan' : 'the team\'s reviewer' }));
    const seats = reviewersFor(tier, named, tier === 'risky' ? (this.deps.requiredReviewersFor?.(files.map((file) => file.path), folder) ?? []) : [], (agent) => orchestrator.hasAgent(agent));
    return { tier, why: sized.why, seats };
  }

  private async startReviewer(at: At, seat: Seat, round: number, ask: 'review' | 'verdict' | 'fallback', tier: Tier, before: LogEvent<'agent_ended'> | undefined, packed?: Promise<Packed | undefined>): Promise<boolean> {
    const { orchestrator, journal } = this.deps;
    const { begun, run, events } = at;
    const key = seatKey(seat);
    const n = events.filter((event) => event.kind === 'agent_started' && event.data.role === 'review' && event.data.round === round && event.data.key === key && goOf(events).includes(event)).length + 1;
    const go = events.filter((event) => event.kind === 'begun' || event.kind === 'retried' || (event.kind === 'replan' && event.data.step === 'done')).length;
    const step = `review#${go}.${round}.${key}.${n}`;
    const adopted = this.adopt(at, step);
    if (adopted) {
      this.add(at, 'agent_started', { role: 'review', step, taskId: adopted.id, agent: seat.agent, round, key, ask, brief: adopted.spec });
      return true;
    }
    const builderChat = events.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build' && !!event.data.sessionId).at(-1)?.data.sessionId;
    // (asked for just a verdict in the chat that read the work; round 2+ re-checks open a fresh routed session)
    const lastChat = before?.data.sessionId ? journal.getSession(before.data.sessionId) : undefined;
    const reuse = ask === 'verdict' ? lastChat?.id : undefined;
    const usable = reuse && ((chat) => chat && (!chat.cwd || fs.existsSync(chat.cwd)))(journal.getSession(reuse)) ? reuse : undefined;
    const triedKey = `${at.sliceId}:review:${round}:${key}`;
    const rawRoute = ask === 'fallback' && lastChat ? this.pickFallback(triedKey, lastChat, true) : undefined;
    if (ask === 'fallback' && lastChat) {
      this.deps.sessions.clearLimited(lastChat.id);
    }
    const route =
      rawRoute && before?.data.why !== 'out_of_usage'
        ? {
            ...rawRoute,
            why: `${seat.agent} carries on on ${rawRoute.runner}${rawRoute.model ? ` · ${rawRoute.model}` : ''}: ${before?.data.why === 'runner_start_failed' ? 'its earlier AI tool did not start' : 'its earlier check gave no verdict'}.`,
            tag: before?.data.why === 'runner_start_failed' ? 'earlier AI tool did not start' : 'no verdict from earlier check',
          }
        : rawRoute;
    const brief = await this.reviewBrief(at, seat, round, ask, packed);
    const started = orchestrator.startTask(run, { title: `Check${seat.shard ? ` (${seat.shard})` : ''}: ${begun.data.title} (round ${round})`, spec: brief, role: 'review', agent: seat.agent, sessionId: usable, differFromSession: ask === 'fallback' && !route ? (lastChat?.id ?? builderChat) : builderChat, secondOpinion: seat.shard === SECOND_OPINION, tier, round, route, core: { ends: 'verdict', step } });
    if (!started.ok) {
      // (it could not even be started: counted as an ask that gave no verdict, so it cannot go round for ever)
      const taskId = `not-started:${step}`;
      this.add(at, 'agent_started', { role: 'review', step, taskId, agent: seat.agent, round, key, ask });
      this.add(at, 'agent_ended', { role: 'review', step, taskId, agent: seat.agent, ok: false, why: 'runner_start_failed', round, key });
      return true;
    }
    this.at('reviewer_started', at.sliceId);
    this.add(at, 'agent_started', { role: 'review', step, taskId: started.value.taskId, agent: seat.agent, round, key, ask, brief });
    return false;
  }

  private async reviewBrief(at: At, seat: Seat, round: number, ask: 'review' | 'verdict' | 'fallback', packing?: Promise<Packed | undefined>): Promise<string> {
    const { begun, events, project } = at;
    if (ask === 'verdict') {
      return 'You ended your reply without a verdict. Nothing else is needed from you: call the `verdict` tool now, once, with "approve", "approve_with_fixes" or "changes_needed" (and your findings, if you have any), and end your reply.';
    }
    const test = planOf(events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged).at(-1);
    const counts = test && !test.data.none && typeof test.data.passed === 'number' ? `: ${test.data.passed} passed${test.data.failed ? `, ${test.data.failed} failed` : ''}` : '';
    const ran = test?.data.none ? 'This project has no tests Relay can run, so it ran none. See for yourself that what covers this change works, and say what you ran.' : `Relay ran the project's tests on exactly this state and they passed (\`${test?.data.command ?? ''}\`${counts}). Do not run them again.`;
    const changed = planOf(events).filter((event): event is LogEvent<'diff'> => event.kind === 'diff' && event.data.files > 0).flatMap((event) => event.data.paths);
    const files = [...new Set(changed)];
    if (round > 1) {
      const mine = findingsOf(events, round - 1).filter((point) => point.agent === seat.agent);
      return ['Look again at your own points only, as the work stands now. Do not change any file.', `Your points:\n${mine.map((point) => `${point.n}. [${point.severity === 'must' ? 'Must' : 'Small'}] ${point.file ? `${point.file}: ` : ''}${point.text}`).join('\n')}`, ran, 'Give "approve" when none of them still has to change; else "changes_needed" with what is left as findings.'].join('\n\n');
    }
    // (pre-packed: the diff, the plan's checks and the test proof are in the brief, so the check reads them without tool calls)
    const packed = await (packing ?? this.packDiff(at));
    const checks = acceptanceOf(recordPath(project, begun.data.specPath));
    return [
      `Check the work for this slice. Do not change any file.${seat.shard ? ` Your part: ${seat.shard}.` : ''}`,
      `The task was:\n\n${begun.data.spec}`,
      `The slice's plan is at ${recordPath(project, begun.data.specPath)}: go through what it asks for against the files as they are.`,
      checks.length ? `Its acceptance checks:\n${checks.join('\n')}` : '',
      packed
        ? `The change is below: start from it. Open surrounding files only when the diff alone cannot settle a point (a caller, a type, a test it relies on).${packed.truncated ? ' The diff is too large to give whole: each file is cut short; read the rest in your folder.' : ''}`
        : '',
      packed?.stat ? `What changed (\`git diff --stat\`):\n\n\`\`\`\n${packed.stat}\n\`\`\`` : '',
      packed?.diff ? `The diff${packed.truncated ? ' (cut short)' : ''}:\n\n\`\`\`diff\n${packed.diff}\`\`\`` : '',
      !packed && files.length ? `Files changed (read the diff in your folder):\n${files.slice(0, 60).map((file) => `- ${file}`).join('\n')}` : '',
      ran,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /** A reviewer's task as it stands: its verdict when it gave one, else an ask that gave none. */
  private async watchReviewer(at: At, open: LogEvent<'agent_started'>): Promise<boolean> {
    const before = this.log.of(at.sliceId).length;
    const moved = await this.watch(at, open);
    const ended = this.log.of(at.sliceId).slice(before).find((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.taskId === open.data.taskId);
    if (!ended?.data.ok) {
      return moved;
    }
    const result = (this.deps.store.getTask(open.data.taskId)?.result ?? {}) as ReportedProof & { verdict?: string; summary?: string };
    const verdict: CoreVerdict | undefined = result.verdict === 'approved' ? 'approve' : result.verdict === 'approved_with_fixes' ? 'approve_with_fixes' : result.verdict === 'changes_needed' ? 'changes_needed' : undefined;
    if (!verdict) {
      return true;
    }
    let findings: CoreFinding[] = (result.findings ?? []).map((finding) => ({ text: finding.text, severity: finding.severity ?? (verdict === 'approve_with_fixes' ? 'small' : 'must'), ...(finding.file ? { file: finding.file } : {}), ...(finding.line ? { line: finding.line } : {}) }));
    // (changes asked for with no point given: its own words are the one point, so its builder has something to go on)
    if (verdict !== 'approve' && !findings.length) {
      findings = [{ text: (result.summary ?? '').trim() || 'It asked for changes and did not say which.', severity: verdict === 'changes_needed' ? 'must' : 'small' }];
    }
    const plain = verdict !== 'approve' ? (result.plain ?? '').trim().slice(0, 300) : '';
    this.add(at, 'verdict', { round: open.data.round ?? 1, key: open.data.key ?? '', agent: open.data.agent, verdict, findings, ...(plain ? { plain } : {}) });
    return true;
  }

  // ---- Merged --------------------------------------------------------------------------------------

  private async merging(at: At): Promise<boolean> {
    const { store, newCore } = this.deps;
    const { events, begun, run, project } = at;
    const plan = planOf(events);
    if (store.landedAt(run.id) === null) {
      // What it does now is asked for while its copy, and its builder's chat, are still there
      if (!plan.some((event) => event.kind === 'does_now')) {
        const said = await this.doesNow(at);
        if (said !== 'done') {
          return said === 'moved';
        }
      }
      // (a wait for the lock or a test slot is no step of its own: what went before it is)
      const lastMerge = plan.filter((event): event is LogEvent<'merge'> => event.kind === 'merge' && !isWait(event)).at(-1);
      // (put up as a pull request and waiting on the project's own checks: looked at again, nothing new is said)
      const putUp = lastMerge?.data.step === 'put_up';
      const startedAt = lastMerge?.data.step === 'started' || putUp ? (lastMerge as LogEvent<'merge'>).at : this.add(at, 'merge', { step: 'started' }).at;
      this.at('merge_started', at.sliceId);
      this.triedAt.set(at.sliceId, Date.now());
      const result = await this.deps.land(run.id);
      if (this.stopped || this.deps.sessions.closing) {
        return false;
      }
      this.at('merge_ended', at.sliceId);
      // What Relay did in the project folder by itself for this merge is said in the slice's Activity, once each
      const noted = new Set(this.log.of(at.sliceId).filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text));
      for (const text of this.deps.folderNotes?.(run.id, startedAt) ?? []) {
        if (!noted.has(text)) {
          this.add(at, 'note', { text });
        }
      }
      if (result.state === 'pr_open') {
        // Pull-request mode: its work is put up, not merged. It waits on the project's own checks, and on nobody here
        if (!putUp) {
          this.add(at, 'merge', { step: 'put_up', number: result.number ?? null, url: result.url ?? null });
          this.deps.log.info('pipeline.put_up', { sliceId: at.sliceId, runId: run.id });
        }
        return false;
      }
      if (result.state === 'pr_closed') {
        // Closed there without being merged: the owner's choice, on the slice's own named actions (built again, or dropped). No question is asked
        this.add(at, 'merge', { step: 'pr_closed', text: result.text });
        this.add(at, 'held', { kind: 'owner', text: result.text, will: 'Build it again, or drop the slice.', tried: [] });
        this.deps.log.info('pipeline.held', { sliceId: at.sliceId, kind: 'owner', why: 'pr_closed' });
        return false;
      }
      if (result.gaveWay && (result.state === 'tests_failed' || result.state === 'clash')) {
        return this.giveWay(at, result.gaveWay, result);
      }
      if (result.state !== 'added' && result.state !== 'nothing') {
        this.add(at, 'merge', { step: result.state === 'clash' ? 'clash' : result.state === 'tests_failed' ? 'tests_failed' : 'blocked', files: result.files, text: result.text });
        if (result.state === 'clash') {
          return this.askOwner(at, `"${begun.data.title}" is built and checked, but it changes the same lines as other work that was merged first, and ${begun.data.builder} could not bring the two together. Try it again, or stop it?`, [`Asked ${begun.data.builder} to settle the overlap in its own copy.`]);
        }
        // (a slice made to fix the baseline is not held for it: its merge is tried again, or asked about)
        const exempt = this.exempt(at);
        if (!exempt && (!newCore.passing(project) || newCore.baselineOf(project)?.running)) {
          return this.holdForBaseline(at, first(result.text) || 'The project cannot be installed and tested in a fresh copy right now.');
        }
        if (result.state === 'tests_failed') {
          if (!exempt && await this.recipeAtFault(project)) {
            return this.stopped ? false : this.holdForBaseline(at, 'The project\'s tests fail on the project as it is, before this slice.');
          }
          return this.askOwner(at, `"${begun.data.title}" is built and checked, but once it is combined with what was merged before it the project's tests fail, and ${begun.data.builder} could not fix that. Try it again, or stop it?`, (result.tried ?? []).map((tried) => `${tried.agent}: ${first(tried.said)}`));
        }
        if (result.state !== 'blocked') {
          return this.askOwner(at, `"${begun.data.title}" is built and checked, but it could not be added to the project: ${first(result.text)} Try it again, or stop it?`, ['Tried to merge it.']);
        }
        const blocked = goOf(events).filter((event) => event.kind === 'merge' && event.data.step === 'blocked').length + 1;
        if (blocked >= 5) {
          return this.askOwner(at, `"${begun.data.title}" is built and checked, but Relay could not add it to the project after ${blocked} goes: ${first(result.text)} Try it again, or stop it?`, [`Tried to merge it ${blocked} times.`]);
        }
        return this.holdToRetry(at, first(result.text) || 'It could not be merged yet.');
      }
    }
    // In the project: said once, with the commit Relay recorded for it
    const now = this.deps.slice(at.sliceId);
    const nothing = !now?.mergeCommit;
    this.clearTriedFor(at.sliceId);
    this.clearSliceLimits(this.log.of(at.sliceId));
    this.add(at, 'merge', nothing ? { step: 'nothing' } : { step: 'merged', commit: now?.mergeCommit ?? undefined, into: now?.mergedInto ?? undefined });
    this.add(at, 'state', { to: 'merged' });
    this.deps.log.info('pipeline.merged', { sliceId: at.sliceId, runId: run.id });
    return false;
  }

  /**
   * It let go of the merge lock (`Runtime.landCore` gave it back at once): its merged result failed its tests twice,
   * or a clash needs its builder. The next approved slice merges straight away; this one goes back to Building in its
   * own copy (`backInCopy` brings main in there), and when it passes its tests again it joins the back of the merge
   * queue. A failure main shows without it is the recipe's (`recipeAtFault`). After `LIMITS.gaveWay` goes in one go,
   * the one question.
   */
  private async giveWay(at: At, why: 'tests' | 'clash', result: { state: string; files: string[]; text: string }): Promise<boolean> {
    const { begun, project } = at;
    if (why === 'tests' && (await this.recipeAtFault(project))) {
      return this.stopped ? false : this.holdForBaseline(at, 'The project\'s tests fail on the project as it is, before this slice.');
    }
    const goes = gaveWayOf(this.log.of(at.sliceId));
    if (goes >= LIMITS.gaveWay) {
      this.add(at, 'merge', { step: why === 'clash' ? 'clash' : 'tests_failed', files: result.files, text: result.text });
      return why === 'clash'
        ? this.askOwner(at, `"${begun.data.title}" is built and checked, but it keeps clashing with other work merged before it: ${begun.data.builder} settled it ${goes} times in its own copy, and each time other work merged first changed the same lines again. Try it again, or stop it?`, [`Had ${begun.data.builder} settle a clash in its own copy, ${goes} times.`])
        : this.askOwner(at, `"${begun.data.title}" is built and checked, but once it is combined with what was merged before it the project's tests fail, and ${begun.data.builder} could not fix that in ${goes} goes. Try it again, or stop it?`, ['Ran the tests on the merged result twice each time: they failed both times, so it is not a flaky test.', `Sent it back to ${begun.data.builder} ${goes} times, with main brought into its copy and the failing tests named.`]);
    }
    this.add(at, 'merge', { step: 'gave_way', why, files: result.files, ...(why === 'tests' && result.text ? { text: result.text } : {}) });
    this.add(at, 'state', { to: 'building', why, from: 'merge' });
    this.deps.log.info('pipeline.gave_way', { sliceId: at.sliceId, runId: at.run.id, why, goes: goes + 1 });
    return true;
  }

  /**
   * What the slice does now, in one sentence: its builder's, when it gave one through `doesNow`; else its builder is
   * asked one short question; else the plan's own outcome. 'done' when it is recorded.
   */
  private async doesNow(at: At): Promise<'done' | 'moved' | 'waiting'> {
    const { store, orchestrator, journal } = this.deps;
    const { events, begun, run } = at;
    const record = (text: string, from: 'builder' | 'asked' | 'plan') => {
      this.add(at, 'does_now', { text, from });
      this.deps.saidDoesNow(at.sliceId, text);
      return 'done' as const;
    };
    const said = store
      .listTasks(run.id)
      .filter((task) => task.role === 'build' && typeof (task.result as { doesNow?: unknown } | null)?.doesNow === 'string')
      .at(-1);
    if (said) {
      return record(String((said.result as { doesNow: string }).doesNow).trim(), 'builder');
    }
    const fromPlan = () => record(this.deps.planOf?.(at.project, begun.data.specPath)?.outcome?.trim() || begun.data.title, 'plan');
    const go = goOf(events);
    const asked = go.filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'does_now').at(-1);
    if (asked) {
      const open = openSteps(events).find((step) => step.data.taskId === asked.data.taskId);
      if (open) {
        return (await this.watch(at, open)) ? 'moved' : 'waiting';
      }
      const ended = go.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.taskId === asked.data.taskId).at(-1);
      const answer = ended?.data.ok ? first(String((store.getTask(asked.data.taskId)?.result as { summary?: unknown } | null)?.summary ?? '')) : '';
      return answer && answer.length <= 300 ? record(answer, 'asked') : fromPlan();
    }
    const chat = go.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build' && event.data.ok && !!event.data.sessionId).at(-1)?.data.sessionId;
    const session = chat ? journal.getSession(chat) : undefined;
    if (!session || (session.cwd && !fs.existsSync(session.cwd))) {
      return fromPlan();
    }
    const step = `does_now#${go.length}`;
    const adopted = this.adopt(at, step);
    const started = adopted ? undefined : orchestrator.startTask(run, { title: `${begun.data.title}: what it does now`, spec: 'Your work is checked and about to be merged. One question, and nothing else to do: in ONE plain sentence for the owner, what does the project do now that it did not before? Say what it does, not what you did ("Each note has a Delete button, and Undo brings it back for 8 seconds"). Reply with that sentence only, and change no file.', role: 'other', agent: begun.data.builder, sessionId: session.id, core: { ends: 'turn', step } });
    if (!adopted && !started?.ok) {
      return fromPlan();
    }
    this.add(at, 'agent_started', { role: 'does_now', step, taskId: adopted?.id ?? (started as { ok: true; value: { taskId: string } }).value.taskId, agent: begun.data.builder });
    return 'waiting';
  }

  // ---- What holds it -------------------------------------------------------------------------------

  /** Whether the slice is the one let build to fix a failing baseline (`NewCore.exempt`). */
  private exempt(at: At): boolean {
    return this.deps.newCore.isExempt(at.project, at.begun.data.specPath);
  }

  /** The recipe's fault, not the slice's: it waits for the baseline, and carries on by itself when that passes. */
  private holdForBaseline(at: At, text: string): boolean {
    this.add(at, 'held', { kind: 'baseline', text: `Waiting for the baseline. ${text}`, will: 'That is the project\'s set-up, not this slice: Relay checks the project again, and this slice carries on by itself when it passes.', tried: [] });
    this.deps.log.info('pipeline.held', { sliceId: at.sliceId, kind: 'baseline' });
    return false;
  }

  /**
   * Its agent is out of usage, with nothing else to run on: the slice waits where it is (it has not failed), the
   * limit itself is the one thing in "Needs you" (`stoppedByLimit`), and it carries on by itself when usage is back
   * (`carryOn`). Waited out many times over in one go, Relay has nothing left to try, and asks.
   */
  private holdForUsage(at: At, agent: string, sessionId: string | undefined): boolean {
    const waits = goOf(at.events).filter((event) => event.kind === 'held' && event.data.kind === 'usage').length;
    if (waits >= USAGE_WAITS) {
      return this.askOwner(at, `"${at.begun.data.title}" has waited for ${agent}'s usage ${waits} times, and each time ${agent} ran out again before it finished. Try it again, or stop it?`, [`Waited for ${agent}'s usage to start again, ${waits} times.`]);
    }
    this.triedAt.set(at.sliceId, Date.now());
    this.add(at, 'held', { kind: 'usage', text: `Waiting for usage: ${agent} has none left, and nothing else is set for it to run on.`, will: 'It carries on by itself when its usage starts again.', tried: [], ...(sessionId ? { sessionId } : {}) });
    this.deps.log.info('pipeline.held', { sliceId: at.sliceId, kind: 'usage' });
    return false;
  }

  /** Something Relay tries again by itself in a minute. */
  private holdToRetry(at: At, text: string): boolean {
    this.triedAt.set(at.sliceId, Date.now());
    this.add(at, 'held', { kind: 'retrying', text, will: 'Relay tries again by itself.', tried: [] });
    this.poke(at.sliceId, (this.deps.timing?.retryMs ?? 60_000) + 5);
    return false;
  }

  /** Relay has nothing left to try: the one plain question, in the slice's chat, where Needs you shows it. Asked once. */
  private askOwner(at: At, text: string, tried: string[], go: { again?: 'replan'; label?: string; /** Its builder did not build it, on purpose: "Put it back to Planned" or "Build it again". */ declined?: true } = {}): boolean {
    const { sessions, journal } = this.deps;
    const chat = at.run.coordinatorSessionId;
    const open = journal.openQuestions(chat).find((item) => (item.payload.coreHold as { sliceId?: string } | undefined)?.sliceId === at.sliceId);
    const asked = open
      ? ok(open)
      : sessions.askUser(chat, {
          title: [text, tried.length ? `What Relay tried first:\n${tried.map((line) => `- ${line}`).join('\n')}` : ''].filter(Boolean).join('\n\n'),
          options: go.declined
            ? [
                { id: 'planned', label: 'Put it back to Planned' },
                { id: 'again', label: 'Build it again' },
              ]
            : [
                // (the button names what the go-ahead does: from where it is, or from a new plan)
                { id: 'again', label: go.label ?? 'Try again' },
                { id: 'stop', label: 'Stop this slice' },
              ],
          context: { coreHold: { sliceId: at.sliceId } },
        });
    this.at('owner_asked', at.sliceId);
    this.add(at, 'held', { kind: 'owner', text, will: 'It waits for your answer.', tried, ...(go.again ? { again: go.again } : {}), ...(go.declined ? { declined: true as const } : {}), ...(asked.ok ? { questionId: asked.value.itemId } : {}) });
    // (the answer may be days away: what its tests left running in its copy's own containers does not wait with it.
    // tiktok, 2026-11-30: a held slice's test database stayed up after Relay was quit)
    if (at.copy?.path) {
      void this.deps.newCore.containersDown(at.copy.path).catch(() => undefined);
    }
    this.deps.log.info('pipeline.held', { sliceId: at.sliceId, kind: 'owner' });
    return false;
  }
}

/** Why a slice held for usage carries on. */
const USAGE_BACK = 'usage is back';
/** Times a slice waits out a usage limit in one go before Relay asks. */
const USAGE_WAITS = 10;
/** Times the test command may fail to start in a slice's copy, while it starts on the project, before Relay asks. */
const BASELINE_TRIES = 3;

/** A run of the tests with the files left too big folded in: it fails, and each file is named among what failed. */
const withSizes = (data: LogData['test'], sizes: string[]): LogData['test'] =>
  sizes.length
    ? { ...data, exit: data.exit === 0 ? 1 : data.exit, failed: (data.failed ?? 0) + sizes.length, failures: [...(data.failures ?? []), ...sizes.map((line) => line.replace(/ has \d+ lines.*$/, ''))], tail: [data.tail, sizes.join('\n')].filter(Boolean).join('\n\n') }
    : data;

/** The events since a slice last waited out a usage limit (all of them when it never did): what went before is not counted against its agents. */
const sinceUsage = (events: LogEvent[]): LogEvent[] => {
  let from = 0;
  events.forEach((event, at) => {
    if (event.kind === 'released' && event.data.why === USAGE_BACK) {
      from = at;
    }
  });
  return events.slice(from);
};

/** A slice's work packed for a brief (`packDiff`). */
type Packed = { stat: string; diff: string; truncated: boolean };

/** The most file lines of a `git diff --stat` given in a brief; its summary line is always kept. */
export const STAT_MAX_FILES = 60;

/** A `git diff --stat` cut to `STAT_MAX_FILES` file lines, with how many are left out, and its summary line. */
export const capStat = (text: string): string => {
  const lines = text.trimEnd().split('\n').filter((line) => line.trim());
  const summary = lines.length && /\d+ files? changed/.test(lines[lines.length - 1]) ? lines.pop() : undefined;
  const left = lines.length - STAT_MAX_FILES;
  return [...lines.slice(0, STAT_MAX_FILES), left > 0 ? ` ... and ${left} more file${left === 1 ? '' : 's'}` : '', summary ?? ''].filter(Boolean).join('\n');
};

/** The most of a unified diff given whole in a review brief; above it, each file is cut short. */
export const DIFF_INLINE_MAX = 16 * 1024;
/** The most of one file's diff given when the whole diff is too large. */
const DIFF_FILE_MAX = 2 * 1024;

/** A unified diff split at each file (`diff --git`), each part ending in a newline. */
const splitDiff = (text: string): string[] =>
  text
    .split(/^(?=diff --git )/m)
    .filter((part) => part.trim())
    .map((part) => (part.endsWith('\n') ? part : `${part}\n`));

/** The parts of a diff whole when they fit `DIFF_INLINE_MAX`; else each cut to `DIFF_FILE_MAX`, as many as fit, with a note of what is left out. */
export const capDiff = (parts: string[]): { diff: string; truncated: boolean } => {
  const whole = parts.join('');
  if (whole.length <= DIFF_INLINE_MAX) {
    return { diff: whole, truncated: false };
  }
  let out = '';
  let left = 0;
  for (const part of parts) {
    const lines = part.split('\n');
    let cut = part;
    if (part.length > DIFF_FILE_MAX) {
      cut = '';
      let kept = 0;
      for (const line of lines) {
        if (cut.length + line.length + 1 > DIFF_FILE_MAX) {
          break;
        }
        cut += `${line}\n`;
        kept += 1;
      }
      cut += `... (${lines.length - 1 - kept} more lines of this file: read it in your folder)\n`;
    }
    if (out.length + cut.length > DIFF_INLINE_MAX) {
      left += 1;
      continue;
    }
    out += cut;
  }
  if (left) {
    out += `... (${left} more file${left === 1 ? '' : 's'} left out: see the stat above and read ${left === 1 ? 'it' : 'them'} in your folder)\n`;
  }
  return { diff: out, truncated: true };
};

/** The acceptance checks of a slice's plan page (its "## Acceptance" list), or none when the page or the list is not there. */
const acceptanceOf = (file: string): string[] => {
  let page = '';
  try {
    page = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const section = /^## Acceptance\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(page)?.[1] ?? '';
  return section
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^- /.test(line))
    .slice(0, 30);
};

/** A builder's chat Relay moved to the Fast tier for the small fixes after an approval (started there, or switched to its model). */
const fixChat = (chat: Session | undefined): boolean => {
  const runner = chat?.runner;
  return !!runner && ((runner.routeNeed as { step?: string } | undefined)?.step === 'fix' || !!runner.fixOn);
};

const isInitialBuild = (reason: BuildReason): boolean => reason === 'build' || reason === 'nochange' || reason === 'replanned';

const first = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').replace(/`/g, '').trim().split(/(?<=[.!?])\s/)[0] ?? '';
  return line.length > 240 ? `${line.slice(0, 239).trimEnd()}…` : line;
};
/** Normalized multi-sentence summary up to `max` chars so builder failure explanations keep root-cause context. */
const briefSummary = (text: string, max = 600): string => {
  const line = text.replace(/\s+/g, ' ').replace(/`/g, '').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** How long an agent may be in the middle of a reply with nothing written in its chat (longer than any one command of an agent's may run, and than the tests Relay runs itself). */
const SILENT_MS = 30 * 60_000;
const plain = (why: string) => (why === 'out_of_usage' ? 'it ran out of usage' : why === 'silent' ? 'it had stopped doing anything in the middle of its reply' : why === 'interrupted' || why === 'lost' ? 'Relay restarted' : why === 'runner_start_failed' ? 'its AI tool did not start' : why === 'gone' ? 'its AI tool went away' : 'its reply failed');

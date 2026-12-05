import * as fs from 'node:fs';
import type { Session } from '../../shared/contracts/journal';
import type { ReportedProof } from '../orchestration/Orchestrator';
import { recordPath } from '../records';
import { higherTier, riskOf, type Tier } from '../review/risk';
import { reviewersFor, SECOND_OPINION } from '../review/verdict';
import { cutOffByUsage } from '../sessions/limits';
import type { SessionRoute } from '../sessions/SessionManager';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import { afterChanges, approvedOf, checkQuestion, findingsOf, isWait, lastFindingsOf, goOf, heldOf, nextAsk, noVerdictIs, openSteps, outcomeOf, planOf, seatKey, SliceLog, stateOf, triesOf, type BuildReason, type CoreFinding, type CoreVerdict, type LogData, type LogEvent, type LogKind, type Seat } from './sliceLog';
import { packDiff, type Packed } from './packDiff';
import { Crash, type At, type PipelineDeps, type PipelineInput } from './pipelineTypes';
import { adopt, declinedSaid } from './steps/builderStart';
import { briefSummary, building, isInitialBuild, isWorktreeUnbuilt, sinceUsage, USAGE_BACK } from './steps/building';
import { askOwner, exempt, holdForBaseline, holdForUsage, holdToRetry } from './steps/holds';
import { merging } from './steps/merging';
import { backedUp, backupOf, answered, refreshed, mergeNow, planMayChange, putBack, retry, stop_ } from './pipelineOwner';
import { baseOf, mergeLogged, mergeNoted, mergeStep, mergeTested, preTestedOf, testsLabel, waited } from './pipelineMergeLog';
import { testing } from './steps/testing';

export { capDiff, capStat, DIFF_INLINE_MAX, STAT_MAX_FILES } from './packDiff';
export { Crash, type PipelineDeps, type PipelineInput } from './pipelineTypes';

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
  readonly triedAt = new Map<string, number>();
  /** Since when an agent's question to Lead has been waiting with Lead's chat at rest (this run of Relay only). */
  private readonly askedSince = new Map<string, number>();
  /** For an agent in the middle of a reply: what was newest in its chat when it was last looked at, and since when that has not changed (this run of Relay only). */
  private readonly quietSince = new Map<string, { mark: string; since: number }>();
  /** Routes already tried per step/round (`sliceId:build` or `sliceId:review:round:key`) so exhausted fallbacks do not ping-pong. */
  readonly triedRoutes = new Map<string, { runner: string; model?: string }[]>();
  /** Specific turn id created for each `replan:asked` event (`sliceId:seq`), so `replanning()` tracks that turn rather than any later turn. */
  private readonly replanTurns = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopListening: (() => void)[] = [];
  stopped = true;
  /** For tests: says whether Relay "dies" at a named point of a step. */
  crashAt: ((point: string, sliceId: string) => boolean) | undefined;

  constructor(readonly deps: PipelineDeps) {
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
          void answered(this, hold.sliceId, answer.optionId);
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
  at(point: string, sliceId: string): void {
    if (this.crashAt?.(point, sliceId)) {
      throw new Crash(point);
    }
  }

  add<K extends LogKind>(at: Pick<At, 'sliceId' | 'run'>, kind: K, data: LogData[K]): LogEvent<K> {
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
  clearTriedFor(sliceId: string): void {
    const prefix = `${sliceId}:`;
    for (const key of [...this.triedRoutes.keys()]) {
      if (key.startsWith(prefix)) {
        this.triedRoutes.delete(key);
      }
    }
  }

  /** Clears stale `runner.limited` flags on all helper sessions recorded for a slice once it settles. */
  clearSliceLimits(events: readonly LogEvent[]): void {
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
  pickFallback(scopeKey: string, session: Session, commit: boolean): SessionRoute | undefined {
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

  // ---- The merge log and the owner's actions (pipelineMergeLog.ts, pipelineOwner.ts) ----

  mergeTested(runId: string, ran: Omit<LogData['test'], 'merged'>): void {
    return mergeTested(this, runId, ran);
  }

  mergeNoted(runId: string, text: string): void {
    return mergeNoted(this, runId, text);
  }

  mergeLogged<K extends 'merge' | 'merge_step' | 'test' | 'note' | 'agent_started' | 'agent_ended'>(runId: string, kind: K, data: LogData[K]): void {
    return mergeLogged(this, runId, kind, data);
  }

  baseOf(runId: string): string | undefined {
    return baseOf(this, runId);
  }

  preTestedOf(runId: string): { base: string; tree: string } | undefined {
    return preTestedOf(this, runId);
  }

  mergeStep(runId: string, name: LogData['merge_step']['name'], ms: number): void {
    return mergeStep(this, runId, name, ms);
  }

  waited(runId: string, on: 'merge' | 'tests', behind: string | null, ms?: number): void {
    return waited(this, runId, on, behind, ms);
  }

  testsLabel(runId: string): string {
    return testsLabel(this, runId);
  }

  stop_(sliceId: string): { runId: string } | undefined {
    return stop_(this, sliceId);
  }

  mergeNow(sliceId: string): Promise<string | null> {
    return mergeNow(this, sliceId);
  }

  retry(sliceId: string, why = ''): boolean {
    return retry(this, sliceId, why);
  }

  putBack(sliceId: string, by = 'You'): Promise<string | null> {
    return putBack(this, sliceId, by);
  }

  planMayChange(sliceId: string): boolean {
    return planMayChange(this, sliceId);
  }

  backupOf(sliceId: string): { id: string; at: number } | undefined {
    return backupOf(this, sliceId);
  }

  backedUp(runId: string, backup: { id: string; at: number }): void {
    return backedUp(this, runId, backup);
  }

  refreshed(runId: string, what: { ok: boolean; text: string; ms: number }): void {
    return refreshed(this, runId, what);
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
      return merging(this, at);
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
      return building(this, at);
    }
    if (state === 'testing') {
      return testing(this, at);
    }
    return approvedOf(events) ? merging(this, at) : this.checking(at);
  }

  // ---- Building ------------------------------------------------------------------------------------

  /**
   * An agent is on a step: how its task stands now. Ended: written down, and the next thing follows. Still at it:
   * nothing to do but wait, unless its agent is no longer there at all (its reply was cut off by a usage limit and
   * nothing picked it up, its AI tool went away): then the go is given up, and the step is given again.
   */
  async watch(at: At, open: LogEvent<'agent_started'>): Promise<boolean> {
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
        const unbuilt = isInitialBuild(reason) && (await isWorktreeUnbuilt(this, at));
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

  askReplan(at: At, why: string): Promise<boolean> {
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
      const builderSaid = lastBuildEnd?.data.why === 'reported_failed' ? briefSummary(declinedSaid(this, lastBuildEnd.data.taskId)) : '';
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
        packed ??= ask !== 'verdict' && round === 1 ? packDiff(this, at).catch(() => undefined) : undefined;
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
    const adopted = adopt(this, at, step);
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
    const packed = await (packing ?? packDiff(this, at));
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


  // ---- What holds it -------------------------------------------------------------------------------

  exempt(at: At): boolean {
    return exempt(this, at);
  }

  holdForBaseline(at: At, text: string): boolean {
    return holdForBaseline(this, at, text);
  }

  holdForUsage(at: At, agent: string, sessionId: string | undefined): boolean {
    return holdForUsage(this, at, agent, sessionId);
  }

  holdToRetry(at: At, text: string): boolean {
    return holdToRetry(this, at, text);
  }

  askOwner(at: At, text: string, tried: string[], go: Parameters<typeof askOwner>[4] = {}): boolean {
    return askOwner(this, at, text, tried, go);
  }
}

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

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** How long an agent may be in the middle of a reply with nothing written in its chat (longer than any one command of an agent's may run, and than the tests Relay runs itself). */
const SILENT_MS = 30 * 60_000;

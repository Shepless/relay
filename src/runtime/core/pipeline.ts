import type { Session } from '../../shared/contracts/journal';
import type { SessionRoute } from '../sessions/SessionManager';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import { goOf, SliceLog, type LogData, type LogEvent, type LogKind } from './sliceLog';
import { Crash, type At, type PipelineDeps, type PipelineInput } from './pipelineTypes';
import { askOwner, exempt, holdForBaseline, holdForUsage, holdToRetry } from './steps/holds';
import { atWork, carryOn, inTestSlot, once, quiet, said, start, stop, waitingForUsage } from './pipelineDrive';
import { backedUp, backupOf, refreshed, mergeNow, planMayChange, putBack, retry, stop_ } from './pipelineOwner';
import { baseOf, mergeLogged, mergeNoted, mergeStep, mergeTested, preTestedOf, testsLabel, waited } from './pipelineMergeLog';
import { askReplan } from './steps/replan';
import { clearSliceLimits, clearTriedFor, pickFallback, watch } from './steps/watch';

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
  readonly advancing = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  readonly pokes = new Map<string, ReturnType<typeof setTimeout>>();
  /** When an agent was first seen sitting idle on its step, and when something blocked was last tried (this run of Relay only). */
  readonly idleSince = new Map<string, number>();
  readonly triedAt = new Map<string, number>();
  /** Since when an agent's question to Lead has been waiting with Lead's chat at rest (this run of Relay only). */
  readonly askedSince = new Map<string, number>();
  /** For an agent in the middle of a reply: what was newest in its chat when it was last looked at, and since when that has not changed (this run of Relay only). */
  readonly quietSince = new Map<string, { mark: string; since: number }>();
  /** Routes already tried per step/round (`sliceId:build` or `sliceId:review:round:key`) so exhausted fallbacks do not ping-pong. */
  readonly triedRoutes = new Map<string, { runner: string; model?: string }[]>();
  /** Specific turn id created for each `replan:asked` event (`sliceId:seq`), so `replanning()` tracks that turn rather than any later turn. */
  readonly replanTurns = new Map<string, string>();
  timer: ReturnType<typeof setInterval> | undefined;
  readonly stopListening: (() => void)[] = [];
  stopped = true;
  /** For tests: says whether Relay "dies" at a named point of a step. */
  crashAt: ((point: string, sliceId: string) => boolean) | undefined;

  constructor(readonly deps: PipelineDeps) {
    this.log = new SliceLog(deps.core);
    // (every summary behind its list is written again here, at open: before anything reads one, and whether or not
    // this start is held, since the store is already migrated and this writes no more than its back-fill)
    this.log.heal();
  }

  // ---- When it runs --------------------------------------------------------------------------------

  /** Engine start: every slice not merged is looked at, and from now on whenever something of its job changes. */
  start(): void {
    start(this);
  }

  stop(): void {
    stop(this);
  }

  /** Resolves when no advance is under way and none is about to begin. For tests and shutdown. */
  quiet(): Promise<void> {
    return quiet(this);
  }

  all(): void {
    for (const sliceId of this.log.unfinished()) {
      this.poke(sliceId);
    }
  }

  pokeRun(runId: string): void {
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
          const moved = await once(this, sliceId);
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

  /** Whether a slice is the pipeline's: it has an event list, which its row's summary says without reading it. */
  owns(sliceId: string): boolean {
    return (this.log.stored(sliceId)?.logSeq ?? 0) > 0;
  }

  /** Whether a job is the one a slice of the pipeline's is on now. */
  ownsRun(runId: string): boolean {
    const record = this.deps.core.get<{ id: string }>('SELECT id FROM slices WHERE run_id = ?', runId);
    return !!record && this.log.has(record.id) && goOf(this.log.of(record.id)).some((event) => event.kind === 'begun' && event.data.runId === runId);
  }

  /** For a job of the pipeline's: whether Relay is at work on it (see `pipelineDrive`). Undefined: not the pipeline's. */
  atWork(runId: string): boolean | undefined {
    return atWork(this, runId);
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

  /** Something said about a slice from outside the pipeline: a line of its Activity. Said once. */
  said(sliceId: string, text: string): void {
    said(this, sliceId, text);
  }

  /** Something about a job changed that no table says (its pull request was merged or closed on the remote): its slice is looked at now. */
  look(runId: string): void {
    this.pokeRun(runId);
  }

  /** Whether any unfinished pipeline slice is currently held for usage waiting on `sessionId`. */
  waitingForUsage(sessionId: string): boolean {
    return waitingForUsage(this, sessionId);
  }

  /** Usage is back for a chat a limit stopped: a slice that waits for it carries on (see `pipelineDrive`). */
  carryOn(sessionId: string): boolean {
    return carryOn(this, sessionId);
  }

  /** Clears tracked fallback routes for a slice when a fresh go/usage window starts or the slice settles. */
  clearTriedFor(sliceId: string): void {
    clearTriedFor(this, sliceId);
  }

  /** Clears stale `runner.limited` flags on all helper sessions recorded for a slice once it settles. */
  clearSliceLimits(events: readonly LogEvent[]): void {
    clearSliceLimits(this, events);
  }

  /** Picks the next unused fallback route for a step/round (see `steps/watch`). */
  pickFallback(scopeKey: string, session: Session, commit: boolean): SessionRoute | undefined {
    return pickFallback(this, scopeKey, session, commit);
  }

  /** Runs one of Relay's test runs for a job in a test slot (see `pipelineDrive`). */
  inTestSlot<T>(runId: string, work: () => Promise<T>): Promise<T> {
    return inTestSlot(this, runId, work);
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

  // ---- Building ------------------------------------------------------------------------------------

  /** An agent is on a step: how its task stands now (see `steps/watch`). */
  watch(at: At, open: LogEvent<'agent_started'>): Promise<boolean> {
    return watch(this, at, open);
  }

  askReplan(at: At, why: string): Promise<boolean> {
    return askReplan(this, at, why);
  }

  // ---- Checking ------------------------------------------------------------------------------------

  // ---- Merged --------------------------------------------------------------------------------------


  // ---- What holds it -------------------------------------------------------------------------------

  exempt(at: At): boolean {
    return exempt(this, at);
  }

  holdForBaseline(at: At, text: string): boolean {
    return holdForBaseline(this, at, text);
  }

  holdForUsage(at: At, agent: string, sessionId: string | undefined): boolean | Promise<boolean> {
    return holdForUsage(this, at, agent, sessionId);
  }

  holdToRetry(at: At, text: string): boolean {
    return holdToRetry(this, at, text);
  }

  askOwner(at: At, text: string, tried: string[], go: Parameters<typeof askOwner>[4] = {}): boolean | Promise<boolean> {
    return askOwner(this, at, text, tried, go);
  }
}

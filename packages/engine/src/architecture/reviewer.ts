import { describeProblem, routeLabel, type AuditProgress, type StepSlotConfig } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { sessionRuntimeRoot } from '../acp/runtime-dir';
import { AcpSession, whileSession, type AcpSessionOptions } from '../acp/session';
import { runnerLaunch, secretEnvFor, spawnRunner } from '../acp/spawn';
import { dialectFor } from '../dialects/registry';
import { LeaseError, type Leased } from '../pipeline/containment';
import { architectureRoute, overrideProblem, providerOf } from '../routing/router';

/** The newest window the route's runner itself reported; only recent turns are looked through, so this never scans history. */
const CONTEXT_WINDOW = `SELECT context_size AS size FROM (SELECT runner_kind, model_id, context_size FROM turns ORDER BY id DESC LIMIT 2000)
  WHERE runner_kind = ? AND model_id = ? AND context_size IS NOT NULL LIMIT 1`;

export const windowOf = (conn: SqlConnection, { runner, model }: StepSlotConfig): number | null =>
  (conn.prepare(CONTEXT_WINDOW).get(runner, model) as { size: number } | undefined)?.size ?? null;

const KIB = 1024;
const ANSWER = 32 * KIB;
/** What one start or Resume may use before the owner is asked again. */
export const REVIEW_INTERVAL = { seconds: 300, inputBytes: 1024 * KIB, outputBytes: 256 * KIB } as const;
type Reason = NonNullable<AuditProgress['reason']>;
type Interval = { deadline: number; inputRemaining: number; outputRemaining: number };
type Range = Readonly<{
  areaId: string;
  rangeId: string;
  /** Complete rendered prompt, with stable comparison IDs and all required evidence. */
  prompt: string;
  /** Planner and verifier versions, rules, witnesses, document hashes and obligations. */
  evidenceDigest: string;
}>;
type Attempt = Pick<Range, 'areaId' | 'rangeId'> & {
  digest: string;
  sessionId: string;
  nonce: string;
  mayHaveSpent: true;
};
type Checkpoint = {
  interval: Interval | null;
  attempt: Attempt | null;
  paused: Status | null;
  checkedAreas: number;
  totalAreas: number;
  remainingChunks: number;
};
type Status = Pick<AuditProgress, 'model' | 'reason' | 'message' | 'canResume' | 'mayHaveSpent'>;

/**
 * Project writer bound to one run and control revision. Reject stale writes. Only an
 * authorized start or Resume opens a new interval and clears paused. Keep unresolved
 * attempts indexed by digest across runs, independently of disposable results.
 */
export interface Journal<T> {
  read(): Checkpoint;
  begin(interval: Interval): void;
  /** Prepares the next request. It may first divide one that is too large, which costs nothing, or say why it cannot continue. */
  next(): Promise<Range | { reason: Reason } | null> | Range | null;
  blocked(digest: string): Attempt | null;
  /** Only complete results, with citations revalidated against the current snapshot. */
  verified(range: Range, digest: string): T | null;
  reserve(attempt: Attempt, interval: Interval): void;
  /** Recheck decisions, save proof and coverage, settle the parent if last and clear the matching fence. */
  /** Returns how many smaller ranges replaced this one, if the answer did not fit. */
  accept(range: Range, digest: string, result: T, interval: Interval, attempt: Attempt | null): number | void;
  pause(status: Status): void;
}

interface Review<T> extends Pick<AcpSessionOptions, 'conn' | 'blobs' | 'onTurnUsage' | 'onAuthFailed' | 'now'> {
  projectDir: string;
  snapshots(): Parameters<typeof architectureRoute>[0] & {
    secrets?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  };
  strictLease: Leased;
  spawn?: AcpSessionOptions['spawn'];
  journal: Journal<T>;
  /** Return null unless every question has exactly one complete, verified disposition. */
  verify(range: Range, answer: string): T | null;
  stop: AbortSignal;
  pause: AbortSignal;
  /** Owner confirmation is specific to the interrupted attempt, never a blanket retry. */
  confirmedAttempt?: string;
}

class Guard extends Error {
  constructor(readonly reason: Reason, readonly model?: string) { super(reason); }
}

function modelNameOf(route: StepSlotConfig): string {
  return routeLabel(route);
}

function selectedModel<T>(review: Review<T>) {
  const sources = review.snapshots();
  const { quota } = sources;
  const route = architectureRoute(sources);
  if (!route || !quota) throw new Guard('model_unavailable', route ? modelNameOf(route) : undefined);
  return { route, sources, quota, provider: providerOf(route.runner, quota.subscriptions) };
}

function routeFor<T>(review: Review<T>, selected: ReturnType<typeof selectedModel>, now: number) {
  const { route, sources, quota } = selected;
  const model = modelNameOf(route);
  if (!sources.workflows || overrideProblem(route, { catalog: sources.workflows.catalog, subscriptions: quota.subscriptions, now })) {
    throw new Guard('model_unavailable', model);
  }
  const launch = runnerLaunch(route.runner, quota.subscriptions, secretEnvFor(sources.secrets, route.runner));
  if (typeof launch === 'string') throw new Guard('model_unavailable', model);
  const dialect = dialectFor(launch.providerKey);
  const policy = dialect.isolatedNoTools;
  if (!policy || review.spawn?.remote || launch.launch.command !== policy.command || launch.launch.args.length) {
    throw new Guard('isolation_unavailable', model);
  }
  return { route, dialect, command: [policy.command], env: launch.launch.env };
}

function admission(conn: SqlConnection, route: StepSlotConfig, prompt: string, interval: Interval): Interval {
  const model = modelNameOf(route);
  const window = windowOf(conn, route);
  if (window === null || !Number.isSafeInteger(window) || window <= 0) throw new Guard('context_unknown', model);
  // Charge the escaped text and prompt wrapper. ACP separately meters the whole RPC including its thread ID.
  const bytes = Buffer.byteLength(JSON.stringify({ prompt: [{ type: 'text', text: prompt }] }));
  if (bytes > Math.min(256 * KIB, Math.floor(window * 0.75) - 8192)) throw new Guard('context_too_small', model);
  if (bytes > interval.inputRemaining || ANSWER > interval.outputRemaining) throw new Guard('budget');
  return { ...interval, inputRemaining: interval.inputRemaining - bytes, outputRemaining: interval.outputRemaining - ANSWER };
}

function transportFailure(reason: unknown, model?: string): Guard {
  switch (reason) {
    case 'tool_attempt': case 'frame_limit': case 'aggregate_limit': case 'answer_limit': case 'isolation_unavailable':
      return new Guard(reason, model);
    default: return new Guard('invalid_reply', model);
  }
}

function checkSpend<T>({ journal, confirmedAttempt }: Review<T>, digest: string) {
  const block = journal.blocked(digest);
  if (block && block.nonce !== confirmedAttempt) throw new Guard('interrupted');
}

async function dispatch<T>(
  review: Review<T>, launch: ReturnType<typeof routeFor>, range: Range, digest: string, reserved: Interval, now: () => number,
) {
  const { conn, journal, stop } = review;
  const timeout = new AbortController();
  // Pause interrupts the queue only. Once admitted, finish this turn before pausing.
  const waiting = new AbortController();
  const leaveQueue = () => waiting.abort();
  if (review.pause.aborted) leaveQueue();
  else review.pause.addEventListener('abort', leaveQueue, { once: true });
  const signal = AbortSignal.any([stop, timeout.signal, waiting.signal]);
  const expire = () => timeout.abort();
  const phaseEnd = Math.min(reserved.deadline, now() + 60_000);
  let timer = setTimeout(expire, phaseEnd - now());
  let idle: NodeJS.Timeout | undefined;
  try {
    if (signal.aborted) throw new Guard('stopped'); // paused before it ever joined the queue
    return await review.strictLease(async grant => {
      review.pause.removeEventListener('abort', leaveQueue);
      if (now() >= phaseEnd) throw new Guard('timeout');
      if (review.pause.aborted) throw new Guard('stopped');
      if (!grant.leaseId || !grant.lost || grant.workerId !== undefined) throw new Guard('lease_unavailable');
      const active = AbortSignal.any([signal, grant.lost]);
      const end = Math.min(reserved.deadline, now() + 180_000);
      clearTimeout(timer);
      timer = setTimeout(expire, end - now());
      let idleEnd = end;
      const onActivity = () => {
        if (now() >= idleEnd) return expire();
        clearTimeout(idle);
        idleEnd = now() + 45_000;
        idle = setTimeout(expire, 45_000);
      };
      const check = () => {
        if (stop.aborted) throw new Guard('stopped');
        if (timeout.signal.aborted || now() >= Math.min(end, idleEnd)) throw new Guard('timeout');
        if (active.aborted) throw new Guard('lease_unavailable');
      };
      const attempt: Attempt = {
        areaId: range.areaId, rangeId: range.rangeId, digest, sessionId: randomUUID(), nonce: randomUUID(), mayHaveSpent: true,
      };
      const runtimeRoot = sessionRuntimeRoot(review.projectDir);
      check();
      onActivity();
      // Isolated sessions own the private cwd, stderr meter, wire and decoded answer limits, and session close.
      const session = await AcpSession.start({
        ...launch, conn, blobs: review.blobs, now, onActivity, budget: grant.budget, runtimeRoot, cwd: runtimeRoot,
        spawn: review.spawn ?? spawnRunner, isolatedReview: true, permissions: 'none', agentName: 'Architecture',
        caller: { role: 'chat', sessionId: attempt.sessionId, dispatchId: null },
        ...(review.onTurnUsage && { onTurnUsage: review.onTurnUsage }),
        ...(review.onAuthFailed && { onAuthFailed: review.onAuthFailed }),
      }, active).catch(error => {
        check();
        throw transportFailure(error instanceof Error ? error.message : null, modelNameOf(launch.route));
      });
      return whileSession(session, active, async () => {
        check();
        conn.transaction(() => {
          checkSpend(review, digest);
          journal.reserve(attempt, reserved);
        });
        check();
        const reply = await session.prompt(range.prompt, 'system');
        check();
        if (reply.state !== 'done' || reply.answer === undefined || !reply.bytes) throw transportFailure(reply.stopReason, modelNameOf(launch.route));
        return { attempt, answer: reply.answer, bytes: reply.bytes.answer };
      });
    }, signal);
  } catch (error) {
    if (stop.aborted || waiting.signal.aborted) throw new Guard('stopped');
    if (timeout.signal.aborted) throw new Guard('timeout');
    if (error instanceof Guard) throw error;
    throw new Guard(error instanceof LeaseError ? 'lease_unavailable' : 'storage_error');
  } finally {
    review.pause.removeEventListener('abort', leaveQueue);
    clearTimeout(timer);
    clearTimeout(idle);
  }
}

function openInterval<T>({ conn, journal }: Review<T>, now: number) {
  return conn.transaction(() => {
    const state = journal.read();
    const interval = state.interval ?? { deadline: now + REVIEW_INTERVAL.seconds * 1000,
      inputRemaining: REVIEW_INTERVAL.inputBytes, outputRemaining: REVIEW_INTERVAL.outputBytes };
    if (!state.interval && !state.paused) journal.begin(interval);
    return { ...state, interval };
  });
}

const MODEL_REASONS: ReadonlySet<Reason> = new Set([
  'isolation_unavailable', 'model_unavailable', 'context_unknown', 'context_too_small', 'tool_attempt',
]);

function pauseMessage(checkedAreas: number, totalAreas: number, reason: Reason | null, model?: string): string {
  const progress = `Checked ${checkedAreas} of ${totalAreas} areas.`;
  if (!reason) return progress;
  const problem = describeProblem(reason, { checked: checkedAreas, total: totalAreas, ...(model ? { model } : {}) });
  const lead = model && MODEL_REASONS.has(reason) ? `${problem.title}.` : progress;
  return problem.nextStep ? `${lead} ${problem.nextStep}` : lead;
}

function pauseReview<T>({ conn, journal }: Review<T>, reason: Reason | null, model?: string): Status {
  return conn.transaction(() => {
    const { checkedAreas, totalAreas, attempt } = journal.read();
    const status = {
      model: model ?? null, reason, canResume: true, mayHaveSpent: reason === 'interrupted' || attempt !== null,
      message: pauseMessage(checkedAreas, totalAreas, reason, model),
    };
    journal.pause(status);
    return status;
  });
}

function verifyAnswer<T>(review: Review<T>, range: Range, answer: string): T {
  let result: T | null;
  try { result = review.verify(range, answer); }
  catch { throw new Guard('invalid_reply'); } // Parser diagnostics may contain private runner output.
  if (result === null) throw new Guard('invalid_reply');
  return result;
}

async function reviewRange<T>(review: Review<T>, interval: Interval, now: () => number, check: () => void) {
  const { journal, conn } = review;
  const started = now();
  const range = await journal.next();
  if (!range) throw new Guard('storage_error');
  if ('reason' in range) throw new Guard(range.reason);
  const { remainingChunks: remaining } = journal.read();
  if (range.prompt.length > 256 * KIB) throw new Guard('context_too_small');
  const selected = selectedModel(review);
  const { runner, model, effort, speed } = selected.route;
  const digest = createHash('sha256').update(JSON.stringify([
    1, runner, model, effort, speed, selected.provider, range.evidenceDigest, range.prompt,
  ])).digest('hex');
  checkSpend(review, digest);
  let result = journal.verified(range, digest);
  let attempt: Attempt | null = null;
  let next = interval;
  if (now() - started >= 60_000) throw new Guard('timeout');
  if (result === null) {
    const launch = routeFor(review, selected, now());
    const reserved = admission(conn, launch.route, range.prompt, interval);
    check();
    const turn = await dispatch(review, launch, range, digest, reserved, now);
    attempt = turn.attempt;
    next = { ...reserved, outputRemaining: reserved.outputRemaining + ANSWER - turn.bytes };
    result = verifyAnswer(review, range, turn.answer);
  }
  check();
  conn.transaction(() => {
    const added = journal.accept(range, digest, result, next, attempt) ?? 0;
    // A non-advancing cursor must never cause a second paid attempt.
    const saved = journal.read();
    if (saved.remainingChunks !== remaining - 1 + added || saved.attempt) throw new Guard('storage_error');
  });
  return next;
}

function complete(saved: Checkpoint) {
  return saved.remainingChunks === 0 && saved.checkedAreas === saved.totalAreas && saved.attempt === null;
}

/** One funded interval. The coordinator owns control revisions, explicit Resume and final publication. */
export async function reviewChunks<T>(review: Review<T>): Promise<Status> {
  const { journal, now = Date.now } = review;
  const initial = openInterval(review, now());
  if (initial.paused) return initial.paused;
  if (initial.attempt && initial.attempt.nonce !== review.confirmedAttempt) return pauseReview(review, 'interrupted');
  let interval = initial.interval;
  const check = () => {
    if (review.stop.aborted) throw new Guard('stopped');
    if (now() >= interval.deadline) throw new Guard('timeout');
  };
  try {
    for (let turn = 1; journal.read().remainingChunks > 0; turn++) {
      check();
      if (review.pause.aborted) return pauseReview(review, null);
      interval = await reviewRange(review, interval, now, check);
      if (turn % 16 === 0) await yieldTurn();
    }
    const saved = journal.read();
    if (!complete(saved)) throw new Guard('storage_error');
    return { reason: null, canResume: false, mayHaveSpent: false, message: null };
  } catch (error) {
    // Preparing the next request can be cut short too, and says so in its own way.
    return error instanceof Guard
      ? pauseReview(review, error.reason, error.model)
      : pauseReview(review, review.stop.aborted ? 'stopped' : 'storage_error');
  }
}

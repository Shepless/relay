import type { Check, CheckState, Loop, LoopState, Review, ReviewFinding, ReviewVerdict } from '../../shared/contracts/orchestration';
import type { Outcome } from './StoreCore';
import { CHECK_TRANSITIONS, LOOP_TRANSITIONS } from './transitions';
import { FINDING_COLUMNS, LOOP_COLUMNS, REVIEW_COLUMNS, type Json, type OrchestrationStoreHost } from './orchestrationRows';

// Checks

export function startCheck(host: OrchestrationStoreHost, input: { id?: string; runId: string; command: string; treeStamp: string }): Check {
  return host.core.transaction(() => {
    const id = input.id ?? host.core.ids.next();
    host.core.run(
      `INSERT INTO checks (id, run_id, command, tree_stamp, state, started_at) VALUES (?, ?, ?, ?, 'running', ?)`,
      id,
      input.runId,
      input.command,
      input.treeStamp,
      host.core.clock.now(),
    );
    host.core.emit({ table: 'checks', op: 'insert', id, runId: input.runId });
    return host.getCheck(id) as Check;
  });
}

export function finishCheck(host: OrchestrationStoreHost, id: string, to: Exclude<CheckState, 'running'>, detail: { exitCode?: number; passCount?: number; failCount?: number; /** The end of its output, kept when it did not pass. */ tail?: string } = {}): Outcome<Check> {
  return host.core.move({
    table: 'checks',
    id,
    to,
    map: CHECK_TRANSITIONS,
    read: (key) => host.getCheck(key),
    set: {
      ended_at: host.core.clock.now(),
      exit_code: detail.exitCode ?? null,
      pass_count: detail.passCount ?? null,
      fail_count: detail.failCount ?? null,
      tail: detail.tail ? detail.tail.slice(-4000) : null,
    },
    event: (check) => ({ id: check.id, runId: check.runId }),
  });
}

// Reviews (a verdict is a fact about one tree stamp; it is recorded once and never changed)

export function recordReview(
  host: OrchestrationStoreHost,
  input: {
    id?: string;
    runId: string;
    dispatchId?: string | null;
    reviewerAgent: string;
    shard?: string;
    round: number;
    verdict: ReviewVerdict;
    treeStamp: string;
    reason?: string | null;
    /** What the reviewer reported with its verdict. */
    said?: string | null;
  },
): Review {
  return host.core.transaction(() => {
    const id = input.id ?? host.core.ids.next();
    host.core.run(
      `INSERT INTO reviews (id, run_id, dispatch_id, reviewer_agent, shard, round, verdict, tree_stamp, reason, said, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.runId,
      input.dispatchId ?? null,
      input.reviewerAgent,
      input.shard ?? '',
      input.round,
      input.verdict,
      input.treeStamp,
      input.reason ?? null,
      input.said ? input.said.slice(0, 8000) : null,
      host.core.clock.now(),
    );
    host.core.emit({ table: 'reviews', op: 'insert', id, runId: input.runId });
    return host.core.get<Review>(`SELECT ${REVIEW_COLUMNS} FROM reviews WHERE id = ?`, id) as Review;
  });
}

/** What one build-and-review's checks found, oldest first (or a whole job's, by its run). */
export function listFindings(host: OrchestrationStoreHost, by: { loopId: string } | { runId: string }): ReviewFinding[] {
  return 'loopId' in by
    ? host.core.all<ReviewFinding>(`SELECT ${FINDING_COLUMNS} FROM review_findings WHERE loop_id = ? ORDER BY id`, by.loopId)
    : host.core.all<ReviewFinding>(`SELECT ${FINDING_COLUMNS} FROM review_findings WHERE run_id = ? ORDER BY id`, by.runId);
}

// Loops

export function createLoop(host: OrchestrationStoreHost, input: { runId: string; callerSessionId: string; kind: Loop['kind']; title: string; maxRounds: number; config: Json }): Loop {
  return host.core.transaction(() => {
    const id = host.core.ids.next();
    host.core.run(
      `INSERT INTO loops (id, run_id, caller_session_id, kind, title, state, round, max_rounds, config_json, created_at) VALUES (?, ?, ?, ?, ?, 'running', 1, ?, ?, ?)`,
      id,
      input.runId,
      input.callerSessionId,
      input.kind,
      input.title,
      input.maxRounds,
      JSON.stringify(input.config),
      host.core.clock.now(),
    );
    host.core.emit({ table: 'loops', op: 'insert', id, runId: input.runId });
    return host.getLoop(id) as Loop;
  });
}

export function getLoop(host: OrchestrationStoreHost, id: string): Loop | undefined {
  const row = host.core.get<Omit<Loop, 'config'> & { configJson: string }>(`SELECT ${LOOP_COLUMNS} FROM loops WHERE id = ?`, id);
  if (!row) {
    return undefined;
  }
  const { configJson, ...rest } = row;
  return { ...rest, config: JSON.parse(configJson) as Json };
}

/** A loop ends once. */
export function endLoop(host: OrchestrationStoreHost, id: string, to: Exclude<LoopState, 'running'>, detail: { reason?: string; receiptPath?: string } = {}): Outcome<Loop> {
  return host.core.move({
    table: 'loops',
    id,
    to,
    map: LOOP_TRANSITIONS,
    read: (key) => host.getLoop(key),
    set: { ended_at: host.core.clock.now(), ended_reason: detail.reason ?? null, receipt_path: detail.receiptPath ?? null },
    event: (loop) => ({ id: loop.id, runId: loop.runId }),
  });
}

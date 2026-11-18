import { createRunKeyResolver } from './RunKey';
import type { TraceEvent } from './Trace';

/**
 * The session review (docs/design/session-trace.md, slice 6): reads journal events, oldest
 * first, and names what went wrong in each run: a stage that gave nothing and was passed, a
 * hand-off that lost its context, rounds spent in vain. Pure: no VS Code, no file or network
 * access. Journal text is written by models, runners and repositories and the digest is read
 * by an agent, so a finding is structure only: every string in it is a constant listed here,
 * or a name or id that matches a strict pattern (`?` otherwise). No tool title, free text or
 * hash is ever copied.
 */

export type ReviewRule = 'empty-stage-passed' | 'fresh-session' | 'fallback-session' | 'stage-session-lost'
  | 'loop-rounds' | 'check-failed-again' | 'repeated-task' | 'stage-rerun';
export type ReviewClass = 'empty stage' | 'lost context' | 'wasted rounds';
export type ReviewSeverity = 'problem' | 'warning';
export type ReviewStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled' | 'other' | 'none';

/** The numbers a finding carries; which ones depends on its rule. */
export interface ReviewCounts {
  /** `empty-stage-passed`: read-only permission refusals in the stage. */
  readOnlyRefusals?: number;
  /** `loop-rounds`, `check-failed-again`: the loop's last round. */
  rounds?: number;
  /** `loop-rounds`, `check-failed-again`: the longest row of failed checks. */
  failedChecksInARow?: number;
  /** `repeated-task`: how many times the same task went out. */
  times?: number;
  /** `stage-rerun`: how many times the stage started. */
  starts?: number;
}

export interface ReviewFinding {
  rule: ReviewRule;
  class: ReviewClass;
  severity: ReviewSeverity;
  /** The run's id, as the Run Theater keys it. */
  run: string;
  wf?: string;
  stage?: string;
  round?: number;
  agent?: string;
  handoff?: string;
  sessionId?: string;
  /** Who let an empty stage pass (a `wf.gate`). */
  by?: 'gate' | 'user';
  stopReason?: ReviewStopReason;
  counts: ReviewCounts;
  /** The `seq` numbers of the events that prove it, ascending. */
  evidence: number[];
}

export interface ReviewRun { id: string; findings: ReviewFinding[] }

export interface SessionReview {
  /** Every run the events name, in the order they first appear. */
  runs: ReviewRun[];
  /** Entries that were events. */
  events: number;
  /** Entries that were not events, and events of a type a rule reads that could not be used. */
  skipped: number;
}

export interface ReviewOptions {
  /** A review loop with this many rounds is reported (default 3). */
  maxLoopRounds?: number;
  /** A stage started this many times is reported (default 3). */
  maxStageRounds?: number;
}

const CLASS: Record<ReviewRule, ReviewClass> = {
  'empty-stage-passed': 'empty stage',
  'fresh-session': 'lost context',
  'fallback-session': 'lost context',
  'stage-session-lost': 'lost context',
  'loop-rounds': 'wasted rounds',
  'check-failed-again': 'wasted rounds',
  'repeated-task': 'wasted rounds',
  'stage-rerun': 'wasted rounds',
};
const STOP_REASONS = new Set<ReviewStopReason>(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);
const NAME_RE = /^[A-Za-z0-9 ._#@-]{1,64}$/;
const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;

/** An agent, stage or workflow name as it may be shown; `?` when it does not match the pattern. */
const safeName = (v: string | undefined): string | undefined => (v === undefined ? undefined : NAME_RE.test(v) ? v : '?');
/** A run, workflow, hand-off or session id as it may be shown; `?` when it does not match. */
const safeId = (v: string | undefined): string | undefined => (v === undefined ? undefined : ID_RE.test(v) ? v : '?');
/** `Architect#2` and `Architect@codex` are `Architect`. */
const baseName = (agent: string): string => agent.split(/[@#]/)[0];

/** The event types a rule reads; any other type is ignored and not counted as skipped. */
const READ = new Set(['wf.start', 'wf.stage.start', 'wf.stage.end', 'wf.end', 'wf.gate', 'handoff.request', 'handoff.session', 'loop.round', 'perm.decided', 'turn.start']);

/** An event a rule reads, copied into plain typed fields once, so no rule touches journal objects. */
interface Ev {
  pos: number;
  seq: number;
  type: string;
  key?: string;
  wf?: string;
  stage?: string;
  round?: number;
  agent?: string;
  sessionId?: string;
  handoff?: string;
  callee?: string;
  callerSession?: string;
  parentSession?: string;
  taskHash?: string;
  parallel?: boolean;
  reused?: boolean;
  fallback?: boolean;
  sessionReused?: boolean;
  empty?: boolean;
  error?: boolean;
  stopReason: ReviewStopReason;
  status?: string;
  stages?: string[];
  passed?: boolean;
  by?: string;
  kind?: string;
  checkPassed?: boolean | null;
  criticVerdict?: string | null;
  mechanism?: string;
  /** An optional field a rule reads is present with the wrong type: the event is not used. */
  badField: boolean;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
/** A count or position: a non-negative safe integer, as the journal writes `seq` and `round`; anything else is a wrong type. */
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);

function stopReasonOf(v: unknown): ReviewStopReason {
  if (v === undefined || v === null) { return 'none'; }
  return typeof v === 'string' && STOP_REASONS.has(v as ReviewStopReason) ? v as ReviewStopReason : 'other';
}

type FieldKind = 'string' | 'number' | 'boolean' | 'array';
/**
 * The optional fields the rules read on each type. Absent (or null) is fine; present with
 * another type makes the event unusable, so it is counted in `skipped` instead of being read
 * as if the field were absent. Required fields are checked in `usable`.
 */
const OPTIONAL: Record<string, Array<[string, FieldKind]>> = {
  'wf.start': [['stages', 'array']],
  'wf.end': [['status', 'string']],
  'wf.stage.start': [['agent', 'string'], ['sessionId', 'string'], ['round', 'number'], ['sessionReused', 'boolean']],
  'wf.stage.end': [['sessionId', 'string'], ['round', 'number'], ['empty', 'boolean'], ['error', 'boolean'], ['stopReason', 'string']],
  'wf.gate': [['by', 'string']],
  'handoff.request': [['parallel', 'boolean'], ['taskHash', 'string'], ['callerSession', 'string'], ['wf', 'string'], ['stage', 'string']],
  'handoff.session': [['reused', 'boolean'], ['fallback', 'boolean'], ['sessionId', 'string'], ['callee', 'string'], ['round', 'number']],
  'loop.round': [['parentSession', 'string'], ['wf', 'string'], ['stage', 'string']],
};

function hasBadField(f: Record<string, unknown>, type: string): boolean {
  return (OPTIONAL[type] ?? []).some(([name, kind]) => {
    const v = f[name];
    if (v === undefined || v === null) { return false; }
    if (kind === 'array') { return !Array.isArray(v); }
    if (kind === 'number') { return num(v) === undefined; }
    return typeof v !== kind;
  });
}

function snapshot(f: Record<string, unknown>, type: string, seq: number, key: string | undefined, pos: number): Ev {
  const stages = Array.isArray(f.stages)
    ? (f.stages as unknown[]).map(s => (s && typeof s === 'object' ? str((s as Record<string, unknown>).stage) : undefined) ?? '')
    : undefined;
  return {
    pos, seq, type, key,
    wf: str(f.wf), stage: str(f.stage), round: num(f.round), agent: str(f.agent), sessionId: str(f.sessionId),
    handoff: str(f.handoff), callee: str(f.callee), callerSession: str(f.callerSession), parentSession: str(f.parentSession),
    taskHash: str(f.taskHash), parallel: bool(f.parallel), reused: bool(f.reused), fallback: bool(f.fallback),
    sessionReused: bool(f.sessionReused), empty: bool(f.empty), error: bool(f.error),
    stopReason: type === 'wf.stage.end' ? stopReasonOf(f.stopReason) : 'none',
    status: str(f.status), stages, passed: bool(f.passed), by: str(f.by), kind: str(f.kind),
    checkPassed: f.checkPassed === null ? null : bool(f.checkPassed),
    criticVerdict: f.criticVerdict === null ? null : str(f.criticVerdict),
    mechanism: str(f.mechanism),
    badField: hasBadField(f, type),
  };
}

/** Whether an event of a read type has the fields its rules need (and a run, except gates, which match by workflow). */
function usable(e: Ev): boolean {
  if (e.badField) { return false; }
  switch (e.type) {
    case 'turn.start': return !!e.key && !!e.sessionId && !!e.agent;
    case 'perm.decided': return !!e.key && !!e.sessionId && !!e.mechanism;
    case 'wf.start':
    case 'wf.end': return !!e.key && !!e.wf;
    case 'wf.stage.start':
    case 'wf.stage.end': return !!e.key && !!e.wf && !!e.stage;
    case 'wf.gate': return !!e.wf && !!e.stage && e.passed !== undefined;
    case 'handoff.request': return !!e.key && !!e.handoff && !!e.callee;
    case 'handoff.session': return !!e.key && !!e.handoff;
    // (a review loop's round must say how its check and critic went: true, false or null, a verdict or null)
    case 'loop.round': return !!e.key && !!e.kind && e.round !== undefined
      && (e.kind !== 'review-loop' || (e.checkPassed !== undefined && e.criticVerdict !== undefined));
    default: return false;
  }
}

const limitOf = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : fallback);

/**
 * Review a run journal's events (oldest first, as `TraceJournal.recent()` or `parseTraceJsonl`
 * give them). Never throws: entries that are not events, and events a rule cannot use, are
 * counted in `skipped`.
 */
export function reviewSession(events: readonly unknown[], options: ReviewOptions = {}): SessionReview {
  const runs = new Map<string, ReviewRun>();
  const read: Ev[] = [];
  let count = 0;
  let skipped = 0;
  let maxLoopRounds = 3;
  let maxStageRounds = 3;
  try {
    maxLoopRounds = limitOf(options?.maxLoopRounds, 3);
    maxStageRounds = limitOf(options?.maxStageRounds, 3);
  } catch { /* (options that throw: defaults) */ }
  const list = Array.isArray(events) ? events : [];
  const runKey = createRunKeyResolver();

  for (const entry of list) {
    try {
      const f = entry as Record<string, unknown>;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof f.type !== 'string' || num(f.seq) === undefined) {
        skipped++;
        continue;
      }
      count++;
      // (every event goes through the resolver, like the theater's, so the run keys match)
      const key = runKey(entry as TraceEvent);
      if (key && !runs.has(key)) { runs.set(key, { id: safeId(key) ?? '?', findings: [] }); }
      if (!READ.has(f.type)) { continue; }
      const e = snapshot(f, f.type, f.seq as number, key, read.length);
      if (usable(e)) { read.push(e); } else { skipped++; }
    } catch {
      skipped++;
    }
  }

  const rules: Array<() => Found[]> = [
    () => emptyStagePassed(read), () => sessionRules(read), () => stageSessionLost(read), () => loopRules(read, maxLoopRounds),
    () => repeatedTask(read), () => stageRerun(read, maxStageRounds),
  ];
  for (const rule of rules) {
    try {
      for (const { key, finding } of rule()) { runs.get(key)?.findings.push(finding); }
    } catch { /* (a rule bug never breaks the caller: the other rules' findings are kept) */ }
  }
  for (const run of runs.values()) { run.findings.sort(byImportance); }
  return { runs: [...runs.values()], events: count, skipped };
}

/** Problems first, then by their first evidence. */
function byImportance(a: ReviewFinding, b: ReviewFinding): number {
  return Number(a.severity !== 'problem') - Number(b.severity !== 'problem') || (a.evidence[0] ?? 0) - (b.evidence[0] ?? 0);
}

/** A finding with its raw run key (its shown `run` may be `?`). */
interface Found { key: string; finding: ReviewFinding }

type Where = Partial<Pick<Ev, 'wf' | 'stage' | 'round' | 'agent' | 'handoff' | 'sessionId'>> & { by?: 'gate' | 'user'; stopReason?: ReviewStopReason };

function finding(rule: ReviewRule, severity: ReviewSeverity, key: string, where: Where, counts: ReviewCounts, evidence: Array<number | undefined>): Found {
  const out: ReviewFinding = { rule, class: CLASS[rule], severity, run: safeId(key) ?? '?', counts, evidence: [] };
  if (where.wf !== undefined) { out.wf = safeId(where.wf); }
  if (where.stage !== undefined) { out.stage = safeName(where.stage); }
  if (where.round !== undefined) { out.round = where.round; }
  if (where.agent !== undefined) { out.agent = safeName(where.agent); }
  if (where.handoff !== undefined) { out.handoff = safeId(where.handoff); }
  if (where.sessionId !== undefined) { out.sessionId = safeId(where.sessionId); }
  if (where.by) { out.by = where.by; }
  if (where.stopReason) { out.stopReason = where.stopReason; }
  out.evidence = [...new Set(evidence.filter((s): s is number => s !== undefined))].sort((a, b) => a - b);
  return { key, finding: out };
}

/** Push `item` onto the list kept under `key`. */
function pushTo<K, V>(map: Map<K, V[]>, key: K, item: V): void {
  const list = map.get(key);
  if (list) { list.push(item); } else { map.set(key, [item]); }
}

/** Index of the last event in `list` (ascending `pos`) with `pos` below `pos`, or -1. */
function lastBefore(list: readonly Ev[], pos: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].pos < pos) { lo = mid + 1; } else { hi = mid; }
  }
  return lo - 1;
}

const pair = (a: string | undefined, b: string | undefined): string => JSON.stringify([a ?? null, b ?? null]);

/**
 * An empty stage end the workflow went on from (unless a gate refused it). The events are
 * indexed once (per workflow, per stage's gates, per session's read-only refusals), so a long
 * journal costs n log n, not n squared: a parsed file can hold tens of thousands of events.
 */
function emptyStagePassed(read: Ev[]): Found[] {
  const byWf = new Map<string, Ev[]>();
  const indexInWf = new Map<Ev, number>();
  const firstWfStart = new Map<string, Ev>();
  const gates = new Map<string, Ev[]>();
  const refusals = new Map<string, Ev[]>();
  const startOf = new Map<Ev, Ev>();
  const lastStart = new Map<string, Ev>();
  for (const x of read) {
    if (x.wf !== undefined) {
      const list = byWf.get(x.wf) ?? [];
      if (!list.length) { byWf.set(x.wf, list); }
      indexInWf.set(x, list.length);
      list.push(x);
    }
    if (x.type === 'wf.start' && x.wf !== undefined && !firstWfStart.has(x.wf)) { firstWfStart.set(x.wf, x); }
    if (x.type === 'wf.gate') { pushTo(gates, pair(x.wf, x.stage), x); }
    if (x.type === 'perm.decided' && x.mechanism === 'read-only' && x.sessionId) { pushTo(refusals, x.sessionId, x); }
    if (x.type === 'wf.stage.start') { lastStart.set(pair(x.wf, x.stage), x); }
    if (x.type === 'wf.stage.end') {
      const start = lastStart.get(pair(x.wf, x.stage));
      if (start) { startOf.set(x, start); }
    }
  }
  // (for each workflow event, the next stage start and the next workflow end after it)
  const nextStart = new Map<Ev, Ev>();
  const nextEnd = new Map<Ev, Ev>();
  for (const list of byWf.values()) {
    let start: Ev | undefined;
    let end: Ev | undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      if (start) { nextStart.set(list[i], start); }
      if (end) { nextEnd.set(list[i], end); }
      if (list[i].type === 'wf.stage.start') { start = list[i]; }
      if (list[i].type === 'wf.end') { end = list[i]; }
    }
  }
  const stageOrder = new Map<string, Map<string, number>>();
  const orderOf = (wf: string | undefined): Map<string, number> | undefined => {
    const stages = wf === undefined ? undefined : firstWfStart.get(wf)?.stages;
    if (!stages || wf === undefined) { return undefined; }
    let order = stageOrder.get(wf);
    if (!order) {
      order = new Map();
      stages.forEach((name, i) => { if (!order?.has(name)) { order?.set(name, i); } });
      stageOrder.set(wf, order);
    }
    return order;
  };

  const out: Found[] = [];
  for (const end of read) {
    if (end.type !== 'wf.stage.end' || end.empty !== true || end.error === true || !end.key || indexInWf.get(end) === undefined) { continue; }
    const next = nextStart.get(end);
    const wfEnd = next ? undefined : nextEnd.get(end);
    let wentOn: boolean;
    if (next) {
      const order = orderOf(end.wf);
      if (order) {
        const from = order.get(end.stage ?? '') ?? -1;
        wentOn = from >= 0 && (order.get(next.stage ?? '') ?? -1) > from;
      } else {
        wentOn = next.stage !== end.stage;
      }
    } else {
      wentOn = wfEnd?.status === 'done';
    }
    if (!wentOn) { continue; }
    const boundary = next?.pos ?? wfEnd?.pos ?? read.length;
    // (the last gate for this stage before the boundary, if it came after the end)
    const stageGates = gates.get(pair(end.wf, end.stage)) ?? [];
    const g = lastBefore(stageGates, boundary);
    const gate = g >= 0 && stageGates[g].pos > end.pos ? stageGates[g] : undefined;
    if (gate?.passed === false) { continue; }
    const by = gate?.by === 'user' || gate?.by === 'gate' ? gate.by : undefined;
    const start = startOf.get(end);
    let refused: Ev[] = [];
    if (end.sessionId) {
      const list = refusals.get(end.sessionId) ?? [];
      refused = list.slice(lastBefore(list, (start?.pos ?? -1) + 1) + 1, lastBefore(list, end.pos) + 1);
    }
    out.push(finding('empty-stage-passed', by === 'user' ? 'warning' : 'problem', end.key,
      { wf: end.wf, stage: end.stage, round: end.round, agent: start?.agent, sessionId: end.sessionId, by, stopReason: end.stopReason },
      { readOnlyRefusals: refused.length },
      [start?.seq, ...refused.map(r => r.seq), end.seq, gate?.seq, (next ?? wfEnd)?.seq]));
  }
  return out;
}

/** `fresh-session` and `fallback-session`, both read from `handoff.session`. */
function sessionRules(read: Ev[]): Found[] {
  // (the first request of each hand-off in each run, and turn starts per run and base agent name)
  const firstRequest = new Map<string, Ev>();
  const turns = new Map<string, Ev[]>();
  for (const x of read) {
    if (x.type === 'handoff.request') {
      const k = pair(x.key, x.handoff);
      if (!firstRequest.has(k)) { firstRequest.set(k, x); }
    }
    if (x.type === 'turn.start') { pushTo(turns, pair(x.key, baseName(x.agent ?? '')), x); }
  }
  // (for each turn start, the index of the latest earlier one of the group from another session)
  const otherSession = new Map<Ev, number>();
  for (const list of turns.values()) {
    for (let i = 1; i < list.length; i++) {
      otherSession.set(list[i], list[i - 1].sessionId !== list[i].sessionId ? i - 1 : otherSession.get(list[i - 1]) ?? -1);
    }
  }
  const out: Found[] = [];
  for (const s of read) {
    if (s.type !== 'handoff.session' || !s.key) { continue; }
    const first = firstRequest.get(pair(s.key, s.handoff));
    const req = first && first.pos < s.pos ? first : undefined;
    const callee = s.callee ?? req?.callee;
    if (s.fallback === true) {
      out.push(finding('fallback-session', 'warning', s.key, { agent: callee, handoff: s.handoff, sessionId: s.sessionId, round: s.round }, {}, [req?.seq, s.seq]));
      continue;
    }
    if (s.reused !== false || !s.sessionId || !callee || !req || req.parallel !== false) { continue; }
    const agent = baseName(callee);
    const list = turns.get(pair(s.key, agent)) ?? [];
    const i = lastBefore(list, s.pos);
    const t = i < 0 ? -1 : list[i].sessionId !== s.sessionId ? i : otherSession.get(list[i]) ?? -1;
    const turn = t >= 0 ? list[t] : undefined;
    if (!turn) { continue; }
    out.push(finding('fresh-session', 'warning', s.key, { agent: callee, handoff: s.handoff, sessionId: s.sessionId, round: s.round }, {}, [turn.seq, req.seq, s.seq]));
  }
  return out;
}

/** A plain stage that did not get its agent's earlier session back. */
function stageSessionLost(read: Ev[]): Found[] {
  const out: Found[] = [];
  // (the latest stage start so far per workflow and base agent name)
  const last = new Map<string, Ev>();
  for (const st of read) {
    if (st.type !== 'wf.stage.start' || !st.agent) { continue; }
    const k = pair(st.wf, baseName(st.agent));
    const earlier = last.get(k);
    last.set(k, st);
    if (st.sessionReused !== false || !st.key || !earlier) { continue; }
    out.push(finding('stage-session-lost', 'warning', st.key, { wf: st.wf, stage: st.stage, round: st.round, agent: st.agent, sessionId: st.sessionId }, {}, [earlier.seq, st.seq]));
  }
  return out;
}

/** `loop-rounds` and `check-failed-again`, at most one of each per review loop. */
function loopRules(read: Ev[], maxLoopRounds: number): Found[] {
  const loops: Ev[][] = [];
  const current = new Map<string, Ev[]>();
  for (const r of read) {
    if (r.type !== 'loop.round' || r.kind !== 'review-loop' || r.round === undefined) { continue; }
    const group = JSON.stringify([r.key, r.parentSession ?? null, r.wf ?? null, r.stage ?? null]);
    let loop = current.get(group);
    // (a round not higher than the last one is a new loop)
    if (!loop || r.round <= (loop.at(-1)?.round ?? 0)) {
      loop = [];
      loops.push(loop);
      current.set(group, loop);
    }
    loop.push(r);
  }
  const out: Found[] = [];
  for (const loop of loops) {
    const last = loop.at(-1);
    if (!last?.key || last.round === undefined) { continue; }
    let row = 0;
    let longest = 0;
    for (const r of loop) {
      // (only `false` continues a row: a round with no check ran ends it)
      row = r.checkPassed === false ? row + 1 : 0;
      longest = Math.max(longest, row);
    }
    const lastFailed = last.checkPassed === false;
    const notApproved = last.criticVerdict === null || (typeof last.criticVerdict === 'string' && last.criticVerdict !== 'approved' && last.criticVerdict !== 'skipped');
    const where: Where = { wf: last.wf, stage: last.stage, round: last.round, sessionId: last.parentSession };
    const counts: ReviewCounts = { rounds: last.round, failedChecksInARow: longest };
    const seqs = loop.map(r => r.seq);
    if (last.round >= maxLoopRounds || lastFailed || notApproved) {
      out.push(finding('loop-rounds', lastFailed || notApproved ? 'problem' : 'warning', last.key, where, { ...counts }, seqs));
    }
    if (longest >= 2) { out.push(finding('check-failed-again', 'warning', last.key, where, { ...counts }, seqs)); }
  }
  return out;
}

/** The same task to the same agent from the same caller session, twice or more in a run. */
function repeatedTask(read: Ev[]): Found[] {
  const groups = new Map<string, Ev[]>();
  for (const r of read) {
    if (r.type !== 'handoff.request' || !r.taskHash || !r.callerSession || !r.callee || !r.key) { continue; }
    const group = JSON.stringify([r.key, r.callerSession, baseName(r.callee), r.taskHash]);
    pushTo(groups, group, r);
  }
  const out: Found[] = [];
  for (const list of groups.values()) {
    const first = list[0];
    if (list.length < 2 || !first.key) { continue; }
    out.push(finding('repeated-task', 'warning', first.key, { agent: baseName(first.callee ?? ''), sessionId: first.callerSession, wf: first.wf, stage: first.stage },
      { times: list.length }, list.map(r => r.seq)));
  }
  return out;
}

/** A workflow stage started `maxStageRounds` times or more (counted: the `round` field is not used). */
function stageRerun(read: Ev[], maxStageRounds: number): Found[] {
  const groups = new Map<string, Ev[]>();
  for (const r of read) {
    if (r.type !== 'wf.stage.start' || !r.key) { continue; }
    const group = JSON.stringify([r.key, r.wf, r.stage]);
    pushTo(groups, group, r);
  }
  const out: Found[] = [];
  for (const list of groups.values()) {
    const last = list[list.length - 1];
    if (list.length < maxStageRounds || !last.key) { continue; }
    out.push(finding('stage-rerun', 'warning', last.key, { wf: last.wf, stage: last.stage, agent: last.agent }, { starts: list.length }, list.map(r => r.seq)));
  }
  return out;
}

const MAX_LINES = 40;
const MAX_CHARS = 8000;
/** Room kept for the last "not shown" line. */
const TAIL_ROOM = 80;
const MAX_EVIDENCE = 8;
const RULES = new Set<string>(Object.keys(CLASS));
const COUNT_LABEL: Array<[keyof ReviewCounts, string]> = [
  ['readOnlyRefusals', 'read-only refusals'], ['rounds', 'rounds'], ['failedChecksInARow', 'failed checks in a row'], ['times', 'times'], ['starts', 'starts'],
];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const shownNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const shownName = (v: unknown): string | undefined => (typeof v === 'string' ? safeName(v) : undefined);
const shownId = (v: unknown): string | undefined => (typeof v === 'string' ? safeId(v) : undefined);

/** One digest line; every value is checked again, so a hand-made review cannot bring text in. */
function digestLine(f: ReviewFinding): string {
  const rule = RULES.has(f.rule) ? f.rule : '?';
  const parts = [`- ${f.severity === 'problem' ? 'problem' : 'warning'} \`${rule}\` (${CLASS[f.rule as ReviewRule] ?? '?'}), run \`${shownId(f.run) ?? '?'}\``];
  const wf = shownId(f.wf);
  const stage = shownName(f.stage);
  const round = shownNum(f.round);
  const agent = shownName(f.agent);
  const handoff = shownId(f.handoff);
  const session = shownId(f.sessionId);
  if (wf) { parts.push(`workflow \`${wf}\``); }
  if (stage) { parts.push(`stage \`${stage}\``); }
  if (round !== undefined) { parts.push(`round ${round}`); }
  if (agent) { parts.push(`agent \`${agent}\``); }
  if (handoff) { parts.push(`hand-off \`${handoff}\``); }
  if (session) { parts.push(`session \`${session}\``); }
  if (f.by === 'user' || f.by === 'gate') { parts.push(`passed by ${f.by}`); }
  if (f.stopReason) { parts.push(`stop reason ${STOP_REASONS.has(f.stopReason) || f.stopReason === 'none' ? f.stopReason : 'other'}`); }
  for (const [k, label] of COUNT_LABEL) {
    const n = shownNum(f.counts?.[k]);
    if (n !== undefined) { parts.push(`${label} ${n}`); }
  }
  const seqs = (Array.isArray(f.evidence) ? f.evidence : []).filter((s): s is number => shownNum(s) !== undefined);
  if (seqs.length) {
    const more = seqs.length - MAX_EVIDENCE;
    parts.push(`events ${seqs.slice(0, MAX_EVIDENCE).join(', ')}${more > 0 ? ` and ${more} more` : ''}`);
  }
  return parts.join(', ');
}

/**
 * The findings as short Markdown for an agent: problems first, then by first evidence; at most
 * 40 finding lines and under 8,000 characters, with a last line saying how many are not shown.
 */
export function formatReviewDigest(review: SessionReview): string {
  const all = (Array.isArray(review?.runs) ? review.runs : []).flatMap(r => (Array.isArray(r?.findings) ? r.findings : [])).sort(byImportance);
  if (!all.length) { return 'Session review: no findings.'; }
  const problems = all.filter(f => f.severity === 'problem').length;
  const lines = [`Session review: ${plural(all.length, 'finding')} (${plural(problems, 'problem')}, ${plural(all.length - problems, 'warning')}).`];
  let chars = lines[0].length;
  let shown = 0;
  for (const f of all) {
    const line = digestLine(f);
    if (shown >= MAX_LINES || chars + 1 + line.length > MAX_CHARS - TAIL_ROOM) { break; }
    lines.push(line);
    chars += 1 + line.length;
    shown++;
  }
  if (shown < all.length) { lines.push(`${plural(all.length - shown, 'more finding')} not shown.`); }
  return lines.join('\n');
}

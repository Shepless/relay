import * as fs from 'node:fs';
import * as nodePath from 'node:path';

import type { TraceEvent } from './Trace';

/**
 * The Run Theater's model: runs rebuilt from journal events (live from `TraceJournal.recent()`
 * and `onEvent`, or a past `events-*.jsonl` file). Pure: no VS Code, no I/O except the file
 * helpers at the end. Like the journal it holds no text: only agents, counts, verdicts, times
 * and the clipped titles the journal already keeps.
 */

export type TheaterStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'refused' | 'cut-off';

export interface TheaterPerm { t: string; title: string; kind?: string; outcome?: string; ms?: number }

export interface TheaterTurn {
  sessionId: string;
  agent?: string;
  kind?: string;
  startedAt: string;
  endedAt?: string;
  ms?: number;
  status: TheaterStatus;
  stopReason?: string | null;
  toolCount?: number;
  changedFiles?: number;
  round?: number;
  stage?: string;
  /** Hand-offs and consults this turn started (side-by-side lane cards when more than one). */
  lanes: TheaterLane[];
  perms: TheaterPerm[];
}

export interface TheaterLane {
  id: string;
  kind: 'handoff' | 'consult' | 'review-loop' | 'signoff';
  /** Opened from a turn's `parentSession` (review loops, sign-offs), not a hand-off event: its status follows its turns. */
  derived?: boolean;
  callee: string;
  as?: string;
  parallel: boolean;
  round?: number;
  sessionId?: string;
  startedAt: string;
  endedAt?: string;
  ms?: number;
  status: TheaterStatus;
  /** The result's status class (`done`, `failed`, `orphaned`, ...). */
  result?: string;
  files?: number;
  laneViolations?: number;
  forked?: boolean;
  turns: TheaterTurn[];
}

export interface TheaterRound { t: string; kind: string; round: number; checkPassed?: boolean | null; verdict?: string; findings?: number }

export interface TheaterStage { stage: string; agent?: string; loop?: string | null; gate?: string; status: 'todo' | 'running' | 'done' | 'failed' | 'cut-off'; startedAt?: string; ms?: number; approved?: boolean; rounds?: number; empty?: boolean }

export interface TheaterWorkflow { id: string; name: string; status: string; startedAt: string; ms?: number; stages: TheaterStage[] }

export interface TheaterSteer { t: string; mode: string; delivered?: string; chars?: number }

export interface TheaterTimelineItem { t: string; type: string; label: string }

export interface TheaterRun {
  /** The run ledger's id, else the chat's, else the session's. */
  id: string;
  runId?: string;
  chatId?: string;
  spec?: string;
  /** The first turn's agent and kind ("Lead · chat"). */
  label: string;
  startedAt: string;
  lastAt: string;
  active: boolean;
  /** Top-level turns (hand-off turns sit in their lanes). */
  turns: TheaterTurn[];
  workflows: TheaterWorkflow[];
  rounds: TheaterRound[];
  steers: TheaterSteer[];
  perms: { asked: number; pending: number };
  /** The latest events, oldest first (at most `timelineLimit`). */
  timeline: TheaterTimelineItem[];
  eventCount: number;
}

export interface TheaterModel {
  runs: TheaterRun[];
  events: number;
  firstAt?: string;
  lastAt?: string;
  /** Lines of a file that were not events (malformed or unknown envelope). */
  skipped: number;
  live: boolean;
}

export interface TheaterOptions {
  /** Live (the journal is still being written): unfinished work is running. Else it is `cut-off`. */
  live?: boolean;
  /** Most recent runs kept (default 50). */
  maxRuns?: number;
  /** Timeline items kept per run (default 150). */
  timelineLimit?: number;
  /** Only this run (a ledger run, chat or session id). */
  runId?: string;
  /** Lines skipped while parsing, carried into the model. */
  skipped?: number;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
const msBetween = (a: string, b: string) => Math.max(0, Date.parse(b) - Date.parse(a));

/** One line of the timeline: structure only (agents, counts, verdicts), never text. */
function timelineLabel(ev: TraceEvent): string {
  const f = ev as Record<string, unknown>;
  switch (ev.type) {
    case 'turn.start': return `${str(f.agent) ?? 'agent'} started a ${str(f.kind) ?? 'chat'} turn`;
    case 'turn.end': return `turn ended (${str(f.stopReason) ?? 'no stop reason'}, ${num(f.toolCount) ?? 0} tools, ${num(f.changedFilesCount) ?? 0} files)`;
    case 'turn.cancel': return 'turn cancelled';
    case 'handoff.request': return `${str(f.caller) ?? 'agent'} → ${str(f.as) ?? str(f.callee) ?? 'agent'}${f.parallel ? ' (parallel)' : ''}`;
    case 'handoff.session': return `${str(f.as) ?? str(f.callee) ?? 'agent'} has a session${f.worktree ? ' in its own worktree' : ''}`;
    case 'handoff.result': return `${str(f.callee) ?? 'agent'}: ${str(f.status) ?? (f.ok ? 'done' : 'failed')}, ${num(f.files) ?? 0} files`;
    case 'handoff.refused': return `hand-off to ${str(f.callee) ?? 'agent'} refused`;
    case 'handoff.nudge': return `${str(f.callee) ?? 'agent'} nudged to finish`;
    case 'consult.request': return `${str(f.caller) ?? 'agent'} consults ${str(f.callee) ?? 'agent'}`;
    case 'consult.result': return `${str(f.callee) ?? 'agent'} answered the consult${f.ok === false ? ' (failed)' : ''}`;
    case 'loop.round': return `${str(f.kind) ?? 'loop'} round ${num(f.round) ?? '?'}: check ${f.checkPassed === true ? 'passed' : f.checkPassed === false ? 'failed' : 'n/a'}, ${str(f.criticVerdict) ?? 'no verdict'}`;
    case 'wf.start': return `workflow ${str(f.name) ?? ''} started`;
    case 'wf.stage.start': return `stage ${str(f.stage) ?? '?'} (${str(f.agent) ?? 'agent'}) started`;
    case 'wf.stage.end': return `stage ${str(f.stage) ?? '?'} ended${f.approved === true ? ', approved' : f.approved === false ? ', not approved' : ''}${f.empty ? ', empty' : ''}`;
    case 'wf.end': return `workflow ${str(f.name) ?? ''} ${str(f.status) ?? 'ended'}`;
    case 'perm.ask': return `permission asked: ${str(f.title) ?? str(f.kind) ?? 'tool'}`;
    case 'perm.decided': return `permission ${str(f.outcome) ?? 'decided'}`;
    case 'steer': return `steering ${str(f.mode) ?? 'note'} queued (${num(f.chars) ?? 0} chars)`;
    case 'steer.delivered': return `steering delivered at ${str(f.at) ?? 'turn'} (${num(f.notes) ?? 1} notes)`;
    case 'spec.signoff': return `spec sign-off: ${str(f.decision) ?? '?'}`;
    default: return ev.type;
  }
}

/** The event types the theater draws; everything else (prompt.*, route.*, unknown) is counted and skipped. */
const DRAWN = new Set(['turn.start', 'turn.end', 'turn.cancel', 'handoff.request', 'handoff.session', 'handoff.result', 'handoff.refused', 'handoff.nudge',
  'consult.request', 'consult.result', 'loop.round', 'wf.start', 'wf.stage.start', 'wf.stage.end', 'wf.end', 'perm.ask', 'perm.decided', 'steer', 'steer.delivered', 'spec.signoff']);

/**
 * Rebuild runs from events (oldest first). A run is keyed by its ledger run id, else its chat,
 * else its session; events without those (permissions, prompt ends) find their run through the
 * session they name. Hand-off and consult turns go in the lane of the hand-off that started them;
 * any other turn whose `parentSession` has an open turn goes in a lane under that turn (one per
 * parent turn and session; a later round reopens it).
 */
export function buildTheaterModel(events: readonly TraceEvent[], opts: TheaterOptions = {}): TheaterModel {
  const live = opts.live ?? true;
  const limit = opts.timelineLimit ?? 150;
  const runs = new Map<string, TheaterRun>();
  const chatRun = new Map<string, string>();
  const sessionRun = new Map<string, string>();
  /** Open turns by session, newest last. */
  const openTurns = new Map<string, TheaterTurn[]>();
  const lanes = new Map<string, TheaterLane>();
  const laneBySession = new Map<string, TheaterLane>();
  const consultBySession = new Map<string, TheaterLane>();
  const workflows = new Map<string, TheaterWorkflow>();
  const permsByCall = new Map<string, { perm: TheaterPerm; run: TheaterRun }>();
  /** Derived lanes by parent turn, then by the child's session. */
  const derivedLanes = new Map<TheaterTurn, Map<string, TheaterLane>>();
  const derivedOf = new Map<TheaterTurn, TheaterLane>();

  /** Hand-off id -> run key, so a hand-off's later events find the run its request opened. */
  const handoffRun = new Map<string, string>();

  /**
   * Without a ledger run or chat (an `@relay` turn), a delegated event joins its caller's run
   * (caller, parent, hand-off) before its own session's: the child's session may be new, or may
   * have worked in another run earlier. Only then is a run of its own made.
   */
  const runFor = (ev: Record<string, unknown>, create: boolean): TheaterRun | undefined => {
    const runId = str(ev.runId);
    const chatId = str(ev.chatId);
    const own = str(ev.sessionId);
    const caller = str(ev.callerSession);
    const parent = str(ev.parentSession);
    const handoff = str(ev.handoff);
    let key = runId ?? (chatId ? chatRun.get(chatId) ?? chatId : undefined)
      ?? (caller ? sessionRun.get(caller) : undefined)
      ?? (parent && parent !== own ? sessionRun.get(parent) : undefined)
      ?? (handoff ? handoffRun.get(handoff) : undefined)
      ?? (own ? sessionRun.get(own) : undefined);
    const sessionId = own ?? caller ?? parent;
    if (!key && sessionId && create) { key = `session:${sessionId}`; }
    if (!key) { return undefined; }
    let run = runs.get(key);
    if (!run && !create) { return undefined; }
    if (!run) {
      const t = str(ev.t) ?? new Date(0).toISOString();
      run = { id: key, runId, chatId, label: '', startedAt: t, lastAt: t, active: false, turns: [], workflows: [], rounds: [], steers: [], perms: { asked: 0, pending: 0 }, timeline: [], eventCount: 0 };
      runs.set(key, run);
    }
    if (chatId) { run.chatId ??= chatId; chatRun.set(chatId, key); }
    if (runId) { run.runId ??= runId; }
    if (str(ev.spec)) { run.spec ??= str(ev.spec); }
    if (sessionId) { sessionRun.set(sessionId, key); }
    for (const s of [caller, parent]) { if (s && !sessionRun.has(s)) { sessionRun.set(s, key); } }
    if (handoff && ev.type === 'handoff.request') { handoffRun.set(handoff, key); }
    return run;
  };

  const openTurn = (sessionId: string | undefined) => (sessionId ? openTurns.get(sessionId)?.at(-1) : undefined);

  for (const ev of events) {
    if (!ev || typeof ev.type !== 'string' || !DRAWN.has(ev.type)) { continue; }
    const f = ev as Record<string, unknown>;
    const sessionId = str(f.sessionId);
    const run = runFor(f, ev.type === 'turn.start' || ev.type === 'handoff.request' || ev.type === 'wf.start' || ev.type === 'steer' || ev.type === 'consult.request' || ev.type === 'loop.round');
    if (!run) { continue; }
    run.eventCount++;
    run.lastAt = ev.t;
    run.timeline.push({ t: ev.t, type: ev.type, label: timelineLabel(ev) });
    if (run.timeline.length > limit * 2) { run.timeline.splice(0, run.timeline.length - limit); }

    switch (ev.type) {
      case 'turn.start': {
        if (!sessionId) { break; }
        const turn: TheaterTurn = { sessionId, agent: str(f.agent), kind: str(f.kind), startedAt: ev.t, status: 'running', round: num(f.round), stage: str(f.stage), lanes: [], perms: [] };
        const list = openTurns.get(sessionId) ?? [];
        list.push(turn);
        openTurns.set(sessionId, list);
        const lane = lanes.get(str(f.handoff) ?? '') ?? laneBySession.get(sessionId) ?? (f.kind === 'consult' ? consultBySession.get(sessionId) : undefined);
        const parentId = str(f.parentSession);
        const parentTurn = !lane && parentId && parentId !== sessionId ? openTurn(parentId) : undefined;
        if (lane) {
          lane.turns.push(turn);
        } else if (parentTurn) {
          // Delegated without a hand-off event (review loop, sign-off): a lane under the caller's turn
          const bySession = derivedLanes.get(parentTurn) ?? new Map<string, TheaterLane>();
          derivedLanes.set(parentTurn, bySession);
          let derived = bySession.get(sessionId);
          if (!derived) {
            derived = {
              id: `derived:${sessionId}:${ev.seq}`, kind: f.kind === 'review-loop' || f.kind === 'signoff' ? f.kind : 'handoff', derived: true,
              callee: turn.agent ?? 'agent', parallel: false, sessionId, startedAt: ev.t, status: 'running', turns: [],
            };
            bySession.set(sessionId, derived);
            parentTurn.lanes.push(derived);
          }
          Object.assign(derived, { status: 'running', endedAt: undefined, ms: undefined, round: turn.round ?? derived.round });
          derived.turns.push(turn);
          derivedOf.set(turn, derived);
        } else {
          run.turns.push(turn);
        }
        if (!run.label) { run.label = `${turn.agent ?? 'agent'} · ${turn.kind ?? 'chat'}`; }
        break;
      }
      case 'turn.end':
      case 'turn.cancel': {
        const list = sessionId ? openTurns.get(sessionId) : undefined;
        const turn = list?.pop();
        if (!turn) { break; }
        turn.endedAt = ev.t;
        turn.ms = num(f.ms) ?? msBetween(turn.startedAt, ev.t);
        if (ev.type === 'turn.cancel') { turn.status = 'cancelled'; } else {
          turn.stopReason = (f.stopReason as string | null | undefined) ?? null;
          turn.toolCount = num(f.toolCount);
          turn.changedFiles = num(f.changedFilesCount);
          turn.status = f.errorClass ? 'failed' : turn.stopReason === 'cancelled' ? 'cancelled' : 'done';
        }
        const derived = derivedOf.get(turn);
        if (derived && !derived.turns.some(t => t.status === 'running')) {
          Object.assign(derived, {
            status: turn.status, endedAt: ev.t, ms: msBetween(derived.startedAt, ev.t),
            files: derived.turns.reduce((sum, t) => sum + (t.changedFiles ?? 0), 0),
          });
        }
        break;
      }
      case 'handoff.request':
      case 'consult.request': {
        const consult = ev.type === 'consult.request';
        const id = consult ? `consult:${sessionId ?? ev.seq}:${ev.seq}` : str(f.handoff);
        if (!id) { break; }
        const lane: TheaterLane = {
          id, kind: consult ? 'consult' : 'handoff', callee: str(f.callee) ?? 'agent', as: str(f.as), parallel: !!f.parallel, round: num(f.round),
          sessionId: consult ? sessionId : undefined, startedAt: ev.t, status: 'running', forked: bool(f.forked), turns: [],
        };
        lanes.set(id, lane);
        if (consult && sessionId) { consultBySession.set(sessionId, lane); }
        // (under the caller's open turn; else at the run's top level)
        // (under the caller's open turn; else the run's latest running turn, else its latest)
        const caller = openTurn(str(f.callerSession) ?? str(f.parentSession))
          ?? [...run.turns].reverse().find(t => t.status === 'running') ?? run.turns.at(-1);
        if (caller) {
          caller.lanes.push(lane);
        } else {
          run.turns.push({ sessionId: str(f.callerSession) ?? 'caller', agent: str(f.caller), startedAt: ev.t, status: 'running', lanes: [lane], perms: [] });
        }
        break;
      }
      case 'handoff.session': {
        const lane = lanes.get(str(f.handoff) ?? '');
        if (lane && sessionId) {
          lane.sessionId = sessionId;
          lane.as = str(f.as) ?? lane.as;
          laneBySession.set(sessionId, lane);
        }
        break;
      }
      case 'handoff.result':
      case 'handoff.refused':
      case 'consult.result': {
        const lane = ev.type === 'consult.result' ? consultBySession.get(sessionId ?? '') : lanes.get(str(f.handoff) ?? '');
        if (!lane) { break; }
        lane.endedAt = ev.t;
        lane.ms = msBetween(lane.startedAt, ev.t);
        lane.status = ev.type === 'handoff.refused' ? 'refused' : f.ok === false ? 'failed' : 'done';
        lane.result = str(f.status) ?? lane.status;
        lane.files = num(f.files) ?? num(f.edits);
        lane.laneViolations = num(f.laneViolations);
        if (lane.sessionId && laneBySession.get(lane.sessionId) === lane) { laneBySession.delete(lane.sessionId); }
        break;
      }
      case 'loop.round':
        run.rounds.push({ t: ev.t, kind: str(f.kind) ?? 'review-loop', round: num(f.round) ?? run.rounds.length + 1, checkPassed: f.checkPassed as boolean | null | undefined, verdict: str(f.criticVerdict), findings: num(f.findingsCount) });
        break;
      case 'wf.start': {
        const id = str(f.wf) ?? `wf:${ev.seq}`;
        const stages = Array.isArray(f.stages) ? (f.stages as Array<Record<string, unknown>>) : [];
        const wf: TheaterWorkflow = {
          id, name: str(f.name) ?? 'workflow', status: 'running', startedAt: ev.t,
          stages: stages.map(s => ({ stage: str(s.stage) ?? '?', agent: str(s.agent), gate: str(s.gate), loop: (s.loop as string | null | undefined) ?? null, status: 'todo' })),
        };
        workflows.set(id, wf);
        run.workflows.push(wf);
        break;
      }
      case 'wf.stage.start':
      case 'wf.stage.end': {
        const wf = workflows.get(str(f.wf) ?? '');
        const name = str(f.stage);
        if (!wf || !name) { break; }
        let st = wf.stages.find(s => s.stage === name && s.status !== 'done') ?? wf.stages.find(s => s.stage === name);
        if (!st) { st = { stage: name, agent: str(f.agent), status: 'todo' }; wf.stages.push(st); }
        if (ev.type === 'wf.stage.start') {
          st.status = 'running';
          st.startedAt = ev.t;
          st.agent = str(f.agent) ?? st.agent;
        } else {
          st.status = f.error ? 'failed' : 'done';
          st.ms = st.startedAt ? msBetween(st.startedAt, ev.t) : undefined;
          st.approved = bool(f.approved);
          st.rounds = num(f.rounds);
          st.empty = bool(f.empty);
        }
        break;
      }
      case 'wf.end': {
        const wf = workflows.get(str(f.wf) ?? '');
        if (wf) { wf.status = str(f.status) ?? 'done'; wf.ms = num(f.ms); }
        break;
      }
      case 'perm.ask': {
        const perm: TheaterPerm = { t: ev.t, title: str(f.title) ?? str(f.kind) ?? 'tool', kind: str(f.kind) };
        (openTurn(sessionId) ?? run.turns.at(-1))?.perms.push(perm);
        run.perms.asked++;
        run.perms.pending++;
        permsByCall.set(`${sessionId}\n${str(f.toolCallId) ?? ''}`, { perm, run });
        break;
      }
      case 'perm.decided': {
        const key = `${sessionId}\n${str(f.toolCallId) ?? ''}`;
        const hit = permsByCall.get(key);
        if (!hit || hit.perm.outcome) { break; }
        hit.perm.outcome = str(f.outcome) ?? 'decided';
        hit.perm.ms = num(f.ms);
        hit.run.perms.pending = Math.max(0, hit.run.perms.pending - 1);
        break;
      }
      case 'steer':
        run.steers.push({ t: ev.t, mode: str(f.mode) ?? 'nudge', chars: num(f.chars) });
        break;
      case 'steer.delivered': {
        const waiting = run.steers.find(s => !s.delivered);
        if (waiting) { waiting.delivered = str(f.at) ?? 'turn'; }
        break;
      }
    }
  }

  // Work still open: running while the journal is live, cut off when replaying a past file
  const settle = (turn: TheaterTurn): boolean => {
    let open = turn.status === 'running';
    if (open && !live) { turn.status = 'cut-off'; open = false; }
    for (const lane of turn.lanes) {
      if (lane.status === 'running' && !live) { lane.status = 'cut-off'; }
      const laneOpen = lane.status === 'running';
      const inner = lane.turns.map(settle).some(Boolean);
      open = open || laneOpen || inner;
    }
    return open;
  };
  for (const run of runs.values()) {
    const turnsOpen = run.turns.map(settle).some(Boolean);
    for (const wf of run.workflows) {
      if (wf.status === 'running' && !live) { wf.status = 'cut-off'; }
      if (!live) { wf.stages.forEach(s => { if (s.status === 'running') { s.status = 'cut-off'; } }); }
    }
    run.active = live && (turnsOpen || run.workflows.some(w => w.status === 'running'));
    if (run.timeline.length > limit) { run.timeline = run.timeline.slice(-limit); }
    if (!run.label) { run.label = run.workflows[0]?.name ?? 'run'; }
  }

  let list = [...runs.values()];
  // (a session id finds the run it worked in: the Dashboard's card for a chat-less root sends one)
  if (opts.runId) { const bySession = sessionRun.get(opts.runId); list = list.filter(r => r.id === opts.runId || r.runId === opts.runId || r.chatId === opts.runId || r.id === bySession); }
  // (active runs first, then the latest)
  list.sort((a, b) => Number(b.active) - Number(a.active) || Date.parse(b.lastAt) - Date.parse(a.lastAt));
  list = list.slice(0, opts.maxRuns ?? 50);
  const drawn = events.filter(e => e && typeof e.t === 'string');
  return { runs: list, events: events.length, firstAt: drawn[0]?.t, lastAt: drawn.at(-1)?.t, skipped: opts.skipped ?? 0, live };
}

/**
 * A journal file's events. Readers skip what they do not know (docs/design/session-trace.md):
 * a line that is not JSON, not an object, or without the `{v: 1, t, seq, run, type}` envelope is
 * counted as skipped, never thrown on. Unknown types are kept (the model ignores them).
 */
export function parseTraceJsonl(text: string): { events: TraceEvent[]; skipped: number } {
  const events: TraceEvent[] = [];
  let skipped = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) { continue; }
    try {
      const ev = JSON.parse(line) as Partial<TraceEvent> | null;
      if (ev && typeof ev === 'object' && !Array.isArray(ev) && ev.v === 1 && typeof ev.t === 'string' && typeof ev.seq === 'number' && typeof ev.type === 'string' && typeof ev.run === 'string') {
        events.push(ev as TraceEvent);
      } else {
        skipped++;
      }
    } catch {
      skipped++;
    }
  }
  return { events, skipped };
}

/** Event file names the journal writes (`events-<yyyymmdd>-<run>[-<part>].jsonl`). */
export const TRACE_FILE_RE = /^events-\d{8}-[0-9a-z]+(?:-\d+)?\.jsonl$/;

export interface TraceFileInfo { name: string; path: string; mtime: number; size: number }

/** The journal's event files, newest first. Missing folder: none. */
export function listTraceFiles(dir: string): TraceFileInfo[] {
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter(n => TRACE_FILE_RE.test(n)); } catch { return []; }
  const out: TraceFileInfo[] = [];
  for (const name of names) {
    const p = nodePath.join(dir, name);
    try {
      const st = fs.statSync(p);
      if (st.isFile()) { out.push({ name, path: p, mtime: st.mtimeMs, size: st.size }); }
    } catch { /* gone since listing */ }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/**
 * A journal file by name, only inside `dir` and only a journal name (a page sends a name; it can
 * never make the host read any other file). Undefined when not one.
 */
export function resolveTraceFile(dir: string, nameOrPath: string): string | undefined {
  const name = nodePath.basename(nameOrPath);
  if (!TRACE_FILE_RE.test(name)) { return undefined; }
  const p = nodePath.join(dir, name);
  if (nodePath.isAbsolute(nameOrPath) && nodePath.resolve(nameOrPath) !== nodePath.resolve(p)) { return undefined; }
  return fs.existsSync(p) ? p : undefined;
}

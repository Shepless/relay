import * as vscode from 'vscode';

import type { SessionManager } from '../core/SessionManager';
import type { HandoffRecord } from '../team/Handoffs';
import type { QuotaRouter } from '../team/QuotaRouter';
import { describeSkip, effortAtLeast, executionRoutes, RATE_LIMIT, Route, RouteChoice, routeLabel, type Thoroughness } from '../team/ModelRouting';
import type { TurnOutcome } from './RelayChatParticipant';
import { log, logError } from '../utils/Logger';
import type { GateCards, WorkflowDeps } from '../workflows/WorkflowRunner';
import type { LedgerItem, RunLedgerStore, RunSessionRegistry } from '../workflows/RunLedger';
import type { SteeringMailbox } from '../team/Steering';

/** What a chat turn needs from the team (set once the hand-off hub and usage tracking exist). */
export interface TeamServices {
  quota: QuotaRouter;
  /** Workflow gate cards (Approve / Send back / Stop) waiting for the user. */
  gates: GateCards;
  /** Knowledge pinned (#area) for the work a session does: its hand-offs get it too. */
  pin(sessionId: string, brief: string | undefined): void;
  /** The Work view (a workflow's stage bar, its stages' sessions). */
  work?: WorkflowDeps['work'];
  /** Reports written in a turn: an Open report button each when it ends. */
  reports: { showButtons(stream: vscode.ChatResponseStream): void };
  /** Proposals made in a turn (notes, agents, knowledge): their cards are shown when it ends. */
  review: { showCards(stream: vscode.ChatResponseStream): void };
  recordsFor(stream: object): HandoffRecord[];
  // The fields below are optional until the extension wires them (callers without them still work)
  /** Run ledgers: one per chat turn, shared by its hand-offs, review loops and workflow stages. */
  ledgers?: RunLedgerStore;
  /** Which session plays which role in a run, so a later stage or round reuses it. */
  registry?: RunSessionRegistry;
  /** What a session's work runs under (its hand-offs inherit it); undefined clears it. */
  setSessionRunContext?(sessionId: string, ctx: { thoroughness?: Thoroughness; minEffort?: string; runId?: string } | undefined): void;
  /** What the Work view shows for a chat's work: its thoroughness, matched knowledge and artifacts. */
  setWorkMeta?(rootSessionId: string, meta: { thoroughness?: Thoroughness; knowledge?: Array<{ name: string; title: string; reason?: string }>; artifacts?: Array<{ id: string; kind: string; label: string; path: string }> }): void;
  /** Modules the user chose not to have a Knowledge Pack for (the Librarian stays quiet about them). */
  ignoredModules?(): string[];
  /** New modules without a Knowledge Pack found at the end of a turn (for the Team panel). */
  /** A session's last `submit_result`, read once (workflows take theirs so none pile up). */
  takeSubmittedResult?(sessionId: string): LedgerItem | undefined;
  recordUncoveredModules?(modules: Array<{ modulePath: string; addedLines: number; files: string[] }>): void;
  /** The user's steering notes for running work (a message sent to a busy chat, Nudge, Interrupt). */
  steering?: SteeringMailbox;
}

/** Where a turn runs: the route, and the session on that route's runner. */
export interface RouteSession {
  sessionId: string;
  /** A session new to this conversation (another runner's): it gets the conversation so far. */
  fresh: boolean;
}

/**
 * Run a turn on the agent's routes: from the planned one (`choice`: the first not used up,
 * or one picked on purpose, a rival family or a fast tier), moving through the other routes
 * not known to be used up, in priority order, when the turn still fails on a usage limit
 * (`executionRoutes`). `sessionOn` gives the session for a route (the current one on the
 * agent's own runner; another runner's copy of the agent otherwise); its index is the
 * route's position in that order.
 * `routes` empty: just `run` on the current session (the user picked a model themselves).
 */
export async function runOnRoutes(opts: {
  agentName: string;
  ownRunner: string;
  routes: Route[];
  choice?: RouteChoice & { reason?: string; fallbackReason?: string };
  /** A subagent block's header already shows why the route was picked: no notice for a pure re-ordering. */
  suppressReorderNotice?: boolean;
  /**
   * An effort floor (a Knowledge Pack's `min-effort`, a planned route's effort): a session
   * whose runner offers an effort option is raised to at least this, never lowered.
   */
  effort?: string;
  sessionManager: SessionManager;
  stream: vscode.ChatResponseStream;
  token: vscode.CancellationToken;
  sessionOn(route: Route, index: number): Promise<RouteSession>;
  run(session: RouteSession, route: Route | undefined): Promise<vscode.ChatResult>;
  current: RouteSession;
}): Promise<vscode.ChatResult> {
  const { agentName, ownRunner, stream, token, sessionManager } = opts;
  if (!opts.routes.length) {
    await raiseEffort(sessionManager, opts.current.sessionId, opts.effort, agentName);
    return opts.run(opts.current, undefined);
  }
  const ordered = executionRoutes(opts.routes, opts.choice);
  // ("used up" only for routes a limit really blocked; nothing when the first route runs)
  const notice = opts.choice ? describeSkip(agentName, opts.choice, ownRunner, { suppressPureReorder: opts.suppressReorderNotice }) : '';
  if (notice) { stream.markdown(`${notice}\n\n`); }
  let result: vscode.ChatResult = {};
  for (let i = 0; i < ordered.length; i++) {
    const route = ordered[i]!;
    if (i > 0) { stream.markdown(`\n\n_${agentName} hit a usage limit; retrying on **${routeLabel(route, ownRunner)}**._\n\n`); }
    const session = i === 0 ? opts.current : await opts.sessionOn(route, i);
    // (the first route's model too: a hand-off or an earlier fallback may have changed the session's)
    // (never a model the session's runner does not offer: another runner's model is reached by
    // its own session, Agent@Runner, never set on this one)
    if (route.model && (i > 0 || session.fresh || sessionModel(sessionManager, session.sessionId) !== route.model.toLowerCase())) {
      if (offersModel(sessionManager, session.sessionId, route.model) === false) {
        log(`${agentName}: model ${route.model} (${route.runner}) not offered by its session; left on ${sessionModel(sessionManager, session.sessionId) ?? 'its model'}`);
      } else {
        await sessionManager.setModel(session.sessionId, route.model).catch(e => logError(`${agentName}: model ${route.model} not set`, e));
      }
    }
    // (after the model: a model switch can reset or change the efforts offered)
    await raiseEffort(sessionManager, session.sessionId, opts.effort, agentName);
    result = await opts.run(session, route);
    const outcome = (result.metadata as { outcome?: TurnOutcome } | undefined)?.outcome;
    if (!outcome?.error || !RATE_LIMIT.test(outcome.error) || token.isCancellationRequested) { break; }
  }
  return result;
}

/**
 * Raise a session's effort (`thought_level`) to at least `floor`, snapped to a value its
 * runner offers. Never lowers the user's or the agent's pick; a runner with no effort
 * option is left as it is. Effort is not a permission, so a read-only agent gets it too.
 */
export async function raiseEffort(sessionManager: SessionManager, sessionId: string, floor: string | undefined, agentName: string): Promise<void> {
  if (!floor) { return; }
  const opt = sessionManager.getSession(sessionId)?.configOptions?.find(o => o.category === 'thought_level');
  if (!opt || opt.type !== 'select') { return; }
  const offered = opt.options.flatMap(o => ('group' in o ? o.options : [o])).map(o => String(o.value)).filter(v => v !== 'default');
  const current = 'currentValue' in opt && opt.currentValue !== 'default' ? String(opt.currentValue) : undefined;
  const wanted = effortAtLeast(current, floor, offered);
  if (!wanted || wanted.toLowerCase() === current?.toLowerCase()) { return; }
  log(`${agentName}: effort raised to ${wanted} (floor ${floor})`);
  await sessionManager.setOptionByCategory(sessionId, 'thought_level', wanted).catch(e => logError(`${agentName}: effort ${wanted} not set`, e));
}

/** What a fresh session on another runner is told first: the conversation so far (the latest turns). */
export function catchUp(turns: Array<{ prompt: string; response: string }>, agentName: string, kind: 'full' | 'missed' = 'full'): string {
  if (!turns.length) { return ''; }
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const recent = turns.slice(-8).map(t => `User: ${clip(t.prompt, 2000)}\n${agentName}: ${clip(t.response, 4000)}`);
  const head = kind === 'missed'
    ? [`While this conversation ran on another model (a usage limit or the user's choice), these turns happened${turns.length > 8 ? ' (the latest)' : ''}:`]
    : [`You are continuing a conversation that ${agentName} had on another model (it ran out of usage or the user switched model).`,
      `The conversation so far${turns.length > 8 ? ' (latest turns)' : ''}:`];
  return [...head, '', recent.join('\n\n'), '', '---', 'The new message:', '',].join('\n');
}

/** The end-of-turn card for a turn with hand-offs: who did what, which files, each verdict. */
export function summaryCard(records: HandoffRecord[]): string {
  const files = [...new Set(records.flatMap(r => r.files))];
  const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
  const gist = (r: HandoffRecord) => {
    const first = r.report.split(/\n\s*\n|(?<=[.!?])\s/)[0] ?? '';
    return cell(first.length > 140 ? `${first.slice(0, 137)}…` : first) || '—';
  };
  const rows = records.map(r => `| ${r.ok ? '✓' : '✗'} ${cell(r.agent)}${r.round > 1 ? ` (round ${r.round})` : ''} | ${r.ok ? gist(r) : cell(r.status)} | ${r.files.length ? r.files.map(f => `\`${cell(f)}\``).join(', ') : '—'} |`);
  return [
    '\n\n---\n\n**Team summary**', '',
    '| Agent | Result | Files |', '|---|---|---|', ...rows, '',
    files.length ? `${files.length} file${files.length === 1 ? '' : 's'} changed in all.` : 'No files changed.',
    '',
  ].join('\n');
}

/**
 * One-click next steps after a turn with hand-offs: send work back to an agent that
 * changed files, ask a reviewer (a read-only agent) or a failed agent again.
 */
export function followupsFor(records: HandoffRecord[]): vscode.ChatFollowup[] {
  const latest = new Map<string, HandoffRecord>();
  for (const r of records) { latest.set(r.agent, r); }
  const out: vscode.ChatFollowup[] = [];
  for (const r of [...latest.values()].reverse()) {
    if (r.files.length && !r.readOnly) {
      out.push({ label: `Send back to ${r.agent}`, prompt: `Hand this back to ${r.agent}: address the points raised above, then report back.` });
    } else {
      out.push({ label: `Ask ${r.agent} again`, prompt: `Ask ${r.agent} to look again${r.ok ? ' at the latest changes' : ' (it did not finish last time)'} and report back.` });
    }
  }
  return out.slice(0, 3);
}

/** The model a session is set to now (its config option, else its legacy model state), lower-cased. */
/** Whether a session's runner lists `model` (case-insensitive); undefined when it lists none. */
export function offersModel(sessionManager: SessionManager, sessionId: string, model: string): boolean | undefined {
  const s = sessionManager.getSession(sessionId);
  const opt = s?.configOptions?.find(o => o.category === 'model');
  const ids = opt && opt.type === 'select'
    ? opt.options.flatMap(o => ('group' in o ? o.options : [o])).map(o => String(o.value))
    : (s?.models?.availableModels ?? []).map(m => m.modelId);
  if (!ids.length) { return undefined; }
  return ids.some(id => id.toLowerCase() === model.toLowerCase());
}

function sessionModel(sessionManager: SessionManager, sessionId: string): string | undefined {
  const s = sessionManager.getSession(sessionId);
  const opt = s?.configOptions?.find(o => o.category === 'model');
  const v = opt && 'currentValue' in opt ? opt.currentValue : s?.models?.currentModelId;
  return v ? String(v).toLowerCase() : undefined;
}

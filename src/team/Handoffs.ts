import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import { EventEmitter } from 'node:events';
import * as nodePath from 'node:path';
import type { McpServer } from '@agentclientprotocol/sdk';

import type { SessionManager } from '../core/SessionManager';
import type { TurnRouter } from '../chat/TurnRouter';
import type { ChatTurnRunner, TurnOutcome } from '../chat/RelayChatParticipant';
import { claimInstance, getAgentConfigs, releaseInstance, variantName } from '../config/AgentConfig';
import { hasSubagentParts, pushSubagent, SubagentState } from '../chat/proposed';
import type { AgentDefinition } from './AgentDefinitions';
import { log, logError } from '../utils/Logger';
import { clipTitle, textStats, traceEvent, traceFields, type TurnTrace } from '../trace/Trace';
import { formatSessionModelLabel, type Route, type Thoroughness } from './ModelRouting';
import { runOnRoutes } from '../chat/TeamTurn';
import type { QuotaRouter } from './QuotaRouter';
import { checkLaneViolations, createWorktree, ownsProblem, findLaneOverlaps, finishWorktree, integrateWorktrees, removeWorktree, Worktree, worktreeBrief } from './Worktrees';
import { askUser, AskRequest } from './AskUser';
import { firstLine } from '../protocol/ToolNames';
import type { ReviewInbox } from './ReviewInbox';
import type { Reports } from '../reports/Reports';
import type { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
import type { KnowledgeHealthService } from './KnowledgeHealthService';
import { markVerified, proposeUpdate } from './KnowledgeRefresh';
import { FINAL_NUDGE, HANDOFF_CONTRACT, looksLikeProgress, waitForQuiet } from './FinalReport';
import type { RemoteTool } from '../remotes/RemoteTool';
import type { ModelDirectory } from './ModelDirectory';
import { noteAreas, propose, PROPOSAL_KINDS, ProposalKind, runnerChoices } from './Proposals';
import { everyoneAreas } from './AgentKnowledge';
import { agentOfName, parseName, shownName } from '../config/AgentNames';
import type { LedgerFinding, LedgerItem, RunLedgerStore, RunSessionRegistry } from '../workflows/RunLedger';
import { runReviewLoop } from '../workflows/ReviewLoop';
import { runSpecSignoff } from '../workflows/SpecSignoff';
import { acceptanceClaimsFrom } from '../workflows/AcceptanceVerify';
import type { SteeringMailbox } from './Steering';

/** `parallel`: one of several hand-offs running at once (its own session; its own worktree if it may edit). */
/**
 * `requestId` and `waitMs`: answer within `waitMs` at most; a hand-off still running then keeps
 * running and is answered as pending, its report fetched later with `/wait` (MCP clients give
 * up on a tool call after a few minutes: Antigravity's after 3).
 */
interface HandoffRequest { caller: string; agent: string; task: string; parallel?: boolean; owns?: string[]; requestId?: string; waitMs?: number }
interface ParallelHandoffRequest { caller: string; handoffs?: Array<{ agent: string; task: string; owns?: string[] }>; integrate?: boolean; requestId?: string; waitMs?: number }
interface ReviewLoopRequest { caller: string; task?: string; generator?: string; critic?: string; check?: string; maxRounds?: number; thoroughness?: Thoroughness; requestId?: string; waitMs?: number }
/** `consult`: a quick read-only question to another agent, answered in a session locked read-only. */
interface ConsultRequest { caller: string; agent?: string; question?: string; toolSummary?: string }
/** `signoff_spec`: draft or refine a spec and have it signed off before any code is written. */
interface SignoffRequest { caller: string; spec?: string; request?: string; requestId?: string; waitMs?: number }
/** At most this many characters of a consulted agent's answer go back to the caller. */
export const CONSULT_ANSWER_MAX = 4000;
/** `pending`: still running after the wait; `pendingIds` are the hand-offs to wait for again. */
interface HandoffAnswer { ok: boolean; report: string; pending?: boolean; pendingIds?: string[] }
interface HandoffOutcomeDetail { answer: HandoffAnswer; worktree?: Worktree; files: string[]; violations: string[] }

/** A hand-off answered as pending: kept until its report is read, its caller's turn ends, or 30 minutes pass. */
interface InflightHandoff { caller: string; agent: string; startedAt: number; promise: Promise<HandoffAnswer>; result?: HandoffAnswer }
const INFLIGHT_MAX_AGE_MS = 30 * 60_000;

/** One hand-off in a chat turn, for the turn's summary card. */
export interface HandoffRecord {
  from: string;
  agent: string;
  round: number;
  status: string;
  ok: boolean;
  files: string[];
  report: string;
  readOnly: boolean;
}

/**
 * Agent-to-agent hand-offs.
 *
 * Agents defined with `handoffs:` get an MCP server (resources/handoff-mcp.js)
 * offering a `handoff` tool. A call runs the target agent's turn inside the
 * caller's chat turn (its text, tool calls, edits and permission prompts show
 * there) and answers with the target's final message, the files it changed
 * and whether it succeeded. Each caller keeps one session per target agent,
 * so later hand-offs continue the same conversation.
 */
export class TeamHub implements vscode.Disposable {
  /**
   * `handoff-start` ({ id, from, to, task }), `handoff-session` ({ id, fromSession, toSession,
   * agent, task, round }) once the helper's session is known, `handoff-result` ({ id,
   * toSession, ok, status, files }) and `handoff-end` ({ id, from, to }).
   */
  readonly events = new EventEmitter();
  private server: http.Server | undefined;
  private port = 0;
  private readonly token = crypto.randomBytes(24).toString('hex');
  /** Registration id (given to the caller's MCP server) → caller session. */
  private readonly callers = new Map<string, { agentName: string; sessionId?: string }>();
  /** `${callerSessionId}\n${agent}` → the target's session for that caller. */
  private readonly subSessions = new Map<string, string>();
  /** Per caller turn: hand-offs so far to each agent (the round cap, `max-rounds`). */
  private readonly rounds = new WeakMap<object, Map<string, number>>();
  /** Per chat turn (by its response stream, shared by nested hand-offs): what each hand-off did. */
  private readonly records = new WeakMap<object, HandoffRecord[]>();
  private quota: QuotaRouter | undefined;
  /** Hand-offs started with a `requestId` (see HandoffRequest), by that id. */
  private readonly inflight = new Map<string, InflightHandoff>();
  /** The run clipboard and session phonebook, when workflows use them. */
  private runSupport: { registry: RunSessionRegistry; ledgers: RunLedgerStore } | undefined;
  /** The last `submit_result` of each session, until read. */
  private readonly submittedResults = new Map<string, LedgerItem>();
  /** Consult sessions: held read-only whatever their agent file says. */
  private readonly consultSessions = new Set<string>();
  /** `${callerSessionId}\n${agent}` → the consult session reused for that caller's later questions. */
  private readonly consultByCaller = new Map<string, string>();
  private steering: SteeringMailbox | undefined;

  constructor(
    private readonly extensionPath: string,
    private readonly sessionManager: SessionManager,
    private readonly router: TurnRouter,
    private readonly runTurn: ChatTurnRunner,
    /** Sessions held to read-only whatever their agent file says (side questions), and side questions themselves. */
    private readonly sessionKinds: { isReadOnlySession?: (sessionId: string) => boolean; isSideSession?: (sessionId: string) => boolean } = {},
  ) {}

  /** Quota-aware model choice (Subscriptions' usage limits) for hand-off turns. */
  setQuotaRouter(quota: QuotaRouter): void {
    this.quota = quota;
  }

  private review: { inbox: ReviewInbox; directory: ModelDirectory; labelOf(sessionId: string): string } | undefined;
  private reports: Reports | undefined;
  private updates: SessionUpdateHandler | undefined;
  private health: KnowledgeHealthService | undefined;
  /** Knowledge checks (mark_verified clears a file's items). */
  setKnowledgeHealth(health: KnowledgeHealthService): void { this.health = health; }
  /** Session updates: a hand-off's late ones (work it left running) are waited for before asking for its answer. */
  setUpdates(updates: SessionUpdateHandler): void { this.updates = updates; }
  private remotes: { tool: RemoteTool; rootOf(sessionId: string): string } | undefined;
  /** Servers agents can run commands on (remote_run); rootOf names the chat a session works for. */
  setRemotes(tool: RemoteTool, rootOf: (sessionId: string) => string): void { this.remotes = { tool, rootOf }; }
  /** The user's steering notes: a hand-off's or loop's next turn takes those waiting for its chat, run or caller. */
  setSteering(steering: SteeringMailbox): void { this.steering = steering; }
  /** Whether a session is a `consult` session (read-only, whatever its agent). */
  isConsultSession(sessionId: string): boolean { return this.consultSessions.has(sessionId); }
  /** Where write_report saves reports. */
  setReports(reports: Reports): void { this.reports = reports; }
  private roadmapStatus: (() => string) | undefined;
  /** The project's roadmap as Markdown (`roadmap_status`): read-only, so every agent may ask, read-only ones too. */
  setRoadmap(status: () => string): void { this.roadmapStatus = status; }
  /** Where proposals go (`propose_note`, `propose_agent`, `propose_knowledge`), and how to name the chat one came from. */
  setReview(inbox: ReviewInbox, directory: ModelDirectory, labelOf: (sessionId: string) => string): void {
    this.review = { inbox, directory, labelOf };
  }

  /** A proposal from an agent: checked, then a card after the caller's turn (and the Team panel's list). */
  private propose(caller: string, kind: ProposalKind, args: Record<string, unknown>): HandoffAnswer {
    const from = this.callers.get(caller);
    if (!from?.sessionId || !this.review) { return { ok: false, report: 'Proposals are not available here.' }; }
    const agent = agentOfName(this.sessionManager.getSession(from.sessionId)?.agentName ?? from.agentName);
    const def = getAgentConfigs()[agent]?.definition;
    const stream = this.router.get(from.sessionId)?.stream;
    if (kind === 'knowledge-update') { return proposeUpdate(this.review.inbox, agent, args, this.review.labelOf(from.sessionId), stream); }
    if (kind === 'verified') { return this.health ? markVerified(this.health, args, stream) : { ok: false, report: 'Knowledge checks are not available here.' }; }
    if (kind === 'report') {
      // (a side question or consultation only answers: it writes no files, reports included)
      if (this.sessionKinds.isSideSession?.(from.sessionId) || this.consultSessions.has(from.sessionId)) { return { ok: false, report: 'A side question cannot write reports; give the answer in chat.' }; }
      return this.reports ? this.reports.write(args, agent, this.review.labelOf(from.sessionId), stream) : { ok: false, report: 'Reports are not available here.' };
    }
    return propose(this.review.inbox, this.review.directory, kind, agent, noteAreas(def?.knowledge ?? [], everyoneAreas().map(a => a.name)), args ?? {}, this.review.labelOf(from.sessionId), stream);
  }

  /** Who an agent may hand work to now (its agent file's `handoffs`, read live), with descriptions. */
  private rosterFor(agentName: string | undefined): Array<{ name: string; description?: string }> {
    const configs = getAgentConfigs();
    const def = agentName ? configs[agentName]?.definition : undefined;
    return (def?.handoffs ?? []).filter(n => n !== def?.name && configs[n]).map(n => rosterEntry(n, configs[n].definition));
  }

  /** Knowledge the user pinned (#area) for the work a session is doing: given to every hand-off under it. */
  private readonly pinned = new Map<string, string>();
  pin(sessionId: string, brief: string | undefined): void {
    if (brief) { this.pinned.set(sessionId, brief); } else { this.pinned.delete(sessionId); }
  }

  /** What a session's work runs under (thoroughness, effort floor, run): its hand-offs inherit it. */
  private readonly sessionRunCtx = new Map<string, { thoroughness?: Thoroughness; minEffort?: string; runId?: string }>();
  setSessionRunContext(sessionId: string, ctx: { thoroughness?: Thoroughness; minEffort?: string; runId?: string } | undefined): void {
    if (ctx) { this.sessionRunCtx.set(sessionId, ctx); } else { this.sessionRunCtx.delete(sessionId); }
  }

  /** The hand-offs a chat turn made (by its response stream), for its summary card. */
  recordsFor(stream: object): HandoffRecord[] {
    return this.records.get(stream) ?? [];
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => void this.serve(req, res));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    this.port = (this.server.address() as { port: number }).port;
    // A caller's turn ended: nobody will wait for its hand-offs again (they stop with it)
    this.router.events.on('end', (sid: string) => {
      for (const [id, h] of this.inflight) { if (this.callers.get(h.caller)?.sessionId === sid) { this.inflight.delete(id); } }
    });
    log(`team: hand-off server on 127.0.0.1:${this.port}`);
  }

  /**
   * MCP servers for a new session of `agentName`, and a callback binding them
   * to the session id once the agent has created it.
   */
  /** Forget sessions that no longer exist (closed, killed): these lists would only grow. */
  setRunSupport(support: { registry: RunSessionRegistry; ledgers: RunLedgerStore }): void {
    this.runSupport = support;
  }

  /** A session's last `submit_result` (its structured verdict and findings), read once. */
  takeSubmittedResult(sessionId: string): LedgerItem | undefined {
    const r = this.submittedResults.get(sessionId);
    this.submittedResults.delete(sessionId);
    return r;
  }

  /** The run a session belongs to: its own, else its caller's (the session that handed off to it). */
  private runOf(sessionId: string): string | undefined {
    const reg = this.runSupport?.registry;
    if (!reg) { return undefined; }
    const own = reg.lookupSession(sessionId)?.runId;
    if (own) { return own; }
    for (const [key, sub] of this.subSessions) {
      if (sub === sessionId) { const parent = reg.lookupSession(key.split('\n')[0])?.runId; if (parent) { return parent; } }
    }
    return undefined;
  }

  /** `submit_result`: a structured result kept for the caller's run and for whoever runs its turn. */
  private submitResult(caller: string, args: Record<string, unknown>): HandoffAnswer {
    const from = this.callers.get(caller);
    if (!from?.sessionId) { return { ok: false, report: 'Unknown caller session.' }; }
    const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
    if (!summary) { return { ok: false, report: 'submit_result requires a non-empty summary.' }; }
    const kinds = ['scope', 'design', 'review', 'result'] as const;
    // (an `acceptance` list makes the item an acceptance answer, with no verdict: it never counts as a critic's review)
    const acceptance = Array.isArray(args.acceptance) && args.acceptance.length ? acceptanceClaimsFrom(args.acceptance) : undefined;
    const kind = acceptance ? 'acceptance' as const : kinds.find(k => k === args.kind) ?? 'result';
    const verdict = acceptance ? undefined : args.verdict === 'approved' ? 'approved' as const : args.verdict === 'changes-needed' ? 'changes-needed' as const : undefined;
    const findings: LedgerFinding[] | undefined = Array.isArray(args.findings)
      ? args.findings.filter((f): f is Record<string, unknown> => !!f && typeof f === 'object' && typeof (f as Record<string, unknown>).message === 'string').map(f => ({
        message: String(f.message),
        ...(f.severity === 'must-fix' || f.severity === 'nit' ? { severity: f.severity } : {}),
        ...(typeof f.file === 'string' ? { file: f.file } : {}),
        ...(typeof f.line === 'number' ? { line: f.line } : {}),
      }))
      : undefined;
    const files = Array.isArray(args.files) ? args.files.map(String) : undefined;
    const body = typeof args.body === 'string' && args.body.trim() ? args.body : undefined;
    const author = agentOfName(this.sessionManager.getSession(from.sessionId)?.agentName ?? from.agentName);
    const item = { kind, author, round: 1, summary, body, files, verdict, findings, ...(acceptance ? { acceptance } : {}) };
    const runId = this.runOf(from.sessionId);
    const ledger = runId ? this.runSupport?.ledgers.get(runId) : undefined;
    const saved: LedgerItem = ledger ? ledger.append(item) : { ...item, id: `${kind}-local`, createdAt: Date.now() };
    this.submittedResults.set(from.sessionId, saved);
    return { ok: true, report: ledger ? `Recorded as ${saved.id} on the run clipboard.` : 'Recorded.' };
  }

  private prune(): void {
    const live = (id: string | undefined) => !!id && !!this.sessionManager.getSession(id);
    if (this.runSupport) {
      const reg = this.runSupport.registry;
      for (const sid of [...this.subSessions.values(), ...[...this.callers.values()].map(c => c.sessionId)]) { if (sid && !live(sid)) { reg.forgetSession(sid); } }
    }
    for (const sid of this.submittedResults.keys()) { if (!live(sid)) { this.submittedResults.delete(sid); } }
    for (const sid of this.sessionRunCtx.keys()) { if (!live(sid)) { this.sessionRunCtx.delete(sid); } }
    for (const [id, c] of this.callers) { if (c.sessionId && !live(c.sessionId)) { this.callers.delete(id); } }
    for (const [key, id] of this.subSessions) { if (!live(id) || !live(key.split('\n')[0])) { this.subSessions.delete(key); } }
    for (const id of this.consultSessions) { if (!live(id)) { this.consultSessions.delete(id); } }
    for (const [key, id] of this.consultByCaller) { if (!live(id) || !live(key.split('\n')[0])) { this.consultByCaller.delete(key); } }
  }

  mcpServersFor(agentName: string): { servers: McpServer[]; bind: (sessionId: string) => void } {
    this.prune();
    const def = getAgentConfigs()[agentName]?.definition;
    const configs = getAgentConfigs();
    const targets = (def?.handoffs ?? []).filter(n => n !== agentName && configs[n]);
    // Every agent gets the server (its ask_user tool); hand-off tools only with a team
    if (!this.port) { return { servers: [], bind: () => {} }; }
    const id = crypto.randomUUID();
    this.callers.set(id, { agentName });
    const roster = targets.map(n => rosterEntry(n, configs[n].definition));
    const server: McpServer = {
      name: 'team',
      // The extension host's runtime runs plain Node scripts with ELECTRON_RUN_AS_NODE
      command: process.execPath,
      args: [nodePath.join(this.extensionPath, 'resources', 'handoff-mcp.js')],
      env: [
        { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
        { name: 'RELAY_TEAM_URL', value: `http://127.0.0.1:${this.port}/handoff` },
        { name: 'RELAY_TEAM_TOKEN', value: this.token },
        { name: 'RELAY_TEAM_CALLER', value: id },
        { name: 'RELAY_TEAM_AGENTS', value: JSON.stringify(roster) },
      ],
    };
    return { servers: [server], bind: sessionId => { this.callers.get(id)!.sessionId = sessionId; } };
  }

  private async serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reply = (status: number, body: HandoffAnswer) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || !['/handoff', '/loop', '/parallel', '/wait', '/ask', '/roster', '/propose', '/remote', '/result', '/roadmap', '/consult', '/signoff'].includes(req.url ?? '') || req.headers.authorization !== `Bearer ${this.token}`) {
      return reply(403, { ok: false, report: 'Forbidden' });
    }
    let raw = '';
    for await (const chunk of req) { raw += chunk; }
    let body: HandoffRequest & ParallelHandoffRequest & ReviewLoopRequest & AskRequest & ConsultRequest & SignoffRequest & { kind?: ProposalKind; args?: Record<string, unknown>; server?: string; command?: string; ids?: unknown };
    try { body = JSON.parse(raw); } catch { return reply(400, { ok: false, report: 'Bad request' }); }
    try {
      if (req.url === '/roster') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, report: '', agents: this.rosterFor(this.callers.get(body.caller)?.agentName),
          runners: this.review ? runnerChoices(this.review.directory) : [],
          remotes: this.remotes?.tool.describe() ?? [] }));
        return;
      }
      if (req.url === '/remote') {
        const from = this.callers.get(body.caller);
        if (!from?.sessionId || !this.remotes) { return reply(200, { ok: false, report: 'No servers are available here.' }); }
        const turn = this.router.get(from.sessionId);
        const agent = agentOfName(this.sessionManager.getSession(from.sessionId)?.agentName ?? from.agentName);
        const readOnly = !!getAgentConfigs()[agent]?.definition?.readOnly || !!this.sessionKinds.isReadOnlySession?.(from.sessionId);
        return reply(200, await this.remotes.tool.run(this.remotes.rootOf(from.sessionId), agent, { server: body.server, command: body.command }, turn?.stream, turn?.token, readOnly));
      }
      if (req.url === '/propose') {
        if (!PROPOSAL_KINDS.includes(body.kind!)) { return reply(400, { ok: false, report: 'Unknown proposal.' }); }
        return reply(200, this.propose(body.caller, body.kind!, body.args ?? {}));
      }
      if (req.url === '/result') { return reply(200, this.submitResult(body.caller, body.args ?? {})); }
      if (req.url === '/roadmap') {
        if (!this.callers.has(body.caller) || !this.roadmapStatus) { return reply(200, { ok: false, report: 'No roadmap is available here.' }); }
        return reply(200, { ok: true, report: this.roadmapStatus() });
      }
      if (req.url === '/wait') {
        const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
        return reply(200, await this.waitFor(body.caller, ids, body.waitMs));
      }
      if (req.url === '/consult') { return reply(200, await this.consult(body)); }
      if (req.url === '/signoff') {
        return reply(200, await this.runWithInflight(body.caller, 'spec sign-off', body.requestId, body.waitMs, () => this.signoff(body)));
      }
      if (req.url === '/loop') { return reply(200, await this.startReviewLoop(body)); }
      if (req.url === '/parallel') { return reply(200, await this.startParallel(body)); }
      reply(200, req.url === '/ask' ? await askUser(this.router, this.callers.get(body.caller)?.sessionId, body.questions) : await this.startHandoff(body));
    } catch (e: any) {
      logError('team: hand-off failed', e);
      reply(200, { ok: false, report: `Hand-off failed: ${e?.message ?? e}` });
    }
  }

  /** Run an async operation with optional `requestId` + `waitMs` tracking in `inflight`. */
  private async runWithInflight(caller: string, label: string, requestId: string | undefined, waitMs: number | undefined, work: () => Promise<HandoffAnswer>): Promise<HandoffAnswer> {
    if (!requestId || !validWait(waitMs)) { return work(); }
    this.pruneInflight();
    if (this.inflight.has(requestId)) { return { ok: false, report: `Hand-off id ${requestId} is already in use.` }; }
    const entry: InflightHandoff = {
      caller, agent: label, startedAt: Date.now(),
      promise: work().catch((e: any) => {
        logError('team: hand-off failed', e);
        return { ok: false, report: `Hand-off failed: ${e?.message ?? e}` };
      }),
    };
    void entry.promise.then(r => { entry.result = r; });
    this.inflight.set(requestId, entry);
    return this.waitFor(caller, [requestId], waitMs);
  }

  /** A hand-off; with a `requestId` and `waitMs`, answered as pending when it is still running after `waitMs`. */
  private async startHandoff(body: HandoffRequest): Promise<HandoffAnswer> {
    return this.runWithInflight(body.caller, String(body.agent), body.requestId, body.waitMs, () => this.handoff(body));
  }

  private async startReviewLoop(body: ReviewLoopRequest): Promise<HandoffAnswer> {
    const gen = typeof body.generator === 'string' && body.generator.trim() ? body.generator.trim() : 'Coder';
    const crit = typeof body.critic === 'string' && body.critic.trim() ? body.critic.trim() : 'Reviewer';
    return this.runWithInflight(body.caller, `${gen}⇄${crit}`, body.requestId, body.waitMs, () => this.reviewLoop(body));
  }

  private async startParallel(body: ParallelHandoffRequest): Promise<HandoffAnswer> {
    const names = Array.isArray(body.handoffs) ? body.handoffs.map(h => h?.agent).filter(Boolean).join(' + ') : '';
    return this.runWithInflight(body.caller, names || 'parallel', body.requestId, body.waitMs, () => this.parallelHandoff(body));
  }

  /**
   * `consult`: a quick question to another agent, without handing it work. Any agent of the
   * team may be asked (read-only callers too), because the consult session is locked
   * read-only before it is prompted: marked read-only, put in its runner's most cautious mode
   * (or refused), its permission requests refused, and its own hand-offs held to read-only
   * agents. The session is a fork of the agent's session in this run when there is one (it
   * knows the work), else a fresh one; reused for the same caller's later questions.
   */
  private async consult(body: ConsultRequest): Promise<HandoffAnswer> {
    const from = this.callers.get(body.caller);
    if (!from?.sessionId) { return { ok: false, report: 'Unknown caller session.' }; }
    if (this.sessionKinds.isSideSession?.(from.sessionId) || this.consultSessions.has(from.sessionId)) {
      return { ok: false, report: 'A side question or consultation cannot consult another agent; answer it yourself.' };
    }
    const agent = typeof body.agent === 'string' ? body.agent.trim() : '';
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!agent || !question) { return { ok: false, report: 'consult requires agent and question.' }; }
    const configs = getAgentConfigs();
    const def = configs[agent]?.definition;
    const callerAgent = agentOfName(this.sessionManager.getSession(from.sessionId)?.agentName ?? from.agentName);
    if (!def) {
      const names = Object.entries(configs).filter(([n, c]) => c.definition && n !== callerAgent).map(([n]) => n);
      return { ok: false, report: `No agent named "${agent}". You can consult: ${names.join(', ') || 'none'}.` };
    }
    if (agent === callerAgent) { return { ok: false, report: 'You cannot consult yourself.' }; }
    const turn = this.router.get(from.sessionId);
    if (!turn) { return { ok: false, report: 'consult only works while your chat turn is running.' }; }
    if (turn.token.isCancellationRequested) { return { ok: false, report: 'The user stopped this turn.' }; }
    const runCtx = this.sessionRunCtx.get(from.sessionId);
    const runId = runCtx?.runId ?? turn.trace?.runId ?? this.runOf(from.sessionId);
    const cwd = this.sessionManager.getSession(from.sessionId)?.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

    // The session: this caller's earlier consult session with the agent when free, else a fork
    // of the agent's session in this run, else a fresh one on a free instance
    const key = `${from.sessionId}\n${agent}`;
    let sessionId = this.consultByCaller.get(key);
    let claimed: string | undefined;
    let forked = false;
    if (!sessionId || !this.sessionManager.getSession(sessionId) || this.sessionManager.isBusy(sessionId)) {
      sessionId = undefined;
      const source = runId ? this.runSupport?.registry.get(runId, agent) : undefined;
      const sourceInfo = source && source !== from.sessionId ? this.sessionManager.getSession(source) : undefined;
      if (sourceInfo) {
        const fork = await this.sessionManager.forkSession(sourceInfo.agentName, sourceInfo.sessionId, sourceInfo.cwd).catch(e => { logError('team: consult fork failed', e); return undefined; });
        if (fork) { sessionId = fork.sessionId; forked = true; }
      }
      if (!sessionId) {
        claimed = claimInstance(agent, name => this.sessionManager.isAgentBusy(name));
        try {
          sessionId = (await this.sessionManager.createDetachedSession(claimed, cwd)).sessionId;
        } catch (e) {
          releaseInstance(claimed);
          throw e;
        }
      }
      this.consultByCaller.set(key, sessionId);
    }
    // Locked read-only BEFORE the prompt: sticky flag, cautious mode (or refuse), no auto-approve
    this.consultSessions.add(sessionId);
    this.sessionManager.markReadOnly(sessionId);
    this.router.setAutoApproveNextTurn(sessionId, false);
    try {
      await this.sessionManager.setCautiousMode(sessionId).catch(() => undefined);
      await this.sessionManager.enforceReadOnly(sessionId);
    } catch (e) {
      if (claimed) { releaseInstance(claimed); }
      this.consultByCaller.delete(key);
      void this.sessionManager.closeSession(sessionId);
      return { ok: false, report: `Could not consult ${agent} read-only: ${e instanceof Error ? e.message : String(e)}` };
    }

    const summary = typeof body.toolSummary === 'string' ? body.toolSummary.trim() : '';
    // (the question last: it is the message's last paragraph)
    const prompt = [
      '<consult>',
      `${shownName(callerAgent)} is consulting you mid-task with a quick question. This is a read-only consultation: do not edit files, run commands that change anything, or hand work off. Answer briefly (a few paragraphs at most) in your reply.`,
      ...(summary ? ['', `What ${shownName(callerAgent)} has done so far: ${summary.length > 2000 ? `${summary.slice(0, 2000)}…` : summary}`] : []),
      '</consult>',
      '',
      question,
    ].join('\n');
    // (the trace keeps the caller's own run, as review_loop's does: a registry fallback would split the journal)
    const trace: TurnTrace = { chatId: turn.trace?.chatId, runId: runCtx?.runId ?? turn.trace?.runId, kind: 'consult', parentSession: from.sessionId, parentTurn: turn.trace?.turn };
    const asked = textStats(question);
    traceEvent('consult.request', { ...traceFields(trace), caller: callerAgent, callee: agent, sessionId, forked, questionChars: asked.chars, questionHash: asked.hash });

    const { stream } = turn;
    const blockId = hasSubagentParts() ? `consult-${crypto.randomUUID()}` : undefined;
    const block: SubagentState = { agentName: agent, description: `Consulted · ${firstLine(question, 100)}`, prompt: question, modelName: this.modelLabel(def, sessionId), done: false };
    if (blockId) {
      pushSubagent(stream, blockId, block, false);
    } else {
      stream.markdown(`\n\n---\n\n#### ? ${shownName(callerAgent)} consulted **${agent}** (read-only)\n\n${quote(question)}\n\n`);
    }
    const cts = new vscode.CancellationTokenSource();
    const stopWithCaller = turn.token.onCancellationRequested(() => cts.cancel());
    const onCallerEnd = (sid: string) => { if (sid === from.sessionId && !cts.token.isCancellationRequested) { cts.cancel(); } };
    this.router.events.on('end', onCallerEnd);
    let outcome: TurnOutcome = { text: '', changedFiles: [] };
    try {
      const request = { prompt, command: undefined, references: [], toolReferences: [], toolInvocationToken: turn.toolToken, sessionResource: turn.sessionResource } as unknown as vscode.ChatRequest;
      const result = await this.runTurn(sessionId, request, stream, cts.token, { subagentId: blockId, trace });
      outcome = (result.metadata as { outcome?: TurnOutcome } | undefined)?.outcome ?? outcome;
    } finally {
      this.router.events.off('end', onCallerEnd);
      stopWithCaller.dispose();
      cts.dispose();
      if (claimed) { releaseInstance(claimed); }
    }
    const stopped = turn.token.isCancellationRequested;
    const text = outcome.text.trim();
    const answer = text.length > CONSULT_ANSWER_MAX ? `${text.slice(0, CONSULT_ANSWER_MAX)}\n\n[… answer cut at ${CONSULT_ANSWER_MAX.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters]` : text;
    const ok = !outcome.error && !stopped;
    if (blockId) {
      pushSubagent(stream, blockId, { ...block, result: ok ? answer || '(no answer)' : `${stopped ? 'stopped by the user' : `failed: ${outcome.error}`}${answer ? `\n\n${answer}` : ''}`, done: true, isError: !ok }, true);
    } else {
      stream.markdown(`\n\n#### ↲ ${agent} answered ${shownName(callerAgent)}${ok ? '' : ` (${stopped ? 'stopped' : 'failed'})`}\n\n---\n\n`);
    }
    const answered = textStats(text);
    traceEvent('consult.result', { ...traceFields(trace), callee: agent, sessionId, ok, answerChars: answered.chars, answerHash: answered.hash, edits: outcome.changedFiles.length });
    const ledger = runId ? this.runSupport?.ledgers.get(runId) : undefined;
    if (ledger && ok && text) {
      try { ledger.append({ kind: 'note', author: agent, round: 1, summary: `Consulted by ${shownName(callerAgent)}: ${firstLine(question, 120)}`, body: answer }); } catch (e) { logError('run ledger: consult note failed', e); }
    }
    if (!ok) { return { ok: false, report: `Consult ${agent}: ${stopped ? 'stopped by the user' : `failed: ${outcome.error}`}${answer ? `\n\n${answer}` : ''}` }; }
    return { ok: true, report: `${agent} answered (read-only consultation):\n\n${answer || '(no answer)'}` };
  }

  /**
   * `signoff_spec`: a spec drafted or refined by Architect, objected to by rival critics,
   * revised once, decided by the user when must-fix objections stay open, then written into
   * `.relay/` by Relay with `agreed-hash` stamped. It writes files, so never for a read-only
   * caller, a side question or a consultation.
   */
  private async signoff(body: SignoffRequest): Promise<HandoffAnswer> {
    const from = this.callers.get(body.caller);
    if (!from?.sessionId) { return { ok: false, report: 'Unknown caller session.' }; }
    if (this.sessionKinds.isSideSession?.(from.sessionId) || this.consultSessions.has(from.sessionId)) {
      return { ok: false, report: 'A side question or consultation cannot sign off specs.' };
    }
    const fromDef = getAgentConfigs()[from.agentName]?.definition;
    if (!!fromDef?.readOnly || !!this.sessionKinds.isReadOnlySession?.(from.sessionId)) {
      return { ok: false, report: `${from.agentName} is read-only; signoff_spec writes the signed-off spec. Ask the lead to run it.` };
    }
    const request = typeof body.request === 'string' ? body.request.trim() : '';
    const spec = typeof body.spec === 'string' && body.spec.trim() ? body.spec.trim() : undefined;
    if (!request && !spec) { return { ok: false, report: 'signoff_spec requires a request or a spec path.' }; }
    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!wsRoot) { return { ok: false, report: 'No project folder is open.' }; }
    const turn = this.router.get(from.sessionId);
    if (!turn) { return { ok: false, report: 'signoff_spec only works while your chat turn is running.' }; }
    if (turn.token.isCancellationRequested) { return { ok: false, report: 'The user stopped this turn.' }; }
    const runCtx = this.sessionRunCtx.get(from.sessionId);
    const runId = runCtx?.runId ?? turn.trace?.runId ?? this.runOf(from.sessionId);
    const cts = new vscode.CancellationTokenSource();
    const stopWithCaller = turn.token.onCancellationRequested(() => cts.cancel());
    const onCallerEnd = (sid: string) => { if (sid === from.sessionId && !cts.token.isCancellationRequested) { cts.cancel(); } };
    this.router.events.on('end', onCallerEnd);
    try {
      const res = await runSpecSignoff({
        request: request || `Refine the spec \`${spec}\` so it is ready to build.`,
        wsRoot,
        specPath: spec,
        sessionManager: this.sessionManager,
        runTurn: this.runTurn,
        stream: turn.stream,
        token: cts.token,
        ledger: runId ? this.runSupport?.ledgers.get(runId) : undefined,
        quota: this.quota,
        takeSubmittedResult: sid => this.takeSubmittedResult(sid),
        confirm: async text => {
          turn.stream.markdown(`\n\n${text}\n\n`);
          const asked = await askUser(this.router, from.sessionId, [{ question: 'Approve this spec without the critics\' sign-off?', header: 'Sign-off', options: [{ label: 'Approve spec' }, { label: 'Cancel' }] }]);
          return asked.ok && /\nA: Approve spec\b/.test(`\n${asked.report}`);
        },
        pinned: this.pinned.get(from.sessionId),
        toolInvocationToken: turn.toolToken,
        sessionResource: turn.sessionResource,
        trace: { chatId: turn.trace?.chatId, runId: runCtx?.runId ?? turn.trace?.runId, parentSession: from.sessionId, parentTurn: turn.trace?.turn, ...(spec ? { spec } : {}) },
        steer: () => this.steering?.takeFor({ chatId: turn.trace?.chatId, runId, sessionId: from.sessionId }, 'signoff') ?? '',
      });
      return { ok: res.ok, report: res.summary };
    } finally {
      this.router.events.off('end', onCallerEnd);
      stopWithCaller.dispose();
      cts.dispose();
    }
  }

  private async reviewLoop(body: ReviewLoopRequest): Promise<HandoffAnswer> {
    const from = this.callers.get(body.caller);
    if (!from?.sessionId) { return { ok: false, report: 'Unknown caller session.' }; }
    if (this.sessionKinds.isSideSession?.(from.sessionId)) { return { ok: false, report: 'A side question cannot hand work off; answer it yourself.' }; }
    const task = typeof body.task === 'string' ? body.task.trim() : '';
    if (!task) { return { ok: false, report: 'review_loop requires a non-empty task.' }; }
    const generator = typeof body.generator === 'string' && body.generator.trim() ? body.generator.trim() : 'Coder';
    const critic = typeof body.critic === 'string' && body.critic.trim() ? body.critic.trim() : 'Reviewer';
    const configs = getAgentConfigs();
    const fromDef = configs[from.agentName]?.definition;
    // A build-and-review loop edits files and runs the project check: never for a read-only caller
    if (!!fromDef?.readOnly || !!this.sessionKinds.isReadOnlySession?.(from.sessionId)) {
      return { ok: false, report: `${from.agentName} is read-only and may not start a build-and-review loop.` };
    }
    for (const target of [generator, critic]) {
      if (!fromDef?.handoffs.includes(target) || !configs[target]) {
        return { ok: false, report: `${from.agentName} may not hand off to "${target}". Allowed: ${fromDef?.handoffs.join(', ') || 'none'}.` };
      }
      const refused = readOnlyHandoffRefusal(
        fromDef && { ...fromDef, readOnly: fromDef.readOnly || !!this.sessionKinds.isReadOnlySession?.(from.sessionId) },
        configs[target].definition,
        target,
      );
      if (refused) { return { ok: false, report: refused }; }
    }
    const turn = this.router.get(from.sessionId);
    if (!turn) { return { ok: false, report: 'Hand-offs only work while your chat turn is running.' }; }
    if (turn.token.isCancellationRequested) { return { ok: false, report: 'The user stopped this turn.' }; }

    const runCtx = this.sessionRunCtx.get(from.sessionId);
    let ledger = runCtx?.runId ? this.runSupport?.ledgers.get(runCtx.runId) : undefined;
    if (!ledger) { ledger = this.runOf(from.sessionId) ? this.runSupport?.ledgers.get(this.runOf(from.sessionId)!) : undefined; }
    if (!ledger && this.runSupport) {
      ledger = this.runSupport.ledgers.create(task, from.sessionId);
      this.runSupport.registry.bind(ledger.runId, from.agentName, from.sessionId);
    }
    const cwd = this.sessionManager.getSession(from.sessionId)?.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const pinned = this.pinned.get(from.sessionId) ?? '';
    // An agent may ask for a deeper check than the user chose; a shallower one only below the
    // default `balanced` (a small change goes `fast`), never below `thorough`
    const asked = body.thoroughness === 'fast' || body.thoroughness === 'balanced' || body.thoroughness === 'thorough' ? body.thoroughness : undefined;
    const thoroughness: Thoroughness = loopThoroughness(runCtx?.thoroughness, asked) ?? 'balanced';
    const maxRounds = typeof body.maxRounds === 'number' && Number.isFinite(body.maxRounds) ? Math.max(1, Math.min(6, Math.round(body.maxRounds))) : 3;

    const cts = new vscode.CancellationTokenSource();
    const stopWithCaller = turn.token.onCancellationRequested(() => cts.cancel());
    const onCallerEnd = (sid: string) => { if (sid === from.sessionId && !cts.token.isCancellationRequested) { cts.cancel(); } };
    this.router.events.on('end', onCallerEnd);
    try {
      const res = await runReviewLoop({
        task,
        generator,
        critic,
        maxRounds,
        // (an agent never supplies a shell command: only the project's own check, or none)
        checkCommand: loopCheck(body.check),
        // Not in Auto-approve: the user allows the project's check command before it first runs
        confirmShellCheck: turn.autoApprove ? undefined : async command => {
          const run = 'Run check';
          const pick = await vscode.window.showWarningMessage(`Relay: the build-and-review loop wants to run the project check \`${command}\` in ${cwd ?? 'the workspace'}.`, { modal: true }, run);
          return pick === run;
        },
        thoroughness,
        cwd,
        sessionManager: this.sessionManager,
        runTurn: this.runTurn,
        stream: turn.stream,
        token: cts.token,
        ledger,
        registry: this.runSupport?.registry,
        quota: this.quota,
        takeSubmittedResult: sid => this.takeSubmittedResult(sid),
        autoApprove: sid => { if (turn.autoApprove) { this.router.setAutoApproveNextTurn(sid, true); } },
        pinned,
        pin: (sid, brief) => this.pin(sid, brief),
        toolInvocationToken: turn.toolToken,
        sessionResource: turn.sessionResource,
        trace: { chatId: turn.trace?.chatId, runId: runCtx?.runId ?? turn.trace?.runId, parentSession: from.sessionId, parentTurn: turn.trace?.turn },
        steer: () => this.steering?.takeFor({ chatId: turn.trace?.chatId, runId: runCtx?.runId ?? turn.trace?.runId, sessionId: from.sessionId }, 'review-loop') ?? '',
      });
      const absOf = (f: string) => cwd && !nodePath.isAbsolute(f) ? nodePath.join(cwd, f) : f;
      res.changedFiles.forEach(f => turn.delegatedPaths.add(absOf(f)));
      // (files no generator block showed: this turn's end-of-turn diff shows them)
      (res.unshownFiles ?? []).forEach(f => turn.unshownDelegatedPaths.add(absOf(f)));
      const records = this.records.get(turn.stream) ?? [];
      this.records.set(turn.stream, records);
      records.push({
        from: from.agentName,
        agent: `${generator}⇄${critic}`,
        round: res.roundsUsed,
        status: res.error ? `failed: ${res.error}` : res.stopped ? 'stopped' : res.approved ? 'done' : 'changes-needed',
        ok: res.ok && res.approved,
        files: res.changedFiles,
        report: res.summary,
        readOnly: false,
      });
      return { ok: res.ok, report: res.summary };
    } finally {
      this.router.events.off('end', onCallerEnd);
      stopWithCaller.dispose();
      cts.dispose();
    }
  }

  private async parallelHandoff(body: ParallelHandoffRequest): Promise<HandoffAnswer> {
    const from = this.callers.get(body.caller);
    if (!from?.sessionId) { return { ok: false, report: 'Unknown caller session.' }; }
    if (this.sessionKinds.isSideSession?.(from.sessionId)) { return { ok: false, report: 'A side question cannot hand work off; answer it yourself.' }; }
    const items = Array.isArray(body.handoffs) ? body.handoffs : [];
    if (items.length < 2) { return { ok: false, report: 'handoff_parallel requires at least 2 tasks.' }; }
    const configs = getAgentConfigs();
    const fromDef = configs[from.agentName]?.definition;
    for (const item of items) {
      if (!item?.agent || !item?.task) { return { ok: false, report: 'Each parallel hand-off requires agent and task.' }; }
      if (!fromDef?.handoffs.includes(item.agent) || !configs[item.agent]) {
        return { ok: false, report: `${from.agentName} may not hand off to "${item.agent}". Allowed: ${fromDef?.handoffs.join(', ') || 'none'}.` };
      }
      const refused = readOnlyHandoffRefusal(
        fromDef && { ...fromDef, readOnly: fromDef.readOnly || !!this.sessionKinds.isReadOnlySession?.(from.sessionId) },
        configs[item.agent].definition,
        item.agent,
      );
      if (refused) { return { ok: false, report: refused }; }
    }
    const turn = this.router.get(from.sessionId);
    if (!turn) { return { ok: false, report: 'Hand-offs only work while your chat turn is running.' }; }
    if (turn.token.isCancellationRequested) { return { ok: false, report: 'The user stopped this turn.' }; }

    // Pre-validate disjoint lane globs BEFORE creating any worktrees
    const lanes = items.map((h, i) => ({
      shardId: `${h.agent}#${i + 1}`,
      agent: h.agent,
      owns: Array.isArray(h.owns) ? h.owns.map(String).filter(Boolean) : undefined,
    }));
    const badOwns = lanes.map(l => ownsProblem(l.owns)).find(Boolean);
    if (badOwns) { return { ok: false, report: `Parallel hand-off refused: ${badOwns}.` }; }
    const overlaps = findLaneOverlaps(lanes);
    if (overlaps.length > 0) {
      return {
        ok: false,
        report: [
          'Parallel hand-off refused: overlapping `owns` lanes detected before creating worktrees:',
          ...overlaps.map(o => `- ${o.laneA} ("${o.patternA}") overlaps ${o.laneB} ("${o.patternB}")`),
          'Assign strictly disjoint file/directory globs to each writable shard.',
        ].join('\n'),
      };
    }

    const details = await Promise.all(items.map((h, i) => this.handoffDetail({
      caller: body.caller,
      agent: h.agent,
      task: h.task,
      parallel: true,
      owns: lanes[i].owns,
    })));

    let allOk = details.every(d => d.answer.ok && d.violations.length === 0);
    const sections = details.map((d, i) => `## ${items[i].agent}\n${d.answer.report}`);

    if (body.integrate && !turn.autoApprove) {
      // Ask mode: never merge into the user's checkout or run a shell check unasked
      sections.push('## Integration\nSkipped automatic integration because the chat is in Ask mode (not Auto-approve). The worktrees are kept: merge each branch with the `git merge` commands above.');
    } else if (body.integrate) {
      if (allOk) {
        const wtShards = details.flatMap((d, i) => (d.worktree ? [{
          agent: items[i].agent,
          worktree: d.worktree,
          files: d.files,
          violations: d.violations,
        }] : []));
        if (wtShards.length > 0) {
          const root = wtShards[0].worktree.root;
          const integrated = await integrateWorktrees(root, wtShards, { token: turn.token, cleanupOnSuccess: true });
          if (integrated.ok) {
            integrated.mergedFiles.forEach(f => turn.delegatedPaths.add(nodePath.join(root, f)));
          } else {
            allOk = false;
          }
          sections.push(`## Integration\n${integrated.summary}`);
        } else {
          sections.push('## Integration\nNo writable worktrees required integration.');
        }
      } else {
        allOk = false;
        sections.push('## Integration\nSkipped automatic integration because one or more shards failed or modified files outside their assigned lane.');
      }
    }

    return { ok: allOk, report: sections.join('\n\n') };
  }

  /**
   * Wait up to `waitMs` for the caller's own hand-offs `ids`: the reports of those that
   * finished (each read once), and a still-running note for the rest.
   */
  private async waitFor(caller: string, ids: string[], waitMs: number | undefined): Promise<HandoffAnswer> {
    this.pruneInflight();
    if (!ids.length) { return { ok: false, report: 'Give the ids of the hand-offs to wait for.' }; }
    const unknown = ids.filter(id => this.inflight.get(id)?.caller !== caller || !this.callers.has(caller));
    if (unknown.length) { return { ok: false, report: `No running hand-off of yours has the id ${unknown.join(', ')}. Its report may already have been given.` }; }
    const entries = ids.map(id => this.inflight.get(id)!);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(entries.map(e => e.promise)),
      new Promise<void>(resolve => { timer = setTimeout(resolve, validWait(waitMs) ? waitMs : 150_000); }),
    ]);
    clearTimeout(timer);
    const answers = ids.map((id, i) => {
      const e = entries[i];
      if (e.result) { this.inflight.delete(id); return { id, ...e.result }; }
      return { id, ok: true, pending: true, report: stillRunning(e.agent, id, Date.now() - e.startedAt) };
    });
    const pendingIds = answers.filter(a => a.pending).map(a => a.id);
    const pending = pendingIds.length ? { pending: true, pendingIds } : {};
    if (answers.length === 1) { const { ok, report } = answers[0]; return { ok, report, ...pending }; }
    const report = answers.map((a, i) => `## ${entries[i].agent}\n${a.report}`).join('\n\n')
      + (pendingIds.length ? `\n\nStill running: call handoff_wait with ids: ${JSON.stringify(pendingIds)}. Do not send the tasks again and do not end your turn yet.` : '');
    return { ok: answers.every(a => a.ok), report, ...pending };
  }

  /** Forget pending hand-offs whose caller is gone, and finished ones nobody read for 30 minutes. */
  private pruneInflight(): void {
    const now = Date.now();
    for (const [id, h] of this.inflight) {
      if (!this.callers.has(h.caller) || (h.result && now - h.startedAt > INFLIGHT_MAX_AGE_MS)) { this.inflight.delete(id); }
    }
  }

  private async handoff(req: HandoffRequest): Promise<HandoffAnswer> {
    return (await this.handoffDetail(req)).answer;
  }

  private async handoffDetail({ caller, agent, task, parallel, owns }: HandoffRequest): Promise<HandoffOutcomeDetail> {
    const fail = (report: string): HandoffOutcomeDetail => {
      // (the reason is Relay's own text; the task only as its size and fingerprint)
      const from = this.callers.get(caller);
      traceEvent('handoff.refused', {
        ...traceFields(from?.sessionId ? this.router.get(from.sessionId)?.trace : undefined),
        caller: from?.agentName, callerSession: from?.sessionId, callee: clipTitle(agent), parallel: !!parallel, reason: clipTitle(report),
      });
      return { answer: { ok: false, report }, files: [], violations: [] };
    };
    if (Array.isArray(owns)) {
      owns = owns.map(String).filter(Boolean);
      const bad = ownsProblem(owns);
      if (bad) { return fail(`Hand-off refused: ${bad}.`); }
    }
    const from = this.callers.get(caller);
    if (!from?.sessionId) { return fail('Unknown caller session.'); }
    // (a side question only answers: through another agent it could still change things)
    if (this.sessionKinds.isSideSession?.(from.sessionId)) { return fail('A side question cannot hand work off; answer it yourself.'); }
    const configs = getAgentConfigs();
    const fromDef = configs[from.agentName]?.definition;
    if (!fromDef?.handoffs.includes(agent) || !configs[agent]) {
      return fail(`${from.agentName} may not hand off to "${agent}". Allowed: ${fromDef?.handoffs.join(', ') || 'none'}.`);
    }
    const refused = readOnlyHandoffRefusal(fromDef && { ...fromDef, readOnly: fromDef.readOnly || !!this.sessionKinds.isReadOnlySession?.(from.sessionId) }, configs[agent].definition, agent);
    if (refused) { return fail(refused); }
    const turn = this.router.get(from.sessionId);
    if (!turn) { return fail('Hand-offs only work while your chat turn is running.'); }
    if (turn.token.isCancellationRequested) { return fail('The user stopped this turn.'); }

    // Round cap: hand-offs to the same agent within this turn of the caller
    const counts = this.rounds.get(turn) ?? new Map<string, number>();
    this.rounds.set(turn, counts);
    const round = (counts.get(agent) ?? 0) + 1;
    if (round > fromDef.maxRounds) {
      turn.stream.markdown(`\n\n_${from.agentName} reached its limit of ${fromDef.maxRounds} hand-offs to ${agent} this turn (\`max-rounds\`)._\n\n`);
      return fail(`Round limit reached: you have handed off to ${agent} ${fromDef.maxRounds} times this turn (max-rounds: ${fromDef.maxRounds}). Do not hand off to ${agent} again; report where the work stands to the user instead.`);
    }
    counts.set(agent, round);

    const def = configs[agent].definition;
    // The agent itself, or its next instance (`Reviewer#2`) while it is busy elsewhere (a chat,
    // another hand-off): its own process, so the two never share a session. A repeat hand-off
    // keeps the instance (and conversation) it had, when that one is free.
    const previous = parallel ? undefined : this.sessionManager.getSession(this.subSessions.get(`${from.sessionId}\n${agent}`) ?? '')?.agentName;
    const runAs = claimInstance(agent, name => this.sessionManager.isAgentBusy(name), previous);
    const handoffId = crypto.randomUUID();
    const asked = textStats(task);
    traceEvent('handoff.request', {
      ...traceFields(turn.trace), handoff: handoffId, caller: from.agentName, callerSession: from.sessionId, callee: agent, as: runAs,
      parallel: !!parallel, round, taskChars: asked.chars, taskHash: asked.hash,
    });
    this.events.emit('handoff-start', { id: handoffId, from: from.agentName, to: runAs, task });
    try {
      return await this.runHandoff(from as { agentName: string; sessionId: string }, agent, task, def, turn, round, !!parallel, runAs, handoffId, owns);
    } finally {
      releaseInstance(runAs);
      this.events.emit('handoff-end', { id: handoffId, from: from.agentName, to: runAs });
    }
  }

  private async runHandoff(
    from: { agentName: string; sessionId: string }, agent: string, task: string,
    def: AgentDefinition | undefined, turn: NonNullable<ReturnType<TurnRouter['get']>>, round: number, parallel: boolean, runAs: string,
    handoffId: string, owns?: string[],
  ): Promise<HandoffOutcomeDetail> {
    // In parallel: a session of its own, and an agent that may edit works in its own git worktree
    let worktree: Worktree | undefined;
    if (parallel && !def?.readOnly) {
      let why = 'this folder is not in a git repository';
      worktree = await createWorktree(this.sessionManager.getSession(from.sessionId)?.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '', agent, { owns })
        .catch(e => { logError('team: worktree not created', e); why = String(e?.message ?? e); return undefined; });
      // Without its own checkout it would edit alongside its siblings: refuse rather than risk that
      if (!worktree) {
        return {
          answer: { ok: false, report: `Agent: ${agent}\nStatus: not started\n\nCould not create a separate git worktree for ${agent} (${why}). A parallel hand-off that may edit files needs one. Hand this task off on its own with the handoff tool instead.` },
          files: [],
          violations: [],
        };
      }
    }
    // Where it runs: its own model, else the first fallback whose usage limit is not used up,
    // on any runner (another runner runs the agent's copy there, `Reviewer@Antigravity`)
    const extra: string[] = []; // copies claimed for other runners, released at the end
    const created: string[] = []; // sessions made for this hand-off only (closed at the end: never resumed)
    let shown: string | undefined; // the session the Team panel shows working
    try {
      return await this.runHandoffIn(from, agent, task, def, turn, round, parallel, runAs, handoffId, worktree, extra, created, s => { shown = s; });
    } catch (e) {
      // Nothing left claimed or half-made: a worktree it never changed goes, and the Team panel's card settles
      if (worktree) {
        const done = await finishWorktree(worktree, agent).catch(() => undefined);
        if (!done?.files.length) { await removeWorktree(worktree); }
      }
      if (shown) { this.events.emit('handoff-result', { id: handoffId, toSession: shown, ok: false, status: `failed: ${e instanceof Error ? e.message : String(e)}`, files: [] }); }
      traceEvent('handoff.result', { ...traceFields(turn.trace), handoff: handoffId, callee: agent, sessionId: shown, ok: false, status: 'failed', errorClass: e instanceof Error ? e.name : typeof e });
      throw e;
    } finally {
      extra.forEach(releaseInstance);
      for (const id of created) { void this.sessionManager.closeSession(id); }
    }
  }

  private async runHandoffIn(
    from: { agentName: string; sessionId: string }, agent: string, task: string,
    def: AgentDefinition | undefined, turn: NonNullable<ReturnType<TurnRouter['get']>>, round: number, parallel: boolean, runAs: string,
    handoffId: string, worktree: Worktree | undefined, extra: string[], created: string[], onShown: (sessionId: string) => void,
  ): Promise<HandoffOutcomeDetail> {
    const runCtx = this.sessionRunCtx.get(from.sessionId);
    const routes = def && this.quota ? this.quota.routes(def) : [];
    // A read-only critic (review, security, audit) runs on a rival model family to its caller's
    // when one is free: a second family catches what the first is blind to
    const critic = !!def?.readOnly && /review|security|critic|audit/i.test(agent);
    const planned = def && this.quota && routes.length
      ? this.quota.plan(def, { thoroughness: runCtx?.thoroughness, minEffort: runCtx?.minEffort, ...(critic ? { diverseFrom: this.routeOf(from.sessionId) } : {}) })
      : undefined;
    // (a rival found on another runner, outside the agent's own routes, is tried first:
    // `runOnRoutes` starts on the planned route, then the agent's routes not used up)
    const choice = planned;
    const reason = planned?.reason;
    const runnerOf = (route: Route | undefined) => (!def || !route || route.runner === def.agent ? runAs : (() => {
      const copy = claimInstance(variantName(agent, route.runner), name => this.sessionManager.isAgentBusy(name));
      extra.push(copy);
      return copy;
    })());
    const firstAs = runnerOf(choice?.route);
    const detached = async (as: string) => { const id = (await this.sessionManager.createDetachedSession(as, worktree?.cwd)).sessionId; created.push(id); return id; };
    let sessionId = parallel || firstAs !== runAs ? await detached(firstAs) : await this.subSession(from.sessionId, agent, runAs);
    let currentAs = firstAs; // (who `sessionId` runs as: a later route on the same runner reuses it)
    onShown(sessionId);
    // Which session works for which (the Team panel's work tree)
    this.events.emit('handoff-session', { id: handoffId, fromSession: from.sessionId, toSession: sessionId, agent: firstAs, task, round, owns: worktree?.owns });
    traceEvent('handoff.session', {
      ...traceFields(turn.trace), handoff: handoffId, callee: agent, as: firstAs, sessionId, reused: !created.includes(sessionId), worktree: !!worktree, round,
    });
    // The hand-off's turns: under the caller's turn, in its run
    const childTrace = (kind: TurnTrace['kind']): TurnTrace => ({
      chatId: turn.trace?.chatId, runId: runCtx?.runId ?? turn.trace?.runId, wf: turn.trace?.wf, stage: turn.trace?.stage,
      kind, parentSession: from.sessionId, parentTurn: turn.trace?.turn, handoff: handoffId, round,
    });
    // What the agent is sent (the block shows the task as given)
    // Knowledge pinned for this work goes with every hand-off under it (and theirs)
    const pinned = this.pinned.get(from.sessionId) ?? '';
    if (pinned) { this.pinned.set(sessionId, pinned); }
    if (runCtx) { this.sessionRunCtx.set(sessionId, runCtx); }
    // The user's steering notes for this work, taken now: before the child's turn, never during one
    const steering = this.steering?.takeFor({ chatId: turn.trace?.chatId, runId: runCtx?.runId ?? turn.trace?.runId, sessionId: from.sessionId }, 'handoff') ?? '';
    // (the closing rule first: the task stays the message's last paragraph)
    const prompt = `${pinned}${HANDOFF_CONTRACT}\n\n${steering}${worktree ? `${worktreeBrief(worktree)}\n\n${task}` : task}`;
    log(`team: ${from.agentName} → ${agent} round ${round}${parallel ? ' (parallel)' : ''}${worktree ? ` in ${worktree.path}` : ''} (session ${sessionId} on ${firstAs})`);
    if (turn.autoApprove) { this.router.setAutoApproveNextTurn(sessionId, true); }

    const { stream } = turn;
    // VS Code's subagent block when available (collapsible, tool calls nested), headings otherwise
    const blockId = hasSubagentParts() ? `handoff-${crypto.randomUUID()}` : undefined;
    const block: SubagentState = {
      agentName: agent,
      description: round > 1 ? `Round ${round} · ${firstLine(task, 100)}` : firstLine(task, 100),
      prompt: task,
      modelName: this.modelLabel(def, sessionId, reason),
      done: false,
    };
    if (blockId) {
      pushSubagent(stream, blockId, block, false);
    } else {
      stream.markdown(`\n\n---\n\n#### ↳ ${from.agentName} handed off to ${[`**${agent}**`, round > 1 ? `round ${round}` : '', block.modelName ?? def?.agent].filter(Boolean).join(' · ')}\n\n${quote(task)}\n\n`);
    }

    let outcome: TurnOutcome = { text: '', changedFiles: [] };
    // Its own stop: the user's Stop, or its caller's turn ending without waiting for it (a runner
    // gave up on the tool call): then nobody is left to read its answer, so it stops
    const cts = new vscode.CancellationTokenSource();
    let orphaned = false;
    const stopWithCaller = turn.token.onCancellationRequested(() => cts.cancel());
    const onCallerEnd = (sid: string) => {
      if (sid !== from.sessionId || cts.token.isCancellationRequested) { return; }
      orphaned = true;
      log(`team: ${from.agentName}'s turn ended without waiting for ${agent}; stopping it`);
      cts.cancel();
    };
    this.router.events.on('end', onCallerEnd);
    try {
      await runOnRoutes({
        agentName: agent, ownRunner: def?.agent ?? '', routes, choice, effort: planned?.effort, sessionManager: this.sessionManager, stream, token: cts.token,
        // (the block's header shows why a route was picked; prose only for real usage limits)
        suppressReorderNotice: !!blockId,
        current: { sessionId, fresh: firstAs !== runAs },
        // A later route on another runner: a session of the agent's copy there
        sessionOn: async route => {
          // (the agent's own runner: the caller's session with it, even when the turn started on a
          // rival's runner; never that runner's session, which cannot take this route's model)
          if (!parallel && def && route.runner === def.agent) {
            if (currentAs !== runAs) {
              sessionId = await this.subSession(from.sessionId, agent, runAs);
              currentAs = runAs;
              this.events.emit('handoff-session', { id: handoffId, fromSession: from.sessionId, toSession: sessionId, agent: runAs, task, round, owns: worktree?.owns });
              if (runCtx) { this.sessionRunCtx.set(sessionId, runCtx); }
              if (pinned) { this.pinned.set(sessionId, pinned); }
              onShown(sessionId);
              if (turn.autoApprove) { this.router.setAutoApproveNextTurn(sessionId, true); }
            }
            return { sessionId, fresh: false };
          }
          const as = runnerOf(route);
          const next = await detached(as);
          this.events.emit('handoff-session', { id: handoffId, fromSession: from.sessionId, toSession: next, agent: as, task, round, owns: worktree?.owns });
          traceEvent('handoff.session', { ...traceFields(turn.trace), handoff: handoffId, callee: agent, as, sessionId: next, reused: false, worktree: !!worktree, round, fallback: true });
          if (runCtx) { this.sessionRunCtx.set(next, runCtx); }
          onShown(next);
          if (turn.autoApprove) { this.router.setAutoApproveNextTurn(next, true); }
          sessionId = next;
          currentAs = as;
          return { sessionId: next, fresh: true };
        },
        run: async session => {
          if (blockId) { pushSubagent(stream, blockId, { ...block, modelName: this.modelLabel(def, session.sessionId, reason) }, true); }
          const request = { prompt, command: undefined, references: [], toolReferences: [], toolInvocationToken: turn.toolToken, sessionResource: turn.sessionResource } as unknown as vscode.ChatRequest;
          const result = await this.runTurn(session.sessionId, request, stream, cts.token, { subagentId: blockId, trace: childTrace('handoff') });
          outcome = (result.metadata as { outcome?: TurnOutcome } | undefined)?.outcome ?? outcome;
          return result;
        },
      });
      // A progress note instead of the answer: let what it left running settle, then ask the same
      // session (which still has all its work) for the answer, once
      if (!outcome.error && !cts.token.isCancellationRequested && looksLikeProgress(outcome.text)) {
        const { lateUpdates } = await waitForQuiet({ sessionId, sessionManager: this.sessionManager, updates: this.updates, token: cts.token });
        if (!cts.token.isCancellationRequested) {
          log(`team: ${agent} replied with a progress note${lateUpdates ? ` (then ${lateUpdates} late update(s))` : ''}; asking for its final answer`);
          stream.markdown(`\n\n_${shownName(agent)} replied with a progress note; Relay asked it for its final answer._\n\n`);
          const before = outcome;
          const nudge = { prompt: FINAL_NUDGE, command: undefined, references: [], toolReferences: [], toolInvocationToken: turn.toolToken, sessionResource: turn.sessionResource } as unknown as vscode.ChatRequest;
          traceEvent('handoff.nudge', { ...traceFields(turn.trace), handoff: handoffId, callee: agent, sessionId });
          const result = await this.runTurn(sessionId, nudge, stream, cts.token, { subagentId: blockId, trace: childTrace('nudge') });
          const again = (result.metadata as { outcome?: TurnOutcome } | undefined)?.outcome;
          if (again) {
            // (an edit either turn left unshown stays the caller's to show, whatever the other showed)
            const unshownFiles = [...new Set([...before.unshownFiles ?? [], ...again.unshownFiles ?? []])];
            outcome = { ...again, changedFiles: [...new Set([...before.changedFiles, ...again.changedFiles])], unshownFiles };
          }
        }
      }
    } finally {
      this.router.events.off('end', onCallerEnd);
      stopWithCaller.dispose();
      cts.dispose();
    }
    outcome.changedFiles.forEach(p => turn.delegatedPaths.add(p));
    (outcome.unshownFiles ?? []).forEach(p => turn.unshownDelegatedPaths.add(p));
    this.pinned.delete(sessionId);
    // (a detached session's context goes with it; the caller's shared sub-session keeps it for later rounds)
    for (const id of created) { this.sessionRunCtx.delete(id); }

    const status = orphaned ? `stopped: ${shownName(from.agentName)} finished without waiting for it`
      : turn.token.isCancellationRequested ? 'stopped by the user' : outcome.error ? `failed: ${outcome.error}` : 'done';
    const failed = status !== 'done';
    if (blockId) {
      const result = failed ? `${status}${outcome.text ? `\n\n${outcome.text}` : ''}` : outcome.text || '(no message)';
      pushSubagent(stream, blockId, { ...block, modelName: this.modelLabel(def, sessionId, reason), result, done: true, isError: failed }, true);
    } else {
      stream.markdown(`\n\n#### ↲ ${agent} reported back to ${from.agentName} (${status})\n\n---\n\n`);
    }
    const done = worktree ? await finishWorktree(worktree, agent).catch(e => { logError('team: worktree not finished', e); return undefined; }) : undefined;
    const files = done ? done.files : outcome.changedFiles.map(p => vscode.workspace.asRelativePath(p));
    const violations = worktree?.owns?.length ? checkLaneViolations(files, worktree.owns) : [];
    const finalStatus = !failed && violations.length
      ? `failed: lane violation (modified files outside ${worktree!.owns!.join(', ')})`
      : status;
    const finalFailed = failed || violations.length > 0;
    if (blockId && violations.length > 0 && !failed) {
      pushSubagent(stream, blockId, { ...block, modelName: this.modelLabel(def, sessionId, reason), result: `${finalStatus}\n\nOut-of-lane files: ${violations.join(', ')}`, done: true, isError: true }, true);
    }
    this.events.emit('handoff-result', { id: handoffId, toSession: sessionId, ok: !finalFailed, status: finalStatus, files });
    const reported = textStats(outcome.text.trim());
    traceEvent('handoff.result', {
      ...traceFields(turn.trace), handoff: handoffId, callee: agent, sessionId, ok: !finalFailed,
      // (the status class only: a failure's text can quote the agent)
      status: orphaned ? 'orphaned' : finalStatus.split(':')[0], stopReason: outcome.stopReason ?? null,
      reportChars: reported.chars, reportHash: reported.hash, files: files.length, laneViolations: violations.length,
    });
    const records = this.records.get(stream) ?? [];
    this.records.set(stream, records);
    records.push({ from: from.agentName, agent, round, status: finalStatus, ok: !finalFailed, files, report: outcome.text.trim(), readOnly: !!def?.readOnly });
    return {
      worktree,
      files,
      violations,
      answer: {
        ok: !outcome.error && !turn.token.isCancellationRequested && !orphaned && violations.length === 0,
        report: [
          `Agent: ${agent}`,
          `Status: ${finalStatus}`,
          `Files changed (measured by the editor): ${files.length ? files.join(', ') : 'none'}`,
          ...(violations.length ? [`Lane violations (out-of-lane files): ${violations.join(', ')}`] : []),
          ...(worktree ? [
            `Worktree: ${worktree.path}, branch ${worktree.branch} (from ${worktree.base.slice(0, 8)}).${done?.note ? ` ${done.note}` : ''}`,
            `To take this work: in ${worktree.root} run \`git merge ${worktree.branch}\`, then \`git worktree remove ${worktree.path}\` and \`git branch -d ${worktree.branch}\`.`,
          ] : []),
          ...(steering ? ['', `The user's steering note was given to ${agent} with this task:`, steering.trim()] : []),
          '',
          'Report:',
          outcome.text.trim() || '(no message)',
        ].join('\n'),
      },
    };
  }

  /** The caller's session with `agent` (on instance `runAs`), created on the first hand-off. */
  private async subSession(callerSessionId: string, agent: string, runAs: string): Promise<string> {
    const key = `${callerSessionId}\n${agent}`;
    const existing = this.subSessions.get(key);
    if (existing && this.sessionManager.getSession(existing)?.agentName === runAs) { return existing; }
    // The run's session for this role (a workflow stage, an earlier hand-off), when it is free
    const runId = this.runOf(callerSessionId);
    const reg = this.runSupport?.registry;
    const known = runId ? reg?.get(runId, agent) : undefined;
    if (known && known !== callerSessionId && this.sessionManager.getSession(known)?.agentName === runAs && !this.router.get(known)) {
      this.subSessions.set(key, known);
      return known;
    }
    const session = await this.sessionManager.createDetachedSession(runAs);
    this.subSessions.set(key, session.sessionId);
    if (runId) { reg?.bind(runId, agent, session.sessionId); }
    return session.sessionId;
  }

  /** The route a session runs on now: its runner and current model. */
  private routeOf(sessionId: string): Route | undefined {
    const session = this.sessionManager.getSession(sessionId);
    if (!session) { return undefined; }
    // (an instance not registered yet, `Reviewer@Claude Code#2`, still names its runner)
    const runner = getAgentConfigs()[session.agentName]?.definition?.agent ?? parseName(session.agentName).runner ?? session.agentName;
    const o = session.configOptions?.find(c => c.category === 'model');
    const model = o && 'currentValue' in o ? String(o.currentValue) : getAgentConfigs()[session.agentName]?.definition?.model;
    return { runner, ...(model ? { model } : {}) };
  }

  /** "Runner · model (effort)" of the session's real runner, plus why the route was planned (a rival family cross-checking). */
  private modelLabel(def: AgentDefinition | undefined, sessionId: string, reason?: string): string | undefined {
    return formatSessionModelLabel(this.sessionManager, sessionId, def, reason);
  }

  dispose(): void {
    this.server?.close();
  }
}


function validWait(ms: unknown): ms is number {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0;
}

/** The answer for a hand-off still running after the wait. */
export function stillRunning(agent: string, id: string, elapsedMs: number): string {
  return `Agent: ${agent}\nStatus: still running (${Math.round(elapsedMs / 1000)}s elapsed, handoff id: ${id})\n\n`
    + `Call handoff_wait with ids: ["${id}"] to continue waiting for its report. Do not send the task again and do not end your turn yet.`;
}

function quote(text: string): string {
  const short = text.length > 600 ? `${text.slice(0, 600)}…` : text;
  return short.split('\n').map(l => `> ${l}`).join('\n');
}

/** An agent in the hand-off list: its description, and the knowledge folders it owns (the subjects it is the specialist for). */
function rosterEntry(name: string, def: AgentDefinition | undefined): { name: string; description?: string } {
  const folders = def?.knowledge?.length ? ` (knowledge: ${def.knowledge.join(', ')})` : '';
  return { name, description: `${def?.description ?? ''}${folders}`.trim() || undefined };
}

/**
 * A read-only agent hands work only to other read-only agents: through a writable one it
 * could still edit files or run commands. The refusal to report, or undefined when allowed.
 */
/** `/loop`'s check: "none", else "auto" (any other string, e.g. a shell command, is ignored). */
export function loopCheck(check: unknown): 'auto' | 'none' {
  return typeof check === 'string' && check.trim().toLowerCase() === 'none' ? 'none' : 'auto';
}

const THOROUGHNESS_RANK: Record<Thoroughness, number> = { fast: 0, balanced: 1, thorough: 2 };
/**
 * The thoroughness a review loop runs at: the deeper of the chat's and the one an agent asked
 * for, except that `balanced` (every chat's default) lets the agent go down to `fast` for a
 * small change. `fast` and `thorough` picked in the toolbar stay floors; a Knowledge Pack's
 * required reviewer runs whatever this returns (`runReviewLoop`).
 */
export function loopThoroughness(user: Thoroughness | undefined, asked: Thoroughness | undefined): Thoroughness | undefined {
  if (!user || !asked) { return user ?? asked; }
  if (user === 'balanced' && asked === 'fast') { return asked; }
  return THOROUGHNESS_RANK[asked] > THOROUGHNESS_RANK[user] ? asked : user;
}

export function readOnlyHandoffRefusal(from: { name: string; readOnly: boolean } | undefined, to: { readOnly: boolean } | undefined, toName: string): string | undefined {
  if (!from?.readOnly || to?.readOnly) { return undefined; }
  return `${from.name} is read-only and may only hand off to read-only agents; "${toName}" can change files or run commands. Do not hand this off; describe the change for the user instead.`;
}

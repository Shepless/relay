import * as vscode from 'vscode';
import { EventEmitter } from 'node:events';
import * as os from 'node:os';

import type {
  NewSessionResponse,
  PromptResponse,
  InitializeResponse,
  ContentBlock,
  SessionModeState,
  SessionModelState,
  AvailableCommand,
  SessionConfigOption,
  SessionInfo as ProtocolSessionInfo,
  AgentCapabilities,
} from '@agentclientprotocol/sdk';
import { RequestError } from '@agentclientprotocol/sdk';

import { AgentManager } from './AgentManager';
import { ConnectionManager, ConnectionInfo } from './ConnectionManager';
import { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
import { SessionHistoryStore } from './SessionHistoryStore';
import { knowledgeAreaNames, knowledgeFor, rulesForAgents } from '../team/AgentKnowledge';
import { textStats, traceEvent } from '../trace/Trace';
import { promptWithAttachments, type PromptAttachments } from '../chat/Attachments';
import { getAgentConfigs, isReserved as isReservedName, AgentConfigEntry } from '../config/AgentConfig';
import type { McpServer } from '@agentclientprotocol/sdk';

/** Extra MCP servers per session (agent hand-offs, see team/Handoffs). */
export interface SessionTools {
  mcpServersFor(agentName: string): { servers: McpServer[]; bind: (sessionId: string) => void };
}
import { log, logError } from '../utils/Logger';
import { sendEvent, sendError } from '../utils/TelemetryManager';
import { agentOfName, parseName, staleRunnerProcesses, stripInstance } from '../config/AgentNames';
import { NATIVE_SUBAGENT_TOOLS } from '../protocol/ToolNames';

export interface SessionInfo {
  sessionId: string;
  agentId: string;
  agentName: string;
  agentDisplayName: string;
  cwd: string;
  createdAt: string;
  initResponse: InitializeResponse;
  modes: SessionModeState | null;
  models: SessionModelState | null;
  /**
   * Generic session config options (agent protocol "Session Config Options" — supersedes
   * `modes` / `models`). `null` means the agent did not provide this field.
   * Per spec, when both `configOptions` and `modes` are present, clients
   * should use `configOptions` exclusively.
   */
  configOptions: SessionConfigOption[] | null;
  availableCommands: AvailableCommand[];
  /** Latest title supplied via `session_info_update`, if any. */
  title?: string;
  /** Set once the session is known read-only, and kept: an agent file deleted or broken mid-session does not free it. */
  readOnly?: boolean;
}

/**
 * Discovery flags for an agent, derived from `initialize.agentCapabilities`.
 * Populated lazily when {@link SessionManager.ensureConnected} runs.
 */
export interface AgentCapabilitySummary {
  list: boolean;
  load: boolean;
  resume: boolean;
}

/**
 * Why an agent expansion failed (used to surface a useful tree placeholder).
 */
/**
 * Sent with session/new, load and resume. claude-agent-acp then forwards the
 * SDK's rate limit events (`_claude/sdkMessage`), shown in the Agents view;
 * other agents ignore it.
 */
const SESSION_META = { claudeCode: { emitRawSDKMessages: [{ type: 'rate_limit_event' }] } };

/** Claude Code's tools that start its own subagents. */

/**
 * Session `_meta` for an agent: an agent file with `native-subagents: false` gets
 * Claude Code's subagent tools disallowed (claude-agent-acp merges
 * `_meta.claudeCode.options.disallowedTools` into its own list; other agents ignore it).
 */
function sessionMeta(agentName: string) {
  const def = getAgentConfigs()[agentName]?.definition;
  if (!def || def.nativeSubagents) { return SESSION_META; }
  return { claudeCode: { ...SESSION_META.claudeCode, options: { disallowedTools: [...NATIVE_SUBAGENT_TOOLS] } } };
}

/**
 * Told to an agent file with `native-subagents: false` on its first prompt: the session
 * `_meta` above only reaches Claude Code, so Antigravity and Codex get it in words.
 */
export const NO_NATIVE_SUBAGENTS = 'Do not start your runner\'s own subagents or swarms (such as invoke_subagent, swarm, run_workflow, Task, or Agent); '
  + 'do this work directly in your session (or use Relay\'s handoff tool if you have one).';

export interface ConnectOptions {
  /** Folder to load / resume the session in (a session started elsewhere); defaults to the workspace. */
  cwd?: string;
}

export type AgentConnectionError =
  | { kind: 'auth-cancelled' }
  | { kind: 'connect-failed'; message: string };

/**
 * Manages the lifecycle of agent connections.
 *
 * The "session" concept is hidden from the user — they just see agents.
 * Internally we still use agent sessions for protocol compliance, but the
 * user-facing model is: pick an agent → chat.
 */
/** Read-only sessions run in plan mode: their answer belongs in the chat, not in a plan file. */
const READ_ONLY_ANSWER = "Relay runs read-only sessions in cautious/plan mode to block code edits: give your full answer directly in chat (and call Relay's propose_*, mark_verified, submit_result, or ask_user tools directly when needed) rather than writing a plan file or calling ExitPlanMode.";

export class SessionManager extends EventEmitter {
  private sessions: Map<string, SessionInfo> = new Map();
  private activeSessionId: string | null = null;

  /** Maps agentName → activeSessionId for the one-session-per-agent model. */
  private agentSessions: Map<string, string> = new Map();

  /**
   * Buffers session/update payloads that arrive before the corresponding
   * session is registered in `this.sessions`. Drained by createAgentSession
   * once the session is set up. This closes a microtask race between the
   * resolution of `newSession` and the SDK's async notification dispatch.
   */
  private pendingAvailableCommands: Map<string, AvailableCommand[]> = new Map();
  private pendingConfigOptions: Map<string, SessionConfigOption[]> = new Map();
  private pendingTitles: Map<string, string> = new Map();

  /**
   * Cache of `initialize.agentCapabilities` per agent so the tree can render
   * without paying the connect cost on every render.
   */
  private capabilities: Map<string, AgentCapabilitySummary> = new Map();

  /** Connects in progress per agent. */
  private connecting: Map<string, Promise<SessionInfo>> = new Map();
  /** Spawns in progress per agent (ensureConnected). */
  private spawning: Map<string, Promise<ConnectionInfo>> = new Map();

  /** Prompts in flight per agent. */
  private busy: Map<string, number> = new Map();
  /** Bumped when an agent's process is forgotten: prompts started before it no longer count down its busy counter. */
  private busyGeneration: Map<string, number> = new Map();
  /** Sessions with a prompt running. */
  private readonly busySessions = new Set<string>();
  /** Last connect / prompt time per agent (ms epoch), for idle disconnects. */
  private lastActivity: Map<string, number> = new Map();

  /** Set of session IDs that are currently being replayed via `session/load`. */
  private loadingSessionIds: Set<string> = new Set();

  /** Client-side session history (optional — only used for tier-2 tree). */
  private historyStore: SessionHistoryStore | null = null;

  /** Hand-off tools for agents defined in agent files. */
  private tools: SessionTools | null = null;
  /** Sessions that already received their agent file's instructions. */
  private instructed: Set<string> = new Set();

  constructor(
    private readonly agentManager: AgentManager,
    private readonly connectionManager: ConnectionManager,
    private readonly sessionUpdateHandler: SessionUpdateHandler,
  ) {
    super();
  }

  /** Wire in the persistent session-history store (called once at startup). */
  setHistoryStore(store: SessionHistoryStore): void {
    this.historyStore = store;
  }

  setSessionTools(tools: SessionTools): void {
    this.tools = tools;
  }

  private mcpServersFor(agentName: string): { servers: McpServer[]; bind: (sessionId: string) => void } {
    return this.tools?.mcpServersFor(agentName) ?? { servers: [], bind: () => {} };
  }

  /**
   * A new session with an agent that does not become the active one (a
   * hand-off target), connecting first when needed.
   */
  async createDetachedSession(agentName: string, cwd?: string): Promise<SessionInfo> {
    const conn = await this.ensureConnected(agentName);
    const agentId = this.findAgentIdForConnection(conn);
    if (!agentId) {
      throw new Error(`Unable to locate agent process for "${agentName}".`);
    }
    const session = await this.createAgentSession(agentName, agentId, conn, cwd ?? this.getWorkspaceCwd());
    // Detached sessions are Relay's own working sessions (hand-offs, side questions): never chats to list
    this.emit('session-internal', agentName, session.sessionId);
    return session;
  }

  /**
   * The session options (models, efforts, modes) an agent offers, read from a
   * throwaway session that is not recorded in the chat history.
   */
  async probeSessionOptions(agentName: string): Promise<SessionConfigOption[]> {
    const conn = await this.ensureConnected(agentName);
    const response = await conn.connection.newSession({ _meta: sessionMeta(agentName), cwd: this.getWorkspaceCwd(), mcpServers: [] });
    const options = ((response as any).configOptions ?? []) as SessionConfigOption[];
    // (a throwaway: closed on the agent, which otherwise keeps a process for it)
    if (this.canClose(conn)) { void conn.connection.closeSession({ sessionId: response.sessionId }).catch(() => undefined); }
    this.emit('session-options', agentName, options);
    return options;
  }

  /** Every live session of an agent (its chats' and hand-offs'), by agent name. */
  sessionIdsOf(agentName: string): string[] {
    return [...this.sessions.values()].filter(s => s.agentName === agentName).map(s => s.sessionId);
  }

  /**
   * Every live session of an agent file, its instances and runner copies included. `match`:
   * `agent` (`Reviewer`, `Reviewer#2`, `Reviewer@Claude Code#2`: for read-only), or `base`
   * (`Reviewer`, `Reviewer#2`: the sessions that run the file's own model and effort).
   */
  sessionIdsForAgent(agentName: string, match: 'agent' | 'base' = 'agent'): string[] {
    const of = match === 'agent' ? agentOfName : stripInstance;
    return [...this.sessions.values()].filter(s => of(s.agentName) === agentName).map(s => s.sessionId);
  }

  /** Set one session option (by category) to a value the agent offers; false when it offers none. */
  async setOptionByCategory(sessionId: string, category: string, wanted: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    const opt = session?.configOptions?.find(o => o.category === category);
    const value = opt ? optionValues(opt).find(v => v.toLowerCase() === wanted.toLowerCase()) : undefined;
    if (!opt || !value) { return false; }
    if ('currentValue' in opt && String(opt.currentValue) === value) { return true; }
    await this.setConfigOption(sessionId, opt.id, value);
    return true;
  }

  /**
   * Put a session in the most cautious mode its agent offers, whatever the runner calls it:
   * a planning / read-only mode, else one that asks before acting; never an auto-approving one.
   * Returns the mode chosen, or undefined when the agent offers no such mode.
   */
  async setCautiousMode(sessionId: string): Promise<string | undefined> {
    const session = this.sessions.get(sessionId);
    if (!session) { return undefined; }
    const opt = session.configOptions?.find(o => o.category === 'mode');
    const values = opt ? optionValues(opt) : (session.modes?.availableModes ?? []).map(m => m.id);
    const pick = CAUTIOUS.map(re => values.find(v => re.test(v) && !UNSAFE_MODE.test(v))).find(Boolean);
    if (!pick) { return undefined; }
    if (opt) { await this.setConfigOption(sessionId, opt.id, pick); } else { await this.setMode(sessionId, pick); }
    // (read back: an adapter that answers with another mode has not switched)
    const current = currentMode(session);
    if (current !== undefined && !isCautiousMode(current)) { throw new Error(`asked for mode "${pick}" but the session is in "${current}"`); }
    return pick;
  }

  /** The agent file behind a session (read live, so a change to `read-only` counts at once). */
  protected definitionOf(session: SessionInfo): AgentConfigEntry['definition'] {
    return getAgentConfigs()[session.agentName]?.definition;
  }

  /**
   * Hold a session read-only whatever its agent file says (a `consult` session): sticky, so
   * `enforceReadOnly`, mode changes and the first prompt's instructions all treat it as read-only.
   */
  markReadOnly(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) { return false; }
    session.readOnly = true;
    return true;
  }

  /** Read-only now or ever before in this session (sticky: see {@link SessionInfo.readOnly}). */
  private isReadOnlySession(session: SessionInfo): boolean {
    if (!session.readOnly && this.definitionOf(session)?.readOnly) { session.readOnly = true; }
    return !!session.readOnly;
  }

  /**
   * A read-only agent's session that offers modes must be in a cautious one: switched to one
   * when it is not, else an error (the caller refuses to go on). Sessions without modes rely on
   * the permission handler's refusals and pass.
   */
  async enforceReadOnly(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || !this.isReadOnlySession(session) || !exposesModes(session)) { return; }
    if (isCautiousMode(currentMode(session))) { return; }
    let reason = '';
    try {
      const picked = await this.setCautiousMode(sessionId);
      if (!picked) { reason = 'its runner offers no cautious mode'; }
    } catch (e: any) { reason = String(e?.message ?? e); }
    const current = currentMode(session);
    if (exposesModes(session) && !isCautiousMode(current)) {
      throw new Error(`${session.agentName} is read-only, but its session could not be put in a cautious mode (${reason || `it is in "${current ?? 'unknown'}"`}). Refusing to run it.`);
    }
  }

  /** Set the model and effort an agent file asks for (on a new session, or when the agent is picked). */
  async applyAgentDefaults(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) { await this.applyDefinition(session); }
  }

  private async applyDefinition(session: SessionInfo): Promise<void> {
    const def = this.definitionOf(session);
    if (!def) { return; }
    if (def.readOnly) { session.readOnly = true; }
    // Mode: the file's, else the agent's auto mode when it has one (agents just get on with it);
    // a read-only agent gets its runner's most cautious mode instead (set below)
    const modes = optionValues(session.configOptions?.find(o => o.category === 'mode') ?? ({} as SessionConfigOption));
    // (`read-only` wins over `mode:`: the file's mode is never applied to a read-only agent)
    if (def.readOnly && def.mode) {
      logError(`${def.file}: "mode: ${def.mode}" is ignored on a read-only agent`, new Error(def.mode));
    }
    const mode = def.readOnly ? undefined : def.mode ?? modes.find(v => v.toLowerCase() === 'auto');
    for (const [category, wanted] of [['model', def.model], ['thought_level', def.effort], ['mode', mode]] as const) {
      if (!wanted) { continue; }
      const opt = session.configOptions?.find(o => o.category === category);
      const values = opt ? optionValues(opt) : [];
      const value = values.find(v => v.toLowerCase() === wanted.toLowerCase());
      if (!opt || !value) {
        logError(`${def.file}: ${category} "${wanted}" is not offered by ${def.agent} (${values.join(', ') || 'no options'})`, new Error(wanted));
        void vscode.window.showWarningMessage(`${def.name}: ${category === 'thought_level' ? 'effort' : category} "${wanted}" is not offered by ${def.agent}. Offered: ${values.join(', ') || 'none'}.`);
        continue;
      }
      try {
        await this.setConfigOption(session.sessionId, opt.id, value);
      } catch (e) {
        logError(`${def.name}: setting ${category} to ${value} failed`, e);
      }
    }
    if (def.readOnly) {
      // Its runner's most cautious mode; sendPrompt refuses to prompt the session while that has not worked
      await this.setCautiousMode(session.sessionId).catch(e => logError(`${def.name}: could not set a read-only mode`, e));
      await this.enforceReadOnly(session.sessionId).catch(e => {
        logError(`${def.name}: could not set a read-only mode`, e);
        void vscode.window.showWarningMessage(`${def.name}: ${e?.message ?? e}`);
      });
    }
  }

  /** Public accessor for downstream UI. */
  getHistoryStore(): SessionHistoryStore | null {
    return this.historyStore;
  }

  /**
   * Read cached capabilities for an agent. Returns `undefined` if the agent
   * has never been initialized — callers can call {@link ensureConnected}
   * first to populate.
   */
  getCachedCapabilities(agentName: string): AgentCapabilitySummary | undefined {
    return this.capabilities.get(agentName);
  }

  private getWorkspaceCwd(): string {
    // Without a folder the extension host's cwd is often "/"
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir();
  }

  private summarizeCapabilities(caps: AgentCapabilities | undefined | null): AgentCapabilitySummary {
    const sc: any = (caps as any)?.sessionCapabilities;
    return {
      list: !!sc?.list,
      load: !!(caps as any)?.loadSession,
      resume: !!sc?.resume,
    };
  }

  /**
   * Connect to an agent and start chatting (other agents stay connected: one per Relay
   * chat). Reuses the agent's live session, else creates one.
   */
  async connectToAgent(agentName: string, _options: ConnectOptions = {}): Promise<SessionInfo> {
    // Concurrent callers (e.g. several chat pickers) share one connect instead of spawning several processes
    const pending = this.connecting.get(agentName);
    if (pending) { return pending; }
    const connect = this.connectToAgentOnce(agentName);
    this.connecting.set(agentName, connect);
    try {
      return await connect;
    } finally {
      this.connecting.delete(agentName);
      this.scheduleStaleRetire();
    }
  }

  private async connectToAgentOnce(agentName: string): Promise<SessionInfo> {
    this.retireIfStale(agentName);
    // If we already have a live session with this agent, reuse it
    const existingSessionId = this.agentSessions.get(agentName);
    if (existingSessionId && this.sessions.has(existingSessionId)) {
      this.activeSessionId = existingSessionId;
      this.emit('active-session-changed', existingSessionId);
      return this.sessions.get(existingSessionId)!;
    }

    const configs = getAgentConfigs();
    const config = configs[agentName];
    if (!config) {
      throw new Error(`Unknown agent: ${agentName}. Available: ${Object.keys(configs).join(', ')}`);
    }

    log(`SessionManager: connecting to agent "${agentName}"`);
    sendEvent('agent/connect.start', { agentName });
    const connectStartTime = Date.now();

    try {
      const workspaceCwd = this.getWorkspaceCwd();

      // Reuses a process spawned earlier without a session (e.g. a capability probe)
      const connInfo = await this.ensureConnected(agentName);
      const agentId = this.findAgentIdForConnection(connInfo);
      if (!agentId) {
        throw new Error(`Unable to locate agent process for "${agentName}".`);
      }

      // Create agent session (with auth handling). The session is already
      // registered in `this.sessions` by createAgentSession so that any
      // notifications arriving during/after newSession can be persisted.
      const sessionInfo = await this.createAgentSession(agentName, agentId, connInfo, workspaceCwd);

      this.agentSessions.set(agentName, sessionInfo.sessionId);
      this.activeSessionId = sessionInfo.sessionId;

      this.emit('agent-connected', agentName);
      this.emit('active-session-changed', sessionInfo.sessionId);

      log(`Connected to agent ${agentName}, session ${sessionInfo.sessionId}`);
      sendEvent('agent/connect.end', { agentName, result: 'success' }, { duration: Date.now() - connectStartTime });
      return sessionInfo;
    } catch (e: any) {
      sendError('agent/connect.end', { agentName, result: 'error', errorMessage: e.message || String(e) }, { duration: Date.now() - connectStartTime });
      throw e;
    }
  }

  /** Spawn an agent process, watch its lifetime and initialize the agent protocol connection. */
  private async spawnConnection(
    agentName: string,
    config: AgentConfigEntry,
    cwd: string,
  ): Promise<{ agentId: string; connInfo: ConnectionInfo }> {
    const agentInstance = this.agentManager.spawnAgent(agentName, config, cwd);
    const agentId = agentInstance.id;

    // Listen for agent errors/close, until this process is gone
    const onError = (evt: { agentId: string; error: Error }) => {
      if (evt.agentId === agentId) {
        logError(`Agent ${agentName} error`, evt.error);
        this.emit('agent-error', agentId, evt.error);
      }
    };
    const onClosed = (evt: { agentId: string; code: number | null }) => {
      if (evt.agentId === agentId) {
        this.agentManager.off('agent-error', onError);
        this.agentManager.off('agent-closed', onClosed);
        this.connectionManager.removeConnection(agentId);
        log(`Agent ${agentName} closed with code ${evt.code}`);
        // Clean up the sessions of this agent process
        if ([...this.sessions.values()].some(s => s.agentId === agentId)) {
          this.forgetAgentProcess(agentName, agentId);
        }
        this.emit('agent-closed', agentId, evt.code);
      }
    };
    this.agentManager.on('agent-error', onError);
    this.agentManager.on('agent-closed', onClosed);

    const agentProcess = this.agentManager.getAgent(agentId);
    if (!agentProcess) {
      throw new Error('Agent process not found after spawn');
    }
    try {
      const connInfo = await this.connectionManager.connect(agentId, agentProcess.process);
      this.capabilities.set(agentName, this.summarizeCapabilities(connInfo.initResponse.agentCapabilities));
      this.markActivity(agentName);
      return { agentId, connInfo };
    } catch (e) {
      this.agentManager.killAgent(agentId);
      throw e;
    }
  }

  /** A running, initialized process of the agent, if any. */
  private findRunningConnection(agentName: string): { agentId: string; connInfo: ConnectionInfo } | undefined {
    for (const instance of this.agentManager.getRunningAgents()) {
      const connInfo = instance.name === agentName ? this.connectionManager.getConnection(instance.id) : undefined;
      if (connInfo) { return { agentId: instance.id, connInfo }; }
    }
    return undefined;
  }

  /**
   * Start an additional agent session with an agent on its existing connection
   * (connecting first when needed) and make it the active session. Earlier
   * sessions on the same connection stay usable, so several chats can each
   * keep their own agent conversation.
   */
  async startNewSession(agentName: string): Promise<SessionInfo> {
    if (!this.agentSessions.has(agentName) && !this.findRunningConnection(agentName)) {
      return this.connectToAgent(agentName);
    }
    const conn = await this.ensureConnected(agentName);
    const agentId = this.findAgentIdForConnection(conn);
    if (!agentId) {
      throw new Error(`Unable to locate agent process for "${agentName}".`);
    }
    const sessionInfo = await this.createAgentSession(agentName, agentId, conn, this.getWorkspaceCwd());
    this.activateSession(sessionInfo.sessionId);
    log(`Started new session ${sessionInfo.sessionId} with ${agentName}`);
    return sessionInfo;
  }

  /** Make a known session the active one (for its agent and globally). */
  activateSession(sessionId: string): SessionInfo | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) { return undefined; }
    this.agentSessions.set(session.agentName, sessionId);
    if (this.activeSessionId !== sessionId) {
      this.activeSessionId = sessionId;
      this.emit('active-session-changed', sessionId);
    }
    return session;
  }

  /**
   * Disconnect from an agent: kill process and clean up.
   */
  async disconnectAgent(agentName: string): Promise<void> {
    const sessionId = this.agentSessions.get(agentName);
    if (!sessionId) { return; }

    const session = this.sessions.get(sessionId);
    if (!session) { return; }

    log(`Disconnecting agent ${agentName}`);
    sendEvent('agent/disconnect', { agentName });

    this.agentManager.killAgent(session.agentId);
    this.connectionManager.removeConnection(session.agentId);
    this.forgetAgentProcess(agentName, session.agentId);
  }

  /**
   * A failed session start (or a refused sign-in) stops its agent process only when no
   * other session uses it: the process may be serving another chat's turn.
   */
  private killIfUnused(agentId: string): void {
    if ([...this.sessions.values()].some(s => s.agentId === agentId)) { log(`Keeping agent process ${agentId}: other sessions use it`); return; }
    this.agentManager.killAgent(agentId);
  }

  /** Drop every session of an agent process that is gone. */
  private forgetAgentProcess(agentName: string, agentId: string): void {
    const wasActive = this.getActiveSession()?.agentId === agentId;
    if (this.getAgentSession(agentName)?.agentId === agentId) { this.agentSessions.delete(agentName); }
    for (const [id, s] of this.sessions) {
      if (s.agentId === agentId) { this.sessions.delete(id); }
    }
    this.busy.delete(agentName);
    this.busyGeneration.set(agentName, (this.busyGeneration.get(agentName) ?? 0) + 1);
    if (wasActive) { this.activeSessionId = null; }

    this.emit('agent-disconnected', agentName);
    if (wasActive) { this.emit('active-session-changed', null); }
  }

  /**
   * Internal: create the agent session with auth handling.
   */
  private async createAgentSession(
    agentName: string,
    agentId: string,
    connInfo: ConnectionInfo,
    cwd: string,
  ): Promise<SessionInfo> {
    let sessionResponse: NewSessionResponse;
    const tools = this.mcpServersFor(agentName);
    try {
      sessionResponse = await connInfo.connection.newSession({
        _meta: sessionMeta(agentName),
        cwd,
        mcpServers: tools.servers,
      });
    } catch (e: any) {
      if (!this.isAuthRequiredError(e)) {
        logError('Failed to create session', e);
        this.killIfUnused(agentId);
        throw e;
      }
      // Auth required — interactively authenticate, then retry.
      await this.runAuthFlow(agentName, agentId, connInfo);
      try {
        sessionResponse = await connInfo.connection.newSession({
          _meta: sessionMeta(agentName),
          cwd,
          mcpServers: tools.servers,
        });
      } catch (retryErr) {
        logError('Failed to create session after authentication', retryErr);
        this.killIfUnused(agentId);
        throw retryErr;
      }
    }

    const sessionInfo = this.newSessionInfo(connInfo, agentId, agentName, sessionResponse.sessionId, cwd, sessionResponse);

    // Register the session into the map *synchronously* with newSession's
    // resolution so that any session/update notifications dispatched by the
    // agent (e.g. available_commands_update) can be persisted onto it. If
    // we waited until connectToAgent's continuation, notifications would
    // race and be dropped by handleSessionUpdate.
    this.sessions.set(sessionInfo.sessionId, sessionInfo);
    this.drainPending(sessionInfo);

    // Capture in the local history store so it appears in the tree.
    this.historyStore?.upsertNew(agentName, cwd, sessionInfo.sessionId);

    tools.bind(sessionInfo.sessionId);
    // Every session Relay creates (chats, hand-offs): never listed as an external session
    this.emit('session-created', agentName, sessionInfo.sessionId);
    // The models and efforts this agent offers (read by the model directory)
    this.emit('session-options', agentName, sessionInfo.configOptions ?? []);
    await this.applyDefinition(sessionInfo);
    return sessionInfo;
  }

  /** Returns true if a thrown error denotes agent protocol "auth required" (-32000). */
  private isAuthRequiredError(e: any): boolean {
    return (e instanceof RequestError && e.code === -32000)
      || (e?.code === -32000)
      || (typeof e?.message === 'string' && /auth.?required/i.test(e.message));
  }

  /**
   * Run the interactive auth flow against an already-initialized connection.
   * Throws if the user cancels or auth fails — caller is expected to clean
   * up the agent process.
   */
  private async runAuthFlow(
    agentName: string,
    agentId: string,
    connInfo: ConnectionInfo,
  ): Promise<void> {
    const authMethods = connInfo.initResponse.authMethods;
    if (!authMethods || authMethods.length === 0) {
      this.killIfUnused(agentId);
      throw new Error(
        `Agent "${agentName}" requires authentication but did not advertise any auth methods.`,
      );
    }

    log(`Agent requires authentication. Methods: ${authMethods.map(m => m.name).join(', ')}`);

    let selectedMethod = authMethods[0];
    if (authMethods.length > 1) {
      const picked = await vscode.window.showQuickPick(
        authMethods.map(m => ({
          label: m.name,
          description: m.description || '',
          detail: `ID: ${m.id}`,
          method: m,
        })),
        {
          placeHolder: 'Select an authentication method',
          title: `${agentName} requires authentication`,
        },
      );
      if (!picked) {
        this.killIfUnused(agentId);
        throw new Error('Authentication cancelled by user.');
      }
      selectedMethod = picked.method;
    } else {
      const confirm = await vscode.window.showInformationMessage(
        `${agentName} requires authentication via "${selectedMethod.name}".`,
        { modal: true, detail: selectedMethod.description || undefined },
        'Authenticate',
      );
      if (confirm !== 'Authenticate') {
        this.killIfUnused(agentId);
        throw new Error('Authentication cancelled by user.');
      }
    }

    try {
      log(`Authenticating with method: ${selectedMethod.name} (${selectedMethod.id})`);
      await connInfo.connection.authenticate({ methodId: selectedMethod.id });
      log('Authentication successful');
    } catch (authErr: any) {
      logError('Authentication failed', authErr);
      this.killIfUnused(agentId);
      throw new Error(`Authentication failed: ${authErr.message}`);
    }
  }

  /**
   * Drain any buffered state captured before the session was registered.
   * Used by all session-registration paths (new / load / resume).
   */
  private drainPending(sessionInfo: SessionInfo): void {
    const pendingCmds = this.pendingAvailableCommands.get(sessionInfo.sessionId);
    if (pendingCmds) {
      sessionInfo.availableCommands = pendingCmds;
      this.pendingAvailableCommands.delete(sessionInfo.sessionId);
    }
    const pendingCfg = this.pendingConfigOptions.get(sessionInfo.sessionId);
    if (pendingCfg !== undefined) {
      sessionInfo.configOptions = pendingCfg;
      this.pendingConfigOptions.delete(sessionInfo.sessionId);
    }
    const pendingTitle = this.pendingTitles.get(sessionInfo.sessionId);
    if (pendingTitle !== undefined) {
      sessionInfo.title = pendingTitle;
      this.pendingTitles.delete(sessionInfo.sessionId);
    }
  }

  /**
   * Send a prompt to the active session. Attachments (pasted images, `#file`, `#selection`)
   * go as ACP content blocks the runner says it takes, with a note naming their paths.
   */
  async sendPrompt(sessionId: string, text: string, attachments?: PromptAttachments): Promise<PromptResponse> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const connInfo = this.connectionManager.getConnection(session.agentId);
    if (!connInfo) {
      throw new Error(`No connection for agent: ${session.agentId}`);
    }

    // UI tests (RELAY_E2E_NODE set) talk to the fake agents only: never prompt a real runner,
    // whose turns use the user's subscription (starting one to read its models is fine)
    if (process.env.RELAY_E2E_NODE) {
      const cfg = getAgentConfigs()[session.agentName];
      if (!cfg?.args?.some(a => a.includes('test-fixtures'))) {
        throw new Error(`UI test tried to prompt ${session.agentName} (a real runner); only the fake agents may be prompted in tests`);
      }
    }
    // A read-only agent never runs in a mode that acts on its own (fails closed)
    await this.enforceReadOnly(sessionId);
    log(`sendPrompt: session=${sessionId}, text="${text.substring(0, 50)}..."`);

    // The house rules, an agent file's instructions, then its knowledge areas go with the session's first prompt
    const def = getAgentConfigs()[session.agentName]?.definition;
    let injected: { rules: number; instructions: number; knowledge: number; areas: string[] } | null = null;
    if (def && !this.instructed.has(sessionId)) {
      const knowledge = knowledgeFor(def);
      const rules = rulesForAgents();
      const readOnly = !!(session.readOnly || def.readOnly);
      const parts = [
        rules ? `<house-rules>\n${rules}\n</house-rules>` : '',
        def.instructions || !def.nativeSubagents || readOnly
          ? `<agent-instructions name="${def.name}">\n${[def.instructions, def.nativeSubagents ? '' : NO_NATIVE_SUBAGENTS, readOnly ? READ_ONLY_ANSWER : ''].filter(Boolean).join('\n\n')}\n</agent-instructions>` : '',
        knowledge ? `<agent-knowledge>\n${knowledge}\n</agent-knowledge>` : '',
      ].filter(Boolean);
      if (parts.length) { text = `${parts.join('\n\n')}\n\n${text}`; }
      // (sizes and area names only: the blocks themselves never go into the journal)
      injected = { rules: rules.length, instructions: def.instructions?.length ?? 0, knowledge: knowledge.length, areas: knowledge ? knowledgeAreaNames(def) : [] };
    }

    // (after the log line above: attachment text never reaches the log)
    const attached = promptWithAttachments(text, attachments, session.initResponse.agentCapabilities?.promptCapabilities);
    text = attached.text;
    const prompt: ContentBlock[] = [
      { type: 'text', text },
      ...attached.blocks,
    ];

    const agentName = session.agentName;
    this.busy.set(agentName, (this.busy.get(agentName) ?? 0) + 1);
    const generation = this.busyGeneration.get(agentName) ?? 0;
    this.busySessions.add(sessionId);
    let response: PromptResponse | undefined;
    const started = Date.now();
    const sent = textStats(text);
    // (counts only: never attachment contents)
    traceEvent('prompt.start', { sessionId, agent: agentName, chars: sent.chars, hash: sent.hash, injected, attachments: attachments?.blocks.length ?? 0, attachmentsSent: attached.blocks.length });
    try {
      // A killed or crashed agent never answers: its connection closing ends the turn
      response = await Promise.race([
        connInfo.connection.prompt({ sessionId, prompt }),
        connInfo.connection.closed.then(() => { throw new Error(`${agentName} stopped: its process ended.`); }),
      ]);
    } finally {
      // (not when the process was forgotten meanwhile: its counter started again from nothing)
      if ((this.busyGeneration.get(agentName) ?? 0) === generation) {
        const left = (this.busy.get(agentName) ?? 0) - 1;
        if (left > 0) { this.busy.set(agentName, left); } else { this.busy.delete(agentName); this.scheduleStaleRetire(); }
      }
      this.busySessions.delete(sessionId);
      this.markActivity(agentName);
      traceEvent('prompt.end', { sessionId, stopReason: response?.stopReason ?? null, ms: Date.now() - started, ...(response ? {} : { failed: true }) });
    }

    log(`Prompt response: stopReason=${response.stopReason}`);
    // Instructions count as given once a prompt carrying them got through (a failed first prompt
    // is retried with them)
    this.instructed.add(sessionId);
    this.emit('prompt-response', agentName, response, sessionId);
    return response;
  }

  /**
   * Cancel an active prompt turn.
   */
  async cancelTurn(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) { return; }

    const connInfo = this.connectionManager.getConnection(session.agentId);
    if (!connInfo) { return; }

    log(`Cancelling turn for session ${sessionId}`);
    await connInfo.connection.cancel({ sessionId });
  }

  /**
   * Set the session mode (plan, code…). A session with `configOptions` sets its `mode`
   * option instead (agent protocol: clients that support config options use them
   * when both are present).
   */
  async setMode(sessionId: string, modeId: string): Promise<void> {
    this.refuseUnsafeMode(sessionId, modeId);
    await this.setSessionChoice(sessionId, 'mode', modeId, async (conn, session) => {
      await conn.setSessionMode({ sessionId, modeId });
      if (session.modes) { session.modes.currentModeId = modeId; }
      this.emit('mode-changed', sessionId, modeId);
    });
  }

  /** A read-only agent's session only ever goes to a cautious mode, whoever asks (toolbar, file, code). */
  private refuseUnsafeMode(sessionId: string, modeId: string): void {
    const session = this.sessions.get(sessionId);
    if (session && this.isReadOnlySession(session) && !isCautiousMode(modeId)) {
      const err = new Error(`${session.agentName} is read-only: mode "${modeId}" is not allowed`);
      logError('read-only agent: mode change refused', err);
      throw err;
    }
  }

  /** Set the session model (experimental); through its `model` config option when it has one. */
  async setModel(sessionId: string, modelId: string): Promise<void> {
    await this.setSessionChoice(sessionId, 'model', modelId, async (conn, session) => {
      await (conn as any).unstable_setSessionModel({ sessionId, modelId });
      if (session.models) { session.models.currentModelId = modelId; }
      this.emit('model-changed', sessionId, modelId);
    });
  }

  /** A mode or model: through the session's config option of that category, else the legacy call. */
  private async setSessionChoice(sessionId: string, category: 'mode' | 'model', value: string,
    legacy: (conn: ConnectionInfo['connection'], session: SessionInfo) => Promise<void>): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) { return; }
    const opt = session.configOptions?.find(o => o.category === category);
    if (opt) { await this.setConfigOption(sessionId, opt.id, value); return; }
    const connInfo = this.connectionManager.getConnection(session.agentId);
    if (connInfo) { await legacy(connInfo.connection, session); }
  }

  /**
   * Set a generic session config option (agent protocol "Session Config Options").
   * The agent's response contains the full configOptions array — we
   * replace our local copy so that cascading changes (e.g. changing the
   * model adjusts thought-level options) are reflected.
   */
  async setConfigOption(sessionId: string, configId: string, value: string): Promise<SessionConfigOption[] | null> {
    const session = this.sessions.get(sessionId);
    if (!session) { return null; }

    if (session.configOptions?.find(o => o.id === configId)?.category === 'mode') { this.refuseUnsafeMode(sessionId, value); }
    const connInfo = this.connectionManager.getConnection(session.agentId);
    if (!connInfo) { return null; }

    const response = await connInfo.connection.setSessionConfigOption({
      sessionId,
      configId,
      value,
    });

    const options = (response as any)?.configOptions ?? null;
    this.applyConfigOptions(sessionId, options);
    return options;
  }

  /**
   * Replace a session's configOptions in place and notify listeners.
   * Used by both the setter response and the `config_option_update`
   * push-notification handler.
   */
  applyConfigOptions(sessionId: string, options: SessionConfigOption[] | null): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      // Buffer until the session is registered (handles the race where a
      // notification is dispatched before createAgentSession finishes).
      this.pendingConfigOptions.set(sessionId, options ?? []);
      return;
    }
    session.configOptions = options ?? null;
    this.emit('config-options-changed', sessionId, session.configOptions);
  }

  /**
   * Replace a session's availableCommands and notify listeners. Buffers
   * the value if the session isn't registered yet (race during creation).
   */
  applyAvailableCommands(sessionId: string, commands: AvailableCommand[]): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      this.pendingAvailableCommands.set(sessionId, commands);
      return;
    }
    session.availableCommands = commands;
    this.emit('available-commands-changed', sessionId, commands);
  }

  /**
   * Apply a `session_info_update` notification: patches title / updatedAt on
   * the in-memory session and on the persistent history store.
   */
  applySessionInfoUpdate(sessionId: string, update: { title?: string | null; updatedAt?: string | null }): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      if (update.title === null) {
        delete session.title;
      } else if (typeof update.title === 'string') {
        session.title = update.title;
      }
    } else if (typeof update.title === 'string') {
      // Session not registered yet — buffer for drain.
      this.pendingTitles.set(sessionId, update.title);
    }
    // Mirror onto the history store regardless of whether session is live.
    if (this.historyStore && session) {
      this.historyStore.setTitle(session.agentName, sessionId, update.title);
    }
    this.emit('session-info-changed', sessionId, update);
  }

  /**
   * Record the first user prompt of a session so the history-store tree can
   * use it as a label fallback when no title arrives.
   */
  recordFirstPrompt(sessionId: string, prompt: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !this.historyStore) { return; }
    this.historyStore.setFirstPromptIfMissing(session.agentName, sessionId, prompt);
  }

  /** Bump a session's `lastActiveAt` in the history store. */
  touchHistory(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) { return; }
    this.historyStore?.touch(session.agentName, sessionId);
  }

  // --- Connection lifecycle (no session) ---

  /**
   * Spawn + initialize + (optionally authenticate) an agent without creating
   * a session. Caches the capability summary. Idempotent.
   *
   * NOTE: this never disconnects the currently-active agent — it is safe to
   * call from the tree view to probe capabilities or list sessions while
   * the user is chatting with a different agent. Callers that want to
   * switch the active session (e.g. loadSession) handle the active-agent
   * teardown themselves.
   */
  async ensureConnected(agentName: string): Promise<ConnectionInfo> {
    // (never a free process left on the runner the agent file named before)
    this.retireIfStale(agentName);
    // If we already have a live session with this agent, reuse its connection.
    const existingSessionId = this.agentSessions.get(agentName);
    if (existingSessionId) {
      const existing = this.sessions.get(existingSessionId);
      if (existing) {
        const conn = this.connectionManager.getConnection(existing.agentId);
        if (conn) {
          this.capabilities.set(agentName, this.summarizeCapabilities(conn.initResponse.agentCapabilities));
          return conn;
        }
      }
    }

    // If the agent process is already spawned (e.g. from a previous probe),
    // reuse it instead of spawning a new one.
    for (const instance of this.agentManager.getRunningAgents()) {
      if (instance.name === agentName) {
        const conn = this.connectionManager.getConnection(instance.id);
        if (conn) {
          this.capabilities.set(agentName, this.summarizeCapabilities(conn.initResponse.agentCapabilities));
          return conn;
        }
      }
    }

    const configs = getAgentConfigs();
    const config = configs[agentName];
    if (!config) {
      throw new Error(`Unknown agent: ${agentName}.`);
    }

    let spawn = this.spawning.get(agentName);
    if (!spawn) {
      spawn = this.spawnConnection(agentName, config, this.getWorkspaceCwd()).then(r => r.connInfo);
      this.spawning.set(agentName, spawn);
      void spawn.finally(() => { this.spawning.delete(agentName); this.scheduleStaleRetire(); }).catch(() => undefined);
    }
    return spawn;
  }

  /**
   * List sessions known to an agent (agent protocol `session/list`).
   * Throws if the agent doesn't advertise the capability.
   */
  async listSessions(agentName: string, opts: { cwd?: string; cursor?: string } = {}): Promise<{ sessions: ProtocolSessionInfo[]; nextCursor?: string }> {
    const conn = await this.ensureConnected(agentName);
    const caps = this.capabilities.get(agentName);
    if (!caps?.list) {
      throw new Error(`Agent "${agentName}" does not support session/list.`);
    }

    const params: any = {};
    if (opts.cwd) { params.cwd = opts.cwd; }
    if (opts.cursor) { params.cursor = opts.cursor; }

    let response: any;
    try {
      response = await conn.connection.listSessions(params);
    } catch (e: any) {
      if (this.isAuthRequiredError(e)) {
        // Auth then retry.
        const agentInfo = this.findAgentIdForConnection(conn);
        if (agentInfo) {
          await this.runAuthFlow(agentName, agentInfo, conn);
          response = await conn.connection.listSessions(params);
        } else {
          throw e;
        }
      } else {
        throw e;
      }
    }

    // Filter by folder here too: some agents (Antigravity) ignore session/list's cwd and
    // return every session, other projects' included
    const sessions: ProtocolSessionInfo[] = (response?.sessions ?? []).filter((s: ProtocolSessionInfo) => !opts.cwd || !s.cwd || samePath(s.cwd, opts.cwd));
    // Reconcile the history store — drop any locally-cached entries that
    // the agent no longer knows about. Only a complete list (one page) can tell.
    if (this.historyStore && !opts.cursor && !response?.nextCursor) {
      this.historyStore.reconcileFromAgent(
        agentName,
        new Set(sessions.map(s => s.sessionId)),
        opts.cwd,
      );
    }
    return { sessions, nextCursor: response?.nextCursor ?? undefined };
  }

  /**
   * Reopen a saved session with its history replayed as session/update notifications
   * (session/load). The session becomes its agent's active one.
   */
  loadSession(agentName: string, sessionId: string, { cwd }: ConnectOptions = {}): Promise<SessionInfo> {
    return this.attach('load', agentName, sessionId, cwd);
  }

  /** Reopen a saved session without replaying its history (session/resume, the light path). */
  resumeSession(agentName: string, sessionId: string, { cwd }: ConnectOptions = {}): Promise<SessionInfo> {
    return this.attach('resume', agentName, sessionId, cwd);
  }

  /** session/load or session/resume: the same steps, except that a load replays history while it runs. */
  private async attach(kind: 'load' | 'resume', agentName: string, sessionId: string, sessionCwd?: string): Promise<SessionInfo> {
    const conn = await this.ensureConnected(agentName);
    if (!this.capabilities.get(agentName)?.[kind]) {
      throw new Error(`Agent "${agentName}" does not support session/${kind}.`);
    }
    const cwd = sessionCwd ?? this.getWorkspaceCwd();
    const agentId = this.findAgentIdForConnection(conn);
    if (!agentId) {
      throw new Error(`Unable to locate agent process for "${agentName}".`);
    }
    const info = this.newSessionInfo(conn, agentId, agentName, sessionId, cwd);
    const previous = { agentSession: this.agentSessions.get(agentName), active: this.activeSessionId };
    const activate = () => {
      this.agentSessions.set(agentName, sessionId);
      this.activeSessionId = sessionId;
      this.emit('agent-connected', agentName);
      this.emit('active-session-changed', sessionId);
    };
    if (kind === 'load') {
      // Registered before the replayed notifications arrive, so they find their session
      this.sessions.set(sessionId, info);
      this.drainPending(info);
      this.loadingSessionIds.add(sessionId);
      activate();
      this.emit('session-load-start', sessionId, agentName);
    }
    try {
      const tools = this.mcpServersFor(agentName);
      tools.bind(sessionId);
      this.instructed.add(sessionId); // the session already had its instructions
      const params = { _meta: sessionMeta(agentName), sessionId, cwd, mcpServers: tools.servers };
      const response: any = kind === 'load' ? await conn.connection.loadSession(params) : await conn.connection.resumeSession(params);
      // The response carries the latest mode / model / config options
      info.modes = response?.modes ?? null;
      info.models = response?.models ?? null;
      info.configOptions = response?.configOptions ?? null;
    } catch (e: any) {
      if (kind === 'load') {
        this.loadingSessionIds.delete(sessionId);
        this.sessions.delete(sessionId);
        // The agent's session before this load is still live: it stays the agent's
        const restore = previous.agentSession && previous.agentSession !== sessionId && this.sessions.has(previous.agentSession) ? previous.agentSession : undefined;
        if (restore) { this.agentSessions.set(agentName, restore); } else { this.agentSessions.delete(agentName); }
        if (this.activeSessionId === sessionId) { this.activeSessionId = previous.active && this.sessions.has(previous.active) ? previous.active : null; }
        this.emit('session-load-end', sessionId, agentName, false);
        this.emit('active-session-changed', this.activeSessionId);
      }
      // A session its agent no longer has leaves the local history
      if (/not found|no such|unknown session/i.test(String(e?.message || ''))) {
        this.historyStore?.forget(agentName, sessionId);
      }
      throw e;
    }
    if (kind === 'load') {
      this.loadingSessionIds.delete(sessionId);
      this.emit('session-load-end', sessionId, agentName, true);
    } else {
      this.sessions.set(sessionId, info);
      this.drainPending(info);
      activate();
    }
    // The adapter reports the modes it restored (an auto mode, say): the agent file applies again
    await this.applyDefinition(info).catch(e => logError(`${agentName}: agent file not applied on ${kind}`, e));
    this.historyStore?.touch(agentName, sessionId);
    return info;
  }

  /** The record of a session on an agent's connection (options filled from the agent's response). */
  private newSessionInfo(conn: ConnectionInfo, agentId: string, agentName: string, sessionId: string, cwd: string, response?: any): SessionInfo {
    return {
      sessionId,
      agentId,
      agentName,
      agentDisplayName: conn.initResponse.agentInfo?.title || conn.initResponse.agentInfo?.name || agentName,
      cwd,
      createdAt: new Date().toISOString(),
      initResponse: conn.initResponse,
      modes: response?.modes ?? null,
      models: response?.models ?? null,
      configOptions: response?.configOptions ?? null,
      availableCommands: [],
    };
  }

  /**
   * A copy of a session with its whole context so far, for side questions: the
   * original goes on untouched. Undefined when the agent cannot fork sessions.
   * The copy is a Relay session (never listed as external) and is not active.
   */
  async forkSession(agentName: string, sessionId: string, cwd?: string): Promise<SessionInfo | undefined> {
    const conn = await this.ensureConnected(agentName);
    if (!(conn.initResponse.agentCapabilities as any)?.sessionCapabilities?.fork) { return undefined; }
    const agentId = this.findAgentIdForConnection(conn);
    if (!agentId) { return undefined; }
    const where = cwd ?? this.getWorkspaceCwd();
    const response: any = await conn.connection.unstable_forkSession({ _meta: sessionMeta(agentName), sessionId, cwd: where, mcpServers: [] });
    const info = this.newSessionInfo(conn, agentId, agentName, response.sessionId, where, response);
    this.sessions.set(info.sessionId, info);
    this.drainPending(info);
    this.instructed.add(info.sessionId); // it already has the agent's instructions
    this.emit('session-created', agentName, info.sessionId);
    this.emit('session-internal', agentName, info.sessionId);
    return info;
  }

  /**
   * Kill an agent's processes (its own and its runner copies, `Name@Runner`) when it does
   * not answer a cancel. Its sessions go; chats reattach with session/resume or
   * session/load on their next message. Returns how many processes were stopped.
   */
  forceStop(agentName: string): number {
    // Exactly this process name: an instance (`Reviewer#2`) or runner copy (`Reviewer@Claude Code`)
    // is another process with its own sessions (stopped through forceStopSessions)
    const mine = this.agentManager.getRunningAgents().filter(a => a.name === agentName);
    for (const a of mine) {
      log(`Force-stopping agent ${a.name} (${a.id})`);
      this.agentManager.killAgent(a.id);
      this.connectionManager.removeConnection(a.id);
      this.forgetAgentProcess(a.name, a.id);
    }
    return mine.length;
  }

  /**
   * Processes still on a runner their agent file no longer names (`agent:` changed, or the file
   * is gone): `stop` are free, `wait` have a prompt running, a connect in flight, or a chat or
   * hand-off claim (`isReserved`), and are retired once free. `currentRunner` defaults to the
   * agent files' (tests give their own).
   */
  staleRunners(isReserved: (name: string) => boolean, currentRunner: (agent: string) => string | undefined = runnerInAgentFile): { stop: string[]; wait: string[] } {
    return staleRunnerProcesses(
      this.agentManager.getRunningAgents().map(a => ({ name: a.name, runner: a.config.definition?.agent })),
      currentRunner,
      n => this.canRetire(n, isReserved),
    );
  }

  /** A process may be stopped for its old runner: no prompt, connect or spawn in flight, no chat or hand-off claim. */
  private canRetire(name: string, isReserved: (name: string) => boolean): boolean {
    return !this.busy.get(name) && !isReserved(name) && !this.connecting.has(name) && !this.spawning.has(name);
  }

  private retireTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Retire free old-runner processes shortly after something that held one ends (a prompt, a
   * connect, a spawn, a claim): a process kept because it was busy then never lingers until
   * the idle sweep. Emits `stale-runners-retired` with the names stopped.
   */
  scheduleStaleRetire(): void {
    if (this.retireTimer) { return; }
    this.retireTimer = setTimeout(() => {
      this.retireTimer = undefined;
      try {
        const stopped = this.retireStaleRunners(isReservedName);
        if (stopped.length) { this.emit('stale-runners-retired', stopped); }
      } catch (e) { logError('stale runners: retirement failed', e); }
    }, 250);
    this.retireTimer.unref?.();
  }

  /** Stop the free processes on an old runner (see `staleRunners`); the next use starts the new runner. Returns their names. */
  retireStaleRunners(isReserved: (name: string) => boolean, currentRunner: (agent: string) => string | undefined = runnerInAgentFile): string[] {
    const { stop } = this.staleRunners(isReserved, currentRunner);
    for (const name of stop) {
      log(`${name}: its agent file names another runner now, stopping the old runner's process`);
      this.forceStop(name);
    }
    return stop;
  }

  /**
   * Before a free process of this name is reused (`ensureConnected`, `connectToAgentOnce`, a
   * chat picker): one left on an old runner is stopped, so the caller starts the agent file's
   * runner. Not while a prompt, connect or spawn is in flight on it, or a chat or hand-off
   * holds a claim (its session may be between rounds): it is reused meanwhile and retired once
   * free (`scheduleStaleRetire`). Returns whether a process was stopped.
   */
  retireIfStale(agentName: string, currentRunner: (agent: string) => string | undefined = runnerInAgentFile, isReserved: (name: string) => boolean = isReservedName): boolean {
    if (parseName(agentName).runner) { return false; }
    const runner = currentRunner(stripInstance(agentName));
    if (!this.agentManager.getRunningAgents().some(a => a.name === agentName && a.config.definition?.agent !== runner)) { return false; }
    if (!this.canRetire(agentName, isReserved)) { log(`${agentName}: still on its old runner while in use; retired once free`); return false; }
    log(`${agentName}: its agent file names another runner now, stopping the old runner's process before reuse`);
    this.forceStop(agentName);
    return true;
  }

  /** Whether a process of this name (an agent, or an instance `Reviewer#2`) has a prompt running. */
  isAgentBusy(agentName: string): boolean {
    return !!this.busy.get(agentName);
  }

  /**
   * Running processes with nothing to do for `maxIdleMs` that no chat needs kept: extra
   * instances (`Reviewer#2`) and runner copies (`Reviewer@Antigravity`), which serve hand-offs
   * and fallbacks only, and any process left with no open session (its hand-off sessions
   * closed). They are stopped when idle; a new one starts when needed.
   */
  idleInstances(maxIdleMs: number, isReserved: (name: string) => boolean): string[] {
    const now = Date.now();
    const used = new Set([...this.sessions.values()].map(s => s.agentId));
    const names = new Set(this.agentManager.getRunningAgents()
      .filter(a => isExtraProcess(a.name) || !used.has(a.id)).map(a => a.name));
    return [...names].filter(n => !this.busy.get(n) && !isReserved(n) && now - (this.lastActivity.get(n) ?? 0) >= maxIdleMs);
  }

  /** Whether a session has a prompt running. */
  isBusy(sessionId: string): boolean {
    return this.busySessions.has(sessionId);
  }

  /**
   * Kill the processes running these sessions (whatever the agent, instance or runner copy),
   * when they do not answer a cancel. Returns how many processes were stopped.
   */
  forceStopSessions(sessionIds: string[]): number {
    const targets = new Map<string, string>();
    for (const id of sessionIds) {
      const s = this.sessions.get(id);
      if (s) { targets.set(s.agentId, s.agentName); }
    }
    for (const [agentId, name] of targets) {
      log(`Force-stopping agent ${name} (${agentId})`);
      this.agentManager.killAgent(agentId);
      this.connectionManager.removeConnection(agentId);
      this.forgetAgentProcess(name, agentId);
    }
    return targets.size;
  }

  /** Forget a session Relay no longer needs (a side question's copy). */
  forgetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private canClose(conn: ConnectionInfo): boolean {
    return !!(conn.initResponse.agentCapabilities as any)?.sessionCapabilities?.close;
  }

  /**
   * Done with a session for good (a hand-off's, a side question's, a workflow stage's):
   * closed on its agent when it supports session/close (each open session there can hold
   * a process of its own), then forgotten. Never for a session a chat may continue.
   */
  async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    // (never a chat's live session: only throwaway ones — hand-offs, side questions, probes)
    if (session && this.agentSessions.get(session.agentName) === sessionId) { return; }
    this.sessions.delete(sessionId);
    this.instructed.delete(sessionId);
    if (!session) { return; }
    const conn = this.connectionManager.getConnection(session.agentId);
    if (conn && this.canClose(conn)) {
      try {
        await conn.connection.closeSession({ sessionId });
      } catch (e) {
        log(`Closing session ${sessionId} on ${session.agentName} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    this.stopIfSpare(session.agentName, session.agentId);
  }

  /**
   * An extra instance or runner copy left with no session (its hand-off finished) is stopped:
   * otherwise its process tree (adapter, runner, MCP server) would stay alive with nothing to do.
   * Kept while a prompt, connect or spawn for that name is in flight (a new hand-off reusing it).
   */
  private stopIfSpare(agentName: string, agentId: string): void {
    if (!isExtraProcess(agentName) || this.busy.get(agentName) || this.connecting.has(agentName) || this.spawning.has(agentName)) { return; }
    if ([...this.sessions.values()].some(s => s.agentId === agentId)) { return; }
    if (!this.agentManager.getRunningAgents().some(a => a.id === agentId)) { return; }
    log(`Stopping ${agentName} (${agentId}): its last session closed`);
    this.agentManager.killAgent(agentId);
    this.connectionManager.removeConnection(agentId);
    this.forgetAgentProcess(agentName, agentId);
  }

  isLoading(sessionId: string): boolean {
    return this.loadingSessionIds.has(sessionId);
  }

  /** Helper: reverse-lookup agentId for a known ConnectionInfo. */
  private findAgentIdForConnection(conn: ConnectionInfo): string | undefined {
    for (const session of this.sessions.values()) {
      const c = this.connectionManager.getConnection(session.agentId);
      if (c === conn) { return session.agentId; }
    }
    // Connection without a session — search agentManager's spawned set.
    for (const instance of this.agentManager.getRunningAgents()) {
      if (this.connectionManager.getConnection(instance.id) === conn) {
        return instance.id;
      }
    }
    return undefined;
  }


  // --- Getters ---

  getSession(sessionId: string): SessionInfo | undefined {
    return this.sessions.get(sessionId);
  }

  getActiveSession(): SessionInfo | undefined {
    if (!this.activeSessionId) { return undefined; }
    return this.sessions.get(this.activeSessionId);
  }

  getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  /** Get the agent name for the current active session. */
  getActiveAgentName(): string | null {
    const session = this.getActiveSession();
    return session?.agentName ?? null;
  }

  private markActivity(agentName: string): void {
    this.lastActivity.set(agentName, Date.now());
  }

  /** Connected agents with no prompt in flight and no activity for `maxIdleMs`. */
  getIdleAgentNames(maxIdleMs: number): string[] {
    const now = Date.now();
    return this.getConnectedAgentNames().filter(name =>
      !this.busy.get(name) && now - (this.lastActivity.get(name) ?? 0) >= maxIdleMs);
  }

  /** The agent's current session (the latest one used), if it is connected. */
  getAgentSession(agentName: string): SessionInfo | undefined {
    const id = this.agentSessions.get(agentName);
    return id ? this.sessions.get(id) : undefined;
  }

  /** Check if a specific agent is currently connected. */
  isAgentConnected(agentName: string): boolean {
    return this.agentSessions.has(agentName);
  }

  /** Get all connected agent names. */
  getConnectedAgentNames(): string[] {
    return Array.from(this.agentSessions.keys());
  }

  getConnectionForSession(sessionId: string): ConnectionInfo | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) { return undefined; }
    return this.connectionManager.getConnection(session.agentId);
  }

  // --- Cleanup ---

  dispose(): void {
    this.agentManager.killAll();
    this.connectionManager.dispose();
    this.sessions.clear();
    this.agentSessions.clear();
  }
}

/** The values of a select config option (options may be grouped). */
function optionValues(opt: SessionConfigOption): string[] {
  const options = ((opt as any).options ?? []) as any[];
  return options.flatMap(o => Array.isArray(o.options) ? o.options : [o]).map(o => String(o.value));
}

/** Whether two folder paths are the same (ignoring a trailing separator). */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/[\\/]+$/, '');
  return norm(a) === norm(b);
}

/** Modes that act without asking, whatever the runner calls them. */
const UNSAFE_MODE = /auto|bypass|yolo|accept|dangerous|full|dont|never|no[-_]?ask|no[-_]?confirm|skip/i;
/** Cautious modes, most cautious first: planning / read-only, then ones that ask before acting. */
const CAUTIOUS = [/plan/i, /read|view|chat|ask/i, /default|normal|manual|confirm/i];

function isCautiousMode(mode: string | undefined): boolean {
  return !!mode && !UNSAFE_MODE.test(mode) && CAUTIOUS.some(re => re.test(mode));
}

/** Whether a session has a mode to set (a `mode` config option, or legacy session modes). */
function exposesModes(session: SessionInfo): boolean {
  return !!session.configOptions?.some(o => o.category === 'mode') || (session.modes?.availableModes.length ?? 0) > 0;
}

/** The session's current mode, as its agent last reported it. */
function currentMode(session: SessionInfo): string | undefined {
  const opt = session.configOptions?.find(o => o.category === 'mode');
  if (opt) { return 'currentValue' in opt && opt.currentValue !== undefined && opt.currentValue !== null ? String(opt.currentValue) : undefined; }
  return session.modes?.currentModeId ?? undefined;
}

/** An extra instance (`Coder#2`) or a runner copy (`Reviewer@Antigravity`): a process only hand-offs and fallbacks use. */
export function isExtraProcess(name: string): boolean {
  const p = parseName(name);
  return p.instance !== undefined || p.runner !== undefined;
}

/** The runner an agent's file names now (undefined for a runner entry or a deleted file). */
function runnerInAgentFile(agent: string): string | undefined {
  return getAgentConfigs()[agent]?.definition?.agent;
}

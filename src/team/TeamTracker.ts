import * as vscode from 'vscode';
import { log } from '../utils/Logger';
import type { SessionNotification } from '@agentclientprotocol/sdk';

import type { SessionManager } from '../core/SessionManager';
import type { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
import type { TurnRouter } from '../chat/TurnRouter';
import type { AgentStatusStore } from '../core/AgentStatus';
import type { TeamHub } from './Handoffs';
import type { ModelDirectory } from './ModelDirectory';
import { getAgentDefinitions } from '../config/AgentConfig';
import { pickerName } from '../chat/RelayModel';
import { laneName, shownName } from '../config/AgentNames';
import { RELAY_TOOL } from '../protocol/ToolNames';

export type LaneStatus = 'idle' | 'working' | 'waiting' | 'handing-off';

/** One agent of the team: what its file says, and what it is doing now. */
export interface Lane {
  name: string;
  icon: string;
  description?: string;
  runner: string;
  /** Model it currently runs on (its session's), else its file's. */
  model?: string;
  effort?: string;
  status: LaneStatus;
  /** What it is doing: the running tool call, the permission it waits for, or "Writing…". */
  activity?: string;
  /** Agent that handed it the current task. */
  handedBy?: string;
  /** Agent it is waiting on (its own hand-off). */
  waitingOn?: string;
  handoffs: string[];
  isDefault: boolean;
  /** `read-only: true`: Relay refuses its edits. */
  readOnly?: boolean;
  /** `project`: from this project's `.relay/agents` (an expert); `shared`: the team of every project. */
  scope: 'shared' | 'project';
  /** A shared agent this project changes (`extends:` in its `.relay/agents`). */
  extended?: boolean;
  /** Its latest plan (todo list), from agent protocol `plan` updates. */
  plan?: Array<{ content: string; status: string }>;
}

export interface TeamSnapshot {
  lanes: Lane[];
}

type LiveState = Pick<Lane, 'status' | 'activity' | 'handedBy' | 'waitingOn' | 'plan'>;

/**
 * The team for the Team panel's chart and the chat input's Team button: each agent's
 * definition and its live status (working, waiting for you, handing off), from turn,
 * permission and hand-off events and session updates. Who works on what is the work
 * tree's (WorkTree). Also stops agents (Stop all, a lane's Stop). Fires `onDidChange`
 * (debounced).
 */
export class TeamTracker implements vscode.Disposable {
  private readonly live = new Map<string, LiveState>();
  /** Sessions with a turn running, per lane (agent, or instance `Reviewer#2`). */
  private readonly turns = new Map<string, Set<string>>();
  /** Lane of each session whose turn is running (kept: its process may be gone when the turn ends). */
  private readonly sessionAgent = new Map<string, string>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly disposers: Array<() => void> = [];

  constructor(
    private readonly sessionManager: SessionManager,
    updates: SessionUpdateHandler,
    router: TurnRouter,
    hub: TeamHub,
    status: AgentStatusStore,
    private readonly directory: ModelDirectory,
  ) {
    const on = (emitter: NodeJS.EventEmitter, event: string, fn: (...a: any[]) => void) => {
      emitter.on(event, fn);
      this.disposers.push(() => emitter.off(event, fn));
    };
    const listener = (n: SessionNotification) => this.onUpdate(n);
    updates.addListener(listener);
    this.disposers.push(() => updates.removeListener(listener));

    on(router.events, 'begin', (sessionId: string) => this.onTurn(sessionId, true));
    on(router.events, 'end', (sessionId: string) => this.onTurn(sessionId, false));
    on(router.events, 'permission', (sessionId: string, title: string) => this.set(sessionId, { status: 'waiting', activity: `Waiting for you: ${title}` }));
    // (only while its turn runs: an answer arriving after Stop must not mark it working again)
    on(router.events, 'permission-done', (sessionId: string) => { if (this.sessionAgent.has(sessionId)) { this.set(sessionId, { status: 'working', activity: undefined }); } });
    on(hub.events, 'handoff-start', (h: { from: string; to: string }) => {
      this.patch(laneName(h.from), { status: 'handing-off', waitingOn: laneName(h.to), activity: `Handed to ${shownName(h.to)}` });
      this.patch(laneName(h.to), { handedBy: laneName(h.from) });
    });
    on(hub.events, 'handoff-end', (h: { from: string; to: string }) => {
      // Back to working only while the caller's turn still runs (not after it was stopped)
      const from = laneName(h.from);
      this.patch(from, this.turns.get(from)?.size
        ? { status: 'working', waitingOn: undefined, activity: `${shownName(h.to)} reported back` }
        : { status: 'idle', waitingOn: undefined, activity: undefined });
      this.patch(laneName(h.to), { handedBy: undefined });
    });
    on(status, 'changed', () => this.fire());
    on(sessionManager, 'config-options-changed', () => this.fire());
    const onModels = directory.onDidChange(() => this.fire());
    this.disposers.push(() => onModels.dispose());
  }

  snapshot(): TeamSnapshot {
    const lanes: Lane[] = [...getAgentDefinitions().values()].map(def => {
      const session = this.sessionManager.getAgentSession(def.name);
      const opt = (category: string) => {
        const o = session?.configOptions?.find(c => c.category === category);
        return o && 'currentValue' in o ? String(o.currentValue) : undefined;
      };
      const modelValue = opt('model') ?? def.model;
      const entry = this.directory.entryFor(def.agent, modelValue);
      return {
        name: def.name,
        icon: def.icon ?? 'hubot',
        description: def.description,
        runner: def.agent,
        model: entry ? pickerName(entry) : modelValue,
        effort: opt('thought_level') ?? def.effort,
        handoffs: def.handoffs,
        isDefault: def.isDefault,
        readOnly: def.readOnly,
        scope: def.scope,
        extended: def.scope === 'shared' && !!def.extends,
        status: 'idle' as LaneStatus,
        ...this.live.get(def.name),
      };
    });
    // Agents that need you first, then busy ones, then the rest: lead-like (default,
    // those that hand off) before the others, by name
    const rank: Record<LaneStatus, number> = { waiting: 0, working: 1, 'handing-off': 1, idle: 2 };
    lanes.sort((a, b) => rank[a.status] - rank[b.status] || +b.isDefault - +a.isDefault
      || b.handoffs.length - a.handoffs.length || a.name.localeCompare(b.name));
    return { lanes };
  }

  /** The team as one state (the chat input's Team button): someone needs you, works, or all idle. */
  overallState(): 'waiting' | 'working' | 'idle' {
    const statuses = [...this.live.values()].map(l => l.status);
    return statuses.includes('waiting') ? 'waiting' : statuses.some(s => s !== 'idle') ? 'working' : 'idle';
  }

  /** Redraw after a change this tracker cannot observe (an agent file was edited). */
  refresh(): void {
    this.fire();
  }

  /** Stop an agent's lane (every turn it runs). */
  stop(agent: string, graceMs = 5000): Promise<void> {
    return this.stopSessions([...this.turns.get(agent) ?? []], graceMs);
  }

  /** Stop every agent that is working (the kill switch). */
  async stopAll(): Promise<void> {
    await this.stopSessions([...this.turns.values()].flatMap(s => [...s]));
  }

  /**
   * Stop sessions: cancel their turns (a hand-off's caller then hears it was stopped); those
   * still running after `graceMs` (or not answering at all) have their processes killed, and
   * their lanes are settled at once (a dead process never reports its turn's end).
   */
  async stopSessions(sessionIds: string[], graceMs = 5000): Promise<void> {
    if (!sessionIds.length) { return; }
    await Promise.all(sessionIds.map(id => Promise.race([
      this.sessionManager.cancelTurn(id).catch(() => undefined),
      new Promise(r => setTimeout(r, 1000)),
    ])));
    const busy = () => sessionIds.filter(id => this.sessionManager.isBusy(id));
    const deadline = Date.now() + graceMs;
    while (busy().length && Date.now() < deadline) { await new Promise(r => setTimeout(r, 250)); }
    const left = busy();
    // Sessions not working any more (or never seen to end: an orphaned turn) are settled too
    for (const id of sessionIds.filter(x => !left.includes(x) && this.sessionAgent.has(x))) { this.onTurn(id, false); }
    if (!left.length) { return; }
    const killed = this.sessionManager.forceStopSessions(left);
    log(`team: ${left.length} session(s) did not stop within ${graceMs} ms; killed ${killed} process(es)`);
    for (const id of left) { this.onTurn(id, false); }
  }

  private agentOf(sessionId: string): string | undefined {
    const known = this.sessionAgent.get(sessionId);
    if (known) { return known; }
    const name = this.sessionManager.getSession(sessionId)?.agentName;
    return name ? laneName(name) : undefined;
  }

  private onTurn(sessionId: string, started: boolean): void {
    const agent = this.agentOf(sessionId);
    if (!agent) { return; }
    if (started) { this.sessionAgent.set(sessionId, agent); } else { this.sessionAgent.delete(sessionId); }
    const set = this.turns.get(agent) ?? new Set<string>();
    if (started) { set.add(sessionId); } else { set.delete(sessionId); }
    if (set.size) { this.turns.set(agent, set); } else { this.turns.delete(agent); }
    if (started) {
      this.patch(agent, { status: 'working', activity: 'Starting…' });
    } else if (!set.size) {
      this.patch(agent, { status: 'idle', activity: undefined, waitingOn: undefined });
    }
  }

  private onUpdate(n: SessionNotification): void {
    const agent = this.agentOf(n.sessionId);
    if (!agent) { return; }
    const u = n.update;
    // Its plan (todo list) is kept after the turn: it shows where the work got to
    if (u.sessionUpdate === 'plan') {
      this.patch(agent, { plan: u.entries.map(e => ({ content: e.content, status: e.status })) });
      return;
    }
    if (!this.turns.get(agent)?.size) { return; }
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      const title = u.title ?? undefined;
      if (title && !RELAY_TOOL.test(title) && u.status !== 'completed' && u.status !== 'failed') {
        this.patch(agent, { activity: title });
      }
    } else if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
      const live = this.live.get(agent);
      if (live?.status !== 'handing-off' && live?.activity !== 'Writing…') { this.patch(agent, { activity: 'Writing…' }); }
    }
  }

  private set(sessionId: string, patch: Partial<LiveState>): void {
    const agent = this.agentOf(sessionId);
    if (agent) { this.patch(agent, patch); }
  }

  private patch(agent: string, patch: Partial<LiveState>): void {
    this.live.set(agent, { status: 'idle', ...this.live.get(agent), ...patch });
    this.fire();
  }

  /** Debounced: session updates come in bursts. */
  private fire(): void {
    if (this.timer) { return; }
    this.timer = setTimeout(() => { this.timer = undefined; this.changed.fire(); }, 100);
  }

  dispose(): void {
    this.disposers.forEach(d => d());
    if (this.timer) { clearTimeout(this.timer); }
    this.changed.dispose();
  }
}

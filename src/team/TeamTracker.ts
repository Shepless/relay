import * as vscode from 'vscode';
import { log } from '../utils/Logger';
import type { SessionNotification } from '@agentclientprotocol/sdk';

import type { SessionManager } from '../core/SessionManager';
import type { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
import type { TurnRouter } from '../chat/TurnRouter';
import type { AgentStatusStore, UsageLimit } from '../core/AgentStatus';
import type { TeamHub } from './Handoffs';
import type { ModelDirectory } from './ModelDirectory';
import { getAgentDefinitions } from '../config/AgentConfig';
import { pickerName } from '../chat/RelayModel';

export type LaneStatus = 'idle' | 'working' | 'waiting' | 'handing-off';

/** One agent's lane in the team panel. */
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
  /** Epoch ms the current status began. */
  since?: number;
  /** Tail of its latest message. */
  message?: string;
  /** Agent that handed it the current task. */
  handedBy?: string;
  /** Agent it is waiting on (its own hand-off). */
  waitingOn?: string;
  handoffs: string[];
  isDefault: boolean;
  /** `read-only: true`: Relay refuses its edits. */
  readOnly?: boolean;
  /** Subagents its runner started itself (Claude Code's Agent tool), while they work. */
  ownSubagents?: OwnSubagent[];
  /** Its sessions working at the same time (a chat, a hand-off...), when there are two or more. */
  instances?: Array<{ label: string; activity?: string; since: number }>;
  /** Its latest plan (todo list), from agent protocol `plan` updates. */
  plan?: Array<{ content: string; status: string }>;
}

/** A subagent an agent's runner started itself (not one of the team). */
export interface OwnSubagent {
  id: string;
  name: string;
  description?: string;
  /** Its current step. */
  activity?: string;
}

const NATIVE_SUBAGENT_TOOLS = new Set(['Agent', 'Task']);

export interface RunnerQuota {
  runner: string;
  limits: UsageLimit[];
}

export interface TeamSnapshot {
  lanes: Lane[];
  quotas: RunnerQuota[];
  /** Hand-offs running now (from → to). */
  active: Array<{ from: string; to: string }>;
}

/** "Reviewer@Claude Code" → "Reviewer". */
function baseName(agentName: string): string {
  return agentName.replace(/@.*$/, '');
}

/**
 * What each agent of the team is doing, for the team panel: built from turn,
 * permission and hand-off events, session updates (tool calls, messages) and
 * the agents' usage limits. Fires `onDidChange` (debounced) on every change.
 */
export class TeamTracker implements vscode.Disposable {
  private readonly live = new Map<string, Omit<Lane, 'name' | 'icon' | 'description' | 'runner' | 'handoffs' | 'isDefault'>>();
  /** Sessions with a turn running, per agent (base name). */
  private readonly turns = new Map<string, Set<string>>();
  private readonly handoffs = new Map<string, { from: string; to: string }>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly disposers: Array<() => void> = [];

  constructor(
    private readonly sessionManager: SessionManager,
    updates: SessionUpdateHandler,
    router: TurnRouter,
    hub: TeamHub,
    private readonly status: AgentStatusStore,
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
    on(router.events, 'permission-done', (sessionId: string) => this.set(sessionId, { status: 'working', activity: undefined }));
    on(hub.events, 'handoff-start', (h: { id: string; from: string; to: string; task: string }) => {
      this.handoffs.set(h.id, { from: baseName(h.from), to: baseName(h.to) });
      this.patch(baseName(h.from), { status: 'handing-off', waitingOn: baseName(h.to), activity: `Handed to ${baseName(h.to)}`, since: Date.now() });
      this.patch(baseName(h.to), { handedBy: baseName(h.from), message: undefined });
    });
    on(hub.events, 'handoff-end', (h: { id: string; from: string; to: string }) => {
      this.handoffs.delete(h.id);
      // Back to working only while the caller's turn still runs (not after it was stopped)
      const from = baseName(h.from);
      this.patch(from, this.turns.get(from)?.size
        ? { status: 'working', waitingOn: undefined, activity: `${baseName(h.to)} reported back`, since: Date.now() }
        : { status: 'idle', waitingOn: undefined, activity: undefined });
      this.patch(baseName(h.to), { handedBy: undefined });
    });
    on(status, 'changed', () => this.fire());
    on(sessionManager, 'config-options-changed', () => this.fire());
    const onModels = directory.onDidChange(() => this.fire());
    this.disposers.push(() => onModels.dispose());
  }

  snapshot(): TeamSnapshot {
    const defs = [...getAgentDefinitions().values()];
    const lanes: Lane[] = defs.map(def => {
      const live = this.live.get(def.name) ?? { status: 'idle' as LaneStatus };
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
        instances: this.instancesOf(def.name),
        readOnly: def.readOnly,
        ...live,
      };
    });
    // Agents that need you first, then busy ones, then the rest: lead-like (default,
    // those that hand off) before the others, by name
    const rank: Record<LaneStatus, number> = { waiting: 0, working: 1, 'handing-off': 1, idle: 2 };
    lanes.sort((a, b) => rank[a.status] - rank[b.status] || +b.isDefault - +a.isDefault
      || b.handoffs.length - a.handoffs.length || a.name.localeCompare(b.name));

    const quotas: RunnerQuota[] = [];
    for (const runner of [...new Set(defs.map(d => d.agent))]) {
      // Limits belong to the account: take them from whichever of its agents reported last
      const limits = defs.filter(d => d.agent === runner).map(d => this.status.get(d.name)?.limits).find(l => l && Object.keys(l).length);
      quotas.push({ runner, limits: limits ? Object.values(limits) : [] });
    }
    return { lanes, quotas, active: [...this.handoffs.values()] };
  }

  /** Redraw after a change this tracker cannot observe (an agent file was edited). */
  refresh(): void {
    this.fire();
  }

  /**
   * Stop what an agent is doing: cancel its running turns (a hand-off's caller then hears
   * it was stopped); an agent still working after `graceMs` (or not answering at all) has
   * its process killed. Its chats keep their history and reattach on their next message.
   */
  async stop(agent: string, graceMs = 5000): Promise<void> {
    const sessions = [...this.turns.get(agent) ?? []];
    await Promise.all(sessions.map(id => Promise.race([
      this.sessionManager.cancelTurn(id).catch(() => undefined),
      new Promise(r => setTimeout(r, 1000)),
    ])));
    const deadline = Date.now() + graceMs;
    while (this.turns.get(agent)?.size && Date.now() < deadline) { await new Promise(r => setTimeout(r, 250)); }
    if (this.turns.get(agent)?.size) {
      const killed = this.sessionManager.forceStop(agent);
      log(`team: ${agent} did not stop within ${graceMs} ms; killed ${killed} process(es)`);
      this.turns.delete(agent);
      for (const [id, w] of this.sessionWork) { if (w.agent === agent) { this.sessionWork.delete(id); } }
      this.patch(agent, { status: 'idle', activity: undefined, since: Date.now(), waitingOn: undefined, ownSubagents: undefined, message: 'Force-stopped' });
    }
  }

  /** Stop every agent that is working (the kill switch). */
  async stopAll(): Promise<void> {
    await Promise.all([...this.turns.entries()].filter(([, s]) => s.size).map(([agent]) => this.stop(agent)));
  }

  /** Per working session: what it is doing (a lane shows them apart when an agent has several). */
  private readonly sessionWork = new Map<string, { agent: string; activity?: string; since: number }>();
  private labeler: ((sessionId: string) => string | undefined) | undefined;

  /** How to name a session in a lane ("for Lead", a chat's title). */
  setLabeler(labeler: (sessionId: string) => string | undefined): void {
    this.labeler = labeler;
  }

  /** The working sessions of an agent, when it has two or more. */
  private instancesOf(agent: string): Lane['instances'] {
    const mine = [...this.sessionWork.entries()].filter(([, w]) => w.agent === agent);
    if (mine.length < 2) { return undefined; }
    return mine.map(([id, w], i) => ({ label: this.labeler?.(id) ?? `Session ${i + 1}`, activity: w.activity, since: w.since }));
  }

  private agentOf(sessionId: string): string | undefined {
    const name = this.sessionManager.getSession(sessionId)?.agentName;
    return name ? baseName(name) : undefined;
  }

  private onTurn(sessionId: string, started: boolean): void {
    const agent = this.agentOf(sessionId);
    if (!agent) { return; }
    const set = this.turns.get(agent) ?? new Set<string>();
    if (started) { set.add(sessionId); } else { set.delete(sessionId); }
    this.turns.set(agent, set);
    if (started) { this.sessionWork.set(sessionId, { agent, activity: 'Starting…', since: Date.now() }); } else { this.sessionWork.delete(sessionId); }
    if (started) {
      this.patch(agent, { status: 'working', activity: 'Starting…', since: Date.now(), message: undefined });
    } else if (!set.size) {
      this.patch(agent, { status: 'idle', activity: undefined, since: Date.now(), waitingOn: undefined, ownSubagents: undefined });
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
      if (this.onOwnSubagent(agent, u)) { return; }
      const title = u.title ?? undefined;
      if (!/(^|[_/.])(handoff|handoff_parallel|ask_user)$/.test(title ?? '') && title && u.status !== 'completed' && u.status !== 'failed') {
        const w = this.sessionWork.get(n.sessionId);
        if (w) { w.activity = title; }
        this.patch(agent, { activity: title });
      }
    } else if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
      const w = this.sessionWork.get(n.sessionId);
      if (w) { w.activity = 'Writing…'; }
      const prev = this.live.get(agent)?.message ?? '';
      this.patch(agent, { message: (prev + u.content.text).slice(-400), activity: this.live.get(agent)?.status === 'handing-off' ? this.live.get(agent)?.activity : 'Writing…' });
    }
  }

  /**
   * The runner's own subagents: its Agent / Task call starts or ends one, and the
   * updates claude-agent-acp tags with that call's id are that subagent's steps.
   * Returns true when the update belonged to one.
   */
  private onOwnSubagent(agent: string, u: { toolCallId: string; title?: string | null; status?: string | null; rawInput?: unknown; _meta?: unknown }): boolean {
    const cc = (u._meta as { claudeCode?: { toolName?: string; parentToolUseId?: string } } | undefined)?.claudeCode;
    const subs = [...(this.live.get(agent)?.ownSubagents ?? [])];
    const done = u.status === 'completed' || u.status === 'failed';
    if (cc?.parentToolUseId) {
      const sub = subs.find(s => s.id === cc.parentToolUseId);
      if (!sub) { return false; }
      if (u.title && !done) { sub.activity = u.title; this.patch(agent, { ownSubagents: subs }); }
      return true;
    }
    const known = subs.findIndex(s => s.id === u.toolCallId);
    if (!NATIVE_SUBAGENT_TOOLS.has(cc?.toolName ?? '') && known < 0) { return false; }
    if (done) {
      this.patch(agent, { ownSubagents: subs.filter(s => s.id !== u.toolCallId) });
      return true;
    }
    const raw = (u.rawInput ?? {}) as { subagent_type?: string; description?: string };
    const sub = known >= 0 ? subs[known] : { id: u.toolCallId, name: 'Subagent' };
    if (raw.subagent_type) { sub.name = raw.subagent_type; }
    if (raw.description) { sub.description = raw.description; }
    if (known < 0) { subs.push(sub); }
    this.patch(agent, { ownSubagents: subs, activity: `Using its own ${sub.name}` });
    return true;
  }

  private set(sessionId: string, patch: Partial<Lane>): void {
    const agent = this.agentOf(sessionId);
    if (agent) { this.patch(agent, { ...patch, since: Date.now() }); }
  }

  private patch(agent: string, patch: Partial<Lane>): void {
    const prev = this.live.get(agent) ?? { status: 'idle' as LaneStatus };
    this.live.set(agent, { ...prev, ...patch });
    this.fire();
  }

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

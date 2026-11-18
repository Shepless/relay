import * as vscode from 'vscode';
import type { SessionNotification } from '@agentclientprotocol/sdk';

import type { SessionManager } from '../core/SessionManager';
import type { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
import type { TurnRouter } from '../chat/TurnRouter';
import type { TeamHub } from './Handoffs';
import type { ModelDirectory } from './ModelDirectory';
import { getAgentConfigs } from '../config/AgentConfig';
import { pickerName } from '../chat/RelayModel';
import { laneName, shownName } from '../config/AgentNames';
import { firstLine, RELAY_TOOL } from '../protocol/ToolNames';
import type { TurnTrace } from '../trace/Trace';

export type WorkStatus = 'working' | 'waiting' | 'handing-off' | 'done' | 'failed' | 'stopped';

/** One agent session in a piece of work: a chat's or task's own agent, or a hand-off under it. */
export interface WorkNode {
  sessionId: string;
  /** The agent, or its instance (`Reviewer#2`). */
  agent: string;
  icon: string;
  /** "Claude Opus 5.5 · high". */
  model?: string;
  status: WorkStatus;
  activity?: string;
  /** Epoch ms the node started, and ended. */
  startedAt: number;
  endedAt?: number;
  /** A hand-off: its task (first line) and round; files it changed. */
  task?: string;
  round?: number;
  files?: string[];
  /** A parallel hand-off's lane: the paths its worktree owns. */
  owns?: string[];
  plan?: Array<{ content: string; status: string }>;
  /** How it was delegated (its latest turn's trace kind: `handoff`, `review-loop`, `consult`, `signoff`, ...). */
  kind?: string;
  children: WorkNode[];
}

/** A workflow running in a chat: its stages and how far each got. */
export interface WorkflowProgress {
  name: string;
  /** One run of the workflow: a new run in a chat starts that chat's tree afresh. */
  run?: string;
  stages: Array<{ name: string; agent: string; status: 'todo' | 'running' | 'waiting' | 'done' | 'failed' | 'stopped'; rounds: number }>;
}

/** A piece of work: a chat or task, with the tree of agents working on it. */
export interface WorkItem {
  /** The workflow it runs, stage by stage. */
  workflow?: WorkflowProgress;
  /** Its chat (open it from the panel), when it has one. */
  chatId?: string;
  label: string;
  kind: 'chat' | 'task' | 'side';
  root: WorkNode;
  /** The run's thoroughness, the knowledge matched for it and the artifacts it produced. */
  thoroughness?: 'fast' | 'balanced' | 'thorough';
  knowledge?: Array<{ name: string; title: string; reason?: string }>;
  artifacts?: Array<{ id: string; kind: string; label: string; path: string }>;
}

/** What a run shows beside its work card (set by the chat turn and workflow runner). */
export type RunMeta = Pick<WorkItem, 'thoroughness' | 'knowledge' | 'artifacts'>;

/** What the tree needs from the rest of Relay. */
export interface WorkSources {
  /** The chat a session belongs to (task chats are `task-…`), if any. */
  chatOf(sessionId: string): { id: string; label: string } | undefined;
  isSideQuestion(sessionId: string): boolean;
}

interface NodeState extends Omit<WorkNode, 'children' | 'icon' | 'model'> {
  parent?: string;
  /** The hand-off whose label (task, lane) the node shows; cleared when it begins other work. */
  handoff?: string;
  children: string[];
}


/**
 * The Team panel's work view: each running (or recently finished) chat or task as a
 * tree of who works on it. Built from turns (begin / end), hand-off events (which
 * session works for which), permission prompts and session updates (current step,
 * plan). Finished work is kept for 30 minutes.
 */
export class WorkTree implements vscode.Disposable {
  private readonly nodes = new Map<string, NodeState>();
  /** Workflows by the chat session that runs them. */
  private readonly workflows = new Map<string, WorkflowProgress>();
  /** Sessions with a turn running (between begin and end). */
  private readonly turnOpen = new Set<string>();
  /** Run metadata by root session. */
  private readonly meta = new Map<string, RunMeta>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly disposers: Array<() => void> = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly sessionManager: SessionManager,
    updates: SessionUpdateHandler,
    router: TurnRouter,
    hub: TeamHub,
    private readonly directory: ModelDirectory,
    private readonly sources: WorkSources,
  ) {
    const on = (emitter: NodeJS.EventEmitter, event: string, fn: (...a: any[]) => void) => {
      emitter.on(event, fn);
      this.disposers.push(() => emitter.off(event, fn));
    };
    const listener = (n: SessionNotification) => this.onUpdate(n);
    updates.addListener(listener);
    this.disposers.push(() => updates.removeListener(listener));
    const pruner = setInterval(() => this.prune(), 5 * 60_000);
    this.disposers.push(() => clearInterval(pruner));
    on(router.events, 'begin', (id: string, trace?: TurnTrace) => this.begin(id, trace));
    on(router.events, 'end', (id: string) => this.end(id));
    on(router.events, 'permission', (id: string, title: string) => this.set(id, { status: 'waiting', activity: `Waiting for you: ${title}` }));
    // (only from waiting: an answer arriving after the turn was stopped changes nothing)
    on(router.events, 'permission-done', (id: string) => { if (this.nodes.get(id)?.status === 'waiting') { this.set(id, { status: 'working', activity: undefined }); } });
    // The hand-off's label (task, round, lane); its turn's trace links it too, this may come first
    on(hub.events, 'handoff-session', (h: { id?: string; fromSession: string; toSession: string; agent: string; task: string; round: number; owns?: string[] }) => {
      const child = this.node(h.toSession);
      // A later round reuses the session: it is that hand-off again, not a new branch
      Object.assign(child, { handoff: h.id, task: firstLine(h.task), round: h.round, agent: h.agent, status: 'working', startedAt: Date.now(), endedAt: undefined, files: undefined, owns: h.owns?.length ? [...h.owns] : undefined });
      if (this.link(h.fromSession, h.toSession)) {
        Object.assign(this.node(h.fromSession), { status: 'handing-off', activity: `Handed to ${shown(h.agent)}` });
      }
      this.fire();
    });
    on(hub.events, 'handoff-result', (h: { toSession: string; ok: boolean; status: string; files: string[] }) => {
      const child = this.nodes.get(h.toSession);
      if (!child) { return; }
      Object.assign(child, { status: h.ok ? 'done' : /stopped/.test(h.status) ? 'stopped' : 'failed', files: h.files, endedAt: Date.now(), activity: h.ok ? undefined : h.status });
      this.reportedBack(child);
      this.fire();
    });
  }

  /** A workflow's progress in a chat (its stages' status); undefined clears it. */
  setWorkflow(rootSession: string, progress: WorkflowProgress | undefined): void {
    const prev = this.workflows.get(rootSession);
    const fresh = !!progress && (!prev || prev.run !== progress.run);
    if (progress) { this.workflows.set(rootSession, progress); } else { this.workflows.delete(rootSession); }
    const root = this.node(rootSession);
    // A new run: the chat's earlier turn (its hand-offs, plan) is not part of it
    if (fresh) {
      this.meta.delete(rootSession);
      Object.assign(root, { startedAt: Date.now(), endedAt: undefined, children: this.dropFinished(root.children), plan: undefined });
    }
    // No stage running and no turn of the chat's own: nothing works on the root itself (its
    // stages may all run on other agents, so no turn ever ends it)
    if (progress && !this.workflowRunning(rootSession) && !this.turnOpen.has(rootSession)
      && (root.status === 'working' || root.status === 'waiting' || root.status === 'handing-off')) {
      Object.assign(root, { status: 'done', endedAt: root.endedAt ?? Date.now(), activity: undefined });
    }
    this.fire();
  }

  /**
   * What a run shows on its card: fields given replace those kept, others stay (a partial
   * update); undefined clears it. A fresh workflow run (setWorkflow) starts it afresh.
   */
  setRunMeta(rootSession: string, meta: RunMeta | undefined): void {
    if (!meta) {
      this.meta.delete(rootSession);
    } else {
      const next: RunMeta = { ...this.meta.get(rootSession) };
      for (const k of ['thoroughness', 'knowledge', 'artifacts'] as const) {
        if (meta[k] !== undefined) { (next as Record<string, unknown>)[k] = meta[k]; }
      }
      this.meta.set(rootSession, next);
    }
    this.fire();
  }

  /** A workflow stage run by another agent: its session works under the chat's, like a hand-off. */
  linkStage(rootSession: string, sessionId: string, agent: string, task: string, round: number): void {
    const child = this.node(sessionId);
    Object.assign(child, { handoff: undefined, task: firstLine(task), round, agent: laneName(agent), status: 'working', startedAt: Date.now(), endedAt: undefined });
    this.link(rootSession, sessionId);
    this.fire();
  }

  /**
   * After a Stop: nodes still shown as working that are not busy any more (or whose end was
   * never seen, e.g. a hand-off its caller stopped waiting for) are marked stopped.
   */
  settle(sessionIds: string[] | undefined, isBusy: (sessionId: string) => boolean): void {
    let changed = false;
    for (const [id, n] of this.nodes) {
      if (sessionIds && !sessionIds.includes(id)) { continue; }
      if ((n.status === 'working' || n.status === 'waiting' || n.status === 'handing-off') && !isBusy(id)) {
        Object.assign(n, { status: 'stopped', endedAt: Date.now(), activity: undefined });
        this.turnOpen.delete(id);
        changed = true;
      }
    }
    for (const [root, wf] of this.workflows) {
      if (sessionIds && !sessionIds.includes(root)) { continue; }
      if (wf.stages.some(s => s.status === 'running' || s.status === 'waiting') && !isBusy(root)) {
        wf.stages.forEach(s => { if (s.status === 'running' || s.status === 'waiting') { s.status = 'stopped'; } });
        changed = true;
      }
    }
    if (changed) { this.fire(); }
  }

  /** The session a piece of work started from (a hand-off's chat session), else the session itself. */
  rootOf(sessionId: string): string {
    let id = sessionId;
    for (let i = 0; i < 50; i++) {
      const parent = this.nodes.get(id)?.parent;
      if (!parent) { return id; }
      id = parent;
    }
    return id;
  }

  /** Stop one node's work: what it runs and everything under it. */
  sessionsUnder(sessionId: string): string[] {
    const n = this.nodes.get(sessionId);
    return n ? [sessionId, ...n.children.flatMap(c => this.sessionsUnder(c))] : [sessionId];
  }

  /**
   * Finished work older than 30 minutes goes (on a timer: the panel may never be opened).
   * Never live work: a root whose tree still works, or whose workflow still runs (its stages
   * are turns of the root: an early stage's end must not drop the later ones). Age counts
   * from the latest end in the tree.
   */
  private prune(): void {
    const now = Date.now();
    for (const [id, n] of [...this.nodes]) {
      if (n.parent || this.workflowRunning(id) || this.liveUnder(id)) { continue; }
      const ended = this.latestEnd(id);
      if (ended !== undefined && now - ended > 30 * 60_000) { this.drop(id); }
    }
  }

  private liveUnder(id: string, seen = new Set<string>()): boolean {
    const n = this.nodes.get(id);
    if (!n || seen.has(id)) { return false; }
    seen.add(id);
    return n.status === 'working' || n.status === 'waiting' || n.status === 'handing-off' || n.children.some(c => this.liveUnder(c, seen));
  }

  /** The latest end in a tree; undefined when the root itself never ended. */
  private latestEnd(id: string, seen = new Set<string>()): number | undefined {
    const n = this.nodes.get(id);
    if (!n?.endedAt || seen.has(id)) { return n?.endedAt; }
    seen.add(id);
    return Math.max(n.endedAt, ...n.children.map(c => this.latestEnd(c, seen) ?? 0));
  }

  snapshot(): { running: WorkItem[]; finished: WorkItem[] } {
    this.prune();
    const roots = [...this.nodes.entries()].filter(([, n]) => !n.parent || !this.nodes.has(n.parent));
    const items = roots.map(([id]) => this.item(id)).sort((a, b) => b.root.startedAt - a.root.startedAt);
    const busy = (n: WorkNode): boolean => n.status === 'working' || n.status === 'waiting' || n.status === 'handing-off' || n.children.some(busy);
    const live = (i: WorkItem) => busy(i.root) || !!i.workflow?.stages.some(s => s.status === 'running' || s.status === 'waiting');
    return { running: items.filter(live), finished: items.filter(i => !live(i)).slice(0, 8) };
  }

  private item(id: string): WorkItem {
    const chat = this.sources.chatOf(id);
    const side = this.sources.isSideQuestion(id);
    return {
      chatId: chat?.id,
      label: side ? 'Side question' : chat?.label ?? 'Agent session',
      kind: side ? 'side' : chat?.id.startsWith('task-') ? 'task' : 'chat',
      root: this.tree(id),
      workflow: this.workflows.get(id),
      ...this.meta.get(id),
    };
  }

  private tree(id: string, seen = new Set<string>()): WorkNode {
    seen.add(id);
    const n = this.nodes.get(id)!;
    const def = getAgentConfigs()[n.agent]?.definition;
    return {
      sessionId: id, agent: n.agent, icon: def?.icon ?? 'hubot', model: this.modelOf(id, def),
      status: n.status, activity: n.activity, startedAt: n.startedAt, endedAt: n.endedAt,
      task: n.task, round: n.round, files: n.files, owns: n.owns, plan: n.plan, kind: n.kind,
      // (a session never appears twice in one tree, even if hand-off records loop)
      children: n.children.filter(c => this.nodes.has(c) && !seen.has(c)).map(c => this.tree(c, seen)),
    };
  }

  /** "Claude Opus 5.5 · high": the session's current model and effort, else its agent file's. */
  private modelOf(id: string, def: { agent: string; model?: string; effort?: string } | undefined): string | undefined {
    const s = this.sessionManager.getSession(id);
    const opt = (category: string) => {
      const o = s?.configOptions?.find(c => c.category === category);
      return o && 'currentValue' in o ? String(o.currentValue) : undefined;
    };
    const value = opt('model') ?? def?.model;
    const entry = def && value ? this.directory.entryFor(def.agent, value) : undefined;
    return [entry ? pickerName(entry) : value, opt('thought_level') ?? def?.effort].filter(Boolean).join(' · ') || undefined;
  }

  /**
   * A turn begins. Its trace's `parentSession` is the one parent link every delegation carries
   * (hand-offs, review loops, consults, sign-offs, workflow stages): the node nests under it.
   * A parent the tree does not know, or a link that would loop, leaves the node where it is.
   */
  private begin(id: string, trace?: TurnTrace): void {
    this.turnOpen.add(id);
    const n = this.node(id);
    if (trace) {
      // (a session reused for other work no longer shows the earlier hand-off's task)
      if (n.handoff && n.handoff !== trace.handoff) {
        Object.assign(n, { handoff: undefined, task: undefined, owns: undefined, files: undefined, round: undefined });
      }
      const parent = trace.parentSession;
      if (parent && parent !== id && this.nodes.has(parent) && this.link(parent, id)) {
        n.kind = trace.kind;
        if (trace.round !== undefined) { n.round = trace.round; }
        // A finished child starting new work (a later round) is timed from now; a nudge continues its turn
        if (n.endedAt !== undefined && trace.kind !== 'nudge') { n.startedAt = Date.now(); }
        const p = this.node(parent);
        if (p.status === 'working') { Object.assign(p, { status: 'handing-off', activity: `Handed to ${shown(n.agent)}` }); }
      }
    }
    // A chat's new turn: its earlier turn's hand-off branches go (dropped, not just unlinked);
    // not while a workflow runs there (its stages are the same piece of work)
    if (!n.parent && !this.workflowRunning(id)) {
      Object.assign(n, { startedAt: Date.now(), endedAt: undefined, children: this.dropFinished(n.children), plan: undefined });
    }
    // (a node that begins is not ended: a workflow's later stage on the chat's root too)
    Object.assign(n, { status: 'working', activity: 'Starting…', endedAt: undefined });
    this.fire();
  }

  private workflowRunning(id: string): boolean {
    return !!this.workflows.get(id)?.stages.some(s => s.status === 'running' || s.status === 'waiting');
  }

  private end(id: string): void {
    this.turnOpen.delete(id);
    const n = this.nodes.get(id);
    if (!n) { return; }
    if (n.status === 'working' || n.status === 'waiting' || n.status === 'handing-off') { n.status = 'done'; }
    n.endedAt = Date.now();
    n.activity = undefined;
    this.reportedBack(n);
    this.fire();
  }

  /** A child stopped working: its parent works again once none of its children does. */
  private reportedBack(child: NodeState): void {
    const parent = child.parent ? this.nodes.get(child.parent) : undefined;
    // (a sibling waiting on a permission, or handing off further, still works for the parent)
    if (parent && parent.status === 'handing-off' && !parent.children.some(c => this.liveUnder(c))) {
      Object.assign(parent, { status: 'working', activity: `${shown(child.agent)} reported back` });
    }
  }

  /**
   * Put `childId` under `parentId`, moving it from any earlier parent (a session is never listed
   * twice). Refused, returning false, for a self link or when the parent is at or under the child.
   */
  private link(parentId: string, childId: string): boolean {
    if (parentId === childId) { return false; }
    let up: string | undefined = parentId;
    for (let i = 0; up && i < 50; i++, up = this.nodes.get(up)?.parent) {
      if (up === childId) { return false; }
    }
    const child = this.node(childId);
    const prev = child.parent ? this.nodes.get(child.parent) : undefined;
    if (prev && child.parent !== parentId) { prev.children = prev.children.filter(c => c !== childId); }
    child.parent = parentId;
    const parent = this.node(parentId);
    if (!parent.children.includes(childId)) { parent.children.push(childId); }
    return true;
  }

  private onUpdate(note: SessionNotification): void {
    const n = this.nodes.get(note.sessionId);
    if (!n) { return; }
    const u = note.update;
    if (u.sessionUpdate === 'plan') {
      n.plan = u.entries.map(e => ({ content: e.content, status: e.status }));
    } else if (n.status !== 'working') {
      return;
    } else if ((u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && u.title && !RELAY_TOOL.test(u.title)
      && u.status !== 'completed' && u.status !== 'failed') {
      n.activity = u.title.split('\n')[0];
    } else if (u.sessionUpdate === 'agent_message_chunk') {
      n.activity = 'Writing…';
    } else if (u.sessionUpdate === 'agent_thought_chunk') {
      n.activity = 'Thinking…';
    } else {
      return;
    }
    this.fire();
  }

  private set(id: string, patch: Partial<NodeState>): void {
    const n = this.nodes.get(id);
    if (!n) { return; }
    Object.assign(n, patch);
    this.fire();
  }

  private node(id: string): NodeState {
    let n = this.nodes.get(id);
    if (!n) {
      const agent = this.sessionManager.getSession(id)?.agentName ?? 'agent';
      n = { sessionId: id, agent: laneName(agent), status: 'working', startedAt: Date.now(), children: [] };
      this.nodes.set(id, n);
    }
    return n;
  }

  /** Drop the finished branches; the ones still working (a background hand-off) stay: returned. */
  private dropFinished(children: string[]): string[] {
    const live = children.filter(c => this.liveUnder(c));
    children.filter(c => !live.includes(c)).forEach(c => this.drop(c));
    return live;
  }

  private drop(id: string): void {
    const n = this.nodes.get(id);
    this.nodes.delete(id);
    this.workflows.delete(id);
    this.meta.delete(id);
    this.turnOpen.delete(id);
    n?.children.forEach(c => this.drop(c));
  }

  /** Debounced: session updates come in bursts. */
  private fire(): void {
    if (this.timer) { return; }
    this.timer = setTimeout(() => { this.timer = undefined; this.changed.fire(); }, 150);
  }

  dispose(): void {
    this.disposers.forEach(d => d());
    if (this.timer) { clearTimeout(this.timer); }
    this.changed.dispose();
  }
}


/** "Reviewer#2" → "Reviewer #2". */
function shown(agent: string): string {
  return shownName(agent);
}

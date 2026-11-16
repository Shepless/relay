import * as vscode from 'vscode';

import type { SessionManager } from '../core/SessionManager';
import type { AgentManager } from '../core/AgentManager';
import type { AgentStatusStore, AgentAccount, UsageLimit } from '../core/AgentStatus';
import type { ModelDirectory } from './ModelDirectory';
import { getAgentConfigs, getAgentDefinitions } from '../config/AgentConfig';
import { pickerName } from '../chat/RelayModel';
import { isRunnerCopy, parseName } from '../config/AgentNames';

/** One subscription (a runner: an `relay.agents` entry such as Claude Code or Antigravity). */
export interface Subscription {
  name: string;
  /** Codicon of its provider. */
  icon: string;
  /** The command line it runs. */
  command: string;
  /** A process of it (or of an agent on it) is running. */
  running: boolean;
  account?: AgentAccount;
  version?: string;
  limits: UsageLimit[];
  /** Whether Relay can read its usage limits at all. */
  usageSupported: boolean;
  /** Latest version of each model it offers. */
  models: string[];
  modelCount: number;
  /** Agents (agent files) that run on it. */
  agents: string[];
}

/** Provider codicon from a runner's name or command. */
function iconFor(name: string, command: string): string {
  const s = `${name} ${command}`.toLowerCase();
  if (s.includes('claude')) { return 'claude'; }
  if (/gemini|antigravity|\bagy\b/.test(s)) { return 'google-gemini'; }
  if (/codex|openai/.test(s)) { return 'openai'; }
  if (s.includes('copilot')) { return 'copilot'; }
  return 'plug';
}

/** Whether Relay reads this runner's usage limits (Claude's and Antigravity's `/usage`, Codex's session files). */
export function readsUsage(name: string, command: string): boolean {
  return /claude|codex|antigravity|\bagy\b/i.test(`${name} ${command}`);
}

/**
 * Per-subscription overview for the Subscriptions panel: running state,
 * account, usage limits (the runner's own, else the latest any of its agents
 * reported: limits belong to the account), models and the agents using it.
 */
export class SubscriptionsTracker implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly disposers: Array<() => void> = [];

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly agentManager: AgentManager,
    private readonly status: AgentStatusStore,
    private readonly directory: ModelDirectory,
  ) {
    const on = (emitter: NodeJS.EventEmitter, event: string) => {
      const fn = () => this.fire();
      emitter.on(event, fn);
      this.disposers.push(() => emitter.off(event, fn));
    };
    on(status, 'changed');
    for (const e of ['agent-connected', 'agent-disconnected', 'agent-closed', 'agent-error']) { on(sessionManager, e); }
    const onModels = directory.onDidChange(() => this.fire());
    this.disposers.push(() => onModels.dispose());
    const onConfig = vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('relay.agents')) { this.fire(); } });
    this.disposers.push(() => onConfig.dispose());
  }

  /** Re-read after something this tracker cannot observe (e.g. a usage refresh finished). */
  refresh(): void {
    this.fire();
  }

  snapshot(): Subscription[] {
    const configs = getAgentConfigs();
    const defs = [...getAgentDefinitions().values()];
    // The runner each running process runs on (an agent's, its runner copy's, or a runner itself)
    const runnerOf = (process: string) => { const p = parseName(process); return p.runner ?? configs[p.agent]?.definition?.agent ?? p.agent; };
    const running = new Set(this.agentManager.getRunningAgents().map(a => runnerOf(a.name)));
    return Object.entries(configs).filter(([, c]) => !c.definition).map(([name, c]) => {
      const command = [c.command, ...(c.args ?? [])].join(' ');
      const agents = defs.filter(d => d.agent === name).map(d => d.name);
      // The runner's own status first, then its agents' (and their runner copies')
      const statuses = [name, ...agents, ...Object.keys(configs).filter(n => isRunnerCopy(n, name))].map(n => this.status.get(n)).filter(Boolean);
      const limits = statuses.map(s => s!.limits).find(l => l && Object.keys(l).length);
      const models = this.directory.entries().filter(e => e.runner === name);
      return {
        name,
        icon: iconFor(name, command),
        command,
        running: running.has(name),
        account: statuses.map(s => s!.account).find(Boolean),
        version: statuses.map(s => s!.version).find(Boolean),
        limits: limits ? Object.values(limits) : [],
        usageSupported: readsUsage(name, command),
        models: models.filter(e => e.latest).map(pickerName),
        modelCount: models.length,
        agents,
      };
    });
  }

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

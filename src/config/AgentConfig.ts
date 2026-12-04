
import { AgentDefinition, agentDefinitionLayers, loadAgentDefinitions } from '../team/AgentDefinitions';
import { logError } from '../utils/Logger';
import { relayDir } from '../utils/RelayHome';
import { stripInstance } from './AgentNames';
import { onRelaySettingsChange, relayAgentsSetting } from '../utils/Workspace';

/**
 * Configuration for a single agent.
 */
export interface AgentConfigEntry {
  /** NPX package to run (e.g., "@anthropic-ai/claude-code@latest") */
  command: string;
  /** Command-line arguments */
  args?: string[];
  /** Environment variables */
  env?: Record<string, string>;
  /** Display name */
  displayName?: string;
  /** Set when the entry comes from a `*.agent.md` file (see AgentDefinitions). */
  definition?: AgentDefinition;
}

const reportedErrors = new Set<string>();

function reportOnce(e: string): void {
  if (!reportedErrors.has(e)) { reportedErrors.add(e); logError(`agent file skipped: ${e}`, new Error(e)); }
}

/**
 * Agent files and the configs built from them are read once and kept: lookups happen on
 * hot paths (every panel redraw, permission, toolbar refresh). The agent-file watchers,
 * `relay.agents` changes and new instances drop the copy; it is also re-read after
 * MAX_AGE_MS at most, in case a change was missed.
 */
const MAX_AGE_MS = 2000;
let defsCache: { key: string; at: number; defs: Map<string, AgentDefinition> } | undefined;
let configsCache: { at: number; configs: Record<string, AgentConfigEntry> } | undefined;
let watchingSettings = false;

/** Drop the cached agent files and configs (an agent file or `relay.agents` changed). */
export function invalidateAgentConfigs(): void {
  defsCache = undefined;
  configsCache = undefined;
}

/** Global agent files from `~/.relay/agents`. */
export function getAgentDefinitions(): Map<string, AgentDefinition> {
  const key = relayDir();
  if (defsCache && defsCache.key === key && Date.now() - defsCache.at < MAX_AGE_MS) { return defsCache.defs; }
  const { definitions, errors } = loadAgentDefinitions(agentDefinitionLayers());
  errors.forEach(reportOnce);
  defsCache = { key, at: Date.now(), defs: definitions };
  return definitions;
}

/**
 * Read agent configurations from VS Code settings, plus one entry per agent
 * file, which runs its `agent:` entry's command when that tool is set up, else the first tool set up.
 * Returns a map of agent name → config.
 */
export function getAgentConfigs(): Record<string, AgentConfigEntry> {
  if (!watchingSettings) {
    watchingSettings = true;
    onRelaySettingsChange(() => invalidateAgentConfigs());
  }
  const defs = getAgentDefinitions();
  if (configsCache && defsCache && configsCache.at >= defsCache.at && Date.now() - configsCache.at < MAX_AGE_MS) { return { ...configsCache.configs }; }
  const configs = buildAgentConfigs(defs);
  configsCache = { at: Date.now(), configs };
  return { ...configs };
}

function buildAgentConfigs(definitions: Map<string, AgentDefinition>): Record<string, AgentConfigEntry> {
  const agents = relayAgentsSetting<AgentConfigEntry>();
  // (the AI tools set up, before any agent joins the list)
  const tools = Object.keys(agents).filter(name => !agents[name].definition);
  const toolConfigs = Object.fromEntries(tools.map(name => [name, agents[name]]));
  for (const def of definitions.values()) {
    // Its base tool: the file's when it is set up, else the first set up (the model tiers decide where it runs)
    const tool = def.agent && tools.includes(def.agent) ? def.agent : tools[0];
    if (!tool) {
      reportOnce(`${def.file}: no AI tool is set up in relay.agents to run "${def.name}"`);
      continue;
    }
    agents[def.name] = { ...toolConfigs[tool], displayName: def.name, definition: tool === def.agent ? def : { ...def, agent: tool } };
  }
  // Hidden copies of each agent on the other runners (`Reviewer@Claude Code`): a chat
  // that picks a model only another runner offers runs the agent through that runner
  const runners = Object.entries(agents).filter(([, c]) => !c.definition);
  // (the agents just added: re-reading the files would give new objects)
  const added = Object.values(agents).flatMap(c => (c.definition && !c.definition.variantOf ? [c.definition] : []));
  for (const def of added) {
    for (const [runner, base] of runners) {
      if (runner === def.agent) { continue; }
      agents[variantName(def.name, runner)] = {
        ...base, displayName: def.name,
        definition: { ...def, agent: runner, model: undefined, effort: undefined, fallbacks: [], tier: undefined, isDefault: false, variantOf: def.name },
      };
    }
  }
  // Extra instances of busy agents (`Reviewer#2`): the same agent in a process of its own
  for (const name of instances) {
    const base = agents[baseOfInstance(name)];
    if (base?.definition) {
      agents[name] = { ...base, definition: { ...base.definition, isDefault: false, variantOf: base.definition.variantOf ?? base.definition.name } };
    }
  }
  return agents;
}

/** Extra instances in use (`Reviewer#2`, `Reviewer@Claude Code#2`). */
const instances = new Set<string>();
/** Instances (and agents) reserved by a chat turn or hand-off that is about to start or running. */
const reserved = new Map<string, number>();

/** The agent an instance name belongs to (`Reviewer#2` → `Reviewer`); other names unchanged. */
export function baseOfInstance(name: string): string {
  return stripInstance(name);
}

/** Make an instance name known again (a chat that ran on it, after a reload). */
export function registerInstance(name: string): void {
  if (name !== baseOfInstance(name) && !instances.has(name)) {
    instances.add(name);
    configsCache = undefined; // the new instance is one more config
  }
}

/**
 * The agent itself when it is free, else its first free instance (`Reviewer#2`, `#3`...):
 * the same agent in a process of its own, so two uses at once never share a session or
 * process. The name stays reserved until `release` (busy: whether a process is working).
 */
export function claimInstance(agent: string, busy: (name: string) => boolean, preferred?: string): string {
  if (preferred && !busy(preferred) && !reserved.get(preferred)) {
    reserved.set(preferred, 1);
    registerInstance(preferred);
    return preferred;
  }
  for (let n = 1; ; n++) {
    const name = n === 1 ? agent : `${agent}#${n}`;
    if (!busy(name) && !reserved.get(name)) {
      reserved.set(name, (reserved.get(name) ?? 0) + 1);
      registerInstance(name);
      return name;
    }
  }
}

/** Reserve a given name (a chat continuing on its own instance), even when it is busy. */
export function reserveInstance(name: string): string {
  reserved.set(name, (reserved.get(name) ?? 0) + 1);
  registerInstance(name);
  return name;
}

/** Whether a chat turn or hand-off has claimed this agent or instance (it is about to run, or runs). */
export function isReserved(name: string): boolean {
  return !!reserved.get(name);
}

const releaseListeners = new Set<(name: string) => void>();

/** Called when a name's last reservation ends (it may be retired then). Returns the unsubscribe. */
export function onInstanceReleased(listener: (name: string) => void): () => void {
  releaseListeners.add(listener);
  return () => releaseListeners.delete(listener);
}

/** End a reservation made by `claimInstance`. */
export function releaseInstance(name: string): void {
  const n = (reserved.get(name) ?? 1) - 1;
  if (n > 0) { reserved.set(name, n); return; }
  reserved.delete(name);
  for (const l of releaseListeners) {
    try { l(name); } catch (e) { logError(`release listener failed for ${name}`, e); }
  }
}

/** Name of an agent's hidden copy on another runner. */
export function variantName(agent: string, runner: string): string {
  return `${agent}@${runner}`;
}

/**
 * Get the list of agent names available.
 */
export function getAgentNames(): string[] {
  // Hidden runner copies of agents (`Reviewer@Claude Code`) are not listed
  return Object.entries(getAgentConfigs()).filter(([, c]) => !c.definition?.variantOf).map(([n]) => n);
}

/**
 * Get a specific agent config by name.
 */
export function getAgentConfig(name: string): AgentConfigEntry | undefined {
  return getAgentConfigs()[name];
}

/** The agent in charge, which plans and starts work: the one marked default in its file, else Lead, else the first. */
export function leadAgentName(): string | undefined {
  const agents = Object.entries(getAgentConfigs()).filter(([, config]) => config.definition && !config.definition.variantOf);
  return agents.find(([, config]) => config.definition?.isDefault)?.[0] ?? agents.find(([name]) => name === 'Lead')?.[0] ?? agents[0]?.[0];
}

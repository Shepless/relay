import * as vscode from 'vscode';

import { AgentDefinition, agentDefinitionDirs, loadAgentDefinitions } from '../team/AgentDefinitions';
import { logError } from '../utils/Logger';

/**
 * Configuration for a single ACP agent.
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

/** Agent files of `~/.relay/agents` and each workspace's `.relay/agents`. */
export function getAgentDefinitions(): Map<string, AgentDefinition> {
  const folders = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
  const { definitions, errors } = loadAgentDefinitions(agentDefinitionDirs(folders));
  errors.forEach(reportOnce);
  return definitions;
}

/**
 * Read agent configurations from VS Code settings, plus one entry per agent
 * file, which runs its `agent:` entry's command.
 * Returns a map of agent name → config.
 */
export function getAgentConfigs(): Record<string, AgentConfigEntry> {
  const config = vscode.workspace.getConfiguration('acp');
  const agents = { ...config.get<Record<string, AgentConfigEntry>>('agents', {}) };
  for (const def of getAgentDefinitions().values()) {
    const base = agents[def.agent];
    if (!base || base.definition) {
      reportOnce(`${def.file}: agent "${def.agent}" is not in acp.agents (${Object.keys(agents).join(', ')})`);
      continue;
    }
    agents[def.name] = { ...base, displayName: def.name, definition: def };
  }
  return agents;
}

/**
 * Get the list of agent names available.
 */
export function getAgentNames(): string[] {
  return Object.keys(getAgentConfigs());
}

/**
 * Get a specific agent config by name.
 */
export function getAgentConfig(name: string): AgentConfigEntry | undefined {
  return getAgentConfigs()[name];
}

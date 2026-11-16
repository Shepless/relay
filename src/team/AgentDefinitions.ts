import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

/**
 * An agent defined in a `*.agent.md` file: a named role that runs on one of the
 * configured agents (`relay.agents`) with its own model, effort, instructions
 * and the agents it may hand work to.
 *
 *   ---
 *   name: Reviewer
 *   description: Reviews the coder's diff
 *   icon: eye                     # optional codicon for the picker
 *   default: true                 # optional: new chats start with this agent
 *   native-subagents: false       # optional: no subagents of its own (Claude's Agent tool)
 *   agent: Antigravity            # an `relay.agents` entry
 *   model: gemini-4-carbon        # optional, a model the agent offers
 *   effort: high
 *   mode: plan                    # optional: the agent's own mode (default: auto, when it has one)                  # optional
 *   fallbacks: [gemini-4-argon]   # optional, tried in order on rate limits
 *   handoffs: [Coder]             # optional, agents this one may hand off to
 *   max-rounds: 3                 # optional: hand-offs to the same agent per turn (default 3)
 *   read-only: true               # optional: may read but never change anything (enforced by Relay)
 *   ---
 *   You review diffs for bugs...
 */
export interface AgentDefinition {
  name: string;
  description?: string;
  /** Codicon shown in the agent picker (e.g. `code`, `eye`, `compass`). */
  icon?: string;
  /** The agent new chats start with (`default: true`). */
  isDefault: boolean;
  /**
   * Whether the agent may start its runner's own subagents (Claude Code's Agent
   * tool: Explore, Plan, ...). `native-subagents: false` keeps it to the team's hand-offs.
   */
  nativeSubagents: boolean;
  /**
   * Set on a hidden copy of an agent that runs on another runner, used when a
   * chat picks a model only that runner offers (e.g. Reviewer on Fable via Claude Code).
   */
  variantOf?: string;
  /** The `relay.agents` entry that runs this agent. */
  agent: string;
  model?: string;
  effort?: string;
  /** The agent's mode (its own: Claude Code's auto / plan / ..., Antigravity's ...); default `auto` when offered. */
  mode?: string;
  fallbacks: string[];
  handoffs: string[];
  /** Hand-offs to the same agent within one turn (`max-rounds`, default 3). */
  maxRounds: number;
  /**
   * `read-only: true`: Relay refuses the agent's permission requests and file writes,
   * and starts it in its runner's most cautious mode, whatever the runner.
   */
  readOnly: boolean;
  instructions: string;
  file: string;
}

/** `~/.relay/agents` for every project, `.relay/agents` in each workspace folder (wins on equal names). */
export function agentDefinitionDirs(workspaceFolders: string[], home = os.homedir()): string[] {
  return [nodePath.join(home, '.relay', 'agents'), ...workspaceFolders.map(ws => nodePath.join(ws, '.relay', 'agents'))];
}

const FRONT_MATTER = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function unquote(s: string): string {
  return s.trim().replace(/^(['"])(.*)\1$/, '$2');
}

/** `[a, "b c"]` or `a, b` → list. */
function parseList(value: string | undefined): string[] {
  if (!value) { return []; }
  return value.replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean);
}

/** Parse one agent file; returns an error message instead when it is not usable. */
export function parseAgentDefinition(text: string, file: string): AgentDefinition | string {
  const match = FRONT_MATTER.exec(text);
  if (!match) { return `${file}: no front matter (--- ... ---)`; }
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (kv) { meta[kv[1].toLowerCase()] = kv[2].trim(); }
  }
  const name = unquote(meta.name ?? '') || nodePath.basename(file).replace(/\.agent\.md$/i, '');
  const agent = unquote(meta.agent ?? '');
  if (!agent) { return `${file}: "agent:" is missing (an relay.agents entry, e.g. Claude Code)`; }
  return {
    name,
    description: meta.description ? unquote(meta.description) : undefined,
    icon: meta.icon ? unquote(meta.icon).replace(/^\$\((.*)\)$/, '$1') : undefined,
    isDefault: /^(true|yes)$/i.test(unquote(meta.default ?? '')),
    nativeSubagents: !/^(false|no|off)$/i.test(unquote(meta['native-subagents'] ?? '')),
    readOnly: /^(true|yes|on)$/i.test(unquote(meta['read-only'] ?? '')),
    maxRounds: Math.max(1, Number.parseInt(unquote(meta['max-rounds'] ?? ''), 10) || 3),
    agent,
    model: meta.model ? unquote(meta.model) : undefined,
    effort: meta.effort ? unquote(meta.effort) : undefined,
    mode: meta.mode ? unquote(meta.mode) : undefined,
    fallbacks: parseList(meta.fallbacks),
    handoffs: parseList(meta.handoffs),
    instructions: text.slice(match[0].length).trim(),
    file,
  };
}

/**
 * Every agent file in the given folders, later folders winning on equal names.
 * Read synchronously: the agent list is read in synchronous code paths, and
 * these are a handful of small files.
 */
export function loadAgentDefinitions(dirs: string[]): { definitions: Map<string, AgentDefinition>; errors: string[] } {
  const definitions = new Map<string, AgentDefinition>();
  const errors: string[] = [];
  for (const dir of dirs) {
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.agent.md')).sort();
    } catch {
      continue; // folder does not exist
    }
    for (const f of files) {
      const file = nodePath.join(dir, f);
      try {
        const parsed = parseAgentDefinition(fs.readFileSync(file, 'utf8'), file);
        if (typeof parsed === 'string') { errors.push(parsed); } else { definitions.set(parsed.name, parsed); }
      } catch (e: any) {
        errors.push(`${file}: ${e?.message ?? e}`);
      }
    }
  }
  return { definitions, errors };
}

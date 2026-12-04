import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { unquote, yamlValue } from '../utils/FrontMatter';
import { relayDir } from '../utils/RelayHome';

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
 *   agent: Antigravity            # optional: an `relay.agents` entry (default: the first set up)
 *   model: gemini-4-carbon        # optional, a model the agent offers
 *   effort: high
 *   mode: plan                    # optional: the agent's own mode (default: auto, when it has one)                  # optional
 *   fallbacks: [gemini-4-argon]   # optional, tried in order on rate limits
 *   tier: deep                    # optional: the global model tier it runs on (fast, standard, deep)
 *   handoffs: [Coder]             # optional, agents this one may hand off to
 *   max-rounds: 3                 # optional: hand-offs to the same agent per turn (default 3)
 *   read-only: true               # optional: may read but never change anything (enforced by Relay)
 *   knowledge: [ltx25]            # optional: knowledge areas (.relay/knowledge/<area>/) it is given
 *   extends: Lead                 # optional: builds on another agent (see below)
 *   ---
 *   You review diffs for bugs...
 *
 * Agents are purely global across every project: `~/.relay/agents` holds the shared team.
 * Legacy per-project agent directories are ignored.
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
  /**
   * The `relay.agents` entry that runs this agent by default (`agent:`, optional): empty when the file names none, then
   * the first AI tool set up (AgentConfig). Where a step runs is the model tiers' to say (`tierForStep`).
   */
  agent: string;
  model?: string;
  effort?: string;
  /** The agent's mode (its own: Claude Code's auto / plan / ..., Antigravity's ...); default `auto` when offered. */
  mode?: string;
  fallbacks: string[];
  /**
   * The global model tier (`relay.modelTiers`) the agent runs on, when its file names one (`tier: deep`). Left out:
   * the step and the agent's role decide (`tierForStep`).
   */
  tier?: 'fast' | 'standard' | 'deep';
  handoffs: string[];
  /** Knowledge areas it is given (`.relay/knowledge/<area>/`, a project's or the shared one). */
  knowledge: string[];
  /** Hand-offs to the same agent within one turn (`max-rounds`, default 3). */
  maxRounds: number;
  /**
   * `read-only: true`: Relay refuses the agent's permission requests and file writes,
   * and starts it in its runner's most cautious mode, whatever the runner.
   */
  readOnly: boolean;
  /**
   * What the agent may do: `access: read-only` (looks, runs commands, reports; may not change
   * files), `auto` (changes files without asking) or `asks` (each change is a card for the user).
   * Left out: Relay's own setting decides. `read-only: true` is the older way to say read-only.
   */
  access?: 'read' | 'auto' | 'ask';
  instructions: string;
  file: string;
  /** `shared`: from `~/.relay/agents`; `project`: from a project's `.relay/agents`. */
  scope: 'shared' | 'project';
  /** The agent it builds on (`extends:`), and the files it was built from (base first). */
  extends?: string;
  files?: string[];
}

export interface AgentDefinitionLayer {
  dir: string;
  scope: 'shared' | 'project';
}

/** `~/.relay/agents`: the global team used by every project. Legacy project agent folders are ignored. */
export function agentDefinitionLayers(_workspaceFolders: string[] = [], home = os.homedir()): AgentDefinitionLayer[] {
  return [{ dir: nodePath.join(relayDir(home), 'agents'), scope: 'shared' }];
}

/** The folders agent files are read from (watched for changes). */
export function agentDefinitionDirs(workspaceFolders: string[] = [], home = os.homedir()): string[] {
  return agentDefinitionLayers(workspaceFolders, home).map(l => l.dir);
}

const FRONT_MATTER = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export { unquote };

/** `[a, "b c"]` or `a, b` → list (splitting on commas outside quotes). */
export function parseList(value: string | undefined): string[] {
  if (!value) { return []; }
  let text = value.trim();
  if (!text) { return []; }
  if (text.startsWith('[') && text.endsWith(']')) {
    text = text.slice(1, -1).trim();
  } else if (text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'string') { text = parsed.trim(); }
    } catch { /* multiple quoted items, e.g. "a", "b" */ }
  }
  if (!text) { return []; }
  const items: string[] = [];
  let cur = '';
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (const ch of text) {
    if (escaped) { cur += ch; escaped = false; continue; }
    if (ch === '\\' && quote === '"') { cur += ch; escaped = true; continue; }
    if (quote) {
      if (ch === quote) { quote = undefined; }
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      items.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  items.push(cur);
  return items.map(unquote).filter(Boolean);
}

/** An agent file's front matter (keys lower-cased) and text. */
export interface RawAgentFile {
  meta: Record<string, string>;
  instructions: string;
  file: string;
}

/** An agent file's own fields (unresolved: no `extends:` base applied). */
export function readRaw(text: string, file: string): RawAgentFile | string {
  const match = FRONT_MATTER.exec(text);
  if (!match) { return `${file}: no front matter (--- ... ---)`; }
  const meta: Record<string, string> = {};
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(lines[i]);
    if (!kv) { continue; }
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();
    if (val) {
      meta[key] = val;
      continue;
    }
    const list: string[] = [];
    let lastItem = i;
    for (let j = i + 1; j < lines.length; j++) {
      const item = /^\s*-\s+(.*)$/.exec(lines[j]);
      if (item) {
        const cleaned = item[1].trim();
        if (cleaned) { list.push(cleaned); }
        lastItem = j;
      } else if (!lines[j].trim() || /^\s*#/.test(lines[j])) {
        continue;
      } else {
        break;
      }
    }
    if (list.length) {
      meta[key] = `[${list.map(v => (/[,[\]"']|^\s*#/.test(v) && !/^["']/.test(v) ? JSON.stringify(v) : v)).join(', ')}]`;
      i = lastItem;
    } else {
      meta[key] = '';
    }
  }
  return { meta, instructions: text.slice(match[0].length).trim(), file };
}

const fileName = (file: string) => nodePath.basename(file).replace(/\.agent\.md$/i, '');

/** How a level is written in an agent file, and what each word means to Relay. */
export const ACCESS_WORDS: Record<string, 'read' | 'auto' | 'ask'> = { 'read-only': 'read', readonly: 'read', read: 'read', auto: 'auto', asks: 'ask', ask: 'ask' };

/** An agent's level from its file: `access:` when it has one, else `read-only:`, else what it builds on. */
function accessOf(access: string | undefined, readOnly: boolean | undefined, base: AgentDefinition | undefined): { access?: 'read' | 'auto' | 'ask'; readOnly: boolean } {
  const own = access !== undefined ? ACCESS_WORDS[access.toLowerCase()] : readOnly === true ? 'read' : undefined;
  // (`read-only: false` over a read-only base lets the agent work again, at Relay's usual level)
  const level = own ?? (readOnly === false ? undefined : base?.access);
  return { access: level, readOnly: level === 'read' };
}

/** A tier as an agent file names it ("Deep", "fast"), or nothing for a word that is not one. */
export function tierOf(value: string | undefined): AgentDefinition['tier'] {
  const word = value?.trim().toLowerCase();
  return word === 'fast' || word === 'standard' || word === 'deep' ? word : undefined;
}

/** A definition from a file's fields; `base` fills what the file leaves out (`extends:`). */
function build(raw: RawAgentFile, scope: AgentDefinition['scope'], base?: AgentDefinition): AgentDefinition | string {
  const { meta, file } = raw;
  const has = (k: string) => k in meta && unquote(meta[k]) !== '';
  const str = (k: string, fallback?: string) => (has(k) ? unquote(meta[k]) : fallback);
  const bool = (k: string, yes: RegExp, fallback: boolean) => (has(k) ? yes.test(unquote(meta[k])) : fallback);
  // (optional: the model tiers decide where an agent runs; left out, its base tool is the first AI tool set up, see AgentConfig)
  const agent = str('agent', base?.agent) ?? '';
  const name = str('name') || (base && fileName(file) === base.name ? base.name : fileName(file));
  // (`@runner` and `#2` are Relay's own copy and instance syntax: such a name would read as another agent's)
  if (name.includes('@') || /#\d+$/.test(name)) { return `${file}: agent name "${name}" may not contain "@" or end in "#<number>"`; }
  return {
    name,
    description: str('description', base?.description),
    icon: str('icon', base?.icon)?.replace(/^\$\((.*)\)$/, '$1'),
    isDefault: bool('default', /^(true|yes)$/i, base?.isDefault ?? false),
    nativeSubagents: has('native-subagents') ? !/^(false|no|off)$/i.test(unquote(meta['native-subagents'])) : base?.nativeSubagents ?? true,
    ...accessOf(has('access') ? unquote(meta.access) : undefined, has('read-only') ? /^(true|yes|on)$/i.test(unquote(meta['read-only'])) : undefined, base),
    maxRounds: has('max-rounds') ? Math.max(1, Number.parseInt(unquote(meta['max-rounds']), 10) || 3) : base?.maxRounds ?? 3,
    agent,
    model: str('model', base?.model),
    effort: str('effort', base?.effort),
    mode: str('mode', base?.mode),
    fallbacks: has('fallbacks') ? parseList(meta.fallbacks) : base?.fallbacks ?? [],
    tier: tierOf(str('tier')) ?? base?.tier,
    // Hand-offs add to the base's (an extension can only widen who the agent may ask)
    handoffs: [...new Set([...(base?.handoffs ?? []), ...parseList(meta.handoffs)])].filter(h => h !== name),
    // Knowledge adds to the base's too
    knowledge: [...new Set([...(base?.knowledge ?? []), ...parseList(meta.knowledge)])],
    instructions: [base?.instructions, raw.instructions].filter(Boolean).join('\n\n'),
    file,
    // An extension of a shared agent under its own name is still that shared agent
    scope: base && base.name === name ? base.scope : scope,
    extends: base?.name,
    files: base ? [...(base.files ?? [base.file]), file] : undefined,
  };
}

/** Parse one agent file (no `extends:`); returns an error message instead when it is not usable. */
export function parseAgentDefinition(text: string, file: string, scope: AgentDefinition['scope'] = 'shared'): AgentDefinition | string {
  const raw = readRaw(text, file);
  return typeof raw === 'string' ? raw : build(raw, scope);
}

/**
 * Built-in agents Relay no longer ships (the Tester: since stage 4 Relay runs the tests and the Coder writes them).
 * An untouched copy is removed (config/Builtins); while none of that name is left, a hand-off to it is dropped and a
 * project's changes to it are let go quietly, so a team that still names it works as before without it.
 */
export const RETIRED_AGENTS = ['Tester'];

/**
 * Every agent file in the given layers (the shared team, then each project's), later
 * layers winning on equal names. A file with `extends:` builds on the agent of that name
 * known so far (an earlier layer's, or one from its own folder). Agents a project adds
 * (not in the shared team) join the hand-offs of every agent that hands off.
 * Read synchronously: the agent list is read in synchronous code paths, and these are a
 * handful of small files.
 */
export function loadAgentDefinitions(layers: Array<AgentDefinitionLayer | string>): { definitions: Map<string, AgentDefinition>; errors: string[] } {
  const definitions = new Map<string, AgentDefinition>();
  const errors: string[] = [];
  const shared = new Set<string>();
  for (const [i, layer] of layers.entries()) {
    const { dir, scope } = typeof layer === 'string' ? { dir: layer, scope: i === 0 ? 'shared' as const : 'project' as const } : layer;
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.agent.md')).sort();
    } catch {
      continue; // folder does not exist
    }
    const raws: RawAgentFile[] = [];
    for (const f of files) {
      const file = nodePath.join(dir, f);
      try {
        const raw = readRaw(fs.readFileSync(file, 'utf8'), file);
        if (typeof raw === 'string') { errors.push(raw); } else { raws.push(raw); }
      } catch (e: any) {
        errors.push(`${file}: ${e?.message ?? e}`);
      }
    }
    // Plain files first, then extensions, whose base may be in this folder (extensions of extensions too)
    const layerDefs = new Map<string, AgentDefinition>();
    const add = (def: AgentDefinition) => { layerDefs.set(def.name, def); };
    let pending = raws;
    for (const r of pending.filter(r => !has(r, 'extends'))) { const d = build(r, scope); if (typeof d === 'string') { errors.push(d); } else { add(d); } }
    pending = pending.filter(r => has(r, 'extends'));
    while (pending.length) {
      const next: RawAgentFile[] = [];
      for (const r of pending) {
        const baseName = unquote(r.meta.extends);
        // An extension of the same name builds on the earlier layer's agent, not on itself
        const base = (baseName !== (unquote(r.meta.name ?? '') || fileName(r.file)) ? layerDefs.get(baseName) : undefined) ?? definitions.get(baseName);
        if (!base) { next.push(r); continue; }
        const d = build(r, scope, base);
        if (typeof d === 'string') { errors.push(d); } else { add(d); }
      }
      if (next.length === pending.length) {
        next.filter(r => !RETIRED_AGENTS.includes(unquote(r.meta.extends))).forEach(r => errors.push(`${r.file}: "extends: ${unquote(r.meta.extends)}": no agent of that name`));
        break;
      }
      pending = next;
    }
    for (const d of layerDefs.values()) {
      definitions.set(d.name, d);
      if (scope === 'shared') { shared.add(d.name); }
    }
  }
  // A retired built-in that is gone is no one to hand work to
  for (const d of definitions.values()) {
    d.handoffs = d.handoffs.filter(name => definitions.has(name) || !RETIRED_AGENTS.includes(name));
  }
  // The project's experts join every agent that hands off
  const experts = [...definitions.values()].filter(d => d.scope === 'project' && !shared.has(d.name)).map(d => d.name);
  for (const d of definitions.values()) {
    if (!d.handoffs.length) { continue; }
    d.handoffs = [...new Set([...d.handoffs, ...experts.filter(e => e !== d.name)])];
  }
  return { definitions, errors };
}

function has(raw: RawAgentFile, key: string): boolean {
  return key in raw.meta && unquote(raw.meta[key]) !== '';
}

/** Front matter keys in the order agent files are written. */
export const AGENT_FILE_KEYS = ['name', 'extends', 'description', 'icon', 'agent', 'model', 'effort', 'access', 'mode', 'fallbacks', 'tier', 'handoffs', 'knowledge',
  'max-rounds', 'read-only', 'default', 'native-subagents'];

/**
 * An agent file's text from its fields (empty ones left out; lists as `[a, b]`). Keys
 * Relay does not know keep their place after the known ones.
 */
export function agentFileText(meta: Record<string, string | string[] | undefined>, instructions: string): string {
  const keys = [...AGENT_FILE_KEYS, ...Object.keys(meta).filter(k => !AGENT_FILE_KEYS.includes(k))];
  const lines = keys.flatMap(k => {
    const v = meta[k];
    if (Array.isArray(v)) {
      const items = v
        .map(item => item.replace(/\s*\r?\n\s*/g, ' ').trim())
        .filter(Boolean)
        .map(item => (/[,[\]"']|^\s*#/.test(item) ? JSON.stringify(item) : item));
      return items.length ? [`${k}: [${items.join(', ')}]`] : [];
    }
    return v !== undefined && v.trim() !== '' ? [`${k}: ${yamlValue(v)}`] : [];
  });
  return ['---', ...lines, '---', instructions.trim(), ''].join('\n');
}

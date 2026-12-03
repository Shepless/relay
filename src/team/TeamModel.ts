import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { EDIT_KEYS, type AgentEdit, type AgentSave, type AgentSource, type EditScope, type Team, type TeamAgent } from '../shared/contracts/team';
import { ACCESS_WORDS, AGENT_FILE_KEYS, agentFileText, loadAgentDefinitions, parseList, readRaw, unquote, type AgentDefinition, type RawAgentFile } from './AgentDefinitions';
import { recordsRoot } from '../runtime/records';

/**
 * The team behind the Team tab and the agent editor: read from the agent files, written back to
 * them. Nothing here knows VS Code; every folder is passed in, so the tests use temporary ones.
 */
export interface TeamPlaces {
  /** Relay's own folder (`~/.relay`): the team shared by every project is in its `agents`. */
  relay: string;
  /** The open project's folder, if any: its own agents are in `.relay/agents`. */
  project?: string;
  /** The AI tools that are set up (`relay.agents`). */
  runners: string[];
  /** The built-in agents: their names, and whether the shared copy still matches what Relay ships. */
  builtins: { name: string; state: 'default' | 'modified' | 'deleted' }[];
  /** What each agent's AI tool said it does not offer, last time the agent started. */
  notOffered?: (agent: string) => string[];
  catalog?: Team['catalog'];
  topics?: Team['topics'];
}

const SUFFIX = '.agent.md';
/** How each level is written in an agent file. */
const ACCESS_FILE = { read: 'read-only', auto: 'auto', ask: 'asks' } as const;
const MANY_TOPICS = 6;
const sharedDir = (places: TeamPlaces) => nodePath.join(places.relay, 'agents');
const projectDir = (places: TeamPlaces) => (places.project ? nodePath.join(recordsRoot(places.project), 'agents') : undefined);
const load = (places: TeamPlaces) => loadAgentDefinitions([{ dir: sharedDir(places), scope: 'shared' }, ...(places.project ? [{ dir: projectDir(places) as string, scope: 'project' as const }] : [])]);
const inside = (dir: string | undefined, file: string) => !!dir && nodePath.dirname(file) === dir;

function sourceOf(definition: AgentDefinition, places: TeamPlaces): AgentSource {
  const builtin = places.builtins.find((entry) => entry.name === definition.name);
  if (definition.extends === definition.name && inside(projectDir(places), definition.file)) {
    return 'project_change';
  }
  if (definition.scope === 'project') {
    return 'project';
  }
  return builtin ? (builtin.state === 'modified' ? 'builtin_changed' : 'builtin') : 'yours';
}

/** Every agent with what it runs on, who it may give work to, where it comes from, and what will not work as written. */
export function buildTeam(places: TeamPlaces): Team {
  const { definitions, errors } = load(places);
  const names = new Set(definitions.keys());
  const agents: TeamAgent[] = [...definitions.values()].map((definition) => {
    const source = sourceOf(definition, places);
    const checks = [
      places.runners.includes(definition.agent) ? '' : `Runs on "${definition.agent}", which is not set up. Set up: ${places.runners.join(', ') || 'nothing'}.`,
      ...definition.handoffs.filter((name) => !names.has(name)).map((name) => `May give work to "${name}", but there is no agent of that name.`),
      ...definition.fallbacks.filter((entry) => entry.includes('/') && !places.runners.some((runner) => entry.startsWith(`${runner}/`))).map((entry) => `Falls back to "${entry}", which names an AI tool that is not set up.`),
      definition.mode ? `Its file sets mode "${definition.mode}", which is no longer used: Relay picks the AI tool's mode from what the agent may do.` : '',
      definition.knowledge.length > MANY_TOPICS ? `Owns ${definition.knowledge.length} knowledge topics. More than ${MANY_TOPICS} makes every start slower.` : '',
      ...(places.notOffered?.(definition.name) ?? []),
    ].filter(Boolean);
    return {
      name: definition.name,
      description: definition.description ?? null,
      icon: definition.icon ?? null,
      runsOn: definition.agent,
      model: definition.model ?? null,
      effort: definition.effort ?? null,
      mode: definition.mode ?? null,
      fallbacks: definition.fallbacks,
      handoffs: definition.handoffs,
      knowledge: definition.knowledge,
      maxRounds: definition.maxRounds,
      readOnly: definition.readOnly,
      access: definition.access ?? null,
      isDefault: definition.isDefault,
      nativeSubagents: definition.nativeSubagents,
      source,
      canReset: places.builtins.some((entry) => entry.name === definition.name && entry.state === 'modified'),
      checks,
    };
  });
  const defaults = agents.filter((agent) => agent.isDefault).map((agent) => agent.name);
  const missing = places.builtins.filter((entry) => entry.state === 'deleted').map((entry) => entry.name);
  return {
    // The agent new chats start with first, then those that give work out, then the rest by name
    agents: agents.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || Number(b.handoffs.length > 0) - Number(a.handoffs.length > 0) || a.name.localeCompare(b.name)),
    runners: places.runners,
    problems: [
      agents.length && !defaults.length ? 'No agent is marked as the one new chats start with.' : '',
      defaults.length > 1 ? `${defaults.join(' and ')} are both marked as the one new chats start with. The first is used.` : '',
      missing.length ? `Built-in agents that were deleted: ${missing.join(', ')}.` : '',
      ...errors.map((error) => `An agent file was skipped: ${error}`),
    ].filter(Boolean),
    hasProject: !!places.project,
    catalog: places.catalog ?? {},
    topics: places.topics ?? [],
  };
}

/** The agent files of one folder, as written. */
function rawFiles(dir: string | undefined): (RawAgentFile & { name: string })[] {
  if (!dir) {
    return [];
  }
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((file) => file.toLowerCase().endsWith(SUFFIX));
  } catch {
    return [];
  }
  return files.flatMap((file) => {
    try {
      const raw = readRaw(fs.readFileSync(nodePath.join(dir, file), 'utf8'), nodePath.join(dir, file));
      return typeof raw === 'string' ? [] : [{ ...raw, name: unquote(raw.meta.name ?? '') || file.slice(0, -SUFFIX.length) }];
    } catch {
      return [];
    }
  });
}

const asText = (definition: AgentDefinition | undefined): Record<string, string> =>
  definition
    ? Object.fromEntries(
        Object.entries({
          description: definition.description ?? '',
          icon: definition.icon ?? '',
          agent: definition.agent,
          model: definition.model ?? '',
          effort: definition.effort ?? '',
          access: definition.access ? ACCESS_FILE[definition.access] : '',
          fallbacks: definition.fallbacks.join(', '),
          handoffs: definition.handoffs.join(', '),
          knowledge: definition.knowledge.join(', '),
          'max-rounds': String(definition.maxRounds),
          default: String(definition.isDefault),
          'native-subagents': String(definition.nativeSubagents),
        }).filter(([, value]) => value !== ''),
      )
    : {};

const LISTS = new Set(['fallbacks', 'handoffs', 'knowledge']);
const ownText = (raw: RawAgentFile | undefined): Record<string, string> => ({
  // (a file that still says `read-only: true` is shown as the level it means)
  ...(raw && !unquote(raw.meta.access ?? '') && /^(true|yes|on)$/i.test(unquote(raw.meta['read-only'] ?? '')) ? { access: 'read-only' } : {}),
  ...Object.fromEntries(
    (EDIT_KEYS as readonly string[])
      .filter((key) => raw && key in raw.meta && unquote(raw.meta[key]) !== '')
      .map((key) => {
        const val = unquote(raw?.meta[key] ?? '');
        if (LISTS.has(key)) {
          return [key, parseList(raw?.meta[key]).join(', ')];
        }
        if (key === 'access') {
          const level = ACCESS_WORDS[val.toLowerCase()];
          return [key, level ? ACCESS_FILE[level] : val];
        }
        return [key, val];
      }),
  ),
});

/** The file a scope's edit of an agent is kept in, whether or not it exists yet. */
function fileFor(places: TeamPlaces, name: string, scope: EditScope): { raw: (RawAgentFile & { name: string }) | undefined; path: string } | string {
  const dir = scope === 'shared' ? sharedDir(places) : projectDir(places);
  if (!dir) {
    return 'Open a project folder first: this change is kept in the project.';
  }
  const raw = rawFiles(dir).find((file) => file.name === name);
  return { raw, path: raw?.file ?? nodePath.join(dir, `${name}${SUFFIX}`) };
}

/** The path of an agent's file in a scope, when it exists. */
export function agentFile(places: TeamPlaces, name: string, scope: EditScope): string | undefined {
  const found = fileFor(places, name, scope);
  return typeof found === 'string' || !found.raw ? undefined : found.path;
}

/** What the editor shows for an agent in a scope: what that file says, and what it gets from underneath. */
export function readAgentForEdit(places: TeamPlaces, name: string, scope: EditScope): AgentEdit | string {
  const found = fileFor(places, name, scope);
  if (typeof found === 'string') {
    return found;
  }
  const resolved = load(places).definitions.get(name);
  // What is underneath a project's changes: the shared agent as it stands without this project
  const underneath = scope === 'project_change' ? loadAgentDefinitions([{ dir: sharedDir(places), scope: 'shared' }]).definitions.get(name) : undefined;
  if (scope === 'project_change' && !underneath) {
    return `There is no shared agent called ${name} to change for this project.`;
  }
  const builtin = places.builtins.find((entry) => entry.name === name);
  return {
    name,
    scope,
    exists: !!found.raw,
    own: ownText(found.raw),
    inherited: asText(underneath),
    instructions: found.raw?.instructions ?? '',
    baseInstructions: underneath?.instructions ?? '',
    source: resolved ? sourceOf(resolved, places) : null,
    canReset: scope === 'shared' && builtin?.state === 'modified',
    hasProjectChange: rawFiles(projectDir(places)).some((file) => file.name === name && unquote(file.meta.extends ?? '') === name),
  };
}

const NAME = /^[A-Za-z][A-Za-z0-9 _-]{0,39}$/;

/** Writes an agent's file from the editor's fields. Keys Relay does not know are kept as they were. Returns what went wrong. */
export function saveAgent(places: TeamPlaces, save: AgentSave): { file: string } | string {
  const name = save.name.trim();
  if (!NAME.test(name) || /#\d+$/.test(name)) {
    return 'A name starts with a letter and has letters, numbers, spaces, - or _ (40 at most).';
  }
  const found = fileFor(places, name, save.scope);
  if (typeof found === 'string') {
    return found;
  }
  const known = load(places).definitions;
  if (save.isNew && (found.raw || known.has(name))) {
    return `There is already an agent called ${name}.`;
  }
  if (save.scope === 'project_change' && !loadAgentDefinitions([{ dir: sharedDir(places), scope: 'shared' }]).definitions.has(name)) {
    return `There is no shared agent called ${name} to change for this project.`;
  }
  if (found.raw && save.scope !== 'shared') {
    const extending = unquote(found.raw.meta.extends ?? '') === name;
    if ((save.scope === 'project_change') !== extending) {
      return save.scope === 'project_change' ? `${name} is an agent of this project's own, not a change to a shared one.` : `${name} here is a change to a shared agent, not an agent of its own.`;
    }
  }
  const values = Object.fromEntries(Object.entries(save.values).map(([key, value]) => [key.toLowerCase(), value.trim()]));
  const baseName = found.raw ? unquote(found.raw.meta.extends ?? '') : '';
  const inheritedBase = baseName ? known.get(baseName) : undefined;
  if (save.scope !== 'project_change' && !values.agent && !inheritedBase?.agent) {
    return 'Choose the AI tool this agent runs on.';
  }
  if (values.agent && !places.runners.includes(values.agent)) {
    return `"${values.agent}" is not an AI tool that is set up (${places.runners.join(', ')}).`;
  }
  if (values['max-rounds'] && !/^[1-9]\d?$/.test(values['max-rounds'])) {
    return 'The number of tries is a whole number from 1 to 99.';
  }
  const meta: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(found.raw?.meta ?? {})) {
    meta[key] = LISTS.has(key) ? parseList(value) : unquote(value);
  }
  for (const key of EDIT_KEYS as readonly string[]) {
    const value = values[key] ?? '';
    meta[key] = LISTS.has(key) ? parseList(value) : value;
  }
  if (save.scope === 'project_change') {
    meta.extends = name;
  }
  if (values.access) {
    const level = ACCESS_WORDS[values.access.toLowerCase()];
    if (!level) {
      return 'What it may do is one of: read-only, auto, asks.';
    }
    meta.access = ACCESS_FILE[level];
    // One setting says what the agent may do: the two older ones it replaces leave the file when it is set
    meta['read-only'] = '';
    meta.mode = '';
  } else if (found.raw && /^(true|yes|on)$/i.test(unquote(found.raw.meta['read-only'] ?? ''))) {
    // (the editor showed "read only" from the older key and the user chose Relay's usual or inherited instead)
    meta['read-only'] = '';
  }
  // (the file's name is the agent's name unless the file says otherwise already)
  if (!found.raw?.meta.name && nodePath.basename(found.path).slice(0, -SUFFIX.length) !== name) {
    meta.name = name;
  }
  for (const key of Object.keys(meta)) {
    if (!AGENT_FILE_KEYS.includes(key) && !(found.raw && key in found.raw.meta)) {
      delete meta[key];
    }
  }
  try {
    const dir = nodePath.dirname(found.path);
    fs.mkdirSync(dir, { recursive: true });
    // Write atomically via a temp file that does not end in `.agent.md` so concurrent readers never see half-written files
    const tmp = nodePath.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      fs.writeFileSync(tmp, agentFileText(meta, save.instructions));
      fs.renameSync(tmp, found.path);
    } catch (writeError) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // (temp file never created or already gone)
      }
      throw writeError;
    }
  } catch (error) {
    return `Could not save ${name}: ${error instanceof Error ? error.message : String(error)}`;
  }
  return { file: found.path };
}

/**
 * Removes an agent's file in a scope: this project's changes to a shared agent, an agent of this
 * project only, or a shared agent of the user's own. A built-in is reset, never removed.
 */
export function removeAgent(places: TeamPlaces, name: string, scope: EditScope): { file: string } | string {
  if (scope === 'shared' && places.builtins.some((entry) => entry.name === name)) {
    return `${name} is built in: it can be reset to its default, not deleted.`;
  }
  const found = fileFor(places, name, scope);
  if (typeof found === 'string') {
    return found;
  }
  if (!found.raw) {
    return `${name} has no file to remove here.`;
  }
  const extending = unquote(found.raw.meta.extends ?? '') === name;
  if ((scope === 'project_change') !== extending) {
    return scope === 'project_change' ? `This project does not change ${name}.` : `${name} here is a change to a shared agent, not an agent of its own.`;
  }
  try {
    fs.unlinkSync(found.path);
  } catch (error) {
    return `Could not remove ${name}: ${error instanceof Error ? error.message : String(error)}`;
  }
  return { file: found.path };
}

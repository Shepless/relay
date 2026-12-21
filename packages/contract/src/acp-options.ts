// The one reader of what any ACP tool says about itself (its `initialize` and `session/new` answers) and the one rule
// for turning a chosen model and effort into the config calls that select them. Pure: the server's probe and the
// engine's live sessions both use it, so no tool needs its option ids written down anywhere.
import type { AcpConfigValue, ModelChoice } from './dialect';
import type { ResolvedMcpServer } from './mcp';
import {
  ACP_OPTION_CATEGORIES,
  EMPTY_CAPABILITIES,
  normalizePlanTier,
  type AcpAuthMethod,
  type AcpCapabilities,
  type AcpConfigOption,
  type AcpOptionValue,
} from './subscriptions';

/** The option standing for a tool's legacy `models.availableModels` list, set with `session/set_model`. */
export const LEGACY_MODEL_OPTION_ID = '__legacy_model';
/** The option standing for a tool's legacy `modes.availableModes` list, set with `session/set_mode`. */
const LEGACY_MODE_OPTION_ID = '__legacy_mode';

type Json = Readonly<Record<string, unknown>>;

const asObject = (value: unknown): Json | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null);
const asText = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const asList = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
/** A capability is on when the tool says `true` or describes it with an object. */
const isOn = (value: unknown): boolean => value === true || asObject(value) !== null;

/** Whether the ACP steering extension is advertised, in the answer's top-level `_meta`. */
const extensionSteers = (answer: Json): boolean => asObject(asObject(answer['_meta'])?.['steering'])?.['supported'] === true;

/**
 * What a tool's `initialize` answer says it can do. Steering is offered either as `sessionCapabilities.steer` or, by the
 * ACP steering extension (claude-agent-acp, codex-acp), as a top-level `_meta.steering.supported`.
 */
export function parseAcpCapabilities(initializeResponse: unknown): AcpCapabilities {
  const answer = asObject(initializeResponse);
  if (!answer) return EMPTY_CAPABILITIES;
  const agent = asObject(answer['agentCapabilities']);
  const session = asObject(agent?.['sessionCapabilities']);
  return {
    loadSession: agent?.['loadSession'] === true,
    resumeSession: isOn(session?.['resume']),
    closeSession: isOn(session?.['close']),
    images: asObject(agent?.['promptCapabilities'])?.['image'] === true,
    steer: isOn(session?.['steer']) || extensionSteers(answer),
    additionalDirectories: isOn(session?.['additionalDirectories']),
  };
}

/** Which remote MCP transports a runner takes; stdio is mandatory in ACP so it needs no flag. */
export interface AcpMcpCapabilities {
  readonly http: boolean;
  readonly sse: boolean;
}

/**
 * The transports a tool's `initialize` answer accepts in `session/new` `mcpServers`: its `agentCapabilities.mcpCapabilities`
 * (agy also emits the snake_case `mcp_capabilities`). Absent or non-boolean means off, as the ACP schema defaults.
 * Kept apart from `parseAcpCapabilities` because those are persisted per subscription and shown on its card.
 */
export function parseAcpMcpCapabilities(initializeResponse: unknown): AcpMcpCapabilities {
  const agent = asObject(asObject(initializeResponse)?.['agentCapabilities']);
  const caps = asObject(agent?.['mcpCapabilities']) ?? asObject(agent?.['mcp_capabilities']);
  return { http: caps?.['http'] === true, sse: caps?.['sse'] === true };
}

const RESERVED_SLUG = /^relay(-|$)/;

/** Whether `slug` is a name an external MCP server may never take, so it cannot shadow relay-mcp. */
export const isReservedMcpSlug = (slug: string): boolean => RESERVED_SLUG.test(slug);

/** The ACP `mcpServers` entries for `servers` the runner can take, and those it cannot (with why, never a secret). */
export function acpMcpEntries(
  servers: readonly ResolvedMcpServer[],
  caps: AcpMcpCapabilities,
): { readonly entries: readonly unknown[]; readonly skipped: readonly { readonly slug: string; readonly reason: string }[] } {
  const entries: unknown[] = [];
  const skipped: { slug: string; reason: string }[] = [];
  for (const server of servers) {
    // Defence in depth: the store and contract already refuse these, but an entry must never shadow relay-mcp.
    if (isReservedMcpSlug(server.slug)) skipped.push({ slug: server.slug, reason: "the name 'relay' is reserved" });
    else if (server.transport === 'stdio') entries.push({ name: server.slug, command: server.command, args: server.args, env: server.env });
    else if (!caps[server.transport]) skipped.push({ slug: server.slug, reason: `the runner does not accept ${server.transport} MCP servers` });
    else entries.push({ type: server.transport, name: server.slug, url: server.url, headers: server.headers });
  }
  return { entries, skipped };
}

export function parseAcpAuthMethods(initializeResponse: unknown): AcpAuthMethod[] {
  return asList(asObject(initializeResponse)?.['authMethods']).flatMap((entry) => {
    const method = asObject(entry);
    const id = asText(method?.['id']);
    return id === null ? [] : [{ id, name: asText(method?.['name']) ?? id, description: asText(method?.['description']) }];
  });
}

export function parseAcpAgentVersion(initializeResponse: unknown): string | null {
  return asText(asObject(asObject(initializeResponse)?.['agentInfo'])?.['version']);
}

/** The normalized plan tier from a `session/new` answer's `_meta.antigravity.tier` (`{ name, id }` or string), or null when absent or unrecognized. */
export function parseAcpPlanTier(sessionResponse: unknown): string | null {
  const tier = asObject(asObject(asObject(sessionResponse)?.['_meta'])?.['antigravity'])?.['tier'];
  if (typeof tier === 'string') return normalizePlanTier(tier);
  const obj = asObject(tier);
  if (!obj) return null;
  return normalizePlanTier(obj['name']) ?? normalizePlanTier(obj['id']);
}

/** An option's choices, flattening grouped ones (`{ group, options: [...] }`) into one list. */
function optionValues(choices: unknown): AcpOptionValue[] {
  return asList(choices).flatMap((entry): AcpOptionValue[] => {
    const choice = asObject(entry);
    const id = asText(choice?.['value']);
    if (id === null) return optionValues(choice?.['options']);
    return [{ id, label: asText(choice?.['name']) ?? id }];
  });
}

const categoryOf = (value: unknown): AcpConfigOption['category'] =>
  ACP_OPTION_CATEGORIES.find((category) => category === value) ?? 'other';

function configOptions(answer: Json): AcpConfigOption[] {
  return asList(answer['configOptions']).flatMap((entry) => {
    const option = asObject(entry);
    const id = asText(option?.['id']);
    if (id === null) return [];
    const current = option?.['currentValue'];
    return [{ id, category: categoryOf(option?.['category']), label: asText(option?.['name']) ?? id, current: asText(current), values: optionValues(option?.['options']) }];
  });
}

/** A legacy `{ currentXId, availableXs: [{ xId | id, name }] }` list as one option, or nothing when it lists none. */
function legacyOption(list: Json | null, id: string, category: AcpConfigOption['category'], keys: { current: string; available: string; value: string }): AcpConfigOption[] {
  const values = asList(list?.[keys.available]).flatMap((entry) => {
    const item = asObject(entry);
    const value = asText(item?.[keys.value]) ?? asText(item?.['id']);
    return value === null ? [] : [{ id: value, label: asText(item?.['name']) ?? value }];
  });
  if (values.length === 0) return [];
  return [{ id, category, label: category === 'model' ? 'Model' : 'Mode', current: asText(list?.[keys.current]), values }];
}

/**
 * Every config option a `session/new` (or `session/load`, or `set_config_option`) answer advertises. When it has no
 * option of the `model` or `mode` category, the legacy `models.availableModels` and `modes.availableModes` lists stand in.
 */
export function parseAcpOptions(sessionResponse: unknown): AcpConfigOption[] {
  const answer = asObject(sessionResponse);
  if (!answer) return [];
  const options = configOptions(answer);
  const has = (category: AcpConfigOption['category']): boolean => options.some((option) => option.category === category);
  return [
    ...options,
    ...(has('model') ? [] : legacyOption(asObject(answer['models']), LEGACY_MODEL_OPTION_ID, 'model', { current: 'currentModelId', available: 'availableModels', value: 'modelId' })),
    ...(has('mode') ? [] : legacyOption(asObject(answer['modes']), LEGACY_MODE_OPTION_ID, 'mode', { current: 'currentModeId', available: 'availableModes', value: 'id' })),
  ];
}

/** The models a tool offers: the values of its first `model` option. */
export function modelsFromOptions(options: readonly AcpConfigOption[]): AcpOptionValue[] {
  return [...(options.find((option) => option.category === 'model')?.values ?? [])];
}

/** One config call that selects part of a choice. */
interface ResolvedAcpConfig {
  readonly method: 'session/set_config_option' | 'session/set_model' | 'session/set_mode';
  readonly configId: string;
  readonly value: string;
}

/** `wanted` as `option` lists it (exactly, else ignoring case), `wanted` itself when it lists no values, else null. */
function matchValue(option: AcpConfigOption, wanted: string): string | null {
  if (option.values.length === 0) return wanted;
  const lower = wanted.toLowerCase();
  return (option.values.find((value) => value.id === wanted) ?? option.values.find((value) => value.id.toLowerCase() === lower))?.id ?? null;
}

function methodFor(optionId: string): ResolvedAcpConfig['method'] {
  if (optionId === LEGACY_MODEL_OPTION_ID) return 'session/set_model';
  return optionId === LEGACY_MODE_OPTION_ID ? 'session/set_mode' : 'session/set_config_option';
}

/** The call that sets the first advertised option of `category` to `wanted`, or nothing when there is none or it lists no such value. */
function standard(advertised: readonly AcpConfigOption[], category: AcpConfigOption['category'], wanted: string | undefined): ResolvedAcpConfig[] {
  const option = advertised.find((candidate) => candidate.category === category);
  if (!option || wanted === undefined || wanted === '') return [];
  const value = matchValue(option, wanted);
  return value === null ? [] : [{ method: methodFor(option.id), configId: option.id, value }];
}

/** Whether a provider's own value may be sent: never twice, and only as an advertised option and value when any are advertised. */
function extraAllowed(extra: AcpConfigValue, advertised: readonly AcpConfigOption[], emitted: ReadonlySet<string>): boolean {
  if (emitted.has(extra.configId)) return false;
  if (advertised.length === 0) return true; // a legacy runner that advertises nothing still takes its provider's values
  const option = advertised.find((candidate) => candidate.id === extra.configId);
  return option !== undefined && (option.values.length === 0 || option.values.some((value) => value.id === extra.value));
}

/**
 * The calls that put a session on `choice`: the advertised `model` and `thought_level` options first, by category so no
 * option id is written down; then the provider's own `extra` values for anything non-standard (such as a speed),
 * each only when the tool advertises that option and value. A value the tool does not offer is never sent. A `mode`,
 * when given, selects the advertised `mode` option last.
 */
export function resolveAcpConfigValues(
  choice: ModelChoice,
  advertised: readonly AcpConfigOption[],
  extra?: (choice: ModelChoice, advertised: readonly AcpConfigOption[]) => readonly AcpConfigValue[],
  mode?: string,
): readonly ResolvedAcpConfig[] {
  const resolved = [...standard(advertised, 'model', choice.model), ...standard(advertised, 'thought_level', choice.effort), ...standard(advertised, 'mode', mode)];
  const emitted = new Set(resolved.map((call) => call.configId));
  for (const value of extra?.(choice, advertised) ?? []) {
    if (!extraAllowed(value, advertised, emitted)) continue;
    emitted.add(value.configId);
    resolved.push({ method: 'session/set_config_option', ...value });
  }
  return resolved;
}

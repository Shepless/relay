import type { RunnerCapabilities, RunnerOption } from '../../runners/RunnerAdapter';

type Loose = Record<string, unknown>;
const isObject = (value: unknown): value is Loose => typeof value === 'object' && value !== null;

/** Option ids Relay makes up for runners that report modes and models the older way, outside config options. */
export const LEGACY_MODE = '__mode';
export const LEGACY_MODEL = '__model';

const CATEGORIES: Record<string, RunnerOption['category']> = { mode: 'permission_mode', model: 'model', thought_level: 'effort' };

/** The select options a runner offers, read defensively: anything malformed is skipped, never thrown on. */
export function parseConfigOptions(raw: unknown): RunnerOption[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const options: RunnerOption[] = [];
  for (const entry of raw) {
    if (!isObject(entry) || typeof entry.id !== 'string' || entry.type !== 'select' || !Array.isArray(entry.options)) {
      continue;
    }
    // Options come flat or in groups
    const flat = entry.options.flatMap((option) => (isObject(option) && Array.isArray(option.options) ? option.options : [option]));
    options.push({
      id: entry.id,
      category: (typeof entry.category === 'string' && CATEGORIES[entry.category]) || 'other',
      label: typeof entry.name === 'string' ? entry.name : entry.id,
      current: typeof entry.currentValue === 'string' ? entry.currentValue : null,
      values: flat.flatMap((option) =>
        isObject(option) && typeof option.value === 'string' ? [{ id: option.value, label: typeof option.name === 'string' ? option.name : option.value }] : [],
      ),
    });
  }
  return options;
}

/** Modes and models reported the older way (`modes`, `models` on the session response). */
export function parseLegacyOptions(response: unknown): RunnerOption[] {
  if (!isObject(response)) {
    return [];
  }
  const options: RunnerOption[] = [];
  const modes = response.modes;
  if (isObject(modes) && Array.isArray(modes.availableModes)) {
    options.push({
      id: LEGACY_MODE,
      category: 'permission_mode',
      label: 'Mode',
      current: typeof modes.currentModeId === 'string' ? modes.currentModeId : null,
      values: modes.availableModes.flatMap((mode) => (isObject(mode) && typeof mode.id === 'string' ? [{ id: mode.id, label: typeof mode.name === 'string' ? mode.name : mode.id }] : [])),
    });
  }
  const models = response.models;
  if (isObject(models) && Array.isArray(models.availableModels)) {
    options.push({
      id: LEGACY_MODEL,
      category: 'model',
      label: 'Model',
      current: typeof models.currentModelId === 'string' ? models.currentModelId : null,
      values: models.availableModels.flatMap((model) =>
        isObject(model) && typeof model.modelId === 'string' ? [{ id: model.modelId, label: typeof model.name === 'string' ? model.name : model.modelId }] : [],
      ),
    });
  }
  return options;
}

/** A session response's options: config options when the runner has them, else the older fields. */
export function optionsOf(response: unknown): RunnerOption[] {
  const config = parseConfigOptions(isObject(response) ? response.configOptions : undefined);
  return config.length ? config : parseLegacyOptions(response);
}

export function capabilitiesOf(initialize: unknown): RunnerCapabilities {
  const agent = isObject(initialize) && isObject(initialize.agentCapabilities) ? initialize.agentCapabilities : {};
  const session = isObject(agent.sessionCapabilities) ? agent.sessionCapabilities : {};
  const prompt = isObject(agent.promptCapabilities) ? agent.promptCapabilities : {};
  return {
    resume: isObject(session.resume),
    load: agent.loadSession === true,
    close: isObject(session.close),
    images: prompt.image === true,
    // (steering is advertised in the top-level _meta, the ACP steering extension's place for it)
    steer: isObject(initialize) && isObject(initialize._meta) && isObject(initialize._meta.steering) && initialize._meta.steering.supported === true,
    folders: isObject(session.additionalDirectories),
  };
}

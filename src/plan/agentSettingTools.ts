import type { Runtime } from '../runtime/Runtime';
import type { Said, Who } from '../runtime/orchestration/relayActions';
import type { AgentEdit, AgentSave, EditScope } from '../shared/contracts/team';
import type { RelayChange } from '../shared/relayChanged';
import { fallbacksProblem, type LeadParts } from './leadActions';
import { DEFAULTS, parseTierPool, SETTING_LABELS, SETTING_LIMITS, TIER_POOL_KEYS, type SettingKey } from '../shared/settings';
import { THEMES } from '../shared/contracts/webviewProtocol';
import { refused, said } from './agentToolsText';

/**
 * What the agent in charge may change (`project_setting_set` and the rest of its own tools), written the way the
 * screens write it. Secrets and sign-ins are not here: they cannot be reached from a chat.
 */
export interface LeadSettings extends Omit<LeadParts, 'team'> {
  /** Any of Relay's settings, as Settings writes it: the project's own file for a project's key, Relay's for the rest. */
  write(key: SettingKey | 'theme' | 'startAtLogin' | 'notify', value: unknown): Promise<void>;
  /** The Team page's global agent settings (`~/.relay/agents`). */
  team?: LeadParts['team'] & {
    read(name: string, scope: EditScope): { problem: string } | { problem: null; edit: AgentEdit };
    save(save: AgentSave): { problem: string | null };
  };
  /** The AI tools that are set up, by name (what a fallback may name). */
  runners?(): string[];
}

/** The names `project_setting_set` took before it took every setting by its own key. */
export const SETTING_ALIASES: Record<string, string> = { pull_requests: 'merge.pullRequests', release_by_itself: 'release.byItself', start_at_login: 'startAtLogin', notifications: 'notify' };
export const ON = /^(on|yes|true|1)$/i, OFF = /^(off|no|false|0)$/i;
/** The run recipe's fields as the line says them. */
export const RUN_FIELDS: Record<string, string> = { start: 'its start command', stop: 'its stop command', url: 'its address', content: 'where its data is', backup: 'its backup command', restore: 'its restore command', refresh: 'what is done to it after a merge' };
export const BUILD_FIELDS: Record<string, string> = { install: 'what it installs', test: 'its test command', link: 'the folders a copy is linked', copy: 'the files a copy is given', ports: 'its ports', data: 'its data files' };

/** What `setSetting` reads of `agentTools`' closure. */
export interface SettingParts {
  runtime: Runtime;
  rootOf: () => string | undefined;
  settings: LeadSettings | undefined;
  tell: (sessionId: string, change: RelayChange) => string;
}

export async function setSetting(parts: SettingParts, who: Who, input: { setting: string; agent?: string; value: string }): Promise<Said> {
  const { runtime, rootOf, settings, tell } = parts;
  const root = rootOf();
  if (!root) {
    return refused('no project folder is open');
  }
  if (!settings) {
    return refused('this project\'s settings cannot be changed from a chat here');
  }
  const value = input.value;
  const setting = SETTING_ALIASES[input.setting] ?? input.setting;
  const said1 = (change: Extract<RelayChange, { kind: 'setting' }>) => said(tell(who.sessionId, change));
  const onOff = (): boolean | undefined => (ON.test(value.trim()) ? true : OFF.test(value.trim()) ? false : undefined);
  // (the app's own: Settings › General)
  if (setting === 'theme') {
    const theme = value.trim().toLowerCase();
    if (!(THEMES as readonly string[]).includes(theme)) {
      return refused(`the theme is one of ${THEMES.join(', ')}, not "${value}"`);
    }
    await settings.write('theme', theme);
    return said1({ kind: 'setting', label: 'the theme', value: theme });
  }
  if (setting === 'startAtLogin' || setting === 'notify') {
    const on = onOff();
    if (on === undefined) {
      return refused(`${input.setting} is "on" or "off", not "${value}"`);
    }
    await settings.write(setting, on);
    return said1({ kind: 'setting', label: setting === 'notify' ? 'notifications' : 'starting Relay at log-in', value: on ? 'on' : 'off' });
  }
  // (every other setting, from the settings' own schema: its kind is its default's, its limits SETTING_LIMITS)
  if (Object.hasOwn(DEFAULTS, setting)) {
    const key = setting as SettingKey;
    const limit = SETTING_LIMITS[key];
    let next: boolean | number | string;
    if (typeof DEFAULTS[key] === 'boolean') {
      const on = onOff();
      if (on === undefined) {
        return refused(`${input.setting} is "on" or "off", not "${value}"`);
      }
      next = on;
    } else if (typeof DEFAULTS[key] === 'number') {
      const number = Number(value.trim());
      const range = limit && 'min' in limit ? limit : undefined;
      if (!value.trim() || !Number.isFinite(number) || (range && (number < range.min || number > range.max || (range.whole && !Number.isInteger(number))))) {
        return refused(`${input.setting} is ${range ? `a${range.whole ? ' whole' : ''} number from ${range.min} to ${range.max}` : 'a number'}, not "${value}"`);
      }
      next = number;
    } else {
      const text = value.trim();
      const words = limit && 'oneOf' in limit ? limit.oneOf : undefined;
      if (words && !words.includes(text)) {
        return refused(`${input.setting} is one of ${words.join(', ')}, not "${value}"`);
      }
      // (what knowledge upkeep runs on: an AI tool, and a model; "usual" for Relay's own choice)
      // (a model tier's pool is emptied only by "none": "usual" is no pool, and the shipped pools are not a word)
      const isPool = (Object.values(TIER_POOL_KEYS) as string[]).includes(key);
      if (!words && (isPool ? /^none$/i : /^(usual|default|none)$/i).test(text)) {
        next = '';
      } else if (isPool) {
        // (a model tier's pool: an ordered list, each an AI tool that is set up and a model)
        const entries = parseTierPool(text);
        const problem = entries.find((entry) => !entry.includes('/')) ? `each of ${input.setting} is an AI tool and a model, as "Claude Code/haiku", not "${entries.find((entry) => !entry.includes('/'))}"` : fallbacksProblem(entries, settings.runners?.());
        if (problem) {
          return refused(problem);
        }
        next = entries.join(', ');
      } else {
        const problem = words ? null : fallbacksProblem([text], settings.runners?.());
        if (problem) {
          return refused(problem);
        }
        next = text;
      }
    }
    if (key === 'merge.pullRequests' && next === true) {
      const cannot = await runtime.request('pullRequests.cannot', { project: root });
      const problem = cannot.ok ? cannot.value.problem : 'Relay could not check whether pull requests can be opened';
      if (problem) {
        return refused(problem);
      }
    }
    await settings.write(key, next);
    return said1({ kind: 'setting', label: SETTING_LABELS[key], value: typeof next === 'boolean' ? (next ? 'on' : 'off') : next === '' ? ((Object.values(TIER_POOL_KEYS) as string[]).includes(key) ? 'an empty pool' : 'Relay\'s usual choice') : String(next) });
  }
  // An agent's own settings for this project, over the shared agent's
  if (setting === 'model' || setting === 'fallbacks') {
    // (an agent runs on its tier's pool alone: the owner, 2026-12-04)
    return refused(`an agent has no ${setting} of its own: it runs on its model tier. Change the tier's pool (modelTiers.fast, modelTiers.standard or modelTiers.deep), or the agent's tier with agent_save`);
  }
  if (setting !== 'access') {
    return refused(`there is no setting "${input.setting}"`);
  }
  const agent = input.agent?.trim();
  if (!agent) {
    return refused(`say which agent's ${setting} to set (agent)`);
  }
  if (!settings.team) {
    return refused('agents cannot be changed from a chat here');
  }
  const text = value.trim().toLowerCase().replace(/\s+/g, '-');
  if (!['read-only', 'auto', 'asks'].includes(text)) {
    return refused(`access is one of read-only, auto or asks, not "${value}"`);
  }
  const read = settings.team.read(agent, 'shared');
  if (read.problem !== null) {
    return refused(read.problem);
  }
  if (!read.edit.exists) {
    return refused(`There is no agent called ${agent}.`);
  }
  const saved = settings.team.save({ name: agent, scope: 'shared', values: { ...read.edit.own, [setting]: text }, instructions: read.edit.instructions });
  if (saved.problem) {
    return refused(saved.problem);
  }
  return said1({ kind: 'setting', label: setting, value: text, agent });
}

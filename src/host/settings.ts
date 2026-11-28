import { DEFAULTS, readSettings, type SettingKey, type SettingValue } from '../shared/settings';
import { relaySetting } from '../utils/Workspace';

export { DEFAULTS };

/** A setting as the user has it (VS Code's settings in the extension, Relay's own files in the app), or its default. */
export function setting<K extends SettingKey>(key: K): SettingValue<K> {
  return (relaySetting(key) ?? DEFAULTS[key]) as SettingValue<K>;
}

/** The settings Relay reads, each in its one form: the rules are in src/shared/settings.ts. */
export const settings = readSettings((key) => relaySetting(key));

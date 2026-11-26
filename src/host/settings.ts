import * as vscode from 'vscode';
import { DEFAULTS, readSettings, type SettingKey, type SettingValue } from '../shared/settings';

export { DEFAULTS };

/** A setting as the user has it in VS Code, or its default. */
export function setting<K extends SettingKey>(key: K): SettingValue<K> {
  return (vscode.workspace.getConfiguration('relay').get(key) ?? DEFAULTS[key]) as SettingValue<K>;
}

/** The settings Relay reads, each in its one form: the rules are in src/shared/settings.ts. */
export const settings = readSettings((key) => vscode.workspace.getConfiguration('relay').get(key));

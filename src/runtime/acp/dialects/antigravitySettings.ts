import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Where Antigravity keeps the owner's own settings. Relay only reads it, never writes it. */
export const ANTIGRAVITY_SETTINGS = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');

/**
 * Antigravity's `toolPermission`, as its settings file says it now: `always-proceed`, `request-review` (its own
 * default) or `strict`. Read each time an Antigravity chat starts; a file that is missing or unreadable, or says
 * nothing, means the default.
 */
export function antigravityToolPermission(file = ANTIGRAVITY_SETTINGS): string {
  try {
    const said = (JSON.parse(fs.readFileSync(file, 'utf8')) as { toolPermission?: unknown }).toolPermission;
    return typeof said === 'string' && said ? said : 'request-review';
  } catch {
    return 'request-review';
  }
}

/**
 * Whether Relay can hold an Antigravity chat to read only: only when it asks Relay before acting. Measured with
 * agy 1.5.20 on 2026-11-30 (a scripted client, temporary folders and a temporary copy of the settings):
 * - `always-proceed`: no permission request at all, in any mode; it wrote with the shell and its editing tool, and
 *   outside its folder.
 * - `request-review`: a request before every shell command (`ls` too, and a write outside its folder), every file
 *   edit, a read outside its folder, and every MCP tool; none for a read inside its folder or a web search. Refused,
 *   the tool call fails and nothing is written.
 * - `strict`: the same, and a request for a read inside its folder too.
 */
export const antigravityHoldsReadOnly = (permission: string): boolean => permission !== 'always-proceed';

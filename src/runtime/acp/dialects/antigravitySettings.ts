import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Where Antigravity keeps the owner's own settings. Relay only reads it, never writes it. */
export const ANTIGRAVITY_SETTINGS = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');

/**
 * Subdirectory under `~/.gemini/antigravity-cli` that Relay keeps at `request-review` for read-only and ask chats.
 * Passed to `agy acp --cli_dir_name relay-read-only` so Antigravity asks Relay before every edit and shell command
 * while leaving the owner's own `settings.json` (e.g. `always-proceed` for interactive CLI use) untouched, and sharing
 * their existing sign-in and conversations. Verified empirically with agy 1.5.21 on 2026-12-01.
 */
export const ANTIGRAVITY_READ_ONLY_CLI_DIR = 'relay-read-only';

const READ_ONLY_SETTINGS_JSON = '{"toolPermission":"request-review"}\n';

export function antigravityReadOnlySettingsPath(file = ANTIGRAVITY_SETTINGS): string {
  return path.join(path.dirname(file), ANTIGRAVITY_READ_ONLY_CLI_DIR, 'settings.json');
}

/** Whether this launch command is `agy acp` without a `--cli_dir_name` of its own, so Relay can isolate its settings. */
export function canIsolateAntigravityReadOnly(launch: { command: string; args: readonly string[] } | undefined): boolean {
  if (!launch) {
    return false;
  }
  const isAgy = /(^|[/\\])agy(\.exe)?$/i.test(launch.command.trim());
  if (!isAgy || !launch.args.includes('acp')) {
    return false;
  }
  return !launch.args.some((arg) => arg === '--cli_dir_name' || arg.startsWith('--cli_dir_name='));
}

/**
 * Ensures the isolated `relay-read-only/settings.json` exists and holds only `{"toolPermission":"request-review"}`.
 * Never touches the owner's own `settings.json`. Returns true when ready, false if the directory cannot be written.
 */
export function ensureAntigravityReadOnlySettings(file = ANTIGRAVITY_SETTINGS): boolean {
  const target = antigravityReadOnlySettingsPath(file);
  try {
    if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === READ_ONLY_SETTINGS_JSON) {
      return true;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, READ_ONLY_SETTINGS_JSON, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Adds `--cli_dir_name relay-read-only` to an `agy acp` launch when isolation is available. */
export function isolateAntigravityReadOnly<T extends { command: string; args: string[] }>(launch: T, file = ANTIGRAVITY_SETTINGS): T {
  if (!canIsolateAntigravityReadOnly(launch) || !ensureAntigravityReadOnlySettings(file)) {
    return launch;
  }
  return { ...launch, args: [...launch.args, '--cli_dir_name', ANTIGRAVITY_READ_ONLY_CLI_DIR] };
}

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

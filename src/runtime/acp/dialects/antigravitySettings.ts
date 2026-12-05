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

/** Top-level key Relay manages in `~/.gemini/config/hooks.json` (preserving all other user hooks untouched). */
export const ANTIGRAVITY_HOOK_KEY = 'relay-read-only';

/** Env var set ONLY on Relay-launched read-only Antigravity sessions so the hook is a <2ms no-op everywhere else. */
export const ANTIGRAVITY_READ_ONLY_ENV = 'RELAY_READ_ONLY';

const READ_ONLY_SETTINGS_JSON = '{"toolPermission":"request-review"}\n';

const PRE_TOOL_MATCHER = 'write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|delete_file|move_file';

/**
 * Self-contained Node script executed by Antigravity's `PreToolUse` hook ONLY when `RELAY_READ_ONLY=1`.
 * Denying disallowed edits in `PreToolUse` returns the reason cleanly to the model INSIDE the same turn
 * instead of triggering Antigravity's ACP `reject_once` silent turn abort. Relay's ACP `decide('read', ...)` check
 * remains active behind this hook as defense-in-depth.
 */
export const PRE_TOOL_GUARD_SCRIPT = `'use strict';
if (process.env.RELAY_READ_ONLY !== '1') {
  process.exit(0);
}

const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'delete_file',
  'move_file',
]);

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    const payload = JSON.parse(raw || '{}');
    const call = payload && payload.toolCall ? payload.toolCall : {};
    const name = String(call.name || '').toLowerCase();
    if (WRITE_TOOLS.has(name)) {
      process.stdout.write(JSON.stringify({
        decision: 'deny',
        reason: "This Relay chat is read-only and may not edit or write files. Use read_file to inspect files, or Relay's MCP tools (run_recipe_save, build_recipe_save, topic_save, topic_write, slice_save) to save changes.",
      }));
      return;
    }
    // Exit cleanly with empty stdout to defer to normal permission policy (Antigravity treats "{}" without a decision as deny).
  } catch {
    // Exit cleanly with empty stdout on unexpected input.
  }
});
`;

export function antigravityReadOnlySettingsPath(file = ANTIGRAVITY_SETTINGS): string {
  return path.join(path.dirname(file), ANTIGRAVITY_READ_ONLY_CLI_DIR, 'settings.json');
}

export function antigravityReadOnlyGuardPath(file = ANTIGRAVITY_SETTINGS): string {
  return path.join(path.dirname(file), ANTIGRAVITY_READ_ONLY_CLI_DIR, 'pre-tool-guard.js');
}

/** Resolves Antigravity's global `hooks.json` (`~/.gemini/config/hooks.json`) when using the standard `.gemini/antigravity-cli` layout. */
export function antigravityHooksPath(file = ANTIGRAVITY_SETTINGS): string | null {
  const cliDir = path.dirname(file);
  if (path.basename(cliDir) !== 'antigravity-cli') {
    return null;
  }
  return path.join(path.dirname(cliDir), 'config', 'hooks.json');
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

/**
 * Ensures `relay-read-only/pre-tool-guard.js` exists and merges Relay's `"relay-read-only"` PreToolUse hook entry
 * into `~/.gemini/config/hooks.json` (preserving any user hooks untouched). The hook is gated by `RELAY_READ_ONLY=1`
 * so non-read-only / interactive `agy` sessions exit in <2ms with `{}`.
 */
export function ensureAntigravityReadOnlyHook(file = ANTIGRAVITY_SETTINGS, explicitHooksPath?: string): boolean {
  const hooksFile = explicitHooksPath ?? antigravityHooksPath(file);
  if (!hooksFile) {
    return false;
  }
  const guardPath = antigravityReadOnlyGuardPath(file);
  try {
    fs.mkdirSync(path.dirname(guardPath), { recursive: true });
    if (!fs.existsSync(guardPath) || fs.readFileSync(guardPath, 'utf8') !== PRE_TOOL_GUARD_SCRIPT) {
      fs.writeFileSync(guardPath, PRE_TOOL_GUARD_SCRIPT, { mode: 0o700 });
    }
    const safeGuard = guardPath.replace(/'/g, "'\\''");
    // Empty stdout + exit 0 defers cleanly to Antigravity's normal permission policy (note: "{}" without decision is treated as deny!).
    const hookCommand = `if [ "$${ANTIGRAVITY_READ_ONLY_ENV}" != "1" ]; then exit 0; fi; exec node '${safeGuard}'`;
    const entry = {
      PreToolUse: [
        {
          matcher: PRE_TOOL_MATCHER,
          hooks: [
            {
              type: 'command',
              command: hookCommand,
              timeout: 5,
            },
          ],
        },
      ],
    };
    let existing: Record<string, unknown> = {};
    if (fs.existsSync(hooksFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(hooksFile, 'utf8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          existing = parsed as Record<string, unknown>;
        }
      } catch {
        // Don't overwrite a corrupt user hooks.json blindly; skip hook registration and rely on ACP guard.
        return false;
      }
    }
    const next = { ...existing, [ANTIGRAVITY_HOOK_KEY]: entry };
    const serialized = `${JSON.stringify(next, null, 2)}\n`;
    if (fs.existsSync(hooksFile) && fs.readFileSync(hooksFile, 'utf8') === serialized) {
      return true;
    }
    fs.mkdirSync(path.dirname(hooksFile), { recursive: true });
    fs.writeFileSync(hooksFile, serialized, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/**
 * If Relay previously registered `relay-read-only` in `~/.gemini/config/hooks.json`, ensures both `hooks.json`
 * and `pre-tool-guard.js` are upgraded to the current version before launching any Antigravity session (including
 * writable Coder sessions) so a stale hook from an older Relay version can never block builds.
 */
export function upgradeAntigravityReadOnlyHookIfPresent(file = ANTIGRAVITY_SETTINGS, explicitHooksPath?: string): void {
  const hooksFile = explicitHooksPath ?? antigravityHooksPath(file);
  if (!hooksFile || !fs.existsSync(hooksFile)) {
    return;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(hooksFile, 'utf8')) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && ANTIGRAVITY_HOOK_KEY in parsed) {
      ensureAntigravityReadOnlyHook(file, explicitHooksPath);
    }
  } catch {
    // ignore unreadable hooks.json
  }
}

/**
 * Adds `--cli_dir_name relay-read-only` to an `agy acp` launch when isolation is available.
 * When `readOnly` is true, also registers the `PreToolUse` guard hook and sets `RELAY_READ_ONLY=1` so disallowed
 * commands/edits are returned cleanly as in-turn tool errors instead of silently aborting the reply.
 */
export function isolateAntigravityReadOnly<T extends { command: string; args: string[]; env?: Record<string, string> }>(
  launch: T,
  file = ANTIGRAVITY_SETTINGS,
  options?: { readOnly?: boolean; hooksPath?: string },
): T & { env?: Record<string, string> } {
  if (!canIsolateAntigravityReadOnly(launch) || !ensureAntigravityReadOnlySettings(file)) {
    return launch;
  }
  const args = [...launch.args, '--cli_dir_name', ANTIGRAVITY_READ_ONLY_CLI_DIR];
  if (options?.readOnly) {
    ensureAntigravityReadOnlyHook(file, options.hooksPath);
    return { ...launch, args, env: { ...(launch.env ?? {}), [ANTIGRAVITY_READ_ONLY_ENV]: '1' } };
  }
  return { ...launch, args };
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

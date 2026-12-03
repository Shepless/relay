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

const PRE_TOOL_MATCHER = 'run_command|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|delete_file|move_file';

/**
 * Self-contained Node script executed by Antigravity's `PreToolUse` hook ONLY when `RELAY_READ_ONLY=1`.
 * Denying disallowed edits/commands in `PreToolUse` returns the reason cleanly to the model INSIDE the same turn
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

const READERS = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'wc', 'find', 'pwd', 'echo', 'printf', 'which', 'whereis', 'file', 'stat', 'du', 'df', 'tree',
  'sort', 'uniq', 'cut', 'tr', 'nl', 'diff', 'cmp', 'comm', 'jq', 'sed', 'date', 'cd', 'test', '[', 'true', 'false', 'basename', 'dirname', 'realpath', 'readlink',
  'md5', 'md5sum', 'shasum', 'sha256sum', 'xxd', 'hexdump', 'od', 'strings', 'ps', 'whoami', 'uname', 'id', 'hostname', 'type', 'column', 'fold', 'rev', 'seq', 'sleep', 'lsof',
  'read',
]);
const WRITING_FLAGS = {
  find: /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/,
  sed: /^(-i.*|--in-place.*|-[a-zA-Z]*i[a-zA-Z]*)$/,
  sort: /^(-o.*|--output.*)$/,
  tree: /^-o$/,
};
const GIT_READS = new Set(['log', 'status', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'grep', 'describe', 'shortlog', 'cat-file', 'rev-list', 'merge-base', 'reflog', 'whatchanged', 'name-rev', 'for-each-ref', 'show-ref', 'var', 'help', 'version']);
const DOCKER_READS = new Set(['ps', 'logs', 'inspect', 'images', 'version', 'info', 'stats', 'top', 'port']);
const LEADING = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', 'time']);
const CLOSING = new Set(['done', 'fi']);

const harmless = (r) => r.op !== '<>' && (r.target === '/dev/null' || (r.op.endsWith('&') && /^(\\d|-)$/.test(r.target)));

function commandsOf(line) {
  const out = [];
  let words = [];
  let redirects = [];
  let word = '';
  let quote = null;
  let input = null;
  const endWord = () => {
    if (word && input) {
      if (input === '<>') redirects.push({ op: '<>', target: word });
      input = null;
    } else if (word) {
      words.push(word);
    }
    word = '';
  };
  const endCommand = () => {
    endWord();
    if (words.length || redirects.length) out.push({ words, redirects });
    words = [];
    redirects = [];
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (ch === '\`' || (ch === '$' && line[i + 1] === '(')) return null;
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\\\' && i + 1 < line.length) word += line[++i];
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '\\\\' && i + 1 < line.length) { word += line[++i]; continue; }
    if (ch === '<' && (line[i + 1] === '(' || line[i + 1] === '<')) return null;
    if (ch === '<') {
      endWord();
      if (input) return null;
      const writes = line[i + 1] === '>';
      if (writes || line[i + 1] === '&') i++;
      input = writes ? '<>' : '<';
      continue;
    }
    if (input && !word && /[>;|&\\n(){}]/.test(ch)) return null;
    if (ch === '>' || (ch === '&' && line[i + 1] === '>')) {
      let said = /^\\d$/.test(word) ? word : '';
      if (said) word = '';
      endWord();
      if (ch === '&') { said += '&'; i++; }
      said += '>';
      if (line[i + 1] === '>') { said += '>'; i++; }
      if (line[i + 1] === '&') { said += '&'; i++; }
      while (line[i + 1] === ' ') i++;
      let target = '';
      while (i + 1 < line.length && !/[\\s;&|]/.test(line[i + 1])) target += line[++i];
      redirects.push({ op: said, target });
      continue;
    }
    if (/[;|&\\n(){}]/.test(ch)) { endCommand(); continue; }
    if (/\\s/.test(ch)) { endWord(); continue; }
    word += ch;
  }
  if (quote) return null;
  endCommand();
  return input ? null : out;
}

function readsOnly(line) {
  const commands = commandsOf(String(line || '').trim());
  if (!commands || !commands.length) return false;
  return commands.every(({ words: said, redirects }) => {
    if (!redirects.every(harmless)) return false;
    const start = said.findIndex((w) => !LEADING.has(w));
    const words = start < 0 ? [] : said.slice(start);
    if (!words.length || (words.length === 1 && CLOSING.has(words[0]))) return true;
    if (words[0] === 'for') return /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[1] || '') && (words.length === 2 || words[2] === 'in');
    if (words.every((w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w))) return true;
    const rest = words.slice(words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)));
    const [first, ...args] = rest;
    const name = first.replace(/^.*\\//, '');
    if (name === 'git') {
      let subIndex = -1;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (!arg.startsWith('-')) { subIndex = i; break; }
        if (/^(-c|--config-env|--exec-path|--git-dir)(=|$)/.test(arg) || arg.startsWith('-c')) return false;
        if (arg === '-C' || arg === '--work-tree' || arg === '--namespace' || arg === '--super-prefix') i += 1;
      }
      const sub = subIndex < 0 ? undefined : args[subIndex];
      const after = subIndex < 0 ? [] : args.slice(subIndex + 1);
      if ((sub === 'diff' || sub === 'log' || sub === 'show') && after.some((a) => /^(-o|--output(=|$))/.test(a))) return false;
      if (sub === 'branch' || sub === 'tag' || sub === 'remote' || sub === 'stash' || sub === 'worktree' || sub === 'config') {
        return sub === 'stash' || sub === 'worktree'
          ? after[0] === 'list'
          : sub === 'config'
            ? after.some((a) => /^--(get|get-all|list|get-regexp)$|^-l$/.test(a))
            : after.every((a) => /^-(a|r|l|v|vv|-list|-all|-verbose|-remotes|-show-current|-contains|-merged|-no-merged)$/.test(a));
      }
      return !!sub && GIT_READS.has(sub);
    }
    if (name === 'docker') {
      const sub = args.find((a) => !a.startsWith('-'));
      return !!sub && (DOCKER_READS.has(sub) || (sub === 'compose' && ['ps', 'logs', 'config', 'ls', 'images', 'top'].includes(args[args.indexOf(sub) + 1] || '')));
    }
    if (name === 'sqlite3') {
      const ro = args.includes('-readonly') || args.some((a) => /mode=ro\\b/.test(a));
      if (!ro) return false;
      if (args.some((a) => /^--?(cmd|init)(=|$)/.test(a) || /\\n\\s*\\./.test(a))) return false;
      const pos = args.filter((a) => !a.startsWith('-'));
      if (pos[0] && /^\\s*\\.[A-Za-z]/.test(pos[0]) && !/[\\\\/]/.test(pos[0])) return false;
      if (pos.slice(1).some((a) => /^\\s*\\./.test(a))) return false;
      return true;
    }
    if (!READERS.has(name)) return false;
    if (name === 'sed' && args.some((a) => /(^|[;}\\n])\\s*[wW](\\s+\\S|$)|\\/[gpiIme0-9]*w(\\s+\\S|$)/.test(a))) return false;
    const writing = WRITING_FLAGS[name];
    return !writing || !args.some((a) => writing.test(a));
  });
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    const payload = JSON.parse(raw || '{}');
    const call = payload && payload.toolCall ? payload.toolCall : {};
    const name = String(call.name || '').toLowerCase();
    const args = call.args && typeof call.args === 'object' ? call.args : {};
    if (WRITE_TOOLS.has(name)) {
      process.stdout.write(JSON.stringify({
        decision: 'deny',
        reason: "This Relay chat is read-only and may not edit or write files. Use read_file to inspect files, or Relay's MCP tools (run_recipe_save, build_recipe_save, topic_save, topic_write, slice_save) to save changes.",
      }));
      return;
    }
    if (name === 'run_command') {
      const cmd = String(args.CommandLine || args.command || args.cmd || '');
      if (!readsOnly(cmd)) {
        process.stdout.write(JSON.stringify({
          decision: 'deny',
          reason: "This Relay chat is read-only: Relay blocked that shell command. Do not run node -e, python, subshells, or mutating commands. Use your built-in read_file tool to inspect files, or a plain read command (ls, cat, head, grep, git status), or Relay's MCP tools.",
        }));
        return;
      }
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

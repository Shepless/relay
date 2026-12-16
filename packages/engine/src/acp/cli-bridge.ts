// A session given Relay's tools as a command instead of an MCP server: a private temp directory holding the session's
// credentials (`session.json`, owner-only, so the token never rides argv or the environment) and a `relay-tool` shim that
// runs relay-mcp's CLI mode, and the short guide the agent is told once about calling it.
import { chmodSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { ToolListing } from '../tools/server';
import { makeSessionDir } from './runtime-dir';

/** What a session is given to call Relay's tools by command: the directory to remove at the end, and the environment to start the runner with. */
export interface CliBridge {
  readonly dir: string;
  readonly env: Readonly<Record<string, string>>;
}

const SHIM = 'relay-tool';
const SESSION_FILE = 'session.json';
/** The most of a tool's description the guide repeats: `relay-tool schema <name>` has the whole of it. */
const DESCRIPTION_CHARS = 140;

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Writes the bridge into a new `0700` directory: `session.json` (`0600`) for `url` and `token`, and the `0700` `relay-tool`
 * shim that runs `mcpCommand` (relay-mcp) with its arguments, inside `runtimeRoot` (`makeSessionDir`). `env` is the runner's environment with the directory first on `PATH`.
 */
export function writeCliBridge(
  mcpCommand: readonly string[], url: string, token: string, env: Readonly<Record<string, string>> = {}, path = process.env.PATH ?? '', runtimeRoot?: string,
): CliBridge {
  const dir = makeSessionDir(runtimeRoot, 'relay-tool-');
  const session = join(dir, SESSION_FILE);
  writeFileSync(session, JSON.stringify({ url, token }), { mode: 0o600 });
  const shim = join(dir, SHIM);
  writeFileSync(shim, `#!/bin/sh\nexec ${mcpCommand.map(shellQuote).join(' ')} "$@"\n`, { mode: 0o700 });
  chmodSync(shim, 0o700); // the umask may have narrowed the mode, never widened it: this is explicit all the same
  return { dir, env: { ...env, PATH: [dir, env.PATH ?? path].filter((folder) => folder !== '').join(delimiter), RELAY_TOOL_SESSION: session } };
}

const firstLine = (description: string): string => {
  const line = description.trim().split('\n', 1)[0] ?? '';
  return line.length > DESCRIPTION_CHARS ? `${line.slice(0, DESCRIPTION_CHARS - 1)}…` : line;
};

/** What the agent is told, once, about Relay's tools: the session's instructions, the tools it may call, and how to call them by command. */
export function cliToolGuide(instructions: string | null, tools: readonly ToolListing[]): string {
  const lines = tools.map((tool) => `- ${tool.name}: ${firstLine(tool.description)}`);
  return [
    '# Relay tools (command line)',
    'Relay\'s tools are not an MCP server in this session. Call them directly from your shell with the `relay-tool` command (already on your PATH), never through MCP or a tool-search tool:',
    '- `relay-tool list`: the tools you may call, as JSON.',
    '- `relay-tool schema <name>`: one tool\'s full description and input schema.',
    '- `relay-tool call <name> \'<json>\'`: call a tool with a JSON object of arguments (none is `{}`; `-` reads them from stdin). It prints the result as JSON, or the reason it was refused on stderr with exit code 1.',
    ...(instructions ? ['', instructions] : []),
    '',
    'Tools you may call:',
    ...lines,
  ].join('\n');
}

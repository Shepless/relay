// The `relay-tool` command: relay-mcp's `list`, `schema <name>` and `call <name> [json|-]` subcommands, for a runner given
// Relay's tools as a command instead of an MCP server. It reaches the same ToolServer with the same token, so a session
// sees and may call exactly the tools its MCP bridge would. JSON goes to stdout (exit 0); a reason goes to stderr (exit 1).
import { readFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { httpToolClient, type ToolClient } from './bridge';
import { MAX_BODY_BYTES, TOO_LARGE } from './http';

/** Where `relay-tool` finds the session it acts for, and where it reads and writes. */
export interface CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin: Readable;
  readonly write: (stream: 'stdout' | 'stderr', text: string) => void;
}

const USAGE = 'usage: relay-tool list | schema <name> | call <name> [json | -]   ("-" reads the JSON arguments from stdin)';

/** A failure worded for the agent running the command. */
class CliFailure extends Error {}

interface Credentials {
  readonly url: string;
  readonly token: string;
}

/** The session file's `url` and `token`, or why it cannot be used. */
async function credentialsFromFile(path: string): Promise<Credentials> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new CliFailure(`relay-tool cannot read its session file ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { url, token } = (parsed ?? {}) as { url?: unknown; token?: unknown };
  if (typeof url !== 'string' || typeof token !== 'string' || url === '' || token === '') throw new CliFailure(`relay-tool's session file ${path} has no url and token`);
  return { url, token };
}

/** The session from `RELAY_TOOL_SESSION` (a JSON file, so the token is never in the environment), else `RELAY_TOOL_URL` and `RELAY_TOOL_TOKEN`. */
async function credentialsFrom(env: CliIo['env']): Promise<Credentials> {
  if (env.RELAY_TOOL_SESSION) return credentialsFromFile(env.RELAY_TOOL_SESSION);
  const { RELAY_TOOL_URL: url, RELAY_TOOL_TOKEN: token } = env;
  if (!url || !token) throw new CliFailure('relay-tool needs RELAY_TOOL_SESSION, or RELAY_TOOL_URL and RELAY_TOOL_TOKEN');
  return { url, token };
}

async function readStdin(stdin: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += part.length;
    if (size > MAX_BODY_BYTES) throw new CliFailure(`relay-tool: ${TOO_LARGE}`);
    chunks.push(part);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The JSON arguments of a call: none is `{}`, `-` is stdin, anything else is the argument itself; it must be a JSON object. */
async function argumentsOf(given: string | undefined, stdin: Readable): Promise<Record<string, unknown>> {
  const raw = given === '-' ? await readStdin(stdin) : given;
  if (raw === undefined || raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliFailure(`relay-tool: the arguments are not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new CliFailure('relay-tool: the arguments must be a JSON object');
  return parsed as Record<string, unknown>;
}

async function schemaOf(client: ToolClient, name: string | undefined): Promise<unknown> {
  if (!name) throw new CliFailure(USAGE);
  const tool = (await client.list()).find((listing) => listing.name === name);
  if (!tool) throw new CliFailure(`relay-tool: no tool ${name} is available to this session; run "relay-tool list"`);
  return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
}

async function callOf(client: ToolClient, name: string | undefined, given: string | undefined, io: CliIo): Promise<unknown> {
  if (!name) throw new CliFailure(USAGE);
  const args = await argumentsOf(given, io.stdin);
  // measured as it is posted, so what is let through here is never refused by the listener
  if (Buffer.byteLength(JSON.stringify({ name, arguments: args })) > MAX_BODY_BYTES) throw new CliFailure(`relay-tool: ${TOO_LARGE}`);
  const outcome = await client.call(name, args, new AbortController().signal);
  if (!outcome.ok) throw new CliFailure(outcome.error);
  return outcome.value ?? null;
}

/**
 * Runs one `relay-tool` command (`args` after the program) and returns its exit code. `client` replaces the HTTP client
 * built from the session credentials (tests).
 */
export async function runToolCli(args: readonly string[], io: CliIo, client?: ToolClient): Promise<number> {
  const [command, name, given] = args;
  try {
    if (command !== 'list' && command !== 'schema' && command !== 'call') throw new CliFailure(USAGE);
    const tools = client ?? await (async () => {
      const { url, token } = await credentialsFrom(io.env);
      return httpToolClient(url, token);
    })();
    const result = command === 'list'
      ? (await tools.list()).map(({ name: tool, description }) => ({ name: tool, description }))
      : command === 'schema' ? await schemaOf(tools, name) : await callOf(tools, name, given, io);
    io.write('stdout', `${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    io.write('stderr', `${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

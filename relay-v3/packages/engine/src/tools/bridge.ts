// relay-mcp's whole job: speak MCP over stdio to one agent session and pass each tool listing and call to the engine's
// loopback ToolServer. It keeps no state, so a crashed bridge is simply started again by the runner.
import type { Readable, Writable } from 'node:stream';
import { JsonRpcPeer, methodNotFound } from '../acp/rpc';
import type { ToolListing, ToolOutcome } from './server';

/** How the bridge reaches the ToolServer. */
export interface ToolClient {
  list(): Promise<readonly ToolListing[]>;
  call(name: string, args: unknown): Promise<ToolOutcome>;
}

const PROTOCOL_VERSION = '2025-06-18';

/** A client of the ToolServer at `url`, authenticated as the session `token` was minted for. */
export function httpToolClient(url: string, token: string): ToolClient {
  const post = async (path: string, body: unknown): Promise<unknown> => {
    const response = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const answer = (await response.json()) as { error?: string };
    if (!response.ok) throw new Error(answer.error ?? `ToolServer answered ${response.status}`);
    return answer;
  };
  return {
    list: async () => ((await post('/list', {})) as { tools: ToolListing[] }).tools,
    call: async (name, args) => (await post('/call', { name, arguments: args })) as ToolOutcome,
  };
}

async function answer(client: ToolClient, method: string, params: unknown): Promise<unknown> {
  switch (method) {
    case 'initialize':
      return { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'relay-mcp', version: '3' } };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: (await client.list()).map(({ name, annotations }) => ({ name, inputSchema: { type: 'object' }, annotations })) };
    case 'tools/call': {
      const { name, arguments: args } = (params ?? {}) as { name?: unknown; arguments?: unknown };
      const outcome = await client.call(String(name), args);
      const text = outcome.ok ? JSON.stringify(outcome.value ?? null) : outcome.error;
      return { content: [{ type: 'text', text }], isError: !outcome.ok };
    }
    default:
      throw methodNotFound(method);
  }
}

/** Serves MCP on `input`/`output` until the input ends. */
export function runBridge(client: ToolClient, input: Readable, output: Writable): JsonRpcPeer {
  return new JsonRpcPeer(input, output, {
    request: (method, params) => answer(client, method, params),
    notification: () => undefined,
  });
}

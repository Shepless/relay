// relay-mcp's whole job: speak MCP over stdio to one agent session and pass each tool listing and call to the engine's
// loopback ToolServer. It keeps no state beyond the calls in flight, so a crashed bridge is simply started again by the runner.
import type { Readable, Writable } from 'node:stream';
import { JsonRpcPeer, methodNotFound, RpcError, type MessageId } from '../acp/rpc';
import { ENGINE_VERSION } from '../version';
import type { ToolListing, ToolOutcome } from './server';

/** How the bridge reaches the ToolServer. */
export interface ToolClient {
  /** The session's MCP `instructions`; throws a readable reason when the ToolServer cannot answer them. */
  instructions(): Promise<string>;
  /** Throws a readable reason when the ToolServer cannot list this session's tools. */
  list(): Promise<readonly ToolListing[]>;
  /** Never throws: a call the transport could not complete comes back refused, with a reason the agent can act on. */
  call(name: string, args: unknown, signal: AbortSignal): Promise<ToolOutcome>;
}

/** How long a request to the ToolServer may take before it is given up. */
interface Timeouts {
  readonly listMs: number;
  readonly callMs: number;
}

/** The newest MCP version Relay speaks: the one answered to a client asking for one Relay does not. */
const LATEST_PROTOCOL_VERSION = '2025-11-25';
const PROTOCOL_VERSIONS: readonly string[] = [LATEST_PROTOCOL_VERSION, '2025-06-18'];
const INVALID_PARAMS = -32602;
// A call may legitimately run long (tests_run waits for a test lease and then the project check), so it gets a wide bound.
const DEFAULT_TIMEOUTS: Timeouts = { listMs: 30_000, callMs: 30 * 60_000 };
const STALE_SESSION = 'This Relay tool session is no longer valid: the engine restarted or the session ended. '
  + 'Finish your turn with what you have; Relay starts the next one with fresh tools.';
const HTTP_UNAUTHORIZED = 401;

/** A request the ToolServer did not complete, its message worded for the agent reading it. */
class ToolServerFailure extends Error {}

/** Why fetch could not reach the ToolServer: undici hides the network error (ECONNREFUSED…) in `cause`. */
function unreachable(error: unknown): ToolServerFailure {
  const reason = error instanceof Error ? (error.cause instanceof Error ? error.cause : error).message : String(error);
  return new ToolServerFailure(`Relay's engine could not be reached (it may be restarting): ${reason}. Try again shortly.`);
}

/** A client of the ToolServer at `url`, authenticated as the session `token` was minted for. */
export function httpToolClient(url: string, token: string, timeouts: Timeouts = DEFAULT_TIMEOUTS): ToolClient {
  const post = async (path: string, body: unknown, limitMs: number, signal?: AbortSignal): Promise<unknown> => {
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(), limitMs);
    try {
      const response = await fetch(`${url}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timer.signal]) : timer.signal,
      });
      if (response.status === HTTP_UNAUTHORIZED) throw new ToolServerFailure(STALE_SESSION);
      // a refusal's body only adds its reason; an answer's body is the answer, so one that is not JSON fails the request
      const answer = (await (response.ok ? response.json() : response.json().catch(() => ({})))) as { error?: string };
      if (!response.ok) throw new ToolServerFailure(`Relay's ToolServer refused the request (HTTP ${response.status}): ${answer.error ?? 'no reason given'}`);
      return answer;
    } catch (error) {
      if (error instanceof ToolServerFailure) throw error;
      if (signal?.aborted) throw new ToolServerFailure('The call was cancelled by the client.');
      if (timer.signal.aborted) throw new ToolServerFailure(`Relay's ToolServer did not answer within ${limitMs / 1000}s; the call was given up.`);
      throw unreachable(error);
    } finally {
      clearTimeout(timeout);
    }
  };
  return {
    instructions: async () => ((await post('/info', {}, timeouts.listMs)) as { instructions: string }).instructions,
    list: async () => ((await post('/list', {}, timeouts.listMs)) as { tools: ToolListing[] }).tools,
    call: async (name, args, signal) => {
      try {
        return (await post('/call', { name, arguments: args }, timeouts.callMs, signal)) as ToolOutcome;
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

/** The version to answer `initialize` with: the client's own when Relay speaks it, else Relay's newest. */
function negotiate(params: unknown): string {
  const requested = (params as { protocolVersion?: unknown } | null)?.protocolVersion;
  return typeof requested === 'string' && PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
}

/**
 * The session's instructions, or why they could not be read: a failed `initialize` would leave the runner without any Relay
 * tools, while this way the agent reads the reason (a stale session, an engine restarting) and every later call says it again.
 */
async function instructionsOf(client: ToolClient): Promise<string> {
  try {
    return await client.instructions();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function callTool(client: ToolClient, params: unknown, signal: AbortSignal): Promise<unknown> {
  const { name, arguments: args } = (params ?? {}) as { name?: unknown; arguments?: unknown };
  if (typeof name !== 'string' || name === '') throw new RpcError(INVALID_PARAMS, 'tools/call needs a tool name');
  const outcome = await client.call(name, args, signal);
  if (!outcome.ok && outcome.unknownTool) throw new RpcError(INVALID_PARAMS, `Unknown tool: ${outcome.error}`);
  // structuredContent stays off: Codex drops the text content when it is present.
  const text = outcome.ok ? JSON.stringify(outcome.value ?? null) : outcome.error;
  return { content: [{ type: 'text', text }], isError: !outcome.ok };
}

/** Serves MCP on `input`/`output` until the input ends; `notifications/cancelled` aborts the named call in flight. */
export function runBridge(client: ToolClient, input: Readable, output: Writable): JsonRpcPeer {
  const inFlight = new Map<MessageId, AbortController>();
  const request = async (method: string, params: unknown, id: MessageId): Promise<unknown> => {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: negotiate(params),
          capabilities: { tools: {} },
          serverInfo: { name: 'relay-mcp', title: 'Relay MCP', version: ENGINE_VERSION },
          instructions: await instructionsOf(client),
        };
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: await client.list() };
      case 'tools/call': {
        const controller = new AbortController();
        inFlight.set(id, controller);
        try {
          return await callTool(client, params, controller.signal);
        } finally {
          inFlight.delete(id);
        }
      }
      default:
        throw methodNotFound(method);
    }
  };
  return new JsonRpcPeer(input, output, {
    request,
    notification: (method, params) => {
      if (method !== 'notifications/cancelled') return;
      const { requestId } = (params ?? {}) as { requestId?: unknown };
      if (typeof requestId === 'string' || typeof requestId === 'number') inFlight.get(requestId)?.abort();
    },
  });
}

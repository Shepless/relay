import { serverToEngine, type ServerToEngine } from '@relay-v3/contract';

/** What a browser may send on `/ws`: the subset of the engine-bound union that a client starts. */
export type ClientMessage = Extract<ServerToEngine, { type: 'rpc.call' | 'view.sub' | 'view.unsub' | 'stream.sub' | 'stream.unsub' }>;

const CLIENT_TYPES = new Set<string>(['rpc.call', 'view.sub', 'view.unsub', 'stream.sub', 'stream.unsub']);

/**
 * A browser message, checked against the contract. A project procedure's input names no project (its engine is the
 * project's own), so the browser's `rpc.call` names it beside the call: `{ type, callId, projectId?, call }`.
 */
export function parseClient(text: string): { message: ClientMessage; projectId: string | undefined } {
  const raw: unknown = JSON.parse(text);
  let projectId: unknown;
  let rest = raw;
  if (typeof raw === 'object' && raw !== null && 'projectId' in raw && (raw as { type?: unknown }).type === 'rpc.call') {
    ({ projectId, ...rest } = raw as { projectId: unknown });
    if (typeof projectId !== 'string' || projectId === '') throw new Error('projectId must name a project');
  }
  const parsed = serverToEngine.parse(rest);
  if (!CLIENT_TYPES.has(parsed.type)) throw new Error(`${parsed.type} is not a client message`);
  return { message: parsed as ClientMessage, projectId: projectId as string | undefined };
}

export function safeJson(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

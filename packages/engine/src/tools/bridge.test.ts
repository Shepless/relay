import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { ALWAYS_LOAD_META, mcpInstructions } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { JsonRpcPeer } from '../acp/rpc';
import { serveLoopback, ToolServer } from '../index';
import { ENGINE_VERSION } from '../version';
import { httpToolClient, runBridge, type ToolClient } from './bridge';

/** An MCP client speaking to a fresh bridge over `client`; its requests are numbered from 1. */
function connect(client: ToolClient): JsonRpcPeer {
  const toBridge = new PassThrough();
  const fromBridge = new PassThrough();
  runBridge(client, toBridge, fromBridge);
  return new JsonRpcPeer(fromBridge, toBridge, { request: () => null, notification: () => undefined });
}

/** A ToolServer stand-in that takes each request and never answers. */
async function silentToolServer(): Promise<{ url: string; server: Server; close(): Promise<void> }> {
  const server = createServer(() => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    server,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

test('relay-mcp negotiates the protocol, passes calls to the loopback ToolServer under its session token, and words refusals for the agent', async () => {
  const tools = new ToolServer({ knowledge_read: () => ({ text: '# v3' }), task_done: () => 'ticked', worker_read: () => 'read' });
  const listening = await serveLoopback(tools);
  const token = tools.grant({ role: 'worker', sessionId: 'w', dispatchId: null });
  const agent = connect(httpToolClient(listening.url, token));
  try {
    expect(await agent.request('initialize', { protocolVersion: '2025-06-18' })).toEqual({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'relay-mcp', title: 'Relay MCP', version: ENGINE_VERSION },
      instructions: mcpInstructions({ role: 'worker' }),
    });
    expect(await agent.request('initialize', { protocolVersion: '2024-11-05' })).toMatchObject({ protocolVersion: '2025-11-25' });
    expect(await agent.request('initialize', {})).toMatchObject({ protocolVersion: '2025-11-25' });

    // only the worker's core tool carries the eager-load hint
    const listed = (await agent.request('tools/list', {})) as { tools: { name: string; _meta?: unknown }[] };
    expect(listed.tools.map(({ name, _meta }) => [name, _meta])).toEqual([['knowledge_read', undefined], ['task_done', ALWAYS_LOAD_META]]);
    expect(await agent.request('tools/call', { name: 'knowledge_read', arguments: { action: 'pack', pack: 'v3' } }))
      .toEqual({ content: [{ type: 'text', text: '{"text":"# v3"}' }], isError: false });
    expect(await agent.request('tools/call', { name: 'knowledge_read', arguments: { action: 'pack', pack: 3 } })).toMatchObject({ isError: true });
    // a name the session is not offered, or no name at all, is invalid params, never a run of the tool
    await expect(agent.request('tools/call', { name: 'worker_read', arguments: {} })).rejects.toMatchObject({ code: -32602 });
    await expect(agent.request('tools/call', { name: 'shell', arguments: {} })).rejects.toMatchObject({ code: -32602 });
    await expect(agent.request('tools/call', { arguments: {} })).rejects.toMatchObject({ code: -32602 });

    // an engine restart leaves the runner holding a token the ToolServer no longer knows
    tools.revoke(token);
    expect(await agent.request('tools/call', { name: 'knowledge_read', arguments: { action: 'pack', pack: 'v3' } }))
      .toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/no longer valid: the engine restarted/) }] });
    await expect(agent.request('tools/list', {})).rejects.toThrow(/no longer valid/);
    // initialize still answers, so the runner keeps its Relay tools and the agent reads why they fail
    expect(await agent.request('initialize', {})).toMatchObject({ instructions: expect.stringMatching(/no longer valid/) });
  } finally {
    await listening.close();
  }
});

test('a cancelled or overdue call aborts its loopback request and answers a readable tool error, as does an unreachable engine', async () => {
  const silent = await silentToolServer();
  try {
    const agent = connect(httpToolClient(silent.url, 'token'));
    const arrived = once(silent.server, 'request') as Promise<[IncomingMessage]>;
    const cancelled = agent.request('tools/call', { name: 'knowledge_read', arguments: {} });
    const [request] = await arrived;
    agent.notify('notifications/cancelled', { requestId: 1, reason: 'the user stopped it' });
    await once(request.socket, 'close');
    expect(await cancelled).toEqual({ content: [{ type: 'text', text: 'The call was cancelled by the client.' }], isError: true });

    const impatient = connect(httpToolClient(silent.url, 'token', { listMs: 1, callMs: 1 }));
    expect(await impatient.request('tools/call', { name: 'knowledge_read', arguments: {} }))
      .toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/did not answer within/) }] });
  } finally {
    await silent.close();
  }
  expect(await connect(httpToolClient(silent.url, 'token')).request('tools/call', { name: 'knowledge_read', arguments: {} }))
    .toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/engine could not be reached \(it may be restarting\)/) }] });
});

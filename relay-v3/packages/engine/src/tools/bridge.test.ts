import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { JsonRpcPeer } from '../acp/rpc';
import { serveLoopback, ToolServer } from '../index';
import { httpToolClient, runBridge } from './bridge';

test('relay-mcp passes an agent\'s MCP calls to the loopback ToolServer under its session token, which still denies by default', async () => {
  const tools = new ToolServer({ knowledge_get: () => ({ text: '# v3' }) });
  const listening = await serveLoopback(tools);
  const token = tools.grant({ role: 'worker', readOnly: true, sessionId: 'w', dispatchId: null });
  const toBridge = new PassThrough();
  const fromBridge = new PassThrough();
  runBridge(httpToolClient(listening.url, token), toBridge, fromBridge);
  const agent = new JsonRpcPeer(fromBridge, toBridge, { request: () => null, notification: () => undefined });
  try {
    const listed = (await agent.request('tools/list', {})) as { tools: { name: string }[] };
    expect(listed.tools.map(({ name }) => name)).toContain('knowledge_get');
    expect(listed.tools.map(({ name }) => name)).not.toContain('report_done');
    expect(await agent.request('tools/call', { name: 'knowledge_get', arguments: { pack: 'v3' } }))
      .toEqual({ content: [{ type: 'text', text: '{"text":"# v3"}' }], isError: false });
    expect(await agent.request('tools/call', { name: 'report_done', arguments: {} })).toMatchObject({ isError: true });

    const forged = new PassThrough();
    const forgedOut = new PassThrough();
    runBridge(httpToolClient(listening.url, 'forged'), forged, forgedOut);
    const intruder = new JsonRpcPeer(forgedOut, forged, { request: () => null, notification: () => undefined });
    await expect(intruder.request('tools/list', {})).rejects.toThrow(/unknown session/);
    await expect(intruder.request('tools/call', { name: 'knowledge_get', arguments: {} })).rejects.toThrow(/unknown session/);
  } finally {
    await listening.close();
  }
});

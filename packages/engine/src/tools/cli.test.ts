import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import type { ToolClient } from './bridge';
import { runToolCli, type CliIo } from './cli';
import { MAX_BODY_BYTES, serveLoopback } from './http';
import type { ToolListing, ToolServer } from './server';

const listing = (name: string): ToolListing => ({
  name, description: `${name} does a thing`, inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  annotations: { title: name, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
});

const calls: { name: string; args: unknown }[] = [];
const client: ToolClient = {
  instructions: () => Promise.resolve(''),
  list: () => Promise.resolve([listing('roadmap'), listing('files')]),
  call: (name, args) => {
    calls.push({ name, args });
    return Promise.resolve(name === 'roadmap' ? { ok: true, value: { echoed: args } } : { ok: false, error: `${name} refused` });
  },
};

async function run(args: string[], env: CliIo['env'] = {}, stdin = '', use: ToolClient | null = client) {
  const out = { stdout: '', stderr: '' };
  const code = await runToolCli(args, { env, stdin: Readable.from([stdin]), write: (stream, text) => { out[stream] += text; } }, use ?? undefined);
  return { code, ...out };
}

afterEach(() => { calls.length = 0; vi.unstubAllGlobals(); });

test('list, schema and call print JSON on stdout with exit 0, and a refusal or bad use prints a reason on stderr with exit 1', async () => {
  expect(await run(['list'])).toEqual({ code: 0, stdout: '[{"name":"roadmap","description":"roadmap does a thing"},{"name":"files","description":"files does a thing"}]\n', stderr: '' });
  expect(JSON.parse((await run(['schema', 'files'])).stdout)).toEqual({ name: 'files', description: 'files does a thing', inputSchema: listing('files').inputSchema });
  expect(await run(['schema', 'nope'])).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('no tool nope is available') });

  expect(await run(['call', 'roadmap', '{"id":"s1"}'])).toEqual({ code: 0, stdout: '{"echoed":{"id":"s1"}}\n', stderr: '' });
  expect(await run(['call', 'roadmap'])).toMatchObject({ code: 0, stdout: '{"echoed":{}}\n' });
  expect(calls.map(({ args }) => args)).toEqual([{ id: 's1' }, {}]);
  expect(await run(['call', 'files'])).toEqual({ code: 1, stdout: '', stderr: 'files refused\n' });

  for (const args of [[], ['frobnicate'], ['schema'], ['call']]) expect(await run(args)).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('usage: relay-tool') });
});

test('call takes its JSON from stdin with "-", and refuses arguments that are not a JSON object before calling anything', async () => {
  expect(await run(['call', 'roadmap', '-'], {}, '{"id":"from-stdin"}')).toMatchObject({ code: 0, stdout: '{"echoed":{"id":"from-stdin"}}\n' });
  expect(await run(['call', 'roadmap', '{oops'])).toMatchObject({ code: 1, stderr: expect.stringContaining('not valid JSON') });
  expect(await run(['call', 'roadmap', '[1]'])).toMatchObject({ code: 1, stderr: expect.stringContaining('must be a JSON object') });
  expect(calls).toHaveLength(1);
});

test('the command and the loopback listener hold a call to the same body limit', async () => {
  const listener = await serveLoopback({ has: () => true, call: (_token: string, _name: string, args: { text: string }) => Promise.resolve({ ok: true, value: args.text.length }) } as unknown as ToolServer);
  try {
    const env = { RELAY_TOOL_URL: listener.url, RELAY_TOOL_TOKEN: 't' };
    const overhead = JSON.stringify({ name: 'files', arguments: { text: '' } }).length;
    const call = (bytes: number) => run(['call', 'files', '-'], env, JSON.stringify({ text: 'x'.repeat(bytes - overhead) }), null);
    expect(await call(MAX_BODY_BYTES)).toEqual({ code: 0, stdout: `${MAX_BODY_BYTES - overhead}\n`, stderr: '' });
    expect(await call(MAX_BODY_BYTES + 1)).toMatchObject({ code: 1, stderr: expect.stringContaining('over the 8 MiB limit') });
    // a caller that skips the command is told the same, rather than losing its connection
    const direct = await fetch(`${listener.url}/call`, { method: 'POST', headers: { authorization: 'Bearer t' }, body: 'x'.repeat(MAX_BODY_BYTES + 1) });
    expect([direct.status, await direct.json()]).toEqual([400, { error: expect.stringContaining('over the 8 MiB limit') }]);
  } finally {
    await listener.close();
  }
});

test('credentials come from the RELAY_TOOL_SESSION file, else RELAY_TOOL_URL and RELAY_TOOL_TOKEN, and nothing else', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-tool-test-'));
  try {
    const requests: { url: string; authorization: string | null }[] = [];
    vi.stubGlobal('fetch', (url: string, init: { headers: Record<string, string> }) => {
      requests.push({ url, authorization: init.headers.authorization ?? null });
      return Promise.resolve(new Response(JSON.stringify({ tools: [listing('roadmap')] })));
    });
    const file = join(dir, 'session.json');
    writeFileSync(file, JSON.stringify({ url: 'http://127.0.0.1:9', token: 'file-token' }));
    expect(await run(['list'], { RELAY_TOOL_SESSION: file, RELAY_TOOL_URL: 'http://ignored', RELAY_TOOL_TOKEN: 'ignored' }, '', null)).toMatchObject({ code: 0 });
    expect(await run(['list'], { RELAY_TOOL_URL: 'http://127.0.0.1:8', RELAY_TOOL_TOKEN: 'env-token' }, '', null)).toMatchObject({ code: 0 });
    expect(requests).toEqual([
      { url: 'http://127.0.0.1:9/list', authorization: 'Bearer file-token' },
      { url: 'http://127.0.0.1:8/list', authorization: 'Bearer env-token' },
    ]);

    writeFileSync(file, '{"url":"http://x"}');
    expect(await run(['list'], { RELAY_TOOL_SESSION: file }, '', null)).toMatchObject({ code: 1, stderr: expect.stringContaining('has no url and token') });
    expect(await run(['list'], { RELAY_TOOL_SESSION: join(dir, 'gone.json') }, '', null)).toMatchObject({ code: 1, stderr: expect.stringContaining('cannot read its session file') });
    expect(await run(['list'], {}, '', null)).toMatchObject({ code: 1, stderr: expect.stringContaining('needs RELAY_TOOL_SESSION') });
    expect(requests).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

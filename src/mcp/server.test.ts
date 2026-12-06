import * as assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';

/** Relay's tool-server as an AI tool starts it, over stdio, with the environment given. */
class Served {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly waiting = new Map<number, (message: any) => void>();
  private next = 1;

  constructor(env: Record<string, string>) {
    this.child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...env }, stdio: 'pipe' });
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => {
      const message = JSON.parse(line);
      this.waiting.get(message.id)?.(message);
    });
  }

  request(method: string, params: unknown = {}): Promise<any> {
    const id = this.next++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  close(): void {
    this.child.kill();
  }
}

/** A port nothing listens on: the engine, as if it could not be reached. */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** The engine's end, as Relay's tool server answers: the caller's tools, and a refusal for a tool the caller does not have. */
class Engine {
  readonly asked: string[] = [];
  private readonly server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const answer = (value: unknown) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (body.token !== 'secret' || body.caller !== 'caller') {
        return response.writeHead(403).end('{}');
      }
      if (body.method === 'list') {
        this.asked.push('list');
        return answer({ tools: [{ name: 'from_engine', description: '', inputSchema: {} }] });
      }
      if (body.method === 'call') {
        this.asked.push(`call ${body.name}`);
        return answer(body.name === 'from_engine' ? { text: 'done', isError: false } : { text: `Refused: you have no tool named ${body.name}.`, isError: true });
      }
      return answer({});
    });
  });

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    return `http://127.0.0.1:${(this.server.address() as net.AddressInfo).port}/`;
  }

  stop(): void {
    this.server.close();
    this.server.closeAllConnections();
  }
}

suite("Relay's tool-server answers with the list it was handed", function () {
  this.timeout(10000);
  let dir: string;
  let served: Served | undefined;
  let engine: Engine | undefined;
  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-list-'));
  });
  teardown(() => {
    served?.close();
    engine?.stop();
    served = undefined;
    engine = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function startEngine(): Promise<{ engine: Engine; env: Record<string, string> }> {
    engine = new Engine();
    return { engine, env: { RELAY_URL: await engine.start(), RELAY_TOKEN: 'secret', RELAY_CALLER: 'caller' } };
  }

  test('handed a list, with no engine reachable, it answers tools/list with the full list at once', async () => {
    const tools = Array.from({ length: 60 }, (_, index) => ({ name: `tool_${index}`, description: 'x'.repeat(300), inputSchema: { type: 'object' } }));
    const file = path.join(dir, 'caller.json');
    fs.writeFileSync(file, JSON.stringify(tools));
    served = new Served({ RELAY_URL: `http://127.0.0.1:${await closedPort()}/`, RELAY_TOKEN: 't', RELAY_CALLER: 'caller', RELAY_TOOLS: file });
    await served.request('initialize', { protocolVersion: '2024-11-05' });
    const started = Date.now();
    const answer = await served.request('tools/list');
    assert.ok(Date.now() - started < 200, `answered in ${Date.now() - started} ms`);
    assert.deepEqual(answer.result.tools, tools);
  });

  test('with no list handed over, it asks the engine as before', async () => {
    const { engine: asked, env } = await startEngine();
    served = new Served(env);
    const answer = await served.request('tools/list');
    assert.deepEqual(answer.result.tools.map((tool: { name: string }) => tool.name), ['from_engine']);
    assert.deepEqual(asked.asked, ['list']);
  });

  test('a list file that is gone: it asks the engine', async () => {
    const { env } = await startEngine();
    served = new Served({ ...env, RELAY_TOOLS: path.join(dir, 'gone.json') });
    const answer = await served.request('tools/list');
    assert.deepEqual(answer.result.tools.map((tool: { name: string }) => tool.name), ['from_engine']);
  });

  test('tools/call still goes to the engine, which refuses a tool the caller does not have, even one the handed list shows', async () => {
    const { engine: asked, env } = await startEngine();
    const file = path.join(dir, 'caller.json');
    fs.writeFileSync(file, JSON.stringify([{ name: 'slice_save', description: '', inputSchema: {} }, { name: 'from_engine', description: '', inputSchema: {} }]));
    served = new Served({ ...env, RELAY_TOOLS: file });
    const listed = await served.request('tools/list');
    assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name), ['slice_save', 'from_engine']);
    const refused = await served.request('tools/call', { name: 'slice_save', arguments: {} });
    assert.equal(refused.result.isError, true);
    assert.match(refused.result.content[0].text, /^Refused: you have no tool named slice_save/);
    const done = await served.request('tools/call', { name: 'from_engine', arguments: {} });
    assert.deepEqual(done.result, { content: [{ type: 'text', text: 'done' }], isError: false });
    assert.deepEqual(asked.asked, ['call slice_save', 'call from_engine'], 'the list was not asked of the engine; every call was');
  });
});

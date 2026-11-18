import * as assert from 'assert';
import * as http from 'node:http';
import * as nodePath from 'node:path';
import * as readline from 'node:readline';
import { spawn, ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { TeamHub } from '../team/Handoffs';

/** A TeamHub whose hand-offs are stubbed: each task is "<ms>:<report>" and answers after <ms>. */
async function hub(): Promise<TeamHub> {
  const router = { events: new EventEmitter(), get: () => undefined };
  const sessions = { getSession: () => undefined };
  const h = new TeamHub(nodePath.resolve(__dirname, '..', '..'), sessions as never, router as never, (async () => ({})) as never);
  (h as unknown as { handoff: (b: { task: string; agent: string }) => Promise<unknown> }).handoff = async ({ task, agent }) => {
    const [ms, report] = task.split(':');
    await new Promise(r => setTimeout(r, Number(ms)));
    return { ok: true, report: `Agent: ${agent}\nReport: ${report}` };
  };
  await h.start();
  return h;
}

/** The team MCP server (resources/handoff-mcp.js) for a new caller of `h`, over stdio. */
function mcp(h: TeamHub): { call: (name: string, args: unknown) => Promise<{ text: string; isError: boolean; ms: number }>; env: Record<string, string>; proc: ChildProcess } {
  const { servers } = h.mcpServersFor('Lead');
  const env: Record<string, string> = Object.fromEntries((servers[0] as { env: Array<{ name: string; value: string }> }).env.map(e => [e.name, e.value]));
  const proc = spawn(process.execPath, (servers[0] as { args: string[] }).args, { env: { ...process.env, ...env, RELAY_HANDOFF_WAIT_MS: '80' }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map<number, (msg: any) => void>();
  readline.createInterface({ input: proc.stdout! }).on('line', line => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
  });
  let next = 1;
  const call = (name: string, args: unknown) => new Promise<{ text: string; isError: boolean; ms: number }>(resolve => {
    const id = next++;
    const start = Date.now();
    waiting.set(id, msg => resolve({ text: msg.result?.content?.[0]?.text ?? msg.error?.message ?? '', isError: !!msg.result?.isError || !!msg.error, ms: Date.now() - start }));
    proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
  return { call, env, proc };
}

function post(url: string, token: string, body: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve(JSON.parse(out)));
    });
    req.on('error', reject);
    req.end(data);
  });
}

suite('Hand-offs that outlast a tool call (handoff_wait)', () => {
  let h: TeamHub;
  const procs: ChildProcess[] = [];
  setup(async () => { h = await hub(); });
  teardown(() => { procs.forEach(p => p.kill()); procs.length = 0; h.dispose(); });

  test('a fast hand-off answers with its report at once', async () => {
    const m = mcp(h); procs.push(m.proc);
    const r = await m.call('handoff', { agent: 'Coder', task: '5:done fast' });
    assert.strictEqual(r.isError, false);
    assert.match(r.text, /Report: done fast/);
    assert.doesNotMatch(r.text, /still running/);
  });

  test('a slow hand-off answers "still running" after the wait, and handoff_wait gives its report', async () => {
    const m = mcp(h); procs.push(m.proc);
    // (one quick call first: the timing below must not include starting Node and loading the
    // MCP server, which takes hundreds of ms on a loaded machine; what is timed is the 80 ms wait)
    assert.match((await m.call('handoff', { agent: 'Coder', task: '1:warm' })).text, /Report: warm/);
    const r = await m.call('handoff', { agent: 'Coder', task: '400:done slow' });
    assert.strictEqual(r.isError, false, r.text);
    assert.match(r.text, /Status: still running/);
    assert.ok(r.ms < 350, `answered after ${r.ms}ms`);
    const id = /handoff id: ([\w-]+)/.exec(r.text)![1];

    // Another caller may not wait for (or read) it
    const other = mcp(h); procs.push(other.proc);
    const refused = await post(other.env.RELAY_TEAM_URL.replace('/handoff', '/wait'), other.env.RELAY_TEAM_TOKEN, { caller: other.env.RELAY_TEAM_CALLER, ids: [id], waitMs: 50 });
    assert.strictEqual(refused.ok, false);

    let w = await m.call('handoff_wait', { ids: [id] });
    for (let i = 0; i < 20 && /still running/.test(w.text); i++) { w = await m.call('handoff_wait', { ids: [id] }); }
    assert.strictEqual(w.isError, false, w.text);
    assert.match(w.text, /Report: done slow/);
    // Read once: the id is gone afterwards
    assert.strictEqual((await m.call('handoff_wait', { ids: [id] })).isError, true);
  });

  test('handoff_parallel lists the ones still running with their ids', async () => {
    const m = mcp(h); procs.push(m.proc);
    const r = await m.call('handoff_parallel', { handoffs: [{ agent: 'Coder', task: '5:quick' }, { agent: 'Tester', task: '300:slow' }] });
    assert.match(r.text, /Report: quick/);
    const ids = JSON.parse(/call handoff_wait with ids: (\[[^\]]*\])/.exec(r.text)![1]);
    assert.strictEqual(ids.length, 1);
    let w = await m.call('handoff_wait', { ids });
    for (let i = 0; i < 20 && /still running/.test(w.text); i++) { w = await m.call('handoff_wait', { ids }); }
    assert.match(w.text, /Report: slow/);
  });
});

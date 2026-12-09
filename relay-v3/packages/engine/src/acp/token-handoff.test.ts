// The ToolServer token reaches relay-mcp via `RELAY_TOOL_TOKEN` in `mcpServers[0].env`, and relay-mcp authenticates with it.
import { BlobStore } from '@relay-v3/storage';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterEach, beforeAll, expect, test } from 'vitest';
import { dialectFor } from '../dialects/registry';
import { AcpSession, serveLoopback, spawnRunner, ToolServer } from '../index';
import { dispatchProject } from './fixture';

/** relay-mcp, bundled from this checkout's source for these tests (never a stale or missing `dist/`). */
let RELAY_MCP = '';
const dirs: string[] = [];

beforeAll(async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'relay-mcp-build-'));
  dirs.push(outDir);
  const out = join(outDir, 'relay-mcp.mjs');
  await build({
    entryPoints: [join(dirname(fileURLToPath(import.meta.url)), '../mcp.ts')],
    outfile: out, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'silent',
  });
  RELAY_MCP = out;
}, 60_000);

afterEach(() => {
  // keep the built relay-mcp bundle; remove per-test folders
  for (const d of dirs.splice(1)) rmSync(d, { recursive: true, force: true });
});

/**
 * A runner that speaks just enough ACP: on `session/new` it starts the relay-mcp it is given (its own environment
 * plus the server's `env`, as real runners do), lists its tools, and writes what it saw to `PROBE_FILE`.
 */
const FAKE_RUNNER = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
let mcp = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'session/new') {
    const server = params.mcpServers[0];
    const env = { ...process.env, ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])) };
    mcp = spawn(server.command, server.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    mcp.stdout.on('data', (chunk) => {
      out += chunk;
      const lines = out.split('\\n').filter(Boolean);
      const listed = lines.map((each) => JSON.parse(each)).find((each) => each.id === 2);
      if (!listed) return;
      writeFileSync(process.env.PROBE_FILE, JSON.stringify({ envNames: server.env.map(({ name }) => name), tools: listed.result?.tools?.map((tool) => tool.name) ?? listed.error }));
      send({ id, result: { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] } });
    });
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\\n');
    return;
  }
  if (id !== undefined) send({ id, result: {} });
});
process.on('SIGTERM', () => { mcp?.kill(); process.exit(0); });
`;

test('AcpSession passes RELAY_TOOL_TOKEN directly to relay-mcp, which authenticates with the ToolServer and lists its tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-handoff-'));
  dirs.push(dir);
  const script = join(dir, 'runner.mjs');
  const probe = join(dir, 'probe.json');
  writeFileSync(script, FAKE_RUNNER);
  const server = new ToolServer({ knowledge_get: () => ({ text: '# v3' }) });
  const listening = await serveLoopback(server);
  const tools = { url: listening.url, mcpCommand: [process.execPath, RELAY_MCP], server };
  const session = await AcpSession.start({
    conn: dispatchProject(), blobs: new BlobStore(join(dir, 'blobs')), dialect: dialectFor('codex'), route: { runner: 'codex', model: 'gpt' },
    agentName: 'worker', cwd: dir, command: [process.execPath, script], env: { PROBE_FILE: probe },
    caller: { role: 'worker', readOnly: true, sessionId: 'w1', dispatchId: null }, tools, spawn: spawnRunner,
  });
  try {
    const seen = JSON.parse(readFileSync(probe, 'utf8')) as { envNames: string[]; tools: unknown };
    expect(seen.envNames).toEqual(['RELAY_TOOL_URL', 'RELAY_TOOL_TOKEN']);
    expect(seen.tools).toContain('knowledge_get');
  } finally {
    session.kill();
    await session.exited;
    await listening.close();
  }
});

// M42/03: the ToolServer token reaches relay-mcp through the session's 0600 token file, never an environment variable,
// so neither the runner's nor relay-mcp's `/proc/<pid>/environ` ever holds it; the updater token never reaches either.
import { BlobStore } from '@relay-v3/storage';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterEach, beforeAll, expect, test } from 'vitest';
import { dialectFor } from '../dialects/registry';
import { AcpSession, serveLoopback, spawnRunner, ToolServer } from '../index';
import { dispatchProject, mockRunner } from './fixture';
import type { RunnerProcess } from './session';

/** relay-mcp, bundled from this checkout's source for these tests (never a stale or missing `dist/`). */
let RELAY_MCP = '';
const LINUX = process.platform === 'linux';

beforeAll(async () => {
  if (!LINUX) return;
  const out = join(mkdtempSync(join(tmpdir(), 'relay-mcp-build-')), 'relay-mcp.mjs');
  await build({
    entryPoints: [join(dirname(fileURLToPath(import.meta.url)), '../mcp.ts')],
    outfile: out, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'silent',
  });
  RELAY_MCP = out;
}, 60_000);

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
      writeFileSync(process.env.PROBE_FILE, JSON.stringify({ runnerPid: process.pid, mcpPid: mcp.pid, tools: listed.result?.tools?.map((tool) => tool.name) ?? listed.error }));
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

const saved = { ...process.env };
afterEach(() => {
  for (const name of ['RELAY_UPDATER_TOKEN', 'UPDATER_TOKEN', 'RELAY_TOOL_TOKEN', 'AWS_SECRET_ACCESS_KEY']) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

const environOf = (pid: number): string => readFileSync(`/proc/${pid}/environ`, 'utf8');

test.runIf(LINUX)('neither the runner nor its relay-mcp has the tool token or the updater token in /proc/<pid>/environ', async () => {
  // the engine's own environment holds secrets a runner must never inherit
  Object.assign(process.env, { RELAY_UPDATER_TOKEN: 'updater-secret-xyz', UPDATER_TOKEN: 'updater-secret-abc', RELAY_TOOL_TOKEN: 'stale-tool-token', AWS_SECRET_ACCESS_KEY: 'aws-secret' });
  const dir = mkdtempSync(join(tmpdir(), 'relay-handoff-'));
  const script = join(dir, 'runner.mjs');
  const probe = join(dir, 'probe.json');
  writeFileSync(script, FAKE_RUNNER);
  const server = new ToolServer({ knowledge_get: () => ({ text: '# v3' }) });
  const listening = await serveLoopback(server);
  let granted = '';
  const grant = server.grant.bind(server);
  server.grant = (caller) => (granted = grant(caller));
  const tools = { url: listening.url, mcpCommand: [process.execPath, RELAY_MCP], server };
  const runtimeRoot = join(dir, 'runtime');
  const session = await AcpSession.start({
    conn: dispatchProject(), blobs: new BlobStore(join(dir, 'blobs')), dialect: dialectFor('codex'), route: { runner: 'codex', model: 'gpt' },
    agentName: 'worker', cwd: dir, command: [process.execPath, script], env: { PROBE_FILE: probe }, runtimeRoot,
    caller: { role: 'worker', readOnly: true, sessionId: 'w1', dispatchId: null }, tools, spawn: spawnRunner,
  });
  try {
    const seen = JSON.parse(readFileSync(probe, 'utf8')) as { runnerPid: number; mcpPid: number; tools: unknown };
    // relay-mcp really did authenticate with the token it read from its file
    expect(seen.tools).toContain('knowledge_get');
    expect(granted).not.toBe('');
    for (const pid of [seen.runnerPid, seen.mcpPid]) {
      const environ = environOf(pid);
      expect(environ).not.toContain(granted);
      for (const leaked of ['RELAY_TOOL_TOKEN=', 'RELAY_UPDATER_TOKEN=', 'UPDATER_TOKEN=', 'updater-secret', 'stale-tool-token', 'AWS_SECRET_ACCESS_KEY=']) {
        expect(environ).not.toContain(leaked);
      }
    }
    // relay-mcp was told only where the token is: a file in the session's own `token/` folder, unlinked once read
    const mcpEnv = environOf(seen.mcpPid).split('\0');
    const file = mcpEnv.find((entry) => entry.startsWith('RELAY_TOOL_TOKEN_FILE='))?.slice('RELAY_TOOL_TOKEN_FILE='.length) ?? '';
    expect(file.startsWith(runtimeRoot)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(basename(dirname(file))).toBe('token');
    // the runner writes temp files only in its session's folder
    expect(environOf(seen.runnerPid).split('\0')).toContain(`TMPDIR=${dirname(dirname(file))}/tmp`);
  } finally {
    session.kill();
    await session.exited;
    await listening.close();
  }
  // the runtime folder and its token file go with the runner
  expect(readdirSync(runtimeRoot)).toEqual([]);
});

test('a Claude session runs on its own CLAUDE_CONFIG_DIR under the runtime root, removed when the runner exits or fails to start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-claude-rt-'));
  const realConfig = join(dir, 'claude-root');
  const runtimeRoot = join(dir, 'runtime');
  mkdirSync(realConfig);
  writeFileSync(join(realConfig, '.claude.json'), '{"userID":"u"}', { mode: 0o600 });
  const launched: Record<string, string>[] = [];
  let runner: ReturnType<typeof mockRunner> | null = null;
  const spawn = (_command: string, _args: readonly string[], _cwd: string, env: Readonly<Record<string, string>> = {}): RunnerProcess => {
    launched.push({ ...env });
    runner = mockRunner(11, {
      notification: () => undefined,
      request: (method) => Promise.resolve(method === 'session/new' ? { sessionId: 't', configOptions: [{ id: 'model', category: 'model' }] } : {}),
    });
    return runner.child;
  };
  const base = {
    conn: dispatchProject(), blobs: new BlobStore(join(dir, 'blobs')), dialect: dialectFor('claude'), route: { runner: 'claude', model: 'opus' },
    agentName: 'lead', cwd: dir, command: ['claude-agent-acp'], env: { CLAUDE_CONFIG_DIR: realConfig }, runtimeRoot,
    caller: { role: 'lead' as const, readOnly: true, sessionId: 'lead', dispatchId: null },
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
  };
  const session = await AcpSession.start({ ...base, spawn });
  const config = launched[0]?.CLAUDE_CONFIG_DIR ?? '';
  expect(config.startsWith(`${runtimeRoot}/lead-`)).toBe(true);
  expect(readFileSync(join(config, '.claude.json'), 'utf8')).toBe('{"userID":"u"}');
  session.kill();
  await session.exited;
  expect(existsSync(config)).toBe(false);
  expect(existsSync(join(realConfig, '.claude.json'))).toBe(true);

  // a runner that cannot be spawned leaves no runtime folder behind
  const before = readdirSync(runtimeRoot).length;
  await expect(AcpSession.start({ ...base, spawn: () => { throw new Error('no such program'); } })).rejects.toThrow(/no such program/);
  expect(readdirSync(runtimeRoot)).toHaveLength(before);
});

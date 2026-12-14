import { existsSync, readdirSync, readFileSync, watch, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeStdio } from './probe-stdio.js';

// Tiny MCP server: answers initialize and tools/list; FIXTURE_* env vars tune its behaviour.
const SERVER = `
const rl = require('node:readline').createInterface({ input: process.stdin });
if (process.env.BANNER) console.log('starting up...');
if (process.env.ECHO_SECRET) console.error('token=' + process.env.ECHO_SECRET);
if (process.argv[1]) process.exit(Number(process.argv[1]));
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') reply(m.id, { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'f', version: '1' } });
  if (m.method === 'tools/list') {
    if (process.env.PID_FILE) {
      require('node:fs').writeFileSync(process.env.PID_FILE + '.tmp', String(process.pid));
      require('node:fs').renameSync(process.env.PID_FILE + '.tmp', process.env.PID_FILE);
      return;
    }
    reply(m.id, { tools: [{ name: 'echo' }, { name: process.env.TOOL_NAME || 'second' }] });
  }
});
function reply(id, result) { console.log(JSON.stringify({ jsonrpc: '2.0', id, result })); }
`;

const run = (env: Record<string, string> = {}, signal?: AbortSignal, exitCode?: string) =>
  probeStdio({ command: process.execPath, args: ['-e', SERVER, ...(exitCode ? [exitCode] : [])], env }, { version: '1.0.0', signal });
const probeDirs = () => readdirSync(tmpdir()).filter((n) => n.startsWith('relay-mcp-probe-'));

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('probeStdio', () => {
  it('discovers tools, forwards env and ignores non-JSON stdout lines', async () => {
    const result = await run({ BANNER: '1', TOOL_NAME: 'from-env' });
    expect(result).toMatchObject({ ok: true, toolCount: 2, toolNames: ['echo', 'from-env'] });
  });

  it('reports a non-zero exit code', async () => {
    const result = await run({}, undefined, '127');
    expect(result).toMatchObject({ ok: false, toolCount: null });
    expect(result.message).toContain('command exited with code 127');
  });

  it('redacts env secrets echoed to stderr', async () => {
    const result = await run({ ECHO_SECRET: 'sk-live-12345' }, undefined, '1');
    expect(result.message).toContain('command exited with code 1');
    expect(result.message).not.toContain('sk-live-12345');
  });

  it('kills a hung process group and removes its temp folder at the deadline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'probe-stdio-test-'));
    scratch.push(dir);
    const pidFile = join(dir, 'pid');
    const before = probeDirs().length;
    const deadline = new AbortController();
    // The fixture never answers tools/list; the deadline fires once it has proven it is stuck there.
    const watcher = watch(dir, () => existsSync(pidFile) && deadline.abort());
    const result = await run({ PID_FILE: pidFile }, deadline.signal);
    watcher.close();
    expect(result.ok).toBe(false);
    expect(result.message).toContain('Timed out');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    expect(probeDirs().length).toBe(before);
  });
});

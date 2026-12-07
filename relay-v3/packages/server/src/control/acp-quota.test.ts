import { DEFAULT_VERSION, EMPTY_CAPABILITIES, type Subscription } from '@relay-v3/contract';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { AcpQuotaSource, acpCommand } from './acp-quota';

// A fake ACP tool: answers `initialize`, then `session/new` with the session given as its first argument, after
// writing the folder it was started in to its second.
const FAKE_ACP = `
const [session, cwdFile] = process.argv.slice(2);
require('node:fs').writeFileSync(cwdFile, process.cwd());
let buffered = '';
process.stdin.setEncoding('utf8').on('data', (chunk) => {
  buffered += chunk;
  for (let end; (end = buffered.indexOf('\\n')) !== -1; buffered = buffered.slice(end + 1)) {
    const { id, method } = JSON.parse(buffered.slice(0, end));
    process.stdout.write('starting up\\n');
    process.stdout.write('null\\n[1]\\n' + JSON.stringify({ level: 'warn', error: 'a log line' }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {} }) + '\\n');
    const result = method === 'initialize' ? { protocolVersion: 1 } : JSON.parse(session);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  }
});
`;

const dir = mkdtempSync(join(tmpdir(), 'relay-acp-fake-'));
const script = join(dir, 'fake-acp.cjs');
writeFileSync(script, FAKE_ACP);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const subscription: Subscription = {
  id: 's-1', label: 'Claude', providerKey: 'claude', launch: { command: 'claude', args: [], env: {} }, status: 'ready', lastError: null, lastProbedAt: null,
  auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] }, capabilities: EMPTY_CAPABILITIES, options: [], models: [],
  version: DEFAULT_VERSION, quotaWindows: [{ id: 's-1/usage', label: 'Claude', scope: null, usedPercent: 42, resetsAt: 9_000, status: null, polledAt: 0 }],
};

async function probe(session: unknown): Promise<{ models: string[]; cwd: string }> {
  const cwdFile = join(dir, `cwd-${Math.random()}`);
  const source = new AcpQuotaSource(() => [process.execPath, script, JSON.stringify(session), cwdFile]);
  const models = await source.models(subscription);
  return { models, cwd: readFileSync(cwdFile, 'utf8') };
}

test("a probe ignores stray JSON lines, reads the new session's model config option, falls back to models.availableModels, and leaves no folder", async () => {
  const configured = await probe({
    sessionId: 'x',
    configOptions: [
      { id: 'mode', category: 'mode', type: 'select', options: [{ value: 'plan' }] },
      { id: 'model', category: 'model', type: 'select', options: [{ value: 'opus' }, { group: 'more', options: [{ value: 'sonnet' }] }] },
    ],
    models: { availableModels: [{ modelId: 'ignored' }] },
  });
  const fallback = await probe({ sessionId: 'x', models: { availableModels: [{ modelId: 'gpt-5' }, null, { modelId: 'gpt-5-mini' }] } });

  expect(configured.models).toEqual(['opus', 'sonnet']);
  expect(fallback.models).toEqual(['gpt-5', 'gpt-5-mini']);
  expect([configured.cwd, fallback.cwd].map(existsSync)).toEqual([false, false]);
});

test('a tool that cannot be started fails its probe, and usage keeps what was recorded', async () => {
  const source = new AcpQuotaSource(() => [join(dir, 'no-such-tool')]);

  await expect(source.models(subscription)).rejects.toThrow('ENOENT');
  await expect(source.usage(subscription)).resolves.toEqual({ signedIn: true, usage: { usedPercent: 42, resetsAt: 9_000 } });
});

test("each runner's installed ACP program is used when it is an executable file on PATH, else npx -y of its package", () => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude-agent-acp'), '', { mode: 0o755 });
  writeFileSync(join(bin, 'agy'), '', { mode: 0o755 });
  mkdirSync(join(bin, 'codex-acp')); // a folder of that name is not the program

  expect(acpCommand('claude', bin)).toEqual(['claude-agent-acp']);
  expect(acpCommand('agy', bin)).toEqual(['agy', 'acp']);
  expect(acpCommand('codex', bin)).toEqual(['npx', '-y', '@zed-industries/codex-acp']);
  expect(acpCommand('claude', '')).toEqual(['npx', '-y', '@agentclientprotocol/claude-agent-acp@0.113.0']);
});

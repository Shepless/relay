import type { WorkerCapabilities, WorkerFrame } from '@relay-v3/contract';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test, vi } from 'vitest';
import { createToolInstalls } from './install';
import { freshCapabilities } from './probe';

const home = mkdtempSync(join(tmpdir(), 'relay-install-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

test('installs allow-listed packages into the tools folder one at a time, then re-probes and reports each', async () => {
  const found: WorkerCapabilities = { os: 'linux', arch: 'x64', cpuCores: 1, memoryMb: 1, tools: [], browser: { ready: false }, webgl: { ready: false } };
  let probes = 0;
  const capabilities = freshCapabilities(async () => ({ ...found, cpuCores: (probes += 1) }));
  await capabilities();
  const ran: (readonly string[])[] = [];
  const running: { done: () => void; fail: (error: Error) => void }[] = [];
  const installs = createToolInstalls({
    home, capabilities,
    run: (args) => new Promise((done, fail) => void (ran.push(args), running.push({ done, fail }))),
  });
  const sent: WorkerFrame[] = [];
  const session = { signal: new AbortController().signal, send: (frame: WorkerFrame) => void sent.push(frame) };

  expect(installs.handle({ type: 'logs', requestId: 'x', lines: 1 }, session)).toBe(false);
  installs.handle({ type: 'install_tool', requestId: 'a', tool: 'claude' }, session);
  installs.handle({ type: 'install_tool', requestId: 'b', tool: 'codex' }, session);
  await vi.waitFor(() => expect(running).toHaveLength(1));
  const args = (pkg: string) => ['install', '--global', '--prefix', join(home, 'tools'), '--no-audit', '--no-fund', pkg];
  expect(ran).toEqual([args('@anthropic-ai/claude-code')]);

  running[0]!.done();
  await vi.waitFor(() => expect(running).toHaveLength(2));
  running[1]!.fail(new Error(`npm failed (exit 1): ${'x'.repeat(600)} E404`));
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  expect(ran[1]).toEqual(args('@openai/codex'));
  expect(sent[0]).toMatchObject({ type: 'tool_installed', requestId: 'a', tool: 'claude', ok: true, error: null });
  expect(sent[1]).toMatchObject({ requestId: 'b', tool: 'codex', ok: false, error: expect.stringMatching(/^….*E404$/) });
  expect((sent[1] as Extract<WorkerFrame, { type: 'tool_installed' }>).error).toHaveLength(500);
  expect(probes).toBeGreaterThan(1);
});

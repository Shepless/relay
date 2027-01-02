import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runSetupCommand } from './setup-command';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-setup-command-'));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const run = (command: string, onOutput?: () => void) =>
  runSetupCommand({ command, cwd: dir, env: {}, failure: 'workspace_setup_failed', idleTimeoutMs: 600, onOutput });

test('a setup that keeps printing outlasts the silence limit', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let heard: () => void = () => undefined;
  // It prints only when told to, so the fake clock alone says how long each silence was.
  const done = run('for i in 1 2 3; do while [ ! -e go$i ]; do sleep 0.01; done; echo $i; done', () => heard());
  for (const i of [1, 2, 3]) {
    await vi.advanceTimersByTimeAsync(500);
    const printed = new Promise<void>((resolve) => (heard = resolve));
    writeFileSync(join(dir, `go${i}`), '');
    await Promise.race([printed, done]);
  }
  await done;
  expect(existsSync(join(dir, 'go3'))).toBe(true);
});

test('a silent setup is stopped, its process killed', async () => {
  await expect(run('echo started; exec sleep 30')).rejects.toMatchObject({ code: 'workspace_setup_failed', reason: expect.stringContaining('timed out') });
});

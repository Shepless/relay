import { tmpdir } from 'node:os';
import { expect, test } from 'vitest';
import { runSetupCommand } from './setup-command';

const run = (command: string) =>
  runSetupCommand({ command, cwd: tmpdir(), env: {}, failure: 'workspace_setup_failed', idleTimeoutMs: 600 });

test('a setup that keeps printing outlasts the silence limit; a silent one is stopped', async () => {
  await run('for i in 1 2 3 4 5 6; do echo $i; sleep 0.15; done');
  await expect(run('echo started; exec sleep 30')).rejects.toMatchObject({ code: 'workspace_setup_failed', reason: expect.stringContaining('timed out') });
});

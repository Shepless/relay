// test-seconds: 1
import * as assert from 'node:assert/strict';
import type { ProcessSpawner, SpawnSpec } from '../../processes/ProcessSpawner';
import type { ProcessRegistry } from '../../processes/ProcessRegistry';
import type { RuntimeLog } from '../../store/StoreCore';
import type { SessionSink } from '../../runners/RunnerAdapter';
import { dialectFor } from '../dialects';
import { AcpAdapter } from './AcpAdapter';

suite('The environment an agent process is started with', () => {
  /** Opens an adapter whose spawn is refused, and gives the env the spawn was asked for. */
  const spawnedWith = async (launchEnv: Record<string, string> | undefined, asked: Record<string, string> | undefined) => {
    let seen: SpawnSpec | undefined;
    const spawner = {
      spawn: (spec: SpawnSpec) => {
        seen = spec;
        throw new Error('stop here');
      },
    } as unknown as ProcessSpawner;
    const adapter = new AcpAdapter({
      sessionId: 's',
      launch: { command: 'x', args: [], env: launchEnv },
      dialect: dialectFor('generic'),
      spawner,
      registry: {} as ProcessRegistry,
      sink: {} as SessionSink,
      log: {} as RuntimeLog,
      clientInfo: { name: 'relay', version: '0' },
    });
    await adapter.open({ cwd: process.cwd(), env: asked }).catch(() => undefined);
    return seen?.env;
  };

  test('a given env is laid over the launch env; none leaves it as it was', async () => {
    assert.deepEqual(await spawnedWith({ A: '1', TMPDIR: '/tmp' }, { TMPDIR: '/x' }), { A: '1', TMPDIR: '/x' });
    assert.deepEqual(await spawnedWith({ A: '1' }, undefined), { A: '1' });
    assert.equal(await spawnedWith(undefined, undefined), undefined);
    assert.deepEqual(await spawnedWith(undefined, { TMPDIR: '/x' }), { TMPDIR: '/x' });
  });
});

import { afterEach, expect, test } from 'vitest';
import { previewHost, TOKEN } from './fixture';

let host: Awaited<ReturnType<typeof previewHost>>;
afterEach(() => host.close());

const exec = (service: string, callId: number) =>
  host.manager.answer('p-a', { type: 'preview.command', callId, command: { tool: 'exec', input: { service, command: 'ls' } } });

test("preview exec runs only in the calling project's own preview container, through the authenticated sidecar", async () => {
  host = await previewHost();
  const { manager, sidecar } = host;
  sidecar.containers.set('p-a', [
    { id: 'aaaaaaaaaaaa', service: 'web', project: 'p-a', preview: true, state: 'running' },
    { id: 'bbbbbbbbbbbb', service: 'db', project: 'p-b', preview: true, state: 'running' },
    { id: 'cccccccccccc', service: 'relay', project: 'p-a', preview: false, state: 'running' },
  ]);
  await manager.control('p-a', { action: 'start' });

  expect(await exec('web', 1)).toEqual({
    type: 'preview.answer',
    callId: 1,
    answer: { tool: 'exec', output: { exitCode: 0, output: 'ran ls in aaaaaaaaaaaa' } },
  });
  expect(await exec('db', 2)).toMatchObject({ type: 'preview.error', callId: 2, error: { code: 'invalid' } });
  expect(await exec('relay', 3)).toMatchObject({ type: 'preview.error', callId: 3, error: { code: 'invalid' } });

  const execs = sidecar.calls.filter((call) => call.path.endsWith('/exec'));
  expect(execs).toEqual([{ method: 'POST', path: '/previews/p-a/exec', token: TOKEN, body: { containerId: 'aaaaaaaaaaaa', command: 'ls' } }]);
  // the other project's and the non-preview containers are not shown as this preview's services either
  expect((await manager.status('p-a')).services).toEqual([{ name: 'web', state: 'running' }]);
});

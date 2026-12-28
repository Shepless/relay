import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scriptedDocker } from '../updater/fixture';
import { PreviewError } from './errors';
import { dockerRunner, LocalComposeBackend } from './local-compose';
import { WebComposeAdapter } from './web-compose';

/** One `docker ps` row as Docker reports it for a preview container. */
const row = (id: string, project: string, preview = 'true') =>
  JSON.stringify({ id, state: 'running', status: 'Up', ports: '0.0.0.0:3000->3000/tcp', service: 'web', preview, project, primary: '' });

function setup(rows: string[], isReady = true, checkout = '/work/p-a') {
  const docker = scriptedDocker((args) => {
    if (args[0] === 'ps') return rows.join('\n');
    if (args.includes('config')) return 'web';
    if (args[0] === 'inspect') return JSON.stringify({ 'relay.preview': 'true', 'relay.preview.project': 'p-a' });
    if (args[0] === 'exec') return 'done';
    return '';
  });
  const backend = new LocalComposeBackend({ run: docker.run, projectPath: () => checkout, worktreesRoot: () => '/relay/worktrees', isReady: () => isReady });
  return { docker, backend, adapter: new WebComposeAdapter({ mode: 'local', backend }) };
}

describe('LocalComposeBackend', () => {
  it('refuses to start with an actionable error when Docker is not ready, without running anything', async () => {
    const { docker, backend } = setup([], false);
    const error = await backend.start('p-a', { composeFile: 'compose.yml' }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PreviewError);
    expect((error as PreviewError).message).toMatch(/Check Docker is installed and running/);
    expect(docker.calls).toEqual([]);
  });

  it('maps Refusal to PreviewError codes and Docker failures to failed', async () => {
    const { backend } = setup([row('a'.repeat(12), 'p-a')]);
    await expect(backend.exec('p-a', 'not an id', 'ls')).rejects.toMatchObject({ code: 'invalid' });
    await expect(backend.restartService('p-a', 'db')).rejects.toMatchObject({ code: 'notFound' });
    const broken = new LocalComposeBackend({ run: async () => ({ code: 1, output: 'daemon down' }), projectPath: () => '/work/p-a', worktreesRoot: () => '/w', isReady: () => true });
    await expect(broken.status('p-a')).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/^Docker couldn’t start this preview\./), problem: { reason: 'preview_compose_failed', detail: expect.stringContaining('daemon down') } });
  });

  it('passes only the minimal Docker environment', async () => {
    const run = dockerRunner({ PATH: process.env.PATH, HOME: '/home/x', DOCKER_HOST: 'unix:///d.sock', DOCKER_CONTEXT: 'desktop-linux', RELAY_TOOL_TOKEN: 'secret', OTHER: '1' });
    const { output } = await run('env', [], 5_000);
    expect(output.split('\n').filter(Boolean).map((line) => line.split('=')[0]).sort()).toEqual(['DOCKER_CONTEXT', 'DOCKER_HOST', 'HOME', 'PATH']);
  });
});

describe('WebComposeAdapter in local mode', () => {
  it('shows only this project\'s preview containers and reaches the running upstream', async () => {
    const { adapter } = setup([row('a'.repeat(12), 'p-a'), row('b'.repeat(12), 'p-b'), row('c'.repeat(12), 'p-a', 'false')]);
    await expect(adapter.status('p-a')).resolves.toEqual({ state: 'running', services: [{ name: 'web', state: 'running' }] });
    await expect(adapter.upstream('p-a')).resolves.toBe('http://127.0.0.1:3000');
  });

  it('runs exec, restart, refresh and stop through Docker after the container is proved', async () => {
    const { adapter, docker } = setup([row('a'.repeat(12), 'p-a')]);
    await expect(adapter.exec('p-a', { service: 'web', command: 'ls' })).resolves.toEqual({ exitCode: 0, output: 'done' });
    await adapter.restartService('p-a', 'web');
    await adapter.refresh('p-a');
    await adapter.stop('p-a');
    await expect(adapter.logs('p-a', { service: 'web', lines: 5 })).resolves.toMatchObject({ lines: expect.any(Array) });
    expect(docker.calls.some((call) => call.includes('compose -p relay-preview-p-a restart web'))).toBe(true);
    expect(docker.calls.some((call) => call.includes('down'))).toBe(true);
    expect(docker.calls.some((call) => call.includes('--tail 5 web'))).toBe(true);
  });

  it('starts the checkout\'s Compose file through Docker and remembers the running upstream', async () => {
    const checkout = mkdtempSync(join(tmpdir(), 'relay-local-compose-'));
    try {
      writeFileSync(join(checkout, 'compose.yml'), 'services:\n  web:\n    image: nginx\n');
      const { adapter, docker } = setup([row('a'.repeat(12), 'p-a')], true, checkout);
      await expect(adapter.start('p-a', { config: { kind: 'web-compose', composeFile: 'compose.yml', primaryService: 'web' }, folder: checkout, target: null, rebuild: false }))
        .resolves.toEqual({ state: 'running', services: [{ name: 'web', state: 'running' }] });
      expect(docker.calls.some((call) => call.includes('config --services'))).toBe(true);
      expect(docker.calls.some((call) => call.includes('up -d --build'))).toBe(true);
      await expect(adapter.upstream('p-a')).resolves.toBe('http://127.0.0.1:3000');
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it('rejects a config that is not web-compose without running Docker', async () => {
    const { adapter, docker } = setup([row('a'.repeat(12), 'p-a')]);
    await expect(adapter.start('p-a', { config: { kind: 'web-process', services: [{ name: 'web', command: 'npm start', port: 'auto', entry: true }], devBridge: false }, folder: '/work/p-a', target: null, rebuild: false })).rejects.toMatchObject({ code: 'invalid' });
    expect(docker.calls).toEqual([]);
  });
});

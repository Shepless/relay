import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test } from 'vitest';
import { Updater, type UpdaterDeps } from './apply';
import { fakeClock, relayHome, scriptedDocker, scriptedSpawn, testConfig, TOKEN } from './fixture';
import { listenApi } from './http';
import { Previews } from './previews';
import { ReleaseJobs } from './release-jobs';

let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

/** The sidecar on a free port, running Docker commands through `docker`; answers its base URL. */
async function sidecar(docker: ReturnType<typeof scriptedDocker>, registryDeps: Pick<UpdaterDeps, 'latestDigest' | 'latestVersion'> = { latestDigest: async () => null, latestVersion: async () => null }): Promise<string> {
  const updater = new Updater({ config: testConfig(relayHome()), run: docker.run, clock: fakeClock(), healthy: async () => true, ...registryDeps });
  const previews = new Previews({ run: docker.run, projectPath: () => '/work/p-a', worktreesRoot: () => '/relay/worktrees', host: '127.0.0.1' });
  server = await listenApi({ token: TOKEN, updater, previews, run: docker.run, projectPath: () => '/work/p-a', releases: new ReleaseJobs({ run: docker.run, spawn: scriptedSpawn().spawn, projectPath: () => '/work/p-a', worktreesRoot: () => '/work/worktrees' }) }, '127.0.0.1', 0);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('POST /docker-prune runs `docker system prune -f` only behind the token, and answers a failed prune as an error', async () => {
  let exit = 0;
  const docker = scriptedDocker(() => ({ code: exit, output: exit === 0 ? 'Total reclaimed space: 1.2GB\n' : 'daemon unreachable' }));
  const base = await sidecar(docker);
  const prune = (token: string) => fetch(`${base}/docker-prune`, { method: 'POST', headers: { 'x-docker-token': token } });

  expect((await prune('wrong')).status).toBe(401);
  expect(docker.calls).toEqual([]);

  const done = await prune(TOKEN);
  expect(done.status).toBe(200);
  expect(await done.json()).toEqual({ ok: true, output: 'Total reclaimed space: 1.2GB' });
  expect(docker.calls).toEqual(['docker system prune -f']);

  exit = 1;
  const failed = await prune(TOKEN);
  expect(failed.status).toBe(500);
  expect(await failed.json()).toMatchObject({ ok: false, message: expect.stringContaining('daemon unreachable') });
});

test('POST /status forwards the body scheme to the digest and version lookups, and /status and /apply refuse an unknown scheme', async () => {
  const seen: unknown[] = [];
  const base = await sidecar(scriptedDocker(() => ''), {
    latestDigest: async (_registry, _auth, scheme) => (seen.push(scheme), 'sha256:new'),
    latestVersion: async (_registry, _digest, _auth, scheme) => (seen.push(scheme), '3.13.0'),
  });
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'x-docker-token': TOKEN }, body: JSON.stringify(body) });

  expect((await post('/status', { registry: 'reg.local:5000', scheme: 'https' })).status).toBe(200);
  expect(seen).toEqual(['https', 'https']);
  for (const path of ['/status', '/apply']) {
    const refused = await post(path, { scheme: 'ftp' });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ ok: false, message: expect.stringContaining('scheme must be') });
  }
});

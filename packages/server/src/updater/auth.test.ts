import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test } from 'vitest';
import { Updater } from './apply';
import { fakeClock, relayHome, scriptedDocker, scriptedSpawn, testConfig, TOKEN } from './fixture';
import { listenApi } from './http';
import { Previews } from './previews';
import { ReleaseJobs } from './release-jobs';

let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

const ROUTES = [
  ['GET', '/status'],
  ['POST', '/backup'],
  ['POST', '/apply'],
  ['POST', '/restart'],
  ['POST', '/builds/p-a'],
  ['GET', '/previews/p-a'],
  ['POST', '/previews/p-a/start'],
  ['POST', '/previews/p-a/stop'],
  ['POST', '/previews/p-a/refresh'],
  ['GET', '/previews/p-a/logs'],
  ['POST', '/previews/p-a/exec'],
  ['POST', '/releases/p-a/jobs'],
  ['GET', '/releases/p-a/jobs/0123456789abcdef01234567'],
  ['POST', '/releases/p-a/jobs/0123456789abcdef01234567/cancel'],
] as const;

test('every relay-updater route refuses a missing or wrong X-Docker-Token or X-Updater-Token before it touches Docker or the disk', async () => {
  const docker = scriptedDocker();
  const config = testConfig(relayHome());
  const updater = new Updater({ config, run: docker.run, clock: fakeClock(), healthy: async () => true, latestDigest: async () => null, latestVersion: async () => null });
  const previews = new Previews({ run: docker.run, projectPath: () => '/work/p-a', worktreesRoot: () => '/relay/worktrees', host: '127.0.0.1' });
  server = await listenApi({ token: TOKEN, updater, previews, run: docker.run, projectPath: () => '/work/p-a', releases: new ReleaseJobs({ run: docker.run, spawn: scriptedSpawn().spawn, projectPath: () => '/work/p-a', worktreesRoot: () => '/work/worktrees' }) }, '127.0.0.1', 0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  for (const [method, path] of ROUTES) {
    for (const header of ['x-docker-token', 'x-updater-token']) {
      for (const token of [undefined, '', 'updater-secreT', 'wrong']) {
        const headers: Record<string, string> = token === undefined ? {} : { [header]: token };
        const answer = await fetch(`${base}${path}`, { method, headers, ...(method === 'POST' && { body: '{}' }) });
        expect(answer.status, `${method} ${path} with ${header} ${String(token)}`).toBe(401);
        if (token === '') expect(await answer.json()).toEqual({ ok: false, message: 'A valid X-Docker-Token is required.' });
      }
    }
  }
  // the container healthcheck's probe needs no token and reaches neither Docker nor the disk
  const health = await fetch(`${base}/healthz`);
  expect([health.status, await health.json()]).toEqual([200, { ok: true }]);
  expect(docker.calls).toEqual([]);

  for (const header of ['x-docker-token', 'x-updater-token']) {
    const status = await fetch(`${base}/status`, { headers: { [header]: TOKEN } });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ ok: true, busy: false });
  }

  // a malformed path is answered, and the sidecar keeps serving
  const malformed = await fetch(`${base}/previews/%E0%A4%A/exec`, { method: 'POST', headers: { 'x-updater-token': TOKEN }, body: '{}' });
  expect(malformed.status).toBe(400);
  expect((await fetch(`${base}/status`, { headers: { 'x-updater-token': TOKEN } })).status).toBe(200);
});

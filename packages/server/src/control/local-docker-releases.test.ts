import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { DockerEndpointSource } from './docker-endpoint';
import { LocalDockerReleases } from './local-docker-releases';

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const REQUEST = { idempotencyKey: 'release-1.4.0', phase: 'push', registry: 'localhost:5000', image: 'relay/app', version: '1.4.0', commitId: 'abc1234def' } as const;

/** A `docker` that records the environment it was run with, then fails. */
function fakeDocker(): { path: string; seen: string } {
  dir = mkdtempSync(join(tmpdir(), 'local-releases-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const seen = join(dir, 'seen.txt');
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\nenv > '${seen}'\nexit 1\n`);
  chmodSync(join(bin, 'docker'), 0o755);
  return { path: bin, seen };
}

test('boot removes the credentials folders a killed server left behind', async () => {
  const stale = mkdtempSync(join(tmpdir(), 'relay-docker-cfg-'));
  dir = mkdtempSync(join(tmpdir(), 'local-releases-'));
  await LocalDockerReleases.boot({ projectPath: () => null, worktreesRoot: () => dir });
  expect(existsSync(stale)).toBe(false);
});

test('a job runs Docker with the minimal environment and is answered as a ReleaseJobOutput', async () => {
  const { path, seen } = fakeDocker();
  const releases = await LocalDockerReleases.boot({
    projectPath: () => dir,
    worktreesRoot: () => dir,
    env: { PATH: `${path}:/usr/bin:/bin`, HOME: '/home/x', RELAY_TOOL_TOKEN: 'secret' },
  });
  const started = await releases.startReleaseJob('p-1', REQUEST);
  expect(started).toMatchObject({ phase: 'push', digest: null });
  await vi.waitFor(async () => expect((await releases.pollReleaseJob('p-1', started.jobId)).status).toBe('failed'));
  const environment = readFileSync(seen, 'utf8');
  expect(environment).toContain('HOME=/home/x');
  expect(environment).not.toContain('RELAY_TOOL_TOKEN');
});

test('authenticated jobs reach the resolved daemon through a private config, and are refused for a remote context', async () => {
  const { path, seen } = fakeDocker();
  const env = { PATH: `${path}:/usr/bin:/bin` };
  // the context changes while Relay runs: each job asks again
  const endpoint = vi.fn<DockerEndpointSource>(async () => ({ env, remote: 'ssh://build-box' }));
  const auth = { username: 'u', password: 'p' };
  const options = { projectPath: () => dir, worktreesRoot: () => dir, env, endpoint };
  // a build needs a committed source: the last Docker command is then the authenticated `docker build`
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n');
  git('init', '-q');
  git('add', 'Dockerfile');
  git('commit', '-qm', 'source');

  const local = await LocalDockerReleases.boot(options);
  await expect(local.startReleaseJob('p-1', { ...REQUEST, auth })).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('ssh://build-box') });
  endpoint.mockResolvedValue({ env: { ...env, DOCKER_HOST: 'unix:///desktop.sock' }, remote: null });
  const started = await local.startReleaseJob('p-1', { ...REQUEST, phase: 'build', commitId: git('rev-parse', 'HEAD'), auth });
  await vi.waitFor(async () => expect((await local.pollReleaseJob('p-1', started.jobId)).status).toBe('failed'));
  const environment = readFileSync(seen, 'utf8');
  expect(environment).toContain('DOCKER_HOST=unix:///desktop.sock');
  expect(environment).toMatch(/^DOCKER_CONFIG=.*relay-docker-cfg-/m);
  // one look-up per job: its image query and its build used the same daemon
  expect(endpoint).toHaveBeenCalledTimes(2);
});

test('refusals keep their meaning', async () => {
  dir = mkdtempSync(join(tmpdir(), 'local-releases-'));
  const releases = await LocalDockerReleases.boot({ projectPath: (id) => (id === 'p-1' ? dir : null), worktreesRoot: () => dir });
  await expect(releases.startReleaseJob('p-2', REQUEST)).rejects.toMatchObject({ code: 'notFound' });
  await expect(releases.pollReleaseJob('p-1', 'nope')).rejects.toMatchObject({ code: 'invalid' });
  await expect(releases.cancelReleaseJob('bad id', 'x')).rejects.toMatchObject({ code: 'invalid' });
});

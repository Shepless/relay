import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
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

test('refusals keep their meaning', async () => {
  dir = mkdtempSync(join(tmpdir(), 'local-releases-'));
  const releases = await LocalDockerReleases.boot({ projectPath: (id) => (id === 'p-1' ? dir : null), worktreesRoot: () => dir });
  await expect(releases.startReleaseJob('p-2', REQUEST)).rejects.toMatchObject({ code: 'notFound' });
  await expect(releases.pollReleaseJob('p-1', 'nope')).rejects.toMatchObject({ code: 'invalid' });
  await expect(releases.cancelReleaseJob('bad id', 'x')).rejects.toMatchObject({ code: 'invalid' });
});

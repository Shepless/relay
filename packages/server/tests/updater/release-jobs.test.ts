import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { Updater } from '../../src/updater/apply';
import { commandRunner, commandSpawner, TAIL_BYTES, type RunCommand } from '../../src/updater/commands';
import { fakeClock, relayHome, scratch, scriptedDocker, scriptedSpawn, testConfig, TOKEN } from './fixture';
import { listenApi } from '../../src/updater/http';
import { Previews } from '../../src/updater/previews';
import { sweepDockerConfigs } from '../../src/updater/registry';
import { expandVerifyCommand, recipeDigest, releaseJobId, ReleaseJobs, sweepReleaseSources, tagsToRemove } from '../../src/updater/release-jobs';

const REQUEST = {
  phase: 'build',
  registry: 'localhost:5000',
  image: 'relay/app',
  version: '1.4.0',
  commitId: 'abc1234def',
  idempotencyKey: 'release-1.4.0',
} as const;

/**
 * A build prepares and removes its source on disk before and after Docker runs, which a fixed delay cannot cover on a
 * loaded host: these wait for the observable outcome instead.
 */
const spawned = (spawn: { processes: unknown[] }, count = 1) => vi.waitFor(() => expect(spawn.processes).toHaveLength(count));
const ended = (releases: ReleaseJobs, projectId: string, id: string) => vi.waitFor(() => expect(releases.get(projectId, id).state).not.toBe('running'));

/** A project checkout with a Dockerfile, and a symlink escaping it. */
function checkout(): string {
  const root = scratch();
  const dir = join(root, 'checkout');
  mkdirSync(join(dir, 'app'), { recursive: true });
  mkdirSync(join(root, 'outside'));
  writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n');
  writeFileSync(join(root, 'outside', 'Dockerfile'), 'FROM evil\n');
  symlinkSync(join(root, 'outside', 'Dockerfile'), join(dir, 'Evil.Dockerfile'));
  symlinkSync(join(root, 'outside'), join(dir, 'evil-context'));
  return dir;
}

/**
 * A Docker whose images have the labels in `labels` (by `repo:tag`; tags with equal labels are one image), whose repo
 * digests are the pushed ones, and whose `image ls` lists `tags`.
 */
function docker(state: { labels?: Record<string, Record<string, string>>; tags?: string[] } = {}) {
  return scriptedDocker((args) => {
    if (args[0] === 'image' && args[1] === 'inspect') {
      const image = args.at(-1) ?? '';
      const labels = state.labels?.[image];
      if (!labels) return { code: 1, output: `Error: No such image: ${image}` };
      if (args[3]?.includes('RepoDigests')) return JSON.stringify([`${image.split(':').slice(0, -1).join(':')}@sha256:${'d'.repeat(64)}`, 'other/repo@sha256:0']);
      if (args[3] === '{{.Id}}') return `sha256:${JSON.stringify(labels)}\n`;
      return JSON.stringify(labels);
    }
    if (args[0] === 'image' && args[1] === 'ls') return (state.tags ?? []).join('\n');
    return '';
  });
}

/**
 * `run` with `git archive` and `tar` scripted: the archive "extracts" a copy of `dir`, and every folder extracted into
 * is listed in `sources`. Anything else goes to `run`.
 */
function withArchive(dir: string, run: RunCommand, sources: string[]): RunCommand {
  return async (cmd, args, timeoutMs, env) => {
    if (cmd === 'git' && args.includes('archive')) {
      writeFileSync(args[args.indexOf('-o') + 1] ?? '', 'archive');
      return { code: 0, output: '' };
    }
    if (cmd === 'tar') {
      const target = args[args.indexOf('-C') + 1] ?? '';
      sources.push(target);
      cpSync(dir, target, { recursive: true, verbatimSymlinks: true });
      return { code: 0, output: '' };
    }
    return run(cmd, args, timeoutMs, env);
  };
}

function jobs(dir = checkout(), run = docker().run, spawn = scriptedSpawn()) {
  const sources: string[] = [];
  const releases = new ReleaseJobs({
    run: withArchive(dir, run, sources), spawn: spawn.spawn, projectPath: (id) => (id === 'p-a' || id === 'p-b' ? dir : null),
    worktreesRoot: () => join(dir, '..', 'worktrees'),
  });
  return { releases, spawn, dir, sources };
}

const release = { 'relay.release.key': 'release-1.4.0', 'relay.release.commit': 'abc1234def', 'relay.release.recipe': recipeDigest() };
const built = { 'localhost:5000/relay/app:1.4.0': release, 'localhost:5000/relay/app:latest': release };

describe('input validation', () => {
  test('flag injection, a path escape or a malformed field is refused with 400 before Docker runs', async () => {
    const run = docker();
    const { releases, spawn } = jobs(checkout(), run.run);
    const bad: Record<string, unknown[]> = {
      phase: ['deploy', undefined, '--push'],
      registry: ['--output=/tmp', '-H', 'local host', 'localhost:5000/x', 'localhost:0', 'localhost:05000', 'localhost:99999', '', 7, 'a'.repeat(300)],
      image: ['--push', '-t', 'Relay/App', 'relay app', 'relay//app', '/relay', 'relay:tag', ''],
      version: ['--build-arg', '-1.0.0', 'latest', '1.0', '01.0.0', 'v01.0.0', 'vv1.0.0', 'V1.0.0', '1.0.0+build', '1.0.0 x', ''],
      commitId: ['--abc1234', '-abc1234', 'xyz1234', 'abc12', 'ABC1234', ''],
      idempotencyKey: ['--label', '-k', 'a b', 'a=b', '', 'k'.repeat(200)],
      dockerfile: ['--file=/etc/passwd', '-f', '../outside/Dockerfile', '/etc/passwd', 'Evil.Dockerfile', 'missing'],
      context: ['--network=host', '-', '..', '/', 'evil-context', 'Dockerfile'],
      imageId: ['-x', 'a b', '', 'i'.repeat(70)],
      tags: [[], ['a', 'b', 'c', 'd', 'e'], ['-latest'], ['a b'], ['a', 'a'], 'latest', [7], ['t'.repeat(129)]],
      target: ['--network=host', '-x', 'a b', ''],
      platforms: [[], ['linux/amd64', 'a', 'b', 'c', 'd'], ['--push'], ['linux'], ['linux/amd64', 'linux/amd64'], 'linux/amd64'],
      includeVersionArg: ['false', 0],
      pruneOldTags: ['yes', 1],
    };
    for (const [name, values] of Object.entries(bad)) {
      for (const value of values) {
        await expect(releases.start('p-a', { ...REQUEST, [name]: value }), `${name}=${JSON.stringify(value)}`).rejects.toMatchObject({ status: 400 });
      }
    }
    await expect(releases.start('../p-a', REQUEST)).rejects.toMatchObject({ status: 400 });
    await expect(releases.start('p-z', REQUEST)).rejects.toMatchObject({ status: 404 });
    expect(() => releases.get('../p-a', '0'.repeat(24))).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => releases.cancel('../p-a', '0'.repeat(24))).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => releases.get('p-a', '../../etc')).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => releases.get('p-a', '0'.repeat(24))).toThrow(expect.objectContaining({ status: 404 }));
    expect(spawn.processes).toEqual([]);
    expect(run.calls).toEqual([]);
  });
});

describe('build', () => {
  test('builds with BuildKit, RELAY_VERSION, inline cache, cache-from :latest, release labels and both tags, once however often it is started', async () => {
    const { releases, spawn, sources } = jobs();
    const { status, job } = await releases.start('p-a', REQUEST);
    expect(status).toBe(202);
    const [src = ''] = sources;
    expect(job).toMatchObject({ state: 'running', phase: 'build', image: 'localhost:5000/relay/app:1.4.0', id: releaseJobId('p-a', REQUEST) });
    await spawned(spawn);
    expect(readdirSync(dirname(src))).toEqual(['src']); // the archive goes as soon as it is unpacked

    expect(spawn.processes.map((p) => p.line)).toEqual([[
      'docker build', `-f ${join(src, 'Dockerfile')}`,
      '--build-arg RELAY_VERSION=1.4.0', '--build-arg BUILDKIT_INLINE_CACHE=1',
      '--cache-from localhost:5000/relay/app:latest',
      '--label relay.release.key=release-1.4.0', '--label relay.release.commit=abc1234def', `--label relay.release.recipe=${recipeDigest()}`,
      '-t localhost:5000/relay/app:1.4.0', '-t localhost:5000/relay/app:latest', src,
    ].join(' ')]);
    expect(spawn.processes[0]?.extraEnv).toEqual({ DOCKER_BUILDKIT: '1' });
    expect(await releases.start('p-a', { ...REQUEST })).toMatchObject({ status: 200, job: { id: job.id } });
    await expect(releases.start('p-a', { ...REQUEST, idempotencyKey: 'other' })).rejects.toMatchObject({ status: 409 });
    expect(spawn.processes).toHaveLength(1);

    spawn.processes[0]?.write('#1 DONE\n');
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'running', output: '#1 DONE\n' });
    spawn.processes[0]?.exit(0);
    await ended(releases, 'p-a', job.id);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'succeeded', skipped: false, output: '#1 DONE\n', message: null });
    expect(existsSync(dirname(src))).toBe(false);
  });
});

describe('source', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();

  /** A real repo with one committed Dockerfile, then a dirty tracked edit and an untracked file; plus a detached worktree at the commit. */
  function repo() {
    const root = scratch();
    const dir = join(root, 'checkout');
    mkdirSync(dir);
    git(dir, 'init', '-q');
    writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'one');
    const commitId = git(dir, 'rev-parse', 'HEAD');
    writeFileSync(join(dir, 'Dockerfile'), 'FROM dirty\n');
    writeFileSync(join(dir, 'secret.env'), 'TOKEN=1\n');
    const worktrees = join(root, 'worktrees');
    mkdirSync(worktrees);
    const worktree = join(worktrees, 'wt');
    git(dir, 'worktree', 'add', '-q', '--detach', worktree, commitId);
    const spawn = scriptedSpawn();
    const real = commandRunner({ PATH: process.env['PATH'], HOME: process.env['HOME'] });
    const scripted = docker().run;
    const releases = new ReleaseJobs({
      run: (cmd, args, ms, env) => (cmd === 'docker' ? scripted(cmd, args, ms, env) : real(cmd, args, ms, env)), spawn: spawn.spawn,
      projectPath: (id) => (id === 'p-a' ? dir : null), worktreesRoot: () => worktrees,
    });
    return { releases, spawn, dir, commitId, worktree, root };
  }

  /** The Dockerfile text and secret presence of the folder `docker build` was given, read while the build runs. */
  const builtFrom = (line: string | undefined) => {
    const context = (line ?? '').split(' ').at(-1) ?? '';
    return { dockerfile: readFileSync(join(context, 'Dockerfile'), 'utf8'), secret: existsSync(join(context, 'secret.env')), context };
  };

  test('a build reads a git archive of the commit, never the dirty checkout, and the copy goes when it succeeds, fails or is cancelled', async () => {
    const { releases, spawn, commitId } = repo();
    for (const [at, end] of ['succeeded', 'failed', 'cancelled'].entries()) {
      const { job } = await releases.start('p-a', { ...REQUEST, commitId, idempotencyKey: end });
      await spawned(spawn, at + 1);
      const built = builtFrom(spawn.processes[at]?.line);
      expect(built).toMatchObject({ dockerfile: 'FROM scratch\n', secret: false });
      if (end === 'cancelled') releases.cancel('p-a', job.id);
      else spawn.processes[at]?.exit(end === 'failed' ? 1 : 0);
      await ended(releases, 'p-a', job.id);
      expect(releases.get('p-a', job.id).state).toBe(end);
      expect(existsSync(built.context)).toBe(false);
    }
  });

  test('a vetted worktree at the commit is built in place; an escaped one is 403 and one at another commit is 400', async () => {
    const { releases, spawn, commitId, worktree, root } = repo();
    const { job } = await releases.start('p-a', { ...REQUEST, commitId, worktreePath: worktree });
    await spawned(spawn);
    expect(builtFrom(spawn.processes[0]?.line)).toMatchObject({ context: worktree, dockerfile: 'FROM scratch\n', secret: false });
    spawn.processes[0]?.exit(0);
    await ended(releases, 'p-a', job.id);
    expect(existsSync(worktree)).toBe(true);

    await expect(releases.start('p-a', { ...REQUEST, commitId, worktreePath: root, idempotencyKey: 'x1' })).rejects.toMatchObject({ status: 403 });
    await expect(releases.start('p-a', { ...REQUEST, commitId: 'abcdef0', worktreePath: worktree, idempotencyKey: 'x2' })).rejects.toMatchObject({ status: 400 });
  });

  /** Jobs whose `tar` unpacks only once `release()` is called; `tars` lists the folders unpacked into, `reached` the unpackings waiting. */
  function paused() {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tars: string[] = [];
    const reached = vi.fn();
    const dir = checkout();
    const docker = withArchive(dir, scriptedDocker(() => '').run, tars);
    const run: RunCommand = async (cmd, args, timeoutMs, env) => {
      if (cmd === 'tar') {
        reached();
        await gate;
      }
      return docker(cmd, args, timeoutMs, env);
    };
    const spawn = scriptedSpawn();
    const releases = new ReleaseJobs({
      run, spawn: spawn.spawn, projectPath: () => dir, worktreesRoot: () => join(dir, '..', 'worktrees'),
    });
    return { releases, spawn, tars, reached, release };
  }

  test('shutdown waits for the paused preparation, which then launches nothing and leaves no temp files', async () => {
    const { releases, spawn, tars, reached, release } = paused();
    const started = releases.start('p-a', REQUEST);
    const refused = expect(started).rejects.toMatchObject({ status: 409 });
    await vi.waitFor(() => expect(reached).toHaveBeenCalledTimes(1));
    let done = false;
    const down = releases.shutdown().then(() => { done = true; });
    await new Promise(setImmediate);
    expect(done).toBe(false);
    release();
    await down;
    await refused;
    expect(spawn.processes).toEqual([]);
    expect(tars).toHaveLength(1);
    expect(existsSync(dirname(tars[0] ?? ''))).toBe(false);
  });

  test('the start-up sweeps remove only their own stale temp folders', async () => {
    const dir = scratch();
    for (const name of ['relay-release-abc', 'relay-docker-cfg-abc', 'keep-me']) mkdirSync(join(dir, name, 'inner'), { recursive: true });
    expect(await sweepReleaseSources(dir)).toBe(1);
    expect(await sweepDockerConfigs(dir)).toBe(1);
    expect(readdirSync(dir)).toEqual(['keep-me']);
  });
});

describe('push', () => {
  test('a push sends :version and :latest and prunes only old releases, never a tag built for this one', async () => {
    const run = docker({ labels: { ...built, 'localhost:5000/relay/app:1.1.0': release, 'localhost:5000/relay/app:1.0.0': { 'relay.release.key': 'old' } }, tags: ['latest', '1.4.0', '1.3.0', '1.2.0', '1.1.0', '1.0.0', 'dev'] });
    const { releases, spawn } = jobs(checkout(), run.run, scriptedSpawn(() => ({ code: 0, output: 'pushed\n' })));
    const { job } = await releases.start('p-a', { ...REQUEST, phase: 'push' });
    await ended(releases, 'p-a', job.id);

    expect(spawn.processes.map((p) => p.line)).toEqual(['docker push localhost:5000/relay/app:1.4.0', 'docker push localhost:5000/relay/app:latest']);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'succeeded', digest: `localhost:5000/relay/app@sha256:${'d'.repeat(64)}`, output: 'pushed\npushed\n' });
    expect(run.calls.filter((call) => call.startsWith('docker rmi'))).toEqual(['docker rmi localhost:5000/relay/app:1.0.0']);
    expect(tagsToRemove(['v1.0.0', 'v2.0.0', 'v10.0.0', 'v9.0.0', 'latest'], 'v10.0.0')).toEqual(['v1.0.0']);
  });

  test('building again after a shared tag moved re-points it without a rebuild, so the retried push succeeds; a succeeded push is not redone', async () => {
    const labels: Record<string, Record<string, string>> = {};
    const spawn = scriptedSpawn((args) => {
      if (args[0] === 'build') Object.assign(labels, built);
      return { code: 0, output: '' };
    });
    const base = docker({ labels });
    const tagging: typeof base.run = (cmd, args, ms) => {
      const [command, from = '', to = ''] = args;
      if (command === 'tag') labels[to] = labels[from] ?? {};
      return base.run(cmd, args, ms);
    };
    const { releases } = jobs(checkout(), tagging, spawn);
    const run = async (phase: 'build' | 'push') => {
      const { job } = await releases.start('p-a', { ...REQUEST, phase });
      await ended(releases, 'p-a', job.id);
      return releases.get('p-a', job.id);
    };
    expect(await run('build')).toMatchObject({ state: 'succeeded', skipped: false });
    labels['localhost:5000/relay/app:latest'] = { ...release, 'relay.release.key': 'release-1.5.0' };
    expect(await run('push')).toMatchObject({ state: 'failed' });

    expect(await run('build')).toMatchObject({ state: 'succeeded', skipped: true });
    expect(await run('push')).toMatchObject({ state: 'succeeded' });
    expect(await releases.start('p-a', { ...REQUEST, phase: 'push' })).toMatchObject({ status: 200, job: { state: 'succeeded' } });
    expect(spawn.processes.map((p) => p.line.split(' ').slice(0, 2).join(' '))).toEqual(['docker build', 'docker push', 'docker push']);
  });

  test('a shared tag moved while an earlier tag uploads is not pushed', async () => {
    const labels: Record<string, Record<string, string>> = { ...built };
    const { releases, spawn } = jobs(checkout(), docker({ labels }).run);
    const { job } = await releases.start('p-a', { ...REQUEST, phase: 'push' });
    await spawned(spawn);
    labels['localhost:5000/relay/app:latest'] = { ...release, 'relay.release.key': 'release-1.5.0' };
    spawn.processes[0]?.exit(0);
    await ended(releases, 'p-a', job.id);
    expect(spawn.processes.map((p) => p.line)).toEqual(['docker push localhost:5000/relay/app:1.4.0']);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'failed', message: expect.stringContaining('relay/app:latest is no longer the image') });
  });
});

describe('registry credentials', () => {
  const AUTH = { username: 'robot', password: 'sentinel-s3cret' };
  const BASIC = Buffer.from('robot:sentinel-s3cret').toString('base64');
  const LEAKY = `denied for sentinel-s3cret (Basic ${BASIC})\n`;

  /** The private DOCKER_CONFIG folder a started command was given, read while the command is still running. */
  const configOf = (extraEnv: Readonly<Record<string, string>> | undefined): string => extraEnv?.['DOCKER_CONFIG'] ?? '';

  test('credentials sent to the route reach Docker only through a private 0600 DOCKER_CONFIG, and never the job it answers', async () => {
    const run = docker();
    const { releases, spawn } = jobs(checkout(), run.run);
    const updater = new Updater({ config: testConfig(relayHome()), run: run.run, clock: fakeClock(), healthy: async () => true, latestDigest: async () => null, latestVersion: async () => null });
    const previews = new Previews({ run: run.run, projectPath: () => null, worktreesRoot: () => '/relay/worktrees', host: '127.0.0.1' });
    const server = await listenApi({ token: TOKEN, updater, previews, run: run.run, projectPath: () => null, releases }, '127.0.0.1', 0);
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases/p-a/jobs`;
      const headers = { 'x-updater-token': TOKEN };
      const started = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...REQUEST, auth: AUTH }) });
      expect(started.status).toBe(202);
      const { job } = (await started.json()) as { job: { id: string } };
      await spawned(spawn);
      const dir = configOf(spawn.processes[0]?.extraEnv);
      expect(statSync(join(dir, 'config.json')).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))).toEqual({ auths: { 'localhost:5000': { auth: BASIC } } });
      spawn.processes[0]?.write(LEAKY);
      spawn.processes[0]?.exit(1);
      await ended(releases, 'p-a', job.id);

      const answered = await (await fetch(`${url}/${job.id}`, { headers })).text();
      expect(answered).toContain('denied for *** (Basic ***)');
      expect(answered).not.toContain('sentinel-s3cret');
      expect(answered).not.toContain(BASIC);
      expect(existsSync(dir)).toBe(false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('a cancelled or throwing job removes its credentials folder and redacts the secret from its message', async () => {
    const cancelled = jobs();
    const first = await cancelled.releases.start('p-a', REQUEST, AUTH);
    await spawned(cancelled.spawn);
    const dir = configOf(cancelled.spawn.processes[0]?.extraEnv);
    expect(existsSync(dir)).toBe(true);
    cancelled.releases.cancel('p-a', first.job.id);
    await ended(cancelled.releases, 'p-a', first.job.id);
    expect(existsSync(dir)).toBe(false);

    const throwing = scriptedDocker(() => {
      throw new Error(LEAKY.trim());
    });
    const { releases } = jobs(checkout(), throwing.run);
    const { job } = await releases.start('p-a', { ...REQUEST, phase: 'push' }, AUTH);
    await ended(releases, 'p-a', job.id);
    const done = releases.get('p-a', job.id);
    expect(done).toMatchObject({ state: 'failed', message: expect.stringContaining('denied for *** (Basic ***)') });
    expect(JSON.stringify(done)).not.toContain('sentinel-s3cret');
  });
});

describe('bounds', () => {
  test('keeps at most the cap of jobs, dropping the least recently used and never a running one, each with an 8 KB tail of whole characters', async () => {
    const dir = checkout();
    const spawn = scriptedSpawn();
    const releases = new ReleaseJobs({
      run: withArchive(dir, docker().run, []), spawn: spawn.spawn, projectPath: () => dir, worktreesRoot: () => join(dir, '..', 'worktrees'), maxJobs: 3,
    });
    const running = (await releases.start('p-b', REQUEST)).job; // never finishes: protected from eviction
    await spawned(spawn);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { job } = await releases.start('p-a', { ...REQUEST, idempotencyKey: `k-${i}` });
      ids.push(job.id);
      await spawned(spawn, i + 2);
      spawn.processes[i + 1]?.write(`a${'é'.repeat(5_000)}THE END`);
      spawn.processes[i + 1]?.exit(0);
      await ended(releases, 'p-a', job.id);
      if (i === 1) releases.get('p-a', ids[0] ?? ''); // job 0 read again before the cap is exceeded: it outlives job 1
    }
    expect(releases.get('p-b', running.id).state).toBe('running');
    expect(releases.get('p-a', ids[0] ?? '').state).toBe('succeeded');
    expect(() => releases.get('p-a', ids[1] ?? '')).toThrow(expect.objectContaining({ status: 404 }));
    const { output } = releases.get('p-a', ids[2] ?? '');
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(TAIL_BYTES);
    expect(output.endsWith('THE END')).toBe(true);
    expect(output).not.toContain('\uFFFD');
    spawn.processes[0]?.exit(0);
    await ended(releases, 'p-b', running.id);
  });
});

describe('verify', () => {
  const VERIFY = { ...REQUEST, phase: 'verify', verifyCommand: './scripts/verify.sh {{image}} && echo {{image}}' } as const;

  test('runs the command in the source tree with the image expanded, the release facts exported and no registry credential, which it refuses outright', async () => {
    const { releases, spawn, sources } = jobs(checkout(), docker({ labels: built }).run);
    const { job } = await releases.start('p-a', { ...VERIFY, imageId: 'updater' });
    await spawned(spawn);
    await expect(releases.start('p-a', VERIFY, { username: 'robot', password: 'pw' })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('never takes registry credentials') });
    const [proc] = spawn.processes;
    expect(proc?.line).toBe('sh -c ./scripts/verify.sh localhost:5000/relay/app:1.4.0 && echo localhost:5000/relay/app:1.4.0');
    expect(proc?.cwd).toBe(sources[0]);
    expect(proc?.extraEnv).toEqual({
      RELAY_BUILT_IMAGE: 'localhost:5000/relay/app:1.4.0', RELAY_RELEASE_VERSION: '1.4.0', RELAY_RELEASE_COMMIT: 'abc1234def', RELAY_IMAGE_ID: 'updater',
    });
    expect(proc?.omitEnv).toEqual(expect.arrayContaining(['DOCKER_CONFIG', 'NODE_ENV']));
    proc?.exit(0);
    await ended(releases, 'p-a', job.id);
    expect(releases.get('p-a', job.id)).toMatchObject({ phase: 'verify', state: 'succeeded', digest: null });
    expect(existsSync(sources[0] ?? '')).toBe(false);
  });

  test('{{image}} expands only to a reference without shell metacharacters', () => {
    expect(expandVerifyCommand('docker run {{image}} a; b {{image}}', 'reg:5000/a/b:1.0.0')).toBe('docker run reg:5000/a/b:1.0.0 a; b reg:5000/a/b:1.0.0');
    for (const unsafe of ['a b', 'x;rm', '$(id)', "a'b", 'a"b', '`id`', '-rf', '', 'a\nb']) {
      expect(() => expandVerifyCommand('echo {{image}}', unsafe), unsafe).toThrow(expect.objectContaining({ status: 400 }));
    }
  });
});

describe('commands', () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const leader = 'const { spawn } = require("node:child_process"); const g = spawn(process.execPath, ["-e", \'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)\'], { stdio: "inherit" }); console.log("grandchild " + g.pid); setInterval(() => {}, 1000)';
  const pidOf = (output: string): number => Number(/grandchild (\d+)/.exec(output)?.[1]);

  test('a timed-out command and the grandchild that ignores SIGTERM are both killed through the process group', async () => {
    const run = commandRunner({ PATH: process.env['PATH'] }, 50);
    const result = await run(process.execPath, ['-e', leader], 500);
    const pid = pidOf(result.output);
    expect(result).toMatchObject({ code: 1, output: expect.stringContaining('took more than 1 second, so Relay stopped waiting') });
    expect(Number.isInteger(pid)).toBe(true);
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
  });

  test('a cancel signals the whole process group, so a grandchild that ignores SIGTERM dies too', async () => {
    const spawn = commandSpawner({ PATH: process.env['PATH'] }, 50);
    const command = spawn(process.execPath, ['-e', leader], { timeoutMs: 10_000 });
    let output = '';
    await vi.waitFor(() => expect(Number.isInteger(pidOf((output = command.tail())))).toBe(true));
    const pid = pidOf(output);
    command.cancel();
    expect(await command.done).toMatchObject({ cancelled: true, timedOut: false });
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
  });

  test('runs in the given directory and withholds omitted variables such as DOCKER_CONFIG, while extraEnv still applies', async () => {
    const dir = realpathSync(scratch());
    const spawn = commandSpawner({ PATH: process.env['PATH'], DOCKER_CONFIG: '/creds', KEPT: 'yes' });
    const script = 'console.log(JSON.stringify([process.cwd(), process.env.DOCKER_CONFIG ?? null, process.env.KEPT, process.env.EXTRA]))';
    const done = await spawn(process.execPath, ['-e', script], { timeoutMs: 10_000, cwd: dir, omitEnv: ['DOCKER_CONFIG'], extraEnv: { EXTRA: 'added' } }).done;
    expect(JSON.parse(done.output)).toEqual([dir, null, 'yes', 'added']);
  });
});

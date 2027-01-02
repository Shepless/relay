import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Updater } from './apply';
import { commandRunner, commandSpawner, TAIL_BYTES, type RunCommand } from './commands';
import { fakeClock, relayHome, scratch, scriptedDocker, scriptedSpawn, testConfig, TOKEN } from './fixture';
import { listenApi } from './http';
import { Previews } from './previews';
import { expandVerifyCommand, recipeDigest, releaseJobId, ReleaseJobs, sweepReleaseSources, tagsToRemove } from './release-jobs';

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

describe('input validation', () => {
  test('flag injection or a malformed registry, image, version, commitId or idempotencyKey is refused with 400 before Docker runs', async () => {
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
    };
    for (const [name, values] of Object.entries(bad)) {
      for (const value of values) {
        await expect(releases.start('p-a', { ...REQUEST, [name]: value }), `${name}=${String(value)}`).rejects.toMatchObject({ status: 400 });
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

  test('accepts v-prefixed semver versions as well as bare semver', async () => {
    const { releases, spawn } = jobs();
    const { status, job } = await releases.start('p-a', { ...REQUEST, version: 'v3.1.0', idempotencyKey: 'release-v3.1.0' });
    expect(status).toBe(202);
    expect(job.image).toBe('localhost:5000/relay/app:v3.1.0');
    await spawned(spawn);
    expect(spawn.processes[0]?.line).toContain('--build-arg RELAY_VERSION=v3.1.0');
    expect(spawn.processes[0]?.line).toContain('-t localhost:5000/relay/app:v3.1.0');
    spawn.processes[0]?.exit(0);
    await ended(releases, 'p-a', job.id);
    expect(releases.get('p-a', job.id).state).toBe('succeeded');
  });

  test('the job id hashes the project, key, phase, commit and build recipe, so a changed recipe names a new job', () => {
    const id = releaseJobId('p-a', REQUEST);
    expect(id).toMatch(/^[0-9a-f]{24}$/);
    expect(releaseJobId('p-a', { ...REQUEST, dockerfile: 'Dockerfile', context: '.' })).toBe(id);
    const changes: Partial<Parameters<typeof releaseJobId>[1]>[] = [
      { phase: 'push' }, { commitId: 'abc1234def0' }, { registry: 'localhost:5001' }, { image: 'relay/other' }, { version: '1.4.1' },
      { dockerfile: 'Other.Dockerfile' }, { context: 'app' },
    ];
    const changed = [releaseJobId('p-b', REQUEST), ...changes.map((change) => releaseJobId('p-a', { ...REQUEST, ...change }))];
    expect(new Set([id, ...changed]).size).toBe(changed.length + 1);
  });
});

describe('build', () => {
  test('builds with BuildKit, RELAY_VERSION, inline cache, cache-from :latest, release labels and both tags, then succeeds', async () => {
    const { releases, spawn, sources } = jobs();
    const { status, job } = await releases.start('p-a', REQUEST);
    expect(status).toBe(202);
    const [src = ''] = sources;
    expect(job).toMatchObject({ state: 'running', phase: 'build', image: 'localhost:5000/relay/app:1.4.0', id: releaseJobId('p-a', REQUEST) });
    await spawned(spawn);

    expect(spawn.processes.map((p) => p.line)).toEqual([[
      'docker build', `-f ${join(src, 'Dockerfile')}`,
      '--build-arg RELAY_VERSION=1.4.0', '--build-arg BUILDKIT_INLINE_CACHE=1',
      '--cache-from localhost:5000/relay/app:latest',
      '--label relay.release.key=release-1.4.0', '--label relay.release.commit=abc1234def', `--label relay.release.recipe=${recipeDigest()}`,
      '-t localhost:5000/relay/app:1.4.0', '-t localhost:5000/relay/app:latest', src,
    ].join(' ')]);
    expect(spawn.processes[0]?.extraEnv).toEqual({ DOCKER_BUILDKIT: '1' });

    spawn.processes[0]?.write('#1 DONE\n');
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'running', output: '#1 DONE\n' });
    spawn.processes[0]?.exit(0);
    await ended(releases, 'p-a', job.id);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'succeeded', skipped: false, output: '#1 DONE\n', message: null });
  });

  test('a build context inside the checkout is passed as its real path', async () => {
    const { releases, spawn, sources } = jobs();
    await releases.start('p-a', { ...REQUEST, context: 'app', dockerfile: './Dockerfile' });
    await spawned(spawn);
    expect(spawn.processes[0]?.line.endsWith(` ${join(sources[0] ?? '', 'app')}`)).toBe(true);
  });

  test('an image already labelled with this key and commit is not rebuilt (as after a sidecar restart)', async () => {
    const labels = { 'localhost:5000/relay/app:1.4.0': { 'relay.release.key': 'release-1.4.0', 'relay.release.commit': 'abc1234def', 'relay.release.recipe': recipeDigest() } };
    const scripted = docker({ labels });
    const { releases, spawn } = jobs(checkout(), scripted.run);
    const { job } = await releases.start('p-a', REQUEST);
    await ended(releases, 'p-a', job.id);
    expect(spawn.processes).toEqual([]);
    expect(scripted.calls).toContain('docker tag localhost:5000/relay/app:1.4.0 localhost:5000/relay/app:latest'); // :latest re-pointed at this version
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'succeeded', skipped: true });

    // the same tag built from another commit is rebuilt
    const other = jobs(checkout(), docker({ labels }).run);
    await other.releases.start('p-a', { ...REQUEST, commitId: 'fff0000' });
    await spawned(other.spawn);
  });

  test('an image built from another Dockerfile or context is rebuilt even at the same key and commit', async () => {
    const labels = { 'localhost:5000/relay/app:1.4.0': { 'relay.release.key': 'release-1.4.0', 'relay.release.commit': 'abc1234def', 'relay.release.recipe': recipeDigest() } };
    for (const change of [{ dockerfile: 'Other.Dockerfile' }, { context: 'app' }]) {
      const checkoutDir = checkout();
      writeFileSync(join(checkoutDir, 'Other.Dockerfile'), 'FROM scratch\n');
      const { releases, spawn } = jobs(checkoutDir, docker({ labels }).run);
      await releases.start('p-a', { ...REQUEST, ...change });
      await spawned(spawn);
    }
  });

  test('a second start of a running build attaches to it instead of building again', async () => {
    const { releases, spawn } = jobs();
    const first = await releases.start('p-a', REQUEST);
    await spawned(spawn);
    const second = await releases.start('p-a', { ...REQUEST });
    expect(second.status).toBe(200);
    expect(second.job.id).toBe(first.job.id);
    expect(spawn.processes).toHaveLength(1);

    spawn.processes[0]?.exit(0);
    await ended(releases, 'p-a', first.job.id);
  });

  test('a failed build is reported and runs again when started again', async () => {
    const { releases, spawn } = jobs();
    const { job } = await releases.start('p-a', REQUEST);
    await spawned(spawn);
    spawn.processes[0]?.write('ERROR: failed to solve\n');
    spawn.processes[0]?.exit(1);
    await ended(releases, 'p-a', job.id);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'failed', message: 'The image build failed', output: 'ERROR: failed to solve\n' });

    expect((await releases.start('p-a', REQUEST)).status).toBe(202);
    await spawned(spawn, 2);
  });

  test('cancel sends the running build SIGTERM and the job ends cancelled', async () => {
    const { releases, spawn } = jobs();
    const { job } = await releases.start('p-a', REQUEST);
    await spawned(spawn);
    expect(releases.cancel('p-a', job.id).state).toBe('running');
    expect(spawn.processes[0]?.cancelled()).toBe(true);
    await ended(releases, 'p-a', job.id);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'cancelled', message: 'Cancelled' });
    // cancelling a finished job changes nothing
    expect(releases.cancel('p-a', job.id).state).toBe('cancelled');
    expect(() => releases.cancel('p-b', job.id)).toThrow(expect.objectContaining({ status: 404 }));
  });

  test('a cancel before the build command starts stops the job without running it', async () => {
    const { releases, spawn } = jobs();
    const { job } = await releases.start('p-a', REQUEST);
    releases.cancel('p-a', job.id);
    await ended(releases, 'p-a', job.id);
    expect(spawn.processes).toEqual([]);
    expect(releases.get('p-a', job.id).state).toBe('cancelled');
  });

  test('another release job of the same project is refused with 409 while one runs; other projects are not held', async () => {
    const { releases, spawn } = jobs();
    const { job } = await releases.start('p-a', REQUEST);
    await spawned(spawn);
    await expect(releases.start('p-a', { ...REQUEST, idempotencyKey: 'release-1.5.0', version: '1.5.0' })).rejects.toMatchObject({ status: 409 });
    await expect(releases.start('p-a', { ...REQUEST, phase: 'push' })).rejects.toMatchObject({ status: 409 });
    expect((await releases.start('p-b', REQUEST)).status).toBe(202);

    spawn.processes[0]?.exit(0);
    await ended(releases, 'p-a', job.id);
    expect((await releases.start('p-a', { ...REQUEST, idempotencyKey: 'release-1.5.0', version: '1.5.0' })).status).toBe(202);
  });
});

describe('clean source', () => {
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

  test('without a worktree the build reads a git archive of the commit, never the dirty checkout, and the temp dir goes when the job ends', async () => {
    const { releases, spawn, commitId } = repo();
    const { job } = await releases.start('p-a', { ...REQUEST, commitId });
    await spawned(spawn);
    const built = builtFrom(spawn.processes[0]?.line);
    expect(built).toMatchObject({ dockerfile: 'FROM scratch\n', secret: false });
    spawn.processes[0]?.exit(0);
    await ended(releases, 'p-a', job.id);
    expect(releases.get('p-a', job.id).state).toBe('succeeded');
    expect(existsSync(built.context)).toBe(false);
  });

  test('the temp archive is also deleted when the build fails or is cancelled, or the commit is unknown', async () => {
    const { releases, spawn, commitId } = repo();
    const first = await releases.start('p-a', { ...REQUEST, commitId });
    await spawned(spawn);
    const failed = builtFrom(spawn.processes[0]?.line).context;
    spawn.processes[0]?.exit(1);
    await ended(releases, 'p-a', first.job.id);
    expect(existsSync(failed)).toBe(false);

    const { job } = await releases.start('p-a', { ...REQUEST, commitId, idempotencyKey: 'again' });
    await spawned(spawn, 2);
    const cancelled = builtFrom(spawn.processes[1]?.line).context;
    releases.cancel('p-a', job.id);
    await ended(releases, 'p-a', job.id);
    expect(existsSync(cancelled)).toBe(false);

    await expect(releases.start('p-a', { ...REQUEST, commitId: 'deadbeef', idempotencyKey: 'bad' })).rejects.toMatchObject({ status: 400 });
    expect(spawn.processes).toHaveLength(2);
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
});

describe('push', () => {
  const release = { 'relay.release.key': 'release-1.4.0', 'relay.release.commit': 'abc1234def', 'relay.release.recipe': recipeDigest() };
  const built = { 'localhost:5000/relay/app:1.4.0': release, 'localhost:5000/relay/app:latest': release };

  test('pushes :version and :latest, answers the pushed digest, and keeps only the newest 3 semver tags', async () => {
    const run = docker({ labels: built, tags: ['latest', '1.0.0', '1.4.0', '1.3.9', '1.10.0-rc.1', '1.2.0', '<none>', 'dev'] });
    const { releases, spawn } = jobs(checkout(), run.run, scriptedSpawn(() => ({ code: 0, output: 'pushed\n' })));
    const { job } = await releases.start('p-a', { ...REQUEST, phase: 'push' });
    await ended(releases, 'p-a', job.id);

    expect(spawn.processes.map((p) => p.line)).toEqual(['docker push localhost:5000/relay/app:1.4.0', 'docker push localhost:5000/relay/app:latest']);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'succeeded', digest: `localhost:5000/relay/app@sha256:${'d'.repeat(64)}`, output: 'pushed\npushed\n' });
    expect(run.calls.filter((call) => call.startsWith('docker rmi'))).toEqual(['docker rmi localhost:5000/relay/app:1.2.0', 'docker rmi localhost:5000/relay/app:1.0.0']);
    expect(run.calls).toContain('docker image ls --format {{.Tag}} localhost:5000/relay/app');
  });

  test('cleanup never removes a tag built for this release, which a sibling fixed-tag image may still have to push', async () => {
    const mine = { 'relay.release.key': 'release-1.4.0', 'relay.release.commit': 'abc1234def', 'relay.release.recipe': recipeDigest() };
    const run = docker({ labels: { ...built, 'localhost:5000/relay/app:1.1.0': mine, 'localhost:5000/relay/app:1.0.0': { 'relay.release.key': 'old' } }, tags: ['1.4.0', '1.3.0', '1.2.0', '1.1.0', '1.0.0'] });
    const { releases } = jobs(checkout(), run.run, scriptedSpawn(() => ({ code: 0, output: '' })));
    const { job } = await releases.start('p-a', { ...REQUEST, phase: 'push' });
    await ended(releases, 'p-a', job.id);
    expect(run.calls.filter((call) => call.startsWith('docker rmi'))).toEqual(['docker rmi localhost:5000/relay/app:1.0.0']);
  });

  test('a cleanup that fails does not fail the push', async () => {
    const base = docker({ labels: built, tags: ['1.0.0', '1.1.0', '1.2.0', '1.4.0'] });
    const run: typeof base.run = async (cmd, args, ms) => (args[0] === 'rmi' ? { code: 1, output: 'image is in use' } : base.run(cmd, args, ms));
    const { releases } = jobs(checkout(), run, scriptedSpawn(() => ({ code: 0, output: '' })));
    const { job } = await releases.start('p-a', { ...REQUEST, phase: 'push' });
    await ended(releases, 'p-a', job.id);
    expect(releases.get('p-a', job.id).state).toBe('succeeded');
  });

  test('a Docker Hub push answers its bare RepoDigest, which Docker records without the registry host', async () => {
    const hub = { ...REQUEST, registry: 'docker.io', image: 'shepless/relay', phase: 'push' } as const;
    const digest = `shepless/relay@sha256:${'e'.repeat(64)}`;
    const base = docker({ labels: { 'docker.io/shepless/relay:1.4.0': release, 'docker.io/shepless/relay:latest': release } });
    const run: typeof base.run = (cmd, args, ms) => (args[3]?.includes('RepoDigests') ? Promise.resolve({ code: 0, output: JSON.stringify(['other/repo@sha256:0', digest]) }) : base.run(cmd, args, ms));
    const { releases } = jobs(checkout(), run, scriptedSpawn(() => ({ code: 0, output: '' })));
    const { job } = await releases.start('p-a', hub);
    await ended(releases, 'p-a', job.id);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'succeeded', digest });
  });

  test('polling a push between steps or during post-push inspect neither duplicates nor drops step output', async () => {
    const base = docker({ labels: built });
    let releaseDigest: (() => void) | undefined;
    const run: typeof base.run = async (cmd, args, ms) => {
      if (args[0] === 'image' && args[1] === 'inspect' && args[3]?.includes('RepoDigests')) {
        await new Promise<void>((resolve) => {
          releaseDigest = resolve;
        });
      }
      return base.run(cmd, args, ms);
    };
    const { releases } = jobs(checkout(), run, scriptedSpawn(() => ({ code: 0, output: 'line\n' })));
    const { job } = await releases.start('p-a', { ...REQUEST, phase: 'push' });
    await vi.waitFor(() => expect(releaseDigest).toBeDefined());
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'running', output: 'line\nline\n' });
    releaseDigest?.();
    await ended(releases, 'p-a', job.id);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'succeeded', output: 'line\nline\n' });
  });

  test('pushing an image that was not built for this release fails without pushing', async () => {
    const { releases, spawn } = jobs(checkout(), docker({ labels: {} }).run);
    const { job } = await releases.start('p-a', { ...REQUEST, phase: 'push' });
    await ended(releases, 'p-a', job.id);
    expect(spawn.processes).toEqual([]);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'failed', message: expect.stringContaining('Press Retry to build it again') });
  });

  test('a shared tag another build has moved since fails the push before any tag is pushed', async () => {
    const moved = { ...release, 'relay.release.key': 'release-1.5.0' };
    const { releases, spawn } = jobs(checkout(), docker({ labels: { ...built, 'localhost:5000/relay/app:latest': moved } }).run);
    const { job } = await releases.start('p-a', { ...REQUEST, phase: 'push' });
    await ended(releases, 'p-a', job.id);
    expect(spawn.processes).toEqual([]);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'failed', message: expect.stringContaining('relay/app:latest is no longer the image') });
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

  test('tagsToRemove keeps the current version and the newest others, in semver order, ignoring non-semver tags', () => {
    expect(tagsToRemove(['1.0.0', '2.0.0', '10.0.0', '9.0.0', '3.0.0', 'latest'], '10.0.0')).toEqual(['2.0.0', '1.0.0']);
    expect(tagsToRemove(['v1.0.0', 'v2.0.0', 'v10.0.0', 'v9.0.0', 'latest'], 'v10.0.0')).toEqual(['v1.0.0']);
    expect(tagsToRemove(['1.0.0', '1.0.0-rc.2', '1.0.0-rc.10', '1.0.0-beta'], '1.0.0')).toEqual(['1.0.0-beta']);
    // an older current version is kept even when three newer ones exist
    expect(tagsToRemove(['3.0.0', '4.0.0', '5.0.0', '1.0.0'], '1.0.0')).toEqual(['3.0.0']);
    expect(tagsToRemove(['1.0.0', '1.1.0'], '1.1.0')).toEqual([]);
  });
});

describe('registry credentials', () => {
  const AUTH = { username: 'robot', password: 'sentinel-s3cret' };
  const BASIC = Buffer.from('robot:sentinel-s3cret').toString('base64');
  const LEAKY = `denied for sentinel-s3cret (Basic ${BASIC})\n`;
  const release = { 'relay.release.key': 'release-1.4.0', 'relay.release.commit': 'abc1234def', 'relay.release.recipe': recipeDigest() };
  const built = { 'localhost:5000/relay/app:1.4.0': release, 'localhost:5000/relay/app:latest': release };

  /** The private DOCKER_CONFIG folder a started command was given, read while the command is still running. */
  const configOf = (extraEnv: Readonly<Record<string, string>> | undefined): string => extraEnv?.['DOCKER_CONFIG'] ?? '';

  test('a push runs both pushes through one 0600 DOCKER_CONFIG, removed afterwards, and neither the job nor its output keeps the secret', async () => {
    const { releases, spawn } = jobs(checkout(), docker({ labels: built }).run);
    const { job } = await releases.start('p-a', { ...REQUEST, phase: 'push' }, AUTH);
    await vi.waitFor(() => expect(spawn.processes).toHaveLength(1));
    const dir = configOf(spawn.processes[0]?.extraEnv);
    expect(statSync(join(dir, 'config.json')).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))).toEqual({ auths: { 'localhost:5000': { auth: BASIC } } });
    spawn.processes[0]?.write(LEAKY);
    expect(JSON.stringify(releases.get('p-a', job.id))).not.toContain('sentinel-s3cret');
    spawn.processes[0]?.exit(0);
    await vi.waitFor(() => expect(spawn.processes).toHaveLength(2));
    expect(configOf(spawn.processes[1]?.extraEnv)).toBe(dir);
    spawn.processes[1]?.exit(0);
    await vi.waitFor(() => expect(releases.get('p-a', job.id).state).toBe('succeeded'));

    expect(existsSync(dir)).toBe(false);
    const done = releases.get('p-a', job.id);
    expect(JSON.stringify(done)).not.toContain('sentinel-s3cret');
    expect(JSON.stringify(done)).not.toContain(BASIC);
    expect(done.output).toContain('denied for *** (Basic ***)');
    expect(Object.keys(done)).not.toContain('auth');
  });

  test('a failed build redacts the secret from its output and message, and removes the folder', async () => {
    const { releases, spawn } = jobs();
    const { job } = await releases.start('p-a', REQUEST, AUTH);
    await vi.waitFor(() => expect(spawn.processes).toHaveLength(1));
    const dir = configOf(spawn.processes[0]?.extraEnv);
    expect(spawn.processes[0]?.extraEnv).toMatchObject({ DOCKER_BUILDKIT: '1' });
    expect(existsSync(dir)).toBe(true);
    spawn.processes[0]?.write(LEAKY);
    spawn.processes[0]?.exit(1);
    await vi.waitFor(() => expect(releases.get('p-a', job.id).state).toBe('failed'));

    expect(existsSync(dir)).toBe(false);
    const done = releases.get('p-a', job.id);
    expect(done).toMatchObject({ state: 'failed', message: 'The image build failed' });
    expect(JSON.stringify(done)).not.toContain('sentinel-s3cret');
    expect(JSON.stringify(done)).not.toContain(BASIC);
  });

  test('a command that throws the secret fails with it redacted from the message, and removes the folder', async () => {
    const throwing = scriptedDocker(() => {
      throw new Error(LEAKY.trim());
    });
    const { releases, spawn } = jobs(checkout(), throwing.run);
    const { job } = await releases.start('p-a', { ...REQUEST, phase: 'push' }, AUTH);
    await vi.waitFor(() => expect(releases.get('p-a', job.id).state).toBe('failed'));

    const done = releases.get('p-a', job.id);
    expect(spawn.processes).toEqual([]);
    expect(done).toMatchObject({ state: 'failed', message: expect.stringContaining('denied for *** (Basic ***)') });
    expect(JSON.stringify(done)).not.toContain('sentinel-s3cret');
    expect(JSON.stringify(done)).not.toContain(BASIC);
  });

  test('a cancelled build removes the folder', async () => {
    const { releases, spawn } = jobs();
    const { job } = await releases.start('p-a', REQUEST, AUTH);
    await vi.waitFor(() => expect(spawn.processes).toHaveLength(1));
    const dir = configOf(spawn.processes[0]?.extraEnv);
    expect(existsSync(dir)).toBe(true);
    releases.cancel('p-a', job.id);
    await vi.waitFor(() => expect(releases.get('p-a', job.id).state).toBe('cancelled'));
    expect(existsSync(dir)).toBe(false);
  });

  test('without credentials no DOCKER_CONFIG is set', async () => {
    const { releases, spawn } = jobs(checkout(), docker({ labels: built }).run, scriptedSpawn(() => ({ code: 0, output: '' })));
    const { job } = await releases.start('p-a', { ...REQUEST, phase: 'push' });
    await ended(releases, 'p-a', job.id);
    expect(spawn.processes.map((p) => p.extraEnv)).toEqual([{}, {}]);
  });
});

describe('bounds', () => {
  test('keeps at most the cap of jobs, dropping the least recently used and never a running one', async () => {
    const cap = 3;
    const dir = checkout();
    const spawn = scriptedSpawn();
    const releases = new ReleaseJobs({
      run: withArchive(dir, docker().run, []), spawn: spawn.spawn, projectPath: () => dir, worktreesRoot: () => join(dir, '..', 'worktrees'), maxJobs: cap,
    });
    const running = (await releases.start('p-b', REQUEST)).job; // never finishes: protected from eviction
    await spawned(spawn);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { job } = await releases.start('p-a', { ...REQUEST, idempotencyKey: `k-${i}` });
      ids.push(job.id);
      await spawned(spawn, i + 2);
      spawn.processes[i + 1]?.exit(0);
      await ended(releases, 'p-a', job.id);
      if (i === 1) releases.get('p-a', ids[0] ?? ''); // job 0 read again before the cap is exceeded: it outlives job 1
    }
    expect(releases.get('p-b', running.id).state).toBe('running');
    expect(releases.get('p-a', ids[0] ?? '').state).toBe('succeeded');
    expect(() => releases.get('p-a', ids[1] ?? '')).toThrow(expect.objectContaining({ status: 404 }));
    expect(releases.get('p-a', ids[2] ?? '').state).toBe('succeeded');
    spawn.processes[0]?.exit(0);
    await ended(releases, 'p-b', running.id);
  });

  test('a job keeps only the last 8 KB of its output', async () => {
    const { releases, spawn } = jobs();
    const { job } = await releases.start('p-a', REQUEST);
    await spawned(spawn);
    spawn.processes[0]?.write(`${'x'.repeat(20_000)}THE END`);
    expect(Buffer.byteLength(releases.get('p-a', job.id).output)).toBeLessThanOrEqual(TAIL_BYTES);
    spawn.processes[0]?.exit(0);
    await ended(releases, 'p-a', job.id);
    const output = releases.get('p-a', job.id).output;
    expect(Buffer.byteLength(output)).toBe(TAIL_BYTES);
    expect(output.endsWith('THE END')).toBe(true);

    // Multi-byte UTF-8 never splits a character or exceeds 8 KB after decoding
    const utf8 = jobs();
    const { job: uJob } = await utf8.releases.start('p-a', REQUEST);
    await spawned(utf8.spawn);
    utf8.spawn.processes[0]?.write(`a${'é'.repeat(5_000)}`);
    utf8.spawn.processes[0]?.exit(0);
    await ended(utf8.releases, 'p-a', uJob.id);
    const uOut = utf8.releases.get('p-a', uJob.id).output;
    expect(Buffer.byteLength(uOut)).toBeLessThanOrEqual(TAIL_BYTES);
    expect(uOut.includes('\uFFFD')).toBe(false);
  });

  test('the real spawner keeps an 8 KB tail, uses no shell, and stops a cancelled command with SIGTERM', async () => {
    const spawn = commandSpawner({ PATH: process.env['PATH'] });
    const loud = spawn(process.execPath, ['-e', 'process.stdout.write("y".repeat(50000) + "$HOME;" + process.env.EXTRA)'], { timeoutMs: 10_000, extraEnv: { EXTRA: 'added' } });
    const done = await loud.done;
    expect(done.code).toBe(0);
    expect(Buffer.byteLength(done.output)).toBe(TAIL_BYTES);
    expect(done.output.endsWith('$HOME;added')).toBe(true);

    const slow = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => { console.log("got SIGTERM"); process.exit(143); }); console.log("ready"); setInterval(() => {}, 1000)'], { timeoutMs: 10_000 });
    await vi.waitFor(() => expect(slow.tail()).toContain('ready'), { timeout: 10_000 });
    slow.cancel();
    expect(await slow.done).toMatchObject({ code: 143, cancelled: true, timedOut: false, output: expect.stringContaining('got SIGTERM') });

    const stuck = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 50 });
    expect(await stuck.done).toMatchObject({ cancelled: false, timedOut: true });

    expect(await spawn('/no/such/docker', [], { timeoutMs: 1_000 }).done).toMatchObject({ code: 127 });
  });
});

const fixedTags = { imageId: 'signer', tags: ['46.2.3'], includeVersionArg: false } as const;
const builtLabels = (ref: string, extra: Partial<Parameters<typeof recipeDigest>[2]> = {}) => ({
  [ref]: { 'relay.release.key': 'release-1.4.0', 'relay.release.commit': 'abc1234def', 'relay.release.recipe': recipeDigest('Dockerfile', '.', extra) },
});

describe('multi-image builds', () => {
  test('a build passes its stage, platforms and one -t per explicit tag', async () => {
    const { releases, spawn, sources } = jobs();
    await releases.start('p-a', { ...REQUEST, tags: ['1.4.0', 'stable'], target: 'runtime', platforms: ['linux/amd64', 'linux/arm64'] });
    await spawned(spawn);
    const line = spawn.processes[0]?.line ?? '';
    expect(line).toContain('--build-arg RELAY_VERSION=1.4.0');
    expect(line).toContain('--target runtime --platform linux/amd64,linux/arm64 -t localhost:5000/relay/app:1.4.0 -t localhost:5000/relay/app:stable ');
    expect(line).not.toContain(':latest -t');
    expect(line.endsWith(` ${sources[0]}`)).toBe(true);
  });

  test('a fixed-tag image builds with no RELAY_VERSION and no :latest, caching from its own tag', async () => {
    const { releases, spawn } = jobs();
    const { job } = await releases.start('p-a', { ...REQUEST, ...fixedTags });
    await spawned(spawn);
    const line = spawn.processes[0]?.line ?? '';
    expect(job.image).toBe('localhost:5000/relay/app:46.2.3');
    expect(line).not.toContain('RELAY_VERSION');
    expect(line).not.toContain(':latest');
    expect(line).toContain('--cache-from localhost:5000/relay/app:46.2.3');
    expect(line).toContain('-t localhost:5000/relay/app:46.2.3 ');
  });

  test('a skipped build re-points every other tag at the built one', async () => {
    const scripted = docker({ labels: builtLabels('localhost:5000/relay/app:1.4.0') });
    const { releases, spawn } = jobs(checkout(), scripted.run);
    const { job } = await releases.start('p-a', { ...REQUEST, tags: ['1.4.0', 'latest', 'stable'] });
    await ended(releases, 'p-a', job.id);
    expect(spawn.processes).toEqual([]);
    expect(scripted.calls.filter((call) => call.startsWith('docker tag'))).toEqual([
      'docker tag localhost:5000/relay/app:1.4.0 localhost:5000/relay/app:latest',
      'docker tag localhost:5000/relay/app:1.4.0 localhost:5000/relay/app:stable',
    ]);
  });

  test('a changed stage, platform list or version-arg mode is a new recipe, and a default one keeps its old digest', () => {
    const digests = [recipeDigest(), recipeDigest('Dockerfile', '.', { target: 'runtime' }), recipeDigest('Dockerfile', '.', { platforms: ['linux/amd64'] }), recipeDigest('Dockerfile', '.', { includeVersionArg: false })];
    expect(new Set(digests).size).toBe(digests.length);
    expect(recipeDigest('Dockerfile', '.', { target: null, platforms: null, includeVersionArg: true })).toBe(recipeDigest());
    expect(releaseJobId('p-a', { ...REQUEST, imageId: 'primary', tags: ['1.4.0', 'latest'], includeVersionArg: true })).toBe(releaseJobId('p-a', REQUEST));
    expect(releaseJobId('p-a', { ...REQUEST, imageId: 'updater' })).not.toBe(releaseJobId('p-a', REQUEST));
  });

  test('a push of a fixed-tag image pushes only its tags, reads the first tag\'s digest and never prunes', async () => {
    const scripted = docker({ labels: builtLabels('localhost:5000/relay/app:46.2.3', { includeVersionArg: false }), tags: ['46.2.2', '46.2.1', '46.2.0', '46.1.0'] });
    const { releases, spawn } = jobs(checkout(), scripted.run, scriptedSpawn(() => ({ code: 0, output: '' })));
    const { job } = await releases.start('p-a', { ...REQUEST, ...fixedTags, phase: 'push' });
    await ended(releases, 'p-a', job.id);
    expect(spawn.processes.map((p) => p.line)).toEqual(['docker push localhost:5000/relay/app:46.2.3']);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'succeeded', digest: `localhost:5000/relay/app@sha256:${'d'.repeat(64)}` });
    expect(scripted.calls.some((call) => call.includes('image ls') || call.includes('rmi'))).toBe(false);
  });

  test('pruneOldTags false keeps the older semver tags of a version-tagged image, and the default removes them', async () => {
    const tags = ['1.4.0', '1.3.0', '1.2.0', '1.1.0'];
    for (const [pruneOldTags, removed] of [[false, false], [undefined, true]] as const) {
      const scripted = docker({ labels: { ...builtLabels('localhost:5000/relay/app:1.4.0'), ...builtLabels('localhost:5000/relay/app:latest') }, tags });
      const { releases } = jobs(checkout(), scripted.run, scriptedSpawn(() => ({ code: 0, output: '' })));
      const { job } = await releases.start('p-a', { ...REQUEST, phase: 'push', ...(pruneOldTags === undefined ? {} : { pruneOldTags }) });
      await ended(releases, 'p-a', job.id);
      expect(scripted.calls.includes('docker rmi localhost:5000/relay/app:1.1.0')).toBe(removed);
    }
  });

  test('a malformed image id, tag list, stage, platform list or flag is refused with 400 before Docker runs', async () => {
    const run = docker();
    const { releases, spawn } = jobs(checkout(), run.run);
    const bad: Record<string, unknown[]> = {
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
    expect(spawn.processes).toEqual([]);
    expect(run.calls).toEqual([]);
  });
});

describe('source and shutdown', () => {
  test('the archive is removed as soon as it is unpacked, and the whole source when the job ends', async () => {
    const { releases, spawn, sources } = jobs();
    const { job } = await releases.start('p-a', REQUEST);
    await spawned(spawn);
    const source = sources[0] ?? '';
    expect(readdirSync(dirname(source))).toEqual(['src']);
    spawn.processes[0]?.exit(0);
    await ended(releases, 'p-a', job.id);
    expect(existsSync(dirname(source))).toBe(false);
  });

  test('shutdown cancels the running job, waits for its source to be removed and refuses new jobs', async () => {
    const { releases, spawn, sources } = jobs();
    const { job } = await releases.start('p-a', REQUEST);
    await spawned(spawn);
    await releases.shutdown();
    expect(spawn.processes[0]?.cancelled()).toBe(true);
    expect(releases.get('p-a', job.id).state).toBe('cancelled');
    expect(existsSync(dirname(sources[0] ?? ''))).toBe(false);
    await expect(releases.start('p-b', { ...REQUEST, idempotencyKey: 'again' })).rejects.toMatchObject({ status: 409 });
  });

  describe('while the archive is being prepared', () => {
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

    test('an identical start shares the preparation and a different one is refused with 409', async () => {
      const { releases, spawn, reached, release } = paused();
      const first = releases.start('p-a', REQUEST);
      const second = releases.start('p-a', REQUEST);
      await expect(releases.start('p-a', { ...REQUEST, idempotencyKey: 'other' })).rejects.toMatchObject({ status: 409 });
      release();
      const [a, b] = await Promise.all([first, second]);
      expect(a.status).toBe(202);
      expect(b).toEqual({ status: 200, job: expect.objectContaining({ id: a.job.id }) });
      await spawned(spawn);
      expect(reached).toHaveBeenCalledTimes(1);
      await releases.shutdown();
    });
  });

  test('the start-up sweep removes only stale relay-release folders', async () => {
    const dir = scratch();
    for (const name of ['relay-release-abc', 'relay-release-def', 'keep-me']) mkdirSync(join(dir, name, 'src'), { recursive: true });
    expect(await sweepReleaseSources(dir)).toBe(2);
    expect(readdirSync(dir)).toEqual(['keep-me']);
  });
});

describe('verify', () => {
  const VERIFY = { ...REQUEST, phase: 'verify', verifyCommand: './scripts/verify.sh {{image}} && echo {{image}}' } as const;
  const built = () => docker({ labels: builtLabels('localhost:5000/relay/app:1.4.0') });
  const AUTH = { username: 'robot', password: 'sentinel-s3cret' };

  test('runs the command in the source tree with the image expanded, the release facts exported and no registry credential', async () => {
    const { releases, spawn, sources } = jobs(checkout(), built().run);
    const { job } = await releases.start('p-a', { ...VERIFY, imageId: 'updater' });
    await spawned(spawn);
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

  test('credentials are refused outright and never reach it, and the command is only for verify', async () => {
    const { releases, spawn } = jobs(checkout(), built().run);
    await expect(releases.start('p-a', VERIFY, AUTH)).rejects.toMatchObject({ status: 400, message: expect.stringContaining('never takes registry credentials') });
    await expect(releases.start('p-a', { ...VERIFY, verifyCommand: undefined })).rejects.toMatchObject({ status: 400 });
    for (const verifyCommand of ['', 'a\0b', 'a\x1bb', 'x'.repeat(5000), 7]) {
      await expect(releases.start('p-a', { ...VERIFY, verifyCommand })).rejects.toMatchObject({ status: 400 });
    }
    for (const phase of ['build', 'push']) await expect(releases.start('p-a', { ...REQUEST, phase, verifyCommand: 'true' })).rejects.toMatchObject({ status: 400 });
    expect(spawn.processes).toEqual([]);

    const ok = await releases.start('p-a', VERIFY);
    await spawned(spawn);
    expect(Object.keys(spawn.processes[0]?.extraEnv ?? {})).not.toContain('DOCKER_CONFIG');
    spawn.processes[0]?.exit(0);
    await ended(releases, 'p-a', ok.job.id);
  });

  test('an unreachable daemon, a second release and a failed archive are worded plainly, raw text left in the output or the log', async () => {
    // verbatim from `docker ps` 29.10.2 against a socket nothing listens on
    const down = 'failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory\n';
    const { releases, spawn } = jobs();
    const { job } = await releases.start('p-a', REQUEST);
    await spawned(spawn);
    await expect(releases.start('p-a', { ...REQUEST, idempotencyKey: 'release-9' })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/^Another image build for this project is still running\./) });
    spawn.processes[0]?.write(down);
    spawn.processes[0]?.exit(1);
    await ended(releases, 'p-a', job.id);
    expect(releases.get('p-a', job.id)).toMatchObject({ message: 'Docker isn’t running, or Relay can’t reach it', output: down });

    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const unarchivable = new ReleaseJobs({ run: async () => ({ code: 128, output: 'fatal: not a valid object name' }), spawn: spawn.spawn, projectPath: () => checkout(), worktreesRoot: () => '/w' });
    await expect(unarchivable.start('p-a', REQUEST)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^Relay could not prepare a clean copy[^]*free disk space$/) });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('not a valid object name'));
    logged.mockRestore();
  });

  test('a non-zero exit fails the job with the command\'s output kept', async () => {
    const { releases, spawn } = jobs(checkout(), built().run);
    const { job } = await releases.start('p-a', VERIFY);
    await spawned(spawn);
    spawn.processes[0]?.write('smoke test failed\n');
    spawn.processes[0]?.exit(3);
    await ended(releases, 'p-a', job.id);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'failed', message: 'Your verify command failed (exit code 3)', output: 'smoke test failed\n' });
  });

  test('a command that times out fails the job as timed out', async () => {
    const timedOut: ConstructorParameters<typeof ReleaseJobs>[0]['spawn'] = () => ({
      done: Promise.resolve({ code: 143, output: '', cancelled: false, timedOut: true }), tail: () => '', cancel: () => undefined,
    });
    const dir = checkout();
    const releases = new ReleaseJobs({ run: withArchive(dir, built().run, []), spawn: timedOut, projectPath: () => dir, worktreesRoot: () => join(dir, '..', 'worktrees') });
    const { job } = await releases.start('p-a', VERIFY);
    await ended(releases, 'p-a', job.id);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'failed', message: 'Your verify command took more than 5 minutes, so Relay stopped waiting' });
  });

  test('an image that was not built for this release is not verified', async () => {
    const { releases, spawn } = jobs(checkout(), docker().run);
    const { job } = await releases.start('p-a', VERIFY);
    await ended(releases, 'p-a', job.id);
    expect(spawn.processes).toEqual([]);
    expect(releases.get('p-a', job.id)).toMatchObject({ state: 'failed', message: expect.stringContaining('Press Retry to build it again') });
  });

  test('{{image}} expands everywhere and only to a reference without shell metacharacters', () => {
    expect(expandVerifyCommand('docker run {{image}} a; b {{image}}', 'reg:5000/a/b:1.0.0')).toBe('docker run reg:5000/a/b:1.0.0 a; b reg:5000/a/b:1.0.0');
    for (const unsafe of ['a b', 'x;rm', '$(id)', "a'b", 'a"b', '`id`', '-rf', '', 'a\nb']) {
      expect(() => expandVerifyCommand('echo {{image}}', unsafe), unsafe).toThrow(expect.objectContaining({ status: 400 }));
    }
  });
});

describe('commandRunner', () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test('a timed-out command and the grandchild that ignores SIGTERM are both killed through the process group', async () => {
    const grandchild = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)';
    const leader = `const { spawn } = require("node:child_process"); const g = spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "inherit" }); console.log("grandchild " + g.pid); setInterval(() => {}, 1000)`;
    const run = commandRunner({ PATH: process.env['PATH'] }, 50);
    const result = await run(process.execPath, ['-e', leader], 500);
    const pid = Number(/grandchild (\d+)/.exec(result.output)?.[1]);
    expect(result).toMatchObject({ code: 1, output: expect.stringContaining('took more than 1 second, so Relay stopped waiting') });
    expect(Number.isInteger(pid)).toBe(true);
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
  });

  test('a command that prints more than is kept runs to its end and hands back the end of it', async () => {
    const script = 'const line = "é".repeat(1023) + "\\n"; for (let n = 0; n < 3000; n += 1) process.stdout.write(line); process.stdout.write("the end\\n")';
    const { code, output } = await commandRunner({ PATH: process.env['PATH'] })(process.execPath, ['-e', script], 60_000);
    expect(code).toBe(0);
    expect(output.startsWith('[earlier output left out]\n')).toBe(true);
    expect(output).toContain('the end\n');
    expect(output).not.toContain('\uFFFD');
    expect(Buffer.byteLength(output)).toBeGreaterThan(4 * 1024 * 1024 - 8);
    expect(Buffer.byteLength(output)).toBeLessThan(4 * 1024 * 1024 + 64);
  });

  test('a timed-out command that traps SIGTERM and exits 0 still reports failure', async () => {
    const script = 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000)';
    const result = await commandRunner({ PATH: process.env['PATH'] }, 50)(process.execPath, ['-e', script], 300);
    expect(result).toMatchObject({ code: 1, output: expect.stringContaining('took more than 1 second, so Relay stopped waiting') });
  });
});

describe('commandSpawner', () => {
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

  test.each(['timeout', 'cancel'] as const)('a %s signals the whole process group, so a grandchild that ignores SIGTERM dies too', async (how) => {
    const spawn = commandSpawner({ PATH: process.env['PATH'] }, 50);
    const command = spawn(process.execPath, ['-e', leader], { timeoutMs: how === 'timeout' ? 500 : 10_000 });
    let output = '';
    await vi.waitFor(() => expect(Number.isInteger(pidOf((output = command.tail())))).toBe(true));
    const pid = pidOf(output);
    if (how === 'cancel') command.cancel();
    expect(await command.done).toMatchObject({ cancelled: how === 'cancel', timedOut: how === 'timeout' });
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
  });

  test('a cancel still signals the group when the leader has already exited but a grandchild holds the output open', async () => {
    const orphaning = 'const { spawn } = require("node:child_process"); const g = spawn(process.execPath, ["-e", \'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)\'], { stdio: "inherit" }); g.unref(); console.log("grandchild " + g.pid + " leader " + process.pid)';
    const command = commandSpawner({ PATH: process.env['PATH'] }, 50)(process.execPath, ['-e', orphaning], { timeoutMs: 10_000 });
    let output = '';
    await vi.waitFor(() => expect(Number.isInteger(pidOf((output = command.tail())))).toBe(true));
    const pid = pidOf(output);
    await vi.waitFor(() => expect(alive(Number(/leader (\d+)/.exec(command.tail())?.[1]))).toBe(false)); // the leader exits at once; only the grandchild keeps `close` from firing
    expect(alive(pid)).toBe(true);
    command.cancel();
    expect(await command.done).toMatchObject({ cancelled: true });
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
  });

  test('runs in the given directory and withholds omitted variables of its own environment, while extraEnv still applies', async () => {
    const dir = realpathSync(scratch());
    const spawn = commandSpawner({ PATH: process.env['PATH'], DOCKER_CONFIG: '/creds', KEPT: 'yes' });
    const script = 'console.log(JSON.stringify([process.cwd(), process.env.DOCKER_CONFIG ?? null, process.env.KEPT, process.env.EXTRA]))';
    const done = await spawn(process.execPath, ['-e', script], { timeoutMs: 10_000, cwd: dir, omitEnv: ['DOCKER_CONFIG'], extraEnv: { EXTRA: 'added' } }).done;
    expect(JSON.parse(done.output)).toEqual([dir, null, 'yes', 'added']);
  });
});

describe('HTTP', () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  test('the release job routes start, read and cancel a job behind the token', async () => {
    const run = docker();
    const { releases, spawn } = jobs(checkout(), run.run);
    const updater = new Updater({ config: testConfig(relayHome()), run: run.run, clock: fakeClock(), healthy: async () => true, latestDigest: async () => null, latestVersion: async () => null });
    const previews = new Previews({ run: run.run, projectPath: () => null, worktreesRoot: () => '/relay/worktrees', host: '127.0.0.1' });
    server = await listenApi({ token: TOKEN, updater, previews, run: run.run, projectPath: () => null, releases }, '127.0.0.1', 0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = (method: string, path: string, body?: object, token = TOKEN) =>
      fetch(`${base}${path}`, { method, headers: { 'x-updater-token': token }, ...(body && { body: JSON.stringify(body) }) });

    expect((await call('POST', '/releases/p-a/jobs', REQUEST, 'wrong')).status).toBe(401);
    expect(spawn.processes).toEqual([]);

    const started = await call('POST', '/releases/p-a/jobs', REQUEST);
    expect(started.status).toBe(202);
    const { job } = (await started.json()) as { job: { id: string } };
    await spawned(spawn);
    // Release jobs are independent of Updater.busy
    expect(await (await call('GET', '/status')).json()).toMatchObject({ ok: true, busy: false });
    expect((await call('POST', '/releases/p-a/jobs', REQUEST)).status).toBe(200);
    expect((await call('POST', '/releases/p-a/jobs', { ...REQUEST, idempotencyKey: 'other' })).status).toBe(409);
    expect((await call('POST', '/releases/p-a/jobs', { ...REQUEST, version: '--push' })).status).toBe(400);
    expect((await call('POST', '/releases/p-a/jobs', { ...REQUEST, idempotencyKey: 'bad-auth', auth: { username: 'a:b', password: 'x' } })).status).toBe(400);
    // credentials in the body reach the job's Docker commands as a private DOCKER_CONFIG
    const authed = await call('POST', '/releases/p-b/jobs', { ...REQUEST, auth: { username: 'robot', password: 'pw' } });
    expect(authed.status).toBe(202);
    await vi.waitFor(() => expect(spawn.processes.at(-1)?.extraEnv?.['DOCKER_CONFIG']).toEqual(expect.stringContaining('relay-docker-cfg-')));
    const authedId = ((await authed.json()) as { job: { id: string } }).job.id;
    releases.cancel('p-b', authedId);
    await ended(releases, 'p-b', authedId);

    expect(await (await call('GET', `/releases/p-a/jobs/${job.id}`)).json()).toMatchObject({ ok: true, job: { id: job.id, state: 'running' } });
    expect((await call('GET', `/releases/p-b/jobs/${job.id}`)).status).toBe(404);
    expect((await call('GET', '/releases/p-a/jobs/nope')).status).toBe(400);

    expect((await call('POST', `/releases/p-a/jobs/${job.id}/cancel`)).status).toBe(200);
    await ended(releases, 'p-a', job.id);
    expect(await (await call('GET', `/releases/p-a/jobs/${job.id}`)).json()).toMatchObject({ job: { state: 'cancelled' } });
  });
});

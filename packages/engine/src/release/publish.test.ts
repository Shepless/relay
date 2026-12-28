import type { PublishedImage } from './publish-plan';
import { expect, test } from 'vitest';
import { sh, tempRepo, testWorktrees } from '../git/fixture';
import type { Worktrees } from '../git/worktrees';
import { testProject } from '../pipeline/fixture';
import type { HostInput } from '../tools/preview';
import { COMPANION_TARGET, companionPlan } from './images.fixture';
import { gitTagPublisher, registryPublisher, type PublishPhase, type ReleaseJobs } from './publish';
import type { RunCommand } from '../git/github';

type Start = Extract<HostInput<'host.release.job'>, { op: 'start' }>;

/** A sidecar whose every job ends at once (succeeded unless `fails` says the started job fails), keeping each started job. */
function sidecar(fails: (job: Start) => boolean = () => false, outputTail = '', error: string | null = 'docker said no'): { jobs: ReleaseJobs; started: Start[] } {
  const started: Start[] = [];
  let current: Start | undefined;
  const jobs: ReleaseJobs = (input) => {
    if (input.op === 'start') started.push((current = input));
    return Promise.resolve({
      jobId: 'job', phase: current?.phase ?? 'build', status: current && fails(current) ? 'failed' : 'succeeded', image: 'relay',
      digest: `sha256:${current?.imageId ?? 'primary'}`, outputTail, error: current && fails(current) ? error : null, durationMs: null,
    });
  };
  return { jobs, started };
}

test.each([
  { name: 'forwards the connection id on both the build and the push', target: { connectionId: 'conn-1' }, expected: ['conn-1', 'conn-1'] },
  { name: 'leaves it out for the local registry', target: {}, expected: [undefined, undefined] },
])('a registry publish $name', async ({ target, expected }) => {
  const repo = tempRepo();
  try {
    const { jobs, started } = sidecar();
    await registryPublisher(jobs, { repoDir: repo.repo, mainBranch: 'main' }, { registry: 'ghcr.io', image: 'team/app', ...target }, 1).publish({
      idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal,
    });
    expect(started.map((job) => [job.phase, job.connectionId])).toEqual([['build', expected[0]], ['push', expected[1]]]);
    expect(started.every((job) => ('connectionId' in job) === (expected[0] !== undefined))).toBe(true);
  } finally {
    repo.cleanup();
  }
});

const failureOf = async (outputTail: string, error: string | null): Promise<string> => {
  const repo = tempRepo();
  try {
    const { jobs } = sidecar(() => true, outputTail, error);
    const failure: unknown = await registryPublisher(jobs, { repoDir: repo.repo, mainBranch: 'main' }, { registry: 'ghcr.io', image: 'team/app' }, 1).publish({
      idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal,
    }).catch((caught: unknown) => caught);
    return (failure as Error).message;
  } finally {
    repo.cleanup();
  }
};

test('a failed job carries its short error and the last whole lines of its output, bounded', async () => {
  const lines = Array.from({ length: 400 }, (_, index) => `#${index} step output`);
  const message = await failureOf(`${lines.join('\n')}\nerror: failed to solve: exit code 1\n`, 'docker build failed (1)');
  expect(message).toMatch(/^The image couldn’t be published: docker build failed \(1\)\.\n\nTechnical details:\n#\d+ step output\n/);
  expect(message.endsWith('error: failed to solve: exit code 1')).toBe(true);
  expect(message).not.toContain('#0 step output');
  expect(message.length).toBeLessThan(2_200);
});

test.each([
  { name: 'an empty tail gives the sentence alone', tail: '', error: 'The image build failed', expected: 'published: The image build failed.' },
  { name: 'no error keeps the output as details only', tail: 'boom\n', error: null, expected: 'published: Docker reported a problem.\n\nTechnical details:\nboom' },
])('a failed job with $name', async ({ tail, error, expected }) => {
  expect((await failureOf(tail, error)).endsWith(expected)).toBe(true);
});

test('a registry build runs in a clean detached worktree of the pinned commit (even with runId omitted) that is removed after the build, even when the build fails', async () => {
  const repo = tempRepo();
  try {
    const real = testWorktrees(testProject(), repo.root, repo.repo);
    const events: string[] = [];
    const worktrees: Pick<Worktrees, 'createReplay' | 'remove'> = {
      createReplay: (runId, commitId, options) => {
        events.push(`replay:${String(runId)}:${commitId.length}:${String(options.install)}`);
        return real.createReplay(runId, commitId, options);
      },
      remove: (tree) => { events.push('removed'); return real.remove(tree); },
    };
    const { jobs, started } = sidecar();
    const project = { repoDir: repo.repo, mainBranch: 'main', worktrees };
    await registryPublisher(jobs, project, { registry: 'ghcr.io', image: 'team/app' }, 1).publish({ idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal });
    expect(started.map((job) => job.phase)).toEqual(['build', 'push']);
    expect(started[0]?.worktreePath).toBeTruthy();
    expect(started[0]?.worktreePath).not.toBe(repo.repo);
    expect(started[1]?.worktreePath).toBeUndefined();
    expect(events).toEqual(['replay:null:40:false', 'removed']);
    expect(real.countLive('build')).toBe(0);
    expect(sh(repo.repo, 'worktree', 'list').split('\n')).toHaveLength(1);

    events.length = 0;
    const failing: ReleaseJobs = () => Promise.reject(new Error('docker is down'));
    await expect(registryPublisher(failing, project, { registry: 'ghcr.io', image: 'team/app' }, 1).publish({
      idempotencyKey: 'm1:2', version: 'v1.0.1', notes: '', signal: new AbortController().signal,
    })).rejects.toThrow('docker is down');
    expect(events).toEqual(['replay:null:40:false', 'removed']);
    expect(real.countLive('build')).toBe(0);
    expect(sh(repo.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  } finally {
    repo.cleanup();
  }
});

const step = (job: Start): string => `${job.phase}:${job.imageId ?? 'primary'}`;
const signal = new AbortController().signal;

test('a publish with companions builds all, verifies in the same clean checkout, then tags in git, then pushes each image and records its digest', async () => {
  const repo = tempRepo();
  try {
    const real = testWorktrees(testProject(), repo.root, repo.repo);
    const { jobs, started } = sidecar();
    const events: string[] = [];
    const recorded: PublishedImage[] = [];
    const wrapped: ReleaseJobs = (input) => { if (input.op === 'start') events.push(step(input)); return jobs(input); };
    await registryPublisher(wrapped, { repoDir: repo.repo, mainBranch: 'main', worktrees: real }, COMPANION_TARGET, 1).publish({
      idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal, publishPlan: await companionPlan(),
      onPhase: (phase, detail) => events.push(`phase:${phase}${detail ? ` ${detail}` : ''}`), onImagePublished: (image) => recorded.push(image),
    });

    expect(events).toEqual([
      'phase:build',
      'phase:build Building Primary image (1 of 3)…', 'build:primary', 'phase:build Building Updater (2 of 3)…', 'build:updater', 'phase:build Building Signer (3 of 3)…', 'build:signer',
      'phase:verify Verifying Updater (1 of 1)…', 'verify:updater',
      'phase:git Tagging & pushing git…', 'phase:push',
      'phase:push Pushing Primary image (1 of 3)…', 'push:primary', 'phase:push Pushing Updater (2 of 3)…', 'push:updater', 'phase:push Pushing Signer (3 of 3)…', 'push:signer',
    ]);
    const [build, verify] = [started.find((job) => step(job) === 'build:updater'), started.find((job) => step(job) === 'verify:updater')];
    expect(build?.worktreePath).toBeTruthy();
    expect(verify?.worktreePath).toBe(build?.worktreePath);
    expect(verify?.verifyCommand).toBe('docker run --rm {{image}} --selftest');
    // The owner's command never meets registry credentials; every other job carries the connection.
    expect(started.filter((job) => 'connectionId' in job).map(step)).toEqual(['build:primary', 'build:updater', 'build:signer', 'push:primary', 'push:updater', 'push:signer']);
    // A fixed-tag image is not built from the release's version and pushes only its tag.
    const signer = started.filter((job) => job.imageId === 'signer');
    expect(signer.every((job) => job.includeVersionArg === false && job.tags?.join() === '46.2.3' && job.image === 'acme/signer')).toBe(true);
    expect(started.filter((job) => job.imageId !== 'signer').some((job) => 'includeVersionArg' in job)).toBe(false);
    expect(recorded.map(({ id, status, tags, digest, verified }) => [id, status, tags.join(), digest, verified])).toEqual([
      ['docs', 'skipped', 'v1.0.0,latest', null, false],
      ['primary', 'pushed', 'v1.0.0,latest', 'sha256:primary', false],
      ['updater', 'pushed', 'v1.0.0,latest', 'sha256:updater', true],
      ['signer', 'pushed', '46.2.3', 'sha256:signer', false],
    ]);
  } finally {
    repo.cleanup();
  }
});

test('a retry after a partial push builds, verifies and pushes only the images not pushed yet', async () => {
  const repo = tempRepo();
  try {
    const { jobs, started } = sidecar();
    const pushed = (id: string): PublishedImage => ({ id, label: id, image: `acme/${id}`, tags: ['v1.0.0'], status: 'pushed', reason: 'always', digest: `sha256:${id}`, verified: false });
    await registryPublisher(jobs, { repoDir: repo.repo, mainBranch: 'main' }, COMPANION_TARGET, 1).publish({
      idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal, publishPlan: await companionPlan(), publishedImages: [pushed('primary'), pushed('updater')],
    });

    expect(started.map(step)).toEqual(['build:signer', 'push:signer']);
  } finally {
    repo.cleanup();
  }
});

test('a recipe with companions but no plan (the plan is dropped when the recipe is edited) is refused rather than published as its primary image alone', async () => {
  const repo = tempRepo();
  try {
    const { jobs, started } = sidecar();
    await expect(registryPublisher(jobs, { repoDir: repo.repo, mainBranch: 'main' }, COMPANION_TARGET, 1).publish({
      idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal,
    })).rejects.toThrow('probe the registry again');
    expect(started).toEqual([]);
    expect(sh(repo.repo, 'tag', '--list')).toBe('');
  } finally {
    repo.cleanup();
  }
});

test.each([
  { name: 'a companion build', fails: 'build:updater', phases: ['build'] },
  { name: 'a verify command', fails: 'verify:updater', phases: ['build', 'verify'] },
])('$name that fails stops the publish before git is tagged or any image is pushed', async ({ fails, phases }) => {
  const repo = tempRepo();
  try {
    const { jobs, started } = sidecar((job) => step(job) === fails);
    const seen: PublishPhase[] = [];
    const recorded: PublishedImage[] = [];
    await expect(registryPublisher(jobs, { repoDir: repo.repo, mainBranch: 'main' }, COMPANION_TARGET, 1).publish({
      idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal, publishPlan: await companionPlan(),
      onPhase: (phase) => seen.push(phase), onImagePublished: (image) => recorded.push(image),
    })).rejects.toThrow('The image "Updater" (acme/updater) couldn’t be published: docker said no.');
    expect([...new Set(seen)]).toEqual(phases);
    expect(started.some((job) => job.phase === 'push')).toBe(false);
    expect(recorded).toEqual([]);
    expect(sh(repo.repo, 'tag', '--list')).toBe('');
  } finally {
    repo.cleanup();
  }
});

/** A `gh` with no releases until one is created, failing its first create; keeps every call. */
function fakeGh(): { run: RunCommand; calls: string[] } {
  const calls: string[] = [];
  let creates = 0;
  let released = false;
  const run: RunCommand = (command, args, _cwd, input) => {
    calls.push([command, ...args, ...(input === undefined ? [] : [`<${input}`])].join(' '));
    if (args[1] === 'view') return Promise.resolve(released ? { ok: true, stdout: '' } : { ok: false, reason: 'release not found' });
    released = ++creates > 1;
    return Promise.resolve(released ? { ok: true, stdout: '' } : { ok: false, reason: 'HTTP 502' });
  };
  return { run, calls };
}

test.each(['tag', 'registry'] as const)('a %s publish asking for a GitHub Release makes it after the tag, fails when gh does, and a retry creates it only once', async (kind) => {
  const repo = tempRepo();
  try {
    const project = { repoDir: repo.repo, mainBranch: 'main' };
    const { run, calls } = fakeGh();
    const { jobs, started } = sidecar();
    const publisher = kind === 'tag' ? gitTagPublisher(project, true, run)
      : registryPublisher(jobs, project, { registry: 'ghcr.io', image: 'team/app', githubRelease: true }, 1, run);
    const publish = () => publisher.publish({ idempotencyKey: 'm1:1', version: 'v1.0.0', notes: 'Fixes', signal });

    await expect(publish()).rejects.toThrow('its GitHub Release could not be created\n\nTechnical details:\nHTTP 502');
    expect(sh(repo.repo, 'tag', '--list')).toBe('v1.0.0');
    expect(started.some((job) => job.phase === 'push')).toBe(false);
    await publish();
    await publish();

    const view = 'gh release view v1.0.0';
    const create = 'gh release create v1.0.0 --verify-tag --title v1.0.0 --notes-file - <Fixes';
    expect(calls).toEqual([view, create, view, create, view]);
  } finally {
    repo.cleanup();
  }
});

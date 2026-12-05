// test-seconds: 15
import * as assert from 'node:assert/strict';
import { exec, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { Plan } from '../../shared/contracts/plan';
import type { SliceRecord } from '../../shared/contracts/slices';
import { needKindOf, needsOf } from '../../shared/needs';
import { NodeGitRunner, type GitRunner } from '../git/Git';
import { NOT_ASKED, steps, verdictOf, waitFor } from '../core/pipelineFixture';
import { useRecordsRoot } from '../records';
import type { Runtime } from '../Runtime';
import { ProjectState } from '../store/ProjectState';
import { StoreCore, type LogFacts, type Outcome, type RuntimeLog } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { noteGroup, releaseNotes } from './notes';
import { CLOSED_WHILE_RELEASING, Releases } from './Releases';
import { dryRun, findRecipe, nextVersion, registryBuildCommand, registryBuildPushCommand, runsLine, validateRegistryRecipe } from './recipe';

/** Every build leaves a different file, and says what the slice does now when it is asked. */
const builds = (doesNow: string) => steps({ write: { path: 'built-$task-file.txt', text: 'built\n' }, unless: NOT_ASKED }, { say: doesNow, only: NOT_ASKED });

/**
 * Release and pull requests on real scratch repositories: a project with a bare repository beside it as its remote,
 * real git, the project's own release script really run, and a stand-in `gh` on the PATH (nothing here reaches a
 * real remote).
 */
suite('Release is the last step, and pull-request mode', function () {
  this.timeout(90000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let remote: string;
  let pathBefore: string | undefined;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const there = (...args: string[]) => execFileSync('git', args, { cwd: remote, encoding: 'utf8' });
  const real = new NodeGitRunner();
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const A = '.relay/milestones/m1/01-add.md';
  const B = '.relay/milestones/m1/02-fix.md';
  const slice = (specPath: string) => runtime.sliceRecords.get(repo, specPath);
  /** Starts one slice on the pipeline (its tests' baseline taken first): built, tested, checked. */
  const build = async (specPath: string) => {
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    return value((await runtime.request('slice.start', { specPath, cwd: repo, agentName: 'Lead' })) as Outcome<{ runId: string }>);
  };
  const merged = async (specPath: string, title: string) => {
    const started = await build(specPath);
    await waitFor(`${title} to be merged`, () => slice(specPath)?.state === 'done', 60000);
    return started;
  };
  const release = () => runtime.releases.get(repo, 'first');
  /** What needs the owner, by the one rule, from the release as the plan's milestone carries it. */
  // (the milestone as the roadmap has it now: its slices, each as merged as its record says)
  const needs = () => needsOf({ milestones: [{ id: 'first', title: 'First things', slices: ((world.milestones ?? []).find((one) => one.key === 'first')?.slices ?? []).map((specPath) => ({ specPath, checked: false, record: slice(specPath) })), release: runtime.releases.view(repo, 'first') }] } as unknown as Plan, undefined);
  const write = (file: string, text: string, mode?: number) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text, mode ? { mode } : {});
  };
  const commit = (message: string) => (git('add', '-A'), git('commit', '-q', '-m', message));
  /**
   * Whether a commit is what is merged: it is the project's head, or nothing but Relay's own records was committed
   * after it. (Relay keeps `.relay/` committed by itself whenever a job comes to rest, which on a busy machine can be
   * a moment after a release: comparing with the head itself failed by that moment, 2026-11-30.)
   */
  const onlyRecordsSince = (ref: string) => git('diff', '--name-only', ref, 'HEAD').split('\n').filter(Boolean).every((file) => file.startsWith('.relay/'));

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    world.autoMerge = true;
    fs.mkdirSync(path.join(world.dir, 'ws', '.relay'), { recursive: true });
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    remote = path.join(fs.realpathSync(world.dir), 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'test@localhost');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n\ncheck-command: ./run-checks\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    commit('start');
    git('remote', 'add', 'origin', remote);
    git('push', '-q', 'origin', 'main');
    world.milestones = [{ key: 'first', title: 'First things', slices: [A, B], titles: { [A]: 'Add the sum', [B]: 'Fix the rounding bug' } }];
    // The project's tests pass; anything else (its release script) is really run, in the folder asked for
    world.commands = {
      run: (input) =>
        input.command === './run-checks'
          ? Promise.resolve({ code: 0, timedOut: false, tail: '1 passing' })
          : new Promise((resolve) => exec(input.command, { cwd: input.cwd, env: { ...process.env, ...(input.env ?? {}) } }, (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, timedOut: false, tail: `${stderr}${stdout}` }))),
    };
    // Every build leaves a different file, and says what the slice does now
    world.agents.Coder.onDispatch = builds('the sum of two numbers is shown');
    world.agents.Critic.onDispatch = steps(verdictOf('approve'));
    pathBefore = process.env.PATH;
  });
  teardown(async () => {
    process.env.PATH = pathBefore;
    useRecordsRoot((project) => path.join(project, '.relay'));
    await world.shutdown();
  });

  /** A release script of the project's own: it tags the version it is told, pushes, and can be made to fail part-way. */
  const releaseScript = (how: 'works' | 'fails after tagging') => {
    write(
      'scripts/release.sh',
      ['#!/bin/sh', 'set -e', 'git tag v1.0.0', ...(how === 'works' ? ['git push -q origin main', 'git push -q origin v1.0.0', 'echo "released v1.0.0"'] : ['echo "remote: Permission denied" >&2', `printf '%s\\n' '{"steps":[{"say":"The remote refused the push: this computer is not allowed to write to it. Sign in again, then the push can be finished.\\nSAFE TO TRY AGAIN: no"}]}'`, 'exit 3'])].join('\n') + '\n',
      0o755,
    );
    commit('A release script');
    git('push', '-q', 'origin', 'main');
  };

  test('the notes: a title, then a line for each slice from what it does now, grouped New, Changed, Fixed by its plan\'s words; one flat list when any is unsure', () => {
    assert.deepEqual([noteGroup({ title: 'Add the sum', doesNow: null }), noteGroup({ title: 'Fix the rounding bug', doesNow: null }), noteGroup({ title: 'Rename the buttons', doesNow: null }), noteGroup({ title: 'Revert Add the sum', doesNow: null, reverts: true }), noteGroup({ title: 'Totals', doesNow: null })], ['New', 'Fixed', 'Changed', 'Changed', undefined]);
    const grouped = releaseNotes('M1 · First things', [
      { title: 'Fix the rounding bug', doesNow: 'totals round to two places' },
      { title: 'Add the sum', doesNow: 'The sum of two numbers is shown.' },
      { title: 'Rename the buttons', doesNow: null },
    ]);
    assert.equal(grouped, '# M1 · First things\n\n## New\n- The sum of two numbers is shown.\n\n## Changed\n- Rename the buttons.\n\n## Fixed\n- Totals round to two places.');
    assert.equal(releaseNotes('M1 · First things', [{ title: 'Add the sum', doesNow: 'the sum is shown' }, { title: 'Totals', doesNow: 'totals are kept' }]), '# M1 · First things\n\n- The sum is shown.\n- Totals are kept.');
  });

  test('how a project is released is found without asking: its release script, its Makefile, else its version tags; and a dry run proves what it can without publishing', async () => {
    assert.equal(await findRecipe(real, repo), undefined, 'nothing to go on: the owner is asked');
    git('tag', 'v1.2.3');
    assert.deepEqual(await findRecipe(real, repo), { recipe: { kind: 'tag' }, why: 'its history has version tags, the latest v1.2.3' });
    // (the version a tagged release would be: one more than the latest; the middle number when something is new)
    assert.deepEqual([await nextVersion(real, repo, false), await nextVersion(real, repo, true)], ['v1.2.4', 'v1.3.0']);
    write('Makefile', 'test:\n\ttrue\nrelease:\n\ttrue\n');
    assert.deepEqual((await findRecipe(real, repo))?.recipe, { kind: 'command', command: 'make release' });
    write('scripts/release.sh', '#!/bin/sh\ntrue\n');
    assert.deepEqual((await findRecipe(real, repo))?.recipe, { kind: 'command', command: './scripts/release.sh' });
    write('package.json', JSON.stringify({ version: '2.0.0', scripts: { release: 'node release.js' } }));
    assert.deepEqual(await findRecipe(real, repo), { recipe: { kind: 'command', command: 'npm run release' }, why: 'its package.json has a script called release' });
    assert.equal(await nextVersion(real, repo, false), 'v2.0.0', 'the version its manifest says, while no tag has it');
    // The dry run: the command is there, the remote answers, and what cannot be known is said
    assert.deepEqual(await dryRun(real, repo, { kind: 'command', command: 'npm run release -- patch' }, null), { proven: ['package.json has the script release.', 'Its remote can be reached.'], unproven: ['What the command does, and whether it publishes, is not known until it runs.'], problems: [] });
    assert.deepEqual((await dryRun(real, repo, { kind: 'command', command: './scripts/release.sh' }, null)).problems, ['./scripts/release.sh is there, but is not marked as a program that can be run (chmod +x).']);
    assert.deepEqual((await dryRun(real, repo, { kind: 'command', command: 'make publish' }, null)).problems, ['The Makefile has no target called publish.']);
    assert.deepEqual(await dryRun(real, repo, { kind: 'tag' }, 'v2.0.0'), { proven: ['Its remote can be reached.', 'The tag v2.0.0 is free.'], unproven: [], problems: [] });
    assert.deepEqual((await dryRun(real, repo, { kind: 'tag' }, 'v1.2.3')).problems, ['The tag v1.2.3 is already here.']);
    assert.equal(await runsLine(real, repo, { kind: 'tag' }, 'v2.0.0'), 'Tags v2.0.0 and pushes main and the tag to its remote.');
    assert.equal(await runsLine(real, repo, { kind: 'command', command: 'npm run release' }, null), "Runs npm run release in the project's folder. It can push to its remote.");
    // A remote that cannot be reached is a problem, found before anything is released
    git('remote', 'set-url', 'origin', path.join(world.dir, 'gone.git'));
    assert.match((await dryRun(real, repo, { kind: 'tag' }, 'v2.0.0')).problems[0], /^Its remote could not be reached/);
    git('remote', 'remove', 'origin');
    assert.deepEqual((await dryRun(real, repo, { kind: 'tag' }, 'v2.0.0')).unproven, ['The project has no remote: the tag is made here, and nothing is pushed.']);
  });

  test('findRecipe prefers Dockerfile + RELAY_REGISTRY auto-discovery over legacy scripts, Makefile, GitHub Actions workflows, and tags, while explicit overrides still win', async () => {
    const prevReg = process.env.RELAY_REGISTRY;
    const prevNs = process.env.RELAY_REGISTRY_NAMESPACE;
    try {
      git('tag', 'v1.2.3');
      write('Makefile', 'release:\n\ttrue\n');
      write('scripts/release.sh', '#!/bin/sh\ntrue\n', 0o755);
      write('package.json', JSON.stringify({ name: '@shepless/iptv', version: '1.4.0', scripts: { release: 'node release.js' } }));
      write('.github/workflows/release.yml', 'name: Release\non:\n  push:\n    tags: ["v*"]\n');
      write('Dockerfile', 'FROM node:22-slim\n');

      // Without RELAY_REGISTRY configured, explicit scripts still apply
      delete process.env.RELAY_REGISTRY;
      assert.deepEqual((await findRecipe(real, repo))?.recipe, { kind: 'command', command: 'npm run release' });

      // With RELAY_REGISTRY configured (even with scheme + trailing slash), Dockerfile local-registry auto-discovery strips the scheme and beats legacy scripts, workflows, and tags
      process.env.RELAY_REGISTRY = 'http://10.99.0.1:5000/';
      delete process.env.RELAY_REGISTRY_NAMESPACE;
      assert.deepEqual(await findRecipe(real, repo), {
        recipe: { kind: 'registry', registry: '10.99.0.1:5000', image: 'shepless/iptv', dockerfile: 'Dockerfile' },
        why: 'it has a Dockerfile and local registry 10.99.0.1:5000 is configured',
      });

      // Explicit per-project override (package.json relay.registry / .relay/release.json) strips scheme too and still takes top precedence
      write('package.json', JSON.stringify({
        name: '@shepless/iptv',
        version: '1.4.0',
        scripts: { release: 'node release.js' },
        relay: { registry: { registry: 'https://10.99.0.1:5000/', image: 'custom/iptv-prod', dockerfile: 'docker/Dockerfile.prod' } },
      }));
      assert.deepEqual(await findRecipe(real, repo), {
        recipe: { kind: 'registry', registry: '10.99.0.1:5000', image: 'custom/iptv-prod', dockerfile: 'docker/Dockerfile.prod' },
        why: 'package.json (relay.registry) configures registry image custom/iptv-prod',
      });

      // registryBuildCommand and registryPushCommand strip any residual scheme so docker build/push tags stay valid
      const cmd = registryBuildPushCommand({ kind: 'registry', registry: 'http://10.99.0.1:5000/', image: 'custom/iptv-prod' }, 'v1.4.0');
      assert.ok(!cmd.includes('http://'), `unexpected scheme in command: ${cmd}`);
      assert.match(cmd, /-t '10\.99\.0\.1:5000\/custom\/iptv-prod:v1\.4\.0'/);

      // validateRegistryRecipe and dryRun reject :tag/@digest/whitespace in image, path/whitespace in registry, and escaping/non-file dockerfile
      assert.match((validateRegistryRecipe(repo, { registry: '10.99.0.1:5000', image: 'shepless/iptv:latest' }) as { problem: string }).problem, /:tag/);
      assert.match((validateRegistryRecipe(repo, { registry: '10.99.0.1:5000', image: 'shepless/iptv@sha256:abc' }) as { problem: string }).problem, /@digest/);
      assert.match((validateRegistryRecipe(repo, { registry: '10.99.0.1:5000/bad', image: 'shepless/iptv' }) as { problem: string }).problem, /host\[:port\]/);
      assert.match((validateRegistryRecipe(repo, { registry: '10.99.0.1:5000', image: 'shepless/iptv', dockerfile: '../Dockerfile' }) as { problem: string }).problem, /inside the project/);
      assert.match((validateRegistryRecipe(repo, { registry: '10.99.0.1:5000', image: 'shepless/iptv', dockerfile: '/etc/passwd' }) as { problem: string }).problem, /inside the project/);
      fs.mkdirSync(path.join(repo, 'docker-dir'), { recursive: true });
      assert.match((validateRegistryRecipe(repo, { registry: '10.99.0.1:5000', image: 'shepless/iptv', dockerfile: 'docker-dir' }) as { problem: string }).problem, /not a regular file/);

      const badDry = await dryRun(real, repo, { kind: 'registry', registry: '10.99.0.1:5000', image: 'shepless/iptv:latest', dockerfile: '../Dockerfile' }, null);
      assert.ok(badDry.problems.some((p) => p.includes(':tag')));
      assert.ok(badDry.problems.some((p) => p.includes('outside the project folder')));
      const dirDry = await dryRun(real, repo, { kind: 'registry', registry: '10.99.0.1:5000', image: 'shepless/iptv', dockerfile: 'docker-dir' }, null);
      assert.ok(dirDry.problems.some((p) => p.includes('not a regular file')));
    } finally {
      if (prevReg === undefined) {
        delete process.env.RELAY_REGISTRY;
      } else {
        process.env.RELAY_REGISTRY = prevReg;
      }
      if (prevNs === undefined) {
        delete process.env.RELAY_REGISTRY_NAMESPACE;
      } else {
        process.env.RELAY_REGISTRY_NAMESPACE = prevNs;
      }
    }
  });

  test('a milestone is ready to release when its last slice is merged, and not before; the owner\'s go runs the project\'s own release and it is Released; "Not yet" keeps it ready, quietly', async () => {
    releaseScript('works');
    runtime = await world.start();
    // The recipe is saved once, with a dry run of it
    const proved = value((await runtime.request('release.saveRecipe', { project: repo, recipe: { kind: 'command', command: './scripts/release.sh' }, from: 'it has a release script, scripts/release.sh' })) as Outcome<{ proved: { proven: string[]; problems: string[] } }>).proved;
    assert.deepEqual([proved.proven, proved.problems], [['./scripts/release.sh is there, and can be run.', 'Its remote can be reached.'], []]);
    await merged(A, 'Add the sum');
    await runtime.releases.sync(repo);
    assert.equal(release(), undefined, 'one slice of two is in: nothing is ready');
    assert.deepEqual(needs(), []);
    world.agents.Coder.onDispatch = builds('totals round to two places');
    await merged(B, 'Fix the rounding bug');
    await waitFor('its release to be prepared', () => release()?.state === 'ready');
    // Prepared: the notes from each slice's "what it does now", and what the recipe will run, in one plain line
    assert.deepEqual([release()?.title, release()?.notes, release()?.runs, release()?.version], ['M1 · First things', '# M1 · First things\n\n## New\n- The sum of two numbers is shown.\n\n## Fixed\n- Totals round to two places.', "Runs ./scripts/release.sh in the project's folder. It can push to its remote.", null]);
    assert.deepEqual(needs().map((need) => [need.key, need.about, need.why, needKindOf(need)]), [['release:first', 'milestone', 'release', 'release']]);
    assert.equal(there('tag', '--list').trim(), '', 'nothing is published until the owner says go');
    // "Not yet": still ready, and it asks nothing
    assert.deepEqual(value((await runtime.request('release.notYet', { project: repo, milestone: 'first' })) as Outcome<{ done: boolean }>), { done: true });
    assert.deepEqual([release()?.state, release()?.notYet, needs()], ['ready', true, []]);
    // The owner's go: the recipe is run in the project's folder, at what is merged
    assert.deepEqual(value((await runtime.request('release.go', { project: repo, milestone: 'first' })) as Outcome<{ problem: string | null }>), { problem: null });
    assert.deepEqual([release()?.state, release()?.version, typeof release()?.releasedAt, release()?.commit], ['released', 'v1.0.0', 'number', git('rev-parse', '--short', 'v1.0.0^{commit}').trim()]);
    assert.equal(there('tag', '--list').trim(), 'v1.0.0');
    assert.equal(there('rev-parse', 'v1.0.0').trim(), git('rev-parse', 'v1.0.0').trim());
    assert.equal(onlyRecordsSince('v1.0.0'), true, 'released at what is merged');
    assert.deepEqual(needs(), []);
    // Released once: a second go finds nothing to release, and looking again prepares nothing
    assert.equal(value((await runtime.request('release.go', { project: repo, milestone: 'first' })) as Outcome<{ problem: string | null }>).problem, 'This milestone is not ready to release.');
    await runtime.releases.sync(repo);
    assert.equal(release()?.state, 'released');
  });

  test('a slice added to a milestone that is ready to release: Needs you no longer says ready, and Release refuses with why', async () => {
    releaseScript('works');
    runtime = await world.start();
    value((await runtime.request('release.saveRecipe', { project: repo, recipe: { kind: 'command', command: './scripts/release.sh' }, from: 'it has a release script, scripts/release.sh' })) as Outcome<{ proved: unknown }>);
    world.milestones = [{ key: 'first', title: 'First things', slices: [A], titles: { [A]: 'Add the sum' } }];
    await merged(A, 'Add the sum');
    await waitFor('its release to be prepared', () => release()?.state === 'ready');
    assert.equal(needs().length, 1);
    // Lead adds a slice to it; nothing about the slices table moved
    world.milestones = [{ key: 'first', title: 'First things', slices: [A, B], titles: { [A]: 'Add the sum', [B]: 'Fix the rounding bug' } }];
    assert.deepEqual(needs(), [], 'decided on read: it is not complete as it stands');
    const said = value((await runtime.request('release.go', { project: repo, milestone: 'first' })) as Outcome<{ problem: string | null }>).problem;
    assert.match(said ?? '', /^Not every slice of this milestone is merged yet \(02-fix\)\./);
    assert.equal(there('tag', '--list').trim(), '', 'nothing was released');
    assert.equal(release(), undefined, 'its ready release went');
  });

  test('a release left releasing when Relay closed is failed at the next start, with why, and can be tried again', async () => {
    releaseScript('works');
    runtime = await world.start();
    value((await runtime.request('release.saveRecipe', { project: repo, recipe: { kind: 'command', command: './scripts/release.sh' }, from: 'it has a release script, scripts/release.sh' })) as Outcome<{ proved: unknown }>);
    world.milestones = [{ key: 'first', title: 'First things', slices: [A], titles: { [A]: 'Add the sum' } }];
    await merged(A, 'Add the sum');
    await waitFor('its release to be prepared', () => release()?.state === 'ready');
    await runtime.shutdown();
    const raw = new StoreCore({ path: world.storePath });
    raw.run("UPDATE releases SET state = 'releasing'");
    raw.close();
    runtime = await world.start();
    assert.deepEqual([release()?.state, release()?.found], ['failed', CLOSED_WHILE_RELEASING]);
    assert.deepEqual(needs().map((need) => need.key), ['release:first']);
    assert.deepEqual(value((await runtime.request('release.go', { project: repo, milestone: 'first' })) as Outcome<{ problem: string | null }>), { problem: null });
    assert.equal(release()?.state, 'released');
  });

  test('"Release by itself": the milestone is released when its last slice is merged, with no card, and Relay says so afterwards in the project\'s chat', async () => {
    releaseScript('works');
    world.releaseByItself = true;
    world.milestones = [{ key: 'first', title: 'First things', slices: [A], titles: { [A]: 'Add the sum' } }];
    runtime = await world.start();
    await runtime.releases.saveRecipe(repo, { kind: 'command', command: './scripts/release.sh' }, 'it has a release script');
    await merged(A, 'Add the sum');
    await waitFor('the release', () => release()?.state === 'released');
    assert.equal(there('tag', '--list').trim(), 'v1.0.0');
    assert.deepEqual(needs(), []);
    await waitFor('the note', () => runtime.projectChats.notes(repo).length === 1);
    assert.deepEqual(runtime.projectChats.notes(repo).map((note) => [note.text, note.state, note.actions]), [["Relay released M1 · First things as v1.0.0 by itself. Runs ./scripts/release.sh in the project's folder. It can push to its remote.", 'done', []]]);
  });

  test('a release that fails ends in what Lead found and named actions, never a bare Retry; what half-happened (the tag made, the push not) is found, and it is not run a second time', async () => {
    releaseScript('fails after tagging');
    world.milestones = [{ key: 'first', title: 'First things', slices: [A], titles: { [A]: 'Add the sum' } }];
    runtime = await world.start();
    await runtime.releases.saveRecipe(repo, { kind: 'command', command: './scripts/release.sh' }, 'it has a release script');
    await merged(A, 'Add the sum');
    await waitFor('its release to be prepared', () => release()?.state === 'ready');
    assert.equal(value((await runtime.request('release.go', { project: repo, milestone: 'first' })) as Outcome<{ problem: string | null }>).problem, null);
    const failed = release();
    assert.equal(failed?.state, 'failed');
    // An agent read the output first: what went wrong in plain words, and whether it is safe to try again
    assert.equal(failed?.found, 'The remote refused the push: this computer is not allowed to write to it. Sign in again, then the push can be finished.');
    assert.equal(failed?.safe, false);
    assert.match(failed?.output ?? '', /remote: Permission denied/);
    // What was already done is found, here and on the remote
    assert.deepEqual([failed?.version, failed?.already], ['v1.0.0', 'The tag v1.0.0 was made here, but is not on the remote.']);
    assert.equal(there('tag', '--list').trim(), '');
    // It waits for the owner, as a release (not a failure with a Retry)
    assert.deepEqual(needs().map((need) => [need.key, need.why]), [['release:first', 'release']]);
    // Tried again: what half-happened is looked for first, and the command is not run a second time over its own tag
    const again = value((await runtime.request('release.go', { project: repo, milestone: 'first' })) as Outcome<{ problem: string | null }>).problem;
    assert.equal(again, 'Part of this release already happened. The tag v1.0.0 is here, but not on the remote. Running it again could do it twice: ask Lead to finish it.');
    assert.deepEqual([release()?.state, release()?.safe, git('tag', '--list').trim()], ['failed', false, 'v1.0.0']);
    // (the chat Relay asked aside in left nothing behind)
    assert.deepEqual(runtime.journal.listInternalSessions(), []);
  });

  test('tag and push: the version is tagged at what is merged and pushed with its branch; a tag an earlier try left is not made twice, only the push that was left is done', async () => {
    world.milestones = [{ key: 'first', title: 'First things', slices: [A], titles: { [A]: 'Add the sum' } }];
    git('tag', 'v0.3.0');
    runtime = await world.start();
    const proved = await runtime.releases.saveRecipe(repo, { kind: 'tag' }, 'its history has version tags, the latest v0.3.0');
    assert.deepEqual(proved, { proven: ['Its remote can be reached.', 'The tag v0.3.1 is free.'], unproven: [], problems: [] });
    await merged(A, 'Add the sum');
    await waitFor('its release to be prepared', () => release()?.state === 'ready');
    // (something new: the middle number goes up)
    assert.deepEqual([release()?.version, release()?.runs], ['v0.4.0', 'Tags v0.4.0 and pushes main and the tag to its remote.']);
    // An earlier try made the tag and never pushed it
    git('tag', '-a', 'v0.4.0', '-m', 'made before');
    assert.equal(await runtime.releases.release(repo, 'first'), null);
    assert.deepEqual([release()?.state, release()?.already], ['released', 'The tag v0.4.0 was already made here; only the push to the remote was left.']);
    assert.equal(there('tag', '--list').trim(), 'v0.4.0');
    assert.equal(onlyRecordsSince(there('rev-parse', 'main').trim()), true, 'its branch was pushed too');
    assert.match(there('tag', '-l', '--format=%(contents)', 'v0.4.0'), /made before/, 'the tag that was there is the one pushed');
  });

  test('a project that is not released is silent: nothing is prepared, and nothing needs the owner; and so is one whose owner has not said how', async () => {
    world.milestones = [{ key: 'first', title: 'First things', slices: [A], titles: { [A]: 'Add the sum' } }];
    runtime = await world.start();
    await merged(A, 'Add the sum');
    await runtime.releases.sync(repo);
    assert.equal(release(), undefined, 'nobody has said how it is released: nothing is guessed');
    await runtime.releases.saveRecipe(repo, { kind: 'tag' }, 'you said so');
    assert.equal(release()?.state, 'ready');
    await runtime.releases.saveRecipe(repo, { kind: 'none' }, 'you said so');
    assert.equal(release(), undefined);
    await runtime.releases.sync(repo);
    assert.deepEqual([release(), needs()], [undefined, []]);
    assert.equal(await runtime.releases.release(repo, 'first'), 'This milestone is not ready to release.');
  });

  /** A stand-in for GitHub's `gh` on the PATH: it writes down what it was asked, and answers from files a test sets. */
  const fakeGh = (): { calls(): string[]; set(state: string): void; signedIn(yes: boolean): void } => {
    const bin = path.join(world.dir, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const log = path.join(bin, 'gh.log');
    fs.writeFileSync(path.join(bin, 'pr-state'), '{"state":"OPEN","mergedAt":null,"mergeCommit":null}');
    fs.writeFileSync(
      path.join(bin, 'gh'),
      ['#!/bin/sh', `echo "$@" >> "${log}"`, `if [ "$1 $2" = "auth status" ]; then [ -f "${bin}/signed-out" ] && exit 1; exit 0; fi`, 'if [ "$1 $2" = "pr create" ]; then echo "https://github.com/owner/project/pull/7"; exit 0; fi', `if [ "$1 $2" = "pr view" ]; then cat "${bin}/pr-state"; exit 0; fi`, 'echo "gh version 2.60.0"'].join('\n') + '\n',
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${pathBefore ?? ''}`;
    return {
      calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []),
      set: (state) => fs.writeFileSync(path.join(bin, 'pr-state'), state),
      signedIn: (yes) => (yes ? fs.rmSync(path.join(bin, 'signed-out'), { force: true }) : fs.writeFileSync(path.join(bin, 'signed-out'), '')),
    };
  };

  test('pull-request mode: a slice that passed its tests and its check is pushed and put up with gh, and says "Pull request open"; merged there, it is merged here; nothing is asked of the owner', async () => {
    const gh = fakeGh();
    // (as in the app: the project's records are kept outside it, so Relay commits nothing of its own in the project
    // and its main stays what its remote's is)
    const records = path.join(fs.realpathSync(world.dir), 'records');
    fs.mkdirSync(records, { recursive: true });
    fs.copyFileSync(path.join(repo, '.relay', 'rules.md'), path.join(records, 'rules.md'));
    git('rm', '-r', '-q', '--cached', '.relay');
    fs.rmSync(path.join(repo, '.relay'), { recursive: true, force: true });
    commit('The records are kept outside the project');
    git('push', '-q', 'origin', 'main');
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    world.pullRequests = true;
    world.milestones = [{ key: 'first', title: 'First things', slices: [A], titles: { [A]: 'Add the sum' } }];
    world.slicePlan = () => ({ title: 'Add the sum', outcome: 'Two numbers can be added.', lanes: [], reviewers: ['Critic'] });
    runtime = await world.start();
    // (the loop's builder and reviewer report the way the loop reads them)
    const report = (extra: Record<string, unknown>) => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', ...extra } } });
    world.agents.Coder.onDispatch = [{ write: { path: 'built-$dispatch.txt', text: 'built\n' } }, report({ doesNow: 'the sum of two numbers is shown' })];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
    // (this one reads the review loop's own landing, so it is still built through the loop)
    const lead: Session = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
    const { runId } = value(runtime.reviewLoop.start(lead.id, { title: 'Add the sum', spec: 'Write it', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: A })) as { runId: string };
    await waitFor('its pull request to be opened', () => runtime.pullRequests.of(runId)?.state === 'open');
    // Its branch is on the remote, and the request says what was asked, what it does now, its proof and its files
    const pr = runtime.pullRequests.of(runId);
    assert.deepEqual([pr?.number, pr?.url], [7, 'https://github.com/owner/project/pull/7']);
    assert.ok(there('branch', '--list', '--format=%(refname:short)').trim().split('\n').includes(pr?.branch ?? 'x'), 'its branch was pushed');
    const created = gh.calls().find((call) => call.startsWith('pr create')) ?? '';
    assert.match(created, new RegExp(`^pr create --head ${pr?.branch} --title Add the sum --body ## What was asked`));
    const { body } = await runtime.pullRequests.body(runId, repo);
    assert.match(body, /^## What was asked\n\nTwo numbers can be added\.\n\n## What it does now\n\nthe sum of two numbers is shown\n\n## Proof\n\n.+\n\n## Files\n\n- `built-[\w$-]+\.txt`$/);
    assert.doesNotMatch(body, /Generated with/, 'the project\'s history does not ask for that line');
    // The slice waits, merged nowhere, and on nobody: it says "Pull request open"
    const view = runtime.sliceRecords.view(slice(A) as SliceRecord);
    assert.deepEqual([view.state, view.pullRequest, runtime.orchestration.landedAt(runId)], ['merging', { number: 7, url: 'https://github.com/owner/project/pull/7', state: 'open' }, null]);
    assert.equal(fs.readdirSync(repo).some((name) => name.startsWith('built-')), false, 'nothing is in the project yet');
    assert.deepEqual(value((await runtime.request('dashboard.get', {})) as Outcome<{ needsYou: unknown[] }>).needsYou, []);
    // Looked at while it is open: nothing changes. Merged there: the slice is merged, and the folder has its work
    await runtime.pullRequests.check();
    assert.equal(slice(A)?.state, 'merging');
    // (merged on the remote as a host does it: its branch squashed onto the remote's main, by somebody else's clone)
    const host = path.join(fs.realpathSync(world.dir), 'host');
    execFileSync('git', ['clone', '-q', remote, host]);
    const atHost = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Host', '-c', 'user.email=host@localhost', ...args], { cwd: host, encoding: 'utf8' }).trim();
    atHost('merge', '-q', '--squash', `origin/${pr?.branch}`);
    atHost('commit', '-q', '-m', 'Add the sum (#7)');
    atHost('push', '-q', 'origin', 'main');
    const oid = atHost('rev-parse', 'HEAD');
    gh.set(JSON.stringify({ state: 'MERGED', mergedAt: '2026-11-29T20:00:00Z', mergeCommit: { oid } }));
    // The owner is in the middle of something in the folder: nothing of theirs is written over, and why is said, on the slice and in a note
    write('a.txt', 'being edited\n');
    await runtime.pullRequests.check();
    await waitFor('the slice to say why it is not in', () => slice(A)?.state === 'failed');
    const why = 'Its pull request was merged on the remote, but the project folder has changes that are not committed (a.txt), so Relay did not bring it up to date: it never writes over them.';
    assert.equal(runtime.orchestration.landingOf(runId)?.text, why);
    assert.deepEqual(runtime.projectChats.notes(repo).filter((note) => note.id.startsWith('pr-not-in:')).map((note) => [note.text, note.state, note.actions]), [[`"Add the sum": ${why}`, 'done', []]]);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'being edited\n');
    // Put back, and tried again: the folder is moved forward to the remote's commit, and the slice is merged AT it;
    // its branch is not merged here a second time, so the project's main is exactly its remote's
    git('checkout', '-q', '--', 'a.txt');
    value((await runtime.request('slice.retry', { project: repo, specPath: A })) as Outcome<unknown>);
    await waitFor('the slice to be merged', () => {
      // (said at once, with why, should it not go in this time either)
      const held = slice(A)?.state === 'failed' ? runtime.orchestration.landingOf(runId)?.text : undefined;
      assert.equal(held, undefined, `it was not merged: ${held} (${git('status', '--short').trim()}; ${git('log', '--oneline', '-5').trim()})`);
      return slice(A)?.state === 'done';
    });
    assert.deepEqual([runtime.pullRequests.of(runId)?.state, runtime.pullRequests.of(runId)?.mergeCommit], ['merged', oid]);
    assert.equal(fs.readdirSync(repo).some((name) => name.startsWith('built-')), true);
    assert.equal(git('rev-parse', 'HEAD').trim(), oid);
    assert.equal(git('rev-parse', 'HEAD').trim(), there('rev-parse', 'main').trim());
    assert.equal(runtime.sliceRecords.view(slice(A) as SliceRecord).mergeCommit, oid.slice(0, 7));
    assert.ok(gh.calls().some((call) => call === 'pr view 7 --json state,mergedAt,mergeCommit'));
  });

  test('pull-request mode: closed without being merged, the slice says so, and offers to build it again or drop it; the "Generated with" line only where the project\'s history asks for it; it cannot be turned on without gh, signed in', async () => {
    // (a project whose own history ends with the line: its pull requests end with it too)
    write('notes.txt', 'x\n');
    commit('Add notes\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)');
    git('push', '-q', 'origin', 'main');
    world.milestones = [{ key: 'first', title: 'First things', slices: [A], titles: { [A]: 'Add the sum' } }];
    runtime = await world.start();
    // Without gh on the PATH it cannot be turned on, and says why; nor while gh is not signed in
    // (a folder holding only a link to git: on Linux, gh may live in /usr/bin beside git)
    const noGh = path.join(world.dir, 'no-gh-bin');
    fs.mkdirSync(noGh, { recursive: true });
    const gitBin = (pathBefore ?? '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, 'git'))
      .find((file) => {
        try {
          fs.accessSync(file, fs.constants.X_OK);
          return fs.statSync(file).isFile();
        } catch {
          return false;
        }
      });
    assert.ok(gitBin, 'git is on PATH');
    fs.symlinkSync(gitBin, path.join(noGh, 'git'));
    process.env.PATH = noGh;
    assert.equal(await runtime.pullRequests.cannot(repo), "GitHub's own tool, gh, is not installed on this computer. Relay opens pull requests with it.");
    const gh = fakeGh();
    process.env.PATH = `${path.join(world.dir, 'bin')}:/usr/bin:/bin:${pathBefore ?? ''}`;
    gh.signedIn(false);
    assert.equal(await runtime.pullRequests.cannot(repo), 'gh is not signed in to GitHub on this computer, so Relay cannot open pull requests yet.');
    gh.signedIn(true);
    assert.equal(value((await runtime.request('pullRequests.cannot', { project: repo })) as Outcome<{ problem: string | null }>).problem, null);
    world.pullRequests = true;
    const { runId } = await build(A);
    await waitFor('its pull request to be opened', () => runtime.pullRequests.of(runId)?.state === 'open');
    assert.match((await runtime.pullRequests.body(runId, repo)).body, /\n\n🤖 Generated with \[Claude Code\]\(https:\/\/claude\.com\/claude-code\)$/);
    gh.set('{"state":"CLOSED","mergedAt":null,"mergeCommit":null}');
    await runtime.pullRequests.check();
    await waitFor('the slice to say so', () => slice(A)?.state === 'failed');
    const view = runtime.sliceRecords.view(slice(A) as SliceRecord);
    assert.deepEqual([view.reason, view.failure?.owner, view.retry], ['its pull request #7 was closed without being merged', 'closed', 'build']);
    assert.equal(runtime.orchestration.landedAt(runId), null);
    assert.equal(fs.readdirSync(repo).some((name) => name.startsWith('built-')), false);
  });

  test('registryBuildCommand passes BuildKit inline cache metadata and --cache-from :latest with proper shell quoting', () => {
    const cmd = registryBuildCommand({ kind: 'registry', registry: '10.99.0.1:5000/', image: '/shepless/relay/' }, 'v2.3.0');
    assert.equal(
      cmd,
      "docker build -f 'Dockerfile' --build-arg 'RELAY_VERSION=v2.3.0' --build-arg 'BUILDKIT_INLINE_CACHE=1' --cache-from '10.99.0.1:5000/shepless/relay:latest' -t '10.99.0.1:5000/shepless/relay:v2.3.0' -t '10.99.0.1:5000/shepless/relay:latest' .",
    );

    const quoted = registryBuildCommand(
      { kind: 'registry', registry: 'reg.local:5000', image: 'team/app', dockerfile: "docker/O'Brien.Dockerfile" },
      'v1.0.0',
    );
    assert.equal(
      quoted,
      "docker build -f 'docker/O'\\''Brien.Dockerfile' --build-arg 'RELAY_VERSION=v1.0.0' --build-arg 'BUILDKIT_INLINE_CACHE=1' --cache-from 'reg.local:5000/team/app:latest' -t 'reg.local:5000/team/app:v1.0.0' -t 'reg.local:5000/team/app:latest' .",
    );

    const combined = registryBuildPushCommand({ kind: 'registry', registry: '10.99.0.1:5000', image: 'shepless/relay' }, 'v2.3.0');
    assert.equal(
      combined,
      `${cmd} && docker push '10.99.0.1:5000/shepless/relay:v2.3.0' && docker push '10.99.0.1:5000/shepless/relay:latest'`,
    );
  });

  test('registry release logs per-phase durations (buildMs, gitMs, pushMs, totalMs) on success and failure', async () => {
    const recipe = { kind: 'registry' as const, registry: '127.0.0.1:1', image: 'shepless/demo', dockerfile: 'Dockerfile' };
    write('Dockerfile', 'FROM node:22-slim\n');
    commit('Add Dockerfile');
    git('push', '-q', 'origin', 'main');

    const runScenario = async (opts: {
      buildCode?: number;
      pushCode?: number;
      failGitPush?: boolean;
      buildDelayMs: number;
      gitDelayMs: number;
      pushDelayMs: number;
    }) => {
      let now = 10_000;
      const clock = { now: () => now };
      const entries: { level: 'info' | 'warn'; event: string; facts: LogFacts }[] = [];
      const log: RuntimeLog = {
        info: (event, facts = {}) => void entries.push({ level: 'info', event, facts }),
        warn: (event, facts = {}) => void entries.push({ level: 'warn', event, facts }),
      };
      const core = new StoreCore({ path: ':memory:', clock, log });
      const state = new ProjectState(core, clock);
      const ranCommands: string[] = [];
      let gitDelayed = false;
      const timedGit: GitRunner = {
        run: async (cwd, args, options) => {
          if (args[0] === 'tag' && args[1] === '-a' && !gitDelayed) {
            gitDelayed = true;
            now += opts.gitDelayMs;
          }
          if (opts.failGitPush && args[0] === 'push') {
            return { code: 1, stdout: '', stderr: 'remote rejected' };
          }
          return real.run(cwd, args, options);
        },
      };
      const releases = new Releases({
        core,
        state,
        git: timedGit,
        commands: {
          run: async (input) => {
            ranCommands.push(input.command);
            if (input.command.startsWith('docker build ')) {
              now += opts.buildDelayMs;
              const code = opts.buildCode ?? 0;
              return { code, timedOut: false, tail: code === 0 ? 'built' : 'docker build failed' };
            }
            if (input.command.startsWith('docker push ')) {
              now += opts.pushDelayMs;
              const code = opts.pushCode ?? 0;
              return { code, timedOut: false, tail: code === 0 ? 'pushed' : 'docker push failed' };
            }
            return { code: 0, timedOut: false, tail: '' };
          },
        },
        log,
        roadmap: () => [{ key: 'first', title: 'First things', slices: [A] }],
        tagOf: () => new Map([['first', 'M1']]),
        slice: (_project, specPath) => (specPath === A ? { title: 'Add the sum', doesNow: 'the sum is shown' } : undefined),
        byItself: () => false,
      });
      try {
        await releases.saveRecipe(repo, recipe, 'you said so');
        const problem = await releases.release(repo, 'first');
        return { problem, record: releases.get(repo, 'first'), entries, ranCommands };
      } finally {
        core.close();
      }
    };

    // 1. Success path: all 3 phases logged in order and release.released carries exact buildMs, gitMs, pushMs, totalMs
    const ok = await runScenario({ buildDelayMs: 1200, gitDelayMs: 350, pushDelayMs: 450 });
    assert.equal(ok.problem, null);
    assert.equal(ok.record?.state, 'released');
    assert.equal(ok.ranCommands.length, 2);
    assert.match(ok.ranCommands[0], /--build-arg 'BUILDKIT_INLINE_CACHE=1' --cache-from '127\.0\.0\.1:1\/shepless\/demo:latest'/);
    assert.deepEqual(
      ok.entries.filter((e) => e.event === 'release.phase'),
      [
        { level: 'info', event: 'release.phase', facts: { milestone: 'first', version: 'v0.1.0', phase: 'build', ok: true, durationMs: 1200 } },
        { level: 'info', event: 'release.phase', facts: { milestone: 'first', version: 'v0.1.0', phase: 'git', ok: true, durationMs: 350 } },
        { level: 'info', event: 'release.phase', facts: { milestone: 'first', version: 'v0.1.0', phase: 'push', ok: true, durationMs: 450 } },
      ],
    );
    assert.deepEqual(
      ok.entries.filter((e) => e.event === 'release.released'),
      [
        {
          level: 'info',
          event: 'release.released',
          facts: { milestone: 'first', byItself: false, kind: 'registry', version: 'v0.1.0', buildMs: 1200, gitMs: 350, pushMs: 450, totalMs: 2000 },
        },
      ],
    );

    // 2. Build failure: only build phase runs, git is untouched, release.failed logs buildMs & totalMs with null gitMs/pushMs
    const buildFail = await runScenario({ buildCode: 1, buildDelayMs: 800, gitDelayMs: 100, pushDelayMs: 100 });
    assert.equal(buildFail.problem, null);
    assert.equal(buildFail.record?.state, 'failed');
    assert.equal(git('tag', '--list', 'v0.2.0').trim(), '', 'failed build leaves git untagged');
    assert.deepEqual(
      buildFail.entries.filter((e) => e.event === 'release.phase'),
      [{ level: 'warn', event: 'release.phase', facts: { milestone: 'first', version: 'v0.2.0', phase: 'build', ok: false, durationMs: 800 } }],
    );
    assert.deepEqual(
      buildFail.entries.filter((e) => e.event === 'release.failed'),
      [
        {
          level: 'warn',
          event: 'release.failed',
          facts: { milestone: 'first', safe: null, kind: 'registry', version: 'v0.2.0', failedPhase: 'build', buildMs: 800, gitMs: null, pushMs: null, totalMs: 800 },
        },
      ],
    );

    // 3. Git push failure: build + git logged, push never runs, release.failed logs buildMs, gitMs, null pushMs, totalMs
    const gitFail = await runScenario({ failGitPush: true, buildDelayMs: 400, gitDelayMs: 150, pushDelayMs: 100 });
    assert.equal(gitFail.problem, null);
    assert.equal(gitFail.record?.state, 'failed');
    assert.deepEqual(
      gitFail.entries.filter((e) => e.event === 'release.phase'),
      [
        { level: 'info', event: 'release.phase', facts: { milestone: 'first', version: 'v0.2.0', phase: 'build', ok: true, durationMs: 400 } },
        { level: 'warn', event: 'release.phase', facts: { milestone: 'first', version: 'v0.2.0', phase: 'git', ok: false, durationMs: 150 } },
      ],
    );
    assert.deepEqual(
      gitFail.entries.filter((e) => e.event === 'release.failed'),
      [
        {
          level: 'warn',
          event: 'release.failed',
          facts: { milestone: 'first', safe: null, kind: 'registry', version: 'v0.2.0', failedPhase: 'git', buildMs: 400, gitMs: 150, pushMs: null, totalMs: 550 },
        },
      ],
    );

    // 4. Registry push failure: all 3 phases logged, push ok: false, release.failed logs all 4 timings
    const pushFail = await runScenario({ pushCode: 1, buildDelayMs: 500, gitDelayMs: 200, pushDelayMs: 125 });
    assert.equal(pushFail.problem, null);
    assert.equal(pushFail.record?.state, 'failed');
    assert.deepEqual(
      pushFail.entries.filter((e) => e.event === 'release.phase'),
      [
        { level: 'info', event: 'release.phase', facts: { milestone: 'first', version: 'v0.3.0', phase: 'build', ok: true, durationMs: 500 } },
        { level: 'info', event: 'release.phase', facts: { milestone: 'first', version: 'v0.3.0', phase: 'git', ok: true, durationMs: 200 } },
        { level: 'warn', event: 'release.phase', facts: { milestone: 'first', version: 'v0.3.0', phase: 'push', ok: false, durationMs: 125 } },
      ],
    );
    assert.deepEqual(
      pushFail.entries.filter((e) => e.event === 'release.failed'),
      [
        {
          level: 'warn',
          event: 'release.failed',
          facts: { milestone: 'first', safe: null, kind: 'registry', version: 'v0.3.0', failedPhase: 'push', buildMs: 500, gitMs: 200, pushMs: 125, totalMs: 825 },
        },
      ],
    );
  });
});

import type { DeploymentTarget } from '@relay-v3/contract';
import { BlobStore } from '@relay-v3/storage';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { Worktree } from '../../src/git/worktrees';
import { commit, sh, tempRepo, testWorktrees } from '../_helpers/git';
import { liveAdapters } from '../../src/pipeline/adapters';
import { addSlice, testClock, testProject, workflow } from '../_helpers/pipeline';
import { Releases } from '../../src/pipeline/releases';
import { HostBridge } from '../../src/tools/preview';
import { ToolServer } from '../../src/tools/server';
import { DEPLOYMENT_HANDLERS, handlerFor, parsePinnedDeployment, ProjectIntegrationsStore, UnreadableTargetError, type DeploymentDeps } from '../../src/integrations/registry';
import { projectSources } from '../../src/integrations/sources';

const repos: { cleanup: () => void }[] = [];
afterEach(() => repos.splice(0).forEach((repo) => repo.cleanup()));

const IMAGE = { registry: 'localhost:5000', image: 'shepless/relay', dockerfile: 'deploy/Dockerfile', context: '.' };
const LOCAL: DeploymentTarget = { integrationKey: 'local-docker', ...IMAGE };
const NONE: DeploymentTarget = { integrationKey: 'relay', mode: 'none' };

const pullPage = readFileSync(new URL('../../../contract/src/fixtures/github/repo-pulls.json', import.meta.url), 'utf8');

test('pull requests stay connected when Work changes from local to GitHub or becomes unavailable', async ({ onTestFinished }) => {
  const conn = testProject();
  onTestFinished(() => conn.db.close());
  const store = new ProjectIntegrationsStore(conn);
  const unexpected = (): never => { throw new Error('Listing pull requests must not start work'); };
  const bridge = new HostBridge((message) => {
    if (message.type !== 'host.call' || message.call.name !== 'host.github.pulls' || message.call.input.op !== 'observe') {
      throw new Error('Expected a pull request observation');
    }
    bridge.receive({ type: 'host.answer', callId: message.callId, answer: {
      name: message.call.name, output: { op: 'observed', watching: true, owners: [] },
    } });
  });
  const { work, external } = projectSources(conn, store, {
    bridge, worktrees: testWorktrees(conn, '', ''), repoDir: '', recordsDir: '', projectId: 'p', mainBranch: () => 'trunk',
    now: () => 1, starter: { start: unexpected, startPair: unexpected }, chats: { open: unexpected }, kick: unexpected,
    run: async (command) => ({ ok: true, stdout: command === 'git' ? 'git@github.com:cli/cli.git\n' : pullPage }),
  });
  const pulls = () => external['external.items']({ op: 'pulls' });
  expect(await work.create({ title: 'Local', body: '' })).toMatchObject({
    ok: true, value: { row: { key: { source: store.areaBinding('work').integrationKey } } },
  });
  const page = await pulls();
  expect(page).toMatchObject({ op: 'pulls', total: 75 });
  conn.transaction(() => store.saveBinding({ area: 'work', integrationKey: 'github' }, 1));
  expect(work.capabilities()).toEqual({ ok: true, value: { edit: false } });
  expect(await pulls()).toEqual(page);
  conn.db.exec("UPDATE project_integrations SET integration_key = 'jira' WHERE area = 'work'");
  expect(work.capabilities()).toMatchObject({ ok: false, fault: { code: 'unsupported' } });
  expect(await pulls()).toEqual(page);
});

test.each([
  { name: 'a current relay pin', raw: '{"integrationKey":"relay","mode":"command","command":"npm run release"}', expected: { integrationKey: 'relay', mode: 'command', command: 'npm run release' } },
  { name: 'a current local-docker pin', raw: JSON.stringify(LOCAL), expected: LOCAL },
  { name: 'a current docker-registry pin', raw: JSON.stringify({ integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'team/app' }), expected: { integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'team/app' } },
  { name: 'a legacy tag pin', raw: '{"kind":"tag"}', expected: { integrationKey: 'relay', mode: 'tag' } },
  { name: 'a legacy command pin', raw: '{"kind":"command","command":"make release"}', expected: { integrationKey: 'relay', mode: 'command', command: 'make release' } },
  { name: 'a legacy registry pin', raw: JSON.stringify({ kind: 'registry', ...IMAGE }), expected: LOCAL },
  { name: 'a placeholder', raw: 'none', expected: NONE },
  { name: 'nothing', raw: null, expected: NONE },
  { name: 'a legacy explicit none', raw: '{"kind":"none"}', expected: NONE },
])('a release pinned with $name reads as its target', ({ raw, expected }) => {
  expect(parsePinnedDeployment(raw)).toEqual(expected);
});

test.each([
  '{"integrationKey":"docker-registry","registry":"ghcr.io","image":"team/app"}',
  '{"integrationKey":"nothing"}',
  '{"kind":"registry","image":"team/app"}',
  '{"kind":',
])('a release pinned with the incomplete or corrupted target %s is refused, never read as handled externally', (raw) => {
  expect(() => parsePinnedDeployment(raw)).toThrow(UnreadableTargetError);
});

/** Worktrees whose clean detached checkouts are a temp folder, logging each made at which commit and each removed. */
function replayWorktrees(events: string[], path: string): DeploymentDeps['worktrees'] {
  return {
    project: { repoDir: '/unused', mainBranch: 'main', worktreeRoot: '/unused' }, mainHead: () => Promise.resolve('head'),
    createReplay: (runId, commitId, { install }) => { events.push(`replay:${String(runId)}:${commitId}:${String(install)}`); return Promise.resolve({ path } as Worktree); },
    remove: () => { events.push('removed'); return Promise.resolve(); },
  };
}

/** A bridge that keeps the first sidecar job it is asked for, then refuses it so the publish stops there. */
function stoppingBridge(): { bridge: Pick<HostBridge, 'host'>; jobs: unknown[] } {
  const jobs: unknown[] = [];
  const bridge = { host: (_name: string, input: unknown) => { jobs.push(input); return Promise.reject(new Error('stop')); } } as unknown as Pick<HostBridge, 'host'>;
  return { bridge, jobs };
}

test.each([
  { target: LOCAL, connectionId: undefined },
  { target: { integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'team/app' } as DeploymentTarget, connectionId: 'c1' },
])('the $target.integrationKey handler publishes through relay-docker with the connection it names', async ({ target, connectionId }) => {
  const { bridge, jobs } = stoppingBridge();
  const deps: DeploymentDeps = { worktrees: replayWorktrees([], '/unused'), bridge, releasePollMs: 1 };
  await expect(handlerFor(target).publisher(deps, target).publish({
    idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal, commitId: 'abc',
  })).rejects.toThrow('stop');
  expect(jobs).toEqual([expect.objectContaining({ op: 'start', phase: 'build', registry: target.integrationKey === 'local-docker' ? IMAGE.registry : 'ghcr.io', ...(connectionId ? { connectionId } : {}) })]);
  expect('connectionId' in (jobs[0] as object)).toBe(connectionId !== undefined);
});

test('a registry release with no relay-docker to build it fails with that reason, and a tag or command pins its commit among the relay modes', async () => {
  const deps: DeploymentDeps = { worktrees: replayWorktrees([], '/unused') };
  await expect(DEPLOYMENT_HANDLERS['local-docker'].publisher(deps, LOCAL as never).publish({
    idempotencyKey: 'm1:1', version: 'v1', notes: '', signal: new AbortController().signal,
  })).rejects.toThrow('cannot reach');
  expect(['none', 'tag', 'command'].map((mode) => DEPLOYMENT_HANDLERS.relay.pinsCommit({ integrationKey: 'relay', mode, command: 'x' } as never))).toEqual([false, true, true]);
  expect([DEPLOYMENT_HANDLERS['local-docker'].pinsCommit(LOCAL as never), DEPLOYMENT_HANDLERS['docker-registry'].pinsCommit(undefined as never)]).toEqual([true, true]);
  expect(await DEPLOYMENT_HANDLERS.relay.publisher(deps, NONE as never).publish({
    idempotencyKey: 'm1:1', version: 'v1', notes: '', signal: new AbortController().signal,
  })).toEqual({ version: 'v1', commitId: 'head' });
});

test('a registry build is handed a clean detached worktree of the pinned commit, removed once the job ends', async () => {
  const events: string[] = [];
  const { bridge, jobs } = stoppingBridge();
  const deps: DeploymentDeps = { worktrees: replayWorktrees(events, '/tmp/clean'), bridge, releasePollMs: 1 };
  await expect(handlerFor(LOCAL).publisher(deps, LOCAL).publish({
    idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal, commitId: 'pinned',
  })).rejects.toThrow('stop');
  expect(jobs).toEqual([expect.objectContaining({ phase: 'build', commitId: 'pinned', worktreePath: '/tmp/clean' })]);
  expect(events).toEqual(['replay:null:pinned:false', 'removed']);
});

test.each([
  { name: 'passes', command: 'test ! -e dirty.txt && test -e shared.txt', outcome: 'resolves' },
  { name: 'fails', command: 'exit 3', outcome: 'rejects' },
] as const)('a release command that $name runs in a clean installed worktree of the commit (even with runId omitted) that is removed either way', async ({ command, outcome }) => {
  const repo = tempRepo();
  repos.push(repo);
  writeFileSync(join(repo.repo, 'dirty.txt'), 'uncommitted');
  const head = sh(repo.repo, 'rev-parse', 'main');
  const real = testWorktrees(testProject(), repo.root, repo.repo);
  const events: string[] = [];
  const worktrees: DeploymentDeps['worktrees'] = {
    project: real.project,
    mainHead: () => real.mainHead(),
    createReplay: (runId, commitId, options) => {
      events.push(`replay:${String(runId)}:${commitId}:${String(options.install)}`);
      return real.createReplay(runId, commitId, options);
    },
    remove: (tree) => { events.push('removed'); return real.remove(tree); },
  };
  const target: DeploymentTarget = { integrationKey: 'relay', mode: 'command', command };
  const publishing = handlerFor(target).publisher({ worktrees }, target).publish({
    idempotencyKey: 'm1:1', version: 'v1', notes: '', signal: new AbortController().signal, releaseId: 'r1',
  });
  if (outcome === 'resolves') await expect(publishing).resolves.toEqual({ version: 'v1', commitId: null });
  else await expect(publishing).rejects.toThrow('Your release command stopped with an error (exit code 3).');
  expect(events).toEqual([`replay:null:${head}:true`, 'removed']);
  expect(real.countLive('build')).toBe(0);
  expect(sh(repo.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
});

const settings = (conn: ReturnType<typeof testProject>, target: string | null): void => {
  conn.prepare('UPDATE project_settings SET release_target = ? WHERE id = 1').run(target);
};

test('the saved deployment is the project_integrations binding, else the legacy release_target as v2 or an earlier setting kept it', () => {
  const conn = testProject();
  const store = new ProjectIntegrationsStore(conn);
  expect(store.saved()).toBeNull();
  for (const [stored, expected] of [
    ['tag', { integrationKey: 'relay', mode: 'tag' }],
    ['', NONE],
    ['npm run release', { integrationKey: 'relay', mode: 'command', command: 'npm run release' }],
    [JSON.stringify({ kind: 'registry', ...IMAGE }), LOCAL],
    ['{"kind":"none"}', NONE],
  ] as const) {
    settings(conn, stored);
    expect(store.saved(), stored).toEqual(expected);
  }
  settings(conn, '{"kind":');
  expect(() => store.saved()).toThrow(UnreadableTargetError);
  conn.prepare("INSERT INTO project_integrations (area, integration_key, connection_id, config_json, updated_at) VALUES ('deployment', 'docker-registry', 'c1', ?, 1)")
    .run('{"registry":"ghcr.io","image":"team/app"}');
  expect(store.saved()).toEqual({ integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'team/app' });
});

test('saving a deployment replaces the binding and hands it to the open releases, but refuses a build path outside the repository', () => {
  const conn = testProject();
  addSlice(conn, 's1', 'completed');
  conn.db.exec("INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('r1', 'm1', 'm1:1', 'Ship', 'none', 'pending', 1, 1)");
  const store = new ProjectIntegrationsStore(conn);
  const save = (next: DeploymentTarget, at: number): DeploymentTarget => conn.transaction(() => store.saveDeployment(next, at));
  const target: DeploymentTarget = { integrationKey: 'docker-registry', connectionId: 'c1', registry: 'https://ghcr.io/', image: 'team/app', dockerfile: 'Dockerfile' };

  const saved = save(target, 7);
  expect(saved).toEqual({ ...target, registry: 'ghcr.io' });
  expect(store.saved()).toEqual(saved);
  expect(conn.prepare("SELECT connection_id AS connectionId, config_json AS config FROM project_integrations WHERE area = 'deployment'").get())
    .toEqual({ connectionId: 'c1', config: '{"registry":"ghcr.io","image":"team/app","dockerfile":"Dockerfile"}' });
  expect(parsePinnedDeployment((conn.prepare("SELECT target FROM releases WHERE id = 'r1'").get() as { target: string }).target)).toEqual(saved);

  expect(() => save({ ...target, context: '../elsewhere' }, 8)).toThrow('not inside the repository');
  expect(save(NONE, 9)).toEqual(NONE);
  expect(store.saved()).toEqual(NONE);
});

test('resetting the deployment lets every open release not yet publishing go of its pinned recipe and the plan made for it, and no release in git or the registry', () => {
  const conn = testProject();
  addSlice(conn, 's1', 'completed');
  const pinned = JSON.stringify(LOCAL);
  const plan = JSON.stringify({ computedAt: 1, baseCommitId: null, headCommitId: 'h', items: [] });
  const insert = conn.prepare("INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, data_json, created_at, updated_at) VALUES (?, 'm1', ?, 'Ship', ?, ?, ?, 1, 1)");
  insert.run('gate', 'k1', pinned, 'awaiting_gate', JSON.stringify({ publishPlan: JSON.parse(plan), publishOverrides: { updater: false } }));
  insert.run('frozen', 'k2', pinned, 'held', JSON.stringify({ publishPlan: JSON.parse(plan), publishPhase: 'push' }));
  const store = new ProjectIntegrationsStore(conn);
  conn.transaction(() => store.saveDeployment(LOCAL, 1));

  conn.transaction(() => store.reset('deployment', 9));

  expect(conn.prepare("SELECT id, target, data_json ->> '$.publishPlan' IS NOT NULL AS planned, data_json ->> '$.publishOverrides.updater' AS kept FROM releases ORDER BY id").all()).toEqual([
    { id: 'frozen', target: pinned, planned: 1, kept: null },
    { id: 'gate', target: 'none', planned: 0, kept: 0 },
  ]);
});

test('a project that saved nothing is offered what its repository suggests, mapped to a deployment target', async () => {
  const repo = tempRepo();
  repos.push(repo);
  commit(repo.repo, { 'package.json': '{"scripts":{"release":"node release.js"}}' });
  const conn = testProject();
  const store = new ProjectIntegrationsStore(conn);
  expect(await store.getDeployment(repo.repo, {})).toEqual({ target: { integrationKey: 'relay', mode: 'command', command: 'npm run release' }, source: 'detected' });
  expect(await store.getDeployment(undefined, {})).toEqual({ target: NONE, source: 'detected' });
  conn.transaction(() => store.saveDeployment(LOCAL, 1));
  expect(await store.getDeployment(repo.repo, {})).toEqual({ target: LOCAL, source: 'saved' });
});

const UPDATER = { id: 'updater', label: 'Updater', image: 'team/updater', tagMode: 'release', publishPolicy: 'on_change', watchPaths: ['updater/'] } as const;

test('companions are kept in config_json beside the image, round-trip through a save and a pin, and an image without any stores no key for them', () => {
  const conn = testProject();
  const store = new ProjectIntegrationsStore(conn);
  const save = (next: DeploymentTarget): DeploymentTarget => conn.transaction(() => store.saveDeployment(next, 1));
  const config = (): string => (conn.prepare("SELECT config_json AS config FROM project_integrations WHERE area = 'deployment'").get() as { config: string }).config;
  const target: DeploymentTarget = { integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'team/app', companions: [{ ...UPDATER, label: ' Updater ', image: '/team/updater/' }] };

  const saved = save(target);
  expect(saved).toEqual({ ...target, companions: [UPDATER] });
  expect(store.saved()).toEqual(saved);
  expect(parsePinnedDeployment(JSON.stringify(saved))).toEqual(saved);
  expect(JSON.parse(config())).toEqual({ registry: 'ghcr.io', image: 'team/app', companions: [UPDATER] });

  save({ ...target, companions: [] });
  expect(config()).toBe('{"registry":"ghcr.io","image":"team/app"}');
  expect(store.saved()).toEqual({ integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'team/app' });
});

test('a save refuses companions that collide with the primary image or each other, and a stored list that is not valid loads as none', () => {
  const conn = testProject();
  const store = new ProjectIntegrationsStore(conn);
  const target: DeploymentTarget = { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'team/app' };
  expect(() => conn.transaction(() => store.saveDeployment({ ...target, companions: [{ ...UPDATER, image: 'team/app' }] }, 1))).toThrow('primary image');
  expect(() => conn.transaction(() => store.saveDeployment({ ...target, companions: [UPDATER, UPDATER] }, 1))).toThrow('used twice');
  conn.prepare("INSERT INTO project_integrations (area, integration_key, connection_id, config_json, updated_at) VALUES ('deployment', 'local-docker', NULL, ?, 1)")
    .run(JSON.stringify({ registry: 'localhost:5000', image: 'team/app', companions: [{ ...UPDATER, id: 'primary' }] }));
  expect(store.saved()).toEqual(target);
});

test.each<DeploymentTarget>([
  { integrationKey: 'relay', mode: 'tag', githubRelease: true },
  { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'team/app', githubRelease: true },
  { integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'team/app', githubRelease: true },
])('the GitHub Release flag of a $integrationKey target is saved and survives a release pinning it', (target) => {
  const conn = testProject();
  const store = new ProjectIntegrationsStore(conn);
  conn.transaction(() => store.saveDeployment(target, 1));
  expect(store.saved()).toEqual(target);
  expect(parsePinnedDeployment(JSON.stringify(target))).toEqual(target);
});

/** A train cut and prepared over the live release adapters, wired to the project's saved deployment as the engine wires them; `afterNotes` runs once the notes step is done. */
function liveTrain(conn: ReturnType<typeof testProject>, afterNotes: () => void) {
  const made = tempRepo();
  repos.push(made);
  const store = new ProjectIntegrationsStore(conn);
  const { release } = liveAdapters({
    conn, blobs: new BlobStore(join(made.root, 'blobs')), now: () => 5, deployment: async () => (await store.getDeployment(made.repo, {})).target,
    worktrees: testWorktrees(conn, made.root, made.repo), tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: null, quota: null, agents: null, config: null }),
    leases: { requestLease: async () => ({ granted: true, leaseId: 'l1' }), renewLease: async () => 'granted', releaseLease: () => undefined },
    spawn: () => { throw new Error('this release spawns no runner'); },
  });
  const releases = new Releases({
    conn, now: testClock().now, workflows: () => [workflow('release', {}, { release_notes: { max_retries: 0 }, verify: { enabled: false }, post_release_verify: { enabled: false } })],
    adapters: { ...release, notes: async (context) => { const written = await release.notes(context); afterNotes(); return written; } },
  });
  const releaseId = releases.cutTrain('Train') ?? '';
  releases.prepare(releaseId);
  return { releases, releaseId, store };
}

test.each([
  { name: 'saved for the project', at: 'release_notes', saved: true, pinned: null },
  { name: 'pinned before the notes', at: 'release_notes', saved: false, pinned: 'before' },
  { name: 'pinned past the notes', at: 'release_gate', saved: false, pinned: 'after' },
])('an unreadable target $name holds the live release at $at without waking Lead and retries successfully with a saved publisher', async ({ at, saved, pinned }) => {
  const conn = testProject();
  addSlice(conn, 's1', 'completed');
  conn.db.exec("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES ('lead', 'Lead', 'claude', 1, 'open', 1, 1)");
  if (saved) settings(conn, '{"kind":');
  let corrupted = false;
  const corrupt = (): void => { if (!corrupted) conn.prepare('UPDATE releases SET target = ?').run('{"kind":'); corrupted = true; };
  const { releases, releaseId, store } = liveTrain(conn, () => { if (pinned === 'after') corrupt(); });
  if (pinned === 'before') corrupt();
  await releases.advance(releaseId, () => true);

  const state = () => (conn.prepare('SELECT state FROM releases').get() as { state: string }).state;
  const { message } = new UnreadableTargetError();
  expect(state()).toBe('held');
  expect(conn.prepare("SELECT step_name AS step, last_error AS error FROM step_dispatches WHERE outcome = 'failed'").all()).toEqual([{ step: at, error: message }]);
  expect(conn.prepare('SELECT count(*) AS mails FROM agent_mail').get()).toEqual({ mails: 0 });

  conn.transaction(() => store.saveDeployment(NONE, 6));
  expect(await releases.retryHeld(releaseId)).toBe(releaseId);
  await releases.advance(releaseId, () => true);
  expect(state()).toBe('awaiting_gate');
  releases.decide(releaseId, 'go');
  await releases.advance(releaseId, () => true);
  expect(state()).toBe('released');
});

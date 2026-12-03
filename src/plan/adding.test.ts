import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useStoredPlans } from '../roadmap/PlanFiles';
import type { CommandRunner } from '../runtime/commands/CommandRunner';
import { NodeGitRunner } from '../runtime/git/Git';
import { useRecordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import { addingShown, countsSaid, didLines, foundOf, nextStepOf } from '../shared/adding';
import type { AddingView, Look } from '../shared/contracts/adding';
import { SIDE_REQUESTS } from '../shared/contracts/slices';
import { readSettings } from '../shared/settings';
import { addingHost, onboardingPrompt } from './adding';
import { lookAt, planFileOf, runOf } from './look';
import { createPlan, type PlanEnv } from './PlanService';

const PLAN = [
  '# tiktok implementation plan',
  '',
  '## Earlier plan (2026-11-06, superseded)',
  '',
  '### Phase 1: Old start',
  '',
  '- [ ] Something that no longer counts',
  '',
  '## Production plan (2026-11-17)',
  '',
  '### Phase 1: Safety fixes',
  '',
  'Goal: Nothing the workers do can lose a post.',
  '',
  '- [ ] Pin the account',
  '- [ ] Retry the upload',
  '',
  '### Phase 2: Worker split',
  '',
  'Split the one worker into a scheduler and an uploader.',
  '',
  '- [ ] Scheduler',
  '- [ ] Uploader',
  '- [ ] Hand-over between them',
  '',
].join('\n');

const MAKEFILE = [
  '.PHONY: dev dev-down migrate test help',
  '',
  'help:',
  '\t@echo "Configure .secrets first, then make migrate"',
  '',
  'dev: ## starts its 3 services',
  '\tdocker compose up -d',
  '',
  'dev-down: ## stops them',
  '\tdocker compose down',
  '',
  'migrate: ## updates the database',
  '\tdocker compose exec backend alembic upgrade head',
  '',
  'test:',
  '\tdocker compose -f docker-compose.test.yml run --rm tests',
  '',
].join('\n');

const COMPOSE = [
  'name: tiktok-dev',
  'services:',
  '  db:',
  '    image: postgres:16',
  '  backend:',
  '    build: ./backend',
  '    ports:',
  '      - "${DEV_BACKEND_PORT:-8001}:8000"',
  '    secrets:',
  '      - api_key',
  '  frontend:',
  '    build: ./frontend',
  '    ports:',
  '      - "${DEV_FRONTEND_PORT:-5175}:5173"',
  'secrets:',
  '  api_key:',
  '    file: ./.secrets/api_key',
  '',
].join('\n');

function snapshot(dir: string, withGit: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string) => {
    for (const entry of fs.readdirSync(path.join(dir, at), { withFileTypes: true })) {
      const rel = path.join(at, entry.name);
      if (entry.name === '.git' && !withGit) {
        continue;
      }
      if (entry.isDirectory()) {
        walk(rel);
      } else {
        out[rel] = createHash('sha1').update(fs.readFileSync(path.join(dir, rel))).digest('hex');
      }
    }
  };
  walk('');
  return out;
}

class Commands implements CommandRunner {
  ran: string[] = [];
  answer: (command: string) => { code: number; tail?: string } = () => ({ code: 0 });
  async run(input: Parameters<CommandRunner['run']>[0]) {
    this.ran.push(input.command);
    const result = this.answer(input.command);
    input.onOutput?.(`${input.command}: working\n${result.tail ?? `${input.command} done`}\n`);
    return { code: result.code, timedOut: false, tail: result.tail ?? '' };
  }
}

suite('Adding an existing project (instant 1-card confirm -> serial Lead onboarding)', function () {
  this.timeout(120000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let records: string;
  let commands: Commands;
  let removed: string[];
  let askAsideCalls: number;
  const stops: (() => void)[] = [];
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file: string, text: string, root = repo) => (fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileSync(path.join(root, file), text));
  const team: Look['team'] = [
    { name: 'Lead', runner: 'Claude Code', model: 'Fable 5.2' },
    { name: 'Coder', runner: 'Claude Code', model: 'Opus 5.5' },
    { name: 'Reviewer', runner: 'Antigravity', model: 'Gemini 4 Neon' },
  ];

  const env = (root: string, backing = new Map<string, unknown>()): PlanEnv => ({
    root: () => root,
    watchRecords: () => () => undefined,
    state: { get: (key) => backing.get(key) as never, set: (key, value) => void backing.set(key, value) },
    settings: readSettings(() => undefined),
    leadAgent: () => 'Lead',
    openChat: () => undefined,
    openToRead: async () => undefined,
    ask: async () => undefined,
    confirm: async () => true,
    openExternal: async () => undefined,
    showText: async () => undefined,
    onDispose: (stop) => void stops.push(stop),
  });

  const start = async (backing = new Map<string, unknown>()) => {
    runtime = await world.start();
    (runtime as unknown as { askAside: () => Promise<string | undefined> }).askAside = async () => {
      askAsideCalls += 1;
      return undefined;
    };
    await runtime.newCore.decideDefault(repo, true, true);
    const planEnv = env(repo, backing);
    const plan = createPlan(planEnv, runtime, () => undefined);
    plan.movePlan();
    const host = addingHost({
      env: planEnv,
      runtime,
      plan,
      tell: () => undefined,
      removeProject: (said) => void removed.push(said),
    });
    host.watch();
    return { host, plan, backing };
  };

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    commands = new Commands();
    world.commands = commands;
    removed = [];
    askAsideCalls = 0;
    fs.mkdirSync(path.join(world.dir, 'tiktok'));
    repo = fs.realpathSync(path.join(world.dir, 'tiktok'));
    records = path.join(fs.realpathSync(world.dir), 'records');
    fs.mkdirSync(records);
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    write('.gitignore', '.env\n.secrets/\nnode_modules/\n');
    write('docker-compose.yml', COMPOSE);
    write('docker-compose.test.yml', 'services:\n  tests:\n    build: ./backend\n');
    write('Makefile', MAKEFILE);
    write('frontend/package.json', JSON.stringify({ name: 'frontend', scripts: { dev: 'vite', test: 'vitest run' }, dependencies: { vue: '3.5.0' } }));
    write('frontend/package-lock.json', '{}');
    write('frontend/vitest.config.ts', 'export default {};\n');
    write('.github/workflows/ci.yml', 'name: Offline Docker checks\non: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make install\n      - run: make check\n');
    write('IMPLEMENTATION_PLAN.md', PLAN);
    write('README.md', '# tiktok\n');
    write('AGENTS.md', '# Agents\n');
    write('docs/overview.md', '# Overview\n');
    write('docs/platform/workers.md', '# Workers\n');
    write('docs/platform/signer.md', '# Signer\n');
    write('docs/frontend/ux.md', '# UX\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'tiktok as it is');
    write('.env', 'DEV_FRONTEND_PORT=5175\nAPI_TOKEN=never-read-this\n');
    write('.secrets/api_key', 'never-read-this-either\n');
  });

  teardown(async () => {
    stops.splice(0).forEach((stop) => stop());
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useStoredPlans(undefined);
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  test('begin() does a fast read-only git check with ZERO LLM calls and writes nothing to the folder', async () => {
    const before = snapshot(repo, true);
    const { host } = await start();
    await host.begin();
    const view = host.get();
    assert.equal(view?.stage, 'found');
    assert.equal(view?.name, 'tiktok');
    assert.equal(view?.look.git?.repo, true);
    assert.equal(view?.look.git?.branch, 'main');
    assert.equal(view?.look.git?.changed, 0);
    assert.equal(askAsideCalls, 0, 'must never spawn an LLM call while adding');
    assert.deepEqual(commands.ran, [], 'must never run tests or install commands before Add');
    assert.deepEqual(snapshot(repo, true), before, 'nothing in the folder, including .git, was written');
  });

  test('act("add") immediately opens Lead chat with serial onboarding (run -> test -> knowledge), with NO parallel baseline or knowledge storm', async () => {
    const sentMessages: { sessionId: string; text: string }[] = [];
    const { host } = await start();
    const originalRequest = runtime.request.bind(runtime);
    runtime.request = (async (name: string, params: Record<string, unknown>) => {
      if (name === 'session.send') {
        sentMessages.push({ sessionId: String(params.sessionId), text: String(params.text) });
        return { ok: true, value: {} };
      }
      return originalRequest(name as never, params as never);
    }) as typeof runtime.request;

    await host.begin();
    const res = await host.act('add');
    assert.deepEqual(res, { problem: null });
    assert.equal(host.get()?.stage, 'ended', 'adding closes immediately so Project Lead chat takes over');
    assert.equal(addingShown(host.get(), false), false, 'AddingPage is never shown again after Add');
    assert.equal(runtime.newCore.adding(repo), false, 'NewCore adding flag is cleared');
    assert.equal(runtime.newCore.baselineOf(repo), undefined, 'must NOT launch a surprise parallel background baseline');
    assert.deepEqual(commands.ran, [], 'no background shell commands started in parallel');

    // Allow the non-blocking fire-and-forget project.chat -> session.send microtask to settle
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sentMessages.length, 1, 'sends exactly one serial onboarding prompt into Lead project chat');
    const chat = runtime.projectChats.of(repo);
    assert.ok(chat, 'project Lead chat exists');
    assert.equal(sentMessages[0].sessionId, chat.id);
    assert.match(sentMessages[0].text, /strictly one step at a time, in serial order/i);
    assert.match(sentMessages[0].text, /1\. \*\*How to run/i);
    assert.match(sentMessages[0].text, /2\. \*\*How to test/i);
    assert.match(sentMessages[0].text, /3\. \*\*Project knowledge/i);
    assert.equal(sentMessages[0].text, onboardingPrompt({ name: 'tiktok', root: repo }));
  });

  test('Cancel is ONLY allowed before Add; once added, Cancel is refused and NEVER removes the project', async () => {
    const { host } = await start();
    await host.begin();
    const before = snapshot(repo, true);

    // Pre-confirm cancel removes the unconfirmed project cleanly
    const cancelled = await host.act('cancel');
    assert.equal(cancelled.problem, null);
    assert.equal(host.get(), null);
    assert.equal(removed.length, 1);
    assert.deepEqual(snapshot(repo, true), before);

    // Post-confirm cancel is strictly refused
    removed = [];
    await host.begin();
    await host.act('add');
    assert.equal(host.get()?.stage, 'ended');
    const refused = await host.act('cancel');
    assert.match(refused.problem ?? '', /already added/i);
    assert.equal(removed.length, 0, 'Cancel must NEVER delete or remove an already-added project');
  });

  test('resume() heals legacy proving/failed/done stages into ended and addingShown() never hijacks after Add', async () => {
    for (const legacyStage of ['proving', 'failed', 'done'] as const) {
      assert.equal(addingShown({ stage: legacyStage }, false), false, `addingShown must be false for ${legacyStage}`);
      const stale: AddingView = {
        stage: legacyStage,
        name: 'tiktok',
        root: repo,
        startedAt: Date.now() - 10_000,
        addedAt: Date.now() - 5_000,
        rows: [],
        look: {},
        run: null,
        plan: 'out',
        brought: null,
        knowledge: { topics: [], done: 0 },
        lead: null,
        withoutTests: false,
      };
      const backing = new Map<string, unknown>([['relay.adding', stale]]);
      const { host } = await start(backing);
      await host.resume();
      assert.equal(host.get()?.stage, 'ended', `legacy ${legacyStage} heals to ended on resume`);
    }
    assert.equal(addingShown({ stage: 'looking' }, false), true);
    assert.equal(addingShown({ stage: 'found' }, false), true);
    assert.equal(addingShown({ stage: 'ended' }, false), false);
  });

  test('lookAt, planFileOf, runOf, foundOf, countsSaid, nextStepOf and didLines remain intact for callers', async () => {
    const before = snapshot(repo, true);
    const look = await lookAt(repo, { git: new NodeGitRunner(), tools: () => ['Claude Code'], team: () => team, report: () => undefined });
    assert.deepEqual(snapshot(repo, true), before);
    assert.equal(look.compose[0].name, 'tiktok-dev');
    assert.equal(look.test.command, 'make test');
    const run = runOf(look);
    assert.deepEqual([run.state, run.start, run.stop, run.url], ['guessed', 'make dev && make migrate', 'make dev-down', 'http://localhost:5175']);
    const items = foundOf({ name: 'tiktok', look, run, plan: 'in' });
    assert.equal(countsSaid(items), '6 found, 1 guessed, nothing needs you');
    assert.equal(planFileOf('IMPLEMENTATION_PLAN.md', PLAN).tasks, 5);
    assert.equal(
      runOf({
        compose: [{ file: 'docker-compose.server.yml', name: null, services: ['relay-server'], ports: [], secrets: [], data: null }],
        make: [],
        makeNotes: [],
      }).state,
      'needs',
    );
    const slice = { specPath: '.relay/milestones/m1/01-pin.md', title: 'Pin the account' };
    assert.equal(nextStepOf([{ id: 'm1', title: 'Safety fixes', tag: 'M1', status: 'active', slices: [slice] }]).label, 'Start the first slice');
    assert.equal(nextStepOf([{ id: SIDE_REQUESTS.id, title: 'Side Requests', slices: [slice] }]).label, 'Plan a roadmap with Lead');
    assert.equal(didLines({ name: 'x', baseline: null, plan: 'out', planFile: null, brought: null, knowledge: { topics: [], done: 0 }, withoutTests: false }).length, 1);
  });
});

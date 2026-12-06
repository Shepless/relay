import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildDashboard } from '../board/dashboard';
import type { CommandRunner } from '../commands/CommandRunner';
import { useRecordsRoot } from '../records';
import type { Runtime } from '../Runtime';
import { TestWorld } from '../testing/harness';
import { heldOf, isWait, SliceLog, stateOf, timesOf } from './sliceLog';
import { summaryOf, timesAt } from './sliceSummary';

export async function waitFor(what: string, check: () => boolean, ms = 30000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export const steps = (...list: Record<string, unknown>[]) => list;
export const verdictOf = (said: string, findings?: Record<string, unknown>[], more: Record<string, unknown> = {}) => ({ relay: { tool: 'verdict', args: { verdict: said, ...(findings ? { findings } : {}) } }, ...more });
export const NOT_ASKED = 'what it does now';

/** The project's commands, scripted: each run of the tests takes the next result (the last one repeats); anything else passes. */
export class Tests implements CommandRunner {
  readonly calls: { cwd: string; command: string }[] = [];
  results: { code: number | null; tail?: string }[] = [{ code: 0 }];
  /** Runs when a test run begins (a test holds one open here). */
  before: ((cwd: string) => Promise<void>) | undefined;
  /** What a command other than the tests answers, by its text (the product's backup command). */
  others: Record<string, { code: number | null; tail?: string }> = {};
  /** Decides a run's result from where it runs (the merge copy, a build copy), before `results` is asked. */
  decide: ((cwd: string) => { code: number | null; tail?: string } | undefined) | undefined;
  /** How many runs of the tests are under way now, and the most there ever were at once. */
  running = 0;
  most = 0;
  async run(input: { cwd: string; command: string }) {
    this.calls.push({ cwd: input.cwd, command: input.command });
    if (this.others[input.command]) {
      return { timedOut: false, tail: '', ...this.others[input.command] };
    }
    // (what Relay itself asks of Docker about a copy's containers is no run of the tests)
    if (/\bdocker (compose|ps)\b/.test(input.command)) {
      return { code: 0, timedOut: false, tail: '' };
    }
    // (only runs of the tests are counted: an install is no test run)
    const counted = /(^|\s)test(\s|$)/.test(input.command) ? 1 : 0;
    this.running += counted;
    this.most = Math.max(this.most, this.running);
    try {
      await this.before?.(input.cwd);
      const decided = this.decide?.(input.cwd);
      const result = decided ?? (this.results.length > 1 ? (this.results.shift() as { code: number | null; tail?: string }) : this.results[0]);
      return { code: result.code, timedOut: false, tail: result.tail ?? '' };
    } finally {
      this.running -= counted;
    }
  }
}

export const SPEC = '.relay/milestones/m1/01-parser.md';

/**
 * Has every event added while it is on check that the summary written with it equals a replay of the list, and that
 * its times give `timesOf`'s at a fixed clock (before, at and after the event). Returns what disagreed, and the undo.
 */
export function checkSummaries(): { wrong: string[]; undo: () => void } {
  const wrong: string[] = [];
  const add = SliceLog.prototype.add;
  SliceLog.prototype.add = function (this: SliceLog, ...args: Parameters<SliceLog['add']>) {
    const event = add.apply(this, args);
    const stored = this.stored(event.sliceId);
    if (stored) {
      const events = this.of(event.sliceId);
      const summary = summaryOf(events);
      const said = `${event.sliceId}#${event.seq} (${event.kind})`;
      if (stored.logSeq !== event.seq || stored.coreState !== stateOf(events) || stored.coreJson !== (summary ? JSON.stringify(summary) : null)) {
        wrong.push(`${said}: stored ${JSON.stringify(stored)}`);
      }
      for (const at of [event.at - 1, event.at, event.at + 60_000]) {
        if (summary && JSON.stringify(timesAt(summary.times, at)) !== JSON.stringify(timesOf(events, at))) {
          wrong.push(`${said}: times at ${at}`);
        }
      }
    }
    return event;
  } as SliceLog['add'];
  return { wrong, undo: () => (SliceLog.prototype.add = add) };
}

/**
 * The pipeline suite's world: registers its setup and teardown (call it inside the suite) and returns the world, runtime,
 * repository and scripted tests, set afresh before each test, with the helpers that drive and read them.
 */
export function pipelineWorld() {
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let tests: Tests;
  let summaries: ReturnType<typeof checkSummaries>;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const subjects = () => git('log', '--format=%s', 'main').split('\n');
  const read = (file: string) => fs.readFileSync(path.join(repo, file), 'utf8');
  const marker = (name: string) => path.join(world.dir, name);
  const record = (specPath = SPEC) => runtime.sliceRecords.get(repo, specPath);
  const events = (specPath = SPEC) => ((slice) => (slice ? runtime.pipeline.log.of(slice.id) : []))(record(specPath));
  // (the merge's own steps and waits are times, not moves: looked at by the tests that are about them)
  const kinds = (specPath = SPEC) => events(specPath).filter((event): boolean => event.kind !== 'merge_step' && !(event.kind === 'merge' && (event.data.step === 'behind' || event.data.step === 'testing')) && !isWait(event)).map((event) => (event.kind === 'state' ? `→${event.data.to}` : event.kind === 'held' ? `held:${event.data.kind}` : event.kind === 'agent_started' ? `${event.data.role}:${event.data.reason ?? event.data.ask ?? ''}` : event.kind === 'test' ? `test:${event.data.cannotStart ? 'cannot start' : event.data.exit}${event.data.merged ? ' (merged)' : ''}` : event.kind === 'verdict' ? `verdict:${event.data.verdict}${event.data.assumed ? ' (assumed)' : ''}` : event.kind === 'merge' ? `merge:${event.data.step}` : event.kind === 'replan' ? `replan:${event.data.step}` : event.kind === 'diff' ? `diff:${event.data.files}` : event.kind));
  const startOn = async () => {
    world.commands = tests;
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'passed');
  };
  const build = async (specPath = SPEC) => {
    const started = await runtime.request('slice.start', { specPath, cwd: repo, agentName: 'Lead' });
    assert.equal(started.ok, true, JSON.stringify(started));
    await waitFor('its record', () => !!record(specPath));
  };
  const merged = async (specPath = SPEC, ms = 60000) => {
    await waitFor(`${specPath} to be merged or held for the owner`, () => stateOf(events(specPath)) === 'merged' || heldOf(events(specPath))?.kind === 'owner', ms);
    assert.equal(stateOf(events(specPath)), 'merged', kinds(specPath).join(' '));
    await waitFor('its record to say done', () => record(specPath)?.state === 'done');
  };
  const held = async (kind: string, specPath = SPEC) => {
    await waitFor(`${specPath} to be held (${kind})`, () => heldOf(events(specPath))?.kind === kind || stateOf(events(specPath)) === 'merged');
    assert.equal(heldOf(events(specPath))?.kind, kind, kinds(specPath).join(' '));
  };
  /** The slice's build chat: when it was marked done, and whether "Your turn" lists it. */
  const buildChat = (specPath = SPEC) => {
    const id = runtime.orchestration.getRun(record(specPath)?.runId as string)?.coordinatorSessionId as string;
    const yourTurn = buildDashboard(runtime.journal, runtime.orchestration, []).yourTurn.some((work) => work.sessionId === id);
    return { doneAt: runtime.journal.getSession(id)?.doneAt, yourTurn };
  };
  const questions = () => runtime.journal.listSessions().flatMap((session) => runtime.journal.listItems(session.id)).filter((item) => item.kind === 'question' && item.payload.state === 'open');

  setup(() => {
    summaries = checkSummaries();
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    world.autoMerge = true;
    tests = new Tests();
    fs.mkdirSync(path.join(world.dir, 'ws'));
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    const records = path.join(fs.realpathSync(world.dir), 'records');
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scratch', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    // The builder writes a file and simply ends its reply: nothing is reported. The reviewer gives the one verdict field
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { say: 'The parser reads a file and prints its lines.', only: NOT_ASKED });
    world.agents.Critic.onDispatch = steps(verdictOf('approve'));
  });
  teardown(async () => {
    try {
      await runtime?.newCore.settled().catch(() => undefined);
      await world.shutdown();
      useRecordsRoot((project) => path.join(project, '.relay'));
    } finally {
      summaries.undo();
    }
    assert.deepEqual(summaries.wrong, [], 'a summary kept on a slice differs from a replay of its list');
  });
  return {
    get world() {
      return world;
    },
    get runtime() {
      return runtime;
    },
    set runtime(value: Runtime) {
      runtime = value;
    },
    get repo() {
      return repo;
    },
    get tests() {
      return tests;
    },
    git, subjects, read, marker, record, events, kinds, startOn, build, merged, held, questions, buildChat,
  };
}

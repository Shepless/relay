// test-seconds: 9
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CommandRunner } from '../commands/CommandRunner';
import { useRecordsRoot } from '../records';
import type { Runtime } from '../Runtime';
import { TestWorld } from '../testing/harness';
import type { ActivityEntry, SliceRecord, SliceState } from '../../shared/contracts/slices';
import { sliceLine } from '../../shared/contracts/slices';
import type { Dashboard } from '../../shared/contracts/dashboard';
import { askKey, asksOfSlices, SLICE_STATE, sliceWaits } from '../../shared/needs';
import { CORE_STATES, heldOf, shownAs, stateOf, type HeldKind, type LogData, type LogEvent, type LogKind } from './sliceLog';

async function waitFor(what: string, check: () => boolean, ms = 30000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

const steps = (...list: Record<string, unknown>[]) => list;
const verdictOf = (said: string) => ({ relay: { tool: 'verdict', args: { verdict: said } } });
const NOT_ASKED = 'what it does now';

/** The project's commands, scripted: each run of the tests takes the next result (the last one repeats); anything else passes. */
class Tests implements CommandRunner {
  results: { code: number | null; tail?: string }[] = [{ code: 0 }];
  async run() {
    const result = this.results.length > 1 ? (this.results.shift() as { code: number | null; tail?: string }) : this.results[0];
    return { code: result.code, timedOut: false, tail: result.tail ?? '' };
  }
}

suite('The new core joined to the rest: what the old screens are told (pure rules)', () => {
  const list = (...events: { [K in LogKind]: [K, LogData[K]] }[LogKind][]): LogEvent[] => events.map(([kind, data], index) => ({ sliceId: 's', seq: index + 1, at: (index + 1) * 1000, kind, data }) as LogEvent);
  const begun: ['begun', LogData['begun']] = ['begun', { runId: 'r', title: 'Tags', builder: 'Coder', spec: 'Build it', specPath: '.relay/milestones/m1/01-tags.md', lanes: [], reviewers: [] }];

  test('a slice of the pipeline is only ever shown in a state the screens still have: never the review before a merge that is gone', () => {
    const kinds: (HeldKind | null)[] = [null, 'baseline', 'retrying', 'owner', 'stopped', 'usage'];
    const seen = new Set<SliceState>();
    for (const state of CORE_STATES) {
      for (const kind of kinds) {
        for (const approved of [false, true]) {
          const shown = shownAs(list(begun, ['state', { to: state }], ...(approved ? [['approved', { why: 'approve' }] as ['approved', LogData['approved']]] : []), ...(kind ? [['held', { kind, text: 'x', will: '', tried: [] }] as ['held', LogData['held']]] : [])));
          if (shown) {
            seen.add(shown.state);
          }
        }
      }
    }
    assert.deepEqual([...seen].sort(), ['building', 'checking', 'done', 'failed', 'merging', 'reviewing', 'stopped']);
    assert.equal(seen.has('awaiting'), false);
    // (and each of those is a step of Plan → Build → Test → Check → Merged, or one of Failed and Stopped)
    assert.deepEqual([...seen].sort().map((state) => SLICE_STATE[state]), ['build', 'test', 'done', 'failed', 'merging', 'review', 'stopped']);
  });

  test('held waiting for usage it stays where it is: at work, not failed', () => {
    const events = list(begun, ['state', { to: 'building' }], ['held', { kind: 'usage', text: 'Waiting for usage: Coder has none left, and nothing else is set for it to run on.', will: 'It carries on by itself when its usage starts again.', tried: [], sessionId: 'c' }]);
    assert.deepEqual(shownAs(events), { state: 'building', reason: null });
    assert.equal(heldOf(events)?.kind, 'usage');
    assert.equal(heldOf([...events, ...list(['released', { why: 'usage is back' }]).map((event) => ({ ...event, seq: 9 }))]), null);
  });
});

/**
 * The two halves of the rebuilt core as one system (docs/plans/relay-core.md): a slice moved by the six-state pipeline
 * is shown by the screens there are, keeps the project's knowledge up to date, makes its milestone ready to release,
 * is put up as a pull request where the project asks for that, and waits for usage instead of failing. Driven
 * through the engine with scripted agents on a real repository.
 */
suite('The new core joined to the rest: a slice of the pipeline, through the engine', function () {
  this.timeout(120000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let tests: Tests;
  const pathBefore = process.env.PATH;
  const SPEC = '.relay/milestones/m1/01-parser.md';
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const marker = (name: string) => path.join(world.dir, name);
  const record = (specPath = SPEC) => runtime.sliceRecords.get(repo, specPath);
  const view = (specPath = SPEC) => runtime.sliceRecords.view(record(specPath) as SliceRecord);
  const events = (specPath = SPEC) => ((slice) => (slice ? runtime.pipeline.log.of(slice.id) : []))(record(specPath));
  const kinds = (specPath = SPEC) => events(specPath).map((event) => (event.kind === 'state' ? `→${event.data.to}` : event.kind === 'held' ? `held:${event.data.kind}` : event.kind === 'merge' ? `merge:${event.data.step}` : event.kind === 'agent_started' ? `${event.data.role}:${event.data.reason ?? event.data.ask ?? ''}` : event.kind === 'test' ? `test:${event.data.exit}` : event.kind));
  const dashboard = async () => ((answer) => (answer as { ok: true; value: Dashboard }).value)(await runtime.request('dashboard.get', {}));
  const activity = async (specPath = SPEC) => ((answer) => (answer as { ok: true; value: ActivityEntry[] }).value)(await runtime.request('slice.activity', { project: repo, specPath, plan: { text: '## Outcome\n\nIt reads a file.\n', checks: 2 } }));
  const questions = () => runtime.journal.listSessions().flatMap((session) => runtime.journal.listItems(session.id)).filter((item) => item.kind === 'question' && item.payload.state === 'open');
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
  const held = async (kind: HeldKind, specPath = SPEC) => {
    await waitFor(`${specPath} to be held (${kind})`, () => heldOf(events(specPath))?.kind === kind || stateOf(events(specPath)) === 'merged');
    assert.equal(heldOf(events(specPath))?.kind, kind, kinds(specPath).join(' '));
  };

  setup(() => {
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
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { say: 'The parser reads a file and prints its lines.', only: NOT_ASKED });
    world.agents.Critic.onDispatch = steps(verdictOf('approve'));
  });
  teardown(async () => {
    process.env.PATH = pathBefore;
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  // ---- 1. The pipeline on the screens there are ---------------------------------------------------------------

  test('held for the baseline it is in progress, and its line is the one a slice waiting to start has: "waiting until the project can be built: see Relay\'s note"', async () => {
    tests.results = [{ code: 0 }, { code: 127, tail: 'sh: npm: command not found\n' }];
    await startOn();
    await build();
    await held('baseline');
    await runtime.newCore.settled();
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'failed');
    const shown = view();
    assert.equal(shown.state, 'checking', 'in progress, at its tests: not failed');
    assert.equal(shown.detail, 'waiting until the project can be built: see Relay’s note');
    assert.equal(sliceLine(shown), 'Test · waiting until the project can be built: see Relay’s note');
    assert.equal(shown.progress?.doing, 'waiting until the project can be built: see Relay’s note');
    assert.equal(sliceWaits({ record: shown, checked: false }), null, 'it does not wait on the owner');
    // (what holds it, whole, is still its event list's, and in its Activity)
    assert.match(shown.core?.held?.text ?? '', /^Waiting for the baseline\. The project's tests could not be run in its copy/);
    assert.deepEqual((await dashboard()).needsYou, []);
    // (the project's own need is what Relay's note is left from: said once for the project, not once a slice)
    assert.equal(runtime.newCore.view(repo)?.need?.kind, 'set-up');
  });

  test('held while Relay tries again by itself it is in progress with a quiet line; stopped by the owner it is shown as any stopped slice', async () => {
    const count = marker('coder-count');
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, nth: { file: count, is: [1] } }, { wait: 60000 });
    world.pipelineTiming = { staleMs: 250, retryMs: 60000 };
    await startOn();
    await build();
    await waitFor('the builder to be at work', () => kinds().includes('build:build'));
    const slice = record() as SliceRecord;
    runtime.pipeline.log.add(slice.id, 'held', { kind: 'retrying', text: 'Its copy of the project is not there to test.', will: 'Relay tries again by itself.', tried: [] }, slice.runId);
    runtime.sliceRecords.sync();
    let shown = view();
    assert.equal(shown.state, 'building');
    assert.equal(sliceLine(shown), 'Build · Its copy of the project is not there to test.');
    assert.equal(shown.progress?.doing, 'Its copy of the project is not there to test. Relay tries again by itself.');
    assert.equal(sliceWaits({ record: shown, checked: false }), null);
    assert.deepEqual((await dashboard()).needsYou, []);
    // Stopped: one word, as for a slice stopped on the old path
    const stopped = (await runtime.request('slice.stop', { project: repo, specPath: SPEC })) as { ok: boolean; value: { problem: string | null } };
    assert.equal(stopped.value.problem, null);
    await waitFor('its record to say stopped', () => record()?.state === 'stopped');
    shown = view();
    assert.equal(sliceLine(shown), 'Stopped');
    assert.equal(shown.progress, null);
    assert.equal(sliceWaits({ record: shown, checked: false }), null);
  });

  test('held for the owner it is a failure with the pipeline\'s one plain question and its named buttons: never a bare Retry', async () => {
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    tests.results = [{ code: 0 }, { code: 1, tail: 'fails\n' }, { code: 1, tail: 'fails\n' }, { code: 1, tail: 'fails\n' }, { code: 0 }];
    await startOn();
    await build();
    await held('owner');
    await waitFor('its record to say failed', () => record()?.state === 'failed');
    const shown = view();
    assert.equal(sliceWaits({ record: shown, checked: false }), 'failed');
    // (held before its check was passed: it is shown stopped at the step it was in, not "Merging" (audit finding 14))
    assert.equal(shown.retry, 'build');
    assert.equal(shown.failure?.owner, null);
    assert.equal(shown.failure?.tried.length, 2);
    // The card in "Needs you" is the question itself, asked in the slice's own chat, with the two things that can be done
    const needs = (await dashboard()).needsYou;
    const chat = runtime.orchestration.getRun(record()?.runId as string)?.coordinatorSessionId as string;
    assert.equal(needs.length, 1);
    assert.deepEqual([needs[0].kind, needs[0].chatId, needs[0].options.map((option) => option.label)], ['answer', chat, ['Try again', 'Stop this slice']]);
    // (so it is the slice's one card, not a failure card and a question beside it: `asksOfSlices`)
    assert.deepEqual([...asksOfSlices([{ specPath: SPEC, record: shown, checked: false, chatId: chat, sessionId: null }], [{ key: askKey(needs[0]), chatId: needs[0].chatId, runId: needs[0].runId, asks: true }])], [[SPEC, askKey(needs[0])]]);
    assert.match(needs[0].question ?? needs[0].text, /^"01-parser" is built, but the project's tests still fail on it after 3 tries by Coder/);
    assert.equal(needs[0].options.some((option) => /^retry$/i.test(option.label)), false);
  });

  // ---- 2, 3 and 7. Knowledge, the release and the Activity ----------------------------------------------------

  test('merged by the pipeline: its knowledge is kept up to date by itself and its Activity says so; its milestone is ready to release; the Activity is its event list in the look there is', async () => {
    world.milestones = [{ key: 'first', title: 'First things', slices: [SPEC], titles: { [SPEC]: 'The parser' } }];
    const seen: unknown[] = [];
    const check = JSON.stringify({ steps: [{ say: 'Nothing to change.\nRESULT: still true' }] });
    world.upkeepHost = {
      afterJob: async ({ folder, changed }) => {
        seen.push([folder === repo, changed]);
        return { fixed: [], tasks: [{ topic: 'ingest', kind: 'quick', agent: 'Docs', title: 'Knowledge: quick check of Ingest', spec: check, dir: '.relay/knowledge', route: { runner: 'Tool', runnerKind: 'generic', why: 'A quick knowledge check runs on a fast model.', tag: 'quick knowledge check' } }] };
      },
      finished: async () => undefined,
      resultOf: (reply) => (/RESULT: still true/.test(reply) ? 'still_true' : undefined),
    };
    world.agents.Docs = {};
    world.settings.Docs = { access: 'read' };
    // (changed in the folder by another tool before the merge: committed by Relay, and said in the slice's Activity)
    await startOn();
    await runtime.releases.saveRecipe(repo, { kind: 'tag' }, 'you said so');
    assert.equal(runtime.releases.get(repo, 'first'), undefined, 'not before its last slice is merged');
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'written by another tool\n');
    await build();
    await merged();
    // 3. The release: the one rule ("its last slice is merged") holds for a slice the pipeline merged
    await waitFor('its milestone to be ready to release', () => runtime.releases.get(repo, 'first')?.state === 'ready');
    assert.deepEqual(runtime.releases.get(repo, 'first')?.slices, [SPEC]);
    // 2. Knowledge keeps itself: told what the merge changed, and its line is in the slice's event list
    await waitFor('its knowledge to be checked', () => events().some((event) => event.kind === 'note' && event.data.text.startsWith('kept the knowledge up to date')), 20000);
    await runtime.upkeep.quiet();
    assert.deepEqual(seen, [[true, ['a.txt']]]);
    assert.deepEqual(runtime.sliceRecords.history(repo, SPEC).filter((event) => event.kind === 'knowledge'), [], 'said once, in its event list: not in the old history too');
    assert.deepEqual(questions(), []);
    // 7. The Activity: the plan, then each step under the state it happened in, in the words and marks there are
    const entries = await activity();
    assert.deepEqual([...new Set(entries.map((entry) => entry.step))], ['Plan', 'Build', 'Test', 'Check: Small', 'Merged']);
    assert.deepEqual([entries[0].kind, entries[0].text, entries[0].detail?.text], ['plan', 'built it from its plan as it stood: 2 checks, checked by Critic', '## Outcome\n\nIt reads a file.\n']);
    const said = entries.map((entry) => `${entry.kind}: ${entry.actors.map((actor) => actor.name).join()} ${entry.text}`);
    assert.equal(said.includes('handover: Relay handed the build to Coder'), true, said.join('\n'));
    assert.equal(said.some((line) => /^note: Relay copy ready in \d+\.\d s/.test(line)), true, said.join('\n'));
    assert.equal(said.some((line) => /^built: Coder built it · 1 file \+1 −1$/.test(line)), true, said.join('\n'));
    assert.equal(said.some((line) => /^passed: Relay ran npm test · passed$/.test(line)), true, said.join('\n'));
    assert.equal(said.includes('handover: Relay handed the check to Critic'), true, said.join('\n'));
    assert.equal(said.includes('approved: Critic approved'), true, said.join('\n'));
    assert.equal(said.some((line) => /^note: Relay 1 file was changed outside Relay and committed as [0-9a-f]{7}: notes\.txt\.$/.test(line)), true, said.join('\n'));
    assert.equal(said.some((line) => /^added: Relay added it to the project as [0-9a-f]{7}/.test(line)), true, said.join('\n'));
    assert.equal(said.at(-1), 'note: Relay kept the knowledge up to date · 1 topic checked, 0 updated', said.join('\n'));
    assert.equal(entries.at(-1)?.step, 'Merged');
    // (every entry is of the shape the tab reads: its words in parts and as plain text)
    assert.equal(entries.every((entry) => entry.parts.length > 0 && entry.text.length > 0 && entry.try >= 1), true);
  });

  // ---- 6. A usage limit ------------------------------------------------------------------------------------

  test('its builder runs out of usage with nothing else to run on: the slice waits for usage, it has not failed, the limit is the one thing in "Needs you"; when usage is back it carries on in the same chat by itself', async () => {
    const count = marker('coder-count');
    world.agents.Coder.onDispatch = steps({ say: 'You have hit your usage limit.', nth: { file: count, is: [1] }, unless: NOT_ASKED }, { write: { path: 'a.txt', text: 'built\n' }, nth: { file: count, is: [2, 3] }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await held('usage');
    assert.equal(record()?.state, 'building', 'it is where it is: waiting for usage is not failing');
    const shown = view();
    assert.equal(sliceLine(shown), 'Build · Waiting for usage: Coder has none left, and nothing else is set for it to run on.');
    assert.equal(sliceWaits({ record: shown, checked: false }), null);
    assert.equal(kinds().filter((kind) => kind === 'build:build').length, 1, 'its step is not given again while there is nothing to run it on');
    const board = await dashboard();
    assert.deepEqual((board.limits ?? []).map((limit) => [limit.runnerKind, limit.agents]), [['generic', ['Coder']]]);
    assert.deepEqual(board.needsYou.filter((need) => need.kind !== 'cut_off'), [], 'no question is asked about it');
    // Looked at again while usage is still out: it goes on waiting
    await runtime.pipeline.advance((record() as SliceRecord).id);
    assert.equal(heldOf(events())?.kind, 'usage');
    // Usage is back (its limit started again, or "Carry on now"): the pipeline gives the step again, in the same chat
    assert.equal(await runtime.carryOnAfterLimit(), 1);
    await merged();
    const goes = events().filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build');
    assert.deepEqual(goes.map((event) => event.data.why ?? 'ended'), ['out_of_usage', 'ended']);
    assert.equal(goes[0].data.sessionId, goes[1].data.sessionId, 'the chat that has the work so far');
    assert.equal(kinds().includes('released'), true);
    assert.deepEqual((await dashboard()).limits ?? [], []);
    assert.deepEqual(questions(), []);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'built\n');
  });

  // ---- 4. Pull-request mode --------------------------------------------------------------------------------

  /** A remote for the project, and a stand-in for GitHub's `gh` on the PATH that answers from a file a test sets. */
  const withRemote = (): { remote: string; calls(): string[]; set(state: string): void } => {
    const remote = path.join(fs.realpathSync(world.dir), 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    git('remote', 'add', 'origin', remote);
    git('push', '-q', '-u', 'origin', 'main');
    const bin = path.join(world.dir, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const log = path.join(bin, 'gh.log');
    fs.writeFileSync(path.join(bin, 'pr-state'), '{"state":"OPEN","mergedAt":null,"mergeCommit":null}');
    fs.writeFileSync(path.join(bin, 'gh'), ['#!/bin/sh', `echo "$@" >> "${log}"`, 'if [ "$1 $2" = "auth status" ]; then exit 0; fi', 'if [ "$1 $2" = "pr create" ]; then echo "https://github.com/owner/project/pull/7"; exit 0; fi', `if [ "$1 $2" = "pr view" ]; then cat "${bin}/pr-state"; exit 0; fi`, 'echo "gh version 2.60.0"'].join('\n') + '\n', { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${pathBefore ?? ''}`;
    return { remote, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []), set: (state) => fs.writeFileSync(path.join(bin, 'pr-state'), state) };
  };

  test('pull-request mode: a slice that passed Testing and Checking is put up, not merged, and says "Pull request open"; merged on the remote it comes in from there and is Merged in its event list', async () => {
    const gh = withRemote();
    world.pullRequests = true;
    world.slicePlan = () => ({ title: 'The parser', outcome: 'A file can be read.', lanes: [], reviewers: ['Critic'] });
    await startOn();
    await build();
    await waitFor('its pull request to be opened', () => kinds().includes('merge:put_up') || heldOf(events())?.kind === 'owner');
    const runId = record()?.runId as string;
    const pr = runtime.pullRequests.of(runId);
    assert.deepEqual([pr?.state, pr?.number], ['open', 7], kinds().join(' '));
    assert.match(gh.calls().find((call) => call.startsWith('pr create')) ?? '', new RegExp(`^pr create --head ${pr?.branch} --title The parser --body ## What was asked`));
    assert.match((await runtime.pullRequests.body(runId, repo)).body, /^## What was asked\n\nA file can be read\.\n\n## What it does now\n\nThe parser reads a file and prints its lines\.\n/);
    // It waits on the project's own checks, and on nobody: in progress, merged nowhere
    await waitFor('its record to say merging', () => record()?.state === 'merging');
    const shown = view();
    assert.deepEqual([shown.state, shown.pullRequest, runtime.orchestration.landedAt(runId)], ['merging', { number: 7, url: 'https://github.com/owner/project/pull/7', state: 'open' }, null]);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'original\n', 'nothing is in the project yet');
    assert.deepEqual((await dashboard()).needsYou, []);
    assert.equal(runtime.activeSpecs().length, 0, 'it takes no place among the builds under way while it waits on the remote');
    // Looked at while it is open: nothing more is said or done
    const before = kinds().length;
    await runtime.pullRequests.check();
    await runtime.pipeline.advance((record() as SliceRecord).id);
    assert.equal(kinds().length, before);
    assert.equal(stateOf(events()), 'checking');
    // Merged on the remote, as a host does it: its branch squashed onto the remote's main by somebody else's clone
    const host = path.join(fs.realpathSync(world.dir), 'host');
    execFileSync('git', ['clone', '-q', gh.remote, host]);
    const atHost = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Host', '-c', 'user.email=host@localhost', ...args], { cwd: host, encoding: 'utf8' }).trim();
    atHost('merge', '-q', '--squash', `origin/${pr?.branch}`);
    atHost('commit', '-q', '-m', 'The parser (#7)');
    atHost('push', '-q', 'origin', 'main');
    const oid = atHost('rev-parse', 'HEAD');
    gh.set(JSON.stringify({ state: 'MERGED', mergedAt: '2026-11-29T20:00:00Z', mergeCommit: { oid } }));
    await runtime.pullRequests.check();
    await merged();
    assert.deepEqual(kinds().filter((kind) => kind.startsWith('merge:') || kind.startsWith('→')).slice(-3), ['merge:put_up', 'merge:merged', '→merged'], kinds().join(' '));
    assert.equal(record()?.mergeCommit, oid.slice(0, 7), 'merged at the remote\'s commit: its branch is not merged here a second time');
    assert.equal(git('rev-parse', 'HEAD'), oid);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'built\n');
    assert.equal(git('status', '--porcelain'), '');
    assert.deepEqual(questions(), []);
    const said = (await activity()).filter((entry) => entry.step === 'Merged' && !/^(said what it does now|began the merge)/.test(entry.text)).map((entry) => entry.text);
    assert.equal(said[0], 'opened pull request #7 instead of merging: the project\'s own checks decide · https://github.com/owner/project/pull/7');
    assert.match(said[1], /^added it to the project as [0-9a-f]{7}$/);
  });

  test('pull-request mode: closed without being merged, the slice says so with its named actions (build it again, or drop it), and no question is asked; built again it is put up anew', async () => {
    const gh = withRemote();
    world.pullRequests = true;
    await startOn();
    await build();
    await waitFor('its pull request to be opened', () => kinds().includes('merge:put_up') || heldOf(events())?.kind === 'owner');
    const first = record()?.runId as string;
    assert.equal(runtime.pullRequests.of(first)?.state, 'open', kinds().join(' '));
    gh.set(JSON.stringify({ state: 'CLOSED', mergedAt: null, mergeCommit: null }));
    await runtime.pullRequests.check();
    await held('owner');
    await waitFor('its record to say failed', () => record()?.state === 'failed');
    const shown = view();
    assert.equal(shown.reason, 'its pull request #7 was closed without being merged');
    assert.deepEqual([shown.failure?.owner, shown.retry, shown.pullRequest?.state], ['closed', 'build', 'closed']);
    assert.deepEqual(questions(), [], 'the card is the slice\'s own, with "Build it again" and "Drop the slice"');
    assert.equal(kinds().includes('merge:pr_closed'), true);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'original\n');
    // "Build it again": its old job is closed, and whoever asked builds it again from its plan
    const retried = (await runtime.request('slice.retry', { project: repo, specPath: SPEC })) as { ok: true; value: { did: string | null } };
    assert.equal(retried.value.did, 'build');
    assert.equal(runtime.orchestration.getRun(first)?.state, 'failed');
    gh.set('{"state":"OPEN","mergedAt":null,"mergeCommit":null}');
    await build();
    await waitFor('a new job for it', () => record()?.runId !== first);
    await waitFor('a new pull request', () => runtime.pullRequests.of(record()?.runId as string)?.state === 'open' || heldOf(events())?.kind === 'owner');
    assert.equal(runtime.pullRequests.of(record()?.runId as string)?.state, 'open', kinds().join(' '));
    await waitFor('its record to say merging', () => record()?.state === 'merging');
  });
});

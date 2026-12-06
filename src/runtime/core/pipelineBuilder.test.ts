// test-seconds: 37
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { composeDownCommand, composeNameOf } from './compose';
import { NOT_ASKED, pipelineWorld, SPEC, steps, verdictOf, waitFor } from './pipelineFixture';
import { activityOfLog, heldOf, nowSaid, type LogEvent } from './sliceLog';

/**
 * The slice pipeline's builder cases, driven like pipeline.test.ts: a builder that changes nothing, tests that fail or
 * cannot start, a silent or waiting agent, a builder that asks Lead or reports failed, and its briefs.
 */
suite('The new core: the slice pipeline', function () {
  this.timeout(120000);
  const w = pipelineWorld();
  const { git, subjects, read, marker, record, events, kinds, startOn, build, merged, held, questions } = w;

  test('the builder changes nothing: asked again once, then Lead re-plans once, and it is built from the new plan', async () => {
    const count = marker('coder-count');
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED, nth: { file: count, is: [3, 4, 5, 6] } }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => kind !== 'copy').slice(0, 13), ['begun', '→building', 'build:build', 'agent_ended', 'diff:0', 'build:nochange', 'agent_ended', 'diff:0', 'replan:asked', 'replan:done', '→building', 'build:replanned', 'agent_ended']);
    assert.match(String(events().find((event) => event.kind === 'agent_started' && event.data.reason === 'nochange')?.data && (events().find((event) => event.kind === 'agent_started' && event.data.reason === 'nochange') as LogEvent<'agent_started'>).data.brief), /^You changed nothing:/);
    // Lead was asked in the slice's own chat, in plain words, and the owner was asked nothing
    const lead = w.runtime.orchestration.getRun(record()?.runId as string)?.coordinatorSessionId as string;
    assert.match(String(w.runtime.journal.listItems(lead).find((item) => item.kind === 'user_message')?.payload.text), /cannot be finished as it is planned: its builder was asked 2 times and changed nothing/);
    assert.deepEqual(questions(), []);
  });

  test('the builder never changes anything: after the re-plan, one plain question; "Try again" carries on from where it is', async () => {
    const count = marker('coder-count');
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED, nth: { file: count, is: [5, 6, 7] } }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await held('owner');
    assert.equal(kinds().filter((kind) => kind === 'diff:0').length, 4);
    assert.equal(kinds().filter((kind) => kind === 'replan:asked').length, 1, 'Lead re-plans once, never twice');
    const asked = questions();
    assert.equal(asked.length, 1);
    assert.match(String(asked[0].payload.title), /^Relay asked Coder to build "01-parser" 2 times, and had Lead re-plan it in between, and nothing in the project was changed\./);
    assert.match(String(asked[0].payload.title), /What Relay tried first:\n- Asked Coder to build it, 2 times: nothing was changed\.\n- Had Lead re-plan it once\./);
    assert.doesNotMatch(String(asked[0].payload.title), /git|branch|commit|worktree/i, 'never a git or code question');
    // Today's screens: it shows as failed, with what holds it, and it no longer takes a place among the builds under way
    await waitFor('its record to say failed', () => record()?.state === 'failed');
    assert.equal(w.runtime.activeSpecs().length, 0);
    const view = w.runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>);
    assert.equal(view.core?.held?.kind, 'owner');
    assert.equal(view.core?.state, 'building', 'it is where it is: failed is not a state');
    // The owner's answer: tried again, from where it is
    const answered = await w.runtime.request('session.answer', { sessionId: asked[0].sessionId, questionId: asked[0].itemId, answer: { optionId: 'again' } });
    assert.equal(answered.ok, true, JSON.stringify(answered));
    await waitFor('it to carry on', () => heldOf(events())?.kind !== 'owner', 3000).catch(() => assert.fail(`${kinds().join(' ')} | ${JSON.stringify(w.world.logged.filter((line) => line.level === 'warn').slice(-5))}`));
    assert.equal(kinds().includes('retried'), true);
    await merged();
    assert.equal(subjects().length, 2);
  });

  test('the tests fail twice, then pass: the end of the output goes back to the builder each time, and no reviewer sees it until they pass', async () => {
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    w.tests.results = [{ code: 0 }, { code: 1, tail: '1 failing: parser\n' }, { code: 1, tail: '1 failing: parser again\n' }, { code: 0 }];
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => /^(test|build|review|→)/.test(kind)), ['→building', 'build:build', '→testing', 'test:1', '→building', 'build:tests', '→testing', 'test:1', '→building', 'build:tests', '→testing', 'test:0', '→checking', 'review:review', '→merged']);
    const fix = events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.reason === 'tests');
    assert.match(fix[0].data.brief ?? '', /1 failing: parser\n/);
    assert.match(fix[1].data.brief ?? '', /1 failing: parser again\n/);
    assert.equal(w.runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>).core?.tries.testsFailed, 2);
    assert.deepEqual(questions(), []);
  });

  test('the tests fail three times: one plain question, with what Relay tried; the owner\'s Try again gives the builder three more', async () => {
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    w.tests.results = [{ code: 0 }, { code: 1, tail: 'fails\n' }, { code: 1, tail: 'fails\n' }, { code: 1, tail: 'fails\n' }, { code: 0 }];
    // (a project whose tests run in containers)
    fs.writeFileSync(path.join(w.repo, 'docker-compose.yml'), 'services:\n  db:\n    image: postgres:16\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'its containers');
    await startOn();
    await build();
    await held('owner');
    assert.equal(kinds().filter((kind) => kind === 'test:1').length, 3);
    // While it waits for the owner, what its tests left running in its copy's own containers is taken down
    const copy = w.runtime.worktrees?.list().find((worktree) => worktree.state === 'ready' && /slice/.test(worktree.branch))?.path as string;
    await waitFor('the held slice\'s containers to be taken down', () => w.tests.calls.some((call) => call.command === composeDownCommand(composeNameOf(copy), copy)));
    assert.match(String(questions()[0].payload.title), /^"01-parser" is built, but the project's tests still fail on it after 3 tries by Coder, and they pass on the project without it\./);
    const failure = w.runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>).failure;
    // (what failed, as the builder is given it: here the run's whole output is one line)
    assert.equal(failure?.output, 'The output:\n\nfails');
    assert.equal(failure?.tried.length, 2);
    // (the Board's Try again: the same as answering the question)
    assert.deepEqual((await w.runtime.request('slice.retry', { project: w.repo, specPath: SPEC })) as unknown, { ok: true, value: { did: 'merge' } });
    await merged();
    assert.deepEqual(questions(), [], 'its question was closed with it');
  });

  test('the test command cannot start: the recipe\'s fault, not the slice\'s. It waits for the baseline and carries on by itself when that passes', async () => {
    w.tests.results = [{ code: 0 }, { code: 127, tail: 'sh: npm: command not found\n' }];
    await startOn();
    await build();
    await held('baseline');
    await w.runtime.newCore.settled();
    assert.equal(w.runtime.newCore.baselineOf(w.repo)?.state, 'failed', 'the baseline was run again, and says so');
    assert.deepEqual(kinds().filter((kind) => /^(test|build|held)/.test(kind)), ['build:build', 'test:cannot start', 'held:baseline'], kinds().join(' '));
    assert.equal(record()?.state, 'checking', 'it is where it is, not failed');
    // (its line is the one a slice waiting to start has; what holds it, whole, is its event list's)
    assert.equal(w.runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>).detail, 'waiting until the project can be built: see Relay’s note');
    assert.match(w.runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>).core?.held?.text ?? '', /^Waiting for the baseline\. The project's tests could not be run in its copy: `npm test` could not start\./);
    assert.deepEqual(questions(), [], 'nobody is asked about a slice for what is the project\'s set-up');
    assert.equal(fs.existsSync(path.join(path.dirname(w.repo), 'records', 'rules.md')), false, 'no test command was looked for or written from inside a slice');
    // The project's set-up is put right (here: the command runs again), and the baseline passes
    w.tests.results = [{ code: 0 }];
    await w.runtime.newCore.runBaseline(w.repo);
    await merged();
    assert.equal(kinds().includes('released'), true);
    assert.equal(kinds().some((kind) => kind === 'build:tests'), false, 'its builder was never sent to fix it');
  });

  test('the test command cannot start in the slice\'s copy only, though the baseline passes: after 3 tries the owner is asked, with named buttons, not held for ever', async () => {
    await startOn();
    // (it starts on the project itself, and never in the slice's copy)
    w.tests.decide = (cwd) => (/\/baseline$/.test(cwd) ? { code: 0 } : { code: 127, tail: 'sh: npm: command not found\n' });
    await build();
    await held('owner');
    assert.equal(kinds().filter((kind) => kind === 'test:cannot start').length, 3, kinds().join(' '));
    const [question] = questions();
    assert.match(String(question?.payload.title), /could not start in "[^"]+"'s copy, 3 times/);
    assert.deepEqual((question?.payload.options as { label: string }[]).map((option) => option.label), ['Let Lead look at it', 'Stop this slice']);
  });

  test('a failure the project shows without the slice is the recipe\'s too: main is tested again before the builder is asked', async () => {
    await startOn();
    // (main moved since the baseline was proven: another tool committed there)
    fs.writeFileSync(path.join(w.repo, 'b.txt'), 'b, broken by another tool\n');
    git('commit', '-q', '-am', 'by another tool');
    w.tests.results = [{ code: 1, tail: 'b is broken\n' }, { code: 1, tail: 'b is broken\n' }];
    await build();
    await held('baseline');
    assert.deepEqual(kinds().filter((kind) => /^(test|build|held)/.test(kind)), ['build:build', 'test:1', 'held:baseline']);
    assert.equal(w.runtime.newCore.baselineOf(w.repo)?.state, 'failed');
    w.tests.results = [{ code: 0 }];
    await w.runtime.newCore.runBaseline(w.repo);
    await merged();
  });

  test('the slice that fixes a failing baseline is never held for that baseline: its failing test goes back to its builder', async () => {
    await startOn();
    w.tests.results = [{ code: 1, tail: 'main is broken\n' }];
    await w.runtime.newCore.runBaseline(w.repo);
    assert.equal(w.runtime.newCore.baselineOf(w.repo)?.state, 'failed');
    // ("Ask Lead to fix it": this slice is the one let build)
    w.runtime.newCore.exempt(w.repo, SPEC);
    w.tests.results = [{ code: 1, tail: 'still broken\n' }, { code: 0 }];
    await build();
    await waitFor('its builder to be given the failure', () => kinds().includes('build:tests') || kinds().includes('held:baseline'));
    assert.equal(kinds().includes('held:baseline'), false, kinds().join(' '));
    assert.equal(kinds().includes('build:tests'), true, kinds().join(' '));
    // Merged, its own passing tests are the passing baseline: the failed one is not waited on, nor run a second time
    const baselineRuns = () => w.tests.calls.filter((call) => /\/baseline$/.test(call.cwd)).length;
    const before = baselineRuns();
    await merged();
    await w.runtime.newCore.settled();
    assert.equal(w.runtime.newCore.baselineOf(w.repo)?.state, 'passed');
    assert.equal(w.runtime.newCore.baselineOf(w.repo)?.commit, git('rev-parse', '--short=7', 'main'));
    assert.equal(baselineRuns(), before, 'adopted from the merge, not run again');
  });

  test('the slice that fixes the set-up, whose tests cannot start in its copy: its builder is given it back, and the owner is asked in the end; never held for the baseline', async () => {
    await startOn();
    w.tests.results = [{ code: 127, tail: 'sh: npm: command not found\n' }];
    await w.runtime.newCore.runBaseline(w.repo);
    w.runtime.newCore.exempt(w.repo, SPEC);
    await build();
    await held('owner');
    assert.equal(kinds().includes('held:baseline'), false, kinds().join(' '));
    assert.equal(kinds().includes('build:tests'), true, kinds().join(' '));
    // (here its builder changed nothing when given it back, so the no-change rule asked first; either way, bounded)
    assert.equal(questions().length, 1);
  });

  test('an agent silent in the middle of its reply is not left there: Relay ends that go, says so in the list, and gives the step again', async () => {
    // (tiktok, 2026-11-30: a real reviewer waited 45 minutes on a test run of its own that never ended; Relay's health
    // look noted "an agent has been in the middle of a reply without doing anything", and the slice sat in Checking)
    const count = marker('critic-silent');
    w.world.pipelineTiming = { ...w.world.pipelineTiming, silentMs: 600, tickMs: 40 };
    w.world.agents.Critic.onDispatch = steps({ say: 'Waiting for my test run to finish.', nth: { file: count, is: [1] } }, { hang: true, nth: { file: count, is: [1] } }, verdictOf('approve', undefined, { nth: { file: count, is: [2, 3] } }));
    await startOn();
    await build();
    await merged();
    const asks = events().filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'review');
    assert.deepEqual(asks.map((event) => event.data.why ?? 'verdict'), ['silent', 'verdict']);
    const said = events().filter((event): event is LogEvent<'note'> => event.kind === 'note').map((event) => event.data.text);
    assert.equal(said.filter((text) => /^Critic was in the middle of a reply and had done nothing for 1 minutes: Relay ended that go, and gives the step again$/.test(text)).length, 1, said.join(' | '));
    assert.deepEqual(kinds().filter((kind) => /^verdict/.test(kind)), ['verdict:approve']);
    assert.deepEqual(questions(), [], 'nothing is asked of the owner');
  });

  test('an agent that waits on the owner in the middle of its reply is not silent: its go is not ended, however long the owner takes', async () => {
    w.world.permissions = 'ask';
    w.world.pipelineTiming = { ...w.world.pipelineTiming, silentMs: 600, tickMs: 40 };
    w.world.agents.Coder.onDispatch = steps({ permission: { id: 'p1', title: 'Run the migration', kind: 'execute' }, unless: NOT_ASKED }, { write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await waitFor('its builder to ask', () => questions().length === 1);
    // (well past the silence Relay allows an agent that is merely stuck)
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(events().some((event) => event.kind === 'agent_ended'), false, kinds().join(' '));
    assert.equal(events().some((event) => event.kind === 'note' && /had done nothing/.test(event.data.text)), false);
    const asked = questions()[0];
    const answered = await w.runtime.request('session.answer', { sessionId: asked.sessionId, questionId: asked.itemId, answer: { optionId: 'allow' } });
    assert.equal(answered.ok, true, JSON.stringify(answered));
    await waitFor('its build to end', () => events().some((event) => event.kind === 'agent_ended' && event.data.role === 'build'));
    assert.deepEqual(events().filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build').map((event) => event.data.ok), [true], kinds().join(' '));
    assert.equal(events().filter((event) => event.kind === 'agent_started' && event.data.role === 'build').length, 1, 'the build was given once');
  });

  test('put back to Planned while its builder is at work: the list ends that builder, and the next build starts a new one and is not held as stopped', async () => {
    // (slice 8b49b0fb, 2026-12-06: put back mid-build with no end written, its next build took the old builder for its own)
    const count = marker('coder-count');
    w.world.agents.Coder.onDispatch = steps({ wait: 1500, nth: { file: count, is: [1] }, unless: NOT_ASKED }, { write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await waitFor('its builder to be at work', () => events().some((event) => event.kind === 'agent_started' && event.data.role === 'build'));
    const id = record()?.id as string;
    assert.equal(await w.runtime.pipeline.putBack(id), null);
    const list = w.runtime.pipeline.log.of(id);
    const first = list.find((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build') as LogEvent<'agent_started'>;
    assert.deepEqual(list.filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended').map((event) => [event.data.taskId, event.data.ok, event.data.why]), [[first.data.taskId, false, 'stopped']], 'put-back-closes-steps');
    await build();
    await merged();
    assert.equal(events().some((event) => event.kind === 'held'), false, kinds().join(' '));
    assert.equal(events().filter((event) => event.kind === 'agent_started' && event.data.role === 'build').length, 2, 'rebuilt-after-put-back: a new builder');
  });

  test('the builder runs out of allowance mid-build: the step goes to what it runs on next, in the same copy', async () => {
    const count = marker('coder-count');
    w.world.agents.Coder.onDispatch = steps({ say: 'You have hit your usage limit.', nth: { file: count, is: [1] }, unless: NOT_ASKED }, { write: { path: 'a.txt', text: 'built\n' }, nth: { file: count, is: [2, 3] }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    w.world.nextRouteFor = () => ({ runner: 'Other Tool', runnerKind: 'generic', model: 'x', why: 'Coder is out of usage on its first choice, so this runs on Other Tool.', tag: 'fallback', sameTool: false });
    await startOn();
    await build();
    await merged();
    const goes = events().filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'build');
    assert.deepEqual(goes.map((event) => event.data.why ?? 'ended'), ['out_of_usage', 'ended']);
    assert.notEqual(goes[0].data.sessionId, goes[1].data.sessionId);
    assert.equal((w.runtime.journal.getSession(goes[1].data.sessionId as string)?.runner?.route as { runner?: string } | undefined)?.runner, 'Other Tool');
    assert.equal(w.runtime.worktrees?.list().length, 1, 'one copy, for both goes');
  });

  test('a builder asks Lead something and ends its reply to wait: it is still at its step, the answer wakes it, and it is not given the build a second time', async () => {
    // (the wait for an answer is longer than an idle agent is given: an agent that waits for an answer is not idle)
    w.world.agents.Coder.onDispatch = steps({ relay: { tool: 'ask', args: { question: 'Tabs or spaces?' } }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    w.world.agents.Coder.onMail = steps({ write: { path: 'a.txt', text: 'built\n' } });
    w.world.agents.Lead.onMail = steps({ wait: 400 }, { relay: { tool: 'reply', args: { messageId: '$message', body: 'Spaces.' } } });
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => /^(build|agent_ended|held)/.test(kind)).slice(0, 2), ['build:build', 'agent_ended']);
    assert.equal(events().filter((event) => event.kind === 'agent_started' && event.data.role === 'build').length, 1, 'the build was given once');
    assert.equal(events().some((event) => event.kind === 'agent_ended' && !event.data.ok), false, 'nobody was given up on');
    assert.equal(read('a.txt'), 'built\n');
    assert.deepEqual(questions(), []);
  });

  test('a builder asks Lead something and Lead gives no answer: Relay answers in its place, the builder decides and carries on, and the owner is asked nothing', async () => {
    w.world.agents.Coder.onDispatch = steps({ relay: { tool: 'ask', args: { question: 'Tabs or spaces?' } }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    w.world.agents.Coder.onMail = steps({ write: { path: 'a.txt', text: 'built\n' } });
    w.world.agents.Lead.onMail = steps({ say: 'A good question.' });
    await startOn();
    await build();
    await merged();
    assert.equal(events().filter((event) => event.kind === 'agent_started' && event.data.role === 'build').length, 1, 'the build was given once');
    const builder = w.runtime.orchestration.listRunDispatches(record()?.runId as string)[0].sessionId as string;
    const told = w.runtime.journal.listItems(builder).filter((item) => item.kind === 'user_message').map((item) => String(item.payload.text));
    assert.match(told[1], /Nobody could answer your question in time\. Decide it yourself/);
    assert.deepEqual(questions(), []);
  });

  test('what it does now, when its builder says nothing: the plan\'s own outcome, never its title', async () => {
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED });
    w.world.slicePlan = () => ({ title: 'The parser', outcome: 'You can open a file and read it line by line.', lanes: [], reviewers: ['Critic'] });
    await startOn();
    await build();
    await merged();
    const said = events().find((event): event is LogEvent<'does_now'> => event.kind === 'does_now');
    assert.deepEqual(said?.data, { text: 'You can open a file and read it line by line.', from: 'plan' });
    assert.equal(record()?.doesNow, 'You can open a file and read it line by line.');
  });

  test('declined only triggers on an initial build with zero diff; an initial build that already modified files or whose diff fails holds non-destructively', async () => {
    // 1. Genuine unbuilt initial decline (0 diff) -> declined: true with Put it back to Planned / Build it again
    w.world.agents.Coder.onDispatch = steps({
      relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Not built, on purpose: missing API credentials. Ask the owner first.' } },
    });
    await startOn();
    await build();
    await held('owner');
    assert.equal(events().filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended').at(-1)?.data.why, 'declined');
    assert.equal(heldOf(events())?.declined, true);
    assert.deepEqual((questions()[0].payload.options as { label: string }[]).map((option) => option.label), ['Put it back to Planned', 'Build it again']);
    assert.equal(await w.runtime.pipeline.putBack(record()?.id as string), null);

    // 2. Initial build that already changed files before reporting failed -> never declined, keeps work, full multi-sentence summary
    const OTHER = '.relay/milestones/m1/02-other.md';
    const count = marker('partial-count');
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'partial work\n' }, nth: { file: count, is: [1] }, unless: NOT_ASKED },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Blocked halfway through parsing. Second sentence: missing fixture schema prevents finishing validation.' } }, nth: { file: count, is: [1] }, unless: NOT_ASKED },
      { write: { path: 'a.txt', text: 'finished work\n' }, nth: { file: count, is: [2] }, unless: NOT_ASKED },
      { say: 'The parser finishes reading files.', only: NOT_ASKED },
    );
    await build(OTHER);
    await held('owner', OTHER);
    const heldEvent = heldOf(events(OTHER));
    assert.equal(heldEvent?.declined, undefined);
    assert.equal(events(OTHER).filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended').at(-1)?.data.why, 'reported_failed');
    assert.doesNotMatch(heldEvent?.text ?? '', /did not build/i);
    assert.match(heldEvent?.text ?? '', /Blocked halfway through parsing\. Second sentence: missing fixture schema prevents finishing validation/);
    const copy = w.runtime.worktrees?.get(w.runtime.orchestration.getRun(record(OTHER)?.runId as string)?.worktreeId as string);
    assert.equal(fs.readFileSync(path.join(copy?.path as string, 'a.txt'), 'utf8'), 'partial work\n', 'worktree changes are preserved');
    const asked = questions().find((item) => (item.payload.coreHold as { sliceId?: string } | undefined)?.sliceId === record(OTHER)?.id);
    assert.deepEqual((asked?.payload.options as { label: string }[]).map((option) => option.label), ['Try again', 'Stop this slice']);
    // Try again carries on without claiming it was previously declined on purpose
    await w.runtime.request('session.answer', { sessionId: asked?.sessionId, questionId: asked?.itemId, answer: { optionId: 'again' } });
    await merged(OTHER);
    const secondBuild = events(OTHER).filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build')[1];
    assert.doesNotMatch(secondBuild.data.brief ?? '', /Last time you did not build this, on purpose/);
    assert.equal(read('a.txt'), 'finished work\n');

    // 3. When worktrees.diff fails on an existing ready copy, fail safe (never classify as declined: true)
    const THIRD = '.relay/milestones/m1/03-diff-err.md';
    const worktrees = w.runtime.worktrees as NonNullable<typeof w.runtime.worktrees>;
    const origDiff = worktrees.diff.bind(worktrees);
    worktrees.diff = async () => ({ ok: false, reason: 'conflict', detail: 'snapshot failed' });
    w.world.agents.Coder.onDispatch = steps({
      relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Stopped unexpectedly. Second sentence: diff could not be measured.' } },
    });
    try {
      await build(THIRD);
      await held('owner', THIRD);
    } finally {
      worktrees.diff = origDiff;
    }
    assert.equal(heldOf(events(THIRD))?.declined, undefined, 'diff error fails safe without offering Put it back to Planned');
    assert.equal(events(THIRD).filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended').at(-1)?.data.why, 'reported_failed');
  });

  test('builder reports failed on failing tests: Relay reruns tests automatically once on unchanged files and carries on when a flaky test passes; modified files skip rerun and hold non-destructively', async () => {
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'built\n' }, unless: `${NOT_ASKED}|tests failed on what you left` },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Unrelated flaky test failed in another suite. My changes to a.txt are complete.' } }, only: 'tests failed on what you left' },
      { say: 'The parser reads lines.', only: NOT_ASKED },
    );
    // baseline passes, initial slice test fails (flaky), auto-rerun passes, merged test passes
    w.tests.results = [{ code: 0 }, { code: 1, tail: '1 failing: unrelated_flaky_test\n' }, { code: 0 }, { code: 0 }];
    await startOn();
    await build();
    await merged();
    const runs = events().filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged);
    assert.deepEqual(runs.map((event) => [event.data.exit, !!event.data.rerun]), [[1, false], [0, true]]);
    assert.equal(events().some((event) => event.kind === 'note' && /^flaky:/.test(event.data.text)), true);
    assert.deepEqual(questions(), [], 'resolved automatically without bothering the owner');

    // When the builder modified files before reporting failed during a tests step, do not falsely rerun as unchanged files
    const OTHER = '.relay/milestones/m1/02-other.md';
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'first edit\n' }, unless: `${NOT_ASKED}|tests failed on what you left` },
      { write: { path: 'a.txt', text: 'partial fix\n' }, only: 'tests failed on what you left' },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Modified parser partially. Second sentence: still blocked on missing config.' } }, only: 'tests failed on what you left' },
    );
    w.tests.results = [{ code: 1, tail: '1 failing: test_parser\n' }];
    await build(OTHER);
    await held('owner', OTHER);
    const otherRuns = events(OTHER).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged);
    assert.equal(otherRuns.some((event) => event.data.rerun), false, 'no same-files rerun when builder modified files');
    const copy = w.runtime.worktrees?.get(w.runtime.orchestration.getRun(record(OTHER)?.runId as string)?.worktreeId as string);
    assert.equal(fs.readFileSync(path.join(copy?.path as string, 'a.txt'), 'utf8'), 'partial fix\n', 'modified worktree file is preserved');
  });

  test('builder reports failed once on tests and rerun still fails: holds immediately with full multi-sentence summary and sends failure + report to Lead on replan', async () => {
    const longDetail = 'Root cause in sentence two: ' + 'token buffer overflows when trailing newline is missing '.repeat(12) + 'final detail.';
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'built\n' }, unless: `${NOT_ASKED}|tests failed on what you left|rewritten by Lead` },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: `Parser test still fails after investigation. ${longDetail}` } }, only: 'tests failed on what you left' },
      { write: { path: 'a.txt', text: 'built from replan\n' }, only: 'rewritten by Lead', unless: NOT_ASKED },
      { say: 'The parser handles trailing newlines.', only: NOT_ASKED },
    );
    w.tests.results = [{ code: 0 }, { code: 1, tail: '1 failing: test_parser\n' }, { code: 1, tail: '1 failing: test_parser\n' }, { code: 0 }];
    // Lead is asked to re-plan it by itself (once), with what failed and what the builder reported
    const send = w.runtime.sessions.send.bind(w.runtime.sessions);
    w.runtime.sessions.send = ((sessionId, message) =>
      send(sessionId, /Re-plan the slice so it can be finished/.test(message.text) ? { ...message, text: `${message.text}\n\n${JSON.stringify({ steps: [{ say: 'Updated plan after checking the failure.' }] })}` } : message)) as typeof w.runtime.sessions.send;
    await startOn();
    await build();
    await merged();
    // Only 2 builder turns before it (initial build + 1 tests attempt); rerun failure went to Lead at once, without build#3
    const started = events().filter((event) => event.kind === 'agent_started' && event.data.role === 'build');
    assert.deepEqual(started.slice(0, 3).map((event) => (event.data as { reason?: string }).reason), ['build', 'tests', 'replanned']);
    assert.equal(events().filter((event) => event.kind === 'note' && /reported it could not fix the failing tests/.test(event.data.text)).length, 1, 'no duplicate note');
    assert.deepEqual(events().filter((event): event is LogEvent<'replan'> => event.kind === 'replan').map((event) => [event.data.step, event.data.by]), [['asked', 'relay'], ['done', 'relay']]);
    assert.deepEqual(questions(), [], 'the owner was not asked');
    const leadId = w.runtime.orchestration.getRun(record()?.runId as string)?.coordinatorSessionId as string;
    const leadPrompt = String(w.runtime.journal.listItems(leadId).filter((item) => item.kind === 'user_message').at(-1)?.payload.text ?? '');
    assert.match(leadPrompt, /What Coder reported:\nParser test still fails after investigation\. Root cause in sentence two:/);
    assert.match(leadPrompt, /What fails:\n\n[\s\S]*1 failing: test_parser/);
    assert.equal(read('a.txt'), 'built from replan\n');
  });

  test('after Lead re-planned it by itself and it still fails: the owner is asked with the builder\'s whole summary, and the owner\'s click ends in the same re-plan', async () => {
    const longDetail = 'Root cause in sentence two: ' + 'token buffer overflows when trailing newline is missing '.repeat(12) + 'final detail.';
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'built\n' }, unless: `${NOT_ASKED}|tests failed on what you left|rewritten by Lead` },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: `Parser test still fails after investigation. ${longDetail}` } }, only: 'tests failed on what you left' },
      { write: { path: 'a.txt', text: 'built from replan\n' }, only: 'rewritten by Lead', unless: NOT_ASKED },
      { say: 'The parser handles trailing newlines.', only: NOT_ASKED },
    );
    const fail = { code: 1, tail: '1 failing: test_parser\n' };
    w.tests.results = [{ code: 0 }, fail, fail, fail, fail, fail, fail, { code: 0 }];
    // (Lead takes a moment over the re-plan, so what the slice says meanwhile can be read)
    w.world.agents.Lead.onMail = steps({ wait: 700 }, { say: 'Updated plan.' });
    let said = '';
    await startOn();
    await build();
    await waitFor('Lead to be re-planning it', () => !!(said = nowSaid(events())?.text ?? '').startsWith('Lead is re-planning it') || heldOf(events())?.kind === 'owner');
    await held('owner');
    // While Lead re-plans on its own (from the tests' step), the status line says so, and why
    assert.equal(said, 'Lead is re-planning it: its tests still fail and its builder could not fix them');
    assert.deepEqual(events().filter((event): event is LogEvent<'replan'> => event.kind === 'replan').map((event) => [event.data.step, event.data.by]), [['asked', 'relay'], ['done', 'relay']]);
    // (the list says Relay did it by itself, and why)
    assert.ok(JSON.stringify(activityOfLog(events())).includes('re-planned it by itself: its tests still fail and its builder could not fix them'));
    const heldEvent = heldOf(events());
    assert.equal(heldEvent?.again, 'replan');
    assert.match(heldEvent?.text ?? '', /Parser test still fails after investigation\. Root cause in sentence two:/);
    assert.ok((heldEvent?.text ?? '').length > 350 && (heldEvent?.text ?? '').length < 780, `summary kept past 240 chars and capped near 600, got ${(heldEvent?.text ?? '').length}`);
    assert.match(heldEvent?.text ?? '', /…/);
    const [question] = questions();
    assert.deepEqual((question.payload.options as { label: string }[]).map((option) => option.label), ['Let Lead look at it', 'Stop this slice']);
    // The owner's click ends in the same `replanning`: asked by the owner, done by the owner's word
    await w.runtime.request('session.answer', { sessionId: question.sessionId, questionId: question.itemId, answer: { optionId: 'again' } });
    const replans = () => events().filter((event): event is LogEvent<'replan'> => event.kind === 'replan');
    await waitFor('the owner\'s re-plan to be done', () => replans().length === 4);
    assert.deepEqual(replans().map((event) => [event.data.step, event.data.by]), [['asked', 'relay'], ['done', 'relay'], ['asked', 'owner'], ['done', 'owner']]);
  });

  test('builder reports failed during review or small fixes: preserves worktree changes and holds non-destructively', async () => {
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'built\n' }, unless: `${NOT_ASKED}|The check asks for changes|small fixes` },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Cannot satisfy the review finding as written. Second sentence: the requested signature conflicts with the public contract.' } }, only: 'The check asks for changes' },
    );
    w.world.agents.Critic.onDispatch = steps(verdictOf('changes_needed', [{ text: 'Change the public return type.', severity: 'must', file: 'a.txt', line: 1 }]));
    await startOn();
    await build();
    await held('owner');
    const heldEvent = heldOf(events());
    assert.equal(heldEvent?.declined, undefined);
    assert.equal(heldEvent?.again, 'replan');
    assert.doesNotMatch(heldEvent?.text ?? '', /did not build/i);
    assert.match(heldEvent?.text ?? '', /Cannot satisfy the review finding as written\. Second sentence: the requested signature conflicts with the public contract/);
    assert.deepEqual((questions()[0].payload.options as { label: string }[]).map((option) => option.label), ['Let Lead look at it', 'Stop this slice']);
    const copy = w.runtime.worktrees?.get(w.runtime.orchestration.getRun(record()?.runId as string)?.worktreeId as string);
    assert.equal(fs.readFileSync(path.join(copy?.path as string, 'a.txt'), 'utf8'), 'built\n', 'built file stays intact');

    // Also cover `small` fixes reporting failed
    const OTHER = '.relay/milestones/m1/02-other.md';
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'b.txt', text: 'built small\n' }, unless: `${NOT_ASKED}|small fixes` },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Small fix is ambiguous. Second sentence: renaming breaks exported symbol used elsewhere.' } }, only: 'small fixes' },
    );
    w.world.agents.Critic.onDispatch = steps(verdictOf('approve_with_fixes', [{ text: 'Rename export.', severity: 'small', file: 'b.txt', line: 1 }]));
    await build(OTHER);
    await held('owner', OTHER);
    const smallHeld = heldOf(events(OTHER));
    assert.equal(smallHeld?.declined, undefined);
    assert.equal(smallHeld?.again, 'replan');
    assert.match(smallHeld?.text ?? '', /Small fix is ambiguous\. Second sentence: renaming breaks exported symbol used elsewhere/);
  });

  test('builder reports failed while settling a merge clash: preserves worktree changes, holds non-destructively, and Try again re-syncs main if needed', async () => {
    const count = marker('clash-count');
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'built by slice\n' }, unless: `${NOT_ASKED}|Settle each clash` },
      { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: 'Cannot merge both edits automatically. Second sentence: main rewrote the same config structure incompatibly.' } }, only: 'Settle each clash', nth: { file: count, is: [1] } },
      { write: { path: 'a.txt', text: 'settled together\n' }, only: 'Settle each clash', nth: { file: count, is: [2] } },
      { say: 'It reads a file.', only: NOT_ASKED },
    );
    await startOn();
    let changed = false;
    w.tests.before = async () => {
      if (!changed) {
        changed = true;
        fs.writeFileSync(path.join(w.repo, 'a.txt'), 'changed on main\n');
      }
    };
    await build();
    await held('owner');
    const heldEvent = heldOf(events());
    assert.equal(heldEvent?.declined, undefined);
    assert.doesNotMatch(heldEvent?.text ?? '', /did not build/i);
    assert.match(heldEvent?.text ?? '', /Cannot merge both edits automatically\. Second sentence: main rewrote the same config structure incompatibly/);
    const [question] = questions();
    assert.deepEqual((question.payload.options as { label: string }[]).map((option) => option.label), ['Try again', 'Stop this slice']);
    const copy = w.runtime.worktrees?.get(w.runtime.orchestration.getRun(record()?.runId as string)?.worktreeId as string);
    assert.ok(copy && fs.existsSync(path.join(copy.path, 'a.txt')), 'worktree copy and file are kept');
    // Simulate a builder that ran `git merge --abort` before reporting failed; Try again re-runs backInCopy before starting builder
    execFileSync('git', ['merge', '--abort'], { cwd: copy.path, stdio: 'ignore' });
    await w.runtime.request('session.answer', { sessionId: question.sessionId, questionId: question.itemId, answer: { optionId: 'again' } });
    await merged();
    assert.equal(read('a.txt'), 'settled together\n');
  });

  test('buildBrief instructs builders to run fast targeted self-checks before ending their turn while leaving the full suite to Relay', async () => {
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    w.tests.results = [{ code: 0 }, { code: 1, tail: '1 failing: test_a\n' }, { code: 0 }];
    await startOn();
    await build();
    await merged();
    const briefs = events()
      .filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build')
      .map((event) => event.data.brief ?? '');
    assert.equal(briefs.length, 2);
    for (const brief of briefs) {
      assert.match(brief, /full test suite/i);
      assert.match(brief, /Do not run the whole suite yourself/i);
      assert.match(brief, /before ending your turn, run fast targeted checks/i);
      assert.match(brief, /type-check, lint, and the specific test files/i);
    }

    // Also verify no-tests projects get targeted check guidance
    const OTHER = '.relay/milestones/m1/02-other.md';
    fs.writeFileSync(path.join(w.repo, 'package.json'), JSON.stringify({ name: 'scratch' }));
    git('add', '-A');
    git('commit', '-q', '-m', 'no tests script');
    await w.runtime.newCore.runBaseline(w.repo);
    assert.equal(w.runtime.newCore.testCommand(w.repo), 'none');
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'b.txt', text: 'built other\n' }, unless: NOT_ASKED }, { say: 'It writes b.', only: NOT_ASKED });
    w.tests.results = [{ code: 0 }];
    await build(OTHER);
    await merged(OTHER);
    const noTestsBrief = events(OTHER).find((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build')?.data.brief ?? '';
    assert.match(noTestsBrief, /Before ending your turn, run fast targeted checks \(type-check, lint/i);
  });

  test('heavy retries start fresh and compact: after a check asks for changes the builder gets a new chat with the diff stat and the points; small fixes and failing tests go on in the warm chat', async () => {
    const count = marker('critic-count');
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    w.world.agents.Critic.onDispatch = steps(verdictOf('changes_needed', [{ text: 'It loses the last line.', severity: 'must', file: 'a.txt', line: 1 }], { nth: { file: count, is: [1] } }), verdictOf('approve_with_fixes', [{ text: 'Name the constant.', severity: 'small' }], { nth: { file: count, is: [2] } }));
    w.tests.results = [{ code: 0 }, { code: 1, tail: '1 failing: parser\n' }, { code: 0 }];
    await startOn();
    await build();
    await merged();
    const goes = events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build');
    assert.deepEqual(goes.map((event) => event.data.reason), ['build', 'tests', 'review', 'small']);
    const sessions = w.runtime.orchestration.listRunDispatches(record()?.runId as string).filter((dispatch) => goes.some((event) => event.data.taskId === dispatch.taskId)).map((dispatch) => ({ reason: goes.find((event) => event.data.taskId === dispatch.taskId)?.data.reason, sessionId: dispatch.sessionId }));
    const of = (reason: string) => sessions.find((one) => one.reason === reason)?.sessionId;
    assert.ok(of('build'));
    assert.equal(of('tests'), of('build'), 'failing tests are fixed in the warm chat');
    assert.notEqual(of('review'), of('build'), 'changes a check asks for start a fresh chat');
    assert.equal(of('small'), of('review'), 'small fixes go on in the warm chat');
    const review = goes[2].data.brief ?? '';
    assert.match(review, /1\. \[Must\] a\.txt:1: It loses the last line\./);
    assert.match(review, /You start this in a fresh session/);
    assert.match(review, /`git diff --stat` against where it began\):\n\n```\n a\.txt \| 2 \+-/);
    assert.match(review, /The slice's plan is at /);
    assert.doesNotMatch(goes[1].data.brief ?? '', /fresh session/);
    assert.doesNotMatch(goes[3].data.brief ?? '', /fresh session/);
    assert.deepEqual(questions(), []);
  });
});

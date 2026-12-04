// test-seconds: 11
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { ActivityEntry, SliceRecord } from '../../shared/contracts/slices';
import type { Runtime } from '../Runtime';
import { StoreCore, type Outcome } from '../store/StoreCore';
import { ScriptedCommands, TestWorld } from '../testing/harness';
import { isWholeSuite } from './ReviewLoop';

async function waitFor(what: string, check: () => boolean, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
const report = (extra: Record<string, unknown> = {}) => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', ...extra } } });

/** Stage 4, proven by tests (docs/plans/relay-app.md, D.2 to D.5 and D.9): the pipeline Relay runs for every slice. */
suite('The pipeline: build, tests, a check sized to the change', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const spec = '.relay/milestones/v1/parser.md';
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (): Promise<Session> => value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
  const start = (lead: Session, more: Record<string, unknown> = {}) => value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: spec, ...more })) as { loopId: string; runId: string };
  const loopOf = (id: string) => runtime.orchestration.getLoop(id);
  const ended = (id: string) => waitFor(`loop ${id}`, () => loopOf(id)?.state !== 'running');
  const reviewTasks = (runId: string) => runtime.orchestration.listTasks(runId).filter((task) => task.role === 'review');
  const askedOf = (runId: string, agent: string) => reviewTasks(runId).filter((task) => runtime.orchestration.listDispatches(task.id).at(-1)?.agentName === agent);

  setup(async () => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    fs.mkdirSync(path.join(world.dir, 'ws', '.relay'), { recursive: true });
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@localhost'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n\ncheck-command: ./run-checks\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'start'], { cwd: repo });
    world.commands = new ScriptedCommands([{ code: 0, tail: '  4 passing\n' }]);
    world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt'] })];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
  });
  teardown(() => world.shutdown());

  test('a failing test run goes straight back to the Coder with its output, with no review; after 3 tries the owner is asked', async () => {
    world.commands = new ScriptedCommands([{ code: 1, tail: '  1 failing\n\n  1) parser handles empty input\n' }]);
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead);
    await ended(loopId);
    assert.deepEqual([loopOf(loopId)?.state, loopOf(loopId)?.endedReason, loopOf(loopId)?.round], ['changes_needed', 'rounds', 3]);
    assert.deepEqual(runtime.orchestration.listTasks(runId).map((task) => task.role), ['build', 'build', 'build']);
    assert.equal(runtime.orchestration.listReviews(runId).length, 0);
    assert.match(runtime.orchestration.listTasks(runId)[1].spec, /The project check failed on what you left[\s\S]*parser handles empty input/);
    assert.equal(runtime.orchestration.listRunGates(runId).filter((gate) => gate.state === 'open').length, 1);
  });

  test('a small change gets exactly one quick evidence check, by the first reviewer, on a fast model at low effort', async () => {
    const asked: [string, string | undefined][] = [];
    world.routeFor = (agentName, need) => (asked.push([agentName, need.tier]), undefined);
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { reviewers: [{ agent: 'Critic' }] });
    await ended(loopId);
    assert.deepEqual([loopOf(loopId)?.state, loopOf(loopId)?.config.tier], ['approved', 'small']);
    const [check] = reviewTasks(runId);
    assert.equal(reviewTasks(runId).length, 1);
    assert.match(check.spec, /^A quick evidence check of a small change\. Do not change any file, and look at nothing but what is given here\./);
    assert.match(check.spec, /The change \(read its diff in your folder\):\n- a\.txt \(\+1 −1\)/);
    // (its route is asked for with the size; the model tiers alone decide where it runs)
    assert.deepEqual(asked.filter(([agent]) => agent === 'Critic'), [['Critic', 'small']]);
  });

  test('each size gets the check it should: normal one reviewer, ui the Reviewer and the UI designer both waited for, risky more eyes and a second opinion', async () => {
    world.agents.UIDesigner = { onDispatch: [{ wait: 60 }, report({ verdict: 'approved' })] };
    world.agents.Security = { onDispatch: [report({ verdict: 'approved' })] };
    world.requiredReviewers = (files) => (files.some((file) => file.startsWith('src/auth/')) ? [{ agent: 'Security', reason: 'pack "auth" requires Security' }] : []);
    runtime = await world.start();
    const lead = await open();
    const build = async (files: string[]) => {
      world.agents.Coder.onDispatch = [...files.map((file) => ({ write: { path: file, text: 'built by $dispatch\n' } })), report({ files })];
      const { loopId, runId } = start(lead, { specPath: undefined });
      await ended(loopId);
      return { tier: loopOf(loopId)?.config.tier, state: loopOf(loopId)?.state, reviews: runtime.orchestration.listReviews(runId).map((review) => `${review.reviewerAgent}${review.shard ? ` (${review.shard})` : ''}`).sort() };
    };
    assert.deepEqual(await build(['a.js', 'b.js', 'c.js', 'd.js']), { tier: 'normal', state: 'approved', reviews: ['Critic'] });
    assert.deepEqual(await build(['notes/index.html']), { tier: 'ui', state: 'approved', reviews: ['Critic', 'UIDesigner'] });
    assert.deepEqual(await build(['src/auth/login.js']), { tier: 'risky', state: 'approved', reviews: ['Critic', 'Critic (second opinion)', 'Security'] });
  });

  test('a UI path whose only required reviewer is UIDesigner stays in ui tier (2 seats), and Round 2 re-checks route fresh instead of reusing Round 1 heavy sessions', async () => {
    world.agents.UIDesigner = { onDispatch: [report({ verdict: 'approved' })] };
    world.requiredReviewers = (files) => (files.some((file) => file.startsWith('webview/')) ? [{ agent: 'UIDesigner', reason: 'pack "ui" requires UIDesigner' }] : []);
    const routed: { agent: string; tier?: string; round?: number }[] = [];
    world.routeFor = (agentName, need) => {
      routed.push({ agent: agentName, tier: need.tier, round: need.round });
      return undefined;
    };
    const criticSeen = path.join(world.dir, 'critic-r2');
    world.agents.Coder.onDispatch = [
      { write: { path: 'webview/app/Button.test.tsx', text: 'test $dispatch\n' } },
      report({ files: ['webview/app/Button.test.tsx'], answers: [{ finding: 1, answer: 'fixed' }] }),
    ];
    world.agents.Critic.onDispatch = [
      { ...report({ verdict: 'changes_needed', findings: [{ text: 'add assertion', severity: 'must', file: 'webview/app/Button.test.tsx' }] }), first: criticSeen },
      { ...report({ verdict: 'approved', rulings: [{ finding: 1, state: 'fixed' }] }), later: criticSeen },
    ];
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { specPath: undefined });
    await ended(loopId);
    assert.equal(loopOf(loopId)?.state, 'approved');
    assert.equal(loopOf(loopId)?.config.tier, 'ui');
    const reviews = runtime.orchestration.listReviews(runId).map((review) => `${review.reviewerAgent}:${review.round}${review.shard ? ` (${review.shard})` : ''}`).sort();
    assert.deepEqual(reviews, ['Critic:1', 'Critic:2', 'UIDesigner:1']);
    // Round 2 Critic opens a fresh routed session with round: 2 instead of inheriting Round 1's session
    assert.deepEqual(
      routed.filter((entry) => entry.agent === 'Critic'),
      [
        { agent: 'Critic', tier: 'ui', round: 1 },
        { agent: 'Critic', tier: 'ui', round: 2 },
      ],
    );
  });

  test('a check proved by tests is met only when its covering test passed in Relay\'s own run; the reviewer is told a test that does not prove its check is a must', async () => {
    world.acceptance = {
      items: () => ({ spec: 'plan-1', items: [{ n: 1, text: 'a.txt is written', id: 'written', proof: 'tests' }, { n: 2, text: 'b.txt is written', id: 'b', proof: 'tests' }] }),
      rule: ({ reply }) => ({ spec: 'plan-1', verifier: '', results: [1, 2].map((n) => (new RegExp(`ACCEPTANCE ${n}: MET`).test(reply) ? { n, hash: `h${n}`, status: 'met' as const, evidence: [] as string[] } : { n, hash: `h${n}`, status: 'not-met' as const, reason: 'claimed-not-met', evidence: [] as string[] })) }),
    };
    // The Coder names a covering test for check 1 only; the reviewer claims both are met
    world.agents.Coder.onDispatch = [{ write: { path: 'a.test.txt', text: 'it is written\n' } }, { write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt', 'a.test.txt'], covers: [{ item: 1, test: 'a.test.txt › it is written', reused: false }] })];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved', summary: 'ACCEPTANCE 1: MET (evidence: a.txt)\nACCEPTANCE 2: MET (evidence: a.txt)' })];
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead);
    await ended(loopId);
    assert.deepEqual(runtime.sliceRecords.checks(repo, spec).map((check) => [check.checkId, check.status, check.reason, check.evidence]), [
      ['written', 'met', null, ['a.test.txt']],
      ['b', 'not-met', 'no-covering-test', []],
    ]);
    const [check] = reviewTasks(runId);
    assert.match(check.spec, /The builder's covering tests:\n- check 1: a\.test\.txt › it is written \(new\)/);
    assert.match(check.spec, /A check with no such test, or a test that does not prove its check, is a "must" finding\./);
    // The Coder was asked to prove each such check with a test, reusing first, and to name it
    assert.match(runtime.orchestration.listTasks(runId)[0].spec, /Prove each check marked "proof: tests" \(1, 2\) with a test\. For each, first look for an existing test that covers it/);
  });

  test('a check that the whole suite passes is met by Relay\'s own passing run, never ruled missing its covering test (stage 5, decision 9)', async () => {
    world.acceptance = {
      items: () => ({ spec: 'plan-1', items: [{ n: 1, text: 'a.txt is written', id: 'written', proof: 'tests' }, { n: 2, text: 'The project\'s tests pass', id: 'suite-green', proof: 'tests' }] }),
      rule: ({ reply }) => ({ spec: 'plan-1', verifier: '', results: [1, 2].map((n) => (new RegExp(`ACCEPTANCE ${n}: MET`).test(reply) ? { n, hash: `h${n}`, status: 'met' as const, evidence: [] as string[] } : { n, hash: `h${n}`, status: 'unknown' as const, reason: 'no-claim', evidence: [] as string[] })) }),
    };
    // The Coder names the suite's command as the "test" of check 2, as an agent does; the reviewer leaves it unknown
    world.agents.Coder.onDispatch = [{ write: { path: 'a.test.txt', text: 'it is written\n' } }, { write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt', 'a.test.txt'], covers: [{ item: 1, test: 'a.test.txt', reused: false }, { item: 2, test: 'npm test', reused: true }] })];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved', summary: 'ACCEPTANCE 1: MET (evidence: a.txt)' })];
    runtime = await world.start();
    const { loopId, runId } = start(await open());
    await ended(loopId);
    assert.deepEqual(runtime.sliceRecords.checks(repo, spec).map((check) => [check.checkId, check.status, check.reason]), [
      ['written', 'met', null],
      ['suite-green', 'met', null],
    ]);
    // The Coder is not asked to name a test for it
    const built = runtime.orchestration.listTasks(runId)[0].spec;
    assert.match(built, /Prove each check marked "proof: tests" \(1\) with a test/);
    assert.match(built, /Check 2 says the project's tests pass: Relay's own run of them proves it, so name no covering test for it\./);
    // The one rule, on the words a plan uses
    assert.deepEqual(
      ['The project\'s tests pass', 'All tests still pass', 'The whole test suite passes', 'the existing tests pass with this change', 'The delete tests pass', 'A first test covers what the project already does, and passes'].map((text) => isWholeSuite({ text })),
      [true, true, true, true, false, false],
    );
  });

  test('approved with small fixes: the Coder makes them, the tests run, and it is accepted with no second check', async () => {
    world.agents.Critic.onDispatch = [report({ verdict: 'approved_with_fixes', findings: [{ text: 'tags.js: its comment says "#word", the code reads "#words"', severity: 'small', file: 'a.txt', line: 1 }] })];
    world.agents.Coder.onDispatch = [
      { write: { path: 'a.txt', text: 'built by $dispatch\n' }, first: path.join(world.dir, 'coder-1') },
      { ...report({ files: ['a.txt'] }), first: path.join(world.dir, 'coder-1') },
      { write: { path: 'a.txt', text: 'fixed by $dispatch\n' }, later: path.join(world.dir, 'coder-1') },
      { ...report({ files: ['a.txt'], answers: [{ finding: 1, answer: 'fixed' }] }), later: path.join(world.dir, 'coder-1') },
    ];
    world.commands = new ScriptedCommands([{ code: 0, tail: '  11 passing\n' }, { code: 0, tail: '  11 passing\n' }]);
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead);
    await ended(loopId);
    assert.deepEqual([loopOf(loopId)?.state, loopOf(loopId)?.endedReason], ['approved', null]);
    assert.deepEqual(runtime.orchestration.listTasks(runId).map((task) => task.role), ['build', 'review', 'build']);
    assert.equal(runtime.orchestration.listChecks(runId).length, 2);
    assert.match(runtime.orchestration.listTasks(runId)[2].title, /: make the small fixes \(round 2\)$/);
    assert.match(runtime.orchestration.listTasks(runId)[2].spec, /There is no second check\.[\s\S]*1\. \[Small\] a\.txt:1: tags\.js: its comment/);
    assert.deepEqual(runtime.orchestration.listFindings({ loopId }).map((finding) => [finding.severity, finding.state, finding.answer]), [['small', 'fixed', 'fixed']]);
    // Its Activity: the quick evidence check approving with a small fix, the fix and its run under that check, no second check
    const activity = value((await runtime.request('slice.activity', { project: repo, specPath: spec })) as Outcome<ActivityEntry[]>).filter((entry) => entry.kind !== 'step');
    assert.deepEqual(activity.slice(activity.findIndex((entry) => entry.step.startsWith('Check'))).map((entry) => [entry.step, entry.kind, entry.text]), [
      ['Check: Small', 'handover', 'handed the quick evidence check to Critic · fast model, low effort'],
      ['Check: Small', 'withfixes', 'approved with 1 small fix'],
      ['Check: Small', 'built', 'made the small fix · 1 file +1 −1'],
      ['Check: Small', 'passed', 'ran ./run-checks · 11 passed'],
    ]);
    assert.deepEqual(activity.find((entry) => entry.kind === 'built' && entry.step === 'Check: Small')?.detail?.findings?.map((one) => [one.severity, one.where, one.answer?.state]), [['small', 'a.txt:1', 'fixed']]);
    assert.equal(fs.readFileSync(path.join(runtime.worktrees?.get(runtime.orchestration.getRun(runId)?.worktreeId as string)?.path as string, 'a.txt'), 'utf8').startsWith('fixed by'), true);
  });

  test('changes needed: only the reviewer with open musts looks again, at its own points and the change since; a disputed point goes back to it, and it rules', async () => {
    const coderSeen = path.join(world.dir, 'coder-seen');
    const criticSeen = path.join(world.dir, 'critic-seen');
    world.agents.Coder.onDispatch = [
      { write: { path: 'a.txt', text: 'built by $dispatch\n' }, first: coderSeen },
      { ...report({ files: ['a.txt'] }), first: coderSeen },
      { write: { path: 'a.txt', text: 'fixed by $dispatch\n' }, later: coderSeen },
      { ...report({ files: ['a.txt'], answers: [{ finding: 1, answer: 'fixed' }, { finding: 2, answer: 'disputed', why: 'a delay loses the last characters before a reload' }] }), later: coderSeen },
    ];
    world.agents.Critic.onDispatch = [
      { ...report({ verdict: 'changes_needed', findings: [{ text: 'check 2 has no test', severity: 'must' }, { text: 'save at most every 300 ms', severity: 'must', file: 'a.txt' }] }), first: criticSeen },
      { ...report({ verdict: 'approved', rulings: [{ finding: 2, state: 'dropped', why: 'right: a delay would lose the last keys' }] }), later: criticSeen },
    ];
    world.agents.Looker = { onDispatch: [report({ verdict: 'approved' })] };
    world.commands = new ScriptedCommands([{ code: 0, tail: '  7 passing\n' }]);
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { reviewers: [{ agent: 'Critic' }, { agent: 'Looker' }] });
    await ended(loopId);
    assert.equal(loopOf(loopId)?.state, 'approved');
    // Looker approved the first time and was not asked again; Critic looked twice
    assert.equal(askedOf(runId, 'Looker').length, 1);
    const critic = askedOf(runId, 'Critic');
    assert.equal(critic.length, 2);
    assert.match(critic[1].title, /\(round 2\)$/);
    assert.match(critic[1].spec, /^Look again at your own points only, as they stand now\./);
    assert.match(critic[1].spec, /1\. \[Must\] check 2 has no test\n {3}Builder: fixed\n2\. \[Must\] a\.txt: save at most every 300 ms\n {3}Builder: disputed: a delay loses the last characters before a reload/);
    assert.match(critic[1].spec, /What changed since you last looked:\n- a\.txt \(\+1 −1\)/);
    // The Coder was given each point by number, to answer
    assert.match(runtime.orchestration.listTasks(runId).filter((task) => task.role === 'build')[1].spec, /1\. \[Must\] check 2 has no test \(from Critic\)\n2\. \[Must\] a\.txt: save at most every 300 ms \(from Critic\)[\s\S]*answers/);
    // Each point is settled by the reviewer that raised it: fixed, and the disputed one dropped with why
    assert.deepEqual(runtime.orchestration.listFindings({ loopId }).map((finding) => [finding.id, finding.state, finding.answer, finding.ruling]), [
      [1, 'fixed', 'fixed', null],
      [2, 'dropped', 'disputed', 'right: a delay would lose the last keys'],
    ]);
    assert.deepEqual(runtime.orchestration.listReviews(runId).map((review) => [review.reviewerAgent, review.round, review.verdict]), [
      ['Critic', 1, 'changes_needed'],
      ['Looker', 1, 'approved'],
      ['Critic', 2, 'approved'],
    ]);
    // Its Activity, as the mock-up's B: the findings, the Coder's answers, the second look, the ruling, the approval
    const activity = value((await runtime.request('slice.activity', { project: repo, specPath: spec })) as Outcome<ActivityEntry[]>).filter((entry) => entry.kind !== 'step' && entry.step !== 'Plan');
    // (two reviewers named: a normal check)
    assert.deepEqual(activity.slice(activity.findIndex((entry) => entry.step.startsWith('Check'))).map((entry) => [entry.step, entry.kind, entry.text]), [
      ['Check: Normal', 'handover', 'handed the check to Critic and Looker'],
      ['Check: Normal', 'asked', 'asked for changes · 2 must'],
      ['Check: Normal', 'approved', 'approved'],
      ['Build', 'sentback', 'sent it back to Coder with the 2 findings · try 2 of 3'],
      ['Build', 'built', 'fixed 1 finding and disputed 1 · 1 file +1 −1'],
      ['Test', 'passed', 'ran ./run-checks · 7 passed'],
      ['Check: Normal · round 2', 'handover', 'asked Critic to look again at its own 2 points, with the change since'],
      ['Check: Normal · round 2', 'ruled', 'ruled on the disputed finding: dropped'],
      ['Check: Normal · round 2', 'approved', 'approved · its 1 must fixed'],
    ]);
    assert.deepEqual(activity.find((entry) => entry.kind === 'ruled')?.detail?.findings?.map((one) => [one.text, one.answer?.state, one.answer?.by, one.ruling]), [['save at most every 300 ms', 'disputed', 'Coder', { state: 'dropped', why: 'right: a delay would lose the last keys' }]]);
  });

  test('musts still open after two rounds: the owner is asked, with both sides, to let Lead re-plan the slice or stop it', async () => {
    const criticSeen = path.join(world.dir, 'critic-seen');
    world.agents.Critic.onDispatch = [
      { ...report({ verdict: 'changes_needed', findings: [{ text: 'save at most every 300 ms', severity: 'must' }] }), first: criticSeen },
      { ...report({ verdict: 'changes_needed', summary: 'Still saves on every key.', rulings: [{ finding: 1, state: 'open', why: 'the last keys can be saved as the page closes' }] }), later: criticSeen },
    ];
    world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt'], answers: [{ finding: 1, answer: 'disputed', why: 'a delay loses the last characters before a reload' }] })];
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead, { maxRounds: 5 });
    await ended(loopId);
    // Two looks, never a third
    assert.deepEqual([loopOf(loopId)?.state, loopOf(loopId)?.endedReason], ['changes_needed', 'unsettled']);
    assert.deepEqual(runtime.orchestration.listTasks(runId).map((task) => task.role), ['build', 'review', 'build', 'review']);
    await waitFor('the slice to stop for the owner', () => runtime.sliceRecords.get(repo, spec)?.state === 'failed');
    const view = runtime.sliceRecords.view(runtime.sliceRecords.get(repo, spec) as SliceRecord);
    assert.equal(view.reason, 'two rounds of checking were not enough');
    assert.deepEqual([view.failure?.owner, view.failure?.sides], ['settle', [{ reviewer: 'Critic', wants: 'save at most every 300 ms', builder: 'Coder', says: 'a delay loses the last characters before a reload' }]]);
    assert.match(view.failure?.again ?? '', /^Re-planning makes a new revision of its plan with Lead/);
    assert.match(runtime.orchestration.inbox(lead.id).at(-1)?.body ?? '', /could not settle it after 2 rounds[\s\S]*Critic wants: save at most every 300 ms\n {2}The builder says: a delay loses/);
    // "Stop the slice": stopped, its copy kept
    const copy = runtime.orchestration.getRun(runId)?.worktreeId as string;
    assert.deepEqual(value((await runtime.request('slice.stop', { project: repo, specPath: spec })) as Outcome<{ problem: string | null }>), { problem: null });
    assert.deepEqual([runtime.sliceRecords.get(repo, spec)?.state, runtime.worktrees?.get(copy)?.state], ['stopped', 'ready']);
  });

  test('a restart in each stage carries on there: during the tests, and while small fixes are made (which are then accepted with no second check)', async () => {
    world.agents.Critic.onDispatch = [report({ verdict: 'approved_with_fixes', findings: [{ text: 'a comment is wrong', severity: 'small' }] })];
    world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt'], answers: [{ finding: 1, answer: 'fixed' }] })];
    world.commands = new ScriptedCommands([{ code: 0, tail: '  4 passing\n' }]);
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = start(lead);
    await ended(loopId);
    assert.equal(loopOf(loopId)?.state, 'approved');
    const builds = runtime.orchestration.listTasks(runId).filter((task) => task.role === 'build');
    const before = { reviews: runtime.orchestration.listReviews(runId).length, checks: runtime.orchestration.listChecks(runId).length };
    await runtime.reviewLoop.quiet();
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);
    await runtime.shutdown();

    // Cut off while the small fixes were being made (their build had reported), then while the tests ran: each time it
    // carries on from there, and nobody is asked to check it again
    for (const [phase, more] of [['build', `, '$.progress.fixingSmall', json('true'), '$.progress.builderTaskId', '${builds[1].id}'`], ['check', `, '$.progress.fixingSmall', json('true')`]] as const) {
      const raw = new StoreCore({ path: world.storePath });
      raw.run(`UPDATE loops SET state = 'running', ended_at = NULL, ended_reason = NULL, receipt_path = NULL, config_json = json_set(config_json, '$.progress.phase', ?${more}) WHERE id = ?`, phase, loopId);
      raw.run(`UPDATE runs SET state = 'active', ended_at = NULL WHERE id = ?`, runId);
      raw.run(`DELETE FROM messages`);
      raw.close();
      world.continueAfterRestart = true;
      runtime = await world.start();
      await waitFor(`the loop to finish (${phase})`, () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
      await runtime.reviewLoop.quiet();
      await runtime.orchestrator.quiet();
      assert.equal(runtime.orchestration.getLoop(loopId)?.state, 'approved', phase);
      assert.equal(runtime.orchestration.listReviews(runId).length, before.reviews, phase);
      assert.equal(runtime.orchestration.listTasks(runId).filter((task) => task.role === 'build').length, 2, phase);
      assert.ok(runtime.orchestration.listChecks(runId).length > before.checks, `${phase}: the tests ran again`);
      before.checks = runtime.orchestration.listChecks(runId).length;
      await runtime.shutdown();
    }
  });
});

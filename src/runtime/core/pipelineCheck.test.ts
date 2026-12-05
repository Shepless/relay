// test-seconds: 21
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { recordPath } from '../records';
import { NOT_ASKED, pipelineWorld, SPEC, steps, verdictOf, waitFor } from './pipelineFixture';
import { checkQuestion, plainSentence, heldOf, triesOf, type LogEvent } from './sliceLog';

/**
 * The slice pipeline's check cases, driven like pipeline.test.ts: a reviewer with no verdict, small fixes, changes
 * needed, the one question, a reviewer's failures and its routes, and the review brief.
 */
suite('The new core: the slice pipeline', function () {
  this.timeout(120000);
  const w = pipelineWorld();
  const { git, read, marker, record, events, kinds, startOn, build, merged, held, questions } = w;

  test('a reviewer gives no verdict: asked once more for just the verdict, then replaced once; an agent\'s wording never fails a slice', async () => {
    const count = marker('critic-count');
    w.world.agents.Critic.onDispatch = steps({ say: 'Looks fine to me, approved!', nth: { file: count, is: [1, 2] } }, verdictOf('approve', undefined, { nth: { file: count, is: [3] } }));
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => /^(review|verdict)/.test(kind)), ['review:review', 'review:verdict', 'review:fallback', 'verdict:approve']);
    const asks = events().filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'review');
    assert.deepEqual(asks.map((event) => event.data.why ?? 'verdict'), ['no_verdict', 'no_verdict', 'verdict']);
    assert.equal(asks[0].data.sessionId, asks[1].data.sessionId, 'asked again in the chat that read the work');
    assert.notEqual(asks[1].data.sessionId, asks[2].data.sessionId, 'the fallback is another chat');
    assert.deepEqual(questions(), []);
  });

  test('a reviewer that never gives a verdict is no objection for a small check: said plainly in its proof, and it is merged', async () => {
    w.world.agents.Critic.onDispatch = steps({ say: 'I think it is fine.' });
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => /^(review|verdict)/.test(kind)), ['review:review', 'review:verdict', 'review:fallback', 'verdict:approve (assumed)']);
    assert.match(w.runtime.sliceRecords.view(record() as NonNullable<ReturnType<typeof record>>).core?.proof ?? '', /Small check: Critic gave no verdict/);
  });

  test('approve with small fixes: the findings go to the builder once, the tests run again, and it is merged with no second check', async () => {
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    w.world.agents.Critic.onDispatch = steps(verdictOf('approve_with_fixes', [{ text: 'Name the constant.', severity: 'small', file: 'a.txt', line: 1 }]));
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => /^(test|build|review|verdict|round|approved|→)/.test(kind)), ['→building', 'build:build', '→testing', 'test:0', '→checking', 'review:review', 'verdict:approve_with_fixes', 'round', '→building', 'build:small', '→testing', 'test:0', '→checking', 'approved', '→merged']);
    assert.match((events().find((event) => event.kind === 'agent_started' && event.data.reason === 'small') as LogEvent<'agent_started'>).data.brief ?? '', /1\. \[Small\] a\.txt:1: Name the constant\. \(from Critic\)/);
  });

  suite('the small fixes after an approval, on the Fast model tier', () => {
    const FAST = { runner: 'Fake', runnerKind: 'generic', model: 'fake-fast', why: 'Coder runs on Fake · fake-fast from the Fast tier (small fixes after an approval), at low effort.', tag: 'Fast tier', effort: 'low' };
    const asked: Array<{ agent: string; step?: string; tier?: string }> = [];
    const coderChats = () => w.runtime.orchestration.listRunDispatches(record()?.runId as string).filter((dispatch) => dispatch.agentName === 'Coder').map((dispatch) => dispatch.sessionId);
    const brief = (reason: string) => (events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.reason === reason).at(-1) as LogEvent<'agent_started'>).data.brief ?? '';
    const withFixes = () => {
      w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
      w.world.agents.Critic.onDispatch = steps(verdictOf('approve_with_fixes', [{ text: 'Name the constant.', severity: 'small', file: 'a.txt', line: 1 }]));
    };
    const routing = (fast: typeof FAST | undefined) => {
      asked.length = 0;
      w.world.routeFor = (agentName, need) => {
        const step = (need as { step?: string }).step;
        asked.push({ agent: agentName, ...(step ? { step } : {}), ...(need.tier ? { tier: need.tier } : {}) });
        return step === 'fix' ? fast : undefined;
      };
    };

    test('unconfigured tiers or a pinned builder (no Fast route for a fix): the fixes go on in the builder\'s own chat, on its own route; no other turn is asked about a fix', async () => {
      withFixes();
      routing(undefined);
      await startOn();
      await build();
      await merged();
      const [built, fixed] = coderChats();
      assert.equal(fixed, built, 'the same chat');
      assert.equal(w.runtime.journal.getSession(fixed as string)?.runner?.route, undefined, 'on the builder\'s own route');
      assert.doesNotMatch(brief('small'), /fresh session/);
      assert.deepEqual(asked.filter((entry) => entry.step), [{ agent: 'Coder', step: 'fix' }], 'only the small-fix turn asks for the Fast tier');
      assert.ok(asked.filter((entry) => entry.agent === 'Critic').every((entry) => !entry.step), 'a check is never asked as a fix');
    });

    test('the Fast route on the builder\'s own AI tool: the same chat goes on, switched to the Fast model, with the fix points in front of it', async () => {
      w.world.fakeArgs = ['--options'];
      withFixes();
      routing(FAST);
      await startOn();
      await build();
      await merged();
      const [built, fixed] = coderChats();
      assert.equal(fixed, built, 'the same chat');
      const runner = w.runtime.journal.getSession(fixed as string)?.runner ?? {};
      assert.deepEqual(runner.chosen, { model: 'fake-fast' });
      assert.equal(runner.fixOn, 'fake-fast');
      assert.match(brief('small'), /1\. \[Small\] a\.txt:1: Name the constant\./);
      assert.doesNotMatch(brief('small'), /fresh session/);
    });

    test('the Fast route where the builder\'s chat cannot go on: a fresh chat on it, told the plan and the work so far, kept to the Fast pool; a later tests turn leaves it', async () => {
      withFixes();
      // (the tests fail once after the small fixes: a tests turn is never moved to Fast)
      let run = 0;
      w.tests.decide = (cwd) => (/slice/.test(cwd) && !/[\\/]merge$/.test(cwd) ? ((run += 1) === 2 ? { code: 1, tail: 'failed\n' } : { code: 0 }) : undefined);
      routing(FAST);
      await startOn();
      await build();
      await merged();
      const [built, fixed, after] = coderChats();
      assert.notEqual(fixed, built, 'a fresh chat');
      const runner = w.runtime.journal.getSession(fixed as string)?.runner ?? {};
      assert.deepEqual([(runner.route as typeof FAST).runner, (runner.route as typeof FAST).model], ['Fake', 'fake-fast']);
      assert.deepEqual(runner.routeNeed, { step: 'fix' }, 'a usage limit carries it on in the Fast pool');
      const said = brief('small');
      assert.match(said, /1\. \[Small\] a\.txt:1: Name the constant\./);
      assert.match(said, /You start this in a fresh session/);
      assert.match(said, /git diff --stat/);
      assert.deepEqual(kinds().filter((kind) => /^build/.test(kind)), ['build:build', 'build:small', 'build:tests']);
      assert.ok(after && after !== fixed, 'the tests turn does not go on in the Fast chat');
      assert.equal(w.runtime.journal.getSession(after as string)?.runner?.route, undefined, 'it is on the builder\'s own route');
      assert.match(brief('tests'), /You start this in a fresh session/);
    });
  });

  test('changes needed twice: the builder fixes, the same reviewer looks again at its own findings, then Lead re-plans once and it is built again', async () => {
    const count = marker('critic-count');
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    w.world.agents.Critic.onDispatch = steps(verdictOf('changes_needed', [{ text: 'It loses the last line.', severity: 'must' }], { nth: { file: count, is: [1, 2] } }), verdictOf('approve', undefined, { nth: { file: count, is: [3] } }));
    await startOn();
    await build();
    await merged();
    assert.deepEqual(kinds().filter((kind) => /^(build|review|verdict|replan)/.test(kind)), ['build:build', 'review:review', 'verdict:changes_needed', 'build:review', 'review:review', 'verdict:changes_needed', 'replan:asked', 'replan:done', 'build:replanned', 'review:review', 'verdict:approve']);
    const looks = events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'review');
    assert.match(looks[1].data.brief ?? '', /^Look again at your own points only/);
    assert.match(looks[1].data.brief ?? '', /It loses the last line\./);
    assert.deepEqual(questions(), []);
  });

  test('its check is never satisfied: after its rounds and one re-plan, the one question, in plain words with the reviewer\'s own plain sentence and never its finding; "Build it again from a new plan" has Lead re-plan it first', async () => {
    const count = marker('critic-count');
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    const finding = { text: 'High: `instagram_ticket` caches one ticket per uid in self._ig_tickets for 120s (backend/app/client.py lines 81, 84).', severity: 'must' };
    const asks = (plain?: string) => ({ relay: { tool: 'verdict', args: { verdict: 'changes_needed', findings: [finding], ...(plain ? { plain } : {}) } } });
    w.world.agents.Critic.onDispatch = steps({ ...asks('Fresh reads can fail for two minutes after every sign-in.'), nth: { file: count, is: [1, 2, 3, 4] } }, verdictOf('approve', undefined, { nth: { file: count, is: [5] } }));
    await startOn();
    await build();
    await held('owner');
    assert.equal(kinds().filter((kind) => kind === 'replan:done').length, 1);
    const asked = questions();
    assert.equal(asked.length, 1);
    const title = String(asked[0].payload.title);
    assert.equal(title.split('\n')[0], '"01-parser" was built, checked 4 times and re-planned once, and its Critic check is still not satisfied: fresh reads can fail for two minutes after every sign-in. Build it again from a new plan, or stop it?');
    assert.doesNotMatch(title, /instagram_ticket|_ig_tickets|client\.py|lines? \d|`/, 'the finding is never quoted to the owner');
    assert.deepEqual((asked[0].payload.options as { id: string; label: string }[]).map((option) => option.label), ['Build it again from a new plan', 'Stop this slice']);
    // The finding itself is where it was: in the slice's list
    assert.equal(events().filter((event): event is LogEvent<'verdict'> => event.kind === 'verdict').at(-1)?.data.findings[0].text, finding.text);
    // The owner's go-ahead: Lead re-plans it, it is built again, and this time its check is satisfied
    const answered = await w.runtime.request('session.answer', { sessionId: asked[0].sessionId, questionId: asked[0].itemId, answer: { optionId: 'again' } });
    assert.equal(answered.ok, true, JSON.stringify(answered));
    await merged();
    const after = kinds().slice(kinds().lastIndexOf('retried'));
    assert.deepEqual(after.filter((kind) => /^(retried|replan|build|review|verdict)/.test(kind)), ['retried', 'replan:asked', 'replan:done', 'build:replanned', 'review:review', 'verdict:approve']);
    assert.deepEqual(questions(), []);
  });

  test('the one question\'s sentence is the reviewer\'s only when it is plain: with none, or with one that names code, the fixed words are said', () => {
    assert.equal(plainSentence('A second account\'s pause is ignored, so its reads go on while it should rest.'), 'A second account\'s pause is ignored, so its reads go on while it should rest');
    for (const code of ['`sp.ticket` is issued with the wrong revision', 'The cache in self._ig_tickets is kept for 120s', 'backend/app/security/outbound_gate.py still passes a lambda', 'installation_current was deleted', 'OutboundCallGate never compares the ticket', 'instagramTicket caches one ticket', 'See lines 81 and 84', 'It calls refresh() twice', 'client.py keeps a raw client', '', 'Bad.']) {
      assert.equal(plainSentence(code), undefined, code);
    }
    const begun = { seq: 1, at: 1, kind: 'begun', data: { runId: 'r', title: 'The gate' } } as unknown as LogEvent;
    const list = (...kinds: [string, Record<string, unknown>][]) => [begun, ...kinds.map(([kind, data], index) => ({ seq: index + 2, at: index + 2, kind, data }) as unknown as LogEvent)];
    const verdict = (agent: string, plain?: string) => ['verdict', { round: 2, key: agent, agent, verdict: 'changes_needed', findings: [{ text: 'x_y is wrong', severity: 'must' }], ...(plain ? { plain } : {}) }] as [string, Record<string, unknown>];
    const round = ['round', { round: 2, outcome: 'changes' }] as [string, Record<string, unknown>];
    assert.equal(checkQuestion(list(verdict('Security'), round, verdict('Security', 'self._cache is stale'), round), 'The gate').text, '"The gate" was built, checked twice, and its Security check is still not satisfied: it still finds problems it wants fixed. Build it again from a new plan, or stop it?');
    assert.equal(checkQuestion(list(round, verdict('Security'), verdict('Reviewer', 'Old sign-ins are still accepted.'), round), 'The gate').text, '"The gate" was built, checked twice, and its Security and Reviewer checks are still not satisfied: old sign-ins are still accepted. Build it again from a new plan, or stop it?');
  });

  test('a reviewer that changes files during its check: they are put back as they were when the tests passed, said in the list, and its verdict stands', async () => {
    // (Critic is not read only here, as an agent of the owner's own may not be: nothing but the pipeline puts its edits back)
    w.world.agents.Critic.onDispatch = steps({ write: { path: 'a.txt', text: 'tidied by the reviewer\n' } }, { write: { path: 'extra.txt', text: 'a file the reviewer added\n' } }, verdictOf('approve'));
    await startOn();
    await build();
    await merged();
    assert.equal(read('a.txt'), 'built\n', 'what was tested is what was merged');
    assert.equal(fs.existsSync(path.join(w.repo, 'extra.txt')), false);
    const note = events().find((event): event is LogEvent<'note'> => event.kind === 'note' && /during its check/.test(event.data.text));
    assert.equal(note?.data.text, '2 files were changed in its copy during its check (a.txt, extra.txt): put back as they were when the tests passed. A check only looks');
    assert.deepEqual(kinds().filter((kind) => /^verdict/.test(kind)), ['verdict:approve']);
    assert.equal(git('show', '--name-only', '--format=', 'HEAD'), 'a.txt');
    assert.deepEqual(questions(), []);
  });

  test('a reviewer whose turn fails with a usage-limit error: classified as out_of_usage, skips the verdict nudge and moves straight to its fallback', async () => {
    const count = marker('critic-limit');
    w.world.agents.Critic.onDispatch = steps(
      { fail: "Internal error: You've hit your weekly limit · resets Dec 4 at 5pm (Europe/London)", nth: { file: count, is: [1] } },
      { ...verdictOf('approve'), nth: { file: count, is: [2, 3] } },
    );
    w.world.nextRouteFor = () => ({ runner: 'Other Tool', runnerKind: 'generic', model: 'fallback-model', why: 'Claude Code · opus ran out of usage, so Critic carries on on Other Tool · fallback-model.', tag: 'opus ran out of usage', sameTool: false, room: true, from: { runner: 'Claude Code', model: 'opus' } });
    await startOn();
    await build();
    await merged();
    const asks = events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'review');
    assert.deepEqual(asks.map((event) => event.data.ask), ['review', 'fallback'], 'skips the verdict nudge on a usage-limit failure');
    const ended = events().filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended' && event.data.role === 'review');
    assert.deepEqual(ended.map((event) => event.data.why ?? 'ended'), ['out_of_usage', 'ended']);
    assert.deepEqual(questions(), []);
  });

  test('a reviewer that cannot start: skips verdict, never fabricates a usage-limit fallback note, and holds even a small slice with the real start failure', async () => {
    // Non-isolatable Antigravity (fake agent command) with always-proceed triggers holdToReadOnly runner_start_failed
    fs.writeFileSync(path.join(w.world.dir, 'antigravity-settings.json'), JSON.stringify({ toolPermission: 'always-proceed' }));
    w.world.settings = { Critic: { access: 'read' } };
    w.world.routeFor = (agentName) => (agentName === 'Critic' ? { runner: 'Antigravity', runnerKind: 'antigravity', model: 'gemini-4-neon', why: 'Critic runs on Antigravity.', tag: 'on Antigravity' } : undefined);
    w.world.nextRouteFor = (session, tried) =>
      tried?.length
        ? undefined
        : { runner: 'Antigravity', runnerKind: 'antigravity', model: 'claude-opus-5-5', why: 'Antigravity · gemini-4-neon ran out of usage, so Critic carries on on Antigravity · claude-opus-5-5.', tag: 'gemini-4-neon ran out of usage', sameTool: false, room: true, from: { runner: 'Antigravity', model: 'gemini-4-neon' } };
    await startOn();
    await build();
    await waitFor('slice held because reviewer could not start', () => record()?.state === 'failed');
    const asks = events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'review');
    assert.deepEqual(asks.map((event) => event.data.ask), ['review', 'fallback'], 'never sends a verdict nudge to a chat that failed to start');
    const held = events().find((event): event is LogEvent<'held'> => event.kind === 'held');
    assert.ok(held, 'small slice is held instead of silently auto-approved');
    assert.match(held.data.text, /its check could not start:/);
    assert.match(held.data.text, /cannot be kept read-only/);
    assert.doesNotMatch(held.data.text, /said neither yes nor no/);
    // No reviewer session ever received a fake "ran out of usage" route notice
    const routeNotices = w.runtime.journal
      .listSessions()
      .filter((session) => session.agentName === 'Critic')
      .flatMap((session) => w.runtime.journal.listItems(session.id))
      .filter((item) => item.kind === 'notice' && item.payload.noticeKind === 'route')
      .map((item) => String(item.payload.text ?? ''));
    assert.equal(routeNotices.some((text) => /ran out of usage/i.test(text)), false, JSON.stringify(routeNotices));
  });

  test('fallbackFor ignores room: false and checking() holds for usage instead of silently auto-approving when reviewer attempts all hit usage limits', async () => {
    w.world.agents.Critic.onDispatch = steps({ fail: "Internal error: You've hit your weekly limit" });
    w.world.nextRouteFor = () => ({ runner: 'Other Tool', runnerKind: 'generic', model: 'exhausted-model', why: 'exhausted', tag: 'exhausted', sameTool: false, room: false, from: { runner: 'Claude Code', model: 'opus' } });
    await startOn();
    await build();
    await waitFor('slice held for usage', () => heldOf(events())?.kind === 'usage');
    assert.equal(events().some((event) => event.kind === 'verdict' && event.data.assumed), false, 'never auto-approves on out_of_usage');
    // newCoreToggleProblem blocks turning new core off while a pipeline slice is in flight
    assert.ok(w.runtime.newCoreToggleProblem(w.repo, false), 'blocks disabling new core while slice is in flight');
    // And putBack sets slices.state to planned
    const sid = record()?.id as string;
    assert.equal(await w.runtime.pipeline.putBack(sid), null);
    assert.equal(w.runtime.newCoreToggleProblem(w.repo, false), undefined, 'allows disabling once put back to planned');
    assert.equal(w.runtime.sliceRecords.byId(sid)?.state as string, 'planned');
  });

  test('new-core Pipeline keeps UIDesigner-only required paths in ui tier, opens fresh routed sessions on Round 2, and retains UIDesigner when escalated to risky', async () => {
    w.world.agents.UIDesigner = { onDispatch: steps(verdictOf('approve')) };
    w.world.agents.Security = { onDispatch: steps(verdictOf('approve')) };
    w.world.requiredReviewers = (files) => [
      ...(files.some((file) => file.startsWith('webview/')) ? [{ agent: 'UIDesigner', reason: 'pack "ui-kit" requires UIDesigner' }] : []),
      ...(files.some((file) => file.includes('settings')) ? [{ agent: 'Security', reason: 'pack "security" requires Security' }] : []),
    ];
    const routed: Array<{ agent: string; tier?: string; round?: number }> = [];
    w.world.routeFor = (agentName, need) => {
      routed.push({ agent: agentName, tier: need.tier, round: need.round });
      return undefined;
    };
    const criticSeen = marker('core-r2-critic');
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'webview/app/Button.test.tsx', text: 'test $dispatch\n' }, unless: NOT_ASKED },
      { say: 'Button renders cleanly.', only: NOT_ASKED },
    );
    w.world.agents.Critic.onDispatch = steps(
      { ...verdictOf('changes_needed', [{ text: 'Add label check.', severity: 'must', file: 'webview/app/Button.test.tsx', line: 1 }]), unless: 'Look again at your own points only' },
      { ...verdictOf('approve'), only: 'Look again at your own points only', nth: { file: criticSeen, is: [1] } },
    );
    await startOn();
    await build();
    await merged();

    const checkEvents = events().filter((event): event is LogEvent<'check'> => event.kind === 'check');
    assert.equal(checkEvents[0].data.tier, 'ui');
    assert.deepEqual(checkEvents[0].data.seats.map((seat) => seat.agent).sort(), ['Critic', 'UIDesigner']);
    assert.deepEqual(
      routed.filter((entry) => entry.agent === 'Critic'),
      [
        { agent: 'Critic', tier: 'ui', round: 1 },
        { agent: 'Critic', tier: 'ui', round: 2 },
      ],
    );
    // Round 2 Critic runs in a fresh session rather than reusing Round 1's session
    const criticDispatches = w.runtime.orchestration.listRunDispatches(record()?.runId as string).filter((dispatch) => dispatch.agentName === 'Critic');
    assert.equal(criticDispatches.length, 2);
    assert.notEqual(criticDispatches[0].sessionId, criticDispatches[1].sessionId);

    // Risky UI slice (e.g. webview/app/settings.tsx) still retains UIDesigner alongside Security + second opinion
    const RISKY_SPEC = '.relay/milestones/m1/02-settings-ui.md';
    routed.length = 0;
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'webview/app/settings.tsx', text: 'export const Settings = () => null;\n' }, unless: NOT_ASKED },
      { say: 'Settings screen renders.', only: NOT_ASKED },
    );
    w.world.agents.Critic.onDispatch = steps(verdictOf('approve'));
    await build(RISKY_SPEC);
    await merged(RISKY_SPEC);
    const riskyCheck = events(RISKY_SPEC).filter((event): event is LogEvent<'check'> => event.kind === 'check')[0];
    assert.equal(riskyCheck.data.tier, 'risky');
    assert.deepEqual(
      riskyCheck.data.seats.map((seat) => `${seat.agent}${seat.shard ? ` (${seat.shard})` : ''}`).sort(),
      ['Critic', 'Critic (second opinion)', 'Security', 'UIDesigner'],
    );
  });

  test('post-review test failures get a fresh retry budget after a closed review round without prematurely halting on LIMITS.tests', async () => {
    const count = marker('review-round-count');
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'try $dispatch\n' }, unless: NOT_ASKED },
      { say: 'The parser works.', only: NOT_ASKED },
    );
    w.world.agents.Critic.onDispatch = steps(
      { ...verdictOf('changes_needed', [{ text: 'Handle edge case.', severity: 'must', file: 'a.txt', line: 1 }]), nth: { file: count, is: [1] } },
      { ...verdictOf('approve'), nth: { file: count, is: [2] } },
    );
    // Baseline passes, 2 initial build failures + pass, round 1 changes_needed, then 1 post-review test failure + pass, then merged pass
    w.tests.results = [{ code: 0 }, { code: 1, tail: 'early 1\n' }, { code: 1, tail: 'early 2\n' }, { code: 0 }, { code: 1, tail: 'post-review 1\n' }, { code: 0 }];
    await startOn();
    await build();
    await merged();
    assert.deepEqual(questions(), []);
    const failedRuns = events().filter((event) => event.kind === 'test' && !event.data.merged && event.data.exit !== 0);
    assert.equal(failedRuns.length, 3, 'two early failures plus one post-review failure were all retried cleanly');
    assert.equal(triesOf(events()).testsFailed, 1, 'triesOf counts only the single failure since the closed review round');
  });

  test('the review brief is pre-packed: the diff stat, the whole unified diff, the plan\'s acceptance checks and the passing test proof', async () => {
    const page = recordPath(w.repo, SPEC);
    fs.mkdirSync(path.dirname(page), { recursive: true });
    fs.writeFileSync(page, '# Parser\n\n## Outcome\n\nIt parses.\n\n## Acceptance\n\n- [ ] It reads every line (proof: tests | id: lines)\n- [ ] It prints them\n\n## Tasks\n\n- [ ] Write it\n');
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED }, { write: { path: 'c.txt', text: 'brand new\n' }, unless: NOT_ASKED }, { say: 'It reads a file.', only: NOT_ASKED });
    await startOn();
    await build();
    await merged();
    const brief = events().find((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'review')?.data.brief ?? '';
    assert.match(brief, /What changed \(`git diff --stat`\):\n\n```\n a\.txt \| 2 \+-/);
    assert.match(brief, / c\.txt \(new file\)/);
    assert.match(brief, /```diff\ndiff --git a\/a\.txt b\/a\.txt[\s\S]*-original\n\+built\n/);
    assert.match(brief, /\+brand new\n/, 'a new file not yet added is in the diff too');
    assert.doesNotMatch(brief, /cut short/);
    assert.match(brief, /Its acceptance checks:\n- \[ \] It reads every line \(proof: tests \| id: lines\)\n- \[ \] It prints them/);
    assert.doesNotMatch(brief, /Write it/, 'only the acceptance list, not the tasks');
    assert.match(brief, /Open surrounding files only when the diff alone cannot settle a point/);
    assert.match(brief, /they passed \(`[^`]+`/);
  });
});

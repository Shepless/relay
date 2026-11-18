import * as assert from 'assert';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';

import type { TraceEvent } from '../trace/Trace';
import { buildTheaterModel } from '../trace/TheaterModel';
import { formatReviewDigest, reviewSession, type ReviewFinding, type ReviewOptions, type SessionReview } from '../trace/Review';

const REPO = nodePath.resolve(__dirname, '..', '..');

type Row = [string, Record<string, unknown>];

/** Journal lines as the journal writes them, `seq` from 1. */
function eventsOf(list: Row[]): TraceEvent[] {
  const start = Date.parse('2026-11-18T10:00:00Z');
  return list.map(([type, fields], i) => ({ v: 1, t: new Date(start + i * 1000).toISOString(), seq: i + 1, run: 'abc123', type, ...fields }));
}

const findingsOf = (review: SessionReview): ReviewFinding[] => review.runs.flatMap(r => r.findings);
const review = (list: Row[], opts?: ReviewOptions) => findingsOf(reviewSession(eventsOf(list), opts));
const rules = (list: Row[], opts?: ReviewOptions) => review(list, opts).map(f => f.rule).sort();

const R = { runId: 'run-1', chatId: 'chat-1' };
const W = { ...R, wf: 'wf-1' };
/** A stage start joins a run only once one is open (as in the Run Theater): a chat turn opens it. */
const OPEN: Row = ['turn.start', { ...R, sessionId: 's0', agent: 'Lead' }];

/** A two-stage workflow whose first stage ends empty, then the second starts. */
const emptyStage = (end: Record<string, unknown> = {}, after: Row[] = [['wf.stage.start', { ...W, stage: 'build', agent: 'Coder', sessionId: 's2' }]]): Row[] => [
  ['wf.start', { ...W, name: 'feature', sessionId: 's-chat', stages: [{ stage: 'design', agent: 'Architect' }, { stage: 'build', agent: 'Coder' }] }],
  ['wf.stage.start', { ...W, stage: 'design', agent: 'Architect', sessionId: 's1' }],
  ['wf.stage.end', { ...W, stage: 'design', sessionId: 's1', stopReason: 'end_turn', error: false, empty: true, ...end }],
  ...after,
];

/** Architect had a turn, then a hand-off to Architect got a new session. */
const freshSession = (req: Record<string, unknown> = {}, ses: Record<string, unknown> = {}, agent = 'Architect'): Row[] => [
  ['turn.start', { ...R, sessionId: 's1', agent }],
  ['handoff.request', { ...R, handoff: 'h1', caller: 'Coder', callerSession: 's2', callee: 'Architect@codex', parallel: false, taskHash: 't1', ...req }],
  ['handoff.session', { ...R, handoff: 'h1', callee: 'Architect@codex', sessionId: 's3', reused: false, ...ses }],
];

const round = (n: number, checkPassed: boolean | null, criticVerdict: string | null, extra: Record<string, unknown> = {}): Row =>
  ['loop.round', { ...R, parentSession: 's-lead', kind: 'review-loop', round: n, checkPassed, criticVerdict, findingsCount: 0, ...extra }];

/**
 * The design document's incident, as the emitters record it today: Design ran on a read-only
 * agent and was refused, its turn ended cancelled and empty, Build started anyway and handed
 * off to Architect, which got a new session.
 */
const INCIDENT: Row[] = [
  ['wf.start', { ...R, kind: 'workflow', wf: 'wf-x', name: 'feature', sessionId: 's-lead', stages: [{ stage: 'Design', agent: 'Architect', gate: 'auto', loop: null }, { stage: 'Build', agent: 'Coder', gate: 'auto', loop: null }] }],
  ['wf.stage.start', { ...R, kind: 'workflow', wf: 'wf-x', stage: 'Design', round: 1, agent: 'Architect', sessionId: 's-arch', sessionReused: false, promptChars: 40 }],
  ['turn.start', { ...R, kind: 'workflow', wf: 'wf-x', stage: 'Design', round: 1, sessionId: 's-arch', agent: 'Architect', runner: 'claude', promptChars: 40, promptHash: 'p1' }],
  ['perm.ask', { sessionId: 's-arch', toolCallId: 'tc1', kind: 'switch_mode', title: 'ExitPlanMode', locationsCount: 0 }],
  ['perm.decided', { sessionId: 's-arch', toolCallId: 'tc1', outcome: 'cancelled', ms: 2, mechanism: 'read-only' }],
  ['turn.end', { ...R, sessionId: 's-arch', ms: 900, stopReason: 'cancelled', toolCount: 3, changedFilesCount: 0 }],
  ['wf.stage.end', { ...R, kind: 'workflow', wf: 'wf-x', stage: 'Design', round: 1, sessionId: 's-arch', stopReason: 'cancelled', error: false, resultChars: 0, resultHash: 'e', empty: true }],
  ['wf.stage.start', { ...R, kind: 'workflow', wf: 'wf-x', stage: 'Build', round: 1, agent: 'Coder', sessionId: 's-coder', sessionReused: false, promptChars: 50 }],
  ['turn.start', { ...R, kind: 'workflow', wf: 'wf-x', stage: 'Build', round: 1, sessionId: 's-coder', agent: 'Coder', runner: 'claude', promptChars: 50, promptHash: 'p2' }],
  ['handoff.request', { ...R, kind: 'workflow', wf: 'wf-x', stage: 'Build', handoff: 'h-1', caller: 'Coder', callerSession: 's-coder', callee: 'Architect', as: 'Architect', parallel: false, round: 1, taskChars: 30, taskHash: 'task1' }],
  ['handoff.session', { ...R, kind: 'workflow', wf: 'wf-x', stage: 'Build', handoff: 'h-1', callee: 'Architect', as: 'Architect', sessionId: 's-arch2', reused: false, worktree: false, round: 1 }],
  ['turn.start', { ...R, kind: 'handoff', handoff: 'h-1', parentSession: 's-coder', sessionId: 's-arch2', agent: 'Architect' }],
];
/** The incident with a `wf.gate` right after Design's end. */
const withGate = (gate: Record<string, unknown>): Row[] => [...INCIDENT.slice(0, 7), ['wf.gate', { ...R, wf: 'wf-x', stage: 'Design', ...gate }], ...INCIDENT.slice(7)];

suite('Session review: module shape', () => {
  const importsOf = (file: string) => [...fs.readFileSync(nodePath.join(REPO, file), 'utf8').matchAll(/^import\s+(.*?)\s+from\s+'([^']+)';/gms)].map(m => ({ what: m[1], from: m[2] }));

  test('Review.ts imports only ./RunKey and types from ./Trace', () => {
    const imports = importsOf('src/trace/Review.ts');
    assert.deepStrictEqual(imports.map(i => i.from).sort(), ['./RunKey', './Trace']);
    assert.ok(imports.find(i => i.from === './Trace')?.what.startsWith('type '), 'only types from ./Trace');
    assert.ok(!/require\(|import\(/.test(fs.readFileSync(nodePath.join(REPO, 'src/trace/Review.ts'), 'utf8')));
  });

  test('RunKey.ts has type imports only', () => {
    const imports = importsOf('src/trace/RunKey.ts');
    assert.ok(imports.length > 0);
    for (const i of imports) { assert.ok(i.what.startsWith('type '), `${i.from} is a type import`); }
  });

  test('the ESLint network ban covers src/trace/ as a whole', () => {
    assert.ok(fs.readFileSync(nodePath.join(REPO, 'eslint.config.mjs'), 'utf8').includes('"src/trace/**/*.ts"'));
  });

  test('TheaterModel keeps no run-key logic of its own', () => {
    const src = fs.readFileSync(nodePath.join(REPO, 'src/trace/TheaterModel.ts'), 'utf8');
    assert.ok(src.includes('createRunKeyResolver()'));
    assert.ok(!src.includes('chatRun') && !src.includes('sessionRun'));
  });

  test('the Run Theater and the review give one event list the same run ids', () => {
    const events = eventsOf([
      ['turn.start', { chatId: 'chat-a', sessionId: 's-a', agent: 'Lead', kind: 'chat' }],
      ['turn.start', { chatId: 'chat-b', runId: 'run-b', sessionId: 's-b', agent: 'Lead', kind: 'chat' }],
      ['turn.start', { chatId: 'chat-b', sessionId: 's-b2', agent: 'Coder', kind: 'chat' }],
      ['handoff.request', { callerSession: 's-a', handoff: 'h1', caller: 'Lead', callee: 'Coder', parallel: false }],
      ['handoff.session', { handoff: 'h1', callee: 'Coder', sessionId: 's-c', reused: true }],
      ['turn.start', { sessionId: 's-lone', agent: 'Tester', kind: 'task' }],
      ['perm.decided', { sessionId: 's-b2', mechanism: 'chat-auto', outcome: 'allow_once' }],
      ['perm.decided', { sessionId: 's-nobody', mechanism: 'read-only', outcome: 'cancelled' }],
      ['turn.end', { sessionId: 's-lone', stopReason: 'end_turn' }],
    ]);
    const theater = buildTheaterModel(events).runs.map(r => r.id).sort();
    const reviewed = reviewSession(events).runs.map(r => r.id).sort();
    assert.deepStrictEqual(theater, ['chat-a', 'run-b', 'session:s-lone']);
    assert.deepStrictEqual(reviewed, theater);
  });
});

suite('Session review: rules', () => {
  test('empty-stage-passed fires on an empty stage the workflow went on from, not on one with a result', () => {
    const fired = review(emptyStage());
    assert.deepStrictEqual(fired.map(f => f.rule), ['empty-stage-passed']);
    assert.strictEqual(fired[0].severity, 'problem');
    assert.strictEqual(fired[0].class, 'empty stage');
    assert.strictEqual(fired[0].stopReason, 'end_turn');
    assert.strictEqual(fired[0].stage, 'design');
    assert.strictEqual(fired[0].agent, 'Architect');
    assert.deepStrictEqual(fired[0].evidence, [2, 3, 4]);
    assert.deepStrictEqual(rules(emptyStage({ empty: false })), []);
  });

  test('empty-stage-passed: not for an error, a failed or open end, a rerun, a jump back, or a missing `empty`', () => {
    assert.deepStrictEqual(rules(emptyStage({ error: true })), []);
    const ended = (status: string): Row[] => [['wf.end', { ...W, status }]];
    assert.deepStrictEqual(rules(emptyStage({}, ended('failed'))), []);
    assert.deepStrictEqual(rules(emptyStage({}, ended('done'))), ['empty-stage-passed']);
    assert.deepStrictEqual(rules(emptyStage({}, [])), [], 'no later event');
    assert.deepStrictEqual(rules(emptyStage({}, [['wf.stage.start', { ...W, stage: 'design', agent: 'Architect', sessionId: 's1' }]])), [], 'same stage again');
    // (build ends empty, then design, earlier in the stage list, starts: on-fail)
    const back: Row[] = [
      ['wf.start', { ...W, sessionId: 's-chat', stages: [{ stage: 'design' }, { stage: 'build' }] }],
      ['wf.stage.start', { ...W, stage: 'build', agent: 'Coder', sessionId: 's2' }],
      ['wf.stage.end', { ...W, stage: 'build', sessionId: 's2', empty: true }],
      ['wf.stage.start', { ...W, stage: 'design', agent: 'Architect', sessionId: 's1' }],
    ];
    assert.deepStrictEqual(rules(back), []);
    const noEmpty = emptyStage();
    delete noEmpty[2][1].empty;
    assert.deepStrictEqual(rules(noEmpty), []);
  });

  test('empty-stage-passed without its wf.start: any other stage counts as going on', () => {
    assert.deepStrictEqual(rules([OPEN, ...emptyStage().slice(1)]), ['empty-stage-passed']);
  });

  test('fresh-session fires for a new session of an agent that had a turn, compared by base name', () => {
    const fired = review(freshSession({}, {}, 'Architect#2'));
    assert.deepStrictEqual(fired.map(f => f.rule), ['fresh-session']);
    assert.strictEqual(fired[0].class, 'lost context');
    assert.strictEqual(fired[0].handoff, 'h1');
    assert.strictEqual(fired[0].sessionId, 's3');
    assert.deepStrictEqual(fired[0].evidence, [1, 2, 3]);
    assert.deepStrictEqual(rules(freshSession({}, { reused: true })), []);
  });

  test('fresh-session: not for a parallel hand-off, a missing request, or a fallback session', () => {
    assert.deepStrictEqual(rules(freshSession({ parallel: true })), []);
    assert.deepStrictEqual(rules(freshSession().filter(([type]) => type !== 'handoff.request')), []);
    assert.deepStrictEqual(rules(freshSession({}, { fallback: true })), ['fallback-session']);
    assert.deepStrictEqual(rules(freshSession({}, {}, 'Tester')), [], 'another agent had the turn');
  });

  test('fallback-session fires for a fallback session only', () => {
    const list = (fallback: boolean): Row[] => [
      ['handoff.request', { ...R, handoff: 'h1', callerSession: 's2', callee: 'Coder', parallel: false }],
      ['handoff.session', { ...R, handoff: 'h1', callee: 'Coder', sessionId: 's3', reused: false, fallback }],
    ];
    const fired = review(list(true));
    assert.deepStrictEqual(fired.map(f => [f.rule, f.severity, f.agent]), [['fallback-session', 'warning', 'Coder']]);
    assert.deepStrictEqual(rules(list(false)), []);
  });

  test('stage-session-lost fires when an agent of an earlier stage loses its session', () => {
    const list = (sessionReused?: boolean): Row[] => [
      OPEN,
      ['wf.stage.start', { ...W, stage: 'build', agent: 'Coder', sessionId: 's1', sessionReused: false }],
      ['wf.stage.start', { ...W, stage: 'fix', agent: 'Coder#2', sessionId: 's2', ...(sessionReused === undefined ? {} : { sessionReused }) }],
    ];
    const fired = review(list(false));
    assert.deepStrictEqual(fired.map(f => [f.rule, f.stage, f.agent]), [['stage-session-lost', 'fix', 'Coder#2']]);
    assert.deepStrictEqual(rules(list(true)), []);
    assert.deepStrictEqual(rules(list()), [], 'no sessionReused (a review or signoff stage)');
  });

  test('loop-rounds: a problem when the last round was not approved, a warning at the round limit', () => {
    const fired = review([round(1, true, 'changes-needed'), round(2, true, 'changes-needed')]);
    assert.deepStrictEqual(fired.map(f => [f.rule, f.severity, f.counts.rounds]), [['loop-rounds', 'problem', 2]]);
    assert.deepStrictEqual(rules([round(1, true, 'changes-needed'), round(2, true, 'approved')]), []);
    const limit = review([round(1, true, 'changes-needed'), round(2, true, 'changes-needed'), round(3, true, 'approved')]);
    assert.deepStrictEqual(limit.map(f => [f.rule, f.severity]), [['loop-rounds', 'warning']]);
    assert.deepStrictEqual(rules([round(1, true, 'changes-needed'), round(2, true, 'changes-needed'), round(3, true, 'approved')], { maxLoopRounds: 4 }), []);
    assert.deepStrictEqual(rules([round(1, true, 'changes-needed', { kind: 'signoff' })]), [], 'only review loops');
    assert.deepStrictEqual(rules([round(1, false, null)]), ['loop-rounds'], 'last round failed its check');
  });

  test('check-failed-again fires for two failed checks in a row, not when a check passed between', () => {
    const fired = review([round(1, false, null), round(2, false, null), round(3, true, 'approved')]);
    assert.deepStrictEqual(fired.map(f => f.rule).sort(), ['check-failed-again', 'loop-rounds']);
    assert.strictEqual(fired.find(f => f.rule === 'check-failed-again')?.counts.failedChecksInARow, 2);
    assert.deepStrictEqual(rules([round(1, false, null), round(2, true, null), round(3, true, 'approved')]), ['loop-rounds'], 'only round 2 checkPassed differs');
  });

  test('a round with no check ends a row of failed checks; a round number starting again is a new loop', () => {
    assert.deepStrictEqual(rules([round(1, false, null), round(2, null, 'changes-needed'), round(3, false, null)]), ['loop-rounds']);
    const two = review([round(1, true, 'changes-needed'), round(2, true, 'changes-needed'), round(1, true, 'changes-needed'), round(2, true, 'changes-needed')]);
    assert.deepStrictEqual(two.map(f => [f.rule, f.evidence]), [['loop-rounds', [1, 2]], ['loop-rounds', [3, 4]]]);
  });

  test('repeated-task fires for the same task to the same agent from the same caller, without copying the hash', () => {
    const list = (second: string): Row[] => [
      ['handoff.request', { ...R, handoff: 'h1', callerSession: 's1', callee: 'Coder', parallel: false, taskHash: 'HASHAAA1' }],
      ['handoff.request', { ...R, handoff: 'h2', callerSession: 's1', callee: 'Coder#2', parallel: false, taskHash: second }],
    ];
    const r = reviewSession(eventsOf(list('HASHAAA1')));
    assert.deepStrictEqual(findingsOf(r).map(f => [f.rule, f.agent, f.counts.times]), [['repeated-task', 'Coder', 2]]);
    assert.ok(!JSON.stringify(r).includes('HASHAAA1'));
    assert.deepStrictEqual(rules(list('HASHAAA2')), []);
  });

  test('stage-rerun counts stage starts, not their round field', () => {
    const start = (stage: string, extra: Record<string, unknown> = {}): Row => ['wf.stage.start', { ...W, stage, agent: 'Coder', ...extra }];
    const fired = review([OPEN, start('build'), start('build'), start('build')]);
    assert.deepStrictEqual(fired.map(f => [f.rule, f.counts.starts]), [['stage-rerun', 3]]);
    assert.deepStrictEqual(rules([OPEN, start('build'), start('build'), start('test')]), []);
    assert.deepStrictEqual(rules([OPEN, start('build', { round: 5 }), start('build', { round: 5 })]), []);
    assert.deepStrictEqual(rules([OPEN, start('build'), start('build')], { maxStageRounds: 2 }), ['stage-rerun']);
    assert.deepStrictEqual(rules([start('build'), start('build'), start('build')]), [], 'no run open: the starts are skipped');
  });
});

suite('Session review: the incident', () => {
  test('one empty-stage-passed problem (cancelled, one read-only refusal) and one fresh-session, nothing else', () => {
    const found = review(INCIDENT);
    assert.deepStrictEqual(found.map(f => f.rule).sort(), ['empty-stage-passed', 'fresh-session']);
    const empty = found.find(f => f.rule === 'empty-stage-passed');
    assert.strictEqual(empty?.severity, 'problem');
    assert.strictEqual(empty?.stopReason, 'cancelled');
    assert.strictEqual(empty?.counts.readOnlyRefusals, 1);
    assert.strictEqual(empty?.by, undefined);
    assert.strictEqual(found.find(f => f.rule === 'fresh-session')?.agent, 'Architect');
  });

  test('a wf.gate the user passed makes it a warning; a refusing gate gives no finding', () => {
    const user = review(withGate({ passed: true, by: 'user' })).find(f => f.rule === 'empty-stage-passed');
    assert.strictEqual(user?.severity, 'warning');
    assert.strictEqual(user?.by, 'user');
    assert.deepStrictEqual(review(withGate({ passed: false, by: 'user' })).map(f => f.rule), ['fresh-session']);
    const byGate = review(withGate({ passed: true, by: 'gate' })).find(f => f.rule === 'empty-stage-passed');
    assert.strictEqual(byGate?.severity, 'problem');
    assert.strictEqual(byGate?.by, 'gate');
  });

  test('the last gate before the next stage decides; a gate for another stage does not count', () => {
    const last = [...INCIDENT.slice(0, 7), ['wf.gate', { wf: 'wf-x', stage: 'Design', passed: false }] as Row, ['wf.gate', { wf: 'wf-x', stage: 'Design', passed: true, by: 'user' }] as Row, ...INCIDENT.slice(7)];
    assert.strictEqual(review(last).find(f => f.rule === 'empty-stage-passed')?.severity, 'warning');
    assert.strictEqual(review(withGate({ stage: 'Build', passed: false })).find(f => f.rule === 'empty-stage-passed')?.severity, 'problem');
  });
});

suite('Session review: untrusted text', () => {
  test('a marker in a title, an unknown field, a bad stage name, a bad session id or a stop reason is never copied', () => {
    const M = 'ZQMARK';
    const list: Row[] = [
      ['wf.start', { ...W, sessionId: 's-chat', name: `${M} name` }],
      ['wf.stage.start', { ...W, stage: `${M}<b>`, agent: 'Architect', sessionId: `${M}/../x`, secret: M }],
      ['perm.ask', { sessionId: `${M}/../x`, toolCallId: 't', title: `${M} rm -rf`, kind: 'execute' }],
      ['perm.decided', { sessionId: `${M}/../x`, toolCallId: 't', outcome: 'cancelled', mechanism: 'read-only', note: M }],
      ['wf.stage.end', { ...W, stage: `${M}<b>`, sessionId: `${M}/../x`, stopReason: `${M} stop`, empty: true, [M]: M }],
      ['wf.stage.start', { ...W, stage: 'build', agent: 'Coder', sessionId: 's2' }],
    ];
    const r = reviewSession(eventsOf(list));
    const digest = formatReviewDigest(r);
    const f = findingsOf(r);
    assert.deepStrictEqual(f.map(x => x.rule), ['empty-stage-passed']);
    assert.strictEqual(f[0].stage, '?');
    assert.strictEqual(f[0].sessionId, '?');
    assert.strictEqual(f[0].stopReason, 'other');
    assert.strictEqual(f[0].counts.readOnlyRefusals, 1);
    assert.ok(!JSON.stringify(r).includes(M), JSON.stringify(r));
    assert.ok(!digest.includes(M), digest);
  });
});

suite('Session review: never throws', () => {
  test('junk entries give the same findings and are counted in skipped; unread types are not', () => {
    const clean = eventsOf(INCIDENT);
    const thrower = new Proxy({}, { get() { throw new Error('boom'); } });
    const junk: unknown[] = [
      null, 42, { seq: 3 }, { type: 'turn.start', seq: 'x' }, thrower,
      { v: 1, type: 'wf.stage.end', seq: 90, wf: 7, stage: 'Design', empty: true },
      { v: 1, type: 'loop.round', seq: 91, ...R, kind: 'review-loop', round: 'two' },
      { v: 1, type: 'handoff.session', seq: 92, ...R, handoff: 42, fallback: true },
      { v: 1, type: 'loop.round', seq: 93, ...R, kind: 'review-loop', round: 1, checkPassed: 'no', criticVerdict: 'changes-needed' },
      { v: 1, type: 'loop.round', seq: 94, ...R, kind: 'review-loop', round: 2, checkPassed: false, criticVerdict: 7 },
      // (a field the rules read, present with the wrong type: dropped and counted, not read as absent)
      { v: 1, type: 'wf.stage.end', seq: 97, ...R, wf: 'wf-x', stage: 'Design', sessionId: 's-arch', empty: 'yes' },
      { v: 1, type: 'handoff.session', seq: 98, ...R, handoff: 'h-1', callee: 'Architect', sessionId: 's-arch3', reused: false, fallback: 'yes' },
      { v: 1, type: 'handoff.request', seq: 99, ...R, handoff: 'h-2', callerSession: 's-coder', callee: 'Architect', parallel: 'no', taskHash: 'task1' },
      { v: 1, type: 'wf.stage.start', seq: 100, ...R, wf: 'wf-x', stage: 'Design', agent: 'Architect', sessionId: 's-arch4', sessionReused: 0 },
      { v: 1, type: 'wf.gate', seq: 101, ...R, wf: 'wf-x', stage: 'Design', passed: true, by: 5 },
      { v: 1, type: 'wf.end', seq: 102, ...R, wf: 'wf-y', status: 1 },
      // (a seq or round that is not a non-negative safe integer is a wrong type)
      { v: 1, type: 'turn.start', seq: 1.5, ...R, sessionId: 's-x', agent: 'Architect' },
      { v: 1, type: 'turn.start', seq: -2, ...R, sessionId: 's-x', agent: 'Architect' },
      { v: 1, type: 'loop.round', seq: 103, ...R, kind: 'review-loop', round: 2.5, checkPassed: false, criticVerdict: null },
    ];
    const ignored: unknown[] = [{ v: 1, type: 'route.pick', seq: 95 }, { v: 1, type: 'turn.end', seq: 96, sessionId: 's-arch' }];
    const mixed: unknown[] = [junk[0], clean[0], junk[1], ignored[0], ...clean.slice(1, 6), junk[2], junk[3], junk[4], clean[6], junk[10], junk[14], junk[5], ...clean.slice(7, 10), junk[6], ignored[1], junk[7], junk[8], junk[9], junk[11], junk[12], junk[13], ...clean.slice(10), junk[15], junk[16], junk[17], junk[18]];
    const a = reviewSession(clean);
    const b = reviewSession(mixed);
    assert.strictEqual(a.skipped, 0);
    assert.strictEqual(b.skipped, junk.length);
    assert.strictEqual(b.skipped, 19);
    assert.deepStrictEqual(findingsOf(b), findingsOf(a));
    assert.doesNotThrow(() => reviewSession(undefined as unknown as unknown[]));
    assert.doesNotThrow(() => reviewSession(clean, null as unknown as ReviewOptions));
    assert.deepStrictEqual(findingsOf(reviewSession(clean, { maxLoopRounds: Number.NaN })), findingsOf(a));
  });
});

suite('Session review: the digest', () => {
  const long = (c: string, n: number) => c.repeat(n);

  test('100 findings with long names: at most 40 lines, under 8,000 characters, the rest counted', () => {
    const list: Row[] = [];
    for (let i = 0; i < 100; i++) {
      const callee = `${long('A', 60)}${String(i).padStart(4, '0')}`;
      const handoff = `${long('h', 76)}${String(i).padStart(4, '0')}`;
      list.push(['handoff.session', { runId: long('r', 80), sessionId: `${long('s', 76)}${String(i).padStart(4, '0')}`, handoff, callee, reused: false, fallback: true }]);
    }
    // (handoff.session joins a run only once it is known: a turn opens it)
    list.unshift(['turn.start', { runId: long('r', 80), sessionId: 's0', agent: 'Lead' }]);
    const r = reviewSession(eventsOf(list));
    assert.strictEqual(findingsOf(r).length, 100);
    const digest = formatReviewDigest(r);
    const lines = digest.split('\n');
    const findingLines = lines.filter(l => l.startsWith('- '));
    assert.ok(findingLines.length <= 40 && findingLines.length > 0, `${findingLines.length} lines`);
    assert.ok(digest.length < 8000, `${digest.length} chars`);
    assert.strictEqual(lines.at(-1), `${100 - findingLines.length} more findings not shown.`);
  });

  test('short lines stop at 40', () => {
    const list: Row[] = [['turn.start', { ...R, sessionId: 's0', agent: 'Lead' }]];
    for (let i = 0; i < 100; i++) { list.push(['handoff.session', { ...R, handoff: `h${i}`, callee: 'Coder', fallback: true }]); }
    const lines = formatReviewDigest(reviewSession(eventsOf(list))).split('\n');
    assert.strictEqual(lines.filter(l => l.startsWith('- ')).length, 40);
    assert.strictEqual(lines.at(-1), '60 more findings not shown.');
  });

  test('a finding with 50 evidence events shows 8 seq numbers and how many more', () => {
    const list: Row[] = [OPEN, ...Array.from({ length: 50 }, (): Row => ['wf.stage.start', { ...W, stage: 'build', agent: 'Coder' }])];
    const digest = formatReviewDigest(reviewSession(eventsOf(list)));
    assert.ok(digest.includes('events 2, 3, 4, 5, 6, 7, 8, 9 and 42 more'), digest);
  });

  test('problems come before warnings, then by first evidence', () => {
    const list: Row[] = [
      ['turn.start', { ...R, sessionId: 's0', agent: 'Lead' }],
      ['handoff.session', { ...R, handoff: 'h-early', callee: 'Coder', fallback: true }],
      ...emptyStage(),
    ];
    const lines = formatReviewDigest(reviewSession(eventsOf(list))).split('\n').filter(l => l.startsWith('- '));
    assert.ok(lines[0].startsWith('- problem `empty-stage-passed`'), lines[0]);
    assert.ok(lines[1].startsWith('- warning `fallback-session`'), lines[1]);
  });

  test('no findings: one line', () => {
    const digest = formatReviewDigest(reviewSession(eventsOf([['turn.start', { ...R, sessionId: 's0', agent: 'Lead' }]])));
    assert.ok(!digest.includes('\n'));
    assert.ok(digest.length > 0);
  });
});

suite('Session review: a long journal', () => {
  test('30,000 events of every rule are reviewed in well under 3 s', function () {
    this.timeout(10000);
    const rows: Row[] = [];
    for (let b = 0; rows.length < 30000; b++) {
      const run = { runId: `run-${b % 20}` };
      const wf = { ...run, wf: `wf-${b}` };
      rows.push(
        ['wf.start', { ...wf, sessionId: 'lead', stages: [{ stage: 'A' }, { stage: 'B' }] }],
        ['wf.stage.start', { ...wf, stage: 'A', agent: 'Architect', sessionId: `a${b}` }],
        ['perm.decided', { sessionId: `a${b}`, mechanism: 'read-only' }],
        ['wf.stage.end', { ...wf, stage: 'A', sessionId: `a${b}`, empty: true, stopReason: 'cancelled' }],
        ['wf.gate', { ...wf, stage: 'A', passed: true, by: b % 2 ? 'user' : 'gate' }],
        ['wf.stage.start', { ...wf, stage: 'B', agent: 'Architect#2', sessionId: `b${b}`, sessionReused: false }],
        ['wf.stage.start', { ...wf, stage: 'B', agent: 'Architect#2', sessionId: `b${b}`, sessionReused: true }],
        ['wf.stage.start', { ...wf, stage: 'B', agent: 'Architect#2', sessionId: `b${b}`, sessionReused: true }],
        ['turn.start', { ...run, sessionId: `t${b}`, agent: 'Coder' }],
        ['handoff.request', { ...wf, stage: 'B', handoff: `h${b}`, callerSession: 'lead', callee: 'Coder', parallel: false, taskHash: 'same' }],
        ['handoff.session', { ...run, handoff: `h${b}`, callee: 'Coder', sessionId: `c${b}`, reused: false, fallback: b % 3 === 0 }],
        ['loop.round', { ...run, parentSession: `p${b}`, kind: 'review-loop', round: 1, checkPassed: false, criticVerdict: 'changes-needed' }],
        ['loop.round', { ...run, parentSession: `p${b}`, kind: 'review-loop', round: 2, checkPassed: false, criticVerdict: 'changes-needed' }],
        ['loop.round', { ...run, parentSession: `p${b}`, kind: 'review-loop', round: 3, checkPassed: false, criticVerdict: 'changes-needed' }],
        ['wf.end', { ...wf, status: 'done' }],
      );
    }
    const events = eventsOf(rows);
    const started = Date.now();
    const r = reviewSession(events);
    const digest = formatReviewDigest(r);
    const ms = Date.now() - started;
    console.log(`      (session review of ${events.length} events: ${ms} ms)`);
    assert.ok(ms < 3000, `${ms} ms`);
    assert.strictEqual(r.skipped, 0);
    assert.deepStrictEqual([...new Set(findingsOf(r).map(f => f.rule))].sort(), [
      'check-failed-again', 'empty-stage-passed', 'fallback-session', 'fresh-session', 'loop-rounds', 'repeated-task', 'stage-rerun', 'stage-session-lost',
    ]);
    assert.ok(digest.length < 8000);
  });
});

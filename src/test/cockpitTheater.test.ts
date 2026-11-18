import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import * as vm from 'node:vm';
import * as vscode from 'vscode';

import { TraceJournal, type TraceEvent } from '../trace/Trace';
import { buildTheaterModel, listTraceFiles, parseTraceJsonl, resolveTraceFile } from '../trace/TheaterModel';
import { boardPathInRelay, boardSummary, roadmapBoardModel, type BoardMilestone, type BoardModel, type BoardSlice } from '../roadmap/BoardModel';
import { GROUP_PAD, MILESTONE_SIZE, SLICE_SIZE, buildPlanFlowGraph, defaultExpandedMilestones, milestoneNodeId, sliceNodeId, type SliceFlowNode } from '../roadmap/FlowGraph';
import { loadWorkspaceRoadmap } from '../roadmap/Roadmap';
import { COCKPIT_TABS, CockpitPanel, LEGACY_FOCUS_TABS, TAB_LABEL, TAB_PANE, cockpitHtml, isCockpitTab, resolveCockpitTab, toggleTeamAction } from '../team/CockpitPanel';
import { webviewHtml } from '../ui/WebviewHtml';

const REPO = nodePath.resolve(__dirname, '..', '..');
const tmp = (p: string) => fs.mkdtempSync(nodePath.join(os.tmpdir(), p));

/** A journal line as the journal writes it. */
function eventsOf(list: Array<[string, Record<string, unknown>]>): TraceEvent[] {
  const start = Date.parse('2026-11-18T10:00:00Z');
  return list.map(([type, fields], i) => ({ v: 1, t: new Date(start + i * 1000).toISOString(), seq: i + 1, run: 'abc123', type, ...fields }));
}

/** A chat run: Lead fans out to two parallel hand-offs, Coder consults Architect, two review rounds, a steering note, a workflow stage. */
const RUN = { runId: 'run-1', chatId: 'chat-1' };
const SCRIPT: Array<[string, Record<string, unknown>]> = [
  ['trace.open', { version: 'x' }],
  ['turn.start', { ...RUN, kind: 'chat', sessionId: 's-lead', agent: 'Lead', promptChars: 12, promptHash: 'h' }],
  ['wf.start', { ...RUN, kind: 'workflow', wf: 'wf-1', name: 'feature', stages: [{ stage: 'build', agent: 'Coder', gate: 'auto', loop: 'review' }, { stage: 'ship', agent: 'Lead', gate: 'user', loop: null }] }],
  ['wf.stage.start', { ...RUN, wf: 'wf-1', stage: 'build', agent: 'Coder', loop: 'review' }],
  ['handoff.request', { ...RUN, handoff: 'h1', caller: 'Lead', callerSession: 's-lead', callee: 'Coder', as: 'Coder', parallel: true, round: 1 }],
  ['handoff.request', { ...RUN, handoff: 'h2', caller: 'Lead', callerSession: 's-lead', callee: 'Tester', as: 'Tester#2', parallel: true, round: 1 }],
  ['handoff.session', { ...RUN, handoff: 'h1', callee: 'Coder', as: 'Coder', sessionId: 's-coder', reused: false, worktree: true }],
  ['handoff.session', { ...RUN, handoff: 'h2', callee: 'Tester', as: 'Tester#2', sessionId: 's-tester', reused: false, worktree: true }],
  ['turn.start', { ...RUN, kind: 'handoff', handoff: 'h1', parentSession: 's-lead', sessionId: 's-coder', agent: 'Coder' }],
  ['consult.request', { ...RUN, kind: 'consult', parentSession: 's-coder', caller: 'Coder', callee: 'Architect', sessionId: 's-arch', forked: true, questionChars: 9 }],
  ['turn.start', { ...RUN, kind: 'consult', sessionId: 's-arch', agent: 'Architect' }],
  ['turn.end', { ...RUN, sessionId: 's-arch', ms: 900, stopReason: 'end_turn', toolCount: 0, changedFilesCount: 0 }],
  ['consult.result', { ...RUN, callee: 'Architect', sessionId: 's-arch', ok: true, edits: 0 }],
  ['perm.ask', { sessionId: 's-coder', toolCallId: 't1', kind: 'edit', title: 'Edit src/a.ts' }],
  ['perm.decided', { sessionId: 's-coder', toolCallId: 't1', outcome: 'allow_once', ms: 40, mechanism: 'native' }],
  ['loop.round', { ...RUN, kind: 'review-loop', round: 1, checkPassed: false, criticVerdict: 'changes-needed', findingsCount: 2 }],
  ['steer', { mode: 'nudge', target: 'chat', chatId: 'chat-1', chars: 20, hash: 'x' }],
  ['steer.delivered', { at: 'loop-round', notes: 1, chatId: 'chat-1', chars: 40, hash: 'y' }],
  ['loop.round', { ...RUN, kind: 'review-loop', round: 2, checkPassed: true, criticVerdict: 'approved', findingsCount: 0 }],
  ['turn.end', { ...RUN, sessionId: 's-coder', ms: 5000, stopReason: 'end_turn', toolCount: 7, changedFilesCount: 3 }],
  ['handoff.result', { ...RUN, handoff: 'h1', callee: 'Coder', sessionId: 's-coder', ok: true, status: 'done', files: 3, laneViolations: 0 }],
  ['handoff.result', { ...RUN, handoff: 'h2', callee: 'Tester', sessionId: 's-tester', ok: false, status: 'failed', files: 0, laneViolations: 1 }],
  ['wf.stage.end', { ...RUN, wf: 'wf-1', stage: 'build', loop: 'review', approved: true, rounds: 2 }],
  ['some.future.type', { ...RUN, whatever: 1 }],
];

/** A slice as the board model gives it. */
function slice(specFile: string, status: string, depends: string[] = [], blockedOn: string[] = []): BoardSlice {
  return {
    specPath: `.relay/milestones/v1/${specFile}`, specFile, title: specFile.replace(/\.md$/, ''), status, checked: false,
    unblocked: !blockedOn.length, depends, blockedOn, lanes: [], acceptance: { done: 0, total: 0 },
  };
}

function milestone(id: string, status: string, slices: BoardSlice[] = []): BoardMilestone {
  const done = slices.filter(s => s.status === 'verified' || s.status === 'shipped').length;
  return {
    id, title: `Milestone ${id}`, status, summary: ['scope'], roadmapPath: slices.length ? `.relay/milestones/${id}/roadmap.md` : undefined,
    total: slices.length, done, progressPct: slices.length ? Math.round(done / slices.length * 100) : 0,
    canZoom: slices.length > 0, canPlan: !slices.length, building: slices.filter(s => s.status === 'building').length, slices,
  };
}

/** v1 (active): a shipped, b (on a, building), c (on a, unblocked), d (on b, blocked); v2 scoped, v3 horizon. */
function flowBoard(): BoardModel {
  const v1 = milestone('v1', 'active', [
    slice('01-a.md', 'shipped'),
    slice('02-b.md', 'building', ['01-a.md']),
    slice('03-c.md', 'agreed', ['01-a.md']),
    slice('04-d.md', 'draft', ['02-b.md', '03-c.md'], ['02-b.md', '03-c.md']),
  ]);
  return {
    title: 'Demo', hasProject: true, projectPath: '.relay/roadmap.md', milestones: [v1, milestone('v2', 'scoped'), milestone('v3', 'horizon')],
    total: 4, done: 1, progressPct: 25, building: 1, errors: [],
  };
}

suite('Cockpit, Run Theater and Roadmap Board', () => {
  test('theater model: a live chat with parallel hand-offs, a consult, review rounds, steering and a workflow stage', () => {
    const m = buildTheaterModel(eventsOf(SCRIPT));
    assert.strictEqual(m.runs.length, 1);
    const run = m.runs[0];
    assert.strictEqual(run.id, 'run-1');
    assert.strictEqual(run.chatId, 'chat-1');
    assert.strictEqual(run.active, true, 'Lead\'s turn has not ended');
    assert.strictEqual(run.label, 'Lead · chat');
    assert.strictEqual(run.turns.length, 1, 'hand-off turns sit in their lanes');
    const lead = run.turns[0];
    assert.strictEqual(lead.status, 'running');
    assert.deepStrictEqual(lead.lanes.map(l => [l.callee, l.as, l.parallel, l.status, l.files]), [
      ['Coder', 'Coder', true, 'done', 3], ['Tester', 'Tester#2', true, 'failed', 0],
    ]);
    assert.strictEqual(lead.lanes[1].laneViolations, 1);
    const coder = lead.lanes[0].turns[0];
    assert.strictEqual(coder.agent, 'Coder');
    assert.strictEqual(coder.status, 'done');
    assert.strictEqual(coder.toolCount, 7);
    assert.deepStrictEqual(coder.perms.map(p => [p.title, p.outcome]), [['Edit src/a.ts', 'allow_once']]);
    const consult = coder.lanes.find(l => l.kind === 'consult');
    assert.ok(consult, 'the consult is a lane under the Coder turn');
    assert.strictEqual(consult.callee, 'Architect');
    assert.strictEqual(consult.forked, true);
    assert.strictEqual(consult.status, 'done');
    assert.strictEqual(consult.turns[0]?.agent, 'Architect');
    assert.deepStrictEqual(run.rounds.map(r => [r.round, r.checkPassed, r.verdict, r.findings]), [[1, false, 'changes-needed', 2], [2, true, 'approved', 0]]);
    assert.deepStrictEqual(run.steers.map(s => [s.mode, s.delivered]), [['nudge', 'loop-round']]);
    assert.deepStrictEqual(run.perms, { asked: 1, pending: 0 });
    const wf = run.workflows[0];
    assert.strictEqual(wf.name, 'feature');
    assert.deepStrictEqual(wf.stages.map(s => [s.stage, s.status, s.rounds]), [['build', 'done', 2], ['ship', 'todo', undefined]]);
    assert.ok(run.timeline.some(t => t.type === 'steer'), 'the timeline has the steering note');
    assert.ok(!run.timeline.some(t => t.type === 'some.future.type'), 'unknown types are skipped');
    // No text in the model: only structure (the journal holds none, and the model adds none)
    assert.ok(!JSON.stringify(m).includes('hash'), 'fingerprints stay in the journal');
  });

  test('theater model: a hand-off still running keeps its run active; the end of everything settles it', () => {
    const open = buildTheaterModel(eventsOf(SCRIPT.slice(0, 9)));
    assert.strictEqual(open.runs[0].turns[0].lanes[0].status, 'running');
    const done = buildTheaterModel(eventsOf([...SCRIPT, ['turn.end', { ...RUN, sessionId: 's-lead', ms: 9000, stopReason: 'end_turn' }], ['wf.end', { ...RUN, wf: 'wf-1', name: 'feature', status: 'done', ms: 9000 }]]));
    assert.strictEqual(done.runs[0].active, false);
    assert.strictEqual(done.runs[0].workflows[0].status, 'done');
  });

  test('theater model: review-loop and sign-off turns nest in lanes under the caller\'s turn, by parentSession', () => {
    const LOOP = { ...RUN, parentSession: 's-lead' };
    const script: Array<[string, Record<string, unknown>]> = [
      ['turn.start', { ...RUN, kind: 'chat', sessionId: 's-lead', agent: 'Lead' }],
      // Round 1: the generator, then two critics side by side
      ['turn.start', { ...LOOP, kind: 'review-loop', round: 1, sessionId: 's-gen', agent: 'Coder' }],
      ['handoff.request', { ...RUN, handoff: 'h9', caller: 'Coder', callerSession: 's-gen', callee: 'Tester', as: 'Tester', round: 1 }],
      ['handoff.session', { ...RUN, handoff: 'h9', callee: 'Tester', as: 'Tester', sessionId: 's-test' }],
      ['turn.start', { ...RUN, kind: 'handoff', handoff: 'h9', parentSession: 's-gen', sessionId: 's-test', agent: 'Tester' }],
      ['turn.end', { ...RUN, sessionId: 's-test', stopReason: 'end_turn', changedFilesCount: 1 }],
      ['handoff.result', { ...RUN, handoff: 'h9', callee: 'Tester', sessionId: 's-test', ok: true, status: 'done', files: 1 }],
      ['turn.end', { ...RUN, sessionId: 's-gen', stopReason: 'end_turn', changedFilesCount: 2 }],
      ['turn.start', { ...LOOP, kind: 'review-loop', round: 1, sessionId: 's-crit1', agent: 'Reviewer' }],
      ['turn.start', { ...LOOP, kind: 'review-loop', round: 1, sessionId: 's-crit2', agent: 'Security' }],
      ['turn.end', { ...RUN, sessionId: 's-crit1', stopReason: 'end_turn' }],
      ['turn.end', { ...RUN, sessionId: 's-crit2', stopReason: 'end_turn' }],
      // Round 2 reuses the generator's session: its lane reopens
      ['turn.start', { ...LOOP, kind: 'review-loop', round: 2, sessionId: 's-gen', agent: 'Coder' }],
      ['turn.start', { ...LOOP, kind: 'signoff', round: 1, sessionId: 's-sign', agent: 'Architect' }],
    ];
    const m = buildTheaterModel(eventsOf(script));
    const run = m.runs[0];
    assert.strictEqual(run.turns.length, 1, 'only Lead\'s turn is top-level');
    const lead = run.turns[0];
    assert.deepStrictEqual(lead.lanes.map(l => [l.kind, l.callee, l.derived, l.status, l.turns.length]), [
      ['review-loop', 'Coder', true, 'running', 2],
      ['review-loop', 'Reviewer', true, 'done', 1],
      ['review-loop', 'Security', true, 'done', 1],
      ['signoff', 'Architect', true, 'running', 1],
    ]);
    const gen = lead.lanes[0];
    assert.strictEqual(gen.round, 2, 'the reopened lane shows the latest round');
    assert.strictEqual(gen.endedAt, undefined);
    const coderTurn = gen.turns[0];
    assert.deepStrictEqual(coderTurn.lanes.map(l => [l.kind, l.callee, l.status]), [['handoff', 'Tester', 'done']], 'the loop Coder\'s hand-off sits under Coder\'s turn');
    // Lane status follows its turns once they end
    const ended = buildTheaterModel(eventsOf([...script, ['turn.end', { ...RUN, sessionId: 's-gen', stopReason: 'end_turn', changedFilesCount: 1 }]]));
    const genEnded = ended.runs[0].turns[0].lanes[0];
    assert.deepStrictEqual([genEnded.status, genEnded.files], ['done', 3]);
    // Replay: what was open is cut off
    const past = buildTheaterModel(eventsOf(script), { live: false });
    assert.deepStrictEqual(past.runs[0].turns[0].lanes.map(l => l.status), ['cut-off', 'done', 'done', 'cut-off']);
    // Focus by a child's session id finds the run
    assert.strictEqual(buildTheaterModel(eventsOf(script), { runId: 's-crit2' }).runs[0]?.id, 'run-1');
  });

  test('theater model: an @relay run without ledger or chat ids is one run: delegated events join the caller\'s run', () => {
    const m = buildTheaterModel(eventsOf([
      ['turn.start', { kind: 'chat', sessionId: 's-lead', agent: 'Lead' }],
      ['handoff.request', { handoff: 'h1', caller: 'Lead', callerSession: 's-lead', callee: 'Coder', as: 'Coder', round: 1 }],
      ['handoff.session', { handoff: 'h1', callee: 'Coder', as: 'Coder', sessionId: 's-coder' }],
      ['turn.start', { kind: 'handoff', handoff: 'h1', parentSession: 's-lead', sessionId: 's-coder', agent: 'Coder' }],
      ['turn.end', { sessionId: 's-coder', stopReason: 'end_turn' }],
      ['handoff.result', { handoff: 'h1', callee: 'Coder', sessionId: 's-coder', ok: true, status: 'done', files: 0 }],
      ['turn.start', { kind: 'review-loop', parentSession: 's-lead', round: 1, sessionId: 's-gen', agent: 'Coder' }],
      ['consult.request', { kind: 'consult', parentSession: 's-lead', caller: 'Lead', callee: 'Architect', sessionId: 's-arch' }],
      ['turn.start', { kind: 'consult', parentSession: 's-lead', sessionId: 's-arch', agent: 'Architect' }],
    ]));
    assert.strictEqual(m.runs.length, 1, 'no phantom run per child session');
    const lead = m.runs[0].turns[0];
    assert.strictEqual(m.runs[0].turns.length, 1);
    assert.deepStrictEqual(lead.lanes.map(l => [l.kind, l.callee, l.sessionId, l.turns.length]), [
      ['handoff', 'Coder', 's-coder', 1], ['review-loop', 'Coder', 's-gen', 1], ['consult', 'Architect', 's-arch', 1],
    ]);
  });

  test('theater model: a turn whose parent has no open turn (a workflow stage) stays at the run level', () => {
    const m = buildTheaterModel(eventsOf([
      ['wf.start', { ...RUN, kind: 'workflow', wf: 'wf-2', name: 'feature', sessionId: 's-chat', parentSession: 's-chat', stages: [] }],
      ['turn.start', { ...RUN, kind: 'workflow', wf: 'wf-2', stage: 'design', parentSession: 's-chat', sessionId: 's-arch', agent: 'Architect' }],
      ['turn.start', { ...RUN, kind: 'review-loop', parentSession: 's-chat', round: 1, sessionId: 's-gen', agent: 'Coder' }],
    ]));
    assert.deepStrictEqual(m.runs[0].turns.map(t => t.agent), ['Architect', 'Coder']);
  });

  test('past journal replay: malformed lines skipped, unfinished work cut off, a run picked by id', () => {
    const lines = eventsOf(SCRIPT.slice(0, 9)).map(e => JSON.stringify(e));
    const text = ['not json', '{"v":2,"t":"x","seq":1,"run":"r","type":"turn.start"}', '[1,2]', '', ...lines, '{"v":1,"t":"2026","seq":"7","run":"r","type":"x"}'].join('\n');
    const parsed = parseTraceJsonl(text);
    assert.strictEqual(parsed.events.length, lines.length);
    assert.strictEqual(parsed.skipped, 4);
    const m = buildTheaterModel(parsed.events, { live: false, skipped: parsed.skipped });
    assert.strictEqual(m.live, false);
    assert.strictEqual(m.skipped, 4);
    const run = m.runs[0];
    assert.strictEqual(run.active, false);
    assert.strictEqual(run.turns[0].status, 'cut-off');
    assert.strictEqual(run.turns[0].lanes[0].status, 'cut-off');
    assert.strictEqual(run.workflows[0].status, 'cut-off');
    assert.strictEqual(buildTheaterModel(parsed.events, { runId: 'chat-1' }).runs.length, 1);
    assert.strictEqual(buildTheaterModel(parsed.events, { runId: 'nope' }).runs.length, 0);
  });

  test('journal files: the theater lists and replays what TraceJournal wrote, and opens nothing else', async () => {
    const dir = tmp('relay-theater-');
    const journal = new TraceJournal(dir, { flushMs: 5 });
    try {
      for (const [type, fields] of SCRIPT.slice(1, 9)) { journal.emit(type, fields); }
      await journal.flush();
      const files = listTraceFiles(dir);
      assert.strictEqual(files.length, 1);
      assert.strictEqual(files[0].path, journal.currentFile);
      const replay = buildTheaterModel(parseTraceJsonl(fs.readFileSync(files[0].path, 'utf8')).events, { live: false });
      const live = buildTheaterModel(journal.recent());
      assert.strictEqual(replay.runs[0].turns[0].lanes.length, live.runs[0].turns[0].lanes.length);
      assert.strictEqual(resolveTraceFile(dir, files[0].name), files[0].path);
      fs.writeFileSync(nodePath.join(dir, 'notes.txt'), 'x');
      assert.strictEqual(resolveTraceFile(dir, 'notes.txt'), undefined, 'only journal names');
      assert.strictEqual(resolveTraceFile(dir, `../${files[0].name}`), files[0].path, 'a name is taken from the journal folder, never a path outside it');
      assert.strictEqual(resolveTraceFile(dir, nodePath.join(os.tmpdir(), files[0].name)), undefined, 'an absolute path elsewhere is refused');
      // Live: a listener sees each event as it is emitted (what the theater redraws from)
      const seen: string[] = [];
      const sub = journal.onEvent(e => seen.push(e.type));
      journal.emit('turn.end', { ...RUN, sessionId: 's-lead' });
      sub.dispose();
      assert.deepStrictEqual(seen, ['turn.end']);
    } finally {
      journal.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('roadmap board model: milestones, zoomable slices, dependencies, acceptance, receipts; paths stay in .relay', () => {
    const root = tmp('relay-board-');
    const w = (rel: string, text: string) => { const p = nodePath.join(root, rel); fs.mkdirSync(nodePath.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
    w('.relay/roadmap.md', '---\ntitle: Demo\nupdated: 2026-11-18\n---\n\n## v1: Now\n\n- status: active\n- sub-roadmap: .relay/milestones/v1/roadmap.md\n- The work.\n\n## v2: Next\n\n- status: scoped\n- Later.\n');
    w('.relay/milestones/v1/roadmap.md', '---\ntitle: V1\nmilestone: v1\nplanned-slices: 1\n---\n\n- [x] 01-a.md — A (depends: none | lanes: src/a/**)\n- [ ] 02-b.md — B (depends: 01-a.md | lanes: src/b/**)\n');
    w('.relay/milestones/v1/01-a.md', '---\ntitle: A\nlanes: [src/a/**]\n---\n\n## Acceptance\n\n- [x] one\n- [ ] two\n');
    w('.relay/milestones/v1/02-b.md', '---\ntitle: B\n---\n\n## Acceptance\n\n- [ ] three\n');
    try {
      const ws = loadWorkspaceRoadmap(root, {
        receipts: [{ title: 'r', date: '2026-11-18', spec: '.relay/milestones/v1/02-b.md', run: 'run-9', verdict: 'changes-needed', checkPassed: false, rounds: 2, files: ['x'], stalePacks: [], file: nodePath.join(root, '.relay/reports/r.md') }],
      });
      const board = roadmapBoardModel(ws, '.relay/milestones/v1/roadmap.md');
      // Plain JSON for the page: what arrives is what was built (undefined fields simply drop out)
      const sent = JSON.parse(JSON.stringify(board));
      assert.deepStrictEqual(sent.milestones[0].slices.map((x: { specPath: string; status: string }) => [x.specPath, x.status]), board.milestones[0].slices.map(x => [x.specPath, x.status]));
      assert.strictEqual(board.focus, 'v1', 'a milestone roadmap opens zoomed in');
      assert.deepStrictEqual(board.milestones.map(m => [m.id, m.canZoom, m.canPlan]), [['v1', true, false], ['v2', false, true]]);
      const v1 = board.milestones[0];
      assert.strictEqual(v1.total, 2);
      assert.strictEqual(v1.done, 1);
      assert.strictEqual(v1.expandedDelta, 1, 'grew beyond planned-slices');
      const [a, b] = v1.slices;
      assert.strictEqual(a.status, 'shipped');
      assert.deepStrictEqual(a.acceptance, { done: 1, total: 2 });
      assert.deepStrictEqual(a.lanes, ['src/a/**']);
      assert.deepStrictEqual(b.blockedOn, [], 'its dependency is done');
      assert.strictEqual(b.unblocked, true);
      assert.deepStrictEqual(b.receipt, { file: '.relay/reports/r.md', date: '2026-11-18', run: 'run-9', verdict: 'changes-needed', checkPassed: false, rounds: 2, files: 1 });
      assert.strictEqual(roadmapBoardModel(ws).focus, undefined);
      assert.ok(boardPathInRelay(root, '.relay/milestones/v1/01-a.md'));
      assert.strictEqual(boardPathInRelay(root, '../etc/passwd'), undefined);
      assert.strictEqual(boardPathInRelay(root, '.relay/../package.json'), undefined);
      assert.strictEqual(boardPathInRelay(root, '/etc/passwd'), undefined);
      assert.strictEqual(boardPathInRelay(root, 42), undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('roadmap board model: a receipt\'s acceptance counts reach the inspector, with no undefined field', () => {
    const root = tmp('relay-board-acc-');
    const w = (rel: string, text: string) => { const p = nodePath.join(root, rel); fs.mkdirSync(nodePath.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
    w('.relay/milestones/v1/roadmap.md', '---\ntitle: V1\nmilestone: v1\n---\n\n- [ ] 01-a.md — A (depends: none)\n- [ ] 02-b.md — B (depends: none)\n');
    w('.relay/milestones/v1/01-a.md', '---\ntitle: A\n---\n\n## Acceptance\n\n- [ ] one\n- [ ] two\n');
    w('.relay/milestones/v1/02-b.md', '---\ntitle: B\n---\n\n## Acceptance\n\n- [ ] three\n');
    try {
      const ws = loadWorkspaceRoadmap(root, {
        receipts: [
          // (no file and no check outcome: those fields are left out, not undefined)
          { title: 'r', date: '2026-11-18', spec: '.relay/milestones/v1/01-a.md', run: 'run-1', verdict: 'approved', rounds: 1, files: ['x'], stalePacks: [], acceptance: { met: 1, total: 2, spec: '10c#0123abcd' } },
          { title: 'r', date: '2026-11-18', spec: '.relay/milestones/v1/02-b.md', run: 'run-2', verdict: 'approved', checkPassed: true, rounds: 1, files: ['y'], stalePacks: [], file: nodePath.join(root, '.relay/reports/b.md') },
        ],
      });
      const [a, b] = roadmapBoardModel(ws).milestones[0].slices;
      assert.deepStrictEqual(a.receipt, { date: '2026-11-18', run: 'run-1', verdict: 'approved', rounds: 1, files: 1, acceptance: { met: 1, total: 2 } });
      assert.strictEqual(b.receipt?.acceptance, undefined, 'a v0.5 receipt has no counts');
      assert.ok(!('acceptance' in (b.receipt ?? {})));
      const undefinedField = (v: unknown, at: string): string | undefined => {
        if (v === undefined) { return at; }
        if (v && typeof v === 'object') {
          for (const [k, x] of Object.entries(v)) { const hit = undefinedField(x, `${at}.${k}`); if (hit) { return hit; } }
        }
        return undefined;
      };
      for (const s of [a, b]) { assert.strictEqual(undefinedField(s.receipt, 'receipt'), undefined); }
      assert.deepStrictEqual(JSON.parse(JSON.stringify(a.receipt)), a.receipt, 'crosses to the page unchanged');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('plan flow graph: collapsed milestones on a left-to-right spine', () => {
    const board = flowBoard();
    const { nodes, edges } = buildPlanFlowGraph(board, new Set());
    assert.deepStrictEqual(nodes.map(n => [n.id, n.type]), [['m:v1', 'milestone'], ['m:v2', 'milestone'], ['m:v3', 'milestone']]);
    assert.ok(nodes.every(n => n.width === MILESTONE_SIZE.width && n.height === MILESTONE_SIZE.height));
    assert.ok(nodes[0].position.x < nodes[1].position.x && nodes[1].position.x < nodes[2].position.x, 'left to right');
    assert.ok(nodes.every(n => n.position.y + n.height / 2 === 0), 'centred on one line');
    assert.deepStrictEqual(edges.map(e => [e.source, e.target, e.type, e.kind]), [['m:v1', 'm:v2', 'smoothstep', 'spine'], ['m:v2', 'm:v3', 'smoothstep', 'spine']]);
    const v1 = nodes[0].type === 'milestone' ? nodes[0].data : undefined;
    assert.ok(v1);
    assert.deepStrictEqual([v1.id, v1.done, v1.total, v1.progressPct, v1.summaryCount, v1.canExpand, v1.canPlan, v1.expanded], ['v1', 1, 4, 25, 1, true, false, false]);
    const v2 = nodes[1].data as { canExpand: boolean; canPlan: boolean };
    assert.deepStrictEqual([v2.canExpand, v2.canPlan], [false, true], 'a scoped milestone with no slices offers Plan');
    // (plain JSON: what the page gets is what was built)
    assert.deepStrictEqual(JSON.parse(JSON.stringify(nodes)), nodes);
  });

  test('plan flow graph: an expanded milestone is a container with its slices laid out by dependency', () => {
    const board = flowBoard();
    const { nodes, edges } = buildPlanFlowGraph(board, new Set(['v1', 'v2']));
    const group = nodes.find(n => n.id === milestoneNodeId('v1'));
    assert.strictEqual(group?.type, 'milestoneGroup', 'same node id, now a container');
    assert.strictEqual(nodes.find(n => n.id === 'm:v2')?.type, 'milestone', 'nothing to open in a milestone with no slices');
    const children = nodes.filter((n): n is SliceFlowNode => n.type === 'slice');
    assert.deepStrictEqual(children.map(c => c.id), ['01-a.md', '02-b.md', '03-c.md', '04-d.md'].map(f => sliceNodeId('v1', f)));
    assert.ok(children.every(c => c.parentId === 'm:v1' && c.extent === 'parent' && c.width === SLICE_SIZE.width && c.height === SLICE_SIZE.height));
    assert.ok(nodes.indexOf(group!) < nodes.indexOf(children[0]), 'the container comes before its children');
    // Inside the container (relative positions), below its header
    for (const c of children) {
      assert.ok(c.position.x >= GROUP_PAD.side && c.position.y >= GROUP_PAD.top, `${c.id} clears the header and the side`);
      assert.ok(c.position.x + c.width <= group!.width - GROUP_PAD.side + 1 && c.position.y + c.height <= group!.height - GROUP_PAD.bottom + 1, `${c.id} fits inside`);
    }
    const x = (f: string) => children.find(c => c.data.slice.specFile === f)!.position.x;
    assert.ok(x('01-a.md') < x('02-b.md') && x('02-b.md') < x('04-d.md'), 'dependencies flow left to right');
    const deps = edges.filter(e => e.kind === 'depends');
    const pair = (a: string, b: string) => deps.find(e => e.source === sliceNodeId('v1', a) && e.target === sliceNodeId('v1', b));
    assert.strictEqual(deps.length, 4);
    assert.ok(deps.every(e => e.type === 'smoothstep' && e.arrow));
    assert.strictEqual(pair('01-a.md', '02-b.md')?.animated, true, 'into a slice being built');
    assert.strictEqual(pair('01-a.md', '03-c.md')?.animated, true, 'from a done slice into an unblocked one');
    assert.strictEqual(pair('02-b.md', '04-d.md')?.animated, false, 'into a blocked slice that is not being built');
    assert.strictEqual(pair('03-c.md', '04-d.md')?.animated, false, 'the source is not done and the target is blocked');
    // The spine continues from the container to the next milestone, beyond its width
    const spine = edges.filter(e => e.kind === 'spine');
    assert.deepStrictEqual(spine.map(e => [e.source, e.target]), [['m:v1', 'm:v2'], ['m:v2', 'm:v3']]);
    assert.ok(nodes.find(n => n.id === 'm:v2')!.position.x > group!.position.x + group!.width);
    assert.strictEqual(spine[0].animated, false);
  });

  test('plan flow graph: top to bottom (narrow views) stacks milestones and slices vertically', () => {
    const board = flowBoard();
    const lr = buildPlanFlowGraph(board, new Set(['v1']), 'LR');
    const tb = buildPlanFlowGraph(board, new Set(['v1']), 'TB');
    const spine = (g: typeof lr) => ['v1', 'v2', 'v3'].map(id => g.nodes.find(n => n.id === milestoneNodeId(id))!);
    const [a, b, c] = spine(lr);
    assert.ok(a.position.x + a.width < b.position.x && b.position.x + b.width < c.position.x, 'LR: increasing x');
    assert.ok([a, b, c].every(n => n.position.y + n.height / 2 === 0), 'LR: centred on one line');
    const [p, q, r] = spine(tb);
    assert.ok(p.position.y + p.height < q.position.y && q.position.y + q.height < r.position.y, 'TB: increasing y, no overlap');
    assert.ok([p, q, r].every(n => n.position.x + n.width / 2 === 0), 'TB: centred on one column');
    assert.ok(tb.nodes.every(n => n.data.direction === 'TB') && lr.nodes.every(n => n.data.direction === 'LR'), 'nodes know where their handles go');
    assert.ok(buildPlanFlowGraph(board, new Set()).nodes.every(n => n.data.direction === 'LR'), 'left to right by default');
    // Inside the open milestone, dependencies flow downwards too
    const y = (f: string) => tb.nodes.find(n => n.id === sliceNodeId('v1', f))!.position.y;
    assert.ok(y('01-a.md') < y('02-b.md') && y('02-b.md') < y('04-d.md'), 'TB: dependencies flow top to bottom');
    assert.deepStrictEqual(tb.edges.map(e => e.id), lr.edges.map(e => e.id), 'same edges either way');
  });

  test('plan flow graph: default expansion and the Dashboard summary', () => {
    const board = flowBoard();
    assert.deepStrictEqual([...defaultExpandedMilestones(board)], ['v1'], 'the active milestone');
    const noActive: BoardModel = { ...board, milestones: [milestone('v0', 'scoped'), { ...board.milestones[0], status: 'agreed' }] };
    assert.deepStrictEqual([...defaultExpandedMilestones(noActive)], ['v1'], 'else the first with slices');
    assert.deepStrictEqual([...defaultExpandedMilestones({ ...board, milestones: [milestone('v9', 'horizon')] })], []);
    const sum = boardSummary(board);
    assert.strictEqual(sum.hasProject, true);
    assert.strictEqual(sum.active?.id, 'v1');
    assert.deepStrictEqual(sum.active?.nextUnblocked.map(s => s.specFile), ['03-c.md'], 'not done, not building, not blocked');
    assert.strictEqual(sum.verifiedUntickedCount, 1, 'a shipped slice not ticked yet');
    assert.deepStrictEqual(boardSummary(undefined), { hasProject: false, verifiedUntickedCount: 0 });
  });

  test('cockpit tabs and the Team button state machine', () => {
    assert.deepStrictEqual([...COCKPIT_TABS], ['work', 'changes', 'inbox', 'plan', 'packs', 'tasks', 'history', 'quota']);
    assert.ok(COCKPIT_TABS.every(t => TAB_PANE[t]));
    assert.ok(isCockpitTab('plan'));
    assert.ok(!isCockpitTab('team'));
    assert.ok(Object.values(LEGACY_FOCUS_TABS).every(isCockpitTab));
    assert.strictEqual(TAB_LABEL.work.label, 'Dashboard');
    assert.strictEqual(TAB_LABEL.packs.label, 'Knowledge');
    assert.strictEqual(new Set(COCKPIT_TABS.map(t => TAB_LABEL[t].icon)).size, COCKPIT_TABS.length, 'every tab has its own icon');
    assert.strictEqual(resolveCockpitTab('dashboard'), 'work');
    assert.strictEqual(resolveCockpitTab('knowledge'), 'packs');
    assert.strictEqual(resolveCockpitTab('plan'), 'plan');
    assert.strictEqual(resolveCockpitTab('toString'), undefined, 'only real names');
    assert.strictEqual(resolveCockpitTab(undefined), undefined);
    // Shown on Work: hide. Shown on another tab, or hidden: show Work.
    assert.strictEqual(toggleTeamAction(true, 'work'), 'close');
    assert.strictEqual(toggleTeamAction(true, 'changes'), 'show-work');
    assert.strictEqual(toggleTeamAction(false, 'work'), 'show-work');
    assert.strictEqual(toggleTeamAction(false, 'quota'), 'show-work');
  });

  test('cockpit routing: panes get their own messages, tab-aware panes wait for their tab, posts are tagged', () => {
    const posted: any[] = [];
    const fromPage = new vscode.EventEmitter<unknown>();
    const visibility = new vscode.EventEmitter<void>();
    const fakeWebview = {
      options: {}, html: '', cspSource: 'vscode-resource:', asWebviewUri: (u: vscode.Uri) => u,
      postMessage: async (m: unknown) => { posted.push(m); return true; }, onDidReceiveMessage: fromPage.event,
    };
    const fakeView = { webview: fakeWebview, visible: true, badge: undefined as vscode.ViewBadge | undefined, onDidChangeVisibility: visibility.event, onDidDispose: new vscode.EventEmitter<void>().event };
    const cockpit = new CockpitPanel(vscode.Uri.file(REPO));
    try {
      cockpit.resolveWebviewView(fakeView as unknown as vscode.WebviewView);
      assert.ok(fakeWebview.html.includes('data-cockpit'), 'the Cockpit page');
      const got: Record<string, any[]> = { team: [], subs: [] };
      let subsVisible = false;
      const pane = (name: 'team' | 'subs') => ({
        resolveWebviewView: (v: vscode.WebviewView) => {
          v.webview.onDidReceiveMessage(m => got[name].push(m));
          v.onDidChangeVisibility(() => { if (name === 'subs') { subsVisible = v.visible; } });
          if (name === 'team') { void v.webview.postMessage({ type: 'state', n: 1 }); v.badge = { value: 3, tooltip: '3' }; }
        },
      });
      cockpit.attach('team', pane('team'), { live: true });
      cockpit.attach('subs', pane('subs'));
      assert.deepStrictEqual(posted.at(-1), { type: 'state', n: 1, pane: 'team' }, 'a pane\'s posts are tagged with it');
      fromPage.fire({ type: 'ready', pane: 'team' });
      fromPage.fire({ type: 'ready', pane: 'subs' });
      fromPage.fire({ type: 'stop', pane: 'nope' });
      assert.deepStrictEqual(got.team, [{ type: 'ready' }]);
      assert.deepStrictEqual(got.subs, [], 'Quota does not start (usage probes) before its tab is shown');
      assert.strictEqual(subsVisible, false);
      fromPage.fire({ type: 'cockpit.tab', tab: 'quota' });
      assert.strictEqual(cockpit.activeTab, 'quota');
      assert.strictEqual(subsVisible, true, 'showing its tab makes the pane visible');
      assert.ok(posted.some(m => m.type === 'cockpit.tab' && m.tab === 'quota'), 'every page follows the tab');
      fromPage.fire({ type: 'refresh', pane: 'subs', name: 'Claude' });
      assert.deepStrictEqual(got.subs, [{ type: 'refresh', name: 'Claude' }]);
      cockpit.selectTab('work');
      assert.strictEqual(subsVisible, false);
      cockpit.selectTab('bogus' as never);
      assert.strictEqual(cockpit.activeTab, 'work');
      // A pane jumps to another tab (the Dashboard's links), by key or by its shown name
      fromPage.fire({ type: 'openTab', pane: 'team', tab: 'changes' });
      assert.strictEqual(cockpit.activeTab, 'changes');
      assert.ok(posted.some(m => m.type === 'cockpit.tab' && m.tab === 'changes'));
      fromPage.fire({ type: 'openTab', pane: 'team', tab: 'knowledge' });
      assert.strictEqual(cockpit.activeTab, 'packs');
      cockpit.selectTab('dashboard');
      assert.strictEqual(cockpit.activeTab, 'work');
      fromPage.fire({ type: 'openTab', pane: 'team', tab: 'nope' });
      assert.strictEqual(cockpit.activeTab, 'work');
      assert.ok(!got.team.some(m => m.type === 'openTab'), 'the Cockpit handles it, not the pane');
    } finally {
      cockpit.dispose();
    }
  });

  test('cockpit page: the Changes tab is never hidden while the Dashboard counts pending files', () => {
    // A just-enough DOM for cockpit.js: the tab buttons, the badges and the message listener
    type El = { dataset: Record<string, string>; hidden: boolean; textContent: string; classList: { toggle(): void }; setAttribute(): void };
    const el = (dataset: Record<string, string>): El => ({ dataset, hidden: false, textContent: '', classList: { toggle: () => {} }, setAttribute: () => {} });
    const tabs = COCKPIT_TABS.map(t => el({ tabBtn: t }));
    const badges = COCKPIT_TABS.map(t => el({ badge: t }));
    const listeners: Array<(e: { data: unknown }) => void> = [];
    const find = (sel: string): El | null => {
      const m = /^\[data-(tab-btn|badge)="([^"]+)"\]$/.exec(sel);
      if (!m) { return null; }
      return (m[1] === 'badge' ? badges.find(b => b.dataset.badge === m[2]) : tabs.find(b => b.dataset.tabBtn === m[2])) ?? null;
    };
    const document = {
      querySelector: (sel: string) => sel === '[data-tab-btn].active' ? tabs[0] : find(sel),
      querySelectorAll: (sel: string) => sel === '[data-tab-btn]' ? tabs : [],
      addEventListener: () => {},
    };
    const window = { RelayUI: { getApi: () => ({ postMessage: () => {} }) }, addEventListener: (_: string, l: (e: { data: unknown }) => void) => listeners.push(l) };
    vm.runInNewContext(fs.readFileSync(nodePath.join(REPO, 'resources', 'cockpit', 'cockpit.js'), 'utf8'), { window, document });
    const send = (data: unknown) => listeners.forEach(l => l({ data }));
    const changesTab = tabs.find(t => t.dataset.tabBtn === 'changes')!;
    const changesBadge = badges.find(b => b.dataset.badge === 'changes')!;

    send({ type: 'state', pane: 'team', dashboard: { changesSummary: { files: 3, chats: 1 } } });
    assert.strictEqual(changesTab.hidden, false, 'Changes has not posted yet: shown');
    assert.strictEqual(changesBadge.textContent, '3', 'the Dashboard\'s count until Changes posts its own');
    send({ type: 'state', pane: 'changes', groups: [] });
    assert.strictEqual(changesTab.hidden, false, 'the Dashboard still counts pending files: never hidden');
    send({ type: 'state', pane: 'team', dashboard: { changesSummary: { files: 0, chats: 0 } } });
    assert.strictEqual(changesTab.hidden, true, 'nothing pending anywhere: hidden');
    send({ type: 'state', pane: 'changes', groups: [{ files: [{}, {}] }] });
    assert.strictEqual(changesTab.hidden, false);
    assert.strictEqual(changesBadge.textContent, '2');
  });

  test('webviews: nonce CSP, no inline handlers, every page script syntax-checks', () => {
    const webview = { cspSource: 'vscode-resource:', asWebviewUri: (u: vscode.Uri) => u } as unknown as vscode.Webview;
    const cockpit = cockpitHtml(webview, vscode.Uri.file(REPO), 'plan');
    // The sidebar's title bar has Theater and Pop out: the page repeats only Theater, and only when popped out
    assert.ok(!cockpit.includes('ck-actions') && !cockpit.includes('data-ck-popout') && !cockpit.includes('data-ck-theater'), 'sidebar: no duplicate header buttons');
    const popped = cockpitHtml(webview, vscode.Uri.file(REPO), 'plan', true);
    assert.ok(popped.includes('data-ck-theater') && !popped.includes('data-ck-popout'), 'popped out: Theater only');
    // The Plan diagram: React Flow's stylesheet before Relay's, the bundle as a nonce'd file;
    // inline styles (node transforms) allowed, inline scripts still not
    assert.ok(/style-src [^;]*'unsafe-inline'/.test(cockpit), 'inline styles for React Flow');
    assert.ok(!/script-src [^;]*'unsafe-(inline|eval)'/.test(cockpit), 'scripts stay nonce-only');
    assert.ok(cockpit.indexOf('roadmap/xyflow.css') > 0 && cockpit.indexOf('roadmap/xyflow.css') < cockpit.indexOf('roadmap/board.css'));
    assert.ok(/<script nonce="[^"]+" src="[^"]*roadmap\/flow\.bundle\.js">/.test(cockpit));
    assert.ok(!cockpit.includes('roadmap/board.js'), 'the card grid is gone');
    for (const rel of ['roadmap/xyflow.css', 'roadmap/board.css', 'roadmap/flow.bundle.js']) {
      assert.ok(fs.existsSync(nodePath.join(REPO, 'resources', rel)), `${rel} exists (the bundle is built by npm run compile)`);
    }
    const bundle = fs.readFileSync(nodePath.join(REPO, 'resources', 'roadmap', 'flow.bundle.js'), 'utf8');
    assert.ok(!/\beval\(|new Function\(/.test(bundle), 'nothing the CSP would refuse');
    assert.ok(!/createElement\(["']style["']\)/.test(bundle), 'no style tags injected at run time');
    assert.ok(bundle.includes('Acceptance verified: '), 'the bundle is built from the current inspector (its acceptance line)');
    for (const html of [cockpit, webviewHtml(webview, vscode.Uri.file(REPO), { title: 't', styles: [], scripts: [['theater', 'theater.js']], body: '' })]) {
      assert.ok(html.includes("default-src 'none'"));
      assert.ok(/script-src 'nonce-[^']+'/.test(html));
      const scripts = html.match(/<script[^>]*>/g) ?? [];
      assert.ok(scripts.length > 0 && scripts.every(s => /nonce="[^"]+"/.test(s) && /src="/.test(s)), 'only external scripts with the nonce');
      assert.ok(!/\son[a-z]+=/i.test(html), 'no inline event handlers');
    }
    const pages = ['common/webview.js', 'cockpit/cockpit.js', 'theater/theater.js', 'team/team.js', 'team/changes.js', 'team/tasks.js', 'team/sessions.js', 'team/subs.js', 'knowledge/knowledge.js'];
    for (const rel of pages) {
      const src = fs.readFileSync(nodePath.join(REPO, 'resources', rel), 'utf8');
      assert.doesNotThrow(() => new vm.Script(src, { filename: rel }), `${rel} parses`);
      assert.ok(!/\son[a-z]+=["'`]/i.test(src), `${rel}: no inline event handler attributes`);
      if (rel !== 'common/webview.js') { assert.ok(!src.includes('acquireVsCodeApi()'), `${rel}: the API comes from RelayUI (one acquire per page)`); }
    }
  });

  test('package.json: one right-hand container (the Cockpit), the board editor, and the new commands', () => {
    const pkg = JSON.parse(fs.readFileSync(nodePath.join(REPO, 'package.json'), 'utf8'));
    const c = pkg.contributes;
    assert.deepStrictEqual(c.viewsContainers.secondarySidebar.map((x: { id: string }) => x.id), ['relay-team-bar']);
    assert.deepStrictEqual(c.views['relay-team-bar'].map((v: { id: string; name: string; type: string }) => [v.id, v.name, v.type]), [['relay-team', 'Cockpit', 'webview']]);
    for (const gone of Object.keys(LEGACY_FOCUS_TABS)) {
      assert.ok(!Object.values(c.views).flat().some((v: any) => v.id === gone), `${gone} is a Cockpit tab now`);
    }
    const board = c.customEditors.find((e: { viewType: string }) => e.viewType === 'relay.roadmapBoard');
    assert.strictEqual(board.priority, 'option', 'the text editor stays the default');
    assert.deepStrictEqual(board.selector.map((s: { filenamePattern: string }) => s.filenamePattern), ['**/.relay/roadmap.md', '**/.relay/milestones/*/roadmap.md']);
    const declared = new Set(c.commands.map((x: { command: string }) => x.command));
    for (const cmd of ['relay.openRunTheater', 'relay.cockpit.popOut', 'relay.openRoadmap']) { assert.ok(declared.has(cmd), cmd); }
  });

  test('activation registers the Cockpit, theater and board commands, and the old views\' focus commands', async () => {
    await vscode.extensions.getExtension('shepless.relay')!.activate();
    const commands = new Set(await vscode.commands.getCommands(true));
    for (const cmd of ['relay-changes.focus', 'relay-tasks.focus', 'relay-knowledge.focus', 'relay-history.focus', 'relay-subscriptions.focus', 'relay-team.focus',
      'relay.cockpit.popOut', 'relay.cockpit.openTab', 'relay.openRunTheater', 'relay.openRoadmap', 'relay.toggleTeam']) {
      assert.ok(commands.has(cmd), `${cmd} is registered`);
    }
  });
});

import * as assert from 'assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import {
  deriveSliceStatus, findSlice, formatRoadmapStatus, rollUpMilestone, gitIsAncestorOfMain, lanesOverlap, loadWorkspaceRoadmap, milestoneStanding, sliceSteps, parseMilestoneRoadmap, parseProjectRoadmap,
  outsideRelayReason, parseSliceSpec, readSliceSpec, receiptVerified, shouldTickSlice, specBodyHash, tickSliceChecklistItem, withoutMilestone, withoutSliceLine,
} from '../roadmap/Roadmap';
import { agreeSpec, stampAgreed } from '../roadmap/SpecAgree';
import { newMilestoneList, newSliceFile, saveMilestoneFiles, saveSliceFiles, withMilestone, withPlan, withSliceLine } from '../roadmap/RoadmapEdit';
import { hadLastWord } from '../roadmap/Finished';
import { roadmapBoardModel } from '../roadmap/BoardModel';
import { acceptanceItems, checkAcceptance } from '../roadmap/Verification';
import { listRunReceipts, parseRunReceipt, receiptInputFrom, receiptLine, writeRunReceipt, type RunReceipt } from '../roadmap/Receipts';
import { formatResolvedKnowledge, resolveKnowledge } from '../team/KnowledgeResolver';
import { parseFrontMatter } from '../utils/FrontMatter';

const tmp = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-roadmap-'));
const write = (root: string, rel: string, text: string) => {
  const p = nodePath.join(root, rel);
  fs.mkdirSync(nodePath.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
};

const PROJECT = `---
title: Demo Roadmap
updated: 2026-11-18
---

# Demo Roadmap

Intro text.

## v1: First things

- status: shipped
- Did the first things.

## v2: Live work

- status: active
- sub-roadmap: .relay/milestones/v2-live/roadmap.md
- Journal: a trace of every turn.
- Roadmaps.

## Someday ideas

- status: dreaming
- Big ideas.
`;

const MILESTONE = `---
title: v2 — Live work
milestone: v2-live
planned-slices: 2
---

# v2 — Live work

- [ ] 01-journal.md — Journal (depends: none | lanes: src/trace/**, src/chat/**)
- [x] 02-roadmaps.md - Roadmaps (depends: 01-journal.md | lanes: src/roadmap/**)
- [ ] 03-cockpit.md — Cockpit (depends: 01-journal.md, 02-roadmaps.md)
- [ ] not-a-spec — Broken line
`;

const specText = (extra = '', body = 'Body text.') => `---
title: Journal
milestone: v2-live
slice: 01
issue: 12
lanes: [src/trace/**, src/chat/**]
${extra}---

# Journal

${body}

## Acceptance

- [ ] Events are written.
- [x] Nothing has text.

## Notes

- [ ] not an acceptance item
`;

function receipt(over: Partial<RunReceipt>): RunReceipt {
  return { title: 'r', date: '2026-11-18', spec: '.relay/milestones/v2-live/01-journal.md', run: 'run1', verdict: 'unreviewed', rounds: 1, files: [], stalePacks: [], ...over };
}

suite('Roadmap', () => {
  test('front matter: hyphenated keys, quoted values, bad lines reported', () => {
    const r = parseFrontMatter('---\nagreed-hash: 12c#abc\nbase_sha: x\ntitle: "A: b"\nnot a pair\n---\nbody');
    assert.strictEqual(r.meta['agreed-hash'], '12c#abc');
    assert.strictEqual(r.meta.base_sha, 'x');
    assert.strictEqual(r.meta.title, 'A: b');
    assert.strictEqual(r.body, 'body');
    assert.strictEqual(r.errors.length, 1);
    assert.deepStrictEqual(parseFrontMatter('no front matter').meta, {});
  });

  test('level 1: milestones, metadata bullets, summary bullets, bad status', () => {
    const r = parseProjectRoadmap(PROJECT, '/x/roadmap.md');
    assert.strictEqual(r.title, 'Demo Roadmap');
    assert.strictEqual(r.updated, '2026-11-18');
    assert.deepStrictEqual(r.milestones.map(m => m.id), ['v1', 'v2', 'someday-ideas']);
    const v2 = r.milestones[1];
    assert.strictEqual(v2.title, 'Live work');
    assert.strictEqual(v2.status, 'active');
    assert.strictEqual(v2.subRoadmap, '.relay/milestones/v2-live/roadmap.md');
    // "Journal: a trace…" is a summary bullet (capitalised, after the metadata)
    assert.deepStrictEqual(v2.summary, ['Journal: a trace of every turn.', 'Roadmaps.']);
    assert.strictEqual(r.milestones[2].status, undefined);
    assert.strictEqual(r.errors.length, 1);
    assert.match(r.errors[0], /dreaming/);
  });

  test('a milestone written the way an agent tends to ("- **Status:** Active", "- Purpose: …") is read as meant', () => {
    const r = parseProjectRoadmap('# Calc\n\n## sci: Full scientific calculator\n\n- Status: active\n- Purpose: turn the calculator into a full scientific calculator.\n\n## graph: Graph plotting mode\n\n- One day.\n- **Status:** Later\n\n## x: Next thing\n- status: next\n', '/x/roadmap.md');
    assert.deepStrictEqual(r.milestones.map(m => m.status), ['active', 'horizon', 'scoped']);
    assert.deepStrictEqual(r.milestones[0].summary, ['turn the calculator into a full scientific calculator.']);
    assert.deepStrictEqual(r.milestones[1].summary, ['One day.']);
    assert.deepStrictEqual(r.errors, []);
  });

  test('a list written without brackets round "depends:" is read as meant; a milestone owns the folder named after it', () => {
    const r = parseMilestoneRoadmap('- [ ] `04-shell.md` Graph mode switch and Y= editor depends: `01-engine.md`, `02-window.md`\n- [ ] `05-view.md` — GRAPH screen — depends: 04-shell.md | lanes: src/**\n- [ ] `06-zoom.md` Zoom (depends: `05-view.md`)\n', '/x/roadmap.md');
    assert.deepStrictEqual(r.slices.map(s => [s.title, s.depends]), [['Graph mode switch and Y= editor', ['01-engine.md', '02-window.md']], ['GRAPH screen', ['04-shell.md']], ['Zoom', ['05-view.md']]]);
    assert.deepStrictEqual(r.slices[1].lanes, ['src/**']);
    assert.deepStrictEqual(r.errors, []);
    const root = tmp();
    write(root, '.relay/roadmap.md', '# Calc\n\n## M1: Scientific\n- status: active\n\n## M2: Graph plotting mode\n- status: scoped\n\n## Unit conversion\n- status: horizon\n');
    write(root, '.relay/milestones/m2/roadmap.md', '# Graph\n\n- [ ] `01-engine.md` Engine\n');
    write(root, '.relay/milestones/units/roadmap.md', '---\nmilestone: unit-conversion\n---\n- [ ] `01-a.md` A\n');
    write(root, '.relay/milestones/spare/roadmap.md', '# Spare ideas\n');
    const rm = loadWorkspaceRoadmap(root);
    assert.deepStrictEqual(rm.milestones.map(m => [m.title, m.totalSlices]), [['Scientific', 0], ['Graph plotting mode', 1], ['Unit conversion', 1], ['Spare ideas', 0]]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('a slice\'s work counts as in the project on the branch checked out, whatever that branch is called', async () => {
    const root = tmp();
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=T', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' });
    git('init', '-q', '-b', 'trunk');
    write(root, 'a.txt', 'a\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'one');
    // (git is asked in the background: not known on the first look, and the screen is told when it is)
    let learned: () => void = () => undefined;
    const told = new Promise<void>((resolve) => (learned = resolve));
    const on = gitIsAncestorOfMain(root, () => learned());
    const head = git('rev-parse', 'HEAD').trim();
    assert.deepStrictEqual([on(head), on('0123456789abcdef0123456789abcdef01234567'), on('not a sha')], [false, false, false]);
    await told;
    assert.deepStrictEqual([on(head), on('0123456789abcdef0123456789abcdef01234567'), on('not a sha')], [true, false, false]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('two slices are only known to be apart when both say which files they change and those do not meet', () => {
    assert.deepStrictEqual([lanesOverlap(['src/parser/**'], ['src/ui/**']), lanesOverlap(['calculator/calculator.js'], ['calculator/app.js', 'calculator/styles.css'])], [false, false]);
    assert.deepStrictEqual([lanesOverlap(['src/**'], ['src/ui/**']), lanesOverlap(['./calculator/calculator.js'], ['calculator/calculator.js']), lanesOverlap(['calculator/*.test.js'], ['calculator/'])], [true, true, true]);
    // One that names no files could change anything
    assert.deepStrictEqual([lanesOverlap([], ['src/ui/**']), lanesOverlap(['src/a.ts'], []), lanesOverlap([], [])], [true, true, true]);
  });

  test('slices are put into steps by what each needs first; a circle of needs does not hang', () => {
    const s = (specFile: string, depends: string[] = []) => ({ specFile, specPath: `m/${specFile}`, depends });
    const steps = sliceSteps([s('01.md'), s('02.md'), s('03.md', ['01.md']), s('04.md', ['m/03.md', '02.md']), s('05.md', ['gone.md'])]);
    assert.deepStrictEqual([...steps.values()].map(v => v.step), [1, 1, 2, 3, 1]);
    assert.deepStrictEqual(steps.get('m/04.md')?.needs, ['m/03.md', 'm/02.md']);
    assert.deepStrictEqual(steps.get('m/01.md')?.unlocks, ['m/03.md']);
    const circle = sliceSteps([s('a.md', ['b.md']), s('b.md', ['a.md']), s('c.md', ['c.md'])]);
    assert.ok([...circle.values()].every(v => v.step >= 1 && v.step <= 2));
  });

  test('where a milestone stands is said in the same words to the user and to agents: from its slices first, then from what the roadmap says', () => {
    const slice = (status: string) => ({ status }) as never;
    const word = (status: 'shipped' | 'active' | 'scoped' | 'horizon' | undefined, slices: string[] = [], done = 0) => milestoneStanding({ status, slices: slices.map(slice), totalSlices: slices.length, shippedOrVerifiedCount: done }).label;
    assert.deepStrictEqual([word('active'), word(undefined), word('scoped'), word('horizon'), word('shipped')], ['Needs planning', 'Needs planning', 'Up next', 'Later', 'Done']);
    assert.deepStrictEqual([word('horizon', ['draft', 'agreed']), word('active', ['building', 'draft']), word('active', ['verified', 'draft'], 1), word('scoped', ['shipped', 'verified'], 2)], ['Ready to build', 'Being built', 'In progress', 'Done']);
    const root = tmp();
    write(root, '.relay/roadmap.md', '# Calc\n\n## sci: Scientific\n\n- Status: active\n');
    assert.match(formatRoadmapStatus(loadWorkspaceRoadmap(root)), /## sci: Scientific \[Needs planning\]\n\n_No slices yet\. It needs planning/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('level 2: checklist lines, depends and lanes, errors without throwing, planned-slices delta', () => {
    const r = parseMilestoneRoadmap(MILESTONE, '/x/roadmap.md');
    assert.strictEqual(r.title, 'v2 — Live work');
    assert.strictEqual(r.milestone, 'v2-live');
    assert.strictEqual(r.plannedSlices, 2);
    assert.strictEqual(r.slices.length, 3);
    assert.strictEqual(r.expandedDelta, 1);
    const [a, b, c] = r.slices;
    assert.deepStrictEqual([a.specFile, a.title, a.checked, a.depends, a.lanes], ['01-journal.md', 'Journal', false, [], ['src/trace/**', 'src/chat/**']]);
    assert.deepStrictEqual([b.title, b.checked, b.depends], ['Roadmaps', true, ['01-journal.md']]);
    assert.deepStrictEqual([c.depends, c.lanes], [['01-journal.md', '02-roadmaps.md'], []]);
    assert.strictEqual(r.errors.length, 1);
    assert.match(r.errors[0], /spec file/);
    assert.doesNotThrow(() => parseMilestoneRoadmap('---\nplanned-slices: lots\n---\n- [ ] a.md (depends: x | color: red)\n- [?] b.md', '/y'));
    const bad = parseMilestoneRoadmap('---\nplanned-slices: lots\n---\n- [ ] a.md (depends: x | color: red)\n', '/y');
    assert.strictEqual(bad.plannedSlices, undefined);
    assert.strictEqual(bad.errors.length, 2);
    assert.strictEqual(parseMilestoneRoadmap('- [ ] a.md', '/z').expandedDelta, undefined);
    assert.deepStrictEqual(parseMilestoneRoadmap('- [ ] a.md (lanes: resources/\\*\\*, webview/\\*)', '/e').slices[0].lanes, ['resources/**', 'webview/*']);
  });

  test('level 3: front matter, acceptance list and body hash (ticks ignored)', () => {
    const s = parseSliceSpec(specText(), '/x/01-journal.md');
    assert.deepStrictEqual([s.title, s.milestone, s.slice, s.issue], ['Journal', 'v2-live', '01', '12']);
    assert.deepStrictEqual(s.lanes, ['src/trace/**', 'src/chat/**']);
    assert.deepStrictEqual(s.acceptance, [{ checked: false, text: 'Events are written.', kind: null, id: 'c1' }, { checked: true, text: 'Nothing has text.', kind: null, id: 'c2' }]);
    assert.deepStrictEqual([s.outcome, s.tasks], ['Body text.', []], 'with no Outcome section, what it opens with');
    assert.strictEqual(s.agreedHash, undefined);
    const ticked = parseSliceSpec(specText().replace('- [ ] Events', '- [x] Events'), '/x');
    assert.strictEqual(ticked.bodyHash, s.bodyHash);
    assert.notStrictEqual(parseSliceSpec(specText('', 'Other body.'), '/x').bodyHash, s.bodyHash);
  });

  test('level 3: the outcome, each check with its kind of proof and its id, and the tasks', () => {
    const text = [
      '# Queue', '', '## Outcome', '', 'Long-running jobs show in a drawer.', 'A second line is not the outcome.', '',
      '## Acceptance', '',
      '- [ ] The drawer opens from any screen (proof: in the product | id: Drawer opens!)',
      '- [x] A failed job says why (proof: tests)',
      '- [ ] It looks right on a phone (proof: by hand | id: phone)',
      '- [ ] Nothing else broke (see the notes)',
      '- [ ] A second with the same id (id: phone)',
      '- [ ] Proof nobody knows (proof: vibes)',
      '', '## Tasks', '', '- [x] Add the queue service', '- [ ] Show the drawer', '', '## Notes', '', '- [ ] not a task',
    ].join('\n');
    const s = parseSliceSpec(text, '/x/04-queue.md');
    assert.strictEqual(s.outcome, 'Long-running jobs show in a drawer.');
    assert.deepStrictEqual(s.acceptance.map((item) => [item.id, item.kind, item.text, item.checked]), [
      ['drawer-opens', 'product', 'The drawer opens from any screen', false],
      ['c2', 'tests', 'A failed job says why', true],
      ['phone', 'hand', 'It looks right on a phone', false],
      ['c4', null, 'Nothing else broke (see the notes)', false],
      ['c5', null, 'A second with the same id', false],
      ['c6', null, 'Proof nobody knows', false],
    ]);
    assert.deepStrictEqual(s.errors, ['acceptance item 5: the id "phone" is used twice']);
    assert.deepStrictEqual(s.tasks, [{ checked: true, text: 'Add the queue service' }, { checked: false, text: 'Show the drawer' }]);
    // Ticking a task or a check is progress, not a change to what was agreed
    assert.strictEqual(parseSliceSpec(text.replace('- [ ] Show the drawer', '- [x] Show the drawer'), '/x').bodyHash, s.bodyHash);
  });

  test('level 3: a plan written without Relay\'s headings still says what it is for: its Goal, or what it opens with', () => {
    const goal = parseSliceSpec('# 01 · Tape model\n\n## Goal\n\nAdd the tape\'s rules as a pure module. Nothing on screen changes.\n\n## Outcome\n\nLater and ignored.\n\n## What to build\n\n- `tape.js`\n', '/x');
    assert.strictEqual(goal.outcome, 'Add the tape\'s rules as a pure module. Nothing on screen changes.');
    assert.strictEqual(parseSliceSpec('# Tape\n\n> a note\n\nKeeps a tape of results.\n\n## Acceptance\n\n- [ ] It keeps a tape\n', '/x').outcome, 'Keeps a tape of results.');
    assert.strictEqual(parseSliceSpec('# Tape\n\n## Acceptance\n\n- [ ] It keeps a tape\n', '/x').outcome, undefined);
  });

  test('a slice line with lanes and depends written as separate groups is read whole; a slice merged into its milestone frees what waited for it', () => {
    const lines = [
      '- [ ] `01-tape.md` Tape model (lanes: calculator/tape.js, calculator/tape.test.js)',
      '- [ ] `04-panel.md` Tape panel (lanes: calculator/index.html, calculator/app.js) depends: `01-tape.md`, `03-ans.md`',
      '- [ ] `05-tools.md` Result tools (depends: `04-panel.md`) (lanes: calculator/app.js)',
      '- [ ] `06-notes.md` Notes (see the brief) (depends: none | lanes: docs/**)',
    ];
    const parsed = parseMilestoneRoadmap(lines.join('\n'), '/x/roadmap.md');
    assert.deepStrictEqual(parsed.slices.map((s) => [s.title, s.depends, s.lanes]), [
      ['Tape model', [], ['calculator/tape.js', 'calculator/tape.test.js']],
      ['Tape panel', ['01-tape.md', '03-ans.md'], ['calculator/index.html', 'calculator/app.js']],
      ['Result tools', ['04-panel.md'], ['calculator/app.js']],
      ['Notes (see the brief)', [], ['docs/**']],
    ]);
    assert.deepStrictEqual(parsed.errors, []);
    // Done means merged: a slice Relay's record says is merged counts as done, so its dependants may start
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-roadmap-merged-'));
    const dir = nodePath.join(root, '.relay', 'milestones', 'm4');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(nodePath.join(dir, 'roadmap.md'), '- [ ] `01-tape.md` Tape\n- [ ] `02-panel.md` Panel (depends: `01-tape.md`)\n');
    for (const name of ['01-tape.md', '02-panel.md']) { fs.writeFileSync(nodePath.join(dir, name), `# ${name}\n\n## Acceptance\n\n- [ ] It works\n`); }
    const roadmap = parseMilestoneRoadmap(fs.readFileSync(nodePath.join(dir, 'roadmap.md'), 'utf8'), nodePath.join(dir, 'roadmap.md'));
    const before = rollUpMilestone(root, roadmap);
    assert.deepStrictEqual(before.slices.map((s) => [s.status, s.unblocked]), [['draft', true], ['draft', false]]);
    const after = rollUpMilestone(root, parseMilestoneRoadmap(fs.readFileSync(nodePath.join(dir, 'roadmap.md'), 'utf8'), nodePath.join(dir, 'roadmap.md')), { merged: new Set(['.relay/milestones/m4/01-tape.md']) });
    assert.deepStrictEqual(after.slices.map((s) => [s.status, s.unblocked]), [['shipped', true], ['draft', true]]);
    assert.deepStrictEqual([after.shippedOrVerifiedCount, after.unblockedSlices], [1, ['02-panel.md']]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('deleting: a slice leaves its milestone\'s list, a milestone leaves the roadmap with everything under it', () => {
    const list = '# M1\n\n- [x] `01-a.md` A\n- [ ] `02-b.md` B (depends: `01-a.md`)\n- [ ] 03-c.md C\n';
    assert.strictEqual(withoutSliceLine(list, '02-b.md'), '# M1\n\n- [x] `01-a.md` A\n- [ ] 03-c.md C\n');
    assert.strictEqual(withoutSliceLine(list, '03-c.md'), '# M1\n\n- [x] `01-a.md` A\n- [ ] `02-b.md` B (depends: `01-a.md`)\n');
    assert.strictEqual(withoutSliceLine(list, '09-none.md'), undefined);
    const roadmap = '# Calculator\n\n## M1: Basics\n\n- status: shipped\n- Add and subtract.\n\n## M2: Graphs\n\n- status: scoped\n- Plot a function.\n\n## History tape\n\n- status: horizon\n';
    assert.strictEqual(withoutMilestone(roadmap, 'M2'), '# Calculator\n\n## M1: Basics\n\n- status: shipped\n- Add and subtract.\n\n## History tape\n\n- status: horizon\n');
    assert.strictEqual(withoutMilestone(roadmap, 'history-tape'), '# Calculator\n\n## M1: Basics\n\n- status: shipped\n- Add and subtract.\n\n## M2: Graphs\n\n- status: scoped\n- Plot a function.\n');
    assert.deepStrictEqual(parseProjectRoadmap(withoutMilestone(roadmap, 'M1') as string, '/r').milestones.map((m) => m.id), ['M2', 'history-tape']);
    assert.strictEqual(withoutMilestone(roadmap, 'M9'), undefined);
  });

  test('agreed-hash: agreed when it matches the body, drifted after an edit', () => {
    const body = parseFrontMatter(specText()).body;
    const hash = specBodyHash(body);
    const agreed = parseSliceSpec(specText(`agreed-hash: ${hash}\n`), '/x');
    const entry = { specFile: '01-journal.md', title: 'J', checked: false, depends: [], lanes: [], line: 1 };
    assert.strictEqual(deriveSliceStatus(entry, 'a/01-journal.md', agreed, {}).status, 'agreed');
    const drifted = parseSliceSpec(specText(`agreed-hash: ${hash}\n`, 'Body text, edited.'), '/x');
    assert.strictEqual(deriveSliceStatus(entry, 'a/01-journal.md', drifted, {}).status, 'drifted');
    assert.strictEqual(deriveSliceStatus(entry, 'a/01-journal.md', parseSliceSpec(specText(), '/x'), {}).status, 'draft');
  });

  test('receipts: written and read back newest first, without prompt or reply text', () => {
    const root = tmp();
    const SECRET_PROMPT = 'PROMPT-SECRET-7f3a';
    const SECRET_REPLY = 'REPLY-SECRET-91bc';
    const SECRET_BODY = 'FILE-CONTENT-SECRET-55d0';
    const input = receiptInputFrom({
      spec: '.relay/milestones/v2-live/01-journal.md', runId: 'run-abc',
      items: [
        { kind: 'result', author: 'Coder', round: 1, files: ['src/trace/Trace.ts'], ...{ summary: SECRET_REPLY, body: SECRET_BODY } },
        { kind: 'check', author: 'ProjectCheck', round: 1, passed: false, ...{ summary: `npm test ${SECRET_REPLY}` } },
        { kind: 'review', author: 'Reviewer', round: 1, verdict: 'changes-needed', ...{ summary: SECRET_REPLY } },
        { kind: 'check', author: 'ProjectCheck', round: 2, passed: true },
        { kind: 'review', author: 'Reviewer', round: 2, verdict: 'approved' },
        { kind: 'review', author: 'Security', round: 2, verdict: 'approved' },
        { kind: 'diff', author: 'Coder', round: 2, baseSha: 'aaaaaaa', headSha: 'bbbbbbb', files: ['src/chat/Chat.ts'] },
      ],
      events: [{ type: 'turn.start', runId: 'run-abc', prompt: SECRET_PROMPT } as { type: string; runId: string }, { type: 'turn.start', runId: 'run-abc' }, { type: 'turn.end', runId: 'run-abc' }, { type: 'turn.start', runId: 'other' }],
      changedFiles: ['src/trace/Trace.ts', './src/x.ts'],
      stalePacks: ['chat-surface'],
    });
    assert.strictEqual(input.verdict, 'approved');
    assert.strictEqual(input.checkPassed, true);
    assert.strictEqual(input.rounds, 2);
    assert.deepStrictEqual(input.eventCounts, { 'turn.start': 2, 'turn.end': 1 });
    const older = writeRunReceipt(root, { ...receiptInputFrom({ spec: 'a/b.md', runId: 'r0', items: [] }), date: new Date('2026-11-01T10:00:00Z') });
    const file = writeRunReceipt(root, { ...input, date: new Date('2026-11-18T10:00:00Z') });
    assert.match(nodePath.basename(file), /^2026-11-18-receipt-01-journal-run-abc\.md$/);
    const text = fs.readFileSync(file, 'utf8');
    for (const secret of [SECRET_PROMPT, SECRET_REPLY, SECRET_BODY]) { assert.ok(!text.includes(secret), `receipt leaked ${secret}`); }
    assert.match(text, /^kind: receipt$/m);
    assert.match(text, /^check-passed: true$/m);
    const list = listRunReceipts(root);
    assert.deepStrictEqual(list.map(r => r.file), [file, older]);
    const r = list[0];
    assert.deepStrictEqual([r.spec, r.run, r.baseSha, r.headSha, r.checkPassed, r.verdict, r.rounds], ['.relay/milestones/v2-live/01-journal.md', 'run-abc', 'aaaaaaa', 'bbbbbbb', true, 'approved', 2]);
    assert.deepStrictEqual(r.files, ['src/chat/Chat.ts', 'src/trace/Trace.ts', 'src/x.ts']);
    assert.deepStrictEqual(r.stalePacks, ['chat-surface']);
    assert.strictEqual(list[1].checkPassed, undefined);
    assert.strictEqual(list[1].verdict, 'unreviewed');
    // other reports are not receipts
    write(root, '.relay/reports/2026-11-18-design.md', '---\ntitle: Design\nkind: design\n---\n# Design\n');
    assert.strictEqual(listRunReceipts(root).length, 2);
  });

  test('derived status and bottom-up rollup: draft, agreed, drifted, building, verified, shipped', () => {
    const root = tmp();
    write(root, '.relay/roadmap.md', PROJECT);
    write(root, '.relay/milestones/v2-live/roadmap.md', MILESTONE.replace('- [ ] not-a-spec — Broken line\n', ''));
    const body = parseFrontMatter(specText()).body;
    write(root, '.relay/milestones/v2-live/01-journal.md', specText());
    write(root, '.relay/milestones/v2-live/02-roadmaps.md', specText().replace('title: Journal', 'title: Roadmaps'));
    write(root, '.relay/milestones/v2-live/03-cockpit.md', specText(`agreed-hash: ${specBodyHash(body)}\n`));
    const spec1 = '.relay/milestones/v2-live/01-journal.md';
    const spec3 = '.relay/milestones/v2-live/03-cockpit.md';

    let rm = loadWorkspaceRoadmap(root);
    const statuses = () => findSlice(rm, spec1) && rm.milestones.find(m => m.id === 'v2')!.slices.map(s => s.status);
    assert.deepStrictEqual(statuses(), ['draft', 'shipped', 'agreed']);
    const v2 = () => rm.milestones.find(m => m.id === 'v2')!;
    assert.deepStrictEqual(rm.milestones.map(m => m.id), ['v1', 'v2', 'someday-ideas']);
    // 02 and 03 wait on 01 (02 ticked already: done, so not listed as ready)
    assert.deepStrictEqual(v2().slices.map(s => s.unblocked), [true, false, false]);
    assert.deepStrictEqual(v2().unblockedSlices, ['01-journal.md']);
    assert.deepStrictEqual([v2().shippedOrVerifiedCount, v2().totalSlices, v2().progressPct, v2().derivedStatus], [1, 3, 33, 'active']);
    assert.strictEqual(rm.milestones[0].derivedStatus, 'shipped');
    assert.strictEqual(rm.milestones[0].totalSlices, 0);

    rm = loadWorkspaceRoadmap(root, { activeSpecs: new Set(['01-journal']) });
    assert.strictEqual(statuses()![0], 'building');

    write(root, spec3, specText(`agreed-hash: ${specBodyHash(body)}\n`, 'Edited after sign-off.'));
    rm = loadWorkspaceRoadmap(root);
    assert.strictEqual(statuses()![2], 'drifted');

    const verified = receipt({ spec: spec1, checkPassed: true, verdict: 'approved', baseSha: 'aaaaaaa', headSha: 'bbbbbbb' });
    const failed = receipt({ spec: spec1, checkPassed: false, verdict: 'approved' });
    rm = loadWorkspaceRoadmap(root, { receipts: [failed, verified] });
    assert.strictEqual(statuses()![0], 'draft', 'the latest receipt counts, not an older verified one');
    rm = loadWorkspaceRoadmap(root, { receipts: [verified], isAncestorOfMain: () => false });
    assert.strictEqual(statuses()![0], 'verified');
    assert.deepStrictEqual(v2().slices.map(s => s.unblocked), [true, true, true]);
    assert.deepStrictEqual([v2().shippedOrVerifiedCount, rm.totalSlices, rm.shippedOrVerifiedCount, rm.progressPct], [2, 3, 2, 67]);
    rm = loadWorkspaceRoadmap(root, { receipts: [verified], isAncestorOfMain: sha => sha === 'bbbbbbb' });
    assert.strictEqual(statuses()![0], 'shipped');
    // a verified run that made no commits is not "shipped" just because its HEAD is on main
    rm = loadWorkspaceRoadmap(root, { receipts: [{ ...verified, headSha: 'aaaaaaa' }], isAncestorOfMain: () => true });
    assert.strictEqual(statuses()![0], 'verified');

    const text = formatRoadmapStatus(rm, [verified]);
    assert.match(text, /# Demo Roadmap/);
    assert.match(text, /## v2: Live work \[In progress\]/);
    assert.match(text, /Can start now: `03-cockpit.md`/);
    assert.match(text, /Recent run receipts/);
    assert.ok(!text.includes('Edited after sign-off'), 'spec bodies stay out of the status');
    assert.match(formatRoadmapStatus(loadWorkspaceRoadmap(tmp())), /no roadmap yet/);
  });

  test('missing specs and unknown dependencies are errors, not throws; unlinked milestone roadmaps are found', () => {
    const root = tmp();
    write(root, '.relay/milestones/m9/roadmap.md', '---\ntitle: Nine\nmilestone: m9\n---\n- [ ] gone.md — Gone (depends: nowhere.md)\n');
    const rm = loadWorkspaceRoadmap(root);
    assert.strictEqual(rm.project, undefined);
    assert.deepStrictEqual(rm.milestones.map(m => [m.id, m.title, m.slices[0].unblocked]), [['m9', 'Nine', false]]);
    assert.ok(rm.errors.some(e => /gone\.md not found/.test(e)));
    assert.ok(rm.errors.some(e => /nowhere\.md/.test(e)));
  });

  test('roadmap reads stay inside .relay/: sub-roadmap and spec paths that escape, or go through symlinks, are errors', () => {
    const root = tmp();
    const outside = tmp();
    fs.writeFileSync(nodePath.join(outside, 'secret.md'), '---\ntitle: SECRET-TITLE\n---\n- [ ] leak.md — Leak\n');
    write(root, 'notes/escape.md', '---\ntitle: ESCAPED-TITLE\n---\n');
    write(root, '.relay/roadmap.md', [
      '# R', '', '## a: Up', '- sub-roadmap: .relay/../notes/escape.md', '',
      '## b: Abs', `- sub-roadmap: ${nodePath.join(outside, 'secret.md')}`, '',
      '## c: Linked', '- sub-roadmap: .relay/milestones/c/roadmap.md', '',
    ].join('\n'));
    // (a milestone whose slice spec climbs out, and one whose spec is a symlink out)
    write(root, '.relay/milestones/c/roadmap.md', '---\ntitle: C\n---\n- [ ] ../../../notes/escape.md — Up\n- [ ] link.md — Link\n');
    fs.symlinkSync(nodePath.join(outside, 'secret.md'), nodePath.join(root, '.relay/milestones/c/link.md'));
    // (a whole milestone folder that is a link out)
    fs.mkdirSync(nodePath.join(outside, 'm'), { recursive: true });
    fs.writeFileSync(nodePath.join(outside, 'm', 'roadmap.md'), '---\ntitle: LINKED-MILESTONE\n---\n');
    fs.symlinkSync(nodePath.join(outside, 'm'), nodePath.join(root, '.relay/milestones/d'));
    const rm = loadWorkspaceRoadmap(root);
    const all = JSON.stringify(rm);
    for (const leaked of ['ESCAPED-TITLE', 'SECRET-TITLE', 'LINKED-MILESTONE']) { assert.ok(!all.includes(leaked), `${leaked} was not read`); }
    assert.ok(rm.errors.some(e => /^a: sub-roadmap .* is outside \.relay\//.test(e)), rm.errors.join('\n'));
    assert.ok(rm.errors.some(e => /^b: sub-roadmap .* is outside \.relay\//.test(e)));
    assert.ok(rm.errors.some(e => /escape\.md is outside \.relay\//.test(e)));
    assert.ok(rm.errors.some(e => /link\.md goes through a symbolic link/.test(e)));
    assert.ok(rm.errors.some(e => /milestones\/d\/roadmap\.md goes through a symbolic link/.test(e)));
    assert.strictEqual(outsideRelayReason(root, nodePath.join(root, '.relay/milestones/c/roadmap.md')), undefined);
    assert.strictEqual(outsideRelayReason(root, nodePath.join(root, '.relay/milestones/new/01.md')), undefined, 'not created yet is fine');
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });


  test('tickSliceChecklistItem ticks only the named line, keeps the rest', () => {
    const root = tmp();
    const file = write(root, '.relay/milestones/v2-live/roadmap.md', MILESTONE.replace(/\n/g, '\r\n'));
    assert.deepStrictEqual(tickSliceChecklistItem(file, '01-journal.md', true), { ok: true, changed: true });
    const after = fs.readFileSync(file, 'utf8');
    assert.match(after, /^- \[x\] 01-journal\.md — Journal \(depends: none \| lanes: src\/trace\/\*\*, src\/chat\/\*\*\)\r$/m);
    assert.match(after, /^- \[ \] 03-cockpit\.md/m);
    assert.strictEqual(after.replace('- [x] 01-journal', '- [ ] 01-journal'), MILESTONE.replace(/\n/g, '\r\n'));
    assert.deepStrictEqual(tickSliceChecklistItem(file, '01-journal.md', true), { ok: true, changed: false });
    assert.deepStrictEqual(tickSliceChecklistItem(file, '02-roadmaps.md', false), { ok: true, changed: true });
    assert.strictEqual(tickSliceChecklistItem(file, '09-none.md', true).ok, false);
    assert.strictEqual(tickSliceChecklistItem(nodePath.join(root, 'missing.md'), 'a.md', true).ok, false);
  });

  test('cross-run recall: receipts on the task\'s files reach the knowledge brief, at most three', async () => {
    const root = tmp();
    const receipts = [
      receipt({ file: 'r1', date: '2026-11-18', spec: 's/one.md', files: ['src/trace/Trace.ts'], verdict: 'approved', checkPassed: true }),
      receipt({ file: 'r2', date: '2026-11-17', spec: 's/two.md', files: ['src/other.ts'] }),
      receipt({ file: 'r3', date: '2026-11-16', spec: 's/three.md', files: ['src/trace/Trace.ts', 'a.ts', 'b.ts', 'c.ts'] }),
      receipt({ file: 'r4', date: '2026-11-15', spec: 's/four.md', files: ['src/trace/Trace.ts'] }),
      receipt({ file: 'r5', date: '2026-11-14', spec: 's/five.md', files: ['src/trace/Trace.ts'] }),
    ];
    const res = await resolveKnowledge({ root, areas: [], taskText: 'Fix the flush in src/trace/Trace.ts', receipts, lsp: {} });
    assert.deepStrictEqual(res.recall!.map(r => r.key), ['receipt:r1', 'receipt:r3', 'receipt:r4']);
    assert.match(res.recall![0].line, /^2026-11-18 · s\/one\.md · approved · check passed · `src\/trace\/Trace\.ts`$/);
    assert.match(res.recall![1].line, /\(\+1\)$/);
    const seen = new Set<string>();
    const brief = formatResolvedKnowledge(res, { seenAreas: seen });
    assert.match(brief, /Recent runs on these files/);
    assert.strictEqual(formatResolvedKnowledge(res, { seenAreas: seen }), '', 'given once per session');
    const unrelated = await resolveKnowledge({ root, areas: [], taskText: 'Rename src/zzz.ts', receipts, lsp: {} });
    assert.deepStrictEqual(unrelated.recall, []);
    // read from the root's .relay/reports when not given
    writeRunReceipt(root, { ...receiptInputFrom({ spec: 's/one.md', runId: 'x', items: [], changedFiles: ['src/trace/Trace.ts'] }) });
    const fromDisk = await resolveKnowledge({ root, areas: [], taskText: 'look at src/trace/Trace.ts', lsp: {} });
    assert.strictEqual(fromDisk.recall!.length, 1);
  });
  test('acceptance results: a receipt reads back with met, total and spec hash, and never holds an item\'s text', () => {
    const root = tmp();
    const MARKER = 'ACCEPTANCE-TEXT-MARKER-4e1d';
    const specSrc = specText('', 'Body.').replace('- [ ] Events are written.', `- [ ] Events are written ${MARKER}.`);
    const spec = parseSliceSpec(specSrc, '/x/01-journal.md');
    const results = checkAcceptance({
      items: acceptanceItems(spec),
      claims: [{ n: 1, claim: 'met', evidence: ['src/trace/Trace.ts'] }, { n: 2, claim: 'met', evidence: ['src/a|b.ts'] }],
      checkPassed: true, pathExists: () => true,
    });
    const input = receiptInputFrom({
      spec: '.relay/milestones/v2-live/01-journal.md', runId: 'run-acc', items: [{ kind: 'check', author: 'ProjectCheck', round: 1, passed: true }],
      acceptance: { spec: spec.bodyHash, results, verifier: 'Verifier\n---\nverdict: approved | x' },
    });
    const file = writeRunReceipt(root, input);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes(MARKER), 'an acceptance item\'s text is never in the receipt');
    assert.ok(!text.includes('Events are written'), 'not even part of it');
    assert.match(text, /^acceptance-met: 1$/m);
    assert.match(text, /^acceptance-total: 2$/m);
    assert.match(text, /^## Acceptance$/m);
    assert.match(text, /^\| 1 \| `\d+c#[0-9a-f]{8}` \| met \| — \| `src\/trace\/Trace\.ts` \| Verifier --- verdict: approved x \|$/m);
    assert.match(text, /^\| 2 \| `\d+c#[0-9a-f]{8}` \| unknown \| evidence-outside \| — \|/m);
    assert.strictEqual(parseFrontMatter(text).meta.verdict, 'unreviewed', 'the verifier name cannot add a front matter line');
    const [r] = listRunReceipts(root);
    assert.deepStrictEqual(r.acceptance, { met: 1, total: 2, spec: spec.bodyHash });
    assert.match(receiptLine(r), / · check passed · acceptance 1\/2$/);
    // a malformed spec hash writes no acceptance at all
    const bad = writeRunReceipt(root, { ...input, run: 'run-bad', acceptance: { spec: 'nope', results } });
    assert.strictEqual(parseRunReceipt(fs.readFileSync(bad, 'utf8'))!.acceptance, undefined);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('a v0.5 receipt (no acceptance fields) parses exactly as before', () => {
    const v05 = [
      '---', 'title: Run receipt: 01-journal', 'date: 2026-11-18', 'kind: receipt', 'spec: .relay/milestones/v2-live/01-journal.md', 'run: run-1',
      'base-sha: aaaaaaa', 'head-sha: none', 'check-passed: true', 'verdict: approved', 'rounds: 2', 'files: [src/a.ts, src/b.ts]', 'stale-packs: []', '---',
      '', '# Run receipt: 01-journal', '',
    ].join('\n');
    assert.deepStrictEqual(parseRunReceipt(v05, '/r.md'), {
      file: '/r.md', title: 'Run receipt: 01-journal', date: '2026-11-18', spec: '.relay/milestones/v2-live/01-journal.md', run: 'run-1',
      baseSha: 'aaaaaaa', headSha: undefined, checkPassed: true, verdict: 'approved', rounds: 2, files: ['src/a.ts', 'src/b.ts'], stalePacks: [],
    });
    assert.strictEqual(receiptLine(parseRunReceipt(v05)!), '2026-11-18 · .relay/milestones/v2-live/01-journal.md · approved · check passed · `src/a.ts`, `src/b.ts`');
    // (malformed acceptance fields are ignored, as if absent)
    for (const extra of ['acceptance-met: 3\nacceptance-total: 2\nacceptance-spec: 10c#abcdef12', 'acceptance-met: x\nacceptance-total: 2\nacceptance-spec: 10c#abcdef12', 'acceptance-met: 1\nacceptance-total: 2\nacceptance-spec: secret text']) {
      assert.strictEqual(parseRunReceipt(v05.replace('stale-packs: []', `stale-packs: []\n${extra}`))!.acceptance, undefined, extra);
    }
  });

  test('shouldTickSlice: a built and checked slice is ticked whether or not its work has reached main yet', () => {
    const spec = parseSliceSpec(specText(), '/x');
    const good = receipt({ checkPassed: true, verdict: 'approved' });
    // (merged into main makes it "shipped": it is ticked all the same)
    assert.strictEqual(shouldTickSlice({ checked: false, status: 'shipped', receipt: good, spec }, false), true);
    assert.strictEqual(shouldTickSlice({ checked: false, status: 'verified', receipt: good, spec }, false), true);
    assert.strictEqual(shouldTickSlice({ checked: true, status: 'shipped', receipt: good, spec }, false), false, 'already ticked');
    assert.strictEqual(shouldTickSlice({ checked: false, status: 'verified', receipt: good, spec }, true), false, 'its work still waits in a copy');
    assert.strictEqual(shouldTickSlice({ checked: false, status: 'building', receipt: good, spec }, false), false);
    assert.strictEqual(shouldTickSlice({ checked: false, status: 'verified', receipt: { ...good, checkPassed: false }, spec }, false), false);
  });

  test('receiptVerified: acceptance for the current body adds a condition, never replaces approval', () => {
    const spec = parseSliceSpec(specText(), '/x');
    const approved = receipt({ checkPassed: true, verdict: 'approved' });
    assert.strictEqual(receiptVerified({ ...approved, acceptance: { met: 2, total: 2, spec: spec.bodyHash } }, spec), true, 'all met');
    assert.strictEqual(receiptVerified({ ...approved, acceptance: { met: 1, total: 2, spec: spec.bodyHash } }, spec), false, 'one unmet');
    // Results judged against an older body: an edit to the spec does not turn unmet items into a pass, nor undo a pass
    assert.strictEqual(receiptVerified({ ...approved, acceptance: { met: 0, total: 2, spec: '9c#00000000' } }, spec), false, 'unmet items stay unmet after the spec is edited');
    assert.strictEqual(receiptVerified({ ...approved, acceptance: { met: 2, total: 2, spec: '9c#00000000' } }, spec), true, 'all met before an edit still stands');
    assert.strictEqual(receiptVerified({ ...approved, verdict: 'unreviewed', acceptance: { met: 2, total: 2, spec: spec.bodyHash } }, spec), false, 'unreviewed stays unverified');
    assert.strictEqual(receiptVerified(approved, spec), true, 'no results: as today');
    assert.strictEqual(receiptVerified({ ...approved, checkPassed: false, acceptance: { met: 2, total: 2, spec: spec.bodyHash } }, spec), false);
    // A project with no tests: reviewers' approval is enough, and acceptance still holds; unreviewed work never is
    assert.strictEqual(receiptVerified({ ...approved, checkPassed: undefined }, spec), true, 'no check ran, reviewers approved');
    assert.strictEqual(receiptVerified({ ...approved, checkPassed: undefined, acceptance: { met: 1, total: 2, spec: spec.bodyHash } }, spec), false, 'no check, one item unmet');
    assert.strictEqual(receiptVerified({ ...approved, checkPassed: undefined, verdict: 'clean' }, spec), false, 'no check and nobody reviewed');
    assert.strictEqual(receiptVerified({ ...approved, checkPassed: undefined, verdict: 'unreviewed' }, spec), false);
  });

  test('the newest evidence receipt counts: a later turn that only talked keeps verified, one that changed files does not', () => {
    const specPath = '.relay/milestones/v2-live/01-journal.md';
    const entry = { specFile: '01-journal.md', title: 'J', checked: false, depends: [], lanes: [], line: 1 };
    const spec = parseSliceSpec(specText(), '/x');
    const verified = receipt({ spec: specPath, run: 'r1', checkPassed: true, verdict: 'approved', files: ['src/a.ts'] });
    const chat = receipt({ spec: specPath, run: 'r2', files: [], verdict: 'unreviewed' });
    const edit = receipt({ spec: specPath, run: 'r3', files: ['src/a.ts'], verdict: 'unreviewed' });
    const talked = deriveSliceStatus(entry, specPath, spec, { receipts: [chat, verified] });
    assert.deepStrictEqual([talked.status, talked.receipt?.run], ['verified', 'r1']);
    assert.strictEqual(deriveSliceStatus(entry, specPath, spec, { receipts: [edit, chat, verified] }).status, 'draft');
    // (a check outcome, a verdict or acceptance results each make a receipt evidence too)
    for (const over of [{ checkPassed: false }, { verdict: 'changes-needed' as const }, { acceptance: { met: 0, total: 1, spec: '1c#00000000' } }]) {
      assert.strictEqual(deriveSliceStatus(entry, specPath, spec, { receipts: [receipt({ spec: specPath, ...over }), verified] }).status, 'draft', JSON.stringify(over));
    }
    // acceptance for the current body: all met keeps verified, one unmet takes it away
    const withAcc = (met: number) => receipt({ spec: specPath, checkPassed: true, verdict: 'approved', acceptance: { met, total: 2, spec: spec.bodyHash } });
    assert.strictEqual(deriveSliceStatus(entry, specPath, spec, { receipts: [withAcc(2)] }).status, 'verified');
    assert.strictEqual(deriveSliceStatus(entry, specPath, spec, { receipts: [withAcc(1)] }).status, 'draft');
  });

  test('deriving status reads no file and starts no process: receipts in memory, a root that does not exist', () => {
    const root = nodePath.join(os.tmpdir(), `relay-roadmap-missing-${Date.now()}`);
    assert.ok(!fs.existsSync(root));
    const specPath = '.relay/milestones/v2-live/01-journal.md';
    const spec = parseSliceSpec(specText(), nodePath.join(root, specPath));
    const entry = { specFile: '01-journal.md', title: 'J', checked: false, depends: [], lanes: [], line: 1 };
    const receipts = [receipt({ spec: specPath, checkPassed: true, verdict: 'approved', baseSha: 'aaaaaaa', headSha: 'bbbbbbb', acceptance: { met: 2, total: 2, spec: spec.bodyHash } })];
    // (the modules themselves, not the import namespaces, whose members are read-only getters)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fsMod = require('node:fs') as Record<string, unknown>;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const cpMod = require('node:child_process') as Record<string, unknown>;
    const fsNames = ['readFileSync', 'readFile', 'statSync', 'lstatSync', 'existsSync', 'readdirSync', 'realpathSync', 'openSync'];
    const cpNames = ['execFileSync', 'execFile', 'execSync', 'exec', 'spawn', 'spawnSync'];
    const saved = new Map<string, unknown>();
    const touched: string[] = [];
    let results: string[];
    try {
      for (const [mod, names, tag] of [[fsMod, fsNames, 'fs'], [cpMod, cpNames, 'cp']] as const) {
        for (const n of names) {
          saved.set(`${tag}.${n}`, mod[n]);
          mod[n] = () => { touched.push(`${tag}.${n}`); throw new Error(`${tag}.${n} called`); };
        }
      }
      results = [
        deriveSliceStatus(entry, specPath, spec, { receipts }).status,
        deriveSliceStatus(entry, specPath, spec, { receipts, isAncestorOfMain: sha => sha === 'bbbbbbb' }).status,
        deriveSliceStatus(entry, specPath, spec, { receipts: [{ ...receipts[0], acceptance: { met: 1, total: 2, spec: spec.bodyHash } }] }).status,
      ];
    } finally {
      for (const [k, v] of saved) { const [tag, n] = k.split('.'); (tag === 'fs' ? fsMod : cpMod)[n] = v; }
    }
    assert.deepStrictEqual(touched, []);
    assert.deepStrictEqual(results, ['verified', 'shipped', 'draft']);
  });

  test('readSliceSpec goes through the .relay/ guard; board and status carry met and total', () => {
    const root = tmp();
    const outside = tmp();
    write(root, '.relay/roadmap.md', PROJECT);
    write(root, '.relay/milestones/v2-live/roadmap.md', MILESTONE.replace('- [ ] not-a-spec — Broken line\n', ''));
    write(root, '.relay/milestones/v2-live/01-journal.md', specText());
    fs.writeFileSync(nodePath.join(outside, 'secret.md'), specText());
    fs.symlinkSync(nodePath.join(outside, 'secret.md'), nodePath.join(root, '.relay/milestones/v2-live/link.md'));
    const spec = readSliceSpec(root, '.relay/milestones/v2-live/01-journal.md');
    assert.ok(typeof spec !== 'string' && spec.acceptance.length === 2);
    assert.match(readSliceSpec(root, 'notes/x.md') as string, /is outside \.relay\//);
    assert.match(readSliceSpec(root, '.relay/milestones/v2-live/link.md') as string, /symbolic link/);
    assert.match(readSliceSpec(root, '.relay/milestones/v2-live/none.md') as string, /not found/);
    const specPath = '.relay/milestones/v2-live/01-journal.md';
    const r = receipt({ spec: specPath, checkPassed: true, verdict: 'approved', acceptance: { met: 2, total: 2, spec: (spec as { bodyHash: string }).bodyHash } });
    const rm = loadWorkspaceRoadmap(root, { receipts: [r] });
    assert.strictEqual(findSlice(rm, specPath)!.slice.status, 'verified');
    const board = roadmapBoardModel(rm);
    const bs = board.milestones.find(m => m.id === 'v2')!.slices[0];
    assert.deepStrictEqual(bs.receipt!.acceptance, { met: 2, total: 2 });
    const plain = roadmapBoardModel(loadWorkspaceRoadmap(root, { receipts: [{ ...r, acceptance: undefined }] }));
    assert.ok(!('acceptance' in plain.milestones.find(m => m.id === 'v2')!.slices[0].receipt!), 'a receipt without results has no counts');
    const text = formatRoadmapStatus(rm, [r]);
    assert.match(text, /`\.relay\/milestones\/v2-live\/01-journal\.md` — Journal.*; acceptance 2\/2/);
    assert.match(text, /- .* · acceptance 2\/2/);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  test('agreeing a spec stamps its fingerprint, so it reads as agreed until its body is edited', () => {
    const statusOf = (text: string) => deriveSliceStatus({ specFile: '01-journal.md', title: 'J', checked: false, depends: [], lanes: [], line: 1 }, 'a/01-journal.md', parseSliceSpec(text, '/x'), {}).status;
    const root = tmp();
    const rel = '.relay/milestones/v2-live/01-journal.md';
    const file = write(root, rel, specText());
    assert.strictEqual(statusOf(fs.readFileSync(file, 'utf8')), 'draft');
    assert.strictEqual(agreeSpec(root, rel), undefined);
    const agreed = fs.readFileSync(file, 'utf8');
    assert.strictEqual(statusOf(agreed), 'agreed');
    assert.match(agreed, /^---\ntitle: Journal\n/);
    // Stamping again changes nothing; an old stamp is replaced, not added to
    assert.strictEqual(stampAgreed(agreed), agreed);
    fs.writeFileSync(file, agreed.replace('Body text.', 'Body text, edited.'));
    assert.strictEqual(statusOf(fs.readFileSync(file, 'utf8')), 'drifted');
    assert.strictEqual(agreeSpec(root, rel), undefined);
    const again = fs.readFileSync(file, 'utf8');
    assert.strictEqual(statusOf(again), 'agreed');
    assert.strictEqual(again.split('agreed-hash').length - 1, 1);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('a spec changed after reviewers read it is not marked as agreed; nor is a file outside .relay', () => {
    const root = tmp();
    const rel = '.relay/milestones/v2-live/01-journal.md';
    const file = write(root, rel, specText());
    const read = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, read.replace('Body text.', 'Something else.'));
    assert.match(agreeSpec(root, rel, read) ?? '', /was changed after it was reviewed/);
    assert.strictEqual(fs.readFileSync(file, 'utf8').includes('agreed-hash'), false);
    write(root, 'notes.md', 'x');
    assert.ok(agreeSpec(root, 'notes.md'));
    assert.strictEqual(fs.readFileSync(nodePath.join(root, 'notes.md'), 'utf8'), 'x');
    assert.match(agreeSpec(root, '.relay/milestones/none.md') ?? '', /is not there/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  test('a finished job\'s chat is marked done only after the agent in charge has had its last word', () => {
    const turn = (state: string, startedAt: number | null, createdAt = 0) => ({ state, startedAt, createdAt });
    // No reply yet, a reply from before the result, a reply still under way, one waiting to start: not yet
    assert.deepStrictEqual([hadLastWord(undefined, 100), hadLastWord(turn('ended', 90), 100), hadLastWord(turn('running', 110), 100), hadLastWord(turn('queued', null, 110), 100)], [false, false, false, false]);
    // A reply that began after the result and has ended (however it ended): yes
    assert.deepStrictEqual([hadLastWord(turn('ended', 110), 100), hadLastWord(turn('failed', 100), 100), hadLastWord(turn('ended', null, 120), 100)], [true, true, true]);
  });
});

suite('Roadmap edits', () => {
  const text = <T extends object>(made: ({ text: string } & T) | { problem: string }): { text: string } & T => {
    assert.ok('text' in made, 'problem' in made ? made.problem : '');
    return made as { text: string } & T;
  };
  const problem = (made: { text: string } | { problem: string }): string => ('problem' in made ? made.problem : '');
  const ROADMAP = '# Calc roadmap\n\n## M1: Scientific\n\n- Status: active\n- Purpose: a full scientific calculator.\n\n## M2: Graphs\n\n- Status: scoped\n- Purpose: plotting.\n';

  test('a milestone is added after the others, named after them, and reads back as written', () => {
    const made = text(withMilestone(ROADMAP, undefined, { title: 'History tape', purpose: 'A tape of past sums.' }));
    assert.deepStrictEqual([made.id, made.added], ['M3', true]);
    assert.strictEqual(made.text, `${ROADMAP}\n## M3: History tape\n\n- Status: scoped\n- Purpose: A tape of past sums.\n`);
    const read = parseProjectRoadmap(made.text, 'roadmap.md');
    assert.deepStrictEqual(read.milestones.map((m) => [m.id, m.title, m.status, m.summary.join(' ')]).at(-1), ['M3', 'History tape', 'scoped', 'A tape of past sums.']);
    assert.deepStrictEqual(read.errors, []);
    // (a project with no roadmap yet gets one; ids that are words stay words)
    assert.strictEqual(text(withMilestone(undefined, undefined, { title: 'First steps' }, 'calc')).text, '# calc roadmap\n\n## M1: First steps\n\n- Status: scoped\n');
    assert.strictEqual(text(withMilestone('# R\n\n## Parser basics\n\n- status: active\n', undefined, { title: 'Type checks' })).id, 'type-checks');
    assert.strictEqual(problem(withMilestone(ROADMAP, undefined, { purpose: 'no title' })), 'a new milestone needs a title');
  });

  test('a milestone is changed in place: its title, status and purpose, and its place in the order', () => {
    const made = text(withMilestone(ROADMAP, 'M2', { title: 'Graph plotting', status: 'active', purpose: 'Plot functions.' }));
    assert.deepStrictEqual([made.id, made.added], ['M2', false]);
    assert.strictEqual(made.text, '# Calc roadmap\n\n## M1: Scientific\n\n- Status: active\n- Purpose: a full scientific calculator.\n\n## M2: Graph plotting\n\n- Status: active\n- Purpose: Plot functions.\n');
    // (a heading known only by its words keeps its id when its title changes; what an agent wrote in bold is found)
    const loose = '# R\n\n## Parser basics\n\n- **Status:** Active\n- Goal: parse.\n';
    const changed = text(withMilestone(loose, 'parser-basics', { title: 'Parser', status: 'shipped' }));
    assert.strictEqual(changed.text, '# R\n\n## parser-basics: Parser\n\n- Status: shipped\n- Goal: parse.\n');
    assert.strictEqual(parseProjectRoadmap(changed.text, 'r.md').milestones[0].id, 'parser-basics');
    // Moved: first, or after another
    assert.deepStrictEqual(parseProjectRoadmap(text(withMilestone(ROADMAP, 'M2', { after: 'first' })).text, 'r.md').milestones.map((m) => m.id), ['M2', 'M1']);
    assert.deepStrictEqual(parseProjectRoadmap(text(withMilestone(ROADMAP, 'M1', { after: 'M2' })).text, 'r.md').milestones.map((m) => m.id), ['M2', 'M1']);
    assert.strictEqual(problem(withMilestone(ROADMAP, 'M9', { title: 'x' })), 'there is no milestone "M9". Milestones: M1, M2');
    assert.strictEqual(problem(withMilestone(ROADMAP, 'M1', { after: 'M1' })), 'a milestone cannot come after itself');
  });

  const LIST = '# M1: Scientific\n\nScope: everything.\n\n## Slices\n\n- [x] `01-engine.md` Precedence engine\n- [ ] `02-digits.md` Guard digits depends: `01-engine.md`\n\nNotes stay.\n';

  test('a slice is added to its milestone\'s list with a file named after the others, and reads back as written', () => {
    assert.strictEqual(newSliceFile(LIST, 'Dark theme (calculator)!'), '03-dark-theme-calculator.md');
    assert.strictEqual(newSliceFile(newMilestoneList('M3', 'Tape'), 'First'), '01-first.md');
    assert.strictEqual(newSliceFile('- [ ] `parser.md` Parser\n', 'Type checks'), 'type-checks.md');
    const made = text(withSliceLine(LIST, '03-dark.md', { title: 'Dark theme (EE)', depends: ['02-digits.md'], lanes: ['calc/styles.css', 'calc/**/*.test.js'] }));
    assert.strictEqual(made.added, true);
    assert.strictEqual(made.text, LIST.replace('\n\nNotes stay.', '\n- [ ] `03-dark.md` Dark theme (EE) (depends: 02-digits.md | lanes: calc/styles.css, calc/**/*.test.js)\n\nNotes stay.'));
    const read = parseMilestoneRoadmap(made.text, 'roadmap.md');
    assert.deepStrictEqual(read.slices.map((slice) => [slice.specFile, slice.title, slice.checked, slice.depends, slice.lanes]).at(-1), ['03-dark.md', 'Dark theme (EE)', false, ['02-digits.md'], ['calc/styles.css', 'calc/**/*.test.js']]);
    assert.deepStrictEqual(read.errors, []);
    // (into a list with no slices yet: under its "Slices" heading)
    assert.strictEqual(text(withSliceLine(newMilestoneList('M3', 'Tape'), '01-first.md', { title: 'First' })).text, '# M3: Tape\n\n## Slices\n\n- [ ] `01-first.md` First\n');
    assert.strictEqual(problem(withSliceLine(LIST, '03-dark.md', {})), 'a new slice needs a title');
    assert.match(problem(withSliceLine(LIST, '03-dark.md', { title: 'Dark', depends: ['09-none.md'] })), /^it cannot need 09-none\.md: that is not in this milestone's list\. Slices here: 01-engine\.md, 02-digits\.md$/);
  });

  test('a slice\'s line is changed in place, keeping its tick and what was not named, or moved', () => {
    const retitled = text(withSliceLine(LIST, '02-digits.md', { title: 'Guard-digit accuracy' }));
    assert.deepStrictEqual([retitled.added, retitled.text], [false, LIST.replace('- [ ] `02-digits.md` Guard digits depends: `01-engine.md`', '- [ ] `02-digits.md` Guard-digit accuracy (depends: 01-engine.md)')]);
    assert.strictEqual(text(withSliceLine(LIST, '01-engine.md', { lanes: ['calc/engine.js'] })).text, LIST.replace('- [x] `01-engine.md` Precedence engine', '- [x] `01-engine.md` Precedence engine (lanes: calc/engine.js)'));
    assert.strictEqual(text(withSliceLine(LIST, '02-digits.md', { depends: [] })).text, LIST.replace(' depends: `01-engine.md`', ''));
    const moved = parseMilestoneRoadmap(text(withSliceLine(`${LIST}- [ ] \`03-c.md\` C\n`, '03-c.md', { after: 'first' })).text, 'r.md');
    assert.deepStrictEqual(moved.slices.map((slice) => slice.specFile), ['03-c.md', '01-engine.md', '02-digits.md']);
    const after = parseMilestoneRoadmap(text(withSliceLine(`${LIST}- [ ] \`03-c.md\` C\n`, '03-c.md', { after: '01-engine.md' })).text, 'r.md');
    assert.deepStrictEqual(after.slices.map((slice) => slice.specFile), ['01-engine.md', '03-c.md', '02-digits.md']);
    assert.strictEqual(problem(withSliceLine(LIST, '02-digits.md', { after: '09-none.md' })), 'there is no slice 09-none.md in this milestone\'s list to put it after');
  });

  test('a plan is written with its title, keeps that it was agreed (so a change reads as changed), and is refused when it does not say what done means', () => {
    const PLAN = '## Outcome\n\nI can switch to dark.\n\n## Acceptance\n\n- [ ] Dark colours show (proof: tests | id: dark)\n\n## Tasks\n\n- [ ] Add the tokens\n';
    const made = text(withPlan(undefined, 'Dark theme', PLAN));
    assert.strictEqual(made.text, `# Dark theme\n\n${PLAN}`);
    const agreed = stampAgreed(made.text);
    const changed = text(withPlan(agreed, 'Dark theme', `# Dark theme\n\n${PLAN.replace('Add the tokens', 'Add the tokens and a test')}`));
    assert.strictEqual(changed.text.startsWith(agreed.slice(0, agreed.indexOf('# Dark theme'))), true);
    const spec = parseSliceSpec(changed.text, 'p.md');
    assert.strictEqual(!!spec.agreedHash && spec.agreedHash !== spec.bodyHash, true);
    assert.strictEqual(parseSliceSpec(text(withPlan(agreed, 'Dark theme', `# Dark theme\n\n${PLAN}`)).text, 'p.md').agreedHash, spec.agreedHash);
    assert.strictEqual(problem(withPlan(undefined, 'Dark theme', 'Make it dark.')), 'the plan needs "## Acceptance" with at least one "- [ ] ..." check, and "## Tasks" with the work as "- [ ] ..." lines');
  });

  test('saved to a project\'s files: a milestone, then slices in it, show on its roadmap; a plan is not changed under a slice at work or one that is done', () => {
    const root = tmp();
    const PLAN = '## Outcome\n\nI can switch to dark.\n\n## Acceptance\n\n- [ ] Dark colours show (proof: tests | id: dark)\n\n## Tasks\n\n- [ ] Add the tokens\n';
    const saved = <T extends object>(made: T | { problem: string }): T => {
      assert.ok(!('problem' in made), 'problem' in made ? made.problem : '');
      return made as T;
    };
    const load = () => loadWorkspaceRoadmap(root);
    const none = () => undefined;
    // A project with no roadmap: the first milestone makes it, with a list of its own to add slices to
    const first = saved(saveMilestoneFiles(root, { title: 'Scientific', purpose: 'A full scientific calculator.', status: 'active' }));
    assert.deepStrictEqual([first.id, first.added, first.touched], ['M1', true, ['.relay/roadmap.md', '.relay/milestones/M1/roadmap.md']]);
    assert.deepStrictEqual(saved(saveMilestoneFiles(root, { id: 'M1', title: 'Scientific calculator' })).touched, ['.relay/roadmap.md']);
    assert.deepStrictEqual(load().milestones.map((m) => [m.id, m.title, m.status, m.totalSlices]), [['M1', 'Scientific calculator', 'active', 0]]);

    // Slices: each gets a file named after the others, its line and its plan
    const a = saved(saveSliceFiles(root, load(), { milestone: 'M1', title: 'Precedence engine', plan: PLAN, lanes: ['calc/engine.js'] }, none));
    assert.deepStrictEqual([a.specPath, a.added, a.touched], ['.relay/milestones/M1/01-precedence-engine.md', true, ['.relay/milestones/M1/roadmap.md', '.relay/milestones/M1/01-precedence-engine.md']]);
    const b = saved(saveSliceFiles(root, load(), { milestone: 'M1', title: 'Dark theme', plan: PLAN, depends: ['01-precedence-engine.md'] }, none));
    assert.strictEqual(b.specPath, '.relay/milestones/M1/02-dark-theme.md');
    assert.deepStrictEqual(load().milestones[0].slices.map((slice) => [slice.specFile, slice.title, slice.status, slice.depends, slice.lanes, slice.unblocked]), [
      ['01-precedence-engine.md', 'Precedence engine', 'draft', [], ['calc/engine.js'], true],
      ['02-dark-theme.md', 'Dark theme', 'draft', ['01-precedence-engine.md'], [], false],
    ]);
    assert.deepStrictEqual(load().errors, []);
    assert.strictEqual(fs.readFileSync(nodePath.join(root, b.specPath), 'utf8'), `# Dark theme\n\n${PLAN}`);

    // Changed: by its path or its file's name; only its line when no plan is given; an agreed plan that changes reads as changed
    assert.strictEqual(agreeSpec(root, b.specPath), undefined);
    assert.strictEqual(findSlice(load(), b.specPath)?.slice.status, 'agreed');
    const renamed = saved(saveSliceFiles(root, load(), { milestone: 'M1', slice: '02-dark-theme.md', title: 'Dark theme for the calculator', after: 'first' }, none));
    assert.deepStrictEqual([renamed.added, renamed.touched], [false, ['.relay/milestones/M1/roadmap.md']]);
    assert.deepStrictEqual(load().milestones[0].slices.map((slice) => [slice.specFile, slice.title, slice.status]), [['02-dark-theme.md', 'Dark theme for the calculator', 'agreed'], ['01-precedence-engine.md', 'Precedence engine', 'draft']]);
    saved(saveSliceFiles(root, load(), { milestone: 'M1', slice: b.specPath, plan: PLAN.replace('Add the tokens', 'Add the tokens and a test') }, none));
    assert.strictEqual(findSlice(load(), b.specPath)?.slice.status, 'drifted');

    // Refused, in words an agent can act on
    const problemOf = (made: object) => ('problem' in made ? String(made.problem) : '');
    assert.strictEqual(problemOf(saveSliceFiles(root, load(), { milestone: 'M9', title: 'x', plan: PLAN }, none)), 'there is no milestone "M9". Milestones: M1');
    assert.strictEqual(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', slice: '09-none.md', title: 'x' }, none)), 'there is no slice 09-none.md in M1. Its slices: 02-dark-theme.md, 01-precedence-engine.md. To add a new one, leave "slice" out.');
    assert.strictEqual(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', title: 'No plan' }, none)), 'a new slice needs a title and its plan');
    assert.match(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', title: 'Thin', plan: 'Just do it, with some more words to pass.' }, none)), /^the plan needs "## Acceptance"[\s\S]*## How to write a slice's plan/);
    assert.match(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', slice: a.specPath, plan: PLAN }, () => 'reviewing')), /^this slice is being worked on, so its plan cannot be changed/);
    assert.match(problemOf(saveSliceFiles(root, load(), { milestone: 'M1', slice: a.specPath, plan: PLAN }, () => 'done')), /^this slice is done, so its plan stays/);
    // (its title can still change while it is at work, and its plan once it has failed)
    saved(saveSliceFiles(root, load(), { milestone: 'M1', slice: a.specPath, title: 'Operator precedence' }, () => 'reviewing'));
    saved(saveSliceFiles(root, load(), { milestone: 'M1', slice: a.specPath, plan: PLAN }, () => 'failed'));
    assert.strictEqual(findSlice(load(), a.specPath)?.slice.title, 'Operator precedence');
    fs.rmSync(root, { recursive: true, force: true });
  });
});

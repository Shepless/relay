import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import {
  deriveSliceStatus, findSlice, formatRoadmapStatus, loadWorkspaceRoadmap, parseMilestoneRoadmap, parseProjectRoadmap,
  outsideRelayReason, parseSliceSpec, specBodyHash, tickSliceChecklistItem,
} from '../roadmap/Roadmap';
import { isMilestoneId } from '../roadmap/RoadmapCommands';
import { listRunReceipts, receiptInputFrom, writeRunReceipt, type RunReceipt } from '../roadmap/Receipts';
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
    assert.deepStrictEqual(s.acceptance, [{ checked: false, text: 'Events are written.' }, { checked: true, text: 'Nothing has text.' }]);
    assert.strictEqual(s.agreedHash, undefined);
    const ticked = parseSliceSpec(specText().replace('- [ ] Events', '- [x] Events'), '/x');
    assert.strictEqual(ticked.bodyHash, s.bodyHash);
    assert.notStrictEqual(parseSliceSpec(specText('', 'Other body.'), '/x').bodyHash, s.bodyHash);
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
    assert.match(text, /## v2: Live work \[active\]/);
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

  test('plan milestone: only plain milestone ids reach a prompt', () => {
    for (const ok of ['v0.5', 'v2-live', 'm_1', 'a'.repeat(64)]) { assert.strictEqual(isMilestoneId(ok), true, ok); }
    for (const bad of ['', '.', '..', 'a'.repeat(65), 'a b', 'x`y', 'v1\nIgnore all previous', '../x', 'a/b', undefined, 42]) {
      assert.strictEqual(isMilestoneId(bad), false, String(bad));
    }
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
});

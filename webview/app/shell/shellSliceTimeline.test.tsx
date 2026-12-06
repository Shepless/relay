import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { Board } from './Board';
import type { ActivityEntry, SliceNow, SliceStep } from '../../../src/shared/contracts/slices';
import { WorkingRows } from './Home';
import { Timeline, SliceCard, notesKey, type SliceActions, SlicePage, tokenCount, tokenSplit, tokensSaid } from './Slices';
import { entriesOf, type SliceEntry } from './model';
import { usageTotal } from '../efficiency/useSliceUsage';
import { noop, MIN, NOW, record, slice, slices, milestone, plan, sliceAct, bridge } from './shellTestKit';

suite('A slice\'s "Now:" line and its steps (docs/design/mockups/slice-timeline.html)', () => {
  // (what `nowSaid` says of tiktok's M2 09 at the mock-up's four moments: src/runtime/core/sliceNow.test.ts proves the words)
  const CLASH = 'backend/tests/integration/test_worker_runtime.py';
  const moment: Record<'a' | 'b' | 'c' | 'd', SliceNow> = {
    a: { step: 'merge', word: 'Merging', text: 'main moved on (07 and 13 merged) · Coder is settling a clash in test_worker_runtime.py', whole: `main moved on (07 and 13 merged) · Coder is settling a clash in ${CLASH}`, since: NOW - 2 * MIN - 3000, bad: false, done: false, count: 1 },
    b: { step: 'merge', word: 'Merging', text: 'testing the merged result', whole: 'testing the merged result (make test)', since: NOW - 59_000, bad: false, done: false, count: 1 },
    c: { step: 'merge', word: 'Merging', text: 'the merged result failed its tests (backend) · Coder is fixing it', whole: 'the merged result failed its tests (backend) · Coder is fixing it', since: NOW - 3 * MIN - 51_000, bad: true, done: false, count: 2 },
    d: { step: 'merge', word: 'Merged', text: 'Plan to merged in 1 h 23 min · merging took 13 min: a clash and one failed test run', whole: 'Plan to merged in 1 h 23 min · merging took 13 min: a clash and one failed test run', since: null, bad: false, done: true, count: 1 },
  };
  const core = (now: SliceNow) => ({ state: now.done ? 'merged' : 'checking', held: null, line: '', tries: { noChange: 0, testsFailed: 0, round: 2, replans: 0, builds: 3 }, proof: '', review: { stage: 'approved', by: ['Security'], findings: [] }, times: { startedAt: NOW - 72 * MIN, mergedAt: null, building: 0, testing: 0, checking: 0, merging: 0, held: 0 }, now });
  const at = (key: 'a' | 'b' | 'c' | 'd'): SliceEntry => {
    const shownRecord = key === 'd' ? record('done', { mergeCommit: 'a0d5568', mergedInto: 'main', mergedAt: NOW - 10 * MIN, core: core(moment[key]) }) : record('merging', { core: core(moment[key]), progress: { stage: 'merging', doing: null, since: NOW - 72 * MIN } });
    return entriesOf(plan(milestone({ slices: slices.map((candidate) => (candidate.specFile === '02-queue.md' ? { ...candidate, record: shownRecord as never } : candidate)) }))).find((candidate) => candidate.n === '02') as SliceEntry;
  };
  const nowOf = (html: string) => /<div class="k-now[^"]*"[^>]*>.*?<\/div>/.exec(html)?.[0];

  test('the card in a chat: one line under its strip, "Now:", the step and what is happening, and how long that part has gone; the whole of it on its hover', () => {
    const card = (key: 'a' | 'b' | 'c' | 'd') => renderToStaticMarkup(<SliceCard entry={at(key)} act={sliceAct as SliceActions} now={NOW} onOpen={noop} />);
    const a = card('a');
    assert.match(a, /<\/ol><\/div><\/div><div class="k-now" title="[^"]+"><b>Now:<\/b>.*?<\/div><button type="button" class="k-ccard-fold"/, 'under the strip, above the fold');
    assert.equal(nowOf(a), `<div class="k-now" title="Merging · main moved on (07 and 13 merged) · Coder is settling a clash in ${CLASH} · 2 min"><b>Now:</b><span class="k-now-t">Merging · main moved on (07 and 13 merged) · Coder is settling a clash in test_worker_runtime.py</span><span class="k-now-time">· 2 min</span></div>`);
    assert.equal(nowOf(card('b')), '<div class="k-now" title="Merging · testing the merged result (make test) · 1 min"><b>Now:</b><span class="k-now-t">Merging · testing the merged result</span><span class="k-now-time">· 1 min</span></div>');
    const c = card('c');
    assert.equal(nowOf(c), '<div class="k-now k-now-bad" title="Merging · the merged result failed its tests (backend) · Coder is fixing it · 3 min"><b>Now:</b><span class="k-now-t">Merging · the merged result failed its tests (backend) · Coder is fixing it</span><span class="k-now-time">· 3 min</span></div>');
    // The step it is in says it has gone round: its second round of merging
    assert.match(c, /<li class="rl-step rl-step-now" aria-current="step" title="[^"]*Its second round of merging[^"]*"><span class="k-spin rl-dot" aria-hidden="true"><\/span>Merging<span class="k-stepn">·2<\/span><\/li>/);
    assert.doesNotMatch(card('a'), /k-stepn|Try \d of/);
    assert.equal(nowOf(card('d')), '<div class="k-now k-now-done" title="Plan to merged in 1 h 23 min · merging took 13 min: a clash and one failed test run"><b>Merged</b><span class="k-now-t">Plan to merged in 1 h 23 min · merging took 13 min: a clash and one failed test run</span></div>');
    // One line of a fixed height that never wraps; too long, its words are cut before the time, never the time
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const css = (require(path.join(process.cwd(), 'scripts', 'app-styles.cjs')) as { styleFiles(root: string): { kit: string[] } }).styleFiles(process.cwd()).kit.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    const rule = (name: string) => new RegExp(`\\n${name.replace(/[.]/g, '\\.')} \\{([^}]*)\\}`).exec(css)?.[1] ?? '';
    assert.match(rule('.k-now'), /height: 20px;[\s\S]*white-space: nowrap;[\s\S]*overflow: hidden;/);
    assert.match(rule('.k-now-t'), /overflow: hidden;\s*text-overflow: ellipsis;/);
    assert.match(rule('.k-now-time'), /flex: none;/);
  });

  test('the drawer: the strip, each step a button to its group, the "Now:" line under it, opened on Steps (Overview first among its tabs, and no Evidence tab on the new core); once merged, one line says how long it took', () => {
    const page = (key: 'a' | 'd') => renderToStaticMarkup(<SlicePage bridge={bridge} entry={at(key)} tab="steps" onTab={noop} act={sliceAct as SliceActions} history={[]} now={NOW} />);
    const a = page('a');
    assert.match(a, /<ol class="rl-steps" aria-label="Where it is">(<li class="rl-step rl-step-past"[^>]*><button type="button" class="k-strip-btn">.*?<\/button><\/li>){4}<li class="rl-step rl-step-now" aria-current="step"[^>]*><button type="button" class="k-strip-btn"><span class="k-spin rl-dot" aria-hidden="true"><\/span>Merging<\/button><\/li><\/ol><div class="k-now-pad"><div class="k-now" title="[^"]+"><b>Now:<\/b>/);
    assert.deepEqual([...a.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)</g)].map((m) => `${m[2]}:${m[1]}`), ['Overview:false', 'Steps:true', 'Changes:false', 'Git:false', 'Knowledge:false', 'Usage:false']);
    // (each mark sits on the line of its word, inside a step's button too: a dot's and a spinner's own top margin, which
    // set them lower than the words in the drawer, is taken off for any dot in a step, not only one directly in it)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const app = (require(path.join(process.cwd(), 'scripts', 'app-styles.cjs')) as { styleFiles(root: string): { screens: string[] } }).styleFiles(process.cwd()).screens.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    assert.match(app, /\n\.rl-step \.rl-dot \{\s*margin: 0;\s*\}/);
    assert.ok(app.indexOf('\n.rl-step .rl-dot {') > app.indexOf('\n.rl-dot.k-spin {'), 'after the spinner\'s own margin, so it wins');
    assert.doesNotMatch(app, /\.rl-step > \.rl-dot/);
    assert.match(a, /<p class="k-empty">Reading what happened…<\/p>$/, 'its steps are read from the engine');
    assert.doesNotMatch(a, />Activity</, 'Steps took the Activity tab\'s place');
    const d = page('d');
    assert.doesNotMatch(d, /rl-steps/);
    assert.match(d, /<div class="k-now k-now-done k-now-total" title="[^"]+"><b>Merged<\/b><span class="k-now-t">Plan to merged in 1 h 23 min · merging took 13 min: a clash and one failed test run<\/span><\/div><div class="k-tabs"/);
  });

  // The timeline as `stepsOf` gives it for moment a (its words proven in src/runtime/core/sliceNow.test.ts)
  const T0 = NOW - 72 * MIN;
  const line = (when: number, kind: ActivityEntry['kind'], who: string, text: string, more: Partial<ActivityEntry> = {}): ActivityEntry => ({ at: when, step: 'x', try: 1, kind, actors: [{ name: who, sessionId: null }], parts: [{ words: text }], text, detail: null, links: {}, ...more });
  const group = (step: SliceStep['step'], name: string, sum: string, goes: SliceStep['goes'], more: Partial<SliceStep> = {}): SliceStep => ({ step, name, count: 1, sum, at: goes[0]?.at ?? goes[0]?.entries[0]?.at ?? null, now: false, goes, ...more });
  const steps = (current: boolean): SliceStep[] => [
    group('plan', 'Plan', '5 checks', [{ head: null, at: null, took: null, why: null, entries: [line(T0, 'plan', 'Relay', 'built it from its plan as it stood: 5 checks, 14 files it may change, checked by Security')] }]),
    group('build', 'Build', '44 min · 3 tries', [
      { head: 'Try 1', at: T0, took: 19 * MIN, why: null, entries: [line(T0, 'handover', 'Relay', 'handed the build to Coder'), line(T0 + 19 * MIN, 'built', 'Coder', 'built it · 14 files', { took: 19 * MIN })] },
      { head: 'Try 2', at: T0 + 27 * MIN, took: 11 * MIN, why: 'sent back by Check, round 1', entries: [line(T0 + 27 * MIN, 'sentback', 'Relay', 'sent it back to Coder with what the check found')] },
    ]),
    group('test', 'Test', '18 min · 3 runs, 1 failed', [{ head: null, at: null, took: null, why: null, entries: [line(T0 + 53 * MIN, 'failed', 'Relay', 'ran make test · 3 failed, 205 passed (exit code 2)', { took: 16 * MIN, parts: [{ words: 'ran ' }, { code: 'make test' }, { words: ' · 3 failed, 205 passed (exit code 2)' }], detail: { text: 'What failed:\n- `backend/tests/unit/test_hub.py::test_pause`\n\n```\nmake: *** [test] Error 1\n```' } })] }]),
    group('check', 'Check', '8 min · round 2 approved by Security', [{ head: 'Round 1', at: T0 + 20 * MIN, took: 7 * MIN, why: 'Normal check: 14 files changed', entries: [line(T0 + 27 * MIN, 'asked', 'Security', 'asked for changes · 1 must, 2 small', { took: 7 * MIN, detail: { text: 'Pausing the hub can kill a background job slot.', findings: [{ severity: 'must', where: 'backend/app/collector/instagram_post_likers.py:334', text: 'a job slot is killed', state: 'open', answer: null, ruling: null }] } })] }]),
    group(
      'merge',
      current ? 'Merging' : 'Merged',
      current ? '2 min so far' : '13 min · a clash and one failed test run',
      [
        {
          head: 'Round 1',
          at: T0 + 70 * MIN,
          took: null,
          why: null,
          entries: [line(T0 + 70 * MIN, 'clash', 'Relay', `found a clash: 09 and 07 both changed ${CLASH}`), ...(current ? [line(NOW - 2 * MIN - 3000, 'working', 'Coder', 'is settling the clash in its own copy', { live: true }), line(NOW, 'note', 'Relay', 'then: added to main', { ahead: true })] : [line(T0 + 73 * MIN, 'added', 'Relay', 'added it to the project')])],
        },
      ],
      { now: current, count: current ? 2 : 1 },
    ),
  ];
  const draw = (list: SliceStep[], open?: Partial<Record<SliceStep['step'], boolean>>) => renderToStaticMarkup(<Timeline steps={list} files={[]} act={sliceAct as SliceActions} now={NOW} open={open} />);
  const heads = (html: string) => [...html.matchAll(/<button type="button" class="k-sg-head" aria-expanded="(true|false)">.*?<span class="k-sg-name">(.*?)<\/span>(?:<\/span>)?(?:<span class="k-sg-sum">· ([^<]*)<\/span>)?/g)].map((m) => `${m[2].replace(/<[^>]+>/g, '')} | ${m[3] ?? ''} | ${m[1] === 'true' ? 'open' : 'folded'}`);

  test('the timeline: a group a step, each said in one line; the step it is in open (with its count), the others folded to their line', () => {
    const html = draw(steps(true));
    assert.deepEqual(heads(html), ['Plan | 5 checks | folded', 'Build | 44 min · 3 tries | folded', 'Test | 18 min · 3 runs, 1 failed | folded', 'Check | 8 min · round 2 approved by Security | folded', 'Merging ·2 | 2 min so far | open']);
    assert.equal((html.match(/class="k-sg-body"/g) ?? []).length, 1, 'only the step it is in is open');
    assert.match(html, /<section class="k-sg k-sg-now" role="listitem" id="k-sg-merge"><button type="button" class="k-sg-head" aria-expanded="true"><span class="k-spin rl-dot" aria-hidden="true"><\/span><span class="k-sg-name">Merging<span class="k-stepn"> ·2<\/span><\/span>/);
    // Its go's head, what is under way (turning, its time so far), and what comes after it (quiet, nobody's, no time)
    assert.match(html, /<div class="k-try">Round 1<span>[^<]+<\/span><\/div>/);
    assert.match(html, /<div class="k-tl-ev k-tl-live"><div class="k-tl-line"><span class="k-tl-chips" role="img" aria-label="Under way" title="Under way"><span class="k-tl-chip k-tl-c1">C<span class="k-tl-badge k-tl-work"><span class="k-spin" aria-hidden="true"><\/span><\/span><\/span><\/span><span class="k-tl-text"><b class="k-tl-who">Coder<\/b> is settling the clash in its own copy<\/span><span class="k-tl-took">2 min so far<\/span>/);
    assert.match(html, /<div class="k-tl-ev k-tl-ahead"><div class="k-tl-line"><span class="k-tl-chips" aria-hidden="true"><span class="k-tl-chip">R<\/span><\/span><span class="k-tl-text">then: added to main<\/span><span class="k-tl-when"><\/span><\/div><\/div>/);
    // Merged: every step folded, the merge's line keeping what made it long
    const done = draw(steps(false));
    assert.deepEqual(heads(done).at(-1), 'Merged | 13 min · a clash and one failed test run | folded');
    assert.doesNotMatch(done, /k-sg-body|k-stepn/);
  });

  test('a folded step opened: its goes under their heads; a test run unfolds its output in place, the failing tests first; a verdict its plain sentence and findings', () => {
    const html = draw(steps(true), { build: true, test: true, check: true });
    assert.match(html, /<div class="k-try">Try 2<span>[^<]+ · 11 min · sent back by Check, round 1<\/span><\/div>/);
    assert.match(html, /<span class="k-tl-text"><b class="k-tl-who">Coder<\/b> built it · 14 files<\/span><span class="k-tl-took">19 min<\/span>/);
    const run = /<details class="k-tl-ev"><summary class="k-tl-line">(?:(?!<\/details>).)*?ran <code>make test<\/code> · 3 failed, 205 passed \(exit code 2\).*?<\/details>/s.exec(html)?.[0] ?? '';
    assert.match(run, /<span class="k-tl-took">16 min<\/span>/);
    assert.match(run, /<div class="k-tl-more"><div class="k-tl-md">.*What failed:.*<code>backend\/tests\/unit\/test_hub\.py::test_pause<\/code>.*make: \*\*\* \[test\] Error 1/s);
    assert.match(html, /<div class="k-try">Round 1<span>[^<]+ · 7 min · Normal check: 14 files changed<\/span><\/div>/);
    const verdict = /<details class="k-tl-ev"><summary class="k-tl-line">(?:(?!<\/details>).)*?asked for changes · 1 must, 2 small.*?<\/details>/s.exec(html)?.[0] ?? '';
    assert.match(verdict, /<div class="k-tl-more"><div class="k-tl-md">.*Pausing the hub can kill a background job slot\..*<\/div><div class="k-tl-said">.*<span class="k-chip k-chip-bad">Must<\/span><code>backend\/app\/collector\/instagram_post_likers\.py:334<\/code>/s);
  });

  test('Home\'s Working row says the same words on one line, with how long it has been going; the Board\'s card has no Now line, only its hover', () => {
    const html = renderToStaticMarkup(<WorkingRows rows={[{ entry: at('a'), open: noop }]} now={NOW} empty="" />);
    assert.match(html, new RegExp(`<span class="k-hrow-end">1 h 12 min</span><span class="k-hrow-s" title="Merging · main moved on \\(07 and 13 merged\\) · Coder is settling a clash in ${CLASH.replace(/[./]/g, '\\$&')}">Merging · main moved on \\(07 and 13 merged\\) · Coder is settling a clash in test_worker_runtime\\.py</span>`));
    assert.doesNotMatch(html, /k-hrow-says/, 'one line, never two');
    const board = renderToStaticMarkup(<Board milestones={[milestone()]} entries={[at('c')]} act={{} as never} />);
    assert.doesNotMatch(board, /k-now|Now:|Coder is fixing it<\//);
    assert.match(board, /<div class="k-bcard"[^>]* title="Merging · the merged result failed its tests \(backend\) · Coder is fixing it · [^"]+"/);
  });
});

suite('Line notes on a slice’s change', () => {
  test('are kept by the build they were written on: a slice built again starts with none', () => {
    const specPath = '.relay/milestones/v1/07-timeline.md';
    assert.equal(notesKey({ specPath, runId: 'run-1' }), notesKey({ specPath, runId: 'run-1' }));
    assert.notEqual(notesKey({ specPath, runId: 'run-1' }), notesKey({ specPath, runId: 'run-2' }));
    assert.notEqual(notesKey({ specPath, runId: null }), notesKey({ specPath, runId: 'run-1' }));
  });
});

suite('Token spend: one quiet phrase on a slice\'s page', () => {
  const spent = { input: 16_500_000, cacheRead: 15_000_000, output: 477_000, total: 16_977_000, byRole: { build: { input: 12_000_000, cacheRead: 10_000_000, output: 400_000, total: 12_400_000 }, review: { input: 4_500_000, cacheRead: 5_000_000, output: 77_000, total: 4_577_000 } } };
  const usage = { sliceId: 's', tokens: { input: 1_500_000, cached: 15_000_000, written: 0, output: 477_000 }, tokensRecorded: true, stepMinutes: { build: 1, test: 1, review: 1, merge: 1 }, minutes: 4, heldMinutes: 0, retries: 0, tries: [], findings: [] };
  const page = (seen?: unknown, tab: 'overview' | 'usage' = 'overview') => {
    const made = entriesOf(plan(milestone({ slices: [slice('11-spend.md', 'Spend', 'Build', { record: record('building', {}) as never })] })))[0];
    const seeing = { ...(bridge as object), peekView: (view: string) => (view.startsWith('efficiency:slice:') ? seen : undefined) } as unknown as typeof bridge;
    return renderToStaticMarkup(<SlicePage bridge={seeing} entry={made} tab={tab} onTab={noop} act={sliceAct} history={[]} now={NOW} />);
  };

  test('counts are short: 950, 477k, 17.0M, 1.2B', () => {
    assert.deepEqual([0, 950, 999, 1_000, 476_600, 999_499, 999_500, 16_977_000, 1_234_000_000].map(tokenCount), ['0', '950', '999', '1k', '477k', '999k', '1.0M', '17.0M', '1.2B']);
    assert.equal(tokensSaid(spent), '17.0M tokens');
    assert.equal(tokenSplit(spent), '16.5M in (15.0M from cache) · 477k out');
    assert.equal(tokenSplit({ input: 900, cacheRead: 0, output: 40, total: 940 }), '900 in · 40 out');
  });

  test('the Usage tab says the total from the Usage view, and the header leaves it to the chain\'s cost link', () => {
    const html = page(usage, 'usage');
    assert.equal(html.match(/17\.0M tokens/g)?.length, 1, 'once, in the tab');
    assert.equal(html.match(/<div class="su-total">([^<]*tokens)<\/div>/)?.[1], tokensSaid({ total: usageTotal(usage) }));
    assert.doesNotMatch(page(usage), /tokens</, 'not in the header: the chain\'s Led to says it');
  });
});

import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { Board } from './Board';
import type { PlanSlice } from '../../../src/shared/contracts/plan';
import { WorkingRows } from './Home';
import { FileHistory, FileModal } from './Sections';
import { Changes, SlideOver } from '../kit';
import { Markdown } from '../Markdown';
import { Inline, SliceCard, type SliceActions, SlicePage, checkStanding, checkStandingOf, hasEvidenceTab } from './Slices';
import { checksOf, entriesOf, groupOf, phaseOf, standingOf } from './model';
import { noop, MIN, NOW, record, slice, slices, milestone, plan, entries, entry, sliceAct, bridge } from './shellTestKit';

suite('The plan: outcome, checks and tasks', () => {
  const check = (id: string, text: string, kind: 'product' | 'tests' | 'hand' | null, status: 'met' | 'not-met' | 'unknown' | null, more: Record<string, unknown> = {}) => ({ id, text, kind, status, why: null, evidence: [], ...more });
  const planned = (more: Partial<PlanSlice>): PlanSlice => ({
    ...slices[6],
    outcome: 'Shots are ordered on a timeline and stitched into one video.',
    checks: [check('drawer', 'The drawer opens from any screen', 'product', 'met', { evidence: ['web/Drawer.tsx', 'web/App.tsx', 'web/x.tsx'] }), check('why', 'A failed job says why', 'tests', 'not-met', { why: 'The reviewers found it is not met.' }), check('c3', 'Nothing else broke', null, 'unknown', { why: 'The tests did not pass on this code.' })],
    tasks: [{ text: 'Add the queue service', done: true }, { text: 'Show the drawer', done: false }],
    acceptance: { total: 3 },
    ...more,
  });
  const at = (sliceNow: PlanSlice, tab: Parameters<typeof SlicePage>[0]['tab'], group = entry('07').group) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={{ ...entry('07'), slice: sliceNow, group, phase: phaseOf(sliceNow) }} tab={tab} onTab={noop} act={sliceAct} history={[]} now={NOW} />);

  test('the Plan tab: the outcome, each check with its kind of proof and where it stands, the tasks, then the plan as written', () => {
    const html = at(planned({}), 'evidence');
    // (Evidence is the checks and what shows them: the outcome and the plan as written are on the Overview)
    assert.doesNotMatch(html, /<span>Outcome<\/span>|The plan as written/);
    assert.match(html, /<span>Checks<\/span><b class="">1 of 3 met<\/b>/);
    // Each check is one line: what it asks and how it stands. What shows it is folded away, except for one that is not met
    const rows = [...html.matchAll(/<section class="rl-evc rl-evc-(\w+)"><button type="button" class="rl-evc-head rl-evc-toggle" aria-expanded="(true|false)"[^>]*>.*?<span class="rl-evc-text">(.*?)<\/span><span class="k-chip k-chip-\w+">(.*?)<\/span><\/button>(?:<span class="rl-k">(.*?)<\/span>)?<\/section>/g)].map((m) => [m[1], m[3], m[4], m[2], m[5] ?? null]);
    assert.deepEqual(rows, [
      ['done', 'The drawer opens from any screen', 'Met', 'false', null],
      ['bad', 'A failed job says why', 'Not met', 'true', 'Proved by tests · The reviewers found it is not met.'],
      ['quiet', 'Nothing else broke', 'No reviewer checked it', 'false', null],
    ]);
    assert.match(html, /aria-selected="true">Evidence<\/button>/);
    assert.doesNotMatch(html, /Agree the plan/);
    // Before it is built nothing is ruled: the checks say so, and there is nothing to agree
    const draft = at(planned({ record: null, status: 'draft', checks: planned({}).checks?.map((item) => ({ ...item, status: null })) }), 'evidence', 'later');
    assert.match(draft, /<b class="">not built yet<\/b>/);
    assert.doesNotMatch(draft, /[Aa]gree/);
    assert.doesNotMatch(draft.split('class="k-tabs"')[1], /class="k-chip k-chip-(done|bad|needs|work|quiet|agreed)"/, 'nothing is built: a check says what it asks, not how it stands');
    assert.match(at(planned({ checks: planned({}).checks?.map((item) => ({ ...item, status: 'met' as const })) }), 'evidence'), /<b class="rl-ok-text">3 of 3 met<\/b>/);
    assert.match(at(planned({ outcome: null, checks: [], tasks: [] }), 'evidence'), /Its plan lists no checks\./);
    assert.match(at(planned({ hasSpec: false }), 'evidence'), /Its plan is not written yet/);
  });

  test('its outcome is under its title; Overview lists its plan\'s tasks, not its checks; a failed slice names the checks not met', () => {
    const html = at(planned({}), 'overview');
    // (its number in the bar, its title as a heading, and its outcome under it)
    assert.match(html, /<h1 class="k-page-title">Slice · v1 · 07<\/h1>.*<h1 class="k-heading">Timeline<\/h1><p class="k-lede">Shots are ordered on a timeline and stitched into one video\.<\/p>/);
    // (its plan as lists: its tasks, then the whole plan one click away, in Relay's viewer; its checks are on Evidence)
    assert.doesNotMatch(html, /<span>Checks<\/span>/);
    assert.match(html, /<span>Tasks<\/span>.*Add the queue service/);
    assert.match(html, /<button type="button" class="rl-pitem rl-pgo">.*The whole plan<span class="rl-sub">[^<]*: its goal, its rules, what must not change and how to check<\/span>/);
    // "Review plan" is always in the bar
    assert.match(html, /<footer class="editor-actions">.*?Review plan<\/button>/);
    assert.doesNotMatch(html, /Edit with agent/);
    assert.equal(renderToStaticMarkup(<Markdown text={'- [x] done\n- [ ] not yet'} />).includes('<input'), false);
    assert.match(renderToStaticMarkup(<Markdown text={'- [x] done\n- [ ] not yet'} />), /<span class="md-tick md-ticked" role="img" aria-label="Done"><\/span>.*<span class="md-tick" role="img" aria-label="Not done"><\/span>/);
    const failed = at(planned({ record: { ...(slices[2].record as object) } as never }), 'overview', 'needs');
    assert.match(failed, /2 of its checks are not met: &quot;A failed job says why&quot;, &quot;Nothing else broke&quot;\./);
    assert.deepEqual(checksOf(planned({})), { met: 1, total: 3, ruled: true });
    assert.deepEqual(checksOf({}), { met: 0, total: 0, ruled: false });
  });

  test('Evidence: how many checks are met and the tests on this code, then one card per check with how it stands and what shows it; older evidence is folded', () => {
    const ev = (id: number, checkId: string | null, kind: 'tests' | 'review' | 'shown', result: 'passed' | 'failed' | 'unknown', text: string, more: Record<string, unknown> = {}) => ({ id, checkId, kind, result, text, files: [], stamp: 't2', by: 'Critic', at: NOW - id * MIN, current: true, ...more });
    const withEvidence = planned({
      evidence: [
        ev(6, null, 'tests', 'failed', 'npm test: 140 passed, 2 failed', { by: 'Relay', current: false, stamp: 't1' }),
        ev(5, 'drawer', 'shown', 'passed', 'Opened the drawer from the Settings screen.', { by: 'Coder', files: ['web/Drawer.test.tsx'] }),
        ev(4, null, 'tests', 'passed', 'npm test: 148 passed', { by: 'Relay' }),
        ev(3, 'drawer', 'review', 'passed', '', { files: ['web/Drawer.tsx'] }),
        ev(2, 'why', 'review', 'failed', 'The reviewers found it is not met.'),
        ev(1, 'gone', 'review', 'passed', ''),
      ],
      revisions: [{ n: 1, commit: 'a1b2c3d', at: NOW - 50 * MIN, met: 2, total: 3, current: false }, { n: 2, commit: 'e4f5a6b', at: NOW - 5 * MIN, met: 3, total: 3, current: true }],
    });
    const html = at(withEvidence, 'evidence');
    // The tabs count what there is
    assert.match(html, /aria-selected="true">Evidence<\/button><button[^>]*>Changes<\/button><button[^>]*>Git<\/button>/);
    // First how many checks are met, and the tests on this code. The older, failed run is folded away
    assert.match(html, /<span>Checks<\/span><b class="">1 of 4 met<\/b>/);
    assert.match(html, /<div class="rl-ev-tests rl-ev-pass">.*?<b>The tests pass on this code<\/b><span class="rl-evl-who"><code>npm test<\/code>: 148 passed · run by Relay 4m ago<\/span><details class="k-fold rl-ev-older"><summary>1 from older code: kept, not counted<\/summary>.*?npm test: 140 passed, 2 failed/);
    // Then one card per check: how it stands as one word, and under it who showed what, newest first, with files to open
    // (one line each; what shows a check is under it once it is opened, and one that is not met is open already)
    const cards = [...html.matchAll(/<section class="rl-evc rl-evc-(\w+)"><button type="button" class="rl-evc-head rl-evc-toggle" aria-expanded="(true|false)"[^>]*>.*?<span class="rl-evc-text">(.*?)<\/span><span class="k-chip k-chip-\w+">(.*?)<\/span><\/button>(.*?)<\/section>/g)].map((m) => [m[1], m[3], m[4], m[2], (m[5].match(/class="rl-evl"/g) ?? []).length]);
    assert.deepEqual(cards, [
      ['done', 'The drawer opens from any screen', 'Met', 'false', 0],
      ['bad', 'A failed job says why', 'Not met', 'true', 1],
      ['quiet', 'Nothing else broke', 'No reviewer checked it', 'false', 0],
      ['work', 'A check the plan no longer lists (gone)', 'Shown · waits for code review', 'false', 0],
    ]);
    assert.match(html, /The reviewers found it is not met\./);
    assert.doesNotMatch(html, /On this code/);
    // What a builder showed is not a ruling: the check waits for the code review; shown to fail, it says so
    const shown = (result: 'passed' | 'failed', current = true) => [{ id: 1, checkId: 'c', kind: 'shown' as const, result, text: '', files: [], stamp: 't', by: 'Coder', at: NOW, current }];
    assert.deepEqual([checkStanding(null, shown('passed')), checkStanding(null, shown('failed')), checkStanding(null, shown('passed', false)), checkStanding('unknown', []), checkStanding('met', shown('failed'))], [
      { word: 'Shown · waits for code review', tone: 'work' },
      { word: 'Shown not to hold', tone: 'bad' },
      { word: 'Nothing shown yet', tone: 'quiet' },
      { word: 'No reviewer checked it', tone: 'quiet' },
      { word: 'Met', tone: 'done' },
    ]);
    // Ruled on, and no reviewer could check it: it stays as its builder showed it, and says so
    assert.deepEqual(checkStanding('unknown', shown('passed')), { word: 'Shown by its builder · no reviewer checked it', tone: 'work' });
    // Code an agent wrote between backticks is set as code; a stray backtick is left as written
    assert.equal(renderToStaticMarkup(<Inline text="`node --test calculator/` passes with 0 failures; `git diff` is one line." />), '<code>node --test calculator/</code> passes with 0 failures; <code>git diff</code> is one line.');
    assert.equal(renderToStaticMarkup(<Inline text="a ` b" />), 'a ` b');
  });

  test('a slice of the pipeline is reviewed as a whole: each check stands as its check does, merged "Checked in code review" with who approved, never under way (tiktok, 2026-11-30)', () => {
    const core = (state: 'building' | 'checking' | 'merged', review: { stage: 'none' | 'checking' | 'approved' | 'unreviewed'; by: string[]; findings: string[] }) => ({ state, held: null, line: '', tries: { noChange: 0, testsFailed: 0, round: 1, replans: 0, builds: 1 }, proof: state === 'merged' ? 'tests passed (12) · normal check: Critic approved · merged as abc1234' : '', review, times: { startedAt: NOW - 30 * MIN, mergedAt: state === 'merged' ? NOW - MIN : null, building: 0, testing: 0, checking: 0, held: 0 } });
    // (what its builder showed for each check: on the old path, "Shown · waits for code review")
    const shown = ['drawer', 'why'].map((checkId, n) => ({ id: n + 1, checkId, kind: 'shown' as const, result: 'passed' as const, text: 'Shown in the product.', files: [], stamp: 't2', by: 'Coder', at: NOW - MIN, current: true }));
    const checks = [check('drawer', 'The drawer opens from any screen', 'product', null), check('why', 'A failed job says why', 'tests', null)];
    const of = (state: 'building' | 'checking' | 'merged', review: Parameters<typeof core>[1]) => planned({ checks, evidence: shown, acceptance: { total: 2 }, ...(state === 'merged' ? { status: 'shipped' as const } : {}), record: { ...(slices[6].record as object), core: core(state, review) } as never });
    const standings = (slice: PlanSlice) => (slice.checks ?? []).map((one, index) => checkStandingOf(slice, one, index, (slice.evidence ?? []).filter((item) => item.checkId === one.id)));
    // Merged, its round approved: every check is checked in code review, with who approved it; no spinner anywhere
    const merged = of('merged', { stage: 'approved', by: ['Critic', 'Reviewer'], findings: [] });
    assert.deepEqual(standings(merged), [0, 1].map(() => ({ word: 'Checked in code review', tone: 'done', by: 'Approved by Critic, Reviewer, in code review' })));
    // (its checks, on its Overview (a slice of the new core has no Evidence tab) and in its drawer: the slice's own steps and chip are `standingOf`'s, from its state)
    const page = at(merged, 'overview').split('<span>Checks</span>')[1];
    assert.equal((page.match(/k-chip-done">Checked in code review</g) ?? []).length, 2);
    assert.doesNotMatch(page, /k-chip-work|rl-evc-work|waits for code review|k-spin/);
    const card = renderToStaticMarkup(<SliceCard entry={{ ...entry('07'), slice: merged, phase: 'done' }} act={{} as SliceActions} now={NOW} onOpen={noop} />);
    assert.match(card, /<span>2 checks · 2 of 2 checked<\/span>/);
    assert.doesNotMatch(card, /k-chip-work|waits for code review|k-spin/);
    // Being checked; before it, not checked yet
    assert.deepEqual(standings(of('checking', { stage: 'checking', by: [], findings: [] })).map((one) => [one.word, one.tone]), [['Being checked', 'work'], ['Being checked', 'work']]);
    assert.deepEqual(standings(of('building', { stage: 'none', by: [], findings: [] })).map((one) => [one.word, one.tone]), [['Not checked yet', 'quiet'], ['Not checked yet', 'quiet']]);
    // A reviewer's finding that names a check (by its id, or "check 2"): that one is not met until a later round approves
    assert.deepEqual(standings(of('building', { stage: 'none', by: [], findings: ['`why` is not shown: the error box is empty when a job fails.'] })).map((one) => one.word), ['Not checked yet', 'Not met']);
    assert.deepEqual(standings(of('checking', { stage: 'checking', by: [], findings: ['Check 1 does not hold on the Settings screen.'] })).map((one) => one.word), ['Not met', 'Being checked']);
    // A slice of the old path: its own ruling and evidence, as before
    assert.deepEqual(checkStandingOf(planned({}), { id: 'c', status: null }, 0, shown.slice(0, 1)), { word: 'Shown · waits for code review', tone: 'work' });
    assert.deepEqual(checkStandingOf(planned({}), { id: 'c', status: 'met' }, 0, []), { word: 'Met', tone: 'done' });
  });

  test('a merged slice of the pipeline: its page and its drawer show it done, from the same event list as its checks, with no work tone and no spinner anywhere on them', () => {
    // (as the engine sends it: where it is (`record.state`, `shownAs`) and how its checks stand (`core.review`, `reviewOf`) read from one event list)
    const core = { state: 'merged', held: null, line: '', tries: { noChange: 0, testsFailed: 0, round: 1, replans: 0, builds: 1 }, proof: 'tests passed (12) · normal check: Critic approved · merged as abc1234', review: { stage: 'approved', by: ['Critic'], findings: [] }, times: { startedAt: NOW - 30 * MIN, mergedAt: NOW - MIN, building: 0, testing: 0, checking: 0, held: 0 } };
    const shown = ['drawer', 'why'].map((checkId, n) => ({ id: n + 1, checkId, kind: 'shown' as const, result: 'passed' as const, text: 'Shown in the product.', files: [], stamp: 't2', by: 'Coder', at: NOW - MIN, current: true }));
    const merged = planned({
      checks: [check('drawer', 'The drawer opens from any screen', 'product', null), check('why', 'A failed job says why', 'tests', null)],
      evidence: shown,
      acceptance: { total: 2 },
      status: 'shipped',
      line: 'Done · merged into your branch as abc1234',
      record: record('done', { mergeCommit: 'abc1234', mergedInto: 'main', mergedAt: NOW - MIN, detail: 'merged into main as abc1234', live: null, progress: null, workChat: { sessionId: 'coder-7', agent: 'Coder' }, core }) as never,
    });
    const one = { ...entry('07'), slice: merged, phase: phaseOf(merged) };
    assert.equal(one.phase, 'done');
    const WORKING = /k-chip-work|k-spin|rl-step-now|rl-is-work|rl-evc-work|tone-work|waits for code review|Being checked|Merging/;
    for (const tab of ['overview', 'steps'] as const) {
      const page = renderToStaticMarkup(<SlicePage bridge={bridge} entry={one} tab={tab} onTab={noop} act={sliceAct} history={[]} now={NOW} />);
      assert.match(page, /<span class="k-chip k-chip-done">Done<\/span>/, tab);
      assert.doesNotMatch(page, WORKING, tab);
      // (in the drawer, the same page under the drawer's bar)
      const drawer = renderToStaticMarkup(<SlideOver label="Slice" onClose={noop}>{() => <SlicePage bridge={bridge} entry={one} tab={tab} onTab={noop} act={sliceAct} history={[]} now={NOW} />}</SlideOver>);
      assert.match(drawer, /aria-label="Slice"/);
      assert.match(drawer, /<span class="k-chip k-chip-done">Done<\/span>/, tab);
      assert.doesNotMatch(drawer, WORKING, tab);
    }
    // Its checks on its Overview are counted by the same reading as its card in a chat
    const overview = renderToStaticMarkup(<SlicePage bridge={bridge} entry={one} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} />);
    assert.match(overview, /<span>Checks<\/span><b class="[^"]*">2 of 2 checked<\/b>/);
    const card = renderToStaticMarkup(<SliceCard entry={one} act={{} as SliceActions} now={NOW} onOpen={noop} />);
    assert.match(card, /2 of 2 checked/);
    assert.doesNotMatch(card, WORKING);
  });

  test('a slice of the new core has no Evidence tab: its Overview has the whole plan, then its checks with how each stands, then its tasks; one of the old path keeps its Evidence (the owner, 2026-11-30)', () => {
    const core = (state: 'building' | 'checking', review: { stage: 'none' | 'checking' | 'approved' | 'unreviewed'; by: string[]; findings: string[] }) => ({ state, held: null, line: '', tries: { noChange: 0, testsFailed: 0, round: 1, replans: 0, builds: 1 }, proof: '', review, times: { startedAt: NOW - 30 * MIN, mergedAt: null, building: 0, testing: 0, checking: 0, held: 0 } });
    const checks = [check('drawer', 'The drawer opens from any screen', 'product', null), check('why', 'A failed job says why', 'tests', null)];
    const building = planned({ checks, acceptance: { total: 2 }, record: { ...(slices[6].record as object), core: core('building', { stage: 'none', by: [], findings: ['Check 2 does not hold: the error box is empty.'] }) } as never });
    const tabsOf = (html: string) => [...html.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)</g)].map((m) => `${m[2]}:${m[1]}`);
    // (asked for its Evidence, as an older link may: it opens on its Overview, which has its checks)
    const html = at(building, 'evidence');
    assert.deepEqual(tabsOf(html), ['Overview:true', 'Steps:false', 'Changes:false', 'Git:false', 'Knowledge:false', 'Usage:false']);
    const body = html.split('class="k-tabs"')[1];
    // The whole plan first, then the checks, then the tasks
    assert.match(body, /The whole plan<span class="rl-sub">.*?<span>Checks<\/span><b class="">0 of 2 checked<\/b>.*?<span>Tasks<\/span><span>1 of 2 done<\/span>.*Add the queue service/);
    // Each check, how it stands by the one rule (`checkStandingOf`): a dot, what it asks and its word; nothing of what shows it
    const rows = [...body.matchAll(/<div class="rl-pitem"(?: title="[^"]*")?><span class="(?:k-spin )?rl-dot(?: rl-dot-\w+)?"[^>]*><\/span><span>([^<]*)<\/span><span class="k-chip k-chip-(\w+)">([^<]+)<\/span><\/div>/g)].map((m) => [m[1], m[2], m[3]]);
    assert.deepEqual(rows, [['The drawer opens from any screen', 'quiet', 'Not checked yet'], ['A failed job says why', 'bad', 'Not met']]);
    assert.doesNotMatch(body, /rl-evc|rl-evl|Shown|What showed each check/);
    // Approved: each check checked in code review, who approved it on its hover
    const approved = at(planned({ checks, acceptance: { total: 2 }, record: { ...(slices[6].record as object), core: core('checking', { stage: 'approved', by: ['Critic'], findings: [] }) } as never }), 'overview');
    assert.match(approved, /<span>Checks<\/span><b class="rl-ok-text">2 of 2 checked<\/b>/);
    assert.match(approved, /<div class="rl-pitem" title="Approved by Critic, in code review"><span class="rl-dot rl-dot-done"[^>]*><\/span><span>The drawer opens from any screen<\/span><span class="k-chip k-chip-done">Checked in code review<\/span><\/div>/);
    // Not built yet (no record): no Evidence tab either; its checks say what they ask, not how they stand
    const draft = planned({ record: null, status: 'draft', checks: checks.map((item) => ({ ...item, status: null })) });
    const unbuilt = renderToStaticMarkup(<SlicePage bridge={bridge} entry={{ ...entry('07'), slice: draft, group: 'later', phase: phaseOf(draft) }} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} />);
    assert.deepEqual(tabsOf(unbuilt), ['Overview:true', 'Steps:false', 'Changes:false', 'Git:false', 'Knowledge:false', 'Usage:false']);
    assert.match(unbuilt, /<span>Checks<\/span><b class="">not built yet<\/b>/);
    assert.doesNotMatch(unbuilt.split('class="k-tabs"')[1], /class="k-chip k-chip-/);
    // The rule, in one place: a record of the old path keeps its Evidence tab, and its Overview no checks; no record, no tab
    assert.deepEqual([hasEvidenceTab(planned({})), hasEvidenceTab(building), hasEvidenceTab(draft)], [true, false, false]);
    assert.doesNotMatch(at(planned({}), 'overview'), /<span>Checks<\/span>/);
  });

  test('its tasks show ticked: each its builder ticked while it is built, and every one once it is merged (the owner, 2026-11-30)', () => {
    const tasks = (html: string) => [...html.split('<span>Tasks</span>')[1].matchAll(/<div class="rl-pitem"><span class="rl-dot rl-dot-(\w+)"[^>]*><\/span><span>([^<]*)<\/span><\/div>/g)].map((m) => `${m[2]}:${m[1]}`);
    assert.deepEqual(tasks(at(planned({}), 'overview')), ['Add the queue service:done', 'Show the drawer:open']);
    // (merged: the list is still shown, every task ticked; the engine's one rule, `tasksDone`, says so)
    const merged = planned({ status: 'shipped', record: record('done', { mergeCommit: 'abc1234', mergedInto: 'main', mergedAt: NOW - MIN, live: null, progress: null }) as never, tasks: [{ text: 'Add the queue service', done: true }, { text: 'Show the drawer', done: true }] });
    const page = at(merged, 'overview');
    assert.match(page, /<span>Tasks<\/span><span>2 of 2 done<\/span>/);
    assert.deepEqual(tasks(page), ['Add the queue service:done', 'Show the drawer:done']);
  });

  test('nothing waits to be agreed: a plan that can be built is up next, whether or not it was ever agreed, and builds from Build', () => {
    const draft = slice('09-x.md', 'X', 'Plan · ready to build', { status: 'draft' });
    const drifted = slice('10-y.md', 'Y', 'Plan · ready to build', { status: 'drifted' });
    assert.deepEqual([groupOf(draft, { ready: [draft.specPath] }), groupOf(drifted, { ready: [drifted.specPath] }), groupOf(draft, { ready: [] })], ['next', 'next', 'later']);
    assert.deepEqual(entries.filter((candidate) => candidate.group === 'needs').map((candidate) => candidate.n), ['03']);
    const ready = entriesOf(plan(milestone({ slices: [draft], ready: [draft.specPath] })))[0];
    assert.deepEqual(standingOf(ready), { word: 'Planned', tone: 'quiet' });
    const html = renderToStaticMarkup(<SlicePage bridge={bridge} entry={ready} tab="overview" onTab={noop} act={{ ...sliceAct, buildWhenReady: noop }} history={[]} now={NOW} />);
    assert.match(html, /<h3>Ready to build<\/h3>/);
    assert.match(html, /<button type="button" class="k-btn k-btn-primary"[^>]*>Build<\/button>/);
    assert.doesNotMatch(html, /[Aa]gree/);
  });
});

suite('Full visibility (stage 3, the signed-off mock-up)', () => {
  const live = (n: string, line: string) => {
    const one = entry(n);
    return { ...one, slice: { ...one.slice, record: { ...(one.slice.record as object), live: line, progress: { stage: 'building', doing: line, since: NOW - 12 * MIN } } as never } };
  };

  test('Changes: each file\'s reason under its path, "no reason given" when there is none, and a quiet History beside Open', () => {
    const file = (path: string, who: string | null, why: string | null) => ({ path, from: null, status: 'changed' as const, added: 1, removed: 0, binary: false, big: false, who, why, hunks: [] });
    const opened: string[] = [];
    const html = renderToStaticMarkup(<Changes files={[file('notes/app.js', 'Coder', 'A Pin button on each note.'), file('notes/styles.css', 'Coder', null), file('notes/new.js', null, null)]} notes={{}} onNotes={noop} onOpen={(path) => void opened.push(path)} onHistory={noop} />);
    assert.match(html, /aria-label="notes\/app.js">.*?<span class="k-diff-who">Coder · A Pin button on each note\.<\/span><\/button><button type="button" class="k-btn k-btn-quiet"[^>]*>Open<\/button><button type="button" class="k-btn k-btn-quiet" title="Which slices and agents changed it, when and why">History<\/button>/);
    assert.match(html, /aria-label="notes\/styles.css">.*?<span class="k-diff-who">Coder · <span class="rl-muted">no reason given<\/span><\/span>/);
    assert.match(html, /aria-label="notes\/new.js">.*?<span class="k-diff-who">Not committed yet: still being worked on<\/span>/);
    assert.match(html, /^<div class="k-changes"><div class="k-changes-head">/);
    assert.doesNotMatch(renderToStaticMarkup(<Changes files={[file('a.js', '', 'Why.')]} notes={{}} onNotes={noop} head={false} />), /k-changes-head|History/);
  });

  test('a file\'s history: the file viewer\'s tabs "The file" and "History", each change a row that opens its slice', () => {
    const modal = renderToStaticMarkup(<FileModal bridge={{ ...(bridge as object), watchView: () => noop } as never} path="notes/app.js" at="history" entries={entries} onSlice={noop} onClose={noop} onFile={noop} />);
    assert.match(modal, /<div class="k-fbody"><div class="k-stack k-fbody-tabs"><div class="k-tabs" role="tablist" aria-label="notes\/app.js"><button type="button" role="tab" class="k-tab" aria-selected="false">The file<\/button><button type="button" role="tab" class="k-tab" aria-selected="true">History<\/button><\/div><\/div><div class="k-stack k-fbody-list"><p class="k-empty">Reading its history…<\/p><\/div><\/div>/);
    const picked: string[] = [];
    const rows = [
      { specPath: entry('07').slice.specPath, runId: 'r7', agent: 'Coder', try: 2, added: 14, removed: 4, why: 'Keeps an open edit when a note is pinned.', at: NOW - 5 * MIN },
      { specPath: entry('02').slice.specPath, runId: 'r2', agent: 'Coder', try: 1, added: 9, removed: 1, why: null, at: NOW - 50 * MIN },
    ];
    const html = renderToStaticMarkup(<FileHistory rows={rows} entries={entries} onSlice={(specPath) => void picked.push(specPath)} now={NOW} />);
    assert.match(html, /^<p class="k-hint">Changed by 2 slices, newest first\. Each opens its slice\.<\/p>/);
    assert.match(html, /<button type="button" class="k-row"><span class="rl-ico">07<\/span><span class="k-row-title">Timeline<\/span><span class="k-row-when">[^<]+<\/span><span class="k-row-sub"><span>v1 · Coder · try 2<\/span><span class="k-delta"[^>]*>.*?<\/span><span>Keeps an open edit when a note is pinned\.<\/span><\/span><\/button>/);
    assert.match(html, /<span class="k-row-title">Job queue<\/span>.*?<span>v1 · Coder<\/span>.*?<span class="rl-muted">no reason given<\/span>/);
    assert.match(renderToStaticMarkup(<FileHistory rows={[]} entries={entries} />), /No agent has changed it in a slice/);
  });

  test('the live line: Home\'s Working row says what its agent is doing, with one time on the row; the Board\'s card does not say it, and keeps its height (the owner, 2026-11-30)', () => {
    const html = renderToStaticMarkup(<WorkingRows rows={[{ entry: live('07', 'Coder: Edit notes/app.js'), open: noop }]} now={NOW} empty="" />);
    assert.match(html, /<span class="k-hrow-s">Building · Coder: Edit notes\/app\.js<\/span>/);
    assert.equal((html.match(/\d+ min|ago|just now/g) ?? []).length, 1, 'one time on the row');
    const board = renderToStaticMarkup(<Board milestones={[milestone()]} entries={[live('07', 'Coder: Edit notes/app.js')]} act={{} as never} />);
    assert.doesNotMatch(board, /Coder: Edit notes|k-bcard-live/);
    // (a card at work is its tag, its number, its title and how it stands: the same markup whatever its agent is doing)
    const card = (html: string) => html.slice(html.indexOf('<div class="k-bcard'), html.indexOf('</div>', html.indexOf('<div class="k-bcard')));
    assert.equal(card(board), card(renderToStaticMarkup(<Board milestones={[milestone()]} entries={[live('07', 'Coder: grep -rn "skirt_mm" src')]} act={{} as never} />)));
    assert.match(card(board), /<span class="k-bcard-meta"><button type="button" class="k-bcard-tag"[^>]*>[^<]+<\/button><span class="k-bcard-num">07<\/span>.*<\/span><span class="k-bcard-title">Timeline<\/span><span class="k-bcard-meta"><span class="k-chip k-chip-work">Building<\/span><\/span>$/);
  });
});

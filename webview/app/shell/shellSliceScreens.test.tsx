import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { Board } from './Board';
import type { PlanSlice } from '../../../src/shared/contracts/plan';
import type { ActivityEntry } from '../../../src/shared/contracts/slices';
import { needsOf } from '../../../src/shared/needs';
import { feedOf } from './acts';
import { ActionCards, DoneRows, WorkingRows, homeActions } from './Home';
import { SettingsSection, TestsTab } from './Sections';
import { BarActions } from '../kit';
import { Activity, WordsBox, RevertDialog, type SliceActions, SlicePage } from './Slices';
import { actionOf, entriesOf, standingOf, type SliceEntry, linksOf } from './model';
import { noop, MIN, NOW, record, slice, slices, milestone, plan, entry, sliceAct, bridge } from './shellTestKit';

suite('Stage 5, delivered and in progress: the screens (docs/design/mockups/delivered.html)', () => {
  test('Working now: the stage as the app says it, what is being done, and how long it has been going; no "usually takes"', () => {
    const one = entry('07');
    const working = (progress: object) => ({ ...one, slice: { ...one.slice, record: { ...(one.slice.record as object), progress } as never } });
    const html = renderToStaticMarkup(<WorkingRows rows={[{ entry: working({ stage: 'reviewing', doing: 'Coder: fixing 2 findings', since: NOW - 4 * MIN }), open: noop }, { entry: working({ stage: 'checking', doing: null, since: NOW - 70 * MIN }), open: noop }]} now={NOW} empty="" />);
    assert.match(html, /<span class="k-hrow-end">4 min<\/span><span class="k-hrow-s">Check · Coder: fixing 2 findings<\/span>/);
    assert.match(html, /<span class="k-hrow-end">1 h 10 min<\/span><span class="k-hrow-s">Testing<\/span>/);
    assert.doesNotMatch(html, /usually|ago/);
  });

  const done = (seen: boolean, doesNow: string | null, extra: Partial<PlanSlice> = {}) => {
    const one = entry('01');
    return { ...one, slice: { ...one.slice, outcome: 'I can see the core backend.', delivered: { doesNow, proof: '3 new tests, all 47 pass · 7 of 7 checks proven · checked by Reviewer and UIDesigner, 2 small fixes made', where: 'Live in your running product', seen, restore: null }, ...extra } };
  };

  test('Done in the last 7 days: the title, what it does now and the time, with a dot until it is opened; no commit', () => {
    const html = renderToStaticMarkup(<DoneRows rows={[{ entry: done(false, 'It answers every request.'), open: noop }, { entry: done(true, null), open: noop }]} now={NOW} />);
    assert.match(html, /<span class="k-hrow-n">v1 · 01<\/span><span class="k-hrow-tx" title="Core backend">Core backend<\/span><\/span><span class="k-hrow-end"><span class="k-hrow-new" title="New: you haven’t opened it yet"><\/span>2h ago<\/span><span class="k-hrow-s k-hrow-says">It answers every request\.<\/span>/);
    // (opened: no dot; done before there was a sentence: what was asked)
    assert.match(html, /<span class="k-hrow-end">2h ago<\/span><span class="k-hrow-s k-hrow-says">I can see the core backend\.<\/span>/);
    assert.equal((html.match(/k-hrow-new/g) ?? []).length, 1);
    assert.doesNotMatch(html, /Merged as|3f2a91c/);
  });

  test('a done slice\'s Overview opens with its done card: Asked, Does now, Proof, Where; Asked is not also under the title', () => {
    const seen: string[] = [];
    const page = (one: ReturnType<typeof done>) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={one} tab="overview" onTab={noop} act={{ ...sliceAct, seen: (specPath) => void seen.push(specPath) }} history={[]} now={NOW} />);
    const html = page(done(false, 'It answers every request.'));
    assert.match(html, /<section class="k-box rl-done" aria-label="Done"><dl class="k-facts"><div style="display:contents"><dt>Asked<\/dt><dd>I can see the core backend\.<\/dd><\/div><div style="display:contents"><dt>Does now<\/dt><dd>It answers every request\.<\/dd><\/div><div style="display:contents"><dt>Proof<\/dt><dd>3 new tests, all 47 pass · 7 of 7 checks proven · checked by Reviewer and UIDesigner, 2 small fixes made<\/dd><\/div><div style="display:contents"><dt>Where<\/dt><dd>Live in your running product<\/dd><\/div><\/dl>/);
    assert.equal((html.match(/I can see the core backend/g) ?? []).length, 1, 'Asked once, in the card');
    assert.doesNotMatch(html, /k-lede/);
    // (the commit is tucked inside More details, not on the top line)
    assert.match(html, /<span class="k-chip k-chip-done">Done<\/span>.*More details/);
  });

  test('Needs you is only decisions (needsOf): a slice to settle (re-plan or stop) is in it; a done slice, seen or not, never is, nor what Relay itself suggests (the tests to set up); there is no work to add', () => {
    const settle = slice('09-settle.md', 'Settle', 'Failed', { record: record('failed', { reason: 'two rounds of checking were not enough', failure: { owner: 'settle', branch: null, again: '', output: null, tried: [] } }) as never });
    const unseen = { ...slices[0], delivered: { doesNow: 'It works.', proof: '', where: 'In your project', seen: false, restore: null } };
    const needs = needsOf({ ...plan(milestone({ slices: [unseen, settle] })), offerTests: true }, undefined);
    assert.deepEqual(needs.map((need) => [need.key, need.why]), [['slice:.relay/milestones/v1/09-settle.md', 'settle']]);
  });

  test('Revert: beside Request changes on the done card, hidden while a revert of it is being built; its dialog asks about the data only when there was a backup, "No" chosen', () => {
    const page = (one: ReturnType<typeof done>, all: SliceEntry[] = []) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={one} tab="overview" onTab={noop} act={{ ...sliceAct, changeDone: noop, revert: noop }} history={[]} now={NOW} entries={all} onSlice={noop} />);
    const original = done(true, 'It answers.');
    assert.match(page(original), /<div class="k-line"><button type="button" class="k-btn">Request changes<\/button><button type="button" class="k-btn">Revert<\/button><\/div>/);
    const reverting = { ...entry('07'), n: '09', slice: { ...entry('07').slice, specPath: '.relay/milestones/v1/09-revert.md', title: 'Revert Core backend', reverts: original.slice.specPath } };
    const html = page(original, [original, reverting]);
    assert.match(html, /k-follow">Reverted by 09 · Revert Core backend</);
    assert.doesNotMatch(html, />Revert<\/button>/);
    assert.match(html, /k-chip-done">Done</, 'the original stays done');
    const plain = renderToStaticMarkup(<RevertDialog title="Core backend" restoreAt={null} onAnswer={noop} />);
    assert.match(plain, /<div class="k-dialog" role="dialog" aria-modal="true" aria-label="Revert Core backend\?"><h2 class="k-dialog-title">Revert Core backend\?<\/h2><p class="k-dialog-text">This makes a new slice that removes its changes from your project\.<\/p><div class="k-dialog-actions"><button type="button" class="k-btn">Cancel<\/button><button type="button" class="k-btn k-btn-primary">Revert<\/button><\/div>/);
    const data = renderToStaticMarkup(<RevertDialog title="Core backend" restoreAt={NOW - 5 * MIN} onAnswer={noop} />);
    assert.match(data, /class="k-dialog k-dialog-wide"/);
    assert.match(data, /<div class="k-label"><span>Also restore your data from before this slice\?<\/span><\/div><div class="k-stack" role="radiogroup" aria-label="Also restore your data from before this slice\?"><button type="button" role="radio" class="k-choice" aria-checked="true"><span class="k-choice-dot" aria-hidden="true"><\/span><b>No, keep my data as it is<\/b>/);
    assert.match(data, /aria-checked="false"><span class="k-choice-dot" aria-hidden="true"><\/span><b>Yes, restore it<\/b><span>Your data goes back to the backup made at [^,]+, just before this slice was added\. Anything you changed since then is lost\.<\/span>/);
    assert.doesNotMatch(data, /k-btn-danger/, 'the main colour, not red');
  });

  test('Request changes: a button on the done card; its box can\'t be sent empty and says what Send does; the two slices link to each other', () => {
    const page = (one: ReturnType<typeof done>, all: SliceEntry[] = []) => renderToStaticMarkup(<SlicePage bridge={bridge} entry={one} tab="overview" onTab={noop} act={{ ...sliceAct, changeDone: noop }} history={[]} now={NOW} entries={all} onSlice={noop} />);
    assert.match(page(done(true, 'It answers.')), /<div class="k-line"><button type="button" class="k-btn">Request changes<\/button><\/div><\/section>/);
    const box = renderToStaticMarkup(<WordsBox send="Send" hint="It becomes a new slice in Foundation, built straight away." onSend={noop} onCancel={noop} />);
    assert.match(box, /^<textarea class="rl-review-text" aria-label="What should change" placeholder="What should change\? Say it in your own words\." rows="4" autofocus=""><\/textarea><p class="k-hint">It becomes a new slice in Foundation, built straight away\.<\/p><div class="k-line"><button type="button" class="k-btn k-btn-primary" disabled="">Send<\/button><button type="button" class="k-btn">Cancel<\/button><\/div>$/);
    // (the new slice follows the done one; each page links to the other)
    const original = done(true, 'It answers.');
    const changes = { ...entry('04'), n: '09', slice: { ...entry('04').slice, specPath: '.relay/milestones/v1/09-changes.md', title: 'Changes to Core backend', follows: original.slice.specPath } };
    const all = [original, changes];
    assert.deepEqual(linksOf(original, all).map((link) => [link.kind, link.entry.n]), [['followedBy', '09']]);
    assert.match(page(original, all), /<span class="k-hint">[^]*?<\/span><span class="k-chip k-chip-done">Done<\/span><button type="button" class="k-btn k-btn-quiet k-btn-sm k-follow">Followed by 09 · Changes to Core backend<span class="codicon codicon-arrow-right" aria-hidden="true"><\/span><\/button><\/div>/);
    assert.match(renderToStaticMarkup(<SlicePage bridge={bridge} entry={changes} tab="overview" onTab={noop} act={sliceAct} history={[]} now={NOW} entries={all} />), /k-follow">Follows 01 · Core backend<span class="codicon codicon-arrow-right"/);
  });
});

suite('Stage 4, proven by tests: the screens (docs/design/mockups/proven-by-tests.html)', () => {
  const settled = () =>
    entriesOf(
      plan(
        milestone({
          slices: [
            slice('04-draft.md', 'Keep a note you haven’t added yet', 'Failed · two rounds of checking were not enough', {
              record: record('failed', {
                reason: 'two rounds of checking were not enough',
                retry: 'build',
                tier: 'normal',
                workChat: { sessionId: 'coder-4', agent: 'Coder' },
                failure: { owner: 'settle', branch: null, again: 'Re-planning makes a new revision of its plan with Lead, then builds it again. You are not asked to judge the code.', output: null, tried: [], sides: [{ reviewer: 'Reviewer', wants: 'Save the draft at most once every 300 ms.', builder: 'Coder', says: 'A delay loses the last characters typed before a reload.' }] },
              }) as never,
              chatId: 'chat-4',
              checkSize: 'normal',
            }),
          ],
        }),
      ),
    )[0];

  test('a slice its check and its builder could not settle: Home\'s card "Couldn’t settle" with both sides, and Let Lead re-plan the slice or Stop the slice', () => {
    const asked: string[] = [];
    const entry = settled();
    assert.deepEqual([entry.group, actionOf(entry), standingOf(entry)], ['needs', 'question', { word: 'Needs you', tone: 'needs' }]);
    const [card] = homeActions([entry], [], { retry: noop, open: noop, replan: (specPath) => void asked.push(`replan ${specPath}`), stop: (specPath) => void asked.push(`stop ${specPath}`) });
    assert.deepEqual([card.kind, card.word, card.why, card.buttons.map((button) => button.label)], ['question', 'Couldn’t settle', 'Two rounds of checking weren’t enough. Reviewer still wants: Save the draft at most once every 300 ms. Coder says: A delay loses the last characters typed before a reload.', ['Let Lead re-plan the slice', 'Stop the slice']]);
    card.buttons.forEach((button) => button.run?.());
    assert.deepEqual(asked, ['replan .relay/milestones/v1/04-draft.md', 'stop .relay/milestones/v1/04-draft.md']);
    const html = renderToStaticMarkup(<ActionCards actions={[card]} />);
    assert.match(html, /<article class="k-acard k-act k-act-question" aria-label="Couldn’t settle: Keep a note you haven’t added yet"><div class="k-acard-head"><span class="k-actpill k-act-question">Couldn’t settle<\/span>/);
  });

  test('its Overview box: Needs you after 2 rounds of checking, where they stand, the two buttons and its work; its size as the check badge in its top line', () => {
    const asked: string[] = [];
    const html = renderToStaticMarkup(<SlicePage bridge={bridge} entry={settled()} tab="overview" onTab={noop} act={{ ...sliceAct, replan: (specPath: string) => void asked.push(`replan ${specPath}`), stop: noop } as SliceActions} history={[]} now={NOW} />);
    assert.match(html, /<span class="k-hint">Foundation · slice 04 <span class="k-check k-check-normal" title="Normal check: its reviewers read the change"><span class="k-check-bars" aria-hidden="true"><i class="on"><\/i><i class="on"><\/i><i><\/i><i><\/i><\/span>Normal check<\/span><\/span>/);
    assert.match(html, /<span class="k-chip k-chip-needs">Needs you<\/span>/);
    assert.match(html, /<section class="k-box k-box-needs rl-failure"><div class="k-line"><span class="k-chip k-chip-accent k-chip-needs">Needs you<\/span><span class="k-hint">after 2 rounds of checking<\/span><\/div><h3>Two rounds of checking were not enough\.<\/h3>/);
    assert.match(html, /<span>Where they stand<\/span><\/div><div class="rl-tried-row"><b>Reviewer still wants<\/b>.*?Save the draft at most once every 300 ms\..*?<b>Coder says<\/b>/);
    assert.match(html, /<button type="button" class="k-btn k-btn-primary" title="Lead gets the slice, the findings and both sides[^"]*">Let Lead re-plan the slice<\/button><button type="button" class="k-btn" title="Marks it stopped; its copy is kept until you delete the slice">Stop the slice<\/button><button type="button" class="k-btn" title="Opens Coder\&#x27;s chat">Open its work<\/button><\/div><p class="rl-muted">Re-planning makes a new revision of its plan with Lead, then builds it again\. You are not asked to judge the code\.<\/p>/);
    assert.doesNotMatch(html, /Try again|Fix it with Lead/);
    // The step is named Check, with what it asks first
    assert.match(html, /title="One independent check, sized to the change\. Its first question: does each check have a test that really proves it, and did it pass\?[^"]*"/);
  });

  test('a project with no tests: the offer to set them up is no card and no need (it is a note from Relay in the project’s chat); its slices say "not proven by tests"', () => {
    const without = { ...plan(), check: null, offerTests: true };
    const { others } = feedOf(without, undefined, { openChat: noop, answer: noop, decide: noop, carryOn: noop }, { retry: noop, retryMilestone: noop, commitFirst: noop });
    assert.deepEqual(others, []);
    assert.deepEqual(homeActions([], others, { retry: noop, open: noop }), []);
    // (what needs the owner there is only its slices: nothing of the project's own)
    assert.deepEqual(needsOf(without, undefined).filter((need) => need.about !== 'slice'), []);
    const notProven = entriesOf(plan(milestone({ slices: [slice('09-dark.md', 'Dark mode', 'Build', { record: record('building', { tier: 'normal', notProven: true }) as never, checkSize: 'normal' })] })))[0];
    assert.match(renderToStaticMarkup(<SlicePage bridge={bridge} entry={notProven} tab="overview" onTab={noop} act={sliceAct as SliceActions} history={[]} now={NOW} />), /<span class="k-hint">Foundation · slice 09 <span class="k-check k-check-normal"[^>]*>.*?Normal check<\/span> · not proven by tests<\/span>/);
  });

  test('the size of a check is one badge, its own outlined look with a bar a step: on the Board\'s card beside its number, as on the slice\'s page; none when it is not known', () => {
    const sized = (file: string, title: string, size: 'small' | 'ui' | 'risky' | null) => slice(file, title, 'Plan · agreed, ready to build', { checkSize: size });
    const shown = entriesOf(plan(milestone({ slices: [sized('01-tags.md', 'Tags', 'small'), sized('02-dark.md', 'Dark mode', 'ui'), sized('03-sync.md', 'Sync to the cloud', 'risky'), sized('04-old.md', 'Old work', null)] })));
    const html = renderToStaticMarkup(<Board milestones={[milestone()]} entries={shown} act={{} as never} />);
    assert.match(html, /<span class="k-bcard-num">01<\/span><span class="k-check k-check-small" title="Small check: one quick look at its evidence, by one reviewer"><span class="k-check-bars" aria-hidden="true"><i class="on"><\/i><i><\/i><i><\/i><i><\/i><\/span>Small check<\/span>/);
    assert.match(html, /<span class="k-check k-check-ui"[^>]*><span class="k-check-bars" aria-hidden="true"><i class="on"><\/i><i class="on"><\/i><i class="on"><\/i><i><\/i><\/span>UI check<\/span>/);
    assert.match(html, /<span class="k-check k-check-risky"[^>]*><span class="k-check-bars" aria-hidden="true">(<i class="on"><\/i>){4}<\/span>Risky check<\/span>/);
    assert.equal(html.match(/class="k-check /g)?.length, 3);
  });

  test('Activity: covered by tests, the quick evidence check approving with a small fix, the findings with the Coder\'s answers and the Reviewer\'s ruling', () => {
    const at = (minutesAgo: number) => NOW - minutesAgo * MIN;
    const one = (step: string, kind: ActivityEntry['kind'], actor: string, words: string, minutesAgo: number, detail: ActivityEntry['detail'] = null, tried = 1): ActivityEntry => ({ at: at(minutesAgo), step, try: tried, kind, actors: [{ name: actor, sessionId: null }], parts: [{ words }], text: words, detail, links: {} });
    const entries = [
      one('Build', 'covers', 'Coder', 'covered check 1 with 3 new tests', 50, { covers: [{ n: 1, text: '`node --test notes/` passes.', tests: [{ test: 'notes/tags.test.js › tags are lower-cased', reused: false }] }, { n: 2, text: 'A note survives a reload.', tests: [] }] }),
      one('Check: Small', 'handover', 'Relay', 'handed the quick evidence check to Reviewer · fast model, low effort', 45),
      one('Check: Small', 'withfixes', 'Reviewer', 'approved with 1 small fix', 40, { findings: [{ severity: 'small', where: 'notes/tags.js:2', text: 'Say `#--` is not a tag.', state: 'open', answer: null, ruling: null }] }),
      one('Check: Normal · round 2', 'ruled', 'Reviewer', 'ruled on the disputed finding: dropped', 10, { findings: [{ severity: 'must', where: null, text: 'Save at most every 300 ms.', state: 'dropped', answer: { state: 'disputed', why: 'A delay loses the last keys.', by: 'Coder' }, ruling: { state: 'dropped', why: 'Agreed.' } }] }),
    ];
    const html = renderToStaticMarkup(<Activity entries={entries} files={[]} act={sliceAct as SliceActions} now={NOW} />);
    // Under the check's own heading, with its size and round
    assert.deepEqual([...html.matchAll(/<div class="k-label k-tl-head"><span>([^<]+)<\/span><\/div>/g)].map((m) => m[1]), ['Build', 'Check: Small', 'Check: Normal · round 2']);
    // Each new kind its own badge on the agent's initial
    assert.match(html, /aria-label="Covered by tests"[^>]*>.*?codicon-link/);
    assert.match(html, /aria-label="Approved with small fixes"[^>]*>.*?<span class="k-tl-badge k-tl-done"><span class="codicon codicon-verified"/);
    assert.match(html, /aria-label="Ruled on a disputed finding"[^>]*>.*?<span class="k-tl-badge k-tl-done"><span class="codicon codicon-law"/);
    // What they unfold to: each check with its tests (New, Reused, No test); each finding Must or Small, where, its answer and its ruling
    assert.match(html, /<div class="k-tl-said"><div class="k-line"><b>Check 1<\/b><\/div><div class="k-stack"><span><code>node --test notes\/<\/code> passes\.<\/span><div class="k-line"><span class="k-chip k-chip-work">New<\/span><code>notes\/tags\.test\.js › tags are lower-cased<\/code><\/div>/);
    assert.match(html, /<b>Check 2<\/b>.*?<span class="k-chip k-chip-bad">No test<\/span>/);
    assert.match(html, /<div class="k-line"><span class="k-chip">Small<\/span><code>notes\/tags\.js:2<\/code><\/div>/);
    assert.match(html, /<span class="k-chip k-chip-bad">Must<\/span><\/div><div class="k-stack"><span>Save at most every 300 ms\.<\/span><div class="k-line"><b>Coder<\/b><span class="k-chip k-chip-needs">Disputed<\/span><span>A delay loses the last keys\.<\/span><\/div><div class="k-line"><b>Reviewer<\/b><span class="k-chip k-chip-done">Dropped<\/span><span>Agreed\.<\/span><\/div>/);
  });

  test('Evidence: a check proved by tests says why it is not met, beside what was shown for it', () => {
    const shown = slice('10-keep.md', 'Keep notes', 'Build', {
      record: record('building', { tier: 'normal' }) as never,
      checks: [{ id: 'c2', n: 2, text: 'A note added, then the page reloaded: the note is still there.', kind: 'tests', status: 'not-met', why: 'No passing test covers it: what was shown is not one of the project\'s tests.', evidence: [] }] as never,
      evidence: [{ id: 2, checkId: 'c2', kind: 'shown', result: 'passed', text: 'Simulated the page in a vm.', files: ['notes/app.js'], stamp: 's', by: 'Coder', at: NOW - 5 * MIN, current: true }] as never,
    });
    const html = renderToStaticMarkup(<SlicePage bridge={bridge} entry={entriesOf(plan(milestone({ slices: [shown] })))[0]} tab="evidence" onTab={noop} act={sliceAct as SliceActions} history={[]} now={NOW} />);
    assert.match(html, /<span class="rl-k">Proved by tests · No passing test covers it: what was shown is not one of the project&#x27;s tests\.<\/span>/);
  });

  // (while the engine starts, nothing is read yet: General was missing, the page jumped to it later, and Approvals said
  // "Nothing yet." of what had not been read)
  test('Settings before anything has been read: every tab, General open, and "Reading…", never "Nothing yet."', () => {
    const html = renderToStaticMarkup(<SettingsSection bridge={bridge} setup={undefined} health={undefined} now={NOW} onSetupFix={noop} onSetupHide={noop} onCopyHealth={noop} onClearHealth={noop} />);
    assert.deepEqual([...html.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((tab) => `${tab[2]}${tab[1] === 'true' ? ' (open)' : ''}`), ['General (open)', 'Approvals', 'Tests']);
    assert.match(html, /<div class="rl-narrowcol"><p class="k-empty">Reading…<\/p>/);
    assert.doesNotMatch(html, /Nothing yet|k-settings/);
  });

  test('Settings › Approvals: exposes local Docker registry alongside command, tag, and none for viewing and editing', () => {
    const saved = renderToStaticMarkup(
      <SettingsSection
        bridge={bridge}
        setup={undefined}
        health={undefined}
        now={NOW}
        initialTab="approvals"
        initialApprovals={{
          leaving: {
            byItself: false,
            pullRequests: false,
            recipe: 'Publish to 10.99.0.1:5000/shepless/relay',
            proved: 'Proved without publishing: Dockerfile is in the project.',
            saved: { kind: 'registry', registry: '10.99.0.1:5000', image: 'shepless/relay', dockerfile: 'Dockerfile' },
            suggestion: null,
          },
        }}
        onSetupFix={noop}
        onSetupHide={noop}
        onCopyHealth={noop}
        onClearHealth={noop}
      />,
    );
    assert.match(saved, /<b>How this project is released<\/b><span>Now: Publish to 10\.99\.0\.1:5000\/shepless\/relay\./);
    assert.match(saved, /Edit local Docker registry…/);
    assert.match(saved, /A command…/);
    assert.match(saved, /Tag the version and push/);
    assert.match(saved, /This project is not released/);
    assert.match(saved, /<b>Local Docker registry<\/b><span>Builds Dockerfile and pushes 10\.99\.0\.1:5000\/shepless\/relay \(\+ :latest\) with a git tag backup\.<\/span>.*?<code class="k-code">10\.99\.0\.1:5000\/shepless\/relay<\/code>.*?Edit<\/button>/);

    const editing = renderToStaticMarkup(
      <SettingsSection
        bridge={bridge}
        setup={undefined}
        health={undefined}
        now={NOW}
        initialTab="approvals"
        initialApprovals={{
          leaving: {
            byItself: false,
            pullRequests: false,
            recipe: null,
            proved: '',
            saved: null,
            suggestion: { kind: 'registry', registry: '10.99.0.1:5000', image: 'shepless/iptv', dockerfile: 'Dockerfile' },
          },
          editingRegistry: true,
        }}
        onSetupFix={noop}
        onSetupHide={noop}
        onCopyHealth={noop}
        onClearHealth={noop}
      />,
    );
    assert.match(editing, /Use detected 10\.99\.0\.1:5000\/shepless\/iptv/);
    assert.match(editing, /aria-label="Registry" value="10\.99\.0\.1:5000"/);
    assert.match(editing, /aria-label="Image" value="shepless\/iptv"/);
    assert.match(editing, /aria-label="Dockerfile" value="Dockerfile"/);
    assert.match(editing, />Save<\/button>/);
    assert.match(editing, />Cancel<\/button>/);
  });

  test('Settings › Tests: the full run against its budget with its bar, when it was last timed and with what, and the budget', () => {
    const html = renderToStaticMarkup(<TestsTab bridge={bridge} now={NOW} initial={{ last: { id: 't', project: '/w', command: 'node --test notes/', startedAt: NOW - 120 * MIN, endedAt: NOW - 120 * MIN + 100_000, passed: 42, failed: 0, slowest: [] }, budgetMinutes: 3, command: 'node --test notes/', over: false }} />);
    assert.match(html, /<b>Test command<\/b><span>Runs before each slice merges: node --test notes\/<\/span><\/div><div class="k-line"><code class="k-code">node --test notes\/<\/code><button type="button" class="k-btn k-btn-sm">Change<\/button><\/div>/);
    assert.match(html, /<b>Full test run: 1 min 40 s of 3 min<\/b><span>Timed by Relay when nothing is being built, at most once a day and after each milestone is done\. Last timed 2h ago, with node --test notes\/: 42 passed\.<\/span>/);
    assert.match(html, /<span class="k-bar" role="img" aria-label="1 min 40 s of 3 min" title="1 min 40 s of 3 min"><i style="width:56%"><\/i><\/span>/);
    assert.match(html, /<b>Time budget for the full run<\/b>/);
    assert.doesNotMatch(html, /Effort follows/);
    // BarActions forwards disabled to overflow menu items
    const barHtml = renderToStaticMarkup(<BarActions actions={[{ label: 'Save', primary: true, run: noop }, { label: 'Edit', run: noop }, { label: 'Delete', danger: true, disabled: true, run: noop }]} />);
    assert.match(barHtml, /role="menuitem" class="k-menu-item k-menu-danger" disabled="">Delete<\/button>/);
  });
});

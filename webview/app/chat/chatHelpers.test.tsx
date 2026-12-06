import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WorkNode } from '../../../src/shared/contracts/dashboard';
import { stepTitle } from './Items';
import { buildTranscript, exchangesOf, replyText } from './model';
import { ExchangeView } from './Exchange';
import { HelpersPillView, PILL_ROWS, helpersPill, markAllOpened, markOpened, openedHelpers, pillList, pillRows, pillSaid } from './HelpersPill';
import { reconnectDelayMs, tagSendRequest } from '../webClient';
import { deckKeptKey } from './Deck';
import { item, turn } from './chatTestKit';

suite('The foot of a reply: the links Relay adds, and Copy reply (question-cards.html, C)', () => {
  const t1 = turn('t1', 1, 'user', 'ended');
  const actions = { cwd: null, openLink: () => undefined, openFile: () => undefined, openDiff: () => undefined, answer: () => undefined } as never;
  const two = [
    item('user_message', 't1', { text: 'go' }),
    item('assistant_message', 't1', { text: 'Slice 19 is building now.\n\n```ts\nconst x = 1;\n```' }),
    item('tool_call', 't1', { title: 'mcp__relay__slice_build', state: 'completed', rawInput: { slice: '.relay/milestones/M1/19-presence.md' } }),
    item('assistant_message', 't1', { text: '## Next\n\n- Release Safety fixes' }),
    item('notice', 't1', { noticeKind: 'touched', touched: [{ kind: 'slice', specPath: '.relay/milestones/M1/19-presence.md' }] }),
  ];

  test('the text Copy reply copies is every part of the agent\'s message in the turn, as written, in order: never its steps, links or the line on what changed', () => {
    const [exchange] = exchangesOf(buildTranscript([t1], two), null, stepTitle);
    assert.equal(replyText(exchange), 'Slice 19 is building now.\n\n```ts\nconst x = 1;\n```\n\n## Next\n\n- Release Safety fixes');
    assert.deepEqual(exchange.touched, [{ kind: 'slice', specPath: '.relay/milestones/M1/19-presence.md' }]);
  });

  test('a slice started: its tag and its live word, then Board, on one row with Copy reply at its end; nothing for the notice itself', () => {
    const [exchange] = exchangesOf(buildTranscript([t1], two), null, stepTitle);
    let word = 'Building';
    const linkOf = (link: { to: string }) => (link.to === 'slice' ? { label: 'M1 · 19', word, tone: 'work' as const, open: () => undefined } : { label: 'Board', open: () => undefined });
    const html = () => renderToStaticMarkup(<ExchangeView exchange={exchange} actions={{ ...(actions as object), linkOf } as never} agent="Lead" />);
    assert.match(
      html(),
      /<div class="c-foot"><div class="c-links" aria-label="Where this is in Relay"><a href="#" class="k-ev c-chip c-work"><i aria-hidden="true"><\/i><span>M1 · 19<\/span><span class="c-st">Building<\/span><\/a><a href="#" class="k-ev c-chip c-go"><span>Board<\/span><span class="c-arrow" aria-hidden="true">→<\/span><\/a><\/div><span class="k-foot">Nothing changed<\/span><span class="k-grow"><\/span><button type="button" class="k-btn k-btn-quiet k-btn-icon k-btn-sm c-copy" aria-label="Copy reply" title="Copy reply"><span class="codicon codicon-copy" aria-hidden="true"><\/span><\/button><\/div>/,
    );
    // (the word is read again from the one rule: drawn again, "Building" is "Done")
    word = 'Done';
    assert.match(html(), /<span>M1 · 19<\/span><span class="c-st">Done<\/span>/);
    // (a link to something that no longer exists is not shown)
    const gone = renderToStaticMarkup(<ExchangeView exchange={exchange} actions={{ ...(actions as object), linkOf: (link: { to: string }) => (link.to === 'slice' ? undefined : { label: 'Board', open: () => undefined }) } as never} agent="Lead" />);
    assert.doesNotMatch(gone, /M1 · 19/);
    assert.equal((html().match(/Copy reply/g) ?? []).length, 2, 'one button (its label and its title)');
  });

  test('more than three links: three, then "+N", on the one row; a reply with no Relay call has no links; the owner\'s message and notices have no Copy reply', () => {
    const items = ['01', '02', '03', '04', '05'].map((n) => ({ kind: 'item', specPath: `M1/${n}.md` }));
    const [many] = exchangesOf(buildTranscript([t1], [item('user_message', 't1', { text: 'where are we?' }), item('assistant_message', 't1', { text: 'Here.' }), item('notice', 't1', { noticeKind: 'touched', touched: items })]), null, stepTitle);
    const linkOf = (link: { specPath: string }) => ({ label: link.specPath, word: 'Planned', tone: 'quiet' as const, open: () => undefined });
    const html = renderToStaticMarkup(<ExchangeView exchange={many} actions={{ ...(actions as object), linkOf } as never} agent="Lead" />);
    assert.equal((html.match(/class="k-ev c-chip c-quiet"/g) ?? []).length, 3);
    assert.match(html, /<span class="k-ev c-chip c-more">\+2<\/span><\/div>/);
    const [plain] = exchangesOf(buildTranscript([t1], [item('user_message', 't1', { text: 'thanks' }), item('assistant_message', 't1', { text: 'You are welcome.' })]), null, stepTitle);
    const bare = renderToStaticMarkup(<ExchangeView exchange={plain} actions={{ ...(actions as object), linkOf } as never} agent="Lead" />);
    assert.doesNotMatch(bare, /c-links/);
    // (the button is on the agent's reply only: once, after the reply's text, never in the owner's message)
    assert.equal((bare.match(/aria-label="Copy reply"/g) ?? []).length, 1);
    assert.ok(bare.indexOf('aria-label="Copy reply"') > bare.indexOf('You are welcome.'));
    assert.ok(bare.indexOf('k-you') < bare.indexOf('You are welcome.'));
    const note = exchangesOf(buildTranscript([], [item('notice', null, { noticeKind: 'fresh_start', agent: 'Lead', by: 'owner' })]), null, stepTitle);
    assert.doesNotMatch(renderToStaticMarkup(<ExchangeView exchange={note[0]} actions={actions} agent="Lead" />), /Copy reply/);
  });
});


suite('The helpers pill in the chat head (the owner, 2026-11-30)', () => {
  const helper = (agent: string, more: Partial<WorkNode> = {}): WorkNode => ({ sessionId: `pill-${agent.toLowerCase()}`, agent, headline: `${agent} looks at the login form and its error states`, state: 'working', activity: 'Editing src/login.ts', since: 0, reasons: [], result: null, dispatchId: `d-${agent}`, startedAt: 0, endedAt: null, verdict: null, children: [], ...more });
  const chat = { sessionId: 'lead-chat' };
  const draw = (helpers: WorkNode[], opened: ReadonlySet<string>, startOpen = false, startUnfolded = false) => renderToStaticMarkup(<HelpersPillView pill={helpersPill(chat, helpers, opened)} onOpen={() => undefined} startOpen={startOpen} startUnfolded={startUnfolded} />);
  const names = (nodes: readonly WorkNode[]) => nodes.map((node) => node.agent);

  test('shown with two at work: the blue dot and "2 working", and no live text', () => {
    const helpers = [helper('Builder'), helper('Reviewer', { state: 'starting' })];
    const pill = helpersPill(chat, helpers, new Set())!;
    assert.deepEqual([names(pill.atWork), names(pill.fresh), pill.shown], [['Builder', 'Reviewer'], [], true]);
    const html = draw(helpers, new Set());
    assert.match(html, /<button type="button" class="k-hpill k-hpill-work" aria-haspopup="menu" aria-expanded="false"><span class="k-map-dot k-map-dot-work" aria-hidden="true"><\/span>2 working<\/button>/);
    // (what they are doing now is never in it)
    assert.doesNotMatch(html, /Editing src\/login\.ts/);
  });

  test('the pill\'s words: "2 working · 6 new", a part dropped when its count is 0', () => {
    const working = [helper('A'), helper('B', { state: 'waiting' })];
    const done = ['C', 'D', 'E', 'F', 'G', 'H'].map((name) => helper(name, { state: 'done' }));
    assert.equal(pillSaid(helpersPill(chat, [...working, ...done], new Set())!), '2 working · 6 new');
    assert.equal(pillSaid(helpersPill(chat, done, new Set())!), '6 new');
    assert.equal(pillSaid(helpersPill(chat, [...working, ...done], new Set(done.map((node) => node.sessionId)))!), '2 working');
  });

  test('all finished and some not opened: "N new", the dot quiet; opened ones leave the list', () => {
    const helpers = [helper('Builder', { state: 'done' }), helper('Reviewer', { state: 'failed' })];
    const pill = helpersPill(chat, helpers, new Set(['pill-builder']))!;
    assert.deepEqual([names(pill.atWork), names(pill.fresh), pill.shown], [[], ['Reviewer'], true]);
    assert.equal(pillSaid(pill), '1 new');
    assert.match(draw(helpers, new Set()), /<button type="button" class="k-hpill" aria-haspopup="menu" aria-expanded="false"><span class="k-map-dot" aria-hidden="true"><\/span>2 new<\/button>/);
    // (the opened Builder is in no row, folded or not)
    assert.doesNotMatch(draw(helpers, new Set(['pill-builder']), true, true), /<b>Builder<\/b>/);
  });

  test('hidden once all are opened, and when there are none', () => {
    const helpers = [helper('Builder', { state: 'done' }), helper('Reviewer', { state: 'idle' })];
    assert.equal(helpersPill(chat, helpers, new Set(['pill-builder', 'pill-reviewer']))?.shown, false);
    assert.equal(draw(helpers, new Set(['pill-builder', 'pill-reviewer'])), '');
    assert.equal(helpersPill(chat, [], new Set()), null);
    assert.equal(draw([], new Set()), '');
    // (the chat itself is never its own helper)
    assert.equal(helpersPill(chat, [helper('Lead', { sessionId: 'lead-chat' })], new Set()), null);
    // One at work keeps it up, opened or not
    assert.equal(helpersPill(chat, [helper('Builder')], new Set(['pill-builder']))?.shown, true);
  });

  test("opened, its list is the card's rows, working first; the new ones fold into one line that unfolds in place; a row asks to open that helper's chat and marks it opened", () => {
    const helpers = [helper('Reviewer', { state: 'done' }), helper('Builder')];
    const html = draw(helpers, new Set(), true);
    assert.match(html, /aria-expanded="true"/);
    const row = (agent: string, tone: string, word: string) => `<a href="#" role="menuitem" class="k-helper k-helper-${tone}" title="Open ${agent} chat"><i aria-hidden="true"></i><b>${agent}</b><span>${agent} looks at the login form and its error states</span><em>${word}</em></a>`;
    const markAll = '<button type="button" role="menuitem" class="k-menu-item">Mark all seen</button>';
    assert.ok(html.includes(`<span class="k-menu-list k-hpill-list" role="menu">${row('Builder', 'working', 'Working')}<button type="button" role="menuitem" class="k-menu-item" aria-expanded="false">1 done · new ›</button>${markAll}</span>`));
    // Unfolded, the line is the rows it held, in place
    assert.ok(draw(helpers, new Set(), true, true).includes(`role="menu">${row('Builder', 'working', 'Working')}${row('Reviewer', 'done', 'Done')}${markAll}</span>`));
    // No new ones: no fold and no "Mark all seen"
    assert.doesNotMatch(draw([helper('Builder')], new Set(), true), /done · new|Mark all seen/);
    // Closed, the list is there but hidden
    assert.match(draw(helpers, new Set()), /<span class="k-menu-list k-hpill-list" role="menu" hidden="">/);
    const asked: string[] = [];
    const rows = pillRows(helpers, (id) => asked.push(id));
    rows[0].onOpen();
    assert.deepEqual(asked, ['pill-reviewer']);
    // (opened, a finished helper no longer keeps the pill up)
    markOpened('pill-reviewer');
    assert.ok(openedHelpers().has('pill-reviewer'));
    assert.equal(helpersPill(chat, [helpers[0]], openedHelpers())?.shown, false);
  });

  test('at most 6 rows, then "+N more in Earlier chats"', () => {
    const working = ['A', 'B', 'C', 'D'].map((name) => helper(name));
    const done = ['E', 'F', 'G', 'H', 'I'].map((name) => helper(name, { state: 'done' }));
    const pill = helpersPill(chat, [...done, ...working], new Set())!;
    assert.deepEqual(pillList(pill, false), { rows: working, fold: '5 done · new ›', more: 0 });
    const unfolded = pillList(pill, true);
    assert.equal(PILL_ROWS, 6);
    assert.deepEqual([names(unfolded.rows), unfolded.fold, unfolded.more], [['A', 'B', 'C', 'D', 'E', 'F'], null, 3]);
    const html = draw([...done, ...working], new Set(), true, true);
    assert.equal((html.match(/class="k-helper /g) ?? []).length, 6);
    assert.match(html, /<span class="k-menu-item k-hpill-more">\+3 more in Earlier chats<\/span><button type="button" role="menuitem" class="k-menu-item">Mark all seen<\/button><\/span>/);
    // Eight at work, folded: six rows, "+2 more"
    assert.equal(pillList(helpersPill(chat, ['1', '2', '3', '4', '5', '6', '7', '8'].map((name) => helper(name)), new Set())!, false).more, 2);
  });

  test('"Mark all seen" marks every finished one opened, in the one store; the working ones stay', () => {
    const helpers = [helper('Seen1', { state: 'done' }), helper('Seen2', { state: 'failed' }), helper('Busy')];
    markAllOpened(helpersPill(chat, helpers, openedHelpers())!.fresh.map((node) => node.sessionId));
    assert.ok(openedHelpers().has('pill-seen1') && openedHelpers().has('pill-seen2'));
    const after = helpersPill(chat, helpers, openedHelpers())!;
    assert.deepEqual([names(after.atWork), after.fresh.length, pillSaid(after)], [['Busy'], 0, '1 working']);
    assert.equal(helpersPill(chat, helpers.slice(0, 2), openedHelpers())?.shown, false);
  });
});


suite('A deck kept while the owner looks elsewhere', () => {
  test('is kept by the set of its questions: the same questions in any order are one deck; a question more or less is another', () => {
    assert.equal(deckKeptKey(['q1', 'q2', 'q3']), deckKeptKey(['q3', 'q1', 'q2']));
    assert.notEqual(deckKeptKey(['q1', 'q2', 'q3']), deckKeptKey(['q1', 'q2']));
    assert.notEqual(deckKeptKey(['q1', 'q2']), deckKeptKey(['q1', 'q4']));
  });
});

suite('Web client reconnect & request idempotency helpers', () => {
  test('computes bounded exponential reconnect backoff and tags session.send with clientRequestId', () => {
    assert.equal(reconnectDelayMs(0, 0), 500);
    assert.equal(reconnectDelayMs(0, 1), 625);
    assert.equal(reconnectDelayMs(1, 0), 1000);
    assert.equal(reconnectDelayMs(10, 0), 10_000);
    assert.equal(reconnectDelayMs(10, 1), 12_500);

    const req = { type: 'request', id: 7, name: 'session.send', params: { sessionId: 's1', text: 'hi' } };
    const tagged = tagSendRequest(req, () => 'req-42') as { params: { clientRequestId?: string } };
    assert.equal(tagged.params.clientRequestId, 'req-42');
    // Existing clientRequestId is preserved
    const again = tagSendRequest(tagged, () => 'req-99') as { params: { clientRequestId?: string } };
    assert.equal(again.params.clientRequestId, 'req-42');
    // Non-session.send messages untouched
    const other = { type: 'watch', view: 'plan' };
    assert.strictEqual(tagSendRequest(other, () => 'req-1'), other);
  });
});

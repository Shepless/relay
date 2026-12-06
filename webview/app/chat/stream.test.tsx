import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Item, Session, Turn } from '../../../src/shared/contracts/journal';
import type { StreamDelta } from '../../../src/shared/contracts/runtimeApi';
import { ChatCardView, openDetail, rowToggled, type ChatCardProps, type DetailTarget } from '../kit/Detail';
import { lexing } from '../Markdown';
import { ExchangeView, sameExchange } from './Exchange';
import type { ItemActions } from './Items';
import { buildTranscript, exchangesOf } from './model';
import { liveCaughtUp, mergeTranscript, placeDelta, withLive, type LiveText } from './transcript';

let ordinal = 0;
const item = (kind: Item['kind'], turnId: string | null, payload: Record<string, unknown>, more: Partial<Item> = {}): Item => ({ sessionId: 's1', itemId: `i${++ordinal}`, turnId, ordinal, revision: 1, kind, payload, hidden: false, createdAt: 0, updatedAt: 0, ...more });
const turn = (id: string, n: number, state: Turn['state']): Turn => ({ id, sessionId: 's1', ordinal: n, source: 'user', state, stopReason: null, createdAt: 0, startedAt: 0, endedAt: state === 'running' ? null : 1000, treeBefore: null, treeAfter: null });
const session = { id: 's1', agentName: 'Lead', runnerKind: 'generic', runnerSessionId: 'r1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'working', cwd: '/work/tiktok', runner: null, baseTree: null, createdAt: 0, updatedAt: 0, doneAt: null } as Session;
const actions: ItemActions = { cwd: '/work/tiktok', openLink: () => undefined, openFile: () => undefined, openDiff: () => undefined, answer: () => undefined };
const step = (one: Item) => String(one.payload.title ?? '');

/** The app's stylesheet for the chat, with its comments taken out. */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const css = (require(path.join(path.resolve(__dirname, '..', '..', '..', '..', '..'), 'scripts', 'app-styles.cjs')) as { styleFiles(root: string): { kit: string[] } }).styleFiles(path.resolve(__dirname, '..', '..', '..', '..', '..')).kit.map((file) => fs.readFileSync(file, 'utf8')).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
/** The declarations of every rule whose selector list names `selector` exactly. */
const rulesOf = (selector: string): string =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((rule) => rule[1].split(',').map((one) => one.trim()).includes(selector))
    .map((rule) => rule[2])
    .join(';');

suite('The chat never scrolls sideways (the owner, 2026-11-30)', () => {
  setup(() => {
    ordinal = 0;
  });

  // Layout is not measured here: mocha runs in Node, with no browser to lay out a page. What the measure found in a
  // real Chromium (Electron, offscreen, at 420, 700 and 1000 px: the chat 1,476 px wide in a 420 px window before, as
  // wide as the window after) is held by the rules below, on the very selectors the worst cases are drawn with
  test('the worst cases are drawn inside the column, each where its rule holds it', () => {
    const question = 'Now that we know what COLLECTION_ENABLED does, which default do you want for new deployments, and should the worker start by itself when the variable is missing from the environment file entirely?';
    const longCode = '`backend/src/collection/scheduler/CollectionSchedulerServiceImplementationFactoryProvider.getInstance().startCollectingEverything()`';
    const url = 'https://example.com/a/very/long/path/that/never/breaks/because/it/has/no/spaces/at/all/and/keeps/going?with=query&and=more';
    const table = '| Name | Default | What it does | Where it is read |\n|---|---|---|---|\n| COLLECTION_ENABLED_FOR_EVERY_SINGLE_ACCOUNT | false | turns the worker on for every account | backend/src/collection/config/environment.ts |';
    const code = '```sh\ndocker compose exec backend sh -c "COLLECTION_ENABLED=true node dist/collection/worker.js --accounts=all --since=2026-01-01T00:00:00Z --verbose"\n```';
    const items = [
      item('user_message', 't1', { text: 'What does it do?' }),
      item('assistant_message', 't1', { text: `Set \`\${COLLECTION_ENABLED:-false}\`. ${longCode}\n\nSee ${url}\n\n${table}\n\n${code}` }),
      item('question', 't1', { questionId: 'q1', title: question, state: 'answered', inChat: true, options: [] }),
      item('user_message', 't2', { text: 'Keep it false.' }),
    ];
    const exchanges = exchangesOf(buildTranscript([turn('t1', 1, 'ended'), turn('t2', 2, 'ended')], items), '/work/tiktok', step);
    const html = renderToStaticMarkup(<div className="k-chat-col">{exchanges.map((exchange) => <ExchangeView key={exchange.key} exchange={exchange} actions={actions} agent="Lead" />)}</div>);
    // (inline code in the answer, which may break anywhere; the table and the code block each in their own box)
    assert.match(html, /<div class="k-answer"><div class="md"><p>Set <code>\$\{COLLECTION_ENABLED:-false\}<\/code>\. <code>backend\/src\/collection/);
    assert.match(html, /<div class="md-table"><table>/);
    assert.match(html, /<div class="md-code"><pre data-lang="sh"><code>docker compose/);
    assert.ok(html.includes(`>${url.replace(/&/g, '&amp;')}</a>`), 'the address is a link in the answer, broken where it must be');
    // (the question answered, one line cut with "…")
    assert.ok(html.includes(`<span class="k-you-re" title="${question}">↩ Answering Lead: ${question}</span>`));
  });

  test('the rules: the column and each part of a message may be narrower than what it holds; text breaks anywhere; code and tables scroll in their own box; the answered question is one line', () => {
    assert.match(rulesOf('.k-chat'), /min-width: 0/);
    const column = rulesOf('.k-chat-col');
    assert.match(column, /min-width: 0/);
    assert.match(column, /overflow-wrap: anywhere/, 'a run of inline code, a long word or a URL breaks rather than widening the chat');
    for (const part of ['.k-chat-col > *', '.k-ex > *', '.k-reply > *', '.k-answer .md > *', '.k-step > span']) {
      assert.match(rulesOf(part), /min-width: 0/, part);
      assert.match(rulesOf(part), /max-width: 100%/, part);
    }
    for (const box of ['.k-chat-col .md pre', '.k-chat-col .md-table', '.k-chat-col .k-answer table']) {
      assert.match(rulesOf(box), /overflow-x: auto/, box);
      assert.match(rulesOf(box), /max-width: 100%/, box);
    }
    // (a table's cells and a code block's lines keep their width, and scroll in their box)
    assert.match(rulesOf('.k-chat-col .md table'), /overflow-wrap: normal/);
    const quote = rulesOf('.k-you-re');
    for (const rule of [/overflow: hidden/, /text-overflow: ellipsis/, /white-space: nowrap/, /max-width: 100%/]) {
      assert.match(quote, rule);
    }
  });
});

suite('A reply is written as it comes (the live line)', () => {
  setup(() => {
    ordinal = 0;
  });

  const delta = (itemId: string, offset: number, text: string, kind: StreamDelta['kind'] = 'assistant_message'): StreamDelta => ({ sessionId: 's1', itemId, kind, offset, text });

  test('deltas go on at the end of what is live, or of what is stored; one that follows on from neither waits for the store', () => {
    const live = new Map<string, LiveText>();
    const stored = item('assistant_message', 't1', { text: 'Once ' });
    // (the store has the first words already: the live line follows on from them)
    assert.equal(placeDelta(live, delta(stored.itemId, 5, 'upon '), stored), true);
    assert.equal(placeDelta(live, delta(stored.itemId, 10, 'a time'), stored), true);
    assert.deepEqual(live.get(stored.itemId), { kind: 'assistant_message', text: 'Once upon a time' });
    // (a missed delta: nothing is guessed)
    assert.equal(placeDelta(live, delta(stored.itemId, 40, 'later'), stored), false);
    assert.equal(live.get(stored.itemId)?.text, 'Once upon a time');
    // (a thought, before the store has it)
    assert.equal(placeDelta(live, delta('r1', 0, 'thinking', 'reasoning'), undefined), true);
  });

  test('the chat is drawn with the live words; only the growing item is new, and the store catching up lets go of them', () => {
    const items = [item('user_message', 't1', { text: 'Tell me' }), item('assistant_message', 't1', { text: 'Done.' }), item('user_message', 't2', { text: 'More' }), item('assistant_message', 't2', { text: 'Once ' })];
    const kept = mergeTranscript(undefined, { session, turns: [turn('t1', 1, 'ended'), turn('t2', 2, 'running')], items, draft: '', total: { items: 4, revisions: 4 } }, true)!;
    const live = new Map<string, LiveText>();
    placeDelta(live, delta(items[3].itemId, 5, 'upon a time'), items[3]);
    const shown = withLive(kept, live);
    assert.equal(shown.items[3].payload.text, 'Once upon a time');
    assert.deepEqual(shown.items.slice(0, 3), kept.items.slice(0, 3), 'the rest are the same objects');
    assert.ok(shown.items.slice(0, 3).every((one, index) => one === kept.items[index]));
    // (the store has the whole of it now: the live text goes)
    const caught = mergeTranscript(kept, { session, turns: kept.turns, items: [{ ...items[3], revision: 2, payload: { text: 'Once upon a time' } }], draft: '', total: { items: 4, revisions: 5 } }, false)!;
    liveCaughtUp(live, caught);
    assert.equal(live.size, 0);
    assert.equal(withLive(caught, live), caught);
  });

  test('a reply being written shows its words while it works, with the live caret; a finished one is not drawn or read again when another grows', () => {
    const turns = [turn('t1', 1, 'ended'), turn('t2', 2, 'running')];
    const finished = '# Findings\n\nThe flag is `COLLECTION_ENABLED`, read once.\n\n- one\n- two';
    const base = [item('user_message', 't1', { text: 'Look' }), item('assistant_message', 't1', { text: finished }), item('user_message', 't2', { text: 'And?' })];
    const growing = item('assistant_message', 't2', { text: 'It is' });
    const draw = (text: string) => {
      const exchanges = exchangesOf(buildTranscript(turns, [...base, { ...growing, payload: { text } }]), null, step);
      return { exchanges, html: exchanges.map((exchange) => renderToStaticMarkup(<ExchangeView exchange={exchange} actions={actions} agent="Lead" />)) };
    };
    const first = draw('It is');
    assert.match(first.html[1], /<div class="k-answer k-answer-live" aria-live="off"><div class="md"><p>It is<\/p><\/div><\/div>/);
    assert.match(first.html[1], /Working/);
    const before = lexing.count;
    const next = draw('It is read once, at start.');
    // (only the growing message was read into markdown again: the finished one came from what was read before)
    assert.equal(lexing.count - before, 1);
    assert.match(next.html[1], /<p>It is read once, at start\.<\/p>/);
    // (and the finished exchange is not drawn again: it says the same, while the growing one does not)
    const props = (exchange: (typeof first.exchanges)[number]) => ({ exchange, actions, agent: 'Lead' });
    assert.equal(sameExchange(props(first.exchanges[0]), props(next.exchanges[0])), true);
    assert.equal(sameExchange(props(first.exchanges[1]), props(next.exchanges[1])), false);
  });

  test('the caret takes no room and uses the kit\'s colour: nothing moves when the reply ends', () => {
    const caret = rulesOf('.k-answer-live .md > p:last-child::after');
    assert.match(caret, /width: 0/);
    assert.match(caret, /margin-left: 1px/);
    assert.match(caret, /margin-right: -3px/, 'its 1 px gap and 2 px line are given back');
    assert.match(caret, /border-left: 2px solid var\(--k-work\)/);
  });
});

/** Every element in a tree, depth first. */
function elements(node: ReactNode): ReactElement<Record<string, any>>[] {
  if (Array.isArray(node)) {
    return node.flatMap(elements);
  }
  if (!isValidElement(node)) {
    return [];
  }
  const element = node as ReactElement<Record<string, any>>;
  return [element, ...elements(element.props.children)];
}
const byClass = (node: ReactNode, name: string) => elements(node).filter((element) => typeof element.props.className === 'string' && element.props.className.split(' ').includes(name));

suite('A card in a chat is compact, and its detail is in the drawer (the owner, 2026-11-30)', () => {
  const card = (opened: string[] = []): ChatCardProps => ({
    label: 'Collection on by default',
    chip: <span className="k-chip k-chip-work">Building</span>,
    where: 'Side Requests · 04',
    title: 'Collection on by default, with a long title that goes on and on past the edge of the chat',
    strip: <ol className="rl-steps" />,
    fold: {
      label: '4 checks · not built yet',
      rows: ['a', 'b', 'c', 'd'].map((id) => ({ key: id, text: `Check ${id}: \`COLLECTION_ENABLED\` defaults to false in docker-compose.yml and in .env.example, and the worker reads it once` })),
    },
    onOpen: () => opened.push('open'),
  });

  test('folded by default: one header line (status, where, title), the steps, and the checks as one line with their count', () => {
    const html = renderToStaticMarkup(<ChatCardView {...card()} open={false} whole={new Set()} onFold={() => undefined} onRow={() => undefined} />);
    assert.match(html, /<button type="button" class="k-ccard-head" title="Open Collection on by default, with a long title[^"]*"><span class="k-chip k-chip-work">Building<\/span><span class="k-ccard-where">Side Requests · 04<\/span><b class="k-ccard-title">Collection on by default/);
    assert.match(html, /<div class="k-ccard-strip"><ol class="rl-steps"><\/ol><\/div>/);
    assert.match(html, /<button type="button" class="k-ccard-fold" aria-expanded="false"><span>4 checks · not built yet<\/span>/);
    assert.ok(!html.includes('k-ccard-row'), 'no check is shown folded');
    // (the title is one line, cut with "…")
    for (const rule of [/white-space: nowrap/, /text-overflow: ellipsis/, /overflow: hidden/]) {
      assert.match(rulesOf('.k-ccard-title'), rule);
    }
    // (the steps stay on the same line when they fit: the top wraps)
    assert.match(rulesOf('.k-ccard-top'), /flex-wrap: wrap/);
  });

  test('the fold opens in place and folds back; each check is one line, and its own click shows the whole of it', () => {
    let open = false;
    let whole: ReadonlySet<string> = new Set();
    const draw = () => ChatCardView({ ...card(), open, whole, onFold: (next) => (open = next), onRow: (key) => (whole = rowToggled(whole, key)) });
    byClass(draw(), 'k-ccard-fold')[0].props.onClick();
    assert.equal(open, true);
    const rows = byClass(draw(), 'k-ccard-row');
    assert.equal(rows.length, 4);
    assert.match(rulesOf('.k-ccard-text'), /white-space: nowrap/);
    elements(rows[1]).find((element) => element.type === 'button')?.props.onClick();
    assert.deepEqual([...whole], ['b']);
    assert.deepEqual(byClass(draw(), 'k-ccard-row-whole').map((row) => row.key), ['b']);
    byClass(draw(), 'k-ccard-fold')[0].props.onClick();
    assert.equal(open, false);
    assert.equal(byClass(draw(), 'k-ccard-row').length, 0);
  });

  test('the header asks for the slice to be opened; every detail goes through the one route: the drawer, or the Viewer for a file', () => {
    const opened: string[] = [];
    byClass(ChatCardView({ ...card(opened), open: false, whole: new Set(), onFold: () => undefined, onRow: () => undefined }), 'k-ccard-head')[0].props.onClick();
    assert.deepEqual(opened, ['open']);
    const went: string[] = [];
    const routes = { drawer: (target: DetailTarget) => went.push(`drawer:${target.kind}`), viewer: (target: DetailTarget) => went.push(`viewer:${target.kind}`) };
    for (const target of [{ kind: 'slice', specPath: 'a.md' }, { kind: 'milestone', id: 'M1' }, { kind: 'job', runId: 'r1' }, { kind: 'topic', name: 'backend' }, { kind: 'file', path: 'docs/a.html' }] as DetailTarget[]) {
      openDetail(target, routes);
    }
    assert.deepEqual(went, ['drawer:slice', 'drawer:milestone', 'drawer:job', 'drawer:topic', 'viewer:file']);
  });

  test('in a reply, the card is the compact one, and nothing in the reply is a dialog of the chat\'s own', () => {
    const items = [item('user_message', 'b1', { text: 'build it' }), item('tool_call', 'b1', { title: 'mcp__relay__slice_build', state: 'completed', rawInput: { slice: 'M1/04.md' } }), item('assistant_message', 'b1', { text: 'Started.' })];
    const [exchange] = exchangesOf(buildTranscript([turn('b1', 1, 'ended')], items), null, step);
    const html = renderToStaticMarkup(<ExchangeView exchange={exchange} actions={{ ...actions, sliceCard: () => <ChatCardView {...card()} open={false} whole={new Set()} onFold={() => undefined} onRow={() => undefined} /> }} agent="Lead" />);
    assert.ok(html.includes('<section class="k-ccard" aria-label="Collection on by default">'));
    assert.ok(!/role="dialog"|k-dialog|k-fmodal/.test(html), 'nothing in the reply is a dialog');
  });

  test('the owner\'s reply in tiktok, lean (2026-11-30: "OVERKILL in terms of listing stuff"): the card, a short line, and a row with Board alone; the slice is said once, in its card, and its milestone is not linked', () => {
    const slice = '.relay/milestones/side-requests/08-per-worker-truncate-db-reset.md';
    const title = 'Per-worker TRUNCATE DB reset and shared test images for faster merges';
    const said = "Started 08. It doesn't touch what 11 is changing, so both build at once, and it merges before 12 and 14 so they get the faster tests.";
    const items = [
      item('user_message', 'o1', { text: 'Start the faster tests slice' }),
      item('tool_call', 'o1', { title: 'mcp__relay__roadmap_item', state: 'completed', rawInput: { milestone: 'side-requests' } }),
      item('tool_call', 'o1', { title: 'mcp__relay__roadmap_item', state: 'completed', rawInput: { milestone: 'M2' } }),
      item('tool_call', 'o1', { title: 'mcp__relay__slice_build', state: 'completed', rawInput: { slice } }),
      item('assistant_message', 'o1', { text: said }),
      item('notice', 'o1', { noticeKind: 'touched', touched: [{ kind: 'item', milestone: 'side-requests' }, { kind: 'item', milestone: 'M2' }, { kind: 'slice', specPath: slice }] }),
    ];
    const [exchange] = exchangesOf(buildTranscript([turn('o1', 1, 'ended')], items), null, step);
    const shown: ChatCardProps = {
      label: title,
      chip: <span className="k-chip k-chip-work">Building</span>,
      where: 'Side Requests · 08',
      title,
      strip: <ol className="rl-steps" />,
      fold: { label: '4 checks · 0 of 4 checked', rows: [] },
      onOpen: () => undefined,
    };
    // (what each link would say, as the shell says it: the slice, its milestone, the Board)
    const linkOf = (link: { to: string }) => (link.to === 'slice' ? { label: 'Side · 08', word: 'Building', tone: 'work' as const, open: () => undefined } : link.to === 'milestone' ? { label: 'Side Requests', word: '7 of 8 in', tone: 'quiet' as const, open: () => undefined } : link.to === 'roadmap' ? { label: 'Roadmap', open: () => undefined } : { label: 'Board', open: () => undefined });
    const html = renderToStaticMarkup(<ExchangeView exchange={exchange} actions={{ ...actions, linkOf, sliceCard: () => <ChatCardView {...shown} open={false} whole={new Set()} onFold={() => undefined} onRow={() => undefined} /> } as never} agent="Lead" />);
    assert.ok(html.indexOf('k-ccard') < html.indexOf("Started 08.") && html.indexOf("Started 08.") < html.indexOf('c-foot'), 'the card, then the line, then the row');
    assert.match(html, /<div class="c-foot"><div class="c-links" aria-label="Where this is in Relay"><a href="#" class="k-ev c-chip c-go"><span>Board<\/span><span class="c-arrow" aria-hidden="true">→<\/span><\/a><\/div><span class="k-foot">Nothing changed<\/span><span class="k-grow"><\/span><button type="button" class="k-btn k-btn-quiet k-btn-icon k-btn-sm c-copy" aria-label="Copy reply" title="Copy reply">/);
    // The slice once (its card: the title in its header, and the header's "Open …"), the milestone only where the card says where it belongs
    assert.equal(html.split(`<b class="k-ccard-title">${title}</b>`).length - 1, 1);
    assert.equal(html.split(title).length - 1, 3, 'the card\'s label, its "Open …" and its title: nowhere else');
    assert.doesNotMatch(html, /Side · 08|7 of 8 in|Roadmap/);
    assert.equal(html.split('Side Requests').length - 1, 1, 'only the card\'s "Side Requests · 08"');
    assert.equal((html.match(/class="k-ev c-chip/g) ?? []).length, 1);
  });
});

import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Item } from '../../../src/shared/contracts/journal';
import { Markdown, lexing, tokensOf } from '../Markdown';
import { stepTitle, type ItemActions } from './Items';
import { buildTranscript, chatStatus, exchangesOf, keptHelping, readHelping, type Helping } from './model';
import { ExchangeView, noticeSaid, sameExchange } from './Exchange';
import { mergeTranscript } from './transcript';
import { slimItem } from '../../../src/shared/slim';
import { actions, item, resetOrdinal, session, turn } from './chatTestKit';

suite('A chat draws only what changed (docs/plans/performance.md, items 9, 10)', () => {
  setup(() => {
    resetOrdinal();
  });

  test('an exchange whose items did not change is not drawn again when another one grows', () => {
    const turns = [turn('t1', 1, 'user', 'ended'), turn('t2', 2, 'user', 'running')];
    const asked = item('user_message', 't1', { text: 'first' });
    const answered = item('assistant_message', 't1', { text: 'the first answer' });
    const second = item('user_message', 't2', { text: 'second' });
    const step = item('tool_call', 't2', { title: 'Run tests', toolKind: 'execute', state: 'running' });
    const before = exchangesOf(buildTranscript(turns, [asked, answered, second, step]), '/work/project', stepTitle);
    // (the reply under way grows: its step is written again, a thought arrives)
    const grown = exchangesOf(buildTranscript(turns, [asked, answered, second, { ...step, revision: 2, payload: { ...step.payload, state: 'completed' } }, item('reasoning', 't2', { text: 'thinking' })]), '/work/project', stepTitle);
    // (what React asks before drawing a memoised ExchangeView again is this very rule)
    assert.equal((ExchangeView as unknown as { compare: unknown }).compare, sameExchange);
    const props = (exchange: (typeof before)[number], more: Partial<ItemActions> = {}) => ({ exchange, actions: { ...actions, ...more }, agent: 'Lead', loopTitles: [] as string[] });
    // How many of the two would be drawn again: only the one that grew, though every object here is a new one
    const drawn = [0, 1].filter((index) => !sameExchange(props(before[index]), props(grown[index])));
    assert.deepEqual(drawn, [1]);
    assert.equal(before[0].sig, grown[0].sig);
    assert.notEqual(before[0], grown[0]);
    // Measured (docs/plans/performance.md): in a chat of 150 exchanges, one is drawn when the last one's reply grows
    const many = Array.from({ length: 150 }, (_, index) => ({ turn: turn(`m${index}`, index + 1, 'user', index === 149 ? 'running' : 'ended'), asked: item('user_message', `m${index}`, { text: `question ${index}` }), said: item('assistant_message', `m${index}`, { text: `answer ${index}` }) }));
    const long = (last: Item) => exchangesOf(buildTranscript(many.map((one) => one.turn), many.flatMap((one, index) => [one.asked, index === 149 ? last : one.said])), '/work/project', stepTitle);
    const [was, is] = [long(many[149].said), long({ ...many[149].said, revision: 2, payload: { text: 'answer 149, growing' } })];
    assert.deepEqual([was.length, was.filter((exchange, index) => !sameExchange(props(exchange), props(is[index]))).length], [150, 1]);
    // The turn ending draws its exchange again; so does another agent's name or another folder
    const ended = exchangesOf(buildTranscript([turns[0], { ...turns[1], state: 'ended', endedAt: 5 }], [asked, answered, second, step]), '/work/project', stepTitle);
    assert.equal(sameExchange(props(before[1]), props(ended[1])), false);
    assert.equal(sameExchange(props(before[0]), { ...props(grown[0]), agent: 'Coder' }), false);
    assert.equal(sameExchange(props(before[0]), props(grown[0], { cwd: '/elsewhere' })), false);
  });

  test("an exchange is drawn again for what it shows from outside its items: helpers' standing, a question moved, a slice's card", () => {
    const turns = [turn('t1', 1, 'user', 'ended'), turn('t2', 2, 'user', 'ended')];
    const items = [item('user_message', 't1', { text: 'build it' }), item('notice', 't1', { noticeKind: 'worker', dispatchId: 'd1', agent: 'Coder', title: 'Build' }), item('user_message', 't2', { text: 'and then?' }), item('assistant_message', 't2', { text: 'done' })];
    const once = exchangesOf(buildTranscript(turns, items), null, stepTitle);
    const again = exchangesOf(buildTranscript(turns, items), null, stepTitle);
    const nodes = new Map();
    const props = (exchange: (typeof once)[number], more: Partial<Parameters<typeof sameExchange>[0]['actions']> = {}) => ({ exchange, actions: { ...actions, nodes, ...more }, agent: 'Lead' });
    // (its helper moved on: only the exchange that shows a helper is drawn again)
    assert.equal(sameExchange(props(once[0]), props(again[0])), true);
    assert.equal(sameExchange(props(once[0]), props(again[0], { nodes: new Map() })), false);
    assert.equal(sameExchange(props(once[1]), props(again[1], { nodes: new Map() })), true);
    // (a card of a slice it started: drawn again when the cards change, and only where there is one)
    const card = () => null;
    assert.equal(sameExchange(props(once[1], { sliceCard: card }), props(again[1], { sliceCard: () => null })), true);
    assert.equal(sameExchange(props({ ...once[1], built: ['a.md'] }, { sliceCard: card }), props({ ...again[1], built: ['a.md'] }, { sliceCard: () => null })), false);
    // (a question still open in the first exchange is shown in the last: both say so in their line)
    const open = exchangesOf(buildTranscript(turns, [...items.slice(0, 2), item('question', 't1', { questionId: 'q', title: 'Which?', state: 'open', options: [] }), ...items.slice(2)]), null, stepTitle);
    assert.equal(open[1].questions.length, 1);
    assert.notEqual(open[1].sig, once[1].sig);
  });

  test('a text is read into tokens once, however often it is drawn', () => {
    const text = `# Read once ${Math.random()}\n\nA paragraph with **bold** and a [link](https://example.com).`;
    const before = lexing.count;
    const first = renderToStaticMarkup(<Markdown text={text} />);
    const second = renderToStaticMarkup(<Markdown text={text} />);
    assert.equal(first, second);
    assert.equal(lexing.count, before + 1);
    assert.equal(tokensOf(text), tokensOf(text));
    assert.equal(lexing.count, before + 1);
    // (another text is read; the first is still kept)
    tokensOf(`${text} more`);
    tokensOf(text);
    assert.equal(lexing.count, before + 2);
    // Streaming replies bypass inserting intermediate prefixes into the LRU cache so cached completed messages are not evicted
    const countBeforeStream = lexing.count;
    for (let i = 0; i < 220; i++) {
      renderToStaticMarkup(<Markdown streaming text={`stream prefix ${i} ${text}`} />);
    }
    assert.equal(lexing.count, countBeforeStream + 220);
    tokensOf(text);
    assert.equal(lexing.count, countBeforeStream + 220, 'completed text was not evicted by streaming prefixes');
  });

  test("who helps in a chat is read in one go: no job asked for inside Relay's window, one change of state, none when nothing is new", async () => {
    const asked: string[] = [];
    const worker = { dispatchId: 'd1', taskId: 'k1', runId: 'r1', title: 'Build', agent: 'Coder', sessionId: 's2', dispatchState: 'running', taskState: 'running', sessionState: 'working', lastResult: null };
    const work = { runId: 'r1', root: { children: [] }, loops: [], asking: [] };
    const bridge = {
      request: async (name: string) => {
        asked.push(name);
        // (a new object each time, as every answer from the engine is)
        return name === 'session.workers' ? { ok: true, value: [{ ...worker }] } : name === 'session.work' ? { ok: true, value: JSON.parse(JSON.stringify(work)) } : { ok: true, value: { runId: 'r1', nodes: [] } };
      },
    } as unknown as Parameters<typeof readHelping>[0];
    const none: Helping = { workers: [], work: undefined, job: undefined };
    // Inside Relay's own window: the helpers and the work, and never the job
    const first = (await readHelping(bridge, 's1', false))(none);
    assert.deepEqual(asked.sort(), ['session.work', 'session.workers']);
    assert.equal(first.workers.length, 1);
    assert.equal(first.job, undefined);
    // Read again with nothing new: the very same state, so React draws nothing
    const second = (await readHelping(bridge, 's1', false))(first);
    assert.equal(second, first);
    // One thing changed: only that part is new
    const moved = keptHelping(first, { ...first, workers: [{ ...worker, dispatchState: 'done' }] });
    assert.notEqual(moved, first);
    assert.equal(moved.work, first.work);
    // A chat in a tab of its own draws the job's strip, so it asks for the job
    asked.length = 0;
    const tab = (await readHelping(bridge, 's1', true))(none);
    assert.deepEqual([...asked].sort(), ['job.view', 'session.work', 'session.workers']);
    assert.ok(tab.job);
    // What could not be read is kept as it was
    const failing = { request: async () => ({ ok: false, error: { code: 'internal', issues: [] } }) } as unknown as Parameters<typeof readHelping>[0];
    assert.equal((await readHelping(failing, 's1', true))(tab), tab);
  });
});


suite('An open chat reads only what changed (docs/plans/performance.md, item 9c and 9d)', () => {
  setup(() => {
    resetOrdinal();
  });
  const total = (items: Item[]) => ({ items: items.length, revisions: items.reduce((sum, one) => sum + one.revision, 0) });

  test('what was written since is put onto what is held: a changed item is the new one, the rest stay the same objects, and so does what is made from them', () => {
    const turns = [turn('t1', 1, 'user', 'ended'), turn('t2', 2, 'user', 'running')];
    const all = [item('user_message', 't1', { text: 'first' }), item('assistant_message', 't1', { text: 'the first answer' }), item('user_message', 't2', { text: 'second' }), item('assistant_message', 't2', { text: 'The' }, { updatedAt: 5 })];
    const held = mergeTranscript(undefined, { session: session('working'), turns, items: all, draft: '', total: total(all) }, true);
    assert.ok(held);
    assert.deepEqual([held.items.length, held.newest], [4, 5]);
    // The reply grows, and a step arrives: the engine answers with those two only (new objects, as every answer is)
    const grown = { ...all[3], revision: 2, updatedAt: 9, payload: { text: 'The answer' } };
    const step = item('tool_call', 't2', { title: 'Run tests', state: 'running' }, { updatedAt: 9 });
    const now = [...all.slice(0, 3), grown, step];
    const next = mergeTranscript(held, { session: session('working'), turns: turns.map((one) => ({ ...one })), items: [{ ...grown }, { ...step }], draft: '', total: total(now) }, false);
    assert.ok(next);
    assert.deepEqual(next.items.map((one) => [one.itemId, one.revision]), now.map((one) => [one.itemId, one.revision]));
    assert.equal(next.items[3].payload.text, 'The answer');
    assert.equal(next.newest, 9);
    // Unchanged items, the turns and the session are the very objects held before
    assert.deepEqual([0, 1, 2].map((index) => next.items[index] === held.items[index]), [true, true, true]);
    assert.equal(next.turns, held.turns);
    assert.equal(next.session, held.session);
    // So the exchange made from them says what it said (it is not drawn again), and the one that grew does not
    const before = exchangesOf(buildTranscript(held.turns, held.items), null, stepTitle);
    const after = exchangesOf(buildTranscript(next.turns, next.items), null, stepTitle);
    assert.deepEqual([before[0].sig === after[0].sig, before[1].sig === after[1].sig], [true, false]);
    // An answer that says nothing new (the newest item again, as "at or since" gives it) changes nothing: the same state, no drawing
    assert.equal(mergeTranscript(next, { session: session('working'), turns: turns.map((one) => ({ ...one })), items: [{ ...grown }, { ...step }], draft: '', total: total(now) }, false), next);
    // A turn that ended is a new turn object; the others are kept
    const ended = mergeTranscript(next, { session: session('idle'), turns: [{ ...turns[0] }, { ...turns[1], state: 'ended', endedAt: 12 }], items: [], draft: '', total: total(now) }, false);
    assert.ok(ended);
    assert.deepEqual([ended.turns[0] === next.turns[0], ended.turns[1] === next.turns[1], ended.items === next.items, ended.session.state], [true, false, true, 'idle']);
  });

  test('a gap or a doubt reads the whole chat: what is held must add up to what the engine has', () => {
    const turns = [turn('t1', 1, 'user', 'running')];
    const all = [item('user_message', 't1', { text: 'first' }), item('assistant_message', 't1', { text: 'The' })];
    const held = mergeTranscript(undefined, { session: session('working'), turns, items: all, draft: '', total: total(all) }, true);
    assert.ok(held);
    // An item was written that the answer did not carry (a clock set back, say): 3 items there, 2 here
    assert.equal(mergeTranscript(held, { session: session('working'), turns, items: [], draft: '', total: { items: 3, revisions: 3 } }, false), undefined);
    // An item was written again and not carried: the revisions do not add up
    assert.equal(mergeTranscript(held, { session: session('working'), turns, items: [], draft: '', total: { items: 2, revisions: 3 } }, false), undefined);
    // Nothing held, or another chat's answer: never put together
    assert.equal(mergeTranscript(undefined, { session: session('working'), turns, items: [], draft: '', total: total(all) }, false), undefined);
    assert.equal(mergeTranscript(held, { session: { ...session('working'), id: 'other' }, turns, items: [], draft: '', total: total(all) }, false), undefined);
    // The whole chat, read again: it is the chat whatever was held, and what did not change is still the same object
    const grown = { ...all[1], revision: 2, updatedAt: 4, payload: { text: 'The answer' } };
    const more = item('reasoning', 't1', { text: 'thinking' });
    const whole = mergeTranscript(held, { session: session('working'), turns, items: [{ ...all[0] }, grown, more], draft: '', total: total([all[0], grown, more]) }, true);
    assert.ok(whole);
    assert.deepEqual(whole.items.map((one) => one.itemId), [all[0].itemId, grown.itemId, more.itemId]);
    assert.equal(whole.items[0], held.items[0]);
    assert.equal(whole.items[1], grown);
    // How the chat itself reads: a part first, and the whole when the part does not add up
    const asked: (number | undefined)[] = [];
    const read = (state: typeof held | undefined, answerFor: (after: number | undefined) => Parameters<typeof mergeTranscript>[1]) => {
      asked.push(state?.newest);
      return mergeTranscript(state, answerFor(state?.newest), !state) ?? (asked.push(undefined), mergeTranscript(state, answerFor(undefined), true));
    };
    const fallen = read(held, (after) => (after === undefined ? { session: session('working'), turns, items: [all[0], grown, more], draft: '', total: total([all[0], grown, more]) } : { session: session('working'), turns, items: [], draft: '', total: total([all[0], grown, more]) }));
    assert.deepEqual(asked, [0, undefined]);
    assert.equal(fallen?.items.length, 3);
  });

  test("steps asked for slim draw the same chat: the app's chat needs a step's one line, never what the tool was given in full or gave back", () => {
    // (an ended turn has its end time: what it worked is the same at every draw, whatever the clock says)
    const turns = [{ ...turn('t1', 1, 'user', 'ended'), endedAt: 53_000 }];
    const items = [
      item('user_message', 't1', { text: 'do it' }),
      item('tool_call', 't1', { title: 'Bash', toolKind: 'execute', state: 'completed', rawInput: { command: 'npm test', description: 'Run the tests' }, rawOutput: 'x'.repeat(5000), content: [{ type: 'text', text: 'y'.repeat(5000) }] }),
      item('tool_call', 't1', { title: 'File /work/project/src/a.ts', toolKind: 'edit', state: 'completed', locations: [{ path: '/work/project/src/a.ts' }], rawInput: { file_path: '/work/project/src/a.ts', old_string: 'a'.repeat(3000), new_string: 'b'.repeat(3000) } }),
      item('tool_call', 't1', { title: 'mcp__relay__knowledge_get', toolKind: 'other', state: 'completed', rawInput: { pack: 'backend' }, rawOutput: 'z'.repeat(5000) }),
      item('tool_call', 't1', { title: 'mcp__relay__show_file', toolKind: 'other', state: 'completed', rawInput: { path: '/work/project/design/mockup.html' } }),
      item('tool_call', 't1', { title: 'mcp__relay__slice_build', toolKind: 'other', state: 'completed', rawInput: { slice: '.relay/milestones/m/01-a.md' } }),
      item('tool_call', 't1', { title: 'mcp__relay__worker_start', toolKind: 'other', state: 'completed', rawInput: { agent: 'Coder', spec: 's'.repeat(3000) } }),
      item('tool_call', 't1', { title: 'mcp__relay__task_create', toolKind: 'other', state: 'running', rawInput: { title: 'Four-week grid', spec: 's'.repeat(3000) } }),
      item('reasoning', 't1', { text: 'thinking it over' }),
      item('assistant_message', 't1', { text: 'Done.' }),
    ];
    const slim = items.map(slimItem);
    const drawn = (list: Item[]) => exchangesOf(buildTranscript(turns, list), '/work/project', stepTitle).map((exchange) => ({ steps: exchange.steps, shown: exchange.shown, built: exchange.built, sig: exchange.sig, answer: exchange.answer.map((one) => one.payload.text) }));
    assert.deepEqual(drawn(slim), drawn(items));
    assert.equal(drawn(slim)[0].steps.length, 8);
    const html = (list: Item[]) => renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript(turns, list), '/work/project', stepTitle)[0]} actions={actions} agent="Lead" />);
    const clock = Date.now;
    let at = 1_000_000;
    Date.now = () => (at += 1_000);
    try {
      assert.equal(html(slim), html(items), 'the clock moved on a second between the two draws');
    } finally {
      Date.now = clock;
    }
    // (anything that is not a step is as it was: the very same object)
    assert.equal(slimItem(items[0]), items[0]);
    assert.ok(JSON.stringify(slim).length < JSON.stringify(items).length / 10);
  });
});


suite("The owner's message shows at once (docs/plans/performance.md, item 8)", () => {
  setup(() => {
    resetOrdinal();
  });

  test('a message waiting for its chat to start is in the chat, said to be waiting; it is not held for the owner to continue', () => {
    const turns = [turn('t1', 1, 'user', 'queued')];
    const items = [item('user_message', 't1', { text: 'build the grid' })];
    const html = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript(turns, items), null, stepTitle)[0]} actions={actions} agent="Lead" />);
    assert.match(html, /<div class="k-you k-you-queued">build the grid<span class="k-you-t k-you-wait"><span class="codicon codicon-clock" aria-hidden="true"><\/span>Waiting to send · sends when Lead finishes<\/span><\/div>/);
    assert.doesNotMatch(html, /k-reply|k-ev/);
    // With somewhere to take it back to: Edit and Cancel on the same line; Edit gives its text back to the box, Cancel only takes it back
    const taken: string[] = [];
    const withBack = { ...(actions as object), takeBack: (turnId: string, edit: boolean) => void taken.push(`${turnId}:${edit}`) } as never;
    const waiting = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript(turns, items), null, stepTitle)[0]} actions={withBack} agent="Lead" />);
    assert.match(waiting, /<span class="k-you-t k-you-wait"><span class="codicon codicon-clock" aria-hidden="true"><\/span>Waiting to send · sends when Lead finishes<button type="button" class="k-btn k-btn-quiet k-btn-sm">Edit<\/button><button type="button" class="k-btn k-btn-quiet k-btn-sm">Cancel<\/button><\/span><\/div>/);
    // Sent, it is the usual bubble in place, its time where the line was, and nothing to take back
    const sent = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript([turn('t1', 1, 'user', 'running')], items), null, stepTitle)[0]} actions={withBack} agent="Lead" />);
    assert.match(sent, /<div class="k-you">build the grid<span class="k-you-t">[^<]+<\/span><\/div>/);
    assert.doesNotMatch(sent, /k-you-queued|Edit<|Cancel<|Waiting to send/);
    // (starting: the message goes by itself when the agent is live; nothing asks the owner to continue)
    assert.deepEqual([chatStatus(session('starting'), turns, items).held, chatStatus(session('starting'), turns, items).queued], [false, 1]);
    // (an agent that is live with a message held, after a stop: that one is the owner's to continue, as before)
    assert.equal(chatStatus(session('idle'), turns, items).held, true);
  });

  test('a start that failed is said on the waiting message, with what was tried and that the message is kept; signing in is offered there', () => {
    const turns = [turn('t1', 1, 'user', 'queued')];
    const asked = item('user_message', 't1', { text: 'build the grid' });
    const failed = item('notice', 't1', { noticeKind: 'runner_start_failed', text: 'spawn claude-code-acp ENOENT.', unsent: true, tried: 2 });
    const html = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript(turns, [asked, failed]), null, stepTitle)[0]} actions={actions} agent="Lead" />);
    assert.match(html, /Waiting to send · sends when Lead finishes<\/span><\/div><div class="k-ev k-ev-bad"><i aria-hidden="true"><\/i><span>Relay tried twice to start this chat&#x27;s AI tool and it did not start: spawn claude-code-acp ENOENT\. Your message is kept: it is sent when the chat&#x27;s agent is started again\.<\/span><\/div>/);
    assert.doesNotMatch(html, /Retry|Try again/);
    assert.equal(noticeSaid(item('notice', 't1', { noticeKind: 'resume_busy', unsent: true, tried: 1 })), "Relay tried once to start this chat's AI tool and it did not start: its earlier conversation is still in use by its AI tool. Your message is kept: it is sent when the chat's agent is started again.");
    // (the same notice with no message waiting is said as it always was)
    assert.equal(noticeSaid(item('notice', null, { noticeKind: 'runner_start_failed', text: 'no such tool' })), "The agent's AI tool could not be started: no such tool");
    // Its AI tool needs a sign-in first: the ways to sign in, under the message
    const signIn = item('notice', 't1', { noticeKind: 'sign_in_needed', methods: [{ id: 'login', name: 'Log in with your account' }], unsent: true });
    const asks = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript(turns, [asked, signIn]), null, stepTitle)[0]} actions={actions} agent="Lead" />);
    assert.match(asks, /Waiting to send · sends when Lead finishes<\/span><\/div><div class="k-ask" role="group" aria-label="Sign in needed">.*<span>Log in with your account<\/span>/);
    // A notice that is not about this message's start is not drawn under a waiting message (as before)
    const other = renderToStaticMarkup(<ExchangeView exchange={exchangesOf(buildTranscript(turns, [asked, item('notice', 't1', { noticeKind: 'runner_exited' })]), null, stepTitle)[0]} actions={actions} agent="Lead" />);
    assert.doesNotMatch(other, /k-ev|k-ask/);
  });
});

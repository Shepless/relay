import * as assert from 'node:assert';
import { ViewHub } from '../../runtime/views/ViewHub';
import { noticeOf, watchNeeds, type Notice } from './needsWatch';

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const slice = (file: string, title: string, extra: Record<string, unknown> = {}) => ({ specPath: `.relay/milestones/M4/${file}`, specFile: file, title, hasSpec: true, status: 'agreed', checked: false, record: null, chatId: null, sessionId: null, ...extra });
const ask = (extra: Record<string, unknown> = {}) => ({ kind: 'answer', text: 'Split long alerts, or send them as a file?\nMore words.', agent: 'Lead', sessionId: 's1', chatId: 'c1', runId: null, questionId: 'q1', gateId: null, options: [], ...extra });

suite('The menu bar and notifications: what needs the owner', () => {
  test('a notification says what is asked, in a line, and opens it; only questions, decisions, plans to agree and failures notify', () => {
    const plan = { milestones: [{ id: 'M4', slices: [slice('03.md', 'Ans key logic')], record: null }], planReview: 'required' } as never;
    assert.deepEqual(noticeOf({ key: 'need:s1:q1', about: 'chat', why: 'answer', ask: ask() as never }, plan, 'argus'), { title: 'Relay · argus', body: 'Lead asks: Split long alerts, or send them as a file?', open: { kind: 'chat', sessionId: 'c1' } });
    assert.deepEqual(noticeOf({ key: 'slice:x', about: 'slice', why: 'agree', specPath: '.relay/milestones/M4/03.md' }, plan, 'argus')?.body, 'Plan to agree: Ans key logic');
    assert.deepEqual(noticeOf({ key: 'slice:x', about: 'slice', why: 'failed', specPath: '.relay/milestones/M4/03.md' }, plan, 'argus')?.open, { kind: 'slice', specPath: '.relay/milestones/M4/03.md' });
    assert.equal(noticeOf({ key: 'slice:x', about: 'slice', why: 'review', specPath: '.relay/milestones/M4/03.md' }, plan, 'argus'), undefined);
  });

  test('the count is told as it changes; a need already waiting at start does not notify, a new one does, once', async () => {
    let plan = { milestones: [{ id: 'M4', slices: [slice('03.md', 'Ans key logic', { status: 'draft' })], record: null }], planReview: 'required' };
    let dashboard = { needsYou: [] as unknown[] };
    const hub = new ViewHub({ plan: { build: () => plan, tables: 'all', everyMs: 1 }, dashboard: { build: () => dashboard, tables: 'all', everyMs: 1 } });
    const counts: number[] = [];
    const kinds: string[] = [];
    const notices: Notice[] = [];
    const stop = watchNeeds(hub, 'argus', { count: (n, by) => (counts.push(n), kinds.push(Object.entries(by).filter(([, count]) => count).map(([kind, count]) => `${kind} ${count}`).join(', '))), notify: (notice) => notices.push(notice) });
    await settle(10);
    assert.deepEqual([counts, notices.length], [[1], 0], 'the plan to agree was already waiting');
    dashboard = { needsYou: [ask()] };
    hub.changed({ table: 'items' });
    await settle(20);
    hub.changed({ table: 'items' });
    await settle(20);
    assert.deepEqual(counts, [1, 2]);
    assert.deepEqual(notices.map((notice) => notice.body), ['Lead asks: Split long alerts, or send them as a file?']);
    plan = { ...plan, milestones: [{ ...plan.milestones[0], slices: [slice('03.md', 'Ans key logic')] }] };
    hub.changed({ table: 'slices' });
    await settle(20);
    assert.deepEqual(counts, [1, 2, 1]);
    // (and of which kind each is, for the project switcher's coloured dots: a plan to agree, then a question too)
    assert.deepEqual(kinds, ['plan 1', 'question 1, plan 1', 'question 1']);
    stop();
    hub.dispose();
  });

  test('what Lead itself asks in the project’s chat is counted once, as a question, and its notification opens the Project page', async () => {
    const plan = { milestones: [], planReview: 'required' };
    let dashboard: { needsYou: unknown[]; projectChats: string[] } = { needsYou: [], projectChats: ['own'] };
    const hub = new ViewHub({ plan: { build: () => plan, tables: 'all', everyMs: 1 }, dashboard: { build: () => dashboard, tables: 'all', everyMs: 1 } });
    const told: [number, number][] = [];
    const notices: Notice[] = [];
    const stop = watchNeeds(hub, 'argus', { count: (n, by) => told.push([n, by.question]), notify: (notice) => notices.push(notice) });
    await settle(10);
    // (two questions of Lead's in the project's chat are still one on the rail's Project: they are answered there)
    dashboard = { ...dashboard, needsYou: [ask({ sessionId: 'own', chatId: 'own', text: 'Build it now?' }), ask({ sessionId: 'own', chatId: 'own', questionId: 'q2', text: 'On which branch?' })] };
    hub.changed({ table: 'items' });
    await settle(20);
    assert.deepEqual(told.at(-1), [1, 1]);
    assert.deepEqual(notices, [
      { title: 'Relay · argus', body: 'Lead asks: Build it now?', open: { kind: 'home' } },
      { title: 'Relay · argus', body: 'Lead asks: On which branch?', open: { kind: 'home' } },
    ]);
    stop();
    hub.dispose();
  });
});

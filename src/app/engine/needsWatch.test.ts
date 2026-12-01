import * as assert from 'node:assert';
import { ViewHub } from '../../runtime/views/ViewHub';
import { noticeOf, watchNeeds, type Notice } from './needsWatch';

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const slice = (file: string, title: string, extra: Record<string, unknown> = {}) => ({ specPath: `.relay/milestones/M4/${file}`, specFile: file, title, hasSpec: true, status: 'agreed', checked: false, record: null, chatId: null, sessionId: null, ...extra });
const ask = (extra: Record<string, unknown> = {}) => ({ kind: 'answer', text: 'Split long alerts, or send them as a file?\nMore words.', agent: 'Lead', sessionId: 's1', chatId: 'c1', runId: null, questionId: 'q1', gateId: null, options: [], ...extra });

suite('The menu bar and notifications: what needs the owner', () => {
  test('a notification says what is asked, in a line, and opens it; only questions, decisions, failures, a usage limit that stopped work and a milestone ready to release notify', () => {
    const plan = { milestones: [{ id: 'M4', slices: [slice('03.md', 'Ans key logic')], record: null }] } as never;
    assert.deepEqual(noticeOf({ key: 'need:s1:q1', about: 'chat', why: 'answer', ask: ask() as never }, plan, 'argus'), { title: 'Relay · argus', body: 'Lead asks: Split long alerts, or send them as a file?', open: { kind: 'chat', sessionId: 'c1' } });
    assert.deepEqual(noticeOf({ key: 'slice:x', about: 'slice', why: 'failed', specPath: '.relay/milestones/M4/03.md' }, plan, 'argus'), { title: 'Relay · argus', body: "Agents couldn't finish: Ans key logic", open: { kind: 'slice', specPath: '.relay/milestones/M4/03.md' } });
    assert.deepEqual(noticeOf({ key: 'slice:x', about: 'slice', why: 'settle', specPath: '.relay/milestones/M4/03.md' }, plan, 'argus')?.body, "Couldn't settle: Ans key logic");
    assert.deepEqual(noticeOf({ key: 'limit:claude', about: 'limit', why: 'limit', limit: { runnerKind: 'claude', tool: 'Claude Code', agents: ['Lead', 'Coder'], sessions: ['s1', 's2'], resetsAt: null } }, plan, 'argus'), { title: 'Relay · argus', body: 'Claude Code is out of usage: Lead and Coder stopped part-way.', open: { kind: 'home' } });
    // A milestone ready to release notifies, and so does a release that failed; both open the Project page, where its card is
    const ready = { milestones: [{ id: 'M4', title: 'Alerts', slices: [], record: null, release: { state: 'ready' } }] } as never;
    assert.deepEqual(noticeOf({ key: 'release:M4', about: 'milestone', why: 'release', milestoneId: 'M4' }, ready, 'argus'), { title: 'Relay · argus', body: 'Alerts is ready to release', open: { kind: 'home' } });
    assert.equal(noticeOf({ key: 'release:M4', about: 'milestone', why: 'release', milestoneId: 'M4' }, { milestones: [{ id: 'M4', title: 'Alerts', slices: [], record: null, release: { state: 'failed' } }] } as never, 'argus')?.body, 'The release of Alerts failed');
    // (a chat that was cut off when the window closed is listed, and carried on from its card: it does not notify)
    assert.equal(noticeOf({ key: 'need:s1:cut_off', about: 'chat', why: 'cut_off', ask: ask({ kind: 'cut_off' }) as never }, plan, 'argus'), undefined);
  });

  test('the count is told as it changes; a need already waiting at start does not notify, a new one does, once; a plan to build is never one', async () => {
    const failed = { state: 'failed', reason: 'the tests still fail after 3 tries', failure: null };
    // (a plan that was never agreed, and one changed since: neither waits on the owner, nothing is agreed before a build)
    let plan = { milestones: [{ id: 'M4', slices: [slice('03.md', 'Ans key logic', { record: failed }), slice('04.md', 'Alerts', { status: 'draft' }), slice('05.md', 'Digest', { status: 'drifted' })], record: null }] };
    let dashboard = { needsYou: [] as unknown[] };
    const hub = new ViewHub({ plan: { build: () => plan, tables: 'all', everyMs: 1 }, dashboard: { build: () => dashboard, tables: 'all', everyMs: 1 } });
    const counts: number[] = [];
    const kinds: string[] = [];
    const notices: Notice[] = [];
    const withdrawn: string[][] = [];
    const stop = watchNeeds(hub, 'argus', { count: (n, by) => (counts.push(n), kinds.push(Object.entries(by).filter(([, count]) => count).map(([kind, count]) => `${kind} ${count}`).join(', '))), notify: (notice) => notices.push(notice), withdraw: (keys) => withdrawn.push(keys) });
    await settle(10);
    assert.deepEqual([counts, notices.length], [[1], 0], 'the failure was already waiting');
    dashboard = { needsYou: [ask()] };
    hub.changed({ table: 'items' });
    await settle(20);
    hub.changed({ table: 'items' });
    await settle(20);
    assert.deepEqual(counts, [1, 2]);
    assert.deepEqual(notices.map((notice) => notice.body), ['Lead asks: Split long alerts, or send them as a file?']);
    plan = { ...plan, milestones: [{ ...plan.milestones[0], slices: [slice('03.md', 'Ans key logic'), ...plan.milestones[0].slices.slice(1)] }] };
    hub.changed({ table: 'slices' });
    await settle(20);
    assert.deepEqual(counts, [1, 2, 1]);
    // (the failure is settled: a notification about it is withdrawn, by its key; the question's stays)
    assert.equal(withdrawn.length, 1);
    assert.match(withdrawn[0][0], /03\.md/);
    assert.equal(typeof notices[0].key, 'string');
    assert.notDeepEqual(withdrawn[0], [notices[0].key]);
    // (and of which kind each is, for the project switcher's coloured dots: a failure, then a question too)
    assert.deepEqual(kinds, ['failed 1', 'failed 1, question 1', 'question 1']);
    stop();
    hub.dispose();
  });

  test('what Lead itself asks in the project’s chat is counted once, as a question, and its notification opens the Project page', async () => {
    const plan = { milestones: [] };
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
    assert.deepEqual(notices.map(({ key: _key, ...notice }) => notice), [
      { title: 'Relay · argus', body: 'Lead asks: Build it now?', open: { kind: 'home' } },
      { title: 'Relay · argus', body: 'Lead asks: On which branch?', open: { kind: 'home' } },
    ]);
    stop();
    hub.dispose();
  });

  test('a failed or cut-off project chat is classified as failed (red), not question, and a failed one notifies', async () => {
    const plan = { milestones: [] };
    let dashboard: { needsYou: unknown[]; projectChats: string[] } = { needsYou: [], projectChats: ['own'] };
    const hub = new ViewHub({ plan: { build: () => plan, tables: 'all', everyMs: 1 }, dashboard: { build: () => dashboard, tables: 'all', everyMs: 1 } });
    const told: [number, number, number][] = [];
    const notices: Notice[] = [];
    const stop = watchNeeds(hub, 'argus', { count: (n, by) => told.push([n, by.failed, by.question]), notify: (notice) => notices.push(notice) });
    await settle(10);
    dashboard = { ...dashboard, needsYou: [ask({ sessionId: 'own', chatId: 'own', kind: 'failed', questionId: null, text: 'The runner exited unexpectedly.' })] };
    hub.changed({ table: 'sessions' });
    await settle(20);
    assert.deepEqual(told.at(-1), [1, 1, 0]);
    assert.deepEqual(notices.map(({ key: _key, ...notice }) => notice), [
      { title: 'Relay · argus', body: "Lead couldn't finish: The runner exited unexpectedly.", open: { kind: 'home' } },
    ]);
    dashboard = { ...dashboard, needsYou: [ask({ sessionId: 'own', chatId: 'own', kind: 'cut_off', questionId: null, text: 'Cut off.' })] };
    hub.changed({ table: 'sessions' });
    await settle(20);
    assert.deepEqual(told.at(-1), [1, 1, 0]);
    stop();
    hub.dispose();
  });
});

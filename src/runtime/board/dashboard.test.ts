import * as assert from 'node:assert/strict';
import { FIRST_LINE_BACKFILL } from '../store/migrations';
import type { WorkNode } from '../../shared/contracts/dashboard';
import { JournalStore } from '../store/JournalStore';
import { OrchestrationStore } from '../store/OrchestrationStore';
import { StoreCore } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { activityOf, buildDashboard, lastQuestion } from './dashboard';

suite('Dashboard', () => {
  let world: TestWorld;
  setup(() => {
    world = new TestWorld();
  });
  teardown(() => world.shutdown());
  const made = <T>(outcome: { ok: true; value: T } | { ok: false }): T => {
    assert.equal(outcome.ok, true);
    return (outcome as { ok: true; value: T }).value;
  };

  test('work is a tree under the chat that started it; each agent says what it is on and doing; what needs the user is listed once with its action', async () => {
    const runtime = world.open();
    const { journal, orchestration } = runtime;
    const state = (id: string, ...states: Parameters<typeof journal.setSessionState>[1][]) => states.forEach((next) => journal.setSessionState(id, next));
    journal.createSession({ id: 'lead', agentName: 'Lead', runnerKind: 'fake' });
    journal.createSession({ id: 'coder', agentName: 'Coder', runnerKind: 'fake', parentSessionId: 'lead' });
    journal.createSession({ id: 'critic', agentName: 'Critic', runnerKind: 'fake', parentSessionId: 'lead' });
    journal.createSession({ id: 'scout', agentName: 'Scout', runnerKind: 'fake', parentSessionId: 'coder' });
    journal.createSession({ id: 'old', agentName: 'Docs', runnerKind: 'fake' });
    journal.createSession({ id: 'cut', agentName: 'Helper', runnerKind: 'fake' });
    state('lead', 'idle');
    state('coder', 'idle', 'working');
    state('critic', 'idle');
    state('scout', 'idle');
    state('old', 'idle', 'stopped');
    state('cut', 'idle', 'working', 'interrupted');

    const asked = made(journal.createTurn({ sessionId: 'lead', source: 'user' }));
    journal.upsertItem({ sessionId: 'lead', turnId: asked.id, kind: 'user_message', payload: { text: 'Please add a parser\nwith tests' } });
    journal.setTurnState(asked.id, 'running');
    journal.setTurnState(asked.id, 'ended');
    const building = made(journal.createTurn({ sessionId: 'coder', source: 'dispatch' }));
    journal.setTurnState(building.id, 'running');
    journal.upsertItem({ sessionId: 'coder', turnId: building.id, kind: 'user_message', payload: { text: 'task' } });
    journal.upsertItem({ sessionId: 'coder', turnId: building.id, kind: 'reasoning', payload: { text: 'hm' } });
    journal.upsertItem({ sessionId: 'coder', turnId: building.id, itemId: 'c1', kind: 'tool_call', payload: { callId: 'c1', title: 'Edit src/parser.ts', state: 'running' } });
    journal.upsertItem({ sessionId: 'critic', itemId: 'q', kind: 'question', payload: { questionId: 'q', title: 'Run npm test?\nin /repo', state: 'open', options: [{ id: 'once', label: 'Allow once' }] } });
    journal.upsertItem({ sessionId: 'old', kind: 'summary', payload: { text: 'Requested → Done\n- docs → written' } });

    const run = orchestration.createRun({ id: 'run', objective: 'Ship the parser', coordinatorSessionId: 'lead' });
    const inner = orchestration.createRun({ id: 'inner', objective: 'Look around', coordinatorSessionId: 'coder' });
    const give = (runId: string, title: string, agentName: string, sessionId: string, end?: 'succeeded') => {
      const task = orchestration.createTask({ runId, title, spec: 's', role: 'build' });
      orchestration.setTaskState(task.id, 'ready');
      orchestration.setTaskState(task.id, 'dispatched');
      const dispatch = orchestration.createDispatch({ taskId: task.id, agentName, sessionId });
      assert.equal(dispatch.ok, true);
      if (dispatch.ok) {
        orchestration.setDispatchState(dispatch.value.id, 'ready');
        if (end) {
          orchestration.setDispatchState(dispatch.value.id, end);
        }
      }
      return task;
    };
    give(run.id, 'Add the parser', 'Coder', 'coder');
    const reviewed = give(run.id, 'Review the parser', 'Critic', 'critic');
    give(inner.id, 'Find the grammar', 'Scout', 'scout', 'succeeded');
    orchestration.createGate({ taskId: reviewed.id, question: 'Ship without docs?', options: ['yes', 'no'] });

    const dashboard = buildDashboard(journal, orchestration, []);
    const shape = (node: WorkNode): unknown => [node.agent, node.headline, node.state, node.activity, node.children.map(shape)];
    // Happening now: one piece of work, titled by its job, with helpers nested as they were started
    assert.deepEqual(dashboard.now.map((work) => [work.sessionId, work.title, work.runId, shape(work.root)]), [
      [
        'lead',
        // (the chat's own words name it; its jobs are steps under it)
        'Please add a parser',
        'run',
        [
          'Lead',
          'Please add a parser',
          'idle',
          'Finished its reply',
          [
            ['Coder', 'Add the parser', 'working', 'Edit src/parser.ts', [['Scout', 'Find the grammar', 'done', 'Ready', []]]],
            ['Critic', 'Review the parser', 'waiting', 'Waiting for you: Run npm test?', []],
          ],
        ],
      ],
    ]);
    assert.equal(typeof dashboard.now[0].root.children[0].since, 'number');
    assert.deepEqual([dashboard.now[0].stage, dashboard.now[0].why], ['working', '']);
    // Nothing running, and not marked done: it is the user's turn. The one that asks something comes first.
    assert.deepEqual(dashboard.yourTurn.map((work) => [work.sessionId, work.asks, work.why]), [
      ['cut', true, 'Helper was cut off and could not carry on by itself.'],
      ['old', false, 'Docs finished. It is waiting for your next message.'],
    ]);
    assert.deepEqual(dashboard.recent, []);
    // What needs the user says which chat it belongs to: the question with its choices, the decision, the cut-off chat
    assert.deepEqual(dashboard.needsYou.map((need) => [need.kind, need.agent, need.chatId, need.text, need.questionId, need.gateId !== null, need.options.map((option) => option.label)]).sort(), [
      ['answer', 'Critic', 'lead', 'Run npm test?', 'q', false, ['Allow once']],
      ['cut_off', 'Helper', 'cut', 'Was cut off when the window closed and could not be continued.', null, false, []],
      ['decision', 'Lead', 'lead', 'Ship without docs?', null, true, ['yes', 'no']],
    ]);

    // The same picture through the API, and a helper's own chat sees its own helpers
    const answer = await runtime.request('dashboard.get', {});
    assert.equal(answer.ok, true);
    const own = await runtime.request('session.work', { sessionId: 'coder' });
    assert.deepEqual(own.ok && [own.value.sessionId, own.value.root.agent, own.value.root.children.map((child) => child.agent)], ['coder', 'Coder', ['Scout']]);
    assert.equal((await runtime.request('session.work', { sessionId: 'nobody' })).ok, false);
  });

  test('a chat is open until the user says it is done: working, then the user\'s turn, then done; a message opens it again', async () => {
    const runtime = world.open();
    const { journal, orchestration } = runtime;
    const stages = (limits: { doneAfterMs?: number; now?: number } = {}) => {
      const dashboard = buildDashboard(journal, orchestration, [], { recent: 12, ...limits });
      return { now: dashboard.now.map((work) => work.sessionId), yours: dashboard.yourTurn.map((work) => [work.sessionId, work.why]), done: dashboard.recent.map((work) => work.sessionId), needs: dashboard.needsYou.length };
    };
    journal.createSession({ id: 'lead', agentName: 'Lead', runnerKind: 'fake' });
    journal.setSessionState('lead', 'idle');
    const turn = made(journal.createTurn({ sessionId: 'lead', source: 'user' }));
    journal.upsertItem({ sessionId: 'lead', turnId: turn.id, kind: 'user_message', payload: { text: 'Add a power button' } });
    journal.setSessionState('lead', 'working');
    journal.setTurnState(turn.id, 'running');
    assert.deepEqual(stages(), { now: ['lead'], yours: [], done: [], needs: 0 });
    // Refused while it works: marking done never stops anything
    assert.equal((await runtime.request('session.setDone', { sessionId: 'lead', done: true })).ok, false);

    // Its reply ends with a question in plain words: the chat is the user's turn, and the line shows the question
    journal.upsertItem({ sessionId: 'lead', turnId: turn.id, kind: 'assistant_message', payload: { text: 'The designer made three options.\n\n**Which design do you want me to build?**' } });
    journal.setTurnState(turn.id, 'ended');
    journal.setSessionState('lead', 'idle');
    assert.deepEqual(stages(), { now: [], yours: [['lead', 'Lead asked you: Which design do you want me to build?']], done: [], needs: 0 });
    // Closing the AI tool to save memory changes nothing about the chat being open
    journal.setSessionState('lead', 'stopped');
    assert.deepEqual(stages().yours.map(([id]) => id), ['lead']);

    // Left untouched long enough it counts as done, without anything being written
    const day = 24 * 60 * 60 * 1000;
    const touched = journal.getSession('lead')!.updatedAt;
    assert.deepEqual(stages({ doneAfterMs: 3 * day, now: touched + 2 * day }).yours.length, 1);
    assert.deepEqual(stages({ doneAfterMs: 3 * day, now: touched + 4 * day }), { now: [], yours: [], done: ['lead'], needs: 0 });
    assert.deepEqual(stages({ doneAfterMs: 0, now: touched + 400 * day }).yours.length, 1);
    // ... but never while it asks something of the user
    journal.upsertItem({ sessionId: 'lead', itemId: 'q', kind: 'question', payload: { questionId: 'q', title: 'Which port?', state: 'open', options: [] } });
    const asking = stages({ doneAfterMs: 3 * day, now: touched + 40 * day });
    assert.deepEqual([asking.yours, asking.needs], [[['lead', 'Lead asked you: Which port?']], 1]);

    // Marked done by the user: it leaves the Dashboard, what it asked goes with it, and nothing else changes
    const done = await runtime.request('session.setDone', { sessionId: 'lead', done: true });
    assert.equal(done.ok && typeof done.value.doneAt, 'number');
    assert.deepEqual(stages(), { now: [], yours: [], done: ['lead'], needs: 0 });
    assert.equal(journal.getSession('lead')?.state, 'stopped');
    assert.equal(journal.listItems('lead').length, 3);
    // Reopened by hand
    await runtime.request('session.setDone', { sessionId: 'lead', done: false });
    assert.deepEqual(stages().yours.map(([id]) => id), ['lead']);
    // Marked done, and then work went on in it and an agent it gave work to asks something: what is asked after
    // it was marked done is not dismissed with it. The chat is the owner's turn again, and the question is listed
    await runtime.request('session.setDone', { sessionId: 'lead', done: true });
    assert.deepEqual(stages(), { now: [], yours: [], done: ['lead'], needs: 0 });
    const doneAt = journal.getSession('lead')!.doneAt as number;
    journal.createSession({ id: 'late', agentName: 'Coder', runnerKind: 'fake', parentSessionId: 'lead' });
    journal.setSessionState('late', 'idle');
    const job = orchestration.createRun({ id: 'late-run', coordinatorSessionId: 'lead', objective: 'Changes asked for' });
    const task = orchestration.createTask({ runId: job.id, title: 'Address the review', spec: 's', role: 'build' });
    orchestration.setTaskState(task.id, 'ready');
    orchestration.setTaskState(task.id, 'dispatched');
    orchestration.setDispatchState(made(orchestration.createDispatch({ taskId: task.id, agentName: 'Coder', sessionId: 'late' })).id, 'ready');
    world.time += 1000;
    journal.upsertItem({ sessionId: 'late', itemId: 'q2', kind: 'question', payload: { questionId: 'q2', title: 'Which file did you open?', state: 'open', options: [] } });
    assert.ok(journal.listItems('late').find((item) => item.itemId === 'q2')!.createdAt > doneAt);
    const late = buildDashboard(journal, orchestration, []);
    assert.deepEqual(late.yourTurn.map((work) => [work.sessionId, work.asks, work.why]), [['lead', true, 'Coder asked you: Which file did you open?']]);
    // (the chat is open again, so all it asks is listed: nothing in an open chat waits unseen)
    assert.deepEqual(late.needsYou.map((need) => [need.chatId, need.agent, need.questionId]).sort(), [['lead', 'Coder', 'q2'], ['lead', 'Lead', 'q']]);
    // An agent shown as waiting for the owner with no question to be found is listed all the same
    journal.upsertItem({ sessionId: 'late', itemId: 'q2', kind: 'question', payload: { questionId: 'q2', title: 'Which file did you open?', state: 'answered', options: [] } });
    journal.setSessionState('late', 'needs_user');
    const lost = buildDashboard(journal, orchestration, []);
    const waiting = (node: WorkNode): string[] => [...(node.state === 'waiting' ? [node.sessionId] : []), ...node.children.flatMap(waiting)];
    // The rule every screen leans on: an agent shown as waiting for the owner, in a chat that is not done, is in the list
    for (const work of [...lost.now, ...lost.yourTurn]) {
      for (const sessionId of waiting(work.root)) {
        assert.ok(lost.needsYou.some((need) => need.sessionId === sessionId), `${sessionId} is shown as waiting for the owner and is not listed`);
      }
    }
    await runtime.request('session.setDone', { sessionId: 'lead', done: false });
    // A helper's chat is not marked by itself
    journal.createSession({ id: 'coder', agentName: 'Coder', runnerKind: 'fake', parentSessionId: 'lead' });
    assert.equal((await runtime.request('session.setDone', { sessionId: 'coder', done: true })).ok, false);

    assert.deepEqual(
      ['Shall I go ahead?', 'Done.\n\nWhich one do you want?', 'I picked A. Is that right?', 'All done.', '- one\n- two?', '', 'Why? Because.'].map(lastQuestion),
      ['Shall I go ahead?', 'Which one do you want?', 'Is that right?', undefined, 'two?', undefined, undefined],
    );
  });

  test('what an agent is doing is one plain line read from its chat', () => {
    const runtime = world.open();
    const { journal } = runtime;
    journal.createSession({ id: 's', agentName: 'Coder', runnerKind: 'fake' });
    const read = () => activityOf(journal.getSession('s')!, journal.listTurns('s'), journal.listItems('s')).activity;
    assert.equal(read(), 'Starting');
    journal.setSessionState('s', 'idle');
    assert.equal(read(), 'Ready');
    const turn = made(journal.createTurn({ sessionId: 's', source: 'user' }));
    journal.setSessionState('s', 'working');
    journal.setTurnState(turn.id, 'running');
    assert.equal(read(), 'Starting');
    journal.upsertItem({ sessionId: 's', turnId: turn.id, itemId: 'r', kind: 'reasoning', payload: { text: 'hm' } });
    assert.equal(read(), 'Thinking');
    journal.upsertItem({ sessionId: 's', turnId: turn.id, itemId: 't', kind: 'tool_call', payload: { callId: 't', title: 'Run npm test', state: 'running' } });
    assert.equal(read(), 'Run npm test');
    // One of Relay's own tools is said by what it does, never by its name
    journal.upsertItem({ sessionId: 's', turnId: turn.id, itemId: 'relay', kind: 'tool_call', payload: { callId: 'relay', title: 'mcp__relay__review_loop_start', state: 'running' } });
    assert.equal(read(), 'Started a build, check and review');
    journal.upsertItem({ sessionId: 's', turnId: turn.id, itemId: 'relay', kind: 'tool_call', payload: { callId: 'relay', title: 'mcp__relay__review_loop_start', state: 'completed' } });
    journal.upsertItem({ sessionId: 's', turnId: turn.id, itemId: 't', kind: 'tool_call', payload: { callId: 't', title: 'Run npm test', state: 'running' } });
    journal.upsertItem({ sessionId: 's', turnId: turn.id, itemId: 't', kind: 'tool_call', payload: { callId: 't', title: 'Run npm test', state: 'completed' } });
    assert.equal(read(), 'Thinking');
    journal.upsertItem({ sessionId: 's', turnId: turn.id, itemId: 'a', kind: 'assistant_message', payload: { text: 'All' } });
    assert.equal(read(), 'Writing');
    journal.createTurn({ sessionId: 's', source: 'user' });
    journal.setTurnState(turn.id, 'ended');
    journal.setSessionState('s', 'idle');
    assert.equal(read(), '1 message waiting to send');
  });

  test('on a store with a great many chat items the lists are made without reading a chat: every read of items is by an index, and it takes milliseconds (performance, item 14)', () => {
    const core = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    const journal = new JournalStore(core);
    const orchestration = new OrchestrationStore(core);
    // 120 chats of 200 items each, 1.5 KB an item: 36 MB of replies, steps and thoughts, as a project of weeks has
    const long = 'x'.repeat(1500);
    const CHATS = 120;
    const EACH = 200;
    core.transaction(() => {
      for (let chat = 0; chat < CHATS; chat++) {
        const id = `chat-${chat}`;
        journal.createSession({ id, agentName: 'Lead', runnerKind: 'fake' });
        core.run("UPDATE sessions SET state = 'idle' WHERE id = ?", id);
        core.run("INSERT INTO turns (id, session_id, ordinal, source, state, created_at, started_at, ended_at) VALUES (?, ?, 1, 'user', 'ended', 1, 1, 2)", `turn-${chat}`, id);
        for (let n = 1; n <= EACH; n++) {
          const kind = n === 1 ? 'user_message' : n % 50 === 0 ? 'summary' : n % 3 === 0 ? 'assistant_message' : n % 3 === 1 ? 'tool_call' : 'reasoning';
          const payload = n === 1 ? { text: `Chat ${chat}: what was first asked` } : kind === 'summary' ? { text: n === EACH && chat === 7 ? 'All done.\n\nShall I go on to the next one?' : `summary ${n} of chat ${chat}` } : kind === 'tool_call' ? { callId: `c${n}`, title: 'Read a file', state: 'completed', output: long } : { text: long };
          core.run('INSERT INTO items (session_id, item_id, turn_id, ordinal, revision, kind, payload_json, hidden, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, 0, 1, 1)', id, `i${n}`, `turn-${chat}`, n, kind, JSON.stringify(payload));
        }
      }
    });
    // (written here row by row, as a store had them before migration 64: what each chat was first asked is kept on it as that migration does)
    core.run(FIRST_LINE_BACKFILL);
    // One chat asks something, deep in its history; one is in the middle of a reply, on a step
    journal.upsertItem({ sessionId: 'chat-3', itemId: 'q', kind: 'question', payload: { questionId: 'q', title: 'Which colour?', state: 'open', options: [{ id: 'red', label: 'Red' }] } });
    journal.upsertItem({ sessionId: 'chat-3', itemId: 'answered', kind: 'question', payload: { questionId: 'answered', title: 'Which size?', state: 'answered', options: [] } });
    core.run("UPDATE sessions SET state = 'working' WHERE id = 'chat-5'");
    core.run("INSERT INTO turns (id, session_id, ordinal, source, state, created_at, started_at) VALUES ('now', 'chat-5', 2, 'user', 'running', 3, 3)");
    journal.upsertItem({ sessionId: 'chat-5', turnId: 'now', kind: 'user_message', payload: { text: 'and then this' } });
    journal.upsertItem({ sessionId: 'chat-5', turnId: 'now', itemId: 'step', kind: 'tool_call', payload: { callId: 'step', title: 'Edit src/parser.ts', state: 'running' } });
    assert.equal((core.get<{ n: number }>('SELECT COUNT(*) AS n FROM items') as { n: number }).n, CHATS * EACH + 4);

    // Every statement the build runs is noted; a chat read whole is a failure in itself
    const ran = new Set<string>();
    const [get, all] = [core.get.bind(core), core.all.bind(core)];
    core.get = ((sql: string, ...params: never[]) => (ran.add(sql), get(sql, ...params))) as typeof core.get;
    core.all = ((sql: string, ...params: never[]) => (ran.add(sql), all(sql, ...params))) as typeof core.all;
    journal.listItems = () => assert.fail('a chat was read whole');
    journal.listTurnItems = () => assert.fail('a reply was read whole');
    const times: number[] = [];
    let dashboard = buildDashboard(journal, orchestration, []);
    for (let n = 0; n < 5; n++) {
      // (the processor time of this process, not the clock's: tests running side by side share the machine)
      const began = process.cpuUsage();
      dashboard = buildDashboard(journal, orchestration, []);
      const used = process.cpuUsage(began);
      times.push((used.user + used.system) / 1000);
    }
    core.get = get;
    core.all = all;

    // What it says is what the chats hold
    assert.deepEqual(dashboard.now.map((work) => [work.sessionId, work.root.activity]), [['chat-5', 'Edit src/parser.ts']]);
    assert.deepEqual(dashboard.needsYou.map((need) => [need.chatId, need.text, need.questionId]), [['chat-3', 'Which colour?', 'q']]);
    assert.equal(dashboard.yourTurn.length, CHATS - 1);
    assert.equal(dashboard.yourTurn[0].sessionId, 'chat-3', 'the one that asks comes first');
    assert.equal(dashboard.yourTurn[1].root.result, `summary ${EACH} of ${dashboard.yourTurn[1].sessionId.replace('-', ' ')}`);
    const seven = dashboard.yourTurn.find((work) => work.sessionId === 'chat-7');
    assert.deepEqual([seven?.title, seven?.why, seven?.root.result], ['Chat 7: what was first asked', 'Lead asked you: Shall I go on to the next one?', 'All done.\n\nShall I go on to the next one?']);

    // Every read of items is found by an index: none goes through the table, or through a chat from its first item
    const onItems = [...ran].filter((sql) => /\bFROM items\b/.test(sql));
    assert.ok(onItems.length >= 4, 'the questions, the summary, what was first asked, the step of a running reply');
    for (const sql of onItems) {
      const plan = core.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 'x')).map((row) => row.detail).join(' | ');
      assert.match(plan, /SEARCH items USING INDEX items_(kind|turn) /, `${sql}: ${plan}`);
      assert.doesNotMatch(plan, /SCAN|TEMP B-TREE/, `${sql}: ${plan}`);
      assert.ok(/'question'/.test(sql) || /LIMIT 1\b/.test(sql), `one row, or only a chat's questions: ${sql}`);
    }
    // (36 MB read whole and parsed took over a second here; a quarter of a second leaves room for a busy machine)
    const best = Math.min(...times);
    assert.ok(best < 250, `made in ${best.toFixed(1)} ms`);
    core.close();
  });

  test('with a thousand chats marked done and three open, only the open ones, the recent few done and one done that asks again are read, with their helpers (M19/i1)', () => {
    const core = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    const journal = new JournalStore(core);
    const orchestration = new OrchestrationStore(core);
    const runner = JSON.stringify({ options: [{ category: 'model', current: 'big' }], notes: 'x'.repeat(3000) });
    const chat = (id: string, at: number, done: boolean, parentSessionId?: string) => {
      journal.createSession({ id, agentName: 'Lead', runnerKind: 'fake', parentSessionId });
      core.run("UPDATE sessions SET state = 'stopped', runner_json = ?, updated_at = ?, done_at = ? WHERE id = ?", runner, at, done ? at : null, id);
    };
    core.transaction(() => {
      for (let n = 0; n < 1000; n++) {
        chat(`done-${n}`, 1000 + n, true);
        chat(`done-${n}-helper`, 1000 + n, false, `done-${n}`);
      }
      for (const id of ['open-a', 'open-b', 'open-c']) {
        chat(id, 5000, false);
      }
      chat('open-a-helper', 5000, false, 'open-a');
    });
    // (an old chat marked done whose question is still open: read, as it asks again)
    journal.upsertItem({ sessionId: 'done-3', itemId: 'q', kind: 'question', payload: { questionId: 'q', title: 'Which port?', state: 'open', options: [] } });

    // Every chat row read in full (with what its runner reported) is counted
    const read: string[] = [];
    const [get, all] = [core.get.bind(core), core.all.bind(core)];
    const counted = <T>(sql: string, rows: T[]): T[] => (/runner_json/.test(sql) && read.push(...rows.map((row) => String((row as { id: string }).id))), rows);
    core.get = ((sql: string, ...params: never[]) => counted(sql, [get(sql, ...params)].filter(Boolean))[0]) as typeof core.get;
    core.all = ((sql: string, ...params: never[]) => counted(sql, all(sql, ...params))) as typeof core.all;
    const dashboard = buildDashboard(journal, orchestration, [], { recent: 12 });
    core.get = get;
    core.all = all;

    const recent = Array.from({ length: 12 }, (_, n) => `done-${999 - n}`);
    assert.deepEqual(new Set(read), new Set(['open-a', 'open-b', 'open-c', 'open-a-helper', 'done-3', 'done-3-helper', ...recent, ...recent.map((id) => `${id}-helper`)]));
    assert.deepEqual([dashboard.yourTurn.map((work) => work.sessionId).sort(), dashboard.recent.map((work) => work.sessionId)], [['open-a', 'open-b', 'open-c'], recent]);
    core.close();
  });
});

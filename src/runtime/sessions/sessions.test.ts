// test-seconds: 10
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { alive, chatTitleOf, script, waitFor } from './sessionsFixture';

suite('Sessions on the fake runner', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName = 'Coder'): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: world.dir }));
  const send = (session: Session, text: string, source: Turn['source'] = 'user', from?: string) => value(runtime.sessions.send(session.id, { source, text, from }));
  const items = (session: Session): Item[] => runtime.journal.listItems(session.id);
  const texts = (session: Session) => items(session).map((item) => [item.kind, item.payload.text ?? item.payload.noticeKind ?? item.payload.state]);
  const state = (session: Session) => runtime.journal.getSession(session.id)?.state;

  setup(() => {
    world = new TestWorld();
    world.realAgentProcesses = true;
    runtime = world.open();
  });
  teardown(() => world.shutdown());

  test('a chat given folders outside its own (a knowledge topic in Relay\'s records) has its AI tool told of them', async () => {
    const records = path.join(world.dir, '..', 'records-elsewhere');
    const session = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir, folders: [records] }));
    send(session, script({ folders: true }));
    await runtime.sessions.settled(session.id);
    assert.ok(texts(session).some(([kind, text]) => kind === 'assistant_message' && text === `folders: ${JSON.stringify([records])}`), JSON.stringify(texts(session)));
    // (an ordinary chat is given none)
    const plain = await open();
    send(plain, script({ folders: true }));
    await runtime.sessions.settled(plain.id);
    assert.ok(texts(plain).some(([kind, text]) => kind === 'assistant_message' && text === 'folders: []'));
  });

  test('the token counts an ACP runner gives with a turn\'s end (its prompt response\'s `usage`) are recorded on the turn', async () => {
    const session = await open();
    const tokensOf = (turn: Turn) => {
      const now = runtime.journal.getTurn(turn.id) as Turn;
      return [now.inputTokens, now.cacheReadTokens, now.outputTokens];
    };
    // (the protocol's usage_update carries no token counts: what is sent beyond used/size is dropped on the way in)
    const both = send(session, script({ context: { used: 60, size: 1000, usage: { inputTokens: 999, outputTokens: 999 } } }, { usage: { inputTokens: 12, cachedReadTokens: 120, outputTokens: 3, totalTokens: 135 } }, { say: 'ok' }));
    await runtime.sessions.settled(session.id);
    const none = send(session, script({ context: { used: 70, size: 1000 } }, { say: 'ok' }));
    await runtime.sessions.settled(session.id);
    assert.deepEqual(tokensOf(both), [12, 120, 3]);
    assert.deepEqual(tokensOf(none), [null, null, null]);
  });

  test('a turn runs end to end: the transcript holds one row per message run and per tool call', async () => {
    const session = await open();
    assert.equal(session.state, 'idle');
    assert.deepEqual(session.runner?.capabilities, { resume: true, load: true, close: true, images: true, steer: false, folders: true });
    const prompt = script(
      { think: 'let me ' },
      { think: 'see' },
      { say: 'Reading ' },
      { say: 'the file.' },
      { tool: { id: 'call-1', title: 'Read a.ts', kind: 'read' } },
      { toolUpdate: { id: 'call-1', status: 'in_progress' } },
      { toolUpdate: { id: 'call-1', status: 'in_progress' } },
      { toolUpdate: { id: 'call-1', status: 'completed', rawOutput: { lines: 3 } } },
      { unknown: true },
      { say: 'Done.' },
    );
    const turn = send(session, prompt);
    await runtime.sessions.settled(session.id);

    assert.deepEqual(
      items(session).map((item) => [item.kind, item.ordinal, item.revision, item.turnId === turn.id]),
      [
        ['user_message', 1, 1, true],
        ['reasoning', 2, 2, true],
        ['assistant_message', 3, 2, true],
        ['tool_call', 4, 4, true],
        ['assistant_message', 5, 1, true],
      ],
    );
    const [, reasoning, first, tool, last] = items(session);
    assert.deepEqual([reasoning.payload.text, first.payload.text, last.payload.text], ['let me see', 'Reading the file.', 'Done.']);
    assert.deepEqual(tool.payload, {
      callId: 'call-1',
      title: 'Read a.ts',
      toolKind: 'read',
      state: 'completed',
      rawOutput: { lines: 3 },
    });
    const ended = runtime.journal.getTurn(turn.id);
    assert.deepEqual([ended?.state, ended?.stopReason], ['ended', 'end_turn']);
    assert.equal(state(session), 'idle');
    // The update of a kind Relay does not know was noted by kind, and nothing else
    assert.deepEqual(world.events('acp.update_ignored'), [{ sessionId: session.id, runner: 'generic', turnId: turn.id, kind: 'session_info_update' }]);
  });

  test('a message sent mid-turn is queued, visibly, and runs when the turn before it ends; mail is labelled with its sender', async () => {
    const session = await open('Lead');
    const first = send(session, script({ say: 'one' }, { wait: 80 }, { say: ' still one' }));
    await waitFor('the first turn to start', () => runtime.journal.getTurn(first.id)?.state === 'running');
    const second = send(session, script({ echoPrompt: true }), 'mail', 'Coder');
    assert.deepEqual([runtime.journal.getTurn(first.id)?.state, runtime.journal.getTurn(second.id)?.state, second.source], ['running', 'queued', 'mail']);
    // The queued message is already in the transcript
    assert.deepEqual(items(session).filter((item) => item.kind === 'user_message').map((item) => [item.turnId, item.payload.from]), [
      [first.id, undefined],
      [second.id, 'Coder'],
    ]);
    await runtime.sessions.settled(session.id);
    const turns = runtime.journal.listTurns(session.id);
    assert.deepEqual(turns.map((turn) => [turn.ordinal, turn.source, turn.state]), [
      [1, 'user', 'ended'],
      [2, 'mail', 'ended'],
    ]);
    assert.ok((turns[0].endedAt as number) <= (turns[1].startedAt as number));
    const echoed = items(session).at(-1)?.payload.text as string;
    assert.ok(echoed.startsWith('[Message from Coder]\n'), echoed);
  });

  test('a permission request becomes a question card: the session needs the user, and the answer goes back', async () => {
    const session = await open();
    const turn = send(session, script({ tool: { id: 'edit-1', title: 'Edit a.ts', kind: 'edit' } }, { permission: { id: 'edit-1', title: 'Edit a.ts' } }, { say: ' ok' }));
    await waitFor('the question', () => state(session) === 'needs_user');
    const question = items(session).find((item) => item.kind === 'question') as Item;
    assert.deepEqual(question.payload, {
      questionId: question.itemId,
      questionKind: 'permission',
      title: 'Edit a.ts',
      options: [
        { id: 'allow', label: 'Allow', kind: 'allow_once' },
        { id: 'reject', label: 'Reject', kind: 'reject_once' },
      ],
      state: 'open',
      callId: 'edit-1',
    });
    assert.equal(question.turnId, turn.id);
    assert.equal(runtime.journal.getTurn(turn.id)?.state, 'running');

    assert.equal(runtime.sessions.answer(session.id, question.itemId, { optionId: 'not-offered' }).ok, false);
    assert.equal(state(session), 'needs_user');
    const answered = value(runtime.sessions.answer(session.id, question.itemId, { optionId: 'allow' }));
    assert.deepEqual([answered.payload.state, answered.payload.answer], ['answered', 'allow']);
    assert.equal(state(session), 'working');
    assert.equal(runtime.sessions.answer(session.id, question.itemId, { optionId: 'reject' }).ok, false);

    await runtime.sessions.settled(session.id);
    assert.equal(items(session).at(-1)?.payload.text, 'permission: allow ok');
    assert.equal(state(session), 'idle');
  });

  test('a user stop is recorded as stopped, logs no warning, cancels what was being asked, and holds the queue', async () => {
    const session = await open();
    const turn = send(session, script({ say: 'working' }, { permission: { id: 'p', title: 'Run npm test' } }, { say: 'never said' }));
    const queued = send(session, script({ say: 'later' }));
    await waitFor('the question', () => state(session) === 'needs_user');

    const stopped = value(await runtime.sessions.stop(session.id));
    assert.deepEqual([stopped?.id, stopped?.state, stopped?.stopReason], [turn.id, 'stopped', 'user']);
    assert.equal(state(session), 'idle');
    assert.deepEqual(texts(session), [
      ['user_message', script({ say: 'working' }, { permission: { id: 'p', title: 'Run npm test' } }, { say: 'never said' })],
      ['user_message', script({ say: 'later' })],
      ['assistant_message', 'working'],
      ['question', 'cancelled'],
    ]);
    assert.deepEqual(world.logged.filter((line) => line.level === 'warn'), []);
    assert.equal(runtime.journal.getTurn(queued.id)?.state, 'queued');

    assert.equal(value(runtime.sessions.continueQueue(session.id)), 1);
    await runtime.sessions.settled(session.id);
    assert.equal(runtime.journal.getTurn(queued.id)?.state, 'ended');
    assert.equal(items(session).at(-1)?.payload.text, 'later');
  });

  test('a runner that ignores the stop is closed: the turn is still stopped and no process is left', async () => {
    const session = await open();
    const turn = send(session, script({ say: 'stuck' }, { hang: true }));
    await waitFor('the turn to speak', () => items(session).length === 2);
    const [runner] = runtime.orchestration.listProcesses({ sessionId: session.id });

    await runtime.sessions.stop(session.id);
    const after = runtime.journal.getTurn(turn.id);
    assert.deepEqual([after?.state, after?.stopReason, state(session)], ['stopped', 'user', 'stopped']);
    assert.equal(alive(runner.pid), false);
    assert.deepEqual(runtime.orchestration.listProcesses({ sessionId: session.id }).map((process) => process.state), ['exited']);
  });

  test('after a session closes, no process recorded for it is alive, including a helper its runner started', async () => {
    const session = await open();
    send(session, script({ helper: true }));
    await runtime.sessions.settled(session.id);
    const helperPid = Number(/helper: (\d+)/.exec(String(items(session).at(-1)?.payload.text))?.[1]);
    const [runner] = runtime.orchestration.listProcesses({ sessionId: session.id });
    assert.equal(runner.state, 'running');
    assert.equal(alive(runner.pid) && alive(helperPid), true);

    const closed = value(await runtime.sessions.close(session.id));
    assert.equal(closed.state, 'stopped');
    assert.equal(alive(runner.pid), false);
    assert.equal(alive(helperPid), false);
    assert.deepEqual(runtime.orchestration.listProcesses({ sessionId: session.id }).map((process) => process.state), ['exited']);
    assert.equal(runtime.sessions.send(session.id, { source: 'user', text: 'hello' }).ok, false);
  });

  test('a runner that dies mid-turn fails the turn and the session; what was queued stays queued for a resume', async () => {
    const session = await open();
    const turn = send(session, script({ say: 'about to die' }, { exit: 9 }));
    const queued = send(session, script({ say: 'after resume' }));
    await waitFor('the session to fail', () => state(session) === 'failed');
    const failed = runtime.journal.getTurn(turn.id);
    assert.deepEqual([failed?.state, failed?.stopReason], ['failed', 'runner_exited']);
    assert.equal(runtime.journal.getTurn(queued.id)?.state, 'queued');
    assert.deepEqual(
      items(session).filter((item) => item.kind === 'notice').map((item) => [item.payload.noticeKind, item.payload.reason]),
      [['turn_failed', 'runner_exited']],
    );
    await waitFor('the process record to close', () => runtime.orchestration.listProcesses({ sessionId: session.id }).every((process) => process.state === 'exited'));

    const resumed = value(await runtime.sessions.resume(session.id));
    assert.equal(resumed.state, 'idle');
    // Nothing runs until the user says so
    assert.equal(runtime.journal.getTurn(queued.id)?.state, 'queued');
    runtime.sessions.continueQueue(session.id);
    await runtime.sessions.settled(session.id);
    assert.equal(items(session).at(-1)?.payload.text, 'after resume');
    assert.equal(runtime.orchestration.listProcesses({ sessionId: session.id }).length, 2);
  });

  test('files attached to a message reach the agent as links to read, and are named in words too; the message keeps them', async () => {
    const session = await open();
    value(await runtime.request('session.send', { sessionId: session.id, text: script({ echoPrompt: true }), files: [{ path: '/work/docs/brief.pdf', name: 'brief.pdf' }] }) as Outcome<Turn>);
    await runtime.sessions.settled(session.id);
    const said = String(items(session).find((item) => item.kind === 'assistant_message')?.payload.text);
    assert.match(said, /Attached file \(read it from disk\):\n- \/work\/docs\/brief\.pdf/);
    assert.match(said, /\[resource_link file:\/\/\/work\/docs\/brief\.pdf\]/);
    assert.deepEqual(items(session)[0].payload.files, [{ path: '/work/docs/brief.pdf', name: 'brief.pdf' }]);
  });

  test('the preamble is sent once; a resumed runner is not told again', async () => {
    world.preamble = '<house-rules>BE KIND</house-rules>';
    const session = await open();
    send(session, script({ echoPrompt: true }));
    send(session, script({ echoPrompt: true }));
    await runtime.sessions.settled(session.id);
    await runtime.sessions.close(session.id);
    value(await runtime.sessions.resume(session.id));
    send(session, script({ echoPrompt: true }));
    await runtime.sessions.settled(session.id);

    const said = items(session).filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text).includes('BE KIND'));
    assert.deepEqual(said, [true, false, false]);
    // What the user typed is stored as typed, without the preamble
    assert.equal(items(session)[0].payload.text, script({ echoPrompt: true }));
    assert.deepEqual(items(session).filter((item) => item.kind === 'notice'), []);
    assert.equal(runtime.journal.getSession(session.id)?.runnerSessionId, session.runnerSessionId);
  });

  test('asked to start again twice at once (cut off mid-reply and in charge of running work, after a restart): one start, both get it, no warning', async () => {
    const session = await open();
    send(session, script({ say: 'one' }));
    await runtime.sessions.settled(session.id);
    await runtime.sessions.close(session.id);
    const [first, second] = await Promise.all([runtime.sessions.resume(session.id), runtime.sessions.resume(session.id)]);
    assert.deepEqual([first.ok, second.ok], [true, true]);
    assert.equal(runtime.sessions.isLive(session.id), true);
    assert.deepEqual(world.warnings('store.transition_refused'), []);
    send(session, script({ say: 'two' }));
    await runtime.sessions.settled(session.id);
    assert.deepEqual(items(session).filter((item) => item.kind === 'assistant_message').map((item) => item.payload.text), ['one', 'two']);
    assert.equal(runtime.journal.getSession(session.id)?.runnerSessionId, session.runnerSessionId, 'the same conversation, resumed once');
  });

  test('a runner that cannot resume starts fresh: the transcript says so and the preamble is sent again', async () => {
    world.fakeArgs = ['--no-resume'];
    world.preamble = 'RULES';
    const session = await open();
    assert.deepEqual(session.runner?.capabilities, { resume: false, load: false, close: true, images: true, steer: false, folders: true });
    send(session, script({ echoPrompt: true }));
    await runtime.sessions.settled(session.id);
    await runtime.sessions.close(session.id);
    value(await runtime.sessions.resume(session.id));
    send(session, script({ echoPrompt: true }));
    await runtime.sessions.settled(session.id);
    assert.deepEqual(
      items(session).map((item) => [item.kind, item.kind === 'assistant_message' ? String(item.payload.text).startsWith('RULES') : (item.payload.noticeKind ?? null)]),
      [
        ['user_message', null],
        ['assistant_message', true],
        ['notice', 'context_not_restored'],
        ['user_message', null],
        ['assistant_message', true],
      ],
    );
  });

  test('a runner that resumes by replaying its history does not write the history twice', async () => {
    world.fakeArgs = ['--load-only'];
    const session = await open();
    send(session, 'hello');
    await runtime.sessions.settled(session.id);
    await runtime.sessions.close(session.id);
    value(await runtime.sessions.resume(session.id));
    assert.deepEqual(texts(session), [
      ['user_message', 'hello'],
      ['assistant_message', 'echo: hello'],
    ]);
  });

  test('a runner that says the conversation is still in use is asked again; if it stays busy the chat is not replaced by a fresh one', async () => {
    const codex = async (busy: number, waitMs: number) => {
      await world.shutdown();
      world = new TestWorld();
      world.realAgentProcesses = true;
      world.fakeArgs = [`--resume-busy=${busy}`];
      world.resumeBusyWaitMs = waitMs;
      runtime = world.open();
      const session = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'codex', cwd: world.dir }));
      send(session, 'hello');
      await runtime.sessions.settled(session.id);
      await runtime.sessions.close(session.id);
      return session;
    };
    // Busy twice, then free: the chat continues, with its memory
    const freed = await codex(2, 600);
    assert.equal(value(await runtime.sessions.resume(freed.id)).state, 'idle');
    assert.deepEqual(items(freed).filter((item) => item.kind === 'notice'), []);
    assert.equal(runtime.journal.getSession(freed.id)?.runnerSessionId, freed.runnerSessionId);

    // Busy for longer than Relay waits: said plainly, the earlier conversation is kept, and a later try can work
    const held = await codex(4, 150);
    assert.equal((await runtime.sessions.resume(held.id)).ok, false);
    assert.equal(state(held), 'failed');
    assert.deepEqual(items(held).filter((item) => item.kind === 'notice').map((item) => item.payload.noticeKind), ['resume_busy']);
    assert.equal(runtime.journal.getSession(held.id)?.runnerSessionId, held.runnerSessionId);
    world.resumeBusyWaitMs = 5000;
  });

  test('a runner that cannot start leaves a failed session with a notice, and nothing running', async () => {
    world.fakeArgs = ['--fail-start'];
    const outcome = await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir });
    assert.equal(outcome.ok, false);
    const [session] = runtime.journal.listSessions();
    assert.equal(session.state, 'failed');
    assert.deepEqual(runtime.journal.listItems(session.id).map((item) => item.payload.noticeKind), ['runner_start_failed']);
    assert.deepEqual(runtime.orchestration.listProcesses({ sessionId: session.id }).map((process) => process.state), ['exited']);
    assert.equal(runtime.sessions.isLive(session.id), false);
  });

  test('the options a runner offers are recorded, and a change is passed on and recorded', async () => {
    world.fakeArgs = ['--options'];
    const session = await open();
    const expected = (current: string) => [
      {
        id: 'model',
        category: 'model',
        label: 'Model',
        current,
        values: [
          { id: 'fake-smart', label: 'Smart' },
          { id: 'fake-fast', label: 'Fast' },
        ],
      },
    ];
    assert.deepEqual(session.runner?.options, expected('fake-smart'));
    assert.deepEqual(value(await runtime.sessions.setOption(session.id, 'model', 'fake-fast')), expected('fake-fast'));
    assert.deepEqual(runtime.journal.getSession(session.id)?.runner?.options, expected('fake-fast'));
  });

  test('the closing Requested → Done block becomes the turn\'s summary item', async () => {
    const session = await open();
    const turn = send(session, script({ say: 'Fixed the parser.\n\n' }, { say: '**Requested → Done**\n- Fix parser → done, 3 tests pass' }));
    send(session, script({ say: 'Requested → Done\n- only a summary → yes' }));
    await runtime.sessions.settled(session.id);
    assert.deepEqual(
      runtime.journal.listItems(session.id).map((item) => [item.kind, item.payload.text, item.hidden]),
      [
        ['user_message', script({ say: 'Fixed the parser.\n\n' }, { say: '**Requested → Done**\n- Fix parser → done, 3 tests pass' }), false],
        ['user_message', script({ say: 'Requested → Done\n- only a summary → yes' }), false],
        ['assistant_message', 'Fixed the parser.', false],
        ['summary', '**Requested → Done**\n- Fix parser → done, 3 tests pass', false],
        ['assistant_message', '', true],
        ['summary', 'Requested → Done\n- only a summary → yes', false],
      ],
    );
    assert.equal(runtime.journal.getItem(session.id, `${turn.id}:summary`)?.turnId, turn.id);
  });

  test('a chat runs on the model and effort its agent file asks for, in the mode that fits what it may do; what the runner does not offer is said, with what it does', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    world.settings = { Coder: { model: 'Fast', effort: 'high', access: 'auto' }, Critic: { model: 'fake-genius', effort: 'max' } };
    const coder = await open('Coder');
    const current = (session: Session) => Object.fromEntries(((runtime.journal.getSession(session.id)?.runner?.options ?? []) as { category: string; current: string }[]).map((option) => [option.category, option.current]));
    // (the agent file may name a model by its id or by the name the runner shows)
    assert.deepEqual(current(coder), { model: 'fake-fast', effort: 'high', permission_mode: 'auto' });
    assert.deepEqual(items(coder), []);

    const critic = await open('Critic');
    assert.equal(critic.state, 'idle');
    assert.deepEqual(current(critic), { model: 'fake-smart', effort: 'medium', permission_mode: 'default' });
    assert.deepEqual(
      items(critic).map((item) => [item.payload.noticeKind, item.payload.setting, item.payload.wanted, item.payload.offered]),
      [
        ['setting_unavailable', 'model', 'fake-genius', ['fake-smart', 'fake-fast']],
        ['setting_unavailable', 'effort', 'max', ['low', 'medium', 'high']],
      ],
    );
  });

  test('in a folder that is not in git, a read-only agent\'s change is still seen and can be undone', async () => {
    await world.shutdown();
    world = new TestWorld();
    world.records = true;
    world.settings = { Reviewer: { access: 'read' } };
    runtime = world.open();
    const plain = path.join(world.dir, 'plain');
    fs.mkdirSync(plain);
    fs.writeFileSync(path.join(plain, 'a.txt'), 'original\n');
    const reviewer = value(await runtime.sessions.open({ agentName: 'Reviewer', runnerKind: 'generic', cwd: plain }));
    const turn = send(reviewer, script({ write: { path: 'a.txt', text: 'changed\n' } }, { say: 'reviewed' }));
    await runtime.sessions.settled(reviewer.id);
    assert.deepEqual(items(reviewer).filter((item) => item.turnId === turn.id && item.kind === 'notice').map((item) => [item.payload.noticeKind, item.payload.files]), [['read_only_broken', ['a.txt']]]);
    const pending = await runtime.request('session.changes', { sessionId: reviewer.id });
    assert.deepEqual(pending.ok && [pending.value.tracked, pending.value.files.map((file) => file.path)], [true, ['a.txt']]);
    assert.equal((await runtime.request('session.undo', { sessionId: reviewer.id, path: 'a.txt' })).ok, true);
    assert.equal(fs.readFileSync(path.join(plain, 'a.txt'), 'utf8'), 'original\n');
    assert.equal(fs.existsSync(path.join(plain, '.git')), false);
  });

  test("a message to a closed chat is in the chat before its agent is live, and is sent once it is; a second one sent meanwhile waits behind it, in order", async () => {
    const coder = await open('Coder');
    send(coder, script({ say: 'one' }));
    await runtime.sessions.settled(coder.id);
    value(await runtime.sessions.close(coder.id));
    assert.equal(state(coder), 'stopped');
    // The request answers with the turn written; the agent is only starting
    const second = value((await runtime.request('session.send', { sessionId: coder.id, text: script({ say: 'two' }) })) as Outcome<Turn>);
    assert.equal(second.state, 'queued');
    assert.deepEqual([runtime.sessions.isLive(coder.id), state(coder)], [false, 'starting']);
    const transcript = value((await runtime.request('session.transcript', { sessionId: coder.id })) as Outcome<{ turns: Turn[]; items: Item[] }>);
    assert.deepEqual(transcript.turns.map((turn) => turn.state), ['ended', 'queued']);
    assert.equal(transcript.items.at(-1)?.turnId, second.id);
    assert.equal(transcript.items.at(-1)?.kind, 'user_message');
    // Another message while it starts: queued behind the first, not refused
    const third = value((await runtime.request('session.send', { sessionId: coder.id, text: script({ say: 'three' }) })) as Outcome<Turn>);
    assert.deepEqual([third.state, third.ordinal > second.ordinal, runtime.sessions.isLive(coder.id)], ['queued', true, false]);
    // (interrupting is for an agent at work: one still starting has nothing to interrupt)
    assert.equal((await runtime.request('session.interrupt', { sessionId: coder.id, text: 'now' })).ok, false);
    await runtime.sessions.settled(coder.id);
    assert.equal(items(coder).filter((item) => item.kind === 'assistant_message').map((item) => item.payload.text).join('|'), 'one|two|three');
    assert.deepEqual(runtime.journal.listTurns(coder.id).map((turn) => turn.state), ['ended', 'ended', 'ended']);
    assert.equal(state(coder), 'idle');
    // One start, for both messages
    assert.equal(world.logged.filter((entry) => entry.event === 'session.opened' && entry.facts.sessionId === coder.id).length, 2);
    // A chat that failed or was cut off is never restarted by a system message, while an owner message restarts it and sends
    value(runtime.journal.setSessionState(coder.id, 'failed'));
    await runtime.sessions.close(coder.id);
    assert.deepEqual([state(coder), runtime.sessions.isLive(coder.id)], ['failed', false]);
    const before = items(coder).length;
    assert.equal(runtime.sessions.sendWhenLive(coder.id, { source: 'system', from: 'Relay', text: 'sys' }).ok, false);
    assert.equal(items(coder).length, before);
    const restarted = value((await runtime.request('session.send', { sessionId: coder.id, text: script({ say: 'four' }) })) as Outcome<Turn>);
    assert.equal(restarted.state, 'queued');
    await runtime.sessions.settled(coder.id);
    assert.equal(items(coder).filter((item) => item.kind === 'assistant_message').at(-1)?.payload.text, 'four');
  });

  test("a start that fails while a message waits is tried once more, then said on that turn with what was tried; the message is kept, and goes when the chat is resumed", async () => {
    const coder = await open('Coder');
    send(coder, script({ say: 'one' }));
    await runtime.sessions.settled(coder.id);
    value(await runtime.sessions.close(coder.id));
    world.fakeArgs = ['--fail-start'];
    const waiting = value((await runtime.request('session.send', { sessionId: coder.id, text: script({ say: 'two' }) })) as Outcome<Turn>);
    await runtime.sessions.settled(coder.id);
    assert.equal(state(coder), 'failed');
    assert.equal(world.logged.filter((entry) => entry.event === 'session.open_retried').length, 1);
    const notice = items(coder).find((item) => item.kind === 'notice' && item.payload.noticeKind === 'runner_start_failed');
    assert.deepEqual([notice?.turnId, notice?.payload.unsent, notice?.payload.tried, notice?.hidden], [waiting.id, true, 2, false]);
    assert.equal(typeof notice?.payload.text, 'string');
    // The message is kept, as it was written
    assert.equal(runtime.journal.getTurn(waiting.id)?.state, 'queued');
    // Its AI tool works again; the owner resumes the chat: the message that waited is sent, and the failure is no longer said
    world.fakeArgs = [];
    value((await runtime.request('session.resume', { sessionId: coder.id })) as Outcome<Session>);
    await runtime.sessions.settled(coder.id);
    assert.equal(items(coder).filter((item) => item.kind === 'assistant_message').map((item) => item.payload.text).join('|'), 'one|two');
    assert.equal(runtime.journal.getItem(coder.id, notice?.itemId ?? '')?.hidden, true);
    assert.equal(runtime.journal.getTurn(waiting.id)?.state, 'ended');
  });

  test("a new chat with a first message: the chat and the message are there at once, its agent starts behind them, and what was picked for it is set before the message goes", async () => {
    world.fakeArgs = ['--options'];
    const started = value((await runtime.request('session.start', { agentName: 'Coder', cwd: world.dir, model: 'Fast', text: script({ say: 'hello' }) })) as Outcome<Session>);
    assert.deepEqual([started.state, runtime.sessions.isLive(started.id)], ['starting', false]);
    assert.deepEqual(runtime.journal.listTurns(started.id).map((turn) => [turn.source, turn.state]), [['user', 'queued']]);
    assert.deepEqual(items(started).map((item) => item.kind), ['user_message']);
    await runtime.sessions.settled(started.id);
    assert.deepEqual(runtime.journal.listTurns(started.id).map((turn) => turn.state), ['ended']);
    assert.ok(items(started).some((item) => item.kind === 'assistant_message' && item.payload.text === 'hello'));
    const model = ((runtime.journal.getSession(started.id)?.runner?.options ?? []) as { category: string; current: string }[]).find((option) => option.category === 'model');
    assert.equal(model?.current, 'fake-fast');
    assert.equal(runtime.journal.getSession(started.id)?.runner?.byOwner, true);
    // One that cannot start: the chat is there with the message, and why is said on it
    world.fakeArgs = ['--fail-start'];
    const failed = value((await runtime.request('session.start', { agentName: 'Coder', cwd: world.dir, text: 'hi' })) as Outcome<Session>);
    await runtime.sessions.settled(failed.id);
    assert.equal(state(failed), 'failed');
    const turn = runtime.journal.listTurns(failed.id)[0];
    assert.deepEqual(items(failed).map((item) => [item.kind, item.turnId === turn.id, item.payload.unsent ?? null]), [['user_message', true, null], ['notice', true, true]]);
  });

  test('a chat marked done closes its agent at once; a message to it starts the agent again and opens the chat', async () => {
    const coder = await open('Coder');
    send(coder, script({ say: 'done' }));
    await runtime.sessions.settled(coder.id);
    value(await runtime.request('session.setDone', { sessionId: coder.id, done: true }) as Outcome<Session>);
    assert.equal(typeof runtime.journal.getSession(coder.id)?.doneAt, 'number');
    // Nothing is left for it to do: its agent is closed now, not after sitting idle
    await waitFor('its agent to close', () => !runtime.sessions.isLive(coder.id) && state(coder) === 'stopped');
    assert.equal(runtime.sessions.wasRetired(coder.id), true);
    // A message sent while that close is still under way is not refused: it waits, then starts the agent again
    const quick = await open('Quick');
    value(runtime.sessions.send(quick.id, { source: 'user', text: script({ say: 'one' }) }));
    await runtime.sessions.settled(quick.id);
    value(await runtime.request('session.setDone', { sessionId: quick.id, done: true }) as Outcome<Session>);
    value(await runtime.request('session.send', { sessionId: quick.id, text: script({ say: 'two' }) }) as Outcome<Turn>);
    await runtime.sessions.settled(quick.id);
    assert.equal(items(quick).filter((item) => item.kind === 'assistant_message').map((item) => item.payload.text).join('|'), 'one|two');
    // The user writes in it again: the agent starts and answers, and the chat is no longer done
    value(await runtime.request('session.send', { sessionId: coder.id, text: script({ say: 'more' }) }) as Outcome<Turn>);
    await runtime.sessions.settled(coder.id);
    assert.equal(runtime.journal.getSession(coder.id)?.doneAt, null);
    assert.equal(items(coder).filter((item) => item.kind === 'assistant_message').map((item) => item.payload.text).join('|'), 'done|more');
  });

  test('a chat is named after what was first asked in it, until the user names it; an empty name goes back', async () => {
    const coder = await open('Coder');
    const title = () => chatTitleOf(runtime.journal.getSession(coder.id)?.runner);
    assert.equal(title(), undefined);
    send(coder, 'Add a parser\nwith tests');
    await runtime.sessions.settled(coder.id);
    send(coder, 'and docs');
    await runtime.sessions.settled(coder.id);
    assert.equal(title(), 'Add a parser');
    const named = await runtime.request('session.setTitle', { sessionId: coder.id, title: '  Parser work  ' });
    assert.equal(named.ok && named.value.runner?.title, 'Parser work');
    assert.equal(title(), 'Parser work');
    // The Dashboard uses the same name
    const work = await runtime.request('session.work', { sessionId: coder.id });
    assert.equal(work.ok && work.value.title, 'Parser work');
    await runtime.request('session.setTitle', { sessionId: coder.id, title: '' });
    assert.equal(title(), 'Add a parser');
    // What the chat runs on is untouched by naming it
    assert.equal(Array.isArray(runtime.journal.getSession(coder.id)?.runner?.options), true);
  });


  test('a resumed chat whose instructions were edited is told the new ones once', async () => {
    world.preamble = '<agent-instructions>BE KIND</agent-instructions>';
    const session = await open();
    send(session, script({ echoPrompt: true }));
    await runtime.sessions.settled(session.id);
    await runtime.sessions.close(session.id);
    world.preamble = '<agent-instructions>BE BRIEF</agent-instructions>';
    value(await runtime.sessions.resume(session.id));
    send(session, script({ echoPrompt: true }));
    send(session, script({ echoPrompt: true }));
    await runtime.sessions.settled(session.id);
    const said = items(session).filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text));
    assert.deepEqual(said.map((text) => [text.includes('BE KIND'), text.includes('Your instructions changed:'), text.includes('BE BRIEF')]), [
      [true, false, false],
      [false, true, true],
      [false, false, false],
    ]);
  });

  test('log lines of concurrent turns carry their own turn ids', async () => {
    const a = await open('A');
    const b = await open('B');
    const turnA = send(a, script({ say: 'a1' }, { wait: 60 }, { unknown: true }, { say: 'a2' }));
    const turnB = send(b, script({ say: 'b1' }, { wait: 30 }, { unknown: true }, { say: 'b2' }));
    await Promise.all([runtime.sessions.settled(a.id), runtime.sessions.settled(b.id)]);
    const withTurn = world.logged.filter((line) => typeof line.facts.turnId === 'string');
    const pairs = new Set(withTurn.map((line) => `${line.facts.sessionId}|${line.facts.turnId}`));
    assert.deepEqual([...pairs].sort(), [`${a.id}|${turnA.id}`, `${b.id}|${turnB.id}`].sort());
    for (const event of ['turn.started', 'turn.sent', 'acp.update_ignored', 'turn.returned', 'turn.ended']) {
      assert.deepEqual(
        world.events(event).map((facts) => facts.turnId).sort(),
        [turnA.id, turnB.id].sort(),
        event,
      );
    }
    // No line carries message text
    assert.equal(JSON.stringify(world.logged).includes('a1'), false);
  });

  test('a reply streamed in many chunks is stored whole, its summary lifted from all of it, and the stream itself is not logged line by line', async () => {
    const session = await open();
    const words = Array.from({ length: 40 }, (_, n) => `word${n} `);
    send(session, script(...words.map((say) => ({ say })), { say: '\n\n**Requested → Done**\n- A story: told.' }));
    await runtime.sessions.settled(session.id);
    const reply = items(session).filter((item) => item.kind === 'assistant_message');
    assert.deepEqual(reply.map((item) => item.payload.text), [words.join('').trimEnd()]);
    assert.equal(items(session).filter((item) => item.kind === 'summary').length, 1);
    // (41 chunks arrived; the log has the turn's start and end, and the requests, but no line per chunk)
    const wire = world.events('acp.message');
    assert.equal(wire.filter((facts) => facts.method === 'session/update').length, 0);
    assert.ok(wire.some((facts) => facts.method === 'session/prompt' && facts.direction === 'send'));
    assert.equal(world.events('turn.returned').length, 1);
  });

  test('idle sessions are retired after the timeout; busy and recently used ones are not', async () => {
    const old = await open('Old');
    const busy = await open('Busy');
    send(busy, script({ wait: 120 }));
    world.time += 60_000;
    const fresh = await open('Fresh');
    assert.deepEqual(await runtime.sessions.retireIdle(30_000), [old.id]);
    assert.deepEqual([state(old), state(fresh), runtime.sessions.isLive(busy.id)], ['stopped', 'idle', true]);
    assert.equal(runtime.journal.listItems(old.id).length, 0);
  });
});

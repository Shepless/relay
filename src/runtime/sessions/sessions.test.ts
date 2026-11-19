import * as assert from 'node:assert/strict';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import { NodeProcessInspector } from '../processes/ProcessSpawner';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';

const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });
// (asks the process table, so a process that has exited but is not yet reaped does not count as alive)
const alive = (pid: number) => new NodeProcessInspector().inspect(pid) !== undefined;
async function waitFor(what: string, check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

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
    runtime = world.open();
  });
  teardown(() => world.shutdown());

  test('a turn runs end to end: the transcript holds one row per message run and per tool call', async () => {
    const session = await open();
    assert.equal(session.state, 'idle');
    assert.deepEqual(session.runner?.capabilities, { resume: true, load: true, close: true, images: true });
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
    assert.deepEqual(world.events('acp.update_ignored'), [{ sessionId: session.id, runner: 'generic', turnId: turn.id, kind: 'usage_update' }]);
  });

  test('a message sent mid-turn is queued, visibly, and runs when the turn before it ends; mail is labelled with its sender', async () => {
    const session = await open('Lead');
    const first = send(session, script({ say: 'one' }, { wait: 250 }, { say: ' still one' }));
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

  test('a runner that cannot resume starts fresh: the transcript says so and the preamble is sent again', async () => {
    world.fakeArgs = ['--no-resume'];
    world.preamble = 'RULES';
    const session = await open();
    assert.deepEqual(session.runner?.capabilities, { resume: false, load: false, close: true, images: true });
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

  test('idle sessions are retired after the timeout; busy and recently used ones are not', async () => {
    const old = await open('Old');
    const busy = await open('Busy');
    send(busy, script({ wait: 400 }));
    world.time += 60_000;
    const fresh = await open('Fresh');
    assert.deepEqual(await runtime.sessions.retireIdle(30_000), [old.id]);
    assert.deepEqual([state(old), state(fresh), runtime.sessions.isLive(busy.id)], ['stopped', 'idle', true]);
    assert.equal(runtime.journal.listItems(old.id).length, 0);
  });
});

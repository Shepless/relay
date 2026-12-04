// test-seconds: 10
import { chatTitle } from '../../shared/title';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Dashboard } from '../../shared/contracts/dashboard';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import { needKindOf, needsOf } from '../../shared/needs';
import { NodeProcessInspector } from '../processes/ProcessSpawner';
import { git as defaultGit, type GitRunner } from '../git/Git';
import type { RunnerAdapter, SessionSink, TurnEnd } from '../runners/RunnerAdapter';
import type { Runtime, SharedReading } from '../Runtime';
import { antigravityTurnTokens, SessionManager, tokensFromUsage } from './SessionManager';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';

const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });
// (asks the process table, so a process that has exited but is not yet reaped does not count as alive)
const alive = (pid: number) => new NodeProcessInspector().inspect(pid) !== undefined;
async function waitFor(what: string, check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  // (a check that throws, such as reading a file the agent has not written yet, is simply not true yet)
  const holds = () => {
    try {
      return check();
    } catch {
      return false;
    }
  };
  while (!holds()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

const chatTitleOf = (runner: Record<string, unknown> | null | undefined) => chatTitle({ runner: runner ?? null });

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

  test('Relay asks an AI tool what it offers without a chat anyone sees: one reading per tool is kept, and a failed one leaves the last good one', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    const probe = async () => value(await runtime.request('runners.probe', { name: 'Coder', runnerKind: 'generic', cwd: world.dir }) as Outcome<{ read: boolean }>);
    assert.deepEqual(await probe(), { read: true });
    assert.deepEqual(await probe(), { read: true });
    const offered = runtime.offered();
    assert.deepEqual(offered.map((entry) => [entry.name, (entry.options as { category: string; values: { id: string }[] }[]).find((option) => option.category === 'model')?.values.map((choice) => choice.id)]), [['Coder', ['fake-smart', 'fake-fast']]]);
    // Nothing a user can see: no chat in any list, nothing left running, no message sent
    assert.deepEqual(runtime.journal.listSessions(), []);
    const [kept] = runtime.journal.listInternalSessions();
    assert.deepEqual([kept.state, runtime.sessions.isLive(kept.id), runtime.journal.listTurns(kept.id).length], ['stopped', false, 0]);
    // Another start command can be tried for the tool without changing how its chats start
    world.fakeArgs = ['--fail-start'];
    const good = [path.join(__dirname, '..', 'testing', 'fakeAcpAgent.js'), '--options'];
    assert.deepEqual(value(await runtime.request('runners.probe', { name: 'Coder', runnerKind: 'generic', cwd: world.dir, launch: { command: process.execPath, args: good } }) as Outcome<{ read: boolean }>), { read: true });
    const tried = runtime.journal.listInternalSessions();
    assert.equal(tried.length, 1);
    assert.equal((await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir })).ok, false);
    const keptAfterTrial = tried[0];
    // A tool that cannot be started now keeps what it said before, and the failed try leaves nothing behind
    world.fakeArgs = ['--fail-start'];
    assert.deepEqual(await probe(), { read: false });
    assert.deepEqual(runtime.offered().map((entry) => entry.name), ['Coder']);
    assert.deepEqual(runtime.journal.listInternalSessions().map((session) => session.id), [keptAfterTrial.id]);
  });

  test('what an AI tool offers, its usage and who is signed in are read in one project and shared; a reading given from elsewhere is not shared again', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    const shared: SharedReading[] = [];
    runtime.shareReading = (reading) => void shared.push(reading);
    const models = () => runtime.offered().map((entry) => [entry.name, (entry.options as { category: string; values: { id: string }[] }[]).find((option) => option.category === 'model')?.values.map((choice) => choice.id)]);
    assert.equal(runtime.offeredAt(), -Infinity, 'nothing read yet');
    assert.deepEqual(value(await runtime.request('runners.probe', { name: 'Coder', runnerKind: 'generic', cwd: world.dir }) as Outcome<{ read: boolean }>), { read: true });
    const readHere = runtime.offeredAt();
    assert.ok(Number.isFinite(readHere), 'when it was read here');
    assert.deepEqual(shared.map((reading) => [reading.kind, reading.kind === 'offered' ? reading.name : '']), [['offered', 'Coder']]);
    // A newer reading from another project is what this one shows; an older one does not replace its own
    runtime.takeReading({ kind: 'offered', name: 'Coder', options: [{ category: 'model', values: [{ id: 'read-elsewhere' }] }], at: Number.MAX_SAFE_INTEGER });
    assert.deepEqual(models(), [['Coder', ['read-elsewhere']]]);
    // (how old the newest reading is: one fact for the app, whichever project read it, src/app/engine/readings.ts)
    assert.equal(runtime.offeredAt(), Number.MAX_SAFE_INTEGER);
    runtime.takeReading({ kind: 'offered', name: 'Coder', options: [{ category: 'model', values: [{ id: 'old' }] }], at: -1 });
    assert.deepEqual(models(), [['Coder', ['fake-smart', 'fake-fast']]]);
    assert.equal(runtime.offeredAt(), readHere, 'an older reading from elsewhere: this one\'s own is the newest');
    // Usage read here is shared; usage given from elsewhere is kept, and not sent back
    shared.length = 0;
    runtime.usage.note('claude', [{ label: 'Weekly limit', usedPercent: 50 }], { full: true });
    runtime.takeReading({ kind: 'usage', runnerKind: 'antigravity', limits: [{ label: 'Gemini · Weekly limit', usedPercent: 10 }], full: true });
    assert.deepEqual(shared.map((reading) => [reading.kind, reading.kind === 'usage' ? reading.runnerKind : '']), [['usage', 'claude']]);
    assert.deepEqual(runtime.usage.list().map((row) => [row.runnerKind, row.usedPercent]), [['antigravity', 10], ['claude', 50]]);
    runtime.takeReading({ kind: 'account', runnerKind: 'claude', account: { label: 'Claude Max', email: null, plan: 'max' } });
    assert.equal(runtime.accounts().claude?.plan, 'max');
    assert.equal(shared.length, 1);
  });

  test('a plain chat with an AI tool starts on the model and effort the user picked, when the tool offers them', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    const current = (session: Session) => Object.fromEntries(((runtime.journal.getSession(session.id)?.runner?.options ?? []) as { category: string; current: string }[]).map((option) => [option.category, option.current]));
    const picked = value(await runtime.request('session.open', { agentName: 'Coder', cwd: world.dir, model: 'Fast', effort: 'high' }) as Outcome<Session>);
    assert.deepEqual([current(picked).model, current(picked).effort], ['fake-fast', 'high']);
    // Something the tool does not offer is left at the tool's own choice
    const other = value(await runtime.request('session.open', { agentName: 'Coder', cwd: world.dir, model: 'nope' }) as Outcome<Session>);
    assert.deepEqual([current(other).model, current(other).effort], ['fake-smart', 'medium']);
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

  test('a usage limit that has stopped work is one thing for the owner, for each AI tool: who stopped and when it starts again; never also a chat "with a problem"; Relay carries on when it starts again, and the owner can at once', async () => {
    // Two agents with nothing else to run on are cut off part-way; a third answers as usual
    const lead = await open('Lead');
    const coder = await open('Coder');
    const critic = await open('Critic');
    send(lead, script({ say: 'Rate limit exceeded.' }));
    send(coder, script({ say: 'You have reached your usage limit.' }));
    send(critic, script({ say: 'All done.' }));
    await Promise.all([lead, coder, critic].map((session) => runtime.sessions.settled(session.id)));
    // (as the AI tool says its limit: reached, and when it starts again)
    const resetsAt = world.time + 30 * 60_000;
    runtime.usage.note('generic', [{ label: 'Five-hour limit', usedPercent: 100, resetsAt }, { label: 'Weekly limit', usedPercent: 40, resetsAt: world.time + 5 * 24 * 60 * 60_000 }], { full: true });
    const board = async () => value((await runtime.request('dashboard.get', {})) as Outcome<Dashboard>);
    const stopped = await board();
    assert.deepEqual(stopped.limits, [{ runnerKind: 'generic', tool: 'generic', agents: ['Lead', 'Coder'], sessions: [lead.id, coder.id], resetsAt }]);
    // One need, of its own kind: not a card per chat, and neither chat is also listed as cut off or having a problem
    assert.deepEqual(needsOf(undefined, stopped).map((need) => [need.key, need.about, need.why, needKindOf(need)]), [['limit:generic', 'limit', 'limit', 'limit']]);
    assert.deepEqual(stopped.needsYou, []);
    // Nothing is carried on while the limit is still reached
    await runtime.carryOnWhenLimitsReset();
    assert.deepEqual(runtime.journal.listTurns(lead.id).map((turn) => turn.source), ['user']);
    // The owner writes to one of them: that chat is no longer waiting on the limit
    send(coder, script({ say: 'Carrying on.' }));
    await runtime.sessions.settled(coder.id);
    assert.deepEqual((await board()).limits?.map((limit) => [limit.agents, limit.sessions]), [[['Lead'], [lead.id]]]);
    // The limit starts again: Relay carries the other on by itself, in the same chat, told what happened
    world.time = resetsAt + 1000;
    await runtime.carryOnWhenLimitsReset();
    await runtime.sessions.settled(lead.id);
    const turns = runtime.journal.listTurns(lead.id);
    assert.deepEqual(turns.map((turn) => [turn.source, turn.state]), [['user', 'ended'], ['system', 'ended']]);
    assert.equal(runtime.journal.listTurnItems(turns[1].id).find((item) => item.kind === 'user_message')?.payload.text, 'Your last reply was cut short because the AI tool had no allowance left. It has allowance again now. Carry on from where you stopped; do not start again.');
    assert.deepEqual((await board()).limits, []);
    assert.deepEqual(needsOf(undefined, await board()), []);
    // Cut off again, on a tool that does not say when it starts again: no time is given, and the owner carries on from the card
    send(lead, script({ say: 'Usage limit reached.' }));
    await runtime.sessions.settled(lead.id);
    assert.deepEqual((await board()).limits?.map((limit) => [limit.agents, limit.resetsAt]), [[['Lead'], null]]);
    await runtime.carryOnWhenLimitsReset();
    assert.equal(runtime.journal.listTurns(lead.id).length, 3, 'not carried on by itself: nothing says its usage is back');
    assert.deepEqual(value((await runtime.request('usage.carryOn', { runnerKind: 'generic' })) as Outcome<{ carriedOn: number }>), { carriedOn: 1 });
    await runtime.sessions.settled(lead.id);
    assert.equal(runtime.journal.listTurns(lead.id).length, 4);
    assert.deepEqual((await board()).limits, []);
  });

  test('a reply cut off by a usage limit carries on by itself on the agent\'s next option, in its fallback list\'s order: another model of the same tool in the same conversation; said in one line', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    world.nextRouteFor = (session) => (session.agentName === 'Coder' ? { runner: 'Tool', runnerKind: 'generic', model: 'Fast', sameTool: true, why: 'w', tag: 't' } : session.agentName === 'Lead' ? undefined : { runner: 'Tool', runnerKind: 'generic', model: 'Fast', sameTool: true, room: false, why: 'w', tag: 't' });
    const coder = await open('Coder');
    const model = (session: Session) => ((runtime.journal.getSession(session.id)?.runner?.options ?? []) as { category: string; current: string }[]).find((option) => option.category === 'model')?.current;
    assert.equal(model(coder), 'fake-smart');
    send(coder, script({ say: 'You have reached your usage limit.', model: 'fake-smart' }, { say: 'Done on the fast one.', notModel: 'fake-smart' }));
    await runtime.sessions.settled(coder.id);
    // The chat moved to the next model, kept its conversation, was told to carry on, and did
    assert.equal(model(coder), 'fake-fast');
    const turns = runtime.journal.listTurns(coder.id);
    assert.deepEqual(turns.map((turn) => [turn.source, turn.state]), [['user', 'ended'], ['system', 'ended']]);
    assert.match(String(runtime.journal.listTurnItems(turns[1].id).find((item) => item.kind === 'user_message')?.payload.text), /^Your last reply was cut off because the AI tool ran out of usage on the model you were on\. You are now on another model\. Carry on from where you stopped; do not start again\. What you were asked:/);
    assert.equal(items(coder).filter((item) => item.kind === 'assistant_message').at(-1)?.payload.text, 'Done on the fast one.');
    assert.deepEqual(items(coder).filter((item) => item.kind === 'notice').map((item) => [item.payload.noticeKind, item.payload.text, item.payload.moved]), [['usage_limit', 'Smart ran out · Coder carries on on Fast in this chat.', true]]);
    assert.equal(world.events('turn.retried_after_limit').length, 1);
    // Further replies stay there; its record says where it runs now
    assert.equal((runtime.journal.getSession(coder.id)?.runner?.route as { model?: string } | undefined)?.model, 'Fast');
    // Nothing has room: the one line says so, with when it starts again and where to pick another; the chat is marked for Needs you
    const critic = await open('Critic');
    send(critic, script({ say: "You've hit your Fable limit · resets Dec 4 at 5pm (Europe/London)." }));
    await runtime.sessions.settled(critic.id);
    assert.deepEqual([runtime.journal.listTurns(critic.id).length, model(critic)], [1, 'fake-smart']);
    assert.deepEqual(items(critic).filter((item) => item.kind === 'notice').map((item) => item.payload.text), ['Every option for Critic is out of usage until Dec 4 at 5pm. Pick another model below, or add one to its tier in the model tiers (Global Settings).']);
    assert.equal((runtime.journal.getSession(critic.id)?.runner?.limited as { turnId?: string } | undefined)?.turnId, runtime.journal.listTurns(critic.id)[0].id);
    // No other option at all
    const lead = await open('Lead');
    send(lead, script({ say: 'Rate limit exceeded.' }));
    await runtime.sessions.settled(lead.id);
    assert.match(String(items(lead).find((item) => item.payload.noticeKind === 'usage_limit')?.payload.text), /^Smart is out of usage, and Lead has nothing else set to run on\. Pick another model below, or add one to its tier in the model tiers \(Global Settings\)\.$/);
    // An ordinary reply changes nothing
    const other = await open('Docs');
    send(other, script({ say: 'All done.' }));
    await runtime.sessions.settled(other.id);
    assert.deepEqual(items(other).filter((item) => item.kind === 'notice'), []);
  });

  test('the fallback list is the order: cut off with [another tool, a model of the same tool], the same chat carries on on the other tool, from a note Relay writes from its records, and the cut-off message is answered', async () => {
    world.fakeArgs = ['--options'];
    // Lead's list: Antigravity · gemini-4-neon first, then Claude Code · opus (both the scripted runner here)
    const order = [
      { runner: 'Antigravity', runnerKind: 'antigravity', model: 'fake-fast' },
      { runner: 'Claude Code', runnerKind: 'generic', model: 'opus' },
    ];
    const asked: { tried: number }[] = [];
    world.nextRouteFor = (_session, tried = []) => {
      asked.push({ tried: tried.length });
      const next = order.find((route) => !tried.some((done) => done.runner === route.runner && done.model === route.model));
      return next && { ...next, sameTool: next.runnerKind === 'generic', room: true, from: { runner: 'Claude Code', model: 'fable' }, why: 'w', tag: 't' };
    };
    const lead = await open('Lead');
    await new Promise<void>((resolve) => {
      send(lead, script({ say: 'We ship v1 on port 8080.' }));
      void runtime.sessions.settled(lead.id).then(resolve);
    });
    const old = runtime.journal.getSession(lead.id)?.runnerSessionId;
    send(lead, script({ fail: "You've hit your Fable limit · resets Dec 4 at 5pm (Europe/London).", model: 'fake-smart' }, { echoPrompt: true, notModel: 'fake-smart' }));
    await runtime.sessions.settled(lead.id);
    const now = runtime.journal.getSession(lead.id) as Session;
    // The same chat, on the other tool, in a new session of it
    assert.equal(now.id, lead.id);
    assert.equal(now.runnerKind, 'antigravity');
    assert.notEqual(now.runnerSessionId, old);
    assert.deepEqual([(now.runner?.route as { runner: string }).runner, (now.runner?.route as { model: string }).model], ['Antigravity', 'fake-fast']);
    // One line: what ran out, and where it carries on; the AI tool's own error is not said again
    const lines = items(lead).filter((item) => item.kind === 'notice' && !item.hidden);
    assert.deepEqual(lines.filter((item) => item.payload.noticeKind === 'usage_limit').map((item) => [item.payload.text, item.payload.moved]), [['Smart ran out · Lead carries on on Antigravity · fake-fast.', true]]);
    // Primed from Relay's records: the note holds the conversation, and was not written by the model that ran out
    const handover = now.runner?.handover as { note: string; from: string; by: string };
    assert.deepEqual([handover.from, handover.by], ['records', 'relay']);
    assert.ok(handover.note.includes('Lead: We ship v1 on port 8080.'));
    assert.ok(!items(lead).some((item) => item.payload.handover === true), 'the model that ran out was never asked for a note');
    // The cut-off message is sent again, and answered there: its first prompt carries the note, then the message
    const turns = runtime.journal.listTurns(lead.id);
    assert.deepEqual(turns.map((turn) => [turn.source, turn.state]), [['user', 'ended'], ['user', 'failed'], ['system', 'ended']]);
    const answer = String(items(lead).filter((item) => item.kind === 'assistant_message').at(-1)?.payload.text);
    assert.match(answer, /<hand-over-note>\nRelay wrote this note from its records of the chat/);
    assert.match(answer, /The last message in this chat was cut off before it was answered/);
    assert.ok(answer.indexOf('</fresh-start>') < answer.indexOf('The last message in this chat'));
    assert.equal(world.events('turn.moved_after_limit').length, 1);
    // Further replies stay on that option
    send(lead, script({ say: 'still here' }));
    await runtime.sessions.settled(lead.id);
    assert.equal(runtime.journal.getSession(lead.id)?.runnerKind, 'antigravity');
  });

  test('the picker shows the chat\'s live model; a pick applies at once, unblocks a chat a limit stopped, and is kept when its agent starts again', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    world.settings = { Coder: { model: 'fake-smart' } };
    const coder = await open('Coder');
    const model = () => ((runtime.journal.getSession(coder.id)?.runner?.options ?? []) as { category: string; current: string }[]).find((option) => option.category === 'model')?.current;
    send(coder, script({ say: 'Usage limit reached.' }));
    await runtime.sessions.settled(coder.id);
    assert.ok(runtime.journal.getSession(coder.id)?.runner?.limited, 'stopped by the limit, with nothing else set');
    // The owner picks another model: applied to the running chat, the limit no longer holds it, and its next message runs there
    value(await runtime.sessions.setOption(coder.id, 'model', 'fake-fast'));
    assert.equal(model(), 'fake-fast');
    assert.equal(runtime.journal.getSession(coder.id)?.runner?.limited, undefined);
    assert.deepEqual(runtime.journal.getSession(coder.id)?.runner?.chosen, { model: 'fake-fast' });
    send(coder, script({ say: 'on fast', model: 'fake-fast' }));
    await runtime.sessions.settled(coder.id);
    assert.equal(items(coder).filter((item) => item.kind === 'assistant_message').at(-1)?.payload.text, 'on fast');
    // Closed and started again: on the owner's pick, not the agent file's model
    value(await runtime.sessions.close(coder.id));
    value(await runtime.sessions.resume(coder.id));
    assert.equal(model(), 'fake-fast');
    // A chat that is not running keeps a pick for its next start
    value(await runtime.sessions.close(coder.id));
    value(await runtime.sessions.setOption(coder.id, 'model', 'fake-smart'));
    assert.equal(model(), 'fake-smart');
    value(await runtime.sessions.resume(coder.id));
    assert.equal(model(), 'fake-smart');
    // Moved to another AI tool in the picker: the same chat carries on there, from Relay's notes, said in one line
    const moved = await runtime.request('session.move', { sessionId: coder.id, runner: 'Antigravity', model: 'fake-fast' });
    assert.equal(moved.ok, true, moved.ok ? '' : moved.error.issues.join(' '));
    assert.equal((runtime.journal.getSession(coder.id)?.runner?.handover as { from: string }).from, 'records');
    assert.equal(items(coder).filter((item) => item.payload.noticeKind === 'fresh_start').at(-1)?.payload.text, "Coder carries on on Antigravity · fake-fast, from Relay's notes of this chat.");
    assert.equal(model(), 'fake-fast');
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

  test('a chat routed away from its agent\'s own model starts there, says why, and stays there when it is continued', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    world.settings = { Coder: { model: 'fake-smart', effort: 'high' } };
    const asked: unknown[] = [];
    world.routeFor = (agentName, need) => {
      asked.push([agentName, need.differFromSession]);
      return agentName === 'Coder' ? { runner: 'Other Tool', runnerKind: 'generic', model: 'fake-fast', why: 'Tool · fake-smart is at 97% of its usage (Weekly limit), so Coder runs on Other Tool · fake-fast here.', tag: 'fake-smart at 97% of its usage' } : undefined;
    };
    const coder = await open('Coder');
    const stored = () => runtime.journal.getSession(coder.id)?.runner as { route?: { runner: string; model: string; tag: string }; options: { category: string; current: string }[] };
    const current = () => Object.fromEntries(stored().options.map((option) => [option.category, option.current]));
    // The route's model, and the tool's own effort: the agent's "high" belongs to its own tool
    assert.deepEqual([stored().route?.runner, current().model, current().effort], ['Other Tool', 'fake-fast', 'medium']);
    assert.deepEqual(items(coder).map((item) => [item.payload.noticeKind, item.payload.text]), [['route', 'Tool · fake-smart is at 97% of its usage (Weekly limit), so Coder runs on Other Tool · fake-fast here.']]);
    // Its card says why in a few words
    const work = await runtime.request('session.work', { sessionId: coder.id });
    assert.deepEqual(work.ok && work.value.root.reasons, ['fake-fast · medium', 'fake-smart at 97% of its usage']);
    // Continued later: not asked again, and still where it started
    value(await runtime.sessions.close(coder.id));
    value(await runtime.sessions.resume(coder.id));
    assert.deepEqual([asked, stored().route?.runner, current().model], [[['Coder', undefined]], 'Other Tool', 'fake-fast']);
    // An agent that is not routed runs on what its file says
    const critic = await open('Critic');
    assert.equal(runtime.journal.getSession(critic.id)?.runner?.route, undefined);
  });

  test('a permission request for one of Relay\'s own tools is never a question for the owner: allowed at once, whatever the agent may do and however the tool is named', async () => {
    await world.shutdown();
    world = new TestWorld();
    world.permissions = 'auto';
    world.fakeArgs = ['--options', '--all-options'];
    world.settings = { Careful: { access: 'ask' }, Reviewer: { readOnly: true } };
    runtime = world.open();
    const shapes: { title: string; name?: string }[] = [{ title: 'relay: roadmap_status' }, { title: 'mcp__relay__roadmap_status' }, { title: 'Run mcp_relay_roadmap_status' }, { title: 'Roadmap Status', name: 'mcp__relay__roadmap_status' }];
    const cards = (session: Session) => items(session).filter((item) => item.kind === 'question');
    for (const agent of ['Coder', 'Careful', 'Reviewer']) {
      const session = await open(agent);
      for (const [n, shape] of shapes.entries()) {
        send(session, script({ permission: { id: `${agent}-${n}`, kind: 'other', ...shape } }, { say: ' ok' }));
        await runtime.sessions.settled(session.id);
        const card = cards(session).at(-1);
        assert.deepEqual([card?.payload.state, card?.payload.answer, card?.payload.automatic, card?.payload.relayTool], ['answered', 'allow', true, 'roadmap_status'], `${agent}: ${shape.title}`);
        assert.equal(items(session).at(-1)?.payload.text, 'permission: allow ok');
        assert.equal(runtime.journal.getSession(session.id)?.state, 'idle');
      }
      assert.equal(cards(session).length, shapes.length);
    }
    // Where the tool offers "for the rest of the chat", that is taken at every level, so it is not asked call after call
    const reviewer = await open('Reviewer');
    const offered = [{ optionId: 'once', name: 'Yes', kind: 'allow_once' }, { optionId: 'always', name: 'Yes, and don\'t ask again', kind: 'allow_always' }, { optionId: 'no', name: 'No', kind: 'reject_once' }];
    send(reviewer, script({ permission: { id: 'a', title: 'relay: roadmap_item', kind: 'other', options: offered } }, { say: ' ok' }));
    await runtime.sessions.settled(reviewer.id);
    assert.equal(cards(reviewer).at(-1)?.payload.answer, 'always');
    // (anything else a read-only agent asks is still allowed this once only)
    send(reviewer, script({ permission: { id: 'b', title: 'git diff', kind: 'execute', options: offered } }, { say: ' ok' }));
    await runtime.sessions.settled(reviewer.id);
    assert.deepEqual([cards(reviewer).at(-1)?.payload.answer, cards(reviewer).at(-1)?.payload.relayTool], ['once', undefined]);
    // Offered nothing that allows, it is withdrawn: still no card for the owner
    send(reviewer, script({ permission: { id: 'c', title: 'relay: roadmap_status', kind: 'other', options: [{ optionId: 'no', name: 'No', kind: 'reject_once' }] } }, { say: ' ok' }));
    await runtime.sessions.settled(reviewer.id);
    assert.deepEqual([cards(reviewer).at(-1)?.payload.state, cards(reviewer).at(-1)?.payload.automatic, cards(reviewer).at(-1)?.payload.refused], ['answered', true, 'no_way_to_allow']);
    assert.equal(items(reviewer).at(-1)?.payload.text, 'permission: cancelled ok');
    // Nothing was asked of the owner, by any of them
    assert.equal(world.events('question.asked').length, 0);
    assert.equal(world.events('question.allowed').filter((event) => event.reason === 'relay_tool').length, shapes.length * 3 + 1);
  });

  test('with automatic permissions, agents get on with it: automatic mode, requests allowed at once and recorded, nothing waits on the user', async () => {
    await world.shutdown();
    world = new TestWorld();
    world.permissions = 'auto';
    world.fakeArgs = ['--options', '--all-options'];
    world.settings = { Careful: { access: 'ask' } };
    runtime = world.open();
    const coder = await open('Coder');
    const modeOf = (session: Session) => ((runtime.journal.getSession(session.id)?.runner?.options ?? []) as { category: string; current: string }[]).find((option) => option.category === 'permission_mode')?.current;
    assert.equal(modeOf(coder), 'auto');
    // An agent set to ask is put in the mode that asks, and its requests reach the user
    const careful = await open('Careful');
    assert.equal(modeOf(careful), 'default');
    send(careful, script({ permission: { id: 'c', title: 'Edit a.ts', kind: 'edit' } }, { say: ' done' }));
    await waitFor('the card', () => items(careful).some((item) => item.kind === 'question' && item.payload.state === 'open'));
    assert.equal(runtime.journal.getSession(careful.id)?.state, 'needs_user');
    value(runtime.sessions.answer(careful.id, items(careful).find((item) => item.kind === 'question')?.itemId as string, { optionId: 'allow' }));
    await runtime.sessions.settled(careful.id);
    const asked = world.events('question.asked').length;
    assert.equal(asked, 1);
    // A tool that changes a file without asking (as real ones do): Relay asks instead, after the reply
    const repo = path.join(world.dir, 'asks');
    fs.mkdirSync(repo);
    for (const args of [['init', '-q'], ['config', 'user.email', 't@localhost'], ['config', 'user.name', 'T']]) {
      execFileSync('git', args, { cwd: repo });
    }
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'start'], { cwd: repo });
    const quiet = value(await runtime.sessions.open({ agentName: 'Careful', runnerKind: 'generic', cwd: repo }));
    const review = () => items(quiet).filter((item) => item.kind === 'question' && item.payload.changeReview).at(-1);
    send(quiet, script({ write: { path: 'a.txt', text: 'changed\n' } }, { say: 'done' }));
    await runtime.sessions.settled(quiet.id);
    assert.deepEqual([review()?.payload.title, review()?.payload.state, runtime.journal.getSession(quiet.id)?.state], ['Careful changed 1 file without asking: a.txt. Keep the change?', 'open', 'needs_user']);
    // Typing in the chat does not wave it through: only its own buttons settle it
    send(quiet, script({ say: 'ok' }));
    await runtime.sessions.settled(quiet.id);
    assert.equal(review()?.payload.state, 'open');
    // Undo puts the file back and tells the agent
    value(runtime.sessions.answer(quiet.id, review()?.itemId as string, { optionId: 'undo' }));
    await waitFor('the file to be put back', () => fs.existsSync(path.join(repo, 'a.txt')) && fs.readFileSync(path.join(repo, 'a.txt'), 'utf8') === 'original\n');
    await waitFor('the agent to be told', () => items(quiet).some((item) => item.kind === 'user_message' && String(item.payload.text).startsWith('The user undid the changes you made to: a.txt.')));
    await runtime.sessions.settled(quiet.id);
    // Keep makes the change the chat's new starting point: nothing is left to review
    send(quiet, script({ write: { path: 'a.txt', text: 'changed again\n' } }, { say: 'done' }));
    await runtime.sessions.settled(quiet.id);
    value(runtime.sessions.answer(quiet.id, review()?.itemId as string, { optionId: 'keep' }));
    await waitFor('nothing left to review', () => runtime.journal.getSession(quiet.id)?.state === 'idle');
    // (Keep moves the chat's starting point after the card is answered, file by file: asked until it has, not after a pause)
    let pending = await runtime.request('session.changes', { sessionId: quiet.id });
    for (const deadline = Date.now() + 20000; pending.ok && pending.value.files.length && Date.now() < deadline; ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      pending = await runtime.request('session.changes', { sessionId: quiet.id });
    }
    assert.deepEqual(pending.ok && pending.value.files, []);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'changed again\n');

    send(coder, script({ permission: { id: 'e', title: 'Edit a.ts' } }, { say: ' carried on' }));
    await runtime.sessions.settled(coder.id);
    const card = items(coder).find((item) => item.kind === 'question');
    assert.deepEqual([card?.payload.state, card?.payload.answer, card?.payload.automatic], ['answered', 'allow', true]);
    assert.equal(items(coder).at(-1)?.payload.text, 'permission: allow carried on');
    // (nothing more was asked than the one card of the agent that is set to ask)
    assert.equal(world.events('question.asked').length, 1);
    assert.deepEqual(world.events('question.allowed'), [{ sessionId: coder.id, questionId: card?.itemId as string, reason: 'automatic' }]);
    // A project's own commands are not asked about either
    assert.equal(runtime.consents.allowed('check:anything'), true);
  });

  test('a read-only agent: never the planning mode, edits refused at once, everything else let through, and any change it makes is flagged', async () => {
    const repo = path.join(world.dir, 'ws');
    fs.mkdirSync(repo);
    for (const args of [['init', '-q'], ['config', 'user.email', 't@localhost'], ['config', 'user.name', 'T']]) {
      execFileSync('git', args, { cwd: repo });
    }
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'start'], { cwd: repo });
    world.fakeArgs = ['--options', '--all-options'];
    world.settings = { Reviewer: { readOnly: true } };
    const reviewer = value(await runtime.sessions.open({ agentName: 'Reviewer', runnerKind: 'generic', cwd: repo }));
    // It is put in the mode that asks before acting, never in the planning mode, where
    // an agent writes a plan and waits for approval instead of doing what it was asked
    assert.equal(((runtime.journal.getSession(reviewer.id)?.runner?.options ?? []) as { category: string; current: string }[]).find((option) => option.category === 'permission_mode')?.current, 'default');
    assert.equal(runtime.journal.getSession(reviewer.id)?.runner?.readOnly, true);

    // Asking permission gets a refusal without the user being involved
    send(reviewer, script({ permission: { id: 'w', title: 'Edit a.txt' } }, { say: ' then looked only' }));
    await runtime.sessions.settled(reviewer.id);
    const card = items(reviewer).find((item) => item.kind === 'question');
    assert.deepEqual([card?.payload.state, card?.payload.answer, card?.payload.refused], ['answered', 'reject', 'read_only']);
    assert.equal(items(reviewer).at(-1)?.payload.text, 'permission: reject then looked only');
    assert.equal(world.events('question.asked').length, 0);
    assert.equal(items(reviewer).some((item) => item.payload.noticeKind === 'read_only_broken'), false);
    // Running a command, reading, or reporting back is let through without the user, and recorded
    for (const [id, title, kind] of [['x', 'git diff', 'execute'], ['r', 'report_done', 'other'], ['s', 'Search the code', undefined]] as const) {
      send(reviewer, script({ permission: { id, title, ...(kind ? { kind } : {}) } }, { say: ' ok' }));
      await runtime.sessions.settled(reviewer.id);
      const allowed = items(reviewer).filter((item) => item.kind === 'question').at(-1);
      assert.deepEqual([allowed?.payload.title, allowed?.payload.answer, allowed?.payload.automatic, allowed?.payload.refused], [title, 'allow', true, undefined]);
    }
    // An edit is refused whether the tool says its kind or only its title does
    send(reviewer, script({ permission: { id: 'k', title: 'Change the file', kind: 'edit' } }, { say: ' ok' }));
    await runtime.sessions.settled(reviewer.id);
    assert.equal(items(reviewer).filter((item) => item.kind === 'question').at(-1)?.payload.refused, 'read_only');
    assert.equal(world.events('question.asked').length, 0);

    // A runner that writes anyway (as real ones can) is caught by the files themselves
    const turn = send(reviewer, script({ write: { path: 'a.txt', text: 'changed by a reviewer\n' } }, { say: 'reviewed' }));
    await runtime.sessions.settled(reviewer.id);
    const flagged = items(reviewer).filter((item) => item.turnId === turn.id && (item.kind === 'notice' || item.kind === 'edits'));
    assert.deepEqual(
      flagged.map((item) => [item.kind, item.payload.noticeKind ?? null, item.payload.readOnlyBroken ?? null, item.payload.files]),
      [
        ['edits', null, true, [{ path: 'a.txt', status: 'modified', added: 1, removed: 1 }]],
        ['notice', 'read_only_broken', null, ['a.txt']],
      ],
    );
    assert.deepEqual(world.warnings('session.read_only_broken'), [{ sessionId: reviewer.id, turnId: turn.id, files: 1 }]);
    // ... and the change can be undone like any other
    const undone = await runtime.request('session.undo', { sessionId: reviewer.id, path: 'a.txt' });
    assert.equal(undone.ok, true);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'original\n');
  });

  test('a Reviewer set to read only while its chat is open has its next write refused, and its tool put in the mode that fits', async () => {
    world.fakeArgs = ['--options', '--all-options'];
    world.settings = { Reviewer: { access: 'auto' } };
    const reviewer = value(await runtime.sessions.open({ agentName: 'Reviewer', runnerKind: 'generic', cwd: world.dir }));
    send(reviewer, script({ permission: { id: 'w1', title: 'Edit a.txt', kind: 'edit' } }, { say: ' ok' }));
    await runtime.sessions.settled(reviewer.id);
    assert.equal(items(reviewer).filter((item) => item.kind === 'question').at(-1)?.payload.answer, 'allow');
    // The owner sets Reviewer to read only in Settings; the chat stays open
    world.settings = { Reviewer: { readOnly: true } };
    send(reviewer, script({ permission: { id: 'w2', title: 'Edit a.txt', kind: 'edit' } }, { say: ' ok' }));
    await runtime.sessions.settled(reviewer.id);
    const card = items(reviewer).filter((item) => item.kind === 'question').at(-1);
    assert.deepEqual([card?.payload.answer, card?.payload.refused], ['reject', 'read_only']);
    const runner = runtime.journal.getSession(reviewer.id)?.runner;
    assert.deepEqual([runner?.access, runner?.readOnly], ['read', true]);
    assert.equal(((runner?.options ?? []) as { category: string; current: string }[]).find((option) => option.category === 'permission_mode')?.current, 'default');
  });

  test('Relay\'s "ask first" and "chats done after" settings reach an engine already running, with no restart', async () => {
    world.permissions = 'ask';
    const session = await open();
    send(session, script({ permission: { id: 'p1', title: 'Edit a.txt', kind: 'edit' } }, { say: ' ok' }));
    await waitFor('the card', () => state(session) === 'needs_user');
    value(runtime.sessions.answer(session.id, items(session).find((item) => item.kind === 'question')!.itemId, { optionId: 'allow' }));
    await runtime.sessions.settled(session.id);
    world.permissions = 'auto';
    send(session, script({ permission: { id: 'p2', title: 'Edit a.txt', kind: 'edit' } }, { say: ' ok' }));
    await runtime.sessions.settled(session.id);
    const cards = items(session).filter((item) => item.kind === 'question');
    assert.deepEqual([cards.length, cards.at(-1)?.payload.answer, cards.at(-1)?.payload.automatic], [2, 'allow', true]);
    // A chat left untouched counts as done once the owner shortens the setting
    const yours = async () => ((await runtime.request('dashboard.get', {})) as { ok: true; value: { yourTurn: { sessionId: string }[] } }).value.yourTurn.map((work) => work.sessionId);
    world.time += 10 * 24 * 60 * 60 * 1000;
    assert.deepEqual(await yours(), [session.id]);
    world.chatsDoneAfterMs = 3 * 24 * 60 * 60 * 1000;
    assert.deepEqual(await yours(), []);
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

  test('concurrent commit/merge on main during a worktree turn is never copied into the worktree or reverted onto main', async () => {
    const repo = path.join(world.dir, 'repo-merge');
    fs.mkdirSync(repo);
    const runGit = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    runGit('init', '-q');
    runGit('config', 'user.email', 't@localhost');
    runGit('config', 'user.name', 'T');
    fs.writeFileSync(path.join(repo, 'merged.txt'), 'before merge\n');
    fs.writeFileSync(path.join(repo, 'removed.txt'), 'to remove\n');
    runGit('add', '-A');
    runGit('commit', '-q', '-m', 'start');

    const wt = value(await runtime.worktrees!.create({ folder: repo, label: 'worker' }));
    world.permissions = 'ask';
    const session = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: wt.path, worktreeId: wt.id }));

    const addedOnMain = path.join(repo, 'added-on-main.txt');
    const mergedOnMain = path.join(repo, 'merged.txt');
    const removedOnMain = path.join(repo, 'removed.txt');
    send(
      session,
      script(
        { permission: { id: 'p1', title: 'Pause mid-turn', kind: 'read' } },
        { tool: { id: 't1', title: `Read ${addedOnMain} ${mergedOnMain} ${removedOnMain}`, kind: 'read' } },
        { write: { path: 'in-copy.txt', text: 'worktree change\n' } },
        { say: 'done' },
      ),
    );
    await waitFor('mid-turn pause', () => state(session) === 'needs_user');

    // Simulate another slice merging onto main while this worktree turn is in flight.
    fs.writeFileSync(addedOnMain, 'added by merge\n');
    fs.writeFileSync(mergedOnMain, 'updated by merge\n');
    runGit('rm', '-q', 'removed.txt');
    runGit('add', 'added-on-main.txt', 'merged.txt');
    runGit('commit', '-q', '-m', 'concurrent merge');

    const question = items(session).find((item) => item.kind === 'question')!;
    value(runtime.sessions.answer(session.id, question.itemId, { optionId: 'allow' }));
    await runtime.sessions.settled(session.id);

    assert.equal(fs.readFileSync(addedOnMain, 'utf8'), 'added by merge\n');
    assert.equal(fs.readFileSync(mergedOnMain, 'utf8'), 'updated by merge\n');
    assert.equal(fs.existsSync(removedOnMain), false);
    assert.equal(runGit('status', '--porcelain').trim(), '');

    assert.equal(fs.existsSync(path.join(wt.path, 'added-on-main.txt')), false);
    assert.equal(fs.readFileSync(path.join(wt.path, 'merged.txt'), 'utf8'), 'before merge\n');
    assert.equal(fs.readFileSync(path.join(wt.path, 'in-copy.txt'), 'utf8'), 'worktree change\n');

    assert.equal(items(session).some((item) => item.payload.noticeKind === 'outside_copy'), false);
    assert.equal(world.warnings('session.wrote_outside_copy').length, 0);
  });

  test('when main advances during a worktree turn and the agent writes directly in the project folder, only dirty writes are moved and restored to current HEAD', async () => {
    const repo = path.join(world.dir, 'repo-mixed');
    fs.mkdirSync(repo);
    const runGit = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    runGit('init', '-q');
    runGit('config', 'user.email', 't@localhost');
    runGit('config', 'user.name', 'T');
    fs.writeFileSync(path.join(repo, 'clean-merged.txt'), 'before merge\n');
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'before merge\n');
    runGit('add', '-A');
    runGit('commit', '-q', '-m', 'start');

    const wt = value(await runtime.worktrees!.create({ folder: repo, label: 'worker' }));
    world.permissions = 'ask';
    const session = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: wt.path, worktreeId: wt.id }));

    const cleanMerged = path.join(repo, 'clean-merged.txt');
    const shared = path.join(repo, 'shared.txt');
    const outside = path.join(repo, 'agent-outside.txt');
    const turn = send(
      session,
      script(
        { permission: { id: 'p1', title: 'Pause mid-turn', kind: 'read' } },
        { tool: { id: 't1', title: `Touch ${cleanMerged} ${shared} ${outside}`, kind: 'edit' } },
        { write: { path: shared, text: 'agent dirty write\n' } },
        { write: { path: outside, text: 'new outside file\n' } },
        { say: 'done' },
      ),
    );
    await waitFor('mid-turn pause', () => state(session) === 'needs_user');

    // Concurrent merge on main updates both clean-merged.txt and shared.txt before the agent finishes.
    fs.writeFileSync(cleanMerged, 'merged v2\n');
    fs.writeFileSync(shared, 'merged shared v2\n');
    runGit('add', 'clean-merged.txt', 'shared.txt');
    runGit('commit', '-q', '-m', 'concurrent merge');

    const question = items(session).find((item) => item.kind === 'question')!;
    value(runtime.sessions.answer(session.id, question.itemId, { optionId: 'allow' }));
    await runtime.sessions.settled(session.id);

    // Committed merge changes are preserved on main (never reverted to the pre-merge snapshot).
    assert.equal(fs.readFileSync(cleanMerged, 'utf8'), 'merged v2\n');
    assert.equal(fs.readFileSync(shared, 'utf8'), 'merged shared v2\n');
    assert.equal(fs.existsSync(outside), false);
    assert.equal(runGit('status', '--porcelain').trim(), '');

    // Only genuine dirty outside writes were moved into the agent's worktree.
    assert.equal(fs.readFileSync(path.join(wt.path, 'clean-merged.txt'), 'utf8'), 'before merge\n');
    assert.equal(fs.readFileSync(path.join(wt.path, 'shared.txt'), 'utf8'), 'agent dirty write\n');
    assert.equal(fs.readFileSync(path.join(wt.path, 'agent-outside.txt'), 'utf8'), 'new outside file\n');

    const notices = items(session).filter((item) => item.turnId === turn.id && item.payload.noticeKind === 'outside_copy');
    assert.deepEqual(notices.map((item) => item.payload.files), [['agent-outside.txt', 'shared.txt']]);
    assert.deepEqual(world.warnings('session.wrote_outside_copy'), [{ sessionId: session.id, turnId: turn.id, files: 2 }]);
  });

  test('if git status fails in keepToCopy, the guard fails closed without copying or reverting merged files to a stale snapshot', async () => {
    const repo = path.join(world.dir, 'repo-status-fail');
    fs.mkdirSync(repo);
    const runGit = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    runGit('init', '-q');
    runGit('config', 'user.email', 't@localhost');
    runGit('config', 'user.name', 'T');
    fs.writeFileSync(path.join(repo, 'merged.txt'), 'before merge\n');
    runGit('add', '-A');
    runGit('commit', '-q', '-m', 'start');

    const wt = value(await runtime.worktrees!.create({ folder: repo, label: 'worker' }));
    const failingGit: GitRunner = {
      run: async (cwd, args, options) => {
        if (args[0] === 'status') {
          return { code: 128, stdout: '', stderr: 'simulated git status failure' };
        }
        return defaultGit.run(cwd, args, options);
      },
    };

    let releaseTurn!: () => void;
    let turnStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      turnStarted = resolve;
    });
    const releasePromise = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });

    const manager = new SessionManager({
      journal: runtime.journal,
      changes: runtime.changes,
      git: failingGit,
      registry: runtime.processes,
      clock: world.clock,
      log: world.log,
      projectOf: () => repo,
      adapterFor: (_session, sink): RunnerAdapter => ({
        open: async () => ({
          runnerSessionId: 'stub-1',
          resumed: false,
          capabilities: { resume: true, load: false, close: true, images: false },
          options: [],
        }),
        sendTurn: async () => {
          turnStarted();
          await releasePromise;
          sink.item({
            itemId: 'tool-1',
            kind: 'tool_call',
            payload: { callId: 'tool-1', title: `Read ${path.join(repo, 'merged.txt')}`, toolKind: 'read', state: 'completed' },
          });
          return { state: 'ended', stopReason: 'end_turn' };
        },
        stopTurn: async () => undefined,
        answerQuestion: () => false,
        setOption: async () => [],
        close: async () => undefined,
        exited: new Promise<void>(() => undefined),
      }),
    });

    try {
      const session = value(await manager.open({ agentName: 'Coder', runnerKind: 'generic', cwd: wt.path, worktreeId: wt.id }));
      const turn = value(manager.send(session.id, { source: 'user', text: 'check' }));
      await startedPromise;

      // Concurrent commit on main advances merged.txt while the turn is in flight.
      fs.writeFileSync(path.join(repo, 'merged.txt'), 'updated by merge\n');
      runGit('add', 'merged.txt');
      runGit('commit', '-q', '-m', 'concurrent merge');

      releaseTurn();
      await manager.settled(session.id);

      assert.equal(fs.readFileSync(path.join(repo, 'merged.txt'), 'utf8'), 'updated by merge\n');
      assert.equal(runGit('status', '--porcelain').trim(), '');
      assert.equal(fs.readFileSync(path.join(wt.path, 'merged.txt'), 'utf8'), 'before merge\n');
      assert.equal(runtime.journal.listItems(session.id).some((item) => item.payload.noticeKind === 'outside_copy'), false);
      assert.deepEqual(world.warnings('session.outside_copy_check_failed'), [{ sessionId: session.id, turnId: turn.id }]);
      assert.equal(world.warnings('session.wrote_outside_copy').length, 0);
    } finally {
      await manager.closeAll();
    }
  });
});

suite('Token spend recorded as each reply settles', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  setup(() => {
    world = new TestWorld();
    runtime = world.open();
  });
  teardown(() => world.shutdown());

  /** A manager on a stub runner: each turn runs `reply` with the sink, and ends with what it returns. */
  const managerWith = (reply: (sink: SessionSink, turn: number) => Partial<TurnEnd> | void, extra: { antigravityDir?: string; runnerSessionId?: string } = {}) => {
    let turns = 0;
    return new SessionManager({
      journal: runtime.journal,
      registry: runtime.processes,
      clock: world.clock,
      log: world.log,
      antigravityDir: extra.antigravityDir,
      adapterFor: (_session, sink): RunnerAdapter => ({
        open: async () => ({ runnerSessionId: extra.runnerSessionId ?? 'stub-1', resumed: false, capabilities: { resume: true, load: false, close: true, images: false }, options: [] }),
        sendTurn: async () => ({ state: 'ended', stopReason: 'end_turn', ...(reply(sink as SessionSink, ++turns) ?? {}) }) as TurnEnd,
        stopTurn: async () => undefined,
        answerQuestion: () => false,
        setOption: async () => [],
        close: async () => undefined,
        exited: new Promise<void>(() => undefined),
      }),
    });
  };
  const tokensOf = (turn: Turn) => {
    const now = runtime.journal.getTurn(turn.id) as Turn;
    return [now.inputTokens, now.cacheReadTokens, now.outputTokens];
  };

  test('the turns table carries nullable token columns from its own migration; a turn starts with none', () => {
    const columns = runtime['core'].all<{ name: string; type: string; notnull: number }>('PRAGMA table_info(turns)').filter((column) => column.name.endsWith('_tokens'));
    assert.deepEqual(columns.map((column) => [column.name, column.type, column.notnull]), [['input_tokens', 'INTEGER', 0], ['cache_read_tokens', 'INTEGER', 0], ['output_tokens', 'INTEGER', 0]]);
    const session = runtime.journal.createSession({ agentName: 'Coder', runnerKind: 'generic' });
    const turn = value(runtime.journal.createTurn({ sessionId: session.id, source: 'user' }));
    assert.deepEqual(tokensOf(turn), [null, null, null]);
  });

  test('ACP token counts reported during a reply, or with its end, are recorded once it settles; none reported leaves none', async () => {
    const manager = managerWith((sink, n) => {
      if (n === 1) {
        // (the newest report during a turn is the turn's so far)
        sink.tokens?.({ sessionUpdate: 'usage_update', used: 10, size: 100, usage: { inputTokens: 5, outputTokens: 1 } });
        sink.tokens?.({ sessionUpdate: 'usage_update', used: 20, size: 100, usage: { inputTokens: 120, cachedReadTokens: 4000, outputTokens: 30 } });
        return undefined;
      }
      if (n === 2) {
        // (reported both during the turn and with its end: the end's is the turn's own figure)
        sink.tokens?.({ sessionUpdate: 'usage_update', used: 30, size: 100, usage: { inputTokens: 999, outputTokens: 999 } });
        return { usage: { input_tokens: 7, cache_read_input_tokens: 70, output_tokens: 2 } };
      }
      return undefined;
    });
    try {
      const session = value(await manager.open({ agentName: 'Coder', runnerKind: 'generic', cwd: world.dir }));
      const first = value(manager.send(session.id, { source: 'user', text: 'one' }));
      await manager.settled(session.id);
      const second = value(manager.send(session.id, { source: 'user', text: 'two' }));
      await manager.settled(session.id);
      const third = value(manager.send(session.id, { source: 'user', text: 'three' }));
      await manager.settled(session.id);
      assert.deepEqual(tokensOf(first), [120, 4000, 30]);
      assert.deepEqual(tokensOf(second), [7, 70, 2]);
      assert.deepEqual(tokensOf(third), [null, null, null]);
    } finally {
      await manager.closeAll();
    }
  });

  test('an Antigravity reply is read from its conversation\'s transcript once: each turn counts only its own steps', async () => {
    const root = path.join(world.dir, 'antigravity-cli');
    const logs = path.join(root, 'brain', 'conv-1', '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const file = path.join(logs, 'transcript.jsonl');
    // (lines copied from a real agy 1.5.24 transcript.jsonl, 2026-12-04, with only `content` cut short; the second
    // reply's are the same shape, renumbered)
    const real = (index: number, type: 'USER_INPUT' | 'PLANNER_RESPONSE' | 'GENERIC', tokens?: [number, number, number]) =>
      JSON.stringify(
        type === 'USER_INPUT'
          ? { step_index: index, source: 'USER_EXPLICIT', type, status: 'DONE', created_at: '2026-12-04T17:36:50Z', content: '…', truncated_fields: [] }
          : type === 'GENERIC'
            ? { step_index: index, source: 'MODEL', type, status: 'DONE', created_at: '2026-12-04T17:36:56Z', content: '…', truncated_fields: [] }
            : { step_index: index, source: 'MODEL', type, status: 'DONE', created_at: '2026-12-04T17:36:51Z', model: 'gemini-4-carbon-low', input_tokens: tokens?.[0], cache_read_tokens: tokens?.[1], output_tokens: tokens?.[2], tool_calls: [] },
      ) + '\n';
    const manager = managerWith(
      (_sink, n) => {
        if (n === 1) {
          fs.writeFileSync(file, real(0, 'USER_INPUT') + real(1, 'PLANNER_RESPONSE', [21876, 0, 124]) + real(2, 'GENERIC') + real(3, 'GENERIC') + real(4, 'PLANNER_RESPONSE', [3639, 19827, 151]) + real(5, 'GENERIC'));
        } else if (n === 2) {
          fs.appendFileSync(file, real(6, 'USER_INPUT') + real(7, 'PLANNER_RESPONSE', [31440, 23420, 200]) + '{"step_index":8,"source":"MODEL","type":"PLANN');
        }
      },
      { antigravityDir: root, runnerSessionId: 'conv-1' },
    );
    try {
      const session = value(await manager.open({ agentName: 'Coder', runnerKind: 'antigravity', cwd: world.dir }));
      const first = value(manager.send(session.id, { source: 'user', text: 'one' }));
      await manager.settled(session.id);
      const second = value(manager.send(session.id, { source: 'user', text: 'two' }));
      await manager.settled(session.id);
      // (nothing new in the transcript: nothing recorded, and nothing counted twice)
      const third = value(manager.send(session.id, { source: 'user', text: 'three' }));
      await manager.settled(session.id);
      assert.deepEqual(tokensOf(first), [25515, 19827, 275]);
      assert.deepEqual(tokensOf(second), [31440, 23420, 200]);
      assert.deepEqual(tokensOf(third), [null, null, null]);
    } finally {
      await manager.closeAll();
    }
  });

  test('an Antigravity conversation with no transcript, or another AI tool, records nothing and says nothing', async () => {
    const manager = managerWith(() => undefined, { antigravityDir: path.join(world.dir, 'none'), runnerSessionId: 'conv-missing' });
    try {
      const session = value(await manager.open({ agentName: 'Coder', runnerKind: 'antigravity', cwd: world.dir }));
      const turn = value(manager.send(session.id, { source: 'user', text: 'one' }));
      await manager.settled(session.id);
      assert.deepEqual(tokensOf(turn), [null, null, null]);
      assert.equal(world.warnings('turn.tokens_unread').length, 0);
    } finally {
      await manager.closeAll();
    }
  });

  test('token counts are read from ACP usage shapes and an Antigravity transcript without double counting', () => {
    assert.deepEqual(tokensFromUsage({ inputTokens: 3, outputTokens: 2, cachedReadTokens: 1 }), { input: 3, cacheRead: 1, output: 2 });
    assert.deepEqual(tokensFromUsage({ usage: { input_tokens: 3, cache_read_tokens: 4 } }), { input: 3, cacheRead: 4, output: 0 });
    assert.equal(tokensFromUsage({ used: 1, size: 2 }), undefined);
    assert.equal(tokensFromUsage(null), undefined);
    const text = [
      { step_index: 0, type: 'USER_INPUT' },
      { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 10, cache_read_tokens: 0, output_tokens: 1 },
      { step_index: 2, type: 'USER_INPUT' },
      { step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 5, cache_read_tokens: 50, output_tokens: 2 },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n');
    // (first seen: only the steps after the owner's last message)
    assert.deepEqual(antigravityTurnTokens(text, undefined), { tokens: { input: 5, cacheRead: 50, output: 2 }, last: 3 });
    assert.deepEqual(antigravityTurnTokens(text, 0), { tokens: { input: 15, cacheRead: 50, output: 3 }, last: 3 });
    assert.deepEqual(antigravityTurnTokens(text, 3), { tokens: undefined, last: 3 });
  });
});

suite('Sessions: a read-only chat with nothing to run on', function () {
  this.timeout(30000);
  let world: TestWorld;
  teardown(() => world.shutdown());

  test('the stop line points the owner at the model tiers in Global Settings, not the Agents page', async () => {
    world = new TestWorld();
    world.permissions = 'auto';
    world.settings = { Lead: { access: 'read' } };
    world.routeFor = () => ({ runner: 'Antigravity', runnerKind: 'antigravity', model: 'gemini-4-neon', why: 'on Antigravity', tag: 'on Antigravity' });
    fs.writeFileSync(path.join(world.dir, 'antigravity-settings.json'), JSON.stringify({ model: 'Gemini 4 Neon (Medium)', toolPermission: 'always-proceed' }));
    const runtime = world.open();
    const stopLine = async () => {
      assert.equal((await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir })).ok, false);
      const failed = runtime.journal.listSessions().filter((session) => session.agentName === 'Lead' && session.state === 'failed').at(-1);
      return String(runtime.journal.listItems(failed?.id ?? '').find((item) => item.payload.noticeKind === 'runner_start_failed')?.payload.text);
    };
    // (no option that can be held)
    world.nextRouteFor = () => undefined;
    const none = await stopLine();
    assert.match(none, /^Lead only reads here, and Antigravity cannot be kept read-only: .* Add a Claude Code or Codex model to Lead's tier in the model tiers \(Global Settings\), and send your message again\.$/);
    // (the one that can be held is out of usage)
    world.nextRouteFor = () => ({ runner: 'Claude Code', runnerKind: 'generic', model: 'opus', why: '', tag: '', sameTool: false, room: false });
    const full = await stopLine();
    assert.match(full, /is at its usage limit\. Send your message again once it has room, or add another Claude Code or Codex model to Lead's tier in the model tiers \(Global Settings\)\.$/);
    for (const line of [none, full]) {
      assert.doesNotMatch(line, /Settings › Agents|If its usage runs out/);
    }
  });
});

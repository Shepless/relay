import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { lookCopyPath } from '../core/lookCopy';
import { useRecordsRoot } from '../records';
import { ScriptedCommands } from '../testing/harness';
import type { Session } from '../../shared/contracts/journal';
import type { PromptPart, RunnerAdapter, TurnEnd } from '../runners/RunnerAdapter';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { SessionManager } from './SessionManager';
import type { SessionManagerDeps } from './sessionTypes';

suite('A look-only chat starts in its own copy of the project', function () {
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

  /** A manager on a stub runner that records where it was opened, what it was sent and the order of it all. */
  const managerWith = (lookCopy: SessionManagerDeps['lookCopy'], options: { resumed?: boolean; preamble?: string } = {}) => {
    const events: string[] = [];
    const opened: { cwd: string; resume: boolean; env?: Record<string, string> }[] = [];
    const sent: PromptPart[][] = [];
    const manager = new SessionManager({
      journal: runtime.journal,
      registry: runtime.processes,
      clock: world.clock,
      log: world.log,
      lookCopy,
      preambleFor: options.preamble ? () => options.preamble : undefined,
      adapterFor: (): RunnerAdapter => ({
        open: async (input) => {
          events.push('open');
          opened.push({ cwd: input.cwd, resume: !!input.resume, env: input.env });
          return { runnerSessionId: 'stub', resumed: options.resumed === true, capabilities: { resume: true, load: false, close: true, images: false }, options: [] };
        },
        sendTurn: async (turn) => {
          events.push('send');
          sent.push(turn.parts);
          return { state: 'ended', stopReason: 'end_turn' } as TurnEnd;
        },
        stopTurn: async () => undefined,
        answerQuestion: () => false,
        setOption: async () => [],
        close: async () => undefined,
        exited: new Promise<void>(() => undefined),
      }),
    });
    return { manager, events, opened, sent };
  };
  const settled = async (manager: SessionManager, id: string) => {
    for (let i = 0; i < 400 && (runtime.journal.getSession(id)?.state === 'working' || runtime.journal.queuedTurns(id).length); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  };

  test('its tool opens in the copy while its recorded folder stays the project; refresh runs before each reply; a false one restarts the tool first', async () => {
    const copy = path.join(world.dir, 'copy');
    fs.mkdirSync(copy);
    const results = [true, false, true];
    const { manager, events, opened } = managerWith({
      ready: async () => copy,
      refresh: async () => {
        events.push('refresh');
        return results.shift() ?? true;
      },
    });
    const session = value(await manager.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    assert.equal(opened[0].cwd, copy);
    assert.deepEqual(opened[0].env, { TMPDIR: `${copy}.scratch`, TMP: `${copy}.scratch`, TEMP: `${copy}.scratch` });
    assert.equal(runtime.journal.getSession(session.id)?.cwd, world.dir);
    value(manager.send(session.id, { source: 'user', text: 'one' }));
    await settled(manager, session.id);
    assert.deepEqual(events, ['open', 'refresh', 'send']);
    value(manager.send(session.id, { source: 'user', text: 'two' }));
    await settled(manager, session.id);
    // (false: the tool is opened again, in the copy, and only then is the reply sent)
    assert.deepEqual(events.slice(3), ['refresh', 'open', 'refresh', 'send']);
    assert.deepEqual(opened.map((open) => open.cwd), [copy, copy]);
    await manager.closeAll();
  });

  test('a throw from refresh fails that reply with a notice, restarts nothing and does not loop', async () => {
    const copy = path.join(world.dir, 'copy');
    fs.mkdirSync(copy);
    let refreshes = 0;
    const { manager, events } = managerWith({
      ready: async () => copy,
      refresh: async () => {
        refreshes++;
        throw new Error('index.lock exists');
      },
    });
    const session = value(await manager.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    value(manager.send(session.id, { source: 'user', text: 'one' }));
    await settled(manager, session.id);
    assert.equal(refreshes, 1);
    assert.deepEqual(events, ['open']);
    const notice = runtime.journal.listItems(session.id).find((item) => item.payload.noticeKind === 'runner_start_failed');
    assert.match(String(notice?.payload.text), /index.lock exists/);
    assert.equal(runtime.journal.getSession(session.id)?.state, 'idle');
    await manager.closeAll();
  });

  test('a throw from ready shows the start-failed notice and opens nothing', async () => {
    const { manager, opened } = managerWith({
      ready: async () => {
        throw new Error('no copy today');
      },
      refresh: async () => true,
    });
    const refused = await manager.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir });
    assert.equal(refused.ok, false);
    const session = runtime.journal.listSessions()[0] as Session;
    assert.equal(opened.length, 0);
    const notice = runtime.journal.listItems(session.id).find((item) => item.payload.noticeKind === 'runner_start_failed');
    assert.match(String(notice?.payload.text), /no copy today/);
    assert.equal(runtime.journal.getSession(session.id)?.state, 'failed');
  });

  test('a chat with no copy starts where it does today; so does one of Relay\'s own', async () => {
    const asked: string[] = [];
    const none = managerWith({ ready: async () => undefined, refresh: async () => (asked.push('refresh'), true) });
    const chat = value(await none.manager.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    assert.equal(none.opened[0].cwd, world.dir);
    assert.equal(none.opened[0].env, undefined);
    assert.ok(chat.id);
    const own = managerWith({ ready: async () => (asked.push('ready'), path.join(world.dir, 'copy')), refresh: async () => true });
    value(await own.manager.open({ agentName: 'Usage', runnerKind: 'generic', cwd: world.dir, internal: true }));
    assert.equal(own.opened[0].cwd, world.dir);
    assert.deepEqual(asked, []);
    const bare = managerWith(undefined);
    value(await bare.manager.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));
    assert.equal(bare.opened[0].cwd, world.dir);
    await Promise.all([none.manager.closeAll(), own.manager.closeAll(), bare.manager.closeAll()]);
  });

  test('a chat that has talked and cannot be resumed in the new folder starts from Relay\'s notes, and is told it works in a copy', async () => {
    const copy = path.join(world.dir, 'copy');
    fs.mkdirSync(copy);
    const { manager, sent } = managerWith({ ready: async () => copy, refresh: async () => true }, { preamble: 'You are Lead.' });
    const session = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir });
    runtime.journal.upsertItem({ sessionId: session.id, kind: 'user_message', payload: { text: 'we talked about pears', source: 'user' } });
    value(await manager.start(runtime.journal.getSession(session.id) as Session, 'earlier-conversation'));
    value(manager.send(session.id, { source: 'user', text: 'go on' }));
    await settled(manager, session.id);
    const text = sent.at(-1)?.map((part) => (part.type === 'text' ? part.text : '')).join('\n') ?? '';
    assert.match(text, /your own copy of the project/);
    assert.match(text, /pears/);
    assert.match(text, /\$TMPDIR.*records with your save tool/);
    await manager.closeAll();
  });
});

suite('A look-only chat\'s copy, through the engine', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const open = async (input: Partial<Parameters<Runtime['sessions']['open']>[0]> = {}): Promise<Session> => {
    const opened = await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo, ...input });
    assert.equal(opened.ok, true, opened.ok ? '' : opened.detail);
    return (opened as { ok: true; value: Session }).value;
  };
  const copyOf = (session: Session) => lookCopyPath((runtime as unknown as { relayHome: string }).relayHome, repo, session.id);
  const has = (session: Session) => fs.existsSync(path.join(copyOf(session), '.git'));

  setup(async () => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    fs.mkdirSync(path.join(world.dir, 'ws'));
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    const records = path.join(fs.realpathSync(world.dir), 'records');
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scratch', scripts: { test: 'node test.js' } }));
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    world.commands = new ScriptedCommands([{ code: 0 }]);
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
  });
  teardown(async () => {
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  test('a chat in a slice\'s copy, or one that may change the project, gets no copy; a looking chat does', async () => {
    const looking = await open();
    const changing = await open({ mayChange: true });
    const inCopy = await open({ worktreeId: 'w-1' });
    assert.equal(has(looking), true);
    assert.equal(has(changing), false);
    assert.equal(has(inCopy), false);
  });

  test('deleting a chat removes its copy and its helpers\'', async () => {
    const lead = await open();
    const helper = await open({ parentSessionId: lead.id });
    assert.equal(has(lead) && has(helper), true);
    assert.equal((await runtime.request('session.delete', { sessionId: lead.id })).ok, true);
    assert.equal(has(lead), false);
    assert.equal(has(helper), false);
  });

  test('a helper retired for sitting idle (idle close, trim, warm limit) loses its copy, and has one again at the same path when it starts', async () => {
    const lead = await open();
    const closers: [string, (id: string) => Promise<unknown>][] = [
      ['retireIdle', () => runtime.retireIdle(0)],
      ['closeWarm', (id) => runtime.closeWarm([id])],
    ];
    for (const [name, close] of closers) {
      const helper = await open({ parentSessionId: lead.id });
      const where = copyOf(helper);
      assert.equal(has(helper), true, name);
      await close(helper.id);
      assert.equal(has(helper), false, `${name} removes the copy`);
      assert.equal((await runtime.sessions.resume(helper.id)).ok, true, name);
      assert.equal(copyOf(helper), where);
      assert.equal(has(helper), true, `${name}: made again at the same path`);
    }
    assert.equal(has(lead), true, 'the lead chat\'s copy stays');
  });
});

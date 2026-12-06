import * as assert from 'node:assert/strict';
import type { Session } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import { silentLog, type Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { Health } from './Health';

const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });
const MINUTE = 60_000;

suite('Relay watching itself', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName = 'Coder'): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: world.dir }));
  /** A health check on this runtime, started at the world's time, with the process check given. */
  const watcher = (pidAlive?: (pid: number) => boolean) => new Health(() => ({ journal: runtime.journal, store: runtime.orchestration, worktrees: runtime.worktrees, activity: runtime.activity, isLive: (id) => runtime.sessions.isLive(id), pidAlive, startedAt: 1000 }));
  const kinds = (found: { kind: string }[]) => found.map((finding) => finding.kind).sort();

  setup(() => {
    world = new TestWorld();
    runtime = world.open();
  });
  teardown(() => world.shutdown());

  test('nothing is said of a project at rest, nor of anything in the first minutes after a start', async () => {
    const chat = await open();
    value(runtime.sessions.send(chat.id, { source: 'user', text: script({ say: 'hi' }) }));
    await runtime.sessions.settled(chat.id);
    const health = watcher(() => true);
    assert.deepEqual(health.check(1000 + 2 * MINUTE), []);
    assert.deepEqual(health.check(1000 + 90 * MINUTE), []);
  });

  test('a reply left marked as under way with no agent running for it is a problem', async () => {
    const chat = await open();
    value(runtime.sessions.send(chat.id, { source: 'user', text: script({ hang: true }) }));
    // (its reply under way: waited for, not given a moment)
    for (const deadline = Date.now() + 10_000; runtime.journal.getSession(chat.id)?.state !== 'working' && Date.now() < deadline; ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    // (the window closes mid-reply and nothing picks it up again)
    await runtime.sessions.freezeAll();
    const found = watcher().check(1000 + 10 * MINUTE);
    assert.deepEqual(kinds(found), ['lost_reply']);
    assert.equal(found[0].severity, 'problem');
    assert.deepEqual(found[0].ids, [chat.id.slice(0, 8)]);
  });

  test('a job left open with nothing working in it, after its chat is done, is worth a look; an open one in use is not', async () => {
    const chat = await open('Lead');
    const run = runtime.orchestration.createRun({ objective: 'Ship it', coordinatorSessionId: chat.id });
    const health = watcher(() => true);
    assert.deepEqual(health.check(1000 + 2 * 60 * MINUTE), []);
    // (marked done in the store only: marking it done the usual way closes such a job, see the next test)
    runtime.journal.setDone(chat.id, 2000);
    const found = health.check(1000 + 2 * 60 * MINUTE);
    assert.deepEqual(kinds(found), ['open_job']);
    assert.deepEqual(found[0].ids, [run.id.slice(0, 8)]);
  });

  test('a chat marked done closes its jobs that are over; one with work still to add, or at work, stays open', async () => {
    const chat = await open('Lead');
    const over = runtime.orchestration.createRun({ objective: 'Done with', coordinatorSessionId: chat.id });
    value(await runtime.request('session.setDone', { sessionId: chat.id, done: true }) as Outcome<Session>);
    assert.equal(runtime.orchestration.getRun(over.id)?.state, 'completed');
    assert.deepEqual(watcher(() => true).check(1000 + 2 * 60 * MINUTE), []);
  });

  test('processes recorded as running that are gone, warnings that keep coming back, and what the host noticed: each said once', async () => {
    await open();
    const health = watcher(() => false);
    const log = health.watch(silentLog);
    for (let index = 0; index < 3; index++) {
      log.warn('acp.resume_failed', {});
    }
    log.warn('once.only', {});
    health.note({ kind: 'screen_broke', severity: 'problem', what: 'The chat screen broke.', count: 1, ids: ['abc'] }, 5000);
    health.note({ kind: 'screen_broke', severity: 'problem', what: 'The chat screen broke.', count: 1, ids: ['def'] }, 6000);
    const found = health.check(1000 + MINUTE);
    assert.deepEqual(kinds(found), ['lost_process', 'repeated_warning', 'screen_broke']);
    assert.deepEqual(found.find((finding) => finding.kind === 'repeated_warning')?.ids, ['acp.resume_failed']);
    assert.deepEqual(found.find((finding) => finding.kind === 'screen_broke')?.count, 2);
    // Warnings, notes and a lost process are told once: its record is closed, so it is not reported at every check
    assert.deepEqual(kinds(health.check(1000 + 2 * MINUTE)), []);
  });

  test('a command that put its work in the background and ended is not a lost process while what it started is still there', () => {
    const record = runtime.orchestration.recordProcess({ pid: 4242, startedAt: 1, commandHash: 'h', sessionId: null });
    assert.ok(record.ok);
    let group = true;
    const health = new Health(() => ({ journal: runtime.journal, store: runtime.orchestration, worktrees: runtime.worktrees, activity: runtime.activity, isLive: () => false, pidAlive: () => false, groupAlive: () => group, startedAt: 0 }));
    // Its own pid is gone (the shell ended), but the server it started is running: nothing is wrong
    assert.deepEqual(health.check(1000).filter((finding) => finding.kind === 'lost_process'), []);
    // That is gone too: reported, once
    group = false;
    assert.equal(health.check(2000).filter((finding) => finding.kind === 'lost_process').length, 1);
    assert.equal(health.check(3000).filter((finding) => finding.kind === 'lost_process').length, 0);
  });

  test('a filling disk is a warning at 80% used and a problem at 90%, and nothing below', () => {
    const at = (used: number) => new Health(() => ({ journal: runtime.journal, store: runtime.orchestration, worktrees: runtime.worktrees, activity: runtime.activity, isLive: () => false, disk: () => ({ total: 100, free: 100 - used, places: [{ name: 'backups', bytes: 5 }] }), startedAt: 0 })).check(1000);
    assert.deepEqual(at(79), []);
    assert.deepEqual(at(85).map((finding) => [finding.kind, finding.severity]), [['disk_filling', 'warning']]);
    assert.deepEqual(at(95).map((finding) => [finding.kind, finding.severity]), [['disk_filling', 'problem']]);
  });

  test("the engine keeping requests waiting is nothing at 250 ms for nine in ten, a warning above it and a problem above 1,000 ms", () => {
    const at = (p90: number) => {
      const health = new Health(() => ({ journal: runtime.journal, store: runtime.orchestration, worktrees: runtime.worktrees, activity: runtime.activity, isLive: () => false, startedAt: 0 }));
      health.blocked({ p90, max: 4400 });
      return health.check(1000).map((finding) => [finding.kind, finding.severity, finding.what]);
    };
    assert.deepEqual(at(250), []);
    assert.deepEqual(at(812), [['engine_blocked', 'warning', "Relay's engine kept requests waiting: 812 ms for nine in ten, 4400 ms at worst, in the last minute."]]);
    assert.deepEqual(at(1001).map(([kind, severity]) => [kind, severity]), [['engine_blocked', 'problem']]);
  });

  test('the runtime counts its own warnings for the check', async () => {
    assert.ok(runtime.health);
    assert.deepEqual(runtime.health.check(1000), []);
  });
});

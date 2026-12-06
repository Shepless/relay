import type { ChildHandle } from './ProcessSpawner';
import * as assert from 'node:assert/strict';
import { Health } from '../health/Health';
import { TestWorld } from '../testing/harness';
import { ProcessRegistry } from './ProcessRegistry';
import { homedSpawner, NodeProcessInspector, NodeProcessSpawner, type ProcessInspector } from './ProcessSpawner';

// (asks the process table, so a process that has exited but is not yet reaped does not count as alive)
const alive = (pid: number) => new NodeProcessInspector().inspect(pid) !== undefined;

/** A process table made of plain data: what `inspect` sees, and which signals a process obeys. */
class FakeProcesses implements ProcessInspector {
  readonly table = new Map<number, { startedAt: number; command: string; obeys: boolean }>();
  readonly signals: [number, string][] = [];
  inspect(pid: number) {
    const found = this.table.get(pid);
    return found && { startedAt: found.startedAt, command: found.command };
  }
  /** Groups whose leader has gone while a helper it started lives on. */
  readonly helpers = new Set<number>();
  groupAlive(pid: number) {
    return this.table.has(pid) || this.helpers.has(pid);
  }
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL') {
    this.signals.push([pid, signal]);
    if (this.table.get(pid)?.obeys) {
      this.table.delete(pid);
    }
    return true;
  }
}

suite('Process ownership', function () {
  this.timeout(20000);
  let world: TestWorld;
  setup(() => {
    world = new TestWorld();
  });
  teardown(() => world.shutdown());

  const fakeRegistry = (fake: FakeProcesses) => {
    const runtime = world.open();
    const registry = new ProcessRegistry(runtime.orchestration, fake, world.clock, world.log, { termGraceMs: 60, killGraceMs: 60, pollMs: 10 });
    const session = runtime.journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    return { runtime, registry, session };
  };

  test('a process that exits before the helpers it started is closed once they have gone too, not left "running" until the window is next opened', async () => {
    const fake = new FakeProcesses();
    const { runtime, registry } = fakeRegistry(fake);
    fake.table.set(500, { startedAt: 7000, command: 'npm test', obeys: true });
    let exit: (value: { code: number | null; signal: string | null }) => void = () => undefined;
    const child = { pid: 500, exited: new Promise<{ code: number | null; signal: string | null }>((resolve) => (exit = resolve)) } as unknown as ChildHandle;
    const record = registry.track(child, null) as NonNullable<ReturnType<ProcessRegistry['track']>>;
    // The leader goes; a helper in its group is still finishing
    fake.table.delete(500);
    fake.helpers.add(500);
    exit({ code: 0, signal: null });
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(runtime.orchestration.getProcess(record.id)?.state, 'running');
    // The helper goes too: the record closes by itself, with the leader's exit code
    fake.helpers.delete(500);
    const deadline = Date.now() + 3000;
    while (runtime.orchestration.getProcess(record.id)?.state !== 'exited' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(runtime.orchestration.getProcess(record.id)?.state, 'exited');
  });

  const until = async (done: () => boolean) => {
    const deadline = Date.now() + 3000;
    while (!done() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  test('a tool-server that announces itself and quits early is closed in the record while its chat is still open, and Health stays quiet', async () => {
    const fake = new FakeProcesses();
    const { runtime, registry, session } = fakeRegistry(fake);
    fake.table.set(600, { startedAt: 8000, command: 'relay tools', obeys: true });
    const record = registry.announce(600, session.id) as NonNullable<ReturnType<ProcessRegistry['announce']>>;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(runtime.orchestration.getProcess(record.id)?.state, 'running');
    // The first of Antigravity's two copies quits within seconds; the chat goes on
    fake.table.delete(600);
    await until(() => runtime.orchestration.getProcess(record.id)?.state === 'exited');
    assert.equal(runtime.orchestration.getProcess(record.id)?.state, 'exited');
    assert.equal(runtime.journal.getSession(session.id)?.id, session.id);
    const health = new Health(() => ({ journal: runtime.journal, store: runtime.orchestration, worktrees: runtime.worktrees, activity: runtime.activity, isLive: () => true, pidAlive: (pid) => fake.groupAlive(pid), groupAlive: (pid) => fake.groupAlive(pid), startedAt: 0 }));
    assert.deepEqual(health.check(1000).filter((finding) => finding.kind === 'lost_process'), []);
  });

  test('closing the chat while an announced tool-server is still alive closes it as before, and its watch stops', async () => {
    const fake = new FakeProcesses();
    const { runtime, registry, session } = fakeRegistry(fake);
    fake.table.set(700, { startedAt: 9000, command: 'relay tools', obeys: true });
    const record = registry.announce(700, session.id) as NonNullable<ReturnType<ProcessRegistry['announce']>>;
    assert.deepEqual(await registry.closeSession(session.id), { closed: 1, unknown: 0 });
    assert.deepEqual(fake.signals, [[700, 'SIGTERM']]);
    assert.equal(runtime.orchestration.getProcess(record.id)?.state, 'exited');
    // (the watch sees the record closed and ends: nothing more is said about it)
    const logged = world.warnings('process.exit_unknown').length;
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(world.warnings('process.exit_unknown').length, logged);
    assert.equal(runtime.orchestration.getProcess(record.id)?.state, 'exited');
  });

  test('on activation only a process whose pid and start time match is killed, though it renamed itself as it started', async () => {
    const fake = new FakeProcesses();
    const { runtime, registry, session } = fakeRegistry(fake);
    fake.table.set(100, { startedAt: 5000, command: 'runner --acp', obeys: true });
    fake.table.set(200, { startedAt: 6000, command: 'runner --acp', obeys: true });
    fake.table.set(300, { startedAt: 7000, command: 'runner --acp', obeys: true });
    fake.table.set(400, { startedAt: 8000, command: 'runner --acp', obeys: true });
    const ours = registry.record(100, session.id);
    const reusedByTime = registry.record(200, session.id);
    const renamed = registry.record(300, session.id);
    const gone = registry.record(400, session.id);
    // "A restart": pid 200 now belongs to another process, 300 is ours but renamed itself (a login shell that became npx,
    // then `npm exec`), 400 has exited
    fake.table.set(200, { startedAt: 6001, command: 'runner --acp', obeys: true });
    fake.table.set(300, { startedAt: 7000, command: 'npm exec runner --acp', obeys: true });
    fake.table.delete(400);

    assert.deepEqual(await registry.reconcile(), { gone: 1, orphansKilled: 2, unknown: 0, reused: 1, notOurs: 0 });
    assert.deepEqual(fake.signals, [[100, 'SIGTERM'], [300, 'SIGTERM']]);
    assert.deepEqual([...fake.table.keys()], [200]);
    assert.deepEqual(
      [ours, reusedByTime, renamed, gone].map((record) => runtime.orchestration.getProcess(record?.id as string)?.state),
      ['exited', 'exited', 'exited', 'exited'],
    );
    assert.deepEqual(world.warnings('process.pid_reused').map((facts) => facts.pid), [200]);
    // A second look finds nothing to do
    assert.deepEqual(await registry.reconcile(), { gone: 0, orphansKilled: 0, unknown: 0, reused: 0, notOurs: 0 });
  });

  test('a process that does not go when signalled is exit_unknown, never exited, until it is seen to be gone', async () => {
    const fake = new FakeProcesses();
    const { runtime, registry, session } = fakeRegistry(fake);
    fake.table.set(100, { startedAt: 5000, command: 'stubborn', obeys: false });
    const record = registry.record(100, session.id);

    assert.deepEqual(await registry.closeSession(session.id), { closed: 0, unknown: 1 });
    assert.deepEqual(fake.signals, [
      [100, 'SIGTERM'],
      [100, 'SIGKILL'],
    ]);
    const stored = runtime.orchestration.getProcess(record?.id as string);
    assert.deepEqual([stored?.state, stored?.closedAt], ['exit_unknown', null]);
    assert.deepEqual(world.warnings('process.exit_unknown'), [{ processId: record?.id as string, pid: 100, sessionId: session.id }]);

    fake.table.delete(100);
    world.time = 9000;
    assert.deepEqual(await registry.reconcile(), { gone: 1, orphansKilled: 0, unknown: 0, reused: 0, notOurs: 0 });
    const after = runtime.orchestration.getProcess(record?.id as string);
    assert.deepEqual([after?.state, after?.closedAt], ['exited', 9000]);
  });

  test('a real orphan left by an earlier host is killed on the next start; a live process that is not ours is left alone', async () => {
    const first = world.open();
    const session = first.journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    // (started as Relay starts everything: carrying its home, by which the next start knows it for its own)
    const orphan = homedSpawner(new NodeProcessSpawner(), first.relayHome).spawn({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: 'none' });
    assert.ok(first.processes.track(orphan, session.id));
    // This test's own process, recorded with a start time that is not its own: alive, but not provably ours
    const mine = new NodeProcessInspector().inspect(process.pid);
    assert.ok(mine);
    first.orchestration.recordProcess({ pid: process.pid, startedAt: mine.startedAt - 60_000, commandHash: 'whatever', sessionId: session.id });
    first.close(); // the host goes away without closing anything
    assert.equal(alive(orphan.pid), true);

    const second = world.open();
    assert.deepEqual(await second.start(), { gone: 0, orphansKilled: 1, unknown: 0, reused: 1, notOurs: 0 });
    await orphan.exited;
    assert.equal(alive(orphan.pid), false);
    assert.equal(alive(process.pid), true);
    assert.deepEqual(second.orchestration.listProcesses({ sessionId: session.id }).map((process) => process.state), ['exited', 'exited']);
  });

  test('a real runner whose command changes as it starts (a login shell that becomes npx) is still ended when its chat closes', async () => {
    const runtime = world.open();
    const session = runtime.journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    // (as Relay starts a runner: a shell that replaces itself with the runner, so the process keeps its pid and changes its command)
    const child = new NodeProcessSpawner().spawn({ command: '/bin/sh', args: ['-c', 'sleep 0.3; exec "$0" -e "setInterval(() => {}, 1000)"', process.execPath], shell: 'none' });
    assert.ok(runtime.processes.track(child, session.id));
    const deadline = Date.now() + 5000;
    while (/^\/bin\/sh/.test(new NodeProcessInspector().inspect(child.pid)?.command ?? '/bin/sh') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.doesNotMatch(new NodeProcessInspector().inspect(child.pid)?.command ?? '', /^\/bin\/sh/, 'the shell has become the runner');
    assert.deepEqual(await runtime.processes.closeSession(session.id), { closed: 1, unknown: 0 });
    // (gone by the time closing says so: before, it was taken for someone else's process, recorded as exited and left running)
    const stillThere = alive(child.pid);
    if (stillThere) {
      new NodeProcessInspector().kill(child.pid, 'SIGKILL');
    }
    assert.equal(stillThere, false);
    assert.deepEqual(world.warnings('process.pid_reused'), []);
    runtime.close();
  });

  test('what a runner started in a group of its own (a headless browser) is ended with it when its chat closes (the owner\'s morning)', async () => {
    const runtime = world.open();
    const session = runtime.journal.createSession({ agentName: 'Researcher', runnerKind: 'fake' });
    // (the runner starts a child that leaves its group, as a browser tool's Chrome did, and tells its pid)
    const script = "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1000)";
    const child = new NodeProcessSpawner().spawn({ command: process.execPath, args: ['-e', script], shell: 'none' });
    assert.ok(runtime.processes.track(child, session.id));
    const stray = await new Promise<number>((resolve) => child.stdout.once('data', (data: Buffer) => resolve(Number(String(data).trim()))));
    const inspector = new NodeProcessInspector();
    assert.equal(alive(stray), true);
    assert.deepEqual(inspector.strays(child.pid).map((one) => one.pid), [stray], 'found under it, outside its group');
    assert.deepEqual(await runtime.processes.closeSession(session.id), { closed: 1, unknown: 0 });
    const left = alive(stray);
    if (left) {
      process.kill(stray, 'SIGKILL');
    }
    assert.equal(left, false, 'the stray went with it');
    runtime.close();
  });
});

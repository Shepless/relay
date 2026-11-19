import * as assert from 'node:assert/strict';
import { TestWorld } from '../testing/harness';
import { ProcessRegistry } from './ProcessRegistry';
import { NodeProcessInspector, NodeProcessSpawner, type ProcessInspector } from './ProcessSpawner';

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
  groupAlive(pid: number) {
    return this.table.has(pid);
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

  test('on activation only a process whose pid, start time and command all match is killed', async () => {
    const fake = new FakeProcesses();
    const { runtime, registry, session } = fakeRegistry(fake);
    fake.table.set(100, { startedAt: 5000, command: 'runner --acp', obeys: true });
    fake.table.set(200, { startedAt: 6000, command: 'runner --acp', obeys: true });
    fake.table.set(300, { startedAt: 7000, command: 'runner --acp', obeys: true });
    fake.table.set(400, { startedAt: 8000, command: 'runner --acp', obeys: true });
    const ours = registry.record(100, session.id);
    const reusedByTime = registry.record(200, session.id);
    const reusedByCommand = registry.record(300, session.id);
    const gone = registry.record(400, session.id);
    // "A restart": pid 200 and 300 now belong to other processes, 400 has exited
    fake.table.set(200, { startedAt: 6001, command: 'runner --acp', obeys: true });
    fake.table.set(300, { startedAt: 7000, command: 'someone-elses-editor', obeys: true });
    fake.table.delete(400);

    assert.deepEqual(await registry.reconcile(), { gone: 1, orphansKilled: 1, unknown: 0, reused: 2 });
    assert.deepEqual(fake.signals, [[100, 'SIGTERM']]);
    assert.deepEqual([...fake.table.keys()], [200, 300]);
    assert.deepEqual(
      [ours, reusedByTime, reusedByCommand, gone].map((record) => runtime.orchestration.getProcess(record?.id as string)?.state),
      ['exited', 'exited', 'exited', 'exited'],
    );
    assert.deepEqual(world.warnings('process.pid_reused').map((facts) => facts.pid), [200, 300]);
    // A second look finds nothing to do
    assert.deepEqual(await registry.reconcile(), { gone: 0, orphansKilled: 0, unknown: 0, reused: 0 });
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
    assert.deepEqual(await registry.reconcile(), { gone: 1, orphansKilled: 0, unknown: 0, reused: 0 });
    const after = runtime.orchestration.getProcess(record?.id as string);
    assert.deepEqual([after?.state, after?.closedAt], ['exited', 9000]);
  });

  test('a real orphan left by an earlier host is killed on the next start; a live process that is not ours is left alone', async () => {
    const first = world.open();
    const session = first.journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    const orphan = new NodeProcessSpawner().spawn({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: 'none' });
    assert.ok(first.processes.track(orphan, session.id));
    // This test's own process, recorded with a start time that is not its own: alive, but not provably ours
    const mine = new NodeProcessInspector().inspect(process.pid);
    assert.ok(mine);
    first.orchestration.recordProcess({ pid: process.pid, startedAt: mine.startedAt - 60_000, commandHash: 'whatever', sessionId: session.id });
    first.close(); // the host goes away without closing anything
    assert.equal(alive(orphan.pid), true);

    const second = world.open();
    assert.deepEqual(await second.start(), { gone: 0, orphansKilled: 1, unknown: 0, reused: 1 });
    await orphan.exited;
    assert.equal(alive(orphan.pid), false);
    assert.equal(alive(process.pid), true);
    assert.deepEqual(second.orchestration.listProcesses({ sessionId: session.id }).map((process) => process.state), ['exited', 'exited']);
  });
});

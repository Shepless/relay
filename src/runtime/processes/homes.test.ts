import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { StoreCore } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { homedSpawner, homeIn, NodeProcessInspector, NodeProcessSpawner, type ChildHandle } from './ProcessSpawner';

// (asks the process table, so a process that has exited but is not yet reaped does not count as alive)
const alive = (pid: number) => new NodeProcessInspector().inspect(pid) !== undefined;
const waitGone = async (child: ChildHandle) => {
  await Promise.race([child.exited, new Promise((resolve) => setTimeout(resolve, 8000))]);
  return !alive(child.pid);
};

/**
 * 2026-12-01: a throwaway Relay started on a copy of wan-editor's store, with RELAY_HOME pointing elsewhere, read the
 * copied processes table at its start and ended the owner's live wan-editor agents by their pids. A Relay acts only on
 * what its own home started: processes, copies of a project and the conversations of chats.
 */
suite('A Relay acts only on what its own home started', function () {
  this.timeout(60000);
  let first: TestWorld;
  let second: TestWorld;
  const children: ChildHandle[] = [];
  setup(() => {
    first = new TestWorld();
    second = new TestWorld();
    first.relayHome = path.join(first.dir, 'home-a');
    second.relayHome = path.join(second.dir, 'home-b');
  });
  teardown(async () => {
    for (const child of children.splice(0)) {
      if (alive(child.pid)) {
        new NodeProcessInspector().kill(child.pid, 'SIGKILL');
      }
    }
    await first.shutdown();
    await second.shutdown();
  });

  /** Copies the first home's store into the second home, as a throwaway Relay was given one. */
  const copyStore = () => {
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(first.storePath + suffix)) {
        fs.copyFileSync(first.storePath + suffix, second.storePath + suffix);
      }
    }
  };

  test('the environment names the home a process was started by: whole entries only, the last one counts', () => {
    assert.equal(homeIn(['PATH=/bin', 'RELAY_HOME=/a/b'], '/a/b'), true);
    assert.equal(homeIn(['RELAY_HOME=/a/b/c'], '/a/b'), false);
    assert.equal(homeIn(['RELAY_HOME=/a', 'RELAY_HOME=/a/b'], '/a/b'), true);
    assert.equal(homeIn(['PATH=/bin'], '/a/b'), undefined);
  });

  test('every process Relay starts carries its home, and the live process is read for it', async () => {
    const home = path.join(first.dir, 'home a');
    const child = homedSpawner(new NodeProcessSpawner(), home).spawn({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: 'none', env: { RELAY_HOME: '/somewhere/else' } });
    children.push(child);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const inspector = new NodeProcessInspector();
    assert.equal(inspector.carriesHome(child.pid, home), true, 'its home, though the caller gave another and it has a space in it');
    assert.equal(inspector.carriesHome(child.pid, path.join(first.dir, 'home')), false);
  });

  test('a store copied into a second home: a live process of the first home is never signalled by the second\'s start, nor when its chat closes there; the first home still ends its own at its next start', async () => {
    const a = first.open();
    await a.start();
    const session = a.journal.createSession({ agentName: 'Coder', runnerKind: 'fake' });
    // (two of the first home's processes, live: one recorded with its home, one recorded before homes were)
    const spawner = homedSpawner(new NodeProcessSpawner(), path.resolve(first.relayHome as string));
    const stamped = spawner.spawn({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: 'none' });
    const legacy = spawner.spawn({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], shell: 'none' });
    children.push(stamped, legacy);
    assert.equal(a.processes.track(stamped, session.id)?.home, path.resolve(first.relayHome as string));
    const seen = new NodeProcessInspector().inspect(legacy.pid);
    assert.ok(seen);
    assert.equal(a.orchestration.recordProcess({ pid: legacy.pid, startedAt: seen.startedAt, commandHash: 'before homes', sessionId: session.id }).ok, true);
    a.close(); // (the first home goes away without closing anything)
    copyStore();

    // The second home's start: neither is signalled, both are said as strays in its health
    const b = second.open();
    assert.deepEqual(await b.start(), { gone: 0, orphansKilled: 0, unknown: 0, reused: 0, notOurs: 2 });
    assert.deepEqual(second.warnings('process.not_ours').map((facts) => [facts.pid, facts.why]), [[stamped.pid, 'other_home'], [legacy.pid, 'unproven']]);
    assert.deepEqual(b.health.check(second.time).filter((finding) => finding.kind === 'stray_process').map((finding) => [finding.count, finding.ids]), [[1, [String(stamped.pid)]], [1, [String(legacy.pid)]]]);
    // (and the store is held: nothing is carried on or started by itself there)
    assert.equal(second.warnings('runtime.store_of_another_home').length, 1);
    assert.deepEqual(await b.processes.closeSession(session.id), { closed: 0, unknown: 0 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(alive(stamped.pid), true);
    assert.equal(alive(legacy.pid), true);
    await second.shutdown();
    assert.equal(alive(stamped.pid) && alive(legacy.pid), true, 'not even as the second home shuts down');

    // The first home, started again on its own store: both are its own, and ended
    const again = first.open();
    assert.deepEqual(await again.start(), { gone: 0, orphansKilled: 2, unknown: 0, reused: 0, notOurs: 0 });
    assert.equal(await waitGone(stamped), true);
    assert.equal(await waitGone(legacy), true);
  });

  test('a store copied into a second home: another home\'s copy of the project is never removed there, a chat in it is not started, and another home\'s chat never continues that home\'s conversation', async () => {
    const a = first.open();
    await a.start();
    const theirs = a.journal.createSession({ agentName: 'Coder', runnerKind: 'generic', cwd: first.dir });
    a.journal.setRunnerInfo(theirs.id, { runnerSessionId: 'conversation-of-home-a', runner: { home: path.resolve(first.relayHome as string) } });
    a.journal.setSessionState(theirs.id, 'stopped');
    const copy = path.join(first.dir, 'worktrees', 'project', 'slice-01');
    fs.mkdirSync(copy, { recursive: true });
    fs.writeFileSync(path.join(copy, 'work.txt'), 'the first home\'s work');
    const inCopy = a.journal.createSession({ agentName: 'Coder', runnerKind: 'generic', cwd: copy });
    a.journal.setSessionState(inCopy.id, 'stopped');
    a.close();
    const raw = new StoreCore({ path: first.storePath });
    raw.run(`INSERT INTO worktrees (id, repo_root, path, branch, base_commit, state, step, created_at) VALUES ('w-a', ?, ?, 'relay/slice-01', 'abc', 'ready', 'ready', 1)`, first.dir, copy);
    raw.close();
    copyStore();

    const b = second.open();
    await b.start();
    // Its copy: not removed, by itself or when asked
    const removed = await b.worktrees?.remove('w-a', { discard: true });
    assert.equal(removed?.ok, false);
    await b.worktrees?.letGo('w-a');
    assert.equal(fs.readFileSync(path.join(copy, 'work.txt'), 'utf8'), 'the first home\'s work');
    assert.equal(b.worktrees?.get('w-a')?.state, 'ready');
    // A chat that works in it: not started
    assert.equal((await b.sessions.resume(inCopy.id)).ok, false);
    assert.equal(b.journal.getSession(inCopy.id)?.state, 'failed');
    // Another home's chat: started from Relay's notes, never on that home's conversation; then it is this home's
    assert.equal((await b.sessions.resume(theirs.id)).ok, true);
    const now = b.journal.getSession(theirs.id);
    assert.notEqual(now?.runnerSessionId, 'conversation-of-home-a');
    assert.equal(now?.runner?.home, path.resolve(second.relayHome as string));
    assert.equal(second.warnings('session.other_home').length, 1);
    assert.ok(b.journal.listItems(theirs.id).some((item) => item.kind === 'notice' && /^This chat was started by another Relay/.test(String(item.payload.text))));
    // (a chat of this home's own picks its conversation up as ever)
    const ours = b.journal.createSession({ agentName: 'Coder', runnerKind: 'generic', cwd: second.dir });
    b.journal.setRunnerInfo(ours.id, { runnerSessionId: 'conversation-of-home-b', runner: { home: path.resolve(second.relayHome as string) } });
    b.journal.setSessionState(ours.id, 'stopped');
    assert.equal((await b.sessions.resume(ours.id)).ok, true);
    assert.equal(b.journal.getSession(ours.id)?.runnerSessionId, 'conversation-of-home-b');
  });
});

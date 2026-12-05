import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import { git as defaultGit, type GitRunner } from '../git/Git';
import type { RunnerAdapter } from '../runners/RunnerAdapter';
import type { Runtime } from '../Runtime';
import { SessionManager } from './SessionManager';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { script, waitFor } from './sessionsFixture';


suite('Sessions on the fake runner', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const send = (session: Session, text: string, source: Turn['source'] = 'user', from?: string) => value(runtime.sessions.send(session.id, { source, text, from }));
  const items = (session: Session): Item[] => runtime.journal.listItems(session.id);
  const state = (session: Session) => runtime.journal.getSession(session.id)?.state;

  setup(() => {
    world = new TestWorld();
    world.realAgentProcesses = true;
    runtime = world.open();
  });
  teardown(() => world.shutdown());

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

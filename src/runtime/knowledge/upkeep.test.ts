import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import { buildDashboard } from '../board/dashboard';
import type { Runtime } from '../Runtime';
import { JournalStore } from '../store/JournalStore';
import { MIGRATIONS } from '../store/migrations';
import { StoreCore } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';

async function waitFor(what: string, check: () => boolean, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

suite('Knowledge upkeep started by itself', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const read = (file: string) => fs.readFileSync(path.join(repo, file), 'utf8');
  setup(async () => {
    world = new TestWorld();
    world.ticking = true;
    fs.mkdirSync(path.join(world.dir, 'ws', '.relay'), { recursive: true });
    // (as git names it: on macOS the temporary folder is reached through a link)
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'test@localhost');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n\ncheck-command: ./run-checks\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
  });
  teardown(() => world.shutdown());

  test('a knowledge check started by itself works in the user\'s folder: a read-only agent may write the topic, and another file that changed meanwhile is named, not put back', async () => {
    const done: unknown[] = [];
    world.upkeepHost = {
      afterJob: async () => ({ fixed: [], tasks: [] }),
      finished: async ({ task, result }) => void done.push([task.topic, result]),
      resultOf: (reply) => (/RESULT: updated/.test(reply) ? 'updated' : undefined),
    };
    world.agents.Docs = {};
    world.settings.Docs = { access: 'read' };
    runtime = await world.start();
    // The agent writes the topic, and a.txt changes while it works (by it, or by the user: Relay cannot tell)
    const spec = JSON.stringify({ steps: [{ write: { path: '.relay/knowledge/ingest/overview.md', text: 'now true\n' } }, { write: { path: 'a.txt', text: 'changed meanwhile\n' } }, { say: 'Corrected.\nRESULT: updated' }] });
    const answer = await runtime.request('knowledge.upkeep', { cwd: repo, task: { topic: 'ingest', kind: 'quick', agent: 'Docs', title: 'Knowledge: quick check of Ingest', spec, dir: '.relay/knowledge' } });
    assert.equal(answer.ok, true);
    await waitFor('the check to end', () => done.length === 1);
    await runtime.upkeep.quiet();
    const docs = runtime.journal.listSessions().find((session) => session.agentName === 'Docs') as Session;
    assert.deepEqual(done, [['ingest', 'updated']]);
    assert.equal(read('.relay/knowledge/ingest/overview.md'), 'now true\n');
    // Not put back: it may be the user's own edit. Its chat names it, and it can be undone there
    assert.equal(read('a.txt'), 'changed meanwhile\n');
    assert.deepEqual(runtime.journal.listItems(docs.id).filter((item) => item.payload.noticeKind === 'knowledge_outside').map((item) => item.payload.text), [
      'This task may only change knowledge files. While it worked, a.txt also changed. Relay cannot tell whether it or you changed it, so it is left as it is; undo it from this chat\'s changes if the task did it.',
    ]);
    // What it wrote in the topic is committed by Relay, on its own: it is not left as a change of the user's
    assert.equal(git('status', '--porcelain', '--', '.relay/knowledge').trim(), '');
    assert.equal(git('log', '--format=%s', '-1').trim(), "Relay: keep the project's plans and knowledge");
    assert.equal(git('status', '--porcelain', '--', 'a.txt').trim(), 'M a.txt');
    // And writing the topic is not a read-only agent breaking its rule
    assert.equal(docs.runner?.mayChange, true);
    assert.equal(world.warnings('session.read_only_broken').length, 0);
  });

  test('an upkeep chat that ends cleanly is done and off "Your turn"; one that failed is left as it is', async () => {
    const done: unknown[] = [];
    world.upkeepHost = {
      afterJob: async () => ({ fixed: [], tasks: [] }),
      finished: async ({ task, result }) => void done.push([task.topic, result]),
      resultOf: (reply) => (/RESULT: still true/.test(reply) ? 'still_true' : undefined),
    };
    world.agents.Docs = {};
    runtime = await world.start();
    const task = (topic: string, steps: unknown[]) => ({ topic, kind: 'quick', agent: 'Docs', title: `Knowledge: quick check of ${topic}`, spec: JSON.stringify({ steps }), dir: '.relay/knowledge' });
    assert.equal((await runtime.request('knowledge.upkeep', { cwd: repo, task: task('clean', [{ say: 'Checked.\nRESULT: still true' }]) })).ok, true);
    await waitFor('the clean check to end', () => done.length === 1);
    assert.equal((await runtime.request('knowledge.upkeep', { cwd: repo, task: task('broken', [{ fail: 'cut off' }]) })).ok, true);
    await waitFor('the failed check to end', () => done.length === 2);
    await runtime.upkeep.quiet();
    assert.deepEqual(done, [['clean', 'still_true'], ['broken', 'failed']]);
    const [clean, broken] = runtime.journal.listSessions().filter((session) => session.agentName === 'Docs');
    assert.equal(typeof runtime.journal.getSession(clean.id)?.doneAt, 'number');
    assert.equal(runtime.journal.getSession(broken.id)?.doneAt, null);
    const yourTurn = buildDashboard(runtime.journal, runtime.orchestration, []).yourTurn.map((work) => work.sessionId);
    assert.deepEqual([clean.id, broken.id].filter((id) => yourTurn.includes(id)), [broken.id]);
  });
});

suite('Knowledge upkeep chats already finished', () => {
  let world: TestWorld;
  setup(() => {
    world = new TestWorld();
  });
  teardown(() => world.dispose());

  test('a store one version behind opens with its cleanly finished upkeep chats done at their last update, and nothing else changed', () => {
    const old = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids, migrations: MIGRATIONS.filter((migration) => migration.version <= 75) });
    const journal = new JournalStore(old);
    const chat = (id: string, upkeep: boolean, ends: 'ended' | 'failed' | 'running' | undefined, doneAt?: number) => {
      world.time += 10;
      journal.createSession({ id, agentName: upkeep ? 'Researcher' : 'Lead', runnerKind: 'fake' });
      if (upkeep) {
        journal.setRunnerInfo(id, { runner: { upkeep: { topic: id, kind: 'quick' } } });
      }
      if (ends) {
        const turn = journal.createTurn({ sessionId: id, source: 'system' });
        assert.equal(turn.ok, true);
        const turnId = turn.ok ? turn.value.id : '';
        journal.setTurnState(turnId, 'running');
        if (ends !== 'running') {
          journal.setTurnState(turnId, ends);
        }
      }
      if (doneAt !== undefined) {
        journal.setDone(id, doneAt);
      }
    };
    chat('clean', true, 'ended');
    chat('failed', true, 'failed');
    chat('working', true, 'running');
    chat('marked', true, 'ended', 5);
    chat('owner', false, 'ended');
    chat('asking', true, 'ended');
    journal.upsertItem({ sessionId: 'asking', itemId: 'q1', kind: 'question', payload: { questionId: 'q1', questionKind: 'ask', title: 'Which?', options: [], state: 'open' } });
    const updated = Object.fromEntries(journal.listSessions().map((session) => [session.id, session.updatedAt]));
    old.close();
    world.time = 9000;
    const core = new StoreCore({ path: world.storePath, clock: world.clock, ids: world.ids });
    const doneAt = Object.fromEntries(new JournalStore(core).listSessions().map((session) => [session.id, session.doneAt]));
    assert.deepEqual(doneAt, { clean: updated.clean, failed: null, working: null, marked: 5, owner: null, asking: null });
    core.close();
  });
});

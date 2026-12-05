import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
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
});

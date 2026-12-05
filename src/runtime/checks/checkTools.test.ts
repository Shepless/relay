import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import { parseTestCounts, resolveProjectCheck, withCheckCommand } from './projectCheck';
import { callTool } from '../orchestration/tools';
import { inLane } from '../receipts/Receipts';
import { checkFoundIn, type Runtime } from '../Runtime';
import { couldNotStart } from './Checks';
import type { Outcome } from '../store/StoreCore';
import { ScriptedCommands, TestWorld } from '../testing/harness';

async function waitFor(what: string, check: () => boolean, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

suite('Check tools: tests run for an agent in a chat', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName = 'Lead'): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: repo }));
  const settle = async (lead: Session) => {
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);
  };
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

  test('an agent in a chat has the tests run on a slice, a milestone or the project as it is, and is told how they went', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }, { code: 1, tail: '1 failing' }]);
    world.permissions = 'auto';
    runtime = await world.start();
    const lead = await open();
    const mail = () => runtime.orchestration.inbox(lead.id, {}).map((message) => message.subject);
    // Nothing of its own to test: said, and nothing is run
    assert.equal(runtime.checkFor(lead.id, repo, { slice: '.relay/milestones/v1/none.md' }), 'it has never been built, so there is no work of its own to test');
    assert.equal(runtime.checkFor(lead.id, repo, { milestone: 'v9' }), 'this milestone has no work of its own yet: none of its slices has been merged into it');
    // The project as it is: a short job of the chat's own, closed when the tests have run
    assert.equal(runtime.checkFor(lead.id, repo, {}), null);
    await waitFor('the result to arrive', () => mail().includes('Project check of the project as it is: passed'));
    const job = runtime.orchestration.listRuns().find((run) => run.objective === 'The tests of the project as it is');
    await waitFor('its job to close', () => runtime.orchestration.getRun(job?.id ?? '')?.state === 'completed');
    assert.equal(runtime.orchestration.listChecks(job?.id ?? '').at(-1)?.state, 'passed');
    // A failing run says so, with the end of its output
    assert.equal(runtime.checkFor(lead.id, repo, {}), null);
    await waitFor('the second result to arrive', () => mail().includes('Project check of the project as it is: failed'));
    assert.match(runtime.orchestration.inbox(lead.id, {}).at(-1)?.body ?? '', /The end of its output:\n\n1 failing/);
    await settle(lead);
  });

  test('check_start, write_report and roadmap_status return at once; the check\'s result arrives as mail', async () => {
    world.commands = new ScriptedCommands([{ code: 0, tail: '4 passing' }]);
    runtime = await world.start();
    const lead = await open();
    const { runId } = value(runtime.orchestrator.runCreate(lead.id, { objective: 'check me' })) as { runId: string };
    runtime.consents.set((await import('../store/Consents')).Consents.commandKey('check', repo, './run-checks'), 'Run the check', 'allow');
    assert.match((await callTool(runtime.tools, lead.id, 'check_start', { runId })).text, /"state":"started"/);
    await waitFor('the result', () => runtime.orchestration.inbox(lead.id).length === 1);
    const [mail] = runtime.orchestration.inbox(lead.id);
    assert.deepEqual([mail.subject, mail.payload?.state], ['Project check: passed', 'passed']);

    const written = JSON.parse((await callTool(runtime.tools, lead.id, 'write_report', { title: 'Parser findings', content: 'It works.' })).text) as { path: string };
    const again = JSON.parse((await callTool(runtime.tools, lead.id, 'write_report', { title: 'Parser findings', content: 'Second.' })).text) as { path: string };
    assert.ok(written.path.endsWith('-parser-findings.md') && again.path.endsWith('-parser-findings-2.md'));
    assert.match(fs.readFileSync(written.path, 'utf8'), /^---\ntitle: "Parser findings"\ndate: \d{4}-\d\d-\d\d\nkind: report\nauthor: "Lead"\n---\n\nIt works\.\n$/);
    assert.deepEqual(JSON.parse((await callTool(runtime.tools, lead.id, 'roadmap_status', {})).text), { roadmap: 'Milestone v1: 2 slices' });
  });

  test('a check that never started is told apart from a failing one; an agent\'s answer is read for the command and the folders to link', () => {
    assert.equal(couldNotStart(127, 'sh: cargo: command not found\n'), true);
    assert.equal(couldNotStart(126, 'sh: ./run-checks: Permission denied\n'), true);
    assert.equal(couldNotStart(2, 'cargo test --workspace --locked --offline\nmake: cargo: No such file or directory\nmake: *** [test] Error 127\n'), true);
    assert.equal(couldNotStart(1, '1 failing\n'), false);
    assert.equal(couldNotStart(2, `${'a test line\n'.repeat(40)}make: *** [test] Error 127\n`), false);
    assert.equal(couldNotStart(0, ''), false);
    assert.equal(couldNotStart(null, ''), false);
    assert.deepEqual(checkFoundIn('I read the Makefile.\n\ncheck-command: `make test-changed`\nlink: .rebuild-qa/, `tools/env`'), { command: 'make test-changed', link: ['.rebuild-qa', 'tools/env'] });
    assert.deepEqual(checkFoundIn('check-command: npm test\nlink: none'), { command: 'npm test', link: [] });
    assert.equal(checkFoundIn('check-command: none'), undefined);
    assert.equal(checkFoundIn('Reply with:\ncheck-command: <the command>\nlink: <ignored folders>'), undefined);
    assert.equal(checkFoundIn('I could not tell.'), undefined);
  });

  test('check commands are found and their counts read; lanes match paths', () => {
    // The Plan tab's "Set the test command" writes one line into the project's rules, and nothing else changes
    assert.equal(withCheckCommand('', 'node --test calculator/'), 'check-command: node --test calculator/\n');
    assert.equal(withCheckCommand('# Rules\n\n- Be kind.\ncheck-command: npm test\n', '  node   --test calculator/ '), '# Rules\n\n- Be kind.\n\ncheck-command: node --test calculator/\n');
    assert.equal(withCheckCommand('# Rules\ncheck-command: npm test\n', ''), '# Rules\n');
    fs.writeFileSync(path.join(world.dir, 'rules-probe.md'), withCheckCommand('# Rules\n', 'make test'));
    assert.deepEqual(resolveProjectCheck(repo), { command: './run-checks', source: 'rules', label: './run-checks' });
    assert.deepEqual(resolveProjectCheck(repo, 'none'), { command: undefined, source: 'explicit', label: 'none' });
    assert.deepEqual(resolveProjectCheck(world.dir).source, 'none');
    assert.deepEqual(parseTestCounts('  431 passing (13s)\n  1 pending\n'), { passCount: 431, failCount: 0 });
    assert.deepEqual(parseTestCounts('Tests:       2 failed, 40 passed, 42 total'), { passCount: 40, failCount: 2 });
    assert.deepEqual(parseTestCounts('test result: FAILED. 5 passed; 1 failed; 0 ignored'), { passCount: 5, failCount: 1 });
    assert.deepEqual(parseTestCounts('Build succeeded.'), {});
    assert.deepEqual(
      [inLane('src/a.ts', 'src'), inLane('src/x/a.ts', 'src/**'), inLane('src/x/a.ts', 'src/*.ts'), inLane('src/a.ts', 'src/*.ts'), inLane('srcx/a.ts', 'src'), inLane('docs/a.md', '**/*.md'), inLane('a.md', '**/*.md')],
      [true, true, false, true, false, true, true],
    );
  });
});

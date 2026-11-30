import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { copiesNeeded, fixCopies, inspectProject, makeBranch, planDocument, suggestCheck } from '../host/projectSetup';
import { withCheckCommand } from '../runtime/checks/projectCheck';

/** A project laid out like one used with an older Relay: two parts with installed packages, a settings file, its own check script, a plan, and house rules. */
function oldProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-setup-'));
  const write = (file: string, text: string) => (fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileSync(path.join(root, file), text));
  write('.gitignore', 'node_modules/\n.env\ndist/\n');
  write('backend/package.json', JSON.stringify({ scripts: { build: 'tsc' } }));
  write('frontend/package.json', JSON.stringify({ scripts: { build: 'vite build' } }));
  write('backend/node_modules/x/index.js', '');
  write('frontend/node_modules/y/index.js', '');
  write('.env', 'KEY=secret\n');
  write('scripts/dev/ship-checks.sh', '#!/bin/sh\nexit 0\n');
  write('IMPLEMENTATION_PLAN.md', '# Plan\n');
  write('.relay/rules.md', '# House rules\n\n- Every change on its own branch (`feat/…`).\n');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@localhost', '-c', 'user.name=Test', ...args], { cwd: root });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  write('backend/src.ts', 'export {};\n');
  return root;
}

suite('Setting up a project for Relay', () => {
  const made: string[] = [];
  teardown(() => made.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true })));

  test('a project used with an older Relay: what is left to do, what is worth knowing, and nothing changed by looking', async () => {
    const root = oldProject();
    made.push(root);
    const items = await inspectProject(root, { agentErrors: [], buildAtOnce: 3 });
    const by = Object.fromEntries(items.map((item) => [item.id, item]));
    assert.deepStrictEqual(items.map((item) => [item.id, item.state]), [['check', 'todo'], ['copies', 'todo'], ['agents', 'ok'], ['roadmap', 'todo'], ['parallel', 'ok'], ['changes', 'note'], ['branch', 'note']]);
    // Its own check script is offered as the test command
    assert.equal(suggestCheck(root), 'scripts/dev/ship-checks.sh');
    assert.deepStrictEqual(by.check.actions.map((action) => action.id), ['useCheck', 'setCheck']);
    // On the new core Relay ran the project's tests itself when it checked it can be built: nothing is asked about them
    const proved = (await inspectProject(root, { agentErrors: [], buildAtOnce: 3, proved: 'make test' })).find((item) => item.id === 'check');
    assert.deepStrictEqual([proved?.state, proved?.detail, proved?.actions], ['ok', 'Relay tests each build with `make test` (it ran it when it checked that the project can be built).', []]);
    // A build's copy would lack the installed packages and the settings file
    assert.deepStrictEqual(await copiesNeeded(root), { link: ['backend/node_modules', 'frontend/node_modules'], copy: ['.env'] });
    assert.match(by.copies.detail, /missing backend\/node_modules, frontend\/node_modules and \.env/);
    assert.equal(planDocument(root), 'IMPLEMENTATION_PLAN.md');
    assert.equal(by.changes.title, '1 uncommitted change');
    assert.equal(by.branch.title, 'On main');
    // Looking wrote nothing
    assert.equal(fs.existsSync(path.join(root, '.relay', 'worktrees.json')), false);
  });

  test('each fix does its one thing; done ones are then shown as set up', async () => {
    const root = oldProject();
    made.push(root);
    fs.writeFileSync(path.join(root, '.relay', 'worktrees.json'), JSON.stringify({ link: ['shared/cache'], setup: 'npm ci' }));
    await fixCopies(root);
    // (what was there is kept)
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(root, '.relay', 'worktrees.json'), 'utf8')), { link: ['shared/cache', 'backend/node_modules', 'frontend/node_modules'], setup: 'npm ci', copy: ['.env'] });
    const rules = path.join(root, '.relay', 'rules.md');
    fs.writeFileSync(rules, withCheckCommand(fs.readFileSync(rules, 'utf8'), suggestCheck(root) as string));
    assert.equal(await makeBranch(root, 'chore/relay-setup'), null);
    const items = await inspectProject(root, { agentErrors: ['/p/.relay/agents/Old.agent.md: bad'], buildAtOnce: 3 });
    const by = Object.fromEntries(items.map((item) => [item.id, item]));
    assert.deepStrictEqual([by.check.state, by.copies.state, by.agents.state, by.branch], ['ok', 'ok', 'todo', undefined]);
    assert.match(by.check.detail, /`scripts\/dev\/ship-checks\.sh` \(from \.relay\/rules\.md\)/);
    assert.deepStrictEqual(by.agents.actions, [{ id: 'team', label: 'Open Agents' }]);
    assert.equal((await makeBranch(root, 'chore/relay-setup'))?.length ? 'refused' : 'made', 'refused');
  });

  test('a folder not in git: built one at a time, and no copies to set up', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-setup-plain-'));
    made.push(root);
    fs.writeFileSync(path.join(root, 'Makefile'), 'build:\n\tcc x.c\ntest:\n\t./run\n');
    const items = await inspectProject(root, { agentErrors: [], buildAtOnce: 3 });
    assert.deepStrictEqual(items.map((item) => [item.id, item.state]), [['check', 'todo'], ['agents', 'ok'], ['roadmap', 'note'], ['parallel', 'note']]);
    assert.equal(suggestCheck(root), 'make test');
  });

  test('parts whose folder names would need quoting are not put into a suggested command', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-setup-parts-'));
    made.push(root);
    for (const name of ['web app', 'api', 'x;rm']) {
      fs.mkdirSync(path.join(root, name));
      fs.writeFileSync(path.join(root, name, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }));
    }
    assert.equal(suggestCheck(root), 'npm --prefix api test');
  });
});

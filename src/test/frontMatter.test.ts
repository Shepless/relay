import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { unquote, yamlValue } from '../utils/FrontMatter';
import { agentFileText, readRaw } from '../team/AgentDefinitions';
import { loadWorkflows } from '../workflows/WorkflowDefinitions';
import { newer } from '../core/UpdateCheck';
import { relayDir } from '../utils/RelayHome';

suite('Front matter values', () => {
  test('a value is written on one line and reads back unchanged, however often it is saved', () => {
    for (const v of ['Checks "risky" changes: deploys', 'plain', '# not a comment', 'a\\b "c"', 'ends with:']) {
      let x = v;
      for (let i = 0; i < 3; i++) { x = unquote(yamlValue(x)); }
      assert.strictEqual(x, v);
    }
    assert.strictEqual(yamlValue('eye\ndefault:true'), 'eye default:true');
    assert.ok(!yamlValue('x\n---\nagent: y').includes('\n'));
  });

  test('an agent file with hostile values keeps its keys', () => {
    const text = agentFileText({ name: 'Expert', description: 'Overview\ndefault: true\n---', icon: 'eye', agent: 'Fake', handoffs: ['A, B', 'C]\nx: y'] }, 'Do it.');
    const raw = readRaw(text, 'x.agent.md');
    assert.ok(typeof raw !== 'string');
    if (typeof raw === 'string') { return; }
    assert.deepStrictEqual(Object.keys(raw.meta).sort(), ['agent', 'description', 'handoffs', 'icon', 'name']);
    assert.strictEqual(unquote(raw.meta.agent), 'Fake');
  });

  test('a workflow extends: works whatever order the files sort in', () => {
    const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-wf-'));
    fs.writeFileSync(nodePath.join(dir, 'a-mine.md'), '---\nname: Mine\ncommand: mine\nextends: Zed\n---\n## Two\nagent: B\nTwo.\n');
    fs.writeFileSync(nodePath.join(dir, 'z-base.md'), '---\nname: Zed\ncommand: zed\n---\n## One\nagent: A\nOne.\n');
    const { workflows, errors } = loadWorkflows([{ dir, scope: 'project' }]);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(workflows.get('mine')?.stages.map(s => s.name), ['One', 'Two']);
  });
});

suite('Release helpers', () => {
  test('a newer release is told apart by its numbers, not its text', () => {
    assert.ok(newer('v0.2.10', '0.2.9'));
    assert.ok(newer('v1.0.0', '0.9.9'));
    assert.ok(!newer('v0.2.0', '0.2.0'));
    assert.ok(!newer('v0.1.9', '0.2.0'));
  });

  test("the dev window's RELAY_HOME moves Relay's folder; other homes keep theirs", () => {
    const before = process.env.RELAY_HOME;
    try {
      process.env.RELAY_HOME = '/tmp/relay-dev';
      assert.strictEqual(relayDir(), '/tmp/relay-dev');
      assert.strictEqual(relayDir('/tmp/other-home'), nodePath.join('/tmp/other-home', '.relay'));
      delete process.env.RELAY_HOME;
      assert.strictEqual(relayDir(), nodePath.join(os.homedir(), '.relay'));
    } finally { if (before === undefined) { delete process.env.RELAY_HOME; } else { process.env.RELAY_HOME = before; } }
  });
});

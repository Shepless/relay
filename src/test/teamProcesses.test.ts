import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { isExtraProcess, NO_NATIVE_SUBAGENTS } from '../core/SessionManager';
import { loadAgentDefinitions } from '../team/AgentDefinitions';

suite('Runner processes and agent files', () => {
  test('extra instances and runner copies are the processes stopped when their last session closes', () => {
    assert.strictEqual(isExtraProcess('Coder#2'), true);
    assert.strictEqual(isExtraProcess('Reviewer@Antigravity'), true);
    assert.strictEqual(isExtraProcess('Reviewer@Claude Code#2'), true);
    assert.strictEqual(isExtraProcess('Coder'), false);
    assert.strictEqual(isExtraProcess('Claude Code'), false);
  });

  test('the native-subagents instruction names every runner\'s subagent tools', () => {
    for (const t of ['invoke_subagent', 'swarm', 'run_workflow', 'Task', 'Agent', 'handoff']) { assert.ok(NO_NATIVE_SUBAGENTS.includes(t), t); }
  });

  test('a project file extending a built-in is skipped only while the built-in is missing (why built-ins install first)', () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-ext-'));
    const shared = nodePath.join(root, 'shared');
    const project = nodePath.join(root, 'project');
    fs.mkdirSync(shared); fs.mkdirSync(project);
    fs.writeFileSync(nodePath.join(project, 'Security.agent.md'), '---\nextends: Security\n---\nMore.\n');
    const before = loadAgentDefinitions([shared, project]);
    assert.match(before.errors.join('\n'), /no agent of that name/);
    const builtin = nodePath.resolve(__dirname, '..', '..', 'resources', 'team-defaults', 'Security.agent.md');
    fs.copyFileSync(builtin, nodePath.join(shared, 'Security.agent.md'));
    const after = loadAgentDefinitions([shared, project]);
    assert.deepStrictEqual(after.errors, []);
    assert.strictEqual(after.definitions.get('Security')?.nativeSubagents, false);
  });

  test('every shipped specialist and this project\'s agents turn off native subagents', () => {
    const repo = nodePath.resolve(__dirname, '..', '..');
    const { definitions, errors } = loadAgentDefinitions([nodePath.join(repo, 'resources', 'team-defaults'), nodePath.join(repo, '.relay', 'agents')]);
    assert.deepStrictEqual(errors, []);
    for (const [name, def] of definitions) { assert.strictEqual(def.nativeSubagents, false, name); }
    assert.strictEqual(definitions.get('Reviewer')?.model, 'gemini-4-hydrogen');
    assert.strictEqual(definitions.get('Researcher')?.effort, 'low');
  });
});

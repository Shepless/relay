import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { agentDefinitionLayers, loadAgentDefinitions } from '../team/AgentDefinitions';

/** A home with a shared team and a project folder, each with the given agent files. */
function setup(shared: Record<string, string>, project: Record<string, string>) {
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-layers-'));
  const home = nodePath.join(root, 'home');
  const ws = nodePath.join(root, 'ws');
  const write = (dir: string, files: Record<string, string>) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) { fs.writeFileSync(nodePath.join(dir, `${name}.agent.md`), text); }
  };
  write(nodePath.join(home, '.relay', 'agents'), shared);
  write(nodePath.join(ws, '.relay', 'agents'), project);
  return loadAgentDefinitions(agentDefinitionLayers([ws], home));
}

const file = (fields: string, text = '') => `---\n${fields}\n---\n${text}`;
const TEAM = {
  Lead: file('agent: Claude Code\nmodel: opus\ndefault: true\nhandoffs: [Coder, Reviewer]', 'You lead.'),
  Coder: file('agent: Claude Code\nhandoffs: [Reviewer]', 'You code.'),
  Reviewer: file('agent: Antigravity\nread-only: true', 'You review.'),
};

suite('Agent layers', () => {
  test('a project expert joins every agent that hands off, in that project only', () => {
    const { definitions, errors } = setup(TEAM, { 'LTX-Expert': file('agent: Claude Code\ndescription: Knows LTX 2.5', 'You know LTX.') });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(definitions.get('Lead')!.handoffs, ['Coder', 'Reviewer', 'LTX-Expert']);
    assert.deepStrictEqual(definitions.get('Coder')!.handoffs, ['Reviewer', 'LTX-Expert']);
    assert.deepStrictEqual(definitions.get('Reviewer')!.handoffs, []); // it hands off to no one
    assert.strictEqual(definitions.get('LTX-Expert')!.scope, 'project');
    assert.strictEqual(definitions.get('Lead')!.scope, 'shared');
    // Without the project, the shared team is unchanged
    const plain = setup(TEAM, {}).definitions;
    assert.deepStrictEqual(plain.get('Lead')!.handoffs, ['Coder', 'Reviewer']);
  });

  test('extends: changes the shared agent for the project, adding hand-offs and text', () => {
    const { definitions, errors } = setup(TEAM, {
      Lead: file('extends: Lead\neffort: high\nhandoffs: [Trainer]\nknowledge: [ltx25]', 'Ask Trainer before any training run.'),
      Trainer: file('agent: Antigravity', 'You train.'),
    });
    assert.deepStrictEqual(errors, []);
    const lead = definitions.get('Lead')!;
    assert.strictEqual(lead.model, 'opus'); // kept from the shared file
    assert.strictEqual(lead.effort, 'high'); // set by the project
    assert.strictEqual(lead.isDefault, true);
    assert.strictEqual(lead.scope, 'shared');
    assert.strictEqual(lead.extends, 'Lead');
    assert.deepStrictEqual(lead.handoffs, ['Coder', 'Reviewer', 'Trainer']);
    assert.deepStrictEqual(lead.knowledge, ['ltx25']);
    assert.strictEqual(lead.instructions, 'You lead.\n\nAsk Trainer before any training run.');
    assert.strictEqual(lead.files?.length, 2);
  });

  test('extends: under a new name makes a second agent; the base stays', () => {
    const { definitions } = setup(TEAM, { 'Quant-Reviewer': file('name: Quant-Reviewer\nextends: Reviewer', 'Check for look-ahead leakage.') });
    assert.strictEqual(definitions.get('Reviewer')!.instructions, 'You review.');
    const q = definitions.get('Quant-Reviewer')!;
    assert.strictEqual(q.readOnly, true);
    assert.strictEqual(q.agent, 'Antigravity');
    assert.strictEqual(q.scope, 'project');
    assert.ok(definitions.get('Lead')!.handoffs.includes('Quant-Reviewer'));
  });

  test('extends: of an unknown agent is reported', () => {
    const { definitions, errors } = setup(TEAM, { X: file('extends: Nobody') });
    assert.ok(!definitions.has('X'));
    assert.match(errors[0], /extends: Nobody/);
  });
});

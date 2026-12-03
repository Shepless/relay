import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { agentDefinitionDirs, agentDefinitionLayers, loadAgentDefinitions } from '../team/AgentDefinitions';

/** A home with a global team and a project folder containing legacy project agent files. */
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
  return { root, home, ws, loaded: loadAgentDefinitions(agentDefinitionLayers([ws], home)) };
}

const file = (fields: string, text = '') => `---\n${fields}\n---\n${text}`;
const TEAM = {
  Lead: file('agent: Claude Code\nmodel: opus\ndefault: true\nhandoffs: [Coder, Reviewer]', 'You lead.'),
  Coder: file('agent: Claude Code\nhandoffs: [Reviewer]', 'You code.'),
  Reviewer: file('agent: Antigravity\nread-only: true', 'You review.'),
};

suite('Agent layers', () => {
  test('agentDefinitionLayers and agentDefinitionDirs include only the global ~/.relay/agents folder', () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-layers-dirs-'));
    try {
      const home = nodePath.join(root, 'home');
      const ws = nodePath.join(root, 'ws');
      const expectedDir = nodePath.join(home, '.relay', 'agents');
      assert.deepStrictEqual(agentDefinitionLayers([ws], home), [{ dir: expectedDir, scope: 'shared' }]);
      assert.deepStrictEqual(agentDefinitionDirs([ws], home), [expectedDir]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('legacy project agent files and overrides are safely ignored without deleting or mutating them', () => {
    const legacyExpert = file('agent: Claude Code\ndescription: Knows LTX 2.5', 'You know LTX.');
    const legacyOverride = file('extends: Lead\neffort: high\nhandoffs: [Trainer]\nknowledge: [ltx25]', 'Ask Trainer first.');
    const { root, ws, loaded } = setup(TEAM, { 'LTX-Expert': legacyExpert, Lead: legacyOverride });
    try {
      assert.deepStrictEqual(loaded.errors, []);
      assert.deepStrictEqual([...loaded.definitions.keys()].sort(), ['Coder', 'Lead', 'Reviewer']);
      const lead = loaded.definitions.get('Lead')!;
      assert.strictEqual(lead.scope, 'shared');
      assert.strictEqual(lead.effort, undefined);
      assert.deepStrictEqual(lead.handoffs, ['Coder', 'Reviewer']);
      assert.strictEqual(lead.instructions, 'You lead.');
      assert.strictEqual(loaded.definitions.has('LTX-Expert'), false);
      // Legacy files on disk remain untouched
      assert.strictEqual(fs.readFileSync(nodePath.join(ws, '.relay', 'agents', 'LTX-Expert.agent.md'), 'utf8'), legacyExpert);
      assert.strictEqual(fs.readFileSync(nodePath.join(ws, '.relay', 'agents', 'Lead.agent.md'), 'utf8'), legacyOverride);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('global extends: within ~/.relay/agents still resolves and reports unknown bases', () => {
    const { root, loaded } = setup(
      {
        ...TEAM,
        'Quant-Reviewer': file('name: Quant-Reviewer\nextends: Reviewer', 'Check for look-ahead leakage.'),
        Broken: file('extends: Nobody'),
      },
      {},
    );
    try {
      const q = loaded.definitions.get('Quant-Reviewer')!;
      assert.strictEqual(q.readOnly, true);
      assert.strictEqual(q.agent, 'Antigravity');
      assert.strictEqual(q.scope, 'shared');
      assert.strictEqual(q.instructions, 'You review.\n\nCheck for look-ahead leakage.');
      assert.ok(!loaded.definitions.has('Broken'));
      assert.match(loaded.errors[0], /extends: Nobody/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

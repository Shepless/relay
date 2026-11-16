import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { loadWorkflows, matchWorkflow, parseWorkflow, workflowDirs } from '../workflows/WorkflowDefinitions';

const FEATURE = `---
name: Feature
command: feature
---
## Plan
agent: Lead
gate: you
Write a plan.

## Build
agent: Coder
Implement it.

## Review
agent: Reviewer
gate: verdict
on-fail: Build
max-rounds: 2
Review it.
`;

suite('Workflows', () => {
  test('stages, gates, on-fail and rounds parse; instructions are the text under the fields', () => {
    const wf = parseWorkflow(FEATURE, 'feature.md', 'shared');
    assert.ok(typeof wf !== 'string', String(wf));
    assert.deepStrictEqual(wf.stages.map(s => `${s.name}:${s.agent}:${s.gate.kind}:${s.onFail ?? '-'}:${s.maxRounds}`),
      ['Plan:Lead:you:-:3', 'Build:Coder:none:-:3', 'Review:Reviewer:verdict:Build:2']);
    assert.strictEqual(wf.stages[0].instructions, 'Write a plan.');
    assert.strictEqual(wf.command, 'feature');
  });

  test('check gates keep their command; bad gates and on-fail targets are reported', () => {
    const ok = parseWorkflow('## Test\nagent: Test\ngate: check npm test -- --ci\nRun it.', 't.md', 'shared');
    assert.ok(typeof ok !== 'string');
    assert.deepStrictEqual(ok.stages[0].gate, { kind: 'check', command: 'npm test -- --ci' });
    assert.match(String(parseWorkflow('## A\nagent: X\ngate: maybe', 'a.md', 'shared')), /unknown gate "maybe"/);
    assert.match(String(parseWorkflow('## A\nagent: X\non-fail: Nowhere', 'a.md', 'shared')), /on-fail "Nowhere" is not a stage/);
    assert.match(String(parseWorkflow('## A\ngate: you', 'a.md', 'shared')), /no agent/);
  });

  test("a project's extends: replaces stages by name and adds new ones, keeping the rest", () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-wf-'));
    const home = nodePath.join(root, 'home');
    const ws = nodePath.join(root, 'ws');
    fs.mkdirSync(nodePath.join(home, '.relay', 'workflows'), { recursive: true });
    fs.mkdirSync(nodePath.join(ws, '.relay', 'workflows'), { recursive: true });
    fs.writeFileSync(nodePath.join(home, '.relay', 'workflows', 'feature.md'), FEATURE);
    fs.writeFileSync(nodePath.join(ws, '.relay', 'workflows', 'feature.md'), '---\nextends: Feature\n---\n## Review\ngate: check npm test\n\n## Expert check\nagent: LTX-Trainer\ngate: verdict\non-fail: Build\nCheck training changes.\n');
    const { workflows, errors } = loadWorkflows(workflowDirs([ws], home));
    assert.deepStrictEqual(errors, []);
    const wf = workflows.get('feature')!;
    assert.strictEqual(wf.scope, 'project');
    assert.deepStrictEqual(wf.stages.map(s => `${s.name}:${s.agent}:${s.gate.kind}`), ['Plan:Lead:you', 'Build:Coder:none', 'Review:Reviewer:check', 'Expert check:LTX-Trainer:verdict']);
    assert.strictEqual(wf.stages[2].onFail, 'Build', 'kept from the shared stage');
    assert.strictEqual(wf.stages[2].instructions, 'Review it.');
  });

  test('/command <request> starts a workflow; anything else does not', () => {
    const wf = parseWorkflow(FEATURE, 'feature.md', 'shared');
    assert.ok(typeof wf !== 'string');
    const all = new Map([['feature', wf]]);
    assert.deepStrictEqual(matchWorkflow('/feature add dark mode\nwith a toggle', all)?.request, 'add dark mode\nwith a toggle');
    assert.strictEqual(matchWorkflow('/featurex add', all), undefined);
    assert.strictEqual(matchWorkflow('please /feature', all), undefined);
  });

  test('the built-in workflows parse', () => {
    const dir = nodePath.resolve(__dirname, '..', '..', 'resources', 'workflows');
    const { workflows, errors } = loadWorkflows([{ dir, scope: 'shared' }]);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual([...workflows.keys()].sort(), ['bugfix', 'feature', 'paidrun', 'release', 'research']);
    assert.strictEqual(workflows.get('paidrun')!.stages.find(s => s.name === 'Run')!.gate.kind, 'paid');
  });
});

suite('Workflow editor files', () => {
  test("the editor's text reads back as the same workflow (defaults left out)", () => {
    // (required here: the editor module needs vscode, which the unit host provides)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { workflowText } = require('../workflows/WorkflowEditor') as typeof import('../workflows/WorkflowEditor');
    const text = workflowText({
      name: 'Bug fix', command: '', description: 'Reproduce, fix, check',
      stages: [
        { name: 'Reproduce', agent: 'Coder', gate: 'verdict', check: '', onFail: '', maxRounds: '2', instructions: 'Write a failing test.' },
        { name: 'Fix', agent: 'Coder', gate: 'none', check: '', onFail: '', maxRounds: '', instructions: 'Fix it.' },
        { name: 'Check', agent: 'Test', gate: 'check', check: 'npm test', onFail: 'Fix', maxRounds: '', instructions: 'Run the tests.' },
      ],
    });
    assert.strictEqual(text, '---\nname: Bug fix\ndescription: Reproduce, fix, check\ncommand: bug-fix\n---\n## Reproduce\nagent: Coder\ngate: verdict\nmax-rounds: 2\nWrite a failing test.\n\n## Fix\nagent: Coder\nFix it.\n\n## Check\nagent: Test\ngate: check npm test\non-fail: Fix\nRun the tests.\n');
    const wf = parseWorkflow(text, 'bug-fix.md', 'project');
    assert.ok(typeof wf !== 'string', String(wf));
    assert.deepStrictEqual(wf.stages.map(s => `${s.name}:${s.gate.kind}:${s.onFail ?? '-'}:${s.maxRounds}`), ['Reproduce:verdict:-:2', 'Fix:none:-:3', 'Check:check:Fix:3']);
  });
});

suite('Built-in team', () => {
  test('the built-in agents parse, and every agent the built-in workflows name is one of them', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { loadAgentDefinitions } = require('../team/AgentDefinitions') as typeof import('../team/AgentDefinitions');
    const root = nodePath.resolve(__dirname, '..', '..', 'resources');
    const { definitions, errors } = loadAgentDefinitions([{ dir: nodePath.join(root, 'team-defaults'), scope: 'shared' }]);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual([...definitions.keys()].sort(), ['Architect', 'Coder', 'Lead', 'Researcher', 'Reviewer', 'Security', 'Tester', 'Writer']);
    for (const d of definitions.values()) { assert.ok(d.description && d.description.length <= 120, `${d.name}: a short description`); }
    assert.deepStrictEqual(definitions.get('Lead')!.handoffs.filter(h => !definitions.has(h)), [], "Lead's hand-offs are all in the team");
    const { workflows } = loadWorkflows([{ dir: nodePath.join(root, 'workflows'), scope: 'shared' }]);
    const missing = [...workflows.values()].flatMap(w => w.stages.filter(s => !definitions.has(s.agent)).map(s => `${w.command}/${s.name}: ${s.agent}`));
    assert.deepStrictEqual(missing, []);
  });
});

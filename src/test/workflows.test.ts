import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { loadWorkflows, matchWorkflow, parseWorkflow, workflowDirs } from '../workflows/WorkflowDefinitions';
import { clipMiddle, runWorkflow, stagePrompt, unfinishedReason, type GateDecision, type GateCards, type WorkflowDeps } from '../workflows/WorkflowRunner';
import { getAgentConfigs } from '../config/AgentConfig';
import type * as vscode from 'vscode';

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
    assert.deepStrictEqual([...workflows.keys()].sort(), ['bugfix', 'feature', 'paidrun', 'plan-milestone', 'pr', 'release', 'research']);
    assert.deepStrictEqual(workflows.get('pr')!.stages.map(s => s.agent), ['Lead']);
    for (const c of ['feature', 'bugfix']) { assert.strictEqual(workflows.get(c)!.stages.at(-1)!.agent, 'Lead', `${c}: Ship on Lead`); }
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
    assert.deepStrictEqual([...definitions.keys()].sort(), ['Architect', 'Coder', 'Lead', 'Researcher', 'Reviewer', 'Security', 'Tester', 'UIDesigner', 'Writer']);
    for (const d of definitions.values()) { assert.ok(d.description && d.description.length <= 120, `${d.name}: a short description`); }
    assert.deepStrictEqual(definitions.get('Lead')!.handoffs.filter(h => !definitions.has(h)), [], "Lead's hand-offs are all in the team");
    const { workflows } = loadWorkflows([{ dir: nodePath.join(root, 'workflows'), scope: 'shared' }]);
    const missing = [...workflows.values()].flatMap(w => w.stages.filter(s => !definitions.has(s.agent)).map(s => `${w.command}/${s.name}: ${s.agent}`));
    assert.deepStrictEqual(missing, []);
  });

  test('a stage turn that did not end normally is unfinished, unless the user stopped it', () => {
    assert.strictEqual(unfinishedReason({ text: 'ok', changedFiles: [], stopReason: 'end_turn' }, false), undefined);
    assert.strictEqual(unfinishedReason({ text: '', changedFiles: [], stopReason: 'cancelled' }, false), 'cancelled');
    assert.strictEqual(unfinishedReason({ text: '', changedFiles: [], stopReason: 'max_tokens' }, false), 'max_tokens');
    assert.strictEqual(unfinishedReason({ text: '', changedFiles: [], stopReason: 'cancelled' }, true), undefined);
    // (an error fails the stage on its own; an older outcome without a stop reason passes as before)
    assert.strictEqual(unfinishedReason({ text: '', changedFiles: [], error: 'x', stopReason: 'cancelled' }, false), undefined);
    assert.strictEqual(unfinishedReason({ text: 'ok', changedFiles: [] }, false), undefined);
  });

  test('earlier stage results reach the next stage whole up to 40,000 characters; longer ones say what was cut', () => {
    const wf = parseWorkflow(FEATURE, 'feature.md', 'shared');
    assert.ok(typeof wf !== 'string');
    const result = (n: number) => `START${'x'.repeat(n - 8)}END`;
    const whole = result(30_000);
    const p1 = stagePrompt(wf, wf.stages[1], 1, 'do it', [{ stage: 'Plan', agent: 'Lead', round: 1, text: whole }]);
    assert.ok(p1.includes(whole));
    const long = result(60_000);
    const p2 = stagePrompt(wf, wf.stages[1], 1, 'do it', [{ stage: 'Plan', agent: 'Lead', round: 1, text: long }]);
    assert.ok(!p2.includes(long));
    assert.ok(p2.includes('START'), 'keeps the start');
    assert.ok(p2.includes('xEND'), 'keeps the end');
    assert.ok(p2.includes('[... 20,000 of 60,000 characters cut here ...]'), p2.slice(19_000, 21_000));
  });

  /** runWorkflow with stub deps: every stage on the chat's own agent (no instance is claimed). */
  async function drive(stops: Array<{ stopReason: string; text: string; afterToolsText?: string; toolCount?: number }>, answers: GateDecision[]) {
    const agent = Object.keys(getAgentConfigs())[0];
    assert.ok(agent, 'an agent is configured in the test workspace');
    const wf = parseWorkflow(`## Design\nagent: ${agent}\ngate: verdict\nDesign it.\n\n## Next\nagent: ${agent}\nGo on.`, 'w.md', 'shared');
    assert.ok(typeof wf !== 'string', String(wf));
    const prompts: string[] = [];
    const traces: Array<{ kind?: string; parentSession?: string } | undefined> = [];
    const asked: string[] = [];
    const stream = new Proxy({}, { get: () => () => undefined }) as unknown as vscode.ChatResponseStream;
    const deps: WorkflowDeps = {
      sessionManager: { isAgentBusy: () => false, isBusy: () => false, closeSession: async () => undefined } as any,
      runTurn: async (_id, req, _stream, _token, opts) => {
        prompts.push(req.prompt);
        traces.push(opts?.trace);
        const s = stops.shift() ?? { stopReason: 'end_turn', text: 'done' };
        return { metadata: { outcome: { changedFiles: [], ...s } } };
      },
      gates: { ask: async (_s: unknown, _t: unknown, text: string) => { asked.push(text); return answers.shift() ?? { action: 'stop' }; } } as unknown as GateCards,
      chatAgent: agent, chatSessionId: 'chat-1', stream,
      token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { /* none */ } }) } as any,
      autoApprove: () => undefined,
    };
    await runWorkflow(wf, 'the request', deps);
    return { prompts, asked, traces };
  }

  test('every stage turn, nudges included, names the chat\'s session as its parent', async () => {
    const { traces } = await drive([
      { stopReason: 'end_turn', text: 'Looks good.\nVERDICT: APPROVED', afterToolsText: '', toolCount: 1 },
      { stopReason: 'end_turn', text: 'Summary.' },
    ], []);
    assert.deepStrictEqual(traces.map(t => [t?.kind, t?.parentSession]), [['workflow', 'chat-1'], ['nudge', 'chat-1'], ['workflow', 'chat-1']]);
  });

  test('a stage cut off by its runner asks; Send back runs the same stage again', async () => {
    const { prompts, asked } = await drive(
      [{ stopReason: 'cancelled', text: '' }, { stopReason: 'end_turn', text: 'VERDICT: APPROVED' }], [{ action: 'back', note: '' }]);
    assert.strictEqual(asked.length, 1);
    assert.match(asked[0], /did not finish/);
    assert.match(prompts[1], /"Design" stage .*\(round 2\)/);
    assert.match(prompts[1], /cut off/);
    assert.match(prompts[2], /"Next" stage/);
  });

  test('Go on anyway on a verdict stage advances without the verdict gate', async () => {
    const { prompts, asked } = await drive([{ stopReason: 'cancelled', text: 'partial' }], [{ action: 'approve' }]);
    assert.strictEqual(asked.length, 1);
    assert.strictEqual(prompts.length, 2);
    assert.match(prompts[1], /"Next" stage/);
    assert.match(prompts[1], /partial/);
  });

  test('a verdict stage whose verdict came before its last tool step is asked for a summary and keeps its verdict', async () => {
    const { prompts, asked } = await drive([
      { stopReason: 'end_turn', text: 'Looks good.\nVERDICT: APPROVED', afterToolsText: '', toolCount: 1 },
      { stopReason: 'end_turn', text: 'Summary: the design is sound.' },
    ], []);
    assert.strictEqual(prompts.length, 3, 'stage, nudge, next stage');
    assert.match(prompts[1], /no visible summary/);
    assert.match(prompts[1], /VERDICT: APPROVED/, 'the nudge asks for the verdict line');
    assert.strictEqual(asked.length, 0, 'the verdict gate passed: no question');
    assert.match(prompts[2], /"Next" stage/);
    assert.match(prompts[2], /Summary: the design is sound\./);
  });

  test('clipMiddle never cuts a surrogate pair in half', () => {
    const s = '😀'.repeat(100);
    const out = clipMiddle(s, 51);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out), out);
  });
});

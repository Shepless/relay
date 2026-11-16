import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { addFakeAgent, EXT_ID, fixtureTarget, sleep, waitFor } from './helpers';
import type { RelayExtensionApi } from '../extension';
import type { AgentForm } from '../team/AgentEditor';
import { invalidateAgentConfigs, getAgentDefinitions } from '../config/AgentConfig';
import * as assert from 'assert';

// The agent editor: a new agent, a project's expert, a shared agent (with the "every project"
// warning) and a project's changes to it. Nothing is saved: the shared team in ~/.relay is
// the user's own. Run with UI_LABEL=ui-agents UI_WINDOW=RELAY-UI-TEST.

async function shot(name: string): Promise<void> {
  const dir = process.env.RELAY_UI_SIGNAL_DIR;
  if (!dir) { return; }
  fs.writeFileSync(path.join(dir, `${name}.req`), '');
  // (the script answers with the picture, or .skip when it cannot take one: no waiting out a timeout)
  await waitFor(() => fs.existsSync(path.join(dir, `${name}.png`)) || fs.existsSync(path.join(dir, `${name}.skip`)), 15_000, `screenshot ${name}`).catch(() => undefined);
}

const agents = path.join(path.dirname(fixtureTarget()), '.relay', 'agents');
const write = (name: string, lines: string[]) => {
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, `${name}.agent.md`), ['---', ...lines, '---', `${name}'s instructions.`, ''].join('\n'));
};

suite('Agent editor', function () {
  this.timeout(180_000);
  const made = ['UI-Expert', 'UI-Lead', 'UI-Base', 'UI-Saved'];

  suiteSetup(async () => {
    await vscode.extensions.getExtension(EXT_ID)!.activate();
    await addFakeAgent('Fake Agent');
  });
  suiteTeardown(() => {
    fs.rmSync(path.join(path.dirname(fixtureTarget()), '.relay', 'knowledge'), { recursive: true, force: true });
    for (const n of made) { fs.rmSync(path.join(agents, `${n}.agent.md`), { force: true }); }
  });

  test('new agent, expert, shared warning, project-only changes', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('relay.newAgent');
    await sleep(4000);
    await shot('a01-new-agent');

    const area = path.join(path.dirname(fixtureTarget()), '.relay', 'knowledge', 'ui-area');
    fs.mkdirSync(area, { recursive: true });
    fs.writeFileSync(path.join(area, 'README.md'), '---\ntitle: LTX 2.5\ndescription: How LTX 2.5 works\ninclude: []\n---\n');
    fs.writeFileSync(path.join(area, 'architecture.md'), `# Architecture\n\n${'A diffusion transformer. '.repeat(200)}\n`);
    write('UI-Expert', ['name: UI-Expert', 'description: Knows how LTX 2.5 works', 'icon: mortar-board', 'agent: Fake Agent', 'read-only: true', 'fallbacks: [fake-fast, Claude Code/sonnet]', 'knowledge: [ui-area]']);
    await sleep(4000); // (agent configs are cached for 2 s)
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('relay.editAgent', 'UI-Expert');
    await sleep(4000);
    await shot('a02-expert');

    // A shared agent: the warning (nothing is saved). The test run's own Relay folder (RELAY_HOME),
    // never the real ~/.relay; the agent is made here and removed at the end
    const home = path.join(process.env.RELAY_HOME ?? path.join(process.env.HOME ?? '', '.relay'), 'agents');
    fs.mkdirSync(home, { recursive: true });
    const sharedFile = path.join(home, 'UI-Shared.agent.md');
    fs.writeFileSync(sharedFile, '---\nname: UI-Shared\ndescription: A shared test agent\nagent: Fake Agent\n---\nYou are shared.\n');
    const shared = 'UI-Shared';
    await sleep(2500); // (agent configs are cached for 2 s)
    if (shared) {
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      await vscode.commands.executeCommand('relay.editAgent', shared);
      await sleep(4000);
      await shot('a03-shared-warning');
    }

    // A project's changes to an agent (here: one from this project's own folder)
    write('UI-Base', ['name: UI-Base', 'agent: Fake Agent', 'model: fake-fast', 'handoffs: [UI-Expert]']);
    write('UI-Lead', ['name: UI-Lead', 'extends: UI-Base', 'effort: high']);
    await sleep(4000);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('relay.editAgent', 'UI-Lead');
    await sleep(4000);
    await shot('a04-based-on');

    // A project's changes to a shared agent (same name): the fixture's own file, removed afterwards
    if (shared) {
      made.push(shared);
      write(shared, ['extends: ' + shared, 'effort: high']);
      await sleep(2500);
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      await vscode.commands.executeCommand('relay.editAgent', shared);
      await sleep(4000);
      await shot('a05-project-changes');
    }
    fs.rmSync(sharedFile, { force: true });
  });

  test('the workflow editor: a shared workflow (with its warning) and a new one', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('relay.editWorkflow', 'feature');
    await sleep(4000);
    await shot('a06-workflow-editor');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('relay.newWorkflow');
    await sleep(4000);
    await shot('a07-new-workflow');

    // Saving a project workflow: refused while a stage has no agent; then written and loaded
    const api = vscode.extensions.getExtension(EXT_ID)!.exports as RelayExtensionApi;
    const stage = { name: 'Do', agent: '', gate: 'none' as const, check: '', onFail: '', maxRounds: '', instructions: 'Do it.' };
    assert.match(String(await api.workflowEditor.save({ scope: 'project' }, { name: 'UI Flow', command: '', description: '', stages: [stage] }, 'project')), /Pick the agent/);
    const saved = await api.workflowEditor.save({ scope: 'project' }, { name: 'UI Flow', command: '', description: 'A test', stages: [{ ...stage, agent: 'UI-Expert' }] }, 'project');
    assert.ok(typeof saved !== 'string', String(saved));
    const file = path.join(path.dirname(fixtureTarget()), '.relay', 'workflows', 'ui-flow.md');
    assert.match(fs.readFileSync(file, 'utf8'), /^---\nname: UI Flow\ndescription: A test\ncommand: ui-flow\n---\n## Do\nagent: UI-Expert\nDo it\.\n$/);
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  test('the report viewer draws a report and its diagram', async () => {
    const dir = path.join(path.dirname(fixtureTarget()), '.relay', 'reports');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '2026-11-16-ui-report.md');
    fs.writeFileSync(file, '---\ntitle: "UI report"\ndate: 2026-11-16\nkind: research\nagent: Writer\n---\n# UI report\n\n## Summary\n\nThe answer first.\n\n```mermaid\nsequenceDiagram\n  You->>Lead: request\n  Lead->>Coder: build\n  Coder-->>Lead: done\n```\n\n| Step | Result |\n|---|---|\n| Build | done |\n');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('relay.openReport', file);
    await sleep(7000);
    await shot('a08-report-viewer');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('saving: a new expert, then a project-only change to an agent (never the shared files)', async () => {
    const api = vscode.extensions.getExtension(EXT_ID)!.exports as RelayExtensionApi;
    const empty: AgentForm = { name: '', description: '', icon: '', agent: '', model: '', effort: '', mode: '', fallbacks: [], handoffs: [], knowledge: [],
      maxRounds: '', readOnly: '', isDefault: '', nativeSubagents: '', instructions: '' };
    // Not valid: no runner
    assert.match(String(await api.agentEditor.save({ scope: 'project' }, { ...empty, name: 'UI-Saved' }, 'project')), /runs on/);
    const saved = await api.agentEditor.save({ scope: 'project' },
      { ...empty, name: 'UI-Saved', description: 'Knows: things # really', agent: 'Fake Agent', readOnly: 'true', instructions: 'You know things.' }, 'project');
    assert.ok(typeof saved !== 'string', String(saved));
    const file = path.join(agents, 'UI-Saved.agent.md');
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /^---\nname: UI-Saved\ndescription: "Knows: things # really"\nagent: Fake Agent\nread-only: true\n---\nYou know things.\n$/);
    invalidateAgentConfigs();
    const def = getAgentDefinitions().get('UI-Saved')!;
    assert.strictEqual(def.description, 'Knows: things # really');
    assert.strictEqual(def.scope, 'project');
    // A duplicate name in the same folder is refused
    assert.match(String(await api.agentEditor.save({ scope: 'project' }, { ...empty, name: 'UI-Saved', agent: 'Fake Agent' }, 'project')), /already/);
    // Project-only change: an extends file keeps only what was set
    write('UI-Base', ['name: UI-Base', 'agent: Fake Agent', 'model: fake-fast', 'handoffs: [UI-Saved]']);
    const ext = await api.agentEditor.save({ file: path.join(agents, 'UI-Lead.agent.md'), scope: 'project', base: 'UI-Base' },
      { ...empty, name: 'UI-Lead', effort: 'high', instructions: 'Extra.' }, 'project');
    assert.ok(typeof ext !== 'string', String(ext));
    assert.strictEqual(fs.readFileSync(path.join(agents, 'UI-Lead.agent.md'), 'utf8'), '---\nname: UI-Lead\nextends: UI-Base\neffort: high\n---\nExtra.\n');
    invalidateAgentConfigs();
    const lead = getAgentDefinitions().get('UI-Lead')!;
    assert.strictEqual(lead.model, 'fake-fast');
    assert.strictEqual(lead.instructions, "UI-Base's instructions.\n\nExtra.");
  });
});

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

import * as assert from 'node:assert';
import { addFakeAgent, EXT_ID, fixtureTarget, resetFixture, sleep, waitFor, sendToChat } from './helpers';
import { getAgentConfigs } from '../config/AgentConfig';

// The team panel through a real turn of the fake agent (no provider is used):
// idle, waiting for a permission, done. Run with UI_LABEL=ui-team
// scripts/ui-screenshots.sh.

async function shot(name: string): Promise<void> {
  const dir = process.env.RELAY_UI_SIGNAL_DIR;
  if (!dir) { return; }
  fs.writeFileSync(path.join(dir, `${name}.req`), '');
  // (the script answers with the picture, or .skip when it cannot take one: no waiting out a timeout)
  await waitFor(() => fs.existsSync(path.join(dir, `${name}.png`)) || fs.existsSync(path.join(dir, `${name}.skip`)), 15_000, `screenshot ${name}`).catch(() => undefined);
}

suite('Team panel', function () {
  this.timeout(240_000);

  const agentFile = path.join(path.dirname(fixtureTarget()), '.relay', 'agents', 'Tester.agent.md');
  // (a roadmap written for the Plan tab's screenshot, removed again so test-fixtures/ws stays clean)
  const roadmapFile = path.join(path.dirname(fixtureTarget()), '.relay', 'roadmap.md');
  const milestoneDir = path.join(path.dirname(fixtureTarget()), '.relay', 'milestones');
  suiteTeardown(() => {
    resetFixture();
    fs.rmSync(agentFile, { force: true });
    fs.rmSync(roadmapFile, { force: true });
    fs.rmSync(milestoneDir, { recursive: true, force: true });
  });

  test('lanes follow a turn: idle, needs you, done', async () => {
    resetFixture();
    // A fixed title, so the screenshot script finds this window whatever file is open
    await vscode.workspace.getConfiguration('window').update('title', 'RELAY-UI-TEST', vscode.ConfigurationTarget.Global);
    await addFakeAgent('Fake Agent');
    fs.mkdirSync(path.dirname(agentFile), { recursive: true });
    fs.writeFileSync(agentFile, [
      '---', 'name: Tester', 'description: Changes hello.py (the fake agent)', 'icon: beaker', 'agent: Fake Agent', '---',
      'You are a test agent.', '',
    ].join('\n'));
    await vscode.extensions.getExtension(EXT_ID)!.activate();
    // Each agent has a hidden copy on the other runners (used when a chat picks their model)
    assert.ok(getAgentConfigs()['Tester@Claude Code']?.definition?.variantOf === 'Tester', 'Tester@Claude Code exists');

    // The Relay icon in the activity bar opens the right-hand panels and closes the left sidebar;
    // clicking it again hides them
    await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
    await sleep(5500);
    await vscode.commands.executeCommand('workbench.view.extension.relay-client');
    await sleep(2500);
    await shot('t00a-icon-opens');
    await vscode.commands.executeCommand('workbench.view.extension.relay-client');
    await sleep(2500);
    await shot('t00b-icon-toggles');
    await vscode.commands.executeCommand('relay-changes.focus');
    await sleep(2000);
    await shot('t00c-changes-tab');

    // A Relay chat opens as an editor tab; its input has the team button (plain while idle)
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(fixtureTarget()));
    await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
    await vscode.commands.executeCommand('relay.openChat', 'Tester');
    await sleep(4000);
    await shot('t01-chat-tab');

    // The button shows the team panel in the right sidebar
    await vscode.commands.executeCommand('relay.toggleTeam');
    await sleep(2500);
    await shot('t02-team-open');

    // Type into the chat tab's input and send: the fake agent asks before editing
    // The chat tab is in the second editor group: focus it, then its input
    await sendToChat('change the delay in hello.py to 10 seconds');
    await sleep(5000);
    await shot('t03-needs-you');

    const edited = () => fs.readFileSync(fixtureTarget(), 'utf8').includes('sleep(10)');
    for (let i = 0; i < 30 && !edited(); i++) {
      await vscode.commands.executeCommand('workbench.action.chat.acceptTool');
      await sleep(500);
    }
    await waitFor(edited, 20_000, 'the fake agent to write the file');
    await sleep(3000);
    await shot('t04-done');
    // Relay Changes: the edit, grouped under the chat that made it
    await vscode.commands.executeCommand('relay-changes.focus');
    await sleep(1500);
    await shot('t04b-changes');

    // Editing the agent file applies at once: the session's effort and the panel follow the file
    await vscode.commands.executeCommand('relay-team.focus');
    fs.writeFileSync(agentFile, fs.readFileSync(agentFile, 'utf8').replace('agent: Fake Agent', 'agent: Fake Agent\neffort: high'));
    await sleep(2500);
    await shot('t06-effort-edited');

    // A turn in progress: VS Code's own logo is off; the lane shows the animated Relay mark
    await sendToChat('think slowly');
    await sleep(3000);
    await vscode.commands.executeCommand('relay-team.focus');
    await sleep(500);
    await shot('t07-working');
    await sleep(8000);

    // The chat input's Team button opens the Team panel from a closed bar, and from another Relay tab
    await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
    await sleep(800);
    await vscode.commands.executeCommand('relay.toggleTeam');
    await sleep(1500);
    await shot('t08-toggle-from-closed');
    await vscode.commands.executeCommand('relay-changes.focus');
    await sleep(800);
    await vscode.commands.executeCommand('relay.toggleTeam');
    await sleep(1500);
    await shot('t09-toggle-from-changes');

    // Autocomplete in agent files: keys, and values from what Relay knows about the file's runner
    const probe = path.join(path.dirname(agentFile), 'Probe.agent.md');
    fs.writeFileSync(probe, ['---', 'name: Probe', 'agent: Fake Agent', 'model: ', 'fallbacks: [fake-', 'handoffs: [', 'icon: be', 're', '---', ''].join('\n'));
    const doc = await vscode.workspace.openTextDocument(probe);
    const labels = async (line: number) => {
      const list = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', doc.uri, doc.lineAt(line).range.end);
      return list.items.map(i => (typeof i.label === 'string' ? i.label : i.label.label)).slice(0, 8).join(',');
    };
    for (const [line, what] of [[3, 'model'], [4, 'fallbacks'], [5, 'handoffs'], [6, 'icon'], [7, 'keys']] as const) {
      console.log(`COMPLETE ${what}: ${await labels(line)}`);
    }
    fs.rmSync(probe, { force: true });

    // Subscriptions tab: Claude Code's usage is read with /usage (answered locally, no model call)
    await vscode.commands.executeCommand('relay-subscriptions.focus');
    await sleep(12000);
    await shot('t05-subscriptions');

    // The Knowledge tab (named Knowledge in the tab strip), then back to the Dashboard
    await vscode.commands.executeCommand('relay.cockpit.openTab', 'knowledge');
    await sleep(1500);
    await shot('t10a-knowledge-tab');

    // The Plan tab: a roadmap with an active milestone draws as a flow diagram (React Flow)
    fs.mkdirSync(path.join(milestoneDir, 'm1-demo'), { recursive: true });
    fs.writeFileSync(roadmapFile, [
      '---', 'title: Demo Roadmap', '---', '', '# Demo Roadmap', '',
      '## v1: Foundations', '', '- status: shipped', '- The basics.', '',
      '## v2: Live Plan', '', '- status: active', '- sub-roadmap: .relay/milestones/m1-demo/roadmap.md', '- The flow diagram.', '',
      '## v3: Later', '', '- status: scoped', '- What comes next.', '',
    ].join('\n'));
    fs.writeFileSync(path.join(milestoneDir, 'm1-demo', 'roadmap.md'), [
      '---', 'title: v2 Live Plan', 'milestone: m1-demo', '---', '', '# v2 Live Plan', '',
      '- [x] 01-model.md — Board model (depends: none | lanes: src/**)',
      '- [ ] 02-flow.md — Flow diagram (depends: 01-model.md | lanes: webview/**)',
      '- [ ] 03-inspector.md — Inspector drawer (depends: 01-model.md | lanes: webview/**)',
      '- [ ] 04-polish.md — Polish (depends: 02-flow.md, 03-inspector.md | lanes: resources/**)', '',
    ].join('\n'));
    await vscode.commands.executeCommand('relay.cockpit.openTab', 'plan');
    await sleep(3000);
    await shot('t10-plan-flow');
    await vscode.commands.executeCommand('relay.cockpit.openTab', 'dashboard');
    await sleep(1500);
    await shot('t11-dashboard');
  });
});

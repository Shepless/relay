import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { addFakeAgent, EXT_ID, fixtureTarget, resetFixture, sleep, waitFor, sendToChat } from './helpers';

// The side question pane beside a chat, for any runner: one that forks sessions (answers from a
// copy of the chat) and one that cannot (a fresh session given the chat's turns). Either way its
// write attempts are refused. Run with UI_LABEL=ui-side UI_WINDOW=RELAY-UI-TEST.

async function shot(name: string): Promise<void> {
  const dir = process.env.RELAY_UI_SIGNAL_DIR;
  if (!dir) { return; }
  fs.writeFileSync(path.join(dir, `${name}.req`), '');
  // (the script answers with the picture, or .skip when it cannot take one: no waiting out a timeout)
  await waitFor(() => fs.existsSync(path.join(dir, `${name}.png`)) || fs.existsSync(path.join(dir, `${name}.skip`)), 15_000, `screenshot ${name}`).catch(() => undefined);
}

const agents = path.join(path.dirname(fixtureTarget()), '.relay', 'agents');
const agentFile = (name: string, runner: string) => {
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, `${name}.agent.md`), ['---', `name: ${name}`, 'icon: beaker', `agent: ${runner}`, '---', 'You are a test agent.', ''].join('\n'));
};

async function chatAndAsk(agent: string, label: string): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(fixtureTarget()));
  await vscode.commands.executeCommand('relay.openChat', agent);
  await sleep(4000);
  await sendToChat('where are you?');
  await sleep(5000);
  // As the chat's button does: with the chat's session resource
  const api = vscode.extensions.getExtension(EXT_ID)!.exports as { relayChats(): Array<{ id: string; updatedAt: number }> };
  const latest = api.relayChats().sort((a, b) => b.updatedAt - a.updatedAt)[0];
  await vscode.commands.executeCommand('relay.sideQuestion', latest ? { sessionResource: vscode.Uri.from({ scheme: 'relay', path: `/${latest.id}` }) } : undefined);
  await sleep(2500);
  await shot(`s${label}a-pane-open`);
  await vscode.commands.executeCommand('relay.sideQuestion.ask', 'Where are you up to?');
  await sleep(2500);
  await shot(`s${label}b-answered`);
}

suite('Side questions', function () {
  this.timeout(300_000);
  suiteTeardown(() => {
    resetFixture();
    for (const n of ['Asker', 'Plain']) { fs.rmSync(path.join(agents, `${n}.agent.md`), { force: true }); }
  });

  test('a side pane answers about the chat on any runner, read-only', async () => {
    resetFixture();
    await vscode.workspace.getConfiguration('window').update('title', 'RELAY-UI-TEST', vscode.ConfigurationTarget.Global);
    await addFakeAgent('Fake Agent');
    await addFakeAgent('Fake NoFork', 'fake-agent.mjs', ['--no-fork']);
    agentFile('Asker', 'Fake Agent');
    agentFile('Plain', 'Fake NoFork');
    await vscode.extensions.getExtension(EXT_ID)!.activate();
    await sleep(2000);

    await chatAndAsk('Asker', '1');   // runner forks: answers from a copy of the chat
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await chatAndAsk('Plain', '2');   // runner cannot fork: a fresh session with the chat's turns
  });
});

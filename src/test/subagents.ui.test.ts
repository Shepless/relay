import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { addFakeAgent, EXT_ID, fixtureTarget, resetFixture, sleep, waitFor } from './helpers';

// A runner's own subagents (Claude Code's Agent tool, played by the fake agent):
// shown as a block in the chat and a sub-row in the team panel, and disallowed
// by `native-subagents: false`. Run with UI_LABEL=ui-subagents UI_WINDOW=RELAY-UI-TEST.

async function shot(name: string): Promise<void> {
  const dir = process.env.RELAY_UI_SIGNAL_DIR;
  if (!dir) { return; }
  fs.writeFileSync(path.join(dir, `${name}.req`), '');
  // (the script answers with the picture, or .skip when it cannot take one: no waiting out a timeout)
  await waitFor(() => fs.existsSync(path.join(dir, `${name}.png`)) || fs.existsSync(path.join(dir, `${name}.skip`)), 15_000, `screenshot ${name}`).catch(() => undefined);
}

async function send(text: string): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.chat.focusInput');
  await vscode.commands.executeCommand('type', { text });
  await vscode.commands.executeCommand('workbench.action.chat.submit');
}

suite('Runner-own subagents', function () {
  this.timeout(240_000);

  const dir = path.join(path.dirname(fixtureTarget()), '.relay', 'agents');
  const files = ['Scout', 'Strict'].map(n => path.join(dir, `${n}.agent.md`));
  suiteTeardown(() => { resetFixture(); files.forEach(f => fs.rmSync(f, { force: true })); });

  test('a native subagent gets a block and a sub-row; native-subagents: false disallows it', async () => {
    resetFixture();
    await vscode.workspace.getConfiguration('window').update('title', 'RELAY-UI-TEST', vscode.ConfigurationTarget.Global);
    await addFakeAgent('Fake Agent');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(files[0], ['---', 'name: Scout', 'description: Delegates to its runner\'s own subagents', 'icon: search', 'agent: Fake Agent', '---', 'Test agent.', ''].join('\n'));
    fs.writeFileSync(files[1], ['---', 'name: Strict', 'description: Not allowed its own subagents', 'icon: lock', 'agent: Fake Agent', 'native-subagents: false', '---', 'Test agent.', ''].join('\n'));
    await vscode.extensions.getExtension(EXT_ID)!.activate();

    await vscode.commands.executeCommand('relay.openChat', 'Scout');
    await sleep(3000);
    await vscode.commands.executeCommand('relay.toggleTeam');
    await sleep(1500);
    await send('delegate: find where the delay is set');
    await sleep(3500);
    await shot('n01-native-running');
    await sleep(8000);
    await shot('n02-native-done');

    await vscode.commands.executeCommand('relay.openChat', 'Strict');
    await sleep(3000);
    await send('delegate: find where the delay is set');
    await sleep(4000);
    await shot('n03-disallowed');
  });
});

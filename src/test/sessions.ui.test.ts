import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { addFakeAgent, EXT_ID, sleep, waitFor } from './helpers';

// The sessions panel: Relay's chats and sessions started outside Relay (the fake
// agent's "CLI" sessions, one in another folder). Continuing an external one runs
// it in its own folder and moves it to Relay. Run with UI_LABEL=ui-sessions UI_WINDOW=RELAY-UI-TEST.

async function shot(name: string): Promise<void> {
  const dir = process.env.RELAY_UI_SIGNAL_DIR;
  if (!dir) { return; }
  fs.writeFileSync(path.join(dir, `${name}.req`), '');
  // (the script answers with the picture, or .skip when it cannot take one: no waiting out a timeout)
  await waitFor(() => fs.existsSync(path.join(dir, `${name}.png`)) || fs.existsSync(path.join(dir, `${name}.skip`)), 15_000, `screenshot ${name}`).catch(() => undefined);
}

suite('Sessions panel', function () {
  this.timeout(300_000);

  test('external sessions are listed by runner and continue in their own folder', async () => {
    await vscode.workspace.getConfiguration('window').update('title', 'RELAY-UI-TEST', vscode.ConfigurationTarget.Global);
    await addFakeAgent('Fake Agent');
    await vscode.extensions.getExtension(EXT_ID)!.activate();

    // VS Code's Chat view: no sessions list of its own (Relay's tab has them), just a chat
    await vscode.commands.executeCommand('workbench.action.chat.open');
    await sleep(2500);
    await shot('x00-chat-tab');

    await vscode.commands.executeCommand('relay-history.focus');
    await sleep(15000);
    await shot('x01-sessions');

    // Continue the session started in another project, as a click in the panel does:
    // the chat opens beside the code and the right sidebar shows the team
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path.join(vscode.workspace.workspaceFolders![0].uri.fsPath, 'hello.py')));
    const chatTabs = () => vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(tab => tab.input instanceof (vscode as unknown as { TabInputChat: new () => unknown }).TabInputChat).length;
    const before = chatTabs();
    await vscode.commands.executeCommand('relay.openSession', 'ext-cli-parser');
    await waitFor(() => chatTabs() > before || undefined, 20_000, 'the session to open as a chat tab');
    await sleep(3000);
    await vscode.commands.executeCommand('workbench.action.chat.focusInput');
    await shot('x02-opened');
    await vscode.commands.executeCommand('type', { text: 'where are you?' });
    await vscode.commands.executeCommand('workbench.action.chat.submit');
    await sleep(5000);
    await shot('x03-continued');

    await vscode.commands.executeCommand('relay-history.focus');
    await sleep(3000);
    await shot('x04-moved-to-relay');

    // Rename the continued chat; archive an external one (it goes to the Archived section)
    await vscode.commands.executeCommand('relay.renameChat', 'ext-cli-parser', 'Parser work');
    await vscode.commands.executeCommand('relay.archiveChat', 'ext-cli-login');
    await vscode.commands.executeCommand('relay-history.focus');
    await sleep(2500);
    await shot('x04b-renamed-archived');
    await vscode.commands.executeCommand('relay.restoreChat', 'ext-cli-login');

    // New Relay chat (Cmd+Shift+;): beside the code, then a second one joins the same group
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path.join(vscode.workspace.workspaceFolders![0].uri.fsPath, 'hello.py')));
    await vscode.commands.executeCommand('relay.newChat');
    await sleep(4000);
    await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
    await vscode.commands.executeCommand('relay.newChat');
    await sleep(4000);
    console.log(`GROUPS ${vscode.window.tabGroups.all.map(g => g.tabs.map(tab => tab.label).join(' | ')).join(' || ')}`);
    await shot('x05-new-chats');
  });
});

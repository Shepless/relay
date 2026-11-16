import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { EXT_ID, sleep, waitFor } from './helpers';

// Relay's models in VS Code's own model picker, with the real runners from the
// default settings (no prompt is sent: runners are only asked for their model
// lists) and the agent files in ~/.relay/agents. Run with the `ui-models`
// label through scripts/ui-screenshots.sh (UI_LABEL=ui-models).

async function shot(name: string): Promise<void> {
  const dir = process.env.RELAY_UI_SIGNAL_DIR;
  if (!dir) { return; }
  fs.writeFileSync(path.join(dir, `${name}.req`), '');
  // (the script answers with the picture, or .skip when it cannot take one: no waiting out a timeout)
  await waitFor(() => fs.existsSync(path.join(dir, `${name}.png`)) || fs.existsSync(path.join(dir, `${name}.skip`)), 15_000, `screenshot ${name}`).catch(() => undefined);
}

suite('Relay models in the model picker', function () {
  this.timeout(240_000);

  test('models load, picker shows, agents switch the model', async () => {
    // agy may be missing from the test's PATH; use the user's install when there is one
    const agy = path.join(process.env.HOME ?? '', '.local', 'bin', 'agy');
    if (fs.existsSync(agy)) {
      const config = vscode.workspace.getConfiguration('relay');
      await config.update('agents', { ...config.get('agents'), Antigravity: { command: agy, args: ['acp'], env: {} } }, vscode.ConfigurationTarget.Global);
    }
    // As in real use: Relay starts on its own at startup; nothing asks for models first
    await waitFor(() => vscode.extensions.getExtension(EXT_ID)!.isActive || undefined, 60_000, 'Relay to start at startup');
    await vscode.commands.executeCommand('workbench.action.chat.open');
    await sleep(1500);
    void vscode.commands.executeCommand('workbench.action.chat.openSessionTargetPicker');
    await sleep(2000);
    await shot('m00-chat-types');
    await vscode.commands.executeCommand('workbench.action.chat.open');

    const models = await waitFor(async () => {
      const m = await vscode.lm.selectChatModels({ vendor: 'relay' });
      return m.some(x => x.id.startsWith('Antigravity::')) && m.some(x => x.id.startsWith('Claude Code::')) ? m : undefined;
    }, 120_000, 'Relay models from both runners').catch(async e => {
      const m = await vscode.lm.selectChatModels({ vendor: 'relay' });
      console.log(`RELAY MODELS after timeout (${m.length}): ${m.map(x => x.id).join(', ')}`);
      throw e;
    });
    console.log(`RELAY MODELS (${models.length}): ${models.map(m => `${m.name} [${m.id}]`).join(', ')}`);

    await vscode.commands.executeCommand('relay.openChat', 'Lead');
    await sleep(5000);
    await shot('m01-lead-chat');

    void vscode.commands.executeCommand('workbench.action.chat.openModelPicker');
    await sleep(2500);
    await shot('m02-model-picker');

    await vscode.commands.executeCommand('relay.openChat', 'Reviewer');
    await sleep(5000);
    await shot('m03-reviewer-chat');

    void vscode.commands.executeCommand('workbench.action.chat.openModelPicker');
    await sleep(2500);
    await shot('m04-reviewer-picker');
  });
});

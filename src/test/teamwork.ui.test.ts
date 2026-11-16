import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { addFakeAgent, EXT_ID, fixtureTarget, resetFixture, sendToChat, sleep, waitFor } from './helpers';

// Team features through the fake agent (no real runner is prompted):
// a usage-limit retry on the fallback model, a read-only agent, hand-offs with the
// summary card and next steps, and the hand-off round cap.
// Run with UI_LABEL=ui-teamwork UI_WINDOW=RELAY-UI-TEST.

async function shot(name: string): Promise<void> {
  const dir = process.env.RELAY_UI_SIGNAL_DIR;
  if (!dir) { return; }
  fs.writeFileSync(path.join(dir, `${name}.req`), '');
  await waitFor(() => fs.existsSync(path.join(dir, `${name}.png`)), 15_000, `screenshot ${name}`).catch(() => undefined);
}

const agents = path.join(path.dirname(fixtureTarget()), '.relay', 'agents');
const NAMES = ['Limited', 'Watcher', 'Boss', 'Helper'];
function agentFile(name: string, extra: string[]): void {
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, `${name}.agent.md`), ['---', `name: ${name}`, 'icon: beaker', 'agent: Fake Agent', ...extra, '---', 'You are a test agent.', ''].join('\n'));
}

async function ask(agent: string, text: string, wait: number): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(fixtureTarget()));
  await vscode.commands.executeCommand('relay.openChat', agent);
  await sleep(4000);
  await sendToChat(text);
  await sleep(wait);
}

suite('Teamwork', function () {
  this.timeout(400_000);
  suiteTeardown(() => {
    resetFixture();
    for (const n of NAMES) { fs.rmSync(path.join(agents, `${n}.agent.md`), { force: true }); }
  });

  test('fallbacks, read-only, hand-off summary and round cap', async () => {
    resetFixture();
    await vscode.workspace.getConfiguration('window').update('title', 'RELAY-UI-TEST', vscode.ConfigurationTarget.Global);
    await addFakeAgent('Fake Agent');
    agentFile('Limited', ['model: fake-smart', 'fallbacks: [fake-fast]']);
    agentFile('Watcher', ['read-only: true']);
    agentFile('Helper', ['description: Edits files']);
    agentFile('Boss', ['handoffs: [Helper, Watcher]', 'max-rounds: 2']);
    await vscode.extensions.getExtension(EXT_ID)!.activate();
    await sleep(3000);

    // fake-smart fails on a usage limit: the turn is retried on fake-fast
    await ask('Limited', 'hit the limit', 6000);
    await shot('w1-fallback');

    // A read-only agent's edit is refused, even with Auto-approve on
    await ask('Watcher', 'change the delay in hello.py to 10 seconds', 6000);
    await shot('w2-read-only');
    console.log(`READONLY_FILE_UNCHANGED ${!fs.readFileSync(fixtureTarget(), 'utf8').includes('sleep(10)')}`);

    // Hand-offs: Helper edits, Watcher reviews, then a third Helper round is over the cap (2)
    await ask('Boss', [
      'hand off to Helper: change the delay in hello.py to 10 seconds',
      'hand off to Watcher: review hello.py',
      'hand off to Helper: tidy hello.py',
      'hand off to Helper: one more pass on hello.py',
    ].join('\n'), 2000);
    // Accept the edit confirmations as they come (this window's chats may not auto-approve)
    for (let i = 0; i < 40; i++) {
      await vscode.commands.executeCommand('workbench.action.chat.acceptTool');
      await sleep(500);
    }
    await sleep(2000);
    await shot('w3-summary');
  });
});

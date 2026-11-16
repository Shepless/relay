import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

import type { RelayExtensionApi } from '../extension';

/** Shared setup for the e2e and UI suites (fake agent + fixture workspace). */

export const EXT_ID = 'shepless.relay';
/** Content of test-fixtures/ws/hello.py; the fake agent changes sleep(2) to sleep(10). */
export const ORIGINAL = 'import time\n\n\ndef main():\n    time.sleep(2)\n    print("hi")\n';

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export async function waitFor<T>(
  fn: () => T | undefined | Promise<T | undefined>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) { return v; }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Absolute path of the fixture file the fake agent edits. */
export function fixtureTarget(): string {
  const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!ws) { throw new Error('test must run with the test-fixtures/ws workspace folder'); }
  return vscode.Uri.file(path.join(ws, 'hello.py')).fsPath;
}

export function resetFixture(): void {
  fs.writeFileSync(fixtureTarget(), ORIGINAL);
}

/** Activate the extension, configure the fake agent and connect to it. */
export async function connectFakeAgent(
  settings: Record<string, unknown> = {},
  agentName = 'Fake Agent',
  script = 'fake-agent.mjs',
): Promise<RelayExtensionApi> {
  const api = await vscode.extensions.getExtension<RelayExtensionApi>(EXT_ID)!.activate();
  await addFakeAgent(agentName, script);
  const config = vscode.workspace.getConfiguration('relay');
  for (const [key, value] of Object.entries(settings)) {
    await config.update(key, value, vscode.ConfigurationTarget.Global);
  }
  await vscode.commands.executeCommand('relay.connectAgent', agentName);
  return api;
}

/** Configure a fake agent (a script in test-fixtures) under `agentName` without connecting to it. */
export async function addFakeAgent(agentName: string, script = 'fake-agent.mjs', extraArgs: string[] = []): Promise<void> {
  const repo = path.resolve(path.dirname(fixtureTarget()), '..', '..');
  const config = vscode.workspace.getConfiguration('relay');
  // Add to the fake agents configured so far (an open agent session may still use them)
  const existing = config.inspect<Record<string, unknown>>('agents')?.globalValue ?? {};
  await config.update('agents', {
    ...existing,
    [agentName]: {
      command: process.env.RELAY_E2E_NODE || 'node',
      args: [path.join(repo, 'test-fixtures', script), ...extraArgs],
    },
  }, vscode.ConfigurationTarget.Global);
}

/**
 * Send a prompt in the Relay chat tab. Its input is focused first (the submit command
 * sends to the last focused chat).
 */
export async function sendToChat(text: string): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await vscode.commands.executeCommand('workbench.action.focusSecondEditorGroup');
    await vscode.commands.executeCommand('workbench.action.chat.focusInput');
    await sleep(800);
    if (chatTabActive()) { break; }
  }
  if (!chatTabActive()) {
    const groups = vscode.window.tabGroups.all.map(g => `${g.isActive ? '*' : ''}[${g.tabs.map(t => t.label).join(', ')}]`).join(' ');
    throw new Error(`the chat input never took focus (groups: ${groups}; active editor ${vscode.window.activeTextEditor?.document.uri.fsPath})`);
  }
  // The text goes with the command (no simulated typing: keystrokes are lost when the window is not focused)
  await vscode.commands.executeCommand('workbench.action.chat.submit', { inputValue: text });
}

/** Whether the active editor group's active tab is a chat (VS Code keeps reporting the last text editor as active). */
export function chatTabActive(): boolean {
  const ChatInput = (vscode as unknown as { TabInputChat?: new () => unknown }).TabInputChat;
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  return !!tab && !!ChatInput && tab.input instanceof ChatInput;
}

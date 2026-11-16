import * as vscode from 'vscode';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Whether the active editor tab is a chat (VS Code keeps reporting the last text editor as active). */
function chatTabActive(): boolean {
  const ChatInput = (vscode as unknown as { TabInputChat?: new () => unknown }).TabInputChat;
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  return !!tab && !!ChatInput && tab.input instanceof ChatInput;
}

/**
 * A new Relay chat with `agent`, and `text` sent in it. It waits for the chat tab to be the
 * active one (not a fixed pause), so the text never goes to another chat's input; if the chat
 * does not appear, the text is copied for pasting instead of being sent somewhere else.
 */
export async function openChatAndSend(agent: string | undefined, text: string): Promise<void> {
  await vscode.commands.executeCommand('relay.openChat', agent);
  const end = Date.now() + 5000;
  while (!chatTabActive() && Date.now() < end) { await sleep(100); }
  if (!chatTabActive()) {
    await vscode.env.clipboard.writeText(text);
    void vscode.window.showWarningMessage(`Relay: the ${agent ?? 'new'} chat did not open in time, so nothing was sent. The message is copied: paste it in the chat.`);
    return;
  }
  await vscode.commands.executeCommand('workbench.action.chat.focusInput');
  await sleep(300); // (the new chat's input takes the focus)
  await vscode.commands.executeCommand('workbench.action.chat.submit', { inputValue: text });
}

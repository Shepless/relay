import * as vscode from 'vscode';

const ORDINALS = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'];

/**
 * Whether a tab shows a chat. VS Code reports chat editors as an empty TabInputChat
 * (no resource), so any chat tab counts, along with tabs of this chat session scheme.
 */
export function isChatTab(tab: vscode.Tab, scheme: string): boolean {
  const ChatInput = (vscode as { TabInputChat?: new (...a: never[]) => unknown }).TabInputChat;
  if (ChatInput && tab.input instanceof ChatInput) { return true; }
  const input = tab.input as { uri?: vscode.Uri; resource?: vscode.Uri } | undefined;
  return (input?.uri ?? input?.resource)?.scheme === scheme;
}

/**
 * Make the editor group chats belong in the active one: the group that already
 * holds chat tabs, else a new group to the right of the code (or the current
 * group when it is empty). VS Code opens a new chat in the active group.
 */
export async function focusChatGroup(scheme: string): Promise<void> {
  const groups = vscode.window.tabGroups.all;
  const chatGroup = groups.find(g => g.tabs.some(t => isChatTab(t, scheme)));
  if (chatGroup) {
    const index = groups.indexOf(chatGroup);
    if (index < ORDINALS.length) { await vscode.commands.executeCommand(`workbench.action.focus${ORDINALS[index]}EditorGroup`); }
    return;
  }
  if (vscode.window.tabGroups.activeTabGroup.tabs.length) {
    await vscode.commands.executeCommand('workbench.action.newGroupRight');
  }
}

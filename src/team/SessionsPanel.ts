import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import * as os from 'node:os';

import type { StoredChat } from '../chat/RelayChatStore';
import { focusChatGroup } from './ChatPlacement';

export const SESSIONS_VIEW_ID = 'relay-history';

/** What the panel needs from the Relay chat type (RelayChatSessions). */
export interface SessionsSource {
  list(): StoredChat[];
  refreshChats(connect?: boolean): Promise<StoredChat[]>;
  onDidChangeChats: vscode.Event<void>;
  renameChat(id: string, label: string): Promise<void>;
  setArchived(id: string, archived: boolean): Promise<void>;
  deleteChat(id: string): Promise<void>;
  /** URI scheme of Relay chats (`<scheme>:/<id>` opens one). */
  scheme: string;
}

interface Row {
  id: string;
  title: string;
  agent?: string;
  folder?: string;
  folderLabel?: string;
  /** Session belongs to another folder than this workspace. */
  elsewhere: boolean;
  updatedAt: number;
  turns: number;
}

/**
 * The sessions panel: Relay's own chats, and sessions started outside Relay in a
 * runner's CLI (by runner, with their folder). Opening an external one continues it
 * in Relay, in its own folder, and it moves to the Relay section.
 */
export class SessionsPanel implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private readonly subs: vscode.Disposable[] = [];
  private refreshing = false;

  constructor(private readonly extensionUri: vscode.Uri, private readonly source: SessionsSource) {
    this.subs.push(source.onDidChangeChats(() => this.post()));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'resources');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    this.subs.push(
      view.webview.onDidReceiveMessage(async (m: { type: string; id?: string }) => {
        if (m.type === 'ready') { this.post(); void this.refresh(false); }
        if (m.type === 'refresh') { await this.refresh(true); }
        if (m.type === 'open' && m.id) { await vscode.commands.executeCommand('relay.openSession', m.id); }
        if (m.type === 'new') { await vscode.commands.executeCommand('relay.newChat'); }
        if (m.type === 'rename' && m.id) { await this.rename(m.id); }
        if (m.type === 'archive' && m.id) { await this.source.setArchived(m.id, true); }
        if (m.type === 'restore' && m.id) { await this.source.setArchived(m.id, false); }
        if (m.type === 'delete' && m.id) { await this.remove(m.id); }
      }),
      view.onDidChangeVisibility(() => { if (view.visible) { this.post(); void this.refresh(false); } }),
      view.onDidDispose(() => { this.view = undefined; }),
    );
    // Loaded after the listener is in place: the page's first message ("ready") is never missed
    view.webview.html = this.html(view.webview, media);
  }

  /**
   * Open a chat as a tab: in the editor group that already holds chat tabs, else beside
   * the code; then the right sidebar shows the team panel and the chat input has focus.
   * (VS Code offers extensions no way to open a given chat inside its Chat view.)
   */
  async openSession(id: string): Promise<void> {
    const uri = vscode.Uri.from({ scheme: this.source.scheme, path: `/${id}` });
    await focusChatGroup(this.source.scheme);
    await vscode.commands.executeCommand('vscode.open', uri, { viewColumn: vscode.ViewColumn.Active, preview: false });
    await vscode.commands.executeCommand('relay-team.focus');
    await vscode.commands.executeCommand('workbench.action.chat.focusInput');
  }

  private async rename(id: string): Promise<void> {
    const chat = this.source.list().find(c => c.id === id);
    const label = await vscode.window.showInputBox({ title: 'Rename chat', value: chat?.label, valueSelection: [0, chat?.label.length ?? 0] });
    if (label?.trim()) { await this.source.renameChat(id, label); }
  }

  private async remove(id: string): Promise<void> {
    const chat = this.source.list().find(c => c.id === id);
    const ok = await vscode.window.showWarningMessage(`Delete "${chat?.label ?? 'this chat'}" from Relay?`, {
      modal: true, detail: 'Its transcript in Relay goes. The agent\'s own saved session (in its CLI) is not touched.',
    }, 'Delete');
    if (ok === 'Delete') { await this.source.deleteChat(id); }
  }

  /** Re-list sessions, starting runners that are not running to list theirs. */
  /** Re-list sessions; `connect` (the refresh button) starts runners that are not running to list theirs. */
  private async refresh(connect: boolean): Promise<void> {
    if (this.refreshing) { return; }
    this.refreshing = true;
    void this.view?.webview.postMessage({ type: 'busy', busy: true });
    try {
      await this.source.refreshChats(connect);
    } finally {
      this.refreshing = false;
      void this.view?.webview.postMessage({ type: 'busy', busy: false });
      this.post();
    }
  }

  private post(): void {
    // (sent even while hidden: a retained page then shows the latest state at once)
    if (!this.view) { return; }
    const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const home = os.homedir();
    const row = (c: StoredChat): Row => ({
      id: c.id,
      title: c.label,
      agent: c.agentName,
      folder: c.sessionCwd,
      folderLabel: c.sessionCwd ? (c.sessionCwd.startsWith(home) ? `~${c.sessionCwd.slice(home.length)}` : c.sessionCwd) : undefined,
      elsewhere: !!c.sessionCwd && c.sessionCwd !== workspace,
      updatedAt: c.updatedAt,
      turns: c.turns.length,
    });
    const chats = this.source.list().sort((a, b) => b.updatedAt - a.updatedAt);
    const live = chats.filter(c => !c.archived);
    const relay = live.filter(c => !c.external && (c.turns.length || c.imported || c.pendingPrompt)).slice(0, 100).map(row);
    const external: Record<string, Row[]> = {};
    for (const c of live.filter(c => c.external)) { (external[c.agentName ?? 'Other'] ??= []).push(row(c)); }
    const archived = chats.filter(c => c.archived).map(row);
    void this.view.webview.postMessage({ type: 'state', relay, external, archived, now: Date.now() });
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const uri = (...p: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(media, ...p));
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${uri('codicons', 'codicon.css')}">
<link rel="stylesheet" href="${uri('common', 'base.css')}">
<link rel="stylesheet" href="${uri('team', 'sessions.css')}">
<title>Sessions</title>
</head>
<body>
<main id="root" aria-live="polite"></main>
<script nonce="${nonce}" src="${uri('team', 'sessions.js')}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.subs.forEach(s => s.dispose());
  }
}

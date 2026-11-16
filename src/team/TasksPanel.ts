import * as vscode from 'vscode';
import * as crypto from 'node:crypto';

import type { TaskQueue } from './TaskQueue';
import { getAgentDefinitions } from '../config/AgentConfig';

export const TASKS_VIEW_ID = 'relay-tasks';

/** The Tasks tab: queue tasks for the team, watch them run, open their chats. */
export class TasksPanel implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly extensionUri: vscode.Uri, private readonly queue: TaskQueue) {
    this.subs.push(queue.onDidChange(() => this.post()));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'resources');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    this.subs.push(
      view.webview.onDidReceiveMessage((m: { type: string; id?: string; text?: string; agent?: string; by?: -1 | 1 }) => {
        const q = this.queue;
        if (m.type === 'ready') { this.post(); }
        if (m.type === 'add' && m.text?.trim() && m.agent) { q.add(m.text, m.agent); }
        if (m.type === 'open' && m.id) { void vscode.commands.executeCommand('relay.openSession', q.list().find(t => t.id === m.id)?.chatId); }
        if (m.type === 'stop' && m.id) { q.stop(m.id); }
        if (m.type === 'retry' && m.id) { q.retry(m.id); }
        if (m.type === 'remove' && m.id) { q.remove(m.id); }
        if (m.type === 'move' && m.id && m.by) { q.move(m.id, m.by); }
        if (m.type === 'pause') { q.setPaused(!q.isPaused()); }
        if (m.type === 'clear') { q.clearFinished(); }
      }),
      view.onDidChangeVisibility(() => { if (view.visible) { this.post(); } }),
      view.onDidDispose(() => { this.view = undefined; }),
    );
    // Loaded after the listener is in place: the page's first message ("ready") is never missed
    view.webview.html = this.html(view.webview, media);
  }

  private post(): void {
    // (sent even while hidden: a retained page then shows the latest state at once)
    if (!this.view) { return; }
    const defs = [...getAgentDefinitions().values()];
    const agents = defs.map(d => ({ name: d.name, icon: d.icon ?? 'person', isDefault: d.isDefault }));
    void this.view.webview.postMessage({ type: 'state', tasks: this.queue.list(), paused: this.queue.isPaused(), agents, now: Date.now() });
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
<link rel="stylesheet" href="${uri('team', 'tasks.css')}">
<title>Tasks</title>
</head>
<body>
<form id="add" class="add">
  <textarea id="text" rows="3" placeholder="Describe a task for the team (⌘⏎ to add)" aria-label="New task"></textarea>
  <div class="add-row">
    <label class="agent-pick"><span>Agent</span><select id="agent" aria-label="Agent"></select></label>
    <button class="primary" type="submit">Add task</button>
  </div>
</form>
<main id="root" aria-live="polite"></main>
<script nonce="${nonce}" src="${uri('team', 'tasks.js')}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.subs.forEach(s => s.dispose());
  }
}

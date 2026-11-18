import * as vscode from 'vscode';
import { getWorkflows } from '../workflows/Workflows';

import type { TaskQueue } from './TaskQueue';
import { getAgentDefinitions } from '../config/AgentConfig';
import { webviewHtml } from '../ui/WebviewHtml';

export const TASKS_VIEW_ID = 'relay-tasks';

/** The add-a-task form above the task list (tasks.js finds its fields by id): in the Tasks page and the Cockpit's Tasks tab. */
export const TASKS_FORM_HTML = `<form id="add" class="add">
  <textarea id="text" rows="3" placeholder="Describe a task for the team (⌘⏎ to add)" aria-label="New task"></textarea>
  <div class="add-row">
    <label class="agent-pick"><span>Agent</span><select id="agent" aria-label="Agent"></select></label>
    <label class="agent-pick"><span>Workflow</span><select id="workflow" aria-label="Workflow"></select></label>
    <button class="btn primary" type="submit">Add task</button>
  </div>
</form>`;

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
      view.webview.onDidReceiveMessage((m: { type: string; id?: string; text?: string; agent?: string; workflow?: string; by?: -1 | 1 }) => {
        const q = this.queue;
        if (m.type === 'ready') { this.post(); }
        // (a workflow task is its /command and the text: the chat it runs in starts the workflow)
        if (m.type === 'add' && m.text?.trim() && m.agent) { q.add(m.workflow ? `/${m.workflow} ${m.text.trim()}` : m.text, m.agent); }
        if (m.type === 'open' && m.id) { void vscode.commands.executeCommand('relay.openSession', q.list().find(t => t.id === m.id)?.chatId); }
        if (m.type === 'stop' && m.id) { q.stop(m.id); }
        if (m.type === 'answer' && m.id) { q.answer(m.id); }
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
    view.webview.html = this.html(view.webview);
  }

  private post(): void {
    // (sent even while hidden: a retained page then shows the latest state at once)
    if (!this.view) { return; }
    const defs = [...getAgentDefinitions().values()];
    const agents = defs.map(d => ({ name: d.name, icon: d.icon ?? 'person', isDefault: d.isDefault }));
    const workflows = [...getWorkflows().values()].map(w => ({ command: w.command, name: w.name, stages: w.stages.map(s => s.name).join(' → ') }));
    void this.view.webview.postMessage({ type: 'state', tasks: this.queue.list(), paused: this.queue.isPaused(), agents, workflows, now: Date.now() });
  }

  private html(webview: vscode.Webview): string {
    return webviewHtml(webview, this.extensionUri, {
      title: 'Tasks',
      styles: [['team', 'tasks.css']],
      scripts: [['team', 'tasks.js']],
      body: `${TASKS_FORM_HTML}
<main id="root" aria-live="polite"></main>`,
    });
  }

  dispose(): void {
    this.subs.forEach(s => s.dispose());
  }
}

import * as vscode from 'vscode';
import * as crypto from 'node:crypto';

import type { TeamTracker } from './TeamTracker';
import type { WorkTree } from './WorkTree';
import { logError } from '../utils/Logger';

export const TEAM_VIEW_ID = 'relay-team';

/**
 * The team panel: a webview view with a lane per agent (status, model,
 * activity, latest message, stop), the hand-off flow and subscription quotas.
 * State comes from TeamTracker; the page (resources/team) draws it.
 */
export class TeamPanel implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly extensionUri: vscode.Uri, private readonly tracker: TeamTracker, private readonly work: WorkTree) {
    this.subs.push(tracker.onDidChange(() => this.post()), work.onDidChange(() => this.post()));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'resources');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    this.subs.push(
      view.webview.onDidReceiveMessage(async (m: { type: string; agent?: string; sessionId?: string; chatId?: string }) => {
        if (m.type === 'stopNode' && m.sessionId) { await this.tracker.stopSessions(this.work.sessionsUnder(m.sessionId)); }
        if (m.type === 'openChat' && m.chatId) { await vscode.commands.executeCommand('relay.openSession', m.chatId); }
        if (m.type === 'ready') { this.post(); }
        if (m.type === 'stop' && m.agent) { await this.tracker.stop(m.agent); }
        if (m.type === 'stopAll') { await vscode.commands.executeCommand('relay.stopAll'); }
        if (m.type === 'open' && m.agent) { await vscode.commands.executeCommand('relay.openChat', m.agent); }
        if (m.type === 'edit' && m.agent) { await vscode.commands.executeCommand('relay.editAgent', m.agent); }
        if (m.type === 'new') { await vscode.commands.executeCommand('relay.newAgent'); }
        if (m.type === 'chat') { await vscode.commands.executeCommand('relay.newChat'); }
      }),
      view.onDidChangeVisibility(() => { if (view.visible) { this.post(); } }),
      view.onDidDispose(() => { this.view = undefined; }),
    );
    // Loaded after the listener is in place: the page's first message ("ready") is never missed
    view.webview.html = this.html(view.webview, media);
  }

  /** Whether the panel is on screen. */
  isVisible(): boolean {
    return !!this.view?.visible;
  }

  private post(): void {
    // (sent even while hidden: a retained page then shows the latest state at once)
    if (!this.view) { return; }
    let work: ReturnType<WorkTree['snapshot']> = { running: [], finished: [] };
    try { work = this.work.snapshot(); } catch (e) { logError('team panel: work view failed', e); }
    void this.view.webview.postMessage({ type: 'state', state: this.tracker.snapshot(), work, now: Date.now() });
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
<link rel="stylesheet" href="${uri('team', 'team.css')}">
<title>Team</title>
</head>
<body>
<main id="root" aria-live="polite"></main>
<script nonce="${nonce}" src="${uri('team', 'team.js')}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.subs.forEach(s => s.dispose());
  }
}

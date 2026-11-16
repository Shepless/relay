import * as vscode from 'vscode';

import type { SubscriptionsTracker } from './SubscriptionsTracker';
import { webviewHtml } from '../ui/WebviewHtml';

export const SUBSCRIPTIONS_VIEW_ID = 'relay-subscriptions';

/** What the panel's buttons do; implemented in extension.ts, which owns the probes and processes. */
export interface SubscriptionActions {
  refreshUsage(name: string): Promise<void>;
  signIn(name: string): void;
  stop(name: string): Promise<void>;
}

/**
 * The subscriptions panel: a card per runner (Claude Code, Antigravity, …)
 * with its state, account, usage limits, models and agents, and buttons to
 * refresh usage, sign in, stop, edit or remove it, or add another.
 */
export class SubscriptionsPanel implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private readonly subs: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly tracker: SubscriptionsTracker,
    private readonly actions: SubscriptionActions,
  ) {
    this.subs.push(tracker.onDidChange(() => this.post()));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'resources');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    this.subs.push(
      view.webview.onDidReceiveMessage(async (m: { type: string; name?: string }) => {
        const name = m.name ?? '';
        switch (m.type) {
          case 'ready': this.post(); this.refreshAll(); break;
          case 'refresh': await this.actions.refreshUsage(name); break;
          case 'signin': this.actions.signIn(name); break;
          case 'stop': await this.actions.stop(name); break;
          case 'edit': await vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: 'relay.agents' } }); break;
          case 'remove': await vscode.commands.executeCommand('relay.removeAgent', { agentName: name }); break;
          case 'add': await vscode.commands.executeCommand('relay.addAgent'); break;
          case 'browse': await vscode.commands.executeCommand('relay.browseRegistry'); break;
        }
      }),
      // Usage is read when the panel is looked at (Claude's /usage is answered locally, no model call)
      view.onDidChangeVisibility(() => { if (view.visible) { this.post(); this.refreshAll(); } }),
      view.onDidDispose(() => { this.view = undefined; }),
    );
    // Loaded after the listener is in place: the page's first message ("ready") is never missed
    view.webview.html = this.html(view.webview);
  }

  private refreshAll(): void {
    for (const s of this.tracker.snapshot()) {
      if (s.usageSupported) { void this.actions.refreshUsage(s.name); }
    }
  }

  private post(): void {
    // (sent even while hidden: a retained page then shows the latest state at once)
    if (!this.view) { return; }
    void this.view.webview.postMessage({ type: 'state', subscriptions: this.tracker.snapshot() });
  }

  private html(webview: vscode.Webview): string {
    return webviewHtml(webview, this.extensionUri, {
      title: 'Subscriptions',
      styles: [['team', 'subs.css']],
      scripts: [['team', 'subs.js']],
      body: `<main id="root" aria-live="polite"></main>`,
    });
  }

  dispose(): void {
    this.subs.forEach(s => s.dispose());
  }
}

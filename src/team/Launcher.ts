import * as vscode from 'vscode';

export const LAUNCHER_VIEW_ID = 'relay-launcher';

/**
 * The Relay icon in the activity bar. VS Code ties activity bar icons to the left
 * sidebar, so the icon has this placeholder view; when it opens, Relay's panels on the
 * right are shown (or hidden, when the team panel is already showing: the icon
 * toggles them) and the left sidebar closes again.
 */
export class Launcher implements vscode.WebviewViewProvider {
  private readonly startedAt = Date.now();

  constructor(private readonly teamVisible: () => boolean) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.html = '<!doctype html><html><body style="font-family: var(--vscode-font-family); color: var(--vscode-descriptionForeground); padding: 8px 12px">Relay opens on the right.</body></html>';
    void this.launch();
    view.onDidChangeVisibility(() => { if (view.visible) { void this.launch(); } });
  }

  private async launch(): Promise<void> {
    // VS Code may restore this view at startup: then just open the panels, never toggle them shut
    const restoring = Date.now() - this.startedAt < 5_000;
    if (this.teamVisible() && !restoring) {
      await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
    } else {
      await vscode.commands.executeCommand('relay-team.focus');
    }
    await vscode.commands.executeCommand('workbench.action.closeSidebar');
  }
}

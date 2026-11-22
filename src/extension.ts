import { needsOf } from './shared/needs';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { invalidateAgentConfigs } from './config/AgentConfig';
import { installBuiltins } from './config/Builtins';
import { registerChatPanels } from './host/chatPanels';
import { registerDiffNotes } from './host/diffNotes';
import { startRuntime } from './host/runtimeHost';
import type { Runtime } from './runtime/Runtime';
import { log } from './utils/Logger';

/** What the extension hands to tests of the host wiring. */
export interface RelayExtensionApi {
  /** Undefined when the engine could not start (the reason was shown to the user). */
  runtime: Runtime | undefined;
  /** Resolves when the engine has finished starting: tools served, earlier processes reconciled. */
  ready: Promise<void>;
}

/**
 * Thin wiring (docs/history/rewrite-brief.md, section 6): start the headless runtime, then
 * register the VS Code surfaces that are clients of it. Nothing here holds state of its own.
 */
export function activate(context: vscode.ExtensionContext): RelayExtensionApi {
  log('Relay activating');
  // The built-in team first: project agent files that build on one (`extends:`) need it in place
  installBuiltins(context.extensionUri);
  invalidateAgentConfigs();
  const started = startRuntime(context);
  if (!started) {
    return { runtime: undefined, ready: Promise.resolve() };
  }
  const { runtime, ready } = started;
  const panels = registerChatPanels(context, runtime, ready);
  registerDiffNotes(context, runtime);

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  status.command = 'relay.cockpit.open';
  const refresh = async () => {
    // The one list of what needs the owner (src/shared/needs.ts), the same list Home draws: slices, milestones and
    // what agents ask. The count here is its length, so it can never disagree with Home
    const dashboard = await runtime.request('dashboard.get', {});
    let roadmap: ReturnType<typeof panels.plan> | undefined;
    try {
      roadmap = panels.plan();
    } catch {
      roadmap = undefined;
    }
    const needs = needsOf(roadmap, dashboard.ok ? dashboard.value : undefined).length;
    const working = dashboard.ok ? dashboard.value.now.length : 0;
    const yours = dashboard.ok ? dashboard.value.yourTurn.length : 0;
    status.text = needs ? `$(bell-dot) Relay: ${needs} need${needs === 1 ? 's' : ''} you` : working ? `$(sync~spin) Relay: ${working} working` : yours ? `$(comment-discussion) Relay: your turn in ${yours}` : '$(comment-discussion) Relay';
    status.tooltip = 'Open the Relay Cockpit';
    panels.needsYou(needs);
    status.backgroundColor = needs ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  };
  // Sessions that sit idle are closed to free their runner's memory; their chats stay, and mail or
  // the user starts them again (brief, section 8.3)
  const IDLE_MS = 15 * 60_000;
  const retiring = setInterval(() => void runtime.sessions.retireIdle(IDLE_MS), 60_000);
  context.subscriptions.push({ dispose: () => clearInterval(retiring) });
  let timer: NodeJS.Timeout | undefined;
  context.subscriptions.push(
    status,
    // (whatever changed: a slice, a milestone or a decision can need the owner as well as a chat, and Home re-reads on all of them)
    { dispose: runtime.onChange(() => (timer ??= setTimeout(() => ((timer = undefined), void refresh()), 1000))) },
    // Start a roadmap slice: a coordinator's chat, a run for the spec, and the kickoff
    vscode.commands.registerCommand('relay.slice.start', async (specPath?: string) => {
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!folder) {
        return void vscode.window.showInformationMessage('Open a folder first: a slice is built in a project.');
      }
      let spec = typeof specPath === 'string' ? specPath : undefined;
      if (!spec) {
        const found = await vscode.workspace.findFiles('.relay/milestones/**/*.md', undefined, 500);
        const picked = await vscode.window.showQuickPick(found.map((uri) => nodePath.relative(folder, uri.fsPath).replace(/\\/g, '/')).filter((file) => !/roadmap\.md$/i.test(file)).sort(), { placeHolder: 'Which slice spec?' });
        spec = picked;
      }
      if (!spec) {
        return;
      }
      // Through the Plan tab's own way of building, so the same rules hold: an agreed spec, nothing it needs still
      // undone, and no more builds at once than allowed
      await vscode.commands.executeCommand('relay.plan.buildSlice', spec);
    }),
  );
  status.show();
  void refresh();
  return { runtime, ready };
}

export function deactivate(): void {
  log('Relay deactivated');
}

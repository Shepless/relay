import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { getAgentConfigs, invalidateAgentConfigs } from './config/AgentConfig';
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
 * Thin wiring (docs/design/relay-rewrite-brief.md, section 6): start the headless runtime, then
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
    // The same picture the Dashboard draws, so the count here can never disagree with it
    const dashboard = await runtime.request('dashboard.get', {});
    const needs = dashboard.ok ? dashboard.value.needsYou.length : 0;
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
    { dispose: runtime.onChange((event) => (event.table === 'sessions' || event.table === 'items') && (timer ??= setTimeout(() => ((timer = undefined), void refresh()), 1000))) },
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
      const agents = Object.entries(getAgentConfigs()).filter(([, config]) => !config.definition?.variantOf);
      const lead = agents.find(([, config]) => config.definition?.isDefault)?.[0] ?? agents.find(([name]) => name === 'Lead')?.[0] ?? agents[0]?.[0];
      if (!lead) {
        return void vscode.window.showErrorMessage('No agent is configured to coordinate the slice.');
      }
      const answer = await runtime.request('slice.start', { specPath: spec, cwd: folder, agentName: lead });
      if (answer.ok) {
        await vscode.commands.executeCommand('relay.chat.open', answer.value.sessionId);
      } else {
        void vscode.window.showErrorMessage(`The slice could not be started: ${answer.error.issues[0] ?? answer.error.code}`);
      }
    }),
  );
  status.show();
  void refresh();
  return { runtime, ready };
}

export function deactivate(): void {
  log('Relay deactivated');
}

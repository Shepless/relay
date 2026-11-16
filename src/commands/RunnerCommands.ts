import * as vscode from 'vscode';

import type { SessionManager } from '../core/SessionManager';
import type { ChangeTracker } from '../changes/ChangeTracker';
import { getAgentDefinitions, getAgentNames } from '../config/AgentConfig';
import { fetchRegistry } from '../config/RegistryClient';
import { focusChatGroup } from '../team/ChatPlacement';
import { RELAY_SESSION_TYPE } from '../chat/ChatTranscript';
import { logError, getOutputChannel, getTrafficChannel } from '../utils/Logger';
import { sendEvent } from '../utils/TelemetryManager';
import { exportDebugReport } from '../utils/DebugReport';

/**
 * Commands on agents and runners: connect, disconnect, restart, add / remove a runner,
 * browse the registry; open a Relay chat; the log, traffic and debug report.
 * `relaySessions`: the Relay chat type, when this VS Code has the chat sessions API.
 */
export function registerRunnerCommands(
  context: vscode.ExtensionContext,
  sessionManager: SessionManager,
  changeTracker: ChangeTracker,
  relaySessions: { preferAgent(agentName: string): void } | undefined,
): void {
  // Connect to Agent (primary action — inline icon in tree or pick from list)
  const connectAgentCmd = vscode.commands.registerCommand('relay.connectAgent', async (agentNameOrItem?: string | any) => {
    // Handle tree item object or string
    let agentName: string | undefined;
    if (typeof agentNameOrItem === 'string') {
      agentName = agentNameOrItem;
    } else if (agentNameOrItem?.agentName) {
      agentName = agentNameOrItem.agentName;
    }

    if (!agentName) {
      const agentNames = getAgentNames();
      if (agentNames.length === 0) {
        vscode.window.showWarningMessage(
          'No agents configured. Add agents in Settings > Relay > Agents.',
        );
        return;
      }
      agentName = await vscode.window.showQuickPick(agentNames, {
        placeHolder: 'Select an agent to connect',
        title: 'Connect to Agent',
      });
      if (!agentName) { return; }
    }

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Connecting to ${agentName}...`,
          cancellable: false,
        },
        async () => {
          await sessionManager.connectToAgent(agentName!);
        },
      );
    } catch (e: any) {
      logError('Failed to connect to agent', e);
      vscode.window.showErrorMessage(`Failed to connect: ${e.message}`);
    }
  });

  // Disconnect Agent
  const disconnectAgentCmd = vscode.commands.registerCommand('relay.disconnectAgent', async (item?: any) => {
    const agentName = item?.agentName || sessionManager.getActiveAgentName();
    if (!agentName) {
      vscode.window.showInformationMessage('No agent connected.');
      return;
    }
    await sessionManager.disconnectAgent(agentName);
    vscode.window.showInformationMessage(`Disconnected from ${agentName}.`);
  });

  // Open a new agent protocol chat in the Chat view, optionally with an agent preselected
  const openChatCmd = vscode.commands.registerCommand('relay.openChat', async (arg?: string | { agentName?: string }) => {
    const agentName = typeof arg === 'string' ? arg : arg?.agentName;
    if (!relaySessions) {
      await vscode.commands.executeCommand('workbench.action.chat.open', { query: '@relay ', isPartialQuery: true });
      return;
    }
    if (agentName) { relaySessions.preferAgent(agentName); }
    // Relay chats open as an editor tab, beside the code (or with the other chats), with the
    // team panel on the right and the cursor in the chat input
    await focusChatGroup(RELAY_SESSION_TYPE);
    // A new tab ("…InPlace" would replace the chat tab that is active, perhaps one in use)
    await vscode.commands.executeCommand(`workbench.action.chat.openNewSessionEditor.${RELAY_SESSION_TYPE}`);
    await vscode.commands.executeCommand('relay-team.focus');
    await vscode.commands.executeCommand('workbench.action.chat.focusInput');
  });
  // New Relay chat (Cmd+Shift+;): a chat with the default agent (`default: true`), else the first
  const newChatCmd = vscode.commands.registerCommand('relay.newChat', async () => {
    const defs = [...getAgentDefinitions().values()];
    const agent = defs.find(d => d.isDefault)?.name ?? defs[0]?.name;
    await vscode.commands.executeCommand('relay.openChat', agent);
  });

  // Restart Agent
  const restartAgentCmd = vscode.commands.registerCommand('relay.restartAgent', async (item?: { agentName?: string }) => {
    const activeSession = item?.agentName ? sessionManager.getAgentSession(item.agentName) : sessionManager.getActiveSession();
    if (!activeSession) { return; }

    const agentName = activeSession.agentName;
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Restarting ${activeSession.agentDisplayName}...`,
          cancellable: false,
        },
        async () => {
          await sessionManager.disconnectAgent(agentName);
          await sessionManager.connectToAgent(agentName);
        },
      );
      vscode.window.showInformationMessage(`Restarted ${agentName}`);
    } catch (e: any) {
      vscode.window.showErrorMessage(`Failed to restart: ${e.message}`);
    }
  });

  // Show Log
  const showLogCmd = vscode.commands.registerCommand('relay.showLog', () => {
    sendEvent('command/showLog');
    getOutputChannel().show();
  });

  // Show Traffic
  const showTrafficCmd = vscode.commands.registerCommand('relay.showTraffic', () => {
    sendEvent('command/showTraffic');
    getTrafficChannel().show();
  });

  // Export a debug report (for bug reports from other users)
  const exportDebugReportCmd = vscode.commands.registerCommand('relay.exportDebugReport', () => {
    sendEvent('command/exportDebugReport');
    return exportDebugReport({
      agents: () => sessionManager.getConnectedAgentNames().map(name => ({ name, info: sessionManager.getAgentSession(name)?.initResponse.agentInfo })),
      pendingChanges: () => changeTracker.list().map(([p]) => p),
    });
  });

  // Add Agent Configuration
  const addAgentCmd = vscode.commands.registerCommand('relay.addAgent', async () => {
    const name = await vscode.window.showInputBox({
      prompt: 'Agent name',
      placeHolder: 'my-agent',
      title: 'Add Agent Runner',
    });
    if (!name) { return; }

    const command = await vscode.window.showInputBox({
      prompt: 'Command to launch the agent',
      placeHolder: 'npx',
      title: 'Agent Command',
    });
    if (!command) { return; }

    const argsStr = await vscode.window.showInputBox({
      prompt: 'Arguments (space-separated)',
      placeHolder: '-y @my-org/agent',
      title: 'Agent Arguments',
    });
    const args = argsStr ? argsStr.split(/\s+/) : [];

    const config = vscode.workspace.getConfiguration('relay');
    const agents: Record<string, any> = { ...(config.get<Record<string, any>>('agents') || {}) };
    agents[name] = { command, args };
    await config.update('agents', agents, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(`Agent "${name}" added.`);
    sendEvent('agent/added');
  });

  // Remove Agent
  const removeAgentCmd = vscode.commands.registerCommand('relay.removeAgent', async (item?: any) => {
    const config = vscode.workspace.getConfiguration('relay');
    const agents: Record<string, any> = { ...(config.get<Record<string, any>>('agents') || {}) };
    const agentNames = Object.keys(agents);
    if (agentNames.length === 0) {
      vscode.window.showInformationMessage('No agents configured.');
      return;
    }

    const name = item?.agentName ?? await vscode.window.showQuickPick(agentNames, {
      placeHolder: 'Select agent to remove',
      title: 'Remove Agent Runner',
    });
    if (!name) { return; }

    const confirm = await vscode.window.showWarningMessage(
      `Remove agent "${name}"?`, { modal: true }, 'Remove',
    );
    if (confirm !== 'Remove') { return; }

    // Disconnect if connected
    if (sessionManager.isAgentConnected(name)) {
      await sessionManager.disconnectAgent(name);
    }

    delete agents[name];
    await config.update('agents', agents, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(`Agent "${name}" removed.`);
    sendEvent('agent/removed', { agentName: name });
  });

  // Browse Registry
  const browseRegistryCmd = vscode.commands.registerCommand('relay.browseRegistry', async () => {
    sendEvent('registry/browse');
    try {
      const agents = await fetchRegistry();
      const items = agents.map(a => ({
        label: a.name,
        description: a.command,
        detail: a.description || '',
      }));
      if (items.length === 0) {
        vscode.window.showInformationMessage('No agents found in registry.');
        return;
      }
      await vscode.window.showQuickPick(items, {
        placeHolder: 'Agent Registry',
        title: 'Available Agents',
      });
    } catch (e: any) {
      vscode.window.showErrorMessage(`Failed to fetch registry: ${e.message}`);
    }
  });

  context.subscriptions.push(
    connectAgentCmd,
    disconnectAgentCmd,
    openChatCmd,
    restartAgentCmd,
    showLogCmd,
    showTrafficCmd,
    exportDebugReportCmd,
    addAgentCmd,
    removeAgentCmd,
    browseRegistryCmd,
    newChatCmd,
  );
}

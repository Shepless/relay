import * as vscode from 'vscode';

import { AgentManager } from './core/AgentManager';
import { ConnectionManager } from './core/ConnectionManager';
import { SessionManager } from './core/SessionManager';
import { SessionHistoryStore } from './core/SessionHistoryStore';
import { ChangeTracker } from './changes/ChangeTracker';
import { VsCodeFileIO } from './changes/VsCodeFileIO';
import { registerChangesView } from './changes/ChangesView';
import { TurnRouter } from './chat/TurnRouter';
import { PermissionTool, PERMISSION_TOOL } from './chat/PermissionTool';
import { registerChatParticipant } from './chat/RelayChatParticipant';
import { SkillSelection } from './chat/SkillSelection';
import { registerSkillCommands } from './chat/SkillCommands';
import { registerRelayChatSessions, RELAY_SESSION_TYPE } from './chat/RelayChatSessions';
import { TeamHub } from './team/Handoffs';
import { registerAgentCommands } from './team/AgentCommands';
import { registerRelayModels } from './chat/RelayModel';
import { ModelDirectory } from './team/ModelDirectory';
import { TeamTracker } from './team/TeamTracker';
import { TeamPanel, TEAM_VIEW_ID } from './team/TeamPanel';
import { SubscriptionsTracker } from './team/SubscriptionsTracker';
import { SubscriptionsPanel, SUBSCRIPTIONS_VIEW_ID } from './team/SubscriptionsPanel';
import { SessionsPanel, SESSIONS_VIEW_ID } from './team/SessionsPanel';
import { focusChatGroup } from './team/ChatPlacement';
import { Launcher, LAUNCHER_VIEW_ID } from './team/Launcher';
import { getAgentConfigs, getAgentDefinitions, invalidateAgentConfigs } from './config/AgentConfig';
import { agentDefinitionDirs } from './team/AgentDefinitions';
import { hasChatSessions, isSameMinor, testedVsCodeMinor } from './chat/proposed';
import type { StoredChat } from './chat/RelayChatStore';
import { SessionUpdateHandler } from './handlers/SessionUpdateHandler';
import { AgentTreeProvider } from './ui/AgentTreeProvider';
import { AgentStatusInfo, AgentStatusStore } from './core/AgentStatus';
import { readCodexRateLimits } from './core/CodexRateLimits';
import { readAntigravityUsage } from './core/AntigravityUsage';
import { ClaudeUsageProbe } from './core/ClaudeUsageProbe';
import { StatusBarManager } from './ui/StatusBarManager';
import { getAgentNames } from './config/AgentConfig';
import { fetchRegistry } from './config/RegistryClient';
import { log, logError, disposeChannels, getOutputChannel, getTrafficChannel } from './utils/Logger';
import { initTelemetry, sendEvent } from './utils/TelemetryManager';
import { exportDebugReport } from './utils/DebugReport';
import { SideQuestions } from './chat/SideQuestion';
import { QuotaRouter } from './team/QuotaRouter';
import { TaskQueue } from './team/TaskQueue';
import { WorkTree } from './team/WorkTree';
import { setChangeOwnerResolver } from './changes/ChangeOwners';
import { registerAgentFileCompletion } from './team/AgentFileCompletion';
import { TasksPanel, TASKS_VIEW_ID } from './team/TasksPanel';

/** Exposed for integration tests. */
export interface RelayExtensionApi {
  changeTracker: ChangeTracker;
  chatHandler: vscode.ChatRequestHandler;
  chatRequestCount(): number;
  /** Chat requests finished, edits reported included. */
  chatRequestsDone(): number;
  /** Request handler of the "Relay" chat session type (applies picker selections first). */
  relaySessionHandler: vscode.ChatRequestHandler;
  /** Config options of the active agent session. */
  activeConfigOptions(): unknown[] | null;
  /** Switch the active agent session's mode (e.g. Codex "read-only", which asks before every edit). */
  setActiveMode(modeId: string): Promise<void>;
  /** Saved agent protocol chats. */
  relayChats(): StoredChat[];
  /** Names of the agents currently connected. */
  connectedAgents(): string[];
  /** Disconnect agent protocol chat agents idle for `maxIdleMs` (what the idle timer does). */
  disconnectIdleAgents(maxIdleMs: number): Promise<string[]>;
  /** Account and usage an agent reported. */
  agentStatus(agentName: string): AgentStatusInfo | undefined;
  /** What the chat sessions list shows, including agent sessions not owned by a chat. */
  listRelayChats(): Promise<StoredChat[]>;
  /** Open a listed chat (loads an imported agent session's history). */
  openRelayChat(id: string): Promise<StoredChat | undefined>;
}

export function activate(context: vscode.ExtensionContext): RelayExtensionApi {
  log('Relay extension activating...');

  // --- Telemetry ---
  const telemetryReporter = initTelemetry();
  context.subscriptions.push(telemetryReporter);

  // --- Core services ---
  const sessionUpdateHandler = new SessionUpdateHandler();
  const agentManager = new AgentManager();
  const fileIO = new VsCodeFileIO();
  // Pending changes: an index in workspace state, file texts as blobs in storage, saves batched
  const changeTracker = new ChangeTracker(fileIO, context.workspaceState, log, {
    blobDir: vscode.Uri.joinPath(context.storageUri ?? context.globalStorageUri, 'change-blobs').fsPath,
    saveDelayMs: 500,
  });
  context.subscriptions.push({ dispose: () => { void changeTracker.flush(); } });
  const permissionTool = new PermissionTool();
  context.subscriptions.push(vscode.lm.registerTool(PERMISSION_TOOL, permissionTool));
  const turnRouter = new TurnRouter(changeTracker, permissionTool);
  let sideQuestions: SideQuestions | undefined;
  const connectionManager = new ConnectionManager(sessionUpdateHandler, {
    changeTracker,
    turnRouter,
    // In a chat turn: native confirmation; otherwise PermissionHandler falls back to a QuickPick
    permissionPrompter: params => turnRouter.requestPermission(params),
    // Read-only: side questions, and agents whose file says `read-only: true` (refused before any auto-approve)
    isReadOnly: (sessionId: string): boolean => !!sideQuestions?.owns(sessionId)
      || !!getAgentConfigs()[sessionManager.getSession(sessionId)?.agentName ?? '']?.definition?.readOnly,
  });
  const sessionManager = new SessionManager(
    agentManager,
    connectionManager,
    sessionUpdateHandler,
  );

  // Agent sessions created in this workspace, listed in the chat sessions view
  // for agents that cannot list their sessions themselves (session/list)
  const historyStore = new SessionHistoryStore(context.workspaceState);
  sessionManager.setHistoryStore(historyStore);
  context.subscriptions.push({ dispose: () => historyStore.dispose() });

  // What agents report about their account and usage, shown in the Agents view
  const agentStatus = new AgentStatusStore();
  connectionManager.onExtNotification = (agentId, method, params) => {
    const name = agentManager.getAgent(agentId)?.name;
    if (name) { agentStatus.noteExtNotification(name, method, params); }
  };
  // Codex keeps its rate limits in its own session files, not in agent protocol messages
  const isCodex = (name: string) => /codex/i.test(sessionManager.getAgentSession(name)?.initResponse.agentInfo?.name ?? name);
  // Claude Code answers `/usage` (plan limits) locally; asked in a hidden side session
  const isClaude = (name: string) => /claude/i.test(sessionManager.getAgentSession(name)?.initResponse.agentInfo?.name ?? name);
  const claudeUsage = new ClaudeUsageProbe(
    sessionManager, sessionUpdateHandler, vscode.Uri.joinPath(context.globalStorageUri, 'usage-probe').fsPath, context.globalState);
  const refreshLimits = (name: string, sessionId?: string, force = false) => {
    if (!sessionManager.isAgentConnected(name)) { return; }
    // An agent file's agent: read its runner's usage in the runner's own process, never
    // in the agent's, where it would run beside the agent's turns
    const runner = getAgentConfigs()[name]?.definition?.agent;
    if (runner) {
      if (isClaude(name)) { void claudeUsage.read(runner, force).then(limits => { if (limits) { agentStatus.noteLimits(runner, limits); } }); }
      return;
    }
    if (isCodex(name)) {
      void readCodexRateLimits(sessionId).then(limits => { if (limits) { agentStatus.noteLimits(name, limits); } });
    } else if (isClaude(name)) {
      void claudeUsage.read(name, force).then(limits => { if (limits) { agentStatus.noteLimits(name, limits); } });
    }
  };
  context.subscriptions.push(vscode.commands.registerCommand('relay.refreshUsage', (item?: { agentName?: string }) => {
    for (const name of item?.agentName ? [item.agentName] : sessionManager.getConnectedAgentNames()) { refreshLimits(name, undefined, true); }
  }));
  sessionManager.on('agent-connected', (name: string) => {
    agentStatus.noteConnected(name, sessionManager.getAgentSession(name)?.initResponse.agentInfo ?? undefined);
    refreshLimits(name);
  });
  sessionManager.on('agent-disconnected', (name: string) => agentStatus.noteDisconnected(name));
  sessionManager.on('prompt-response', (name: string, response, sessionId: string) => {
    agentStatus.notePromptResponse(name, response);
    refreshLimits(name, sessionId);
  });
  sessionUpdateHandler.addListener(n => {
    const name = sessionManager.getSession(n.sessionId)?.agentName;
    if (name) { agentStatus.noteSessionUpdate(name, n); }
  });
  // Session state the agent pushes: slash commands / skills, config options and title
  sessionUpdateHandler.addListener(({ sessionId, update }) => {
    switch (update.sessionUpdate) {
      case 'available_commands_update':
        sessionManager.applyAvailableCommands(sessionId, update.availableCommands ?? []);
        break;
      case 'config_option_update':
        sessionManager.applyConfigOptions(sessionId, update.configOptions ?? []);
        break;
      case 'session_info_update':
        sessionManager.applySessionInfoUpdate(sessionId, update);
        break;
    }
  });

  // --- UI ---
  // (the left Agents tree is gone: the team and subscriptions panels show its contents;
  // the provider stays as the existing refresh calls expect it)
  const agentTreeProvider = new AgentTreeProvider(sessionManager, agentStatus);

  const skillSelection = new SkillSelection();
  registerSkillCommands(context);
  const chatParticipant = registerChatParticipant(context, sessionManager, sessionUpdateHandler, turnRouter, changeTracker, skillSelection);
  warnIfUntestedVsCode(context);
  // Agent hand-offs: agents from *.agent.md files with `handoffs:` get a `handoff` tool
  const team = new TeamHub(context.extensionPath, sessionManager, turnRouter, chatParticipant.runTurn);
  context.subscriptions.push(team);
  registerAgentCommands(context);
  // Every model the runners offer, for VS Code's model picker in Relay chats
  const modelDirectory = new ModelDirectory(context.globalState);
  context.subscriptions.push(modelDirectory);
  const runnerOf = (agentName: string) => getAgentConfigs()[agentName]?.definition?.agent ?? agentName;
  sessionManager.on('session-options', (agentName: string, options) => modelDirectory.record(runnerOf(agentName), options));
  try { registerRelayModels(context, modelDirectory); } catch (e) { logError('Relay model provider unavailable', e); }
  // Team panel: a lane per agent, the hand-off flow and subscription quotas
  const teamTracker = new TeamTracker(sessionManager, sessionUpdateHandler, turnRouter, team, agentStatus, modelDirectory);
  let relaySessions: ReturnType<typeof registerRelayChatSessions> | undefined;
  // The work view: each running chat or task as a tree of who works on it
  const workTree = new WorkTree(sessionManager, sessionUpdateHandler, turnRouter, team, modelDirectory, {
    chatOf: id => { const c = relaySessions?.store.findBySession(id); return c ? { id: c.id, label: c.label } : undefined; },
    isSideQuestion: id => !!sideQuestions?.owns(id),
  });
  context.subscriptions.push(workTree);
  // Pending changes are grouped by the chat that made them (a hand-off's go to its chat)
  setChangeOwnerResolver(id => {
    const root = workTree.rootOf(id);
    const chat = relaySessions?.store.findBySession(root);
    if (!chat) { return sideQuestions?.owns(root) ? undefined : { key: `session:${root}`, label: 'Agent session' }; }
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return { key: chat.id, label: chat.label, chatId: chat.id, folder: chat.sessionCwd && chat.sessionCwd !== ws ? chat.sessionCwd : undefined };
  });
  const teamPanel = new TeamPanel(context.extensionUri, teamTracker, workTree);
  // Autocomplete in agent files (front matter keys and values)
  context.subscriptions.push(registerAgentFileCompletion(context.extensionUri, sessionManager, modelDirectory));
  context.subscriptions.push(teamTracker, teamPanel,
    vscode.window.registerWebviewViewProvider(TEAM_VIEW_ID, teamPanel, { webviewOptions: { retainContextWhenHidden: true } }));
  // Subscriptions panel: a card per runner (state, account, usage, models, agents, sign in / stop / edit)
  const subsTracker = new SubscriptionsTracker(sessionManager, agentManager, agentStatus, modelDirectory);
  const subsPanel = new SubscriptionsPanel(context.extensionUri, subsTracker, {
    refreshUsage: async (name: string) => {
      const config = getAgentConfigs()[name];
      const command = [config?.command, ...(config?.args ?? [])].join(' ');
      const scratch = vscode.Uri.joinPath(context.globalStorageUri, 'usage-probe').fsPath;
      const limits = /claude/i.test(`${name} ${command}`) ? await claudeUsage.read(name, true)
        : /codex/i.test(`${name} ${command}`) ? await readCodexRateLimits(undefined)
        // Antigravity: its print mode runs the built-in /usage (its agent protocol mode has none)
        : /antigravity|\bagy\b/i.test(`${name} ${command}`) && config?.command ? await readAntigravityUsage(config.command, scratch, true)
        : undefined;
      if (limits) { agentStatus.noteLimits(name, limits); }
      subsTracker.refresh();
    },
    signIn: (name: string) => {
      // Sign in with the provider's own CLI (Claude Code: /login inside it)
      const config = getAgentConfigs()[name];
      const cli = config?.args?.some(a => /claude-agent-acp/.test(a)) ? 'claude' : config?.command ?? name;
      const terminal = vscode.window.createTerminal({ name: `Sign in: ${name}` });
      terminal.show();
      terminal.sendText(cli);
      if (cli === 'claude') { void vscode.window.showInformationMessage('Relay: type /login in the terminal if Claude Code asks you to sign in.'); }
    },
    stop: async (name: string) => {
      const ok = await vscode.window.showWarningMessage(`Stop ${name} and every agent running on it? Work in progress is interrupted.`, { modal: true }, 'Stop');
      if (ok !== 'Stop') { return; }
      const onRunner = (agent: string) => agent === name || agent.endsWith(`@${name}`) || getAgentConfigs()[agent]?.definition?.agent === name;
      for (const agent of sessionManager.getConnectedAgentNames().filter(onRunner)) { await sessionManager.disconnectAgent(agent); }
      for (const instance of agentManager.getRunningAgents().filter(a => onRunner(a.name))) { agentManager.killAgent(instance.id); }
      subsTracker.refresh();
    },
  });
  context.subscriptions.push(subsTracker, subsPanel,
    vscode.window.registerWebviewViewProvider(SUBSCRIPTIONS_VIEW_ID, subsPanel, { webviewOptions: { retainContextWhenHidden: true } }));

  // Saving an agent file applies what changed (model, effort) to that agent's live
  // sessions at once, and redraws the panels: the file is the agent's source of truth
  const agentSettings = () => new Map([...getAgentDefinitions().values()].map(d => [d.name, { model: d.model, effort: d.effort }]));
  let knownSettings = agentSettings();
  let agentFileTimer: ReturnType<typeof setTimeout> | undefined;
  const onAgentFiles = () => {
    clearTimeout(agentFileTimer);
    agentFileTimer = setTimeout(() => {
      const next = agentSettings();
      for (const [name, s] of next) {
        const before = knownSettings.get(name);
        for (const sessionId of sessionManager.sessionIdsOf(name)) {
          if (s.model && s.model !== before?.model) { void sessionManager.setOptionByCategory(sessionId, 'model', s.model).catch(e => logError(`${name}: model not applied`, e)); }
          if (s.effort && s.effort !== before?.effort) { void sessionManager.setOptionByCategory(sessionId, 'thought_level', s.effort).catch(e => logError(`${name}: effort not applied`, e)); }
        }
      }
      knownSettings = next;
      teamTracker.refresh();
      subsTracker.refresh();
    }, 200);
  };
  for (const dir of agentDefinitionDirs((vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath))) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), '*.agent.md'));
    const changed = () => { invalidateAgentConfigs(); onAgentFiles(); };
    context.subscriptions.push(watcher, watcher.onDidCreate(changed), watcher.onDidChange(changed), watcher.onDidDelete(changed));
  }

  // The Relay icon in the activity bar opens (toggles) the panels on the right
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(LAUNCHER_VIEW_ID, new Launcher(() => teamPanel.isVisible())));

  // The chat input's team button: shows / hides the panel; its dot says whether agents work or need you
  // The chat input's Team button: hide the Team panel when it is on screen, else open the
  // right-hand bar on it (also when the bar is closed or shows another Relay tab)
  const toggleTeam = async () => {
    const shown = teamPanel.isVisible();
    log(`team toggle: Team panel ${shown ? 'shown, hiding it' : 'not shown, opening it'}`);
    if (shown) {
      await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
      return;
    }
    await vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar').then(undefined, () => undefined);
    await vscode.commands.executeCommand(`${TEAM_VIEW_ID}.focus`);
  };
  let teamState = '';
  const syncTeamState = () => {
    const state = teamTracker.overallState();
    if (state === teamState) { return; }
    teamState = state;
    void vscode.commands.executeCommand('setContext', 'relay.teamState', state);
  };
  syncTeamState();
  context.subscriptions.push(
    teamTracker.onDidChange(syncTeamState),
    vscode.commands.registerCommand('relay.toggleTeam', toggleTeam),
    // A next-step button in a reopened chat: send its prompt in that chat (the one clicked in)
    vscode.commands.registerCommand('relay.followUp', (prompt: string) =>
      vscode.commands.executeCommand('workbench.action.chat.submit', { inputValue: prompt })),
    // Kill switch: cancel every agent's turns; any still running after 5 s has its process killed
    vscode.commands.registerCommand('relay.stopAll', async () => {
      await teamTracker.stopAll();
      void vscode.window.setStatusBarMessage('Relay: all agents stopped', 4000);
    }),
    vscode.commands.registerCommand('relay.toggleTeam.working', toggleTeam),
    vscode.commands.registerCommand('relay.toggleTeam.waiting', toggleTeam),
  );
  // Runners never seen before are asked once for their models (a throwaway session, no prompt)
  const runners = Object.entries(getAgentConfigs()).filter(([, c]) => !c.definition).map(([n]) => n);
  modelDirectory.retain(runners);
  for (const runner of runners.filter(r => !modelDirectory.has(r))) {
    sessionManager.probeSessionOptions(runner).catch(e => logError(`Relay: could not list ${runner}'s models`, e));
  }
  // Start every agent (agent files) when Relay loads, so the first message doesn't wait for its
  // process to start; after the window has settled. The idle timer may stop them later.
  if (vscode.workspace.getConfiguration('relay').get<boolean>('connectOnStartup', true)) {
    const startup = setTimeout(() => {
      for (const def of getAgentDefinitions().values()) {
        // A session too (no prompt is sent): the chat toolbar shows its effort, the status bar
        // shows it connected, and the next new chat with this agent picks the session up
        sessionManager.connectToAgent(def.name, { exclusive: false })
          .then(() => subsTracker.refresh())
          .catch(e => logError(`Relay: could not start ${def.name} (${def.agent})`, e));
      }
    }, 3000);
    context.subscriptions.push({ dispose: () => clearTimeout(startup) });
  }
  sessionManager.setSessionTools(team); // offers nothing until the server is listening
  team.start().catch(e => logError('agent hand-offs unavailable: the local hand-off server did not start', e));
  // "Relay" chat session type: agent / model / effort / permission pickers in the Chat input.
  // Built on a proposed API: when this VS Code can't run it, only @relay is offered.
  // (Without --enable-proposed-api VS Code does not load the extension at all.)
  try {
    if (!hasChatSessions()) { throw new Error('the chatSessionsProvider API is missing'); }
    relaySessions = registerRelayChatSessions(context, sessionManager, sessionUpdateHandler, turnRouter, chatParticipant.runTurn, skillSelection, modelDirectory);
  } catch (e) {
    logError('Relay chat session type unavailable', e);
    void vscode.window.showWarningMessage(`Relay: VS Code ${vscode.version} changed the chat sessions API, so the "Relay" chat session type is off. @relay in the Chat view still works; check for a Relay update.`);
  }

  // Quota-aware models: a model whose usage limit is used up gives way to the agent's fallbacks
  const quota = new QuotaRouter(subsTracker, modelDirectory);
  team.setQuotaRouter(quota);
  relaySessions?.setTeam({ quota, recordsFor: stream => team.recordsFor(stream) });

  // Sessions panel: Relay's chats, and sessions started in a runner's CLI (continued here)
  if (relaySessions) {
    const chats = relaySessions;
    const sessionsPanel = new SessionsPanel(context.extensionUri, {
      list: () => chats.store.list(),
      refreshChats: connect => chats.refreshChats(connect),
      onDidChangeChats: chats.onDidChangeChats,
      renameChat: (id, label) => chats.renameChat(id, label),
      setArchived: (id, archived) => chats.setArchived(id, archived),
      deleteChat: id => chats.deleteChat(id),
      scheme: RELAY_SESSION_TYPE,
    });
    context.subscriptions.push(sessionsPanel,
      vscode.window.registerWebviewViewProvider(SESSIONS_VIEW_ID, sessionsPanel, { webviewOptions: { retainContextWhenHidden: true } }),
      vscode.commands.registerCommand('relay.openSession', (id: string) => sessionsPanel.openSession(id)),
      vscode.commands.registerCommand('relay.renameChat', (id: string, label: string) => chats.renameChat(id, label)),
      vscode.commands.registerCommand('relay.archiveChat', (id: string) => chats.setArchived(id, true)),
      vscode.commands.registerCommand('relay.restoreChat', (id: string) => chats.setArchived(id, false)));

    // Side questions: a pane beside a chat for asking about the work without interrupting it
    const side = new SideQuestions(context.extensionUri, {
      sessionManager,
      updates: sessionUpdateHandler,
      chat: id => chats.store.get(id),
      latestChat: () => chats.store.list().filter(c => !c.archived && !c.external && c.turns.length).sort((a, b) => b.updatedAt - a.updatedAt)[0],
      lanes: () => teamTracker.snapshot().lanes,
      scheme: RELAY_SESSION_TYPE,
    });
    sideQuestions = side;
    // Team lanes name an agent's parallel sessions: the chat's title, the agent it works for, or a side question
    teamTracker.setLabeler(id => side.owns(id) ? 'Side question'
      : team.callerOf(id) ? `for ${team.callerOf(id)!.replace(/@.*$/, '')}`
      : chats.store.findBySession(id)?.label);

    // Task inbox: tasks queued for the team, run in the background in their own chats
    const queue = new TaskQueue(context.workspaceState, (id, label, agent, prompt, stream, token) => chats.runInBackground(id, label, agent, prompt, stream, token));
    const tasksPanel = new TasksPanel(context.extensionUri, queue);
    context.subscriptions.push(queue, tasksPanel,
      vscode.window.registerWebviewViewProvider(TASKS_VIEW_ID, tasksPanel, { webviewOptions: { retainContextWhenHidden: true } }),
      // relay.addTask(text, agent): queue a task (asks for them when not given)
      vscode.commands.registerCommand('relay.addTask', async (text?: string, agent?: string) => {
        const task = text ?? await vscode.window.showInputBox({ title: 'Relay: add a task to the queue', prompt: 'What should the team do?' });
        if (!task?.trim()) { return; }
        const names = [...getAgentDefinitions().values()];
        const who = agent ?? (names.length > 1 ? await vscode.window.showQuickPick(names.map(d => d.name), { title: 'Which agent runs it?' }) : names[0]?.name);
        if (who) { queue.add(task, who); }
      }));
    context.subscriptions.push(side, vscode.commands.registerCommand('relay.sideQuestion', (arg?: { sessionResource?: vscode.Uri }) => side.open(arg)),
      // For tests: ask in the open pane as if typed there
      vscode.commands.registerCommand('relay.sideQuestion.ask', (text: string) => side.ask(text)));
  }

  const statusBarManager = new StatusBarManager(sessionManager);

  // --- Pending changes (Keep / Undo) ---
  registerChangesView(context, changeTracker, fileIO);

  // --- Commands ---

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
          await sessionManager.connectToAgent(agentName!, { exclusive: false });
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
  context.subscriptions.push(newChatCmd);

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
          await sessionManager.connectToAgent(agentName, { exclusive: false });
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

  // Refresh Agents tree
  const refreshAgentsCmd = vscode.commands.registerCommand('relay.refreshAgents', () => {
    agentTreeProvider.refresh();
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
    agentTreeProvider.refresh();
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
    agentTreeProvider.refresh();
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

  // --- Register disposables ---
  context.subscriptions.push(
    statusBarManager,
    connectAgentCmd,
    disconnectAgentCmd,
    openChatCmd,
    restartAgentCmd,
    showLogCmd,
    showTrafficCmd,
    exportDebugReportCmd,
    refreshAgentsCmd,
    addAgentCmd,
    removeAgentCmd,
    browseRegistryCmd,
    {
      dispose: () => {
        sessionManager.dispose();
        sessionUpdateHandler.dispose();
        agentTreeProvider.dispose();
        disposeChannels();
      },
    },
  );

  sendEvent('extension/activated', { version: vscode.extensions.getExtension('shepless.relay')?.packageJSON?.version ?? 'unknown' });
  log('Relay extension activated.');
  return {
    changeTracker,
    chatHandler: chatParticipant.handler,
    chatRequestCount: chatParticipant.requestCount,
    chatRequestsDone: chatParticipant.requestsDone,
    relaySessionHandler: relaySessions?.handler ?? chatParticipant.handler,
    relayChats: () => relaySessions?.store.list() ?? [],
    connectedAgents: () => sessionManager.getConnectedAgentNames(),
    disconnectIdleAgents: async ms => relaySessions ? relaySessions.disconnectIdleAgents(ms) : [],
    listRelayChats: async () => relaySessions ? relaySessions.listChats() : [],
    agentStatus: name => agentStatus.get(name),
    openRelayChat: async id => relaySessions?.openChat(id),
    activeConfigOptions: () => sessionManager.getActiveSession()?.configOptions ?? null,
    setActiveMode: async modeId => {
      const id = sessionManager.getActiveSessionId();
      if (id) { await sessionManager.setMode(id, modeId); }
    },
  };
}

/**
 * Proposed APIs change between VS Code releases: tell the user once per
 * VS Code version when it isn't the release the typings come from.
 */
function warnIfUntestedVsCode(context: vscode.ExtensionContext): void {
  const tested = testedVsCodeMinor(context.extension.packageJSON?.engines?.vscode ?? '');
  if (!tested || isSameMinor(vscode.version, tested)) { return; }
  log(`VS Code ${vscode.version} is not the tested release ${tested}.x; proposed chat APIs may differ`);
  const key = 'relay.untestedVsCodeWarned';
  if (context.globalState.get<string>(key) === vscode.version) { return; }
  void context.globalState.update(key, vscode.version);
  const report = 'Export Debug Report';
  void vscode.window.showWarningMessage(
    `Relay was tested with VS Code ${tested}.x and this is ${vscode.version}. It uses proposed chat APIs that change between releases, so some features may not work until Relay is updated.`,
    report,
  ).then(choice => { if (choice === report) { void vscode.commands.executeCommand('relay.exportDebugReport'); } });
}

export function deactivate(): void {
  log('Relay extension deactivated.');
}

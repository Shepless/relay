import * as vscode from 'vscode';
import { registerChatPanels } from './host/chatPanels';
import { registerDiffNotes } from './host/diffNotes';
import { startRuntime } from './host/runtimeHost';

import { AgentManager } from './core/AgentManager';
import { ConnectionManager } from './core/ConnectionManager';
import { SessionManager } from './core/SessionManager';
import { SessionHistoryStore } from './core/SessionHistoryStore';
import { ChangeTracker, type ChangeSource } from './changes/ChangeTracker';
import { VsCodeFileIO } from './changes/VsCodeFileIO';
import { registerChangesView } from './changes/ChangesView';
import { TurnRouter } from './chat/TurnRouter';
import { PermissionTool, PERMISSION_TOOL } from './chat/PermissionTool';
import { registerChatParticipant } from './chat/RelayChatParticipant';
import { SkillSelection } from './chat/SkillSelection';
import { registerSkillCommands } from './chat/SkillCommands';
import { registerRelayChatSessions, RELAY_SESSION_TYPE } from './chat/RelayChatSessions';
import { KnowledgeSelection } from './chat/KnowledgeSelection';
import { TeamHub } from './team/Handoffs';
import { registerAgentCommands } from './team/AgentCommands';
import { AgentEditor } from './team/AgentEditor';
import { ReviewInbox } from './team/ReviewInbox';
import { GateCards } from './workflows/WorkflowRunner';
import { getWorkflows, pickAndRunWorkflow, pickWorkflowToEdit } from './workflows/Workflows';
import { installBuiltins } from './config/Builtins';
import { POLISH_PROMPT, proposeProjectUpgrade, registerUpgradeHandlers } from './team/LegacyMigration';
import { WorkflowEditor } from './workflows/WorkflowEditor';
import { Reports } from './reports/Reports';
import { registerRoadmapCommands, roadmapStatusText } from './roadmap/RoadmapCommands';
import { RemoteTool } from './remotes/RemoteTool';
import { registerRemoteCommands } from './remotes/RemoteCommands';
import { registerProposalHandlers } from './team/Proposals';
import { registerAdoptionHandlers } from './team/AdoptProposals';
import { KnowledgeHealthService } from './team/KnowledgeHealthService';
import { refreshKnowledge, registerUpdateHandler } from './team/KnowledgeRefresh';
import { adoptProject } from './team/AgentCommands';
import * as path from 'node:path';
import * as os from 'node:os';
import { watchKnowledge } from './team/AgentKnowledge';
import { registerRelayModels } from './chat/RelayModel';
import { ModelDirectory } from './team/ModelDirectory';
import { TeamTracker } from './team/TeamTracker';
import { TeamPanel, TEAM_VIEW_ID } from './team/TeamPanel';
import { KnowledgePanel, KNOWLEDGE_VIEW_ID } from './team/KnowledgePanel';
import { SubscriptionsTracker } from './team/SubscriptionsTracker';
import { SubscriptionsPanel } from './team/SubscriptionsPanel';
import { SessionsPanel } from './team/SessionsPanel';
import { Launcher, LAUNCHER_VIEW_ID } from './team/Launcher';
import { CockpitPanel, LEGACY_FOCUS_TABS, resolveCockpitTab, toggleTeamAction, type CockpitTab } from './team/CockpitPanel';
import { RunTheater } from './team/RunTheater';
import { registerRoadmapBoard } from './roadmap/RoadmapBoard';
import { baseOfInstance, getAgentConfigs, getAgentDefinitions, invalidateAgentConfigs, isReserved, onInstanceReleased } from './config/AgentConfig';
import { agentDefinitionDirs } from './team/AgentDefinitions';
import { hasChatSessions, isSameMinor, testedVsCodeMinor } from './chat/proposed';
import type { StoredChat } from './chat/RelayChatStore';
import { SessionUpdateHandler } from './handlers/SessionUpdateHandler';
import { AgentStatusInfo, AgentStatusStore } from './core/AgentStatus';
import { readCodexRateLimits } from './core/CodexRateLimits';
import { readAntigravityUsage } from './core/AntigravityUsage';
import { ClaudeUsageProbe } from './core/ClaudeUsageProbe';
import { StatusBarManager } from './ui/StatusBarManager';
import { log, logError, disposeChannels } from './utils/Logger';
import { TraceJournal, activeTrace, setActiveTrace } from './trace/Trace';
import { initTelemetry, sendEvent } from './utils/TelemetryManager';
import { SideQuestions, latestActiveChat } from './chat/SideQuestion';
import { QuotaRouter } from './team/QuotaRouter';
import { TaskQueue } from './team/TaskQueue';
import { WorkTree } from './team/WorkTree';
import { registerAgentFileCompletion } from './team/AgentFileCompletion';
import { TasksPanel } from './team/TasksPanel';
import { isRunnerCopy } from './config/AgentNames';
import { runnerKind, signInCli } from './config/RunnerKind';
import { registerRunnerCommands } from './commands/RunnerCommands';
import { registerUpdateCheck } from './core/UpdateCheck';
import { RunLedgerStore, RunSessionRegistry } from './workflows/RunLedger';
import { openChatAndSend } from './chat/OpenChatAndSend';
import { SteeringMailbox } from './team/Steering';
import { projectAreas } from './team/AgentKnowledge';
import * as fs from 'node:fs';

/** Exposed for integration tests. */
export interface RelayExtensionApi {
  /** The agent editor (tests save its form without the page). */
  agentEditor: AgentEditor;
  /** Proposals agents made (notes, agents, knowledge), waiting for the user. */
  review: ReviewInbox;
  /** The knowledge health check (tests read what it flagged). */
  knowledgeHealth: KnowledgeHealthService;
  /** Workflow gate cards waiting for the user. */
  gates: GateCards;
  /** The workflow editor (tests save its form without the page). */
  workflowEditor: WorkflowEditor;
  /** Servers agents can run commands on (tests answer its cards). */
  remotes: RemoteTool;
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
  /** This window's run journal (tests read its events, filtered by its `runId`). */
  trace: TraceJournal;
}

export function activate(context: vscode.ExtensionContext): RelayExtensionApi {
  // The rewrite's engine and chat (docs/design/relay-rewrite-brief.md), beside the old ones until phase 8
  const runtime = startRuntime(context);
  if (runtime) {
    registerChatPanels(context, runtime);
    registerDiffNotes(context, runtime);
  }
  log('Relay extension activating...');
  // The built-in agents and workflows first: project files that `extends:` one (Security) are
  // skipped as "no agent of that name" when anything reads the agent files before they exist
  installBuiltins(context.extensionUri);
  invalidateAgentConfigs();

  // --- Telemetry ---
  const telemetryReporter = initTelemetry();
  context.subscriptions.push(telemetryReporter);

  // --- Run journal (local only, no text: docs/design/session-trace.md) ---
  const trace = new TraceJournal(vscode.Uri.joinPath(context.storageUri ?? context.globalStorageUri, 'trace').fsPath);
  setActiveTrace(trace);
  context.subscriptions.push({ dispose: () => { trace.dispose(); if (activeTrace() === trace) { setActiveTrace(undefined); } } });
  // (after activation: pruning reads the folder)
  setTimeout(() => { void trace.prune(); }, 0);
  trace.emit('trace.open', {
    version: context.extension.packageJSON?.version ?? 'unknown', vscode: vscode.version, pid: process.pid,
    storage: context.storageUri ? 'workspace' : 'global',
  });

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
  /** Consult sessions (TeamHub's, set once it exists): read-only whatever their agent. */
  let isConsultSession: (sessionId: string) => boolean = () => false;
  const isSideSession = (sessionId: string): boolean => !!sideQuestions?.owns(sessionId);
  // Read-only: side questions, consultations, and agents whose file says `read-only: true` (refused before any auto-approve)
  const isReadOnlySession = (sessionId: string): boolean => isSideSession(sessionId)
    || isConsultSession(sessionId)
    || !!sessionManager.getSession(sessionId)?.readOnly
    || !!getAgentConfigs()[sessionManager.getSession(sessionId)?.agentName ?? '']?.definition?.readOnly;
  const connectionManager = new ConnectionManager(sessionUpdateHandler, {
    changeTracker,
    turnRouter,
    // In a chat turn: native confirmation; otherwise PermissionHandler falls back to a QuickPick
    permissionPrompter: params => turnRouter.requestPermission(params),
    // Read-only: side questions, and agents whose file says `read-only: true` (refused before any auto-approve)
    isReadOnly: (sessionId: string): boolean => isReadOnlySession(sessionId),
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
  const kindOf = (name: string) => runnerKind(name, sessionManager.getAgentSession(name)?.initResponse.agentInfo?.name);
  const isCodex = (name: string) => kindOf(name) === 'codex';
  // Claude Code answers `/usage` (plan limits) locally; asked in a hidden side session
  const isClaude = (name: string) => kindOf(name) === 'claude';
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

  const skillSelection = new SkillSelection();
  const knowledgePins = new KnowledgeSelection();
  registerSkillCommands(context);
  const chatParticipant = registerChatParticipant(context, sessionManager, sessionUpdateHandler, turnRouter, changeTracker, skillSelection);
  warnIfUntestedVsCode(context);
  registerUpdateCheck(context);
  // Agent hand-offs: agents from *.agent.md files with `handoffs:` get a `handoff` tool
  const team = new TeamHub(context.extensionPath, sessionManager, turnRouter, chatParticipant.runTurn, { isReadOnlySession, isSideSession });
  isConsultSession = id => team.isConsultSession(id);
  team.setUpdates(sessionUpdateHandler);
  // Mid-flight steering: notes the user sends to running work, delivered at its next turn boundary
  const steering = new SteeringMailbox();
  team.setSteering(steering);
  context.subscriptions.push(team);
  // Every model the runners offer, for VS Code's model picker in Relay chats
  const modelDirectory = new ModelDirectory(context.globalState);
  const agentEditor = new AgentEditor(context.extensionUri, modelDirectory);
  // (a reset can put an agent back on another runner: its free old processes go at once)
  registerAgentCommands(context, agentEditor, () => { sessionManager.retireStaleRunners(isReserved); });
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
  // A runner's own housekeeping (Claude Code's plan files, settings) is not the user's work
  const runnerDirs = ['.claude', '.gemini', '.codex'].map(d => path.join(os.homedir(), d) + path.sep);
  const isRunnerFile = (p: string) => runnerDirs.some(d => p.startsWith(d));
  changeTracker.setIgnore(isRunnerFile);
  void changeTracker.keepAll(isRunnerFile); // (and any already listed leave the Changes tab)
  // Each change also says which agent wrote it, from what kind of work, and why it is held in
  // the Changes tab instead of the chat's own Keep/Undo bar (the tab is otherwise a mystery)
  changeTracker.setOwnerResolver(id => {
    const root = workTree.rootOf(id);
    const trace = turnRouter.get(id)?.trace;
    // (detached sessions, review loops, workflow stages and hand-offs: the work tree may not
    // know their parent, the turn's trace does)
    const chat = relaySessions?.store.findBySession(root)
      ?? (trace?.chatId ? relaySessions?.store.get(trace.chatId) : undefined)
      ?? (trace?.parentSession ? relaySessions?.store.findBySession(workTree.rootOf(trace.parentSession)) : undefined);
    if (!chat && sideQuestions?.owns(root)) { return undefined; }
    const agentName = sessionManager.getSession(id)?.agentName;
    const agent = agentName ? baseOfInstance(agentName).split('@')[0] : undefined;
    const kind = trace?.kind;
    const source: ChangeSource = chat?.id.startsWith('task-') || kind === 'task' ? 'task'
      : kind === 'handoff' || kind === 'review-loop' || kind === 'workflow' ? kind
      : kind === 'signoff' ? 'review-loop'
      : chat ? 'chat' : 'cli';
    const reason = source === 'task' ? 'Background task'
      : !vscode.workspace.getConfiguration('relay').get<boolean>('chat.nativeEdits', true) ? 'Inline chat edits off'
      : 'Outside inline chat diff';
    const spec = chat?.spec ?? trace?.spec;
    const extra = { ...(agent ? { agent } : {}), source, reason, ...(spec ? { spec } : {}) };
    if (!chat) { return { key: `session:${root}`, label: agent ? `${agent} session` : 'Agent session', ...extra }; }
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return { key: chat.id, label: chat.label, chatId: chat.id, folder: chat.sessionCwd && chat.sessionCwd !== ws ? chat.sessionCwd : undefined, ...extra };
  });
  // Knowledge areas' contents pages follow their files
  context.subscriptions.push(watchKnowledge());
  // Reports agents write (write_report): saved in .relay/reports, opened in the report viewer
  const reports = new Reports(context.extensionUri);
  team.setReports(reports);
  context.subscriptions.push(reports, vscode.commands.registerCommand('relay.openReport', (file?: string) => reports.open(typeof file === 'string' ? file : undefined)));
  // The project's roadmap (.relay/roadmap.md, milestone roadmaps, slice specs): run a slice, plan a milestone, tick a slice; roadmap_status for agents
  registerRoadmapCommands(context, () => relaySessions);
  team.setRoadmap(() => roadmapStatusText(relaySessions));
  // The Roadmap Board (an editor of .relay/roadmap.md, and the Cockpit's Plan tab)
  const roadmapBoard = registerRoadmapBoard(context, () => relaySessions);
  // Servers agents can run commands on (remote_run), with approval for anything that changes something
  const remotes = new RemoteTool();
  team.setRemotes(remotes, id => workTree.rootOf(id));
  registerRemoteCommands(context, remotes);
  // Workflows: their gate cards, and Run Workflow… (the built-ins were installed at the start)
  getWorkflows(); // (shows the declared /feature, /bugfix, ... for the workflows that exist)
  const gates = new GateCards();
  context.subscriptions.push(
    vscode.commands.registerCommand('relay.workflow.gate', (id: string, action: 'approve' | 'back' | 'stop') => gates.answer(id, action)),
    vscode.commands.registerCommand('relay.runWorkflow', (command?: string) => pickAndRunWorkflow(command)));
  const workflowEditor = new WorkflowEditor(context.extensionUri);
  context.subscriptions.push(
    vscode.commands.registerCommand('relay.editWorkflow', (command?: string) => (typeof command === 'string' ? workflowEditor.openWorkflow(command) : pickWorkflowToEdit(workflowEditor))),
    vscode.commands.registerCommand('relay.newWorkflow', () => workflowEditor.openNew()));
  // Proposals agents make (notes, new experts, starter knowledge), until the user keeps or drops each
  const review = new ReviewInbox(context.workspaceState);
  registerProposalHandlers(review, {
    createAgent: async (form, scope, base) => {
      // A project's change to an agent: its file in the project's .relay/agents, extending it
      const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const file = base && ws ? path.join(ws, '.relay', 'agents', `${form.name || base}.agent.md`) : undefined;
      const saved = await agentEditor.save({ scope, base, file }, form, scope);
      return typeof saved === 'string' ? saved : undefined;
    },
    openAgentForm: (form, scope, id, base) => agentEditor.openNew(form, scope, () => review.done(id), base),
  });
  registerAdoptionHandlers(review);
  // Knowledge health: free checks for stale knowledge (code moved, newer releases, age, notes), and Refresh
  const knowledgeHealth = new KnowledgeHealthService(context.workspaceState);
  team.setKnowledgeHealth(knowledgeHealth);
  registerUpdateHandler(review, knowledgeHealth);
  context.subscriptions.push(knowledgeHealth,
    vscode.commands.registerCommand('relay.checkKnowledge', async () => {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Checking knowledge…' }, () => knowledgeHealth.check());
      const n = knowledgeHealth.list().length;
      void vscode.window.showInformationMessage(n ? `Relay: ${n} knowledge item(s) may be out of date.` : 'Relay: the knowledge folders look up to date.', ...(n ? ['Refresh…'] : []))
        .then(c => { if (c) { void refreshKnowledge(knowledgeHealth); } });
    }),
    vscode.commands.registerCommand('relay.refreshKnowledge', (area?: string) => refreshKnowledge(knowledgeHealth, typeof area === 'string' ? area : undefined)));
  context.subscriptions.push(vscode.commands.registerCommand('relay.adoptProject', adoptProject));
  team.setReview(review, modelDirectory, id => relaySessions?.store.findBySession(workTree.rootOf(id))?.label ?? 'an agent session');
  context.subscriptions.push(review,
    vscode.commands.registerCommand('relay.review.keep', async (id: string) => {
      const wasUpgrade = review.get(id)?.kind === 'upgrade';
      const kept = await review.keep(id);
      if (kept && wasUpgrade && !review.list().some(i => i.kind === 'upgrade')) { offerProseCleanup(); }
      return kept;
    }),
    vscode.commands.registerCommand('relay.review.edit', (id: string) => review.edit(id)),
    vscode.commands.registerCommand('relay.review.drop', (id: string) => review.drop(id)),
    vscode.commands.registerCommand('relay.review.keepAll', async () => {
      const hadUpgrade = review.list().some(i => i.kind === 'upgrade');
      const { kept, errors } = await review.keepAll();
      if (hadUpgrade && !review.list().some(i => i.kind === 'upgrade')) { offerProseCleanup(); }
      if (errors.length) { void vscode.window.showWarningMessage(`Relay: applied ${kept}; ${errors.length} could not be: ${errors.join(' ')}`); }
    }),
    vscode.commands.registerCommand('relay.review.dropAll', () => review.dropAll()));
  // Upgrading a project's .relay/ from folder specialists to Knowledge Packs (cards in To review)
  registerUpgradeHandlers(review);
  context.subscriptions.push(
    vscode.commands.registerCommand('relay.upgradeProject', async () => {
      const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!ws) { void vscode.window.showInformationMessage('Relay: open a project folder first.'); return; }
      const { added } = proposeProjectUpgrade(ws, review);
      if (!added) { void vscode.window.showInformationMessage('Relay: this project already uses Next-Gen Knowledge Packs.'); return; }
      await vscode.commands.executeCommand('relay.cockpit.openTab', 'inbox').then(undefined, () => undefined);
      void vscode.window.showInformationMessage(`Relay: added ${added} upgrade card(s) to To review — preview or click Apply all in the Cockpit's Inbox.`);
    }),
    vscode.commands.registerCommand('relay.upgradeProject.polishWithLead', async () => {
      // (Lead cleans up after the specialists are folded, never while their files are still there)
      if (review.list().some(i => i.kind === 'upgrade')) {
        const go = 'Apply all & clean up';
        const c = await vscode.window.showInformationMessage('Apply the pending .relay/ upgrade cards first so specialist files are folded before Lead cleans up the prose?', { modal: true }, go);
        if (c !== go) { return; }
        const { errors } = await review.keepAll();
        if (errors.length) { void vscode.window.showWarningMessage(`Relay: ${errors.length} upgrade card(s) could not be applied: ${errors.join(' ')}`); }
      }
      teamPanel.offerPolishBanner(false);
      await openChatAndSend('Lead', POLISH_PROMPT);
    }));
  /** After the last upgrade card is applied: offer Lead's clean-up of the prose that still names the specialists. */
  function offerProseCleanup(): void {
    teamPanel.offerPolishBanner(true);
    const go = 'Clean up prose with Lead…';
    void vscode.window.showInformationMessage('Relay: upgraded .relay/ to Knowledge Packs.', go)
      .then(c => { if (c === go) { void vscode.commands.executeCommand('relay.upgradeProject.polishWithLead'); } });
  }
  // The Relay Cockpit: one right-hand view (relay-team) whose tabs are the panels below
  const cockpit = new CockpitPanel(context.extensionUri);
  context.subscriptions.push(cockpit,
    vscode.window.registerWebviewViewProvider(TEAM_VIEW_ID, cockpit, { webviewOptions: { retainContextWhenHidden: true } }));
  const teamPanel = new TeamPanel(context.extensionUri, teamTracker, workTree, review, id => sessionManager.isBusy(id), knowledgeHealth);
  // (Work and Inbox: live, so their badges count while another tab is shown)
  cockpit.attach('team', teamPanel, { live: true });
  cockpit.attach('plan', roadmapBoard.pane);
  // The Knowledge tab: every pack, its health and actions, and modules no pack covers
  const knowledgePanel = new KnowledgePanel(context.extensionUri, review, knowledgeHealth, knowledgePins);
  const IGNORED_MODULES = 'relay.librarian.ignoredModules';
  knowledgePanel.setIgnoredModules(() => context.workspaceState.get<string[]>(IGNORED_MODULES, []));
  cockpit.attach('knowledge', knowledgePanel);
  // The Dashboard's summaries of the other tabs (the task queue's is added where the queue is made)
  teamPanel.setDashboardSource('changesSummary', () => {
    const pending = changeTracker.pending();
    return { files: pending.length, chats: new Set(pending.map(([, c]) => c.owner?.key ?? '')).size };
  }, l => changeTracker.onDidChange(l));
  teamPanel.setDashboardSource('boardSummary', () => roadmapBoard.summary(), l => roadmapBoard.onDidChange(l));
  teamPanel.setDashboardSource('uncoveredModulesCount', () => knowledgePanel.uncoveredModuleCount(), l => knowledgePanel.onDidChange(l));
  context.subscriptions.push(knowledgePanel,
    vscode.commands.registerCommand('relay.openKnowledge', () => vscode.commands.executeCommand(`${KNOWLEDGE_VIEW_ID}.focus`)));
  // Autocomplete in agent files (front matter keys and values)
  context.subscriptions.push(registerAgentFileCompletion(context.extensionUri, sessionManager, modelDirectory));
  context.subscriptions.push(teamTracker, teamPanel);
  // Subscriptions panel: a card per runner (state, account, usage, models, agents, sign in / stop / edit)
  const subsTracker = new SubscriptionsTracker(sessionManager, agentManager, agentStatus, modelDirectory);
  const subsPanel = new SubscriptionsPanel(context.extensionUri, subsTracker, {
    refreshUsage: async (name: string) => {
      const config = getAgentConfigs()[name];
      const kind = runnerKind(name);
      const scratch = vscode.Uri.joinPath(context.globalStorageUri, 'usage-probe').fsPath;
      const limits = kind === 'claude' ? await claudeUsage.read(name, true)
        : kind === 'codex' ? await readCodexRateLimits(undefined)
        // Antigravity: its print mode runs the built-in /usage (its agent protocol mode has none)
        : kind === 'antigravity' && config?.command ? await readAntigravityUsage(config.command, scratch, true)
        : undefined;
      if (limits) { agentStatus.noteLimits(name, limits); }
      subsTracker.refresh();
    },
    signIn: (name: string) => {
      // Sign in with the provider's own CLI (Claude Code: /login inside it)
      const cli = signInCli(name);
      const terminal = vscode.window.createTerminal({ name: `Sign in: ${name}` });
      terminal.show();
      terminal.sendText(cli);
      if (cli === 'claude') { void vscode.window.showInformationMessage('Relay: type /login in the terminal if Claude Code asks you to sign in.'); }
    },
    stop: async (name: string) => {
      const ok = await vscode.window.showWarningMessage(`Stop ${name} and every agent running on it? Work in progress is interrupted.`, { modal: true }, 'Stop');
      if (ok !== 'Stop') { return; }
      const onRunner = (agent: string) => agent === name || isRunnerCopy(agent, name) || getAgentConfigs()[agent]?.definition?.agent === name;
      for (const agent of sessionManager.getConnectedAgentNames().filter(onRunner)) { await sessionManager.disconnectAgent(agent); }
      for (const instance of agentManager.getRunningAgents().filter(a => onRunner(a.name))) { agentManager.killAgent(instance.id); }
      subsTracker.refresh();
    },
  });
  // (Quota: told it is visible only on its tab, where showing it reads usage)
  cockpit.attach('subs', subsPanel);
  // (the Dashboard's quota strip: runners some agent uses, by their worst limit)
  teamPanel.setDashboardSource('quotaSummary', () => subsTracker.snapshot().filter(s => s.agents.length).map(s => {
    const worst = s.limits.length ? Math.max(...s.limits.map(l => l.usedPercent)) : undefined;
    return { name: s.name, icon: s.icon, usedPercent: worst, limited: s.limits.some(l => l.status === 'rejected' || l.usedPercent >= 100) };
  }), l => subsTracker.onDidChange(l));
  context.subscriptions.push(subsTracker, subsPanel);

  // Saving an agent file applies what changed (model, effort) to that agent's live
  // sessions at once, and redraws the panels: the file is the agent's source of truth
  const agentSettings = () => new Map([...getAgentDefinitions().values()].map(d => [d.name, { agent: d.agent, model: d.model, effort: d.effort, readOnly: d.readOnly }]));
  let knownSettings = agentSettings();
  let agentFileTimer: ReturnType<typeof setTimeout> | undefined;
  const onAgentFiles = () => {
    clearTimeout(agentFileTimer);
    agentFileTimer = setTimeout(() => {
      const next = agentSettings();
      // A new runner (or a deleted file): processes still on the old runner go once free (their
      // options are the old runner's, and the Dashboard would keep showing them); busy or
      // claimed ones are retired when their claim ends, and none is reused meanwhile
      // (`SessionManager.retireIfStale`). The next chat starts the new runner.
      sessionManager.retireStaleRunners(isReserved);
      for (const [name, s] of next) {
        const before = knownSettings.get(name);
        const runnerChanged = !!before && s.agent !== before.agent;
        // (model and effort: the agent and its instances; read-only: its runner copies too)
        for (const sessionId of runnerChanged ? [] : sessionManager.sessionIdsForAgent(name, 'base')) {
          if (s.model && s.model !== before?.model) { void sessionManager.setOptionByCategory(sessionId, 'model', s.model).catch(e => logError(`${name}: model not applied`, e)); }
          if (s.effort && s.effort !== before?.effort) { void sessionManager.setOptionByCategory(sessionId, 'thought_level', s.effort).catch(e => logError(`${name}: effort not applied`, e)); }
        }
        // (made read-only: its live sessions go to a cautious mode now, not at their next session)
        if (s.readOnly && !before?.readOnly) {
          for (const sessionId of sessionManager.sessionIdsForAgent(name, 'agent')) {
            void (async () => {
              await sessionManager.setCautiousMode(sessionId).catch(e => logError(`${name}: cautious mode not set`, e));
              await sessionManager.enforceReadOnly(sessionId);
            })().catch(e => logError(`${name}: read-only mode not applied`, e));
          }
        }
      }
      knownSettings = next;
      teamTracker.refresh();
      subsTracker.refresh();
    }, 200);
  };
  // (a process left on an old runner because a turn or hand-off held it: retired when that ends,
  // after the releasing caller's own clean-up; a name claimed again meanwhile is kept. Prompts,
  // connects and spawns ending schedule the same check in SessionManager itself)
  const unsubscribeRelease = onInstanceReleased(() => sessionManager.scheduleStaleRetire());
  context.subscriptions.push({ dispose: unsubscribeRelease });
  sessionManager.on('stale-runners-retired', () => { teamTracker.refresh(); subsTracker.refresh(); });
  for (const dir of agentDefinitionDirs((vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath))) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), '*.agent.md'));
    const changed = () => { invalidateAgentConfigs(); onAgentFiles(); };
    context.subscriptions.push(watcher, watcher.onDidCreate(changed), watcher.onDidChange(changed), watcher.onDidDelete(changed));
  }

  // The Relay icon in the activity bar opens (toggles) the panels on the right
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(LAUNCHER_VIEW_ID, new Launcher(() => cockpit.isVisible())));

  /** Show a Cockpit tab in the right-hand bar (opening the bar when it is closed). */
  const showCockpitTab = async (tab: CockpitTab) => {
    cockpit.selectTab(tab);
    await vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar').then(undefined, () => undefined);
    await vscode.commands.executeCommand(`${TEAM_VIEW_ID}.focus`);
  };
  // The chat input's Team button (its dot says whether agents work or need you): hide the
  // Cockpit when it shows Work, else open the right-hand bar on Work (from a closed bar, or
  // from another Cockpit tab)
  const toggleTeam = async () => {
    const shown = cockpit.isVisible();
    const action = toggleTeamAction(shown, cockpit.activeTab);
    log(`team toggle: Cockpit ${shown ? `shown on ${cockpit.activeTab}` : 'not shown'}, ${action === 'close' ? 'hiding it' : 'showing Work'}`);
    if (action === 'close') {
      await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
      return;
    }
    await showCockpitTab('work');
  };
  // The old tab views' focus commands (keybindings, tests, other code) open their Cockpit tab
  for (const [viewId, tab] of Object.entries(LEGACY_FOCUS_TABS)) {
    context.subscriptions.push(vscode.commands.registerCommand(`${viewId}.focus`, () => showCockpitTab(tab)));
  }
  // The Run Theater: runs as lanes, live from the journal or replayed from a past file
  const theater = new RunTheater(context.extensionUri, trace);
  context.subscriptions.push(theater,
    vscode.commands.registerCommand('relay.cockpit.openTab', (tab?: unknown) => showCockpitTab(resolveCockpitTab(tab) ?? 'work')),
    vscode.commands.registerCommand('relay.cockpit.popOut', () => cockpit.popOut()),
    vscode.commands.registerCommand('relay.openRunTheater', (runIdOrFile?: unknown) => theater.open(runIdOrFile)));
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
      workTree.settle(undefined, id => sessionManager.isBusy(id));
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
        sessionManager.connectToAgent(def.name)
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
    relaySessions = registerRelayChatSessions(context, sessionManager, sessionUpdateHandler, turnRouter, chatParticipant.runTurn, skillSelection, modelDirectory, knowledgePins);
  } catch (e) {
    logError('Relay chat session type unavailable', e);
    void vscode.window.showWarningMessage(`Relay: VS Code ${vscode.version} changed the chat sessions API, so the "Relay" chat session type is off. @relay in the Chat view still works; check for a Relay update.`);
  }

  // Quota-aware models: a model whose usage limit is used up gives way to the agent's fallbacks
  const quota = new QuotaRouter(subsTracker, modelDirectory);
  team.setQuotaRouter(quota);
  // Run ledgers (the run clipboard) and which session plays which role in a run
  const runLedgers = new RunLedgerStore(vscode.Uri.joinPath(context.storageUri ?? context.globalStorageUri, 'runs').fsPath);
  setTimeout(() => { try { runLedgers.prune(); } catch (e) { logError('run ledgers not pruned', e); } }, 0);
  const runRegistry = new RunSessionRegistry();
  team.setRunSupport({ registry: runRegistry, ledgers: runLedgers });
  relaySessions?.setTeam({
    steering,
    quota, review, reports, gates, pin: (id, brief) => team.pin(id, brief),
    work: { progress: (root, p) => workTree.setWorkflow(root, p), link: (root, id, agent, task, round) => workTree.linkStage(root, id, agent, task, round) },
    recordsFor: stream => team.recordsFor(stream),
    ledgers: runLedgers,
    registry: runRegistry,
    setSessionRunContext: (id, ctx) => team.setSessionRunContext(id, ctx),
    setWorkMeta: (root, meta) => workTree.setRunMeta(root, meta),
    ignoredModules: () => context.workspaceState.get<string[]>(IGNORED_MODULES, []),
    recordUncoveredModules: modules => { knowledgePanel.setUncoveredModules(modules); teamPanel.refresh(); },
    takeSubmittedResult: sid => team.takeSubmittedResult(sid),
  });
  /** The chat a steering command is for: the one given (chat or session id), else a pick of the chats working now. */
  const steerTarget = async (targetId: unknown, verb: string): Promise<string | undefined> => {
    if (typeof targetId === 'string' && targetId) { return targetId; }
    const busy = relaySessions?.busyChats() ?? [];
    if (!busy.length) { void vscode.window.showInformationMessage('Relay: no chat is working now.'); return undefined; }
    if (busy.length === 1) { return busy[0].id; }
    const picked = await vscode.window.showQuickPick(busy.map(c => ({ label: c.label, description: c.agentName, id: c.id })), { title: `Relay: ${verb} which chat?` });
    return picked?.id;
  };
  const steerNote = async (note: unknown, title: string): Promise<string | undefined> => {
    const text = typeof note === 'string' && note.trim() ? note : await vscode.window.showInputBox({ title, prompt: 'What should the agent change or take into account?' });
    return text?.trim() || undefined;
  };
  context.subscriptions.push(
    // Nudge: a note for a running chat, delivered at its work's next turn boundary (never mid-tool-call)
    vscode.commands.registerCommand('relay.steer.nudge', async (targetId?: unknown, note?: unknown) => {
      const id = await steerTarget(targetId, 'nudge');
      const text = id && await steerNote(note, 'Relay: steering note (delivered at the next turn)');
      if (!id || !text || !relaySessions) { return; }
      if (relaySessions.nudge(id, text)) { vscode.window.setStatusBarMessage('$(comment) Relay: steering note queued for the next turn', 4000); }
    }),
    // Interrupt: stop the chat's running turn and go on with the note at once
    vscode.commands.registerCommand('relay.steer.interrupt', async (targetId?: unknown, note?: unknown) => {
      const id = await steerTarget(targetId, 'interrupt');
      const text = id && await steerNote(note, 'Relay: interrupt with a note');
      if (!id || !text || !relaySessions) { return; }
      const outcome = await relaySessions.interrupt(id, text);
      if (outcome === 'unknown') { void vscode.window.showWarningMessage('Relay: that chat is gone.'); return; }
      if (outcome === 'idle') {
        // (nothing running: the note is the chat's next message)
        await vscode.commands.executeCommand('relay.openSession', id);
        await new Promise(r => setTimeout(r, 300));
        await vscode.commands.executeCommand('workbench.action.chat.submit', { inputValue: text });
      }
    }),
    // A run's artifact (a clipboard item's file), from the Work view's pills
    vscode.commands.registerCommand('relay.ledger.openItem', async (artifactPath?: string) => {
      // (only a file under the runs folder: a message from the panel names no other file)
      if (typeof artifactPath !== 'string') { return; }
      const resolved = path.resolve(artifactPath);
      if (resolved.startsWith(path.resolve(runLedgers.runsDir) + path.sep) && fs.existsSync(resolved)) {
        await vscode.window.showTextDocument(vscode.Uri.file(resolved), { preview: true });
      }
    }),
    // Pin Knowledge Packs onto Relay chats: every turn includes them until unpinned. One pack
    // (from the Knowledge view) toggles; otherwise (toolbar picker, which passes its input
    // state) a quick pick replaces the pins
    vscode.commands.registerCommand('relay.knowledge.pin', async (areaName?: unknown) => {
      const ChatInput = (vscode as unknown as { TabInputChat?: new (...args: never[]) => unknown }).TabInputChat;
      const isChatTab = (t: vscode.Tab | undefined) => !!t && !!ChatInput && t.input instanceof ChatInput;
      const chatTabOpen = () => vscode.window.tabGroups.all.flatMap(g => g.tabs).some(isChatTab);
      if (typeof areaName === 'string' && areaName) {
        if (knowledgePins.toggle(areaName)) {
          if (!chatTabOpen()) {
            await vscode.commands.executeCommand('relay.openChat');
          } else if (isChatTab(vscode.window.tabGroups.activeTabGroup.activeTab)) {
            await vscode.commands.executeCommand('workbench.action.chat.focusInput');
          }
          vscode.window.setStatusBarMessage(`Relay: pinned #${areaName} in chat`, 4000);
        } else {
          vscode.window.setStatusBarMessage(`Relay: unpinned #${areaName}`, 3000);
        }
        return;
      }
      const picked = await vscode.window.showQuickPick(
        projectAreas().map(a => ({ label: a.title, description: `#${a.name}`, detail: a.description, name: a.name, picked: knowledgePins.has(a.name) })),
        { canPickMany: true, title: 'Pin Knowledge Packs in Relay chats' });
      if (picked === undefined) { return; }
      knowledgePins.set(picked.map(p => p.name));
      if (picked.length > 0 && !chatTabOpen()) { await vscode.commands.executeCommand('relay.openChat'); }
    }),
    // Draft a Knowledge Pack: Lead researches the subject and proposes it (the user approves it)
    vscode.commands.registerCommand('relay.knowledge.draftPack', async (modulePath?: string) => {
      // (a given path goes into an agent's prompt: plain path characters only, never "..")
      if (typeof modulePath === 'string' && modulePath.trim() && (!/^[\w./-]+$/.test(modulePath.trim()) || modulePath.includes('..'))) {
        void vscode.window.showWarningMessage(`Relay: "${modulePath.slice(0, 80)}" is not a folder path a Knowledge Pack can be drafted for.`);
        return;
      }
      const target = typeof modulePath === 'string' && modulePath.trim() ? modulePath.trim()
        : (await vscode.window.showInputBox({ title: 'Draft Knowledge Pack', prompt: 'Folder, module, or domain topic to document (e.g. src/workflows or Authentication)' }))?.trim();
      if (!target) { return; }
      await openChatAndSend('Lead', `Research ${target} in this codebase and draft a Knowledge Pack for it: its key architecture, invariants, path:line anchors and known traps. Propose it with propose_knowledge.`);
    }),
    // A module the user wants no Knowledge Pack for: the Librarian stops nudging about it
    vscode.commands.registerCommand('relay.knowledge.ignoreModule', async (modulePath?: string) => {
      if (typeof modulePath !== 'string' || !modulePath) { return; }
      const norm = modulePath.replace(/\\/g, '/').replace(/^\.\//, '');
      const ignored = context.workspaceState.get<string[]>(IGNORED_MODULES, []);
      if (!ignored.includes(norm)) { await context.workspaceState.update(IGNORED_MODULES, [...ignored, norm]); }
      knowledgePanel.removeUncoveredModule(modulePath);
      teamPanel.refresh();
      vscode.window.setStatusBarMessage(`Relay: no Knowledge Pack nudges for ${norm}`, 4000);
    }),
  );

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
    cockpit.attach('sessions', sessionsPanel);
    // (a chat bound to a slice spec started or ended: the board's statuses follow)
    context.subscriptions.push(chats.onDidChangeChats(() => roadmapBoard.refresh()));
    context.subscriptions.push(sessionsPanel,
      vscode.commands.registerCommand('relay.openSession', (id: string) => sessionsPanel.openSession(id)),
      vscode.commands.registerCommand('relay.renameChat', (id: string, label: string) => chats.renameChat(id, label)),
      vscode.commands.registerCommand('relay.archiveChat', (id: string) => chats.setArchived(id, true)),
      vscode.commands.registerCommand('relay.restoreChat', (id: string) => chats.setArchived(id, false)));

    // Side questions: a pane beside a chat for asking about the work without interrupting it
    const side = new SideQuestions(context.extensionUri, {
      sessionManager,
      updates: sessionUpdateHandler,
      chat: id => chats.store.get(id),
      latestChat: () => latestActiveChat(chats.store.list()),
      lanes: () => teamTracker.snapshot().lanes,
      scheme: RELAY_SESSION_TYPE,
    });
    sideQuestions = side;

    // Task inbox: tasks queued for the team, run in the background in their own chats
    const queue = new TaskQueue(context.workspaceState, (id, label, agent, prompt, stream, token, opts) => chats.runInBackground(id, label, agent, prompt, stream, token, opts));
    const tasksPanel = new TasksPanel(context.extensionUri, queue);
    cockpit.attach('tasks', tasksPanel, { live: true });
    teamPanel.setDashboardSource('tasksSummary', () => {
      const count = (status: string) => queue.list().filter(t => t.status === status).length;
      return { running: count('running'), queued: count('queued'), needsYou: count('needs-you') };
    }, l => queue.onDidChange(l));
    context.subscriptions.push(queue, tasksPanel,
      // relay.addTask(text, agent): queue a task (asks for them when not given)
      vscode.commands.registerCommand('relay.addTask', async (text?: string, agent?: string) => {
        const task = text ?? await vscode.window.showInputBox({ title: 'Relay: add a task to the queue', prompt: 'What should the team do?' });
        if (!task?.trim()) { return; }
        const names = [...getAgentDefinitions().values()];
        const who = agent ?? (names.length > 1 ? await vscode.window.showQuickPick(names.map(d => d.name), { title: 'Which agent runs it?' }) : names[0]?.name);
        if (who) { queue.add(task, who); }
      }));
    context.subscriptions.push(side, vscode.commands.registerCommand('relay.sideQuestion', (arg?: { sessionResource?: vscode.Uri } | vscode.Uri | string) => side.open(arg)),
      // For tests: ask in the open pane as if typed there
      vscode.commands.registerCommand('relay.sideQuestion.ask', (text: string) => side.ask(text)));
  }

  const statusBarManager = new StatusBarManager(sessionManager);

  // --- Pending changes (Keep / Undo) ---
  cockpit.attach('changes', registerChangesView(context, changeTracker, fileIO, () => turnRouter.busy(), l => {
    turnRouter.events.on('end', l);
    return new vscode.Disposable(() => { turnRouter.events.off('end', l); });
  }), { live: true });

  // --- Commands ---

  registerRunnerCommands(context, sessionManager, changeTracker, relaySessions);

  // --- Register disposables ---
  context.subscriptions.push(
    statusBarManager,
    {
      dispose: () => {
        sessionManager.dispose();
        sessionUpdateHandler.dispose();
        disposeChannels();
      },
    },
  );

  sendEvent('extension/activated', { version: vscode.extensions.getExtension('shepless.relay')?.packageJSON?.version ?? 'unknown' });
  log('Relay extension activated.');
  return {
    agentEditor,
    review,
    knowledgeHealth,
    gates,
    workflowEditor,
    remotes,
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
    trace,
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
  // (nothing async finishes here: what is queued is written synchronously)
  activeTrace()?.flushSync();
  log('Relay extension deactivated.');
}

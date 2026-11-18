import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import * as nodePath from 'node:path';

import type { SessionInfo, SessionManager } from '../core/SessionManager';
import type { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
import type { ChatTurnRunner, TurnOutcome } from './RelayChatParticipant';
import type { TurnRouter } from './TurnRouter';
import { SkillSelection, skillsLabel } from './SkillSelection';
import { KnowledgeSelection, knowledgeLabel } from './KnowledgeSelection';
import { isYieldRequested, registerKnowledgeVariables } from './proposed';
import { RelayChatStore, StoredChat, StoredTurn } from './RelayChatStore';
import { ChatImporter } from './ChatImporter';
import { GROUP } from './ChatGroups';
import { historyOf, recordTurn, RELAY_SESSION_TYPE } from './ChatTranscript';
import { chooseSkills } from './SkillPicker';
import { isReserved, baseOfInstance, claimInstance, getAgentConfig, getAgentNames, releaseInstance, reserveInstance, variantName, invalidateAgentConfigs } from '../config/AgentConfig';
import { agentDefinitionDirs } from '../team/AgentDefinitions';
import { RELAY_MODEL_VENDOR, selectModel } from './RelayModel';
import type { ModelDirectory } from '../team/ModelDirectory';
import { log, logError } from '../utils/Logger';
import { catchUp, runOnRoutes, TeamServices } from './TeamTurn';
import { getWorkflows, workflowOf } from '../workflows/Workflows';
import { pinnedKnowledge, projectAreas } from '../team/AgentKnowledge';
import { defaultVsCodeLspBridge, formatResolvedKnowledge, resolveKnowledge, type KnowledgeResolution } from '../team/KnowledgeResolver';
import { checkLibrarian, type LibrarianReport } from '../team/Librarian';
import type { Thoroughness } from '../team/ModelRouting';
import type { RunLedger } from '../workflows/RunLedger';
import { actionRow } from './ActionRow';
import { gitHead } from '../roadmap/Roadmap';
import { autoVerifyOn, checkRunsUnasked, finishSliceRun } from '../roadmap/SliceRun';
import { runAcceptanceVerification } from '../workflows/AcceptanceVerify';
import { silentStream } from './SilentStream';
import { activeTrace } from '../trace/Trace';
import { workflowDirs } from '../workflows/WorkflowDefinitions';
import { runWorkflow } from '../workflows/WorkflowRunner';
import { FINAL_NUDGE, MISSING_SUMMARY_NUDGE, summaryGapReason, waitForQuiet } from '../team/FinalReport';

import type { SessionConfigOption, SessionConfigSelectOption } from '@agentclientprotocol/sdk';
import { agentOfName } from '../config/AgentNames';

export { RELAY_SESSION_TYPE } from './ChatTranscript';

type Item = vscode.ChatSessionProviderOptionItem;
type Group = vscode.ChatSessionProviderOptionGroup;

// The picker shows an item's icon instead of its name, so only agents with a logo get one
const PERMISSION_ITEMS: Item[] = [
  { id: 'auto', name: 'Auto-approve', description: 'Approve every agent request without asking', default: true },
  { id: 'ask', name: 'Ask', description: 'Confirm each file edit or command' },
];

// (name only, detail in the tooltip: a description or icon would replace the name on the
// highlighted row; `pick` falls back to the first, so Balanced is the default)
const THOROUGHNESS_ITEMS: Item[] = [
  { id: 'balanced', name: 'Balanced', default: true, tooltip: 'Project check + 1 rival-family critic review (default)' },
  { id: 'fast', name: 'Fast', tooltip: 'Fastest: project check gate only unless a pack requires specialist review' },
  { id: 'thorough', name: 'Thorough', tooltip: 'Deepest: project check + 2-family ensemble critic review' },
];

const THOROUGHNESS = new Set<string>(THOROUGHNESS_ITEMS.map(i => i.id));

/** Ledger items worth a button at the end of a turn: designs, scopes, reviews and failed checks. */
const ARTIFACT_KINDS = new Set<string>(['design', 'scope', 'review']);

/** The Librarian's checks are git calls: never hold a turn's end longer than this for them. */
const LIBRARIAN_TIMEOUT_MS = 5000;

/** `files` (absolute or relative) relative to `root`, without those outside it. */
function relativeTo(root: string, files: string[]): string[] {
  return [...new Set(files.map(f => (nodePath.isAbsolute(f) ? nodePath.relative(root, f) : f).replace(/\\/g, '/'))
    .filter(f => f && !f.startsWith('..') && !nodePath.isAbsolute(f)))];
}

function chatResource(id: string): vscode.Uri {
  return vscode.Uri.from({ scheme: RELAY_SESSION_TYPE, path: `/${id}` });
}

function chatId(resource: vscode.Uri): string {
  return resource.path.replace(/^\//, '');
}

/** Selected item id per option group. */
type Selections = Partial<Record<string, string>>;

/**
 * An agent marked `read-only: true` (an instance, a runner copy or the agent itself): its
 * runner keeps its most cautious mode, so the toolbar never offers or applies a mode or
 * auto-approve for it (issue #1).
 */
function isReadOnlyAgent(name: string | undefined): boolean {
  if (!name) { return false; }
  return [name, baseOfInstance(name), agentOfName(name)].some(n => !!getAgentConfig(n)?.definition?.readOnly);
}

function selectionsOf(groups: readonly Group[] | undefined): Selections {
  const out: Selections = {};
  for (const g of groups ?? []) { if (g.selected) { out[g.id] = g.selected.id; } }
  return out;
}

/** Codicon logo for a configured agent, matched by name; undefined when there is none. */
function agentLogo(agentName: string): vscode.ThemeIcon | undefined {
  // Agents from agent files show the logo of the agent they run on
  const name = (getAgentConfig(agentName)?.definition?.agent ?? agentName).toLowerCase();
  if (name.includes('claude')) { return new vscode.ThemeIcon('claude'); }
  if (name.includes('codex') || name.includes('openai')) { return new vscode.ThemeIcon('openai'); }
  if (name.includes('gemini') || name.includes('antigravity')) { return new vscode.ThemeIcon('google-gemini'); }
  if (name.includes('copilot')) { return new vscode.ThemeIcon('copilot'); }
  return undefined;
}

/**
 * Picker labels are shown inline and truncate quickly, so drop trailing
 * qualifiers such as "Default (recommended)"; the full name stays in the description.
 */
function toItem(id: string, name: string, description?: string | null): Item {
  const short = name.replace(/\s*\([^)]*\)\s*$/, '') || name;
  return { id, name: short, description: description ?? (short !== name ? name : undefined) };
}

/** Flatten select options (which may be grouped) into option items. */
function selectItems(option: SessionConfigOption): Item[] {
  if (option.type !== 'select') { return []; }
  const flat: SessionConfigSelectOption[] = [];
  for (const o of option.options) {
    if ('group' in o) { flat.push(...o.options); } else { flat.push(o); }
  }
  return flat.map(o => toItem(o.value, o.name, o.description));
}

/** Whether two group lists show the same items and selections. */
function sameGroups(a: readonly Group[], b: readonly Group[] | undefined): boolean {
  const key = (groups: readonly Group[] | undefined) => JSON.stringify((groups ?? []).map(g => [
    g.id, g.selected?.id, g.items.map(i => [i.id, i.name, i.description, (i.icon as vscode.ThemeIcon | undefined)?.id]),
  ]));
  return key(a) === key(b);
}

function pick(items: Item[], ...ids: Array<string | undefined>): Item | undefined {
  for (const id of ids) {
    const found = id !== undefined ? items.find(i => i.id === id) : undefined;
    if (found) { return found; }
  }
  return items[0];
}

/**
 * Model / effort / mode choices the connected agent offers, with what it
 * currently uses. Prefers agent protocol Session Config Options over legacy modes/models.
 */
function agentChoices(session: SessionInfo | undefined) {
  const result: Array<{ id: string; name: string; icon: string; items: Item[]; current?: string; configId?: string }> = [];
  if (!session) { return result; }
  const config = session.configOptions ?? [];
  const byCategory = (category: string) => config.find(o => o.category === category && o.type === 'select');

  const model = byCategory('model');
  if (model) {
    result.push({ id: GROUP.model, name: 'Model', icon: 'sparkle', items: selectItems(model), current: String(model.currentValue), configId: model.id });
  } else if (session.models?.availableModels.length) {
    result.push({
      id: GROUP.model, name: 'Model', icon: 'sparkle',
      items: session.models.availableModels.map(m => toItem(m.modelId, m.name, m.description)),
      current: session.models.currentModelId,
    });
  }

  const effort = byCategory('thought_level');
  if (effort) {
    result.push({ id: GROUP.effort, name: 'Effort', icon: 'lightbulb', items: selectItems(effort), current: String(effort.currentValue), configId: effort.id });
  }

  const mode = byCategory('mode');
  if (mode) {
    result.push({ id: GROUP.mode, name: 'Mode', icon: 'symbol-event', items: selectItems(mode), current: String(mode.currentValue), configId: mode.id });
  } else if (session.modes?.availableModes.length) {
    result.push({
      id: GROUP.mode, name: 'Mode', icon: 'symbol-event',
      items: session.modes.availableModes.map(m => toItem(m.id, m.name, m.description)),
      current: session.modes.currentModeId,
    });
  }
  return result;
}

/**
 * Registers the "Relay" chat session type: a native chat session whose input
 * toolbar has pickers for the agent, its model, reasoning effort, mode and
 * permission policy. Requests are served by the regular agent protocol chat handler.
 */
/** Pack names the prompt references through the `#` completions (`relay.knowledge:<name>`). */
function referencedPacks(references: readonly vscode.ChatPromptReference[] | undefined): string[] {
  const names: string[] = [];
  for (const ref of references ?? []) {
    if (ref.id?.startsWith('relay.knowledge:')) { names.push(ref.id.slice('relay.knowledge:'.length)); }
    else if (typeof ref.value === 'string' && /^#[\w-]+$/.test(ref.value)) { names.push(ref.value.slice(1)); }
  }
  return names.filter(Boolean);
}

export function registerRelayChatSessions(
  context: vscode.ExtensionContext,
  sessionManager: SessionManager,
  sessionUpdateHandler: SessionUpdateHandler,
  router: TurnRouter,
  runTurn: ChatTurnRunner,
  skills: SkillSelection,
  directory: ModelDirectory,
  knowledgePins: KnowledgeSelection = new KnowledgeSelection(),
): {
  handler: vscode.ChatRequestHandler;
  store: RelayChatStore;
  disconnectIdleAgents(maxIdleMs: number): Promise<string[]>;
  preferAgent(agentName: string): void;
  /** Quota-aware model choice and hand-off records (set once the team hub and usage tracking exist). */
  setTeam(team: TeamServices): void;
  /**
   * Run a prompt in a chat that has no open tab (a queued task): the chat is created with
   * the agent and Auto-approve picked, saved like any chat, and listed in Relay Sessions.
   */
  runInBackground(id: string, label: string, agentName: string, prompt: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken, opts?: { spec?: string }): Promise<vscode.ChatResult>;
  /**
   * Bind a slice spec to the next new chat whose first message names it (within two
   * minutes): `relay.roadmap.runSlice` opens a chat and sends its kickoff through the input.
   */
  bindSpecToNextChat(spec: string): void;
  /** Specs of chats with a turn running now (a slice's `building` status). */
  activeSpecs(): Set<string>;
  /** Saved chats plus agent sessions not owned by a chat (what the sessions list shows). */
  listChats(): Promise<StoredChat[]>;
  /** A chat as opened from the list (loads an imported session's history). */
  openChat(id: string): Promise<StoredChat | undefined>;
  /** Re-list sessions; `connect` starts runners that are not running, to list theirs. */
  refreshChats(connect?: boolean): Promise<StoredChat[]>;
  /** Fired when chats are added, continued or re-listed. */
  onDidChangeChats: vscode.Event<void>;
  /** Rename a chat (the agent's titles then no longer replace it). */
  renameChat(id: string, label: string): Promise<void>;
  /** Archive (out of the lists) or restore a chat. */
  setArchived(id: string, archived: boolean): Promise<void>;
  /** Delete a chat from Relay (the agent's own saved session stays). */
  deleteChat(id: string): Promise<void>;
  /** Chats with a turn running now (what Nudge and Interrupt offer). */
  busyChats(): StoredChat[];
  /** Queue a steering note for a chat (by chat or agent session id): its work takes it at its next turn boundary. */
  nudge(targetId: string, note: string): boolean;
  /**
   * Stop a chat's running turn and continue it with the note: `queued` once the turn stopped
   * (its handler runs the note next), `idle` when nothing was running (send it as a message),
   * `unknown` when no chat has that id.
   */
  interrupt(targetId: string, note: string): Promise<'queued' | 'idle' | 'unknown'>;
} {
  let team: TeamServices | undefined;
  const storageDir = (context.storageUri ?? context.globalStorageUri).fsPath;
  const store = new RelayChatStore(`${storageDir}/relay-chats`);
  const importer = new ChatImporter(context.globalState, sessionManager, sessionUpdateHandler, store);
  context.subscriptions.push(importer);
  const importAgentSessions = (connect = false) => importer.importAgentSessions(connect);
  const importHistory = (chat: StoredChat) => importer.importHistory(chat);

  const toItem = (chat: StoredChat): vscode.ChatSessionItem => {
    const item = controller.createChatSessionItem(chatResource(chat.id), chat.label);
    item.description = chat.agentName;
    item.timing = { created: chat.createdAt, lastRequestEnded: chat.updatedAt };
    return item;
  };
  /** Fired when chats are added, continued or re-listed (the sessions panel redraws). */
  const chatsChanged = new vscode.EventEmitter<void>();
  context.subscriptions.push(chatsChanged);

  /** VS Code's own session list: Relay chats, not archived ones. */
  const listItems = () => controller.items.replace(store.list().filter(c => !c.archived && (c.turns.length || c.imported || c.pendingPrompt)).map(toItem));

  // A chat takes its agent's own session title (short, e.g. "Code Review For Math.ts")
  // instead of its first message, until the user renames it
  const onSessionInfo = (sessionId: string, update: { title?: string | null }) => {
    const chat = update.title ? store.findBySession(sessionId) : undefined;
    if (!chat || chat.renamed || chat.label === update.title) { return; }
    chat.label = update.title!;
    void store.save(chat).then(() => { listItems(); chatsChanged.fire(); }, e => logError('Relay: saving a chat title failed', e));
  };
  sessionManager.on('session-info-changed', onSessionInfo);
  context.subscriptions.push({ dispose: () => sessionManager.off('session-info-changed', onSessionInfo) });

  const controller = vscode.chat.createChatSessionItemController(RELAY_SESSION_TYPE, async () => {
    await store.load();
    await importAgentSessions();
    listItems();
  });

  /** Agent preselected for the next blank chat (from the Agents view). */
  let preferredAgent: string | undefined;

  /** Agent whose slash commands the chat input offers: the one last picked or used. */
  let commandsAgent: string | undefined;
  const showCommandsOf = (agentName: string | undefined) => {
    commandsAgent = agentName;
    const names = (agentName ? sessionManager.getAgentSession(agentName)?.availableCommands ?? [] : []).map(c => c.name);
    void vscode.commands.executeCommand('setContext', 'relay.agentCommands', `,${names.join(',')},`);
  };
  sessionManager.on('available-commands-changed', (sessionId: string) => {
    if (sessionManager.getSession(sessionId)?.agentName === commandsAgent) { showCommandsOf(commandsAgent); }
  });
  const liveStates = new Set<vscode.ChatSessionInputState>();
  /**
   * Selections each input state showed after our last update. Only values that
   * differ from these were picked by the user: our own updates echo back as
   * change events, and re-applying them makes chats with different picks
   * overwrite each other's agent options in a loop.
   */
  const shown = new WeakMap<vscode.ChatSessionInputState, Selections>();

  const buildGroups = (previous: Selections): Group[] => {
    // Your agents (agent files) only; the providers they run on are listed when there are none yet
    const names = getAgentNames();
    const defined = names.filter(n => getAgentConfig(n)?.definition);
    const agentItems: Item[] = (defined.length ? defined : names).map(name => {
      const def = getAgentConfig(name)?.definition;
      const icon = def ? new vscode.ThemeIcon(def.icon ?? 'hubot') : agentLogo(name);
      // (no description: the picker shows it instead of the name on the highlighted row; it is
      // in the Team panel and the agent editor)
      return { id: name, name, icon };
    });
    // A chat keeps its agent; a new one starts with the default agent (`default: true`), else the first
    const fallback = defined.find(n => getAgentConfig(n)?.definition?.isDefault) ?? (defined.length ? undefined : sessionManager.getActiveAgentName() ?? undefined);
    // A chat continuing a session started outside Relay runs on that session's runner itself
    const prevAgent = previous[GROUP.agent];
    if (prevAgent && !agentItems.some(i => i.id === prevAgent) && getAgentConfig(prevAgent) && !getAgentConfig(prevAgent)?.definition) {
      agentItems.push({ id: prevAgent, name: prevAgent, icon: agentLogo(prevAgent), description: 'Continues a session started outside Relay' });
    }
    const agent = pick(agentItems, previous[GROUP.agent], fallback);
    const groups: Group[] = [{
      id: GROUP.agent, name: 'Agent', icon: new vscode.ThemeIcon('hubot'), items: agentItems, selected: agent,
      commands: [{ title: 'New Agent…', command: 'relay.newAgent' }, { title: 'Edit Agent…', command: 'relay.editAgent' }, { title: 'Ask a Side Question…', command: 'relay.sideQuestion' }],
    }];

    // Model / effort / mode are only known once the selected agent is connected.
    // An agent's model is picked in VS Code's own model picker (Relay's models); its effort
    // here, where Relay can show the agent's actual value (VS Code's picker keeps its own)
    const session = agent ? sessionManager.getAgentSession(agent.id) : undefined;
    const def = agent ? getAgentConfig(agent.id)?.definition : undefined;
    const readOnly = !!def?.readOnly;
    // (a read-only agent's mode is its runner's most cautious one: never offered)
    const choices = agentChoices(session).filter(c => (!def || c.id !== GROUP.model) && (!readOnly || c.id !== GROUP.mode));
    for (const choice of choices) {
      if (!choice.items.length) { continue; }
      groups.push({
        id: choice.id, name: choice.name, icon: new vscode.ThemeIcon(choice.icon), items: choice.items,
        selected: pick(choice.items, previous[choice.id], choice.current),
      });
    }

    // A workflow for the next prompt: each is also a slash command (/feature), so typing /
    // lists them; picking one runs the next message through its stages
    const workflows = [...getWorkflows().values()];
    if (workflows.length) {
      const none: Item = { id: 'none', name: 'Workflow', description: 'No workflow: the agent answers directly' };
      const items: Item[] = [none, ...workflows.map(w => ({
        // (no slashCommand: VS Code would take "/feature <request>" as picking this and drop the request;
        // no icon: the picker would show it instead of the name)
        id: w.command, name: w.name,
        description: w.stages.map(s => s.name).join(' → '),
        tooltip: `**/${w.command}**${w.description ? `: ${w.description}` : ''}\n\n${w.stages.map(s => `${s.name} (${s.agent}${s.gate.kind !== 'none' ? `, ${s.gate.kind}` : ''})`).join(' → ')}`,
      }))];
      groups.push({
        id: GROUP.workflow, name: 'Workflow', icon: new vscode.ThemeIcon('run-all'), items, selected: pick(items, previous[GROUP.workflow]) ?? none,
        commands: [{ title: 'Edit Workflows…', command: 'relay.editWorkflow' }, { title: 'New Workflow…', command: 'relay.newWorkflow' }],
      });
    }

    // Skills for the next prompt: picked (several at once) in a quick pick, shown as one item.
    // Markdown skills work with any agent, so the picker shows even without agent commands
    if (agent) {
      const picked = skills.get(agent.id).map(s => s.name);
      const none: Item = { id: 'none', name: picked.length ? 'No skills' : 'Skills', description: 'Run the prompt without a skill' };
      const items = picked.length ? [none, { id: 'picked', name: skillsLabel(picked), description: picked.join(', ') }] : [none];
      groups.push({
        id: GROUP.skills, name: 'Skills', icon: new vscode.ThemeIcon('extensions'), items, selected: items[items.length - 1],
        commands: [
          { title: 'Choose Skills…', command: 'relay.skills.choose', arguments: [agent.id] },
          { title: 'New Skill…', command: 'relay.skills.new' },
          { title: 'Add Skill Files…', command: 'relay.skills.addPath' },
        ],
      });
    }

    // How hard the team checks the work (project check, rival critics); Relay's own, never
    // applied to the runner. Saved with the chat like the other picks
    groups.push({
      id: GROUP.thoroughness, name: 'Thoroughness', icon: new vscode.ThemeIcon('verified-outline'), items: THOROUGHNESS_ITEMS,
      selected: pick(THOROUGHNESS_ITEMS, previous[GROUP.thoroughness], 'balanced'),
    });

    // Knowledge Packs pinned onto every turn (all chats share the pins); without pins the
    // packs are resolved from the task. Shown only when the project has packs or pins
    const areas = team ? projectAreas() : [];
    if (areas.length > 0 || knowledgePins.get().length > 0) {
      const validPins = knowledgePins.get().filter(n => !areas.length || areas.some(a => a.name === n));
      const none: Item = { id: 'none', name: validPins.length ? 'No pinned packs' : 'Knowledge', description: 'Resolve Knowledge Packs automatically from the task' };
      const items = validPins.length ? [none, { id: 'pinned', name: knowledgeLabel(validPins), description: validPins.map(n => `#${n}`).join(', ') }] : [none];
      groups.push({
        id: GROUP.knowledge, name: 'Knowledge', icon: new vscode.ThemeIcon('pinned'), items, selected: items[items.length - 1],
        commands: [
          { title: 'Pin Knowledge Packs…', command: 'relay.knowledge.pin' },
          { title: 'Draft Knowledge Pack…', command: 'relay.knowledge.draftPack' },
        ],
      });
    }

    // Agents with their own modes (e.g. Claude: Manual / Accept edits / Bypass) already
    // cover the permission policy, so only offer ours otherwise. Not `kind: 'permissions'`:
    // VS Code hides its permission picker in sessions locked to an extension agent.
    // A read-only agent gets neither: Relay refuses its permission requests whatever is picked
    if (readOnly || choices.some(c => c.id === GROUP.mode)) { return groups; }
    groups.push({
      id: GROUP.permissions, name: 'Permissions', icon: new vscode.ThemeIcon('shield'), items: PERMISSION_ITEMS,
      selected: pick(PERMISSION_ITEMS, previous[GROUP.permissions]),
    });
    return groups;
  };

  const refresh = (state: vscode.ChatSessionInputState, selections = selectionsOf(state.groups)) => {
    const groups = buildGroups(selections);
    shown.set(state, selectionsOf(groups));
    if (!sameGroups(groups, state.groups)) { state.groups = groups; }
  };

  /**
   * Connect the selected agent (spawning it if needed) so its models etc. can be listed.
   * Other agents stay connected, so each chat can keep its own agent.
   */
  const ensureAgent = async (agentName: string | undefined): Promise<SessionInfo | undefined> => {
    if (!agentName) { return undefined; }
    // (not a free pre-warmed session left on a runner the agent file no longer names)
    sessionManager.retireIfStale(agentName);
    const existing = sessionManager.getAgentSession(agentName);
    if (existing) { return existing; }
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Connecting to ${agentName}…` },
      () => sessionManager.connectToAgent(agentName),
    );
  };

  /** Push the picked model / effort / mode to the agent when they differ from its current values. */
  /** Recent sets per session option: a loop breaker (two pickers fighting over one session). */
  const recentSets = new Map<string, number[]>();
  const applySelections = async (session: SessionInfo, selected: Selections): Promise<void> => {
    const readOnly = isReadOnlyAgent(session.agentName);
    for (const choice of agentChoices(session)) {
      // A read-only agent's mode stays the cautious one Relay set (a stale or crafted pick included)
      if (readOnly && choice.id === GROUP.mode) {
        if (selected[choice.id]) { log(`agent session: ${session.agentName} is read-only; mode ${selected[choice.id]} not applied`); }
        continue;
      }
      const value = selected[choice.id];
      if (!value || value === choice.current || !choice.items.some(i => i.id === value)) { continue; }
      const key = `${session.sessionId}\n${choice.id}`;
      const now = Date.now();
      const times = (recentSets.get(key) ?? []).filter(at => now - at < 3000);
      if (times.length >= 4) {
        if (times.length === 4) { logError(`agent session: ${choice.id} keeps changing on ${session.agentName}; left at ${choice.current}`, new Error('option loop')); }
        recentSets.set(key, [...times, now]);
        continue;
      }
      recentSets.set(key, [...times, now]);
      log(`agent session: set ${choice.id}=${value}`);
      if (choice.configId) {
        await sessionManager.setConfigOption(session.sessionId, choice.configId, value);
      } else if (choice.id === GROUP.model) {
        await sessionManager.setModel(session.sessionId, value);
      } else if (choice.id === GROUP.mode) {
        await sessionManager.setMode(session.sessionId, value);
      }
    }
  };

  /**
   * The agent session a chat's picker changes apply to: the chat's own one, else the agent's
   * current one only while no chat owns it (the one a new chat will take). Never another
   * chat's, a hand-off's or a side question's: each use of an agent is its own instance.
   */
  const sessionForPicks = (state: vscode.ChatSessionInputState, agentName: string): SessionInfo | undefined => {
    const chat = state.sessionResource ? store.get(chatId(state.sessionResource)) : undefined;
    const own = chat?.agentName && baseOfInstance(chat.agentName) === agentName && chat.agentSessionId ? sessionManager.getSession(chat.agentSessionId) : undefined;
    if (own) { return own; }
    const current = sessionManager.getAgentSession(agentName);
    return current && !isClaimed(current.sessionId) && !sessionManager.isBusy(current.sessionId) ? current : undefined;
  };

  /** A user picked new values in a chat's toolbar: show them, connect the agent or apply them to it. */
  const onUserChange = async (state: vscode.ChatSessionInputState, selected: Selections) => {
    const previous = shown.get(state) ?? {};
    const changed = Object.keys({ ...previous, ...selected }).filter(k => selected[k] !== previous[k]);
    if (!changed.length) { return; } // echo of our own update
    refresh(state, selected);
    try {
      // Only a user pick connects an agent; our own refreshes (e.g. fallback after
      // the agent was removed from settings) must not spawn one
      if (changed.includes(GROUP.agent)) {
        const session = await ensureAgent(selected[GROUP.agent]);
        // Selecting an agent switches to its own model and effort (an agent file's)
        if (session) { await sessionManager.applyAgentDefaults(session.sessionId); }
        await showAgentModel(selected[GROUP.agent]);
        // (nor the previous agent's mode or auto-approve: a writable agent's `auto` must not
        // carry over to the next one, read-only above all)
        const { [GROUP.model]: _model, [GROUP.effort]: _effort, [GROUP.mode]: _mode, [GROUP.permissions]: _permissions, ...rest } = selected;
        refresh(state, rest);
        showCommandsOf(selected[GROUP.agent]);
        return;
      }
      const agentName = selected[GROUP.agent];
      if (changed.includes(GROUP.skills) && selected[GROUP.skills] === 'none' && agentName) {
        skills.set(agentName, []);
      }
      if (changed.includes(GROUP.knowledge) && selected[GROUP.knowledge] === 'none') {
        knowledgePins.clear();
      }
      const session = agentName ? sessionForPicks(state, agentName) : undefined;
      if (session) {
        await applySelections(session, Object.fromEntries(changed.map(k => [k, selected[k]])));
      }
    } catch (e: any) {
      logError('agent session: applying picker change failed', e);
      vscode.window.showErrorMessage(`Relay: ${e?.message ?? e}`);
    }
  };

  const watch = (state: vscode.ChatSessionInputState) => {
    liveStates.add(state);
    // A new chat starts on its agent's model in VS Code's model picker
    // (again shortly after: VS Code creates the chat's input after its state, and a
    // switch before then lands on the other chats only)
    const agentAtOpen = selectionsOf(state.groups)[GROUP.agent];
    void showAgentModel(agentAtOpen);
    for (const ms of [750, 2000]) {
      setTimeout(() => {
        if (liveStates.has(state) && selectionsOf(state.groups)[GROUP.agent] === agentAtOpen) { void showAgentModel(agentAtOpen); }
      }, ms);
    }
    shown.set(state, selectionsOf(state.groups));
    state.onDidDispose(() => liveStates.delete(state));
    // Only fires if VS Code broadcasts a change to every input state (when
    // provideHandleOptionsChange is not used); see the content provider
    state.onDidChange(() => onUserChange(state, selectionsOf(state.groups)));
  };

  /** Point VS Code's model picker at an agent file's model. */
  const showAgentModel = async (agentName: string | undefined) => {
    const def = agentName ? getAgentConfig(agentName)?.definition : undefined;
    const entry = def ? agentModelEntry(def) : undefined;
    if (!entry) { log(`model picker: no listed model for ${agentName} (${def?.agent} ${def?.model ?? '-'})`); return; }
    await selectModel(entry).then(
      () => log(`model picker: ${agentName} → ${entry.lmId}`),
      e => logError(`Relay: showing ${entry.name} in the model picker failed`, e));
  };

  /** The picker entry for an agent file's model: its own, else its runner's newest (never another runner's). */
  function agentModelEntry(def: { agent: string; model?: string }) {
    return directory.entryFor(def.agent, def.model) ?? directory.entries().find(e => e.runner === def.agent && e.latest);
  }

  // Models that arrive after a chat opened (a runner's first report) can now be shown
  context.subscriptions.push(directory.onDidChange(() => {
    for (const s of liveStates) { void showAgentModel(selectionsOf(s.groups)[GROUP.agent]); }
  }));

  /** Set a session option (by category) to a value the agent offers, when it differs. */
  const setOption = async (session: SessionInfo, category: string, wanted: string | undefined) => {
    if (!wanted) { return; }
    const opt = session.configOptions?.find(o => o.category === category && o.type === 'select');
    if (!opt || opt.type !== 'select') { return; }
    const value = opt.options.flatMap(o => ('group' in o ? o.options : [o])).find(o => o.value.toLowerCase() === wanted.toLowerCase())?.value;
    if (value && value !== String(opt.currentValue)) { await sessionManager.setConfigOption(session.sessionId, opt.id, value); }
  };

  /** The input state of the chat (or blank chat editor) a toolbar change came from. */
  const stateForResource = (resource: vscode.Uri): vscode.ChatSessionInputState | undefined => {
    const live = liveByChat.get(chatId(resource));
    if (live) { return live; }
    const key = resource.toString();
    for (const state of liveStates) {
      // Blank chat editors only have VS Code's internal untitled resource
      const r = state.sessionResource ?? (state as { untitledSessionResource?: vscode.Uri }).untitledSessionResource;
      if (r?.toString() === key) { return state; }
    }
    return undefined;
  };

  /** Input state shown for each open chat; its picks are what the toolbar displays. */
  const liveByChat = new Map<string, vscode.ChatSessionInputState>();

  // New, edited or removed agent files (and provider settings) show in open pickers at once;
  // a changed `model:` also moves VS Code's model picker in the chats with that agent
  const fileModels = () => new Map([...getAgentNames()].map(n => [n, getAgentConfig(n)?.definition?.model]));
  let knownModels = fileModels();
  const refreshAll = () => {
    const next = fileModels();
    for (const state of liveStates) {
      refresh(state);
      const agent = selectionsOf(state.groups)[GROUP.agent];
      if (agent && next.get(agent) !== knownModels.get(agent)) { void showAgentModel(agent); }
    }
    knownModels = next;
  };
  const agentDirs = agentDefinitionDirs((vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath));
  for (const dir of agentDirs) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), '*.agent.md'));
    const changed = () => { invalidateAgentConfigs(); refreshAll(); };
    watcher.onDidCreate(changed); watcher.onDidChange(changed); watcher.onDidDelete(changed);
    context.subscriptions.push(watcher);
  }
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('relay.agents')) { invalidateAgentConfigs(); refreshAll(); } }));
  // New or edited workflows show in the Workflow picker (and as slash commands) at once
  for (const { dir } of workflowDirs((vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath))) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), '*.md'));
    watcher.onDidCreate(refreshAll); watcher.onDidChange(refreshAll); watcher.onDidDelete(refreshAll);
    context.subscriptions.push(watcher);
  }

  // VS Code asks again when a request is sent (and VS Code then replaces the
  // chat's earlier state), so an open chat keeps what its toolbar shows; the
  // saved picks only seed a chat that is opened from the list
  controller.getChatSessionInputState = async (resource, { previousInputState }) => {
    await store.load();
    const id = resource ? chatId(resource) : undefined;
    const live = id ? liveByChat.get(id) : undefined;
    const saved = id ? store.get(id)?.selections : undefined;
    let selections = live ? selectionsOf(live.groups)
      : saved && Object.keys(saved).length ? saved : selectionsOf(previousInputState?.groups);
    if (!id && preferredAgent) {
      selections = { ...selections, [GROUP.agent]: preferredAgent };
      preferredAgent = undefined;
    }
    showCommandsOf(selections[GROUP.agent]);
    const state = controller.createChatSessionInputState(buildGroups(selections));
    watch(state);
    if (id) {
      liveByChat.set(id, state);
      state.onDidDispose(() => { if (liveByChat.get(id) === state) { liveByChat.delete(id); } });
    }
    return state;
  };

  controller.newChatSessionItemHandler = async ({ request, inputState }) => {
    const chat = store.ensure(randomUUID(), request.prompt || request.command || 'Relay chat');
    // Keep the blank editor's picks when the chat gets its own resource
    chat.selections = selectionsOf(inputState?.groups) as Record<string, string>;
    const item = toItem(chat);
    controller.items.add(item);
    return item;
  };

  /** agent sessions already bound to a chat; a fresh chat must not reuse them. */
  // (a chat's original session, waiting while the chat runs on another runner, is taken too)
  const isClaimed = (sessionId: string) => !!store.findBySession(sessionId) || store.list().some(c => c.home?.sessionId === sessionId);

  /**
   * Reattach a chat to its agent session after the agent was disconnected
   * (idle timeout, restart): session/resume when supported (no replay), else
   * session/load. Neither calls the model; the agent reads its own saved history.
   */
  const restoreSession = async (agentName: string, sessionId: string, cwd?: string): Promise<SessionInfo | undefined> => {
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: `Reconnecting to ${agentName}…` },
        () => sessionManager.ensureConnected(agentName),
      );
      const caps = sessionManager.getCachedCapabilities(agentName);
      if (caps?.resume) { return await sessionManager.resumeSession(agentName, sessionId, { cwd }); }
      if (caps?.load) { return await sessionManager.loadSession(agentName, sessionId, { cwd }); }
    } catch (e) {
      logError(`agent session: could not restore ${sessionId}, starting a new one`, e);
    }
    return undefined;
  };

  /**
   * The agent session for a chat: its own live session, a restored one after
   * a disconnect or restart, the agent's still unused session, or a new one.
   */
  const sessionForChat = async (chat: StoredChat, agentName: string): Promise<SessionInfo> => {
    const own = chat.agentName === agentName ? chat.agentSessionId : undefined;
    if (own && sessionManager.getConnectionForSession(own)) {
      return sessionManager.activateSession(own)!;
    }
    // An external session (started in a runner's CLI) is reopened in its own folder
    const restored = own && (chat.turns.length || chat.external) ? await restoreSession(agentName, own, chat.sessionCwd) : undefined;
    if (restored) { return restored; }
    await ensureAgent(agentName);
    const current = sessionManager.getAgentSession(agentName);
    if (current && !isClaimed(current.sessionId)) { return sessionManager.activateSession(current.sessionId)!; }
    return sessionManager.startNewSession(agentName);
  };

  /**
   * Disconnect agents whose chats have been idle for `maxIdleMs`. Only agents
   * that can restore a session (resume / load) are disconnected, so no chat
   * loses its context; the next message reconnects transparently.
   */
  const disconnectIdleAgents = async (maxIdleMs: number): Promise<string[]> => {
    const used = new Set(store.list().map(c => c.agentName));
    // (never one a chat or hand-off has just claimed for its next turn)
    const idle = sessionManager.getIdleAgentNames(maxIdleMs).filter(name => {
      const caps = sessionManager.getCachedCapabilities(name);
      return used.has(name) && (caps?.resume || caps?.load) && !isReserved(name);
    });
    for (const name of idle) {
      log(`agent session: disconnecting idle agent ${name}`);
      await sessionManager.disconnectAgent(name);
    }
    // Extra instances (Reviewer#2) go when idle too; a new one starts when needed
    for (const name of sessionManager.idleInstances(maxIdleMs, isReserved)) {
      log(`agent session: stopping idle instance ${name}`);
      sessionManager.forceStop(name);
    }
    // (and any process a busy turn kept on a runner its agent file no longer names)
    sessionManager.retireStaleRunners(isReserved);
    return idle;
  };
  const idleTimer = setInterval(() => {
    const minutes = vscode.workspace.getConfiguration('relay').get<number>('chat.idleDisconnectMinutes', 15);
    if (minutes > 0) {
      disconnectIdleAgents(minutes * 60_000).catch(e => logError('agent session: idle disconnect failed', e));
    }
  }, 60_000);
  context.subscriptions.push({ dispose: () => clearInterval(idleTimer) });

  /**
   * Knowledge Packs already given in full to each agent session: a later turn in the same
   * chat does not paste them again (a new session, e.g. on another runner, gets them again).
   */
  const seenKnowledge = new Map<string, Set<string>>();
  /** Chats running as background tasks (`runInBackground`): their turns are kind `task` in the run journal. */
  const backgroundChats = new Set<string>();
  /** A slice spec waiting for the chat `relay.roadmap.runSlice` opens (`bindSpecToNextChat`). */
  let specForNextChat: { spec: string; at: number } | undefined;

  // Bind the chat to its agent session, apply the toolbar selections, then
  // hand over to the regular agent protocol handler and save the turn
  const sessionHandler: vscode.ChatRequestHandler = async (request, ctx, stream, token) => {
    await store.load();
    const state = ctx.chatSessionContext?.inputState;
    const resource = ctx.chatSessionContext?.chatSessionItem?.resource;
    const chat = store.ensure(resource ? chatId(resource) : randomUUID(), request.prompt || 'Relay chat');
    // (only a new chat whose first message names the spec: never one the user was already in)
    if (specForNextChat && !chat.spec && !chat.turns.length && Date.now() - specForNextChat.at < 120_000 && request.prompt.includes(specForNextChat.spec)) {
      chat.spec = specForNextChat.spec;
      specForNextChat = undefined;
    }
    // Normalize against the current config (e.g. the selected agent was removed meanwhile)
    // No input state (a background task): the chat's saved choices
    const selected = selectionsOf(buildGroups(state ? selectionsOf(state.groups) : chat.selections ?? {}));
    const agentName = selected[GROUP.agent];
    if (!agentName) {
      stream.markdown('No agent is configured. Create one with **Relay: New Agent**.');
      return {};
    }

    // The model picked in VS Code's model picker, and the runner that serves it: a model
    // the agent's own runner lacks runs the agent's hidden copy on the runner that has it
    const def = getAgentConfig(agentName)?.definition;
    // (an agent whose runner lists no models keeps its runner and own model)
    // Only when the picker could show the agent's own model: otherwise the picker holds whatever
    // VS Code last remembered (another runner's model), which is not a choice made for this agent
    // (after a turn on a fallback the picker shows the fallback's model: not a pick of the user's)
    const picked = def && agentModelEntry(def) && !chat.onFallback && request.model?.vendor === RELAY_MODEL_VENDOR ? directory.resolve(request.model.id, def.agent) : undefined;
    // The agent's own model (nothing else picked): quota-aware, from its model to its fallbacks on any runner
    const ownChoice = !!def && !!team && (!picked || (picked.runner === def.agent && (!def.model || picked.value.toLowerCase() === def.model.toLowerCase())));
    const routes = ownChoice ? team!.quota.routes(def!) : [];
    const choice = ownChoice ? team!.quota.choose(def!) : undefined;
    const startRunner = choice?.route.runner ?? picked?.runner;
    const target = def && startRunner && startRunner !== def.agent ? variantName(agentName, startRunner) : agentName;
    // Back on the agent's own runner after time on another: its original session (it keeps its
    // full context), told only the turns it missed. Leaving it for another runner records it.
    let missed: StoredTurn[] = [];
    const leaveHome = () => {
      if (!chat.home && chat.agentName && chat.agentSessionId && baseOfInstance(chat.agentName) === agentName) {
        chat.home = { agentName: chat.agentName, sessionId: chat.agentSessionId, turns: chat.turns.length };
      }
    };
    if (chat.home && target === agentName && chat.agentName !== chat.home.agentName) {
      missed = chat.turns.slice(chat.home.turns);
      Object.assign(chat, { agentName: chat.home.agentName, agentSessionId: chat.home.sessionId, home: undefined });
    } else if (target !== agentName) {
      leaveHome();
    } else if (chat.home && chat.agentName === chat.home.agentName) {
      chat.home = undefined; // (already back)
    }
    const previousSession = chat.agentSessionId;
    const ranAs = chat.agentName;
    // Which instance runs it: a chat keeps its own session (and context) even while that
    // process is busy elsewhere; otherwise the agent itself when free, else its next
    // instance (`Reviewer#2`, a process of its own). Reserved for the turn, so hand-offs
    // pick another one meanwhile.
    const sameTarget = !!ranAs && baseOfInstance(ranAs) === target;
    const ownLive = sameTarget && !!chat.agentSessionId && !!sessionManager.getSession(chat.agentSessionId);
    // Its previous message is still running (its tab was closed and reopened mid-turn): one
    // turn at a time per session, or the two would take over each other's prompts and hand-offs
    if (ownLive && sessionManager.isBusy(chat.agentSessionId!)) {
      // A message to a busy chat steers the running work: queued for its next turn boundary
      // (never mid-tool-call), with Interrupt now to stop it and go on with the message at once
      if (team?.steering && request.prompt.trim() && team.steering.enqueue({ chatId: chat.id, sessionId: chat.agentSessionId }, request.prompt, 'nudge')) {
        stream.markdown(`_Queued steering note for ${agentName}'s next turn._`);
        actionRow(stream, [{ title: 'Interrupt now', command: 'relay.steer.interrupt', arguments: [chat.id, request.prompt] }]);
        return {};
      }
      stream.markdown(`_${agentName} is still working on your previous message in this chat (see the Team panel). Wait for it to finish, or press Stop there, then send this again._`);
      return {};
    }
    const runAs = ownLive ? reserveInstance(ranAs!) : claimInstance(target, n => sessionManager.isAgentBusy(n), sameTarget ? ranAs : undefined);
    if (chat.turns.length && ranAs && baseOfInstance(ranAs) !== target && agentOfName(ranAs) === agentName) {
      stream.markdown(`_${agentName} now runs through ${startRunner ?? def?.agent}${picked ? ` for ${picked.entry.name}` : ''}, in a new session given the conversation so far._\n\n`);
    }

    // Auto-approve as picked, never for a read-only agent (a workflow stage's or a fallback's included)
    const autoApprove = (sessionId: string) => selected[GROUP.permissions] === 'auto' && !isReadOnlyAgent(sessionManager.getSession(sessionId)?.agentName) && !def?.readOnly;
    let session: SessionInfo;
    try {
      session = await sessionForChat(chat, runAs);
      // The chat owns its session from now (not only once the turn ends): no other chat or
      // toolbar takes it meanwhile, and the Team panel can name it
      chat.agentSessionId = session.sessionId;
      chat.agentName = runAs;
      // Saved and listed now, not only when the turn ends: closing its tab mid-turn loses nothing
      chat.pendingPrompt = request.prompt;
      chat.updatedAt = Date.now();
      await store.save(chat).catch(e => logError('agent session: saving chat failed', e));
      controller.items.add(toItem(chat));
      chatsChanged.fire();
      await applySelections(session, selected);
      if (picked && !ownChoice) { await setOption(session, 'model', picked.value); } // (its own model: set per route below)
      router.setAutoApproveNextTurn(session.sessionId, autoApprove(session.sessionId));
      showCommandsOf(agentName);
      if (state) { refresh(state); }
    } catch (e: any) {
      logError('agent session: setup failed', e);
      stream.markdown(`**Could not start ${agentName}:** ${e?.message ?? e}`);
      releaseInstance(runAs);
      if (chat.pendingPrompt === request.prompt) {
        chat.pendingPrompt = undefined;
        await store.save(chat).catch(err => logError('agent session: saving chat failed', err));
      }
      return {};
    }

    let recording = recordTurn(sessionUpdateHandler, session.sessionId, request.prompt);
    let ranOn = runAs;
    const extra: string[] = []; // copies claimed on other runners for a fallback, released at the end
    let onFallback = false;
    const turnCwd = chat.sessionCwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    // Knowledge for this turn: areas pinned with #area, and the packs the task matches (files
    // it names, language servers, git history, the packs' words). The chat's agent, its
    // hand-offs and a workflow's stages all get them
    // Packs pinned in the toolbar or Knowledge view, and #pack references picked in the prompt
    const explicitAreas = [...new Set([...knowledgePins.get(), ...referencedPacks(request.references)])];
    const pinText = explicitAreas.length ? `${explicitAreas.map(n => `#${n}`).join(' ')} ${request.prompt}` : request.prompt;
    const pinned = team ? pinnedKnowledge(pinText) : { areas: [], brief: '' };
    const resolution: KnowledgeResolution | undefined = team
      ? await resolveKnowledge({ root: turnCwd, areas: projectAreas(), taskText: request.prompt, explicitAreas, lsp: defaultVsCodeLspBridge })
        .catch(e => { logError('knowledge: resolving packs failed', e); return undefined; })
      : undefined;
    const packs = resolution?.packs ?? [];
    // (one line: the matched packs include the #area ones)
    if (packs.length) {
      stream.markdown(`_Knowledge: ${packs.map(p => `${p.area.title} (\`${p.reasons[0]}\`)`).join(' · ')}_\n\n`);
    } else if (pinned.areas.length) {
      stream.markdown(`_Knowledge pinned: ${pinned.areas.map(a => `${a.title} (\`${a.name}\`)`).join(', ')}_\n\n`);
    }
    const wrapPacks = (text: string) => (text ? `<knowledge-packs>\n${text}\n</knowledge-packs>\n\n` : '');
    // Hand-offs and workflow stages start new sessions: whole packs, every time
    // (recent run receipts on the task's files come with the packs, or alone when no pack matched)
    const resolved = packs.length > 0 || !!resolution?.recall?.length;
    const unresolvedPins = packs.length ? '' : pinned.brief;
    const fullBrief = resolved ? wrapPacks(formatResolvedKnowledge(resolution!, { role: 'builder' })) + unresolvedPins : pinned.brief;
    // The chat's own session: only the packs it was not given in an earlier turn (once per session per turn)
    if (previousSession && previousSession !== session.sessionId) { seenKnowledge.delete(previousSession); }
    const briefs = new Map<string, string>();
    const briefFor = (sessionId: string): string => {
      if (!resolved) { return pinned.brief; }
      let brief = briefs.get(sessionId);
      if (brief === undefined) {
        const seenAreas = seenKnowledge.get(sessionId) ?? new Set<string>();
        brief = wrapPacks(formatResolvedKnowledge(resolution!, { role: 'planner', seenAreas })) + unresolvedPins;
        seenKnowledge.set(sessionId, seenAreas);
        briefs.set(sessionId, brief);
      }
      return brief;
    };

    // How hard the team checks this work, and the effort its packs ask for at least
    const pickedThoroughness = selected[GROUP.thoroughness];
    const thoroughness: Thoroughness = pickedThoroughness && THOROUGHNESS.has(pickedThoroughness) ? pickedThoroughness as Thoroughness : 'balanced';
    const minEffort = resolution?.minEffort;
    // The run clipboard for this turn: its hand-offs, review loops and workflow stages share it
    let ledger: RunLedger | undefined;
    try { ledger = team?.ledgers?.create(request.prompt, session.sessionId); } catch (e) { logError('run ledger: creating failed', e); }
    const runContext = { thoroughness, minEffort, runId: ledger?.runId };
    const joinRun = (sessionId: string) => {
      if (ledger) { team?.registry?.bind(ledger.runId, agentName, sessionId); }
      team?.setSessionRunContext?.(sessionId, runContext);
    };
    const runSessions = new Set<string>([session.sessionId]);
    joinRun(session.sessionId);
    // A chat bound to a slice spec: the commit it started from, for its run receipt
    const specBase = chat.spec && turnCwd ? gitHead(turnCwd) : undefined;
    const knowledgeMeta = packs.map(p => ({ name: p.area.name, title: p.area.title, reason: p.reasons[0] }));
    team?.setWorkMeta?.(session.sessionId, { thoroughness, knowledge: knowledgeMeta });

    // A session new to this chat (another runner's) is given the conversation so far
    const withCatchUp = (fresh: boolean, sessionId: string) => {
      // A new session gets the conversation so far; the original one back from another runner, what it missed
      const brief = fresh && chat.turns.length ? catchUp(chat.turns, agentName)
        : missed.length && sessionId === previousSession ? catchUp(missed, agentName, 'missed') : '';
      const before = briefFor(sessionId) + brief;
      return before ? Object.create(request, { prompt: { value: before + request.prompt } }) as vscode.ChatRequest : request;
    };
    // After the agent's reply: nothing below it but the buttons of reports the agent wrote on
    // request. Proposals wait in the Inbox, artifacts in the Cockpit and the Run Theater, the
    // Librarian's findings in the Knowledge tab and the Dashboard, and a run receipt on the
    // Plan tab: the chat stays the agent's own reply. Once per request.
    // Markdown only (action rows included): anything else would fold the reply into "Completed N steps"
    // (a follow-up turn on the same request, a steering note or a summary nudge, may call it
    // again: only files it has not seen yet run the Librarian again; the run receipt is written once, at the request's end)
    let endWritten = false;
    const endFiles = new Set<string>();
    /** Packs the Librarian found stale during this request (for its run receipt, written once at its end). */
    const stalePacksSeen = new Set<string>();
    const writeEndOfTurn = async (s: vscode.ChatResponseStream, turn?: { changedFiles: string[] }): Promise<void> => {
      const records = team?.recordsFor(s) ?? [];
      const changed = [...(turn?.changedFiles ?? []), ...records.flatMap(r => r.files)];
      const fresh = changed.filter(f => !endFiles.has(f));
      changed.forEach(f => endFiles.add(f));
      if (endWritten) {
        // (reports a follow-up wrote get their buttons; showButtons forgets those it drew)
        team?.reports.showButtons(s);
        if (!fresh.length) { return; }
        (await librarianCheck([...endFiles], records)).forEach(p => stalePacksSeen.add(p));
        return;
      }
      endWritten = true;
      team?.reports.showButtons(s);
      const artifacts = (ledger?.items() ?? [])
        .filter(i => i.artifactPath && (ARTIFACT_KINDS.has(i.kind) || (i.kind === 'check' && i.passed === false)))
        .slice(-4);
      if (artifacts.length) {
        team?.setWorkMeta?.(session.sessionId, {
          thoroughness, knowledge: knowledgeMeta,
          artifacts: artifacts.map(i => ({ id: i.id, kind: i.kind, label: i.summary || i.id, path: i.artifactPath! })),
        });
      }
      (await librarianCheck(changed, records)).forEach(p => stalePacksSeen.add(p));
    };
    const steerTarget = { chatId: chat.id, runId: ledger?.runId, sessionId: session.sessionId };
    /** A steering note will get a follow-up turn on this request (see below the turn). */
    const followUpWaiting = () => !!team?.steering?.has(steerTarget) && !token.isCancellationRequested && !isYieldRequested(ctx);
    /**
     * The turn's end: written by the turn whose edit rows come last. When a steering note is
     * already waiting, the follow-up turn writes it instead, below its own reply.
     */
    const endOfTurnUnlessFollowUp = async (s: vscode.ChatResponseStream, turn: { changedFiles: string[] }): Promise<void> => {
      turn.changedFiles.forEach(f => endFiles.add(f));
      if (!followUpWaiting()) { await writeEndOfTurn(s, { changedFiles: [...endFiles] }); }
    };
    /**
     * A chat bound to a slice spec, after a turn that changed files or ran stages, loops or
     * hand-offs: the acceptance check when due, then one run receipt from the ledger and the
     * journal (no text from prompts or replies), written to disk only (`finishSliceRun`). The
     * Roadmap Board's watcher picks it up, and the Plan tab and the Dashboard offer Open receipt
     * and, once verified, the tick (the user's yes). In the chat: Markdown lines only, since
     * they follow the agent's reply; the verifier's own turn is drawn nowhere (a silent stream)
     * and shows in the Run Theater through the journal. The chat's `pendingPrompt` is still
     * set meanwhile, so the slice reads `building`.
     */
    const writeReceipt = async (s: vscode.ChatResponseStream, files: string[], stalePacks: string[]) => {
      const spec = chat.spec;
      if (!spec || !turnCwd) { return; }
      const cwd = turnCwd;
      const builderRoute = choice?.route ?? (def ? { runner: def.agent, ...(def.model ? { model: def.model } : {}) } : undefined);
      const done = await finishSliceRun({
        wsRoot: cwd, spec,
        runId: ledger?.runId ?? `chat-${chat.id.slice(0, 8)}`,
        items: () => ledger?.items() ?? [],
        events: () => activeTrace()?.recent() ?? [],
        changedFiles: relativeTo(cwd, files),
        baseSha: await specBase,
        headSha: () => gitHead(cwd),
        stalePacks,
        cancelled: () => token.isCancellationRequested,
        thoroughness,
        // (the stricter value wins: a workspace can turn it off, never on against the user's off)
        autoVerify: autoVerifyOn(vscode.workspace.getConfiguration('relay').inspect<boolean>('roadmap.autoVerify')),
        say: text => s.markdown(text),
        verify: req => runAcceptanceVerification({
          specPath: req.spec, wsRoot: req.wsRoot, changedFiles: req.changedFiles, builderRoute,
          sessionManager, runTurn, stream: silentStream(), token, ledger, quota: team?.quota,
          takeSubmittedResult: team?.takeSubmittedResult ? sid => team?.takeSubmittedResult?.(sid) : undefined,
          // Not in Auto-approve: the user allows the project's check command before it runs.
          // Decided from the session as connected now, not from `selected` (built before the
          // runner connected, when a runner with its own modes still showed Relay's Permissions)
          confirmShellCheck: checkRunsUnasked({
            pick: selected[GROUP.permissions],
            runnerHasModes: agentChoices(sessionManager.getSession(session.sessionId)).some(c => c.id === GROUP.mode),
            readOnly: !!def?.readOnly || isReadOnlyAgent(sessionManager.getSession(session.sessionId)?.agentName) || !!sessionManager.getSession(session.sessionId)?.readOnly,
            background: backgroundChats.has(chat.id),
          }) ? undefined : async command => {
            const run = 'Run check';
            const pick = await vscode.window.showWarningMessage(`Relay: acceptance verification wants to run the project check \`${command}\` in ${cwd}.`, { modal: true }, run);
            return pick === run;
          },
          trace: { chatId: chat.id, runId: ledger?.runId, spec, parentSession: session.sessionId },
        }),
      });
      if (done.error) { logError('roadmap: finishing the slice run failed', done.error); }
      // (the chat's line points here: the engine's reason, which holds names and paths only)
      if (done.verification?.error) { logError(`roadmap: acceptance verification of ${spec} failed`, done.verification.error); }
    };
    /**
     * The Librarian, after a turn that changed files: new modules without a pack go to the
     * Knowledge tab and the Dashboard (nothing is written in the chat). Returns the stale packs
     * (for the run receipt).
     */
    const librarianCheck = async (files: string[], records: Array<{ round: number }>): Promise<string[]> => {
      const areas = team && turnCwd ? projectAreas() : [];
      const changedFiles = turnCwd ? relativeTo(turnCwd, files) : [];
      // (a project without knowledge areas is not using packs: no nudges)
      if (!turnCwd || !changedFiles.length || !areas.length) { return []; }
      let timer: NodeJS.Timeout | undefined;
      const report = await Promise.race([
        checkLibrarian({
          root: turnCwd, areas, changedFiles,
          reviewRounds: Math.max(0, ...records.map(r => r.round)),
          matchedAreas: packs.map(p => p.area.name),
          ignoredModules: team?.ignoredModules?.(),
        }),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), LIBRARIAN_TIMEOUT_MS); }),
      ]).catch((e): LibrarianReport | undefined => { logError('knowledge librarian: check failed', e); return undefined; })
        .finally(() => clearTimeout(timer));
      if (!report) { return []; }
      team?.recordUncoveredModules?.(report.uncoveredModules);
      return [...new Set(report.staleRefs.map(r => r.area))];
    };
    /** A workflow's final result: the saved reply when its stages' text was not the chat session's own. */
    let workflowText: string | undefined;
    try {
      // `/feature …` typed, or a workflow picked in the toolbar: its stages run one after another in this turn
      const workflowPick = selected[GROUP.workflow];
      const pickedWorkflow = workflowPick && workflowPick !== 'none' ? getWorkflows().get(workflowPick) : undefined;
      // (a declared one, /feature, comes as the request's command; others are typed into the prompt)
      const commanded = request.command ? getWorkflows().get(request.command) : undefined;
      const wf = !team ? undefined : commanded ? { workflow: commanded, request: request.prompt }
        : workflowOf(request.prompt) ?? (pickedWorkflow ? { workflow: pickedWorkflow, request: request.prompt } : undefined);
      // (one message: the picker goes back to no workflow)
      if (wf && state && pickedWorkflow) { refresh(state, { ...selectionsOf(state.groups), [GROUP.workflow]: 'none' }); }
      let steeredAtStart = false;
      let result = wf ? await runWorkflow(wf.workflow, wf.request, {
        sessionManager, runTurn, gates: team!.gates, chatAgent: agentName, chatSessionId: session.sessionId, stream, token,
        cwd: turnCwd,
        autoApprove: id => router.setAutoApproveNextTurn(id, selected[GROUP.permissions] === 'auto' && !isReadOnlyAgent(sessionManager.getSession(id)?.agentName)),
        work: team!.work,
        pinned: fullBrief || undefined,
        pin: (id, brief) => team!.pin(id, brief),
        ledger,
        registry: team!.registry,
        quota: team!.quota,
        thoroughness,
        takeSubmittedResult: team!.takeSubmittedResult,
        trace: { chatId: chat.id, runId: ledger?.runId, spec: chat.spec },
        steer: () => team?.steering?.takeFor({ chatId: chat.id, runId: ledger?.runId, sessionId: session.sessionId }, 'stage') ?? '',
      }) : await runOnRoutes({
        agentName, ownRunner: def?.agent ?? '', routes, choice, sessionManager, stream, token, effort: minEffort,
        current: { sessionId: session.sessionId, fresh: !!previousSession && session.sessionId !== previousSession },
        // A later fallback on another runner: the chat moves to the agent's copy there
        sessionOn: async route => {
          const next = route.runner === def?.agent ? agentName : variantName(agentName, route.runner);
          if (baseOfInstance(ranOn) === next) { return { sessionId: session.sessionId, fresh: false }; }
          const as = claimInstance(next, n => sessionManager.isAgentBusy(n));
          extra.push(as);
          session = await sessionForChat(chat, as);
          leaveHome();
          Object.assign(chat, { agentSessionId: session.sessionId, agentName: as });
          await store.save(chat).catch(e => logError('agent session: saving chat failed', e));
          router.setAutoApproveNextTurn(session.sessionId, autoApprove(session.sessionId));
          recording.stop();
          recording = recordTurn(sessionUpdateHandler, session.sessionId, request.prompt);
          ranOn = as;
          return { sessionId: session.sessionId, fresh: true };
        },
        run: (s, route) => {
          // (on a fallback whenever it runs off the agent's own runner and model: the route order
          // is the planned one, so a position in `routes` says nothing)
          onFallback = !!route && !!def && (route.runner !== def.agent || (route.model ?? '').toLowerCase() !== (def.model ?? '').toLowerCase());
          if (fullBrief) { team?.pin(s.sessionId, fullBrief); }
          if (!runSessions.has(s.sessionId)) { runSessions.add(s.sessionId); joinRun(s.sessionId); }
          // (a note queued while the chat was idle goes with this message, once)
          const steerNow = steeredAtStart ? '' : team?.steering?.takeFor({ chatId: chat.id, sessionId: s.sessionId }, 'turn-start') ?? '';
          steeredAtStart = true;
          const sent = withCatchUp(s.fresh, s.sessionId);
          return runTurn(s.sessionId, steerNow ? Object.create(sent, { prompt: { value: steerNow + sent.prompt } }) as vscode.ChatRequest : sent, stream, token, {
            beforeEdits: endOfTurnUnlessFollowUp,
            trace: { kind: backgroundChats.has(chat.id) ? 'task' : 'chat', chatId: chat.id, runId: ledger?.runId, spec: chat.spec },
          });
        },
      });
      if (wf) { workflowText = (result.metadata as { outcome?: TurnOutcome } | undefined)?.outcome?.text?.trim() || undefined; }
      const outcomeOf = (r: vscode.ChatResult) => (r.metadata as { outcome?: TurnOutcome } | undefined)?.outcome;
      /** A follow-up turn's result, keeping the files every turn of this request changed. */
      const merged = (before: vscode.ChatResult, after: vscode.ChatResult): vscode.ChatResult => {
        const [a, b] = [outcomeOf(before), outcomeOf(after)];
        if (!a || !b) { return after; }
        return { ...after, metadata: { ...after.metadata, outcome: { ...b, changedFiles: [...new Set([...a.changedFiles, ...b.changedFiles])] } } };
      };
      // A steering note nothing took (sent after the last boundary, or an Interrupt): one more
      // turn on the chat's session with it, so a note is never lost. Not when VS Code asked this
      // request to yield: the user's next message then comes as a request of its own (and takes it)
      // (session may have moved to a fallback runner since the target was made)
      steerTarget.sessionId = session.sessionId;
      // (the files of the turn so far count as seen: edits found after its end rows were never in them)
      outcomeOf(result)?.changedFiles.forEach(f => endFiles.add(f));
      if (followUpWaiting()) {
        const note = team!.steering!.takeFor(steerTarget, 'follow-up');
        stream.markdown(`\n\n---\n\n_Steering note for ${agentName}: continuing with it._\n\n`);
        router.setAutoApproveNextTurn(session.sessionId, autoApprove(session.sessionId));
        // (no references: the attachments went with the turn before, to the same session)
        const followUp = Object.create(request, { prompt: { value: `${note}Continue the work with the steering note above.` }, references: { value: [] } }) as vscode.ChatRequest;
        result = merged(result, await runTurn(session.sessionId, followUp, stream, token, {
          beforeEdits: endOfTurnUnlessFollowUp,
          trace: { kind: 'nudge', chatId: chat.id, runId: ledger?.runId, spec: chat.spec },
        }));
      }
      // The turn ended without a summary the user can see (a progress note, or nothing below
      // its last tool step, which VS Code folds into "Completed N steps"): the same session,
      // which still has all its work, is asked once for its summary. Not for a runner's own
      // slash command (`/compact` answers with nothing), nor when stopped or asked to yield.
      const gap = !wf && !request.command && !token.isCancellationRequested && !isYieldRequested(ctx)
        ? summaryGapReason(outcomeOf(result), (team?.recordsFor(stream).length ?? 0) > 0) : undefined;
      if (gap) {
        // (a progress note: let what it left running finish first; a folded summary needs no wait)
        if (gap === 'progress' || sessionManager.isBusy(session.sessionId)) {
          await waitForQuiet({ sessionId: session.sessionId, sessionManager, updates: sessionUpdateHandler, token, minMs: gap === 'progress' ? 2500 : 0, quietMs: 2000 });
        }
        if (!token.isCancellationRequested && !isYieldRequested(ctx)) {
          log(`chat: ${agentName} turn ended with ${gap === 'progress' ? 'a progress note' : 'no visible summary after tools'}; asking for final summary`);
          router.setAutoApproveNextTurn(session.sessionId, autoApprove(session.sessionId));
          const nudgeReq = Object.create(request, {
            prompt: { value: gap === 'progress' ? FINAL_NUDGE : MISSING_SUMMARY_NUDGE }, command: { value: undefined }, references: { value: [] },
          }) as vscode.ChatRequest;
          result = merged(result, await runTurn(session.sessionId, nudgeReq, stream, token, {
            beforeEdits: writeEndOfTurn,
            trace: { kind: 'nudge', chatId: chat.id, runId: ledger?.runId, spec: chat.spec },
          }));
        }
      }
      // (written by the turn just before its edit rows; here if it never got there)
      await writeEndOfTurn(stream, { changedFiles: outcomeOf(result)?.changedFiles ?? [] });
      // The run receipt (and the acceptance check), once per request and only now: every turn
      // of it has closed, so its edits nobody announced are known and the receipt the run
      // writes is never taken for one of the agent's edits; the verifier's turn comes after
      // the builder's in the journal. Markdown only, like everything after the reply.
      await writeReceipt(stream, [...endFiles], [...stalePacksSeen]);
      // (no follow-up suggestion buttons: the team summary and the reply say what comes next)
      return result;
    } finally {
      team?.pin(session.sessionId, undefined);
      for (const id of runSessions) { team?.setSessionRunContext?.(id, undefined); }
      releaseInstance(runAs);
      extra.forEach(releaseInstance);
      recording.stop();
      Object.assign(chat, {
        agentName: ranOn,
        onFallback,
        agentSessionId: session.sessionId,
        external: false, // continued in Relay: now one of Relay's sessions
        archived: false,
        // (a workflow is for one message: never kept with the chat)
        selections: state ? Object.fromEntries(Object.entries(selectionsOf(state.groups)).filter(([k, v]) => v && k !== GROUP.workflow && k !== GROUP.knowledge)) as Record<string, string> : chat.selections,
      });
      // (a workflow's stages run on their own sessions: without this, a reopened chat shows "(no reply)")
      if (workflowText && !recording.turn.response.trim()) { recording.turn.response = workflowText; }
      chat.turns.push(recording.turn);
      chat.pendingPrompt = undefined;
      await store.save(chat).catch(e => logError('agent session: saving chat failed', e));
      controller.items.add(toItem(chat));
      chatsChanged.fire();
    }
  };

  /** Rebuild the chat history shown when a saved chat is opened. */
  const participant = vscode.chat.createChatParticipant(RELAY_SESSION_TYPE, sessionHandler);
  participant.iconPath = vscode.Uri.joinPath(context.extensionUri, 'resources', 'icon.png');
  registerKnowledgeVariables(participant, () => projectAreas());

  context.subscriptions.push(
    controller,
    participant,
    vscode.chat.registerChatSessionContentProvider(RELAY_SESSION_TYPE, {
      provideChatSessionContent: async (resource, _token, { inputState }) => {
        await store.load();
        const chat = store.get(chatId(resource));
        if (chat?.imported && !chat.turns.length) { await importHistory(chat); }
        // VS Code only shows pickers that have a value for existing sessions
        const options = selectionsOf(inputState?.groups ?? buildGroups(chat?.selections ?? {})) as Record<string, string>;
        return { title: chat?.label, history: historyOf(chat, id => sessionManager.isBusy(id)), options, requestHandler: sessionHandler };
      },
      // Tells us which chat a toolbar change came from; without it VS Code
      // applies the change to the input state of every open agent protocol chat
      provideHandleOptionsChange: (resource, updates) => {
        const state = stateForResource(resource);
        if (!state) { log(`agent session: no input state for ${resource.toString()}`); return; }
        const selected = { ...selectionsOf(state.groups) };
        for (const u of updates) {
          if (u.value === undefined) { delete selected[u.optionId]; } else { selected[u.optionId] = u.value; }
        }
        void onUserChange(state, selected);
      },
    }, participant),
  );

  // Keep pickers in sync when the agent's options change (e.g. a model change adjusts effort levels)
  // (the session's current effort / model win over the toolbar's earlier picks: an agent file
  // edit or a hand-off may have changed them)
  const onOptionsChanged = () => liveStates.forEach(state => {
    const { [GROUP.effort]: _e, [GROUP.model]: _m, ...rest } = selectionsOf(state.groups);
    refresh(state, rest);
  });
  const events = ['agent-connected', 'active-session-changed', 'config-options-changed', 'model-changed', 'mode-changed', 'available-commands-changed'];
  for (const event of events) { sessionManager.on(event, onOptionsChanged); }
  skills.on('changed', onOptionsChanged);
  knowledgePins.on('changed', onOptionsChanged);
  context.subscriptions.push({ dispose: () => {
    events.forEach(e => sessionManager.off(e, onOptionsChanged));
    skills.off('changed', onOptionsChanged);
    knowledgePins.off('changed', onOptionsChanged);
  } });

  // From the picker VS Code passes `{ inputState, sessionResource }` instead of our arguments
  context.subscriptions.push(vscode.commands.registerCommand('relay.skills.choose', async (arg?: string | { inputState?: vscode.ChatSessionInputState }) => {
    const fromPicker = typeof arg === 'object' ? selectionsOf(arg.inputState?.groups)[GROUP.agent] : arg;
    const agentName = fromPicker ?? commandsAgent ?? sessionManager.getActiveAgentName() ?? undefined;
    if (!agentName) {
      vscode.window.showInformationMessage('Relay: pick an agent first.');
      return;
    }
    await chooseSkills(agentName, sessionManager, skills);
  }));
  return {
    handler: sessionHandler, store, disconnectIdleAgents,
    setTeam: t => { team = t; },
    runInBackground: async (id, label, agentName, prompt, stream, token, opts) => {
      await store.load();
      const chat = store.ensure(id, label);
      chat.label = label;
      if (opts?.spec) { chat.spec = opts.spec; }
      chat.renamed = true; // the task's text stays its title
      chat.selections = { ...chat.selections, [GROUP.agent]: agentName, [GROUP.permissions]: 'auto' };
      await store.save(chat);
      const resource = vscode.Uri.from({ scheme: RELAY_SESSION_TYPE, path: `/${id}` });
      const request = {
        prompt, command: undefined, references: [], toolReferences: [], toolInvocationToken: undefined,
        model: undefined, id: randomUUID(), attempt: 0, enableCommandDetection: false, isParticipantDetected: false,
      } as unknown as vscode.ChatRequest;
      const ctx = { history: [], chatSessionContext: { chatSessionItem: { resource, label }, isUntitled: false } } as unknown as vscode.ChatContext;
      backgroundChats.add(id);
      try {
        return await sessionHandler(request, ctx, stream, token) ?? {};
      } finally {
        backgroundChats.delete(id);
      }
    },
    listChats: async () => {
      await store.load();
      await importAgentSessions();
      return store.list();
    },
    openChat: async (id: string) => {
      const chat = store.get(id);
      if (chat?.imported && !chat.turns.length) { await importHistory(chat); }
      return chat;
    },
    /** Re-list sessions; `connect` starts runners that are not running, to list theirs. */
    refreshChats: async (connect = false) => {
      await store.load();
      await importAgentSessions(connect);
      listItems();
      chatsChanged.fire();
      return store.list();
    },
    renameChat: async (id: string, label: string) => {
      const chat = store.get(id);
      if (!chat || !label.trim()) { return; }
      Object.assign(chat, { label: label.trim(), renamed: true });
      await store.save(chat);
      listItems();
      chatsChanged.fire();
    },
    setArchived: async (id: string, archived: boolean) => {
      const chat = store.get(id);
      if (!chat) { return; }
      chat.archived = archived;
      await store.save(chat);
      listItems();
      chatsChanged.fire();
    },
    deleteChat: async (id: string) => {
      await store.delete(id);
      listItems();
      chatsChanged.fire();
    },
    onDidChangeChats: chatsChanged.event,
    preferAgent: (agentName: string) => { preferredAgent = agentName; },
    bindSpecToNextChat: (spec: string) => { specForNextChat = { spec, at: Date.now() }; },
    busyChats: () => store.list().filter(c => !!c.agentSessionId && sessionManager.isBusy(c.agentSessionId)),
    nudge: (targetId, note) => {
      const chat = store.get(targetId) ?? store.findBySession(targetId);
      return !!team?.steering?.enqueue(chat ? { chatId: chat.id, sessionId: chat.agentSessionId } : { sessionId: targetId }, note, 'nudge');
    },
    interrupt: async (targetId, note) => {
      await store.load();
      const chat = store.get(targetId) ?? store.findBySession(targetId);
      if (!chat) { return 'unknown'; }
      const target = { chatId: chat.id, sessionId: chat.agentSessionId };
      // (the same text queued as a nudge when it was sent: it goes once, as the interrupt)
      team?.steering?.drop(target, note);
      const sid = chat.agentSessionId;
      if (!sid || !sessionManager.isBusy(sid) || !team?.steering) { return 'idle'; }
      team.steering.enqueue(target, note, 'interrupt');
      // Stop the running turn (its hand-offs stop with it); the chat's handler then runs the note
      await sessionManager.cancelTurn(sid).catch(e => logError('steering: cancelling the turn failed', e));
      const until = Date.now() + 5000;
      while (sessionManager.isBusy(sid) && Date.now() < until) { await new Promise(r => setTimeout(r, 100)); }
      return 'queued';
    },
    activeSpecs: () => new Set(store.list().filter(c => c.spec && c.pendingPrompt !== undefined).map(c => c.spec!)),
  };
}

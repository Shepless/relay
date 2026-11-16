import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import * as os from 'node:os';

import type { SessionInfo, SessionManager } from '../core/SessionManager';
import type { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
import type { ChatTurnRunner } from './RelayChatParticipant';
import type { TurnRouter } from './TurnRouter';
import { PickedSkill, SkillSelection, skillsLabel } from './SkillSelection';
import { loadSkills } from './SkillLibrary';
import { configuredSkillPaths } from './SkillCommands';
import { RelayChatStore, StoredChat, StoredTurn } from './RelayChatStore';
import { requestTurn, responseTurn } from './proposed';
import { isReserved, baseOfInstance, claimInstance, getAgentConfig, getAgentConfigs, getAgentNames, releaseInstance, reserveInstance, variantName, invalidateAgentConfigs } from '../config/AgentConfig';
import { agentDefinitionDirs } from '../team/AgentDefinitions';
import { shouldPrune } from './ChatPruning';
import { RELAY_MODEL_VENDOR, selectModel } from './RelayModel';
import type { ModelDirectory } from '../team/ModelDirectory';
import { log, logError } from '../utils/Logger';
import { followupsFor, runOnBestModel, summaryCard, TeamServices } from './TeamTurn';

import type { SessionConfigOption, SessionConfigSelectOption, SessionNotification } from '@agentclientprotocol/sdk';
import { agentOfName } from '../config/AgentNames';

/** Chat session type contributed in package.json (`chatSessions`). */
export const RELAY_SESSION_TYPE = 'relay';

type Item = vscode.ChatSessionProviderOptionItem;
type Group = vscode.ChatSessionProviderOptionGroup;

const GROUP = {
  agent: 'agent',
  model: 'model',
  effort: 'effort',
  mode: 'mode',
  permissions: 'permissions',
  skills: 'skills',
} as const;

// The picker shows an item's icon instead of its name, so only agents with a logo get one
const PERMISSION_ITEMS: Item[] = [
  { id: 'auto', name: 'Auto-approve', description: 'Approve every agent request without asking', default: true },
  { id: 'ask', name: 'Ask', description: 'Confirm each file edit or command' },
];

function chatResource(id: string): vscode.Uri {
  return vscode.Uri.from({ scheme: RELAY_SESSION_TYPE, path: `/${id}` });
}

function chatId(resource: vscode.Uri): string {
  return resource.path.replace(/^\//, '');
}

/** Selected item id per option group. */
type Selections = Partial<Record<string, string>>;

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
export function registerRelayChatSessions(
  context: vscode.ExtensionContext,
  sessionManager: SessionManager,
  sessionUpdateHandler: SessionUpdateHandler,
  router: TurnRouter,
  runTurn: ChatTurnRunner,
  skills: SkillSelection,
  directory: ModelDirectory,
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
  runInBackground(id: string, label: string, agentName: string, prompt: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken): Promise<vscode.ChatResult>;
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
} {
  let team: TeamServices | undefined;
  const storageDir = (context.storageUri ?? context.globalStorageUri).fsPath;
  const store = new RelayChatStore(`${storageDir}/relay-chats`);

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

  // Every session Relay ever created (chats, hand-offs), in any workspace: never external.
  // (The history store is per workspace and capped.)
  const CREATED_KEY = 'relay.createdSessionIds';
  const createdByRelay = new Set(context.globalState.get<string[]>(CREATED_KEY) ?? []);
  const onCreated = (_agent: string, sessionId: string) => {
    createdByRelay.add(sessionId);
    void context.globalState.update(CREATED_KEY, [...createdByRelay].slice(-5000));
  };
  sessionManager.on('session-created', onCreated);
  context.subscriptions.push({ dispose: () => sessionManager.off('session-created', onCreated) });
  // Relay's internal sessions (hand-offs, parallel instances, side questions): never listed as chats
  const INTERNAL_KEY = 'relay.internalSessionIds';
  const internal = new Set(context.globalState.get<string[]>(INTERNAL_KEY) ?? []);
  const onInternal = (_agent: string, sessionId: string) => {
    internal.add(sessionId);
    void context.globalState.update(INTERNAL_KEY, [...internal].slice(-5000));
  };
  sessionManager.on('session-internal', onInternal);
  context.subscriptions.push({ dispose: () => sessionManager.off('session-internal', onInternal) });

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

  /**
   * Add sessions no Relay chat owns yet: Relay's own earlier sessions in this workspace,
   * and each runner's saved sessions (session/list), which include ones started outside
   * Relay in the runner's CLI, in any folder: those become *external* chats, run on the
   * runner itself and reopened in their own folder. `connect` starts runners that are not
   * running, to list theirs.
   */
  const importAgentSessions = async (connect = false) => {
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    type Found = { agentName: string; sessionId: string; title?: string; at: number; cwd?: string; external: boolean };
    const found: Found[] = [];
    for (const agentName of getAgentNames()) {
      for (const e of sessionManager.getHistoryStore()?.list(agentName, cwd) ?? []) {
        if (!e.title && !e.firstPrompt) { continue; } // never used, e.g. opened just to list models
        if (internal.has(e.sessionId)) { continue; } // a hand-off's or side question's session
        found.push({ agentName, sessionId: e.sessionId, title: e.title ?? e.firstPrompt, at: Date.parse(e.lastActiveAt), external: false });
      }
    }
    // Sessions Relay created (chats, hand-offs) are not external; nor are its usage reads
    const relayIds = new Set([...(sessionManager.getHistoryStore()?.allSessionIds() ?? []), ...createdByRelay]);
    // (Relay's usage reads run in `<global storage>/shepless.relay/usage-probe`, in any VS Code instance)
    const isProbe = (dir?: string) => !!dir && /[\\/]shepless\.relay[\\/]usage-probe([\\/]|$)/.test(dir);
    const configs = getAgentConfigs();
    const listedRunners = new Set<string>();
    for (const [runner, config] of Object.entries(configs)) {
      if (config.definition) { continue; }
      // Its saved sessions are the runner's: list them through any of its running processes
      const names = [runner, ...Object.keys(configs).filter(n => configs[n].definition?.agent === runner)];
      let via = names.find(n => sessionManager.isAgentConnected(n) && sessionManager.getCachedCapabilities(n)?.list);
      if (!via && connect) {
        try {
          await sessionManager.ensureConnected(runner);
          if (sessionManager.getCachedCapabilities(runner)?.list) { via = runner; }
        } catch (e) {
          logError(`agent session: could not start ${runner} to list its sessions`, e);
        }
      }
      if (!via) { continue; }
      try {
        const { sessions } = await sessionManager.listSessions(via, {});
        listedRunners.add(runner);
        const recent = sessions
          .filter(s => s.title && !relayIds.has(s.sessionId) && !isProbe(s.cwd ?? undefined))
          .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
          .slice(0, 50);
        for (const s of recent) {
          found.push({ agentName: runner, sessionId: s.sessionId, title: s.title ?? undefined, at: Date.parse(s.updatedAt ?? ''), cwd: s.cwd ?? undefined, external: true });
        }
      } catch (e) {
        logError(`agent session: listing ${runner}'s sessions failed`, e);
      }
    }
    // Imports never used in Relay that their runner no longer lists (deleted in its CLI) go,
    // and so do chats from the earlier import, which filed a runner's sessions under an agent
    const listed = new Set(found.map(f => f.sessionId));
    // (never a chat the user renamed or archived, nor one of Relay's own sessions)
    for (const c of store.list()) {
      // (and earlier imports of internal sessions, never used as chats)
      const strayInternal = c.imported && !c.turns.length && !c.renamed && !!c.agentSessionId && internal.has(c.agentSessionId);
      if (strayInternal || shouldPrune(c, listed, listedRunners, relayIds)) { await store.delete(c.id); }
    }
    const owned = new Set(store.list().map(c => c.agentSessionId));
    for (const f of found) {
      if (owned.has(f.sessionId)) { continue; }
      owned.add(f.sessionId);
      const chat = store.ensure(`${f.external ? 'ext' : 'agent'}-${f.sessionId.replace(/[^\w-]/g, '_')}`, f.title || `${f.agentName} session`);
      Object.assign(chat, {
        agentName: f.agentName, agentSessionId: f.sessionId, imported: true,
        ...(f.external ? { external: true, sessionCwd: f.cwd } : {}),
        selections: { [GROUP.agent]: f.agentName },
        updatedAt: Number.isNaN(f.at) ? chat.updatedAt : f.at,
      });
    }
  };

  /** Replay an imported session (session/load) into the chat's transcript. */
  const importHistory = async (chat: StoredChat) => {
    const { agentName, agentSessionId } = chat;
    if (!agentName || !agentSessionId) { return; }
    const turns: StoredTurn[] = [];
    let tools = new Map<string, string>();
    let lastUser = false;
    const listener = (n: SessionNotification) => {
      if (n.sessionId !== agentSessionId) { return; }
      const u = n.update;
      if (u.sessionUpdate === 'user_message_chunk' && u.content.type === 'text') {
        if (!lastUser) {
          tools = new Map();
          turns.push({ prompt: '', response: '', tools: [], at: Date.now() });
        }
        turns[turns.length - 1].prompt += u.content.text;
        lastUser = true;
        return;
      }
      lastUser = false;
      const turn = turns[turns.length - 1];
      if (!turn) { return; }
      if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
        turn.response += u.content.text;
      } else if ((u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && u.title) {
        tools.set(u.toolCallId, u.title);
        turn.tools = [...tools.values()];
      }
    };
    sessionUpdateHandler.addListener(listener);
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: `Loading ${agentName} session…` },
        async () => {
          await sessionManager.ensureConnected(agentName);
          if (sessionManager.getConnectionForSession(agentSessionId)) { return; } // already open
          const caps = sessionManager.getCachedCapabilities(agentName);
          if (caps?.load) {
            await sessionManager.loadSession(agentName, agentSessionId, { exclusive: false, cwd: chat.sessionCwd });
          } else if (caps?.resume) {
            await sessionManager.resumeSession(agentName, agentSessionId, { exclusive: false, cwd: chat.sessionCwd }); // no history to show
          }
        },
      );
      chat.turns = turns;
      chat.replayedTurns = turns.length;
      chat.imported = false;
      await store.save(chat);
    } catch (e) {
      logError(`agent session: loading ${agentSessionId} failed`, e);
    } finally {
      sessionUpdateHandler.removeListener(listener);
    }
  };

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
      return { id: name, name, icon, ...(def?.description ? { description: def.description } : {}) };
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
      commands: [{ title: 'New Agent…', command: 'relay.newAgent' }, { title: 'Edit Agent…', command: 'relay.editAgent' }],
    }];

    // Model / effort / mode are only known once the selected agent is connected.
    // An agent's model is picked in VS Code's own model picker (Relay's models); its effort
    // here, where Relay can show the agent's actual value (VS Code's picker keeps its own)
    const session = agent ? sessionManager.getAgentSession(agent.id) : undefined;
    const def = agent ? getAgentConfig(agent.id)?.definition : undefined;
    const choices = agentChoices(session).filter(c => !def || c.id !== GROUP.model);
    for (const choice of choices) {
      if (!choice.items.length) { continue; }
      groups.push({
        id: choice.id, name: choice.name, icon: new vscode.ThemeIcon(choice.icon), items: choice.items,
        selected: pick(choice.items, previous[choice.id], choice.current),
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

    // Agents with their own modes (e.g. Claude: Manual / Accept edits / Bypass) already
    // cover the permission policy, so only offer ours otherwise. Not `kind: 'permissions'`:
    // VS Code hides its permission picker in sessions locked to an extension agent.
    if (choices.some(c => c.id === GROUP.mode)) { return groups; }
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
    const existing = sessionManager.getAgentSession(agentName);
    if (existing) { return existing; }
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Connecting to ${agentName}…` },
      () => sessionManager.connectToAgent(agentName, { exclusive: false }),
    );
  };

  /** Push the picked model / effort / mode to the agent when they differ from its current values. */
  /** Recent sets per session option: a loop breaker (two pickers fighting over one session). */
  const recentSets = new Map<string, number[]>();
  const applySelections = async (session: SessionInfo, selected: Selections): Promise<void> => {
    for (const choice of agentChoices(session)) {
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
        const { [GROUP.model]: _model, [GROUP.effort]: _effort, ...rest } = selected;
        refresh(state, rest);
        showCommandsOf(selected[GROUP.agent]);
        return;
      }
      const agentName = selected[GROUP.agent];
      if (changed.includes(GROUP.skills) && selected[GROUP.skills] === 'none' && agentName) {
        skills.set(agentName, []);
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
  const isClaimed = (sessionId: string) => !!store.findBySession(sessionId);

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
      if (caps?.resume) { return await sessionManager.resumeSession(agentName, sessionId, { exclusive: false, cwd }); }
      if (caps?.load) { return await sessionManager.loadSession(agentName, sessionId, { exclusive: false, cwd }); }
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
    return idle;
  };
  const idleTimer = setInterval(() => {
    const minutes = vscode.workspace.getConfiguration('relay').get<number>('chat.idleDisconnectMinutes', 15);
    if (minutes > 0) {
      disconnectIdleAgents(minutes * 60_000).catch(e => logError('agent session: idle disconnect failed', e));
    }
  }, 60_000);
  context.subscriptions.push({ dispose: () => clearInterval(idleTimer) });

  /** Collect the agent's reply and tool calls for the transcript while a turn runs. */
  const recordTurn = (sessionId: string, prompt: string) => {
    const turn: StoredTurn = { prompt, response: '', tools: [], at: Date.now() };
    // Latest title per tool call: agents often rename a call once its input is known
    const tools = new Map<string, string>();
    const listener = (n: SessionNotification) => {
      if (n.sessionId !== sessionId) { return; }
      const u = n.update;
      if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
        turn.response += u.content.text;
      } else if ((u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && u.title) {
        tools.set(u.toolCallId, u.title);
      }
    };
    sessionUpdateHandler.addListener(listener);
    return {
      turn,
      stop: () => {
        sessionUpdateHandler.removeListener(listener);
        turn.tools = [...tools.values()];
      },
    };
  };

  // Bind the chat to its agent session, apply the toolbar selections, then
  // hand over to the regular agent protocol handler and save the turn
  const sessionHandler: vscode.ChatRequestHandler = async (request, ctx, stream, token) => {
    await store.load();
    const state = ctx.chatSessionContext?.inputState;
    const resource = ctx.chatSessionContext?.chatSessionItem?.resource;
    const chat = store.ensure(resource ? chatId(resource) : randomUUID(), request.prompt || 'Relay chat');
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
    const picked = def && agentModelEntry(def) && request.model?.vendor === RELAY_MODEL_VENDOR ? directory.resolve(request.model.id, def.agent) : undefined;
    const target = picked && def && picked.runner !== def.agent ? variantName(agentName, picked.runner) : agentName;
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
      stream.markdown(`_${agentName} is still working on your previous message in this chat (see the Team panel). Wait for it to finish, or press Stop there, then send this again._`);
      return {};
    }
    const runAs = ownLive ? reserveInstance(ranAs!) : claimInstance(target, n => sessionManager.isAgentBusy(n), sameTarget ? ranAs : undefined);
    if (chat.turns.length && ranAs && baseOfInstance(ranAs) !== target && agentOfName(ranAs) === agentName) {
      stream.markdown(`_${agentName} now runs through ${picked?.runner ?? def?.agent} for ${picked?.entry.name ?? 'its own model'}, in a fresh conversation._\n\n`);
    }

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
      if (picked) { await setOption(session, 'model', picked.value); }
      router.setAutoApproveNextTurn(session.sessionId, selected[GROUP.permissions] === 'auto');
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

    const recording = recordTurn(session.sessionId, request.prompt);
    try {
      // Explicit session: another chat may switch the active one meanwhile. On the agent's
      // own model, quota-aware: a used-up model gives way to the file's fallbacks
      const result = await runOnBestModel({
        agentName, def, sessionId: session.sessionId, team, sessionManager, stream, token,
        ownModel: baseOfInstance(runAs) === agentName && (!picked || !def?.model || picked.value.toLowerCase() === def.model.toLowerCase()),
        run: () => runTurn(session.sessionId, request, stream, token),
      });
      // A turn with hand-offs ends with a summary card and one-click next steps
      const records = team?.recordsFor(stream) ?? [];
      if (!records.length) { return result; }
      const card = summaryCard(records);
      const followups = followupsFor(records);
      stream.markdown(card);
      // Kept with the turn: a reopened chat shows the card, and its last turn the next steps
      recording.turn.summary = card;
      recording.turn.followups = followups.map(f => ({ label: f.label ?? f.prompt, prompt: f.prompt }));
      return { ...result, metadata: { ...(result.metadata ?? {}), followups } };
    } finally {
      releaseInstance(runAs);
      recording.stop();
      Object.assign(chat, {
        agentName: runAs,
        agentSessionId: session.sessionId,
        external: false, // continued in Relay: now one of Relay's sessions
        archived: false,
        selections: state ? Object.fromEntries(Object.entries(selectionsOf(state.groups)).filter(([, v]) => v)) as Record<string, string> : chat.selections,
      });
      chat.turns.push(recording.turn);
      chat.pendingPrompt = undefined;
      await store.save(chat).catch(e => logError('agent session: saving chat failed', e));
      controller.items.add(toItem(chat));
      chatsChanged.fire();
    }
  };

  /** Rebuild the chat history shown when a saved chat is opened. */
  /**
   * A turn's tool calls as one line: "_12 steps:_ `Read math.ts` · `npm test` · +10 more".
   * Only each title's first line, shortened: a multi-line command (a heredoc full of code)
   * would otherwise spill into the transcript and break its formatting.
   */
  const stepsLine = (tools: string[]): string => {
    const short = (s: string) => {
      const line = s.split('\n')[0].replace(/`/g, "'").trim();
      return line.length > 60 ? `${line.slice(0, 57)}…` : line;
    };
    const shown = tools.slice(0, 4).map(x => `\`${short(x)}\``).join(' · ');
    const more = tools.length > 4 ? ` · +${tools.length - 4} more` : '';
    return `_${tools.length} step${tools.length === 1 ? '' : 's'}:_ ${shown}${more}\n\n`;
  };

  const historyOf = (chat: StoredChat | undefined): Array<vscode.ChatRequestTurn | vscode.ChatResponseTurn2> => {
    const turns: Array<vscode.ChatRequestTurn | vscode.ChatResponseTurn2> = [];
    const all = chat?.turns ?? [];
    for (const [i, t] of all.entries()) {
      turns.push(requestTurn(t.prompt, RELAY_SESSION_TYPE));
      const parts: Array<vscode.ChatResponseMarkdownPart | vscode.ChatResponseCommandButtonPart> = [];
      if (t.tools.length) { parts.push(new vscode.ChatResponseMarkdownPart(stepsLine(t.tools))); }
      parts.push(new vscode.ChatResponseMarkdownPart(t.response || '_(no reply)_'));
      if (t.summary) { parts.push(new vscode.ChatResponseMarkdownPart(t.summary)); }
      // The last turn's next steps, as buttons that send their prompt in this chat
      if (i === all.length - 1 && !chat?.pendingPrompt) {
        for (const f of t.followups ?? []) {
          parts.push(new vscode.ChatResponseCommandButtonPart({ title: f.label, command: 'relay.followUp', arguments: [f.prompt] }));
        }
      }
      turns.push(responseTurn(parts, RELAY_SESSION_TYPE));
    }
    // A turn still running (its tab was closed mid-turn), or cut off by a reload
    if (chat?.pendingPrompt) {
      const running = !!chat.agentSessionId && sessionManager.isBusy(chat.agentSessionId);
      turns.push(requestTurn(chat.pendingPrompt, RELAY_SESSION_TYPE));
      turns.push(responseTurn([new vscode.ChatResponseMarkdownPart(running
        ? '_Still working in the background (its card in the Team panel shows what it is doing). Reopen this chat when it has finished to see the reply._'
        : '_This turn was cut off (VS Code reloaded or the agent stopped). Send a message to carry on: the agent keeps its context._')], RELAY_SESSION_TYPE));
    }
    return turns;
  };

  const participant = vscode.chat.createChatParticipant(RELAY_SESSION_TYPE, sessionHandler);
  participant.iconPath = vscode.Uri.joinPath(context.extensionUri, 'resources', 'icon.png');
  participant.followupProvider = {
    provideFollowups: result => (result.metadata as { followups?: vscode.ChatFollowup[] } | undefined)?.followups ?? [],
  };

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
        return { title: chat?.label, history: historyOf(chat), options, requestHandler: sessionHandler };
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
  context.subscriptions.push({ dispose: () => {
    events.forEach(e => sessionManager.off(e, onOptionsChanged));
    skills.off('changed', onOptionsChanged);
  } });

  // Multi-select for the agent's next prompt: markdown skills (any agent) and the agent's own commands
  // From the picker VS Code passes `{ inputState, sessionResource }` instead of our arguments
  context.subscriptions.push(vscode.commands.registerCommand('relay.skills.choose', async (arg?: string | { inputState?: vscode.ChatSessionInputState }) => {
    const fromPicker = typeof arg === 'object' ? selectionsOf(arg.inputState?.groups)[GROUP.agent] : arg;
    const agentName = fromPicker ?? commandsAgent ?? sessionManager.getActiveAgentName() ?? undefined;
    if (!agentName) {
      vscode.window.showInformationMessage('Relay: pick an agent first.');
      return;
    }
    const fileSkills = await loadSkills(configuredSkillPaths());
    const commands = sessionManager.getAgentSession(agentName)?.availableCommands ?? [];
    const current = skills.get(agentName);
    const isPicked = (s: PickedSkill) => current.some(c => c.name === s.name && c.path === s.path);

    type SkillItem = vscode.QuickPickItem & { skill?: PickedSkill };
    const item = (skill: PickedSkill, description?: string, detail?: string): SkillItem =>
      ({ label: skill.name, description, detail, picked: isPicked(skill), skill });
    const items: SkillItem[] = [];
    if (fileSkills.length) {
      items.push({ label: 'Skills · every agent', kind: vscode.QuickPickItemKind.Separator });
      items.push(...fileSkills.map(s => item({ name: s.name, path: s.path }, s.description, s.path.replace(os.homedir(), '~'))));
    }
    if (commands.length) {
      items.push({ label: `${agentName} commands`, kind: vscode.QuickPickItemKind.Separator });
      items.push(...commands.map(c => item({ name: c.name }, c.description)));
    }
    if (!items.length) {
      const action = await vscode.window.showInformationMessage(
        `Relay: no skills yet. Create one, or add markdown files you already have.`, 'New Skill…', 'Add Skill Files…',
      );
      if (action) { await vscode.commands.executeCommand(action === 'New Skill…' ? 'relay.skills.new' : 'relay.skills.addPath'); }
      return;
    }
    const picks = await vscode.window.showQuickPick(items, {
      canPickMany: true, matchOnDescription: true, title: `Skills for the next prompt to ${agentName}`, placeHolder: 'Pick one or more skills',
    });
    if (picks) { skills.set(agentName, picks.flatMap(p => p.skill ? [p.skill] : [])); }
  }));
  return {
    handler: sessionHandler, store, disconnectIdleAgents,
    setTeam: t => { team = t; },
    runInBackground: async (id, label, agentName, prompt, stream, token) => {
      await store.load();
      const chat = store.ensure(id, label);
      chat.label = label;
      chat.renamed = true; // the task's text stays its title
      chat.selections = { ...chat.selections, [GROUP.agent]: agentName, [GROUP.permissions]: 'auto' };
      await store.save(chat);
      const resource = vscode.Uri.from({ scheme: RELAY_SESSION_TYPE, path: `/${id}` });
      const request = {
        prompt, command: undefined, references: [], toolReferences: [], toolInvocationToken: undefined,
        model: undefined, id: randomUUID(), attempt: 0, enableCommandDetection: false, isParticipantDetected: false,
      } as unknown as vscode.ChatRequest;
      const ctx = { history: [], chatSessionContext: { chatSessionItem: { resource, label }, isUntitled: false } } as unknown as vscode.ChatContext;
      return await sessionHandler(request, ctx, stream, token) ?? {};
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
  };
}

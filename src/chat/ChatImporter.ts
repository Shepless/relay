import * as vscode from 'vscode';
import type { SessionNotification } from '@agentclientprotocol/sdk';

import type { SessionManager } from '../core/SessionManager';
import type { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
import type { RelayChatStore, StoredChat, StoredTurn } from './RelayChatStore';
import { getAgentConfigs, getAgentNames } from '../config/AgentConfig';
import { shouldPrune } from './ChatPruning';
import { GROUP } from './ChatGroups';
import { logError } from '../utils/Logger';

const CREATED_KEY = 'relay.createdSessionIds';
const INTERNAL_KEY = 'relay.internalSessionIds';

/**
 * Agent sessions as Relay chats: lists sessions no chat owns yet (Relay's own and each
 * runner's, including ones started outside Relay) and replays an imported one's history.
 * Remembers which sessions Relay created and which are internal (hand-offs, parallel
 * instances, side questions), so those are never listed as external chats.
 */
export class ChatImporter implements vscode.Disposable {
  /** Every session Relay ever created (chats, hand-offs), in any workspace: never external. (The history store is per workspace and capped.) */
  private readonly createdByRelay: Set<string>;
  /** Relay's internal sessions: never listed as chats. */
  private readonly internal: Set<string>;
  private readonly disposers: Array<() => void> = [];

  constructor(
    private readonly state: vscode.Memento,
    private readonly sessionManager: SessionManager,
    private readonly updates: SessionUpdateHandler,
    private readonly store: RelayChatStore,
  ) {
    this.createdByRelay = new Set(state.get<string[]>(CREATED_KEY) ?? []);
    this.internal = new Set(state.get<string[]>(INTERNAL_KEY) ?? []);
    const remember = (set: Set<string>, key: string) => (_agent: string, sessionId: string) => {
      set.add(sessionId);
      void this.state.update(key, [...set].slice(-5000));
    };
    const onCreated = remember(this.createdByRelay, CREATED_KEY);
    const onInternal = remember(this.internal, INTERNAL_KEY);
    sessionManager.on('session-created', onCreated);
    sessionManager.on('session-internal', onInternal);
    this.disposers.push(() => sessionManager.off('session-created', onCreated), () => sessionManager.off('session-internal', onInternal));
  }

  /**
   * Add sessions no Relay chat owns yet: Relay's own earlier sessions in this workspace,
   * and each runner's saved sessions (session/list), which include ones started outside
   * Relay in the runner's CLI, in any folder: those become *external* chats, run on the
   * runner itself and reopened in their own folder. `connect` starts runners that are not
   * running, to list theirs.
   */
  async importAgentSessions(connect = false): Promise<void> {
    const { sessionManager, store, internal } = this;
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
    const relayIds = new Set([...(sessionManager.getHistoryStore()?.allSessionIds() ?? []), ...this.createdByRelay]);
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
  }

  /** Replay an imported session (session/load) into the chat's transcript. */
  async importHistory(chat: StoredChat): Promise<void> {
    const { sessionManager } = this;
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
    this.updates.addListener(listener);
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: `Loading ${agentName} session…` },
        async () => {
          await sessionManager.ensureConnected(agentName);
          if (sessionManager.getConnectionForSession(agentSessionId)) { return; } // already open
          const caps = sessionManager.getCachedCapabilities(agentName);
          if (caps?.load) {
            await sessionManager.loadSession(agentName, agentSessionId, { cwd: chat.sessionCwd });
          } else if (caps?.resume) {
            await sessionManager.resumeSession(agentName, agentSessionId, { cwd: chat.sessionCwd }); // no history to show
          }
        },
      );
      chat.turns = turns;
      chat.replayedTurns = turns.length;
      chat.imported = false;
      await this.store.save(chat);
    } catch (e) {
      logError(`agent session: loading ${agentSessionId} failed`, e);
    } finally {
      this.updates.removeListener(listener);
    }
  }

  dispose(): void {
    this.disposers.forEach(d => d());
  }
}

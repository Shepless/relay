import * as vscode from 'vscode';
import { marked } from 'marked';
import type { SessionNotification } from '@agentclientprotocol/sdk';

import type { SessionManager } from '../core/SessionManager';
import type { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
import type { StoredChat } from './RelayChatStore';
import type { Lane } from '../team/TeamTracker';
import { focusChatGroup } from '../team/ChatPlacement';
import { log, logError } from '../utils/Logger';
import { stripInstance } from '../config/AgentNames';
import { webviewHtml } from '../ui/WebviewHtml';

interface Exchange { question: string; answer: string; error?: boolean; /** Its answer as HTML, once finished. */ html?: string }

/** What the side pane needs from the rest of Relay. */
export interface SideQuestionDeps {
  sessionManager: SessionManager;
  updates: SessionUpdateHandler;
  /** A Relay chat by id (the path of its `relay:/<id>` resource). */
  chat(id: string): StoredChat | undefined;
  /** The chat most recently worked in, when the button gave no chat. */
  latestChat(): StoredChat | undefined;
  /** The team's lanes right now (status, activity, plan). */
  lanes(): Lane[];
  scheme: string;
}

/**
 * The chat a side question is about when none was given: the latest worked-in one, counting a
 * chat in its first turn (its turn is only added to `turns` when it ends).
 */
export function latestActiveChat(chats: StoredChat[]): StoredChat | undefined {
  return chats.filter(c => !c.archived && !c.external && (c.turns.length > 0 || !!c.pendingPrompt || !!c.agentSessionId))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

/**
 * Side questions: a pane beside a Relay chat for asking about the work while it
 * runs ("where are you up to?"), without interrupting the chat. Each question
 * goes to the chat's own agent (any runner: Claude Code, Antigravity, ...). When the
 * runner can fork sessions (`session.fork` capability) it answers from a fresh copy of
 * the chat's session, knowing the whole conversation up to now; otherwise a new
 * session of the same agent gets the chat's recent turns. Either way the team's live status (Team panel) goes with the question.
 * The copy may read but never change anything: its permission requests are refused.
 */
export class SideQuestions implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private chatId: string | undefined;
  private readonly history = new Map<string, Exchange[]>();
  /** Side sessions (forks) by id: their permission requests are refused. */
  private readonly sideSessions = new Set<string>();
  private current: { sessionId: string; exchange: Exchange; activity?: string } | undefined;
  /** A question whose session is being made (set before the first wait: a second ask meanwhile is refused). */
  private starting = false;
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly extensionUri: vscode.Uri, private readonly deps: SideQuestionDeps) {
    const listener = (n: SessionNotification) => this.onUpdate(n);
    deps.updates.addListener(listener);
    this.subs.push({ dispose: () => deps.updates.removeListener(listener) });
  }

  /** Whether a session is a side question's (read-only: Relay refuses its permission requests and writes). */
  owns(sessionId: string): boolean {
    return this.sideSessions.has(sessionId);
  }

  /**
   * Open the pane for a chat: a `relay:/<id>` URI (editor title, toolbar picker), `{ sessionResource }`,
   * a chat id (Team panel), or nothing (keybinding, palette: the latest chat, even mid first turn).
   */
  async open(arg?: { sessionResource?: vscode.Uri } | vscode.Uri | string): Promise<void> {
    try {
      await this.openPane(arg);
    } catch (e) {
      logError('side question: could not open the pane', e);
      void vscode.window.showErrorMessage(`Relay: could not open the side question pane: ${e instanceof Error ? e.message : e}`);
    }
  }

  private async openPane(arg?: { sessionResource?: vscode.Uri } | vscode.Uri | string): Promise<void> {
    const resource = typeof arg === 'string' ? undefined : arg instanceof vscode.Uri ? arg : arg?.sessionResource;
    const id = typeof arg === 'string' ? arg : resource?.path.replace(/^\//, '');
    const chat = (id && this.deps.chat(id)) || this.deps.latestChat();
    log(`side question: open (arg ${resource ? resource.toString() : typeof arg}, chat ${chat?.id ?? 'none'}, pane ${this.panel ? 'open' : 'new'})`);
    if (!chat) {
      void vscode.window.showInformationMessage('Relay: send a message in a Relay chat first, then ask a side question while it works.');
      return;
    }
    this.chatId = chat.id;
    if (this.panel) {
      this.panel.reveal(undefined, false);
      // (a pane whose editor group went away can stay hidden: make a fresh one)
      if (!this.panel.visible) { this.panel.dispose(); this.panel = undefined; }
    }
    if (!this.panel) {
      await focusChatGroup(this.deps.scheme);
      this.panel = vscode.window.createWebviewPanel('relay.sideQuestion', 'Side question', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'resources')],
      });
      this.panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'resources', 'icon.svg');
      this.panel.webview.html = this.html(this.panel.webview);
      this.panel.webview.onDidReceiveMessage((m: { type: string; text?: string }) => {
        if (m.type === 'ready') { this.post(); }
        if (m.type === 'ask' && m.text?.trim()) { void this.ask(m.text.trim()); }
        if (m.type === 'stop' && this.current) { void this.deps.sessionManager.cancelTurn(this.current.sessionId).catch(() => undefined); }
        if (m.type === 'clear' && this.chatId) { this.history.delete(this.chatId); this.post(); }
        if (m.type === 'close') { this.panel?.dispose(); }
      }, undefined, this.subs);
      this.panel.onDidDispose(() => { this.panel = undefined; }, undefined, this.subs);
    }
    this.post();
  }

  /** Ask in the open pane (as if typed there); resolves once answered. */
  async ask(question: string): Promise<void> {
    const chat = this.chatId ? this.deps.chat(this.chatId) : undefined;
    if (!chat?.agentName || this.current || this.starting) { return; }
    this.starting = true;
    const exchanges = this.history.get(chat.id) ?? [];
    this.history.set(chat.id, exchanges);
    const exchange: Exchange = { question, answer: '' };
    exchanges.push(exchange);
    this.post();
    const sm = this.deps.sessionManager;
    let sessionId: string | undefined;
    try {
      // A fresh fork per question: it always knows the chat as it is now
      const fork = chat.agentSessionId
        ? await sm.forkSession(chat.agentName, chat.agentSessionId, chat.sessionCwd).catch(e => { logError('side question: fork failed', e); return undefined; })
        : undefined;
      // (a fresh session goes to the configured agent: a saved instance name such as `Coder#2`
      // is not registered yet after a reload, while `Coder` or `Coder@Codex` always is)
      const session = fork ?? await sm.createDetachedSession(stripInstance(chat.agentName));
      sessionId = session.sessionId;
      this.sideSessions.add(sessionId);
      this.current = { sessionId, exchange };
      this.starting = false;
      // Read-only whatever the runner: its most cautious mode, and every permission request refused
      // A runner with modes but none cautious (or a failed switch) may be in its auto mode, which
      // skips permission requests: never asked in it. (No modes at all: every request is refused.)
      const cautious = await sm.setCautiousMode(sessionId).catch(e => { logError('side question: could not set a cautious mode', e); return undefined; });
      const live = sm.getSession(sessionId);
      const hasModes = !!live?.configOptions?.some(o => o.category === 'mode') || (live?.modes?.availableModes.length ?? 0) > 0;
      if (hasModes && !cautious) {
        throw new Error(`${chat.agentName} offers no read-only or ask-first mode Relay could switch to, so a side question could change files.`);
      }
      await sm.setOptionByCategory(sessionId, 'thought_level', 'low').catch(() => false);
      this.post();
      await sm.sendPrompt(sessionId, this.prompt(question, chat, !fork, exchanges.slice(0, -1)));
      if (!exchange.answer.trim()) { exchange.answer = '_No answer._'; }
    } catch (e) {
      exchange.error = true;
      exchange.answer = `Could not answer: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      this.starting = false;
      if (this.current?.exchange === exchange) { this.current = undefined; }
      if (sessionId) {
        this.sideSessions.delete(sessionId);
        // (its copy of the chat is done with: closed on the agent, which keeps a process per open session)
        void sm.closeSession(sessionId);
      }
      this.post();
    }
  }

  private prompt(question: string, chat: StoredChat, needsTranscript: boolean, earlier: Exchange[]): string {
    const parts = [
      'This is a side question from the user, asked in a separate pane while the main chat carries on. '
      + 'Answer it briefly from what you already know. Do not change any files, run anything that changes state, '
      + 'or start new work: this copy of the conversation is thrown away after your answer. '
      + 'Do not enter plan-file workflows, write plan files, or call ExitPlanMode: answer directly in plain text.',
    ];
    const team = this.deps.lanes().filter(l => l.status !== 'idle' || l.plan?.length).map(teamLine);
    if (team.length) { parts.push(`Team status in Relay right now:\n${team.join('\n')}`); }
    if (needsTranscript && chat.turns.length) {
      const turns = chat.turns.slice(-6).map(t => `User: ${clip(t.prompt, 1500)}\nAgent: ${clip(t.response, 3000)}`);
      parts.push(`The main chat's latest turns:\n${turns.join('\n\n')}`);
    }
    // (the running turn is only added to `turns` when it ends: without this a first turn is invisible)
    if (needsTranscript && chat.pendingPrompt) {
      parts.push(`The main chat's current in-progress request:\nUser: ${clip(chat.pendingPrompt, 1500)}`);
    }
    if (earlier.length) {
      parts.push(`Earlier side questions:\n${earlier.slice(-3).map(x => `Q: ${x.question}\nA: ${clip(x.answer, 1500)}`).join('\n\n')}`);
    }
    parts.push(`Side question: ${question}`);
    return parts.join('\n\n');
  }

  private onUpdate(n: SessionNotification): void {
    const cur = this.current;
    if (!cur || n.sessionId !== cur.sessionId) { return; }
    const u = n.update;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
      cur.exchange.answer += u.content.text;
      cur.activity = undefined;
    } else if (u.sessionUpdate === 'tool_call') {
      cur.activity = u.title?.split('\n')[0];
    } else {
      return;
    }
    this.schedulePost();
  }

  /** Streamed chunks come fast: post at most every 120 ms while an answer streams in. */
  private postTimer: NodeJS.Timeout | undefined;
  private schedulePost(): void {
    if (this.postTimer) { return; }
    this.postTimer = setTimeout(() => { this.postTimer = undefined; this.post(); }, 120);
  }

  private post(): void {
    if (!this.panel || !this.chatId) { return; }
    const chat = this.deps.chat(this.chatId);
    const exchanges = (this.history.get(this.chatId) ?? []).map(x => ({
      question: x.question,
      // A finished answer is rendered once; only the one streaming in is re-rendered
      // (never cached empty: the pane posts once before the answer starts)
      html: !x.answer ? '' : this.current?.exchange === x ? marked.parse(x.answer, { async: false }) as string
        : (x.html ??= marked.parse(x.answer, { async: false }) as string),
      error: !!x.error,
      pending: this.current?.exchange === x,
    }));
    this.panel.title = chat ? `Side question · ${chat.label}` : 'Side question';
    void this.panel.webview.postMessage({
      type: 'state', chat: chat?.label, agent: chat?.agentName, exchanges,
      busy: !!this.current || this.starting, activity: this.current?.activity,
    });
  }

  private html(webview: vscode.Webview): string {
    return webviewHtml(webview, this.extensionUri, {
      title: 'Side question',
      styles: [['side', 'side.css']],
      scripts: [['side', 'side.js']],
      img: 'https: data:',
      body: `<header class="side-head">
  <i class="codicon codicon-comment-discussion" aria-hidden="true"></i>
  <div class="side-title"><strong>Side question</strong><span id="about"></span></div>
  <button class="icon-btn" id="clear" title="Clear side questions" aria-label="Clear side questions"><i class="codicon codicon-trash"></i></button>
  <button class="icon-btn" id="close" title="Close" aria-label="Close"><i class="codicon codicon-close"></i></button>
</header>
<main id="log" aria-live="polite"></main>
<form id="form" class="ask">
  <textarea id="input" rows="3" placeholder="Ask a side question (⌘⏎ to send)" aria-label="Side question"></textarea>
  <button id="send" class="send" type="submit" title="Send (⌘⏎)" aria-label="Send"><i class="codicon codicon-arrow-up"></i></button>
</form>`,
    });
  }

  dispose(): void {
    this.panel?.dispose();
    this.subs.forEach(s => s.dispose());
  }
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function teamLine(l: Lane): string {
  const plan = l.plan?.length
    ? ` · plan ${l.plan.filter(p => p.status === 'completed').length}/${l.plan.length}`
      + (l.plan.find(p => p.status === 'in_progress') ? `, on "${l.plan.find(p => p.status === 'in_progress')!.content}"` : '')
    : '';
  const what = [l.activity, l.handedBy ? `task from ${l.handedBy}` : '', l.waitingOn ? `waiting on ${l.waitingOn}` : ''].filter(Boolean).join(', ');
  return `- ${l.name}: ${l.status}${what ? ` (${what})` : ''}${plan}`;
}

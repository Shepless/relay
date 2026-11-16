import * as vscode from 'vscode';
import type { SessionNotification } from '@agentclientprotocol/sdk';

import type { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
import type { StoredChat, StoredTurn } from './RelayChatStore';
import { requestTurn, responseTurn } from './proposed';

/** Chat session type contributed in package.json (`chatSessions`). */
export const RELAY_SESSION_TYPE = 'relay';

/** Collect the agent's reply and tool calls for the transcript while a turn runs. */
export function recordTurn(updates: SessionUpdateHandler, sessionId: string, prompt: string): { turn: StoredTurn; stop(): void } {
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
  updates.addListener(listener);
  return {
    turn,
    stop: () => {
      updates.removeListener(listener);
      turn.tools = [...tools.values()];
    },
  };
}

/**
 * A turn's tool calls as one line: "_12 steps:_ `Read math.ts` · `npm test` · +10 more".
 * Only each title's first line, shortened: a multi-line command (a heredoc full of code)
 * would otherwise spill into the transcript and break its formatting.
 */
export function stepsLine(tools: string[]): string {
  const short = (s: string) => {
    const line = s.split('\n')[0].replace(/`/g, "'").trim();
    return line.length > 60 ? `${line.slice(0, 57)}…` : line;
  };
  const shown = tools.slice(0, 4).map(x => `\`${short(x)}\``).join(' · ');
  const more = tools.length > 4 ? ` · +${tools.length - 4} more` : '';
  return `_${tools.length} step${tools.length === 1 ? '' : 's'}:_ ${shown}${more}\n\n`;
}

/** A saved chat as VS Code's chat history; `isBusy` tells whether its agent session still runs a turn. */
export function historyOf(chat: StoredChat | undefined, isBusy: (sessionId: string) => boolean): Array<vscode.ChatRequestTurn | vscode.ChatResponseTurn2> {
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
    const running = !!chat.agentSessionId && isBusy(chat.agentSessionId);
    turns.push(requestTurn(chat.pendingPrompt, RELAY_SESSION_TYPE));
    turns.push(responseTurn([new vscode.ChatResponseMarkdownPart(running
      ? '_Still working in the background (its card in the Team panel shows what it is doing). Reopen this chat when it has finished to see the reply._'
      : '_This turn was cut off (VS Code reloaded or the agent stopped). Send a message to carry on: the agent keeps its context._')], RELAY_SESSION_TYPE));
  }
  return turns;
}

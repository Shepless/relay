import * as vscode from 'vscode';
import { log } from '../utils/Logger';

/**
 * Calls into VS Code's proposed chat API that the `@relay` participant uses
 * live in this file, so an API change in a future VS Code release only needs
 * fixing here. Each helper feature-detects and falls back to stable parts.
 * The "Relay" chat session type (RelayChatSessions.ts) is built on the
 * chatSessionsProvider proposal as a whole and is turned off when
 * {@link hasChatSessions} says it cannot run.
 * Pasted images and other binary attachments (`chatReferenceBinaryData`) are
 * read through {@link asBinaryReference}, duck-typed so a missing or changed
 * class only means the attachment is left out.
 */

/** "1.143" from engines.vscode "^1.143.0": the release the proposed API typings come from. */
export function testedVsCodeMinor(enginesVscode: string): string | undefined {
  return enginesVscode.match(/(\d+\.\d+)/)?.[1];
}

/** Whether `version` (e.g. "1.143.1" or "1.144.0-insider") is a build of the `minor` release. */
export function isSameMinor(version: string, minor: string): boolean {
  return version === minor || version.startsWith(`${minor}.`) || version.startsWith(`${minor}-`);
}

/**
 * Whether this VS Code has the chatSessionsProvider API the "Relay" session
 * type needs. It can still throw on first use when the proposal is not
 * enabled for the extension, so callers also catch registration errors.
 */
export function hasChatSessions(): boolean {
  try {
    const chat = vscode.chat as Partial<typeof vscode.chat>;
    return typeof chat.createChatSessionItemController === 'function'
      && typeof chat.registerChatSessionContentProvider === 'function'
      && typeof vscode.ChatRequestTurn2 === 'function'
      && typeof vscode.ChatResponseTurn2 === 'function';
  } catch {
    return false;
  }
}

/** A pasted image or other binary attachment of a chat prompt (`ChatReferenceBinaryData`). */
export interface BinaryChatReference {
  mimeType: string;
  data(): Thenable<Uint8Array>;
  /** The file it came from, when VS Code knows one. */
  uri?: vscode.Uri;
}

/**
 * A prompt reference's value as binary data, or undefined when it is not one.
 * Duck-typed (not `instanceof vscode.ChatReferenceBinaryData`): the class is
 * proposed and absent when the proposal is not enabled.
 */
export function asBinaryReference(value: unknown): BinaryChatReference | undefined {
  if (!value || typeof value !== 'object') { return undefined; }
  const v = value as { mimeType?: unknown; data?: unknown; reference?: unknown };
  if (typeof v.mimeType !== 'string' || typeof v.data !== 'function') { return undefined; }
  const data = v.data as () => Thenable<Uint8Array>;
  return {
    mimeType: v.mimeType,
    data: () => data.call(value),
    uri: v.reference instanceof vscode.Uri ? v.reference : undefined,
  };
}

/** A user turn of a restored chat's history (the constructor gains parameters between releases). */
export function requestTurn(prompt: string, participant: string): vscode.ChatRequestTurn2 {
  return new vscode.ChatRequestTurn2(prompt, undefined, [], participant, [], undefined, undefined, undefined, undefined);
}

/** An agent turn of a restored chat's history. */
export function responseTurn(parts: Array<vscode.ChatResponseMarkdownPart | vscode.ChatResponseCommandButtonPart>, participant: string): vscode.ChatResponseTurn2 {
  return new vscode.ChatResponseTurn2(parts, {}, participant);
}

type ProposedStream = vscode.ChatResponseStream & Partial<{
  textEdit(target: vscode.Uri, edits: vscode.TextEdit | vscode.TextEdit[] | true): void;
  workspaceEdit(edits: Array<{ oldResource?: vscode.Uri; newResource?: vscode.Uri }>): void;
  externalEdit(target: vscode.Uri | vscode.Uri[], callback: () => Thenable<unknown>): Thenable<string>;
  thinkingProgress(delta: { id: string; text?: string | string[] }): void;
}>;

export function hasNativeEdits(stream: vscode.ChatResponseStream): boolean {
  const s = stream as ProposedStream;
  return typeof s.textEdit === 'function' && typeof s.workspaceEdit === 'function';
}

export function createFile(stream: vscode.ChatResponseStream, uri: vscode.Uri): void {
  (stream as ProposedStream).workspaceEdit!([{ newResource: uri }]);
}

export function pushTextEdits(stream: vscode.ChatResponseStream, uri: vscode.Uri, edits: vscode.TextEdit[]): void {
  const s = stream as ProposedStream;
  if (edits.length) { s.textEdit!(uri, edits); }
  s.textEdit!(uri, true);
}

/**
 * Track edits made within `callback` as agent edits (native Keep/Undo).
 * Returns undefined when the API is unavailable; otherwise a promise that
 * settles to whether the chat session accepted the external edit (some
 * session types, e.g. agent host sessions, reject it).
 */
export function trackExternalEdit(
  stream: vscode.ChatResponseStream,
  uris: vscode.Uri[],
  callback: () => Thenable<unknown>,
): Promise<boolean> | undefined {
  const s = stream as ProposedStream;
  if (typeof s.externalEdit !== 'function') { return undefined; }
  return Promise.resolve(s.externalEdit(uris, callback)).then(
    () => { log('externalEdit ok'); return true; },
    e => { log(`externalEdit rejected: ${e?.message ?? e}`); return false; },
  );
}

/**
 * Delete files as agent edits (native Keep/Undo): VS Code's chat editing session reads each
 * file, keeps that as what Undo restores, then deletes it (ChatEditingSession.startDeletion,
 * VS Code 1.146). So the file must exist with its pre-deletion content when VS Code gets to
 * it; one already gone is skipped by VS Code without a trace. Asynchronous: the deletion
 * lands a moment later. Returns false when the API is unavailable or refused the edit.
 */
export function deleteAsAgentEdit(stream: vscode.ChatResponseStream, uris: vscode.Uri[]): boolean {
  const s = stream as ProposedStream;
  if (typeof s.workspaceEdit !== 'function' || !uris.length) { return false; }
  try {
    s.workspaceEdit(uris.map(uri => ({ oldResource: uri })));
    return true;
  } catch (e: any) {
    log(`workspaceEdit (delete) rejected: ${e?.message ?? e}`);
    return false;
  }
}

/**
 * Mark files as edited by the agent in this response, after an externalEdit
 * showed them. VS Code puts a file back into "modified" (pending Keep/Undo)
 * only for text edits: a file the user kept earlier in the chat would stay
 * "kept" after an externalEdit, its new diff hidden and Keep doing nothing.
 * (Still so in VS Code 1.146: stopExternalEdits ends with acceptStreamingEditsEnd,
 * which leaves the entry's state alone; only acceptAgentEdits sets it to modified.)
 */
export function markEdited(stream: vscode.ChatResponseStream, uris: vscode.Uri[]): void {
  const s = stream as ProposedStream;
  if (typeof s.textEdit !== 'function') { return; }
  for (const uri of uris) { s.textEdit(uri, true); }
}

export function pushThinking(stream: vscode.ChatResponseStream, id: string, text: string): void {
  const s = stream as ProposedStream;
  if (typeof s.thinkingProgress === 'function') {
    s.thinkingProgress({ id, text });
  }
}

/** Diff card in the response. Falls back to anchors when the part is unavailable. */
export function pushDiffs(
  stream: vscode.ChatResponseStream,
  title: string,
  entries: Array<{ originalUri?: vscode.Uri; modifiedUri: vscode.Uri; added: number; removed: number }>,
): void {
  const Part = (vscode as any).ChatResponseMultiDiffPart;
  if (Part) {
    stream.push(new Part(entries.map(e => ({ ...e, goToFileUri: e.modifiedUri })), title, false));
    return;
  }
  for (const e of entries) { stream.anchor(e.modifiedUri); }
}

export interface ToolState {
  toolCallId: string;
  title: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | string;
  presentation?: 'hidden' | 'hiddenAfterComplete';
  /** Draw the row inside this subagent block (a runner's own subagent, see pushSubagent). */
  subagentId?: string;
}

/**
 * Render/update an agent protocol tool call as a native tool-invocation part. With
 * `subagentId` the call is grouped inside that subagent's block (see pushSubagent).
 */
export function pushToolCall(stream: vscode.ChatResponseStream, tool: ToolState, isUpdate: boolean, subagentId?: string): void {
  const Part = (vscode as any).ChatToolInvocationPart;
  if (!Part) {
    if (!isUpdate) { stream.progress(tool.title); }
    return;
  }
  const done = tool.status === 'completed' || tool.status === 'failed';
  // Ids are per agent session: keep a subagent's apart from the caller's
  const part = new Part(tool.title, subagentId ? `${subagentId}:${tool.toolCallId}` : tool.toolCallId);
  part.invocationMessage = tool.title;
  part.pastTenseMessage = tool.title;
  part.isConfirmed = true;
  part.isComplete = done;
  part.isError = tool.status === 'failed';
  part.enablePartialUpdate = isUpdate;
  if (tool.presentation) { part.presentation = tool.presentation; }
  if (subagentId) { part.subAgentInvocationId = subagentId; }
  stream.push(part);
}

export interface SubagentState {
  agentName: string;
  /** Short line shown on the block. */
  description: string;
  prompt: string;
  modelName?: string;
  /** The agent's report, once it finished. */
  result?: string;
  done: boolean;
  isError?: boolean;
}

/**
 * Whether VS Code asked the running request to yield (`ChatContext.yieldRequested`,
 * chatParticipantPrivate): the user sent another message, which VS Code will deliver as a
 * request of its own. False when the field is missing (stable VS Code, or a renamed field).
 */
export function isYieldRequested(ctx: unknown): boolean {
  try {
    return (ctx as { yieldRequested?: unknown } | undefined)?.yieldRequested === true;
  } catch {
    return false;
  }
}

/** Whether this VS Code can show subagent blocks (tool calls grouped under one collapsible entry). */
export function hasSubagentParts(): boolean {
  return !!(vscode as any).ChatToolInvocationPart && !!(vscode as any).ChatSubagentToolInvocationData;
}

/**
 * Render/update a hand-off as VS Code's native subagent block: the agent's
 * name, model, task and (when done) result, with its tool calls nested inside.
 */
export function pushSubagent(stream: vscode.ChatResponseStream, id: string, s: SubagentState, isUpdate: boolean): void {
  const Part = (vscode as any).ChatToolInvocationPart;
  const Data = (vscode as any).ChatSubagentToolInvocationData;
  const part = new Part('runSubagent', id);
  const message = `${s.agentName}: ${s.description}`;
  part.invocationMessage = message;
  part.pastTenseMessage = message;
  part.isConfirmed = true;
  part.isComplete = s.done;
  part.isError = !!s.isError;
  part.enablePartialUpdate = isUpdate;
  const data = new Data(s.description, s.agentName, s.prompt, s.result);
  if (s.modelName) { data.modelName = s.modelName; }
  part.toolSpecificData = data;
  stream.push(part);
}

export interface TodoEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | string;
}

/** Whether this VS Code draws todo lists (its own checklist widget, as Copilot's). */
export function hasTodoParts(): boolean {
  return !!(vscode as any).ChatToolInvocationPart && !!(vscode as any).ChatTodoStatus;
}

/**
 * Show an agent's plan (agent protocol `plan` update, e.g. Claude Code's todo list) as
 * VS Code's own checklist, updated in place under the same id as items are ticked off.
 */
export function pushTodoList(stream: vscode.ChatResponseStream, id: string, entries: TodoEntry[], isUpdate: boolean, subagentId?: string): void {
  const Part = (vscode as any).ChatToolInvocationPart;
  const Status = (vscode as any).ChatTodoStatus;
  const part = new Part('manage_todo_list', id);
  const done = entries.filter(e => e.status === 'completed').length;
  part.invocationMessage = `Plan: ${done} of ${entries.length} done`;
  part.pastTenseMessage = part.invocationMessage;
  part.isConfirmed = true;
  part.isComplete = true;
  part.enablePartialUpdate = isUpdate;
  part.toolSpecificData = {
    todoList: entries.map((e, i) => ({
      id: i + 1,
      title: e.content,
      status: e.status === 'completed' ? Status.Completed : e.status === 'in_progress' ? Status.InProgress : Status.NotStarted,
    })),
  };
  if (subagentId) { part.subAgentInvocationId = subagentId; }
  stream.push(part);
}

/**
 * `#` completions for the project's Knowledge Packs in a participant's input
 * (proposed `participantVariableProvider`). A picked pack arrives as a prompt
 * reference with id `relay.knowledge:<name>`. Does nothing where the proposal is missing.
 */
export function registerKnowledgeVariables(
  participant: vscode.ChatParticipant,
  listPacks: () => Array<{ name: string; title: string; description?: string }>,
): void {
  const Item = (vscode as any).ChatCompletionItem;
  const Level = (vscode as any).ChatVariableLevel;
  if (typeof Item !== 'function') { return; }
  try {
    (participant as any).participantVariableProvider = {
      triggerCharacters: ['#'],
      provider: {
        provideCompletionItems(query: string) {
          const q = (query ?? '').trim().toLowerCase();
          return listPacks()
            .filter(p => !q || p.name.toLowerCase().includes(q) || p.title.toLowerCase().includes(q) || (p.description ?? '').toLowerCase().includes(q))
            .map(p => {
              const item = new Item(`relay.knowledge:${p.name}`, p.name, [{ level: Level?.Full ?? 3, value: `#${p.name}`, description: p.title }]);
              item.fullName = p.title;
              item.detail = p.description || 'Knowledge Pack';
              item.icon = new vscode.ThemeIcon('book');
              item.insertText = p.name;
              return item;
            });
        },
      },
    };
  } catch { /* proposal unavailable */ }
}

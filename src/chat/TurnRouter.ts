import * as vscode from 'vscode';
import { actionRow } from './ActionRow';
import { EventEmitter } from 'node:events';
import { diffLines } from 'diff';
import type { RequestPermissionRequest, WriteTextFileRequest } from '@agentclientprotocol/sdk';

import { createFile, hasNativeEdits, pushTextEdits } from './proposed';
import { PERMISSION_TOOL, PermissionTool, PermissionInput, isApproval } from './PermissionTool';
import { isHousekeepingPath, type ChangeTracker } from '../changes/ChangeTracker';
import { diffRows } from '../changes/diffUtil';
import { pickOption } from '../handlers/PermissionHandler';
import { log } from '../utils/Logger';
import { traceEvent, traceFields, type TurnTrace } from '../trace/Trace';

export interface ActiveTurn {
  stream: vscode.ChatResponseStream;
  token: vscode.CancellationToken;
  /** Lets permission prompts render as native tool confirmations in this turn. */
  toolToken?: vscode.ChatParticipantToolToken;
  /** Whether this turn's chat session accepts native edits (textEdit/externalEdit). */
  native: boolean;
  /** Approve permission requests without asking (agent session "Auto-approve"). */
  autoApprove: boolean;
  /** Paths covered by an open externalEdit(); writes there go straight to disk. */
  externalPaths: Set<string>;
  /** Files a permission request named; their ChangeTracker snapshot must not outlive the turn unshown. */
  permissionPaths: Set<string>;
  /**
   * Files whose ChangeTracker entry this turn created before it knew how the edit would be
   * shown. One VS Code's chat shows natively is dropped again at the end of the turn: the
   * Changes tab holds only what VS Code cannot show (one Keep/Undo per edit, not two).
   */
  provisional: Set<string>;
  /** Per file: settles once VS Code has snapshotted it for an externalEdit (or gave up). */
  editStarts: Map<string, Promise<void>>;
  /** Last content written per path via textEdit, served to readTextFile until the turn ends. */
  written: Map<string, string>;
  pendingPermissions: Map<string, (optionId: string) => void>;
  /** The chat session this turn belongs to (hand-offs run their turns in it too). */
  sessionResource?: vscode.Uri;
  /** Files changed by agents this turn handed off to; already shown in their part of the turn. */
  delegatedPaths: Set<string>;
  /**
   * Of `delegatedPaths`, the files nothing showed in the hand-off's block (found only by its
   * workspace measure, or edited while the hand-off's chat could not show them): this turn's
   * end-of-turn diff shows them, or, in a hand-off without a snapshot, passes them to its caller.
   */
  unshownDelegatedPaths: Set<string>;
  /** A read-only agent's plan, kept from the exit-plan request Relay refused: the turn's answer if the runner then cancels it. */
  keptPlan?: string;
  /** The plan file Claude Code wrote this turn (`~/.claude/plans/*.md`): newer runners put the plan there, not in the exit-plan request. */
  planFile?: string;
  /** Relay refused this turn's exit-plan request (a read-only session). */
  exitPlanRefused?: boolean;
  /** Where the turn sits in the work (chat, hand-off, stage...) and its number: the run journal's envelope. */
  trace?: TurnTrace & { turn: number };
}

/**
 * Maps agent session ids to the chat turn currently streaming, so client-side
 * handlers (fs, permission) can reach the response stream of the active turn.
 */
export class TurnRouter {
  /**
   * `begin` (sessionId, trace) / `end` (sessionId) for each turn, `permission` (sessionId, title) while
   * a permission prompt waits and `permission-done` (sessionId) once answered.
   */
  readonly events = new EventEmitter();
  private turns = new Map<string, ActiveTurn>();
  private permCounter = 0;
  /** Sessions whose agent writes files through the client (fs/write_text_file). */
  private clientFsSessions = new Set<string>();
  /** Sessions whose next turn approves permission requests without asking. */
  private autoApproveNext = new Set<string>();

  constructor(
    private readonly tracker: ChangeTracker,
    private readonly permissionTool: PermissionTool,
  ) {}

  /**
   * Start routing a session to a chat turn. Native edits are used when enabled
   * (`relay.chat.nativeEdits`) and the chat session supports them: agent host
   * sessions (e.g. Copilot CLI in VS Code 1.140) reject extension edits.
   * The turn's trace is stored before `begin` is emitted, so listeners (the Dashboard's work
   * tree) read its parent link from the event: `begin` (sessionId, trace).
   */
  begin(
    sessionId: string,
    stream: vscode.ChatResponseStream,
    token: vscode.CancellationToken,
    toolToken?: vscode.ChatParticipantToolToken,
    sessionResource?: vscode.Uri,
    trace?: TurnTrace & { turn: number },
  ): ActiveTurn {
    const native = vscode.workspace.getConfiguration('relay').get<boolean>('chat.nativeEdits', true)
      && !sessionResource?.scheme.startsWith('agent-host');
    const turn: ActiveTurn = {
      stream, token, toolToken, native,
      autoApprove: this.autoApproveNext.delete(sessionId),
      externalPaths: new Set(),
      permissionPaths: new Set(),
      provisional: new Set(),
      editStarts: new Map(),
      written: new Map(),
      pendingPermissions: new Map(),
      sessionResource,
      delegatedPaths: new Set(),
      unshownDelegatedPaths: new Set(),
      trace: trace ? this.withParent(sessionId, stream, trace) : undefined,
    };
    this.turns.set(sessionId, turn);
    this.events.emit('begin', sessionId, turn.trace);
    return turn;
  }

  /**
   * A turn that writes into another running turn's stream works for that turn (a delegated
   * turn always renders in its caller's response). When its caller forgot to name itself as
   * the parent, the oldest such turn's session is taken, so the work still nests under the
   * agent that started it instead of showing as a process of its own.
   */
  private withParent(sessionId: string, stream: vscode.ChatResponseStream, trace: TurnTrace & { turn: number }): TurnTrace & { turn: number } {
    if (trace.parentSession) { return trace; }
    // (Map order is insertion order: the first match is the oldest turn on the stream)
    const caller = [...this.turns].find(([id, t]) => id !== sessionId && t.stream === stream)?.[0];
    if (!caller) { return trace; }
    log(`turn router: ${sessionId} named no parent; inferred ${caller} from the shared stream`);
    return { ...trace, parentSession: caller, parentInferred: true };
  }

  end(sessionId: string): void {
    this.cancelPermissions(sessionId);
    this.turns.delete(sessionId);
    this.events.emit('end', sessionId);
  }

  get(sessionId: string): ActiveTurn | undefined {
    return this.turns.get(sessionId);
  }

  /** Keep a read-only agent's plan for its running turn (capped: it becomes the turn's answer). */
  planResult(sessionId: string, text: string): void {
    const turn = this.turns.get(sessionId);
    if (turn) { turn.keptPlan = text.slice(0, 200_000); }
  }

  /** The plan file a turn's runner wrote (the last one wins). */
  notePlanFile(sessionId: string, filePath: string): void {
    const turn = this.turns.get(sessionId);
    if (turn) { turn.planFile = filePath; }
  }

  /** A turn's exit-plan request was refused: its plan file becomes the answer if the runner then cancels. */
  noteExitPlanRefused(sessionId: string): void {
    const turn = this.turns.get(sessionId);
    if (turn) { turn.exitPlanRefused = true; }
  }

  /** Resolve every pending permission prompt of a session as cancelled. */
  cancelPermissions(sessionId: string): void {
    const turn = this.turns.get(sessionId);
    for (const resolve of [...(turn?.pendingPermissions.values() ?? [])]) { resolve('cancelled'); }
  }

  /** Whether any turn is running (its pending changes may be half written). */
  busy(): boolean {
    return this.turns.size > 0;
  }

  /** Whether a turn of another session is running too (two chats, or a hand-off and its caller). */
  hasOtherTurns(sessionId: string): boolean {
    for (const id of this.turns.keys()) { if (id !== sessionId) { return true; } }
    return false;
  }

  /** Set the permission policy for the session's next turn (consumed by `begin`). */
  setAutoApproveNextTurn(sessionId: string, enabled: boolean): void {
    if (enabled) { this.autoApproveNext.add(sessionId); } else { this.autoApproveNext.delete(sessionId); }
  }

  usesClientFs(sessionId: string): boolean {
    return this.clientFsSessions.has(sessionId);
  }

  /** Content the agent wrote this turn that the editor buffer may not reflect yet. */
  recentlyWritten(sessionId: string, path: string): string | undefined {
    return this.turns.get(sessionId)?.written.get(path);
  }

  /**
   * Route an agent file write into the chat's native edit UI (per-hunk Keep/Undo).
   * Returns false when there is no active native turn or the API is unavailable.
   */
  async nativeWrite(params: WriteTextFileRequest): Promise<boolean> {
    this.clientFsSessions.add(params.sessionId);
    const turn = this.turns.get(params.sessionId);
    if (!turn || !turn.native || !hasNativeEdits(turn.stream)) { return false; }
    const uri = vscode.Uri.file(params.path);
    // (a runner's own files and hand-off worktrees are not the chat's edits: written as they are)
    if (turn.externalPaths.has(uri.fsPath) || isHousekeepingPath(uri.fsPath)) { return false; }

    // Edits are computed against the editor buffer, which textEdit applies to
    let oldText = '';
    let exists = true;
    try {
      oldText = (await vscode.workspace.openTextDocument(uri)).getText();
    } catch {
      exists = false;
    }
    if (!exists) { createFile(turn.stream, uri); }

    pushTextEdits(turn.stream, uri, minimalEdits(oldText, params.content));
    turn.written.set(uri.fsPath, params.content);
    log(`nativeWrite: ${params.path} (${exists ? 'edit' : 'new'})`);
    return true;
  }

  /**
   * Before any answer to a permission request, auto-approved ones included:
   * snapshot the files the agent is about to edit, and let VS Code finish
   * snapshotting them for their externalEdit. Agents write right after an
   * approval; an instant one (auto-approve, "allow in this session") would
   * otherwise let the write land first, and VS Code would see no change.
   */
  async prepareAnswer(params: RequestPermissionRequest, timeoutMs = 3000): Promise<void> {
    const turn = this.turns.get(params.sessionId);
    if (!turn) { return; }
    const paths = (params.toolCall?.locations ?? []).map(l => vscode.Uri.file(l.path).fsPath);
    log(`[edits] permission request ${params.toolCall?.toolCallId ?? '?'}: kind=${params.toolCall?.kind ?? '-'} status=${params.toolCall?.status ?? '-'} `
      + `locations=[${paths.join(', ')}] diffs=${(params.toolCall?.content ?? []).filter(c => c.type === 'diff').length}`);
    paths.forEach(p => turn.permissionPaths.add(p));
    // Before the answer: the agent writes right after it
    await Promise.all(paths.map(async p => {
      if (await this.tracker.captureBaseline(p, this.tracker.ownerOf(params.sessionId)).catch(() => false)) { turn.provisional.add(p); }
    }));
    const starts = paths.flatMap(p => turn.editStarts.get(p) ?? []);
    if (!starts.length) { return; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = await Promise.race([
      Promise.all(starts).then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
    clearTimeout(timer);
    log(`[edits] permission request ${params.toolCall?.toolCallId ?? '?'}: ${started ? 'VS Code has snapshotted the files' : `answered without VS Code's snapshot (${timeoutMs} ms)`}`);
  }

  /** Ask for permission inside the active turn. Resolves to undefined when no turn is active. */
  async requestPermission(params: RequestPermissionRequest): Promise<string | undefined> {
    const turn = this.turns.get(params.sessionId);
    if (!turn) { return undefined; }
    if (turn.autoApprove) {
      return this.askPermission(turn, params);
    }
    this.events.emit('permission', params.sessionId, params.toolCall?.title ?? 'Permission request');
    try {
      return await this.askPermission(turn, params);
    } finally {
      this.events.emit('permission-done', params.sessionId);
    }
  }

  private async askPermission(turn: ActiveTurn, params: RequestPermissionRequest): Promise<string> {
    const started = Date.now();
    const decided = (mechanism: string, optionId: string): string => {
      traceEvent('perm.decided', {
        ...traceFields(turn.trace), sessionId: params.sessionId, toolCallId: params.toolCall?.toolCallId,
        outcome: permissionOutcome(params, optionId), ms: Date.now() - started, mechanism,
      });
      return optionId;
    };
    if (turn.autoApprove) {
      log(`permission: auto-approved (${params.toolCall?.title ?? ''})`);
      return decided('chat-auto', pickOption(params.options, 'allow')?.optionId ?? 'cancelled');
    }
    if (turn.toolToken) {
      return decided('native-confirm', await this.confirmWithTool(turn, params));
    }

    const id = `perm-${++this.permCounter}`;
    turn.stream.markdown(`\n\n**${params.toolCall?.title || 'Permission request'}**\n\n`);
    actionRow(turn.stream, params.options.map(o => ({ title: o.name, command: 'relay.permission.answer', arguments: [id, o.optionId] })));
    return new Promise<string>(resolve => {
      turn.pendingPermissions.set(id, optionId => {
        turn.pendingPermissions.delete(id);
        // (only cancelPermissions answers 'cancelled': the turn was stopped or ended)
        resolve(decided(optionId === 'cancelled' ? 'turn-ended' : 'inline', optionId));
      });
    });
  }

  answerPermission(permId: string, optionId: string): void {
    for (const turn of this.turns.values()) {
      const resolve = turn.pendingPermissions.get(permId);
      if (resolve) { resolve(optionId); return; }
    }
  }

  /**
   * Native confirmation (Allow / Skip). VS Code's own "allow for session /
   * always" choices auto-approve later calls, so approval maps to allow_once.
   */
  private async confirmWithTool(turn: ActiveTurn, params: RequestPermissionRequest): Promise<string> {
    const tc = params.toolCall;
    const title = tc?.title || 'Allow agent action?';
    const input: PermissionInput = { action: title };
    const files = (tc?.locations ?? []).map(l => vscode.workspace.asRelativePath(l.path));
    if (files.length) { input.files = files; }
    const command = (tc?.rawInput as { command?: unknown } | undefined)?.command;
    if (typeof command === 'string') { input.command = command; }

    this.permissionTool.register(input, describeToolCall(params));
    try {
      const result = await vscode.lm.invokeTool(PERMISSION_TOOL, { input, toolInvocationToken: turn.toolToken }, turn.token);
      // "Skip" also resolves, with VS Code's own text instead of the tool's result
      if (!isApproval(result)) {
        log(`permission: skipped (${title})`);
        return pickOption(params.options, 'reject')?.optionId ?? 'cancelled';
      }
      log(`permission: allowed (${title})`);
      return pickOption(params.options, 'allow')?.optionId ?? 'cancelled';
    } catch (e: any) {
      log(`permission: not allowed (${title}): ${e?.message ?? e}`);
      if (turn.token.isCancellationRequested) { return 'cancelled'; }
      return pickOption(params.options, 'reject')?.optionId ?? 'cancelled';
    } finally {
      this.permissionTool.release(input);
    }
  }
}

/** A permission answer as the run journal records it: the chosen option's kind (`allow_once`, ...) or `cancelled`. */
export function permissionOutcome(params: RequestPermissionRequest, optionId: string | undefined): string {
  if (!optionId || optionId === 'cancelled') { return 'cancelled'; }
  return params.options.find(o => o.optionId === optionId)?.kind ?? 'selected';
}

/** Markdown body for a permission confirmation: diff preview, files or command. */
function describeToolCall(params: RequestPermissionRequest): string {
  const lines: string[] = [];
  const tc = params.toolCall;
  for (const c of tc?.content ?? []) {
    if (c.type === 'diff') {
      const rows = diffRows(c.oldText ?? '', c.newText, { context: false, max: 60 });
      lines.push('```diff\n' + rows.map(r => r.t + r.s).join('\n') + '\n```');
    } else if (c.type === 'content' && c.content.type === 'text') {
      lines.push(c.content.text);
    }
  }
  if (!lines.length) {
    for (const l of tc?.locations ?? []) { lines.push(`\`${l.path}\``); }
  }
  const command = (tc?.rawInput as { command?: unknown } | undefined)?.command;
  if (!lines.length && command) {
    lines.push('```sh\n' + String(command) + '\n```');
  }
  return lines.join('\n\n') || 'The agent wants to run this action.';
}

/** Line-level edits so unchanged regions don't show up as one giant hunk. */
function minimalEdits(oldText: string, newText: string): vscode.TextEdit[] {
  const edits: vscode.TextEdit[] = [];
  let line = 0;
  const parts = diffLines(oldText, newText);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const count = p.count ?? 0;
    if (p.removed) {
      const next = parts[i + 1];
      const range = new vscode.Range(line, 0, line + count, 0);
      if (next?.added) {
        edits.push(vscode.TextEdit.replace(range, next.value));
        i++;
      } else {
        edits.push(vscode.TextEdit.delete(range));
      }
      line += count;
    } else if (p.added) {
      edits.push(vscode.TextEdit.insert(new vscode.Position(line, 0), p.value));
    } else {
      line += count;
    }
  }
  return edits;
}

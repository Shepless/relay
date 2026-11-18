import * as vscode from 'vscode';
import { actionRow } from './ActionRow';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

import type { SessionManager } from '../core/SessionManager';
import type { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';
import type { TurnRouter, ActiveTurn } from './TurnRouter';
import { isHousekeepingPath, type ChangeTracker } from '../changes/ChangeTracker';
import { BaselineContentProvider } from '../changes/ChangesView';
import { contentBeforeDiffs, countLineChanges } from '../changes/diffUtil';
import { TurnFileChange, WorkspaceSnapshot, WorkspaceSnapshots } from '../changes/WorkspaceSnapshot';
import { reconcilePendingChanges } from '../changes/ChangeReconciler';
import { PickedSkill, promptWithSkills, SkillInstructions, SkillSelection } from './SkillSelection';
import { readSkillBody } from './SkillLibrary';
import { resolvePromptAttachments } from './Attachments';
import { deleteAsAgentEdit, hasNativeEdits, hasSubagentParts, hasTodoParts, markEdited, pushDiffs, pushSubagent, pushThinking, pushTodoList, pushToolCall, trackExternalEdit } from './proposed';
import { getAgentConfigs } from '../config/AgentConfig';
import { agentOfName } from '../config/AgentNames';
import { TurnActivity } from './TurnActivity';
import { ReplayedEditUndo } from './ReplayedEditUndo';
import { fingerprint, log, logError } from '../utils/Logger';
import { shownName } from '../config/AgentNames';
import { NATIVE_SUBAGENT_TOOLS, RELAY_TOOL, SILENT_RELAY_TOOL } from '../protocol/ToolNames';
import { textStats, traceEvent, traceFields, type TurnTrace } from '../trace/Trace';

import type {
  SessionNotification, SessionUpdate, ToolCallContent, ToolCallLocation, ToolKind,
} from '@agentclientprotocol/sdk';

export const PARTICIPANT_ID = 'relay.agent';

const EDIT_KINDS = new Set<ToolKind>(['edit', 'delete', 'move']);

/** The fields shared by `tool_call` and `tool_call_update` that edit tracking needs. */
interface ToolCallInfo {
  toolCallId: string;
  kind?: ToolKind | null;
  status?: string | null;
  content?: ToolCallContent[] | null;
  locations?: ToolCallLocation[] | null;
}

/** Per-turn bookkeeping shared by the update renderer. */
interface TurnState {
  turn: ActiveTurn;
  sessionId: string;
  /** Per tool call: settles when the call ends, which ends its externalEdit callbacks. */
  externals: Map<string, { ended: Promise<void>; end: () => void }>;
  /**
   * Per tool call: the files each externalEdit covers, whether the session
   * accepted it (native Keep/Undo) and their content when VS Code snapshotted them.
   */
  externalResults: Map<string, Array<{ paths: string[]; accepted: Promise<boolean>; atStart: Map<string, string | null> }>>;
  kinds: Map<string, ToolKind>;
  /** Files each edit tool call touches; snapshotted before and compared after. */
  editPaths: Map<string, Set<string>>;
  /**
   * Edit tool calls that were already running when first reported: the agent
   * writes without waiting for the client (Codex), so VS Code cannot look at
   * the files first. Their files are shown at the end of the turn, from their
   * pre-turn content.
   */
  writesFirst: Set<string>;
  /** Every file an edit tool call reported this turn (already shown, natively or as a card). */
  reportedPaths: Set<string>;
  /** Files shown in VS Code's own chat editing session this turn (its Keep/Undo, not Relay's). */
  nativePaths: Set<string>;
  /** Files shown with a Relay diff card this turn (Keep/Undo backed by ChangeTracker). */
  cardPaths: Set<string>;
  /** Files of the turn's edit tool calls that completed (a hand-off's own changes: it takes no snapshot). */
  touchedPaths: Set<string>;
  /** Latest diff blocks of each edit tool call that did not fail, in the order the calls started. */
  diffs: Map<string, ToolCallContent[]>;
  /** Files saved in the editor during the turn. */
  savedByUser: Set<string>;
  work: Promise<unknown>[];
  thoughtN: number;
  /** The last update was a thought chunk: the next one continues the same thinking part. */
  thinking?: boolean;
  /** Elapsed time on running tool calls and agent silences. */
  activity: TurnActivity;
  /** The agent's messages this turn. */
  text: string;
  /** Its messages since the last tool call: the final message (a hand-off's report). */
  lastText: string;
  /** Tool calls not shown (Claude Code's plan-file writes and exit-plan requests: housekeeping). */
  hiddenTools?: Set<string>;
  /** Set when the turn runs as a hand-off: tool calls nest in that subagent block, text is collected. */
  subagentId?: string;
  /**
   * The agent has finished: what is shown now comes after its reply. Diff cards are then
   * drawn as markdown (see reportEdits), or VS Code folds the reply into "Completed N steps".
   */
  ending?: boolean;
  /** The runner's own subagents started this turn (Claude Code's Agent tool), by their tool call id. */
  nativeBlocks: Map<string, NativeBlock>;
  /** The runner the agent runs on (Claude Code, ...), named on its own subagents' blocks. */
  runner: string;
  /** This turn's plan checklist: its id and whether it was drawn yet. */
  planId: number;
  planShown: boolean;
  /** Tool calls the runner started this turn (counted for the run journal's `turn.end`). */
  toolCount: number;
}

let planCounter = 0;

/** A subagent the runner started itself, shown as a block like a hand-off. */
interface NativeBlock {
  blockId: string;
  name: string;
  description: string;
  prompt: string;
  model?: string;
  /** Its messages: the block's result. */
  text: string;
  /** Drawn yet. VS Code keeps a block's first title, so it waits for the name and task. */
  shown: boolean;
}

/** Claude Code's tools that start its own subagents. */

/** claude-agent-acp's `_meta.claudeCode` on an update: the tool's name and, for a subagent's own updates, the call that started it. */
function claudeMeta(u: { _meta?: unknown }): { toolName?: string; parentToolUseId?: string } | undefined {
  return (u._meta as { claudeCode?: { toolName?: string; parentToolUseId?: string } } | undefined)?.claudeCode;
}

/** Relay's own tools (hand-offs, questions): drawn as blocks or carousels, never as tool rows. */
export { RELAY_TOOL } from '../protocol/ToolNames';

/** What a turn produced, in `ChatResult.metadata.outcome` (read by hand-offs). */
export interface TurnOutcome {
  /** The agent's final message (after its last tool call; all its text when it made none). */
  text: string;
  /** Set when the prompt failed. */
  error?: string;
  /** Files the turn changed, as shown in the chat. */
  changedFiles: string[];
  /** The runner's ACP stop reason (`end_turn`, `cancelled`, `refusal`, ...), when the prompt got a response. */
  stopReason?: string;
  /**
   * The text after the turn's last visible tool row: what the chat still shows once VS Code
   * folds the steps (empty when the agent wrote nothing after its last tool call).
   */
  afterToolsText?: string;
  /** Tool calls the runner started this turn. */
  toolCount?: number;
  /**
   * A hand-off's turn: of `changedFiles`, those nothing showed in its block (a shell edit, an
   * edit written while it was reported). Its caller's end-of-turn diff shows them.
   */
  unshownFiles?: string[];
}

export interface TurnOptions {
  /** Run as a hand-off inside this subagent block (see pushSubagent). */
  subagentId?: string;
  /**
   * Written just before the turn's end-of-turn edit rows: what follows the agent's reply
   * (the team summary, proposal cards). There it stays next to the reply, which VS Code then
   * keeps in view instead of folding it into "Completed N steps". Awaited (it may check
   * the turn's changes); it must write markdown only, for the same reason.
   */
  beforeEdits?: (stream: vscode.ChatResponseStream, turn: { changedFiles: string[] }) => void | Promise<void>;
  /** Where this turn sits in the work (its chat, caller, workflow stage...): the run journal's envelope. */
  trace?: TurnTrace;
}

/** Run a chat request against a given agent session. */
export type ChatTurnRunner = (
  sessionId: string | null,
  request: vscode.ChatRequest,
  stream: vscode.ChatResponseStream,
  token: vscode.CancellationToken,
  options?: TurnOptions,
) => Promise<vscode.ChatResult>;

export interface ChatParticipantHandle {
  /** Run a request against a specific session (agent protocol chat sessions bind one per chat). */
  runTurn: ChatTurnRunner;
  handler: vscode.ChatRequestHandler;
  /** Number of chat requests handled; read by UI tests. */
  requestCount(): number;
  /** Number of chat requests finished, edits reported included; read by UI tests. */
  requestsDone(): number;
}

/**
 * Chat participant that drives the active agent session from VS Code's native
 * Chat view.
 *
 * File edits: where the chat session supports native edits, they are tracked
 * by VS Code ("files changed" bar, inline Keep/Undo). Otherwise each edited
 * file is snapshotted before the agent edits it and compared afterwards, and
 * the response shows a diff card with Keep/Undo backed by ChangeTracker.
 */
export function registerChatParticipant(
  context: vscode.ExtensionContext,
  sessionManager: SessionManager,
  sessionUpdateHandler: SessionUpdateHandler,
  router: TurnRouter,
  tracker: ChangeTracker,
  skills: SkillSelection,
): ChatParticipantHandle {
  let requestCount = 0, requestsDone = 0;
  const snapshots = new WorkspaceSnapshots(context.globalStorageUri.fsPath);
  const replayedUndo = new ReplayedEditUndo();
  context.subscriptions.push(replayedUndo);
  /**
   * Pasted images and files with no file of their own are saved here (mode 0600) so a
   * hand-off's agent can open them too; removed when the extension stops.
   */
  const attachmentDir = nodePath.join(os.tmpdir(), `relay-attachments-${process.pid}-${randomBytes(4).toString('hex')}`);
  context.subscriptions.push({ dispose: () => rmSync(attachmentDir, { recursive: true, force: true }) });

  const handler: vscode.ChatRequestHandler = (request, _ctx, stream, token) =>
    runTurn(sessionManager.getActiveSessionId(), request, stream, token);

  const runTurn: ChatTurnRunner = async (sessionId, request, stream, token, options = {}) => {
    if (!sessionId) {
      stream.markdown('No agent is connected.\n\n');
      stream.button({ title: 'Connect to Agent', command: 'relay.connectAgent' });
      return {};
    }

    requestCount++;
    const sessionResource = (request as { sessionResource?: vscode.Uri }).sessionResource;
    // (the trace goes in with begin: its listeners nest the turn under its parent)
    const turn = router.begin(sessionId, stream, token, request.toolInvocationToken, sessionResource,
      { kind: options.subagentId ? 'handoff' : 'chat', ...options.trace, turn: requestCount });
    log(`chat request: sessionResource=${sessionResource?.toString() ?? 'n/a'} native=${turn.native}`);
    const turnStarted = Date.now();

    const session = sessionManager.getSession(sessionId);
    const state: TurnState = {
      turn, sessionId,
      externals: new Map(), externalResults: new Map(), kinds: new Map(), editPaths: new Map(), reportedPaths: new Set(), nativePaths: new Set(), cardPaths: new Set(), touchedPaths: new Set(), diffs: new Map(), writesFirst: new Set(), savedByUser: new Set(), work: [], thoughtN: 0, text: '', lastText: '', subagentId: options.subagentId,
      nativeBlocks: new Map(), planId: ++planCounter, planShown: false, toolCount: 0,
      runner: getAgentConfigs()[session?.agentName ?? '']?.definition?.agent ?? session?.agentDisplayName ?? session?.agentName ?? 'agent',
      // Rows name the Relay agent ("Reviewer", "Reviewer #2"), not its runner ("Antigravity ACP Server")
      activity: new TurnActivity(agentLabel(session?.agentName, session?.agentDisplayName), (tool, isUpdate) => pushToolCall(stream, tool, isUpdate, tool.subagentId ?? options.subagentId), Date.now, true, !options.subagentId),
    };

    const listener = (n: SessionNotification) => {
      if (n.sessionId !== sessionId) { return; }
      try {
        state.activity.touch();
        renderUpdate(n.update, state, router, tracker);
      } catch (e) {
        logError('chat participant: render failed', e);
      }
    };
    sessionUpdateHandler.addListener(listener);
    const prompted = textStats(request.prompt);
    traceEvent('turn.start', {
      ...traceFields(turn.trace), sessionId, agent: session?.agentName, runner: state.runner,
      promptChars: prompted.chars, promptHash: prompted.hash, native: turn.native, autoApprove: turn.autoApprove,
    });
    const cancelSub = token.onCancellationRequested(() => {
      traceEvent('turn.cancel', { ...traceFields(turn.trace), sessionId, ms: Date.now() - turnStarted });
      void sessionManager.cancelTurn(sessionId).catch(e => logError('cancel failed', e));
      router.cancelPermissions(sessionId);
    });

    // Edits made outside edit tool calls (shell commands, the agent's own patch
    // tooling) are found by comparing the git working tree after the turn.
    // Only inside a workspace folder: snapshotting a home directory or "/" takes minutes.
    const cwd = session?.cwd;
    const inWorkspace = !!cwd && !!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(cwd));
    // A hand-off's turn runs inside its caller's, whose snapshot shows its edits: none of its own
    const snapshot = !options.subagentId && inWorkspace ? await snapshots.take(cwd) : undefined;
    // ...but a writable hand-off measures what it changed, for its result ("Files changed") and the
    // team summary: shell edits reach no edit tool call. (Not in a hand-off worktree: its diff is
    // measured when the worktree is finished. Not for a read-only agent: it changes nothing.)
    const def = getAgentConfigs()[session?.agentName ?? '']?.definition ?? getAgentConfigs()[agentOfName(session?.agentName ?? '')]?.definition;
    const handoffSnapshot = options.subagentId && inWorkspace && !def?.readOnly && !isHousekeepingPath(cwd)
      ? await snapshots.take(cwd).catch(e => { logError('hand-off snapshot failed', e); return undefined; }) : undefined;
    log(`[edits] turn ${requestCount} start: agent=${session?.agentName ?? '?'} native=${turn.native} nativeEdits=${hasNativeEdits(stream)} `
      + `clientFs=${router.usesClientFs(sessionId)} snapshot=${snapshot ? 'yes' : 'no'} cwd=${cwd ?? '?'}`);
    // Files saved in the editor meanwhile were changed by the user, not the agent
    const savedSub = vscode.workspace.onDidSaveTextDocument(d => {
      // VS Code saves files itself when an externalEdit starts tracking them
      if (turn.externalPaths.has(d.uri.fsPath)) { return; }
      log(`[edits] saved in the editor during the turn: ${d.uri.fsPath}`);
      state.savedByUser.add(d.uri.fsPath);
    });

    let error: string | undefined;
    let errorClass: string | undefined;
    let stopReason: string | undefined;
    try {
      // Slash commands picked in the chat input go to the agent as typed (`/compact ...`),
      // together with the skills picked in the toolbar for this prompt
      const picked = session?.agentName ? skills.take(session.agentName) : [];
      const commands = [
        ...(request.command ? [request.command] : []),
        ...picked.filter(s => !s.path && s.name !== request.command).map(s => s.name),
      ];
      const instructions = await readInstructions(picked, stream);
      // The skill instructions stay out of the session title
      sessionManager.recordFirstPrompt(sessionId, promptWithSkills(request.prompt, commands));
      // Stopped while it was still connecting or getting ready: never sent (a cancel before the
      // prompt reaches the agent finds nothing to cancel, and the turn would run anyway)
      if (token.isCancellationRequested) {
        log(`[edits] turn ${requestCount}: stopped before the prompt was sent`);
      } else {
        // (`references` read through the prototype: Relay's wrapped requests inherit the user's)
        const attached = await resolvePromptAttachments(request.references ?? [], { tempDir: attachmentDir });
        if (attached.blocks.length || attached.textNote) {
          log(`[attachments] turn ${requestCount}: ${attached.blocks.length} block(s) [${attached.blocks.map(b => b.type).join(', ')}], saved ${attached.savedTempFiles.length}`);
        }
        const res = await sessionManager.sendPrompt(sessionId, promptWithSkills(request.prompt, commands, instructions), { blocks: attached.blocks, note: attached.textNote });
        sessionManager.touchHistory(sessionId);
        stopReason = res.stopReason;
        // A read-only agent answered with a plan and was cancelled when Relay refused to leave
        // plan mode: the plan is its answer (not when you stopped the turn)
        // (delivered as the agent's message: shown, kept in the transcript, and the turn's result)
        // (newer Claude Code writes the plan to ~/.claude/plans/<slug>.md and sends an empty exit-plan request)
        const rescued = res.stopReason === 'cancelled' && !token.isCancellationRequested ? await rescuedPlan(turn, state.lastText) : undefined;
        if (rescued) {
          sessionUpdateHandler.handleUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `\n\n${rescued}` } } });
          stopReason = 'end_turn';
        }
        if (res.stopReason === 'refusal') { stream.markdown('\n\n_The agent refused this request._'); }
      }
    } catch (e: any) {
      logError('chat participant: prompt failed', e);
      error = errorText(e);
      errorClass = e instanceof Error ? e.name : typeof e;
      stream.markdown(`\n\n**Error:** ${error}`);
    } finally {
      state.activity.dispose();
      // (a hand-off's edits sit inside its block, before its caller's reply: cards as usual)
      state.ending = !options.subagentId;
      for (const external of state.externals.values()) { external.end(); }
      // Report edits of tool calls that never reached completed/failed
      for (const id of [...state.editPaths.keys()]) { finishToolEdits(id, state, tracker); }
      // externalEdit must settle before the response completes
      await Promise.allSettled([...state.work, ...[...state.externalResults.values()].flat().map(b => b.accepted)]);
      savedSub.dispose();
      // (the files shown so far: edits nobody announced are only found after it)
      const shownSoFar = [...new Set([...state.reportedPaths, ...state.touchedPaths])];
      try { await options.beforeEdits?.(stream, { changedFiles: shownSoFar }); } catch (e) { logError('before-edits writer failed', e); }
      await reportUntrackedEdits(snapshot, state, tracker, replayedUndo, router.hasOtherTurns(sessionId)).catch(e => logError('workspace diff failed', e));
      // One Keep/Undo per edit: what VS Code's chat shows natively leaves Relay's Changes tab
      const concurrent = router.hasOtherTurns(sessionId);
      await dropProvisional(state, tracker, concurrent).catch(e => logError('dropping native edits from the Changes tab failed', e));
      // Files a permission request named but the agent left unchanged (rejected, or never written)
      const unchanged = new Set([...turn.permissionPaths, ...provisionalOf(state, tracker, concurrent)]);
      await tracker.prune(p => unchanged.has(p)).catch(e => logError('prune failed', e));
      // Earlier turns' pending changes this turn committed (or put back): no longer pending. Not
      // while another turn runs: its entries can equal their baseline for a moment, before its write
      if (!options.subagentId && !concurrent) {
        await reconcilePendingChanges(tracker, { read: readDisk, readDisk }, { turnStart: snapshot?.repoAtStart })
          .then(gone => { if (gone.length) { log(`[edits] committed or reverted, no longer pending: ${gone.join(', ')}`); } })
          .catch(e => logError('reconciling pending changes failed', e));
      }
      // What is still provisional was shown nowhere: a card, so no edit vanishes
      await showLeftoverProvisional(state, tracker, concurrent).catch(e => logError('showing leftover edits failed', e));
      log(`[edits] turn ${requestCount} end: shown during the turn=${[...state.reportedPaths].join(', ') || 'none'} `
        + `ChangeTracker entries=${tracker.list().map(([p]) => p).join(', ') || 'none'}`);
      sessionUpdateHandler.removeListener(listener);
      cancelSub.dispose();
      router.end(sessionId);
      requestsDone++;
    }
    // A hand-off's changes: what it showed, and the files its edit tools wrote (an agent that
    // writes files itself shows nothing until its caller's turn ends)
    const changed = options.subagentId ? new Set([...state.reportedPaths, ...state.touchedPaths]) : state.reportedPaths;
    let unshownFiles: string[] | undefined;
    if (options.subagentId) {
      // (its own hand-offs' files count as shown when they showed them, and are passed on when not)
      turn.unshownDelegatedPaths.forEach(p => changed.add(p));
      if (handoffSnapshot) {
        const measured = await handoffSnapshot.changes().catch(e => { logError('hand-off diff failed', e); return []; });
        for (const c of measured) {
          const p = vscode.Uri.file(c.path).fsPath;
          if (!isHousekeepingPath(p)) { changed.add(p); }
        }
        log(`[edits] hand-off ${requestCount}: measured changes=${measured.map(c => c.path).join(', ') || 'none'}`);
      }
      // Shown in this block: natively or on a card, written through the client, or by a hand-off of its own
      const shownInChild = (p: string) => state.reportedPaths.has(p) || turn.written.has(p)
        || (turn.delegatedPaths.has(p) && !turn.unshownDelegatedPaths.has(p));
      unshownFiles = [...changed].filter(p => !isHousekeepingPath(p) && !shownInChild(p));
      if (unshownFiles.length) { log(`[edits] hand-off ${requestCount}: not shown in its block, left to its caller: ${unshownFiles.join(', ')}`); }
    }
    const outcome: TurnOutcome = {
      text: state.lastText.trim() || state.text.trim(), error, changedFiles: [...changed], stopReason,
      afterToolsText: state.lastText.trim(), toolCount: state.toolCount, ...(unshownFiles ? { unshownFiles } : {}),
    };
    const reply = textStats(outcome.text);
    traceEvent('turn.end', {
      ...traceFields(turn.trace), sessionId, ms: Date.now() - turnStarted, stopReason: stopReason ?? null,
      replyChars: reply.chars, replyHash: reply.hash, toolCount: state.toolCount, changedFilesCount: outcome.changedFiles.length,
      errorClass: errorClass ?? null,
    });
    return { metadata: { outcome } };
  };

  const participant = vscode.chat.createChatParticipant(PARTICIPANT_ID, handler);
  participant.iconPath = vscode.Uri.joinPath(context.extensionUri, 'resources', 'icon.png');

  context.subscriptions.push(
    participant,
    vscode.commands.registerCommand('relay.permission.answer', (permId: string, optionId: string) => {
      router.answerPermission(permId, optionId);
    }),
  );
  return { handler, runTurn, requestCount: () => requestCount, requestsDone: () => requestsDone };
}

/** Instructions of the picked markdown skills; a missing file is reported and skipped. */
async function readInstructions(picked: PickedSkill[], stream: vscode.ChatResponseStream): Promise<SkillInstructions[]> {
  const read = await Promise.all(picked.filter(s => s.path).map(skill => readSkillBody(skill.path!).then(
    body => ({ name: skill.name, body }),
    e => {
      logError(`skill ${skill.path} could not be read`, e);
      stream.markdown(`_Skill **${skill.name}** was skipped: ${skill.path} could not be read._\n\n`);
      return undefined;
    },
  )));
  return read.filter(s => s !== undefined);
}


/** A plan file Claude Code writes in plan mode (`~/.claude/plans/*.md`). */
export function isClaudePlanFile(filePath: string, home = os.homedir()): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/');
  const dir = `${norm(home).replace(/\/$/, '')}/.claude/plans/`;
  const p = norm(filePath);
  return p.startsWith(dir) && /\.md$/i.test(p) && !p.slice(dir.length).includes('/');
}

/**
 * A read-only turn's answer when the runner was cancelled after Relay refused its exit-plan
 * request: the plan it sent, else the plan file it wrote. Undefined when there is none, or
 * when the chat already shows it.
 */
export async function rescuedPlan(turn: Pick<ActiveTurn, 'keptPlan' | 'exitPlanRefused' | 'planFile'>, shownText: string): Promise<string | undefined> {
  let rescued = turn.keptPlan;
  if (!rescued && turn.exitPlanRefused && turn.planFile) { rescued = await fs.readFile(turn.planFile, 'utf8').catch(() => undefined); }
  const text = rescued?.trim();
  return text && !shownText.includes(text.slice(0, 80)) ? text : undefined;
}
function renderUpdate(u: SessionUpdate, st: TurnState, router: TurnRouter, tracker: ChangeTracker): void {
  const { stream } = st.turn;
  if (u.sessionUpdate !== 'agent_thought_chunk') { st.thinking = false; }
  switch (u.sessionUpdate) {
    case 'agent_message_chunk':
      if (u.content.type !== 'text') { break; }
      // A runner's own subagent's text becomes its block's result
      const ownBlock = claudeMeta(u)?.parentToolUseId ? st.nativeBlocks.get(claudeMeta(u)!.parentToolUseId!) : undefined;
      if (ownBlock) { ownBlock.text += u.content.text; break; }
      // A hand-off's text becomes its block's result instead
      // (tool rows not drawn yet go above the text first: a row drawn after it would fold it)
      if (!st.subagentId) { st.activity.flushUnshown(); stream.markdown(u.content.text); }
      st.text += u.content.text;
      st.lastText += u.content.text;
      break;
    case 'agent_thought_chunk':
      // One thinking part per run of thought chunks (not one per chunk)
      if (u.content.type === 'text' && !st.subagentId) {
        if (!st.thinking) { st.thoughtN++; }
        pushThinking(stream, `thought-${st.thoughtN}`, u.content.text);
      }
      st.thinking = true;
      break;
    case 'tool_call':
    case 'tool_call_update': {
      const isUpdate = u.sessionUpdate === 'tool_call_update';
      if (!isUpdate) { st.toolCount++; }
      const status = u.status ?? (isUpdate ? 'in_progress' : 'pending');
      const cc = claudeMeta(u);
      // The runner's own subagent (Claude Code's Agent tool): its own block, like a hand-off.
      // (Inside a hand-off it stays a row of the hand-off's block: blocks don't nest.)
      if (!st.subagentId && hasSubagentParts() && !cc?.parentToolUseId
        && (NATIVE_SUBAGENT_TOOLS.has(cc?.toolName ?? '') || st.nativeBlocks.has(u.toolCallId))) {
        st.activity.tool(u.toolCallId, u.title, status, isUpdate, true);
        renderNativeBlock(u, status, st);
        break;
      }
      // Claude Code's plan file (~/.claude/plans/*.md) and its exit-plan request: remembered for the
      // turn (a read-only agent's answer may be in that file), never shown as an edit or a dead "Approve Plan" row
      const planFiles = [...(u.locations ?? []).map(l => l.path), ...(u.content ?? []).flatMap(c => (c.type === 'diff' ? [c.path] : []))].filter(p => isClaudePlanFile(p));
      planFiles.forEach(p => router.notePlanFile(st.sessionId, p));
      if (planFiles.length || cc?.toolName === 'ExitPlanMode' || st.hiddenTools?.has(u.toolCallId)) {
        (st.hiddenTools ??= new Set()).add(u.toolCallId);
        if (!st.activity.has(u.toolCallId)) { break; }
      }
      // Relay's own tools draw no tool row. Only the silent ones (no block, no carousel) fold
      // nothing; a hand-off's block or a question carousel folds the text before it like a tool row
      const hiddenTool = RELAY_TOOL.test(u.title ?? '') || RELAY_TOOL.test(cc?.toolName ?? '');
      const silentTool = SILENT_RELAY_TOOL.test(u.title ?? '') || SILENT_RELAY_TOOL.test(cc?.toolName ?? '');
      if (!cc?.parentToolUseId && !isUpdate && !silentTool) { st.lastText = ''; }
      const parentBlock = cc?.parentToolUseId ? st.nativeBlocks.get(cc.parentToolUseId) : undefined;
      // A step needs its block drawn first, to nest in it
      if (parentBlock && !parentBlock.shown) { drawNativeBlock(parentBlock, 'in_progress', st, ''); }
      const inBlock = parentBlock?.blockId;
      // The hand-off's subagent block stands for the caller's `handoff` call
      st.activity.tool(u.toolCallId, u.title, status, isUpdate, hiddenTool, inBlock);
      if (u.kind) { st.kinds.set(u.toolCallId, u.kind); }
      if (!isUpdate && status !== 'pending') { st.writesFirst.add(u.toolCallId); }
      if (u.content?.some(c => c.type === 'diff' && !isHousekeepingPath(c.path))) { st.diffs.set(u.toolCallId, u.content); }
      // Paths often arrive only in later updates (Claude sends empty locations first)
      const tool: ToolCallInfo = { ...u, kind: u.kind ?? st.kinds.get(u.toolCallId) };
      if (tool.kind && EDIT_KINDS.has(tool.kind)) {
        const diffs = (u.content ?? []).flatMap(c => c.type === 'diff'
          ? [`${c.path} (${String(c._meta?.kind ?? '-')}, old=${c.oldText?.length ?? '-'}c, new=${c.newText?.length ?? '-'}c)`] : []);
        log(`[edits] ${u.sessionUpdate} ${u.toolCallId}: kind=${tool.kind} status=${status} writesFirst=${st.writesFirst.has(u.toolCallId)} `
          + `diffs=[${diffs.join('; ')}] locations=[${(u.locations ?? []).map(l => l.path).join(', ')}]`);
      }
      trackToolEdits(tool, st, router, tracker);
      if (status === 'completed' || status === 'failed') {
        st.externals.get(u.toolCallId)?.end();
        st.externals.delete(u.toolCallId);
        if (status === 'failed') { st.diffs.delete(u.toolCallId); }
        if (status === 'completed') { st.editPaths.get(u.toolCallId)?.forEach(p => st.touchedPaths.add(p)); }
        finishToolEdits(u.toolCallId, st, tracker);
      }
      break;
    }
    case 'plan': {
      if (!u.entries.length) { break; }
      // VS Code's own checklist, one per turn, updated in place (in a hand-off's block for a hand-off)
      if (hasTodoParts()) {
        pushTodoList(stream, `plan-${st.sessionId}-${st.planId}`, u.entries, st.planShown, st.subagentId);
        st.planShown = true;
      } else if (!st.subagentId) {
        stream.markdown(`\n\n${u.entries.map(e => `- [${e.status === 'completed' ? 'x' : ' '}] ${e.content}`).join('\n')}\n\n`);
      }
      break;
    }
  }
}

/** Draw / update the block of a subagent the runner started itself. */
function renderNativeBlock(u: { toolCallId: string; rawInput?: unknown; content?: ToolCallContent[] | null }, status: string, st: TurnState): void {
  const raw = (u.rawInput ?? {}) as { subagent_type?: string; description?: string; prompt?: string; model?: string };
  let b = st.nativeBlocks.get(u.toolCallId);
  if (!b) {
    b = { blockId: `native-${u.toolCallId}`, name: 'Subagent', description: '', prompt: '', text: '', shown: false };
    st.nativeBlocks.set(u.toolCallId, b);
  }
  if (raw.subagent_type) { b.name = raw.subagent_type; }
  if (raw.description) { b.description = raw.description; }
  if (raw.prompt) { b.prompt = raw.prompt; }
  if (raw.model) { b.model = raw.model; }
  const done = status === 'completed' || status === 'failed';
  // Its name and task come in a later update than the call: draw once they are known
  if (!b.shown && !raw.subagent_type && !done) { return; }
  const reported = (u.content ?? []).flatMap(c => (c.type === 'content' && c.content.type === 'text' ? [c.content.text] : [])).join('\n').trim();
  drawNativeBlock(b, status, st, reported);
}

function drawNativeBlock(b: NativeBlock, status: string, st: TurnState, reported: string): void {
  const done = status === 'completed' || status === 'failed';
  pushSubagent(st.turn.stream, b.blockId, {
    agentName: b.name,
    description: b.description || b.name,
    prompt: b.prompt,
    modelName: [`${st.runner}'s own`, b.model].filter(Boolean).join(' · '),
    result: done ? (b.text.trim() || reported || (status === 'failed' ? 'Failed' : 'Done')) : undefined,
    done,
    isError: status === 'failed',
  }, b.shown);
  b.shown = true;
}

function editPathsOf(tool: ToolCallInfo): string[] {
  const paths = new Set<string>();
  for (const c of tool.content ?? []) { if (c.type === 'diff') { paths.add(c.path); } }
  for (const l of tool.locations ?? []) { paths.add(l.path); }
  return [...paths].map(p => vscode.Uri.file(p).fsPath);
}

/**
 * While an edit tool call is pending/in progress: snapshot each newly known
 * file (before the agent writes it) and, for native sessions, wrap the call in
 * externalEdit so VS Code tracks the disk change with native Keep/Undo.
 */
function trackToolEdits(tool: ToolCallInfo, st: TurnState, router: TurnRouter, tracker: ChangeTracker): void {
  if (!tool.kind || !EDIT_KINDS.has(tool.kind)) { return; }
  // A runner's own files (plan files in ~/.claude) and hand-off worktrees are not the chat's
  // edits: an externalEdit on them would show in the chat, or show an empty edit block
  const paths = editPathsOf(tool).filter(p => !isHousekeepingPath(p));
  if (!paths.length) { return; }

  // Tracking a file after the agent wrote it would show no change: VS Code
  // diffs from a file's content when it first tracks it
  if (st.writesFirst.has(tool.toolCallId) || tool.status === 'completed' || tool.status === 'failed') {
    log(`[edits] ${tool.toolCallId}: not tracked while running (${st.writesFirst.has(tool.toolCallId) ? 'agent writes first' : tool.status}); left to the end of the turn`);
    return;
  }
  const known = st.editPaths.get(tool.toolCallId) ?? new Set<string>();
  const fresh = paths.filter(p => !known.has(p));
  for (const p of fresh) {
    known.add(p);
    // (provisional: dropped again if VS Code's chat shows the edit natively)
    st.work.push(tracker.captureBaseline(p, tracker.ownerOf(st.sessionId))
      .then(created => { if (created) { st.turn.provisional.add(p); } }, e => logError('captureBaseline failed', e)));
  }
  st.editPaths.set(tool.toolCallId, known);
  if (fresh.length) { log(`edit ${tool.toolCallId}: snapshot ${fresh.join(', ')}`); }

  // Agents writing through fs/write_text_file get precise textEdits instead
  const { turn } = st;
  if (!fresh.length || !turn.native || router.usesClientFs(st.sessionId) || !hasNativeEdits(turn.stream)) {
    if (fresh.length) { log(`[edits] ${tool.toolCallId}: no externalEdit (native=${turn.native} clientFs=${router.usesClientFs(st.sessionId)})`); }
    return;
  }
  // One patch can name more files in later updates (codex-acp's PatchApplyUpdated):
  // each batch gets its own externalEdit, all ending with the tool call
  let external = st.externals.get(tool.toolCallId);
  if (!external) {
    let end = () => {};
    const ended = new Promise<void>(resolve => { end = resolve; });
    external = { ended, end };
    st.externals.set(tool.toolCallId, external);
  }
  const { ended } = external;
  fresh.forEach(p => turn.externalPaths.add(p));
  const atStart = new Map<string, string | null>();
  // Permission answers wait for this, so the agent writes after VS Code's snapshot
  let started = () => {};
  const startedP = new Promise<void>(resolve => { started = resolve; });
  fresh.forEach(p => turn.editStarts.set(p, startedP));
  const accepted = trackExternalEdit(turn.stream, fresh.map(p => vscode.Uri.file(p)), async () => {
    // VS Code snapshots the files before calling back, so this is what it compares against.
    // Agents that write without waiting (Codex) may already have written some of them.
    await Promise.all(fresh.map(async p => { atStart.set(p, await readDisk(p)); }));
    started();
    log(`[edits] ${tool.toolCallId}: externalEdit started: ${fresh.map(p => `${p}=${fingerprint(atStart.get(p))}`).join(', ')}`);
    await ended;
  });
  void accepted?.finally(started);
  if (!accepted) { started(); }
  if (accepted) {
    st.externalResults.set(tool.toolCallId, [...st.externalResults.get(tool.toolCallId) ?? [], { paths: fresh, accepted, atStart }]);
  }
}

/**
 * After an edit tool call ends: files VS Code tracked natively get Keep/Undo
 * from its own "files changed" UI, so drop our snapshot. The rest get the
 * fallback diff card.
 */
function finishToolEdits(toolCallId: string, st: TurnState, tracker: ChangeTracker): void {
  const paths = st.editPaths.get(toolCallId);
  if (!paths?.size) { return; }
  st.editPaths.delete(toolCallId);
  st.work.push((async () => {
    const batches = await Promise.all((st.externalResults.get(toolCallId) ?? []).map(async b => await b.accepted ? [b] : []));
    const native = new Set(batches.flat().flatMap(b => b.paths));
    // A file only counts as shown if it changed after VS Code's snapshot. Agents
    // that write while reporting an edit may leave it unchanged here; the end
    // of the turn then shows it from its pre-turn content.
    for (const b of batches.flat()) {
      for (const p of b.paths) {
        const now = await readDisk(p);
        const shown = b.atStart.has(p) && now !== b.atStart.get(p);
        log(`[edits] ${toolCallId}: externalEdit ${p}: at start=${fingerprint(b.atStart.get(p))} now=${fingerprint(now)} → ${shown ? 'shown natively' : 'no change seen, left to the end of the turn'}`);
        if (shown) { st.reportedPaths.add(p); st.nativePaths.add(p); markEdited(st.turn.stream, [vscode.Uri.file(p)]); }
      }
    }
    const rejected = (st.externalResults.get(toolCallId)?.length ?? 0) - batches.flat().length;
    if (rejected) { log(`[edits] ${toolCallId}: ${rejected} externalEdit(s) rejected by the chat session`); }
    // (VS Code's chat shows them with its own Keep/Undo: they leave Relay's Changes tab at the
    // end of the turn, see dropProvisional)
    const rest = [...paths].filter(p => !native.has(p));
    if (rest.length) {
      (await reportEdits(rest, st.turn.stream, tracker, st.ending)).forEach(p => { st.reportedPaths.add(p); st.cardPaths.add(p); });
    }
  })().catch(e => logError('finishToolEdits failed', e)));
}

/**
 * Content before the turn of the files edit tool calls changed, rebuilt from
 * their diffs: undo each call's diffs, last call first, starting from what is
 * on disk now. Files whose diffs do not match are left out.
 */
async function preTurnFromDiffs(st: TurnState): Promise<Map<string, string | null>> {
  const lastFirst = [...st.diffs.values()].reverse().map(content => content.flatMap(c => c.type === 'diff' ? [c] : []));
  const paths = new Set(lastFirst.flat().map(d => vscode.Uri.file(d.path).fsPath));
  const result = new Map<string, string | null>();
  for (const path of paths) {
    let content: string | null | undefined = await readDisk(path);
    for (const diffs of lastFirst) {
      const own = diffs.filter(d => vscode.Uri.file(d.path).fsPath === path);
      if (own.length && content !== undefined) { content = contentBeforeDiffs(own, content); }
    }
    if (content !== undefined) { result.set(path, content); }
  }
  return result;
}

/** Show files the turn changed that are not shown yet. */
async function reportUntrackedEdits(
  snapshot: WorkspaceSnapshot | undefined, st: TurnState, tracker: ChangeTracker, replayedUndo: ReplayedEditUndo,
  /** Another turn runs in this window: the workspace diff may hold its edits too. */
  concurrent = false,
): Promise<void> {
  const { turn } = st;
  // (a hand-off's files are shown in its block, unless nothing showed them there: shown here.
  // A hand-off's turn has no snapshot to show them by: it passes them to its own caller)
  const measuredOnly = new Set([...turn.delegatedPaths].filter(p => turn.unshownDelegatedPaths.has(p)));
  const delegated = (p: string) => turn.delegatedPaths.has(p) && !measuredOnly.has(p);
  // Files wrapped in externalEdit are judged by reportedPaths: a late snapshot shows nothing
  const skip = (p: string) => st.reportedPaths.has(p) || turn.written.has(p) || st.savedByUser.has(p) || delegated(p) || isHousekeepingPath(p);
  const snapshotChanges = await snapshot?.changes().catch(e => { logError('workspace diff failed', e); return []; });
  const fromSnapshot = (snapshotChanges ?? []).map(c => ({ ...c, path: vscode.Uri.file(c.path).fsPath }));
  // The workspace snapshot has the real pre-turn content; edit tool diffs cover
  // the files it misses (no snapshot: workspace too large, not readable, ...)
  const found = new Set(fromSnapshot.map(c => c.path));
  const fromDiffs = await Promise.all([...await preTurnFromDiffs(st)].filter(([p]) => !found.has(p))
    .map(async ([path, before]) => ({ path, before, after: await readDisk(path) })));
  const all = [...fromSnapshot, ...fromDiffs.filter(c => c.after !== c.before)];
  log(`[edits] end of turn: snapshot=${snapshot ? (snapshotChanges ? `${fromSnapshot.length} changed` : 'failed') : 'none'} `
    + `from diffs=${fromDiffs.length} (${fromDiffs.filter(c => c.after !== c.before).length} changed)`);
  for (const c of all) {
    const why = st.reportedPaths.has(c.path) ? 'already shown' : turn.written.has(c.path) ? 'written through the client'
      : st.savedByUser.has(c.path) ? 'saved in the editor during the turn' : 'to show';
    log(`[edits]   ${c.path}: before=${fingerprint(c.before)} after=${fingerprint(c.after)} → ${why}`);
  }
  // With another turn running, only files this turn's agent touched are its own (its edit tools,
  // permission requests, client writes, reported diffs): the rest may be the other turn's work
  const diffPaths = new Set((await preTurnFromDiffs(st)).keys());
  const mine = (p: string) => [...st.editPaths.values()].some(s => s.has(p)) || turn.permissionPaths.has(p) || turn.written.has(p) || diffPaths.has(p) || measuredOnly.has(p);
  const changes = all.filter(c => !skip(c.path) && (!concurrent || mine(c.path)));
  if (!changes.length) { return; }
  log(`workspace diff: ${changes.map(c => c.path).join(', ')}${concurrent ? ' (another turn is running: only this turn\'s own files)' : ''}`);

  // Native "files changed" (per-hunk Keep/Undo) where the chat session supports it. Not while
  // another turn runs: replaying rewrites the file for a moment, which could undo that turn's edit
  const native = turn.native && hasNativeEdits(turn.stream) && !concurrent ? await replayAsExternalEdit(changes, turn, replayedUndo) : new Set<string>();
  if (native.size) { log(`[edits] shown natively at the end of the turn: ${[...native].join(', ')}`); }
  // Shown in VS Code's own "files changed" with its Keep/Undo: not in Relay's Changes tab
  native.forEach(p => { st.reportedPaths.add(p); st.nativePaths.add(p); });
  const rest = changes.filter(c => !native.has(c.path));
  if (!rest.length) { return; }
  log(`[edits] diff cards for: ${rest.map(c => `${c.path} (existing card baseline=${fingerprint(tracker.get(c.path)?.baseline ?? undefined)})`).join(', ')}`);
  const owner = tracker.ownerOf(st.sessionId);
  await Promise.all(rest.map(c => tracker.noteTurnChange(c.path, c.before, owner)));
  (await reportEdits(rest.map(c => c.path), turn.stream, tracker, st.ending)).forEach(p => { st.reportedPaths.add(p); st.cardPaths.add(p); });
}

/**
 * The ChangeTracker entries this turn created before it knew how an edit would be shown
 * (permission requests, edit tool calls): dropped for files VS Code's chat shows natively, so
 * each edit has one Keep/Undo (VS Code's) and keeping it there does not leave it pending in
 * the Changes tab. Entries older than the turn (an earlier diff card) and files that also got a
 * card this turn stay.
 *
 * Only what this turn showed is dropped. Anything else stays provisional (hidden from every
 * count, see ChangeTracker.pending) until a top-level turn ends: then `showLeftoverProvisional`
 * gives it a card if it is still changed, whether or not a workspace snapshot saw it. A top-level
 * turn also drops what its hand-offs showed in their blocks, and what the user saved meanwhile.
 */
async function dropProvisional(st: TurnState, tracker: ChangeTracker, concurrent: boolean): Promise<void> {
  const { turn } = st;
  const shown = (p: string) => st.nativePaths.has(p) || turn.written.has(p)
    || (!st.subagentId && (st.savedByUser.has(p) || (turn.delegatedPaths.has(p) && !turn.unshownDelegatedPaths.has(p))));
  const drop = provisionalOf(st, tracker, concurrent).filter(p => !st.cardPaths.has(p) && shown(p));
  if (!drop.length) { return; }
  log(`[edits] shown natively, not kept in the Changes tab: ${drop.join(', ')}`);
  await Promise.all(drop.map(p => tracker.discard(p)));
  drop.forEach(p => turn.provisional.delete(p));
}

/**
 * The provisional entries a turn answers for: those it made, and on a top-level turn every one
 * its chat's hand-offs left (by owner: they have all finished), plus, with no other turn running,
 * the files they changed (no owner to tell another chat's entries apart).
 */
function provisionalOf(st: TurnState, tracker: ChangeTracker, concurrent: boolean): string[] {
  // (this chat's own: its hand-offs have finished, whatever another chat is doing)
  const owner = st.subagentId ? undefined : tracker.ownerOf(st.sessionId)?.key;
  return tracker.list().filter(([p, e]) => e.provisional
    && (st.turn.provisional.has(p) || (!st.subagentId && !concurrent && st.turn.delegatedPaths.has(p))
      || (owner !== undefined && e.owner?.key === owner))).map(([p]) => p);
}

/**
 * The end of a top-level turn, after unchanged and committed entries left: a provisional entry
 * still there was shown nowhere (no workspace snapshot, its diff failed, a file outside it,
 * ignored or too large). It gets a card and becomes a pending change, so no edit vanishes.
 */
async function showLeftoverProvisional(st: TurnState, tracker: ChangeTracker, concurrent: boolean): Promise<void> {
  if (st.subagentId) { return; }
  const left = provisionalOf(st, tracker, concurrent).filter(p => !st.cardPaths.has(p));
  if (!left.length) { return; }
  log(`[edits] provisional entries shown nowhere, to show on a card: ${left.join(', ')}`);
  // (unchanged ones leave the tracker; changed ones get a card and stay pending)
  (await reportEdits(left, st.turn.stream, tracker, st.ending)).forEach(p => { st.reportedPaths.add(p); st.cardPaths.add(p); });
}

/**
 * VS Code tracks an external edit by snapshotting files when it starts and
 * reading them back when it ends. The agent already wrote these files, so put
 * their earlier content back for a moment and redo the agent's write inside
 * externalEdit. Deletions are redone as a native file deletion. Files with
 * unsaved editor changes are left to the diff card. Returns the paths that
 * are now tracked natively.
 */
async function replayAsExternalEdit(changes: TurnFileChange[], turn: ActiveTurn, replayedUndo: ReplayedEditUndo): Promise<Set<string>> {
  // Never overwrite what the agent may have written since (it can still be running)
  const eligible = (await Promise.all(changes.map(async c => {
    const doc = findOpenDocument(c.path);
    const disk = await readDisk(c.path);
    // (an unchanged file would give VS Code an edit without changes: it shows its raw edit block)
    const why = c.before === c.after ? 'unchanged' : doc?.isDirty ? 'unsaved changes in the editor' : disk !== c.after ? `disk changed since (${fingerprint(disk)})` : undefined;
    log(`[edits] replay ${c.path}: editor=${doc ? `open (${fingerprint(doc.getText())}${doc.isDirty ? ', dirty' : ''})` : 'not open'} → ${why ? `diff card: ${why}` : c.after === null ? 'native deletion' : 'externalEdit'}`);
    return why ? [] : [c];
  }))).flat();
  const shown = new Set<string>();
  const deletions = eligible.filter(c => c.after === null);
  const edits = eligible.filter(c => c.after !== null);
  if (deletions.length) { (await replayDeletions(deletions, turn)).forEach(p => shown.add(p)); }
  if (edits.length) { (await replayEdits(edits, turn, replayedUndo)).forEach(p => shown.add(p)); }
  return shown;
}

/** Edits and new files: redone inside externalEdit from their pre-turn content. */
async function replayEdits(changes: TurnFileChange[], turn: ActiveTurn, replayedUndo: ReplayedEditUndo): Promise<Set<string>> {
  const writeAfter = (list: TurnFileChange[]) => Promise.all(list.map(async c => {
    const disk = await readDisk(c.path);
    if (disk === c.before) {
      await vscode.workspace.fs.writeFile(vscode.Uri.file(c.path), Buffer.from(c.after!, 'utf8'));
    } else {
      log(`[edits] replay ${c.path}: not rewritten, disk holds ${fingerprint(disk)} instead of the pre-turn content`);
    }
  }));
  let ready: TurnFileChange[] = [];
  try {
    await Promise.all(changes.map(c => c.before === null
      ? vscode.workspace.fs.delete(vscode.Uri.file(c.path))
      : vscode.workspace.fs.writeFile(vscode.Uri.file(c.path), Buffer.from(c.before, 'utf8'))));
    // Open editors must show the pre-turn content before VS Code snapshots it. One that does
    // not would be snapshotted with the agent's result: VS Code then sees no change and shows
    // its edit block as raw text (`<vscode_codeblock_uri isEdit>`). Such files get a diff card.
    const checked = await Promise.all(changes.map(async c => {
      const shows = await documentShows(c.path, c.before ?? '');
      const disk = await readDisk(c.path);
      if (!shows || disk !== c.before) {
        log(`[edits] replay ${c.path}: ${shows ? `disk holds ${fingerprint(disk)}` : `the editor still shows ${fingerprint(findOpenDocument(c.path)?.getText())}`}, not the pre-turn content; diff card instead`);
      }
      return { c, ok: shows && disk === c.before };
    }));
    ready = checked.filter(x => x.ok).map(x => x.c);
    const skipped = checked.filter(x => !x.ok).map(x => x.c);
    await writeAfter(skipped).catch(e => logError('restoring agent result failed', e));
    if (!ready.length) { return new Set(); }
    const uris = ready.map(c => vscode.Uri.file(c.path));
    const result = trackExternalEdit(turn.stream, uris, async () => {
      log(`[edits] replay externalEdit started: ${ready.map(c => `${c.path} editor=${fingerprint(findOpenDocument(c.path)?.getText())}`).join(', ')}`);
      await writeAfter(ready);
    });
    if (result && await result) {
      markEdited(turn.stream, uris);
      // VS Code's Undo may not save these files (see ReplayedEditUndo)
      ready.forEach(c => { if (c.before !== null) { replayedUndo.note(c.path, c.before, c.after!); } });
      return new Set(ready.map(c => c.path));
    }
    log(`[edits] replay externalEdit ${result ? 'rejected' : 'unavailable'}; diff cards instead`);
  } catch (e) {
    logError('replaying edits as external edit failed', e);
  }
  // Whatever happened, leave the agent's result on disk
  await writeAfter(ready.length ? ready : changes).catch(e => logError('restoring agent result failed', e));
  return new Set();
}

/**
 * Deleted files: put back for a moment and deleted again through the chat (a workspace
 * edit), so VS Code tracks the deletion with its own Keep/Undo. VS Code reads the file from
 * disk when it gets to the edit, keeps that for Undo, then deletes it. A file still there
 * after a while (the edit was refused or never applied) is deleted here and gets a diff card.
 */
async function replayDeletions(changes: TurnFileChange[], turn: ActiveTurn, timeoutMs = 3000): Promise<Set<string>> {
  const restored: TurnFileChange[] = [];
  for (const c of changes) {
    // (node's writeFile: no parent folders made up for a folder the agent removed; that file gets a card)
    try { await fs.writeFile(c.path, c.before!, { flag: 'wx' }); restored.push(c); } catch (e: any) {
      log(`[edits] replay ${c.path}: not put back for a native deletion (${e?.code ?? e}); diff card instead`);
    }
  }
  if (!restored.length) { return new Set(); }
  const asked = deleteAsAgentEdit(turn.stream, restored.map(c => vscode.Uri.file(c.path)));
  const gone = async () => (await Promise.all(restored.map(c => readDisk(c.path)))).every(t => t === null);
  if (asked) {
    for (const until = Date.now() + timeoutMs; Date.now() < until && !await gone();) { await new Promise(r => setTimeout(r, 50)); }
  }
  const shown = new Set<string>();
  for (const c of restored) {
    if (await readDisk(c.path) === null) { shown.add(c.path); continue; }
    log(`[edits] replay ${c.path}: ${asked ? 'not deleted by the chat in time' : 'native deletion unavailable'}; diff card instead`);
    // Leave the agent's result: the file deleted
    await fs.rm(c.path, { force: true }).catch(e => logError('restoring agent deletion failed', e));
  }
  return shown;
}

function findOpenDocument(path: string): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && d.uri.fsPath === path);
}

/** Resolve once the open editor buffer (if any) has reloaded to `text` (true), or after a timeout (false). */
function documentShows(path: string, text: string, timeoutMs = 3000): Promise<boolean> {
  const doc = findOpenDocument(path);
  if (!doc || doc.getText() === text) { return Promise.resolve(true); }
  return new Promise(resolve => {
    const done = (shows: boolean) => { sub.dispose(); clearTimeout(timer); resolve(shows); };
    const sub = vscode.workspace.onDidChangeTextDocument(e => {
      if (e.document.uri.fsPath === path && e.document.getText() === text) { done(true); }
    });
    const timer = setTimeout(() => done(false), timeoutMs);
  });
}

/** Compare against baseline, then show the diff and Keep/Undo in the response. */
async function readDisk(path: string): Promise<string | null> {
  try {
    return await fs.readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Returns the paths shown (those that changed). `afterReply`: the agent's reply is already
 * written, so the card is markdown only. VS Code folds every part before a turn's last
 * non-markdown part (a ChatResponseMultiDiffPart included) into "Completed N steps": a diff
 * card there would hide the reply and the team summary written after it.
 */
async function reportEdits(paths: string[], stream: vscode.ChatResponseStream, tracker: ChangeTracker, afterReply = false): Promise<string[]> {
  const pending = await Promise.all(paths.map(p => tracker.noteAgentResult(p)));
  const changed = paths.filter((_, i) => pending[i]);
  log(`edit result: ${changed.length ? changed.join(', ') : 'no changes'}`);

  const entries = changed.flatMap(p => {
    const entry = tracker.get(p);
    if (!entry) { return []; }
    return [{
      originalUri: entry.baseline === null ? undefined : BaselineContentProvider.uriFor(p, entry.version),
      modifiedUri: vscode.Uri.file(p),
      ...countLineChanges(entry.baseline ?? '', entry.agentText),
    }];
  });
  if (!entries.length) { return []; }

  if (afterReply) {
    stream.markdown(`\n\n**Agent changes**\n\n${entries.map(e => `- ${markdownFileLink(e.modifiedUri)} +${e.added} −${e.removed}`).join('\n')}\n`);
  } else {
    pushDiffs(stream, 'Agent changes', entries);
  }
  for (const p of changed) {
    const name = nodePath.basename(p);
    actionRow(stream, [
      { title: `Keep ${name}`, command: 'relay.changes.keep', arguments: [{ path: p }] },
      { title: `Undo ${name}`, command: 'relay.changes.undo', arguments: [{ path: p }] },
      { title: 'Open diff', command: 'relay.changes.openDiff', arguments: [{ path: p }] },
    ]);
  }
  return changed;
}

/** A file as a markdown link (plain markdown: an anchor part would end the reply like a diff card). */
function markdownFileLink(uri: vscode.Uri): string {
  return `[${nodePath.basename(uri.fsPath).replace(/[\\[\]`*_<>()!]/g, '\\$&')}](${uri.toString()})`;
}

/**
 * An agent's error as text: its message plus the details agent protocol errors carry in
 * `data` (a JSON-RPC "Internal error" says what went wrong only there, e.g. a usage limit).
 */
export function errorText(e: any): string {
  const message = String(e?.message ?? e);
  const data = e?.data;
  const detail = typeof data === 'string' ? data : data?.details ?? data?.message ?? (data ? JSON.stringify(data) : '');
  return detail && !message.includes(String(detail)) ? `${message}: ${detail}` : message;
}

/** How a session's agent is named in chat rows: the Relay agent and instance, else the runner's own name. */
function agentLabel(agentName: string | undefined, displayName: string | undefined): string {
  if (agentName && getAgentConfigs()[agentName]?.definition) { return shownName(agentName); }
  return displayName || agentName || 'agent';
}

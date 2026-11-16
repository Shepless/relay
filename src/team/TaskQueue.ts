import * as vscode from 'vscode';
import * as crypto from 'node:crypto';

import type { TurnOutcome } from '../chat/RelayChatParticipant';
import { log, logError } from '../utils/Logger';
import { firstLine } from '../protocol/ToolNames';

export type TaskStatus = 'queued' | 'running' | 'needs-you' | 'done' | 'failed' | 'stopped';

export interface Task {
  id: string;
  text: string;
  agent: string;
  status: TaskStatus;
  /** The Relay chat the task runs in (`task-<id>`): open it to see the work. */
  chatId: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  /** What it is waiting for (a permission), while it needs you. */
  waitingFor?: string;
  /** Its agent's last message, or the error. */
  result?: string;
}

/** Runs a prompt in a chat with no open tab (RelayChatSessions.runInBackground). */
export type BackgroundRunner = (id: string, label: string, agentName: string, prompt: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken) => Promise<vscode.ChatResult>;

const STORE_KEY = 'relay.tasks';

/**
 * The task inbox: tasks queued for the team, run in the background one after another
 * (`relay.tasks.concurrency` at once), each in its own Relay chat. A task that asks for
 * permission shows a notification with the agent's choices and waits; finished and
 * failed tasks notify too. Saved per workspace; tasks running when VS Code closed are
 * marked stopped.
 */
export class TaskQueue implements vscode.Disposable {
  private tasks: Task[];
  private paused: boolean;
  private readonly running = new Map<string, vscode.CancellationTokenSource>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  constructor(private readonly state: vscode.Memento, private readonly run: BackgroundRunner) {
    const saved = state.get<{ tasks: Task[]; paused: boolean }>(STORE_KEY);
    this.tasks = (saved?.tasks ?? []).map(t => (t.status === 'running' || t.status === 'needs-you' ? { ...t, status: 'stopped', waitingFor: undefined, result: 'VS Code closed while it ran.' } : t));
    this.paused = saved?.paused ?? false;
  }

  list(): Task[] { return this.tasks; }
  isPaused(): boolean { return this.paused; }

  add(text: string, agent: string): Task {
    const id = crypto.randomUUID().slice(0, 8);
    const task: Task = { id, text: text.trim(), agent, status: 'queued', chatId: `task-${id}`, createdAt: Date.now() };
    this.tasks.push(task);
    this.save();
    this.pump();
    return task;
  }

  remove(id: string): void {
    this.stop(id);
    this.tasks = this.tasks.filter(t => t.id !== id);
    this.save();
  }

  /** Move a queued task up (-1) or down (+1) among the queued ones. */
  move(id: string, by: -1 | 1): void {
    const queued = this.tasks.filter(t => t.status === 'queued');
    const i = queued.findIndex(t => t.id === id);
    const j = i + by;
    if (i < 0 || j < 0 || j >= queued.length) { return; }
    const a = this.tasks.indexOf(queued[i]); const b = this.tasks.indexOf(queued[j]);
    [this.tasks[a], this.tasks[b]] = [this.tasks[b], this.tasks[a]];
    this.save();
  }

  /** Queue a finished, failed or stopped task again (it continues in its chat). */
  retry(id: string): void {
    const t = this.tasks.find(x => x.id === id);
    if (!t || t.status === 'running' || t.status === 'queued' || t.status === 'needs-you') { return; }
    Object.assign(t, { status: 'queued', result: undefined, startedAt: undefined, endedAt: undefined });
    this.save();
    this.pump();
  }

  stop(id: string): void {
    this.running.get(id)?.cancel();
  }

  clearFinished(): void {
    this.tasks = this.tasks.filter(t => t.status === 'queued' || t.status === 'running' || t.status === 'needs-you');
    this.save();
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.save();
    this.pump();
  }

  /** Start queued tasks while there is room. */
  private pump(): void {
    if (this.paused) { return; }
    const room = Math.max(1, vscode.workspace.getConfiguration('relay').get<number>('tasks.concurrency', 1)) - this.running.size;
    for (const t of this.tasks.filter(x => x.status === 'queued').slice(0, Math.max(0, room))) { void this.start(t); }
  }

  private async start(task: Task): Promise<void> {
    const cts = new vscode.CancellationTokenSource();
    this.running.set(task.id, cts);
    Object.assign(task, { status: 'running', startedAt: Date.now(), endedAt: undefined, result: undefined });
    this.save();
    log(`tasks: starting ${task.id} with ${task.agent}`);
    const label = firstLine(task.text, 80);
    const stream = backgroundStream({
      onButtons: (title, buttons) => {
        if (task.status !== 'running') { return; }
        task.status = 'needs-you';
        task.waitingFor = title;
        this.save();
        void vscode.window.showWarningMessage(`Relay task "${label}" needs you: ${title}`, ...buttons.map(b => b.title), 'Open Chat').then(async pick => {
          if (pick === 'Open Chat') { await vscode.commands.executeCommand('relay.openSession', task.chatId); return; }
          const b = buttons.find(x => x.title === pick);
          if (b?.command) { await vscode.commands.executeCommand(b.command, ...(b.arguments ?? [])); }
          if (task.status === 'needs-you') { task.status = 'running'; task.waitingFor = undefined; this.save(); }
        });
      },
    });
    try {
      const result = await this.run(task.chatId, label, task.agent, task.text, stream, cts.token);
      const outcome = (result.metadata as { outcome?: TurnOutcome } | undefined)?.outcome;
      const failed = !!outcome?.error || !!result.errorDetails;
      task.status = cts.token.isCancellationRequested ? 'stopped' : failed ? 'failed' : 'done';
      task.result = outcome?.error ?? result.errorDetails?.message ?? outcome?.text?.trim().slice(0, 500);
    } catch (e) {
      logError(`tasks: ${task.id} failed`, e);
      task.status = 'failed';
      task.result = e instanceof Error ? e.message : String(e);
    } finally {
      this.running.delete(task.id);
      cts.dispose();
      task.endedAt = Date.now();
      task.waitingFor = undefined;
      this.save();
      this.notifyEnd(task, label);
      this.pump();
    }
  }

  private notifyEnd(task: Task, label: string): void {
    if (task.status === 'stopped') { return; }
    const show = task.status === 'done' ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
    void show(`Relay task ${task.status === 'done' ? 'done' : 'failed'}: ${label}`, 'Open Chat').then(pick => {
      if (pick) { void vscode.commands.executeCommand('relay.openSession', task.chatId); }
    });
  }

  private save(): void {
    void this.state.update(STORE_KEY, { tasks: this.tasks, paused: this.paused });
    this.changed.fire();
  }

  dispose(): void {
    for (const cts of this.running.values()) { cts.cancel(); }
    this.changed.dispose();
  }
}


/**
 * A response stream for a turn with no chat on screen. Without the native edit
 * methods (textEdit, externalEdit) the turn writes files to disk, tracked in the
 * Changes tab. A permission prompt's choices (its buttons) go to `onButtons`, with the
 * bold title written just before them; anything else is ignored.
 */
function backgroundStream(opts: { onButtons(title: string, buttons: vscode.Command[]): void }): vscode.ChatResponseStream {
  let lastTitle = 'a permission';
  let pending: vscode.Command[] = [];
  let timer: NodeJS.Timeout | undefined;
  const impl: Record<string, unknown> = {
    // (cards' choices come as real buttons here: they become a notification's choices)
    isBackground: true,
    markdown: (value: string | vscode.MarkdownString) => {
      const text = typeof value === 'string' ? value : value.value;
      // (a permission prompt ends with its bold title; a workflow's gate card starts with one)
      const title = [...text.matchAll(/\*\*([^*]+)\*\*/g)].at(-1)?.[1];
      if (title) { lastTitle = title; }
    },
    button: (command: vscode.Command) => {
      // Only a permission prompt's or a workflow gate's choices (Keep / Undo buttons after edits are not questions)
      if (!['relay.permission.answer', 'relay.workflow.gate', 'relay.remote.answer'].includes(command.command)) { return; }
      pending.push(command);
      // A prompt's buttons arrive together: show them once the last one is in
      if (timer) { clearTimeout(timer); }
      timer = setTimeout(() => { const b = pending; pending = []; opts.onButtons(lastTitle, b); }, 50);
    },
  };
  // Not offered: native edits (files go to disk) and the question carousel (questions come as pickers)
  const NATIVE = new Set(['textEdit', 'workspaceEdit', 'externalEdit', 'notebookEdit', 'questionCarousel']);
  return new Proxy(impl, {
    get: (target, prop: string) => (prop in target ? target[prop] : NATIVE.has(prop) || prop === 'then' ? undefined : () => undefined),
  }) as unknown as vscode.ChatResponseStream;
}

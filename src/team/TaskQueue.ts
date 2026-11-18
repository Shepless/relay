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
  /** The roadmap slice spec it works on (repo-relative): carried into its chat and its run receipt. */
  spec?: string;
}

/** Runs a prompt in a chat with no open tab (RelayChatSessions.runInBackground). */
export type BackgroundRunner = (id: string, label: string, agentName: string, prompt: string, stream: vscode.ChatResponseStream, token: vscode.CancellationToken, opts?: { spec?: string }) => Promise<vscode.ChatResult>;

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
  /** Prompts each running task waits on (answered from their notifications). */
  private readonly prompts = new Map<string, Array<{ title: string; buttons: vscode.Command[] }>>();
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

  add(text: string, agent: string, spec?: string): Task {
    const id = crypto.randomUUID().slice(0, 8);
    const task: Task = { id, text: text.trim(), agent, status: 'queued', chatId: `task-${id}`, createdAt: Date.now(), ...(spec ? { spec } : {}) };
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
        if (task.status !== 'running' && task.status !== 'needs-you') { return; }
        const prompt = { title, buttons };
        this.prompts.set(task.id, [...this.prompts.get(task.id) ?? [], prompt]);
        this.waiting(task);
        this.showPrompt(task, prompt);
      },
    });
    try {
      const result = await this.run(task.chatId, label, task.agent, task.text, stream, cts.token, task.spec ? { spec: task.spec } : undefined);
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
      this.prompts.delete(task.id);
      cts.dispose();
      task.endedAt = Date.now();
      task.waitingFor = undefined;
      this.save();
      this.notifyEnd(task, label);
      this.pump();
    }
  }

  /** A task's status from the prompts it still waits on. */
  private waiting(task: Task): void {
    const open = this.prompts.get(task.id) ?? [];
    if (task.status !== 'running' && task.status !== 'needs-you') { return; }
    task.status = open.length ? 'needs-you' : 'running';
    task.waitingFor = open.length ? open.map(p => p.title).join('; ') : undefined;
    this.save();
  }

  /**
   * One prompt as a notification (each prompt its own: two at once never share one).
   * Closing it leaves the prompt waiting: Answer in the Tasks panel shows it again.
   */
  private showPrompt(task: Task, prompt: { title: string; buttons: vscode.Command[] }): void {
    const label = firstLine(task.text, 80);
    void vscode.window.showWarningMessage(`Relay task "${label}" needs you: ${prompt.title}`, ...prompt.buttons.map(b => b.title), 'Open Chat').then(async pick => {
      if (!pick || pick === 'Open Chat') {
        if (pick) { await vscode.commands.executeCommand('relay.openSession', task.chatId); }
        return;
      }
      const open = this.prompts.get(task.id);
      if (!open?.includes(prompt)) { return; } // (answered already, or the task ended)
      this.prompts.set(task.id, open.filter(p => p !== prompt));
      const b = prompt.buttons.find(x => x.title === pick);
      if (b?.command) { await vscode.commands.executeCommand(b.command, ...(b.arguments ?? [])); }
      this.waiting(task);
    });
  }

  /** Show a task's waiting prompts again (the Tasks panel's Answer). */
  answer(id: string): void {
    const task = this.tasks.find(t => t.id === id);
    for (const p of task ? this.prompts.get(id) ?? [] : []) { this.showPrompt(task!, p); }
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
  // A prompt's buttons, by prompt (its command and id): two prompts at once stay two
  let pending = new Map<string, { title: string; buttons: vscode.Command[] }>();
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
      const key = `${command.command}:${String(command.arguments?.[0] ?? '')}`;
      const group = pending.get(key) ?? { title: lastTitle, buttons: [] };
      group.buttons.push(command);
      pending.set(key, group);
      // A prompt's buttons arrive together: show them once the last one is in
      if (timer) { clearTimeout(timer); }
      timer = setTimeout(() => { const groups = pending; pending = new Map(); for (const g of groups.values()) { opts.onButtons(g.title, g.buttons); } }, 50);
    },
  };
  // Not offered: native edits (files go to disk) and the question carousel (questions come as pickers)
  const NATIVE = new Set(['textEdit', 'workspaceEdit', 'externalEdit', 'notebookEdit', 'questionCarousel']);
  return new Proxy(impl, {
    get: (target, prop: string) => (prop in target ? target[prop] : NATIVE.has(prop) || prop === 'then' ? undefined : () => undefined),
  }) as unknown as vscode.ChatResponseStream;
}

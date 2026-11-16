import * as vscode from 'vscode';

import type { TurnRouter } from '../chat/TurnRouter';
import { log } from '../utils/Logger';

/** The `ask_user` tool's input (shaped like Claude Code's own question tool). */
export interface AskQuestion {
  question: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}
export interface AskRequest { caller: string; questions?: AskQuestion[] }

/**
 * Show an agent's questions to the user and answer with their choices: VS Code's
 * question carousel in the chat turn the agent runs in, else (no chat on screen,
 * e.g. a background task) one picker per question. Works for any runner: the
 * questions come through Relay's own MCP tool. While it waits, the agent shows as
 * needing you in the Team panel.
 */
export async function askUser(router: TurnRouter, sessionId: string | undefined, questions: AskQuestion[] = []): Promise<{ ok: boolean; report: string }> {
  const qs = questions.filter(q => q?.question).slice(0, 4);
  if (!qs.length) { return { ok: false, report: 'No questions given.' }; }
  const turn = sessionId ? router.get(sessionId) : undefined;
  if (sessionId) { router.events.emit('permission', sessionId, `Question: ${qs[0].header ?? qs[0].question}`); }
  try {
    const carousel = !!turn && typeof (turn.stream as { questionCarousel?: unknown }).questionCarousel === 'function';
    const answers = carousel && (vscode as any).ChatQuestion
      ? await askInChat(turn!.stream, qs)
      : await askWithPickers(qs, turn?.token);
    if (!answers) { return { ok: false, report: 'The user skipped the questions. Carry on with your best judgement, or ask in your reply.' }; }
    log(`ask_user: ${qs.length} question(s) answered`);
    return { ok: true, report: qs.map((q, i) => `Q: ${q.question}\nA: ${answers[i] || '(no answer)'}`).join('\n\n') };
  } finally {
    if (sessionId) { router.events.emit('permission-done', sessionId); }
  }
}

async function askInChat(stream: vscode.ChatResponseStream, qs: AskQuestion[]): Promise<string[] | undefined> {
  const api = vscode as any;
  const questions = qs.map((q, i) => {
    const options = (q.options ?? []).map((o, j) => ({ id: `o${j}`, label: o.description ? `${o.label} — ${o.description}` : o.label, value: o.label }));
    return new api.ChatQuestion(`q${i}`, q.multiSelect ? api.ChatQuestionType.MultiSelect : options.length ? api.ChatQuestionType.SingleSelect : api.ChatQuestionType.Text,
      q.header ? `${q.header}: ${q.question}` : q.question, { options, allowFreeformInput: true });
  });
  const result: Record<string, unknown> | undefined = await (stream as any).questionCarousel(questions, true);
  if (!result) { return undefined; }
  return qs.map((q, i) => answerText(result[`q${i}`], q));
}

/** A carousel answer as text: an option's value, several, free text, or an object holding them. */
function answerText(value: unknown, q: AskQuestion): string {
  const labelOf = (v: unknown): string => {
    if (typeof v === 'string') { return q.options?.[Number(/^o(\d+)$/.exec(v)?.[1])]?.label ?? v; }
    if (Array.isArray(v)) { return v.map(labelOf).filter(Boolean).join(', '); }
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      const parts = [o.selectedValues ?? o.selectedValue ?? o.value ?? o.selected, o.freeformValue ?? o.freeform ?? o.text].map(labelOf).filter(Boolean);
      return parts.length ? parts.join('; ') : JSON.stringify(v);
    }
    return v === undefined || v === null ? '' : String(v);
  };
  return labelOf(value);
}

/** Questions waiting for the pickers: VS Code shows one picker at a time (a second would close the first). */
let pickers: Promise<unknown> = Promise.resolve();

/** One picker per question, one agent's questions at a time; closed when the turn is stopped (`token`). */
function askWithPickers(qs: AskQuestion[], token?: vscode.CancellationToken): Promise<string[] | undefined> {
  const turn = pickers.then(() => (token?.isCancellationRequested ? undefined : pickAnswers(qs, token)));
  pickers = turn.catch(() => undefined);
  return turn;
}

async function pickAnswers(qs: AskQuestion[], token?: vscode.CancellationToken): Promise<string[] | undefined> {
  const answers: string[] = [];
  for (const q of qs) {
    type Pick = vscode.QuickPickItem & { own?: boolean };
    const items: Pick[] = [...(q.options ?? []).map(o => ({ label: o.label, detail: o.description })), { label: '$(edit) Type my own answer…', own: true }];
    const picked = q.multiSelect
      ? await vscode.window.showQuickPick(items, { title: `Agent question: ${q.question}`, canPickMany: true, ignoreFocusOut: true }, token)
      : await vscode.window.showQuickPick(items, { title: `Agent question: ${q.question}`, ignoreFocusOut: true }, token);
    if (!picked || token?.isCancellationRequested) { return undefined; }
    const list = Array.isArray(picked) ? picked : [picked];
    const own = list.some(p => p.own) ? await vscode.window.showInputBox({ title: q.question, ignoreFocusOut: true }, token) : undefined;
    answers.push([...list.filter(p => !p.own).map(p => p.label), own].filter(Boolean).join(', '));
  }
  return answers;
}

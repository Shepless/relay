import * as vscode from 'vscode';
import * as crypto from 'node:crypto';

import { appendNote } from './Knowledge';
import { projectAreas } from './AgentKnowledge';
import { log } from '../utils/Logger';

/** A note an agent proposed for one of its knowledge areas, waiting for the user. */
export interface PendingNote {
  id: string;
  agent: string;
  area: string;
  text: string;
  /** Where it came from (the chat's label), kept with the note. */
  from: string;
  createdAt: number;
}

const STORE_KEY = 'relay.pendingNotes';

/**
 * Notes agents propose (`propose_note`), kept until the user keeps, edits or drops each:
 * shown as a card in the chat where it was proposed and listed in the Team panel. Kept
 * notes go to the area's notes file. Saved per workspace.
 */
export class NoteInbox implements vscode.Disposable {
  private notes: PendingNote[];
  private readonly changed = new vscode.EventEmitter<void>();
  /** Notes proposed during a chat turn, shown as cards when it ends (by the turn's stream). */
  private readonly byTurn = new WeakMap<object, string[]>();
  readonly onDidChange = this.changed.event;

  constructor(private readonly state: vscode.Memento) {
    this.notes = state.get<PendingNote[]>(STORE_KEY) ?? [];
  }

  list(): PendingNote[] { return this.notes; }

  /**
   * Propose a note; returns what to tell the agent. `areas`: the agent's own areas (the
   * note must go to one of them; the first by default).
   */
  propose(agent: string, areas: string[], text: string, area: string | undefined, from: string, stream?: vscode.ChatResponseStream): { ok: boolean; report: string } {
    const note = text?.trim();
    if (!note) { return { ok: false, report: 'The note is empty.' }; }
    if (!areas.length) { return { ok: false, report: `${agent} has no knowledge areas, so there is nowhere to keep notes. Tell the user what you would note instead.` }; }
    const target = area ? areas.find(a => a.toLowerCase() === area.toLowerCase()) : areas[0];
    if (!target) { return { ok: false, report: `"${area}" is not one of your knowledge areas (${areas.join(', ')}).` }; }
    const p: PendingNote = { id: crypto.randomUUID().slice(0, 8), agent, area: target, text: note, from, createdAt: Date.now() };
    this.notes.push(p);
    this.save();
    log(`notes: ${agent} proposed a note for ${target} (${p.id})`);
    if (stream) { this.byTurn.set(stream, [...this.byTurn.get(stream) ?? [], p.id]); }
    return { ok: true, report: `Proposed for ${target}. The user decides whether to keep it; carry on with your work.` };
  }

  /**
   * At the end of a chat turn, a card per note proposed in it (and still waiting): shown
   * after the reply, where VS Code does not fold it in with the turn's steps.
   */
  showCards(stream: vscode.ChatResponseStream): void {
    for (const id of this.byTurn.get(stream) ?? []) {
      const p = this.notes.find(n => n.id === id);
      if (p) { this.card(stream, p); }
    }
    this.byTurn.delete(stream);
  }

  /** The card in the chat: the note, where it would go, and Keep / Edit / Drop. */
  private card(stream: vscode.ChatResponseStream, p: PendingNote): void {
    const quoted = p.text.split('\n').map(l => `> ${l}`).join('\n');
    stream.markdown(`\n\n**${p.agent} wants to remember** (knowledge area \`${p.area}\`)\n\n${quoted}\n\n`);
    stream.button({ title: 'Keep', command: 'relay.note.keep', arguments: [p.id] });
    stream.button({ title: 'Edit…', command: 'relay.note.edit', arguments: [p.id] });
    stream.button({ title: 'Drop', command: 'relay.note.drop', arguments: [p.id] });
  }

  /** Keep a note (as written, or as edited) in its area's notes file. */
  keep(id: string, text?: string): boolean {
    const p = this.notes.find(n => n.id === id);
    if (!p) { void vscode.window.showInformationMessage('Relay: that note was already kept or dropped.'); return false; }
    const area = projectAreas().find(a => a.name === p.area);
    if (!area) { void vscode.window.showWarningMessage(`Relay: the knowledge area "${p.area}" no longer exists.`); return false; }
    appendNote(area, text ?? p.text, `${p.agent}, ${p.from}`);
    this.remove(id);
    void vscode.window.setStatusBarMessage(`Relay: note kept in ${p.area}/notes.md`, 4000);
    return true;
  }

  async edit(id: string): Promise<void> {
    const p = this.notes.find(n => n.id === id);
    if (!p) { void vscode.window.showInformationMessage('Relay: that note was already kept or dropped.'); return; }
    const text = await vscode.window.showInputBox({ title: `Edit ${p.agent}'s note for ${p.area}`, value: p.text, prompt: 'Keep it as edited (Enter), or Escape to leave it waiting' });
    if (text?.trim()) { this.keep(id, text); }
  }

  drop(id: string): void {
    this.remove(id);
  }

  private remove(id: string): void {
    this.notes = this.notes.filter(n => n.id !== id);
    this.save();
  }

  private save(): void {
    void this.state.update(STORE_KEY, this.notes);
    this.changed.fire();
  }

  dispose(): void {
    this.changed.dispose();
  }
}

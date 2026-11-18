import * as vscode from 'vscode';
import { actionRow } from '../chat/ActionRow';
import * as crypto from 'node:crypto';

import { log, logError } from '../utils/Logger';

/** What agents propose for the user to approve. */
export type ReviewKind = 'note' | 'agent' | 'knowledge' | 'rules' | 'skills' | 'cleanup' | 'knowledge-update' | 'upgrade';

/** One proposal waiting for the user: a note, a new agent, or starter knowledge for an area. */
export interface ReviewItem {
  id: string;
  kind: ReviewKind;
  /** The agent that proposed it. */
  agent: string;
  /** "Maths-Expert wants to remember", "New expert: LTX-Trainer", ... */
  title: string;
  /** What it is, for the Team panel (plain text). */
  summary: string;
  /** Where it came from (the chat's label). */
  from: string;
  createdAt: number;
  /** The proposal itself (its shape depends on `kind`). */
  payload: unknown;
}

/** What each kind does on Keep, Edit and in its card. */
export interface ReviewHandler {
  /** Button labels: [keep, edit] (Drop is always there). */
  labels: [string, string];
  /** Markdown for the card in the chat (the title is added above it). */
  card(item: ReviewItem): string;
  /** Apply it; an error message instead when it cannot be. */
  keep(item: ReviewItem): Promise<string | undefined>;
  /** Edit before keeping (a form, an input box, a preview). True when it was kept meanwhile. */
  edit(item: ReviewItem): Promise<boolean>;
}

const STORE_KEY = 'relay.reviewInbox';

/**
 * Proposals agents make (`propose_note`, `propose_agent`, `propose_knowledge`), kept until
 * the user keeps, edits or drops each: shown as cards after the chat turn that made them
 * and listed in the Team panel. Saved per workspace.
 */
export class ReviewInbox implements vscode.Disposable {
  private items: ReviewItem[];
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  /** Proposals made during a chat turn, shown as cards when it ends (by the turn's stream). */
  private readonly byTurn = new WeakMap<object, string[]>();
  private readonly handlers = new Map<ReviewKind, ReviewHandler>();

  constructor(private readonly state: vscode.Memento) {
    this.items = state.get<ReviewItem[]>(STORE_KEY) ?? [];
  }

  register(kind: ReviewKind, handler: ReviewHandler): void {
    this.handlers.set(kind, handler);
  }

  list(): Array<ReviewItem & { labels: [string, string] }> {
    return this.items.map(i => ({ ...i, labels: this.handlers.get(i.kind)?.labels ?? ['Keep', 'Edit…'] }));
  }

  get(id: string): ReviewItem | undefined {
    return this.items.find(i => i.id === id);
  }

  /** Add a proposal; its card is shown when the turn that made it ends (`stream`). */
  add(item: Omit<ReviewItem, 'id' | 'createdAt'>, stream?: vscode.ChatResponseStream): ReviewItem {
    const full: ReviewItem = { ...item, id: crypto.randomUUID().slice(0, 8), createdAt: Date.now() };
    this.items.push(full);
    this.save();
    log(`review: ${item.agent} proposed ${item.kind} "${item.title}" (${full.id})`);
    if (stream) { this.byTurn.set(stream, [...this.byTurn.get(stream) ?? [], full.id]); }
    return full;
  }

  /** At the end of a chat turn, a card per proposal made in it (still waiting), after the reply. */
  showCards(stream: vscode.ChatResponseStream): void {
    for (const id of this.byTurn.get(stream) ?? []) {
      const item = this.get(id);
      const h = item && this.handlers.get(item.kind);
      if (!item || !h) { continue; }
      stream.markdown(`\n\n**${item.title}**\n\n${h.card(item)}\n\n`);
      actionRow(stream, [
        { title: h.labels[0], command: 'relay.review.keep', arguments: [id] },
        { title: h.labels[1], command: 'relay.review.edit', arguments: [id] },
        { title: 'Drop', command: 'relay.review.drop', arguments: [id] },
      ]);
    }
    this.byTurn.delete(stream);
  }

  /** Cards being kept or edited: a second choice on one waits for the first (no note kept twice). */
  private readonly deciding = new Set<string>();

  async keep(id: string): Promise<boolean> {
    const item = this.get(id);
    if (!item) { void vscode.window.showInformationMessage('Relay: that proposal was already kept or dropped.'); return false; }
    if (this.deciding.has(id)) { void vscode.window.showInformationMessage('Relay: that proposal is being decided (finish or close its editor first).'); return false; }
    const error = await this.apply(item);
    if (error) { void vscode.window.showWarningMessage(`Relay: ${error}`); return false; }
    return true;
  }

  /** Keep one item (removed when kept); its error message when it could not be. */
  private async apply(item: ReviewItem): Promise<string | undefined> {
    this.deciding.add(item.id);
    try {
      const h = this.handlers.get(item.kind);
      const error = h ? await h.keep(item).catch(e => { logError(`review: keeping ${item.kind} failed`, e); return String(e?.message ?? e); }) : 'Unknown proposal.';
      if (!error) { this.remove(item.id); }
      return error;
    } finally { this.deciding.delete(item.id); }
  }

  /**
   * Keep every waiting item, in the order they were added (an upgrade's pack cards run before
   * its Lead and workflow cards). Items being decided elsewhere are skipped.
   */
  async keepAll(): Promise<{ kept: number; errors: string[] }> {
    let kept = 0;
    const errors: string[] = [];
    for (const item of [...this.items]) {
      if (this.deciding.has(item.id) || !this.get(item.id)) { continue; }
      const error = await this.apply(item);
      if (error) { errors.push(`${item.title}: ${error}`); } else { kept++; }
    }
    return { kept, errors };
  }

  /** Drop every waiting item (not those being decided). */
  dropAll(): void {
    this.items = this.items.filter(i => this.deciding.has(i.id));
    this.save();
  }

  async edit(id: string): Promise<void> {
    const item = this.get(id);
    if (!item) { void vscode.window.showInformationMessage('Relay: that proposal was already kept or dropped.'); return; }
    if (this.deciding.has(id)) { void vscode.window.showInformationMessage('Relay: that proposal is being decided (finish or close its editor first).'); return; }
    this.deciding.add(id);
    try {
      if (await this.handlers.get(item.kind)?.edit(item)) { this.remove(id); }
    } finally { this.deciding.delete(id); }
  }

  drop(id: string): void {
    if (this.deciding.has(id)) { void vscode.window.showInformationMessage('Relay: that proposal is being decided (finish or close its editor first).'); return; }
    this.remove(id);
  }

  /** A proposal kept from elsewhere (the agent editor saved a proposed agent). */
  done(id: string): void {
    this.remove(id);
  }

  private remove(id: string): void {
    this.items = this.items.filter(i => i.id !== id);
    this.save();
  }

  private save(): void {
    void this.state.update(STORE_KEY, this.items);
    this.changed.fire();
  }

  dispose(): void {
    this.changed.dispose();
  }
}

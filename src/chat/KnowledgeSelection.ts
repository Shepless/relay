import { EventEmitter } from 'node:events';

/**
 * Knowledge Packs pinned onto Relay chats. A pin stays until it is removed,
 * so every turn includes the pack whatever the resolver would pick.
 */
export class KnowledgeSelection extends EventEmitter {
  private readonly pinned = new Set<string>();

  get(): string[] {
    return [...this.pinned];
  }

  has(name: string): boolean {
    return this.pinned.has(name);
  }

  /** Replaces the pins with these names (blank names and duplicates dropped). */
  set(names: string[]): void {
    this.pinned.clear();
    for (const n of names) { if (n) { this.pinned.add(n); } }
    this.emit('changed');
  }

  /** Pins or unpins one pack; returns whether it is pinned now. */
  toggle(name: string): boolean {
    if (this.pinned.has(name)) { this.pinned.delete(name); } else { this.pinned.add(name); }
    this.emit('changed');
    return this.pinned.has(name);
  }

  clear(): void {
    if (!this.pinned.size) { return; }
    this.pinned.clear();
    this.emit('changed');
  }
}

/** Short picker label for the pinned packs, e.g. "chat-surface +1". */
export function knowledgeLabel(names: string[]): string {
  return names.length > 1 ? `${names[0]} +${names.length - 1}` : names[0] ?? 'Knowledge';
}

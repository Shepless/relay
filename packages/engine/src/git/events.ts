export type RepoEvent =
  | { type: 'working_tree.dirty'; path: string }
  | { type: 'head.changed'; path: string }
  | { type: 'worktree.changed'; path: string }
  | { type: 'branch.moved'; branch: string };

type Listener = (event: RepoEvent) => void;

/** One per project. A failed observer must never turn a successful git operation into a failed merge. */
export class RepoEventBus {
  private listeners = new Set<Listener>();
  private closed = false;

  on(listener: Listener): () => void {
    if (!this.closed) this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: RepoEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error('relay-engine: git observer failed', error);
      }
    }
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
  }
}

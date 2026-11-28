import type { Clock, StoreCore } from './StoreCore';

/**
 * Small things remembered for one project between runs (the store is the project's own), each under a key as
 * one JSON value. What the VS Code extension kept in its workspace state lives here in the app.
 */
export class ProjectState {
  constructor(
    private readonly core: StoreCore,
    private readonly clock: Clock,
  ) {}

  get<T>(key: string): T | undefined {
    const row = this.core.get<{ json: string }>('SELECT json FROM project_state WHERE key = ?', key);
    if (!row) {
      return undefined;
    }
    try {
      return JSON.parse(row.json) as T;
    } catch {
      return undefined;
    }
  }

  set(key: string, value: unknown): void {
    this.core.transaction(() => {
      if (value === undefined) {
        this.core.run('DELETE FROM project_state WHERE key = ?', key);
      } else {
        this.core.run('INSERT INTO project_state (key, json, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, at = excluded.at', key, JSON.stringify(value), this.clock.now());
      }
      this.core.emit({ table: 'project_state', op: 'update', id: key });
    });
  }

  /** Every key held, with its value. */
  all(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const row of this.core.all<{ key: string; json: string }>('SELECT key, json FROM project_state ORDER BY key')) {
      try {
        out[row.key] = JSON.parse(row.json);
      } catch {
        // (a value that can't be read is left out, never thrown)
      }
    }
    return out;
  }
}

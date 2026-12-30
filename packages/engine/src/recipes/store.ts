// The run recipe as `project.db` keeps them: whole, in `standing_consents`, beside the one field the host
// or the pipeline runs on.
import type { SqlConnection } from '@relay-v3/storage';

const KEY = 'recipe:run';
const LABEL = 'Run recipe';
const READ = 'SELECT value FROM standing_consents WHERE key = ?';
const WRITE = `INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (key) DO UPDATE SET label = excluded.label, value = excluded.value`;

export class RecipeStore {
  constructor(private readonly conn: SqlConnection) {}

  /** The saved recipe, or null when none is saved; one that does not parse throws. */
  read(): Record<string, unknown> | null {
    const row = this.conn.prepare(READ).get(KEY) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as Record<string, unknown> | null) : null;
  }

  /** Replaces the saved recipe whole. */
  save(recipe: Record<string, unknown>, at: number): void {
    this.conn.transaction(() => {
      this.conn.prepare(WRITE).run(KEY, LABEL, JSON.stringify(recipe), at);
      this.conn.changed('standing_consents', KEY);
    });
  }
}

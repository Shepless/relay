// The run and build recipes as `project.db` keeps them: whole, in `standing_consents`, beside the one field the host
// or the pipeline runs on.
import type { SqlConnection } from '@relay-v3/storage';

export type RecipeKind = 'run' | 'build';

const RECIPES = { run: { key: 'recipe:run', label: 'Run recipe' }, build: { key: 'recipe:build', label: 'Build recipe' } } as const;
const READ = 'SELECT value FROM standing_consents WHERE key = ?';
const WRITE = `INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (key) DO UPDATE SET label = excluded.label, value = excluded.value`;

export class RecipeStore {
  constructor(private readonly conn: SqlConnection) {}

  /** The saved recipe, or null when none is saved; one that does not parse throws. */
  read(kind: RecipeKind): Record<string, unknown> | null {
    const row = this.conn.prepare(READ).get(RECIPES[kind].key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as Record<string, unknown> | null) : null;
  }

  /** Replaces the saved recipe whole. */
  save(kind: RecipeKind, recipe: Record<string, unknown>, at: number): void {
    const { key, label } = RECIPES[kind];
    this.conn.transaction(() => {
      this.conn.prepare(WRITE).run(key, label, JSON.stringify(recipe), at);
      this.conn.changed('standing_consents', key);
    });
  }
}

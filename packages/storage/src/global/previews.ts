import type { RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { flag, writeOne } from './write';

type PreviewState = RpcOutput<'preview.status'>['state'];

interface Preview {
  readonly projectId: string;
  readonly state: PreviewState;
  readonly url: string | null;
  /** "Keep running": idle auto-stop leaves a pinned preview alone. */
  readonly pinned: boolean;
  readonly recipe: string | null;
  readonly lastActiveAt: number | null;
}

type PreviewRow = Omit<Preview, 'pinned'> & { pinned: number };

/** The `previews` table: each project's product preview, as `PreviewManager` last left it. */
export class Previews {
  constructor(private readonly conn: SqlConnection) {}

  get(projectId: string): Preview | undefined {
    const row = this.conn
      .prepare(`SELECT project_id AS projectId, state, url, pinned, recipe, last_active_at AS lastActiveAt
        FROM previews WHERE project_id = ?`)
      .get(projectId) as PreviewRow | undefined;
    return row && { ...row, pinned: row.pinned === 1 };
  }

  /** Writes the project's whole preview row, creating it on first use. */
  save(preview: Preview): void {
    writeOne(
      this.conn,
      'previews',
      preview.projectId,
      `INSERT INTO previews (project_id, state, url, pinned, recipe, last_active_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (project_id) DO UPDATE SET state = excluded.state, url = excluded.url, pinned = excluded.pinned,
          recipe = excluded.recipe, last_active_at = excluded.last_active_at`,
      preview.projectId,
      preview.state,
      preview.url,
      flag(preview.pinned),
      preview.recipe,
      preview.lastActiveAt,
    );
  }

  /** Projects whose preview is starting or running, not pinned, and last active before `before`: what idle auto-stop stops. */
  idle(before: number): string[] {
    const rows = this.conn
      .prepare(`SELECT project_id AS projectId FROM previews
        WHERE state IN ('starting', 'running') AND pinned = 0 AND last_active_at < ? ORDER BY last_active_at`)
      .all(before) as { projectId: string }[];
    return rows.map((row) => row.projectId);
  }
}

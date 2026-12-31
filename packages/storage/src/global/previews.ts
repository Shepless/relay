import { legacyRecipeToConfig, previewConfig, type PreviewConfig, type RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { PendingHandoffs } from './pending-handoffs';
import { flag } from './write';

type PreviewState = RpcOutput<'preview.status'>['state'];

interface Preview {
  readonly projectId: string;
  readonly state: PreviewState;
  readonly url: string | null;
  /** "Keep running": idle auto-stop leaves a pinned preview alone. */
  readonly pinned: boolean;
  /** What the preview runs; null until one is saved. */
  readonly config: PreviewConfig | null;
  readonly lastActiveAt: number | null;
}

interface PreviewRow {
  readonly projectId: string;
  readonly state: PreviewState;
  readonly url: string | null;
  readonly pinned: number;
  readonly recipe: string | null;
  readonly configJson: string | null;
  readonly lastActiveAt: number | null;
}

/**
 * The config a row holds: its saved JSON, else (none saved, or the JSON no longer fits the contract, as after a
 * rollback or a hand edit) the one its legacy recipe text means; null when it has neither.
 */
function configOf({ configJson, recipe }: Pick<PreviewRow, 'configJson' | 'recipe'>): PreviewConfig | null {
  if (configJson !== null) {
    try {
      const parsed = previewConfig.safeParse(JSON.parse(configJson));
      if (parsed.ok) return parsed.value;
    } catch {
      // unreadable JSON falls back to the recipe below
    }
  }
  return recipe !== null && recipe.trim() !== '' ? legacyRecipeToConfig(recipe) : null;
}

/** The short command-like summary of `config` kept in the legacy `recipe` column, for a rolled-back release to run. */
function recipeSummary(config: PreviewConfig | null): string | null {
  if (config === null) return null;
  switch (config.kind) {
    case 'web-process':
      return (config.services.find((service) => service.entry === true) ?? config.services[0])?.command ?? null;
    case 'web-compose':
      return config.composeFile;
    case 'console':
      return [config.command, ...(config.args ?? [])].join(' ');
    case 'external':
      return config.url ?? config.integrationKey;
  }
}

/** The `previews` table: each project's product preview, as `PreviewManager` last left it. */
export class Previews {
  constructor(private readonly conn: SqlConnection) {}

  get(projectId: string): Preview | undefined {
    const row = this.conn
      .prepare(`SELECT project_id AS projectId, state, url, pinned, recipe, config_json AS configJson, last_active_at AS lastActiveAt
        FROM previews WHERE project_id = ?`)
      .get(projectId) as PreviewRow | undefined;
    return row && { projectId: row.projectId, state: row.state, url: row.url, pinned: row.pinned === 1, config: configOf(row), lastActiveAt: row.lastActiveAt };
  }

  /** Returns the new failure only after both the preview and its handoff commit. */
  save(preview: Preview, failure?: { occurredAt: number; detail: string } | null): string | undefined {
    const { projectId, state, url, pinned, config, lastActiveAt } = preview;
    return this.conn.transaction(() => {
      let detail: string | undefined;
      // A refused start restores the previous state without reporting a new crash.
      let occurrence: number | null = null;
      let activity = lastActiveAt;
      if (state === 'failed' && failure !== null && this.conn.prepare(
        "SELECT 1 FROM previews WHERE project_id = ? AND state IN ('starting', 'running')",
      ).get(projectId)) {
        const occurredAt = failure?.occurredAt ?? Date.now();
        const pending = new PendingHandoffs(this.conn, () => occurredAt);
        const bytes = Buffer.allocUnsafe(2048);
        // Buffer.write stops before a partial UTF-8 character at the database limit.
        const length = bytes.write(failure?.detail ?? 'The preview failed');
        detail = bytes.toString('utf8', 0, length);
        occurrence = pending.enqueuePreview(projectId, occurredAt, detail);
        activity = occurredAt;
      }
      this.conn.prepare(`INSERT INTO previews (project_id, state, url, pinned, recipe, config_json, last_active_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (project_id) DO UPDATE SET state = excluded.state, url = excluded.url, pinned = excluded.pinned,
          recipe = excluded.recipe, config_json = excluded.config_json,
          last_active_at = CASE WHEN previews.state = 'failed' AND excluded.state = 'failed'
            THEN previews.last_active_at ELSE excluded.last_active_at END,
          failure_occurrence = COALESCE(?, previews.failure_occurrence)`)
        .run(projectId, state, url, flag(pinned), recipeSummary(config), config === null ? null : JSON.stringify(config),
          activity, occurrence);
      this.conn.changed('previews', projectId);
      return detail;
    });
  }

  /** Keep the occurrence available to Inbox even after the pending page has been acknowledged. */
  failed(): { projectId: string; failureOccurrence: number; lastActiveAt: number | null }[] {
    return this.conn.prepare(`SELECT project_id AS projectId, failure_occurrence AS failureOccurrence,
      last_active_at AS lastActiveAt FROM previews WHERE state = 'failed'`).all() as ReturnType<Previews['failed']>;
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

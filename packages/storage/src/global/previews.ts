import { legacyRecipeToConfig, previewConfig, type PreviewConfig, type RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { flag, writeOne } from './write';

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

  /** Writes the project's whole preview row, creating it on first use. */
  save(preview: Preview): void {
    writeOne(
      this.conn,
      'previews',
      preview.projectId,
      `INSERT INTO previews (project_id, state, url, pinned, recipe, config_json, last_active_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (project_id) DO UPDATE SET state = excluded.state, url = excluded.url, pinned = excluded.pinned,
          recipe = excluded.recipe, config_json = excluded.config_json, last_active_at = excluded.last_active_at`,
      preview.projectId,
      preview.state,
      preview.url,
      flag(preview.pinned),
      recipeSummary(preview.config),
      preview.config === null ? null : JSON.stringify(preview.config),
      preview.lastActiveAt,
    );
  }

  /** Every preview that crashed or could not come up, with when it was last active. */
  failed(): { readonly projectId: string; readonly lastActiveAt: number | null }[] {
    return this.conn.prepare("SELECT project_id AS projectId, last_active_at AS lastActiveAt FROM previews WHERE state = 'failed'").all() as unknown as {
      projectId: string;
      lastActiveAt: number | null;
    }[];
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

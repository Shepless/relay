import type { EngineToServer } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { writeOne } from './write';

/** What /all shows of a project without waking its engine: exactly the `sync.summary` an engine sends. */
type ProjectSummary = Extract<EngineToServer, { type: 'sync.summary' }>['summary'];

interface Project {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly position: number;
  readonly createdAt: number;
  readonly summary: ProjectSummary;
  /** The custom icon's content hash and type; null when the project has none. */
  readonly icon: { readonly version: string; readonly mime: string } | null;
}

type ProjectRow = Omit<Project, 'summary' | 'icon'> & Omit<ProjectSummary, 'architectureEnabled'> & {
  readonly architectureEnabled: number;
  readonly iconVersion: string | null;
  readonly iconMime: string | null;
};

const COLUMNS = `id, name, path, position, created_at AS createdAt, title, active_count AS active, queued_count AS queued,
  release_ready_count AS releaseReady, updated_at AS updatedAt, architecture_enabled AS architectureEnabled,
  icon_version AS iconVersion, icon_mime AS iconMime`;

const toProject = ({ id, name, path, position, createdAt, architectureEnabled, iconVersion, iconMime, ...summary }: ProjectRow): Project => ({
  id, name, path, position, createdAt,
  icon: iconVersion === null || iconMime === null ? null : { version: iconVersion, mime: iconMime },
  summary: architectureEnabled === 1 ? { ...summary, architectureEnabled: true } : summary,
});

/** The `projects` table: the projects this host manages, in the owner's order. */
export class Projects {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /** Adds the project with an empty summary titled by its name, until its engine sends one. */
  add(project: { id: string; name: string; path: string; position: number }): void {
    const now = this.now();
    writeOne(
      this.conn,
      'projects',
      project.id,
      'INSERT INTO projects (id, name, path, position, created_at, title, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      project.id,
      project.name,
      project.path,
      project.position,
      now,
      project.name,
      now,
    );
  }

  get(id: string): Project | undefined {
    const row = this.conn.prepare(`SELECT ${COLUMNS} FROM projects WHERE id = ?`).get(id) as ProjectRow | undefined;
    return row && toProject(row);
  }

  list(): Project[] {
    return (this.conn.prepare(`SELECT ${COLUMNS} FROM projects ORDER BY position, id`).all() as unknown as ProjectRow[]).map(toProject);
  }

  /** How many projects this host manages, counted by SQLite. */
  count(): number {
    return (this.conn.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n;
  }

  /** Stores the summary an engine sent; true when the project exists. */
  setSummary(id: string, summary: ProjectSummary): boolean {
    return writeOne(
      this.conn,
      'projects',
      id,
      `UPDATE projects SET title = ?, active_count = ?, queued_count = ?, release_ready_count = ?, updated_at = ?, architecture_enabled = ?
        WHERE id = ?`,
      summary.title,
      summary.active,
      summary.queued,
      summary.releaseReady,
      summary.updatedAt,
      summary.architectureEnabled ? 1 : 0,
      id,
    );
  }

  /** Renames the project (its folder and ID stay); true when the project exists. */
  rename(id: string, name: string): boolean {
    return writeOne(this.conn, 'projects', id, 'UPDATE projects SET name = ?, title = ? WHERE id = ?', name, name, id);
  }

  /** Records the project's custom icon, or (null) that it has none; true when the project exists. */
  setIcon(id: string, icon: Project['icon']): boolean {
    return writeOne(
      this.conn,
      'projects',
      id,
      'UPDATE projects SET icon_version = ?, icon_mime = ? WHERE id = ?',
      icon?.version ?? null,
      icon?.mime ?? null,
      id,
    );
  }

  /** Removes the project with its preview and leases; true when it existed. */
  remove(id: string): boolean {
    return writeOne(this.conn, 'projects', id, 'DELETE FROM projects WHERE id = ?', id);
  }
}

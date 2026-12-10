import { createHash } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SqlConnection } from '../migrations/runner';
import {
  type CheckRow,
  type ChecklistRow,
  type DependencyRow,
  type IndexLine,
  type MilestoneRow,
  milestonePath,
  renderMilestone,
  renderSlice,
  type SliceRow,
  slicePath,
} from './markdown';

/** One file to bring up to date: its content, or null when its entity is gone and the file goes too. */
interface FileWrite {
  readonly path: string;
  readonly content: string | null;
}

/** The ids bound as one JSON array, so a whole dirty set is read in one statement per table. */
const IDS = 'SELECT value FROM json_each(?)';

/**
 * Exports the roadmap to Markdown under `records/`, writing only the files of slices and milestones a committed change
 * touched. Feed it every committed change (`conn.onChange(exporter.noteChange)`): `('slices', id)` marks that slice's
 * file dirty and `('milestones', id)` that milestone's index; other tables are ignored. Dirty files are written off the
 * write path, once per turn of the event loop however many changes arrived; `flush()` writes them now.
 */
export class RoadmapExporter {
  private readonly slices = new Set<string>();
  private readonly milestones = new Set<string>();
  private scheduled = false;
  private running: Promise<void> = Promise.resolve();
  /** The hash of the content this exporter last wrote to each file, so a file rendered the same is not written again. */
  private readonly written = new Map<string, string>();

  /** `onError` receives a failed background export; its files stay dirty for the next flush. */
  constructor(
    private readonly conn: SqlConnection,
    private readonly recordsDir: string,
    private readonly onError: (error: unknown) => void,
  ) {}

  readonly noteChange = ({ table, entityId }: { readonly table: string; readonly entityId: string | number }): void => {
    const dirty = table === 'slices' ? this.slices : table === 'milestones' ? this.milestones : undefined;
    if (!dirty) return;
    dirty.add(String(entityId));
    this.schedule();
  };

  /** Writes every dirty file now, after any export already running; rejects if a write fails. */
  flush(): Promise<void> {
    const next = this.running.then(() => this.exportDirty());
    this.running = next.catch(() => undefined); // the caller sees the failure; the next flush still runs
    return next;
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.flush().catch(this.onError);
    });
  }

  private async exportDirty(): Promise<void> {
    const slices = drain(this.slices);
    const milestones = drain(this.milestones);
    if (slices.length === 0 && milestones.length === 0) return;
    try {
      const files = [...this.sliceFiles(slices), ...this.milestoneFiles(milestones)].filter((file) => this.differs(file));
      const folders = new Set(files.filter((file) => file.content !== null).map((file) => dirname(join(this.recordsDir, file.path))));
      await Promise.all([...folders].map((folder) => mkdir(folder, { recursive: true })));
      await Promise.all(files.map((file) => this.apply(file)));
    } catch (error) {
      for (const id of slices) this.slices.add(id);
      for (const id of milestones) this.milestones.add(id);
      throw error;
    }
  }

  private sliceFiles(ids: readonly string[]): FileWrite[] {
    if (ids.length === 0) return [];
    const json = JSON.stringify(ids);
    const rows = this.all<SliceRow>(`SELECT id, title, slice_kind AS kind, state, spec_markdown AS spec FROM slices WHERE id IN (${IDS})`, json);
    const dependsOn = groupBySlice(this.all<DependencyRow>(
      `SELECT slice_id AS sliceId, depends_on_id AS dependsOnId FROM slice_dependencies WHERE slice_id IN (${IDS}) ORDER BY slice_id, depends_on_id`, json));
    const checks = groupBySlice(this.all<CheckRow>(
      `SELECT slice_id AS sliceId, check_key AS key, text, proof, met FROM acceptance_checks WHERE slice_id IN (${IDS}) ORDER BY slice_id, position`, json));
    const checklist = groupBySlice(this.all<ChecklistRow>(
      `SELECT slice_id AS sliceId, text, done FROM slice_checklist WHERE slice_id IN (${IDS}) ORDER BY slice_id, position`, json));
    const found = new Map(rows.map((row) => [row.id, row]));
    return ids.map((id) => {
      const slice = found.get(id);
      const parts = { dependsOn: dependsOn.get(id) ?? [], checks: checks.get(id) ?? [], checklist: checklist.get(id) ?? [] };
      return { path: slicePath(id), content: slice ? renderSlice(slice, parts) : null };
    });
  }

  private milestoneFiles(ids: readonly string[]): FileWrite[] {
    if (ids.length === 0) return [];
    const json = JSON.stringify(ids);
    const rows = this.all<MilestoneRow>(`SELECT id, code, title, goal FROM milestones WHERE id IN (${IDS})`, json);
    const lines = groupBy(this.all<IndexLine>(
      `SELECT milestone_id AS milestoneId, id, title, state FROM slices WHERE milestone_id IN (${IDS}) ORDER BY milestone_id, position, id`, json),
    (line) => line.milestoneId);
    const found = new Map(rows.map((row) => [row.id, row]));
    return ids.map((id) => {
      const milestone = found.get(id);
      return { path: milestonePath(id), content: milestone ? renderMilestone(milestone, lines.get(id) ?? []) : null };
    });
  }

  private all<T>(sql: string, json: string): T[] {
    return this.conn.prepare(sql).all(json) as unknown as T[];
  }

  /** Whether `file` is to be removed, or holds other content than this exporter last wrote to it. */
  private differs({ path, content }: FileWrite): boolean {
    return content === null || this.written.get(path) !== hashOf(content);
  }

  /** Replaces the file whole (written beside it, then renamed over it), or removes it. */
  private async apply({ path, content }: FileWrite): Promise<void> {
    const target = join(this.recordsDir, path);
    this.written.delete(path); // until the new content is in place, the file is not known to hold either
    if (content === null) return rm(target, { force: true });
    const temporary = join(dirname(target), `.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
    try {
      await writeFile(temporary, content);
      await rename(temporary, target);
      this.written.set(path, hashOf(content));
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

/** The digest a file's content is remembered by. */
function hashOf(content: string): string {
  return createHash('sha256').update(content).digest('base64');
}

/** The members of `set`, which is left empty. */
function drain(set: Set<string>): string[] {
  const members = [...set];
  set.clear();
  return members;
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}

const groupBySlice = <T extends { readonly sliceId: string }>(rows: readonly T[]): Map<string, T[]> => groupBy(rows, (row) => row.sliceId);

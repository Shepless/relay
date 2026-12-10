/** What one migrated project holds, counted in its fresh `project.db` and `blobs/`. */
interface ProjectCounts {
  milestones: number;
  slices: number;
  releases: number;
  runs: number;
  dispatches: number;
  turns: number;
  items: number;
  blobs: number;
  /** Knowledge packs written under `knowledge/` from the v2 knowledge folder. */
  knowledgePacks: number;
}

/** One v2 project as migrated: where it came from and what it holds now. */
export interface ProjectReport {
  readonly id: string;
  readonly v2SchemaVersion: number;
  readonly counts: ProjectCounts;
  /** Raw items of worker sessions past the retention window, dropped after migration (their sessions and turns stay). */
  readonly pruned: { readonly sessions: number; readonly items: number };
  /** The v2 store's size against the migrated `project.db` (vacuumed) and the payloads moved to blobs/. */
  readonly sizes: { readonly v2Bytes: number; readonly dbBytes: number; readonly blobBytes: number };
  /** v2 tables with rows that this core does not carry (each is named so nothing is dropped unseen). */
  readonly notCarried: string[];
}

/**
 * The structured migration report: everything the migrator healed, dropped, stripped or retired, one plain line or
 * name each, so the owner can see what changed between v2 and v3 without reading either store.
 */
export interface MigrationReport {
  /** Each healed or skipped v2 fact (a `'relay'` mail sender, a dangling `runs.spec_path`, an unknown runner…). */
  readonly anomalies: string[];
  /** v2 settings v3 has no place for, by key. */
  readonly droppedSettings: string[];
  /** Per agent, the model-routing front-matter keys v3 agents no longer carry. */
  readonly strippedAgentKeys: Record<string, string[]>;
  /** The v2 tables retired outright: the empty ones and the shadow copies of facts kept elsewhere. */
  readonly retiredTables: string[];
  workflows: number;
  readonly projects: ProjectReport[];
}

export function emptyReport(): MigrationReport {
  return { anomalies: [], droppedSettings: [], strippedAgentKeys: {}, retiredTables: [], workflows: 0, projects: [] };
}

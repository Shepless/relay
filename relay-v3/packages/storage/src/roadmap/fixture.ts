// Test-only: never imported by a program.
import type { DatabaseSync } from 'node:sqlite';
import type { SqlConnection } from '../index';
import { migratedProjectDb } from '../project/fixture';

/** A `(table, entityId)` a store announced for the change bus. */
export type Announced = readonly [table: string, entityId: string | number];

/** A migrated, in-memory `project.db` holding the roadmap {@link seedRoadmap} writes. */
export function roadmapDb(): DatabaseSync {
  const db = migratedProjectDb();
  seedRoadmap(db);
  return db;
}

/**
 * Writes the roadmap at its benchmark size into a migrated `db`: 10 milestones (`m01`..`m10`) and 300 slices
 * (`s001`..`s300`, spread evenly, each at revision 1) with one task and one acceptance check apiece.
 */
export function seedRoadmap(db: DatabaseSync): void {
  db.exec(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10)
    INSERT INTO milestones (id, title, position, created_at, updated_at) SELECT printf('m%02d', i), 'Milestone ' || i, i, 1, 1 FROM n;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
    INSERT INTO slices (id, milestone_id, title, position, created_at, updated_at)
      SELECT printf('s%03d', i), printf('m%02d', (i - 1) % 10 + 1), 'Slice ' || i, i, 1, 1 FROM n;
    INSERT INTO slice_checklist (slice_id, position, text) SELECT id, 1, 'Build ' || title FROM slices;
    INSERT INTO acceptance_checks (slice_id, check_key, position, text) SELECT id, 'works', 1, title || ' works' FROM slices;
  `);
}

/**
 * `db` in the shape a store takes, with no statement cache, so every statement a store runs goes through `db` itself:
 * hand it the counting handle `withinBudget` gives and each query is counted and its plan checked. Each change a
 * store announces is pushed onto `announced` (on commit, as a real connection announces it).
 */
export function plainConnection(db: DatabaseSync, announced: Announced[] = []): SqlConnection {
  let pending: Announced[] = [];
  return {
    db,
    prepare: (sql) => db.prepare(sql),
    transaction<T>(work: () => T): T {
      db.exec('BEGIN IMMEDIATE');
      pending = [];
      try {
        const result = work();
        db.exec('COMMIT');
        announced.push(...pending);
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    changed: (table, entityId) => pending.push([table, entityId]),
  };
}

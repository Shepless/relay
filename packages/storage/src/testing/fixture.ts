import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../index';

const MILESTONES = 10;
const SLICES = 300;

/**
 * An in-memory database built from `schemaSql`, holding 10 milestones and 300 slices spread evenly over them.
 * Deterministic: ids, titles and positions depend only on their index (`m01`, `s001` in `m01`, ...).
 */
export function buildSliceFixture(schemaSql: string): DatabaseSync {
  const db = openDatabase(':memory:');
  db.exec(schemaSql);
  const milestone = db.prepare('INSERT INTO milestones (id, title, position) VALUES (?, ?, ?)');
  const slice = db.prepare('INSERT INTO slices (id, milestone_id, title, position) VALUES (?, ?, ?, ?)');
  db.exec('BEGIN');
  for (let m = 1; m <= MILESTONES; m += 1) milestone.run(milestoneId(m), `Milestone ${m}`, m);
  for (let s = 1; s <= SLICES; s += 1) {
    const m = ((s - 1) % MILESTONES) + 1;
    slice.run(`s${String(s).padStart(3, '0')}`, milestoneId(m), `Slice ${s}`, s);
  }
  db.exec('COMMIT');
  return db;
}

const milestoneId = (m: number): string => `m${String(m).padStart(2, '0')}`;

import { subsystemOwners, type SubsystemOwner } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';

type Rule = { pattern: string; current: number; ceiling: number };
type Root = { root: string; forbidden: string[] };
type SavedOwner = SubsystemOwner & { counts: Rule[] };
// The engine supplies the pinned scan separately from the approved, strictly parsed proposal.
type Observations = ReadonlyMap<string, ReadonlyMap<string, number>>;

function observed(scan: Observations, id: string, pattern: string, ceiling: number): Rule {
  const current = scan.get(id)?.get(pattern);
  if (current === undefined || !Number.isSafeInteger(current) || current < 0) {
    throw new Error('Missing or invalid module count');
  }
  return { pattern, current, ceiling: Math.min(current, ceiling) };
}

function ruleKeys(row: SubsystemOwner) {
  const paths = row.paths.toSorted();
  return (pattern: string) => [JSON.stringify([row.id, pattern]), JSON.stringify([paths, pattern])];
}

function requireTarget(base: string) {
  if (typeof base !== 'string' || !base.trim()) throw new Error('Missing module target');
}

function stage(rows: readonly SubsystemOwner[], previous: SavedOwner[], scan: Observations) {
  // Retain lows through path edits by ID and through ID replacement by unchanged scope.
  const lows = new Map<string, number>();
  for (const row of previous) {
    const keys = ruleKeys(row);
    for (const { pattern, ceiling } of row.counts) {
      for (const key of keys(pattern)) {
        lows.set(key, Math.min(lows.get(key) ?? ceiling, ceiling));
      }
    }
  }
  return rows.map(row => {
    const keys = ruleKeys(row);
    const rules = row.protectedPatterns.map(pattern => {
      const ceiling = Math.min(...keys(pattern).map(key => lows.get(key) ?? Infinity));
      return observed(scan, row.id, pattern, ceiling);
    });
    const roots = row.pureRoots.map(({ path, forbiddenPatterns }) => ({ root: path, forbidden: forbiddenPatterns }));
    return { id: row.id, job: row.job, paths: row.paths, rules, roots };
  });
}

export class OwnersStore {
  constructor(private readonly conn: SqlConnection) {}

  read() {
    const records = this.conn.prepare(`
      SELECT s.owners_rev, s.owners_configured, s.owners_base, o.id, o.job, o.paths_json, o.protected_json, o.pure_roots_json
      FROM project_settings s LEFT JOIN code_owners o ON o.position >= 0
      WHERE s.id = 1 ORDER BY o.position`).all();
    const settings = records[0];
    if (!settings) throw new Error('Missing project settings');
    const rows: SavedOwner[] = [];
    for (const { id, job, paths_json, protected_json, pure_roots_json } of records) {
      if (id === null) continue;
      const counts = JSON.parse(protected_json as string) as Rule[];
      const roots = JSON.parse(pure_roots_json as string) as Root[];
      rows.push({
        id: id as string, job: job as string, paths: JSON.parse(paths_json as string) as string[],
        protectedPatterns: counts.map(rule => rule.pattern), counts,
        pureRoots: roots.map(({ root, forbidden }) => ({ path: root, forbiddenPatterns: forbidden })),
      });
    }
    return { rev: settings['owners_rev'] as number, configured: settings['owners_configured'] === 1,
      base: settings['owners_base'] as string | null, rows };
  }

  /** Only the approval executor calls this, after reconciling to the pinned target. */
  saveApproved(expectedRev: number, base: string, input: readonly SubsystemOwner[], scan: Observations) {
    const rows = subsystemOwners.parse(input);
    requireTarget(base);
    return this.conn.transaction(() => {
      const current = this.read();
      if (current.rev !== expectedRev || (current.configured && current.base !== base)) {
        throw new Error('Modules or target changed. Reload before saving.');
      }
      if (!current.configured && !rows.length) throw new Error('Approve at least one initial module');
      const batch = stage(rows, current.rows, scan);
      // Free both unique keys before inserting the validated batch, including job swaps.
      this.conn.prepare('DELETE FROM code_owners WHERE position >= 0').run();
      this.conn.prepare(`INSERT INTO code_owners (id, position, job, paths_json, protected_json, pure_roots_json)
        SELECT value ->> '$.id', key, value ->> '$.job', value -> '$.paths', value -> '$.rules', value -> '$.roots'
        FROM json_each(?)`).run(JSON.stringify(batch));
      this.conn.prepare(`UPDATE project_settings SET owners_configured = 1, owners_rev = owners_rev + 1,
        owners_base = ? WHERE id = 1`).run(base);
      this.conn.changed('code_owners', 0);
      return this.read();
    });
  }

  /** Verified target movement changes counts without invalidating the owner definition revision. */
  advance(expectedRev: number, from: string, base: string, scan: Observations) {
    requireTarget(base);
    return this.conn.transaction(() => {
      const current = this.read();
      if (current.rev !== expectedRev) throw new Error('Owners changed. Reload before advancing.');
      if (current.base === base) return current;
      if (!current.configured || current.base !== from) throw new Error('Owner target changed. Reconcile again.');
      const changes = current.rows.flatMap(({ id, counts }) => {
        const rules = counts.map(rule => observed(scan, id, rule.pattern, rule.ceiling));
        return rules.some((rule, i) => rule.current !== counts[i]!.current) ? [{ id, rules }] : [];
      });
      if (changes.length) {
        this.conn.prepare(`UPDATE code_owners SET protected_json = batch.value -> '$.rules'
          FROM json_each(?) AS batch WHERE code_owners.id = batch.value ->> '$.id'`).run(JSON.stringify(changes));
      }
      this.conn.prepare('UPDATE project_settings SET owners_base = ? WHERE id = 1').run(base);
      this.conn.changed('code_owners', 0);
      return this.read();
    });
  }
}

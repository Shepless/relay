import { engineeringStandards, type EngineeringStandard } from '@relay-v3/contract';
import type { SqlConnection } from './migrations/runner';

export class EngineeringStandardsStore {
  private readonly settings: 'settings' | 'project_settings';

  constructor(private readonly conn: SqlConnection, scope: 'host' | 'project') {
    this.settings = scope === 'host' ? 'settings' : 'project_settings';
  }

  read() {
    // One snapshot, including the singleton revision when the last standard was removed.
    const records = this.conn.prepare(`
      SELECT s.standards_rev AS rev, e.do_text, e.dont_text
      FROM ${this.settings} s LEFT JOIN engineering_standards e ON e.position >= 0
      WHERE s.id = 1 ORDER BY e.position`).all();
    const rev = records[0]?.['rev'];
    if (typeof rev !== 'number') throw new Error('Missing engineering standards revision');
    const rows = records.flatMap(({ do_text, dont_text }) =>
      do_text === null ? [] : [{ do: do_text as string, dont: dont_text as string }]);
    return { rev, rows };
  }

  save(expectedRev: number, input: readonly EngineeringStandard[]) {
    const rows = engineeringStandards.parse(input);
    return this.conn.transaction(() => {
      const current = this.read();
      if (current.rev !== expectedRev) throw new Error('Engineering standards changed. Reload before saving.');
      if (rows.length === current.rows.length && rows.every((row, i) =>
        row.do === current.rows[i]!.do && row.dont === current.rows[i]!.dont)) return current;

      this.conn.prepare('DELETE FROM engineering_standards').run();
      this.conn.prepare(`INSERT INTO engineering_standards (position, do_text, dont_text)
        SELECT key, value ->> '$.do', value ->> '$.dont' FROM json_each(?)`).run(JSON.stringify(rows));
      if (this.settings === 'settings') {
        this.conn.prepare('UPDATE settings SET standards_rev = standards_rev + 1 WHERE id = 1').run();
      } else {
        this.conn.prepare('UPDATE project_settings SET standards_rev = standards_rev + 1 WHERE id = 1').run();
      }
      this.conn.changed('engineering_standards', 0);
      return { rev: current.rev + 1, rows };
    });
  }
}

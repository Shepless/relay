import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Rewrites source-machine absolute paths stored across `relay.db` tables (roadmap `plan_*`, `baselines`,
 * `project_chats`, `project_state`, `sessions`, `product_runs`, `releases`, etc.) into the destination
 * host's paths in a single atomic SQLite transaction, and resets any stale `'running'` product run state.
 */
export async function remapHandoverDatabasePaths(
  dbPath: string,
  mappings: ReadonlyArray<{ from: string; to: string }>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!fs.existsSync(dbPath)) {
    return { ok: true };
  }
  // Skip non-SQLite test stubs (SQLite files always start with "SQLite format 3\0")
  try {
    const fd = fs.openSync(dbPath, 'r');
    const hdr = Buffer.alloc(16);
    const n = fs.readSync(fd, hdr, 0, 16, 0);
    fs.closeSync(fd);
    if (n < 16 || hdr.toString('utf8', 0, 15) !== 'SQLite format 3') {
      return { ok: true };
    }
  } catch {
    return { ok: true };
  }
  // Apply longest/most-specific prefix first using two-pass sentinel tokens so target paths can never be double-replaced
  const pairs = mappings
    .map((m) => ({ from: m.from.replace(/\/+$/, ''), to: m.to.replace(/\/+$/, '') }))
    .filter((m) => m.from && m.to && m.from !== m.to)
    .sort((a, b) => b.from.length - a.from.length);

  if (pairs.length === 0) {
    return { ok: true };
  }

  try {
    const tablesRes = await execFileAsync(
      'sqlite3',
      [dbPath, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';"],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const tables = tablesRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tables.length === 0) {
      return { ok: true };
    }

    const esc = (val: string) => val.replace(/'/g, "''");
    const escId = (id: string) => `"${id.replace(/"/g, '""')}"`;
    const sql: string[] = ['PRAGMA foreign_keys = OFF;', 'BEGIN TRANSACTION;'];

    for (const table of tables) {
      const infoRes = await execFileAsync('sqlite3', [dbPath, `PRAGMA table_xinfo(${escId(table)});`], {
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const cols = infoRes.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => line.split('|'))
        .filter((parts) => parts.length >= 6 && Number(parts[6] || 0) === 0)
        .map((parts) => parts[1])
        .filter(Boolean);

      for (const col of cols) {
        const colId = escId(col);
        let expr = colId;
        const sentinels = pairs.map((p, idx) => ({ ...p, token: `\u0001RELAY_REMAP_${idx}\u0002` }));
        for (const s of sentinels) {
          expr = `replace(${expr}, '${esc(s.from)}', '${esc(s.token)}')`;
        }
        for (const s of sentinels) {
          expr = `replace(${expr}, '${esc(s.token)}', '${esc(s.to)}')`;
        }
        const whereAny = pairs.map((p) => `instr(${colId}, '${esc(p.from)}') > 0`).join(' OR ');
        sql.push(`UPDATE ${escId(table)} SET ${colId} = ${expr} WHERE typeof(${colId}) = 'text' AND (${whereAny});`);
      }
    }

    if (tables.includes('product_runs')) {
      sql.push("UPDATE product_runs SET state = 'stopped' WHERE state = 'running';");
    }
    sql.push('COMMIT;');
    sql.push('PRAGMA foreign_keys = ON;');

    await new Promise<void>((resolve, reject) => {
      const child = execFile('sqlite3', [dbPath], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }, (err, _out, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
        } else {
          resolve();
        }
      });
      child.stdin?.end(`${sql.join('\n')}\n`);
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `Database path remap failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

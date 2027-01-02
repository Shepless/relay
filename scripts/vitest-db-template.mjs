import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Vitest global setup: the run's database-template directory (`storage/src/core/test-template.ts`), removed after it.
 * @public Vitest loads it by path (`globalSetup` in `vitest.config.ts`), so no import of it exists for knip to find.
 */
export default function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-db-template-'));
  process.env.RELAY_DB_TEMPLATE_DIR = dir;
  return () => rmSync(dir, { recursive: true, force: true });
}

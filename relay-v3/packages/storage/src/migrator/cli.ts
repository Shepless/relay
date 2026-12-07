// The `relay-migrate-v2-to-v3` program: migrates a v2 home, read-only, into a fresh v3 home and prints the migration
// report (counts, worker items pruned, sizes, anomalies) as JSON. Offline: nothing else runs while it does.
import { resolve } from 'node:path';
import { migrateV2ToV3 } from './index';

const USAGE = 'usage: relay-migrate-v2-to-v3 <v2-home> <v3-home>\n  reads <v2-home> (e.g. ~/.relay) and writes the empty or absent folder <v3-home>\n';

const [v2Home, v3Home, ...extra] = process.argv.slice(2);
if (!v2Home || !v3Home || extra.length > 0) {
  process.stderr.write(USAGE);
  process.exitCode = 2;
} else {
  try {
    const report = await migrateV2ToV3(resolve(v2Home), resolve(v3Home));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`relay-migrate-v2-to-v3: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

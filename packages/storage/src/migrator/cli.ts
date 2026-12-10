// The `relay-migrate-v2-to-v3` program: migrates a v2 home, read-only, into a fresh v3 home and prints the migration
// report (counts, worker items pruned, sizes, anomalies) as JSON. Offline: nothing else runs while it does. With
// `--setup-only` it instead backfills the v2 set-up into an existing v3 home, filling only what v3 does not hold yet.
import { resolve } from 'node:path';
import { backfillV2Setup, migrateV2ToV3 } from './index';

const USAGE = 'usage: relay-migrate-v2-to-v3 [--setup-only] <v2-home> <v3-home>\n'
  + '  reads <v2-home> (e.g. ~/.relay) and writes the empty or absent folder <v3-home>\n'
  + '  --setup-only: fill only the missing set-up (house rules, check, release and run/build recipes) of an existing <v3-home>\n';

const args = process.argv.slice(2);
const setupOnly = args[0] === '--setup-only';
const [v2Home, v3Home, ...extra] = setupOnly ? args.slice(1) : args;
if (!v2Home || !v3Home || extra.length > 0 || v2Home.startsWith('--') || v3Home.startsWith('--')) {
  process.stderr.write(USAGE);
  process.exitCode = 2;
} else {
  try {
    const report = setupOnly ? backfillV2Setup(resolve(v2Home), resolve(v3Home)) : await migrateV2ToV3(resolve(v2Home), resolve(v3Home));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`relay-migrate-v2-to-v3: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

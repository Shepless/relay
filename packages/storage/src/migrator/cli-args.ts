// The `relay-migrate-v2-to-v3` command line: `--setup-only` selects the backfill, and exactly a v2 home and a v3 home follow.
export const USAGE = 'usage: relay-migrate-v2-to-v3 [--setup-only] <v2-home> <v3-home>\n'
  + '  reads <v2-home> (e.g. ~/.relay) and writes the empty or absent folder <v3-home>\n'
  + '  --setup-only: fill only the missing set-up (house rules, check, release and run/build recipes) of an existing <v3-home>\n';

export type MigratorArgs = { readonly setupOnly: boolean; readonly v2Home: string; readonly v3Home: string };

/** The parsed arguments, or `null` when they are not exactly a v2 home and a v3 home (a `--` word is never a folder). */
export function parseMigratorArgs(args: readonly string[]): MigratorArgs | null {
  const setupOnly = args[0] === '--setup-only';
  const [v2Home, v3Home, ...extra] = setupOnly ? args.slice(1) : args;
  if (!v2Home || !v3Home || extra.length > 0 || v2Home.startsWith('--') || v3Home.startsWith('--')) return null;
  return { setupOnly, v2Home, v3Home };
}

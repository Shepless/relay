// The shared execution layer and visual QA run the same on the main computer and a remote worker: nothing they import,
// directly or through another module, may reach a database or the parts only one of the two has.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const IMPORT = /(?:^|\n)\s*(?:import|export)\s([^'";]*?\sfrom\s)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/g;
/** Packages that are pure, or reach only the machine the code runs on (`cdp`, the safety box `sandbox` launcher); `@relay-v3/storage` itself opens the databases. */
const PACKAGES = /^(node:(?!sqlite)|@relay-v3\/contract$|@relay-v3\/storage\/(?:cdp|sandbox)$)/;
/** Engine folders that hold records, screens or serving. */
const MAIN_ONLY = /^(views|server|recipes|tools)\//;
const DATABASE_NAMES = /\b(SqlConnection|RecipeStore)\b/;

const sourcesIn = (folder: string): string[] =>
  readdirSync(join(SRC, folder)).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts')).map((name) => join(SRC, folder, name));

test('the shared execution and visual QA modules reach no database and no host mode', () => {
  const queue = [...sourcesIn('execution'), ...sourcesIn('visual-qa')];
  const seen = new Set(queue);
  const broken: string[] = [];
  for (let file = queue.pop(); file; file = queue.pop()) {
    const from = relative(SRC, file);
    for (const [, names, named, dynamic] of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      const specifier = (named ?? dynamic)!;
      if (DATABASE_NAMES.test(names ?? '')) broken.push(`${from} imports ${names!.trim()} ${specifier}`);
      if (!specifier.startsWith('.')) {
        if (!PACKAGES.test(specifier)) broken.push(`${from} imports ${specifier}`);
        continue;
      }
      const target = `${resolve(dirname(file), specifier)}.ts`;
      if (MAIN_ONLY.test(relative(SRC, target).replaceAll('\\', '/'))) broken.push(`${from} imports ${specifier}`);
      else if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  expect(broken).toEqual([]);
});

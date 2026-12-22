import { expect, test } from 'vitest';
import { digestSource, nominateCandidates, type CandidateFile, type SourceDigest } from './candidates';
import { analysableCode } from './complexity';

const digest = (path: string, content: string): SourceDigest => digestSource(path, content, analysableCode(content, '.ts'));
const file = (path: string, partId: string, extra: Partial<CandidateFile> = {}): CandidateFile =>
  ({ path, partId, lines: 40, importedByCount: 0, edits: 0, failedBuilds: 0, ...extra });

test('nominates the tangled function by name, copies and same-named helpers, hubs, churn and ordinary files', () => {
  const branches = Array.from({ length: 12 }, (_, i) => `  if (x === ${i}) return ${i};`).join('\n');
  const copied = Array.from({ length: 40 }, (_, i) => `  const value${i} = input.field${i} + offset;`).join('\n');
  const sources: Record<string, string> = {
    'a/tangled.ts': `export function route(\n  x: number,\n): number {\n${branches}\n  return 0;\n}\n`,
    'a/copy.ts': `export function first(input) {\n${copied}\n}\n`,
    'b/copy.ts': `export function second(input) {\n${copied}\n}\n`,
    'a/name.ts': 'export const formatPrice = (n: number) => n;\n',
    'b/name.ts': 'function formatPrice(n: number) {\n  return n;\n}\n',
  };
  const files = [
    ...Object.keys(sources).map((path) => file(path, path[0]!)),
    file('a/hub.ts', 'a', { importedByCount: 9 }),
    file('a/busy.ts', 'a', { edits: 4 }),
    file('c/plain.ts', 'c'),
  ];
  const found = nominateCandidates(files, new Map(Object.entries(sources).map(([path, code]) => [path, digest(path, code)])));
  const byPath = new Map(found.map((c) => [c.path, c]));

  expect(byPath.get('a/tangled.ts')).toMatchObject({ kind: 'tangled_function', detail: 'route has 12 branches' });
  expect(byPath.get('a/copy.ts')).toMatchObject({ kind: 'duplicate_logic', linkedFiles: ['b/copy.ts'] });
  expect(byPath.get('a/name.ts')).toMatchObject({ kind: 'duplicate_logic', detail: 'formatPrice is defined in 2 files', linkedFiles: ['b/name.ts'] });
  expect(byPath.get('a/hub.ts')?.kind).toBe('widely_used');
  expect(byPath.get('a/busy.ts')?.kind).toBe('recently_changed');
  expect(byPath.get('c/plain.ts')).toMatchObject({ kind: 'spot_check', partId: 'c' });
  expect(byPath.size).toBe(found.length);
});

test('stays within 40 and reaches every part even when one part has most of the signals', () => {
  const files = [
    ...Array.from({ length: 200 }, (_, i) => file(`big/f${i}.ts`, 'big', { importedByCount: 10 + i, edits: 5 })),
    ...Array.from({ length: 12 }, (_, i) => file(`p${i}/quiet.ts`, `p${i}`)),
  ];
  const found = nominateCandidates(files, new Map());
  expect(found.length).toBeLessThanOrEqual(40);
  expect(new Set(found.map((c) => c.partId)).size).toBe(13);
});

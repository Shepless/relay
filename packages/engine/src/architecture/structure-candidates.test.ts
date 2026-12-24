import { expect, test } from 'vitest';
import { analysableCode } from './complexity';
import { digestStructure, nominateStructure, type StructureFile } from './structure-candidates';

const PARTS = [{ id: 'app', name: 'App', path: 'app' }, { id: 'core', name: 'Core', path: 'core' }];

function nominate(sources: Record<string, string>, runtimeImports: Record<string, string[]> = {}) {
  const files: StructureFile[] = Object.entries(sources).map(([path, code]) => ({
    path, partId: path.split('/')[0]!, lines: code.split('\n').length, complexity: 1 + (code.match(/\bif\b/g)?.length ?? 0),
  }));
  const digests = new Map(Object.entries(sources).map(([path, code]) => [path, digestStructure(path, code, analysableCode(code, '.ts'))]));
  return nominateStructure({ files, parts: PARTS, digests, runtimeImports: new Map(Object.entries(runtimeImports)) });
}

const worker = (name: string, using: string, row: (i: number) => string): string =>
  [`export function ${name}(input) {`, `  ${using}(input);`, ...Array.from({ length: 240 }, (_, i) => `  ${row(i)}`), '}'].join('\n');

test('nominates a large file holding two unrelated jobs, but not one job or a low-branch table', () => {
  const imports = "import { send } from './mail';\nimport { draw } from './chart';\n";
  const branch = (i: number) => (i % 10 === 0 ? `if (input > ${i}) return;` : `step(${i});`);
  const flat = (i: number) => `field${i}: column(${i}),`;
  const found = nominate({
    'app/mixed.ts': `${imports}${worker('mailUsers', 'send', branch)}\n${worker('drawReport', 'draw', branch)}`,
    'app/one.ts': `${imports}${worker('mailUsers', 'send', branch)}\n${worker('mailAdmins', 'send', branch)}`,
    'app/table.ts': `${imports}${worker('users', 'send', flat)}\n${worker('charts', 'draw', flat)}`,
  });
  expect(found).toEqual([expect.objectContaining({
    kind: 'large_mixed_file', path: 'app/mixed.ts', detail: expect.stringMatching(/around mailUsers and drawReport$/),
  })]);
});

test('nominates one variant set decided in three files, ignoring comments, type checks and two-file repeats', () => {
  const chain = "if (s.state === 'queued' || s.state === 'active' || s.state === 'released') go();";
  const sources = {
    'app/a.ts': "switch (slice.state) {\n  case 'queued':\n  case 'active':\n  case 'released':\n  case 'planned':\n    break;\n}",
    'app/b.ts': chain,
    'core/c.ts': chain,
    'core/comment.ts': `// ${chain}\n/* ${chain} */`,
    'app/kinds.ts': "typeof x === 'string'; x.t === 'number'; x.t === 'boolean'; x.t === 'object';",
  };
  expect(nominate(sources)).toEqual([expect.objectContaining({
    kind: 'repeated_decision', path: 'app/a.ts', linkedFiles: ['app/b.ts', 'core/c.ts'],
    detail: '3 files each decide between active, queued, released',
  })]);
  expect(nominate({ 'app/a.ts': chain, 'app/b.ts': chain })).toEqual([]);
  const component = `<template><p>Don't</p></template>\n<script>\n// ${chain}\n</script>`;
  expect(digestStructure('app/a.vue', component, '').decisions).toEqual([]);
});

test('nominates runtime imports that go past another part\'s entrypoint', () => {
  const sources = { 'app/a.ts': '', 'app/b.ts': '', 'core/src/index.ts': '', 'core/src/inner.ts': '' };
  expect(nominate(sources, { 'app/a.ts': ['core/src/inner.ts'], 'app/b.ts': ['core/src/inner.ts'] })).toEqual([{
    kind: 'boundary_reach', path: 'app/a.ts', partId: 'app', linkedFiles: ['core/src/inner.ts', 'core/src/index.ts'],
    detail: '2 files import internal files of Core, past its entrypoint',
  }]);
  expect(nominate(sources, { 'app/a.ts': ['core/src/index.ts'] })).toEqual([]);
  expect(nominate({ 'app/a.ts': '', 'core/src/inner.ts': '' }, { 'app/a.ts': ['core/src/inner.ts'] })).toEqual([]);
});

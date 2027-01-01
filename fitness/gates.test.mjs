// node --test relay-v3/fitness/: each structural gate fails on its violating fixture (`npm run lint` and `npm run knip` prove the clean tree passes them).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';
import { boundaryViolations, importCycleFiles } from './boundaries.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(ROOT, 'fitness', 'fixtures');
const KNIP = join(ROOT, 'node_modules', '.bin', 'knip');

const OXLINT = join(ROOT, 'node_modules', '.bin', 'oxlint');

/** Runs Oxlint over `paths` (relative to `cwd`) and returns each diagnostic as `path:line:rule` (rule without its plugin wrapper). */
function oxlint(paths, extra = [], cwd = ROOT) {
  const run = spawnSync(OXLINT, ['--format', 'json', ...extra, ...paths], { cwd, encoding: 'utf8' });
  const { diagnostics } = JSON.parse(run.stdout);
  return diagnostics.map((d) => `${d.filename.replaceAll('\\', '/')}:${d.labels[0].span.line}:${/\((.*)\)/.exec(d.code)?.[1] ?? d.code}`);
}

/**
 * Lints each `{ path, code }` as if it sat at that repo-relative path (the config's overrides match per path).
 * Fixtures go into a throwaway root holding a copy of the config, never into the live tree that knip and tsc scan in parallel.
 * Returns the sorted `line:rule` findings of each fixture, keyed by its path.
 */
function oxlintCode(files) {
  const root = mkdtempSync(join(tmpdir(), 'relay-oxlint-'));
  try {
    copyFileSync(join(ROOT, '.oxlintrc.json'), join(root, '.oxlintrc.json'));
    for (const { path, code } of files) {
      mkdirSync(join(root, dirname(path)), { recursive: true });
      writeFileSync(join(root, path), code);
    }
    const findings = oxlint(files.map((f) => f.path), ['-c', '.oxlintrc.json'], root);
    return new Map(files.map(({ path }) => [path, findings.filter((f) => f.startsWith(`${path}:`)).map((f) => f.slice(path.length + 1)).sort()]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const repoSources = new Map(readdirSync(join(ROOT, 'packages'), { recursive: true })
  .map((file) => `packages/${file.replaceAll('\\', '/')}`)
  .filter((path) => /^packages\/[^/]+\/src\/.*\.tsx?$/.test(path))
  .map((path) => [path, readFileSync(join(ROOT, path), 'utf8')]));

/** Runs knip on a folder; fixtures sit outside the workspace, so they are checked with knip's defaults. */
function knip(directory) {
  return spawnSync(KNIP, ['--directory', directory, '--no-progress', '--no-config-hints'], { encoding: 'utf8' });
}

test('Oxlint enforces the package order, keeps Node out of browser-safe production code and limits function complexity', () => {
  const layer = readFileSync(join(FIXTURES, 'layer-violation.ts'), 'utf8');
  const pkgs = ['contract', 'storage', 'server', 'web'];
  const nodeImport = "import { readFileSync } from 'node:fs';\nexport const used = readFileSync;\n";
  const branchy = (branches) => `export function f(n: number): number {\n${Array.from({ length: branches }, (_, i) => `  if (n === ${i}) return ${i};`).join('\n')}\n  return -1;\n}\n`;
  const findings = oxlintCode([
    ...pkgs.map((pkg) => ({ path: `packages/${pkg}/src/layer.ts`, code: layer })),
    { path: 'packages/contract/src/node.ts', code: nodeImport },
    { path: 'packages/web/src/node.tsx', code: nodeImport },
    { path: 'packages/web/src/node.test.ts', code: nodeImport },
    { path: 'packages/engine/src/node.ts', code: nodeImport },
    { path: 'packages/engine/src/complex.ts', code: branchy(12) },
    { path: 'packages/engine/src/simple.ts', code: branchy(11) },
  ]);
  for (const pkg of pkgs) assert.deepEqual(findings.get(`packages/${pkg}/src/layer.ts`), ['2:no-restricted-imports'], pkg);
  assert.deepEqual(findings.get('packages/contract/src/node.ts'), ['1:no-nodejs-modules']);
  assert.deepEqual(findings.get('packages/web/src/node.tsx'), ['1:no-nodejs-modules']);
  assert.deepEqual(findings.get('packages/web/src/node.test.ts'), [], 'web tests may use Node');
  assert.deepEqual(findings.get('packages/engine/src/node.ts'), [], 'engine runs on Node');
  assert.deepEqual(findings.get('packages/engine/src/complex.ts'), ['1:complexity'], '13 paths exceed the limit');
  assert.deepEqual(findings.get('packages/engine/src/simple.ts'), [], '12 paths are within the limit');
});

test('an import cycle fails the gates, whether it runs at runtime or only through types', () => {
  for (const kind of ['cycle-runtime', 'cycle-type-only']) {
    const native = oxlint([`fitness/fixtures/${kind}`], ['--no-ignore']);
    assert.deepEqual(native.map((f) => f.split(':').slice(1).join(':')), ['1:no-cycle', '1:no-cycle'], kind);
  }
  const sourcesOf = (kind) => new Map(['a', 'b'].map((name) => [`fitness/fixtures/${kind}/${name}.ts`, readFileSync(join(FIXTURES, kind, `${name}.ts`), 'utf8')]));
  for (const kind of ['cycle-runtime', 'cycle-type-only']) {
    assert.deepEqual(importCycleFiles(sourcesOf(kind)), [`fitness/fixtures/${kind}/a.ts`, `fitness/fixtures/${kind}/b.ts`], kind);
  }
  assert.deepEqual(importCycleFiles(new Map([['a.ts', "import { b } from './b';"], ['b.ts', 'export const b = 1;']])), []);
  assert.deepEqual(importCycleFiles(repoSources), [], 'the source tree has no import cycle');
});

test('an export nothing imports fails knip', () => {
  const run = knip(join(FIXTURES, 'dead-export'));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /Unused exports \(1\)\s+neverImported\s/);
});

test('relay-docker code may import node:* modules and its own files only', () => {
  const path = 'packages/server/src/updater/fixture.ts';
  const code = [
    "import { join } from 'node:path';",
    "import { tokenMatches } from './auth';",
    "import { openGlobalStore } from '@relay-v3/storage';",
    "import { projectDataDir } from '../http/layout';",
    "import { build } from 'esbuild';",
    "import { projectsDir } from './../http/layout';",
    'export const used = [join, tokenMatches, openGlobalStore, projectDataDir, build, projectsDir];',
  ].join('\n');
  const lines = [...new Set(oxlintCode([{ path, code }]).get(path).map((f) => f.split(':')[0]))];
  assert.deepEqual(lines, ['3', '4', '5', '6']);
});

test('the relay-docker bundle is built from its own folder alone and imports only node:* modules', async () => {
  const { metafile } = await build({
    absWorkingDir: ROOT,
    entryPoints: ['packages/server/src/updater/main.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    write: false,
    outfile: 'relay-docker.mjs',
    metafile: true,
    logLevel: 'silent',
  });
  const foreign = Object.keys(metafile.inputs).filter((input) => !input.startsWith('packages/server/src/updater/'));
  assert.deepEqual(foreign, []);
  const imports = Object.values(metafile.outputs).flatMap((output) => output.imports.map((entry) => entry.path));
  assert.deepEqual(imports.filter((path) => !path.startsWith('node:')), []);
  assert.ok(imports.includes('node:http'), 'the bundle should import node:http as an external built-in');
});

const SLICE_STATUS_PROPS = new Set(['state', 'hold', 'nextRetryAt']);
const ENGINE_VIEW_MAPPERS = new Set([
  'packages/engine/src/views/plan.ts',
  'packages/engine/src/views/roadmap-scope.ts',
  'packages/engine/src/views/project-handlers.ts',
]);

/** A TypeScript type is a slice type when it carries (`state` + `hold`) or (`sliceId` + a slice status field). */
function isSliceType(type, checker, seen = new Set()) {
  if (seen.has(type)) return false;
  seen.add(type);
  if (type.flags & ts.TypeFlags.TypeParameter) {
    const constraint = checker.getBaseConstraintOfType(type);
    return constraint ? isSliceType(constraint, checker, seen) : false;
  }
  if (type.isUnion()) {
    return type.types.some((part) => !(part.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) && isSliceType(part, checker, seen));
  }
  const hasState = checker.getPropertyOfType(type, 'state') !== undefined;
  const hasHold = checker.getPropertyOfType(type, 'hold') !== undefined;
  if (hasState && hasHold) return true;
  const hasSliceId = checker.getPropertyOfType(type, 'sliceId') !== undefined;
  return hasSliceId && (hasState || hasHold || checker.getPropertyOfType(type, 'nextRetryAt') !== undefined);
}

const packagePrograms = new Map();

/** Creates a type-checked TypeScript program for a package, optionally overlaying in-memory fixture files. */
function createPackageProgram(tsconfigPath, virtualFiles = new Map(), oldProgram) {
  if (virtualFiles.size === 0 && !oldProgram && packagePrograms.has(tsconfigPath)) {
    return packagePrograms.get(tsconfigPath);
  }
  const config = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(tsconfigPath));
  const options = { ...parsed.options, composite: false, rootDir: undefined, noEmit: true };
  const host = ts.createCompilerHost(options);
  const origFileExists = host.fileExists.bind(host);
  const origReadFile = host.readFile.bind(host);
  const origGetSourceFile = host.getSourceFile.bind(host);
  host.fileExists = (file) => virtualFiles.has(file) || origFileExists(file);
  host.readFile = (file) => virtualFiles.get(file) ?? origReadFile(file);
  host.getSourceFile = (file, version, ...rest) => {
    const content = virtualFiles.get(file);
    return content !== undefined ? ts.createSourceFile(file, content, version, true) : origGetSourceFile(file, version, ...rest);
  };
  const program = ts.createProgram({
    rootNames: virtualFiles.size > 0 ? [...virtualFiles.keys()] : parsed.fileNames,
    options,
    host,
    oldProgram,
  });
  if (virtualFiles.size === 0 && !oldProgram) packagePrograms.set(tsconfigPath, program);
  return program;
}

/** Asserts that a virtual fixture file compiles with zero syntax or semantic diagnostics. */
function assertNoDiagnostics(program, fileName) {
  const sf = program.getSourceFile(fileName);
  assert.ok(sf, `missing source file ${fileName}`);
  const diagnostics = [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)];
  assert.deepEqual(
    diagnostics.map((d) => `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
    [],
    `unexpected TypeScript diagnostics in ${relative(ROOT, fileName)}`,
  );
}

/** Finds any `.state`, `.hold`, or `.nextRetryAt` property access or destructuring on slice types in the given files. */
function findSliceStatusViolations(program, targetFiles) {
  const checker = program.getTypeChecker();
  const violations = [];
  for (const fileName of targetFiles) {
    const sf = program.getSourceFile(fileName);
    if (!sf) continue;
    const rel = relative(ROOT, fileName).replaceAll('\\', '/');
    const report = (node, prop) => {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      violations.push(`${rel}:${line + 1} ${prop}`);
    };
    const visit = (node) => {
      if (ts.isPropertyAccessExpression(node) && SLICE_STATUS_PROPS.has(node.name.text)) {
        if (isSliceType(checker.getTypeAtLocation(node.expression), checker)) report(node, `.${node.name.text}`);
      } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && SLICE_STATUS_PROPS.has(node.argumentExpression.text)) {
        if (isSliceType(checker.getTypeAtLocation(node.expression), checker)) report(node, `['${node.argumentExpression.text}']`);
      } else if (ts.isObjectBindingPattern(node) && isSliceType(checker.getTypeAtLocation(node), checker)) {
        for (const el of node.elements) {
          const prop = el.propertyName
            ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName) ? el.propertyName.text : null)
            : (ts.isIdentifier(el.name) ? el.name.text : null);
          if (prop && SLICE_STATUS_PROPS.has(prop)) report(el, `{ ${prop} }`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return violations;
}

test('Oxlint forbids raw slice status imports in web', () => {
  const path = 'packages/web/src/fixture.ts';
  const banned = ['LIFECYCLE_STATES', 'isLifecycleState', 'HOLD_CODES', 'OWNER_HOLD_CODES', 'SYSTEM_HOLD_CODES', 'isHoldCode', 'isOwnerHoldCode', 'type LifecycleState'];
  // One import per line, so each banned name must report on its own line.
  const bannedImports = `${banned.map((name) => `import { ${name} } from '@relay-v3/contract';`).join('\n')}\nexport const used = [${banned.slice(0, 7).join(', ')}];\nexport type T = LifecycleState;\n`;
  const allowed = "import { sliceStatusOf } from '@relay-v3/contract';\nexport const ok = sliceStatusOf;\n";
  const findings = oxlintCode([{ path, code: bannedImports }, { path: 'packages/web/src/allowed.ts', code: allowed }]);
  assert.deepEqual(findings.get(path), banned.map((_, i) => `${i + 1}:no-restricted-imports`).sort());
  assert.deepEqual(findings.get('packages/web/src/allowed.ts'), []);
});

test('relative imports may not cross packages, and a screen may not import another screen', () => {
  const crossing = "import { a } from '../../storage/src/a';\nimport { b } from '../../../contract/src/b';\nimport { c } from './c';\nexport const used = [a, b, c];\n";
  assert.deepEqual(boundaryViolations('packages/engine/src/x/fixture.ts', crossing), ['2:cross-package-relative-import']);
  assert.deepEqual(boundaryViolations('packages/engine/src/fixture.ts', crossing), ['1:cross-package-relative-import']);
  assert.deepEqual(boundaryViolations('packages/engine/src/fixture.ts', "import('../../storage/src/a');\nexport * from '../../web/src/b';\n"), ['1:cross-package-relative-import', '2:cross-package-relative-import']);

  const screens = "import { a } from './Other';\nimport { b } from './Other/panel';\nimport { c } from './Home.helpers';\nimport { d } from '../components/x';\nimport { e } from './Other.test';\nexport const used = [a, b, c, d, e];\n";
  assert.deepEqual(boundaryViolations('packages/web/src/screens/Home.tsx', screens), ['1:screen-imports-screen', '2:screen-imports-screen']);
  assert.deepEqual(boundaryViolations('packages/web/src/screens/Home/panel.tsx', "import { a } from '../Home';\nimport { b } from './sibling';\n"), []);
  assert.deepEqual(boundaryViolations('packages/web/src/screens/Home.test.tsx', "import { a } from './Other';\n"), []);
  assert.deepEqual(boundaryViolations('packages/web/src/components/x.tsx', "import { a } from '../screens/Other';\n"), []);
});

test('the syntax guards forbid legacy hold members everywhere, direct slice status reads in web, and raw error text in web', () => {
  const legacyBad = 'export const legacy = (x: { holdKind: unknown; holdCode: unknown; holdReason: unknown }) => [x.holdKind, x["holdCode"], x.holdReason];\n';
  for (const pkg of ['contract', 'storage', 'engine', 'server', 'web']) {
    assert.deepEqual(boundaryViolations(`packages/${pkg}/src/fixture.ts`, legacyBad), ['1:legacy-hold-member', '1:legacy-hold-member', '1:legacy-hold-member'], pkg);
  }
  const legacyAllowed = 'const holdCode = 1; export const obj = { holdCode, holdKind: null, holdReason: null };\n';
  assert.deepEqual(boundaryViolations('packages/contract/src/fixture.ts', legacyAllowed), []);

  const slice = [
    'export function bad(slice: { state: string; hold: unknown; nextRetryAt: number | null }, detail: { nextRetryAt: number | null }) {',
    "  const a = slice.state === 'active';",
    '  const { hold } = slice;',
    "  const b = 'completed' !== slice?.state;",
    '  return [a, hold, slice.hold, detail.nextRetryAt, b];',
    '}',
  ].join('\n');
  assert.deepEqual(boundaryViolations('packages/web/src/fixture.ts', slice), ['2:web-slice-status', '3:web-slice-status', '4:web-slice-status', '5:web-slice-status', '5:web-slice-status']);
  assert.deepEqual(boundaryViolations('packages/engine/src/fixture.ts', slice), []);
  const sliceAllowed = [
    "import { sliceStatusOf } from '@relay-v3/contract';",
    "export function good(release: { state: string }, chat: { state: string }, slice: never) {",
    "  return [release.state !== 'released', chat.state === 'running', sliceStatusOf(slice)];",
    '}',
  ].join('\n');
  assert.deepEqual(boundaryViolations('packages/web/src/fixture.ts', sliceAllowed), []);

  const raw = [
    'export function bad(err: unknown, cause: unknown) {',
    '  return [(err as Error).message, err instanceof Error ? err.message : String(err), String(cause), (cause as { message: string }).message];',
    '}',
  ].join('\n');
  assert.deepEqual(boundaryViolations('packages/web/src/screens/fixture.tsx', raw), Array(5).fill('2:web-raw-error'));
  assert.deepEqual(boundaryViolations('packages/web/src/transport/fixture.ts', raw), []);
  assert.deepEqual(boundaryViolations('packages/web/src/screens/fixture.test.tsx', raw), []);
  assert.deepEqual(boundaryViolations('packages/server/src/fixture.ts', raw), []);
  const rawAllowed = "import { messageOf } from './transport/error';\nexport const ok = (error: unknown, result: { message: string }) => [messageOf(error), result.message, String(result)];\n";
  assert.deepEqual(boundaryViolations('packages/web/src/fixture.ts', rawAllowed), []);
});

test('agent-scope keeps shared components from opening or drafting to Primary Lead Chat', () => {
  const root = 'packages/web/src/components/';
  const bypass = [
    "import { enqueueLeadDraftHandoff as draft } from '../lead-draft-handoff';",
    'enqueueLeadDraftHandoff(projectId, text);',
    "handoff['enqueueLeadDraftHandoff'](projectId, text);",
    "socket.call('chat.open', { kind: 'lead' }, projectId);",
    "client.chat.open({ 'kind': 'lead' as const });",
  ].join('\n');
  const valid = [
    "import { useAgentScope } from '../agent-scope';",
    'useAgentScope().draftToAgent(text);',
    "socket.call('chat.open', { kind: 'agent', agent: PAIRING_AGENT }, projectId);",
    "socket.call('preview.annotate', { sessionId }, projectId);",
    "// chat.open({ kind: 'lead' })",
  ].join('\n');
  for (const file of ['preview/nested/view.tsx', 'diff/actions.ts', 'code/view.tsx', 'relay/OwnerSurface.tsx', 'ask-lead.tsx']) {
    assert.deepEqual(boundaryViolations(root + file, bypass), [1, 2, 3, 4, 5].map(line => `${line}:agent-scope`), file);
    assert.deepEqual(boundaryViolations(root + file, valid), [], file);
  }
  for (const file of ['agent-scope.tsx', 'preview/view.test.tsx', 'code-editor/view.tsx']) {
    assert.deepEqual(boundaryViolations(root + file, bypass), [], file);
  }
  const rel = root + 'preview/request.ts';
  const file = join(ROOT, rel);
  const code = [
    "declare const socket: { call(method: string, input: { kind: string }, projectId: string): void };",
    "const projectId = 'p1';",
    "const input = { kind: 'lead' } as const;",
    "socket.call('chat.open', input, projectId);",
    "const kind = 'lead';",
    "socket.call('chat.open', { kind }, projectId);",
    "const agent = { kind: 'agent' } as const;",
    "socket.call('chat.open', agent, projectId);",
  ].join('\n');
  const program = createPackageProgram(join(ROOT, 'packages', 'web', 'tsconfig.json'), new Map([[file, code]]));
  assertNoDiagnostics(program, file);
  assert.deepEqual(boundaryViolations(rel, code, program), ['4:agent-scope', '6:agent-scope']);
});

test('web error text must reach OwnerSurface before display', () => {
  const path = 'packages/web/src/screens/Example.tsx';
  const bad = [
    '<p>{row.lastError ?? fallback}</p>',
    '<Banner error={row.error} />',
    '<Failed error={state.error} />',
    '<SaveBar error={bar.error} />',
    'const text = row.lastError; <p>{text}</p>',
    'const { error: text } = row; <p>{text}</p>',
    'const { error } = useRead(); <p>{error}</p>',
    'const [error, setError] = useState(null); <p>{error}</p>',
    '<Field validation={row.error} />',
    'const { lastError } = row; <p>{lastError}</p>',
    'const label = row.lastError ?? fallback; <Alert description={label} />',
    'const { sentence } = parseSurfaceDetails(row.error); <span>{sentence}</span>',
    'const { reason } = status; <p>{reason}</p>',
    'const text = messageOf(reason); <OwnerSurface failure={text} />',
    '<p>{parseSurfaceDetails(row.error).sentence}</p>',
    'const parsed = parseSurfaceDetails(row.error); <p>{parsed.sentence}</p>',
    '<p>{status.reason}</p>',
    '<Banner description={row?.["error"]} />',
    '<span>{ready ? task.status.reason : null}</span>',
    '<div title={rawTextOf(problem)} />',
    '<p>{messageOf(problem)}</p>',
    '<OwnerSurface failure={messageOf(problem)} />',
  ];
  for (const jsx of bad) assert.deepEqual(boundaryViolations(path, jsx), ['1:web-raw-surface'], jsx);
  const good = [
    '<>{row.error && <OwnerSurface failure={row.error} />}</>',
    '<OwnerSurface surface={describeSurface(item.lastError)} />',
    '<p>{status.reason ? "Waiting" : "Ready"}</p>',
    '<button onClick={() => log(rawTextOf(problem))}>Copy</button>',
    '<OwnerSurface surface={action.error} />',
    'const { error: fault } = row; <>{fault && <OwnerSurface failure={fault} />}</>',
    'const text = row.lastError; function Other(text: string) { return <p>{text}</p>; }',
    '<Failed surface={describeSurface(state.error)} />',
    '<OwnerSurface surface={{ code: "problem.file_missing", detail: row.error }} />',
    '<p>{row.error !== null ? "Unavailable" : "Ready"}</p>',
  ];
  for (const jsx of good) assert.deepEqual(boundaryViolations(path, jsx), [], jsx);
  for (const file of ['components/relay/OwnerSurface.tsx', 'transport/view.tsx', 'Example.test.tsx']) {
    assert.deepEqual(boundaryViolations('packages/web/src/' + file, bad[0]), []);
  }
});

test('only structured surfaces may be forwarded as an error, however the controller worded the string', () => {
  const rel = 'packages/web/src/components/__surface-gate-fixture__.tsx';
  const file = join(ROOT, rel);
  const code = [
    "import type { RenderedSurface } from '@relay-v3/contract';",
    "import { useState } from 'react';",
    "import { describeSurface, messageOf } from '../transport/error';",
    "import { OwnerSurface } from './relay/OwnerSurface';",
    'interface Sender { readonly error: string | null }',
    'function useSender(): Sender { const [error, setError] = useState<string | null>(null); return { error: error ?? messageOf(setError) }; }',
    'function useSurface() { const [error, setError] = useState<RenderedSurface | null>(null); return { error, fail: (failure: unknown) => setError(describeSurface(failure)) }; }',
    'function Plain({ error }: { readonly error: string | null }) {',
    '  return <p>{error}</p>;',
    '}',
    'function Structured({ error }: { readonly error: RenderedSurface | null }) {',
    '  return error && <OwnerSurface surface={error} />;',
    '}',
    'export function Bad({ sender }: { readonly sender: Sender }) {',
    '  const made = useSender();',
    '  const { error } = useSender();',
    '  const { error: renamed } = useSender();',
    '  const [, fail] = useState(0);',
    '  return <div onClick={() => fail(1)}>',
    '    <Plain error={sender.error} />',
    '    <Plain error={made.error} />',
    '    <Plain error={error} />',
    '    <p>{error}</p>',
    '    <p>{renamed}</p>',
    '  </div>;',
    '}',
    'export function BadState() {',
    '  const [error, setError] = useState<string | null>(null);',
    '  return <p onClick={() => setError(messageOf(0))}>{error}</p>;',
    '}',
    'export function Good({ row }: { readonly row: { readonly error: string } }) {',
    '  const made = useSurface();',
    '  const { error } = useSurface();',
    '  const { error: text } = useSender();',
    '  return <>',
    '    <Structured error={made.error} />',
    '    <Structured error={error} />',
    '    {error && <OwnerSurface surface={error} />}',
    '    {text && <OwnerSurface failure={text} />}',
    '    <OwnerSurface failure={row.error} />',
    '  </>;',
    '}',
  ].join('\n');
  const program = createPackageProgram(join(ROOT, 'packages', 'web', 'tsconfig.json'), new Map([[file, code]]));
  assertNoDiagnostics(program, file);
  assert.deepEqual(boundaryViolations(rel, code, program), [9, 20, 21, 22, 23, 24, 29].map((line) => `${line}:web-raw-surface`));
});

test('engine messages keep log paths and standard error out of visible text', () => {
  const bad = [
    'const reason = `Failed. Full log: ${path}`;',
    'const title = "Full log: " + path;',
    'const subtitle = `Failed: ${result.stderr}`;',
    'const notice = "Failed: " + stderr;',
    'const notice = "Failed: " + result.stderr.trim();',
    'const title = `Failed: ${result.stderr.trim()}`;',
    'const title = `Failed: ${result["stderr"].trimEnd()}`;',
    'const notice = "Failed: " + result["stderr"].trim().slice(0, 40);',
  ];
  for (const producer of ['pipeline/adapters', 'pipeline/playbook-runner', 'release/runner', 'views/inbox-waits', 'views/inbox-results', 'pipeline/fsm']) {
    const path = 'packages/engine/src/' + producer + '.ts';
    for (const code of bad) assert.deepEqual(boundaryViolations(path, code), ['1:engine-raw-log'], path + code);
    assert.deepEqual(boundaryViolations(path, '// Full log: path\nconst ref = { detail: result.stderr.trim() };'), []);
  }
  assert.deepEqual(boundaryViolations('packages/engine/src/pipeline/adapters.test.ts', bad[0]), []);
});

test('every package source file keeps the boundary rules', () => {
  const web = createPackageProgram(join(ROOT, 'packages', 'web', 'tsconfig.json'));
  const found = [...repoSources].flatMap(([path, code]) => boundaryViolations(path, code, web).map((v) => `${path}:${v}`));
  assert.deepEqual(found, []);
});

test('TS-AST status gate allows zero slice .state/.hold/.nextRetryAt accesses in web and non-mapper engine views', () => {
  const webProgram = createPackageProgram(join(ROOT, 'packages', 'web', 'tsconfig.json'));
  const webFiles = webProgram.getRootFileNames().filter((f) => relative(ROOT, f).replaceAll('\\', '/').startsWith('packages/web/src/'));
  assert.ok(webFiles.length > 0, 'expected web source files');
  assert.deepEqual(findSliceStatusViolations(webProgram, webFiles), []);

  const engineProgram = createPackageProgram(join(ROOT, 'packages', 'engine', 'tsconfig.json'));
  const viewFiles = engineProgram.getRootFileNames().filter((f) => {
    const rel = relative(ROOT, f).replaceAll('\\', '/');
    return rel.startsWith('packages/engine/src/views/') && !ENGINE_VIEW_MAPPERS.has(rel);
  });
  assert.ok(viewFiles.length > 0, 'expected non-mapper engine view files');
  assert.deepEqual(findSliceStatusViolations(engineProgram, viewFiles), []);
});

test('TS-AST status gate flags negative slice fixtures and permits positive non-slice and sliceStatusOf fixtures', () => {
  const webTsconfig = join(ROOT, 'packages', 'web', 'tsconfig.json');
  const engineTsconfig = join(ROOT, 'packages', 'engine', 'tsconfig.json');
  const baseWebProgram = createPackageProgram(webTsconfig);
  const baseEngineProgram = createPackageProgram(engineTsconfig);

  const webFixture = join(ROOT, 'packages', 'web', 'src', '__status-gate-fixture__.ts');
  const negativeCode = [
    "import type { RpcOutput } from '@relay-v3/contract';",
    "type Slice = RpcOutput<'roadmap.get'>['milestones'][number]['slices'][number];",
    "type Detail = RpcOutput<'pipeline.slice'>;",
    'export function bad(slice: Slice, detail: Detail) {',
    "  const a = slice.state === 'active';",
    '  const { hold } = slice;',
    '  const r = detail.nextRetryAt;',
    '  return [a, hold, r];',
    '}',
    'export function badGeneric<S extends Slice>(slice: S) {',
    '  return slice.state;',
    '}',
    // the two states the syntax guard leaves to this gate
    "export const shared = (slice: Slice) => [slice.state === 'released', slice.state !== 'queued'];",
  ].join('\n');
  const negProgram = createPackageProgram(webTsconfig, new Map([[webFixture, negativeCode]]), baseWebProgram);
  assertNoDiagnostics(negProgram, webFixture);
  assert.deepEqual(findSliceStatusViolations(negProgram, [webFixture]), [
    'packages/web/src/__status-gate-fixture__.ts:5 .state',
    'packages/web/src/__status-gate-fixture__.ts:6 { hold }',
    'packages/web/src/__status-gate-fixture__.ts:7 .nextRetryAt',
    'packages/web/src/__status-gate-fixture__.ts:11 .state',
    'packages/web/src/__status-gate-fixture__.ts:13 .state',
    'packages/web/src/__status-gate-fixture__.ts:13 .state',
  ]);

  const positiveCode = [
    "import { sliceStatusOf, type RpcOutput } from '@relay-v3/contract';",
    "type Slice = RpcOutput<'roadmap.get'>['milestones'][number]['slices'][number];",
    "type Release = RpcOutput<'release.list'>['releases'][number];",
    "type Chat = RpcOutput<'chat.list'>['chats'][number];",
    'export function good(release: Release, chat: Chat, item: { kind: string; state: string }, slice: Slice) {',
    "  return [release.state !== 'released', chat.state === 'running', item.state === 'open', sliceStatusOf(slice)];",
    '}',
  ].join('\n');
  const posProgram = createPackageProgram(webTsconfig, new Map([[webFixture, positiveCode]]), baseWebProgram);
  assertNoDiagnostics(posProgram, webFixture);
  assert.deepEqual(findSliceStatusViolations(posProgram, [webFixture]), []);

  const engineFixture = join(ROOT, 'packages', 'engine', 'src', 'views', '__status-gate-fixture__.ts');
  const engineNegProgram = createPackageProgram(engineTsconfig, new Map([[engineFixture, negativeCode]]), baseEngineProgram);
  assertNoDiagnostics(engineNegProgram, engineFixture);
  assert.deepEqual(findSliceStatusViolations(engineNegProgram, [engineFixture]), [
    'packages/engine/src/views/__status-gate-fixture__.ts:5 .state',
    'packages/engine/src/views/__status-gate-fixture__.ts:6 { hold }',
    'packages/engine/src/views/__status-gate-fixture__.ts:7 .nextRetryAt',
    'packages/engine/src/views/__status-gate-fixture__.ts:11 .state',
    'packages/engine/src/views/__status-gate-fixture__.ts:13 .state',
    'packages/engine/src/views/__status-gate-fixture__.ts:13 .state',
  ]);
});

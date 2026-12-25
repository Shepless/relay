// node --test relay-v3/fitness/: each structural gate fails on its violating fixture (`npm run lint` and `npm run knip` prove the clean tree passes them).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { ESLint } from 'eslint';
import ts from 'typescript';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(ROOT, 'fitness', 'fixtures');
const KNIP = join(ROOT, 'node_modules', '.bin', 'knip');

/** The rule ids ESLint reports for each linted file. */
const ruleIds = (results) => results.map((result) => result.messages.map((message) => message.ruleId));

/** Runs knip on a folder; fixtures sit outside the workspace, so they are checked with knip's defaults. */
function knip(directory) {
  return spawnSync(KNIP, ['--directory', directory, '--no-progress', '--no-config-hints'], { encoding: 'utf8' });
}

test('importing a package against the package order fails lint in every package that may not import it', async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const code = readFileSync(join(FIXTURES, 'layer-violation.ts'), 'utf8');
  for (const pkg of ['contract', 'storage', 'server', 'web']) {
    const results = await eslint.lintText(code, { filePath: join(ROOT, 'packages', pkg, 'src', 'fixture.ts') });
    assert.deepEqual(ruleIds(results), [['no-restricted-imports']], pkg);
  }
});

test('an import cycle fails lint, whether it runs at runtime or only through types', async () => {
  const eslint = new ESLint({ cwd: ROOT, ignore: false });
  for (const kind of ['cycle-runtime', 'cycle-type-only']) {
    const results = await eslint.lintFiles([join(FIXTURES, kind)]);
    assert.deepEqual(ruleIds(results), [['import-x/no-cycle'], ['import-x/no-cycle']], kind);
  }
});

test('an export nothing imports fails knip', () => {
  const run = knip(join(FIXTURES, 'dead-export'));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /Unused exports \(1\)\s+neverImported\s/);
});

test('relay-docker code may import node:* modules and its own files only', async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const filePath = join(ROOT, 'packages', 'server', 'src', 'updater', 'fixture.ts');
  const code = [
    "import { join } from 'node:path';",
    "import { tokenMatches } from './auth';",
    "import { openGlobalStore } from '@relay-v3/storage';",
    "import { projectDataDir } from '../http/layout';",
    "import { build } from 'esbuild';",
    "import { projectsDir } from './../http/layout';",
    'export const used = [join, tokenMatches, openGlobalStore, projectDataDir, build, projectsDir];',
  ].join('\n');
  const [result] = await eslint.lintText(code, { filePath });
  assert.deepEqual(result.messages.map((m) => `${m.line}:${m.ruleId}`), ['3:no-restricted-imports', '4:no-restricted-imports', '5:no-restricted-imports', '6:no-restricted-imports']);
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

test('ESLint forbids raw slice status imports, .hold/.nextRetryAt, slice .state comparisons in web, and legacy hold members everywhere', async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const webFile = join(ROOT, 'packages', 'web', 'src', 'fixture.ts');
  const bannedImports = [
    "import { LIFECYCLE_STATES, isLifecycleState, HOLD_CODES, OWNER_HOLD_CODES, SYSTEM_HOLD_CODES, isHoldCode, isOwnerHoldCode, type LifecycleState } from '@relay-v3/contract';",
    'export const used = [LIFECYCLE_STATES, isLifecycleState, HOLD_CODES, OWNER_HOLD_CODES, SYSTEM_HOLD_CODES, isHoldCode, isOwnerHoldCode];',
    'export type T = LifecycleState;',
  ].join('\n');
  const [importResult] = await eslint.lintText(bannedImports, { filePath: webFile });
  assert.equal(importResult.messages.filter((m) => m.ruleId === 'no-restricted-imports').length, 8);

  const webViolations = [
    'export function bad(slice: { state: string; hold: unknown; nextRetryAt: number | null }, detail: { nextRetryAt: number | null }) {',
    "  const a = slice.state === 'active';",
    '  const { hold } = slice;',
    '  return [a, hold, slice.hold, detail.nextRetryAt];',
    '}',
  ].join('\n');
  const [webResult] = await eslint.lintText(webViolations, { filePath: webFile });
  assert.deepEqual(
    webResult.messages.map((m) => `${m.line}:${m.ruleId}`),
    ['2:no-restricted-syntax', '3:no-restricted-syntax', '4:no-restricted-syntax', '4:no-restricted-syntax'],
  );

  const webAllowed = [
    "import { sliceStatusOf, type RpcOutput } from '@relay-v3/contract';",
    'type Release = RpcOutput<\'release.list\'>[\'releases\'][number];',
    'type Slice = RpcOutput<\'roadmap.get\'>[\'milestones\'][number][\'slices\'][number];',
    'export function good(release: Release, meta: { state: string }, chat: { state: string }, item: { state: string }, slice: Slice) {',
    "  return [release.state !== 'released', meta.state !== 'queued', chat.state === 'running', item.state === 'open', sliceStatusOf(slice)];",
    '}',
  ].join('\n');
  const [webAllowedResult] = await eslint.lintText(webAllowed, { filePath: webFile });
  assert.deepEqual(webAllowedResult.messages, []);

  const legacyBad = 'export const legacy = (x: { holdKind: unknown; holdCode: unknown; holdReason: unknown }) => [x.holdKind, x.holdCode, x.holdReason];\n';
  for (const pkg of ['contract', 'storage', 'engine', 'server', 'web']) {
    const [res] = await eslint.lintText(legacyBad, { filePath: join(ROOT, 'packages', pkg, 'src', 'fixture.ts') });
    assert.deepEqual(res.messages.map((m) => m.ruleId), ['no-restricted-syntax', 'no-restricted-syntax', 'no-restricted-syntax'], pkg);
  }
  const legacyAllowed = 'const holdCode = 1; export const obj = { holdCode, holdKind: null, holdReason: null };\n';
  const [legacyAllowedResult] = await eslint.lintText(legacyAllowed, { filePath: join(ROOT, 'packages', 'contract', 'src', 'fixture.ts') });
  assert.deepEqual(legacyAllowedResult.messages, []);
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
    // the two states ESLint leaves to this gate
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

import {
  ARCHIFY_LIMITS, archifyDiagramView, archifyFindingsPage, architectureAuditWriteOutput, type AuditHead, type SubsystemOwner,
} from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, expect, onTestFinished, test } from 'vitest';
import { ArchifyAdapter } from '../../src/architecture/archify-adapter';
import { isPureBarrelFile, packFullFileChunks } from '../../src/architecture/archify-ai-context';
import { buildConcernSeeds } from '../../src/architecture/archify-ai-pass';
import { buildCallGraphIndex, formatCallChainSummary } from '../../src/architecture/archify-callgraph';
import { detectCrossModuleDuplicates } from '../../src/architecture/archify-duplicates';
import { buildArchifyExplainer } from '../../src/architecture/archify-explainer';
import { detectGuardrailBoundaryViolations } from '../../src/architecture/archify-findings';
import { groupByFolder, mergeLanguageMaps } from '../../src/architecture/archify-languages';
import { forEachFilePiece } from '../../src/architecture/archify-pieces';
import { compileArchitectureIr } from '../../src/architecture/archify-layout-compiler';
import { ARCHITECTURE_MAX_PROMPT_BYTES } from '../../src/architecture/archify-model';
import { analyzeConcernFullFiles } from '../../src/architecture/archify-prompts';
import { buildArchifyWorkspace, buildLayoutIr, countModuleLayers, emptyDiagramView } from '../../src/architecture/archify-pure';
import { PinnedSourceReader } from '../../src/architecture/archify-source';
import { analyzeLanguage, runArchifyStaticScan } from '../../src/architecture/archify-worker';
import { freezeAreas, packets, sourceLines, splitRange } from '../../src/architecture/packet';

const UNKNOWN = { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 } as const;
const HEAD: AuditHead = {
  snapshot: 'a'.repeat(64), rev: 1, asOf: 1, nextExpiry: null, enabled: true, afterMilestone: false, configRev: 1, upgradeNotice: null,
  budget: { seconds: 1, inputBytes: 1, outputBytes: 1 }, branch: 'main', commitSha: null, currentTarget: null, stale: null, mapRunId: null,
  scannedAt: null, lastCompleteRunId: null, ownersConfigured: false, ownersRev: 0, ownerBase: null, needsRecheck: 0, progress: null,
  counts: { issues: null, boundaryBreaks: null, uncoveredFolders: null },
  coverage: { inventory: UNKNOWN, references: UNKNOWN, rules: UNKNOWN, folders: UNKNOWN, docs: UNKNOWN, history: UNKNOWN },
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type ScanInput = { readonly repoDir: string; readonly commitSha: string | null; readonly owners: readonly SubsystemOwner[] };

/** A pinned commit never changes, so each one is scanned once and later cases reuse the result. */
const scans = new Map<string, ReturnType<typeof runArchifyStaticScan>>();

const directRunners = {
  scanRunner: async (input: ScanInput) => {
    const key = input.commitSha ? JSON.stringify([input.repoDir, input.commitSha, input.owners]) : null;
    const res = (key ? scans.get(key) : undefined) ?? runArchifyStaticScan(input);
    if (key) scans.set(key, res);
    return structuredClone({ scan: res.scan, precompiledLayouts: res.precompiledLayouts });
  },
  layoutRunner: async (ir: Parameters<typeof compileArchitectureIr>[0]) => compileArchitectureIr(ir),
};

function makeFixtureRepo(): { readonly repoDir: string; readonly projectDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'relay-archify-test-'));
  dirs.push(root);
  const repoDir = join(root, 'repo');
  const projectDir = join(root, 'project');
  mkdirSync(join(repoDir, 'packages', 'web', 'src'), { recursive: true });
  mkdirSync(join(repoDir, 'packages', 'core', 'src'), { recursive: true });
  mkdirSync(join(repoDir, 'packages', 'storage', 'src'), { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  writeFileSync(join(repoDir, 'packages', 'storage', 'src', 'db.ts'), 'export function readRow(id: string) { return { id }; }\n');
  writeFileSync(
    join(repoDir, 'packages', 'core', 'src', 'service.ts'),
    "import { readRow } from '../../storage/src/db';\nexport function loadUser(id: string) { return readRow(id); }\n",
  );
  writeFileSync(
    join(repoDir, 'packages', 'web', 'src', 'app.ts'),
    "import { loadUser } from '../../core/src/service';\nimport { readRow } from '../../storage/src/db';\nexport function render() { return [loadUser('1'), readRow('2')]; }\n",
  );
  return { repoDir, projectDir };
}

function initGitCommit(repoDir: string): string {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');
  return git('rev-parse', 'HEAD');
}

let pinnedRepo: { readonly repoDir: string; readonly pin: string } | undefined;
const pinnedDirs: string[] = [];
afterAll(() => {
  for (const dir of pinnedDirs) rmSync(dir, { recursive: true, force: true });
});

/** One committed fixture shared by read-only cases. Its working copy has edits that the commit does not. */
function sharedRepo(): { readonly repoDir: string; readonly pin: string } {
  if (pinnedRepo) return pinnedRepo;
  const { repoDir } = makeFixtureRepo();
  pinnedDirs.push(dirs.pop()!);
  const pin = initGitCommit(repoDir);
  mkdirSync(join(repoDir, 'packages', 'dirty', 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'packages', 'dirty', 'src', 'uncommitted.ts'), 'export const dirty = 1;\n');
  writeFileSync(join(repoDir, 'packages', 'core', 'src', 'service.ts'), 'export const changed = 1;\n');
  return (pinnedRepo = { repoDir, pin });
}

/** An adapter with its own project database over `repoDir`, closed when the test ends. */
function openAdapter(repoDir: string, options: Partial<ConstructorParameters<typeof ArchifyAdapter>[0]> = {}) {
  const projectDir = mkdtempSync(join(tmpdir(), 'relay-archify-project-'));
  dirs.push(projectDir);
  const conn = openProjectDatabase(join(projectDir, 'project.db'));
  onTestFinished(() => conn.db.close());
  const adapter = new ArchifyAdapter({ conn, projectDir, repoDir, now: () => Date.UTC(2027, 0, 1), ...directRunners, ...options });
  return { adapter, conn, projectDir };
}

test('a pinned scan maps the committed code only and keeps finding decisions', async () => {
  const { repoDir, pin } = sharedRepo();
  const { adapter, projectDir } = openAdapter(repoDir);
  expect((await adapter.diagram()).status).toBe('empty');

  const scan = await adapter.scanStatic('main');
  expect(scan.status).toBe('ready');
  expect(scan.modules).toBeGreaterThanOrEqual(2);

  const diagram = await adapter.diagram();
  expect(diagram).toMatchObject({ status: 'ready', commitSha: pin });
  expect(diagram.boxes.length).toBeGreaterThanOrEqual(2);
  expect(diagram.boxes.some((b) => b.path.includes('dirty'))).toBe(false);
  expect(diagram.routes.length).toBeGreaterThanOrEqual(1);
  expect(diagram.viewBox[0]).toBeGreaterThan(0);
  expect(existsSync(join(projectDir, 'architecture', 'archify', 'compiled-layouts.json'))).toBe(true);

  // Ignore (dated & forever) and reopen persist in architecture_finding_decisions
  expect(adapter.ignoreFinding('DEMO-1', 'Planned cleanup', '2027-06-01').expiresAt).toBe(Date.UTC(2027, 5, 1));
  expect(adapter.ignoreFinding('DEMO-1', 'Intentional design', null).expiresAt).toBeNull();
  expect(adapter.reopenFinding('DEMO-1').status).toBe('open');
});

test('a model outage is never saved as an answer or as a finished review', async () => {
  let failing = true;
  const { adapter, conn } = openAdapter(sharedRepo().repoDir, {
    callModel: async () => {
      if (failing) return { ok: false, reason: 'error', message: 'Upstream 503' };
      return {
        ok: true,
        text: JSON.stringify({
          conclusion: 'Web calls Core to load users, and Core reads rows from Storage.',
          bullets: [{ text: 'Web renders the result of loadUser.', citations: [{ file: 'packages/web/src/app.ts', line: 3 }] }],
          diagram: {
            kind: 'sequence',
            nodes: [
              { id: 'web', label: 'Web', sublabel: 'UI layer', layer: 'UI / Interface' },
              { id: 'core', label: 'Core', sublabel: 'Business logic', layer: 'Logic / Core' },
              { id: 'storage', label: 'Storage', sublabel: 'Database', layer: 'Storage / Data' },
            ],
            edges: [
              { id: 'e1', from: 'web', to: 'core', label: 'loadUser()' },
              { id: 'e2', from: 'core', to: 'storage', label: 'readRow()' },
            ],
          },
          steps: [
            { id: 's1', title: 'Render triggers loadUser', detail: 'Web calls Core to fetch user 1.', highlightIds: ['web', 'core'], highlightEdgeIds: ['e1'], citation: { file: 'packages/web/src/app.ts', line: 3 } },
            { id: 's2', title: 'Core reads from Storage', detail: 'Core delegates to readRow in storage.', highlightIds: ['core', 'storage'], highlightEdgeIds: ['e2'], citation: { file: 'packages/core/src/service.ts', line: 2 } },
          ],
          comparison: null,
          followUps: [{ label: 'Why does Web also import Storage directly?', question: 'Why does packages/web/src/app.ts import readRow directly?' }],
        }),
      };
    },
  });
  await adapter.scanStatic('main');
  adapter.startEnrich('review-1', true);
  await adapter.waitForIdle();

  const progress = adapter.progress();
  expect(progress).toMatchObject({ state: 'error', done: 0, error: expect.stringContaining('Upstream 503') });
  expect(progress.failed).toBeGreaterThan(0);
  const checkpoints = (status: string) =>
    (conn.prepare('SELECT count(*) AS n FROM architecture_stage2_checkpoints WHERE status = ?').get(status) as { n: number }).n;
  expect(checkpoints('failed')).toBeGreaterThan(0);
  expect(checkpoints('done')).toBe(0);

  // The fallback answer is not cached, so asking again after recovery returns the real one.
  const fallback = await adapter.explain({ question: 'Trace how users are loaded' });
  expect(fallback.diagram.kind).toBe('architecture');
  expect(fallback.caveats[0]).toContain('Upstream 503');
  failing = false;
  const answer = await adapter.explain({ question: 'Trace how users are loaded' });
  expect(answer.diagram.kind).toBe('sequence');
  expect(answer.conclusion).toContain('Web calls Core');
  expect(answer.steps[0]?.citation?.snippet).toContain('loadUser');
});

test('PinnedSourceReader blocks unlisted files, symlinks and secrets, and reads the committed text or throws when stopped', async () => {
  const { repoDir } = makeFixtureRepo();
  const secretToken = 'ghp_1234567890abcdef1234567890abcdef1234';
  writeFileSync(join(repoDir, '.env'), `SECRET=${secretToken}\n`);
  writeFileSync(join(repoDir, 'packages', 'core', 'src', 'leaked.ts'), `export const key = "${secretToken}";\n`);
  const outsideFile = join(mkdtempSync(join(tmpdir(), 'relay-outside-')), 'escape.ts');
  dirs.push(outsideFile);
  writeFileSync(outsideFile, 'export const escaped = true;\n');
  symlinkSync(outsideFile, join(repoDir, 'packages', 'core', 'src', 'link.ts'));

  const known = new Set([
    'packages/core/src/service.ts',
    'packages/core/src/leaked.ts',
    'packages/core/src/link.ts',
  ]);
  const reader = new PinnedSourceReader({ repoDir, commitSha: null, knownFiles: known, secrets: [secretToken] });

  expect(await reader.read('packages/core/src/service.ts')).toContain('loadUser');
  expect(await reader.read('.env')).toBeNull();
  expect(await reader.read('packages/core/src/link.ts')).toBeNull();
  expect(await reader.read('packages/core/src/leaked.ts', true)).toBeNull();
  // Static rule checks may still read non-secret or unscreened code when explicitly requested
  expect(await reader.read('packages/core/src/leaked.ts', false)).toContain('export const key');

  const { repoDir: committed, pin: commitSha } = sharedRepo();
  const file = 'packages/core/src/service.ts';
  const knownFiles = new Set([file, 'packages/core/src/gone.ts']);
  const pinned = new PinnedSourceReader({ repoDir: committed, commitSha, knownFiles });
  expect(await pinned.read(file)).toContain('loadUser');
  expect(await pinned.read('packages/core/src/gone.ts')).toBeNull();
  const stopped = new PinnedSourceReader({ repoDir: committed, commitSha, knownFiles, signal: AbortSignal.abort(new Error('stopped')) });
  await expect(stopped.read(file)).rejects.toThrow('stopped');
});

test('boundary rules ignore public imports, flag protected and pure-root uses, and keep short stable ids', () => {
  const owners: SubsystemOwner[] = [{
    id: 'storage',
    job: 'SQLite database access',
    paths: ['packages/storage/src/'],
    protectedPatterns: ['new DatabaseSync('],
    pureRoots: [{ path: 'packages/core/src/pure/', forbiddenPatterns: ['Date.now('] }],
  }];
  const sources: Record<string, string> = {
    'packages/web/src/ok.ts': "import { readRow } from '../../storage/src/db';\nexport const x = readRow('1');\n",
    'packages/web/src/bad.ts': "import { DatabaseSync } from 'node:sqlite';\nexport const db = new DatabaseSync(':memory:');\n",
    'packages/core/src/pure/calc.ts': 'export const stamp = () => Date.now();\n',
  };

  const hits = detectGuardrailBoundaryViolations(Object.keys(sources), (p, visit) => visit(sources[p]!, 1), owners);
  expect(hits.some((h) => h.file === 'packages/web/src/ok.ts')).toBe(false);
  expect(hits.some((h) => h.file === 'packages/web/src/bad.ts' && h.kind === 'outside' && h.pattern === 'new DatabaseSync(')).toBe(true);
  expect(hits.some((h) => h.file === 'packages/core/src/pure/calc.ts' && h.kind === 'pure' && h.pattern === 'Date.now(')).toBe(true);

  // A finding id stays short, stable and distinct however long its path is.
  const deep = `packages/web/${'nested-folder/'.repeat(20)}`;
  const deepHits = () => detectGuardrailBoundaryViolations([`${deep}a.ts`, `${deep}b.ts`], (_path, visit) => visit('new DatabaseSync();\n', 1), owners).map((hit) => hit.id);
  expect(deepHits()).toEqual(deepHits());
  expect(new Set(deepHits()).size).toBe(2);
  for (const id of deepHits()) expect(id.length).toBeLessThanOrEqual(ARCHIFY_LIMITS.id);
});

test('whatever the model sends, a saved review still reads back through the contract with only known boxes and files', async () => {
  const long = 'word '.repeat(600);
  const files = Array.from({ length: 50 }, (_, line) => ({ file: 'packages/web/src/app.ts', line: line + 1 }));
  const { adapter, conn } = openAdapter(sharedRepo().repoDir, {
    callModel: async (prompt) => {
      if (prompt.includes('Summarize each software module')) {
        return { ok: true, text: JSON.stringify({ modules: [
          null, { id: 'made-up', plainRole: 'Nothing.' },
          { id: 'packages-core-src', plainRole: long, subsystem: 7, cohesion: 'mixed', concerns: ['User data access', null, 4],
            mixedFinding: { title: long, summary: long, howToFix: 3, file: 'packages/core/src/service.ts', line: -2.5 } },
        ] }) };
      }
      if (prompt.includes('cross-cutting concern')) {
        return { ok: true, text: JSON.stringify({
          label: long, state: 'bypassed', summary: long,
          ownerBoxIds: [' ', null, 'nowhere', 'packages/storage', 'packages/storage'],
          participatingBoxIds: [...Array(60).fill('nowhere'), 'packages/web'],
          where: [{ file: '/etc/passwd', line: 1 }, { file: 'packages/core/src/service.ts', line: 'two' }, ...files],
          finding: { title: long, summary: long, whyItMatters: long, howToFix: long, verify: long, severity: 'awful', category: 'nonsense' },
        }) };
      }
      return { ok: true, text: JSON.stringify({ findings: [null, 3] }) };
    },
  });
  await adapter.scanStatic('main');
  adapter.startEnrich('review-1', true);
  await adapter.waitForIdle();
  expect(adapter.progress()).toMatchObject({ state: 'complete', runId: 'review-1' });

  const view = archifyDiagramView.parse(await adapter.diagram());
  const concern = view.concerns?.find((c) => c.state === 'bypassed');
  expect(concern).toMatchObject({ ownerBoxIds: ['packages/storage'], participatingBoxIds: ['packages/web'] });
  expect(concern?.where).toHaveLength(ARCHIFY_LIMITS.concern.where);
  expect(concern?.where[0]).toEqual({ file: 'packages/core/src/service.ts', line: 1 });
  const page = archifyFindingsPage.parse(adapter.findings({ status: 'open', category: 'split_concern' }));
  expect(page.total).toBe(1);
  expect(page.items).toMatchObject([{ provenance: 'ai' }]);
  expect(page.items[0]).toMatchObject({ severity: 'warning', boxIds: ['packages/web'] });
  expect(archifyFindingsPage.parse(adapter.findings({ category: 'mixed_responsibilities' })).items[0]).toMatchObject({
    boxIds: ['packages/core'], where: [{ file: 'packages/core/src/service.ts', line: 1 }],
  });

  // Rows an older review saved without these limits are cut when they are read.
  conn.prepare('UPDATE architecture_concerns SET label = ?, where_json = ?, owner_box_ids_json = ?')
    .run('x'.repeat(900), JSON.stringify([...files, { file: 3, line: 1.5 }]), JSON.stringify(Array.from({ length: 90 }, (_, i) => `b${i}`)));
  archifyDiagramView.parse(await adapter.diagram());
});

test('a concern reads its callers first and every file in parts, and says what it could not read', async () => {
  const { repoDir } = makeFixtureRepo();
  const secret = 'ghp_1234567890abcdef1234567890abcdef1234';
  const names = Array.from({ length: 40 }, (_, i) => `packages/core/src/unit${i}.ts`);
  for (const name of names) writeFileSync(join(repoDir, name), `${'// filler line for this unit\n'.repeat(400)}export const unit = 1;\n`);
  writeFileSync(join(repoDir, 'packages/core/src/leak.ts'), `export const key = '${secret}';\n`);
  const all = [...names, 'packages/core/src/leak.ts', 'packages/web/src/app.ts'];
  const prompts: string[] = [];
  const outcome = await analyzeConcernFullFiles({
    seed: { id: 'theme:x', label: 'Payments', files: [...names, 'packages/core/src/leak.ts'], ownerPaths: [] },
    reader: new PinnedSourceReader({ repoDir, commitSha: null, knownFiles: new Set(all), secrets: [secret] }),
    scan: { commitSha: null, scannedAt: 1, scanMs: 1, language: 'ts', filesCount: all.length, moduleGraph: { modules: [], edges: [] }, findings: { diagnostics: [] } },
    callIndex: buildCallGraphIndex({ imports: [{ from: 'packages/web/src/app.ts', to: names[39]!, line: 1 }], functions: [] }),
    boxCatalog: '',
    callModel: async (prompt) => { prompts.push(prompt); return { ok: true, text: '{"state":"one_owner"}' }; },
    signal: new AbortController().signal,
  });
  const parts = prompts.slice(0, -1);
  expect(parts.length).toBeGreaterThan(1);
  expect(parts[0]).toContain('### packages/web/src/app.ts');
  for (const name of names) expect(parts.some((part) => part.includes(`### ${name} `)), name).toBe(true);
  expect(prompts.join()).not.toContain(secret);
  expect(prompts.at(-1)).toContain('1 file could not be read safely (leak.ts).');
  expect(outcome).toMatchObject({ ok: true, data: { omissionNote: '1 file could not be read safely (leak.ts).' } });
});

test('concern seeds merge synonyms and keep every file, and duplicate and barrel helpers report exact totals', async () => {
  const { repoDir } = makeFixtureRepo();
  const barrelPath = 'packages/core/src/index.ts';
  writeFileSync(join(repoDir, barrelPath), "export { loadUser } from './users';\nexport type { User } from './types';\n");
  const dupBody = Array.from({ length: 12 }, (_, i) => `  const step${i} = normalizeInputValue(payload.field${i}, config.mode);`).join('\n');
  writeFileSync(join(repoDir, 'packages/core/src/dupA.ts'), `export function runA(payload: any, config: any) {\n${dupBody}\n  return step0;\n}\n`);
  writeFileSync(join(repoDir, 'packages/web/src/dupB.ts'), `export function runB(payload: any, config: any) {\n${dupBody}\n  return step0;\n}\n`);

  const reader = new PinnedSourceReader({
    repoDir, commitSha: null, knownFiles: new Set([barrelPath, 'packages/core/src/dupA.ts', 'packages/web/src/dupB.ts']),
  });
  expect(await isPureBarrelFile(reader, barrelPath)).toBe(true);
  expect(await isPureBarrelFile(reader, 'packages/core/src/dupA.ts')).toBe(false);

  const { chunks, omitted } = await packFullFileChunks(reader, ['packages/core/src/dupA.ts', 'packages/web/src/dupB.ts', 'packages/web/src/gone.ts'], 600);
  expect(omitted).toEqual(['packages/web/src/gone.ts']);
  expect(chunks.length).toBeGreaterThanOrEqual(2);
  expect(chunks.join('\n')).toContain('return step0;');

  const dups = detectCrossModuleDuplicates(
    [{ path: 'packages/core/src/dupA.ts' }, { path: 'packages/web/src/dupB.ts' }],
    { 'packages/core/src/dupA.ts': 'core', 'packages/web/src/dupB.ts': 'web' },
    repoDir,
  );
  expect(dups.items.length).toBe(1);
  expect(dups.total).toBe(1);

  const merged = buildConcernSeeds(
    { commitSha: 'abc', scannedAt: 1, scanMs: 1, language: 'ts', filesCount: 3, moduleGraph: { modules: [], edges: [] }, findings: { diagnostics: [] }, duplicates: [] },
    [],
    [
      { label: 'Authentication', files: ['packages/server/src/auth/login.ts'] },
      { label: 'Auth handling', files: ['packages/web/src/auth/gate.ts'] },
      { label: 'Database access', files: ['packages/storage/src/db.ts'] },
      { label: 'SQLite storage layer', files: ['packages/storage/src/migrate.ts'] },
    ],
  );
  expect(merged).toHaveLength(2);

  // Themes keep every file their modules name.
  const billing = Array.from({ length: 30 }, (_, i) => `src/billing/part${i}.ts`);
  const empty = { commitSha: null, scannedAt: 1, scanMs: 1, language: 'ts', filesCount: 30, moduleGraph: { modules: [], edges: [] }, findings: { diagnostics: [] } };
  const [seed] = buildConcernSeeds(empty, [], [{ label: 'Billing', files: billing.slice(0, 15) }, { label: 'Billing logic', files: billing.slice(15) }]);
  expect(seed?.files).toEqual(billing);
});

function writeFiles(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'relay-archify-ws-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** Reviews one concern over `files`, answering each prompt by its kind, and records every prompt. */
async function reviewConcern(files: Readonly<Record<string, string>>, notes: { extract: string; fold?: string }, boxCatalog = '') {
  const names = Object.keys(files);
  const prompts: string[] = [];
  const outcome = await analyzeConcernFullFiles({
    seed: { id: 'theme:x', label: 'Payments', files: names, ownerPaths: [] },
    reader: new PinnedSourceReader({ repoDir: writeFiles(files), commitSha: null, knownFiles: new Set(names) }),
    scan: { commitSha: null, scannedAt: 1, scanMs: 1, language: 'ts', filesCount: names.length, moduleGraph: { modules: [], edges: [] }, findings: { diagnostics: [] } },
    callIndex: buildCallGraphIndex(undefined),
    boxCatalog,
    callModel: async (prompt) => {
      prompts.push(prompt);
      const note = prompt.startsWith('Condense') ? notes.fold ?? 'short' : notes.extract;
      return { ok: true, text: JSON.stringify({ notes: [note] }) };
    },
    signal: new AbortController().signal,
  });
  for (const prompt of prompts) expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(ARCHITECTURE_MAX_PROMPT_BYTES);
  const kinds = prompts.map((prompt) => prompt.split(' ')[0]);
  return { outcome, prompts, kinds };
}


test('concern-prompts-stay-under-limit: large files are split by bytes, long notes are folded, and notes that never shrink stop', async () => {
  const multibyte = { 'src/pay.ts': `// ${'漢'.repeat(100)}\n`.repeat(1_000) };
  // Oversized notes are folded, even one too big for a single prompt, and every source line is still sent.
  const folded = await reviewConcern(multibyte, { extract: '漢'.repeat(100_000) });
  expect(folded.outcome.ok).toBe(true);
  expect(folded.kinds.filter((kind) => kind === 'You').length).toBeGreaterThan(3);
  expect(folded.prompts.join('\n')).toContain('\n1000: // 漢');
  expect(folded.kinds).toContain('Condense');
  expect(folded.kinds.at(-1)).toBe('Synthesize');

  const long = 'x'.repeat(250_000);
  const stuck = await reviewConcern(multibyte, { extract: long, fold: long });
  expect(stuck.outcome).toMatchObject({ ok: false, error: expect.stringContaining('too long') });
  expect(stuck.kinds).not.toContain('Synthesize');
  expect(stuck.kinds.length).toBeLessThan(200);

  // A one-part review too big to send at once is extracted, then combined.
  const onePart = await reviewConcern({ 'src/pay.ts': `// ${'a'.repeat(100)}\n`.repeat(600) }, { extract: 'ok' }, 'b'.repeat(150_000));
  expect(onePart.outcome.ok).toBe(true);
  expect(onePart.kinds).toEqual(['You', 'Synthesize']);

  // A long symbol list is cut and says how many were left out.
  const matchedFunctions = Array.from({ length: 5_000 }, (_, i) => ({ file: 'src/pay.ts', name: `pay${i}`, line: i + 1, endLine: i + 1 }));
  const summary = formatCallChainSummary({ seedFiles: [], chainFiles: [], hops: [], unfollowedMatches: [], matchedFunctions });
  expect(summary.split('\n')).toHaveLength(10);
  expect(summary).toContain('(+4992 more matched symbols not listed)');
});

test('the map covers every language, and shows one it cannot analyze by folder with the reason', () => {
  const { repoDir } = makeFixtureRepo();
  mkdirSync(join(repoDir, 'services', 'jobs'), { recursive: true });
  mkdirSync(join(repoDir, 'legacy', 'billing'), { recursive: true });
  writeFileSync(join(repoDir, 'services', 'jobs', 'store.py'), 'def load():\n    return 1\n');
  writeFileSync(join(repoDir, 'services', 'jobs', 'run.py'), 'from services.jobs.store import load\n\ndef run():\n    return load()\n');
  writeFileSync(join(repoDir, 'legacy', 'billing', 'invoice.rb'), 'class Invoice\nend\n');
  // No root go.mod, so Go's own analysis refuses this project wherever the test runs.
  writeFileSync(join(repoDir, 'legacy', 'billing', 'main.go'), 'package main\n');

  const { scan } = runArchifyStaticScan({ repoDir, commitSha: null });
  const modules = new Map(scan.moduleGraph.modules.map((m) => [m.path, m]));
  expect(scan.language).toBe('ts, py');
  expect(scan.moduleGraph.fileModules).toMatchObject({
    'packages/web/src/app.ts': modules.get('packages/web/src')!.id,
    'services/jobs/run.py': expect.any(String),
    'legacy/billing/invoice.rb': modules.get('legacy/billing')!.id,
  });
  expect(modules.get('legacy/billing')).toMatchObject({ files: 2, fanIn: 0, fanOut: 0 });
  expect(scan.callIndex?.imports.some((hop) => hop.from === 'services/jobs/run.py')).toBe(true);
  expect(scan.moduleGraph.edges.length).toBeGreaterThan(0);
  expect(scan.omittedFiles).toBe(2);
  expect(scan.unreadLanguages).toEqual([
    { language: 'go', files: 1, reason: expect.stringContaining('go.mod') },
    { language: 'ruby', files: 1, reason: 'Relay cannot read the imports of this language yet.' },
  ]);

  const layers = countModuleLayers(scan.moduleGraph);
  expect(layers.map((layer) => layer.id)).toEqual(['interface', 'core', 'data', 'external', 'shared']);
  expect(layers.reduce((sum, layer) => sum + layer.moduleCount, 0)).toBe(scan.moduleGraph.modules.length);
  expect(layers.filter((layer) => layer.moduleCount > 0).length).toBeGreaterThan(1);

  // Modules from two languages join on the same folder and stay apart when only their ids match.
  const graphOf = (path: string, file: string) => ({
    modules: [{ id: 'a-b', label: path, path, files: 1, loc: 5, fanIn: 0, fanOut: 0, entry: [file] }], edges: [], fileModules: { [file]: 'a-b' },
  });
  const mapOf = (language: string, path: string, file: string) => ({
    language, graph: graphOf(path, file), diagnostics: [], files: [{ path: file }], callIndex: { imports: [], functions: [] },
  });
  const { graph: merged } = mergeLanguageMaps([mapOf('ts', 'a/b', 'a/b/x.ts'), mapOf('py', 'a-b', 'a-b/y.py')], groupByFolder(['a/b/z.rb'], () => 3));
  expect(merged.modules.map(({ id, path, files, loc }) => ({ id, path, files, loc }))).toEqual([
    { id: 'a-b', path: 'a/b', files: 2, loc: 8 }, { id: 'a-b-py', path: 'a-b', files: 1, loc: 5 },
  ]);
  expect(merged.fileModules).toEqual({ 'a/b/x.ts': 'a-b', 'a-b/y.py': 'a-b-py', 'a/b/z.rb': 'a-b' });
});

const manifest = (name: string, rest: object = {}) => JSON.stringify({ name, type: 'module', ...rest });

const WORKSPACE = {
  'package.json': manifest('demo', { private: true, workspaces: ['packages/*'] }),
  'packages/core/package.json': manifest('@demo/core', {
    exports: {
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './subpath': './src/subpath.ts',
      './features/*': './dist/features/*.js',
    },
  }),
  'packages/core/src/index.ts': 'export const core = 1;\n',
  'packages/core/src/subpath.ts': 'export const sub = 2;\n',
  'packages/core/src/features/auth.ts': 'export const auth = 3;\n',
  'packages/core/src/secret.ts': 'export const secret = 4;\n',
  'packages/plain/package.json': manifest('plain', { main: 'lib/main.js' }),
  'packages/plain/lib/main.js': 'export const plain = 1;\n',
  'packages/plain/lib/extra.js': 'export const extra = 1;\n',
  'packages/web/package.json': manifest('@demo/web'),
  'packages/web/src/app.ts': [
    "import { core } from '@demo/core';",
    "import { sub } from '@demo/core/subpath';",
    "import { auth } from '@demo/core/features/auth';",
    "import { plain } from 'plain';",
    "import { extra } from 'plain/lib/extra';",
    "import { secret } from '@demo/core/secret';",
    "import React from 'react';",
    "import { z } from 'zod';",
    'export const app = [core, sub, auth, plain, extra, secret, React, z];',
    '',
  ].join('\n'),
};

test('local packages resolve without node_modules, even through declaration paths, and draw counted arrows', () => {
  const root = writeFiles(WORKSPACE);
  // Building the map validates the linked facts against Archify's strict schemas and throws on any error.
  const { callIndex, graph } = analyzeLanguage(root, 'ts');

  expect(Object.fromEntries(callIndex.imports.map((row) => [row.line, row.to]))).toEqual({
    1: 'packages/core/src/index.ts',
    2: 'packages/core/src/subpath.ts',
    3: 'packages/core/src/features/auth.ts',
    4: 'packages/plain/lib/main.js',
    5: 'packages/plain/lib/extra.js',
  });
  // Lines 6 to 8: a subpath `exports` does not list, and two third-party packages.
  expect(graph).toMatchObject({ unresolved: { external: 3 } });

  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');

  const { scan } = runArchifyStaticScan({ repoDir: root, commitSha: git('rev-parse', 'HEAD') });
  const { diagram } = buildArchifyWorkspace({
    scan, owners: [], ownersConfigured: false, decisions: new Map(), scopeId: null, focusId: null, now: 1,
  });

  archifyDiagramView.parse(diagram);
  expect(Object.fromEntries(scan.moduleGraph.modules.map((m) => [m.path, [m.fanIn, m.fanOut]]))).toMatchObject({
    'packages/web/src': [0, 3],
    'packages/core/src': [1, 0],
    'packages/core/src/features': [1, 0],
    'packages/plain': [1, 0],
  });
  expect(diagram.routes.map((route) => route.id).sort()).toEqual(['packages/web->packages/core', 'packages/web->packages/plain']);

  // A tsconfig path to a declaration file still links to the source, and the import counts still add up.
  const typed = writeFiles({
    'package.json': manifest('demo', { private: true, workspaces: ['packages/*'] }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', paths: { '@demo/core': ['./types/core.d.ts'] } },
      include: ['packages'],
    }),
    'types/core.d.ts': 'export declare const core: number;\n',
    'packages/core/package.json': manifest('@demo/core', { exports: './src/index.ts' }),
    'packages/core/src/index.ts': 'export const core = 1;\n',
    'packages/web/package.json': manifest('@demo/web'),
    'packages/web/src/app.ts': "import { core } from '@demo/core';\nexport const app = core;\n",
  });
  // Archify counts this import as unknown, not external, and rejects facts whose counts do not add up.
  const declared = analyzeLanguage(typed, 'ts');

  expect(declared.callIndex.imports.map((row) => row.to)).toEqual(['packages/core/src/index.ts']);
  expect(declared.graph).toMatchObject({ unresolved: { external: 0, unknown: 0, outside: 0, opaque: 0 } });
});

const HUGE = `${'Long words 😀 '.repeat(500)}`;

test('explainer answers fit the contract at the longest text a model can send, in every diagram shape', async () => {
  const many = <T>(make: (i: number) => T) => Array.from({ length: 40 }, (_, i) => make(i));
  const cite = { file: 'packages/web/src/app.ts', line: -4 };
  let reply: unknown = {
    conclusion: HUGE,
    bullets: [null, { text: '  ' }, ...many(() => ({ text: HUGE, citations: many(() => cite) }))],
    diagram: {
      kind: 'sequence',
      nodes: [null, { id: ' ', label: ' ' }, ...many((i) => ({ id: `${HUGE}${i}`, label: HUGE, sublabel: HUGE, layer: `${i}${HUGE}` }))],
      edges: many((i) => ({ id: i % 2 ? HUGE : ' ', from: `${HUGE}${i % 5}`, to: `${HUGE}${(i + 1) % 5}`, label: i % 3 ? HUGE : ' ', variant: 'loud' })),
    },
    steps: many((i) => ({ id: HUGE, title: HUGE, detail: HUGE, highlightIds: [' ', null, ...many((n) => `${HUGE}${n}`)], highlightEdgeIds: [HUGE, 'none'], citation: i ? cite : 'none' })),
    comparison: { title: HUGE, columns: many(() => HUGE), rows: many(() => ({ label: HUGE, cells: many(() => ({ text: HUGE, tone: 'loud' })) })) },
    followUps: [{ label: ' ', question: 'x' }, ...many(() => ({ label: HUGE, question: HUGE }))],
    caveats: [' ', null, ...many(() => HUGE)],
  };
  const { repoDir } = sharedRepo();
  const { adapter } = openAdapter(repoDir, { callModel: async () => ({ ok: true, text: JSON.stringify(reply) }) });
  await adapter.scanStatic('main');
  const fits = (result: unknown) => {
    const parsed = architectureAuditWriteOutput.parse({ op: 'explain', head: HEAD, result });
    if (parsed.op !== 'explain') throw new Error('expected an answer');
    return parsed.result;
  };
  const ask = async (question: string) => fits(await adapter.explain({ question }));
  const nodesOf = (answer: Awaited<ReturnType<typeof ask>>) =>
    (answer.diagram.kind === 'sequence' ? answer.diagram.participants : answer.diagram.nodes).map((node) => node.id);

  const answer = await ask('😀'.repeat(400));
  expect(answer.diagram.kind).toBe('sequence');
  expect(answer.conclusion.endsWith('…')).toBe(true);
  expect(answer.steps).toHaveLength(ARCHIFY_LIMITS.explainer.steps);
  expect(new Set(nodesOf(answer)).size).toBe(ARCHIFY_LIMITS.explainer.nodes);
  expect(answer.steps[0]?.highlightIds).toEqual(nodesOf(answer));
  expect(answer.steps[0]?.highlightEdgeIds).toHaveLength(1);

  // The other shapes only differ in how nodes are drawn. The edge limit is covered above, and a dense map is slow to lay out.
  const { node, edge, nodes } = ARCHIFY_LIMITS.explainer;
  const over = (limit: number) => 'w '.repeat(limit).slice(0, limit + 1);
  for (const kind of ['architecture', 'workflow']) {
    reply = {
      conclusion: 'Drawn.',
      steps: [{ title: 'Start', detail: 'Here.' }],
      diagram: {
        kind,
        nodes: Array.from({ length: nodes + 1 }, (_, i) => ({ id: `n${i}`, label: over(node.label), sublabel: over(node.sublabel), layer: `${i}${over(node.layer)}` })),
        edges: Array.from({ length: 3 }, (_, i) => ({ id: `e${i}`, from: `n${i}`, to: `n${i + 1}`, label: over(edge.label) })),
      },
    };
    const drawn = await ask(`Draw the ${kind}`);
    expect(drawn.diagram.kind).toBe(kind);
    expect(nodesOf(drawn)).toHaveLength(nodes);
  }

  // Static facts stand in when the reply cannot be used, and take the same way out.
  reply = { conclusion: 7, diagram: [], steps: 'none' };
  const fallback = await ask('What is this?');
  expect(fallback.caveats[0]).toContain('incomplete reply');
  expect(fallback.steps[0]?.highlightIds.length).toBeGreaterThan(0);

  // An answer built from a finding with the longest text keeps its suggested fix.
  const boxId = `packages/${'deep-name-'.repeat(18)}`;
  const { explainer } = await buildArchifyExplainer({
    built: {
      diagram: { ...emptyDiagramView('ready'), boxes: [{
        id: boxId, label: 'Core', kind: 'backend', layer: 'Logic / Core', x: 0, y: 0, width: 1, height: 1, path: boxId, fileCount: 1, loc: 1, fanIn: 0, fanOut: 0,
        uncovered: false, files: [], findingsCount: 1, cycleCount: 0, hubCount: 0, hotspotCount: 0, leakCount: 0, boundaryCount: 0, undrawnCount: 0,
      }] },
      findings: [{
        id: 'F-1', code: 'x', category: 'cycle', severity: 'warning', title: 't'.repeat(200), summary: 's'.repeat(1000), howToFix: `Split it. ${'h'.repeat(980)}`,
        status: 'open', ignoreReason: null, expiresAt: null, boxIds: [boxId], edgeIds: [], where: [{ file: 'packages/core/src/service.ts', line: 1 }],
      }],
    },
    rawScan: null,
    reader: new PinnedSourceReader({ repoDir, commitSha: null, knownFiles: new Set(['packages/core/src/service.ts']) }),
    request: { question: 'Why?', target: { kind: 'finding', id: 'F-1' } },
  });
  architectureAuditWriteOutput.parse({ op: 'explain', head: HEAD, result: explainer });
  expect(explainer.leadFixDraft).toContain('Suggested fix: Split it.');
  expect(explainer.steps[0]?.highlightIds).toHaveLength(1);
});

test('a project with more areas than the map draws counts them all, says what is hidden, and can show any of them', () => {
  const ids = Array.from({ length: 12 }, (_, i) => `p${String(i).padStart(2, '0')}`);
  const scan = {
    commitSha: null, scannedAt: 1, scanMs: 1, language: 'ts', filesCount: 78, findings: { diagnostics: [] },
    moduleGraph: {
      modules: ids.map((id, i) => ({ id, label: id, path: `packages/${id}`, files: 12 - i, loc: 10, fanIn: 1, fanOut: 1, entry: [] })),
      edges: ids.slice(1).map((id, i) => ({ from: ids[i]!, to: id, weight: 1, evidence: [] })),
      fileModules: Object.fromEntries(ids.map((id) => [`packages/${id}/index.ts`, id])),
    },
  };
  const build = (focusId: string | null) => buildArchifyWorkspace({
    scan, owners: [], ownersConfigured: true, decisions: new Map(), scopeId: null, focusId, now: 1,
  });

  const { diagram, findings } = build(null);
  archifyDiagramView.parse(diagram);
  expect(diagram.boxes).toHaveLength(8);
  expect(diagram.routes).toHaveLength(7);
  expect(diagram.stats).toMatchObject({ areas: 12, hiddenAreas: 4, undrawnDeps: 4, uncoveredFolders: 12 });
  expect(diagram.otherAreas?.map((area) => area.id)).toEqual(['packages/p08', 'packages/p09', 'packages/p10', 'packages/p11']);
  expect(findings.find((f) => f.id === 'UNCOVERED-packages/p11')?.boxIds).toEqual(['packages/p11']);

  // Asking for a hidden area draws it with both neighbours, and the off-thread layout picks the same boxes.
  const focused = build('packages/p10').diagram;
  expect(focused.boxes.map((b) => b.id)).toEqual(expect.arrayContaining(['packages/p09', 'packages/p10', 'packages/p11']));
  expect(focused.routes.map((r) => r.id).sort()).toEqual(['packages/p09->packages/p10', 'packages/p10->packages/p11']);
  expect(focused.stats).toMatchObject({ hiddenAreas: 4, undrawnDeps: 0, uncoveredFolders: 12 });
  expect(new Set(buildLayoutIr(scan, [], null, 'packages/p10').components.map((c) => c.id))).toEqual(new Set(focused.boxes.map((b) => b.id)));

  // Arrows past the map limit are counted as not drawn.
  const six = Array.from({ length: 6 }, (_, i) => `p${i}`);
  const dense = six.flatMap((from) => six.filter((to) => to !== from).map((to) => ({ from, to, weight: 1, evidence: [] })));
  const crowded = buildArchifyWorkspace({
    scan: {
      commitSha: null, scannedAt: 1, scanMs: 1, language: 'ts', filesCount: 6, findings: { diagnostics: [] },
      moduleGraph: { modules: six.map((id) => ({ id, label: id, path: `packages/${id}`, files: 1, loc: 1, fanIn: 5, fanOut: 5, entry: [] })), edges: dense },
    },
    owners: [], ownersConfigured: false, decisions: new Map(), scopeId: null, focusId: null, now: 1,
  });
  expect(crowded.diagram.routes).toHaveLength(22);
  expect(crowded.diagram.stats).toMatchObject({ hiddenAreas: 0, undrawnDeps: 8 });
});

test('large files are read in pieces for rules, duplicates and review, and a missing commit fails the scan', async () => {
  const { repoDir } = makeFixtureRepo();
  const filler = `// ${'filler '.repeat(20)}\n`.repeat(9_000);
  const block = Array.from({ length: 8 }, (_, i) => `  const subtotal${i} = computeInvoiceSubtotal(order, customer, region${i});`).join('\n');
  const big = ['packages/core/src/big.ts', 'packages/web/src/big.ts'];
  for (const file of big) writeFileSync(join(repoDir, file), `${filler}${block}\nexport const db = new DatabaseSync(':memory:');\n`);
  const commitSha = initGitCommit(repoDir);
  writeFileSync(join(repoDir, 'packages/core/src/uncommitted.ts'), 'export const later = 1;\n');

  const owners: SubsystemOwner[] = [{ id: 'storage', job: 'SQLite access', paths: ['packages/storage/'], protectedPatterns: ['new DatabaseSync('], pureRoots: [] }];
  const { scan } = runArchifyStaticScan({ repoDir, commitSha, owners });
  expect(scan.filesCount).toBe(5);
  expect(scan.boundaryViolations?.map((hit) => [hit.file, hit.line])).toEqual(big.map((file) => [file, 9_009]));
  expect(scan.duplicates?.[0]).toMatchObject({ left: { line: 9_001 }, right: { line: 9_001 }, snippet: expect.stringContaining('subtotal0') });

  const reader = new PinnedSourceReader({ repoDir, commitSha, knownFiles: new Set(big) });
  const { chunks, omitted } = await packFullFileChunks(reader, [big[0]!]);
  expect(omitted).toEqual([]);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.at(-1)).toContain('9009: export const db');
  expect(Math.max(...chunks.map((chunk) => chunk.length))).toBeLessThan(100_000);

  // Pieces are cut at line breaks, each saying where it starts.
  const path = join(repoDir, 'long.txt');
  const lines = `one\ntwo é\n${'x'.repeat(40)}\nlast`;
  writeFileSync(path, lines);
  const pieces: { text: string; firstLine: number }[] = [];
  forEachFilePiece(path, (piece, firstLine) => pieces.push({ text: piece, firstLine }), 16);
  expect(pieces.map((piece) => piece.text).join('')).toBe(lines);
  expect(pieces.length).toBeGreaterThan(2);
  for (const piece of pieces) expect(piece.firstLine).toBe(lines.slice(0, lines.indexOf(piece.text)).split('\n').length);

  expect(() => runArchifyStaticScan({ repoDir, commitSha: 'b'.repeat(40) })).toThrow();
});

const context = { host: [{ do: 'Global', dont: 'Skip' }], project: [{ do: 'Local', dont: 'Hide' }],
  rules: ['Use the store'], target: 'main', task: 'Check calls', windowTokens: 12400, secrets: [] };
const spans = sourceLines({ id: 's', path: 'a', startLine: 4,
  text: Array.from({ length: 129 }, () => '🌿"\\'.repeat(6)).join('\n') });
const question = { id: 'q', responsibilityId: 'job', anchorId: 'save', subject: { type: 'module' as const, id: 'a' }, required: [spans[0]!], contrary: [spans[1]!], operations: [{ id: 'op', spans }] };
const root = { areaId: 'a', rangeId: 'r', questions: [question] };

test('evidence packets send every line once within the exact byte limit, split on resume and block what cannot fit', () => {
  const areas = freezeAreas((['prior','doc','module','module','concern','prior'] as const).map((kind,i) =>
    ({ kind, id: i === 5 ? '2' : String(i), candidateIds: i === 4 ? [] : [String(i)] })));
  expect(areas.map(a => a.id)).toEqual(['2','4','3','1','0']);
  expect(areas[0]?.candidateIds).toEqual(['2','5']);
  expect(Object.isFrozen(areas)).toBe(true);
  expect(freezeAreas([
    { kind: 'prior', id: 'old', candidateIds: ['same'] },
    { kind: 'module', id: 'home', candidateIds: ['same'] },
  ])).toEqual([{ id: 'home', candidateIds: ['same'] }]);

  const pages = [...packets(root, context)];
  const seen = [];
  for (const page of pages) {
    if (!('prompt' in page)) throw new Error(page.reason);
    expect(page.bytes).toBe(Buffer.byteLength(page.prompt));
    expect(page.bytes).toBeLessThanOrEqual(1108);
    const q = page.range.questions[0]!;
    expect(q.contrary).toEqual(question.contrary);
    expect(q.required).toEqual(question.required);
    expect(page.prompt.indexOf('Global')).toBeLessThan(page.prompt.indexOf('Local'));
    expect(page.prompt).toContain(context.rules[0]);
    expect(q.operations[0]?.context).toEqual(seen.at(-1));
    seen.push(...q.operations[0]!.spans);
  }
  expect(seen).toEqual(spans);

  const q = { ...question, operations: [...question.operations, { id: 'b', spans }] };
  const [first] = splitRange({ ...root, questions: [q, question] });
  expect(first!.questions).toEqual([q]);
  const [next] = splitRange(first!);
  expect(next!.questions).toEqual([question]);
  expect(splitRange(next!)[0]!.questions[0]!.operations[0]!.spans).toHaveLength(64);
  expect([...packets(root, { ...context, windowTokens: null })][0]?.reason).toBe('context_unknown');
  expect([...packets(root, { ...context, tokens: () => 1, rules: ['x'.repeat(262144)] })][0]?.reason).toBe('context_too_small');
  expect([...packets(root, { ...context, rules: ['password="do-not-send"'] })][0]?.reason).toBe('insufficient_evidence');

  const atom = { ...root, questions: [{ ...question, operations: [] }] };
  const [fit] = packets(atom, context);
  if (!fit || !('prompt' in fit)) throw new Error('Expected a prompt');
  const windowTokens = Math.ceil((fit.bytes + 8192) * 4 / 3);
  const exact = { ...context, windowTokens };
  expect([...packets(atom, exact)]).toEqual([fit]);
  const over = { ...exact, task: context.task + '!' };
  expect([...packets(atom, over)][0]?.reason).toBe('context_too_small');
  expect([...packets(atom, { ...over, tokens: () => 1 })][0]?.reason).toBeUndefined();

  // An ordinary token comparison does not stop the ranges after it.
  const compared = spans.map((span, i) => i === 3 ? { ...span, text: "if (token === '') return;" } : span);
  const all = [...packets({ ...root, questions: [{ ...question, operations: [{ id: 'op', spans: compared }] }] }, context)];
  expect(all.flatMap(page => {
    if (!('prompt' in page)) throw new Error(page.reason);
    return page.range.questions[0]!.operations[0]!.spans;
  })).toEqual(compared);
});

test('admits source declarations but blocks credential literals and known values before escaping', () => {
  function packet(text: string, path = 'a.ts') {
    const required = [{ ...spans[0]!, text, path }];
    return [...packets({ ...root, questions: [{ ...question, required, operations: [] }] },
      { ...context, secrets: ['internal_value'] })][0]!;
  }
  for (const source of ['token: string\nconst password = input', "if (token === '') {", "token == 'end' || token !== 'x'",
    'this.token = options.token', 'send({ token: options.token, password })', "const token = ''", 'token => token.id',
    "const label = token ? token : 'none'", 'const url = `/login?token=${token}`',
    'headers = { authorization: `Bearer ${token}` }', "type={shown ? 'password' : 'text'}", "ask('Pairing code: ', input)",
    '// Basic credentials are optional.']) {
    expect(packet(source), source).toHaveProperty('prompt');
  }
  for (const source of ['const password = "secret"', "token: 'abc'", 'const password = internal_value',
    "this.token = 'abc'", 'const password: string = "secret"', '{"password": "secret"}', 'password := "secret"',
    'password = """secret"""', "password = '\\'secret'", 'password = 12345678', "a ?? b\ntoken = 'abc'", 'token = `abc${suffix}`', "token === '' || (token = 'abc')",
    "fetch('/login?token=abc')", "if (token === 'ghp_" + 'a'.repeat(24) + "')", "auth('Bearer abcdefgh')"]) {
    expect(packet(source).reason, source).toBe('insufficient_evidence');
  }
  for (const path of ['.env.local', 'deploy.yml', 'run.sh']) {
    expect(packet('TOKEN=hunter2', path).reason).toBe('insufficient_evidence');
    expect(packet('TOKEN=$TOKEN', path)).toHaveProperty('prompt');
  }
  for (const [path, source] of [
    ['a.ts', "const password = '$Hunter42'"], ['a.ts', 'const password = "$Hunter42"'], ['a.ts', 'const password = `$Hunter42`'],
    ['a.ts', "const password = '${Hunter42}'"], ['a.ts', "fetch('/login?token=$Hunter42')"], ['a.py', "password = '$Hunter42'"],
    ['a.go', 'password := "$Hunter42"'], ['a.php', "$password = '$Hunter42';"], ['run.sh', "PASSWORD='$Hunter42'"],
    ['run.sh', 'PASSWORD="\\$Hunter42"'], ['run.sh', 'PASSWORD=${PASSWORD:-hunter2}'], ['deploy.yml', "password: '$Hunter42'"],
    ['docker-compose.yml', 'RELAY_UPDATER_TOKEN: ${RELAY_UPDATER_TOKEN:-hunter2}'],
    ['compose.yaml', 'password: hunter2'], ['settings.yaml', 'password: ${PASSWORD:-}'],
    ['settings.yaml', 'password: "$Hunter42!"'], ['settings.yaml', 'password: $Hunter42!'],
    ['Dockerfile', 'ENV DB_PASSWORD=hunter2'], ['Dockerfile', "ENV DB_PASSWORD='$Hunter42'"], ['docker/Dockerfile.web', 'ENV DB_PASSWORD hunter2'],
    ['Dockerfile', 'ARG API_KEY=hunter2'], ['Makefile', 'TOKEN ?= hunter2'], ['.npmrc', '_authToken=hunter2'],
    ['app.properties', 'db.password=$Hunter42'], ['settings.unknown', 'password=hunter2'], ['README.md', 'DB_PASSWORD=hunter2'],
    ['README.md', 'password: hunter2'],
  ] as const) {
    expect(packet(source, path).reason, path + ' ' + source).toBe('insufficient_evidence');
  }
  for (const [path, source] of [
    ['a.ts', 'const body = `{"token":"${token}"}`'], ['a.ts', 'const password = `${user.password}`'], ['a.py', 'connect(password=password)'],
    ['a.kt', 'val token = "$token"'], ['a.php', '$password = "$input";'], ['run.sh', 'PASSWORD="$DB_PASSWORD"'],
    ['run.sh', 'curl "https://x.test/?token=$TOKEN"'], ['run.sh', 'TOKEN=$(cat token.txt)'], ['deploy.yml', "token: '${{ secrets.TOKEN }}'"],
    ['docker-compose.yml', '      RELAY_UPDATER_TOKEN: ${RELAY_UPDATER_TOKEN:-}'],
    ['deploy/compose.yaml', 'password: ${PASSWORD}'],
    ['.github/workflows/release.yml', 'GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}'],
    ['Dockerfile', 'ARG TOKEN\nENV TOKEN=${TOKEN} DB_PASSWORD="$DB_PASSWORD"'], ['Dockerfile', 'ENV DB_PASSWORD $DB_PASSWORD'],
    ['Makefile', 'TOKEN ?= $(shell cat token.txt)'], ['app.properties', 'db.password=${DB_PASSWORD}'], ['query.sql', 'SET token = excluded.token'],
    ['README.md', 'Password: at least 8 characters.'], ['prices.json', '{"cost_per_token": 1.5e-05}'],
  ] as const) {
    expect(packet(source, path), path + ' ' + source).toHaveProperty('prompt');
  }
  for (const field of ['host', 'project']) {
    const settings = { ...context, [field]: [{ do: 'Hide internal_value', dont: 'Publish' }], secrets: ['internal_value'] };
    expect([...packets(root, settings)][0]?.reason).toBe('insufficient_evidence');
  }
});

import {
  ARCHIFY_LIMITS, archifyDiagramView, archifyFindingsPage, architectureAuditWriteOutput, type AuditHead, type SubsystemOwner,
} from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { ArchifyAdapter } from '../../src/architecture/archify-adapter';
import { isPureBarrelFile, packFullFileChunks } from '../../src/architecture/archify-ai-context';
import { buildConcernSeeds } from '../../src/architecture/archify-ai-pass';
import { buildCallGraphIndex } from '../../src/architecture/archify-callgraph';
import { detectCrossModuleDuplicates } from '../../src/architecture/archify-duplicates';
import { buildArchifyExplainer } from '../../src/architecture/archify-explainer';
import { detectGuardrailBoundaryViolations } from '../../src/architecture/archify-findings';
import { groupByFolder, mergeLanguageMaps } from '../../src/architecture/archify-languages';
import { forEachFilePiece } from '../../src/architecture/archify-pieces';
import { compileArchitectureIr } from '../../src/architecture/archify-layout-compiler';
import { analyzeConcernFullFiles } from '../../src/architecture/archify-prompts';
import { buildArchifyWorkspace, buildLayoutIr, countModuleLayers, emptyDiagramView } from '../../src/architecture/archify-pure';
import { PinnedSourceReader } from '../../src/architecture/archify-source';
import { runArchifyStaticScan } from '../../src/architecture/archify-worker';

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

const directRunners = {
  scanRunner: async (input: { readonly repoDir: string; readonly commitSha: string | null; readonly owners: readonly SubsystemOwner[] }) => {
    const res = runArchifyStaticScan(input);
    return { scan: res.scan, precompiledLayouts: res.precompiledLayouts };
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

test('ArchifyAdapter scans a repo, persists ignores, and builds grounded explainers without caching fallbacks', async () => {
  const { repoDir, projectDir } = makeFixtureRepo();
  const conn = openProjectDatabase(join(projectDir, 'project.db'));
  try {
    let clock = Date.UTC(2027, 0, 1);
    let failExplain = true;
    const adapter = new ArchifyAdapter({
      conn, projectDir, repoDir, now: () => clock, ...directRunners,
      callModel: async () => {
        if (failExplain) return { ok: false, reason: 'error', message: 'Temporary model outage' };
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

    expect((await adapter.diagram()).status).toBe('empty');

    const scan = await adapter.scanStatic('main');
    expect(scan.status).toBe('ready');
    expect(scan.modules).toBeGreaterThanOrEqual(2);

    const diagram = await adapter.diagram();
    expect(diagram.status).toBe('ready');
    expect(diagram.boxes.length).toBeGreaterThanOrEqual(2);
    expect(diagram.routes.length).toBeGreaterThanOrEqual(1);
    expect(diagram.viewBox[0]).toBeGreaterThan(0);

    // Ignore (dated & forever) and reopen persist in architecture_finding_decisions
    const ignored = adapter.ignoreFinding('DEMO-1', 'Planned cleanup', '2027-06-01');
    expect(ignored.expiresAt).toBe(Date.UTC(2027, 5, 1));
    const forever = adapter.ignoreFinding('DEMO-1', 'Intentional design', null);
    expect(forever.expiresAt).toBeNull();
    expect(adapter.reopenFinding('DEMO-1').status).toBe('open');

    // First explain fails -> returns fallback AND does NOT cache it; retrying after recovery returns real AI answer!
    const fallback = await adapter.explain({ question: 'Trace how users are loaded' });
    expect(fallback.diagram.kind).toBe('architecture');
    expect(fallback.caveats[0]).toContain('Temporary model outage');

    failExplain = false;
    const seqExplain = await adapter.explain({ question: 'Trace how users are loaded' });
    expect(seqExplain.diagram.kind).toBe('sequence');
    expect(seqExplain.conclusion).toContain('Web calls Core');
    expect(seqExplain.steps[0]?.citation?.snippet).toContain('loadUser');

    clock += 1000;
  } finally {
    conn.db.close();
  }
});

test('Pinned commit scan ignores uncommitted working-copy edits and labels with the exact commit SHA', async () => {
  const { repoDir, projectDir } = makeFixtureRepo();
  const pin = initGitCommit(repoDir);

  // Add an uncommitted package on disk that must NOT appear in a pinned commit scan.
  mkdirSync(join(repoDir, 'packages', 'dirty', 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'packages', 'dirty', 'src', 'uncommitted.ts'), 'export const dirty = 1;\n');

  const conn = openProjectDatabase(join(projectDir, 'project.db'));
  try {
    const adapter = new ArchifyAdapter({ conn, projectDir, repoDir, now: () => Date.UTC(2027, 0, 1), ...directRunners });
    const res = await adapter.scanStatic('main');
    expect(res.status).toBe('ready');

    const diagram = await adapter.diagram();
    expect(diagram.commitSha).toBe(pin);
    expect(diagram.boxes.some((b) => b.path.includes('dirty'))).toBe(false);
    expect(existsSync(join(projectDir, 'architecture', 'archify', 'compiled-layouts.json'))).toBe(true);
  } finally {
    conn.db.close();
  }
});

test('Always-failing model never reports complete and records failed checkpoints honestly', async () => {
  const { repoDir, projectDir } = makeFixtureRepo();
  const conn = openProjectDatabase(join(projectDir, 'project.db'));
  try {
    const adapter = new ArchifyAdapter({
      conn, projectDir, repoDir, now: () => Date.UTC(2027, 0, 1), ...directRunners,
      callModel: async () => ({ ok: false, reason: 'error', message: 'Upstream 503' }),
    });

    await adapter.scanStatic('main');
    adapter.startEnrich('review-1', true);
    await adapter.waitForIdle();

    const progress = adapter.progress();
    expect(progress.state).toBe('error');
    expect(progress.failed).toBeGreaterThan(0);
    expect(progress.done).toBe(0);
    expect(progress.error).toContain('Upstream 503');

    const failedRows = conn.prepare("SELECT count(*) AS n FROM architecture_stage2_checkpoints WHERE status = 'failed'").get() as { n: number };
    expect(failedRows.n).toBeGreaterThan(0);
    const doneRows = conn.prepare("SELECT count(*) AS n FROM architecture_stage2_checkpoints WHERE status = 'done'").get() as { n: number };
    expect(doneRows.n).toBe(0);
  } finally {
    conn.db.close();
  }
});

test('PinnedSourceReader blocks out-of-inventory files, symlinks, and files containing secrets', async () => {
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
});

test('Canonical boundary rule ignores normal public imports and flags protected-pattern and pure-root violations', () => {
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
});

test('Stage-2 AI review merges roles, concerns, and findings cleanly with deterministic waitForIdle', async () => {
  const { repoDir, projectDir } = makeFixtureRepo();
  const conn = openProjectDatabase(join(projectDir, 'project.db'));
  try {
    let calls = 0;
    const adapter = new ArchifyAdapter({
      conn, projectDir, repoDir, now: () => Date.UTC(2027, 0, 1), ...directRunners,
      callModel: async (prompt) => {
        calls += 1;
        if (prompt.includes('Summarize each software module')) {
          return {
            ok: true,
            text: JSON.stringify({
              modules: [
                { id: 'packages-core-src', plainRole: 'Coordinates user loading business logic.', subsystem: 'Core', cohesion: 'clean', concerns: ['User data access'], mixedFinding: null },
                { id: 'packages-storage-src', plainRole: 'Reads user rows from local storage.', subsystem: 'Storage', cohesion: 'clean', concerns: ['User data access'], mixedFinding: null },
              ],
            }),
          };
        }
        if (prompt.includes('Verify the cross-cutting concern')) {
          return {
            ok: true,
            text: JSON.stringify({
              label: 'User data access',
              state: 'bypassed',
              summary: 'Web bypasses Core and imports Storage directly in app.ts.',
              ownerBoxIds: ['packages/storage'],
              participatingBoxIds: ['packages/web', 'packages/core', 'packages/storage'],
              where: [{ file: 'packages/web/src/app.ts', line: 2 }],
              finding: {
                category: 'split_concern',
                severity: 'warning',
                title: 'Web reads Storage directly instead of going through Core',
                summary: 'packages/web/src/app.ts imports readRow directly from Storage.',
                whyItMatters: 'Direct storage imports from the UI couple screens to database details.',
                howToFix: 'Route all user reads through Core loadUser().',
                verify: 'Check web imports only touch core.',
              },
            }),
          };
        }
        return { ok: true, text: JSON.stringify({ findings: [] }) };
      },
    });

    await adapter.scanStatic('main');
    adapter.startEnrich('review-1', true);
    await adapter.waitForIdle();

    const enriched = await adapter.diagram();
    expect(enriched.stage2?.state).toBe('complete');
    expect(enriched.stage2?.failed).toBe(0);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(enriched.concerns?.some((c) => c.label === 'User data access' && c.state === 'bypassed')).toBe(true);

    const aiFindings = adapter.findings({ status: 'open', category: 'split_concern', limit: 20 });
    expect(aiFindings.total).toBe(1);
    expect(aiFindings.items[0]?.provenance).toBe('ai');
  } finally {
    conn.db.close();
  }
});

test('buildConcernSeeds merges synonyms and duplicate/barrel helpers report exact totals', async () => {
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

  const seeds = buildConcernSeeds(
    { commitSha: 'abc', scannedAt: 1, scanMs: 1, language: 'ts', filesCount: 3, moduleGraph: { modules: [], edges: [] }, findings: { diagnostics: [] }, duplicates: [] },
    [],
    [
      { label: 'Authentication', files: ['packages/server/src/auth/login.ts'] },
      { label: 'Auth handling', files: ['packages/web/src/auth/gate.ts'] },
      { label: 'Database access', files: ['packages/storage/src/db.ts'] },
      { label: 'SQLite storage layer', files: ['packages/storage/src/migrate.ts'] },
    ],
  );
  expect(seeds).toHaveLength(2);
});

test('a pinned read returns the committed text and a stopped one throws instead of passing for a missing file', async () => {
  const { repoDir } = makeFixtureRepo();
  const commitSha = initGitCommit(repoDir);
  const file = 'packages/core/src/service.ts';
  writeFileSync(join(repoDir, file), 'export const changed = 1;\n');
  const knownFiles = new Set([file, 'packages/core/src/gone.ts']);
  const reader = new PinnedSourceReader({ repoDir, commitSha, knownFiles });
  expect(await reader.read(file)).toContain('loadUser');
  expect(await reader.read('packages/core/src/gone.ts')).toBeNull();
  const stopped = new PinnedSourceReader({ repoDir, commitSha, knownFiles, signal: AbortSignal.abort(new Error('stopped')) });
  await expect(stopped.read(file)).rejects.toThrow('stopped');
});

test('whatever the model sends, a saved review still reads back through the contract with only known boxes and files', async () => {
  const { repoDir, projectDir } = makeFixtureRepo();
  const conn = openProjectDatabase(join(projectDir, 'project.db'));
  const long = 'word '.repeat(600);
  const files = Array.from({ length: 50 }, (_, line) => ({ file: 'packages/web/src/app.ts', line: line + 1 }));
  try {
    const adapter = new ArchifyAdapter({
      conn, projectDir, repoDir, now: () => Date.UTC(2027, 0, 1), ...directRunners,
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
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ severity: 'warning', boxIds: ['packages/web'] });
    expect(archifyFindingsPage.parse(adapter.findings({ category: 'mixed_responsibilities' })).items[0]).toMatchObject({
      boxIds: ['packages/core'], where: [{ file: 'packages/core/src/service.ts', line: 1 }],
    });

    // Rows an older review saved without these limits are cut when they are read.
    conn.prepare('UPDATE architecture_concerns SET label = ?, where_json = ?, owner_box_ids_json = ?')
      .run('x'.repeat(900), JSON.stringify([...files, { file: 3, line: 1.5 }]), JSON.stringify(Array.from({ length: 90 }, (_, i) => `b${i}`)));
    archifyDiagramView.parse(await adapter.diagram());
  } finally {
    conn.db.close();
  }
});

test('a boundary finding keeps a short, stable and distinct id however long its path is', () => {
  const owners: SubsystemOwner[] = [{ id: 'storage', job: 'SQLite access', paths: ['packages/storage/'], protectedPatterns: ['openDb('], pureRoots: [] }];
  const deep = `packages/web/${'nested-folder/'.repeat(20)}`;
  const hits = () => detectGuardrailBoundaryViolations([`${deep}a.ts`, `${deep}b.ts`], (_path, visit) => visit('openDb();\n', 1), owners).map((hit) => hit.id);
  expect(hits()).toEqual(hits());
  expect(new Set(hits()).size).toBe(2);
  for (const id of hits()) expect(id.length).toBeLessThanOrEqual(ARCHIFY_LIMITS.id);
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

test('concern themes keep every file their modules name', () => {
  const files = Array.from({ length: 30 }, (_, i) => `src/billing/part${i}.ts`);
  const scan = { commitSha: null, scannedAt: 1, scanMs: 1, language: 'ts', filesCount: 30, moduleGraph: { modules: [], edges: [] }, findings: { diagnostics: [] } };
  const [seed] = buildConcernSeeds(scan, [], [{ label: 'Billing', files: files.slice(0, 15) }, { label: 'Billing logic', files: files.slice(15) }]);
  expect(seed?.files).toEqual(files);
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
});

test('modules from two languages join on the same folder and stay apart when only their ids match', () => {
  const graph = (path: string, file: string) => ({
    modules: [{ id: 'a-b', label: path, path, files: 1, loc: 5, fanIn: 0, fanOut: 0, entry: [file] }], edges: [], fileModules: { [file]: 'a-b' },
  });
  const map = (language: string, path: string, file: string) => ({
    language, graph: graph(path, file), diagnostics: [], files: [{ path: file }], callIndex: { imports: [], functions: [] },
  });
  const { graph: merged } = mergeLanguageMaps([map('ts', 'a/b', 'a/b/x.ts'), map('py', 'a-b', 'a-b/y.py')], groupByFolder(['a/b/z.rb'], () => 3));
  expect(merged.modules.map(({ id, path, files, loc }) => ({ id, path, files, loc }))).toEqual([
    { id: 'a-b', path: 'a/b', files: 2, loc: 8 }, { id: 'a-b-py', path: 'a-b', files: 1, loc: 5 },
  ]);
  expect(merged.fileModules).toEqual({ 'a/b/x.ts': 'a-b', 'a-b/y.py': 'a-b-py', 'a/b/z.rb': 'a-b' });
});

const HUGE = `${'Long words 😀 '.repeat(500)}`;

test.each(['architecture', 'sequence', 'workflow'])('a %s answer with the longest text a model can send always fits the contract', async (kind) => {
  const { repoDir, projectDir } = makeFixtureRepo();
  const conn = openProjectDatabase(join(projectDir, 'project.db'));
  const many = <T>(make: (i: number) => T) => Array.from({ length: 40 }, (_, i) => make(i));
  const cite = { file: 'packages/web/src/app.ts', line: -4 };
  let reply: unknown = {
    conclusion: HUGE,
    bullets: [null, { text: '  ' }, ...many(() => ({ text: HUGE, citations: many(() => cite) }))],
    diagram: {
      kind,
      nodes: [null, { id: ' ', label: ' ' }, ...many((i) => ({ id: `${HUGE}${i}`, label: HUGE, sublabel: HUGE, layer: `${i}${HUGE}` }))],
      edges: many((i) => ({ id: i % 2 ? HUGE : ' ', from: `${HUGE}${i % 5}`, to: `${HUGE}${(i + 1) % 5}`, label: i % 3 ? HUGE : ' ', variant: 'loud' })),
    },
    steps: many((i) => ({ id: HUGE, title: HUGE, detail: HUGE, highlightIds: [' ', null, ...many((n) => `${HUGE}${n}`)], highlightEdgeIds: [HUGE, 'none'], citation: i ? cite : 'none' })),
    comparison: { title: HUGE, columns: many(() => HUGE), rows: many(() => ({ label: HUGE, cells: many(() => ({ text: HUGE, tone: 'loud' })) })) },
    followUps: [{ label: ' ', question: 'x' }, ...many(() => ({ label: HUGE, question: HUGE }))],
    caveats: [' ', null, ...many(() => HUGE)],
  };
  try {
    const adapter = new ArchifyAdapter({
      conn, projectDir, repoDir, now: () => Date.UTC(2027, 0, 1), ...directRunners,
      callModel: async () => ({ ok: true, text: JSON.stringify(reply) }),
    });
    await adapter.scanStatic('main');
    const fits = (result: unknown) => {
      const parsed = architectureAuditWriteOutput.parse({ op: 'explain', head: HEAD, result });
      if (parsed.op !== 'explain') throw new Error('expected an answer');
      return parsed.result;
    };
    const answer = fits(await adapter.explain({ question: '😀'.repeat(400) }));
    expect(answer.diagram.kind).toBe(kind);
    expect(answer.conclusion.endsWith('…')).toBe(true);
    expect(answer.steps).toHaveLength(ARCHIFY_LIMITS.explainer.steps);
    const nodeIds = (answer.diagram.kind === 'sequence' ? answer.diagram.participants : answer.diagram.nodes).map((node) => node.id);
    expect(new Set(nodeIds).size).toBe(ARCHIFY_LIMITS.explainer.nodes);
    expect(answer.steps[0]?.highlightIds).toEqual(nodeIds);
    expect(answer.steps[0]?.highlightEdgeIds).toHaveLength(1);

    // Static facts stand in when the reply cannot be used, and take the same way out.
    reply = { conclusion: 7, diagram: [], steps: 'none' };
    const fallback = fits(await adapter.explain({ question: 'What is this?' }));
    expect(fallback.caveats[0]).toContain('incomplete reply');
    expect(fallback.steps[0]?.highlightIds.length).toBeGreaterThan(0);
  } finally {
    conn.db.close();
  }
});

test('an answer built from a finding with the longest text keeps its suggested fix and fits the contract', async () => {
  const { repoDir } = makeFixtureRepo();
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
});

test('arrows past the map limit are counted as not drawn', () => {
  const ids = Array.from({ length: 6 }, (_, i) => `p${i}`);
  const edges = ids.flatMap((from) => ids.filter((to) => to !== from).map((to) => ({ from, to, weight: 1, evidence: [] })));
  const { diagram } = buildArchifyWorkspace({
    scan: {
      commitSha: null, scannedAt: 1, scanMs: 1, language: 'ts', filesCount: 6, findings: { diagnostics: [] },
      moduleGraph: { modules: ids.map((id) => ({ id, label: id, path: `packages/${id}`, files: 1, loc: 1, fanIn: 5, fanOut: 5, entry: [] })), edges },
    },
    owners: [], ownersConfigured: false, decisions: new Map(), scopeId: null, focusId: null, now: 1,
  });
  expect(diagram.routes).toHaveLength(22);
  expect(diagram.stats).toMatchObject({ hiddenAreas: 0, undrawnDeps: 8 });
});

test('a large file is read in pieces cut at line breaks, each saying where it starts', () => {
  const { repoDir } = makeFixtureRepo();
  const path = join(repoDir, 'long.txt');
  const text = `one\ntwo é\n${'x'.repeat(40)}\nlast`;
  writeFileSync(path, text);
  const pieces: { text: string; firstLine: number }[] = [];
  forEachFilePiece(path, (piece, firstLine) => pieces.push({ text: piece, firstLine }), 16);
  expect(pieces.map((piece) => piece.text).join('')).toBe(text);
  expect(pieces.length).toBeGreaterThan(2);
  for (const piece of pieces) expect(piece.firstLine).toBe(text.slice(0, text.indexOf(piece.text)).split('\n').length);
});

test('files past the old size cutoffs are scanned for rules and duplicates, and read for review', async () => {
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
});

test('a pinned commit that cannot be exported fails the scan', () => {
  const { repoDir } = makeFixtureRepo();
  initGitCommit(repoDir);
  expect(() => runArchifyStaticScan({ repoDir, commitSha: 'b'.repeat(40) })).toThrow();
});

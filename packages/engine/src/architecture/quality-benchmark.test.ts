// Quality benchmark: pinned good and bad code in four languages, run through the zero-token scan, candidate
// nomination, quote checking and ranking. No model is called, so it measures what reaches the AI review and what
// survives it, not what a model would say.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildRepoInventory, fuseFindings } from './blueprint';
import { finishQualityReview, parseQualityReviewResponse } from './quality-review';
import { acceptReaderReply, buildReaderPrompt } from './reader-prompt';
import { scanProjectArchitecture } from './scanner';

const lines = (...each: string[]): string => `${each.join('\n')}\n`;
const rows = (count: number, row: (i: number) => string): string[] => Array.from({ length: count }, (_, i) => row(i));

const SESSION_LIFECYCLE = [
  '  const child = spawn(command, args, { cwd });',
  '  const timer = setTimeout(() => child.kill(), limitMs);',
  "  child.stdout.on('data', (chunk) => log.push(chunk));",
  "  child.stderr.on('data', (chunk) => errors.push(chunk));",
  "  child.on('error', (error) => errors.push(String(error)));",
  "  const code = await once(child, 'exit');",
  '  clearTimeout(timer);',
  '  await store.saveTranscript(log.join(""));',
  '  await store.releaseLease(leaseId);',
  '  if (code !== 0) throw new Error(errors.join(""));',
  '  await store.markFinished(leaseId);',
];
const lifecycle = (name: string): string => lines(
  "import { spawn } from 'node:child_process';",
  `export async function ${name}(command, args, cwd, limitMs, store, leaseId) {`,
  '  const log = [];',
  '  const errors = [];',
  ...SESSION_LIFECYCLE,
  '  return log;',
  '}',
);

/** Clean, or not the owner's to fix: none of these may raise a finding or, past the first two, reach the review. */
const GOOD: Readonly<Record<string, string>> = {
  'web/src/labels.ts': lines(
    'export function statusLabel(code: number): string {', '  switch (code) {',
    ...rows(40, (i) => `    case ${i}: return 'status ${i}';`), "    default: return 'unknown';", '  }', '}',
  ),
  // Imports placed inside functions on purpose are not a load-time loop.
  'jobs/orders.py': lines('def total(order):', '    from jobs.tax import rate', '    return order.amount * rate(order)'),
  'jobs/tax.py': lines('def rate(order):', '    from jobs.orders import total', '    return 0.2 if total else 0'),
  'web/src/rates.ts': lines('export const RATES = [', ...rows(150, (i) => `  [${i}, ${i * 7}, 'r${i}'],`), '];'),
  'vendor/lib/copy.ts': lifecycle('runVendored'),
  'deps/redis/copy.ts': lifecycle('runDependency'),
  'web/tests/copy.ts': lifecycle('runInTest'),
  'web/src/run.test.ts': lifecycle('runInSpec'),
  'server/run_test.go': lines('package server', 'func TestRun(t *testing.T) {', '}'),
};

const SWALLOWED = lines(
  'def sync(accounts, client):',
  '    for account in accounts:',
  '        try:',
  '            client.push(account, timeout=None)',
  '        except Exception:',
  '            pass',
  ...rows(10, (i) => `        if account.flag${i} and client.ready:\n            account.retries += ${i}`),
);

const BAD: Readonly<Record<string, string>> = {
  'engine/src/chat.ts': lifecycle('runChat'),
  'engine/src/playbook.ts': lifecycle('runPlaybook'),
  'jobs/sync.py': SWALLOWED,
  'server/fetch.go': lines(
    'package server',
    'func loadSettings(path string) (Settings, error) {',
    '\tdata, _ := os.ReadFile(path)',
    '\treturn parseJSON(data)',
    '}',
  ),
  'tool/src/config.rs': lines(
    'pub fn loadSettings(path: &str) -> Settings {',
    '    let text = std::env::var(path).unwrap_or_default();',
    '    Settings::from_env(&text)',
    '}',
  ),
  'web/src/a.ts': lines("import { b } from './b';", 'export const a = () => b();'),
  'web/src/b.ts': lines("import { a } from './a';", 'export const b = () => a();'),
};

/** Sound on purpose: the scan must not nominate them as design problems. */
const SOUND_DESIGN: Readonly<Record<string, string>> = {
  'ui/src/theme.ts': lines('export const THEME = {', ...rows(500, (i) => `  token${i}: '${i}px',`), '};'),
  ...Object.fromEntries(['menu', 'toolbar'].map((name) => [`ui/src/${name}.ts`, lines(
    `export function ${name}(mode: string) {`, "  switch (mode) {", "    case 'compact': return 1;", "    case 'relaxed': return 2;", '    default: return 0;', '  }', '}',
  )])),
  'ui/src/clock.ts': lines('export interface Clock { now(): number }', 'export class SystemClock implements Clock {', '  now(): number { return Date.now(); }', '}'),
};

const DECIDERS = ['bill', 'notify', 'render', 'export'];
const BRANCH = (name: string): string => `export function ${name}Plan(plan: { kind: string }) {`;

/** A large file doing two unrelated jobs, each with its own collaborators. */
const job = (name: string, helper: string): string[] => rows(8, (i) => lines(
  `export function ${name}${i}(input) {`, ...rows(30, (line) => `  if (input.flag${line}) ${helper}(input, ${line});`), `  return ${helper}(input, ${i});`, '}',
));

const DESIGN_PROBLEMS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(DECIDERS.map((name) => [`billing/src/${name}.ts`, lines(
    BRANCH(name), '  switch (plan.kind) {', ...['trial', 'monthly', 'yearly', 'lifetime'].map((kind) => `    case '${kind}': return '${name} ${kind}';`),
    "    default: return '';", '  }', '}',
  )])),
  'billing/src/god.ts': lines(
    "import { charge } from './charge';", "import { paint } from './paint';", ...job('invoice', 'charge'), ...job('screen', 'paint'),
  ),
};

let repoDir: string;
let snapshot: Awaited<ReturnType<typeof scanProjectArchitecture>>;
beforeAll(async () => {
  repoDir = mkdtempSync(join(tmpdir(), 'relay-arch-benchmark-'));
  for (const [path, content] of Object.entries({ ...GOOD, ...BAD, ...SOUND_DESIGN, ...DESIGN_PROBLEMS })) {
    mkdirSync(join(repoDir, dirname(path)), { recursive: true });
    writeFileSync(join(repoDir, path), content);
  }
  snapshot = await scanProjectArchitecture({ repoDir });
});
afterAll(() => rmSync(repoDir, { recursive: true, force: true }));

test('the scan raises no false alarm on lookup tables, lazy imports, vendored or test code', () => {
  expect(snapshot.findings.map((f) => [f.kind, f.linkedFiles])).toEqual([['circular_imports', ['web/src/a.ts', 'web/src/b.ts']]]);
  const nominated = snapshot.candidates.flatMap((c) => [c.path, ...c.linkedFiles]);
  // A long `switch` may be offered for reading; data tables, vendored and test code never are.
  const offLimits = Object.keys(GOOD).filter((path) => !['web/src/labels.ts', 'jobs/orders.py', 'jobs/tax.py'].includes(path));
  expect(nominated.filter((path) => offLimits.includes(path))).toEqual([]);
});

test('the copied lifecycle, the swallowing loop and the two settings loaders are all put in front of the review', () => {
  const candidate = (path: string) => snapshot.candidates.find((c) => c.path === path);
  expect(candidate('engine/src/chat.ts')).toMatchObject({ kind: 'duplicate_logic', linkedFiles: ['engine/src/playbook.ts'] });
  expect(candidate('jobs/sync.py')).toMatchObject({ kind: 'tangled_function' });
  expect(candidate('server/fetch.go')).toMatchObject({ kind: 'duplicate_logic', linkedFiles: ['tool/src/config.rs'] });
});

const claim = (kind: string, path: string, quote: string, severity = 'watch') => ({
  kind, path, quote, severity, quoteLine: 1, why: 'Wrong.', costToOwner: 'Costs.', simplerAlternative: 'Simpler.',
});

test('only quotes found in maintained files survive, and every one ranks above the scan, most severe first', async () => {
  const reply = parseQualityReviewResponse(JSON.stringify({
    findings: [
      claim('built_twice', 'engine/src/chat.ts', SESSION_LIFECYCLE[1]!),
      claim('fragile', 'jobs/sync.py', 'except Exception:\n            pass', 'trouble'),
      claim('competing_approaches', 'server/fetch.go', 'data, _ := os.ReadFile(path)'),
      claim('fragile', 'tool/src/config.rs', 'let text = std::env::var(path).unwrap_or_default();', 'trouble'),
      claim('fragile', 'engine/src/chat.ts', 'child.kill("SIGKILL"); process.exit(1);', 'trouble'),
      claim('built_twice', 'vendor/lib/copy.ts', SESSION_LIFECYCLE[1]!, 'trouble'),
    ],
    approaches: [],
  }), buildRepoInventory(repoDir, snapshot.files, []));
  const { semanticFindings } = await finishQualityReview(repoDir, reply!);
  const [kept] = semanticFindings;
  const ranked = fuseFindings(snapshot.findings, semanticFindings, snapshot.files, new Map([[kept!.key, { keptAsIs: true, note: null }]]), {});

  expect(ranked.map((f) => [f.source, f.severity, f.path])).toEqual([
    ['architect', 'trouble', 'jobs/sync.py'],
    ['architect', 'trouble', 'tool/src/config.rs'],
    ['architect', 'watch', 'engine/src/chat.ts'],
    ['architect', 'watch', 'server/fetch.go'],
    ['static', 'watch', 'web/src/a.ts'],
  ]);
  expect(ranked.filter((f) => f.keptAsIs).map((f) => f.key)).toEqual([kept!.key]);
  expect(ranked[0]!.quoteLine).toBe(5);
});

const STRUCTURAL = ['large_mixed_file', 'repeated_decision', 'boundary_reach'];

test('tables, two-site switches and one-implementation interfaces are no design lead; repeated branching and a god file are', () => {
  const structural = snapshot.candidates.filter((c) => STRUCTURAL.includes(c.kind));
  const nominated = structural.flatMap((c) => [c.path, ...c.linkedFiles]);
  expect(nominated.filter((path) => path in SOUND_DESIGN || path in GOOD)).toEqual([]);
  expect(structural.map((c) => [c.kind, c.path]).sort()).toEqual([
    ['large_mixed_file', 'billing/src/god.ts'], ['repeated_decision', 'billing/src/bill.ts'],
  ]);
});

test('a design finding over several files, or two jobs in one file, survives only with every place quoted', async () => {
  const site = (path: string, quote: string) => ({ path, quote, quoteLine: 1 });
  const design = (kind: string, primary: ReturnType<typeof site>, support: ReturnType<typeof site>[]) => ({
    ...claim(kind, primary.path, primary.quote), support, refactor: { preserve: 'Output.', firstStep: 'Move it.', check: 'Compare.' },
  });
  const decides = (name: string) => site(`billing/src/${name}.ts`, BRANCH(name));
  const reply = parseQualityReviewResponse(JSON.stringify({ bugs: [], approaches: [], structure: [
    design('built_twice', decides('bill'), [decides('notify'), decides('render')]),
    design('mixed_responsibilities', site('billing/src/god.ts', 'export function invoice0(input) {'), [site('billing/src/god.ts', 'export function screen0(input) {')]),
    design('built_twice', decides('export'), [site('billing/src/notify.ts', 'export function invented(plan) {')]),
  ] }), buildRepoInventory(repoDir, snapshot.files, []));
  const { semanticFindings } = await finishQualityReview(repoDir, reply!);
  expect(semanticFindings.map((f) => [f.kind, f.path, f.support?.length])).toEqual([
    ['built_twice', 'billing/src/bill.ts', 2], ['mixed_responsibilities', 'billing/src/god.ts', 1],
  ]);
});

test('a Code Reader of healthy UI and helper folders accounts for every file and reports nothing', async () => {
  const files = Object.keys(SOUND_DESIGN).map((path) => ({
    path, bytes: Buffer.byteLength(SOUND_DESIGN[path]!), digest: createHash('sha256').update(SOUND_DESIGN[path]!).digest('hex'),
  }));
  const request = await buildReaderPrompt({ checkoutDir: repoDir, label: 'ui', files, candidates: snapshot.candidates });
  if (!request.ok) throw new Error(request.reason);
  const raw = JSON.stringify({ receipts: request.receipts, bugs: [], structure: [], approaches: [] });
  const accepted = await acceptReaderReply(raw, request, { checkoutDir: repoDir, inventory: buildRepoInventory(repoDir, snapshot.files, []) });
  expect(accepted).toEqual({ ok: true, reply: { findings: [], approaches: [] }, retired: [] });
});

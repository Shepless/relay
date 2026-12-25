import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OWNER_VOICE_RULE } from '@relay-v3/contract';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildRepoInventory, computePatternSummary, PLAIN_ENGLISH_FIELDS, resolveBlueprintView } from './blueprint';
import { joinSavedResults, mergeDeepReplies, owedKeys, planDeepPasses, unjudgedResults, withPartResults } from './deep-review';
import { mergeScopedQuality, scopeReview } from './freshness';
import { buildQualityReviewPrompt, finishQualityReview, parseQualityReviewResponse, QUALITY_BUDGETS, trimToVerified } from './quality-review';

const FILE = 'src/run.ts';
const CODE = [
  'export function start(child: Child) {',
  '  const timer = setTimeout(() => child.kill(), 5_000);',
  '  child.on("exit", () => done());',
  '  child.stdin.write(payload);',
  '}',
].join('\n');

let repoDir: string;
beforeAll(() => {
  repoDir = mkdtempSync(join(tmpdir(), 'relay-arch-quality-'));
  mkdirSync(join(repoDir, 'src'));
  writeFileSync(join(repoDir, FILE), CODE);
});
afterAll(() => rmSync(repoDir, { recursive: true, force: true }));

const inventory = () => buildRepoInventory(repoDir, [{ path: FILE } as never, { path: 'src/guards.ts' } as never], []);
const claim = (over: Record<string, unknown>) => ({
  kind: 'fragile', severity: 'watch', path: FILE, symbol: 'start', quoteLine: 2, quote: 'const timer = setTimeout(() => child.kill(), 5_000);',
  why: 'The timer is never cleared.', costToOwner: 'Finished runs get killed.', simplerAlternative: 'Clear it on exit.', ...over,
});

async function review(findings: unknown[], prior: Parameters<typeof finishQualityReview>[2] = []) {
  const reply = parseQualityReviewResponse(JSON.stringify({ findings, approaches: [] }), inventory());
  return (await finishQualityReview(repoDir, reply!, prior)).semanticFindings;
}

test('only quoted, complete findings of a known kind survive, and every distinct one in a file is kept', async () => {
  const stdin = 'child.stdin.write(payload);';
  const found = await review([
    claim({}),
    claim({ quoteLine: 40, quote: `  child.on("exit", () => done());\n  ${stdin}`, severity: 'trouble' }),
    // Same kind about the same lines as the one above.
    claim({ quote: stdin, quoteLine: 4 }),
    claim({ kind: 'over_complicated', quote: 'export function start(child: Child) {', quoteLine: 1 }),
    claim({ quote: 'clearTimeout(timer); child.kill();' }),
    claim({ kind: 'pattern_drift' }),
    claim({ costToOwner: '' }),
    claim({ path: '../run.ts' }),
    claim({ quote: '}' }),
  ]);
  expect(found.map((f) => [f.label, f.severity, f.quoteLine])).toEqual([
    ['Bug risk', 'trouble', 3], ['Bug risk', 'watch', 2], ['Too complex', 'watch', 1],
  ]);
  expect(new Set(found.map((f) => f.key)).size).toBe(3);
});

test('a finding keeps its ID across runs, while different code in the same function gets its own', async () => {
  const [first] = await review([claim({})]);
  const [reworded] = await review([claim({ why: 'Timer leaks.', severity: 'trouble' })]);
  const [wider] = await review([claim({ quoteLine: 1, quote: 'export function start(child: Child) {\n  const timer = setTimeout(() => child.kill(), 5_000);' })], [first!]);
  const [other] = await review([claim({ quote: 'child.stdin.write(payload);', quoteLine: 4 })], [first!]);
  expect([reworded!.key, wider!.key]).toEqual([first!.key, first!.key]);
  expect(other!.key).not.toBe(first!.key);
});

test('an ID is never shared: not by a common line in another function, nor by identical lines in one review', async () => {
  const guard = ['if (!x) {', '  log(x);', '  return null;'];
  const path = 'src/guards.ts';
  writeFileSync(join(repoDir, path), [
    'function first(x) {', ...guard, '}}', 'function second(y) {', '  return null;', '}', 'function last() {', '  retry(job, 3);', '  wait();', '  retry(job, 3);', '}',
  ].join('\n'));
  const wide = claim({ path, symbol: 'first', quoteLine: 2, quote: guard.join('\n') });
  const line = { path, quote: 'return null;' };
  for (const symbol of ['first', undefined]) {
    const [kept] = await review([{ ...wide, symbol }]);
    const later = await review([claim({ ...line, symbol: 'second', quoteLine: 7 }), claim({ ...line, symbol, quoteLine: 7 })], [kept!]);
    expect(later.map((f) => f.quoteLine)).toEqual([7]);
    const [unnamed] = await review([claim({ ...line, symbol, quoteLine: 7 })], [kept!]);
    expect([later[0]!.key, unnamed!.key]).not.toContain(kept!.key);
  }

  const retry = (quoteLine: number) => claim({ path, symbol: undefined, quote: 'retry(job, 3);', quoteLine });
  const both = await review([retry(10), retry(12)]);
  expect(new Set(both.map((f) => f.key)).size).toBe(2);
  // Each keeps its own ID when reported again, in any order or alone.
  const again = await review([retry(12), retry(10)], both);
  expect(again.map((f) => f.key)).toEqual([both[1]!.key, both[0]!.key]);
  expect((await review([retry(12)], both))[0]!.key).toBe(both[1]!.key);
});

test('a bad approach used everywhere is flagged, unverified drift leaves a good one good, and old verdicts still read', () => {
  const approach = (id: string, status: string, driftingFiles: string[] = []) => ({ id, title: id, files: [FILE], status, driftingFiles });
  const reply = parseQualityReviewResponse(JSON.stringify({ findings: [], approaches: [
    approach('everywhere', 'rethink'), approach('ghost-drift', 'good', ['src/ghost.ts']),
    approach('real-drift', 'good', [FILE]), approach('no-verdict', 'fine'), approach('unproven-mix', 'mixed', ['src/ghost.ts']),
  ] }), inventory());
  expect(reply?.approaches.map((a) => [a.id, a.status])).toEqual([['everywhere', 'rethink'], ['ghost-drift', 'good'], ['real-drift', 'mixed']]);
  expect(computePatternSummary(reply!.approaches)).toEqual({ goodCount: 1, rethinkCount: 1, mixedCount: 1, totalCount: 3 });
  expect(parseQualityReviewResponse('{"findings":[]}', inventory())).toBeNull();

  const stored = ['consistent', 'drifting'].map((status) => ({ ...reply!.approaches[0]!, id: status, status: status as 'good' }));
  const view = resolveBlueprintView({ parts: [], links: [], files: [] }, { reviewCommitId: null, reviewedAt: 1, model: null, systemSummary: '', parts: {}, findings: {}, patterns: stored }, []);
  expect(view.patterns.map((p) => p.status)).toEqual(['good', 'mixed']);
});

test('an approach keeps checked interface files, callers and its drift note', () => {
  const approach = { id: 'runner', title: 'Runner adapter', files: [FILE], status: 'mixed', driftingFiles: [FILE], interfaceFiles: [FILE, 'src/ghost.ts'], usedBy: ['relay_engine', '`web`', 7, 'relay_engine'], driftNote: 'One caller **skips** it.' };
  const many = Array.from({ length: 11 }, (_, i) => ({ id: `good-${i}`, title: 'Good', files: [FILE], status: 'good', driftNote: 'Nothing drifts.' }));
  const reply = parseQualityReviewResponse(JSON.stringify({ findings: [], approaches: [approach, ...many] }), inventory())!;
  expect(reply.approaches).toHaveLength(10);
  expect(reply.approaches[0]).toMatchObject({ interfaceFiles: [FILE], usedBy: ['relay_engine', 'web'], driftNote: 'One caller skips it.' });
  expect(reply.approaches[1]).not.toHaveProperty('driftNote');
});

test('the prompt offers candidates to reject and passes earlier finding IDs back', async () => {
  const [prior] = await review([claim({})]);
  const prompt = buildQualityReviewPrompt({
    inventory: inventory(), changedPaths: [],
    candidates: [{ kind: 'tangled_function', path: FILE, partId: 'src', detail: 'start has 12 branches', linkedFiles: [] }],
    priorReview: { reviewCommitId: null, reviewedAt: 1, model: null, systemSummary: '', parts: {}, findings: {}, semanticFindings: [prior!] },
  });
  expect(prompt).toContain(`- tangled_function ${FILE}: start has 12 branches`);
  expect(prompt).toContain(`id="${prior!.key}"`);
  expect(prompt).toContain('parallel batches');
  expect(prompt).toContain('15–20 highest-signal files');
});

test('a scoped prompt says how many changed files did not fit', () => {
  const changedPaths = Array.from({ length: 62 }, (_, i) => `src/f${i}.ts`);
  const prompt = buildQualityReviewPrompt({ inventory: inventory(), candidates: [], changedPaths, scoped: true });
  expect(prompt).toContain('src/f59.ts (and 2 more changed files not listed here)');
  expect(prompt).not.toContain('src/f60.ts');
});

test('a design pattern keeps its exact engineering name and only real implementation files', () => {
  const approach = {
    id: 'kill', title: 'Child adapter', category: 'Pub/Sub', patternKind: '**State Machine**', files: [FILE], status: 'good',
    implementations: [FILE, 'src/ghost.ts', 'src/guards.ts'],
  };
  const reply = parseQualityReviewResponse(JSON.stringify({ findings: [], approaches: [approach, { ...approach, id: 'plain', patternKind: 7, implementations: 'no' }] }), inventory())!;
  expect(reply.approaches[0]).toMatchObject({ patternKind: 'State Machine', category: 'Pub/Sub', implementations: [FILE, 'src/guards.ts'] });
  expect(reply.approaches[1]).not.toHaveProperty('patternKind');
  expect(reply.approaches[1]).not.toHaveProperty('implementations');
});

test('a full review is told to catalog named patterns and where to look; a scoped one gets no reading list', () => {
  const withSignals = { ...inventory(), patternFiles: ['src/run-adapter.ts'] };
  const full = buildQualityReviewPrompt({ inventory: withSignals, candidates: [], changedPaths: [] });
  for (const expected of ['Factory', 'Strategy', 'Observer', 'State Machine', 'Repository', 'patternKind', '"implementations"', 'src/run-adapter.ts']) {
    expect(full).toContain(expected);
  }
  expect(buildQualityReviewPrompt({ inventory: withSignals, candidates: [], changedPaths: [], scoped: true })).not.toContain('src/run-adapter.ts');
});

test('the prompt carries the systemic reliability and security checklist', () => {
  const prompt = buildQualityReviewPrompt({ inventory: inventory(), candidates: [], changedPaths: [] });
  for (const expected of ['empty or log-only catch', 'permission check', '(N+1)', 'child processes', 'passes calls through', 'Quote the offending lines exactly']) {
    expect(prompt).toContain(expected);
  }
});

test('the prompt keeps "trouble" for high-impact defects', () => {
  const prompt = buildQualityReviewPrompt({ inventory: inventory(), candidates: [], changedPaths: [] });
  expect(prompt).toContain('reserve "trouble" for high-impact defects: security or auth bypasses, data loss');
  expect(prompt).toMatch(/Everything else is "watch", including lower-impact edge cases, problems in dev or fixture scripts/);
  expect(prompt).toContain('"trouble" is rare: expect 0-3 in this reply.');
  expect(prompt).toContain('Zero "trouble" findings is a valid and ideal result');
  expect(prompt).toContain('speculative multi-tab collisions and unlikely edge cases without realistic production impact are "watch"');
});

test('a deep audit plans a bounded set of part passes, biggest first', () => {
  const parts = Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, name: `Part ${i}`, path: `p${i}` }));
  const files = parts.map((part, i) => ({ partId: part.id, path: `${part.id}/a.ts`, lines: i + 1 }));
  const passes = planDeepPasses({ parts, files } as never, [], null, ['p0/a.ts']);
  expect(passes.map((pass) => pass.focus?.label)).toEqual([
    ...[9, 8, 7, 6, 5, 4, 3].map((i) => `Part ${i} (p${i})`), 'the remaining smaller parts', 'Cross-part seams & shared contracts', 'Structure & design',
  ]);
  expect(passes.at(-3)).toMatchObject({ changedPaths: ['p0/a.ts'], focus: { files: ['p0/a.ts', 'p2/a.ts', 'p1/a.ts'] } });
});

test('deep replies merge into one: repeats join, and the ceiling is higher than one pass', async () => {
  const lines = Array.from({ length: 30 }, (_, i) => `const value${i} = compute(${i});`);
  writeFileSync(join(repoDir, 'src/guards.ts'), lines.join('\n'));
  const reply = (from: number, status: string) => parseQualityReviewResponse(JSON.stringify({
    findings: lines.slice(from, from + 12).map((quote, i) => claim({ path: 'src/guards.ts', symbol: '', quote, quoteLine: from + i + 1 })),
    approaches: [{ id: 'guard', title: 'Guards', status, files: [from === 0 ? FILE : 'src/guards.ts'] }],
  }), inventory())!;
  const passes = [reply(0, 'good'), reply(0, 'good'), reply(8, 'rethink'), reply(16, 'good')];
  const merged = mergeDeepReplies(await Promise.all(passes.map((pass) => trimToVerified(repoDir, pass, QUALITY_BUDGETS.part))));
  expect(merged.approaches).toMatchObject([{ id: 'guard', status: 'rethink', files: [FILE, 'src/guards.ts'] }]);
  const { semanticFindings } = await finishQualityReview(repoDir, merged, [], QUALITY_BUDGETS.deep);
  // Each pass offers 8; all 24 different ones survive.
  expect(semanticFindings).toHaveLength(24);
  expect(new Set(semanticFindings.map((finding) => finding.quote)).size).toBe(24);
});

test('results beyond what one pass can be asked about are kept, not dropped, by a Fast update and by an audit', () => {
  const paths = Array.from({ length: 20 }, (_, i) => `p/f${i}.ts`);
  const semanticFindings = paths.map((path, i) => ({
    key: `k${i}`, kind: 'fragile' as const, label: 'Fragile', severity: 'watch' as const, subject: path, path, why: 'why', linkedFiles: [], status: 'open' as const,
  }));
  const patterns = paths.slice(0, 16).map((path, i) => (
    { id: `a${i}`, category: 'Adapter', title: `A${i}`, rule: '', files: [path], status: 'good' as const, driftCount: 0, driftingFiles: [] }
  ));
  const prior = { reviewCommitId: 'abc1234', reviewedAt: 1, model: null, systemSummary: '', parts: {}, findings: {}, semanticFindings, patterns };
  const stored = { parts: [{ id: 'p', name: 'P', path: 'p' }], files: paths.map((path) => ({ partId: 'p', path, lines: 1 })) } as never;

  const scope = scopeReview(prior, [], paths.slice(0, 12));
  const passes = planDeepPasses(stored, [], prior, paths);
  // A scoped update is asked about all 12 it touched; an audit pass about one pass's worth.
  for (const [asked, kept, scoped, keptFindings, keptPatterns] of [
    [scope.promptReview, scope, true, 8, 4], [passes[0]!.priorReview!, unjudgedResults(stored, prior, passes, []), false, 12, 6],
  ] as const) {
    const prompt = buildQualityReviewPrompt({ inventory: inventory(), candidates: [], changedPaths: [], priorReview: asked, scoped });
    for (const { key } of asked.semanticFindings!) expect(prompt).toContain(`id="${key}"`);
    for (const { id } of asked.patterns!) expect(prompt).toContain(`id="${id}"`);
    // The AI confirms everything it was shown, so nothing may go missing.
    const all = mergeScopedQuality(kept, { semanticFindings: asked.semanticFindings!, patterns: asked.patterns! });
    expect(all.semanticFindings).toHaveLength(20);
    expect(all.patterns).toHaveLength(16);
    // It repeats nothing, so only what it was shown goes.
    const rest = mergeScopedQuality(kept, { semanticFindings: [], patterns: [] });
    expect(rest.semanticFindings).toHaveLength(keptFindings);
    expect(rest.patterns).toHaveLength(keptPatterns);
  }
});

test('one scoped re-check can be asked about, and can confirm, more flagged items than a full Fast review reports', () => {
  const semanticFindings = Array.from({ length: 20 }, (_, i) => ({
    key: `k${i}`, kind: 'fragile' as const, label: 'Fragile', severity: 'watch' as const, subject: 's', path: `p/f${i}.ts`, why: 'why', linkedFiles: [], status: 'may_be_fixed' as const,
  }));
  const prior = { reviewCommitId: 'abc1234', reviewedAt: 1, model: null, systemSummary: '', parts: {}, findings: {}, semanticFindings };
  const scope = scopeReview(prior, [], []);
  const prompt = buildQualityReviewPrompt({ inventory: inventory(), candidates: [], changedPaths: [], scoped: true, priorReview: scope.promptReview });
  for (const { key } of semanticFindings) expect(prompt).toContain(`id="${key}"`);
  expect(prompt).toContain('Report 0-24 findings.');
  expect(prompt).toContain('catalog 0-16 software design patterns');
  // Nothing comes back, so all of them were cleared.
  expect(mergeScopedQuality(scope, { semanticFindings: [], patterns: [] }).semanticFindings).toEqual([]);
});

test('an audit reads changed, nominated and flagged files first, then unread and longest-unread ones', () => {
  const stored = {
    parts: [{ id: 'p', name: 'P', path: 'p' }],
    files: ['recent', 'old', 'unread', 'changed', 'nominated', 'flagged'].map((name) => ({ partId: 'p', path: `p/${name}.ts`, lines: 1 })),
  } as never;
  const review = {
    reviewCommitId: 'abc1234', reviewedAt: 1, model: null, systemSummary: '', parts: {}, findings: {},
    auditedFiles: { 'p/recent.ts': 20, 'p/old.ts': 10, 'p/changed.ts': 20, 'p/nominated.ts': 20, 'p/flagged.ts': 20 },
    patterns: [{ id: 'a', category: 'Adapter', title: 'A', rule: '', files: ['p/flagged.ts'], status: 'mixed' as const, driftCount: 0, driftingFiles: [] }],
  };
  const candidate = { kind: 'spot_check' as const, path: 'p/nominated.ts', partId: 'p', detail: '', linkedFiles: [] };
  const [pass] = planDeepPasses(stored, [candidate], review, ['p/changed.ts']);
  expect(pass!.focus!.files.slice(3)).toEqual(['p/unread.ts', 'p/old.ts', 'p/recent.ts']);
});

test('the seams pass is told how parts connect and what the part passes found', () => {
  const parts = ['a', 'b', 'c'].map((id) => ({ id, name: id.toUpperCase(), path: id }));
  const files = parts.map((part) => ({ partId: part.id, path: `${part.id}/x.ts`, lines: 1 }));
  const stored = {
    parts, files, links: [{ from: 'a', to: 'b', count: 3, busy: false }],
    coChangeGroups: [{ files: ['b/x.ts', 'c/x.ts'] }, { files: ['a/x.ts'] }],
  } as never;
  const nominated = (linked: string[]) => ({ kind: 'duplicate_logic' as const, path: 'a/x.ts', partId: 'a', detail: 'copy', linkedFiles: linked });
  const passes = planDeepPasses(stored, [nominated(['c/x.ts']), nominated([])], null, []);
  const seams = passes.at(-2)!;
  expect(seams.candidates).toEqual([nominated(['c/x.ts'])]);
  const told = withPartResults(seams, [{ findings: [{ kind: 'fragile', path: 'a/x.ts', why: 'Breaks.' }], approaches: [] }]);
  const prompt = buildQualityReviewPrompt({ inventory: inventory(), candidates: told.candidates, changedPaths: [], focus: told.focus! });
  expect(prompt).toContain('- A (a) -> B (b): 3');
  expect(prompt).toContain('change together:\n- b/x.ts, c/x.ts\n');
  expect(prompt).toContain('- fragile a/x.ts: Breaks.');

  // One part with many results cannot push another's out of the summary.
  const many = Array.from({ length: 60 }, (_, i) => ({ kind: 'fragile' as const, path: 'a/x.ts', why: `Big ${i}.` }));
  const crowded = withPartResults(seams, [{ findings: many, approaches: [] }, { findings: [{ kind: 'fragile', path: 'c/x.ts', why: 'Small.' }], approaches: [] }]);
  expect(crowded.focus!.brief).toContain('- fragile c/x.ts: Small.');
  expect(crowded.focus!.brief).not.toContain('- fragile a/x.ts: Big 59.');
});

test('the seams pass names a bounded number of parts, those its links mention first', () => {
  const parts = Array.from({ length: 100 }, (_, i) => ({ id: `p${i}`, name: `Part ${i}`, path: `p${i}` }));
  const files = parts.map((part, i) => ({ partId: part.id, path: `${part.id}/a.ts`, lines: 100 - i }));
  const seams = planDeepPasses({ parts, files, links: [{ from: 'p99', to: 'p0', count: 1, busy: false }] } as never, [], null, []).at(-2)!;
  const line = seams.focus!.brief!.find((text) => text.startsWith('Parts: '))!;
  expect(line).toMatch(/^Parts: Part 0 \(p0\); Part 99 \(p99\); Part 1 \(p1\); .*; and 60 more$/);
});

const accepted = new Map([['k0', { keptAsIs: true, note: 'Deliberate:\nsee ADR' }]]);
const storedFinding = (i: number) => ({
  key: `k${i}`, kind: 'fragile' as const, label: 'Fragile', severity: 'watch' as const, subject: 's', path: `p/f${i}.ts`, why: `why ${i}`, linkedFiles: [], status: 'open' as const,
});
const reviewOf = (count: number) => ({
  reviewCommitId: 'abc1234', reviewedAt: 1, model: null, systemSummary: '', parts: {}, findings: {},
  semanticFindings: Array.from({ length: count }, (_, i) => storedFinding(i)),
});

test('a finding kept as-is no longer pins its file to the top of an audit', () => {
  const stored = { parts: [{ id: 'p', name: 'P', path: 'p' }], files: ['f0', 'f1'].map((name) => ({ partId: 'p', path: `p/${name}.ts`, lines: 1 })) } as never;
  const prior = { ...reviewOf(1), auditedFiles: { 'p/f0.ts': 20 } };
  expect(planDeepPasses(stored, [], prior, [])[0]!.focus!.files).toEqual(['p/f0.ts', 'p/f1.ts']);
  expect(planDeepPasses(stored, [], prior, [], accepted)[0]!.focus!.files).toEqual(['p/f1.ts', 'p/f0.ts']);
});

test('accepted findings are listed apart with the owner\'s note and take no finding slot', () => {
  const prompt = buildQualityReviewPrompt({ inventory: inventory(), candidates: [], changedPaths: [], priorReview: reviewOf(9), suppressions: accepted });
  const [earlier, owned] = prompt.split('Accepted by the owner (Keep as-is — do not re-report):');
  expect(earlier).not.toContain('id="k0"');
  expect(earlier).toContain('id="k8"');
  expect(owned).toContain('id="k0" kind="fragile" path="p/f0.ts": why 0 (owner note: Deliberate: see ADR)');
});

test('slots are shared after quotes are checked: either area borrows the other\'s room, and serious bugs come first', async () => {
  const lines = Array.from({ length: 24 }, (_, i) => `const item${i} = build(${i});`);
  writeFileSync(join(repoDir, 'src/guards.ts'), lines.join('\n'));
  const bug = (at: number, over: Record<string, unknown> = {}) => claim({ path: 'src/guards.ts', symbol: '', quote: lines[at], quoteLine: at + 1, ...over });
  const design = (at: number, over: Record<string, unknown> = {}) => bug(at, {
    kind: 'built_twice', severity: 'trouble', support: [{ path: FILE, quote: 'child.stdin.write(payload);', quoteLine: 4 }],
    refactor: { preserve: 'Output.', firstStep: 'Share it.', check: 'Compare.' }, symbol: `item${at}`, ...over,
  });
  const shares = async (bugs: unknown[], structure: unknown[], budget: { bug: number; structure: number } = QUALITY_BUDGETS.part) => {
    const reply = parseQualityReviewResponse(JSON.stringify({ bugs, structure, approaches: [] }), inventory())!;
    const { semanticFindings } = await finishQualityReview(repoDir, reply, [], budget);
    return [semanticFindings.filter((f) => f.area === 'bug').length, semanticFindings.filter((f) => f.area === 'structure').length];
  };
  const bugs = Array.from({ length: 10 }, (_, i) => bug(i));
  // Each design claim rests on its own named place.
  const designs = [10, 11, 12, 13, 14, 15, 16, 17].map((at) => design(at));
  const invented = Array.from({ length: 8 }, (_, i) => bug(i, { quote: `const ghost${i} = missing();` }));

  expect(await shares([...invented, ...bugs], designs)).toEqual([5, 3]);
  expect(await shares(bugs, [])).toEqual([8, 0]);
  expect(await shares([], designs)).toEqual([0, 8]);
  expect(await shares(bugs, designs, QUALITY_BUDGETS.seams)).toEqual([2, 6]);
  expect(await shares(bugs.map((_, i) => bug(i, { severity: 'trouble' })), designs)).toEqual([8, 0]);
});

test('only an absent design pattern is dropped, never a bug that mentions a repository, registry or adapter', () => {
  const parsed = (bugs: unknown[], structure: unknown[] = []) =>
    parseQualityReviewResponse(JSON.stringify({ bugs, structure, approaches: [] }), inventory())!.findings;
  const real = [
    'The delete route lacks a repository ownership check, so any user can delete another project.',
    'Two merges can run git reset without the repository lock and lose commits.',
    'A crash leaves the worktree without a registry entry, so it is never cleaned up.',
    'The restore continues without the backup repository, so data is lost silently.',
  ];
  expect(parsed(real.map((why) => claim({ why, severity: 'trouble' }))).map((f) => f.why)).toEqual(real);
  const legacy = parseQualityReviewResponse(JSON.stringify({ findings: real.map((why) => claim({ why })), approaches: [] }), inventory())!;
  expect(legacy.findings.map((f) => f.why)).toEqual(real);

  const spam = ['There is a missing Strategy pattern here.', 'There is no Strategy pattern here.', 'This should use a Factory pattern.'];
  expect(parsed(spam.map((why) => claim({ why })))).toEqual([]);
  const design = (why: string) => claim({
    why, kind: 'built_twice', support: [{ path: FILE, quote: 'child.stdin.write(payload);', quoteLine: 4 }],
    refactor: { preserve: 'Order.', firstStep: 'Extract.', check: 'Test.' },
  });
  expect(parsed([], [...spam, 'The senders are missing a Factory.', ...real].map(design)).map((f) => f.why)).toEqual(real);
});

test('a kind that needs every place shown is a bug only when it already causes serious harm', () => {
  const kinds = ['mixed_responsibilities', 'boundary_leak'];
  const bugs = kinds.flatMap((kind) => ['watch', 'trouble'].map((severity) => claim({ kind, severity })));
  const { findings } = parseQualityReviewResponse(JSON.stringify({ bugs, structure: [], approaches: [] }), inventory())!;
  expect(findings.map((f) => [f.kind, f.severity, f.area])).toEqual(kinds.map((kind) => [kind, 'trouble', 'bug']));
});

test('a structure claim needs every site and a plan, is never "trouble", and no missing pattern is a defect', async () => {
  const site = { path: 'src/guards.ts', quote: 'const item0 = build(0);', quoteLine: 1 };
  writeFileSync(join(repoDir, 'src/guards.ts'), site.quote);
  const design = (over: Record<string, unknown>) => claim({
    kind: 'built_twice', severity: 'trouble', support: [site], refactor: { preserve: 'Order.', firstStep: 'Extract.', check: 'Test.' }, ...over,
  });
  const found = async (structure: unknown[], bugs: unknown[] = []) => {
    const reply = parseQualityReviewResponse(JSON.stringify({ bugs, structure, approaches: [] }), inventory())!;
    return (await finishQualityReview(repoDir, reply)).semanticFindings;
  };
  const [kept] = await found([design({})]);
  expect(kept).toMatchObject({ area: 'structure', severity: 'watch', support: [{ path: 'src/guards.ts', quoteLine: 1 }], refactor: { check: 'Test.' } });
  expect(kept!.key).toMatch(/^structure:v1:/);
  expect(await found([
    design({ support: undefined }), design({ support: [{ ...site, quote: 'const gone = nothing();' }] }), design({ refactor: { preserve: 'Order.' } }),
    design({ support: [{ ...site, path: FILE, quote: 'const timer = setTimeout(() => child.kill(), 5_000);' }] }),
  ], [claim({ why: 'There is a missing Strategy pattern here.' })])).toEqual([]);
  // A design finding stored from a single quote moves to its structure ID once proven in two places, unless the owner
  // kept it as-is, which hangs on the old one.
  const [single] = await review([claim({ kind: 'built_twice' })]);
  const reply = parseQualityReviewResponse(JSON.stringify({ bugs: [], structure: [design({})], approaches: [] }), inventory())!;
  const keyWith = async (keptAsIs: boolean) => (await finishQualityReview(
    repoDir, reply, [single!], QUALITY_BUDGETS.part, new Map([[single!.key, { keptAsIs, note: null }]]),
  )).semanticFindings[0]!.key;
  expect(await keyWith(false)).toBe(kept!.key);
  expect(await keyWith(true)).toBe(single!.key);
});

test('"Keep as-is" on a structure finding follows its own places, not another finding that shares one of them', async () => {
  const [b, c] = ['src/b.ts', 'src/c.ts'].map((path) => ({ path, quote: 'const item0 = build(0);', quoteLine: 1 }));
  for (const site of [b!, c!]) writeFileSync(join(repoDir, site.path), site.quote);
  const files = buildRepoInventory(repoDir, [FILE, b!.path, c!.path].map((path) => ({ path }) as never), []);
  const refactor = { preserve: 'Order.', firstStep: 'Extract.', check: 'Test.' };
  const withB = claim({ kind: 'built_twice', support: [b], refactor });
  const withC = { ...withB, support: [c] };
  const { quote, quoteLine, symbol } = claim({});
  const swapped = { ...withB, ...b, symbol: '', support: [{ path: FILE, quote, quoteLine, symbol }] };
  const keys = async (structure: unknown[], prior: Parameters<typeof finishQualityReview>[2] = []) => {
    const reply = parseQualityReviewResponse(JSON.stringify({ structure }), files, undefined, 'structure_only')!;
    const kept = new Map(prior!.map(({ key }) => [key, { keptAsIs: true, note: null }]));
    return (await finishQualityReview(repoDir, reply, prior, QUALITY_BUDGETS.structure, kept)).semanticFindings;
  };
  const accepted = await keys([withB]);
  const [other] = await keys([withC]);
  expect(other!.key).not.toBe(accepted[0]!.key);
  expect((await keys([withC, swapped], accepted)).map(({ key }) => key)).toEqual([other!.key, accepted[0]!.key]);
  // An ID from before structure IDs, already stored with its places, still holds for those places and no others.
  const older = [{ ...accepted[0]!, key: 'quality:older' }];
  expect((await keys([withC, swapped], older)).map(({ key }) => key)).toEqual([other!.key, 'quality:older']);
});

test('a resumed audit clears a carried-over finding its last pass drops, and keeps what finished passes reported', () => {
  const stored = { parts: [{ id: 'p', name: 'P', path: 'p' }], files: [{ partId: 'p', path: 'p/a.ts', lines: 9 }] } as never;
  const design = (key: string) => ({ ...storedFinding(0), key, path: 'p/a.ts', kind: 'built_twice' as const, area: 'structure' as const });
  const [old, fresh] = [design('old'), design('fresh')];
  const first = { ...reviewOf(0), semanticFindings: [old] };
  const [part, structure] = planDeepPasses(stored, [], first, []);
  const owed = owedKeys(first, [], unjudgedResults(stored, first, [part!, structure!], [structure!]), [fresh]);
  expect(owed).toEqual(['old']);

  const saved = { ...first, semanticFindings: [fresh, old], completedPasses: { commitSha: 'a', labels: [part!.focus!.label], owed } };
  const [done, retried] = planDeepPasses(stored, [], saved, []);
  const resume = (failed: NonNullable<typeof retried>[]) => {
    const unjudged = unjudgedResults(stored, saved, [retried!], failed);
    return {
      kept: joinSavedResults(saved, [done!], unjudged, { patterns: [] }).kept.keptFindings, owed: owedKeys(saved, [done!], unjudged, []),
    };
  };
  expect(resume([])).toEqual({ kept: [fresh], owed: [] });
  expect(resume([retried!])).toEqual({ kept: [fresh, old], owed: ['old'] });
});

test('every audit ends on a structure pass fed by the structural clues and the largest product files', () => {
  const file = (path: string, lines: number) => ({ partId: 'p', path, lines });
  const stored = {
    parts: [{ id: 'p', name: 'P', path: 'p' }],
    files: [file('p/small.ts', 1), file('p/big.ts', 900), file('p/big.test.ts', 2_000), file('p/clue.ts', 5), file('p/other.ts', 2)],
  } as never;
  const clues = (['large_mixed_file', 'repeated_decision', 'boundary_reach', 'spot_check'] as const)
    .map((kind) => ({ kind, path: 'p/clue.ts', partId: 'p', detail: kind, linkedFiles: ['p/other.ts'] }));
  const design = { ...storedFinding(0), key: 'design', kind: 'built_twice' as const, area: 'structure' as const };
  const prior = { ...reviewOf(1), semanticFindings: [storedFinding(1), design] };
  const passes = planDeepPasses(stored, clues, prior, []);
  expect(passes).toHaveLength(2);
  const pass = passes.at(-1)!;
  expect(pass.focus).toMatchObject({ mode: 'structure_only', label: 'Structure & design', files: ['p/clue.ts', 'p/other.ts', 'p/big.ts', 'p/small.ts'] });
  expect(pass.candidates.map((candidate) => candidate.kind)).toEqual(['large_mixed_file', 'repeated_decision', 'boundary_reach']);
  expect(pass.priorReview!.semanticFindings).toEqual([design]);
});

test('the structure pass asks only for structure, and reads only that list', async () => {
  const focus = { mode: 'structure_only' as const, label: 'Structure & design', files: [FILE], brief: ['Whole codebase.'] };
  const prompt = buildQualityReviewPrompt({ inventory: inventory(), candidates: [], changedPaths: [], focus });
  for (const expected of ['Report 0-6 findings', 'at least 2 places', 'refactor is required', 'Never report a "missing Factory"', `Files to read first, in this order: ${FILE}`, '{"structure":[']) {
    expect(prompt).toContain(expected);
  }
  for (const absent of ['"bugs"', '"approaches"', '- fragile', '"trouble']) expect(prompt).not.toContain(absent);

  const parse = (reply: unknown) => parseQualityReviewResponse(JSON.stringify(reply), inventory(), undefined, 'structure_only');
  expect(parse({ structure: [] })).toEqual({ findings: [], approaches: [], structureOnly: true });
  expect(parse({ bugs: [], approaches: [] })).toBeNull();
  const site = { path: 'src/guards.ts', quote: 'const item0 = build(0);', quoteLine: 1 };
  writeFileSync(join(repoDir, 'src/guards.ts'), site.quote);
  const design = claim({ kind: 'built_twice', support: [site], refactor: { preserve: 'Order.', firstStep: 'Extract.', check: 'Test.' } });
  const reply = parse({ structure: [design], bugs: [claim({})] })!;
  const { semanticFindings } = await finishQualityReview(repoDir, reply, [], QUALITY_BUDGETS.structure);
  expect(semanticFindings).toMatchObject([{ area: 'structure', key: expect.stringMatching(/^structure:v1:/) }]);
  // Its findings lead the merge, so the part passes cannot take the structure slots from it.
  const part = { findings: [{ ...reply.findings[0]!, symbol: 'part' }], approaches: [] };
  expect(mergeDeepReplies([part, reply]).findings.map((finding) => finding.symbol)).toEqual(['start', 'part']);
});

test.each(['default', 'structure_only'] as const)('the %s prompt carries the shared plain-English rule', (mode) => {
  const prompt = buildQualityReviewPrompt({ inventory: inventory(), candidates: [], changedPaths: [], focus: { mode, label: 'Web', files: [] } });
  expect(prompt).toContain(`${OWNER_VOICE_RULE}\n${PLAIN_ENGLISH_FIELDS}`);
});

test('pattern and module names keep their symbols', () => {
  const approach = { id: 'a', title: 'A', files: [FILE], status: 'good', patternKind: '**Repository**', usedBy: ['C#', '__init__.py'] };
  const reply = parseQualityReviewResponse(JSON.stringify({ findings: [], approaches: [approach] }), inventory());
  expect(reply?.approaches[0]).toMatchObject({ patternKind: 'Repository', usedBy: ['C#', '__init__.py'] });
});

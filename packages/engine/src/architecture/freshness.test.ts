import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  isReviewVersionStale, mergeScopedQuality, reverifyStoredReviewQuotes, reviewedPaths, scopeReview, shouldAutoRecheckFast, shouldAutoRefreshDaily,
  stillQuoted,
} from './freshness';
import type { ArchitectureReviewData, ArchitectureSemanticFinding } from './review';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const finding = (key: string, path: string, extra: Partial<ArchitectureSemanticFinding> = {}): ArchitectureSemanticFinding => (
  { key, kind: 'fragile', label: 'Fragile', severity: 'watch', subject: key, path, why: 'why', linkedFiles: [], status: 'open', ...extra }
);
const review = (extra: Partial<ArchitectureReviewData> = {}): ArchitectureReviewData => (
  { reviewCommitId: 'abc1234', reviewedAt: 1, model: null, systemSummary: '', parts: {}, findings: {}, blueprintVersion: 7, ...extra }
);

test('stored quotes are re-checked on disk: moved stays open, changed or deleted may be fixed, restored reopens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-arch-fresh-'));
  dirs.push(dir);
  const quoted = { quote: 'const retries = Infinity;', quoteLine: 1 };
  writeFileSync(join(dir, 'moved.ts'), '// header\n  const retries = Infinity;\n');
  writeFileSync(join(dir, 'fixed.ts'), 'const retries = 3;\n');
  writeFileSync(join(dir, 'back.ts'), 'const retries = Infinity;\n');
  const stored = review({ semanticFindings: [
    finding('moved', 'moved.ts', quoted), finding('fixed', 'fixed.ts', quoted), finding('gone', 'gone.ts', quoted),
    finding('back', 'back.ts', { ...quoted, status: 'may_be_fixed' }), finding('legacy', 'gone.ts'),
  ] });
  const refresh = await reverifyStoredReviewQuotes(dir, stored);
  expect(refresh(stored).semanticFindings?.map((f) => [f.key, f.status, f.quoteLine])).toEqual([
    ['moved', 'open', 2], ['fixed', 'may_be_fixed', 1], ['gone', 'may_be_fixed', 1], ['back', 'open', 1], ['legacy', 'may_be_fixed', undefined],
  ]);
  // A review saved meanwhile with other evidence under the same key is left as it is.
  const newer = review({ semanticFindings: [finding('fixed', 'fixed.ts', { quote: 'const retries = 3;', quoteLine: 1 })] });
  expect(refresh(newer).semanticFindings).toEqual(newer.semanticFindings);
});

test('a Structure finding holds only while every location does, and reopens when they all return', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-arch-fresh-'));
  dirs.push(dir);
  const line = 'const retries = Infinity;';
  const write = (second: string) => writeFileSync(join(dir, 'b.ts'), second);
  writeFileSync(join(dir, 'a.ts'), `${line}\n`);
  write(`// moved\n  ${line}\n`);
  const stored = review({ semanticFindings: [finding('s', 'a.ts', {
    area: 'structure', quote: line, quoteLine: 1, support: [{ path: 'b.ts', quote: line, quoteLine: 1 }],
  })] });
  const scan = async (from: ArchitectureReviewData) => (await reverifyStoredReviewQuotes(dir, from))(from);

  const moved = await scan(stored);
  expect(moved.semanticFindings?.[0]).toMatchObject({ status: 'open', support: [{ quoteLine: 2 }] });
  // Text added to the line is a change, though the old quote is still inside it.
  write(`${line} // capped elsewhere\n`);
  const changed = await scan(moved);
  expect(changed.semanticFindings?.[0]?.status).toBe('may_be_fixed');
  expect(await stillQuoted(dir, changed.semanticFindings!)).toEqual([]);
  rmSync(join(dir, 'b.ts'));
  expect((await scan(moved)).semanticFindings?.[0]?.status).toBe('may_be_fixed');
  write(`${line}\n`);
  expect((await scan(changed)).semanticFindings?.[0]).toMatchObject({ status: 'open', support: [{ quoteLine: 1 }] });
  expect(await stillQuoted(dir, changed.semanticFindings!)).toMatchObject([{ key: 's', status: 'open' }]);

  // A check made against other evidence is not applied to a newer proof under the same ID.
  const newer = review({ semanticFindings: [{ ...stored.semanticFindings![0]!, support: [{ path: 'c.ts', quote: line, quoteLine: 1 }] }] });
  expect((await reverifyStoredReviewQuotes(dir, stored))(newer)).toEqual(newer);
  // A change to the second file alone brings the finding back for judgement.
  expect(scopeReview(stored, [], ['b.ts']).promptReview.semanticFindings.map((f) => f.key)).toEqual(['s']);
});

test('reviews older than the current blueprint version are stale', () => {
  expect(isReviewVersionStale(review({ blueprintVersion: 6 }))).toBe(true);
  expect(isReviewVersionStale(review({ blueprintVersion: 7 }))).toBe(false);
  expect(isReviewVersionStale(null)).toBe(false);
});

test('the daily refresh waits 24 hours, needs both switches, a first review and something new to judge', () => {
  const day = 24 * 60 * 60 * 1_000;
  const base = {
    enabled: true, autoRefresh: true, lastAutoRefreshAt: 1_000, nowMs: 1_000 + day, retryAt: null, review: review(),
    changedPaths: ['a.ts'], trackedPaths: new Set(['a.ts']), mapChanged: false,
  };
  expect(shouldAutoRefreshDaily(base)).toBe(true);
  expect(shouldAutoRefreshDaily({ ...base, nowMs: base.nowMs - 1 })).toBe(false);
  expect(shouldAutoRefreshDaily({ ...base, nowMs: 5_000, retryAt: 5_001 })).toBe(false);
  expect(shouldAutoRefreshDaily({ ...base, nowMs: 5_001, retryAt: 5_001 })).toBe(true);
  expect(shouldAutoRefreshDaily({ ...base, autoRefresh: false })).toBe(false);
  expect(shouldAutoRefreshDaily({ ...base, enabled: false })).toBe(false);
  expect(shouldAutoRefreshDaily({ ...base, review: null })).toBe(false);
  expect(shouldAutoRefreshDaily({ ...base, changedPaths: ['notes.txt'] })).toBe(false);
  expect(shouldAutoRefreshDaily({ ...base, changedPaths: [], mapChanged: true })).toBe(true);
  expect(shouldAutoRefreshDaily({ ...base, changedPaths: [], review: review({ blueprintVersion: 6 }) })).toBe(true);
});

test('a scoped refresh asks only about touched items and keeps the rest', () => {
  const prior = review({ semanticFindings: [finding('touched', 'a.ts'), finding('untouched', 'b.ts')] });
  const candidate = (path: string) => ({ kind: 'spot_check' as const, path, partId: 'p', detail: '', linkedFiles: [] });
  const scope = scopeReview(prior, [candidate('a.ts'), candidate('b.ts')], ['a.ts']);
  expect(scope.promptReview.semanticFindings.map((f) => f.key)).toEqual(['touched']);
  expect(scope.candidates.map((c) => c.path)).toEqual(['a.ts']);
  const merged = mergeScopedQuality(scope, { semanticFindings: [finding('new', 'a.ts', { severity: 'trouble' })], patterns: [] });
  expect(merged.semanticFindings.map((f) => f.key)).toEqual(['new', 'untouched']);

  // A merge that changes only an approach's interface file asks about that approach again.
  const pattern = (id: string, interfaceFiles: string[]) => (
    { id, category: 'Interfaces', title: id, rule: '', files: [`${id}.ts`], status: 'good' as const, driftCount: 0, driftingFiles: [], interfaceFiles }
  );
  const withPatterns = review({ patterns: [pattern('adapter', ['port.ts']), pattern('other', [])] });
  expect(reviewedPaths(withPatterns, [], [])).toContain('port.ts');
  const patternScope = scopeReview(withPatterns, [], ['port.ts']);
  expect(patternScope.promptReview.patterns.map((p) => p.id)).toEqual(['adapter']);
  expect(patternScope.keptPatterns.map((p) => p.id)).toEqual(['other']);

  // So does a merge that changes only one of its implementations.
  const implemented = review({ patterns: [{ ...pattern('factory', []), implementations: ['impl.ts'] }, pattern('other', [])] });
  expect(reviewedPaths(implemented, [], [])).toContain('impl.ts');
  expect(scopeReview(implemented, [], ['impl.ts']).promptReview.patterns.map((p) => p.id)).toEqual(['factory']);
});

test('an automatic Fast re-check needs an audit in cooldown, its own 15-minute wait and a change to something flagged', () => {
  const pattern = (status: 'good' | 'mixed') => ({ id: 'p', category: 'c', title: 't', rule: '', files: ['p.ts'], status, driftCount: 0, driftingFiles: [] });
  const audited = review({ includesAudit: true, semanticFindings: [finding('f', 'a.ts')], patterns: [pattern('mixed')] });
  const base = {
    enabled: true, autoRefresh: true, lastAutoRefreshAt: 1_000, lastFastRecheckAt: null, nowMs: 2_000, review: audited,
    changedPaths: ['a.ts'], suppressedKeys: new Set<string>(), mapChanged: false,
  };
  expect(shouldAutoRecheckFast(base)).toBe(true);
  expect(shouldAutoRecheckFast({ ...base, changedPaths: ['p.ts'] })).toBe(true);
  expect(shouldAutoRecheckFast({ ...base, changedPaths: ['p.ts'], review: { ...audited, patterns: [pattern('good')] } })).toBe(false);
  expect(shouldAutoRecheckFast({ ...base, suppressedKeys: new Set(['f']) })).toBe(false);
  expect(shouldAutoRecheckFast({ ...base, lastFastRecheckAt: 2_000, nowMs: 2_000 + 15 * 60_000 - 1 })).toBe(false);
  expect(shouldAutoRecheckFast({ ...base, lastFastRecheckAt: 2_000, nowMs: 2_000 + 15 * 60_000 })).toBe(true);
  expect(shouldAutoRecheckFast({ ...base, nowMs: 1_000 + 24 * 60 * 60_000 })).toBe(false);
  expect(shouldAutoRecheckFast({ ...base, lastAutoRefreshAt: null })).toBe(false);
  expect(shouldAutoRecheckFast({ ...base, autoRefresh: false })).toBe(false);
  expect(shouldAutoRecheckFast({ ...base, mapChanged: true })).toBe(false);
  expect(shouldAutoRecheckFast({ ...base, review: { ...audited, includesAudit: false } })).toBe(false);
});

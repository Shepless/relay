import { expect, test } from 'vitest';
import { buildSynthesis, resolveSynthesis } from './audit-synthesis';
import type { QualityReviewReply } from './quality-review';

type Claim = QualityReviewReply['findings'][number];
type Approach = QualityReviewReply['approaches'][number];

const bug = (path: string, over: Partial<Claim> = {}): Claim => ({
  kind: 'fragile', severity: 'watch', path, symbol: '', quote: 'save(job);', quoteLine: 10, why: `Breaks in ${path}.`,
  costToOwner: 'Lost work.', simplerAlternative: 'Check it.', linkedFiles: [], area: 'bug', ...over,
});
const high = (path: string, over: Partial<Claim> = {}): Claim => bug(path, { severity: 'trouble', ...over });
const design = (path: string, over: Partial<Claim> = {}): Claim => bug(path, {
  kind: 'built_twice', area: 'structure', support: [{ path: 'shared.ts', quote: 'const rule = 1;', quoteLine: 1 }], ...over,
});
const approach = (id: string, status: Approach['status'], file: string): Approach => ({
  id, category: 'Adapter', title: id, rule: 'One way in.', files: [file], status, driftCount: 0, driftingFiles: [],
});
const reply = (findings: Claim[], approaches: Approach[] = []): QualityReviewReply => ({ findings, approaches });

const requestOf = (replies: QualityReviewReply[]) => {
  const request = buildSynthesis(replies);
  if (!request.ok) throw new Error(request.reason);
  return request;
};
const answer = (over: Record<string, unknown>) => JSON.stringify({ keepFindings: [], keepApproaches: [], duplicates: [], reject: [], ...over });
const idsOf = (ids: ReadonlyMap<string, unknown>) => [...ids.keys()];

test('certain repeats are merged and High-priority bugs lead, before the Architect sees anything', () => {
  const request = requestOf([
    reply([bug('a.ts'), design('d.ts')], [approach('gate', 'good', 'a.ts')]),
    // The same lines again, but serious; the same two places under another kind of the same family; a later occurrence.
    reply([high('a.ts'), design('shared.ts', { kind: 'competing_approaches', support: [{ path: 'd.ts', quote: 'x', quoteLine: 1 }] }), bug('a.ts', { quoteLine: 40 })],
      [approach('gate', 'rethink', 'b.ts')]),
    reply([]),
  ]);
  expect([...request.findings.values()].map((claim) => [claim.path, claim.severity, claim.quoteLine])).toEqual([
    ['a.ts', 'trouble', 10], ['d.ts', 'watch', 10], ['a.ts', 'watch', 40],
  ]);
  expect([...request.approaches]).toMatchObject([['A1', { status: 'rethink', files: ['a.ts', 'b.ts'] }]]);
  expect(request.prompt).toContain('G3: 0 issues, 0 approaches');
  expect(request.prompt).toContain('F1 bug HIGH fragile at=P1:10 | Breaks in a.ts.');
});

test('rows are cut to their byte limits, prose first, and too much to compare is refused', () => {
  const long = 'é'.repeat(500);
  const request = requestOf([reply([high('a.ts', { why: long })], [{ ...approach('gate', 'good', 'a.ts'), rule: long }])]);
  const row = (id: string) => request.prompt.split('\n').find((line) => line.startsWith(`${id} `))!;
  expect(Buffer.byteLength(row('F1'))).toBeLessThanOrEqual(360);
  expect(Buffer.byteLength(row('A1'))).toBeLessThanOrEqual(200);
  expect(row('F1')).toContain('at=P1:10');
  expect(row('F1')).not.toContain('\uFFFD');
  const many = Array.from({ length: 300 }, (_, i) => bug(`${'folder/'.repeat(8)}file${i}.ts`, { why: long }));
  expect(buildSynthesis([reply(many)])).toMatchObject({ ok: false });
});

test('folds what the Architect calls one cause, keeping the worst verdict and every file', () => {
  const request = requestOf([
    reply([high('a.ts'), high('b.ts', { linkedFiles: ['a.ts'] }), bug('c.ts'), design('d.ts')], [approach('one', 'good', 'a.ts'), approach('two', 'rethink', 'b.ts')]),
  ]);
  const result = resolveSynthesis(answer({
    keepFindings: ['F1', 'F4'], keepApproaches: ['A1'], duplicates: [{ id: 'F2', into: 'F1' }, { id: 'A2', into: 'A1' }], reject: ['F3'],
  }), request);
  expect(result).toMatchObject({
    ok: true, omittedFindings: 1, omittedHighPriority: 0,
    reply: { findings: [{ path: 'a.ts' }, { path: 'd.ts' }], approaches: [{ id: 'one', status: 'rethink', files: ['a.ts', 'b.ts'] }] },
  });
  // What was saved resolves to the same shortlist.
  expect(result.ok && resolveSynthesis(JSON.stringify(result.selection), request)).toEqual(result);
});

test('refuses invented, missing, repeated and crossed IDs, and any silent loss of a High-priority bug', () => {
  const request = requestOf([reply([high('a.ts'), high('b.ts'), design('d.ts'), bug('c.ts')], [approach('one', 'good', 'a.ts')])]);
  expect(idsOf(request.findings)).toEqual(['F1', 'F2', 'F3', 'F4']);
  const keep = { keepFindings: ['F1', 'F2', 'F3', 'F4'], keepApproaches: ['A1'] };
  expect(resolveSynthesis(answer(keep), request)).toMatchObject({ ok: true });
  for (const bad of [
    { ...keep, reject: ['F9'] },
    { ...keep, keepFindings: ['F1', 'F2', 'F3'] },
    { ...keep, reject: ['F4'] },
    { keepFindings: ['F1', 'F2', 'F3', 'F4', 'A1'] },
    { ...keep, keepFindings: ['F1', 'F3', 'F4'], reject: ['F2'] },
    // Another High bug with no file in common, a normal bug, and a design issue: none may absorb it.
    { ...keep, keepFindings: ['F1', 'F3', 'F4'], duplicates: [{ id: 'F2', into: 'F1' }] },
    { ...keep, keepFindings: ['F1', 'F3', 'F4'], duplicates: [{ id: 'F2', into: 'F4' }] },
    { ...keep, keepFindings: ['F1', 'F2', 'F4'], duplicates: [{ id: 'F3', into: 'F4' }] },
    { ...keep, keepFindings: ['F1', 'F2', 'F3'], duplicates: [{ id: 'F4', into: 'A1' }] },
  ]) expect(resolveSynthesis(answer(bad), request), JSON.stringify(bad)).toMatchObject({ ok: false });
  expect(resolveSynthesis('no json', request)).toMatchObject({ ok: false });
  expect(resolveSynthesis(`${answer(keep)}${' '.repeat(17 * 1024)}`, request)).toMatchObject({ ok: false });
});

test('aims for 20 issues with room for 6 design ones, widening only for High-priority bugs, up to 64', () => {
  const shortlist = (highs: number) => {
    const request = requestOf([reply(
      [
        ...Array.from({ length: highs }, (_, i) => high(`h${i}.ts`)), ...Array.from({ length: 30 }, (_, i) => bug(`b${i}.ts`)),
        ...Array.from({ length: 8 }, (_, i) => design(`d${i}.ts`, { support: [{ path: `e${i}.ts`, quote: 'x', quoteLine: 1 }] })),
      ],
      Array.from({ length: 20 }, (_, i) => approach(`a${i}`, 'good', 'a.ts')),
    )]);
    const result = resolveSynthesis(answer({ keepFindings: idsOf(request.findings), keepApproaches: idsOf(request.approaches) }), request);
    if (!result.ok) throw new Error(result.reason);
    const count = (test: (claim: Claim) => boolean) => result.reply.findings.filter(test).length;
    return {
      shown: result.reply.findings.length, high: count((c) => c.severity === 'trouble'), design: count((c) => c.area === 'structure'),
      approaches: result.reply.approaches.length, omitted: result.omittedFindings, omittedHigh: result.omittedHighPriority,
    };
  };
  expect(shortlist(2)).toEqual({ shown: 20, high: 2, design: 6, approaches: 16, omitted: 20, omittedHigh: 0 });
  expect(shortlist(30)).toEqual({ shown: 36, high: 30, design: 6, approaches: 16, omitted: 32, omittedHigh: 0 });
  expect(shortlist(70)).toEqual({ shown: 64, high: 64, design: 0, approaches: 16, omitted: 44, omittedHigh: 6 });
});

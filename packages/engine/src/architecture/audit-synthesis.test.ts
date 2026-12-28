import { expect, test } from 'vitest';
import { buildSynthesis, checkSelection, resolveSynthesis, synthesizeInStages } from './audit-synthesis';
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
  if (request.prompt === null) throw new Error('too large for one prompt');
  return { ...request, prompt: request.prompt };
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
  expect(request.prompt).toContain('Passes: 3 (1 reported nothing), 5 issues and 2 approaches before repeats were merged');
  expect(request.prompt).toContain('F1 bug HIGH fragile at=P1:10 | Breaks in a.ts.');
});

test('rows are cut to their byte limits, prose first, and identifiers that cannot fit one prompt are left to staged folding', () => {
  const long = 'é'.repeat(500);
  const request = requestOf([reply([high('a.ts', { why: long })], [{ ...approach('gate', 'good', 'a.ts'), rule: long }])]);
  const row = (id: string) => request.prompt.split('\n').find((line) => line.startsWith(`${id} `))!;
  expect(Buffer.byteLength(row('F1'))).toBeLessThanOrEqual(360);
  expect(Buffer.byteLength(row('A1'))).toBeLessThanOrEqual(200);
  expect(row('F1')).toContain('at=P1:10');
  expect(row('F1')).not.toContain('\uFFFD');
  const many = Array.from({ length: 900 }, (_, i) => bug(`${'folder/'.repeat(8)}file${i}.ts`, { why: long }));
  expect(buildSynthesis([reply(many)]).prompt).toBeNull();
});

test('the most a planned audit can report is always compared: every ID and place is listed, and prose gives way', () => {
  const sentence = 'The retry path saves the job again without checking that the first save finished, so a slow disk leaves two copies of it. ';
  let files = 0;
  const path = () => `packages/engine/src/architecture/module-${String(files += 1).padStart(4, '0')}.ts`;
  const paths = (count: number) => Array.from({ length: count }, path);
  const text = { why: sentence, costToOwner: sentence };
  const bugs = (count: number) => paths(count).map((at) => high(at, { ...text, linkedFiles: paths(3) }));
  const designs = (count: number) => paths(count).map((at) => design(at, {
    ...text, linkedFiles: paths(3), support: paths(2).map((site) => ({ path: site, quote: 'const rule = 1;', quoteLine: 1 })),
  }));
  const approaches = (count: number) => paths(count).map((at) => ({ ...approach(at, 'good', at), files: [at, ...paths(5)], rule: sentence }));
  const request = requestOf([
    ...Array.from({ length: 32 }, () => reply(bugs(3), approaches(2))), reply([...bugs(2), ...designs(6)], approaches(10)), reply(designs(6)),
  ]);
  expect([request.findings.size, request.approaches.size]).toEqual([110, 74]);
  const [, payload = ''] = /<<<DATA \w+\n([^]*)\n<<<END/.exec(request.prompt) ?? [];
  expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(64 * 1024);
  for (const [id, claim] of request.findings) {
    const [, ref] = new RegExp(`^${id} .* at=(P\\d+):10.* \\| The retry path saves the job`, 'm').exec(payload) ?? [];
    expect(payload).toContain(`\n${ref} "${claim.path}"\n`);
  }
  for (const id of request.approaches.keys()) expect(payload).toMatch(new RegExp(`^${id} good files=P\\d+.* \\| `, 'm'));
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

const LONG = 'é'.repeat(500);
const filler = (count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => bug(`${'folder/'.repeat(8)}file${from + i}.ts`, { why: LONG, quoteLine: from + i + 1 }));
/** Every reply a stage gets is checked as a model reply would be, before it is passed on. */
const checked = (pick: (part: Parameters<Parameters<typeof synthesizeInStages>[1]>[0]) => ReturnType<typeof JSON.parse>) =>
  async (part: Parameters<Parameters<typeof synthesizeInStages>[1]>[0]) => {
    const result = resolveSynthesis(JSON.stringify(pick(part)), part);
    if (!result.ok) throw new Error(result.reason);
    return result.selection;
  };

test('a set too large for one prompt is folded in stages, carrying merged approaches, and the whole is checked without the reply limit', async () => {
  // Thousands of passes that found nothing cost one line, so they never crowd out what was found.
  const quiet = Array.from({ length: 3000 }, () => reply([]));
  expect(buildSynthesis([reply([bug('a.ts')]), ...quiet]).prompt).toContain('Passes: 3001 (3000 reported nothing), 1 issues');
  // Short paths fit the prompt, but folding 680 issues into 20 exceeds the single-reply limit.
  const short = Array.from({ length: 700 }, (_, i) => bug(`src/a${String(i + 1).padStart(3, '0')}.ts`));
  const compact = buildSynthesis([reply(short), ...quiet.slice(0, 1200)]);
  const folded = await synthesizeInStages(compact, checked((part) => {
    const ids = idsOf(part.findings);
    const keepFindings = ids.slice(0, 20);
    return {
      keepFindings, keepApproaches: [], reject: [],
      duplicates: ids.slice(20).map((id, i) => ({ id, into: keepFindings[i % keepFindings.length]! })),
    };
  }));
  expect(compact.prompt).toBeNull();
  expect(folded.duplicates).toHaveLength(680);
  expect(checkSelection(folded, compact)).toMatchObject({ ok: true, omittedFindings: 0 });

  const request = buildSynthesis([reply(filler(900), [
    { ...approach('gate', 'good', 'a.ts'), files: ['a1.ts', 'a2.ts', 'a3.ts', 'a4.ts', 'a5.ts', 'a6.ts'] },
    { ...approach('queue', 'rethink', 'b.ts'), driftingFiles: ['c.ts'], driftCount: 1 },
  ]), ...quiet]);
  expect(request.prompt).toBeNull();
  const prompts: string[] = [];
  // Each batch keeps its first issue and approach and folds the rest into them.
  const selection = await synthesizeInStages(request, checked((part) => {
    prompts.push(part.prompt!);
    const [first, ...rest] = [...part.findings.keys()];
    const [lead, ...others] = [...part.approaches.keys()];
    return {
      keepFindings: first ? [first] : [], keepApproaches: lead ? [lead] : [], reject: [],
      duplicates: [...rest.map((id) => ({ id, into: first! })), ...others.map((id) => ({ id, into: lead! }))],
    };
  }));
  expect(prompts.length).toBeGreaterThan(900 / 40);
  // The later comparison sees the folded approach's worse verdict and, past a full list of its other files, the drifting one.
  const [, drift] = /^A1 rethink files=(?:P\d+,){6}\+1 drift=(P\d+) \| /m.exec(prompts.at(-1)!) ?? [];
  expect(prompts.at(-1)).toContain(`\n${drift} "c.ts"\n`);
  expect(Buffer.byteLength(JSON.stringify(selection))).toBeGreaterThan(16 * 1024);
  expect(resolveSynthesis(JSON.stringify(selection), request)).toMatchObject({ ok: false });
  const whole = checkSelection(selection, request);
  expect(whole).toMatchObject({ ok: true, reply: { approaches: [{ id: 'gate', status: 'rethink', driftingFiles: ['c.ts'] }] } });
});

test('a High-priority bug folded across stages into one sharing none of its files is kept, not lost', async () => {
  const chain = [high('a.ts', { linkedFiles: ['b.ts'] }), high('b.ts', { linkedFiles: ['c.ts'] }), high('c.ts')];
  const request = buildSynthesis([reply([...chain, ...filler(900)])]);
  expect(request.prompt).toBeNull();
  // F3 folds into F2 through c.ts, then F2 into F1 through b.ts; F3 and F1 share no file.
  const selection = await synthesizeInStages(request, checked((part) => {
    const ids = [...part.findings.keys()];
    const rest = ids.filter((id) => !['F1', 'F2', 'F3'].includes(id));
    if (part.findings.has('F3')) return { keepFindings: ['F1', 'F2'], keepApproaches: [], duplicates: [{ id: 'F3', into: 'F2' }], reject: rest };
    if (part.findings.has('F2')) return { keepFindings: ['F1'], keepApproaches: [], duplicates: [{ id: 'F2', into: 'F1' }], reject: rest };
    return { keepFindings: [], keepApproaches: [], duplicates: [], reject: ids };
  }));
  expect(selection).toMatchObject({ keepFindings: ['F1', 'F3'], duplicates: [{ id: 'F2', into: 'F1' }] });
  expect(checkSelection(selection, request)).toMatchObject({ ok: true, omittedHighPriority: 0 });
});

test('stages that keep everything are cut by the Architect\'s ranking, approaches apart, and High-priority bugs are never rejected', async () => {
  const keepAll = checked((part) => ({
    keepFindings: [...part.findings.keys()].reverse(), keepApproaches: [...part.approaches.keys()], duplicates: [], reject: [],
  }));
  const approaches = Array.from({ length: 10 }, (_, i) => approach(`a${i}`, 'good', `a${i}.ts`));
  const mixed = buildSynthesis([reply([...[0, 1, 2].map((i) => high(`h${i}.ts`)), ...filler(700)], approaches)]);
  const selection = await synthesizeInStages(mixed, keepAll);
  expect(selection.keepApproaches).toHaveLength(10);
  const shown = checkSelection(selection, mixed);
  if (!shown.ok) throw new Error(shown.reason);
  expect(shown.reply.findings.slice(0, 3).map((claim) => claim.path).sort()).toEqual(['h0.ts', 'h1.ts', 'h2.ts']);

  // Distinct High-priority bugs alone too many for one prompt: those past the ceiling are kept aside and counted.
  const highs = buildSynthesis([reply(Array.from({ length: 500 }, (_, i) => high(`${'deep/'.repeat(20)}h${i}.ts`, { why: LONG })))]);
  expect(highs.prompt).toBeNull();
  const all = await synthesizeInStages(highs, keepAll);
  expect(all.keepFindings).toHaveLength(500);
  expect(checkSelection(all, highs)).toMatchObject({ ok: true, omittedFindings: 436, omittedHighPriority: 436 });
});

import * as assert from 'node:assert/strict';
import { milestoneReportSchema, milestoneRowSchema, sliceUsageSchema } from './contracts/efficiency';
import { fromSaid, measuresOf, trendOf, type Measures } from './efficiency';

suite('measures-null-not-zero', () => {
  test('has no value without a denominator', () => {
    assert.deepEqual(measuresOf([]), { tokensPerSlice: null, firstTryRate: null, minutesPerSlice: null });
    assert.deepEqual(measuresOf([{ tokens: null, retries: null, minutes: null }]), { tokensPerSlice: null, firstTryRate: null, minutesPerSlice: null });
  });
  test('uses each denominator on its own', () => {
    const m = measuresOf([{ tokens: 100, retries: 0, minutes: 10 }, { tokens: null, retries: 1, minutes: 20 }, { tokens: 300, retries: null, minutes: null }]);
    assert.deepEqual(m, { tokensPerSlice: 200, firstTryRate: 0.5, minutesPerSlice: 15 });
  });
});

suite('trend-and-wording', () => {
  const m = (tokensPerSlice: number | null, firstTryRate: number | null, minutesPerSlice: number | null): Measures => ({ tokensPerSlice, firstTryRate, minutesPerSlice });
  const rows = [
    { milestone: 'M10', measures: m(1000, 0.5, 30) },
    { milestone: 'M11', measures: m(null, 0.78, 40) },
    { milestone: 'M12', measures: m(900, 0.9, 40) },
  ];
  test('uses the nearest earlier value and the right direction', () => {
    const tokens = trendOf(rows, 2, 'tokensPerSlice');
    assert.equal(tokens.from?.milestone, 'M10');
    assert.equal(tokens.verdict, 'better');
    assert.equal(trendOf(rows, 2, 'firstTryRate').verdict, 'better');
    assert.equal(trendOf(rows, 2, 'minutesPerSlice').verdict, 'same');
    assert.equal(trendOf(rows, 1, 'minutesPerSlice').verdict, 'worse');
    assert.equal(trendOf(rows, 0, 'firstTryRate').verdict, 'none');
  });
  test('words it', () => {
    assert.equal(fromSaid('firstTryRate', trendOf(rows, 2, 'firstTryRate')), '↑ from 78% in M11');
    assert.equal(fromSaid('tokensPerSlice', trendOf(rows, 0, 'tokensPerSlice')), '— nothing before it');
  });
});

suite('contract-shapes', () => {
  const tokens = { input: 1, cached: 2, written: 4, output: 3 };
  const stepMinutes = { build: 1, test: 1, review: 1, merge: 1 };
  test('parses the spec data', () => {
    const row = { projectId: 'p', milestoneId: 'M12', tag: 'M12', name: 'n', finishedAt: 1, slicesMerged: 2, firstTryMerged: 1, minutesTotal: 9, tokens, allMerged: true, measures: { tokensPerSlice: 3, firstTryRate: 0.5, minutesPerSlice: null } };
    milestoneRowSchema.parse(row);
    const { measures: _measures, ...noMeasures } = row;
    assert.throws(() => milestoneRowSchema.parse(noMeasures));
    milestoneReportSchema.parse({ projectId: 'p', milestoneId: 'M12', tokens, stepMinutes, slices: [{ sliceId: 'M12/01', title: 't', specPath: '.relay/milestones/M12/01.md', tokensRecorded: true, tokensTotal: 6, minutes: 4, retries: 0 }] });
    sliceUsageSchema.parse({ sliceId: 'M12/01', tokensRecorded: true, tokens, stepMinutes, minutes: 4, heldMinutes: 0, retries: 1, tries: [{ n: 1, tokens: 6, minutes: 4, outcome: 'sent_back' }], findings: [{ try: 1, kind: null, text: 't' }] });
  });
  test('rejects an unknown kind', () => {
    assert.throws(() => sliceUsageSchema.parse({ sliceId: 's', tokens, stepMinutes, minutes: 0, heldMinutes: 0, retries: 0, tries: [], findings: [{ try: 1, kind: 'nope', text: 't' }] }));
  });
});

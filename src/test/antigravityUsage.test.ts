import * as assert from 'assert';
import { parseAntigravityUsage } from '../core/AntigravityUsageParse';

// `agy -p /usage` output on 2026-11-15
const OUTPUT = [
  'Gemini Models\tWeekly Limit Remaining\t95%\t2026-11-20T22:47:13Z',
  'Gemini Models\tFive Hour Limit Remaining\t99%\t2026-11-16T00:24:06Z',
  'Claude and GPT models\tWeekly Limit Remaining\t99%\t2026-11-16T11:06:46Z',
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t2026-11-16T02:49:00Z',
].join('\n');

suite('Antigravity /usage parsing', () => {
  test('remaining percentages become used ones, per model group', () => {
    const limits = parseAntigravityUsage(OUTPUT);
    assert.deepStrictEqual(limits.map(l => [l.label, l.usedPercent]), [
      ['Gemini · Weekly limit', 5], ['Gemini · 5-hour limit', 1],
      ['Claude & GPT · Weekly limit', 1], ['Claude & GPT · 5-hour limit', 0],
    ]);
    assert.strictEqual(limits[0].resetsAt, Date.parse('2026-11-20T22:47:13Z'));
  });

  test('other lines are ignored', () => {
    assert.strictEqual(parseAntigravityUsage('Loading…\nnot\ta\trow').length, 0);
  });
});

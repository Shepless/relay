import * as assert from 'assert';
import { parseUsageMarkdown } from './claudeUsage';

// claude-agent-acp's /usage reply as it was on 2026-11-15 (trimmed)
const NOV_2026 = `You are currently using your subscription to power your Claude Code usage

Current week (all models): 63% used · resets Nov 20 at 4:59pm (Europe/London)
Current week (Fable): 96% used · resets Nov 20 at 4:59pm (Europe/London)

What's contributing to your usage?
Last 24h · 5010 requests · 15 sessions
  93%  Review sessions active over many hours`;

suite('Claude /usage parsing', () => {
  test('the 2026-11 format: weekly limits with percentages and reset times', () => {
    const limits = parseUsageMarkdown(NOV_2026);
    assert.deepStrictEqual(limits.map(l => [l.label, l.usedPercent]), [['Weekly limit', 63], ['Weekly Fable limit', 96]]);
    const reset = new Date(limits[0].resetsAt!);
    assert.deepStrictEqual([reset.getMonth(), reset.getDate(), reset.getHours(), reset.getMinutes()], [10, 20, 16, 59]);
  });

  test('the earlier markdown format still parses', () => {
    const limits = parseUsageMarkdown('**5-hour limit** — **42%** · Resets Oct 7, 3:00 PM GMT+7');
    assert.deepStrictEqual(limits.map(l => [l.label, l.usedPercent]), [['5-hour limit', 42]]);
  });

  test('percentage lines in the "contributing" breakdown are not limits', () => {
    assert.strictEqual(parseUsageMarkdown('  93%  Review sessions active over many hours').length, 0);
  });

  test('time-only session resets produce a future resetsAt timestamp', () => {
    const before = Date.now();
    const limits = parseUsageMarkdown('Current session: 100% used · resets 5pm (Europe/London)');
    assert.deepStrictEqual(limits.map(l => [l.label, l.usedPercent]), [['5-hour limit', 100]]);
    assert.ok(typeof limits[0].resetsAt === 'number' && limits[0].resetsAt > before && limits[0].resetsAt <= before + 25 * 3_600_000);
  });
});

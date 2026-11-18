import * as assert from 'assert';
import { looksLikeProgress, summaryGapReason } from '../team/FinalReport';

suite('Final report from a hand-off', () => {
  test('progress notes are caught', () => {
    for (const t of [
      '',
      'Waiting briefly for the two cross-check subagents to finish before compiling the final topic drafts.',
      'I have started the review. I will report back once the subagents finish.',
      'Cross-checks are still running; I will send the drafts when they complete.',
      'Running the benchmarks in the background now...',
      'Compiling the findings…',
    ]) { assert.ok(looksLikeProgress(t), `progress: ${t}`); }
  });

  test('answers are not', () => {
    for (const t of [
      'Edited the file.',
      'VERDICT: APPROVED',
      '## Findings\n\n1. The learning rate is too high for 21 identities.\n2. Captions drift.\n\nSources: ...',
      `${'A long and complete report. '.repeat(80)} We were waiting for the cache to warm in one test.`,
      'The answer is 42; nothing is still running.',
    ]) { assert.ok(!looksLikeProgress(t), `answer: ${t.slice(0, 60)}`); }
  });

  test('summaryGapReason: a turn that ends without a summary the chat shows', () => {
    const done = { stopReason: 'end_turn', changedFiles: [] };
    // progress notes
    assert.strictEqual(summaryGapReason({ ...done, text: 'Waiting for the tests to finish.', afterToolsText: 'Waiting for the tests to finish.', toolCount: 2 }), 'progress');
    assert.strictEqual(summaryGapReason({ ...done, text: '', afterToolsText: '', toolCount: 0 }), 'progress');
    assert.strictEqual(summaryGapReason({ ...done, text: 'Still running the suite in the background.', afterToolsText: '', toolCount: 1 }), 'progress');
    // folded: steps ran (or work was delegated) and nothing follows the last one
    assert.strictEqual(summaryGapReason({ ...done, text: 'Pre-tool note.', afterToolsText: '', toolCount: 1 }), 'folded');
    assert.strictEqual(summaryGapReason({ ...done, text: 'Here is the plan.', afterToolsText: '', toolCount: 0 }, true), 'folded');
    assert.strictEqual(summaryGapReason({ ...done, text: '', afterToolsText: '', toolCount: 3 }), 'folded');
    // answers, failures and stopped turns
    assert.strictEqual(summaryGapReason({ ...done, text: 'Requested: X. Done: Y.', afterToolsText: 'Requested: X. Done: Y.', toolCount: 4 }), undefined);
    assert.strictEqual(summaryGapReason({ ...done, text: '', afterToolsText: '', toolCount: 1, error: 'boom' }), undefined);
    assert.strictEqual(summaryGapReason({ text: '', afterToolsText: '', toolCount: 1, stopReason: 'cancelled' }), undefined);
    assert.strictEqual(summaryGapReason({ text: 'Edited the file.' }), undefined);
    assert.strictEqual(summaryGapReason(undefined), undefined);
  });
});

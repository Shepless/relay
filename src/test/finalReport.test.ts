import * as assert from 'assert';
import { looksLikeProgress } from '../team/FinalReport';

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
});

import * as assert from 'node:assert/strict';
import { splitSummary } from './summary';

suite('Requested → Done summary', () => {
  test('the closing block is lifted out, whatever the heading style', () => {
    assert.deepEqual(splitSummary('I fixed it.\n\n**Requested → Done**\n- Fix the bug → fixed in a.ts'), {
      before: 'I fixed it.',
      summary: '**Requested → Done**\n- Fix the bug → fixed in a.ts',
    });
    assert.deepEqual(splitSummary('## Requested -> Done\n\n| Requested | Done |\n|---|---|\n| x | y |'), {
      before: '',
      summary: '## Requested -> Done\n\n| Requested | Done |\n|---|---|\n| x | y |',
    });
    assert.deepEqual(splitSummary('Work.\nRequested → Done: tests added, 3 passing'), { before: 'Work.', summary: 'Requested → Done: tests added, 3 passing' });
  });

  test('the last block wins when the answer quotes an earlier one', () => {
    const split = splitSummary('Earlier you saw:\nRequested → Done\n- old\n\nNow:\n\nRequested → Done\n- new');
    assert.equal(split?.summary, 'Requested → Done\n- new');
  });

  test('an answer without the block, or with an empty heading, has no summary', () => {
    assert.equal(splitSummary('All done, nothing more to say.'), undefined);
    assert.equal(splitSummary('I will end with Requested → Done later.'), undefined);
    assert.equal(splitSummary('Text\n\n**Requested → Done**\n'), undefined);
  });
});

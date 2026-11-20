import * as assert from 'node:assert/strict';
import { cutOffByUsage } from './limits';

suite('A reply cut off by a usage limit', () => {
  test('is known by the tool\'s error, or by a short reply that says nothing else', () => {
    const failed = (error: string) => cutOffByUsage({ state: 'failed', stopReason: 'runner_error', error }, '');
    assert.deepEqual(['Rate limit exceeded', 'Claude usage limit reached', 'HTTP 429', 'RESOURCE_EXHAUSTED: quota exceeded', "You've hit your weekly limit", 'out of extra usage'].map(failed), [true, true, true, true, true, true]);
    assert.deepEqual(['The file was not found', 'Connection reset', ''].map(failed), [false, false, false]);
    const ended = (reply: string) => cutOffByUsage({ state: 'ended', stopReason: 'end_turn' }, reply);
    assert.equal(ended('You have reached your usage limit. It resets at 3pm.'), true);
    // A real answer that mentions limits is not a cut-off, and neither is an empty reply or a stop
    assert.equal(ended(`Here is how the rate limit works. ${'It counts requests per minute. '.repeat(20)}`), false);
    assert.equal(ended(''), false);
    assert.equal(cutOffByUsage({ state: 'stopped', stopReason: 'user' }, 'usage limit reached'), false);
  });
});

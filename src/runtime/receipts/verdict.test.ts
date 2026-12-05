import * as assert from 'node:assert/strict';
import type { Check, Review } from '../../shared/contracts/orchestration';
import type { Runtime } from '../Runtime';
import { type ReceiptData } from './Receipts';
import { loopVerdict } from '../review/verdict';
import { TestWorld } from '../testing/harness';

suite('The verdict', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  const front = (text: string, key: string) => new RegExp(`^${key}: (.*)$`, 'm').exec(text)?.[1];

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
  });
  teardown(() => world.shutdown());

  test('the verdict is one computation: a split verdict is changes needed, and the receipt\'s header matches its table', async () => {
    const review = (more: Partial<Review>): Review => ({ id: 'r', runId: 'run', dispatchId: null, reviewerAgent: 'Critic', shard: '', round: 1, verdict: 'approved', treeStamp: 'T', reason: null, createdAt: 0, ...more });
    const check = (more: Partial<Check>): Check => ({ id: 'c', runId: 'run', command: 'npm test', treeStamp: 'T', state: 'passed', exitCode: 0, passCount: 1, failCount: 0, startedAt: 0, endedAt: 1, ...more });
    const required = [{ agent: 'Critic', shard: '', reason: 'named' }];
    const verdictOf = (reviews: Review[], checks: Check[] = [check({})], needed = required, stamp = 'T') => loopVerdict({ reviews, checks, required: needed, stamp, checkRequired: true }).verdict;

    assert.equal(verdictOf([review({})]), 'approved');
    // Two critics of the same name answered in the same round and disagree
    assert.equal(verdictOf([review({}), review({ id: 'r2', verdict: 'changes_needed' })]), 'changes_needed');
    // The same reviewer on two parts: both must approve
    const parts = [{ agent: 'Critic', shard: 'ui', reason: 'named' }, { agent: 'Critic', shard: 'api', reason: 'named' }];
    assert.equal(verdictOf([review({ shard: 'ui' }), review({ shard: 'api', verdict: 'changes_needed' })], undefined, parts), 'changes_needed');
    assert.equal(verdictOf([review({ shard: 'ui' })], undefined, parts), 'changes_needed');
    assert.equal(verdictOf([review({ shard: 'ui' }), review({ shard: 'api' })], undefined, parts), 'approved');
    // A later round replaces an earlier one, for that reviewer only
    assert.equal(verdictOf([review({ verdict: 'changes_needed' }), review({ round: 2 })]), 'approved');
    // An approval of an earlier tree, or a check on another tree or a failed one, approves nothing
    assert.equal(verdictOf([review({ treeStamp: 'OLD' })]), 'changes_needed');
    assert.equal(verdictOf([review({})], [check({ treeStamp: 'OLD' })]), 'changes_needed');
    assert.equal(verdictOf([review({})], [check({ state: 'failed', exitCode: 1 })]), 'changes_needed');
    assert.equal(verdictOf([]), 'unreviewed');

    runtime = await world.start();
    const split = loopVerdict({ reviews: [review({}), review({ id: 'r2', verdict: 'changes_needed' })], checks: [check({})], required, stamp: 'T', checkRequired: true });
    const data: ReceiptData = { title: 'Run receipt: x', date: '2026-11-19', spec: 'x.md', runId: 'run', baseSha: undefined, headSha: undefined, verdict: split, rounds: 1, endedReason: null, checks: [check({})], filesInside: ['a.ts'], filesOutside: ['docs/b.md'], lanes: ['*.ts'], stalePacks: ['chat'] };
    const text = runtime.receipts.render(data);
    assert.equal(front(text, 'verdict'), 'changes-needed');
    assert.match(text, /\| Verdict \| changes-needed \|/);
    assert.match(text, /\| Critic \| all \| changes-needed \| 1 \| yes \| named \|/);
    assert.equal(text.includes('approved'), false);
    assert.match(text, /## Changed outside the task's lanes \(\*\.ts\)\n\n\| File \|\n\| --- \|\n\| `docs\/b\.md` \|/);
    assert.equal(front(text, 'stale-packs'), '[chat]');
  });
});

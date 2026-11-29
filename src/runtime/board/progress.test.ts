import * as assert from 'node:assert/strict';
import type { SentBack } from '../../shared/contracts/slices';
import { sliceProgress } from './progress';

/** Part E, "Progress": a working slice's line, the one rule (stage 5 decisions 1 and 8). */
suite('A working slice\'s progress: its stage, what is being done, since when', () => {
  const at = 1_000_000;
  const back = (why: 'review' | 'tests', state: SentBack['state'] = 'fixing'): SentBack => ({ n: 1, at, why, by: [], command: null, state });
  const base = { startedAt: at, openFindings: 0, live: null };

  test('each stage says its own agent at work, from when its build began; nothing when it is not at work', () => {
    assert.deepEqual(sliceProgress({ ...base, state: 'building', phase: 'build', live: 'Coder: Edit notes/app.js' }), { stage: 'building', doing: 'Coder: Edit notes/app.js', since: at });
    assert.deepEqual(sliceProgress({ ...base, state: 'checking', phase: 'check' }), { stage: 'checking', doing: null, since: at });
    assert.deepEqual(sliceProgress({ ...base, state: 'reviewing', phase: 'review', live: 'Reviewer: Read notes/app.js' }), { stage: 'reviewing', doing: 'Reviewer: Read notes/app.js', since: at });
    assert.deepEqual(sliceProgress({ ...base, state: 'merging', adding: 'combining it with what was added before it', live: 'Coder: Edit a.js' }), { stage: 'merging', doing: 'combining it with what was added before it', since: at });
    for (const state of ['awaiting', 'done', 'failed', 'stopped'] as const) {
      assert.equal(sliceProgress({ ...base, state }), null, state);
    }
  });

  test('its builder fixing what the check found is still the check, with how many points; fixing failing tests is still the tests', () => {
    assert.deepEqual(sliceProgress({ ...base, state: 'building', phase: 'build', sentBack: back('review'), openFindings: 2, live: 'Coder: Edit notes/search.js' }), { stage: 'reviewing', doing: 'Coder: fixing 2 findings', since: at });
    assert.deepEqual(sliceProgress({ ...base, state: 'building', phase: 'build', fixingSmall: true, openFindings: 1, builder: 'Builder' }), { stage: 'reviewing', doing: 'Builder: fixing 1 finding', since: at });
    assert.deepEqual(sliceProgress({ ...base, state: 'building', phase: 'build', sentBack: back('tests') }), { stage: 'checking', doing: 'Coder: fixing the failing tests', since: at });
    // (fixed since: the build is simply under way again)
    assert.deepEqual(sliceProgress({ ...base, state: 'building', phase: 'build', sentBack: back('review', 'fixed'), live: 'Coder: Edit a.js' }), { stage: 'building', doing: 'Coder: Edit a.js', since: at });
  });
});

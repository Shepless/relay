// A multi-gate check that fails early and then passes later gates still names the failing file in `last_error` (failure-aware
// excerpt); the repair scope guard and the repair prompt read the check's output blob as well.
import type { SliceId } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import { tempRepo } from '../git/fixture';
import { addPlannedSlice, assembleEngine, seedProject, waitUntil, writeIn } from './assembled.fixture';
import { sliceRow } from './fixture';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Gate one fails (naming its test file) while `app.js` says BROKEN; gate two then passes ~8 KB of tests, which a tail-only 4 KB error would push gate one out of. */
const CHECK = `node -e "const fs=require('fs'); const bad=fs.existsSync('app.js') && fs.readFileSync('app.js','utf8').includes('BROKEN'); if (bad) console.log('FAIL gate.test.js > early gate'); for (let i = 0; i < 200; i++) console.log('PASS later-' + i + '.spec.js > passing test number ' + i); process.exit(bad ? 1 : 0);"`;

test('a failure pushed out of the check\'s error tail by passing output still authorizes its test file and is shown to the repair, while an unrelated test stays blocked', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const repairs: string[] = [];
  const engine = assembleEngine({
    root, repo,
    async onTurn({ cwd, prompt, callTool }) {
      if (prompt.includes('Review the change')) {
        await callTool('verdict', { verdict: 'approve', summary: 'Clean' });
        return;
      }
      if (prompt.includes('Repair this slice')) {
        repairs.push(prompt);
        if (repairs.length === 1) writeIn(cwd, 'other.test.js', 'it.skip("everything", () => {});\n');
        else {
          writeIn(cwd, 'gate.test.js', 'it("early gate", () => {});\n');
          writeIn(cwd, 'app.js', 'export const status = "FIXED";\n');
        }
        return;
      }
      writeIn(cwd, 'app.js', 'export const status = "BROKEN";\n');
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, CHECK);
  addPlannedSlice(engine.conn, 's-blob', 'feature', 'Implement app.js');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-blob' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-blob').state === 'completed' || sliceRow(engine.conn, 's-blob').hold !== null);

  expect(sliceRow(engine.conn, 's-blob')).toMatchObject({ state: 'completed', hold: null });
  expect(engine.conn.prepare("SELECT outcome, failure_kind AS kind FROM step_dispatches WHERE step_name = 'repair' ORDER BY rowid").all())
    .toEqual([{ outcome: 'failed', kind: 'scope_violation' }, { outcome: 'succeeded', kind: null }]);
  const tail = (engine.conn.prepare("SELECT last_error AS error FROM step_dispatches WHERE step_type = 'command' AND outcome = 'failed'").get() as { error: string }).error;
  expect(tail).toContain('FAIL gate.test.js > early gate');
  for (const prompt of repairs) expect(prompt).toContain('FAIL gate.test.js > early gate');
}, 60_000);

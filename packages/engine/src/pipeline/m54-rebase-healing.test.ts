// M54 rebase self-healing (M54/05): on the assembled engine over a real temp git repository, a build whose tests pass on
// its own base but fail once the merge queue rebases it onto a moved main is repaired there (`rebase_repair`), never
// fast-forwarded untested, and either lands with its rollback refs cleared or holds cleanly at the merge for the owner,
// whose retry repairs the rebased build again at once.
import type { SliceId } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import { commit, read, sh, tempRepo } from '../git/fixture';
import { addPlannedSlice, assembleEngine, seedProject, twoFamilyFlow, waitUntil, writeIn } from './assembled.fixture';
import { runtimeRow, sliceRow } from './fixture';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Fails once main ships `api-<name>.txt` while the slice's `<name>.txt` still uses api v1. */
const CHECK = 'for f in heal stuck; do if [ -f api-$f.txt ] && [ -f $f.txt ] && ! grep -q v2 $f.txt; then echo "FAIL $f.txt: still on api v1"; exit 1; fi; done';

test('a rebased build failing its tests is repaired and lands; one its repairs cannot fix holds at the merge, and a retry repairs it again and lands', async () => {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const prompts: string[] = [];
  let stuckFixable = false;
  const engine = assembleEngine({
    root, repo,
    workflows: [twoFamilyFlow('feature', { review: { enabled: false } })],
    onTurn({ cwd, prompt }) {
      const name = prompt.includes('Slice s-heal') ? 'heal' : 'stuck';
      if (prompt.includes('where its tests now fail')) {
        prompts.push(prompt);
        if (name === 'heal' || stuckFixable) writeIn(cwd, `${name}.txt`, 'api v2\n');
        return;
      }
      // The build passes its own check; main then moves to api v2 under it.
      writeIn(cwd, `${name}.txt`, 'api v1\n');
      commit(repo, { [`api-${name}.txt`]: 'v2\n' }, `main moves to api v2 for ${name}`);
    },
  });
  cleanups.push(() => engine.close());
  seedProject(engine.conn, CHECK);
  const steps = (sliceId: string): unknown[] => engine.conn.prepare(`SELECT d.step_name AS step, d.failure_kind AS kind FROM step_dispatches AS d
    JOIN runs AS r ON r.id = d.run_id WHERE r.slice_id = ? ORDER BY d.rowid`).all(sliceId);
  const rollbackRefs = (): string => sh(repo, 'for-each-ref', 'refs/relay/');

  // (i) Post-rebase tests_failed -> rebase_repair on the rebased build (told the failing output) -> test -> merged as tested.
  addPlannedSlice(engine.conn, 's-heal', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-heal' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-heal').state === 'completed');
  expect(steps('s-heal')).toEqual([
    { step: 'build', kind: null }, { step: 'test', kind: null }, { step: 'merge', kind: 'tests_failed' },
    { step: 'rebase_repair', kind: null }, { step: 'test', kind: null }, { step: 'merge', kind: null },
  ]);
  expect(prompts[0]).toContain('FAIL heal.txt: still on api v1');
  expect([read(repo, 'heal.txt'), read(repo, 'api-heal.txt')]).toEqual(['api v2\n', 'v2\n']);
  expect(rollbackRefs()).toBe('');

  // (ii) Repairs that cannot fix it: both spent, then a clean merge_failed hold at the merge, main untouched by the slice.
  addPlannedSlice(engine.conn, 's-stuck', 'feature');
  await engine.coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's-stuck' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-stuck').hold !== null);
  expect(sliceRow(engine.conn, 's-stuck')).toMatchObject({ state: 'active', step: 'merge', hold: { code: 'merge_failed' } });
  expect(steps('s-stuck')).toEqual([
    { step: 'build', kind: null }, { step: 'test', kind: null }, { step: 'merge', kind: 'tests_failed' },
    { step: 'rebase_repair', kind: null }, { step: 'test', kind: 'tests_failed' },
    { step: 'rebase_repair', kind: null }, { step: 'test', kind: 'tests_failed' },
  ]);
  expect(runtimeRow(engine.conn, 's-stuck')).toMatchObject({ rebase_repairs: 2, merge_queue_seq: null });
  expect(read(repo, 'stuck.txt')).toBeNull();

  // (iii) The owner's retry goes straight into a fresh rebase repair (no blind re-merge), which heals it to a clean merge.
  stuckFixable = true;
  await engine.coordinator.handlers['pipeline.retry']({ target: 'slice', sliceId: 's-stuck' as SliceId });
  await waitUntil(() => sliceRow(engine.conn, 's-stuck').state === 'completed');
  expect(steps('s-stuck').slice(7)).toEqual([{ step: 'rebase_repair', kind: null }, { step: 'test', kind: null }, { step: 'merge', kind: null }]);
  expect([read(repo, 'stuck.txt'), read(repo, 'api-stuck.txt')]).toEqual(['api v2\n', 'v2\n']);
  expect(rollbackRefs()).toBe('');
}, 30_000);

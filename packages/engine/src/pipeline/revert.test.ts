import { RoadmapStore } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import { testProject } from './fixture';
import { addRevertSlice } from './revert';

const QUICK = '00000000-0000-4000-8000-000000000001';

test('reverting a landed quick task adds another quick task, in no milestone, naming what it landed', () => {
  const conn = testProject();
  new RoadmapStore(conn, () => 1).createQuickTask({ id: QUICK, title: 'Fix the button', intent: 'Fix it' });
  conn.prepare(`UPDATE slices SET state = 'completed', landed_from = 'aaa', landed_to = 'bbb', landed_paths_json = '["web/button.tsx"]' WHERE id = ?`).run(QUICK);

  const id = addRevertSlice(conn, () => 2, QUICK);

  const revert = conn.prepare(`SELECT milestone_id AS milestone, title, slice_kind AS kind, workflow_slug AS workflow, state,
    lanes_json AS lanes, spec_markdown AS spec FROM slices WHERE id = ?`).get(id) as { spec: string };
  expect(revert).toMatchObject({ milestone: null, title: 'Revert: Fix the button', kind: 'revert', workflow: 'quick', state: 'planned', lanes: '["web/button.tsx"]' });
  expect(revert.spec).toContain('aaa..bbb');
  expect(conn.prepare('SELECT count(*) AS n FROM milestones').get()).toEqual({ n: 1 });
  conn.db.close();
});

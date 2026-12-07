import type { SliceId } from '@relay-v3/contract';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { KnowledgeProposals } from '../knowledge/proposals';
import { rpc, testEngine } from './fixture';

const made: { remove: () => void }[] = [];
afterEach(() => made.splice(0).forEach((engine) => engine.remove()));

const SLICE = '00000000-0000-4000-8000-0000000000a1' as SliceId;
const SPARE = '00000000-0000-4000-8000-0000000000a2' as SliceId;
const RUN = '00000000-0000-4000-8000-0000000000b1';

test('roadmap, pipeline.slice and efficiency procedures answer from project.db through the stores that own it', async () => {
  const engine = testEngine();
  made.push(engine);
  const hold = { code: 'owner_requested', message: 'Check the copy' };
  engine.conn.db.exec(`INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'Views', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, hold_kind, hold_reason, spec_markdown, created_at, updated_at)
      VALUES ('${SLICE}', 'm1', 'Chats', 1, 'active', 'owner', '${JSON.stringify(hold)}', '# Chats', 1, 1),
        ('${SPARE}', 'm1', 'Spare', 2, 'planned', NULL, NULL, '', 1, 1);
    INSERT INTO slice_checklist (slice_id, position, text) VALUES ('${SLICE}', 1, 'Read'), ('${SLICE}', 2, 'Write');
    INSERT INTO pipeline_events (slice_id, kind, to_state, at) VALUES ('${SLICE}', 'move', 'queued', 5), ('${SLICE}', 'move', 'active', 6);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${RUN}', '${SLICE}', 'Chats', '{}', 'running', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, runner_kind, model_id, workflow_slug, workflow_kind, outcome,
        cost_usd, active_ms, state, created_at, updated_at, ended_at)
      VALUES ('d1', '${RUN}', 'build', 'agent', 1, 'claude', 'opus', 'feature', 'delivery', 'succeeded', 0.5, 1000, 'done', 10, 20, 20);`);

  expect(await rpc(engine, 'roadmap.item', { target: 'slice', sliceId: SLICE })).toEqual({ title: 'Chats', plan: '# Chats' });
  await rpc(engine, 'roadmap.tick', { sliceId: SLICE, task: 2, done: true });
  expect(await rpc(engine, 'pipeline.slice', { sliceId: SLICE, limit: 1 })).toEqual({
    sliceId: SLICE, state: 'active', holdKind: 'owner', holdReason: hold, workflowSlug: 'feature', currentStep: null,
    steps: [], checks: [], evidence: [], revisions: [], tasksDone: [2], events: [{ at: 6, kind: 'move', detail: 'active' }], more: true,
  });
  const { rows } = await rpc(engine, 'efficiency.stepRankings', { since: 0, until: 100 });
  expect(rows).toMatchObject([{ workflowSlug: 'feature', stepName: 'build', model: 'opus', dispatches: 1, firstPassRate: 1, totalCostUsd: 0.5 }]);
  expect(await rpc(engine, 'efficiency.runMeasures', { runId: RUN as never })).toMatchObject({ activeMs: 1000, costUsd: 0.5 });

  await rpc(engine, 'roadmap.remove', { target: 'slice', sliceId: SPARE });
  await expect(rpc(engine, 'roadmap.item', { target: 'slice', sliceId: SPARE })).rejects.toThrow(`No slice ${SPARE}`);
});

test('knowledge procedures list and read the project\'s packs and its pending proposals', async () => {
  const engine = testEngine();
  made.push(engine);
  const pack = join(engine.dir, 'knowledge', 'engine');
  mkdirSync(pack, { recursive: true });
  writeFileSync(join(pack, 'pack.md'), '---\ntitle: Engine\npaths: [src/**]\n---\nEngine notes.\n');
  writeFileSync(join(pack, 'notes.md'), 'A note.');
  new KnowledgeProposals(engine.conn, () => 7).propose({ id: 'p1', agent: 'Coder', sessionId: null, pack: 'engine', file: 'notes.md', summary: 'More', content: 'More.' });

  expect(await rpc(engine, 'knowledge.list', {})).toEqual({ packs: [{ pack: 'engine', title: 'Engine', standing: 'missing', files: ['pack.md', 'notes.md'] }] });
  expect(await rpc(engine, 'knowledge.read', { pack: 'engine' })).toEqual({ pack: 'engine', text: 'Engine notes.\n\nA note.', links: [] });
  expect(await rpc(engine, 'knowledge.read', { pack: 'engine', file: 'notes.md' })).toEqual({ pack: 'engine', text: 'A note.', links: [] });
  await expect(rpc(engine, 'knowledge.read', { pack: 'engine', file: 'missing.md' })).rejects.toThrow('has no file');
  expect((await rpc(engine, 'knowledge.proposals', {})).proposals).toEqual([{ id: 'p1', pack: 'engine', summary: 'More', at: 7 }]);
});

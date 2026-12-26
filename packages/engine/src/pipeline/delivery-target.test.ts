import { BlobStore } from '@relay-v3/storage';
import { tmpdir } from 'node:os';
import { expect, test } from 'vitest';
import { stepTask } from './adapters';
import { readSliceDelivery } from './delivery-target';
import { addSlice, testProject, workflow } from './fixture';
import type { StepContext } from './runner';

function quickProject(mode: string) {
  const conn = testProject();
  conn.db.exec(`UPDATE project_settings SET delivery_mode = '${mode}' WHERE id = 1`);
  addSlice(conn, 's1');
  addSlice(conn, 'quick');
  conn.prepare("UPDATE slices SET milestone_id = NULL, spec_markdown = 'Stop the header wrapping' WHERE id = 'quick'").run();
  return conn;
}

test.each([
  ['direct', 'direct', 'direct', false],
  ['pull_request', 'pull_request', 'pull_request', false],
  ['milestone_branch', 'milestone_branch', 'pull_request', true],
])('%s delivery: a milestone slice goes %s, a quick task %s', (mode, planned, quick, standsIn) => {
  const conn = quickProject(mode);
  expect(readSliceDelivery(conn, 's1')).toMatchObject({ intent: null, target: { mode: planned }, standsInForBranch: false });
  expect(readSliceDelivery(conn, 'quick')).toMatchObject({ intent: 'Stop the header wrapping', target: { mode: quick }, standsInForBranch: standsIn });
});

test('a quick task is built, repaired and reviewed with no decisions, plan tasks or acceptance checks', () => {
  const conn = quickProject('direct');
  // The built-in briefs are craft advice of their own; only Relay's wording is under test.
  const steps = workflow('feature').steps.map((step) => ({ ...step, brief: undefined }));
  const ask = (name: string): string => stepTask(
    { conn, blobs: new BlobStore(tmpdir()) },
    { sliceId: 'quick', runId: 'none', step: steps.find((step) => step.step_name === name), decisions: [] } as unknown as StepContext,
    name !== 'review',
  );
  for (const name of ['build', 'repair']) {
    expect(ask(name)).toMatch(/Relay commits and checks what you leave\.$/);
    expect(ask(name)).not.toContain('task_done');
  }
  expect(ask('review')).toContain('against the task\'s intent');
  expect(ask('review')).not.toMatch(/decisions|acceptance check/);
});

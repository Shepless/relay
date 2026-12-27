// @vitest-environment jsdom
import type { InboxItem, MilestoneId, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { InboxAttachmentSheet } from './InboxAttachmentSheet';

const SLICE = '11111111-1111-4111-8111-111111111111' as SliceId;
const MILESTONE = '33333333-3333-4333-8333-333333333333' as MilestoneId;
const open = (attachment: NonNullable<InboxItem['attachment']>, releaseId?: string) =>
  renderOnWire(<InboxAttachmentSheet projectId="p1" attachment={attachment} releaseId={releaseId} title="Work" onClose={() => undefined} />);

afterEach(() => {
  unmountPages();
  vi.unstubAllGlobals();
});

test('code opens the build on its changes, or the release or milestone changes', async () => {
  const build = open({ kind: 'code', label: 'View code', sliceId: SLICE });
  await build.show('slice', {
    sliceId: SLICE, state: 'completed', hold: null, holdDetail: null, nextRetryAt: null, workflowSlug: 'feature', currentStep: null,
    steps: [], checks: [], evidence: [], revisions: [], tasksDone: [], events: [], more: false,
  });
  expect(document.querySelector('[role="dialog"] [aria-label="Slice details"] [data-state="on"]')?.textContent).toBe('Changes');
  expect(build.calls('git.diff')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  unmountPages();

  expect(open({ kind: 'code', label: 'View code', milestoneId: MILESTONE }, 'r1').calls('git.diff')).toEqual([{ target: 'release', releaseId: 'r1' }]);
  unmountPages();
  expect(open({ kind: 'code', label: 'View code', milestoneId: MILESTONE }).calls('git.diff')).toEqual([{ target: 'milestone', milestoneId: MILESTONE }]);
});

test('a saved record that cannot be read says why instead of closing silently', async () => {
  const head = vi.fn(() => Promise.resolve(new Response(null, { status: 404 })));
  vi.stubGlobal('fetch', head);
  open({ kind: 'report', label: 'View report', path: 'reports/costs.md' });
  await act(async () => undefined);
  expect(head).toHaveBeenCalledWith('/api/file/p1@records/reports/costs.md', expect.objectContaining({ method: 'HEAD' }));
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('no longer there');
});

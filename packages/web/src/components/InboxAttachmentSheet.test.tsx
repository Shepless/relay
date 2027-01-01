// @vitest-environment jsdom
import type { InboxItem, MilestoneId, SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { useInboxActions } from './inbox-actions';
import { InboxAttachmentSheet } from './InboxAttachmentSheet';
import { InboxRow } from './InboxRow';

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
  expect(document.body.textContent).toContain('This file is no longer there');
  expect(head).toHaveBeenCalledWith('/api/file/p1@records/reports/costs.md', expect.objectContaining({ method: 'HEAD' }));
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('Couldn’t open the attachment');
});

const FILES: Readonly<Record<string, { readonly type: string; readonly body: string }>> = {
  '/api/file/p1@records/designs/inbox.html': { type: 'text/html; charset=utf-8', body: '<html><head></head><body><p>Mock-up</p></body></html>' },
  '/api/file/p1@records/reports/costs.md': { type: 'text/markdown; charset=utf-8', body: 'Costs fell' },
  '/api/file/p1@records/docs/news.md': { type: 'text/markdown; charset=utf-8', body: 'What is new' },
};

function Row({ attachment }: { readonly attachment: NonNullable<InboxItem['attachment']> }) {
  const item: InboxItem = { kind: 'report', entityId: 'a', occurrence: '1', title: 'Weekly', subtitle: 'Lead', occurredAt: 1, readAt: null, attachment,
    priority: 'normal', badge: 'Report ready', canDismiss: true, canSnooze: true, actions: [{ verb: 'open', label: 'Open' }], alertKey: 'highFailedRun',
  };
  return <InboxRow row={{ projectId: 'p1', item }} actions={useInboxActions()} />;
}

test('a card opens its design, report or document in a drawer over the screen, and closing it leaves the card', async () => {
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(new Response(FILES[url]!.body, { headers: { 'content-type': FILES[url]!.type } }))));
  const drawer = () => document.querySelector('[data-slot="sheet-content"]');
  for (const [attachment, shown] of [
    [{ kind: 'design', label: 'View design', path: 'designs/inbox.html' }, () => drawer()?.querySelector('iframe[sandbox="allow-scripts"]')?.getAttribute('srcdoc')],
    [{ kind: 'report', label: 'View report', path: 'reports/costs.md' }, () => drawer()?.textContent],
    [{ kind: 'doc', label: 'View document', path: 'docs/news.md' }, () => drawer()?.textContent],
  ] as const) {
    renderOnWire(<Row attachment={attachment} />);
    await act(async () => Array.from(document.querySelectorAll('button')).find((each) => each.textContent === attachment.label)!.click());
    await vi.waitFor(() => expect(shown()).toContain({ design: 'Mock-up', report: 'Costs fell', doc: 'What is new' }[attachment.kind]));
    await act(async () => drawer()!.querySelector<HTMLElement>('[aria-label="Close"]')!.click());
    expect(drawer()).toBeNull();
    expect(document.querySelector('h4')?.textContent).toBe('Weekly');
    unmountPages();
  }
});

test('a report body failure after a successful metadata read keeps diagnostics collapsed', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { headers: { 'content-type': 'text/markdown' } }))
    .mockRejectedValueOnce(new Error('Body read interrupted')));
  open({ kind: 'report', label: 'View report', path: 'reports/costs.md' });
  await act(async () => undefined);
  expect(document.body.textContent).toContain('Couldn’t read this file');
  expect(document.body.textContent).not.toContain('Body read interrupted');
  act(() => document.querySelector<HTMLButtonElement>('[data-slot="surface-details"] button')!.click());
  expect(document.querySelector('[data-slot="surface-details"] pre')?.textContent).toBe('Body read interrupted');
});

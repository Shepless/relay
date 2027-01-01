// @vitest-environment jsdom
import { act } from 'react';
import type { RunId } from '@relay-v3/contract';
import { ApprovalCard } from './ApprovalCard';
import { ArchitectureReviewCard } from './ArchitectureReviewCard';
import { PlaybookRunCard } from './PlaybookRunCard';
import { afterEach, expect, test, vi } from 'vitest';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { InlineCard } from './InlineCard';
import { Icon } from './relay/Icon';

afterEach(unmountPages);

test('applies destructive header tint when tone is destructive', () => {
  act(() => {
    pageRoot().render(
      <InlineCard icon={<Icon name="octagon-x" />} tone="destructive" badge={<span>Failed</span>}>
        <p>Could not finish the step.</p>
      </InlineCard>,
    );
  });
  const head = document.querySelector<HTMLElement>('[data-slot="card-head"]')!;
  expect(head.dataset['tone']).toBe('destructive');
});

test('failed runs and reviews stay visible outside any collapsed strip, with their diagnostics one click away', () => {
  act(() => pageRoot().render(<>
    <PlaybookRunCard actions={null} openRecord={null} run={{
      runId: '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b' as RunId, workflowSlug: 'investigate',
      title: 'Investigate', objective: 'Check build', initiatedBy: 'owner', state: 'failed', steps: [], error: 'Step failed',
    }} />
    <ArchitectureReviewCard actions={null} review={{
      runId: 'review', label: 'Failed', state: 'failed', checkedAreas: 0, totalAreas: 1,
      checkedFiles: 0, totalFiles: 1, startedAt: 0, endedAt: 1, error: 'Review failed',
    }} />
  </>));
  const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-slot="owner-surface"]'));
  expect(cards).toHaveLength(2);
  for (const [index, card] of cards.entries()) {
    expect(card.closest('details')).toBeNull();
    expect(card.getAttribute('role')).toBe('alert');
    expect(card.querySelector('svg.lucide-octagon-x')).not.toBeNull();
    act(() => card.querySelector<HTMLElement>('[data-slot="surface-details"] button')!.click());
    expect(card.textContent).toContain(index === 0 ? 'Step failed' : 'Review failed');
  }
});

test.each([
  ['Remove — failed: Slice is queued', false],
  ['Action unconfirmed. Check the current state.', false],
  ['Dismissed', true],
] as const)('approval visibility for %s', (resolved, skipped) => {
  act(() => pageRoot().render(
    <ApprovalCard questions={[{ key: 'remove', title: 'Remove slice?', questionKind: 'approval', options: [{ label: 'Remove', description: '' }] }]}
      open={false} skipped={skipped} resolved={resolved} onResolved={vi.fn()} answer={vi.fn()} upload={vi.fn()} />,
  ));
  const card = document.querySelector('details')!;
  expect(card.open).toBe(!skipped);
  expect(card.querySelector(skipped ? 'summary svg.lucide-clock' : 'summary svg.lucide-octagon-x')).not.toBeNull();
});

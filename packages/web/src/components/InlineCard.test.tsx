// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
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
  expect(head.className).toContain('bg-destructive/10');
  expect(head.className).toContain('border-destructive/25');
});

test('failed settled strips stay expanded with destructive styling and alert icon instead of a muted clock', () => {
  act(() => {
    pageRoot().render(
      <InlineCard label="Failed" summary="Build step stopped" success={false} failed>
        <p>Tests could not run.</p>
      </InlineCard>,
    );
  });
  const card = document.querySelector<HTMLDetailsElement>('[data-slot="card"]')!;
  expect(card.open).toBe(true);
  expect(card.dataset['failed']).toBe('true');
  expect(card.className).toContain('border-destructive/35');
  const summary = card.querySelector('summary')!;
  expect(summary.className).toContain('bg-destructive/10');
  expect(summary.className).toContain('text-destructive');
  expect(summary.querySelector('svg.lucide-octagon-x')).not.toBeNull();
  expect(summary.querySelector('svg.lucide-clock')).toBeNull();
  expect(card.querySelector('[data-slot="settled"]')?.textContent).toContain('Tests could not run.');
});

test('non-failed unsettled strips stay collapsed with the muted clock icon', () => {
  act(() => {
    pageRoot().render(
      <InlineCard label="Skipped" summary="No action taken" success={false}>
        <p>Moved on.</p>
      </InlineCard>,
    );
  });
  const card = document.querySelector<HTMLDetailsElement>('[data-slot="card"]')!;
  expect(card.open).toBe(false);
  expect(card.dataset['failed']).toBeUndefined();
  expect(card.querySelector('summary svg.lucide-clock')).not.toBeNull();
});

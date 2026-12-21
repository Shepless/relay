import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { StepNode } from '../StepTrack';
import { StatusBadge, StatusIcon } from './Status';

test('StatusIcon(building, animate=false) and StatusBadge(building) render circle-play instead of loader-circle', () => {
  const staticIcon = renderToStaticMarkup(<StatusIcon tone="building" animate={false} />);
  expect(staticIcon).toContain('lucide-circle-play');
  expect(staticIcon).not.toContain('lucide-loader-circle');
  expect(staticIcon).not.toContain('animate-spin');

  const badge = renderToStaticMarkup(<StatusBadge tone="building">In flight</StatusBadge>);
  expect(badge).toContain('lucide-circle-play');
  expect(badge).not.toContain('lucide-loader-circle');
});

test('StatusIcon(building, animate=true) hides Spinner and reveals circle-play under reduced motion', () => {
  const animated = renderToStaticMarkup(<StatusIcon tone="building" animate />);
  expect(animated).toContain('lucide-loader-circle');
  expect(animated).toContain('motion-safe:animate-spin');
  expect(animated).toContain('motion-reduce:hidden');
  expect(animated).toContain('lucide-circle-play');
  expect(animated).toContain('hidden motion-reduce:block');
});

test('StepNode(active) scopes the spinning border ring to motion-safe and swaps to circle-play under reduced motion', () => {
  const active = renderToStaticMarkup(<StepNode state="active" label="Running" />);
  expect(active).toContain('motion-safe:border-2');
  expect(active).toContain('motion-safe:border-t-foreground');
  expect(active).toContain('motion-safe:animate-spin');
  expect(active).toContain('motion-reduce:text-foreground');
  expect(active).toContain('lucide-circle-play');
  expect(active).toContain('hidden motion-reduce:block');
});

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { formatEffortName, formatModelName, ModelBadge, StepRunner, swapOf } from './StepRunner';

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.useRealTimers();
});

const html = (stepType: string | undefined) =>
  renderToStaticMarkup(<StepRunner stepType={stepType} model="claude-opus-4" runner="claude" effort="High" />);

test.each([
  ['gemini-helium', 'Gemini Helium'],
  ['opus', 'Opus'],
  ['claude-opus-4-6', 'Claude Opus 4.6'],
  ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5'],
  ['gpt-5.4', 'GPT-5.4'],
  ['gpt-6.3-astra', 'GPT-6.3 Astra'],
  ['o4-mini', 'O4 Mini'],
  ['Gemini Helium', 'Gemini Helium'],
  ['Claude Opus 4.6', 'Claude Opus 4.6'],
  ['GPT-6.3 Astra', 'GPT-6.3 Astra'],
  ['  ', ''],
] as const)('formatModelName(%s) -> %s', (input, expected) => {
  expect(formatModelName(input)).toBe(expected);
});

test.each([
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
  ['xhigh', 'XHigh'],
  ['Xhigh', 'XHigh'],
  ['max', 'Max'],
  ['High', 'High'],
  ['Extra high', 'Extra high'],
  ['extra-high', 'Extra high'],
] as const)('formatEffortName(%s) -> %s', (input, expected) => {
  expect(formatEffortName(input)).toBe(expected);
});

test('ModelBadge displays brand icon, formatted model and effort, and raw slug tooltip', () => {
  const out = renderToStaticMarkup(<ModelBadge model="gemini-helium" runner="agy" effort="xhigh" />);
  expect(out).toContain('data-provider-logo="agy"');
  expect(out).toContain('title="gemini-helium"');
  expect(out).toContain('>Gemini Helium<');
  expect(out).toContain(' · XHigh');
});

test.each([
  ['opus', 'claude'],
  ['sonnet', 'claude'],
  ['haiku', 'claude'],
  ['fable', 'claude'],
  ['claude-opus-4-6', 'claude'],
  ['Claude Opus 4.6', 'claude'],
  ['gpt-5.4', 'codex'],
  ['o1', 'codex'],
  ['o3', 'codex'],
  ['o4-mini', 'codex'],
  ['codex-mini-latest', 'codex'],
  ['gemini-helium', 'agy'],
  ['agy', 'agy'],
  ['antigravity', 'agy'],
] as const)('%s wears the %s logo with no runner', (model, brand) => {
  expect(renderToStaticMarkup(<ModelBadge model={model} />)).toContain(`data-provider-logo="${brand}"`);
});

test.each([
  ['opus', 'agy', 'claude'],
  ['o4-mini', 'codex', 'codex'],
  ['gemini-helium', 'agy', 'agy'],
  ['house-model', 'claude-work', 'claude'],
] as const)('%s on %s wears the %s logo: the model family first, else the runner', (model, runner, brand) => {
  expect(renderToStaticMarkup(<ModelBadge model={model} runner={runner} />)).toContain(`data-provider-logo="${brand}"`);
});

test.each(['command', 'merge'])('a %s step shows the Relay mark and "Run by Relay", never the previous model', (type) => {
  const out = html(type);
  expect(out).toContain('Run by </span>Relay');
  expect(out).toContain('aria-hidden');
  expect(out).not.toContain('claude-opus-4');
  expect(out).not.toContain('Claude Opus 4');
  expect(out).not.toContain('High');
});

test.each(['agent', 'review', 'repair', 'gate', undefined])('a %s step keeps the formatted model badge and raw title', (type) => {
  const out = html(type);
  expect(out).toContain('title="claude-opus-4"');
  expect(out).toContain('>Claude Opus 4<');
  expect(out).toContain(' · High');
  expect(out).not.toContain('Run by');
});

test('a gate with no model shows nothing', () => {
  expect(renderToStaticMarkup(<StepRunner stepType="gate" model={undefined} runner={undefined} />)).toBe('');
});

test('swapOf returns none on mount and identical keys, swap only when identity changes', () => {
  expect(swapOf(undefined, 'relay')).toBe('none');
  expect(swapOf('relay', 'relay')).toBe('none');
  expect(swapOf('model:a:codex:High', 'model:a:codex:High')).toBe('none');
  expect(swapOf('model:a:codex:High', 'relay')).toBe('swap');
  expect(swapOf('model:a:codex:High', 'model:a:codex:Medium')).toBe('swap');
});

test('StepRunner stays static on mount and Relay→Relay, caps rapid A→B→C swaps at 2 badges with inert/aria-hidden exit, and cleans up after 300ms', () => {
  vi.useFakeTimers();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  roots.push(root);
  const draw = (stepType: string | undefined, model?: string, runner?: string, effort?: string) =>
    act(() => root.render(<StepRunner stepType={stepType} model={model} runner={runner} effort={effort} className="ml-auto flex min-w-0 items-center gap-1" />));

  // Initial mount is static.
  draw('agent', 'gpt-6.3-astra', 'codex', 'high');
  expect(container.querySelectorAll('.runner-dock-in, .runner-dock-out')).toHaveLength(0);
  expect(container.firstElementChild?.className).toContain('grid');
  expect(container.firstElementChild?.className).toContain('overflow-hidden');
  expect(container.firstElementChild?.className).toContain('ml-auto');

  // Rapid A -> B -> C keeps at most 2 badges (B exiting, C entering; A replaced).
  draw('command');
  draw('agent', 'gemini-4-neon', 'agy', 'medium');
  const slot = container.firstElementChild!;
  expect(slot.children).toHaveLength(2);
  const exiting = slot.querySelector<HTMLElement>('.runner-dock-out')!;
  const entering = slot.querySelector<HTMLElement>('.runner-dock-in')!;
  expect(exiting.getAttribute('aria-hidden')).toBe('true');
  expect(exiting.hasAttribute('inert')).toBe(true);
  expect(exiting.textContent).toContain('Relay');
  expect(entering.textContent).toContain('Gemini 4 Neon');
  expect(entering.textContent).toContain(' · Medium');

  // Fallback timer clears exiting badge and entering animation class.
  act(() => { vi.advanceTimersByTime(300); });
  expect(slot.children).toHaveLength(1);
  expect(container.querySelectorAll('.runner-dock-in, .runner-dock-out')).toHaveLength(0);

  // Relay command -> merge keeps the same identity and stays static.
  draw('command');
  act(() => { vi.advanceTimersByTime(300); });
  draw('merge');
  expect(container.querySelectorAll('.runner-dock-in, .runner-dock-out')).toHaveLength(0);

  // Model -> empty slides out and unmounts cleanly back to empty.
  draw('agent', 'claude-opus-4', 'claude', 'high');
  act(() => { vi.advanceTimersByTime(300); });
  draw('gate');
  expect(container.querySelector('.runner-dock-out')).not.toBeNull();
  act(() => { vi.advanceTimersByTime(300); });
  expect(container.innerHTML).toBe('');
});

// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../ui/tooltip';
import { ModelPicker, STANDARD_EFFORTS, type LeadRoute, type Provider } from './ModelPicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const models = (...labels: string[]) => labels.map((label) => ({ id: label.toLowerCase().replace(/ /g, '-'), label }));
const provider = (runner: string, label: string, names: string[], extra: Partial<Provider> = {}): Provider => ({
  runner, label, providerKey: runner, models: models(...names), reading: false, usedPercent: null, efforts: STANDARD_EFFORTS, ...extra,
});
const PROVIDERS: readonly Provider[] = [
  provider('claude', 'Claude Max', ['Opus', 'Sonnet', 'Haiku', 'Opus Plan', 'Sonnet Long', 'Haiku Fast'], { usedPercent: 42 }),
  provider('codex', 'ChatGPT Pro', ['GPT-5.5'], { efforts: [{ id: 'low', label: 'Low' }, { id: 'xhigh', label: 'Extra high' }] }),
  provider('work', 'OpenCode Work', []),
  provider('gemini', 'Antigravity', ['Gemini Pro'], { providerKey: 'agy' }),
  provider('claude-tool', 'My Claude-ish Tool', ['Tool Model'], { providerKey: 'acp' }),
];

/** The picker over a route it keeps, as the screen does: `routes` is every route it committed, `opened` every open or close. */
function renderPicker(start: LeadRoute = { runner: 'claude', model: 'opus', effort: 'medium' }) {
  const routes: LeadRoute[] = [];
  const opened: boolean[] = [];
  function Host() {
    const [route, setRoute] = useState(start);
    const change = (next: LeadRoute) => (routes.push(next), setRoute(next));
    return <ModelPicker providers={PROVIDERS} route={route} staged={false} onChange={change} onOpenChange={(open) => opened.push(open)} />;
  }
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() =>
    root.render(
      <TooltipProvider>
        <Host />
      </TooltipProvider>,
    ),
  );
  act(() => trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  return { root, routes, opened };
}

const trigger = () => document.querySelector<HTMLButtonElement>('button[aria-label="Model and effort"]') as HTMLButtonElement;
const menu = () => document.querySelector<HTMLElement>('[role="menu"]') as HTMLElement;
const rows = () => Array.from(menu().querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
const rowLabels = () => rows().map((row) => row.textContent);
const logos = (scope: ParentNode) => Array.from(scope.querySelectorAll('[data-provider-logo]')).map((logo) => logo.getAttribute('data-provider-logo'));
const railTab = (label: string) => menu().querySelector<HTMLButtonElement>(`[aria-label="Providers"] button[aria-label="${label}"]`) as HTMLButtonElement;
const textButton = (text: string) => Array.from(menu().querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent === text);
const search = () => menu().querySelector<HTMLInputElement>('input[aria-label="Search models"]') as HTMLInputElement;
const typeSearch = (text: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search(), text);
    search().dispatchEvent(new Event('input', { bubbles: true }));
  });

afterEach(() => {
  document.body.innerHTML = '';
});

test('each provider wears its providerKey’s logo, not its id’s, in the trigger pill, the rail and its model rows', () => {
  const picker = renderPicker();
  expect(logos(trigger())).toEqual(['claude']);
  expect(logos(menu().querySelector('[aria-label="Providers"]') as HTMLElement)).toEqual(['claude', 'codex', 'acp', 'agy', 'acp']);
  expect(logos(rows()[0] as HTMLElement)).toEqual(['claude']);
  act(() => railTab('Antigravity').click());
  expect(logos(rows()[0] as HTMLElement)).toEqual(['agy']);
  expect(trigger().textContent).toBe('Opus·medium'); // the logo adds no words to what the pill reads
  act(() => picker.root.unmount());
  const unchosen = renderPicker({ runner: '', model: '', effort: 'medium' });
  expect(logos(trigger())).toEqual([]); // "Choose a model" wears no logo before a provider is picked
  act(() => unchosen.root.unmount());
});

test('the popover opens on the route’s provider alone, with no All tab, a folded list, a reasoning column without the model’s name and that provider’s quota', () => {
  const picker = renderPicker({ runner: 'codex', model: 'gpt-5.5', effort: 'low' });
  expect(railTab('All providers')).toBeNull();
  expect(railTab('ChatGPT Pro').getAttribute('aria-pressed')).toBe('true');
  expect(rowLabels()).toEqual(['GPT-5.5']);
  expect(rows().map((row) => row.getAttribute('aria-checked'))).toEqual(['true']);
  expect(menu().querySelector('[role="meter"]')).toBeNull(); // ChatGPT Pro's quota is not known; Claude Max's is not shown
  const reasoning = menu().querySelector('[role="radiogroup"][aria-label="Effort"]')?.parentElement as HTMLElement;
  expect(reasoning.firstElementChild?.textContent).toBe('Reasoning');
  expect(reasoning.textContent).not.toContain('GPT-5.5');

  // six Claude models fold to five until Show more, under Claude's own quota; a provider with none says why
  act(() => railTab('Claude Max').click());
  expect(rowLabels()).toEqual(['Opus', 'Sonnet', 'Haiku', 'Opus Plan', 'Sonnet Long']);
  act(() => textButton('Show more')?.click());
  expect(rowLabels()).toContain('Haiku Fast');
  act(() => textButton('Show less')?.click());
  expect(rowLabels()).not.toContain('Haiku Fast');
  expect(Array.from(menu().querySelectorAll('[role="meter"]')).map((meter) => meter.getAttribute('aria-label'))).toEqual(['Claude Max quota used']);
  act(() => railTab('OpenCode Work').click());
  expect(menu().textContent).toContain('No models found: open the menu again to retry');
  act(() => picker.root.unmount());
});

test('search filters the active provider’s rows without hover or typing taking focus from the box, and a model or effort pick commits a whole route', () => {
  const picker = renderPicker();
  expect(picker.opened).toEqual([true]);
  act(() => search().focus());
  vi.useFakeTimers(); // the menu's type-to-jump and pointer focus move focus on a timer
  act(() => void search().dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true })));
  act(() => void rows()[1]?.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' })));
  act(() => vi.runAllTimers());
  vi.useRealTimers();
  expect(document.activeElement).toBe(search());
  typeSearch('son');
  expect(rowLabels()).toEqual(['Sonnet', 'Sonnet Long']);
  expect(document.activeElement).toBe(search());
  typeSearch('gpt'); // another provider's model is found on its own tab, not here
  expect(menu().textContent).toContain('No models match');
  typeSearch('');

  act(() => railTab('ChatGPT Pro').click());
  expect(railTab('ChatGPT Pro').getAttribute('aria-pressed')).toBe('true');
  expect(rowLabels()).toEqual(['GPT-5.5']);
  // medium is not one ChatGPT Pro offers, so the move lands on its first effort with the model, in one route
  act(() => rows()[0]?.click());
  expect(picker.routes).toEqual([{ runner: 'codex', model: 'gpt-5.5', effort: 'low' }]);
  act(() => Array.from(menu().querySelectorAll<HTMLElement>('[role="radio"]')).find((radio) => radio.textContent === 'Extra high')?.click());
  expect(picker.routes.at(-1)).toEqual({ runner: 'codex', model: 'gpt-5.5', effort: 'xhigh' });
  expect(trigger().textContent).toBe('GPT-5.5·Extra high');
  act(() => picker.root.unmount());
});

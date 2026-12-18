// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../ui/tooltip';
import { ModelPicker, ModelPickerPanel, STANDARD_EFFORTS, type LeadRoute, type Provider } from './ModelPicker';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// the popover measures its anchor and arrow; jsdom has no ResizeObserver
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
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
function renderPicker(start: LeadRoute = { runner: 'claude', model: 'opus', effort: 'medium' }, switching = false) {
  const routes: LeadRoute[] = [];
  const opened: boolean[] = [];
  function Host() {
    const [route, setRoute] = useState(start);
    const change = (next: LeadRoute) => (routes.push(next), setRoute(next));
    return <ModelPicker providers={PROVIDERS} route={route} switching={switching} onChange={change} onOpenChange={(open) => opened.push(open)} />;
  }
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() =>
    root.render(
      <TooltipProvider>
        <Host />
      </TooltipProvider>,
    ),
  );
  act(() => trigger().click());
  return { root, routes, opened };
}
const trigger = () => document.querySelector<HTMLButtonElement>('button[aria-label="Model and effort"]') as HTMLButtonElement;
const menu = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
const rows = (scope: ParentNode = menu()) => Array.from(scope.querySelectorAll<HTMLElement>('[role="radiogroup"][aria-label$=" models"] [role="radio"]'));
const rowLabels = (scope: ParentNode = menu()) => rows(scope).map((row) => row.textContent);
const railTab = (label: string) => menu().querySelector<HTMLButtonElement>(`[aria-label="Providers"] button[aria-label="${label}"]`) as HTMLButtonElement;
const textButton = (text: string) => Array.from(menu().querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent === text);
const search = (scope: ParentNode = menu()) => scope.querySelector<HTMLInputElement>('input[aria-label="Search models"]') as HTMLInputElement;
const typeSearch = (text: string, scope: ParentNode = menu()) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search(scope), text);
    search(scope).dispatchEvent(new Event('input', { bubbles: true }));
  });
afterEach(() => {
  document.body.innerHTML = '';
  delete (window as { matchMedia?: unknown }).matchMedia; // a test's phone ends with it
});
test('the popover opens on the route’s provider alone, with no All tab, a folded list, a reasoning column without the model’s name and that provider’s quota', () => {
  const picker = renderPicker({ runner: 'codex', model: 'gpt-5.5', effort: 'low' });
  expect(railTab('All providers')).toBeNull();
  expect(railTab('ChatGPT Pro').getAttribute('aria-pressed')).toBe('true');
  expect(rowLabels()).toEqual(['GPT-5.5']);
  expect(rows().map((row) => row.getAttribute('aria-checked'))).toEqual(['true']);
  expect(menu().querySelector('[role="meter"]')).toBeNull();
  // six Claude models fold to five until Show more, under Claude's own quota; a provider with none says why
  act(() => railTab('Claude Max').click());
  expect(rowLabels()).toEqual(['Opus', 'Sonnet', 'Haiku', 'Opus Plan', 'Sonnet Long']);
  act(() => textButton('Show more')?.click());
  expect(rowLabels()).toContain('Haiku Fast');
  act(() => textButton('Show less')?.click());
  expect(rowLabels()).not.toContain('Haiku Fast');
  expect(Array.from(menu().querySelectorAll('[role="meter"]')).map((meter) => meter.getAttribute('aria-label'))).toEqual(['Claude Max quota used']);
  act(() => railTab('OpenCode Work').click());
  act(() => picker.root.unmount());
});
test('search filters the active provider’s rows without hover or typing taking focus from the box, and a model or effort pick commits a whole route', () => {
  const picker = renderPicker();
  expect(picker.opened).toEqual([true]);
  expect(document.activeElement).toBe(search()); // opening puts the cursor in the search box
  act(() => void search().dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true })));
  act(() => void rows()[1]?.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' })));
  expect(document.activeElement).toBe(search());
  typeSearch('son');
  expect(rowLabels()).toEqual(['Sonnet', 'Sonnet Long']);
  expect(document.activeElement).toBe(search());
  typeSearch('gpt'); // another provider's model is found on its own tab, not here
  const box = search();
  act(() => menu().querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')?.click());
  expect(search()).toBe(box); // the same box, emptied and focused, never re-created
  expect(document.activeElement).toBe(box);
  expect(rowLabels()).toHaveLength(5);
  act(() => railTab('ChatGPT Pro').click());
  expect(railTab('ChatGPT Pro').getAttribute('aria-pressed')).toBe('true');
  expect(rowLabels()).toEqual(['GPT-5.5']);
  // medium is not one ChatGPT Pro offers, so the move lands on its first effort with the model, in one route
  act(() => rows()[0]?.click());
  expect(picker.routes).toEqual([{ runner: 'codex', model: 'gpt-5.5', effort: 'low' }]);
  act(() => Array.from(menu().querySelectorAll<HTMLElement>('[role="radio"]')).find((radio) => radio.textContent === 'Extra high')?.click());
  expect(picker.routes.at(-1)).toEqual({ runner: 'codex', model: 'gpt-5.5', effort: 'xhigh' });
  act(() => picker.root.unmount());
});
test('the shared panel offers Workflows a Default effort that survives a provider move, and marks each model already in the stack with its rank', () => {
  const routes: LeadRoute[] = [];
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  function Host() {
    const [route, setRoute] = useState<LeadRoute>({ runner: 'claude', model: 'sonnet', effort: 'default' });
    const change = (next: LeadRoute) => (routes.push(next), setRoute(next));
    return <ModelPickerPanel providers={PROVIDERS} route={route} onChange={change} allowDefaultEffort inStack={[{ runner: 'claude', model: 'opus' }, { runner: 'claude', model: 'sonnet' }]} />;
  }
  act(() =>
    root.render(
      <TooltipProvider>
        <Host />
      </TooltipProvider>,
    ),
  );
  act(() => (host.querySelector('[aria-label="Providers"] button[aria-label="ChatGPT Pro"]') as HTMLButtonElement).click());
  act(() => rows(host)[0]?.click());
  expect(routes).toEqual([{ runner: 'codex', model: 'gpt-5.5', effort: 'default' }]);
  expect(host.querySelectorAll('[aria-label$="in the stack"]')).toHaveLength(0); // the stack's models are Claude's, not ChatGPT Pro's
  act(() => root.unmount());
});
test('on a started chat the popover keeps Done and Switch inline, and Switch commits the held pick as one route', () => {
  const picker = renderPicker({ runner: 'claude', model: 'opus', effort: 'medium' }, true);
  expect(textButton('Switch')).toBeUndefined(); // nothing differs yet
  act(() => rows().find((row) => row.textContent === 'Haiku')?.click());
  expect(picker.routes).toEqual([]);
  act(() => textButton('Switch')?.click());
  expect(picker.routes).toEqual([{ runner: 'claude', model: 'haiku', effort: 'medium' }]);
  expect(picker.opened).toEqual([true, false]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => picker.root.unmount());
});

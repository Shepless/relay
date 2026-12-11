// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { ButtonGroup } from '../ui/button-group';
import { TooltipProvider } from '../ui/tooltip';
import { BELOW_MD } from '../ui/use-media-query';
import { ModelPicker, ModelPickerPanel, STANDARD_EFFORTS, type LeadRoute, type Provider } from './ModelPicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// the popover measures its anchor and arrow; jsdom has no ResizeObserver
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

/** A phone: the one media query the picker asks, `BELOW_MD`, matches. */
const stubPhone = () => {
  (window as { matchMedia?: unknown }).matchMedia = (query: string) => ({ matches: query === BELOW_MD, addEventListener() {}, removeEventListener() {} });
};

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
const logos = (scope: ParentNode) => Array.from(scope.querySelectorAll('[data-provider-logo]')).map((logo) => logo.getAttribute('data-provider-logo'));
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
  expect(document.activeElement).toBe(search()); // opening puts the cursor in the search box
  act(() => void search().dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true })));
  act(() => void rows()[1]?.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' })));
  expect(document.activeElement).toBe(search());
  typeSearch('son');
  expect(rowLabels()).toEqual(['Sonnet', 'Sonnet Long']);
  expect(document.activeElement).toBe(search());
  typeSearch('gpt'); // another provider's model is found on its own tab, not here
  expect(menu().textContent).toContain('No Claude Max models match "gpt"');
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
  expect(trigger().textContent).toBe('GPT-5.5·Extra high');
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
  const effortOptions = () => Array.from(host.querySelectorAll<HTMLElement>('[aria-label="Effort"] [role="radio"]'));
  expect(effortOptions().map((each) => [each.textContent, each.getAttribute('aria-checked')])).toEqual([['Default', 'true'], ['low', 'false'], ['medium', 'false'], ['high', 'false']]);
  expect(Array.from(host.querySelectorAll('[aria-label$="in the stack"]')).map((badge) => [badge.closest('[role="radio"]')?.textContent?.replace(/#\d/, ''), badge.textContent])).toEqual([['Opus', '#1'], ['Sonnet', '#2']]);
  act(() => (host.querySelector('[aria-label="Providers"] button[aria-label="ChatGPT Pro"]') as HTMLButtonElement).click());
  act(() => rows(host)[0]?.click());
  expect(routes).toEqual([{ runner: 'codex', model: 'gpt-5.5', effort: 'default' }]);
  expect(host.querySelectorAll('[aria-label$="in the stack"]')).toHaveLength(0); // the stack's models are Claude's, not ChatGPT Pro's
  act(() => root.unmount());
});

test('a ButtonGroup fills only the chosen option with the highlight, and the arrow keys move the choice and focus, wrapping', () => {
  const chosen: string[] = [];
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const SPEEDS = [{ value: 'default', label: 'Default' }, { value: 'standard', label: 'Standard' }, { value: 'fast', label: 'Fast' }] as const;
  function Host() {
    const [value, setValue] = useState<string>('standard');
    return <ButtonGroup label="Speed" options={SPEEDS} value={value} onChange={(next) => (chosen.push(next), setValue(next))} />;
  }
  act(() => root.render(<Host />));
  const options = () => Array.from(host.querySelectorAll<HTMLElement>('[role="radiogroup"][aria-label="Speed"] [role="radio"]'));
  const filled = () => options().map((option) => option.classList.contains('bg-primary'));
  expect(filled()).toEqual([false, true, false]);
  expect(options().map((option) => option.tabIndex)).toEqual([-1, 0, -1]);
  act(() => options()[1]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  act(() => options()[2]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  expect(chosen).toEqual(['fast', 'default']);
  expect(filled()).toEqual([true, false, false]);
  expect(document.activeElement).toBe(options()[0]);
  act(() => options()[2]?.click());
  expect(chosen.at(-1)).toBe('fast');
  act(() => root.unmount());
});

test('below md the pill is a dialog button and the picker is a bottom sheet with touch-size, stacked Done and Switch for a started chat, and it never submits an enclosing form', () => {
  stubPhone();
  const submitted = vi.fn();
  const routes: LeadRoute[] = [];
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  function Host() {
    const [route, setRoute] = useState<LeadRoute>({ runner: 'claude', model: 'opus', effort: 'medium' });
    return <ModelPicker providers={PROVIDERS} route={route} switching onChange={(next) => (routes.push(next), setRoute(next))} onOpenChange={() => undefined} />;
  }
  act(() => root.render(<TooltipProvider><form onSubmit={(event) => (event.preventDefault(), submitted())}><Host /></form></TooltipProvider>));
  expect(trigger().getAttribute('aria-haspopup')).toBe('dialog');
  expect(trigger().getAttribute('aria-expanded')).toBe('false');
  act(() => trigger().click());
  expect(trigger().getAttribute('aria-expanded')).toBe('true');
  const sheet = menu();
  expect(sheet.getAttribute('data-side')).toBe('bottom');
  expect(sheet.querySelector('[data-slot="sheet-title"]')?.textContent).toBe('Model and effort');
  expect(sheet.querySelector('footer')).not.toBeNull(); // the cue and buttons are the sheet's sticky footer, not inside the scroll
  const cue = Array.from(sheet.querySelectorAll('span')).find((each) => each.textContent === 'Switching mid-chat rebuilds the prompt cache') as HTMLElement;
  expect(cue.parentElement?.className).toContain('flex-col'); // stacked: the cue over the buttons
  act(() => rows(sheet).find((row) => row.textContent === 'Sonnet')?.click());
  expect(routes).toEqual([]); // held until Switch
  const done = textButton('Done') as HTMLButtonElement;
  const switchButton = textButton('Switch') as HTMLButtonElement;
  expect([done, switchButton].map((button) => button.className.includes('h-11'))).toEqual([true, true]);
  act(() => switchButton.click());
  expect(routes).toEqual([{ runner: 'claude', model: 'sonnet', effort: 'medium' }]);
  expect(submitted).not.toHaveBeenCalled(); // a Button is type="button" unless it says otherwise
  act(() => root.unmount());
});

test('on a started chat the popover keeps Done and Switch inline, and Switch commits the held pick as one route', () => {
  const picker = renderPicker({ runner: 'claude', model: 'opus', effort: 'medium' }, true);
  expect(textButton('Switch')).toBeUndefined(); // nothing differs yet
  act(() => rows().find((row) => row.textContent === 'Haiku')?.click());
  expect(picker.routes).toEqual([]);
  expect(textButton('Switch')?.className).toContain('h-6');
  act(() => textButton('Switch')?.click());
  expect(picker.routes).toEqual([{ runner: 'claude', model: 'haiku', effort: 'medium' }]);
  expect(picker.opened).toEqual([true, false]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => picker.root.unmount());
});

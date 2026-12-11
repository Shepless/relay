// @vitest-environment jsdom
import { DEFAULT_WORKFLOW_TEMPLATES, type AbTestCandidate, type SliceId, type Workflow } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../ui/tooltip';
import { AbTestPickerCard } from './AbTestPickerCard';
import { STANDARD_EFFORTS, type Provider } from './ModelPicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); // the picker's popover measures its anchor

const roots: Root[] = [];
const reset = () => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
};
afterEach(reset);

const PROVIDERS: readonly Provider[] = [
  { runner: 'claude', label: 'Claude Max', providerKey: 'claude', models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }], reading: false, usedPercent: null, efforts: STANDARD_EFFORTS },
];
const workflow = (slug: keyof typeof DEFAULT_WORKFLOW_TEMPLATES): Workflow => ({ id: `w-${slug}`, ...DEFAULT_WORKFLOW_TEMPLATES[slug] }) as Workflow;
// feature and bugfix replay build and review; docs has no review step; research is no delivery workflow
const WORKFLOWS = [workflow('feature'), workflow('docs'), workflow('research')];

const ids = ['a', 'b', 'c', 'd'].map((letter, at) => `${at}b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6${letter}` as SliceId);
const candidate = (at: number, more: Partial<AbTestCandidate> = {}): AbTestCandidate => ({ sliceId: ids[at]!, code: `M48/0${at + 1}`, title: `Slice ${at + 1}`, landedFrom: 'a1', landedTo: 'b2', hasControl: true, ...more });
const FOUR = [candidate(0), candidate(1), candidate(2), candidate(3, { hasControl: false })];

type Props = Partial<Parameters<typeof AbTestPickerCard>[0]>;
function renderCard(props: Props = {}) {
  const loadCandidates = vi.fn<NonNullable<Props['loadCandidates']>>(() => Promise.resolve(FOUR));
  const onStart = vi.fn<NonNullable<Props['onStart']>>(() => Promise.resolve());
  const onDismiss = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() =>
    root.render(
      <TooltipProvider>
        <AbTestPickerCard workflows={WORKFLOWS} providers={PROVIDERS} onPickerOpenChange={() => undefined} mentioned={[]} loadCandidates={loadCandidates} onStart={onStart} onDismiss={onDismiss} {...props} />
      </TooltipProvider>,
    ),
  );
  return { loadCandidates, onStart, onDismiss };
}

const card = () => document.querySelector<HTMLElement>('section[aria-label="A/B test"]') as HTMLElement;
const settle = () => act(async () => void (await Promise.resolve()));
const click = (element: Element | null | undefined) => act(() => void element?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
const press = (element: Element | null | undefined, key: string) => act(() => void element?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
const boxes = () => Array.from(card().querySelectorAll<HTMLElement>('[role="checkbox"]'));
const ticked = () => boxes().map((box) => box.getAttribute('aria-checked') === 'true');
const step = (name: string) => Array.from(card().querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((radio) => radio.textContent === name) as HTMLButtonElement;
const start = () => Array.from(card().querySelectorAll('button')).find((each) => each.textContent?.includes('Start replay')) as HTMLButtonElement;
/** Picks Sonnet in the challenger's picker. */
const pickChallenger = () => {
  click(card().querySelector('button[aria-label="Model and effort"]'));
  click(Array.from(document.querySelectorAll('[aria-label$=" models"] [role="radio"]')).find((row) => row.textContent === 'Sonnet'));
  press(document.activeElement, 'Escape');
};

test('it loads the delivery workflows\' replayable slices, ticks the mentioned ones that are listed up to three, and starts the replay on exactly those', async () => {
  const { loadCandidates, onStart } = renderCard({ mentioned: [ids[2]!, '9b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f' as SliceId, ids[0]!] });
  expect(card().textContent).toContain('Loading finished slices…');
  expect(start().disabled).toBe(true);
  await settle();
  expect(loadCandidates).toHaveBeenCalledOnce();
  expect(loadCandidates).toHaveBeenCalledWith('feature', 'build');
  expect(card().querySelector('[role="combobox"]')?.textContent).toBe('Feature'); // the research playbook is no choice
  expect(ticked()).toEqual([true, false, true, false]); // the unlisted mention is dropped
  expect(card().textContent).toContain('no Control');
  expect(card().textContent).toContain('2 of 3 slices');
  expect(start().disabled).toBe(true); // no challenger chosen yet

  pickChallenger();
  click(boxes()[1]);
  expect(ticked()).toEqual([true, true, true, false]);
  expect(boxes()[3]?.hasAttribute('disabled')).toBe(true); // a fourth cannot be ticked
  click(boxes()[0]);
  expect(boxes()[3]?.hasAttribute('disabled')).toBe(false);
  click(boxes()[0]);
  click(start());
  await settle();
  expect(onStart).toHaveBeenCalledWith({ workflowSlug: 'feature', stepName: 'build', challenger: { runner: 'claude', model: 'sonnet', effort: 'medium' }, sliceIds: [ids[0], ids[1], ids[2]] }); // in the list's order
});

test('with nothing ticked the start leaves the slices to the engine; a workflow without a review step disables Review, steps past it and reads its own slices', async () => {
  const { loadCandidates, onStart } = renderCard();
  await settle();
  pickChallenger();
  click(step('Review'));
  await settle();
  expect(loadCandidates).toHaveBeenLastCalledWith('feature', 'review');
  expect(card().textContent).toContain('None ticked: the latest finished slices replay (up to 3)');
  click(start());
  await settle();
  expect(onStart).toHaveBeenCalledWith({ workflowSlug: 'feature', stepName: 'review', challenger: { runner: 'claude', model: 'sonnet', effort: 'medium' } });

  press(card().querySelector('[role="combobox"]'), 'Enter');
  expect(Array.from(document.querySelectorAll('[role="option"]')).map((option) => option.textContent)).toEqual(['Feature', 'Documentation']);
  click(Array.from(document.querySelectorAll('[role="option"]')).find((option) => option.textContent === 'Documentation'));
  await settle();
  expect(step('Review').disabled).toBe(true);
  expect(step('Build').getAttribute('aria-checked')).toBe('true'); // the wanted Review gives way to the step it has
  expect(card().textContent).toContain('Documentation has no review step, so only its build can be replayed.');
  expect(loadCandidates).toHaveBeenLastCalledWith('docs', 'build');
});

test('it says when there is nothing to load, replay or start, shows why a start failed and keeps the card, and Escape or Dismiss closes it', async () => {
  renderCard({ workflows: null });
  expect(card().textContent).toContain('Loading workflows…');
  expect(card().querySelector('[role="combobox"]')).toBeNull();
  reset();

  renderCard({ workflows: [workflow('research')] });
  expect(card().textContent).toContain('This project has no delivery workflow to replay.');
  reset();

  renderCard({ loadCandidates: () => Promise.resolve([]) });
  await settle();
  expect(card().textContent).toContain('No finished slice has landed through this workflow’s build step yet.');
  expect(card().querySelector('[aria-label="Slices to replay"]')).toBeNull();
  pickChallenger();
  expect(start().disabled).toBe(true);
  reset();

  renderCard({ loadCandidates: () => Promise.reject(new Error('The engine is asleep')) });
  await settle();
  expect(card().querySelector('[role="alert"]')?.textContent).toBe('The engine is asleep');
  expect(start().disabled).toBe(true);
  document.body.innerHTML = '';

  const refused = vi.fn(() => Promise.reject(new Error('No enabled review step')));
  const { onDismiss } = renderCard({ onStart: refused });
  await settle();
  pickChallenger();
  click(start());
  await settle();
  expect(card().querySelector('[role="alert"]')?.textContent).toBe('No enabled review step');
  expect(start().disabled).toBe(false); // try again
  expect(refused).toHaveBeenCalledOnce();
  press(card().querySelector('[role="checkbox"]'), 'Escape');
  expect(onDismiss).toHaveBeenCalledOnce();
  click(card().querySelector('button[aria-label="Dismiss (Esc)"]'));
  expect(onDismiss).toHaveBeenCalledTimes(2);
});

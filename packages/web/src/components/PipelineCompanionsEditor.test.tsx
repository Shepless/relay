// @vitest-environment jsdom
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import type { CompanionImage } from '@relay-v3/contract';
import { act, useState } from 'react';
import { afterEach, expect, test } from 'vitest';
import { PipelineCompanionsEditor } from './PipelineCompanionsEditor';

Element.prototype.scrollIntoView = () => undefined;
afterEach(unmountPages);

const UPDATER: CompanionImage = { id: 'updater', label: 'Updater', image: 'me/updater', tagMode: 'release', publishPolicy: 'on_change', watchPaths: ['updater/**'] };

let saved: readonly CompanionImage[] = [];
function Harness() {
  const [companions, setCompanions] = useState<readonly CompanionImage[]>([UPDATER]);
  saved = companions;
  return <PipelineCompanionsEditor companions={companions} suggested={[]} problem={null} onChange={setCompanions} />;
}

const watchInput = () => document.querySelector<HTMLInputElement>('input[aria-label="Companion 1 Watch paths"]');
const pickPolicy = (label: string) => {
  const trigger = document.querySelector('[role="combobox"][aria-label="Companion 1 publish policy"]') as HTMLElement;
  act(() => void trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  act(() => (Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((option) => option.textContent === label) as HTMLElement).click());
};

test('If missing keeps and edits watch paths; Always and Manual drop them', () => {
  renderOnWire(<Harness />);
  act(() => (document.querySelector('button[aria-label="Companion 1: Updater"]') as HTMLButtonElement).click());

  pickPolicy('If missing');
  expect(saved[0]).toEqual({ ...UPDATER, publishPolicy: 'if_missing' });
  expect(watchInput()?.value).toBe('updater/**');
  act(() => {
    const input = watchInput() as HTMLInputElement;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, 'updater/**, shared/');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(saved[0]?.watchPaths).toEqual(['updater/**', 'shared/']);

  for (const [label, publishPolicy] of [['Always', 'always'], ['Manual', 'manual']] as const) {
    pickPolicy('On change');
    pickPolicy(label);
    expect(saved[0]?.publishPolicy).toBe(publishPolicy);
    expect(saved[0]).not.toHaveProperty('watchPaths');
    expect(watchInput()).toBeNull();
  }
});

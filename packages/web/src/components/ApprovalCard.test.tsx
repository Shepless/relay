// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { ApprovalCard } from './ApprovalCard';

test('a wizard tracks answers and skips across Back and pauses for uploads without a spinner', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  let finishUpload!: (path: string) => void;
  const upload = new Promise<string>((resolve) => { finishUpload = resolve; });
  const questions = ['Where?', 'When?', 'Why?'].map((title) => ({
    key: title, title, options: [{ label: 'Here', description: '' }],
  }));
  const render = (count: number) => act(() => root.render(
    <ApprovalCard questions={questions.slice(0, count)} open resolved={undefined} onResolved={vi.fn()} answer={vi.fn()} upload={() => upload} />,
  ));
  const button = (label: string) => Array.from(host.querySelectorAll('button')).find(button => button.textContent?.trim() === label)!;
  const click = (label: string) => act(() => button(label).click());
  const progress = () => host.querySelector('[data-slot="card-head"] [role="status"]')?.textContent;
  try {
    render(1);
    expect(progress()).toBeUndefined();
    render(3);
    expect(progress()).toContain('1 / 3');
    expect(host.querySelector('[role="img"]')).toBeNull();
    expect(host.textContent).not.toContain('When?');
    click('Here');
    click('Next');
    expect(progress()).toContain('2 / 3');
    expect(progress()).toContain('Step 1 answered');
    click('Skip');
    expect(progress()).toContain('3 / 3');
    expect(progress()).toContain('Step 2 skipped');
    click('Back');
    expect(progress()).toContain('2 / 3');
    expect(progress()).not.toContain('skipped');

    click('Other…');
    const picker = host.querySelector('input[type="file"]')!;
    Object.defineProperty(picker, 'files', { value: [new File(['notes'], 'notes.md')] });
    act(() => { picker.dispatchEvent(new Event('change', { bubbles: true })); });
    const navigation = () => ['Back', 'Skip', 'Next'].map(label => button(label).disabled);
    expect(navigation()).toEqual([true, true, true]);
    expect(host.querySelector('[role="img"]')).toBeNull();
    expect(host.querySelector('[role="status"][aria-label="Uploading notes.md"]')).not.toBeNull();
    await act(async () => finishUpload('uploads/notes.md'));
    expect(host.textContent).not.toContain('Uploading');
    expect(navigation()).toEqual([false, false, false]);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

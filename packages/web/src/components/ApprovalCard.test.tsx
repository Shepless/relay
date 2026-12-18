// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { ApprovalCard } from './ApprovalCard';

test('header progress distinguishes answers from skips across Back and disappears for a single question', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const questions = ['Where?', 'When?', 'Why?'].map((title) => ({
    key: title, title, options: [{ label: 'Here', description: '' }],
  }));
  const render = (count: number) => act(() => root.render(
    <ApprovalCard questions={questions.slice(0, count)} open resolved={undefined} onResolved={vi.fn()} answer={vi.fn()} upload={vi.fn()} />,
  ));
  const click = (label: string) => act(() => Array.from(host.querySelectorAll('button')).find(button => button.textContent?.trim() === label)!.click());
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
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

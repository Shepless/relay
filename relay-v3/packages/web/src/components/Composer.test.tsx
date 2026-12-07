// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../ui/tooltip';
import { ApprovalCard } from './ApprovalCard';
import { Composer } from './Composer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: { root: Root; host: HTMLElement }[] = [];
afterEach(() => {
  for (const { root, host } of mounted.splice(0)) {
    act(() => root.unmount());
    host.remove();
  }
});

function render(node: ReactNode) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  mounted.push({ root, host });
  act(() => root.render(<TooltipProvider>{node}</TooltipProvider>));
  return host;
}

/**
 * A drag event as the browser fires it; jsdom has no DataTransfer, so it is set on the event. Answers whether the
 * browser's own handling (e.g. dropping text into a box) was left alone.
 */
function drag(target: Element, type: string, files: File[], relatedTarget: Element | null = null, types = files.length > 0 ? ['Files'] : ['text/plain']) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, relatedTarget });
  Object.defineProperty(event, 'dataTransfer', { value: { files, types } });
  let notCancelled = true;
  act(() => {
    notCancelled = target.dispatchEvent(event);
  });
  return notCancelled;
}

const upload = vi.fn(async (file: File) => `uploads/${file.name}`);

test('files dropped anywhere on the composer light it up while dragged, upload as chips, and go with the message', async () => {
  const onSend = vi.fn(async () => undefined);
  const host = render(<Composer running={false} onSend={onSend} onStop={() => {}} upload={upload} picker={null} notice={null} queued={null} />);
  const box = host.querySelector('textarea')!;
  const card = box.parentElement!;
  const attach = host.querySelector('[aria-label="Attach files"]')!;
  const file = new File(['notes'], 'notes.md');

  drag(box, 'dragenter', [file]);
  drag(box, 'dragleave', [file], attach); // moving onto a child of the composer is still over it
  expect(card.className).toContain('border-primary');

  drag(box, 'drop', [file]);
  await act(async () => {});
  expect(card.className).not.toContain('border-primary');
  expect(upload).toHaveBeenCalledWith(file);
  expect(host.querySelector('[aria-label="Remove notes.md"]')).not.toBeNull();

  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'Read this');
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => (host.querySelector('[aria-label="Send"]') as HTMLButtonElement).click());
  expect(onSend).toHaveBeenCalledWith('Read this', ['uploads/notes.md'], false);
});

test("a question's written answer takes dropped files the same way, and text dragged into it is left to the browser", async () => {
  const host = render(
    <ApprovalCard questions={[{ key: 'q', title: 'Which?', options: [{ label: 'A', description: '' }] }]} open resolved={undefined} onResolved={() => {}} answer={async () => undefined} upload={upload} />,
  );
  act(() => Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('Other'))!.click());
  const box = host.querySelector('[aria-label="Your answer"]')!;
  const area = box.parentElement!;

  expect(drag(box, 'dragover', [])).toBe(true);
  expect(area.className).not.toContain('border-primary');
  expect(drag(box, 'drop', [])).toBe(true);

  const file = new File(['plan'], 'plan.md');
  expect(drag(box, 'dragover', [file])).toBe(false);
  expect(area.className).toContain('border-primary');
  drag(box, 'drop', [file]);
  await act(async () => {});
  expect(area.className).not.toContain('border-primary');
  expect(upload).toHaveBeenCalledWith(file);
  expect(host.querySelector('[aria-label="Remove plan.md"]')).not.toBeNull();
});

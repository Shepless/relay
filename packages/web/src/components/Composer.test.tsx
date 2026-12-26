// @vitest-environment jsdom
import type { MilestoneId, SessionId, SliceId } from '@relay-v3/contract';
import { act, useMemo, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import type { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { ApprovalCard } from './ApprovalCard';
import { AttachmentStore } from './attachments';
import type { ModelSwitchItem, TurnMeta } from './chat-exchanges';
import { Composer, QueuedBar, useDraftSaver } from './Composer';
import { ContextMeter, latestContext, type ContextUse } from './ContextMeter';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// the tooltip measures its arrow; jsdom has no ResizeObserver
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
const mounted: { root: Root; host: HTMLElement }[] = [];
afterEach(() => { vi.useRealTimers(); for (const { root, host } of mounted.splice(0)) { act(() => root.unmount()); host.remove(); } });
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
  act(() => { notCancelled = target.dispatchEvent(event); });
  return notCancelled;
}
const upload = vi.fn(async (file: File) => `uploads/${file.name}`);

/** A composer with nothing kept: a new chat with no draft, history or meter. */
const BARE = { running: false, onStop: () => {}, upload, picker: null, queued: null, meter: null, chat: null, savedDraft: null, onDraft: () => {}, history: [] } as const;

/** Types `text` into `box` as the owner would. */
function type(box: HTMLTextAreaElement, text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const press = (box: HTMLTextAreaElement, key: string, shiftKey = false) =>
  act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })));
test('files dropped anywhere on the composer light it up while dragged, upload as chips, and go with the message', async () => {
  const onSend = vi.fn(async () => undefined);
  const host = render(<Composer {...BARE} onSend={onSend} />);
  const box = host.querySelector('textarea')!; // the box sits in its mention highlight's frame
  const attach = host.querySelector('[aria-label="Attach files"]')!;
  const file = new File(['notes'], 'notes.md');
  drag(box, 'dragenter', [file]);
  drag(box, 'dragleave', [file], attach);
  drag(box, 'drop', [file]);
  await act(async () => {});
  expect(upload).toHaveBeenCalledWith(file);
  expect(host.querySelector('[aria-label="Remove notes.md"]')).not.toBeNull();
  type(box, 'Read this');
  await act(async () => (host.querySelector('[aria-label="Send"]') as HTMLButtonElement).click());
  expect(onSend).toHaveBeenCalledWith('Read this', ['uploads/notes.md'], false, []);
});
test('attached files alone are a message: while Lead replies, Stop gives way to Queue, which sends them with no text', async () => {
  const onSend = vi.fn(async () => undefined);
  const host = render(<Composer {...BARE} running onSend={onSend} />);
  expect(host.querySelector('[aria-label="Stop"]')).not.toBeNull();
  drag(host.querySelector('textarea')!, 'drop', [new File(['log'], 'build.log')]);
  await act(async () => {});
  expect(host.querySelector('[aria-label="Stop"]')).toBeNull();
  await act(async () => (host.querySelector('[aria-label="Queue"]') as HTMLButtonElement).click());
  expect(onSend).toHaveBeenCalledWith('', ['uploads/build.log'], false, []);
});
test('diff comments arrive as removable chips: they alone make a message, are never sent until Send, and go after the typed text in a fixed format', async () => {
  const onSend = vi.fn(async () => undefined);
  const onRemove = vi.fn();
  const onClear = vi.fn();
  const chips = [ { id: 'a', path: 'src/a.ts', side: 'new', from: 84, to: 85, text: 'Why twice?' }, { id: 'b', path: 'src/a.ts', side: 'old', from: 7, to: 7, text: 'Keep this' }] as const;
  const host = render(<Composer {...BARE} onSend={onSend} diffChips={{ chips, onRemove, onClear }} />);
  expect(onSend).not.toHaveBeenCalled();
  act(() => (host.querySelector('[aria-label="Remove src/a.ts:L84–85"]') as HTMLButtonElement).click());
  expect(onRemove).toHaveBeenCalledWith('a');
  type(host.querySelector('textarea')!, 'Please look');
  await act(async () => (host.querySelector('[aria-label="Send"]') as HTMLButtonElement).click());
  expect(onSend).toHaveBeenCalledWith('Please look\n\nReview comments on the diff:\n\nsrc/a.ts\n- L84–85: Why twice?\n- L7 (removed): Keep this', [], false, []);
  expect(onClear).toHaveBeenCalledOnce();
});
test("a question's built-in Other row opens a written answer that takes dropped files the same way, sending the text with them; text dragged into it is left to the browser", async () => {
  const answer = vi.fn(async () => undefined);
  const host = render(
    <ApprovalCard questions={[{ key: 'q', title: 'Which?', options: [{ label: 'A', description: '' }] }]} open resolved={undefined} onResolved={() => {}} answer={answer} upload={upload} />,
  );
  const other = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('Other'))!;
  act(() => other.click());
  const box = host.querySelector<HTMLTextAreaElement>('[aria-label="Your answer"]')!;
  expect(drag(box, 'dragover', [])).toBe(true);
  expect(drag(box, 'drop', [])).toBe(true);
  const file = new File(['plan'], 'plan.md');
  expect(drag(box, 'dragover', [file])).toBe(false);
  drag(box, 'drop', [file]);
  await act(async () => {});
  expect(upload).toHaveBeenCalledWith(file);
  expect(host.querySelector('[aria-label="Remove plan.md"]')).not.toBeNull();
  type(box, '  Neither  ');
  await act(async () => Array.from(host.querySelectorAll('button')).find((button) => button.textContent === 'Answer')!.click());
  expect(answer).toHaveBeenCalledWith({ q: 'Neither', 'q.files': 'uploads/plan.md' });
});
const meta = (turnId: number, contextUsed: number | null, contextSize: number | null): TurnMeta => ({
  turnId, runner: null, model: null, effort: null, state: 'done', startedAt: null, endedAt: null, activeMs: 0, waitMs: 0, inputTokens: 0, outputTokens: 0,
  cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, contextUsed, contextSize, telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null,
});
test('the context meter follows the latest turn that reported its context, warns at 70% and 90%, hides with none, and compacts on tap', async () => {
  const read: ContextUse = { used: 1_000, size: 200_000, quality: 'full' };
  expect(latestContext(new Map(), read)).toEqual(read);
  expect(latestContext(new Map([[2, meta(2, 42_000, 200_000)], [3, meta(3, null, null)], [1, meta(1, 9, 10)]]), read)).toEqual({ used: 42_000, size: 200_000, quality: 'full' });
  const meter = (context: ContextUse | null, running = false, onCompact: () => Promise<unknown> = async () => undefined) => render(<ContextMeter context={context} running={running} onCompact={onCompact} />);
  expect(meter(null).querySelector('[data-context-meter]')).toBeNull();
  expect(meter({ used: 0, size: 0, quality: 'full' }).querySelector('[data-context-meter]')).toBeNull();
  const level = (used: number) => meter({ used, size: 100, quality: 'full' }).querySelector('[data-context-meter]')!.getAttribute('data-context-meter');
  expect([level(69), level(70), level(89), level(90)]).toEqual(['neutral', 'warning', 'warning', 'destructive']);
  const onCompact = vi.fn(async () => undefined);
  const host = meter({ used: 42_000, size: 200_000, quality: 'partial' }, false, onCompact);
  act(() => (host.querySelector('[data-context-meter]') as HTMLButtonElement).click());
  const compact = () => Array.from(document.querySelectorAll('button')).find((button) => button.textContent?.includes('Compact'))!;
  act(() => compact().click());
  expect(onCompact).toHaveBeenCalledTimes(1);
  expect(compact()).toBeUndefined(); // the popover closes, leaving the feed in view
  const busy = meter({ used: 1, size: 2, quality: 'full' }, true);
  act(() => (busy.querySelector('[data-context-meter]') as HTMLButtonElement).click());
  expect(Array.from(document.querySelectorAll('button')).filter((button) => button.textContent?.includes('Compact')).at(-1)!.disabled).toBe(true);
});
test('a native compact turn that still reports the pre-compaction window shows Compacted at once; a real drop and a later turn are measured', () => {
  const read: ContextUse = { used: 1_000, size: 200_000, quality: 'full' };
  const compact = (beforeTokens: number | null): ModelSwitchItem => ({
    kind: 'model_switch', id: 7, ordinal: 7, turnId: 2, at: 0, streaming: false, fromRunner: 'agy', fromModel: null, toRunner: 'agy', toModel: null, reason: 'compacted', status: 'switched',
    handoff: { beforeTokens, carriedTokens: null, droppedTurns: 0, droppedToolCalls: 0, attachedDocs: [], strategy: 'native_compact' },
  });
  const stale = new Map([[1, meta(1, 136_400, 1_000_000)], [2, meta(2, 136_400, 1_000_000)]]);
  expect(latestContext(stale, read, compact(136_400))).toBe('Compacted · updates on next reply');
  expect(latestContext(stale, read, compact(null))).toBe('Compacted · updates on next reply');
  const reduced = new Map([[1, meta(1, 180_000, 200_000)], [2, meta(2, 9_000, 200_000)]]);
  expect(latestContext(reduced, read, compact(180_000))).toEqual({ used: 9_000, size: 200_000, quality: 'full' });
  stale.set(3, meta(3, 12_000, 1_000_000));
  expect(latestContext(stale, read, compact(136_400))).toEqual({ used: 12_000, size: 1_000_000, quality: 'full' });
});
test("Up and Down in an empty box step through this chat's earlier messages; typing, or an arrow with Shift, is never replaced", () => {
  const host = render(<Composer {...BARE} onSend={async () => undefined} history={['newest', 'older', 'oldest']} />);
  const box = host.querySelector('textarea')!;
  const steps = ['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown'].map((key) => (press(box, key), box.value));
  expect(steps).toEqual(['newest', 'older', 'newest', '']);
  press(box, 'ArrowUp');
  press(box, 'ArrowUp');
  press(box, 'ArrowUp');
  press(box, 'ArrowUp'); // past the oldest stays on it
  expect(box.value).toBe('oldest');
  press(box, 'ArrowDown');
  press(box, 'ArrowUp', true); // selecting text in a recalled message
  expect(box.value).toBe('older');
  type(box, 'my own words');
  press(box, 'ArrowUp');
  expect(box.value).toBe('my own words');
});

/** The screen's draft keeping: a composer on `chat`, saving through `useDraftSaver`, given `saved` as the chat's read draft. */
function DraftedComposer({ socket, chat, saved }: { readonly socket: RelaySocket; readonly chat: SessionId | null; readonly saved: string | null }) {
  const read = useMemo(() => (saved === null ? null : { draftText: saved }), [saved]);
  const draft = useDraftSaver(socket, 'p', chat, () => {}, read);
  return <Composer {...BARE} onSend={async () => undefined} chat={chat} savedDraft={saved} onDraft={draft.change} />;
}
test("a chat's unsent text is saved once typing pauses and at once when the chat is left; changing chat empties the box and its files, and shows that chat's own draft", async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const call = vi.fn(async () => ({ done: true }));
  const socket = { call } as unknown as RelaySocket;
  const [a, b] = ['chat-a', 'chat-b'] as SessionId[];
  const host = render(null);
  const show = (chat: SessionId | null, saved: string | null) => act(() => mounted.at(-1)!.root.render(<TooltipProvider><DraftedComposer socket={socket} chat={chat} saved={saved} /></TooltipProvider>));
  const box = () => host.querySelector('textarea')!;
  const saves = () => call.mock.calls as unknown[][];
  const attach = async () => {
    drag(box(), 'drop', [new File(['x'], 'notes.md')]);
    await act(async () => {});
    expect(host.querySelector('[aria-label="Remove notes.md"]')).not.toBeNull();
  };
  show(null, null); // a new chat, abandoned for an existing one: nothing typed or attached in it follows
  type(box(), 'never sent');
  await attach();
  show(a!, null);
  expect(box().value).toBe('');
  expect(host.querySelector('[aria-label="Remove notes.md"]')).toBeNull();
  show(a!, "a's draft");
  expect(box().value).toBe("a's draft");
  type(box(), 'half a');
  type(box(), 'half a thought');
  act(() => vi.advanceTimersByTime(399));
  expect(saves()).toEqual([]);
  act(() => vi.advanceTimersByTime(1));
  expect(saves()).toEqual([['chat.update', { set: 'draft', sessionId: a, text: 'half a thought' }, 'p']]);
  type(box(), 'half a thought, more');
  await attach();
  show(b!, null); // left before the pause: saved at once, and the box and its files emptied
  expect(saves().at(-1)).toEqual(['chat.update', { set: 'draft', sessionId: a, text: 'half a thought, more' }, 'p']);
  expect(box().value).toBe('');
  expect(host.querySelector('[aria-label="Remove notes.md"]')).toBeNull();
  show(b!, "b's draft");
  expect(box().value).toBe("b's draft");
  expect(saves()).toHaveLength(2); // restoring a draft never saves it again
});

/** A tap as a touch screen fires it: touchstart, touchend, then the click. */
function tap(target: Element) {
  act(() => {
    target.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }));
    target.dispatchEvent(new Event('touchend', { bubbles: true, cancelable: true }));
  });
  act(() => (target as HTMLElement).click());
}
test('a choice advances on Next and a multi step stays put while taps, clicks and number keys tick it, keeps its ticks across Back, and sends them as a comma-safe list', async () => {
  const answer = vi.fn(async () => undefined);
  const onResolved = vi.fn();
  const questions = [
    { key: 'where', title: 'Where?', options: [{ label: 'Here', description: '' }, { label: 'There', description: '' }] },
    { key: 'checks', title: 'Which checks?', questionKind: 'multi' as const, options: ['Types, lint', 'Tests', 'Docs'].map((label) => ({ label, description: '' })) },
  ];
  const host = render(<ApprovalCard questions={questions} open resolved={undefined} onResolved={onResolved} answer={answer} upload={upload} />);
  const button = (text: string) => Array.from(host.querySelectorAll('button')).find((each) => each.textContent?.trim().endsWith(text))!;
  const row = (label: string) => Array.from(host.querySelectorAll('label')).find((each) => each.textContent === label)!;
  const ticked = () => Array.from(host.querySelectorAll('[role="checkbox"][aria-checked="true"]')).map((box) => box.closest('label')!.textContent);
  const key = (k: string) => act(() => void host.querySelector('[role="group"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
  tap(button('Here'));
  expect(button('Here').getAttribute('aria-pressed')).toBe('true');
  tap(button('Next'));
  expect(host.querySelector('[aria-current="step"]')?.textContent).toContain('Which checks?');
  expect(button('Answer').disabled).toBe(true);
  tap(row('Types, lint'));
  tap(row('Docs'));
  act(() => (row('Tests').querySelector('[role="checkbox"]') as HTMLElement).click());
  expect(ticked()).toEqual(['Types, lint', 'Tests', 'Docs']);
  key('3');
  expect(ticked()).toEqual(['Types, lint', 'Tests']);
  key('3');
  expect(ticked()).toEqual(['Types, lint', 'Tests', 'Docs']);
  key('3');
  expect(host.textContent).toContain('2 of 2');
  expect(ticked()).toEqual(['Types, lint', 'Tests']);
  expect(answer).not.toHaveBeenCalled();
  act(() => button('Back').click());
  act(() => button('Next').click());
  expect(ticked()).toEqual(['Types, lint', 'Tests']);
  await act(async () => button('Answer').click());
  expect(answer).toHaveBeenCalledTimes(1);
  expect(answer).toHaveBeenCalledWith({ where: 'Here', checks: '- Types, lint\n- Tests' });
  expect(onResolved).toHaveBeenCalledWith('Where? Here · Which checks? Types, lint, Tests');
});
test('an edited message keeps its mentions, and a mention whose label was deleted is not sent', async () => {
  const M36 = '11111111-0000-4000-8000-000000000036' as MilestoneId;
  const milestone = { kind: 'milestone', milestoneId: M36, code: 'M36', title: 'Lead Chat Power Tools' } as const;
  const slice = { kind: 'slice', sliceId: '00000000-0000-4000-8000-000000000001' as SliceId, milestoneId: M36, code: 'M36/01', title: 'Slash commands' } as const;
  const onSend = vi.fn(async () => undefined);
  const host = render(<Composer {...BARE} onSend={onSend} editing={{ text: 'Is @M36/01 blocking @M36?', attachments: [], mentions: [milestone, slice] }} />);
  const box = host.querySelector('textarea')!;
  type(box, 'Is @M36/01 blocking M36?');
  press(box, 'Enter');
  await act(async () => {});
  expect(onSend).toHaveBeenCalledWith('Is @M36/01 blocking M36?', [], false, [slice]);
});
test('Return to composer on a queued message hands its turn back, and a rewound message is put in the box after what is typed there', () => {
  const onRewind = vi.fn();
  const queued = [{ turnId: 7, text: 'Then the docs', attachments: [], at: 0, steer: false }];
  const bar = render(<QueuedBar queued={queued} onEdit={async () => undefined} onRemove={() => {}} onRewind={onRewind} onSteerNow={() => {}} />);
  // Without these, the touch areas paint stray scrollbars on a short queue.
  expect(bar.querySelector('ul')!.className.split(' ')).toEqual(expect.arrayContaining(['overflow-x-hidden', 'scrollbar-none']));
  act(() => bar.querySelector<HTMLButtonElement>('button[aria-label="Return to composer"]')!.click());
  expect(onRewind).toHaveBeenCalledWith(7);
  const host = render(<Composer {...BARE} onSend={async () => undefined} />);
  const box = host.querySelector('textarea')!;
  const rewound = { text: 'Then the docs' };
  act(() => mounted.at(-1)!.root.render(<TooltipProvider><Composer {...BARE} onSend={async () => undefined} rewound={rewound} /></TooltipProvider>));
  expect(box.value).toBe('Then the docs');
  const next = { text: 'And the tests' };
  act(() => mounted.at(-1)!.root.render(<TooltipProvider><Composer {...BARE} onSend={async () => undefined} rewound={next} /></TooltipProvider>));
  expect(box.value).toBe('Then the docs\nAnd the tests');
});
test('Shift+Enter keeps the multiline draft and Enter sends it', async () => {
  const onSend = vi.fn(async () => undefined);
  const box = render(<Composer {...BARE} onSend={onSend} />).querySelector('textarea')!;
  type(box, 'first\nsecond');
  act(() => box.focus());
  press(box, 'Enter', true);
  expect(onSend).not.toHaveBeenCalled();
  await act(async () => { press(box, 'Enter'); });
  expect(onSend).toHaveBeenCalledWith('first\nsecond', [], false, []);
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function stubObjectUrls(url: string) {
  const createDesc = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
  const revokeDesc = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
  const createUrl = vi.fn(() => url);
  const revokeUrl = vi.fn();
  Object.defineProperty(URL, 'createObjectURL', { value: createUrl, configurable: true, writable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: revokeUrl, configurable: true, writable: true });
  return {
    createUrl,
    revokeUrl,
    restore() {
      if (createDesc === undefined) delete (URL as Partial<typeof URL>).createObjectURL;
      else Object.defineProperty(URL, 'createObjectURL', createDesc);
      if (revokeDesc === undefined) delete (URL as Partial<typeof URL>).revokeObjectURL;
      else Object.defineProperty(URL, 'revokeObjectURL', revokeDesc);
    },
  };
}

test('Send clears text, attachments, and diff chips immediately, avoids double-submit, preserves mid-flight text, and disposes previews on resolve', async () => {
  const urls = stubObjectUrls('blob:preview-1');
  try {
    const flight = deferred();
    const onSend = vi.fn(() => flight.promise);
    const onClear = vi.fn();
    const onRemove = vi.fn();
    const chips = [{ id: 'c1', path: 'src/a.ts', side: 'new', from: 1, to: 1, text: 'Check this' }] as const;
    const host = render(<Composer {...BARE} onSend={onSend} diffChips={{ chips, onRemove, onClear }} />);
    const box = host.querySelector('textarea')!;
    const sendButton = () => host.querySelector('[aria-label="Send"]') as HTMLButtonElement;
    drag(box, 'drop', [new File(['img'], 'shot.png', { type: 'image/png' })]);
    await act(async () => {});
    type(box, 'First message');
    act(() => {
      sendButton().click();
      sendButton().click(); // synchronous double-tap before re-render
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(box.value).toBe('');
    expect(host.querySelector('[aria-label="Remove shot.png"]')).toBeNull();
    expect(host.querySelector('[aria-label="Diff comments"]')).toBeNull();
    expect(urls.revokeUrl).not.toHaveBeenCalled();
    expect(onClear).not.toHaveBeenCalled();
    expect(sendButton().disabled).toBe(true);
    type(box, 'Follow up');
    press(box, 'Enter'); // still in flight
    expect(onSend).toHaveBeenCalledTimes(1);
    await act(async () => { flight.resolve(); });
    expect(box.value).toBe('Follow up');
    expect(urls.revokeUrl).toHaveBeenCalledWith('blob:preview-1');
    expect(onClear).toHaveBeenCalledOnce();
    expect(onRemove).not.toHaveBeenCalled();
  } finally {
    urls.restore();
  }
});

test('a rejected Send restores unsent text, mentions, attachments, and diff chips without overwriting text typed mid-flight', async () => {
  const M36 = '11111111-0000-4000-8000-000000000036' as MilestoneId;
  const slice = { kind: 'slice', sliceId: '00000000-0000-4000-8000-000000000001' as SliceId, milestoneId: M36, code: 'M36/01', title: 'Slash commands' } as const;
  const urls = stubObjectUrls('blob:preview-2');
  try {
    const flight = deferred();
    const onSend = vi.fn().mockReturnValueOnce(flight.promise).mockResolvedValueOnce(undefined);
    const onClear = vi.fn();
    const onDraft = vi.fn();
    const chips = [{ id: 'c2', path: 'src/b.ts', side: 'new', from: 4, to: 4, text: 'Note' }] as const;
    const host = render(
      <Composer
        {...BARE}
        onSend={onSend}
        onDraft={onDraft}
        diffChips={{ chips, onRemove: vi.fn(), onClear }}
        rewound={{ text: 'Look at @M36/01', mentions: [slice] }}
      />,
    );
    const box = host.querySelector('textarea')!;
    drag(box, 'drop', [new File(['img'], 'fail.png', { type: 'image/png' })]);
    await act(async () => {});
    act(() => (host.querySelector('[aria-label="Send"]') as HTMLButtonElement).click());
    expect(box.value).toBe('');
    expect(host.querySelector('[aria-label="Remove fail.png"]')).toBeNull();
    expect(host.querySelector('[aria-label="Diff comments"]')).toBeNull();
    type(box, 'Next thought');
    await act(async () => { flight.reject(new Error('offline')); });
    expect(box.value).toBe('Look at @M36/01\nNext thought');
    expect(host.querySelector('[aria-label="Remove fail.png"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="Diff comments"]')).not.toBeNull();
    expect(urls.revokeUrl).not.toHaveBeenCalled();
    expect(onClear).not.toHaveBeenCalled();
    expect(onDraft).toHaveBeenLastCalledWith('Look at @M36/01\nNext thought');
    await act(async () => (host.querySelector('[aria-label="Send"]') as HTMLButtonElement).click());
    expect(onSend).toHaveBeenNthCalledWith(
      2,
      'Look at @M36/01\nNext thought\n\nReview comments on the diff:\n\nsrc/b.ts\n- L4: Note',
      ['uploads/fail.png'],
      false,
      [slice],
    );
    expect(onClear).toHaveBeenCalledOnce();
  } finally {
    urls.restore();
  }
});

test('a slash command clears immediately on submit and restores without overwriting text typed mid-flight if it rejects', async () => {
  const flight = deferred();
  const run = vi.fn(() => flight.promise);
  const onDraft = vi.fn();
  const host = render(<Composer {...BARE} onSend={async () => undefined} onDraft={onDraft} slash={{ playbooks: [], run }} />);
  const box = host.querySelector('textarea')!;
  type(box, '/status');
  press(box, 'Enter');
  expect(run).toHaveBeenCalledWith({ name: 'status' }, []);
  expect(box.value).toBe('');
  type(box, 'Typed while running');
  await act(async () => { flight.reject(new Error('boom')); });
  expect(box.value).toBe('/status\nTyped while running');
  expect(onDraft).toHaveBeenLastCalledWith('/status\nTyped while running');
});

test('while Lead replies, a sent message keeps a disabled Queue in its place until the send settles, so a second tap never stops the reply', async () => {
  const flight = deferred();
  const onStop = vi.fn();
  const host = render(<Composer {...BARE} running onStop={onStop} onSend={() => flight.promise} />);
  type(host.querySelector('textarea')!, 'Queued thought');
  const queue = () => host.querySelector<HTMLButtonElement>('[aria-label="Queue"]');
  act(() => queue()!.click());
  expect(host.querySelector('[aria-label="Stop"]')).toBeNull();
  expect(queue()!.disabled).toBe(true);
  act(() => queue()!.click());
  expect(onStop).not.toHaveBeenCalled();
  await act(async () => { flight.resolve(); });
  expect(host.querySelector('[aria-label="Stop"]')).not.toBeNull();
});

test("a send that fails after the owner moved to another chat leaves that chat's box alone; one from a new chat restores only in the chat it opened", async () => {
  const [a, b, opened] = ['chat-a', 'chat-b', 'chat-new'] as SessionId[];
  const flight = deferred();
  const onDraft = vi.fn();
  const host = render(null);
  const show = (chat: SessionId | null) => act(() => mounted.at(-1)!.root.render(<TooltipProvider><Composer {...BARE} chat={chat} onDraft={onDraft} onSend={() => flight.promise} /></TooltipProvider>));
  const box = () => host.querySelector('textarea')!;
  show(a!);
  type(box(), 'for a');
  press(box(), 'Enter');
  show(b!);
  onDraft.mockClear();
  await act(async () => { flight.reject(new Error('offline')); });
  expect(box().value).toBe('');
  expect(onDraft).not.toHaveBeenCalled();
  const second = deferred();
  const onUnsent = vi.fn();
  let sendNow = second;
  const reshow = (chat: SessionId | null, openedBySend: SessionId | null = null) => act(() => mounted.at(-1)!.root.render(<TooltipProvider><Composer {...BARE} chat={chat} openedBySend={openedBySend} onDraft={onDraft} onUnsent={onUnsent} onSend={() => sendNow.promise} /></TooltipProvider>));
  reshow(null);
  type(box(), 'first message');
  press(box(), 'Enter');
  reshow(opened!, opened); // the send opened its chat
  await act(async () => { second.reject(new Error('offline')); });
  expect(box().value).toBe('first message');
  sendNow = deferred();
  reshow(null);
  type(box(), 'for a new chat');
  press(box(), 'Enter');
  reshow(b!); // picked by the owner before the send opened any chat
  await act(async () => { sendNow.reject(new Error('offline')); });
  expect(box().value).toBe('');
  expect(onUnsent).toHaveBeenCalledExactlyOnceWith(null, { text: 'for a new chat', unsent: true, mentions: [] });
});
test('a send that fails after a chat switch hands its text and files back to the chat it was sent from', async () => {
  const [a, b] = ['chat-a', 'chat-b'] as SessionId[];
  const flight = deferred();
  const store = new AttachmentStore();
  const onUnsent = vi.fn();
  const host = render(null);
  const show = (chat: SessionId) => act(() => mounted.at(-1)!.root.render(
    <TooltipProvider><Composer {...BARE} chat={chat} attachmentScope={{ store, key: chat }} onUnsent={onUnsent} onSend={() => flight.promise} /></TooltipProvider>,
  ));
  show(a!);
  drag(host.querySelector('textarea')!, 'drop', [new File(['log'], 'build.log')]);
  await act(async () => {});
  type(host.querySelector('textarea')!, 'for a');
  press(host.querySelector('textarea')!, 'Enter');
  show(b!);
  await act(async () => { flight.reject(new Error('offline')); });
  expect(onUnsent).toHaveBeenCalledWith(a, { text: 'for a', unsent: true, mentions: [] });
  expect(store.get(a!).map((file) => file.name)).toEqual(['build.log']);
  expect(store.get(b!)).toEqual([]);
});

test('editing the last message leaves the unsent draft alone: nothing typed in the edit is saved, and Cancel or a sent edit brings the draft back', async () => {
  const onDraft = vi.fn();
  const onSend = vi.fn(async () => undefined);
  const host = render(null);
  const show = (editing: { text: string; attachments: string[]; mentions: [] } | null) => act(() => mounted.at(-1)!.root.render(
    <TooltipProvider><Composer {...BARE} onSend={onSend} onDraft={onDraft} editing={editing} onCancelEdit={() => show(null)} /></TooltipProvider>,
  ));
  const box = () => host.querySelector('textarea')!;
  const edit = () => show({ text: 'Plan it', attachments: [], mentions: [] });
  show(null);
  type(box(), 'half a thought');
  onDraft.mockClear();
  edit();
  expect(box().value).toBe('Plan it');
  type(box(), 'Plan it in two parts');
  act(() => Array.from(host.querySelectorAll('button')).find((button) => button.textContent === 'Cancel')!.click());
  expect(box().value).toBe('half a thought');
  edit();
  await act(async () => { press(box(), 'Enter'); });
  expect(onSend).toHaveBeenCalledWith('Plan it', [], false, []);
  show(null); // the screen leaves the edit once it is sent
  expect(box().value).toBe('half a thought');
  expect(onDraft).not.toHaveBeenCalled();
});

test('pending files stay with the project and chat they were picked in, and none are taken before the chat is known', async () => {
  const store = new AttachmentStore();
  const host = render(null);
  const show = (key: string | null) => act(() => mounted.at(-1)!.root.render(
    <TooltipProvider><Composer {...BARE} attachmentScope={{ store, key }} onSend={async () => undefined} /></TooltipProvider>,
  ));
  const drop = async (name: string) => {
    drag(host.querySelector('textarea')!, 'drop', [new File(['x'], name)]);
    await act(async () => {});
  };
  const chips = () => Array.from(host.querySelectorAll('[aria-label^="Remove "]'), (chip) => chip.getAttribute('aria-label'));
  show(null);
  await drop('early.md');
  show('p-a:c1');
  expect(chips()).toEqual([]);
  await drop('a.md');
  show('p-b:c1'); // same session id, another project
  expect(chips()).toEqual([]);
  show('p-a:c2');
  expect(chips()).toEqual([]);
  show('p-a:c1');
  expect(chips()).toEqual(['Remove a.md']);
});

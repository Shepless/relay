// @vitest-environment jsdom
import type { SliceAttachment, SliceId } from '@relay-v3/contract';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { AttachmentChips } from './RecordAttachments';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };

const SLICE = '11111111-1111-4111-8111-111111111111' as SliceId;
const listing = (entries: readonly object[]) => ({ status: 200, type: 'application/json', body: JSON.stringify({ entries }) });
/** The records folder as `/api/file` serves it: designs and reports listed, no `qa/` yet, one report readable. */
let routes: Record<string, { status: number; type: string; body: string }> = {};
const ROUTES = {
  '/api/file/p1@records/designs/': listing([{ name: 'drawer-chips.html', isDir: false, mtimeMs: Date.UTC(2026, 11, 9) }, { name: 'm60-attachments.html', isDir: false, mtimeMs: 2 }]),
  '/api/file/p1@records/reports/': listing([{ name: 'm60-architect.md', isDir: false, mtimeMs: 1 }]),
  '/api/file/p1@records/reports/m60-architect.md': { status: 200, type: 'text/markdown; charset=utf-8', body: '# Architect plan' },
};

beforeEach(() => {
  routes = { ...ROUTES };
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const file = routes[url];
    if (file === undefined || file.status !== 200) return Promise.resolve({ ok: false, status: file?.status ?? 404, headers: new Headers() });
    const headers = new Headers({ 'content-type': file.type, 'content-length': String(file.body.length) });
    return Promise.resolve({ ok: true, status: 200, headers, text: () => Promise.resolve(file.body), json: () => Promise.resolve(JSON.parse(file.body) as unknown) });
  }));
});

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const own = (path: string, note = ''): SliceAttachment => ({ path, kind: path.startsWith('designs/') ? 'design' : path.startsWith('qa/') ? 'screenshot' : 'report', note, source: 'slice' });
const inheritedOf = (path: string, note = ''): SliceAttachment => ({ ...own(path, note), source: 'milestone' });

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

/** The chips on a fake wire: `answer`/`fail` settle the newest call of a name; `calls` lists what each was sent. */
async function render(props: Partial<ComponentProps<typeof AttachmentChips>> = {}) {
  const sent: Sent[] = [];
  const onError = vi.fn();
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(
    <TransportProvider socket={socket}>
      <TooltipProvider>
        <AttachmentChips projectId="p1" target={{ target: 'slice', sliceId: SLICE }} attachments={[]} variant="section" targetLabel="M60 · 06" milestoneLabel="M60" onError={onError} {...props} />
      </TooltipProvider>
    </TransportProvider>,
  ));
  await settle();
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  return {
    onError,
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output: { ok: true } } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
  };
}

const button = (text: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string) => act(async () => button(text).click());
const type = (label: string, text: string) => act(() => {
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`) as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-attachment]'), (row) => row.textContent);
const options = () => Array.from(document.querySelectorAll<HTMLButtonElement>('ul[aria-label="Saved records"] button'), (each) => [each.textContent, each.disabled]);
const openPicker = async () => {
  await click('Attach');
  await settle();
};

test('the section lists own records with detach, inherited ones marked with their milestone and read-only, and a vanished file as missing', async () => {
  const screen = await render({ attachments: [own('designs/drawer-chips.html', 'Concept 3C'), own('qa/slide-over-390.png'), inheritedOf('reports/m60-architect.md', '§2.5')] });
  expect(rows()).toEqual([
    'Drawer chipsDesign · Concept 3C',
    'Slide over 390No longer on disk · Screenshot',
    'M60 architectM60Report · §2.5',
  ]);
  expect(Array.from(document.querySelectorAll('[aria-label^="Detach"]'), (each) => each.getAttribute('aria-label'))).toEqual(['Detach Drawer chips', 'Detach Slide over 390']);

  await click('Detach Drawer chips');
  expect(screen.calls('roadmap.detach')).toEqual([{ target: 'slice', sliceId: SLICE, path: 'designs/drawer-chips.html' }]);
  expect(button('Detach Drawer chips').disabled).toBe(true);
  await screen.fail('roadmap.detach', 'the slice changed');
  expect(screen.onError).toHaveBeenCalledWith("Couldn't detach Drawer chips: the slice changed");
  expect(button('Detach Drawer chips').disabled).toBe(false);
});

test('a record opens in the viewer, and one that cannot be read is reported', async () => {
  const screen = await render({ attachments: [inheritedOf('reports/m60-architect.md'), own('qa/slide-over-390.png')] });
  await click('M60 architect');
  await settle();
  await settle();
  expect(document.querySelector('[role="dialog"] h1')?.textContent).toBe('Architect plan');

  await click('Slide over 390');
  await settle();
  expect(screen.onError).toHaveBeenCalledWith(expect.stringContaining('qa/slide-over-390.png'));
});

test('with nothing attached the section says where to attach, and reads no listing until the picker opens', async () => {
  await render();
  expect(document.querySelector('section p')?.textContent).toBe('No designs or specs yet. Attach one here, or on milestone M60 to share it with every slice.');
  expect(fetch).not.toHaveBeenCalled();
});

test('the picker filters by name and kind, greys out attached records, and attaches the chosen one with its note', async () => {
  const screen = await render({ attachments: [own('designs/drawer-chips.html'), inheritedOf('reports/m60-architect.md')] });
  await openPicker();
  expect(document.querySelector('[role="dialog"]')?.className).toContain('w-[min(340px,calc(100vw-2rem))]');
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Attach to M60 · 06');
  const added = `M60 attachments${new Date(2).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
  expect(options()).toEqual([['Drawer chipsAttached', true], [added, false], ['M60 architectOn M60', true]]);

  await click('Specs');
  expect(options().map(([text]) => text)).toEqual(['M60 architectOn M60']);
  await click('All');
  await type('Filter records', 'attach');
  expect(options().map(([text]) => text)).toEqual([added]);
  await type('Filter records', 'nothing');
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('No records match.');
  await type('Filter records', '');

  expect(button('Attach').disabled).toBe(false); // the trigger; the picker's own Attach waits for a choice
  const attach = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((each) => each.textContent === 'Attach') as HTMLButtonElement;
  expect(attach().disabled).toBe(true);
  await act(() => (document.querySelector('ul[aria-label="Saved records"] button:not([disabled])') as HTMLButtonElement).click());
  await type('Note', '  Concept B  ');
  expect(document.querySelector('input[aria-label="Note"]')?.getAttribute('maxlength')).toBe('120');
  await act(() => attach().click());
  expect(screen.calls('roadmap.attach')).toEqual([{ target: 'slice', sliceId: SLICE, path: 'designs/m60-attachments.html', note: 'Concept B' }]);

  await screen.fail('roadmap.attach', 'record not found');
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe('record not found');
  await act(() => attach().click());
  await screen.answer('roadmap.attach');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

test('the picker shows loading, then a failed listing with Retry, then the records once read', async () => {
  routes['/api/file/p1@records/reports/'] = { status: 500, type: '', body: '' };
  await render();
  act(() => button('Attach').click()); // a synchronous act: the listing is still unread while loading shows
  expect(document.querySelector('[role="dialog"] [aria-busy="true"]')?.textContent).toBe('Loading saved records…');
  await settle();
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe("Couldn't list saved records.Retry");

  routes = {};
  await click('Retry');
  await settle();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('No saved designs, reports or screenshots yet.');
});

test('header chips are compact: note beside the title, detach only on own ones, hidden until hover or focus on a pointer screen', async () => {
  await render({ variant: 'header', attachments: [own('designs/m60-attachments.html', 'Concept B'), inheritedOf('reports/m60-architect.md')] });
  expect(rows()).toEqual(['M60 attachmentsConcept B', 'M60 architect']);
  const detach = button('Detach M60 attachments');
  expect(detach.className).toContain('pointer-fine:opacity-0');
  expect(detach.className).toContain('pointer-fine:group-focus-within:opacity-100');
  expect(document.querySelectorAll('[aria-label^="Detach"]')).toHaveLength(1);
  expect(document.querySelector('section')).toBeNull();
  button('Attach');
});

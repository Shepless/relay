// @vitest-environment jsdom
import { pageRoot, unmountPages } from '../transport/fake-wire';
import type { MilestoneId, RpcOutput, SliceAttachment, SliceId } from '@relay-v3/contract';
import { act, type ComponentProps } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { BELOW_MD } from '../ui/use-media-query';
import { AttachmentLine } from './RecordAttachments';
type Sent = { readonly type: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };
const SLICE = '11111111-1111-4111-8111-111111111111' as SliceId;
const MILESTONE = '22222222-2222-4222-8222-222222222222' as MilestoneId;
/** What `/api/file` serves: one readable report. */
const ROUTES: Record<string, { type: string; body: string }> = { '/api/file/p1@records/reports/m60-architect.md': { type: 'text/markdown; charset=utf-8', body: '# Architect plan' } };
type Listing = RpcOutput<'files.list'>;
const listed = (path: string, mtimeMs: number, title: string, summary: string | null = null): Listing['files'][number] => {
  const kind = ({ docs: 'doc', reports: 'report', designs: 'design', qa: 'screenshot', uploads: 'upload' } as const)[path.slice(0, path.indexOf('/')) as 'docs'];
  return { path, kind, name: path.slice(path.indexOf('/') + 1), title, summary, alwaysInclude: false, bytes: 1, mtimeMs, attachments: [], origin: null };
};
/** Files of all five kinds; `qa/slide-over-390.png` is not among them, so an attachment to it is missing. */
const LISTING: Listing = {
  retentionDays: null,
  files: [
    listed('designs/drawer-chips.html', Date.UTC(2026, 11, 9), 'Drawer chips'),
    listed('uploads/shot.png', 4, 'Shot'),
    listed('docs/arch.md', 3, 'Architecture', 'Locked roles'),
    listed('designs/m60-attachments.html', 2, 'M60 attachments'),
    listed('reports/m60-architect.md', 1, 'M60 architect'),
  ],
};
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const file = ROUTES[url];
    if (file === undefined) return Promise.resolve({ ok: false, status: 404, headers: new Headers() });
    const headers = new Headers({ 'content-type': file.type, 'content-length': String(file.body.length) });
    return Promise.resolve({ ok: true, status: 200, headers, text: () => Promise.resolve(file.body), json: () => Promise.resolve(JSON.parse(file.body) as unknown) });
  }));
});
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); });
const own = (path: string, note = ''): SliceAttachment => ({ path, kind: path.startsWith('designs/') ? 'design' : path.startsWith('qa/') ? 'screenshot' : 'report', note, source: 'slice' });
const inheritedOf = (path: string, note = ''): SliceAttachment => ({ ...own(path, note), source: 'milestone' });
const settle = () => act(async () => {});

/** The chips on a fake wire: `answer`/`fail` settle the newest call of a name; `calls` lists what each was sent. */
async function render(props: Partial<Exclude<ComponentProps<typeof AttachmentLine>, { variant: 'chat' }>> = {}) {
  const sent: Sent[] = [];
  const onError = vi.fn();
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = pageRoot();
  act(() => root.render(
    <TransportProvider socket={socket}>
      <TooltipProvider>
        <AttachmentLine projectId="p1" target={{ target: 'slice', sliceId: SLICE }} attachments={[]} variant="slice" targetLabel="M60 · 06" milestoneLabel="M60" onError={onError} {...props} />
      </TooltipProvider>
    </TransportProvider>,
  ));
  await settle();
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  return {
    onError,
    calls: (name: string) => named(name).map((message) => message.call?.input),
    answer: (name: string, output: object = { ok: true }) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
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
const options = () => Array.from(document.querySelectorAll<HTMLButtonElement>('ul[aria-label="Project files"] button'), (each) => [each.textContent, each.disabled]);
const openPicker = async () => {
  await click('Attach');
  await settle();
};
test('the section lists own records with detach, inherited ones marked with their milestone and read-only, and a vanished file as missing', async () => {
  const screen = await render({ attachments: [own('designs/drawer-chips.html', 'Concept 3C'), own('qa/slide-over-390.png'), inheritedOf('reports/m60-architect.md', '§2.5')] });
  await screen.answer('files.list', LISTING);
  expect(rows()).toEqual(['Drawer chips', 'Slide over 390', 'M60 architectM60']);
  expect(Array.from(document.querySelectorAll('[aria-label^="Detach"]'), (each) => each.getAttribute('aria-label'))).toEqual(['Detach Drawer chips', 'Detach Slide over 390']);
  await click('Detach Drawer chips');
  expect(screen.calls('roadmap.detach')).toEqual([{ target: 'slice', sliceId: SLICE, path: 'designs/drawer-chips.html' }]);
  expect(button('Detach Drawer chips').disabled).toBe(true);
  await screen.fail('roadmap.detach', 'the slice changed');
  expect(document.querySelector('[role=alert]')?.textContent).toContain("Couldn't detach Drawer chips");
  expect(document.body.textContent).not.toContain('the slice changed');
  await click('Technical details');
  expect(document.querySelector('pre')?.textContent).toBe('the slice changed');
  expect(button('Detach Drawer chips').disabled).toBe(false);
});
test('inherited viewer is read-only and missing files detach through a popover', async () => {
  const screen = await render({ attachments: [inheritedOf('reports/m60-architect.md'), own('qa/slide-over-390.png')] });
  await screen.answer('files.list', LISTING);
  await click('M60 architect');
  await settle();
  await settle();
  expect(document.querySelector('[role="dialog"] h1')?.textContent).toBe('Architect plan');
  const viewer = document.querySelector('[role="dialog"]');
  expect(viewer?.textContent).toContain('From M60');
  expect(viewer?.querySelector('[aria-label^="Detach"]')).toBeNull();
  await click('Close');
  await click('Slide over 390');
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('qa/slide-over-390.png');
  await click('Detach');
  expect(screen.calls('roadmap.detach')).toEqual([{ target: 'slice', sliceId: SLICE, path: 'qa/slide-over-390.png' }]);
});
test('a viewer detach names the file, closes and reports failure inline', async () => {
  const screen = await render({ attachments: [own('reports/m60-architect.md', 'Read this')] });
  expect(document.querySelector('[aria-label="Attached records"] [aria-busy=true]')).toBeTruthy();
  await screen.answer('files.list', LISTING);
  await click('M60 architect');
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Read this');
  expect(button('Detach').getAttribute('aria-label')).toBe('Detach M60 architect');
  await click('Detach');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(button('M60 architect').disabled).toBe(true);
  await screen.fail('roadmap.detach', 'denied');
  expect(document.querySelector('[role=alert]')?.textContent).toContain("Couldn't detach M60 architect");
  await click('Technical details');
  expect(document.querySelector('pre')?.textContent).toBe('denied');
});
test('measured overflow reserves more, expands and collapses', async () => {
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(345);
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, this.hasAttribute('data-chip') ? 100 : 50, 24);
  });
  try {
    const screen = await render({ attachments: LISTING.files.slice(0, 3).map(file => own(file.path)) });
    await screen.answer('files.list', LISTING);
    await click('+2 more');
    expect(button('Show fewer').getAttribute('aria-expanded')).toBe('true');
    await click('Show fewer');
    expect(button('+2 more').getAttribute('aria-expanded')).toBe('false');
  } finally {
    rect.mockRestore();
    width.mockRestore();
  }
});
test('below md, all attachments and Attach stay inline and actionable without a more toggle', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === BELOW_MD, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(240);
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, this.hasAttribute('data-chip') ? 100 : 50, 24);
  });
  try {
    const items = [LISTING.files[0]!, LISTING.files[1]!, LISTING.files[2]!, LISTING.files[4]!];
    const screen = await render({ attachments: items.map((file) => own(file.path)) });
    await screen.answer('files.list', LISTING);
    expect(rows()).toEqual(['Drawer chips', 'Shot', 'Arch', 'M60 architect']);
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons.some((each) => /^\+\d+ more$|^Show fewer$/.test(each.textContent?.trim() ?? ''))).toBe(false);
    expect(button('M60 architect').disabled).toBe(false);
    expect(button('Attach').disabled).toBe(false);
    await click('M60 architect');
    await settle();
    await settle();
    expect(document.querySelector('[role="dialog"] h1')?.textContent).toBe('Architect plan');
    await click('Close');
    await openPicker();
    expect(document.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('Attach a project file');
  } finally {
    rect.mockRestore();
    width.mockRestore();
  }
});
test('the picker filters by name, greys out attached records, and attaches the chosen one with its note', async () => {
  const screen = await render({ attachments: [own('designs/drawer-chips.html'), inheritedOf('reports/m60-architect.md')] });
  await openPicker();
  expect(screen.calls('files.list')).toEqual([{}, {}]); // read for the chips' missing marks, and again as the picker opens
  await screen.answer('files.list', LISTING);
  const dayOf = (at: number) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const added = `M60 attachments${dayOf(2)}`;
  expect(options()).toEqual([['Drawer chipsAttached', true], [`Shot${dayOf(4)}`, false], [`Architecture${dayOf(3)}`, false], [added, false], ['M60 architectOn M60', true]]);
  expect(Array.from(document.querySelectorAll('ul[aria-label="Project files"] img'), (img) => img.getAttribute('src'))).toEqual(['/api/file/p1@uploads/shot.png']);
  expect(document.querySelector('[aria-label="Record kind"]')).toBeNull();
  await type('Filter files', 'attach');
  expect(options().map(([text]) => text)).toEqual([added]);
  await type('Filter files', 'nothing');
  await type('Filter files', '');
  expect(button('Attach').disabled).toBe(false); // the trigger; the picker's own Attach waits for a choice
  const attach = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((each) => each.textContent === 'Attach') as HTMLButtonElement;
  expect(attach().disabled).toBe(true);
  await act(() => (document.querySelector('ul[aria-label="Project files"] li:nth-child(3) button') as HTMLButtonElement).click());
  await type('Note', '  Concept B  ');
  expect(document.querySelector('input[aria-label="Note"]')?.getAttribute('maxlength')).toBe('120');
  await act(() => attach().click());
  expect(screen.calls('roadmap.attach')).toEqual([{ target: 'slice', sliceId: SLICE, path: 'docs/arch.md', note: 'Concept B' }]);
  await screen.fail('roadmap.attach', 'record not found');
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
  await act(() => attach().click());
  await screen.answer('roadmap.attach');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
test('the picker shows loading, then a failed listing with Retry, then the files once read', async () => {
  const screen = await render();
  act(() => button('Attach').click()); // a synchronous act: the listing is still unread while loading shows
  expect(document.querySelector('[role="dialog"] [aria-busy="true"]')?.textContent).toBe('Loading project files…');
  await screen.fail('files.list', 'The files could not be listed');
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("Couldn't list project files.");
  await click('Try again');
  await screen.answer('files.list', { files: [], retentionDays: null });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('No project files yet.');
});
test('a read-only line (archived milestone) keeps the label and chips but offers no Attach or Detach', async () => {
  const screen = await render({ variant: 'milestone', target: { target: 'milestone', milestoneId: MILESTONE }, readOnly: true, attachments: [own('designs/drawer-chips.html')] });
  await screen.answer('files.list', LISTING);
  expect(rows()).toEqual(['Drawer chips']);
  expect(document.querySelector('section')?.textContent).toContain('Attached');
  expect(document.querySelector('[aria-label^="Detach"]')).toBeNull();
  expect(Array.from(document.querySelectorAll('button')).some((each) => each.textContent?.trim() === 'Attach')).toBe(false);
});

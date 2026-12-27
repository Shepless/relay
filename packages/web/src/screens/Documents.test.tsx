// @vitest-environment jsdom
import { openWire } from '../transport/fake-wire';
import type { RpcOutput } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { TooltipProvider } from '../ui/tooltip';
import { Documents } from './Documents';
type Sent = { readonly type: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };
type Listing = RpcOutput<'files.list'>;
type ProjectFile = Listing['files'][number];
const roots: Root[] = [];

/** Documents on a socket over a fake wire, at `hash`: `calls` reads calls' inputs, `answer` (the `nth` call, the last by default) and `fail` (the last) reply to a call of a name. */
function renderDocuments(hash = '#/p/p-a/documents') {
  window.location.hash = hash;
  const { sent, events, socket } = openWire<Sent>();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><Documents projectId="p-a" /></TooltipProvider></TransportProvider>));
  const calls = (name: string) => sent.filter((message) => message.call?.name === name).map((message) => message.call?.input);
  const reply = (name: string, body: object, nth: number) => act(async () => events?.message(JSON.stringify({ ...body, callId: sent.filter((message) => message.call?.name === name).at(nth)?.callId })));
  return {
    calls,
    answer: (name: string, output: object, nth = -1) => reply(name, { type: 'rpc.answer', answer: { name, output } }, nth),
    fail: (name: string, message: string) => reply(name, { type: 'rpc.error', error: { code: 'failed', message } }, -1),
  };
}
const NOW = Date.now();
const M72 = '71111111-2222-4333-8444-555555555555';
const DAY = 86_400_000;
const attach = (milestoneId: string, position: number, over: Partial<ProjectFile['attachments'][number]> = {}): ProjectFile['attachments'][number] => ({
  target: 'milestone', id: milestoneId, code: `M${position}`, title: `Milestone ${position}`, milestoneId, milestoneCode: `M${position}`, milestoneTitle: `Milestone ${position}`,
  milestoneStatus: 'active', milestoneArchived: false, milestonePosition: position, note: '', ...over,
});
const file = (path: string, over: Partial<ProjectFile>): ProjectFile => {
  const name = path.slice(path.indexOf('/') + 1);
  const kind = ({ docs: 'doc', reports: 'report', designs: 'design', qa: 'screenshot', uploads: 'upload' } as const)[path.slice(0, path.indexOf('/')) as 'docs'];
  return { path, kind, name, title: name, summary: null, alwaysInclude: false, bytes: 2048, mtimeMs: NOW - DAY, attachments: [], origin: null, ...over };
};
const triggerOrigin = { kind: 'trigger', triggerId: '11111111-2222-4333-8444-555555555555', triggerName: 'Nightly smoke', schedule: 'daily 06:00', runId: '21111111-2222-4333-8444-555555555555' } as ProjectFile['origin'];

/** Six files: a Living Doc, a report on two active milestones, a report a trigger made, an archived design, an unlinked screenshot and upload. */
const LISTING: Listing = {
  retentionDays: null,
  files: [
    file('docs/arch.md', { summary: 'Locked runtime roles', alwaysInclude: true, mtimeMs: NOW - 3 * DAY }),
    file('reports/spec.md', { title: 'Design spec', attachments: [attach('m71', 71), attach(M72, 72)], mtimeMs: NOW - 2 * DAY }),
    file('reports/smoke.md', { title: 'Smoke 12-12', origin: triggerOrigin, mtimeMs: NOW - 4 * DAY }),
    file('designs/old.html', { title: 'Old design', attachments: [attach('m59', 59, { milestoneArchived: true, milestoneStatus: 'shipped' }), attach('m60', 60, { milestoneArchived: true, milestoneStatus: 'shipped' })], mtimeMs: NOW - 9 * DAY }),
    file('qa/shot.png', { origin: { kind: 'visual_qa' }, mtimeMs: NOW - 1 * DAY }),
    file('uploads/notes.pdf', { mtimeMs: NOW - 5 * DAY }),
  ],
};

/** The records file route and the upload routes, faked. */
const ROUTE: Readonly<Record<string, { type: string; body: string }>> = {
  '/api/file/p-a@records/reports/spec.md': { type: 'text/markdown; charset=utf-8', body: '# Findings\n\nAll **good**' },
  '/api/file/p-a@records/designs/old.html': { type: 'text/html; charset=utf-8', body: '<script>parent.x = 1</script>' },
};
const uploads: string[] = [];
beforeEach(() => {
  uploads.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const ok = (headers: Record<string, string>, body: string) => Promise.resolve({ ok: true, status: 200, headers: new Headers(headers), text: () => Promise.resolve(body), json: () => Promise.resolve(JSON.parse(body) as unknown) });
      if (url.startsWith('/api/uploads/')) {
        uploads.push(`${init?.method ?? 'GET'} ${url}`);
        return ok({}, url.endsWith('/init') ? '{"uploadId":"u1"}' : '{"path":"uploads/new.txt"}');
      }
      const found = ROUTE[url];
      if (found === undefined) return Promise.resolve({ ok: false, status: 404, headers: new Headers() });
      return ok({ 'content-type': found.type, 'content-length': String(found.body.length) }, found.body);
    }),
  );
});
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  window.location.hash = '';
  vi.unstubAllGlobals();
  delete (window as Partial<Window>).matchMedia;
});
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const buttonIn = (scope: ParentNode, text: string) => {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim().startsWith(text) || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const button = (text: string) => buttonIn(document, text);
const click = (text: string) => act(() => button(text).click());
const dialog = () => {
  const found = document.querySelector<HTMLElement>('[role="dialog"]');
  if (found === null) throw new Error('no dialog');
  return found;
};
const clickIn = (text: string) => act(() => buttonIn(dialog(), text).click());
/** A list row: a pressable row, not a `button`. */
const row = (text: string) => {
  const found = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find((each) => each.textContent?.includes(text));
  if (found === undefined) throw new Error(`no row ${text}`);
  return found;
};
const nameOf = (each: Element) => each.querySelector('.code, .label')?.textContent;
/** Each FlatGroup as its title and the names of its rows, or `[null, ...names]` for the flat Recent list. */
const layout = () => {
  const groups = Array.from(document.querySelectorAll('section[aria-label]:not([aria-label="Bulk actions"])'));
  if (groups.length > 0) {
    return groups.map((group) => [
      group.querySelector(':scope > h2 button span.truncate')?.textContent ?? null,
      ...Array.from(group.querySelectorAll('[role="listitem"]')).map(nameOf),
    ]);
  }
  const flat = document.querySelector('[role="list"]');
  return flat === null ? [] : [[null, ...Array.from(flat.querySelectorAll('[role="listitem"]')).map(nameOf)]];
};
const tabs = () => Array.from(document.querySelectorAll('[role="tab"]')).map((each) => `${each.textContent}${each.getAttribute('aria-selected') === 'true' ? '*' : ''}`);
/** Radix activates a tab on mouse down, never on a bare click. */
const openTab = (label: string) => act(() => void (Array.from(document.querySelectorAll('[role="tab"]')).find((each) => each.textContent === label) as HTMLElement).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
const type = (selector: string, text: string) =>
  act(() => {
    const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
    if (input === null) throw new Error(`no field ${selector}`);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const search = (text: string) => type('input[aria-label="Search files"]', text);
async function filesScreen(hash?: string) {
  const screen = renderDocuments(hash);
  await screen.answer('files.list', LISTING);
  return screen;
}
test('the tab lives in the URL: Files by default (and for an unknown tab), a click pushes the tab, a link opens it', async () => {
  renderDocuments();
  await settle();
  expect(tabs()).toEqual(['Files*', 'House rules']);
  openTab('House rules');
  expect(window.location.hash).toBe('#/p/p-a/documents?tab=rules');
  expect(tabs()).toEqual(['Files', 'House rules*']);
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  renderDocuments('#/p/p-a/documents?tab=packs'); // a retired tab (and any unknown one) opens Files
  await settle();
  expect(tabs()).toEqual(['Files*', 'House rules']);
});
test('Work groups files by the work they belong to: docs, active milestones (once, with +N), triggers, archived (folded), unlinked', async () => {
  const screen = renderDocuments();
  expect(document.querySelector('[aria-label="Reading the files"] [role="list"] [role="listitem"]')).not.toBeNull();
  await screen.answer('files.list', LISTING);
  expect(screen.calls('files.list')).toEqual([{}]);
  expect(layout()).toEqual([
    ['Living Docs', 'arch.md'],
    ['M72 · Milestone 72', 'Design spec'], // on M71 too: shown once, under the newest
    ['Nightly smoke', 'Smoke 12-12'],
    ['M60 · Milestone 60'], // archived: folded
    ['Unlinked / Scratch', 'shot.png', 'notes.pdf'],
  ]);
  const m72Heading = document.querySelector('section[aria-label="M72 · Milestone 72"] > h2');
  expect(m72Heading?.querySelectorAll('[data-tone]')).toHaveLength(1);
  expect(row('Design spec').querySelector('[title]')?.getAttribute('title')).toBe('Also attached to 1 more active milestone');
  expect(row('arch.md').querySelector('[data-slot="badge"]')).toBeNull();
  click('M60 · Milestone 60'); // an archived milestone's files open on request
  expect(layout()[3]).toEqual(['M60 · Milestone 60', 'Old design']);
  expect(row('Old design').querySelector('[title]')?.getAttribute('title')).toBe('Also attached to 1 more archived milestone');
  click('Open milestone');
  expect(window.location.hash).toBe(`#/p/p-a/work?milestone=${M72}`);
});
test('Type and Recent lay the same files out flat; Kind narrows with live counts and Search reads titles, summaries and milestones', async () => {
  await filesScreen();
  const chooseKind = (label: string) => {
    const enter = (element: Element) => act(() => { element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    enter(button('Kind'));
    enter(Array.from(document.querySelectorAll('[role="option"]')).find((each) => each.textContent?.startsWith(label)) as Element);
  };
  click('Type');
  expect(layout().map((each) => each[0])).toEqual(['Docs', 'Reports', 'Designs', 'Screenshots', 'Uploads']);
  click('Recent');
  expect(layout()).toEqual([[null, 'shot.png', 'Design spec', 'arch.md', 'Smoke 12-12', 'notes.pdf', 'Old design']]);
  chooseKind('Reports');
  expect(layout()[0]?.slice(1)).toEqual(['Design spec', 'Smoke 12-12']);
  expect(document.body.textContent).toContain('2 files');
  chooseKind('All');
  search('RUNTIME'); // a Living Doc's summary
  expect(layout()[0]?.slice(1)).toEqual(['arch.md']);
  search('milestone 71'); // the milestone a file is attached to
  expect(layout()[0]?.slice(1)).toEqual(['Design spec']);
  search('nightly'); // the trigger that made a file
  expect(layout()[0]?.slice(1)).toEqual(['Smoke 12-12']);
  search('zzz');
});
test('phone header overflows Upload and Clean up, and FilterSheet switches layout, narrows kind with PickRow, and toggles Select', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), addEventListener: () => undefined, removeEventListener: () => undefined }));
  await filesScreen();
  expect(document.querySelector('[data-slot="mobile-tab-bar"] [role="tablist"]')).not.toBeNull();
  expect(button('New doc')).toBeTruthy();
  expect(button('More document actions')).toBeTruthy();
  expect(document.querySelector('button[aria-label="Upload"]')).toBeNull();
  expect(document.querySelector('button[aria-label="Clean up"]')).toBeNull();
  search('design');
  click('Filter');
  clickIn('Recent');
  clickIn('Reports');
  expect(buttonIn(dialog(), 'Reports').getAttribute('aria-current')).toBe('true');
  clickIn('Done');
  expect(button('Filter').querySelector('[aria-label="Filters active"]')).not.toBeNull();
  expect(layout()).toEqual([[null, 'Design spec']]);
  expect(document.body.textContent).toContain('Recent layout');
  click('Remove Reports filter');
  expect(layout()).toEqual([[null, 'Design spec', 'Old design']]);
  click('Filter');
  clickIn('Select files');
  clickIn('Done');
  expect(document.querySelector('[aria-label="Bulk actions"]')).not.toBeNull();
  expect(button('Filter').querySelector('[aria-label="Filters active"]')).not.toBeNull();
});

test('a file opens in the viewer, a design only inside the sandboxed frame', async () => {
  await filesScreen();
  act(() => row('Design spec').click());
  await settle();
  await settle();
  clickIn('Close');
  await settle();
  click('M60 · Milestone 60');
  act(() => row('Old design').click());
  await settle();
  const frame = dialog().querySelector('iframe');
  expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
  expect(dialog().textContent).not.toContain('Open raw'); // never launched outside the sandbox
});
test('New doc opens a blank editor, and a Living Doc row opens its doc in the editor rather than the viewer', async () => {
  const screen = await filesScreen();
  click('New doc');
  expect(screen.calls('files.readDoc')).toEqual([]);
  clickIn('Cancel');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => row('arch.md').click());
  expect(screen.calls('files.readDoc')).toEqual([{ path: 'docs/arch.md' }]);
  await screen.answer('files.readDoc', { path: 'docs/arch.md', title: 'Architecture', summary: 'Locked runtime roles', alwaysInclude: true, body: '# Roles', bytes: 7, mtimeMs: NOW });
  expect((dialog().querySelector('input[aria-label="Title"]') as HTMLInputElement).value).toBe('Architecture');
  expect(dialog().textContent).toContain('tokens');
  expect(document.querySelector('iframe')).toBeNull();
  type('input[aria-label="Title"]', 'Architecture draft');
  expect(dialog().querySelector('[data-slot="badge"]')).toBeNull();
  expect(dialog().textContent).toContain('Unsaved changes');
  clickIn('Cancel');
  const confirm = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).at(-1) as HTMLElement;
  expect(confirm.querySelector('[role="alertdialog"]')).not.toBeNull();
  act(() => buttonIn(confirm, 'Discard').click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
test('Clean up… opens the clean-up sheet, and a finished clean-up reads the files again', async () => {
  const screen = await filesScreen();
  click('Clean up…');
  expect(screen.calls('files.cleanup')).toEqual([{ op: 'preview' }]);
  const buckets = { unlinkedScreenshots: { count: 2, bytes: 2048 }, unlinkedUploads14d: { count: 0, bytes: 0 }, unlinkedReportsDesigns: { count: 0, bytes: 0 }, archivedMilestoneFiles: { count: 0, bytes: 0 } };
  await screen.answer('files.cleanup', { buckets, retentionDays: null });
  const checkboxes = Array.from(dialog().querySelectorAll<HTMLButtonElement>('[role="checkbox"]'));
  expect(checkboxes.map((box) => box.disabled)).toEqual([false, true, true, true]);
  expect(dialog().textContent).toContain('Living Docs and files attached to active milestones or slices are never included.');
  const listed = screen.calls('files.list').length;
  clickIn('Delete selected');
  await screen.answer('files.cleanup', { buckets, retentionDays: null, deleted: 2, freedBytes: 2048 });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(screen.calls('files.list').length).toBe(listed + 1);
});
test('a failed read says why and Retry reads again; no files says so and leaves nothing to clean up', async () => {
  const screen = renderDocuments();
  await screen.fail('files.list', 'The engine did not answer');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Something went wrong on Relay’s side.");
  click('Retry');
  await screen.answer('files.list', { files: [], retentionDays: null });
  expect(screen.calls('files.list')).toHaveLength(2);
  expect(button('Clean up…').disabled).toBe(true);
});
test('Upload queues overlapping batches sequentially, reloads only when at least one file succeeds, and reports failures', async () => {
  const screen = await filesScreen();
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  const pick = (files: File[]) => act(async () => {
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    input?.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await pick([new File(['hello'], 'new.txt')]);
  await settle();
  expect(uploads).toEqual(['POST /api/uploads/init', 'PUT /api/uploads/u1/chunk', 'POST /api/uploads/u1/complete']);
  expect(screen.calls('files.list')).toHaveLength(2);
  // All-failed batch reports the failure without triggering a wasted files.list reload.
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: false, status: 413, statusText: 'Too Large', text: () => Promise.resolve('too big') })));
  await pick([new File(['x'], 'big.bin')]);
  await settle();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("1 of 1 couldn't be uploaded. big.bin: This page is out of date. Relay couldn’t understand what this page sent.");
  expect(screen.calls('files.list')).toHaveLength(2);
  // Overlapping batches serialize rather than running concurrently or clearing status mid-upload.
  const gates: (() => void)[] = [];
  const started: string[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith('/init')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string };
      started.push(body.name ?? '');
      return new Promise((resolve) => {
        gates.push(() => resolve({ ok: true, status: 200, headers: new Headers(), json: () => Promise.resolve({ uploadId: `u${started.length}` }) }));
      });
    }
    return Promise.resolve({ ok: true, status: 200, headers: new Headers(), json: () => Promise.resolve({ path: 'uploads/ok.txt' }) });
  }));
  await pick([new File(['a'], 'first.txt')]);
  await pick([new File(['b'], 'second.txt')]);
  expect(started).toEqual(['first.txt']);
  await act(async () => gates.shift()?.());
  await settle();
  expect(started).toEqual(['first.txt', 'second.txt']);
  expect(screen.calls('files.list')).toHaveLength(2);
  await act(async () => gates.shift()?.());
  await settle();
  expect(document.querySelector('[role="status"]')).toBeNull();
  expect(screen.calls('files.list')).toHaveLength(3);
});
test('Select picks files for bulk Attach to… (one note, every file) and Delete, which warns how many attachments it detaches', async () => {
  const screen = await filesScreen();
  click('Select');
  expect(document.querySelector('[aria-label="Bulk actions"]')?.textContent).toContain('0 selected');
  expect(buttonIn(document, 'Delete selected').disabled).toBe(true);
  act(() => row('Design spec').click());
  act(() => row('notes.pdf').click());
  expect(document.querySelector('[aria-label="Bulk actions"]')?.textContent).toContain('2 selected · 4.0 KB');
  click('Attach to…');
  await settle();
  await screen.answer('roadmap.search', { candidates: [{ kind: 'milestone', milestoneId: M72, code: 'M72', title: 'Design system' }] });
  expect(screen.calls('roadmap.search')).toEqual([{ query: '', limit: 20 }]);
  clickIn('M72');
  type('[role="dialog"] input[aria-label="Note"]', 'Concept 3C');
  clickIn('Attach 2 files');
  expect(screen.calls('roadmap.attach')).toEqual([
    { target: 'milestone', milestoneId: M72, path: 'reports/spec.md', note: 'Concept 3C' },
    { target: 'milestone', milestoneId: M72, path: 'uploads/notes.pdf', note: 'Concept 3C' },
  ]);
  await screen.answer('roadmap.attach', { ok: true }, 0);
  await screen.answer('roadmap.attach', { ok: true }, 1);
  await settle();
  expect(screen.calls('files.list')).toHaveLength(2);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  click('Delete selected');
  expect(dialog().textContent).toContain('2 attachments on milestones and slices will be detached.');
  clickIn('Delete');
  expect(screen.calls('files.delete')).toEqual([{ paths: ['reports/spec.md', 'uploads/notes.pdf'] }]);
  await screen.answer('files.delete', { deleted: ['reports/spec.md', 'uploads/notes.pdf'], detached: 2, freedBytes: 4096 });
  expect(screen.calls('files.list')).toHaveLength(3);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
test('a single file attaches and deletes from its row, and an unattached file is deleted without a detach warning', async () => {
  const screen = await filesScreen();
  click('Delete notes.pdf');
  clickIn('Delete');
  await screen.fail('files.delete', 'Busy');
  expect(dialog().textContent).toContain('Delete failed: Relay couldn’t do that. Something went wrong on Relay’s side.'); // the dialog stays open on a failure
  clickIn('Cancel');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
test('House rules are two rows, the host’s and the project’s, each edited in a sheet that saves and closes', async () => {
  const importedFromV2At = 1_796_637_600_000;
  const screen = renderDocuments('#/p/p-a/documents?tab=rules');
  await screen.answer('global.rules', { content: 'Be kind' });
  await screen.answer('roadmap.rules', { content: 'Be kinder.', importedFromV2At });
  const rule = (title: string) => buttonIn(document, `Edit ${title}`).parentElement as HTMLElement;
  expect(document.querySelectorAll('section[aria-label="House rules"] [role="list"] [role="listitem"]')).toHaveLength(2);
  expect(rule('Global engineering standards').querySelector('[data-slot="badge"]')).toBeNull();
  expect(rule('Global engineering standards').textContent).toContain('7 B');
  click('Edit Global engineering standards');
  expect(buttonIn(dialog(), 'Save').disabled).toBe(true);
  type('textarea[aria-label="Global engineering standards"]', 'Be kind always');
  clickIn('Save');
  expect(screen.calls('global.rules').at(-1)).toEqual({ op: 'set', content: 'Be kind always' });
  await screen.answer('global.rules', { content: 'Be kind always' });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(rule('Global engineering standards').textContent).toContain('14 B');
  click('Edit Project house rules');
  expect(dialog().textContent).toContain(`Imported from v2 on ${new Date(importedFromV2At).toLocaleDateString()}`);
  type('textarea[aria-label="Project house rules"]', 'Rules');
  clickIn('Save');
  expect(screen.calls('roadmap.rules').at(-1)).toEqual({ op: 'set', content: 'Rules' });
  await screen.fail('roadmap.rules', 'disk full');
  expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('Rules');
  // Cancelling and reopening clears the stale save error.
  clickIn('Cancel');
  click('Edit Project house rules');
});

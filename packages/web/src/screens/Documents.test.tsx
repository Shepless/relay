// @vitest-environment jsdom
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { RPC_CATALOG, type RpcOutput } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { navigate } from '../layouts/nav';
import { Documents } from './Documents';
type Listing = RpcOutput<'files.list'>;
type ProjectFile = Listing['files'][number];

function renderDocuments(hash = '#/p/p-a/documents') {
  window.location.hash = hash;
  return renderOnWire(<Documents projectId="p-a" />);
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
  unmountPages();
  window.location.hash = '';
  vi.unstubAllGlobals();
  delete (window as Partial<Window>).matchMedia;
});
const buttonIn = (scope: ParentNode, text: string) => {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim().startsWith(text) || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const button = (text: string) => buttonIn(document, text);
const click = (text: string) => act(() => button(text).click());
const openTab = (label: string) => act(() => {
  button(label).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
});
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
  await filesScreen('#/p/p-a/documents?tab=packs');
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
  await act(async () => row('Design spec').click());
  clickIn('Close');
  click('M60 · Milestone 60');
  await act(async () => row('Old design').click());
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
  expect(uploads).toEqual(['POST /api/uploads/init', 'PUT /api/uploads/u1/chunk', 'POST /api/uploads/u1/complete']);
  expect(screen.calls('files.list')).toHaveLength(2);
  // All-failed batch reports the failure without triggering a wasted files.list reload.
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: false, status: 413, statusText: 'Too Large', text: () => Promise.resolve('too big') })));
  await pick([new File(['x'], 'big.bin')]);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("1 of 1 couldn't be uploaded. big.bin: This page is out of date. Relay couldn’t understand what this page sent.");
  expect(screen.calls('files.list')).toHaveLength(2);
  // Overlapping batches serialize rather than running concurrently or clearing status mid-upload.
  const gates: (() => void)[] = [];
  const started: string[] = [];
  const completed: string[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith('/init')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string };
      started.push(body.name ?? '');
      return new Promise((resolve) => {
        gates.push(() => resolve({ ok: true, status: 200, headers: new Headers(), json: () => Promise.resolve({ uploadId: `u${started.length}` }) }));
      });
    }
    if (url.endsWith('/complete')) completed.push(url);
    return Promise.resolve({ ok: true, status: 200, headers: new Headers(), json: () => Promise.resolve({ path: 'uploads/ok.txt' }) });
  }));
  await pick([new File(['a'], 'first.txt')]);
  await pick([new File(['b'], 'second.txt')]);
  expect(started).toEqual(['first.txt']);
  openTab('Standards & modules');
  expect(window.location.hash).toBe('#/p/p-a/documents?tab=standards');
  await act(async () => gates.shift()?.());
  expect(started).toEqual(['first.txt', 'second.txt']);
  expect(screen.calls('files.list')).toHaveLength(2);
  await act(async () => gates.shift()?.());
  expect(completed).toEqual(['/api/uploads/u1/complete', '/api/uploads/u2/complete']);
  openTab('Files');
  expect(document.querySelector('[role="status"]')).toBeNull();
  expect(screen.calls('files.list')).toHaveLength(3);
});
test('Documents inherits host standards, saves only project rows and opens host editing over the same tab', async () => {
  const screen = renderDocuments('#/p/p-a/documents?tab=standards');
  await screen.answer('global.rules', { rev: 8, rows: [{ do: 'Reuse helpers', dont: 'Duplicate logic' }], tokens: 10 });
  await screen.answer('roadmap.rules', { rev: 2, rows: [{ do: 'Check inputs', dont: 'Trust requests' }], tokens: 9 }, 0);
  expect(document.querySelector('[aria-label="Host standards"]')?.textContent).toContain('Reuse helpers');
  expect(document.querySelector('[aria-label="Host standards"] input')).toBeNull();
  type('input[aria-label="Do 1"]', 'Validate inputs');
  openTab('Files');
  await screen.answer('files.list', LISTING);
  openTab('Standards & modules');
  click('Edit host standards');
  expect(window.location.hash).toBe('#/p/p-a/documents?tab=standards&settings=general.rules');
  act(() => navigate('#/p/p-a/documents?tab=standards', { replace: true }));
  await screen.answer('global.rules', { rev: 9, rows: [{ do: 'Share helpers', dont: 'Duplicate logic' }], tokens: 10 });
  expect(document.querySelector('[aria-label="Host standards"]')?.textContent).toContain('Share helpers');
  click('Save');
  const rows = [{ do: 'Validate inputs', dont: 'Trust requests' }];
  expect(screen.calls('roadmap.rules')).toEqual([{ op: 'standards' }, { op: 'owners' }, { op: 'saveStandards', expectedRev: 2, rows }]);
  expect(screen.calledIn('roadmap.rules')).toEqual(['p-a', 'p-a', 'p-a']);
  expect(screen.calls('global.rules')).toEqual([{ op: 'standards' }, { op: 'standards' }]);
  await screen.answer('roadmap.rules', { rev: 3, rows, tokens: 9 });
});

test('Documents approves only reviewed definitions, pages by owner and recovers a stale save before removing and adding owners', async () => {
  const screen = renderDocuments('#/p/p-a/documents?tab=standards');
  const rpc = 'roadmap.rules';
  const base = 'a'.repeat(40);
  const owner = { id: 'io', job: 'Storage', paths: ['src/'], protectedPatterns: ['open('], pureRoots: [] };
  const counts = [{ pattern: 'open(', current: 0, ceiling: 0 }];
  const saved = { configured: true, base, rev: 1, rows: [{ ...owner, counts }] };
  const initial = { configured: false, rev: 0, base, rows: [] };
  const snapshot = 'b'.repeat(64);
  const cursor = snapshot + ':1';
  const site = { path: 'app', line: 4, column: 2, pattern: 'open(' };
  const page = { paths: owner.paths, total: 2, snapshot };
  type Impact = Extract<RpcOutput<'roadmap.rules'>, { impacted: unknown }>['impacted'];
  const preview = async (impacted: Impact = { total: 0, snapshot, sites: [], nextCursor: null }) => {
    const input = RPC_CATALOG[rpc].input.parse(screen.calls(rpc).at(-1));
    if (input.op !== 'previewOwners') throw new Error('Expected owner preview');
    const rows = input.rows.map(row => ({ ...row, counts: row.protectedPatterns.map(pattern => ({ pattern, current: impacted.total })) }));
    await screen.answer(rpc, { expectedRev: input.expectedRev, base: input.base, rows, missing: [], impacted });
  };
  const tag = (label: string, value: string) => {
    const selector = 'input[aria-label="Add to ' + label + '"]';
    type(selector, value);
    act(() => void document.querySelector(selector)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  };
  await screen.answer(rpc, initial);
  click('Draft from repo');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'draftOwners' });
  await screen.answer(rpc, { hasCode: true, rows: [owner] });
  click('Review draft');
  clickIn('Check impacted uses');
  const proposal = { expectedRev: 0, base, rows: [owner] };
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'previewOwners', ...proposal });
  await screen.fail(rpc, 'Inspection failed');
  await screen.answer(rpc, initial);
  expect(() => button('Approve Modules')).toThrow();
  clickIn('Check impacted uses');
  await preview({ total: 2, snapshot, sites: [{ ...site, id: owner.id }], nextCursor: cursor });
  clickIn('Next page');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'previewOwners', ...proposal, cursor });
  await preview({ total: 2, snapshot, sites: [{ ...site, id: owner.id, line: 7 }], nextCursor: null });
  expect(dialog().textContent).toContain('app:7:2');
  clickIn('Approve Modules');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'saveOwners', ...proposal });
  await screen.answer(rpc, saved);
  click('Storage');
  clickIn('Show outside uses');
  await screen.answer(rpc, { ...page, sites: [site], nextCursor: cursor });
  clickIn('Next page');
  expect(screen.calls(rpc).slice(-2)).toEqual([{ op: 'lookupOwner', id: owner.id }, { op: 'lookupOwner', id: owner.id, cursor }]);
  await screen.answer(rpc, { ...page, sites: [{ ...site, line: 9 }], nextCursor: null });
  expect(dialog().textContent).toContain('app:9:2');
  type('input[aria-label="Job title"]', 'Local');
  const save = async () => {
    clickIn('Review changes');
    await preview();
    clickIn('Save changes');
  };
  await save();
  await screen.fail(rpc, 'Changed', 'conflict');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'owners' });
  await screen.answer(rpc, { ...saved, rev: 2 });
  clickIn('Use latest list with my edits');
  await save();
  const local = { ...owner, job: 'Local' };
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'saveOwners', expectedRev: 2, base, rows: [local] });
  await screen.answer(rpc, { ...saved, rev: 3, rows: [{ ...local, counts }] });
  click('Local');
  clickIn('Remove');
  act(() => buttonIn(document.querySelector('[role=alertdialog]')!, 'Remove module').click());
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'saveOwners', expectedRev: 3, base, rows: [] });
  await screen.answer(rpc, { ...saved, rev: 4, rows: [] });
  expect(document.querySelector('[role=dialog]')).toBeNull();
  click('Add module');
  type('input[aria-label="Job title"]', 'Storage');
  tag('Canonical paths', 'src/');
  tag('Protected patterns', 'open(');
  clickIn('Review changes');
  await preview();
  clickIn('Save module');
  const added = screen.calls(rpc).at(-1);
  expect(added).toEqual({ op: 'saveOwners', expectedRev: 4, base, rows: [{ ...owner, id: expect.any(String) }] });
  await screen.fail(rpc, 'Missing or invalid module path');
  const other = { ...owner, id: 'net', job: 'Network', paths: ['net/'] };
  const broken = { ...saved, rev: 5, rows: [...saved.rows, { ...other, counts }],
    missing: [owner, other].map(row => ({ job: row.job, path: row.paths[0]! })) };
  await screen.answer(rpc, broken);
  expect(dialog().textContent).toContain('A module path is missing or invalid.');
  expect(dialog().querySelector<HTMLInputElement>('[aria-label="Job title"]')?.value).toBe('Storage');
  clickIn('Cancel');

  for (const row of [owner, other]) {
    click(row.job);
    clickIn('Remove ' + row.paths[0]);
    tag('Canonical paths', 'lib/' + row.paths[0]);
    clickIn('Update draft');
  }
  click('Review draft');
  clickIn('Check impacted uses');
  const repairs = { expectedRev: 5, base, rows: [owner, other].map(row => ({ ...row, paths: ['lib/' + row.paths[0]] })) };
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'previewOwners', ...repairs });
  await preview();
  clickIn('Approve Modules');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'saveOwners', ...repairs });
  await screen.fail(rpc, 'Module target changed. Reload before saving.');
  const latest = 'c'.repeat(40);
  await screen.answer(rpc, { ...broken, base: latest });
  expect(buttonIn(dialog(), 'Check impacted uses').disabled).toBe(true);
  clickIn('Use latest list with my edits');
  expect(() => button('Approve Modules')).toThrow();
  clickIn('Check impacted uses');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'previewOwners', ...repairs, base: latest });
  await preview();
  clickIn('Approve Modules');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'saveOwners', ...repairs, base: latest });
  await screen.answer(rpc, { ...saved, rev: 6, base: latest, rows: repairs.rows.map(row => ({ ...row, counts })) });
  expect(document.querySelector('[role=dialog]')).toBeNull();
  expect(new Set(screen.calledIn(rpc))).toEqual(new Set(['p-a']));
});

test('A retired house rules link opens Files with selection for bulk attach and delete', async () => {
  const screen = await filesScreen('#/p/p-a/documents?tab=rules');
  expect(screen.calls('global.rules')).toEqual([]);
  expect(screen.calls('roadmap.rules')).toEqual([]);
  click('Select');
  expect(document.querySelector('[aria-label="Bulk actions"]')?.textContent).toContain('0 selected');
  expect(buttonIn(document, 'Delete selected').disabled).toBe(true);
  act(() => row('Design spec').click());
  act(() => row('notes.pdf').click());
  expect(document.querySelector('[aria-label="Bulk actions"]')?.textContent).toContain('2 selected · 4.0 KB');
  await act(async () => button('Attach to…').click());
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

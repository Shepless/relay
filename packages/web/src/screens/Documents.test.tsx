// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { Documents } from './Documents';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };

const roots: Root[] = [];

/** Documents on a socket over a fake wire, at `hash`: `calls` reads calls' inputs, `answer` answers the last call of a name. */
function renderDocuments(hash = '#/p/p-a/documents') {
  window.location.hash = hash;
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><Documents projectId="p-a" /></TooltipProvider></TransportProvider>));
  const calls = (name: string) => sent.filter((message) => message.call?.name === name).map((message) => message.call?.input);
  const answer = async (name: string, output: object) => {
    const call = sent.findLast((message) => message.call?.name === name);
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: call?.callId, answer: { name, output } })));
  };
  return { calls, answer };
}

/** The records file route, faked: three folder listings, then each file's type by `HEAD` and its body by `GET`. */
const ROUTE: Readonly<Record<string, { type: string; body: string }>> = {
  '/api/file/p-a@records/reports/': { type: 'application/json', body: JSON.stringify({ entries: [{ name: 'old.md', isDir: false, mtimeMs: 1000 }, { name: 'drafts', isDir: true, mtimeMs: 9000 }, { name: 'new.md', isDir: false, mtimeMs: 3000 }] }) },
  '/api/file/p-a@records/designs/': { type: 'application/json', body: JSON.stringify({ entries: [{ name: 'home.html', isDir: false, mtimeMs: 2000 }] }) },
  '/api/file/p-a@records/qa/': { type: 'application/json', body: JSON.stringify({ entries: [{ name: 'home.png', isDir: false, mtimeMs: 4000 }] }) },
  '/api/file/p-a@records/reports/new.md': { type: 'text/markdown; charset=utf-8', body: '# Findings\n\nAll **good**' },
  '/api/file/p-a@records/designs/home.html': { type: 'text/html; charset=utf-8', body: '<script>parent.x = 1</script>' },
  '/api/file/p-a@records/qa/home.png': { type: 'image/png', body: 'png' },
};

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const file = ROUTE[url];
      if (file === undefined) return Promise.resolve({ ok: false, status: 404, headers: new Headers() });
      const headers = new Headers({ 'content-type': file.type, 'content-length': String(file.body.length) });
      return Promise.resolve({ ok: true, status: 200, headers, text: () => Promise.resolve(file.body), json: () => Promise.resolve(JSON.parse(file.body) as unknown) });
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
const button = (text: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim().startsWith(text) || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string) => act(() => button(text).click());
/** A list row (a file, a pack): a pressable row, not a `button`. */
const row = (text: string) => {
  const found = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find((each) => each.textContent?.includes(text));
  if (found === undefined) throw new Error(`no row ${text}`);
  return found;
};
const tabs = () => Array.from(document.querySelectorAll('[role="tab"]')).map((each) => `${each.textContent}${each.getAttribute('aria-selected') === 'true' ? '*' : ''}`);
/** Radix activates a tab on mouse down, never on a bare click. */
const openTab = (label: string) => act(() => void (Array.from(document.querySelectorAll('[role="tab"]')).find((each) => each.textContent === label) as HTMLElement).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
const names = () => Array.from(document.querySelectorAll('[role="button"] .code')).map((each) => each.textContent);
const phone = (matches: boolean) => {
  window.matchMedia = ((query: string) => ({ matches, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
};
const type = (selector: string, text: string) =>
  act(() => {
    const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
    if (input === null) throw new Error(`no field ${selector}`);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

const PACKS = {
  packs: [
    { pack: 'arch', title: 'Architecture', standing: 'fresh', files: ['pack.md', 'notes.md'] },
    { pack: 'ui', title: 'UI kit', standing: 'stale', files: ['pack.md'] },
    { pack: 'new', title: 'New pack', standing: 'unverified', files: ['pack.md', 'notes.md'] },
    { pack: 'old', title: 'Old pack', standing: 'orphaned', files: ['pack.md'] },
  ],
};
const PROPOSALS = { proposals: [{ id: 'k1', pack: 'db', summary: 'Database rules', at: 1_796_637_600_000 }, { id: 'k2', pack: 'arch', summary: 'Spam', at: 1_796_637_600_000 }] };
const DONE = { ok: true };

test('the tab lives in the URL: Files by default (and for an unknown tab), a click pushes the tab, a link opens it', async () => {
  const screen = renderDocuments();
  await settle();
  expect(tabs()).toEqual(['Files*', 'Knowledge packs', 'House rules']);
  expect(screen.calls('knowledge.list')).toEqual([]);

  openTab('Knowledge packs');
  expect(window.location.hash).toBe('#/p/p-a/documents?tab=packs');
  expect(tabs()).toEqual(['Files', 'Knowledge packs*', 'House rules']);
  expect(screen.calls('knowledge.list')).toHaveLength(1);

  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  renderDocuments('#/p/p-a/documents?tab=rules');
  await settle();
  expect(tabs()).toEqual(['Files', 'Knowledge packs', 'House rules*']);
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  renderDocuments('#/p/p-a/documents?tab=nope');
  await settle();
  expect(tabs()[0]).toBe('Files*');
});

test('Files lists reports, designs and screenshots newest first, narrows by name and kind, and opens each in the viewer', async () => {
  renderDocuments();
  await settle();
  expect(names()).toEqual(['home.png', 'new.md', 'home.html', 'old.md']); // folders are left out
  expect(row('home.png').textContent).toContain('Screenshot');
  expect(row('home.png').textContent).toMatch(/\d+[a-z]+ ago/); // kept: relative, not an absolute date

  type('input[aria-label="Search files"]', 'HOME');
  expect(names()).toEqual(['home.png', 'home.html']);
  click('Designs');
  expect(names()).toEqual(['home.html']);
  type('input[aria-label="Search files"]', 'zzz');
  expect(document.body.textContent).toContain('No files match.');
  type('input[aria-label="Search files"]', '');
  click('Reports');
  expect(names()).toEqual(['new.md', 'old.md']);
  click('All');

  act(() => row('new.md').click());
  await settle();
  await settle();
  const report = document.querySelector('[role="dialog"]');
  expect(report?.querySelector('h1')?.textContent).toBe('Findings');
  act(() => (report?.querySelector('[aria-label="Close"]') as HTMLButtonElement | null)?.click());
  await settle();

  act(() => row('home.html').click());
  await settle();
  const design = document.querySelector('[role="dialog"]');
  const frame = design?.querySelector('iframe');
  expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
  expect(frame?.hasAttribute('srcdoc')).toBe(true); // read as text, never run under the file route's own CSP
  expect(design?.querySelector('[aria-label="Open raw"]')).toBeNull(); // never launched outside the sandbox
  act(() => (design?.querySelector('[aria-label="Close"]') as HTMLButtonElement | null)?.click());
  await settle();

  act(() => row('home.png').click());
  await settle();
  expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe('/api/file/p-a@records/qa/home.png');
});

test('Knowledge packs show their standing and render the chosen pack file as Markdown', async () => {
  const screen = renderDocuments('#/p/p-a/documents?tab=packs');
  await screen.answer('knowledge.proposals', { proposals: [] });
  await screen.answer('knowledge.list', PACKS);
  expect(document.querySelector('[aria-label="Pending proposals"]')).toBeNull(); // nothing waits: no banner
  const badge = (title: string) => Array.from(row(title).querySelectorAll<HTMLElement>('span')).find((each) => /^(Fresh|Stale|Unverified|Orphaned)$/.test(each.textContent ?? ''));
  expect([badge('Architecture')?.textContent, badge('UI kit')?.textContent]).toEqual(['Fresh', 'Stale']);
  expect([badge('Architecture')?.dataset.tone, badge('UI kit')?.dataset.tone]).toEqual(['completed', 'needs_user']);
  // A pack with content but no commit is calmly unverified, one whose verified commit is gone is orphaned: neither is missing.
  expect(badge('New pack')?.textContent).toBe('Unverified');
  expect(badge('New pack')?.dataset.tone).toBeUndefined();
  expect(badge('Old pack')?.textContent).toBe('Orphaned');
  expect(badge('Old pack')?.dataset.tone).toBe('needs_user');
  expect(screen.calls('knowledge.read')).toEqual([{ pack: 'arch', file: 'pack.md' }]);
  click('notes.md');
  expect(screen.calls('knowledge.read').at(-1)).toEqual({ pack: 'arch', file: 'notes.md' });
  await screen.answer('knowledge.read', { pack: 'arch', text: '# Layers\n\nOne **direction**', links: [] });
  expect(Array.from(document.querySelectorAll('h1')).map((each) => each.textContent)).toContain('Layers');
  expect(document.querySelector('strong')?.textContent).toBe('direction');
});

test('the proposals banner accepts (reading the packs again) or dismisses, and goes once none wait', async () => {
  const screen = renderDocuments('#/p/p-a/documents?tab=packs');
  await screen.answer('knowledge.list', PACKS);
  await screen.answer('knowledge.proposals', PROPOSALS);
  expect(document.querySelector('[aria-label="Pending proposals"]')?.textContent).toContain('Database rules');

  click('Accept');
  expect(screen.calls('knowledge.resolveProposal')).toEqual([{ id: 'k1', accept: true }]);
  await screen.answer('knowledge.resolveProposal', DONE);
  expect(screen.calls('knowledge.list')).toHaveLength(2);
  await screen.answer('knowledge.proposals', { proposals: [PROPOSALS.proposals[1]] });
  expect(button('Accept').disabled).toBe(true); // still busy until every reload is shown: never resolved twice
  await screen.answer('knowledge.list', { packs: [...PACKS.packs, { pack: 'db', title: 'Database', standing: 'fresh', files: ['pack.md'] }] });
  expect(button('Accept').disabled).toBe(false);
  expect(row('Database').textContent).toContain('Fresh'); // the accepted proposal's pack is listed

  click('Dismiss');
  expect(screen.calls('knowledge.resolveProposal').at(-1)).toEqual({ id: 'k2', accept: false });
  await screen.answer('knowledge.resolveProposal', DONE);
  await screen.answer('knowledge.proposals', { proposals: [] });
  expect(screen.calls('knowledge.list')).toHaveLength(2);
  expect(document.querySelector('[aria-label="Pending proposals"]')).toBeNull();
});

test('House rules load, save only once changed, and say when the project was imported from v2', async () => {
  const importedFromV2At = 1_796_637_600_000;
  const screen = renderDocuments('#/p/p-a/documents?tab=rules');
  await screen.answer('roadmap.rules', { content: 'Be kind', importedFromV2At });
  const field = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="House rules"]');
  expect(field()?.value).toBe('Be kind');
  expect(document.body.textContent).toContain(`Imported from v2 on ${new Date(importedFromV2At).toLocaleDateString()}`);
  expect(button('Save').disabled).toBe(true);

  type('textarea[aria-label="House rules"]', 'Be kinder');
  click('Save');
  expect(screen.calls('roadmap.rules').at(-1)).toEqual({ op: 'set', content: 'Be kinder' });
  await screen.answer('roadmap.rules', { content: 'Be kinder', importedFromV2At: null });
  expect(field()?.value).toBe('Be kinder');
  expect(button('Save').disabled).toBe(true);
  expect(document.body.textContent).not.toContain('Imported from v2');
});

test('a phone shortens the tabs, stacks each file under its name, opens a pack as a page Back returns from, and saves rules from the footer', async () => {
  phone(true);
  const screen = renderDocuments();
  await settle();
  expect(tabs()).toEqual(['Files*', 'Packs', 'House rules']);
  expect(row('home.png').textContent).toMatch(/^home\.pngScreenshot · \d+[a-z]+ ago$/);

  openTab('Packs');
  await screen.answer('knowledge.proposals', PROPOSALS);
  await screen.answer('knowledge.list', PACKS);
  expect(document.querySelector('[aria-label="Pending proposals"]')?.textContent).toContain('Database rules');
  act(() => row('UI kit').click());
  expect(window.location.hash).toBe('#/p/p-a/documents?tab=packs&pack=ui');
  expect(screen.calls('knowledge.read')).toEqual([{ pack: 'ui', file: 'pack.md' }]);
  expect(button('Back to Packs')).toBeDefined();
  click('Back to Packs');
  expect(window.location.hash).toBe('#/p/p-a/documents?tab=packs');
  expect(row('UI kit')).toBeDefined();

  openTab('House rules');
  await screen.answer('roadmap.rules', { content: 'Be kind', importedFromV2At: null });
  type('textarea[aria-label="House rules"]', 'Be kinder');
  click('Save');
  expect(screen.calls('roadmap.rules').at(-1)).toEqual({ op: 'set', content: 'Be kinder' });
});

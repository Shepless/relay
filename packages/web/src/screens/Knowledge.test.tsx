// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';
import { ThemePreference } from '../components/theme-preference';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { Knowledge } from './Knowledge';
import { ProjectSettings } from './ProjectSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };

const roots: Root[] = [];

/** `page` on a socket over a fake wire: `calls` reads calls' inputs, `answer` answers the last call of a name. */
function renderKnowledge(page: (socket: RelaySocket) => ReactNode = () => <Knowledge projectId="p-a" />) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider>{page(socket)}</TooltipProvider></TransportProvider>));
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
  vi.unstubAllGlobals();
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const button = (text: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim().startsWith(text) || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string) => act(() => button(text).click());
const tabs = () => Array.from(document.querySelectorAll('[role="radio"]')).map((each) => each.textContent);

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

test('shows the tabs and the packs with their standing, rendering the chosen pack file as Markdown', async () => {
  const screen = renderKnowledge();
  await screen.answer('knowledge.proposals', PROPOSALS);
  expect(tabs()).toEqual(['Packs', 'Proposals 2', 'Reports & Designs']);
  await screen.answer('knowledge.list', PACKS);
  const badge = (title: string) => button(title).querySelector('[data-slot="badge"]');
  expect([badge('Architecture')?.textContent, badge('UI kit')?.textContent]).toEqual(['Fresh', 'Stale']);
  // A pack with content but no commit is calmly unverified, one whose verified commit is gone is orphaned: neither is missing.
  expect(badge('New pack')?.textContent).toBe('Unverified');
  expect(badge('New pack')?.className).toContain('bg-secondary');
  expect(badge('Old pack')?.textContent).toBe('Orphaned');
  expect(badge('Old pack')?.className).toContain('text-warning');
  expect(screen.calls('knowledge.read')).toEqual([{ pack: 'arch', file: 'pack.md' }]);
  click('notes.md');
  expect(screen.calls('knowledge.read').at(-1)).toEqual({ pack: 'arch', file: 'notes.md' });
  await screen.answer('knowledge.read', { pack: 'arch', text: '# Layers\n\nOne **direction**', links: [] });
  expect(document.querySelector('h1')?.textContent).toBe('Layers');
  expect(document.querySelector('strong')?.textContent).toBe('direction');
});

test('accepting a proposal resolves it and reads the packs again; dismissing one does not', async () => {
  const screen = renderKnowledge();
  await screen.answer('knowledge.list', PACKS);
  await screen.answer('knowledge.proposals', PROPOSALS);
  click('Proposals');
  expect(document.body.textContent).toContain('Database rules');

  click('Accept');
  expect(screen.calls('knowledge.resolveProposal')).toEqual([{ id: 'k1', accept: true }]);
  await screen.answer('knowledge.resolveProposal', DONE);
  expect(screen.calls('knowledge.list')).toHaveLength(2);
  await screen.answer('knowledge.proposals', { proposals: [PROPOSALS.proposals[1]] });
  expect(button('Accept').disabled).toBe(true); // still busy until every reload is shown: never resolved twice
  await screen.answer('knowledge.list', { packs: [...PACKS.packs, { pack: 'db', title: 'Database', standing: 'fresh', files: ['pack.md'] }] });
  expect(tabs()[1]).toBe('Proposals 1');
  expect(button('Accept').disabled).toBe(false);

  click('Dismiss');
  expect(screen.calls('knowledge.resolveProposal').at(-1)).toEqual({ id: 'k2', accept: false });
  await screen.answer('knowledge.resolveProposal', DONE);
  await screen.answer('knowledge.proposals', { proposals: [] });
  expect(screen.calls('knowledge.list')).toHaveLength(2);
  expect(document.body.textContent).toContain('No proposals are waiting.');

  click('Packs');
  expect(button('Database').textContent).toContain('Fresh'); // the accepted proposal's pack is listed
});

test('lists reports, designs and screenshots newest first; a report opens as Markdown, a design only in the sandboxed frame and a screenshot as an image', async () => {
  renderKnowledge();
  click('Reports & Designs');
  await settle();
  const listed = Array.from(document.querySelectorAll('[aria-label="Reports, designs and screenshots"] li')).map((each) => each.querySelector('.truncate')?.textContent);
  expect(listed).toEqual(['home.png', 'new.md', 'home.html', 'old.md']); // folders are left out
  expect(document.querySelector('[aria-label="Reports, designs and screenshots"] li')?.textContent).toContain('Screenshot');

  click('new.md');
  await settle();
  await settle();
  const report = document.querySelector('[role="dialog"]');
  expect(report?.querySelector('h1')?.textContent).toBe('Findings');
  act(() => (report?.querySelector('[aria-label="Close"]') as HTMLButtonElement | null)?.click());
  await settle();

  click('home.html');
  await settle();
  const design = document.querySelector('[role="dialog"]');
  const frame = design?.querySelector('iframe');
  expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
  expect(frame?.hasAttribute('srcdoc')).toBe(true); // read as text, never run under the file route's own CSP
  expect(design?.querySelector('[aria-label="Open raw"]')).toBeNull(); // never launched outside the sandbox
  act(() => (design?.querySelector('[aria-label="Close"]') as HTMLButtonElement | null)?.click());
  await settle();

  click('home.png');
  await settle();
  expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe('/api/file/p-a@records/qa/home.png');
});

test('Knowledge and Project Settings say when the project was imported from v2, and say nothing when it never was', async () => {
  const importedFromV2At = 1_796_637_600_000;
  const said = `Imported from v2 on ${new Date(importedFromV2At).toLocaleDateString()}`;
  for (const page of [() => <Knowledge projectId="p-a" />, () => <ProjectSettings projectId="p-a" onRemoved={() => undefined} />]) {
    const imported = renderKnowledge(page);
    await imported.answer('roadmap.rules', { content: '', importedFromV2At });
    expect(document.body.textContent).toContain(said);
    act(() => roots.splice(0).forEach((root) => root.unmount()));
    document.body.innerHTML = '';

    const fresh = renderKnowledge(page);
    await fresh.answer('roadmap.rules', { content: '', importedFromV2At: null });
    expect(document.body.textContent).not.toContain('Imported from v2');
  }
});

test('the app opens Knowledge at #/knowledge', async () => {
  localStorage.clear();
  window.location.hash = '#/knowledge';
  renderKnowledge((socket) => <App socket={socket} themePreference={new ThemePreference({ root: document.documentElement, storage: localStorage, rpc: socket })} />);
  await act(() => import('./Knowledge'));
  expect(document.body.textContent).toContain('Choose a project in the sidebar to see its knowledge and records.');
});

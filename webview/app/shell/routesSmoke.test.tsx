// Route-and-navigation smoke tests: every page, settings tab, drawer and modal of the shell opens from its URL without
// throwing, and every query-param overlay closes and steps Back/Forward to the page under it.
// Reuses the shell's shared fixtures (shellTestKit: the fake DOM and host bridge router.test.tsx's own copies mirror).
import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import type { GitCommitDetail } from '../../../src/shared/contracts/git';
import type { RemovalView } from '../../../src/shared/removal';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import { RelayRoot } from './Shell';
import { routeFromLocation, urlForRoute } from './routes';
import { createSpatialDom, makeShellTestBridge, noop, NOW } from './shellTestKit';

type Dom = ReturnType<typeof createSpatialDom>;
type Probe = { path: string; go(url: string): void; back(): void; forward(): void };
type Node = Dom['container'];

const PROJECT = 'p1';
const SLICE = '.relay/milestones/v1/04-prompts.md';

/** Every page the shell routes to (each settings tab its own page), as the URL that opens it. */
const PAGES = [
  '/all',
  `/p/${PROJECT}`,
  `/p/${PROJECT}/needs`,
  `/p/${PROJECT}/preview`,
  `/p/${PROJECT}/roadmap`,
  `/p/${PROJECT}/board`,
  `/p/${PROJECT}/knowledge`,
  `/p/${PROJECT}/git`,
  `/p/${PROJECT}/settings/general`,
  `/p/${PROJECT}/settings/approvals`,
  `/p/${PROJECT}/settings/tests`,
  `/p/${PROJECT}/settings/logs`,
  '/agents',
  '/agents/Lead',
  '/agents/map',
  '/subscriptions',
  '/efficiency',
  '/efficiency/reports/all',
  '/settings/general',
  '/settings/notifications',
  '/settings/server',
  '/settings/logs',
  '/settings/health',
];

/** Every query-param overlay, opened over the page it belongs on, and the dialog it shows (by its label). */
const OVERLAYS: { name: string; page: string; search: string; dialog: RegExp }[] = [
  { name: 'slice', page: `/p/${PROJECT}/roadmap`, search: `?slice=${encodeURIComponent(SLICE)}`, dialog: /^Slice/ },
  { name: 'commit', page: `/p/${PROJECT}/git`, search: '?commit=3f2a91c', dialog: /^Commit/ },
  { name: 'file', page: `/p/${PROJECT}/board`, search: '?file=src%2Fa.ts', dialog: /a\.ts|File/ },
  { name: 'earlier', page: `/p/${PROJECT}/board`, search: '?earlier=1', dialog: /^Earlier chats$/ },
  { name: 'remove', page: `/p/${PROJECT}/board`, search: '?remove=1', dialog: /^Remove .* from Relay$/ },
  { name: 'add', page: '/all', search: '?add=1', dialog: /^Add project$/ },
];

const COMMIT: GitCommitDetail = { hash: '3f2a91c0', subject: 'Router URLs', body: '', at: NOW, merge: false, files: [{ path: 'src/a.ts', added: 3, removed: 1 }] };
const REMOVAL: RemovalView = { name: 'Demo', folder: '/w', branch: 'main', kept: '~/.relay/projects/p1', milestones: 1, slices: 6, merged: 1, chats: 1, knowledge: 0, backups: 0, unfinished: [], sizes: { store: 0, records: 0, backups: 0, logs: 0, copies: 0, data: 0, total: 0 } };
const TEAM = { runners: ['Claude Code'], topics: [], agents: [{ name: 'Lead', description: 'Coordinator', icon: null, effort: null, mode: null, tier: 'deep', handoffs: [], knowledge: [], maxRounds: 3, readOnly: false, access: 'auto', isDefault: true, nativeSubagents: true, source: 'builtin', canReset: false, checks: [] }], catalog: {} };

/** v1's decisions (`trace:<project folder>:v1`), newest first, the second from Security's question; every view of it asked for is noted. */
const traced: string[] = [];
const TRACE = {
  investigations: [{ id: 'v1/i1', n: 1, question: 'Where are the seams?', mode: 'look', state: 'answered', agent: 'Security', working: null, sessionId: null, askedIn: null, answer: 'Here.', shortAnswer: 'Here', reportPath: null, startedAt: 1, answeredAt: 2, tokens: null, minutes: null }],
  decisions: [{ id: 'v1/d2', n: 2, date: '2026-12-04', sentence: 'One pipeline.', reason: 'Two doubled every fix.', investigationId: 'v1/i1' }, { id: 'v1/d1', n: 1, date: '2026-12-01', sentence: 'Small files.', reason: 'Easier to change.', investigationId: null }],
  investigationTokens: null,
};
const traceOf = (view: string) => (traced.push(view), view.endsWith(':v1') ? TRACE : undefined);

/** The shell's shared test bridge, with the few answers these pages need that its defaults leave empty: a team with an agent, a commit, and what removing the project would do. */
function smokeBridge() {
  const base = makeShellTestBridge() as unknown as Record<string, any>;
  return {
    ...base,
    host: async (name: string, params: unknown) =>
      name === 'host.git.commit' ? { ok: true, value: COMMIT } : name === 'host.project.removal' ? { ok: true, value: REMOVAL } : base.host(name, params),
    peekView: (view: string) => (view === 'team' ? TEAM : view.startsWith('trace:') ? traceOf(view) : base.peekView(view)),
    watchView: (view: string, fn: (value: unknown) => void) => (view === 'team' ? (fn(TEAM), noop) : view.startsWith('trace:') ? (fn(traceOf(view)), noop) : base.watchView(view, fn)),
  } as never;
}

const flush = async () => {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
};
const click = (node: Node) => node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });

suite('Route and navigation smoke: every page and overlay opens and goes Back cleanly', () => {
  let dom: Dom;
  let root: Root;
  let errors: string[];
  let savedError: typeof console.error;
  const probe: { current: Probe | null } = { current: null };

  function RouterProbe() {
    const loc = useLocation();
    const nav = useNavigate();
    probe.current = { path: `${loc.pathname}${loc.search}`, go: (url) => void nav(url), back: () => void nav(-1), forward: () => void nav(1) };
    return null;
  }

  setup(() => {
    dom = createSpatialDom(1440, 900);
    dom.win.relayApp = {
      projects: {
        get: () => ({ shown: PROJECT, project: PROJECT, projects: [{ id: PROJECT, name: 'Demo', root: '/w', up: true, needs: 0, working: 0, problem: null }] }),
        on: () => noop,
        add: noop,
        line: () => ({ postMessage: noop, onMessage: noop, getState: () => null, setState: noop }),
      },
    };
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    root = createRoot(dom.container as unknown as Element);
    errors = [];
    savedError = console.error;
    console.error = (...args: unknown[]) => void errors.push(args.map(String).join(' '));
  });

  teardown(async () => {
    await act(async () => root.unmount());
    console.error = savedError;
    delete dom.win.relayApp;
    registerHostAdapter(null);
    dom.restore();
  });

  async function mount(url: string) {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[url]}>
          <RouterProbe />
          <RelayRoot bridge={smokeBridge()} projectId={PROJECT} />
        </MemoryRouter>,
      );
      await flush();
    });
  }
  async function step(fn: () => void) {
    await act(async () => {
      fn();
      await flush();
    });
  }
  const here = () => probe.current?.path ?? '';
  const dialogs = () => dom.container.ownerDocument.findAll((node) => node.getAttribute('role') === 'dialog').map((node) => node.getAttribute('aria-label') ?? '');
  const assertNoErrors = (where: string) => assert.deepEqual(errors, [], `React reported errors on ${where}`);

  test('every page renders from its URL, stays there, and Back steps through them all in order (every-route-renders)', async () => {
    await mount(PAGES[0]);
    for (const url of PAGES) {
      // each URL round-trips through the route codec, so no page is a dead link
      assert.equal(urlForRoute(routeFromLocation(url)), url, `${url} round-trips through the route codec`);
      await step(() => probe.current?.go(url));
      assert.equal(here(), url, `${url} kept its own URL (no fallback replaced it)`);
      assert.ok(dom.container.textContent.trim().length > 0, `${url} rendered something`);
      assertNoErrors(url);
    }
    for (let i = PAGES.length - 2; i >= 0; i--) {
      await step(() => probe.current?.back());
      assert.equal(here(), PAGES[i], `Back returned to ${PAGES[i]}`);
    }
    await step(() => probe.current?.forward());
    assert.equal(here(), PAGES[1]);
    assertNoErrors('Back/Forward');
  });

  for (const overlay of OVERLAYS) {
    test(`?${overlay.name} opens its overlay, ✕ closes it to the page under it, and Back/Forward reopen and close it (overlays-and-back)`, async () => {
      await mount(overlay.page);
      await step(() => probe.current?.go(`${overlay.page}${overlay.search}`));
      assert.equal(here(), `${overlay.page}${overlay.search}`, 'the overlay URL was kept (its target is valid)');
      const label = dialogs().find((one) => overlay.dialog.test(one));
      assert.ok(label !== undefined, `?${overlay.name} showed its dialog; open: ${JSON.stringify(dialogs())}`);
      await closeDialog(label);
      assert.equal(here(), overlay.page, `closing ?${overlay.name} returned to ${overlay.page}`);
      assert.equal(dialogs().some((one) => overlay.dialog.test(one)), false, 'the overlay is gone');
      await step(() => probe.current?.back());
      assert.equal(here(), `${overlay.page}${overlay.search}`, 'Back reopened the overlay');
      assert.ok(dialogs().some((one) => overlay.dialog.test(one)), 'the overlay shows again');
      await step(() => probe.current?.forward());
      assert.equal(here(), overlay.page, 'Forward closed it again');
      await step(() => probe.current?.back());
      await step(() => probe.current?.back());
      assert.equal(here(), overlay.page, 'Back from the overlay leaves it for the page it was opened on');
      assertNoErrors(`?${overlay.name}`);
    });
  }

  test('the rail has Efficiency, which opens its page (eff-rail)', async () => {
    await mount('/all');
    const rail = dom.container.findAll((node) => node.tagName === 'BUTTON' && /^Efficiency$/.test(node.getAttribute('aria-label') ?? node.textContent))[0];
    assert.ok(rail, 'the rail shows Efficiency');
    await step(() => click(rail));
    assert.equal(here(), '/efficiency');
    assertNoErrors('/efficiency');
  });

  test('under 900px Efficiency is a row of the More sheet, which opens its page (eff-rail)', async () => {
    dom.win.innerWidth = 390;
    await mount('/all');
    const more = dom.container.findAll((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-expanded') !== null && /More/.test(node.textContent))[0];
    assert.ok(more, 'the dock has More');
    await step(() => click(more));
    const row = dom.container.ownerDocument.findAll((node) => node.tagName === 'BUTTON' && node.className === 'sf-sheet-row' && /^Efficiency$/.test(node.textContent))[0];
    assert.ok(row, 'the More sheet has an Efficiency row');
    await step(() => click(row));
    assert.equal(here(), '/efficiency');
    assertNoErrors('/efficiency on a phone');
  });

  test('one Roadmap page: the rail has Roadmap and no Board; /roadmap opens Milestones and /board the Board tab (page-tabs)', async () => {
    await mount(`/p/${PROJECT}/roadmap`);
    const rail = (label: string) => dom.container.findAll((node) => node.tagName === 'BUTTON' && node.className.includes('rl-rb') && node.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent === label);
    assert.ok(rail('Roadmap').length, 'the rail has Roadmap');
    assert.equal(rail('Board').length, 0, 'the rail has no Board button');
    const tabs = () => dom.container.findAll((node) => node.getAttribute('role') === 'tab').map((node) => `${node.textContent}${node.getAttribute('aria-selected') === 'true' ? '*' : ''}`);
    assert.deepEqual(tabs(), ['Milestones*', 'Board']);
    await step(() => click(dom.container.findAll((node) => node.getAttribute('role') === 'tab' && node.textContent === 'Board')[0]));
    assert.equal(here(), `/p/${PROJECT}/board`);
    assert.deepEqual(tabs(), ['Milestones', 'Board*']);
    assert.ok(dom.container.findAll((node) => node.className.split(/\s+/).includes('k-bcol')).length > 0, 'the Board tab shows its columns');
    await step(() => probe.current?.back());
    assert.equal(here(), `/p/${PROJECT}/roadmap`);
    assertNoErrors('the Roadmap page');
  });

  test('with no milestone in the address the default one shows and the address stays; choosing one puts it in the address (page-select)', async () => {
    await mount(`/p/${PROJECT}/roadmap`);
    assert.equal(here(), `/p/${PROJECT}/roadmap`, 'the address did not change');
    assert.ok(dom.container.findAll((node) => node.className === 'k-heading' && node.textContent === 'Foundation').length, 'the default milestone is shown on the right');
    const row = dom.container.findAll((node) => node.className === 'k-ld-row' && /Foundation/.test(node.getAttribute('aria-label') ?? ''))[0];
    assert.ok(row, 'the list has the milestone');
    await step(() => click(row));
    assert.equal(here(), `/p/${PROJECT}/roadmap/v1`);
    const item = dom.container.findAll((node) => node.className === 'mi-row')[0];
    assert.ok(item, 'the right pane lists the milestone\'s items');
    await step(() => click(item));
    assert.match(here(), /^\/p\/p1\/roadmap\/v1\?slice=/, 'a slice row opens the slice drawer');
    assertNoErrors('choosing a milestone');
  });

  test('/roadmap/v1/d2 shows v1 with decision 2 marked; its question link goes to /roadmap/v1/i1 (dec-address)', async () => {
    await mount(`/p/${PROJECT}/roadmap/v1/d2`);
    assert.ok(traced.some((view) => /^trace:.+:v1$/.test(view)), 'the decisions are read from trace:<project folder>:v1');
    const marked = dom.container.findAll((node) => node.className === 'dec' && node.getAttribute('aria-current') === 'true');
    assert.deepEqual(marked.map((node) => node.getAttribute('data-decision')), ['v1/d2']);
    const from = marked[0].findAll((node) => node.tagName === 'BUTTON' && /From Security's question/.test(node.textContent))[0];
    assert.ok(from, 'the link to the question it came from');
    await step(() => click(from));
    assert.equal(here(), `/p/${PROJECT}/roadmap/v1/i1`);
    assert.ok(dialogs().some((label) => /^Question · /.test(String(label))), 'the address\'s question opens its drawer (inv-drawer)');
    const led = dom.container.ownerDocument.findAll((node) => node.tagName === 'BUTTON' && node.className === 'inv-link' && /One pipeline\./.test(node.textContent))[0];
    assert.ok(led, 'the decision it led to is a link in its drawer (inv-chain)');
    await step(() => click(led));
    assert.equal(here(), `/p/${PROJECT}/roadmap/v1/d2`);
    assertNoErrors('a decision in the address');
  });

  test('a question\'s drawer never opens while one of the shell\'s drawers is: a slice or a file (inv-one-drawer)', async () => {
    const question = () => dialogs().filter((label) => /^Question · /.test(String(label)));
    for (const search of [`?slice=${encodeURIComponent(SLICE)}`, '?file=src%2Fa.ts']) {
      await mount(`/p/${PROJECT}/roadmap/v1/i1${search}`);
      assert.ok(dialogs().length > 0, `${search} shows its own drawer`);
      assert.deepEqual(question(), [], `${search} is open: the question's drawer is not`);
    }
    assertNoErrors('a question under another drawer');
  });

  test('?need opens from a Needs card, ✕ closes it back to Needs, and Back/Forward reopen and close it (overlays-and-back)', async () => {
    const page = `/p/${PROJECT}/needs`;
    await mount(page);
    const card = dom.container.findAll((node) => node.tagName === 'BUTTON' && node.textContent.includes('Keep strip per project?'))[0] ?? dom.container.findAll((node) => node.textContent === 'Keep strip per project?')[0];
    assert.ok(card, 'the Needs page lists the question');
    await step(() => click(card));
    const opened = here();
    assert.match(opened, /^\/p\/p1\/needs\?need=/, 'the card opened the ?need= overlay');
    const label = dialogs()[0];
    assert.ok(label !== undefined, 'the need shows in a dialog');
    await closeDialog(label);
    assert.equal(here(), page);
    assert.equal(dialogs().length, 0);
    await step(() => probe.current?.back());
    assert.equal(here(), opened);
    assert.ok(dialogs().length > 0, 'Back reopened the need');
    await step(() => probe.current?.forward());
    assert.equal(here(), page);
    assertNoErrors('?need');
  });

  async function closeDialog(label: string) {
    const dialog = dom.container.ownerDocument.findAll((node) => node.getAttribute('role') === 'dialog' && node.getAttribute('aria-label') === label)[0];
    const close = dialog?.findAll((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'Close')[0];
    assert.ok(close, `the "${label}" dialog has a ✕ Close button`);
    await step(() => click(close));
  }
});

// @vitest-environment jsdom
import type { RpcOutput } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { pendingLeadDraft, setPendingLeadDraft } from '../components/architecture/lead-draft-handoff';
import { resolveMapData, type MapData } from '../components/architecture/system-map-data';
import { layoutMapWithElk } from '../components/architecture/system-map-layout';
import { SystemMapCanvas } from '../components/architecture/SystemMapCanvas';
import { navigate } from '../layouts/nav';
import { pageRoot, renderOnWire, unmountPages } from '../transport/fake-wire';
import { TooltipProvider } from '../ui/tooltip';
import { Architecture } from './Architecture';

vi.mock('../components/architecture/system-map-layout', async (original) => {
  const actual = await original<typeof import('../components/architecture/system-map-layout')>();
  return { ...actual, layoutMapWithElk: vi.fn(actual.layoutMapWithElk) };
});

type ArchView = RpcOutput<'architecture.get'>;

const NOW = Date.now();

const setPhone = (matches: boolean) => {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('767') || query.includes('655') || query.includes('639') ? matches : false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
};

const fileMetric = (
  path: string, name: string, partId: string, folder: string, lines: number,
  edits: number, failedBuilds: number, tone: 'calm' | 'watch' | 'trouble', subtitle: string,
) => ({ path, name, partId, folder, lines, complexity: 1, edits, failedBuilds, imports: [], importedByCount: 0, tone, subtitle });

const sampleView = (over: Partial<ArchView> = {}): ArchView => ({
  enabled: true,
  autoRefresh: true,
  lastAutoRefreshAt: null,
  schedule: { mode: 'event', event: 'after_merge' },
  nextRunAt: null,
  hasSnapshot: true,
  commitSha: 'abc1234',
  reviewCommitId: 'abc1234',
  historyUnavailable: false,
  hasBuildHistory: true,
  truncated: false,
  windowDays: 30,
  scannedAt: NOW - 4 * 60_000,
  fileCount: 515,
  healthPct: 94,
  watchPct: 4,
  troublePct: 2,
  troubleCount: 4,
  watchCount: 2,
  cycleCount: 0,
  cycles: [],
  outdatedDocCount: 1,
  outdatedDocs: [{ path: 'docs/v3-storage.md', title: 'Storage', reason: 'stale', detail: 'Lists 31 tables', daysOld: 12 }],
  changedFiles: 3,
  changedFilesSinceReview: 3,
  changedPathsSinceReview: ['runner.ts', 'subscriptions.ts', 'hub.ts'],
  systemSummary: 'Web App talks to Host Server over one live connection. Each project runs in its own Project Engine.',
  review: { reviewCommitId: 'abc1234', reviewedAt: NOW - 4 * 60_000, model: 'sonnet', systemSummary: 'Web App talks to Host Server.' },
  parts: [
    { id: 'web', name: 'Web App', path: 'packages/web', fileCount: 210, totalLines: 20_000, troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean', summary: 'Screens, live updates & previews', topFiles: [fileMetric('packages/web/src/Work.tsx', 'Work.tsx', 'web', 'src', 620, 3, 0, 'calm', '620 lines · Stable')] },
    { id: 'server', name: 'Host Server', path: 'packages/server', fileCount: 64, totalLines: 9_000, troubleCount: 1, watchCount: 0, tone: 'trouble', statusLabel: '1 trouble spot', summary: 'Sign-in, AI accounts & web sockets', topFiles: [fileMetric('packages/server/src/subscriptions.ts', 'subscriptions.ts', 'server', 'src', 706, 9, 3, 'trouble', '706 lines · 3 failed builds')] },
    {
      id: 'engine', name: 'Project Engine', path: 'packages/engine', fileCount: 142, totalLines: 18_000, troubleCount: 3, watchCount: 1, tone: 'watch', statusLabel: '3 trouble spots', summary: 'Builds slices, runs tests & chats',
      topFiles: [
        fileMetric('packages/engine/src/runner.ts', 'runner.ts', 'engine', 'src', 842, 14, 4, 'trouble', '842 lines · 4 failed builds'),
        fileMetric('packages/engine/src/tools.ts', 'tools.ts', 'engine', 'src', 520, 12, 0, 'watch', 'Edited together 11 of 12 times'),
        fileMetric('packages/engine/src/router.ts', 'router.ts', 'engine', 'src', 480, 2, 0, 'calm', '480 lines · Stable'),
      ],
    },
    { id: 'storage', name: 'Database & Files', path: 'packages/storage', fileCount: 58, totalLines: 7_000, troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean', summary: 'SQLite tables & saved project files', topFiles: [fileMetric('packages/storage/src/migrator.ts', 'migrator.ts', 'storage', 'src', 930, 1, 0, 'calm', '930 lines · Stable')] },
    { id: 'contract', name: 'Shared Types', path: 'packages/contract', fileCount: 41, totalLines: 4_000, troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean', summary: 'Data shapes shared by every part', topFiles: [fileMetric('packages/contract/src/lifecycle.ts', 'lifecycle.ts', 'contract', 'src', 120, 1, 0, 'calm', 'Stable')] },
  ],
  links: [
    { from: 'web', to: 'server', count: 12, busy: false },
    { from: 'server', to: 'engine', count: 24, busy: true },
    { from: 'server', to: 'storage', count: 9, busy: false },
    { from: 'engine', to: 'storage', count: 31, busy: true },
    { from: 'web', to: 'contract', count: 40, busy: false },
  ],
  tiers: [
    { id: 'client', order: 1, label: 'Client', subtitle: 'Browser & phone' },
    { id: 'service', order: 2, label: 'Host control plane', subtitle: 'One per machine' },
    { id: 'core', order: 3, label: 'Project execution', subtitle: 'One per project' },
    { id: 'foundation', order: 4, label: 'Storage & shared contract', subtitle: 'On disk · used by all' },
  ],
  roles: [
    { id: 'web', tierId: 'client', kind: 'internal', optional: false, name: 'Web App & PWA', summary: 'Owns live screens & previews', paths: ['packages/web'], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], troubleCount: 0, watchCount: 1, tone: 'watch', statusLabel: '1 worth a look', partId: 'web' },
    { id: 'server', tierId: 'service', kind: 'internal', optional: false, name: 'Host Server & Auth', summary: 'Owns sign-in & CPU leases', paths: ['packages/server'], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], troubleCount: 1, watchCount: 0, tone: 'watch', statusLabel: '1 trouble spot', partId: 'server' },
    { id: 'docker', tierId: 'service', kind: 'external', optional: true, name: 'Docker Sidecar', summary: 'Optional container builder', paths: [], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean', partId: null },
    { id: 'engine', tierId: 'core', kind: 'internal', optional: false, name: 'Project Engine', summary: 'Runs pipelines & Lead Chat', paths: ['packages/engine'], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], troubleCount: 3, watchCount: 0, tone: 'trouble', statusLabel: '3 trouble spots', partId: 'engine' },
    { id: 'ai-cli', tierId: 'core', kind: 'external', optional: true, name: 'AI CLI Runners', summary: 'Claude, Codex & AGY sessions', paths: [], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'External tools', partId: null },
    { id: 'storage', tierId: 'foundation', kind: 'internal', optional: false, name: 'SQLite & Blob Store', summary: 'Single-writer WAL tables', paths: ['packages/storage'], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean', partId: 'storage' },
    { id: 'contract', tierId: 'foundation', kind: 'shared', optional: false, name: 'Shared Contract', summary: 'Typed RPCs & parity', paths: ['packages/contract'], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean', partId: 'contract' },
  ],
  flows: [
    { id: 'web->server', fromRoleId: 'web', toRoleId: 'server', label: 'Live Views & RPCs (/ws)', busy: false, verified: true },
    { id: 'server->docker', fromRoleId: 'server', toRoleId: 'docker', label: 'Docker socket', busy: false, dashed: true, verified: false },
    { id: 'server->engine', fromRoleId: 'server', toRoleId: 'engine', label: 'Supervised IPC + leases', busy: false, verified: false },
    { id: 'engine->ai-cli', fromRoleId: 'engine', toRoleId: 'ai-cli', label: 'ACP + stdio MCP', busy: true, verified: false },
    { id: 'engine->storage', fromRoleId: 'engine', toRoleId: 'storage', label: 'WAL + >2 KB blobs', busy: false, verified: true },
  ],
  patterns: [
    { id: 'push-views', category: 'Live state', title: 'Push-only typed views', rule: 'Screens subscribe over WebSocket instead of polling.', files: ['views/hub.ts', 'transport/react.tsx'], status: 'good', driftCount: 0, driftingFiles: [] },
    { id: 'one-job', category: 'Module structure', title: 'One job per orchestrator (< 600 lines)', rule: 'Core files stay focused instead of mixing unrelated jobs.', files: ['pipeline/runner.ts'], status: 'mixed', driftCount: 4, driftingFiles: ['previews/manager.ts', 'pipeline/adapters.ts', 'ChatFeed.tsx', 'SystemSettings.tsx'] },
  ],
  patternSummary: { goodCount: 1, rethinkCount: 0, mixedCount: 1, totalCount: 2 },
  coChangeGroups: [],
  findings: [
    {
      key: 'sub-trouble',
      kind: 'too_much_in_one_file',
      label: 'Too much in one file',
      severity: 'trouble',
      subject: 'subscriptions.ts',
      path: 'packages/server/src/subscriptions.ts',
      partId: 'server',
      why: 'Sign-in, plan limits and billing checks all live in one file, so small edits keep breaking builds.',
      stats: '706 lines · 3 failed builds',
      linkedFiles: [],
      actionLabel: 'Fix with Lead',
      keptAsIs: false,
      note: null,
    },
  ],
  history: [
    { scannedAt: NOW - 20 * 86_400_000, commitSha: '1111111', findingCount: 3, healthPct: 90, watchPct: 6, troublePct: 4, troubleCount: 6, watchCount: 3, fileCount: 500 },
    { scannedAt: NOW - 10 * 86_400_000, commitSha: '2222222', findingCount: 2, healthPct: 92, watchPct: 5, troublePct: 3, troubleCount: 5, watchCount: 2, fileCount: 510 },
    { scannedAt: NOW - 4 * 60_000, commitSha: 'abc1234', findingCount: 1, healthPct: 94, watchPct: 4, troublePct: 2, troubleCount: 4, watchCount: 2, fileCount: 515 },
  ],
  checking: { active: false, total: 0, done: 0, files: [], startedAt: null, error: null },
  ...over,
});

const emptyView = (over: Partial<ArchView> = {}): ArchView => sampleView({
  autoRefresh: true,
  lastAutoRefreshAt: null,
  schedule: { mode: 'event', event: 'after_merge' },
  nextRunAt: null,
  hasSnapshot: false,
  commitSha: null,
  reviewCommitId: null,
  scannedAt: null,
  fileCount: 0,
  healthPct: 100,
  watchPct: 0,
  troublePct: 0,
  troubleCount: 0,
  watchCount: 0,
  outdatedDocCount: 0,
  outdatedDocs: [],
  changedFiles: 0,
  changedFilesSinceReview: 0,
  changedPathsSinceReview: [],
  systemSummary: null,
  review: null,
  parts: [],
  links: [],
  tiers: [],
  roles: [],
  flows: [],
  patterns: [],
  patternSummary: { goodCount: 0, rethinkCount: 0, mixedCount: 0, totalCount: 0 },
  findings: [],
  history: [],
  ...over,
});

const body = (selector: string) => Array.from(document.body.querySelectorAll<HTMLElement>(selector));
const click = (node: Element | null | undefined) => act(() => void node?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
const btn = (label: string) => body('button').find((el) => el.textContent?.trim() === label);

beforeAll(() => {
  // jsdom has no layout: React Flow only needs these to exist; every size it draws with comes from the layout.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.DOMMatrixReadOnly ??= class { m22 = 1; constructor() {} } as unknown as typeof DOMMatrixReadOnly;
});

/** Code opens on Source, so the Architecture tests ask for Architecture unless they name a mode. */
const renderPage = (phone = false, query = '') => {
  setPhone(phone);
  const params = new URLSearchParams(query);
  if (!params.has('mode')) params.set('mode', 'architecture');
  window.location.hash = `#/p/p-a/architecture?${params}`;
  return renderOnWire(<Architecture projectId="p-a" />);
};

afterEach(() => {
  unmountPages();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setPendingLeadDraft('p-a', null);
  window.location.hash = '';
  delete (window as Partial<Window>).matchMedia;
});

const finding = (key: string, severity: ArchView['findings'][number]['severity'], subject: string): ArchView['findings'][number] => ({
  ...sampleView().findings[0]!, key, severity, subject, path: `packages/server/src/${subject}`,
});
const text = () => document.body.textContent ?? '';

const noticesButton = () => document.body.querySelector('[aria-label="Architecture notices"]');
const openNotices = () => click(noticesButton());
const technical = (scope: Element | null) => click(Array.from(scope!.querySelectorAll('button')).find((el) => el.textContent === 'Technical details'));

const tabLabels = () => body('[role="tab"]').map((el) => el.textContent);
const node = (id: string) => document.body.querySelector<HTMLButtonElement>(`[data-role-node="${id}"]`)!;
const press = (el: Element | null | undefined) => act(() => void el?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
const tab = (label: string) => body('[role="tab"]').find((el) => el.textContent?.startsWith(label));

test('three tabs follow the URL, count open issues and never show a coverage notice', async () => {
  const screen = renderPage(false);
  expect(document.body.querySelector('[aria-busy="true"]')).not.toBeNull();
  await screen.answer('architecture.get', sampleView({ truncated: true, historyUnavailable: true, hasBuildHistory: false }));

  expect(tabLabels()).toEqual(['System Map', 'Design & Patterns', 'Issues1']);
  expect(text()).not.toContain("What this map doesn't cover");
  expect(document.body.querySelector('[data-map-layout="canvas"]')).not.toBeNull();
  press(tab('Design'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture&tab=patterns');
  expect(document.body.querySelector('[data-pattern-id="push-views"]')).not.toBeNull();
  press(tab('Issues'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture&tab=issues');
  expect(document.body.querySelector('[data-finding-key="sub-trouble"]')).not.toBeNull();
});

test('phones label the tabs briefly, list the parts by layer and open one in a bottom sheet', async () => {
  // Stands in for the stylesheet, read live as a browser does: Radix keeps a closing dialog only while a close animation runs.
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => ({ get animationName() { return el.getAttribute('data-state') === 'closed' ? 'sheet-out' : 'none'; }, display: 'block', getPropertyValue: () => '' }) as unknown as CSSStyleDeclaration);
  const screen = renderPage(true);
  await screen.answer('architecture.get', sampleView());

  expect(tabLabels()).toEqual(['Map', 'Patterns', 'Issues1']);
  expect(document.body.querySelector('[data-slot="mobile-tab-bar"]')).not.toBeNull();
  expect(body('[data-map-layers] [data-role-node]')).toHaveLength(7);
  click(node('engine'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture&part=engine');
  const sheet = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
  expect(sheet()?.textContent).toContain('Connects to');

  act(() => void sheet()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  await act(() => vi.waitFor(() => expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture')));
  // Still mounted, playing its exit.
  expect(sheet()?.dataset.state).toBe('closed');
});

const segment = (group: string, label: string) => body(`[aria-label="${group}"] button`).find((el) => el.textContent === label);
const layers = () => body('[data-map-layers] section').map((each) => each.getAttribute('aria-label'));

test('the map opens straight onto the diagram; the summary is read in the audit details', async () => {
  const screen = renderPage(false);
  const journeys = [{ id: 'chat', title: 'Chatting with Lead', steps: ['web', 'server', 'engine'].map((roleId) => ({ roleId, summary: 'Next' })) }];
  await screen.answer('architecture.get', sampleView({ journeys }));

  expect(document.body.querySelector('[aria-label="How it works"]')).toBeNull();
  expect(text()).not.toContain('Chatting with Lead');
  expect(text()).not.toContain('over one live connection');

  click(btn('Updated 4m ago'));
  expect(text()).toContain('Web App talks to Host Server over one live connection.');
});

test('a narrow phone lists the layers ending in Common modules, and switches to the full diagram with zoom', async () => {
  const screen = renderPage(true);
  await screen.answer('architecture.get', sampleView());
  expect(document.body.querySelector('.react-flow')).toBeNull();
  expect(document.body.querySelector('[aria-label="Map controls"]')).toBeNull();
  expect(layers()).toEqual(['Client', 'Host control plane', 'Project execution', 'Storage & shared contract', 'Common modules', 'External services']);
  expect(body('[data-map-hop]').map((each) => each.textContent)).toEqual(['↓Live Views & RPCs (/ws)', '↓Supervised IPC + leases', '↓WAL + >2 KB blobs']);
  expect(text()).not.toContain('Behind the scenes');

  click(segment('Map view', 'Full diagram'));
  expect(document.body.querySelector('[data-map-layers]')).toBeNull();
  expect(document.body.querySelector('[data-map-band="__common__"]')?.textContent).toBe('Common modulesShared across the project');
  expect(document.body.querySelector('[aria-label="Map controls"]')?.textContent).toContain('100%Fit');
});

/** jsdom has no layout: the canvas is 1040px wide, less the details panel's 360px when that docks. */
function stubCanvasSizes(docks: boolean) {
  const panel = () => document.body.querySelector('aside[aria-label$="details"]');
  const width = () => 1040 - (docks && panel() ? 360 : 0);
  const observers = new Set<() => void>();
  let frames: FrameRequestCallback[] = [];
  vi.stubGlobal('ResizeObserver', class {
    readonly sizes = new Map<HTMLElement, number>();
    readonly report: () => void;
    constructor(callback: ResizeObserverCallback) {
      this.report = () => {
        const resized = [...this.sizes].filter(([target, size]) => target.offsetWidth !== size).map(([target]) => target);
        resized.forEach((target) => this.sizes.set(target, target.offsetWidth));
        if (resized.length > 0) callback(resized.map((target) => ({ target }) as unknown as ResizeObserverEntry), this as unknown as ResizeObserver);
      };
      observers.add(this.report);
    }
    observe(target: HTMLElement) { this.sizes.set(target, -1); }
    unobserve(target: HTMLElement) { this.sizes.delete(target); }
    disconnect() { observers.delete(this.report); }
  });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames[id - 1] = () => undefined; });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('react-flow__node') ? Number.parseFloat(this.style.width) : width();
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(800);
  /** As a browser does: a frame's callbacks run first, then resize observers report what changed size. */
  const settle = async () => {
    for (let frame = 0; frame < 6; frame += 1) {
      await act(async () => {
        const due = frames;
        frames = [];
        due.forEach((callback) => callback(0));
        observers.forEach((report) => report());
      });
    }
  };
  const viewport = () => document.body.querySelector<HTMLElement>('.react-flow__viewport')!.style.transform;
  const cards = () => body('.react-flow__node').map((each) => each.style.transform);
  return { settle, viewport, cards };
}

test.each([['docked beside', true], ['floating over', false]])('details %s the map re-fit it clear of the panel, and moving between parts keeps the zoom', async (_, docks) => {
  const { settle, viewport, cards } = stubCanvasSizes(docks);
  const rightEdge = (id: string) => {
    const [, x, zoom] = /translate\(([-\d.]+)px.*scale\(([\d.]+)\)/.exec(viewport())!.map(Number) as [number, number, number];
    const box = document.body.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;
    const left = Number(/translate\(([-\d.]+)px/.exec(box.style.transform)![1]);
    return x + (left + Number.parseFloat(box.style.width)) * zoom;
  };
  const rightmost = () => Math.max(...body('.react-flow__node-part').map((each) => rightEdge(each.dataset.id!)));

  const screen = renderPage(false);
  if (docks) window.matchMedia = ((query: string) => ({ matches: query.includes('1240'), addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  const view = sampleView();
  const shared = ['web', 'engine', 'storage'].map((id) => ({ id: `${id}->contract`, fromRoleId: id, toRoleId: 'contract', label: 'Shared types (3)', busy: false, verified: true }));
  await screen.answer('architecture.get', { ...view, flows: [...view.flows!, ...shared] });
  await settle();
  expect(rightmost()).toBeGreaterThan(680);
  expect(node('engine').dataset.compact).toBeUndefined();

  click(node('docker'));
  await settle();
  // The narrower map takes the compact cards, which lay out again before the fit.
  await act(async () => { await vi.mocked(layoutMapWithElk).mock.results.at(-1)!.value; });
  await settle();
  expect(node('engine').dataset.compact).toBe('true');
  expect(rightmost()).toBeLessThanOrEqual(680);
  const fitted = viewport();
  const placed = cards();

  click(body('button[aria-label="Zoom out"]')[0]);
  await settle();
  const zoomed = viewport();
  expect(zoomed).not.toBe(fitted);
  for (const id of ['engine', 'storage']) {
    click(node(id));
    await settle();
    expect(viewport()).toBe(zoomed);
    expect(cards()).toEqual(placed);
  }
});

test('live updates keep the layout and the owner\'s zoom; only a new structure lays out and fits again', async () => {
  const { settle, viewport, cards } = stubCanvasSizes(false);
  const elk = vi.mocked(layoutMapWithElk);
  elk.mockClear();
  setPhone(false);
  const root = pageRoot();
  const show = (data: MapData) => act(async () => root.render(<TooltipProvider><SystemMapCanvas data={data} selectedId={null} onSelect={() => undefined} /></TooltipProvider>));
  const laidOut = async () => {
    await act(async () => { await elk.mock.results.at(-1)!.value; });
    await settle();
  };
  const data = resolveMapData(sampleView());
  await show(data);
  const fallback = cards();
  await laidOut();
  const placed = cards();
  expect(placed).not.toEqual(fallback);
  click(body('button[aria-label="Zoom out"]')[0]);
  await settle();
  const zoomed = viewport();

  const roles = data.roles.map((role) => (role.id === 'engine' ? { ...role, statusLabel: '9 trouble spots', troubleCount: 9 } : role));
  await show({ ...data, roles });
  await settle();
  expect(elk).toHaveBeenCalledTimes(1);
  expect(cards()).toEqual(placed);
  expect(viewport()).toBe(zoomed);
  expect(node('engine').textContent).toContain('9 high priority');

  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const real = await vi.importActual<typeof import('../components/architecture/system-map-layout')>('../components/architecture/system-map-layout');
  elk.mockImplementationOnce(async (...args) => { await gate; return real.layoutMapWithElk(...args); });
  await show({ ...data, roles: [...roles, { ...roles[0]!, id: 'cli', name: 'CLI' }] });
  await settle();
  expect(elk).toHaveBeenCalledTimes(2);
  expect(cards()).toEqual(placed);
  expect(viewport()).toBe(zoomed);

  release();
  await laidOut();
  expect(cards()).toHaveLength(placed.length + 1);
  expect(viewport()).not.toBe(zoomed);
});

test('cards read as name, one job and health, with no file paths; external ones are dashed', async () => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView());

  expect(node('engine').getAttribute('aria-label')).toBe('Project Engine, 3 high priority');
  expect(node('engine').textContent).toBe('Project EngineRuns pipelines & Lead Chat3 high priority');
  expect(node('storage').textContent).toContain('All good');
  expect(node('docker').dataset.external).toBe('true');
  expect(body('[data-role-node]').map((each) => each.textContent).join()).not.toContain('packages/');
});

test('common modules are cards in the diagram and open the same details', async () => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView());

  expect(text()).not.toContain('Behind the scenes');
  click(node('contract'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture&part=contract');
  expect(node('contract').getAttribute('aria-pressed')).toBe('true');
  expect(document.body.querySelector('aside[aria-label="Shared Contract details"]')?.textContent).toContain('Common modules');
});

const detailView = sampleView({
  roles: sampleView().roles!.map((role) => (role.id === 'engine' ? {
    ...role,
    owns: [{ label: 'Worktrees & merge queue' }],
    staysOutOf: [{ label: 'Sign-in', detail: 'Host Server' }],
    subModules: [{ name: 'Slice Pipeline', fileCount: 36 }],
    patternIds: ['one-job'],
  } : role)),
  findings: [
    { ...sampleView().findings[0]!, key: 'eng', path: 'packages/engine/src/runner.ts', partId: 'engine', why: 'Too many jobs.', quoteLine: 12 },
    ...sampleView().findings,
  ],
});

test('selecting a part opens its details; boundaries select, patterns and issues jump tabs, Fix with Lead drafts', async () => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', detailView);
  expect(document.body.querySelector('aside[aria-label$="details"]')).toBeNull();

  click(node('engine'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture&part=engine');
  expect(node('engine').getAttribute('aria-pressed')).toBe('true');
  const panel = () => document.body.querySelector('aside[aria-label$="details"]')!;
  for (const fact of ['Worktrees & merge queue', 'Sign-in: Host Server', 'One job per orchestrator', 'Inconsistent', 'Too many jobs.']) {
    expect(panel().textContent).toContain(fact);
  }
  expect(panel().textContent).not.toContain('packages/engine');
  technical(panel());
  for (const fact of ['packages/engine', 'Slice Pipeline (36)', 'packages/engine/src/runner.ts:12']) expect(panel().textContent).toContain(fact);
  expect(body('[data-part-finding]').map((el) => el.dataset.partFinding)).toEqual(['eng']);

  click(body('[data-part-link="storage"]')[0]);
  expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture&part=storage');
  // Closing steps back to the entry the sidebar opened, which the browser does a task later.
  click(body('button[aria-label="Close details"]')[0]);
  await act(() => vi.waitFor(() => expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture')));
  expect(document.body.querySelector('aside[aria-label$="details"]')).toBeNull();

  click(node('engine'));
  click(body('[data-part-pattern="one-job"]')[0]);
  expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture&tab=patterns&part=engine');
  const card = document.body.querySelector<HTMLElement>('[data-pattern-id="one-job"]')!;
  expect(card.dataset.highlighted).toBe('true');
  expect(document.activeElement).toBe(card);
  press(tab('System Map'));
  click(btn('See details'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture&tab=issues&part=engine');
  expect(body('[data-finding-key] button[aria-expanded="true"]').map((el) => el.closest<HTMLElement>('[data-finding-key]')!.dataset.findingKey)).toContain('eng');
  expect(document.body.querySelector('[data-finding-key="sub-trouble"] button')?.getAttribute('aria-expanded')).toBe('false');
  press(tab('System Map'));
  click(btn('Fix with Lead'));
  expect(pendingLeadDraft('p-a')).toContain('Too many jobs.');
});

test('an update leaves the map and tabs usable under a progress bar with Cancel', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView());

  click(btn('Update'));
  expect(screen.calls('architecture.act')).toEqual([{ op: 'scan' }]);
  expect(btn('Update')).toBeUndefined();
  await screen.answer('architecture.act', sampleView());
  expect(screen.calls('architecture.act')).toEqual([{ op: 'scan' }, { op: 'analyze' }]);

  act(() => { vi.advanceTimersByTime(1_500); });
  await screen.answer('architecture.get', sampleView({ checking: { active: true, total: 4, done: 1, files: [], startedAt: NOW, error: null } }));
  expect(document.body.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('25');
  expect(body('[data-role-node]')).toHaveLength(7);
  expect(body('[role="tab"]')).toHaveLength(3);
  expect(document.body.querySelector('[role="status"]')).toBeNull();

  const steps = [{ id: 'read', label: 'Reviewing 3 parts · 4 of 9 done', status: 'running' as const, detail: '55%' }];
  act(() => { vi.advanceTimersByTime(1_500); });
  await screen.answer('architecture.get', sampleView({ checking: { active: true, depth: 'deep', total: 4, done: 1, files: [], startedAt: NOW, error: null, steps, progressPct: 55 } }));
  expect(document.body.querySelector('[role="status"]')?.textContent).toBe('Deep audit · Reviewing 3 parts · 4 of 9 done· 55%');
  expect(body('[data-role-node]')).toHaveLength(7);
  click(btn('Cancel'));
  expect(screen.calls('architecture.act').at(-1)).toEqual({ op: 'cancel' });
});

test('a failed AI review reads in plain words and offers the Lead model setting', async () => {
  const screen = renderPage(false);
  const failed = sampleView({ checking: { active: false, total: 0, done: 0, files: [], startedAt: null, error: '429 usage limit reached {"request_id":"req_9"}' } });
  await screen.answer('architecture.get', failed);
  const alert = () => document.body.querySelector('[role="alert"]');
  expect(alert()).toBeNull();
  openNotices();
  expect(alert()?.textContent).toContain('The AI model has hit its usage limit.');
  expect(alert()?.textContent).toContain("You're seeing the last good map.");
  expect(body('[data-role-node]')).toHaveLength(7);
  expect(text()).not.toContain('req_9');

  click(btn('Retry'));
  expect(dialog()).toBeNull();
  await screen.answer('architecture.act', sampleView());
  expect(noticesButton()).toBeNull();
  await screen.fail('architecture.act', 'Architecture review returned invalid JSON.');
  await screen.answer('architecture.get', sampleView());
  openNotices();
  expect(alert()?.textContent).toContain('The AI sent back an incomplete answer.');

  click(btn('Retry'));
  await screen.answer('architecture.act', failed);
  await screen.answer('architecture.act', failed);
  openNotices();
  click(btn('Use another model'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture&settings=general.lead');
});

type Plan = NonNullable<ArchView['deepPlan']>;
const PLAN_ID = 'a'.repeat(64);
const ARCHITECT = { runner: 'codex', model: 'gpt-6.3-astra' } as const;
const READER = { runner: 'claude', model: 'claude-sonnet-5-6' } as const;
const deepPlan = (over: Partial<Plan> = {}): Plan => ({
  state: 'ready', planId: PLAN_ID, reason: null, commitSha: 'abc1234', files: 798, sourceBytes: 4_000_000, chunks: 6, savedChunks: 0,
  readerStarts: 6, architectStarts: 4, maxParallel: 3, maxChunks: 32, automaticMaxChunks: 8, architect: ARCHITECT, reader: READER, ...over,
});

const openUpdateMenu = () => {
  const trigger = document.body.querySelector('[aria-label="Update options"]')!;
  act(() => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
};
const menuItem = (label: string) => body('[role="menuitem"]').find((el) => el.textContent?.startsWith(label));
const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');

async function askDeepAudit(phone = false) {
  const screen = renderPage(phone);
  await screen.answer('architecture.get', sampleView());
  openUpdateMenu();
  click(menuItem('Deep audit'));
  return screen;
}

test.each([false, true])('a Deep audit over 8 groups waits for the plan to be confirmed (phone: %s)', async (phone) => {
  const screen = await askDeepAudit(phone);
  expect(dialog()?.textContent).toContain('Planning the Deep audit');
  await screen.answer('architecture.act', sampleView({ deepPlan: deepPlan({ state: 'confirm', chunks: 18, savedChunks: 2 }) }));
  expect(dialog()?.textContent).toContain('Source files798Folder groups18 · 2 already savedArchitectGPT-6.3 AstraCode readersClaude Sonnet 5.6');
  expect(screen.calls('architecture.act')).toEqual([{ op: 'planDeep' }]);

  click(btn('Start Deep audit'));
  expect(dialog()).toBeNull();
  expect(screen.calls('architecture.act')).toEqual([{ op: 'planDeep' }, { op: 'analyze', depth: 'deep', planId: PLAN_ID }]);
});

test('a repository over the limit is explained and cannot be started', async () => {
  const screen = await askDeepAudit();
  const reason = 'A Deep audit of this project needs 40 reading groups; the limit is 32. Use a Fast review.';
  await screen.answer('architecture.act', sampleView({ deepPlan: deepPlan({ state: 'blocked', planId: null, chunks: 40, reason }) }));
  expect(dialog()?.textContent).toContain(reason);
  expect(btn('Start Deep audit')).toBeUndefined();
  click(btn('Close'));
  expect(dialog()).toBeNull();
  expect(screen.calls('architecture.act')).toEqual([{ op: 'planDeep' }]);
});

test('a plan that changed before it started is shown again, not as a failed update', async () => {
  const screen = await askDeepAudit();
  await screen.answer('architecture.act', sampleView({ deepPlan: deepPlan({ state: 'confirm', chunks: 12 }) }));
  click(btn('Start Deep audit'));
  const reason = 'The plan has changed since it was shown. Check the new plan, then start it.';
  const next = 'b'.repeat(64);
  await screen.answer('architecture.act', sampleView({
    deepPlan: deepPlan({ state: 'confirm', chunks: 13, planId: next, reason }),
    checking: { ...sampleView().checking, depth: 'deep' },
  }));
  expect(dialog()?.textContent).toContain(reason);
  expect(text()).not.toContain("Couldn't finish the update");
  click(btn('Start Deep audit'));
  expect(screen.calls('architecture.act').at(-1)).toEqual({ op: 'analyze', depth: 'deep', planId: next });
});

test('a plan that could not be made offers a retry, and a reply to a closed dialog starts nothing', async () => {
  const screen = await askDeepAudit();
  await screen.fail('architecture.act', 'engine restarting');
  expect(dialog()?.textContent).toContain("Couldn't plan the Deep audit");
  click(btn('Try again'));
  click(btn('Cancel'));
  await screen.answer('architecture.act', sampleView({ deepPlan: deepPlan() }));
  expect(screen.calls('architecture.act')).toEqual([{ op: 'planDeep' }, { op: 'planDeep' }]);
});

test('the Update menu links to the audit models in Settings', async () => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView());
  openUpdateMenu();
  click(menuItem('Change audit models…'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture&settings=general.lead');
});

test.each([false, true])('a running Deep audit names the working side and the folders read side by side (phone: %s)', async (phone) => {
  const screen = renderPage(phone);
  const audit = { chunks: 18, completedChunks: 7, activeReaders: 3, covered: 300, files: 798, role: 'reader' as const };
  const steps = [{ id: 'read', label: 'Reading web (8 of 18)…', status: 'running' as const }];
  const checking = { ...sampleView().checking, active: true, depth: 'deep' as const, startedAt: NOW, progressPct: 58, steps, audit, ...READER };
  await screen.answer('architecture.get', sampleView({ checking }));
  expect(text()).toContain('Code readers·Claude Sonnet 5.6');
  expect(document.body.querySelector('[role="status"]')?.textContent).toBe('Deep audit · Reading 3 folders in parallel (7 of 18 done)· 58%');
});

test.each([
  { name: 'two models', reader: READER, expected: 'ArchitectGPT-6.3 AstraCode readersClaude Sonnet 5.6' },
  { name: 'one model for both', reader: ARCHITECT, expected: 'AI modelGPT-6.3 Astra' },
])('audit details list $name, full coverage and what earlier reviews still cover', async ({ reader, expected }) => {
  const screen = renderPage(false);
  const deepAudit = { version: 2 as const, commitSha: 'abc1234', windowDays: 30 as const, state: 'complete' as const, files: 515, covered: 515, chunks: 6, completedChunks: 6, omittedFindings: 0, architect: ARCHITECT, reader };
  const review = { ...sampleView().review!, depth: 'deep' as const, filesRead: 515, filesAudited: 500, deepAudit };
  await screen.answer('architecture.get', sampleView({ review }));
  click(btn('Updated 4m ago'));
  expect(text()).toContain(`ModeDeep audit${expected}This audit515 / 515 (100%)Still covered across reviews500 / 515 (97%)`);
  expect(text()).not.toContain('Status');
});

test.each([
  { covered: 515, status: 'All files read · final review pending' },
  { covered: 500, status: 'Partly finished · 15 files not read' },
])('a partial Deep audit says so from what it recorded: $status', async ({ covered, status }) => {
  const screen = renderPage(false);
  const deepAudit = { version: 2 as const, commitSha: 'abc1234', windowDays: 30 as const, state: 'partial' as const, files: 515, covered, chunks: 6, completedChunks: 5, omittedFindings: 0, architect: ARCHITECT, reader: READER };
  await screen.answer('architecture.get', sampleView({ review: { ...sampleView().review!, depth: 'deep', filesRead: covered, deepAudit } }));
  click(btn('Updated 4m ago'));
  expect(text()).toContain(`Status${status}`);
});

test('a partly failed Deep audit says what was saved, and Retry after a reload repeats it as a Deep audit', async () => {
  const screen = renderPage(false);
  const error = '1 of 3 audit passes failed, so their earlier results were kept: Architecture synthesis pass timed out';
  const partial = sampleView({ checking: { active: false, total: 0, done: 0, files: [], startedAt: null, error, depth: 'deep' } });
  await screen.answer('architecture.get', partial);
  openNotices();
  const alert = document.body.querySelector('[role="alert"]')?.textContent;
  expect(alert).toContain('Deep audit partly finished');
  expect(alert).toContain('1 of 3 audit passes failed. The AI review took too long. The other passes were saved, and Retry runs only the missing ones');
  expect(alert).not.toContain('last good map');

  click(btn('Retry'));
  await screen.answer('architecture.act', sampleView({ deepPlan: deepPlan() }));
  await screen.answer('architecture.act', sampleView());
  expect(screen.calls('architecture.act')).toEqual([{ op: 'planDeep' }, { op: 'analyze', depth: 'deep', planId: PLAN_ID }]);
});

test.each([
  'No reviewer slot became free in time.',
  'Could not acquire agent lease (wait_timeout)',
])('a review that busy builds kept waiting says so: %s', async (error) => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView({ checking: { active: false, total: 0, done: 0, files: [], startedAt: null, error } }));
  openNotices();
  const alert = document.body.querySelector('[role="alert"]')?.textContent;
  expect(alert).toContain('Busy builds used all available agent slots. Retry once active builds finish.');
});

test('a capped map that leaves out the finding just kept still offers its Undo', async () => {
  const screen = renderPage(false, '?tab=issues');
  const first = { ...finding('a', 'trouble', 'runner.ts'), note: 'Later' };
  const second = finding('b', 'watch', 'hub.ts');
  await screen.answer('architecture.get', sampleView({ truncated: true, findings: [first] }));
  click(btn('Keep as-is'));
  await screen.answer('architecture.act', sampleView({ truncated: true, findings: [second] }));
  expect(body('[data-finding-key]').map((el) => el.dataset.findingKey)).toEqual(['b']);

  click(btn('Show kept (1)'));
  click(btn('Undo'));
  expect(screen.calls('architecture.act').at(-1)).toEqual({ op: 'keepAsIs', findingKey: 'a', keptAsIs: false, note: 'Later' });
  await screen.answer('architecture.act', sampleView({ truncated: true, findings: [first] }));
  expect(btn('Undo')).toBeUndefined();
});

test('a new result forgets what was kept', async () => {
  const screen = renderPage(false, '?tab=issues');
  const only = finding('a', 'trouble', 'runner.ts');
  await screen.answer('architecture.get', sampleView({ truncated: true, findings: [only] }));
  click(btn('Keep as-is'));
  await screen.answer('architecture.act', sampleView({ truncated: true, findings: [] }));
  expect(text()).toContain('No open issues');
  expect(text()).toContain('Relay checked 515 files 4m ago.');
  expect(btn('Show kept (1)')).toBeDefined();
  click(btn('Update'));
  await screen.answer('architecture.act', sampleView({ truncated: true, findings: [], scannedAt: NOW }));
  expect(text()).not.toContain('Show kept');
});

test('issues rank by severity with gone code last, and a row opens to its checked quote, impact and simpler fix', async () => {
  const quoted = { ...finding('gone', 'trouble', 'old.ts'), kind: 'fragile' as const, quote: 'child.kill();', quoteLine: 7, status: 'may_be_fixed' as const };
  const checked = {
    ...finding('live', 'watch', 'run.ts'), kind: 'built_twice' as const, quote: 'spawn(a);\nspawn(b);', quoteLine: 41,
    costToOwner: 'Runs hang.', simplerAlternative: 'Use one runner.',
  };
  const screen = renderPage(false, '?tab=issues');
  await screen.answer('architecture.get', sampleView({ findings: [quoted, checked] }));

  expect(body('[data-finding-key]').map((el) => el.dataset.findingKey)).toEqual(['live', 'gone']);
  // Gone code is not counted as open.
  expect(text()).toContain('0 High priority');
  expect(text()).toContain('1 Minor');
  const row = (key: string) => document.body.querySelector<HTMLElement>(`[data-finding-key="${key}"]`)!;
  expect(row('live').textContent).not.toContain('run.ts');
  click(row('live').querySelector('button'));
  click(row('gone').querySelector('button'));
  // Exact evidence stays folded until asked for.
  expect(row('live').querySelector('pre')).toBeNull();
  expect(row('live').textContent).not.toContain('run.ts');
  technical(row('live'));
  technical(row('gone'));
  expect(row('live').textContent).toContain('packages/server/src/run.ts:41');
  expect(row('live').querySelector('pre')?.textContent).toBe('41spawn(a);42spawn(b);');
  expect(row('live').textContent).toContain('Quote matches the code at abc1234');
  expect(row('live').textContent).toContain('ImpactRuns hang.');
  expect(row('live').textContent).toContain('Simpler fixUse one runner.');
  expect(row('gone').textContent).toContain('May be fixed');
  expect(row('gone').textContent).toContain('The code has changed since this quote was taken');
  expect(row('gone').textContent).not.toContain('Quote matches');
});

test('category pills list only what is present and narrow the rows', async () => {
  const findings = (['fragile', 'built_twice', 'wrong_place', 'over_complicated', 'poor_approach', 'competing_approaches', 'outdated_doc'] as const)
    .map((kind) => ({ ...finding(kind, 'watch', `${kind}.ts`), kind }));
  const screen = renderPage(false, '?tab=issues');
  await screen.answer('architecture.get', sampleView({ findings }));
  const pills = () => body('[aria-label="Filter by category"] button');
  expect(pills().map((el) => el.textContent)).toEqual(['All7', 'Bug risk1', 'Duplicate code1', 'Misplaced code1', 'Too complex1', 'Inefficient1', 'Conflicting ways1', 'Outdated guide1']);
  click(pills().find((el) => el.textContent === 'Duplicate code1'));
  expect(body('[data-finding-key]').map((el) => el.dataset.findingKey)).toEqual(['built_twice']);
});

test('phone rows keep their actions inside the opened body', async () => {
  const screen = renderPage(true, '?tab=issues');
  await screen.answer('architecture.get', sampleView());
  const row = document.body.querySelector<HTMLElement>('[data-finding-key="sub-trouble"]')!;
  expect(btn('Fix with Lead')).toBeUndefined();
  click(row.querySelector('button'));
  click(btn('Fix with Lead'));
  expect(window.location.hash).toBe('#/p/p-a/lead');
});

test('a review whose commit is gone never claims the whole project changed', async () => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView({ reviewCommitId: 'deadbee', changedFilesSinceReview: 515 }));
  click(btn('Updated 4m ago'));
  expect(text()).toContain('515 files to review');
  expect(text()).not.toMatch(/files? changed/);
});

test.each([false, true])('code changed under a flagged issue waits behind the header alert with a one-click Fast re-check (phone: %s)', async (phone) => {
  const screen = renderPage(phone);
  await screen.answer('architecture.get', sampleView({ changedPathsSinceReview: ['packages/server/src/subscriptions.ts'] }));
  expect(text()).not.toContain('Flagged code may have changed');
  expect(noticesButton()?.parentElement?.querySelector('[data-tone="needs_user"]')).not.toBeNull();
  openNotices();
  expect(dialog()?.textContent).toContain('Flagged code may have changed');
  expect(dialog()?.getAttribute('data-slot')).toBe(phone ? 'sheet-content' : 'popover-content');
  click(btn('Re-check changed'));
  expect(btn('Re-check changed')).toBeUndefined();
  await screen.answer('architecture.act', sampleView({ changedFilesSinceReview: 0, changedPathsSinceReview: [] }));
  await screen.answer('architecture.act', sampleView({ changedFilesSinceReview: 0, changedPathsSinceReview: [] }));
  expect(screen.calls('architecture.act')).toEqual([{ op: 'scan' }, { op: 'analyze' }]);
  expect(noticesButton()).toBeNull();
});

test('a slow progress read is never doubled up, and its finished answer brings back Update', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const screen = renderPage(false);
  const checking = { ...sampleView().checking, active: true, total: 3, startedAt: NOW };
  await screen.answer('architecture.get', sampleView({ checking }));
  act(() => { vi.advanceTimersByTime(1_500); });
  expect(screen.calls('architecture.get')).toHaveLength(2);
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(screen.calls('architecture.get')).toHaveLength(2);
  await screen.answer('architecture.get', sampleView());
  expect(btn('Cancel')).toBeUndefined();
  expect(btn('Update')).toBeDefined();
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(screen.calls('architecture.get')).toHaveLength(2);
});

test('after a dropped local analysis, retry resumes progress reads without starting a second update', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView());
  click(btn('Update'));
  await screen.answer('architecture.act', sampleView());
  act(() => { vi.advanceTimersByTime(1_500); });
  await screen.answer('architecture.get', sampleView({ checking: { ...sampleView().checking, active: true, total: 3, startedAt: NOW } }));
  await screen.fail('architecture.act', 'The connection to Relay was lost');
  expect(btn('Try again')).toBeUndefined();
  for (let failed = 0; failed < 5; failed += 1) {
    act(() => { vi.advanceTimersByTime(1_500 * 2 ** failed); });
    expect(screen.calls('architecture.get')).toHaveLength(failed + 3);
    await screen.fail('architecture.get', 'engine restarting');
  }
  act(() => { vi.advanceTimersByTime(120_000); });
  expect(screen.calls('architecture.get')).toHaveLength(7);
  expect(noticesButton()?.parentElement?.querySelector('[data-tone="failed"]')).not.toBeNull();
  openNotices();
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Couldn't follow the update's progress.");

  click(btn('Try again'));
  act(() => { vi.advanceTimersByTime(1_500); });
  expect(screen.calls('architecture.act')).toEqual([{ op: 'scan' }, { op: 'analyze' }]);
  expect(screen.calls('architecture.get')).toHaveLength(8);
  await screen.answer('architecture.get', sampleView());
  expect(document.body.querySelector('[role="alert"]')).toBeNull();
  expect(btn('Cancel')).toBeUndefined();
  expect(btn('Update')).toBeDefined();
});

test('a review whose reply drops before any progress read stays pending until a status read settles it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView());
  click(btn('Update'));
  await screen.answer('architecture.act', sampleView());
  await screen.fail('architecture.act', 'The connection to Relay was lost');
  await screen.fail('architecture.get', 'The connection to Relay was lost');
  expect(btn('Cancel')).toBeDefined();
  expect(btn('Update')).toBeUndefined();
  expect(document.body.querySelector('[role="alert"]')).toBeNull();

  act(() => { vi.advanceTimersByTime(1_500); });
  await screen.answer('architecture.get', sampleView({ checking: { ...sampleView().checking, active: true, total: 3, startedAt: NOW } }));
  expect(btn('Cancel')).toBeDefined();
  act(() => { vi.advanceTimersByTime(1_500); });
  await screen.answer('architecture.get', sampleView());
  expect(screen.calls('architecture.act')).toEqual([{ op: 'scan' }, { op: 'analyze' }]);
  expect(btn('Update')).toBeDefined();
  expect(document.body.querySelector('[role="alert"]')).toBeNull();
});

test('pattern cards read Consistent or Inconsistent, filter by status and draft a Lead brief', async () => {
  const screen = renderPage(false, '?tab=patterns');
  const view = sampleView();
  const [solid, drifting] = view.patterns!;
  await screen.answer('architecture.get', {
    ...view,
    patterns: [
      { ...solid!, category: 'Interface / Adapter', interfaceFiles: ['views/hub.ts'], usedBy: ['web'] },
      { ...drifting!, driftNote: 'Files mix jobs.' },
    ],
  });

  expect(text()).toContain('See how the code is organised, where it follows the same rules and where it differs.');
  const card = (id: string) => document.body.querySelector<HTMLElement>(`[data-pattern-id="${id}"]`);
  expect(card('push-views')?.textContent).toContain('Consistent');
  expect(card('push-views')?.textContent).not.toContain('views/hub.ts');
  technical(card('push-views'));
  technical(card('one-job'));
  expect(card('push-views')?.textContent).toContain('Interfaceviews/hub.ts');
  expect(card('push-views')?.textContent).toContain('Used byweb');
  expect(card('push-views')?.textContent).not.toContain('Fix with Lead');
  expect(card('one-job')?.textContent).toContain('Inconsistent');
  expect(card('one-job')?.textContent).toContain('Rulepipeline/runner.ts');
  expect(card('one-job')?.textContent).toContain('Files mix jobs.');

  const pill = (label: string) => body('[aria-label="Filter by status"] button').find((el) => el.textContent?.startsWith(label));
  expect((pill('Needs redesign') as HTMLButtonElement).disabled).toBe(true);
  click(pill('Inconsistent'));
  expect(card('push-views')).toBeNull();

  click(btn('Fix with Lead'));
  expect(window.location.hash).toBe('#/p/p-a/lead');
  expect(pendingLeadDraft('p-a')).toContain('One job per orchestrator');
  expect(pendingLeadDraft('p-a')).toContain('previews/manager.ts');
  expect(screen.calls('chat.send')).toEqual([]);
});

test('an approach worth rethinking offers a Lead draft even when nothing drifts from it', async () => {
  const screen = renderPage(false, '?tab=patterns');
  const view = sampleView();
  await screen.answer('architecture.get', { ...view, patterns: [{ ...view.patterns![0]!, status: 'rethink' }] });

  expect(document.body.querySelector('[data-pattern-id="push-views"]')?.textContent).toContain('Needs redesign');
  click(btn('Fix with Lead'));
  expect(pendingLeadDraft('p-a')).toContain('needs redesign');
});

test('the first mapping shows its checklist with Cancel in the header', async () => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', emptyView({
    checking: {
      active: true, total: 3, done: 2, startedAt: NOW, error: null, progressPct: 58, files: [],
      steps: [{ id: 'read', label: 'Reading engine/pipeline…', status: 'running', detail: '58%' }],
    },
  }));
  expect(text()).toContain('Reading engine/pipeline…');
  expect(document.body.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('58');
  click(btn('Cancel'));
  expect(screen.calls('architecture.act')).toEqual([{ op: 'cancel' }]);
});

test('a checking poll cannot hide a failed Keep as-is request or change its retry', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const screen = renderPage(false, '?tab=issues');
  const view = sampleView();
  const checking = { ...view.checking, active: true, total: 3, startedAt: NOW };
  await screen.answer('architecture.get', { ...view, checking });
  click(btn('Keep as-is'));
  act(() => { vi.advanceTimersByTime(1_500); });
  expect(screen.calls('architecture.get')).toHaveLength(2);
  await screen.fail('architecture.act', 'SQLITE_BUSY');
  await screen.answer('architecture.get', { ...view, checking: { ...checking, done: 1 } });
  openNotices();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Couldn't save that choice.");
  click(btn('Try again'));
  const actions = screen.calls('architecture.act');
  expect(actions).toEqual([actions[0], actions[0]]);
});

test('Keep as-is moves a finding behind Show kept, Undo restores it, and Fix with Lead drafts a full brief', async () => {
  const screen = renderPage(false, '?tab=issues');
  const leak = { ...finding('leak', 'watch', 'AppShell.tsx'), kind: 'boundary_leak' as const, stats: '290 lines · 3 repairs' };
  const kept = { ...finding('kept', 'watch', 'session.ts'), keptAsIs: true, note: 'Acceptable for now' };
  await screen.answer('architecture.get', sampleView({ findings: [leak, kept] }));
  const row = (key: string) => document.body.querySelector<HTMLElement>(`[data-finding-key="${key}"]`);
  const rowButton = (key: string, label: string) => Array.from(row(key)!.querySelectorAll('button')).find((el) => el.textContent?.trim() === label);

  expect(row('kept')).toBeNull();
  click(btn('Show kept (1)'));
  click(rowButton('kept', 'Undo'));
  expect(screen.calls('architecture.act')[0]).toEqual({ op: 'keepAsIs', findingKey: 'kept', keptAsIs: false, note: 'Acceptable for now' });
  await screen.answer('architecture.act', sampleView({ findings: [leak, { ...kept, keptAsIs: false }] }));
  click(rowButton('leak', 'Keep as-is'));
  expect(screen.calls('architecture.act')[1]).toEqual({ op: 'keepAsIs', findingKey: 'leak', keptAsIs: true, note: null });
  await screen.answer('architecture.act', sampleView({ findings: [{ ...leak, keptAsIs: true }, kept] }));
  expect(btn('Show kept (2)') ?? btn('Hide kept (2)')).toBeDefined();
});

test('Fix with Lead on an issue hands Lead the category, goal and details without sending', async () => {
  const screen = renderPage(false, '?tab=issues');
  const leak = { ...finding('leak', 'watch', 'AppShell.tsx'), kind: 'boundary_leak' as const, stats: '290 lines · 3 repairs' };
  await screen.answer('architecture.get', sampleView({ findings: [leak] }));
  click(btn('Fix with Lead'));
  expect(window.location.hash).toBe('#/p/p-a/lead');
  for (const fact of ['Uses another part’s private code', 'owning part', '290 lines · 3 repairs']) expect(pendingLeadDraft('p-a')).toContain(fact);
  expect(screen.calls('chat.send')).toEqual([]);
});

test('renders first-run, disabled and load-failure states', async () => {
  const firstRun = renderPage(false);
  await firstRun.answer('architecture.get', emptyView());
  expect(text()).toContain('No map yet');
  click(btn('Map this codebase'));
  expect(firstRun.calls('architecture.act')).toEqual([{ op: 'scan' }]);
  unmountPages();

  const disabled = renderPage(false, '?mode=architecture');
  await disabled.answer('architecture.get', emptyView({ enabled: false }));
  expect(text()).toContain('Architecture map is off');
  expect((btn('Update') as HTMLButtonElement | undefined)?.disabled).toBe(true);
  expect(body('[role="tab"]')).toHaveLength(0);
  click(btn('Open settings'));
  expect(window.location.hash).toBe('#/p/p-a/settings?tab=general');
  act(() => navigate('#/p/p-a/architecture?mode=architecture', { replace: true }));
  click(btn('Enable architecture map'));
  expect(disabled.calls('architecture.act')).toEqual([{ op: 'setEnabled', enabled: true }]);
  await disabled.answer('architecture.act', sampleView({ enabled: true }));
  expect(text()).toContain('System Map');
  unmountPages();

  const broken = renderPage(false);
  await broken.fail('architecture.get', 'ENOENT /home/secret');
  expect(text()).toContain("Couldn't read the code");
  expect(text()).not.toContain('ENOENT');
});

test('the header offers a Deep audit beside Update and says how much of the code was read', async () => {
  const screen = renderPage(false);
  const review = { reviewCommitId: 'abc1234', reviewedAt: NOW, model: 'sonnet', systemSummary: '', depth: 'fast' as const, filesRead: 19 };
  await screen.answer('architecture.get', sampleView({ review }));
  click(btn('Updated 4m ago'));
  expect(text()).toContain('ModeFastAI modelSonnetSource files read19 / 515');
  click(btn('Updated 4m ago'));

  openUpdateMenu();
  click(menuItem('Deep audit'));
  await screen.answer('architecture.act', sampleView({ review, deepPlan: deepPlan() }));
  await screen.answer('architecture.act', sampleView({ auditableFileCount: 161, review: { ...review, depth: 'deep', filesRead: 94, filesAudited: 160 } }));
  expect(screen.calls('architecture.act')).toEqual([{ op: 'planDeep' }, { op: 'analyze', depth: 'deep', planId: PLAN_ID }]);
  click(btn('Updated 4m ago'));
  expect(text()).toContain('ModeDeep auditAI modelSonnetSource files read160 / 161 (99%)');
});

test.each([
  { phone: false, depth: 'fast' as const, runner: 'agy', model: 'gemini-neon', effort: 'medium', header: 'Updating map & patterns…·Gemini Neon · Medium' },
  { phone: true, depth: 'deep' as const, runner: 'codex', model: 'gpt-6.3-astra', effort: 'high', header: 'Deep audit·GPT-6.3 Astra' },
])('a running $depth review names its model in the header, with effort only on desktop', async ({ phone, header, ...run }) => {
  const screen = renderPage(phone);
  await screen.answer('architecture.get', sampleView({ checking: { ...sampleView().checking, active: true, total: 3, startedAt: NOW, ...run } }));
  expect(text()).toContain(header);
  if (phone) expect(text()).not.toContain('· High');
});

test('the first review names its model on the progress card', async () => {
  const screen = renderPage(false);
  const checking = { ...sampleView().checking, active: true, total: 3, startedAt: NOW, depth: 'deep' as const, runner: 'codex', model: 'gpt-6.3-astra', effort: 'high' };
  await screen.answer('architecture.get', emptyView({ checking }));
  expect(document.body.querySelector('[aria-label="Mapping progress"]')?.textContent).toContain('Deep audit ·GPT-6.3 Astra · High');
});

test.each([false, true])('audit details hold the model and coverage until opened (phone: %s)', async (phone) => {
  const screen = renderPage(phone);
  const review = { reviewCommitId: 'abc1234', reviewedAt: NOW, model: 'codex/gpt-6.3-astra', systemSummary: '', depth: 'deep' as const, filesRead: 94 };
  await screen.answer('architecture.get', sampleView({ review }));
  expect(text()).toContain('94% healthy');
  expect(text()).not.toContain('94 / 515');
  expect(text()).not.toContain('GPT-6.3 Astra');
  click(btn('Updated 4m ago'));
  expect(text()).toContain('94 / 515');
  expect(text()).toContain('GPT-6.3 Astra');
  expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
});

const structural: ArchView['findings'][number] = {
  ...finding('twice', 'watch', 'leases.ts'), kind: 'built_twice', area: 'structure', why: 'Leases are counted twice.', quote: 'const a = count();', quoteLine: 4,
  support: [{ path: 'packages/engine/src/queue.ts', quote: 'const b = tally();', quoteLine: 31 }],
  refactor: { preserve: 'Lease order', firstStep: 'Extract one counter', check: 'Run the lease tests' },
};

test('the group toggle narrows the list and falls back to All; a Structure row shows and drafts every site and its plan', async () => {
  const screen = renderPage(false, '?tab=issues');
  const bug = { ...finding('bug', 'trouble', 'runner.ts'), kind: 'fragile' as const };
  await screen.answer('architecture.get', sampleView({ findings: [bug, structural] }));
  const listed = () => body('[data-finding-key]').map((el) => el.dataset.findingKey);
  const group = (label: string) => body('[aria-label="Filter by group"] button').find((el) => el.textContent?.startsWith(label));
  expect(text()).toContain('94% healthy · 1 structure issue');
  expect(['All', 'Bugs', 'Structure'].map((label) => group(label)?.textContent)).toEqual(['All2', 'Bugs1', 'Structure1']);

  click(body('[aria-label="Filter by category"] button').find((el) => el.textContent?.startsWith('Bug risk')));
  click(group('Structure'));
  expect(listed()).toEqual(['twice']);
  expect(body('[aria-label="Filter by category"] button').map((el) => el.textContent)).toEqual(['All1', 'Duplicate code1']);

  click(body('[data-finding-key="twice"] button[aria-expanded="false"]')[0]);
  technical(document.body.querySelector('[data-finding-key="twice"]'));
  for (const fact of ['packages/engine/src/queue.ts:31', 'const b = tally();', 'Lease order', 'Extract one counter', 'Run the lease tests']) {
    expect(text()).toContain(fact);
  }
  click(btn('Keep as-is'));
  await screen.answer('architecture.act', sampleView({ findings: [bug, { ...structural, keptAsIs: true }] }));
  expect(listed()).toEqual(['bug']);
  expect(group('All')?.getAttribute('aria-checked')).toBe('true');
  expect(text()).not.toContain('structure issue');
  expect(text()).toContain('94% healthy');

  click(btn('Show kept (1)'));
  click(btn('Undo'));
  await screen.answer('architecture.act', sampleView({ findings: [structural] }));
  click(btn('Fix with Lead'));
  const draft = pendingLeadDraft('p-a');
  for (const fact of ['const a = count();', 'Also at packages/engine/src/queue.ts (line 31):', 'const b = tally();', 'Preserve: Lease order', 'First step: Extract one counter', 'Check: Run the lease tests']) {
    expect(draft).toContain(fact);
  }
  expect(screen.calls('chat.send')).toEqual([]);
});

test('a phone bar shortens the structure count, and the filter bars scroll without scrollbars', async () => {
  const screen = renderPage(true, '?tab=issues');
  await screen.answer('architecture.get', sampleView({ findings: [structural] }));
  expect(text()).toContain('94% healthy · 1 structure');
  expect(text()).not.toContain('structure issue');
  const expectNoScrollbars = (label: string) => {
    const bar = document.body.querySelector(`[aria-label="${label}"]`)?.parentElement;
    expect(bar?.classList).toContain('scrollbar-none');
    expect(bar?.classList).toContain('overflow-y-hidden');
  };
  expectNoScrollbars('Filter by group');
  expectNoScrollbars('Filter by category');
  press(tab('Patterns'));
  expectNoScrollbars('Filter by status');
});

test('a capped map counts the issues it left out and says so instead of calling a group empty', async () => {
  const screen = renderPage(false, '?tab=issues');
  const bug = { ...finding('bug', 'trouble', 'runner.ts'), kind: 'fragile' as const };
  await screen.answer('architecture.get', sampleView({ truncated: true, findings: [bug], bugCount: 1, structureCount: 6 }));
  const group = (label: string) => body('[aria-label="Filter by group"] button').find((el) => el.textContent?.startsWith(label));
  expect(text()).toContain('94% healthy · 6 structure issues');
  expect(tabLabels()).toContain('Issues7');
  expect(['All', 'Bugs', 'Structure'].map((label) => group(label)?.textContent)).toEqual(['All7', 'Bugs1', 'Structure6']);
  expect(text()).toContain('Showing 1 of 7 open issues');

  click(group('Structure'));
  expect(group('Structure')?.getAttribute('aria-checked')).toBe('true');
  expect(text()).toContain('Showing 0 of 6 open issues');
  expect(text()).not.toContain('No open issues');
});

const sourceDiff = {
  source: 'worktree', baseCommit: null, headCommit: null, worktree: { path: '/repo', branch: 'main' },
  totalFiles: 0, totalAdditions: 0, totalDeletions: 0, truncatedFiles: false, slices: [], files: [], commits: [],
  paths: ['packages/server/src/subscriptions.ts', 'views/hub.ts', 'transport/react.tsx', 'packages/engine/src/runner.ts'],
};
const modeSwitch = () => body('[aria-label="Code view"] [role="radio"]').map((el) => `${el.textContent}${el.getAttribute('aria-checked') === 'true' ? '*' : ''}`);
const fileHeading = () => document.body.querySelector('[aria-label="File"] h2')?.textContent;

test.each([false, true])('the header is Code, the mode switch and one action, and switches to Source and back (phone: %s)', async (phone) => {
  const screen = renderPage(phone, '?tab=issues');
  await screen.answer('architecture.get', sampleView());
  expect(modeSwitch()).toEqual(['Source', 'Architecture*']);
  const header = document.body.querySelector('[data-slot="page-header"]')!;
  expect(header.textContent).toBe(`CodeSourceArchitecture${phone ? '' : 'Update'}`);
  click(segment('Code view', 'Source'));
  expect(window.location.hash).toBe('#/p/p-a/architecture');
  await screen.show('source', sourceDiff);
  expect(modeSwitch()).toEqual(['Source*', 'Architecture']);
  expect(btn('Update')).toBeUndefined();
  expect(tabLabels()).toEqual([]);
  expect(body('[aria-label="Branch / Worktree: main"]')).toHaveLength(1);
  click(segment('Code view', 'Architecture'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture');
  expect(tabLabels()).toHaveLength(3);
});

test('Code opens on Source by default, and Architecture links land on Architecture', async () => {
  window.location.hash = '#/p/p-a/architecture';
  const screen = renderOnWire(<Architecture projectId="p-a" />);
  await screen.answer('architecture.get', sampleView());
  await screen.show('source', sourceDiff);
  expect(modeSwitch()).toEqual(['Source*', 'Architecture']);
  click(segment('Code view', 'Architecture'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture');
  expect(modeSwitch()).toEqual(['Source', 'Architecture*']);
  unmountPages();
  for (const query of ['?mode=architecture', '?part=engine', '?tab=issues']) {
    const linked = renderPage(false, query);
    await linked.answer('architecture.get', sampleView());
    expect(modeSwitch()).toEqual(['Source', 'Architecture*']);
    unmountPages();
  }
});

test('with Architecture off, Architecture stays a switch away from Source', async () => {
  const screen = renderPage(false, '?mode=source');
  await screen.answer('architecture.get', emptyView({ enabled: false }));
  await screen.show('source', sourceDiff);
  expect(modeSwitch()).toEqual(['Source*', 'Architecture']);
  click(segment('Code view', 'Architecture'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?mode=architecture');
  expect(text()).toContain('Architecture map is off');
});

test.each([
  { from: 'Issues', query: '?tab=issues', open: () => { click(body('[data-finding-key="sub-trouble"] button[aria-expanded="false"]')[0]); technical(document.body.querySelector('[data-finding-key="sub-trouble"]')); }, path: 'packages/server/src/subscriptions.ts', line: 4, name: 'subscriptions.ts' },
  { from: 'Design & Patterns', query: '?tab=patterns', open: () => technical(document.body.querySelector('[data-pattern-id="push-views"]')), path: 'views/hub.ts', line: undefined, name: 'hub.ts' },
  { from: 'part details', query: '?part=server', open: () => technical(document.body.querySelector('aside[aria-label$="details"]')), path: 'packages/server/src/subscriptions.ts', line: 4, name: 'subscriptions.ts' },
])('a file path in $from opens that file and line in Source', async ({ query, open, path, line, name }) => {
  const screen = renderPage(false, query);
  await screen.answer('architecture.get', sampleView({ findings: [{ ...sampleView().findings[0]!, quote: 'x', quoteLine: 4 }] }));
  open();
  click(body(`[data-open-path="${path}"]`)[0]);
  const params = new URLSearchParams(window.location.hash.split('?')[1]);
  expect([params.get('mode'), params.get('file'), params.get('line')]).toEqual(['source', path, line === undefined ? null : String(line)]);
  await screen.show('source', sourceDiff);
  expect(fileHeading()).toBe(name);
});

test('a folder path narrows the Source file list to that folder', async () => {
  const screen = renderPage(false, '?mode=source&file=packages%2Fengine');
  await screen.answer('architecture.get', sampleView());
  await screen.show('source', sourceDiff);
  expect((document.body.querySelector('[aria-label="Filter files"]') as HTMLInputElement).value).toBe('packages/engine/');
  expect(text()).toContain('Pick a file');
});

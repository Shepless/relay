// @vitest-environment jsdom
import type { RpcOutput } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { pendingLeadDraft, setPendingLeadDraft } from '../components/architecture/lead-draft-handoff';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { Architecture } from './Architecture';

type ArchView = RpcOutput<'architecture.get'>;

const NOW = Date.now();

const setPhone = (matches: boolean) => {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('767') || query.includes('639') ? matches : false,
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

const renderPage = (phone = false, query = '') => {
  setPhone(phone);
  window.location.hash = `#/p/p-a/architecture${query}`;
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
  expect(window.location.hash).toBe('#/p/p-a/architecture?tab=patterns');
  expect(document.body.querySelector('[data-pattern-id="push-views"]')).not.toBeNull();
  press(tab('Issues'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?tab=issues');
  expect(document.body.querySelector('[data-finding-key="sub-trouble"]')).not.toBeNull();
});

test('phones label the tabs briefly and read the map as one column, with the part in a bottom sheet', async () => {
  const screen = renderPage(true);
  await screen.answer('architecture.get', sampleView());

  expect(tabLabels()).toEqual(['Map', 'Patterns', 'Issues1']);
  expect(document.body.querySelector('[data-slot="mobile-tab-bar"]')).not.toBeNull();
  expect(document.body.querySelector('[data-map-layout="canvas"]')).toBeNull();
  expect(body('[data-map-layout="stack"] [data-role-node]')).toHaveLength(7);
  expect(document.body.querySelector('[data-map-layout="stack"]')?.textContent).toContain('Project Engine · Supervised IPC + leases');
  click(node('engine'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?part=engine');
  const sheet = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
  expect(sheet()?.textContent).toContain('Connected boundaries');

  // Stands in for the stylesheet: Radix keeps a closing dialog only while a close animation runs.
  document.body.appendChild(document.createElement('style')).textContent = '[role="dialog"][data-state="closed"] { animation-name: sheet-out; }';
  act(() => void sheet()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  await act(() => vi.waitFor(() => expect(window.location.hash).toBe('#/p/p-a/architecture')));
  // Still mounted, playing its exit.
  expect(sheet()?.dataset.state).toBe('closed');
});

test('a shared part selected on a phone leaves no dangling separator on its unlabelled lines', async () => {
  const view = sampleView();
  const uses = (from: string) => ({ id: `${from}->contract`, fromRoleId: from, toRoleId: 'contract', label: '3 links', busy: false, verified: true });
  const screen = renderPage(true, '?part=contract');
  await screen.answer('architecture.get', { ...view, flows: [...view.flows!, uses('web'), uses('engine')] });
  const lines = body('[data-map-layout="stack"] li > span').map((el) => el.textContent).filter((line) => line?.startsWith('Shared Contract'));
  expect(lines.sort()).toEqual(['Shared Contract', 'Shared Contract · Shared types used by 2']);
});

test.each([['docked beside', true], ['floating over', false]])('details %s the map re-fit it clear of the panel, and moving between parts keeps the zoom', async (_, docks) => {
  // jsdom has no layout: the canvas is 1040px wide, less the panel's 360px when that docks.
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
  const rightEdge = (id: string) => {
    const [, x, zoom] = /translate\(([-\d.]+)px.*scale\(([\d.]+)\)/.exec(viewport())!.map(Number) as [number, number, number];
    const box = document.body.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;
    const left = Number(/translate\(([-\d.]+)px/.exec(box.style.transform)![1]);
    return x + (left + Number.parseFloat(box.style.width)) * zoom;
  };

  const screen = renderPage(false);
  if (docks) window.matchMedia = ((query: string) => ({ matches: query.includes('1240'), addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  await screen.answer('architecture.get', sampleView());
  await settle();
  expect(rightEdge('docker')).toBeGreaterThan(680);

  click(node('docker'));
  await settle();
  expect(rightEdge('docker')).toBeLessThanOrEqual(680);
  const fitted = viewport();

  click(body('button[aria-label="Zoom out"]')[0]);
  await settle();
  const zoomed = viewport();
  expect(zoomed).not.toBe(fitted);
  click(node('engine'));
  await settle();
  expect(viewport()).toBe(zoomed);
});

test('parts are labelled buttons, external ones dashed, and Sub-modules swaps chips for the summary', async () => {
  const view = sampleView();
  const roles = view.roles!.map((role) => (role.id === 'engine' ? { ...role, subModules: [{ name: 'Slice Pipeline', fileCount: 36 }] } : role));
  const screen = renderPage(false);
  await screen.answer('architecture.get', { ...view, roles });

  expect(node('engine').getAttribute('aria-label')).toBe('Project Engine, 3 trouble spots');
  expect(node('docker').dataset.external).toBe('true');
  expect(node('engine').textContent).toContain('Slice Pipeline36');
  expect(node('engine').textContent).not.toContain('Runs pipelines');
  click(btn('Sub-modules'));
  expect(btn('Sub-modules')?.getAttribute('aria-pressed')).toBe('false');
  expect(node('engine').textContent).not.toContain('Slice Pipeline');
  expect(node('engine').textContent).toContain('Runs pipelines');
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
  expect(window.location.hash).toBe('#/p/p-a/architecture?part=engine');
  expect(node('engine').getAttribute('aria-pressed')).toBe('true');
  const panel = () => document.body.querySelector('aside[aria-label$="details"]')!;
  for (const fact of ['Worktrees & merge queue', 'Sign-in: Host Server', 'Slice Pipeline36', 'One job per orchestrator', 'Drifting', 'Too many jobs.', 'runner.ts:12']) {
    expect(panel().textContent).toContain(fact);
  }
  expect(body('[data-part-finding]').map((el) => el.dataset.partFinding)).toEqual(['eng']);

  click(body('[data-part-link="storage"]')[0]);
  expect(window.location.hash).toBe('#/p/p-a/architecture?part=storage');
  // Closing steps back to the entry the sidebar opened, which the browser does a task later.
  click(body('button[aria-label="Close details"]')[0]);
  await act(() => vi.waitFor(() => expect(window.location.hash).toBe('#/p/p-a/architecture')));
  expect(document.body.querySelector('aside[aria-label$="details"]')).toBeNull();

  click(node('engine'));
  click(body('[data-part-pattern="one-job"]')[0]);
  expect(window.location.hash).toBe('#/p/p-a/architecture?tab=patterns&part=engine');
  press(tab('System Map'));
  click(btn('Inspect'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?tab=issues&part=engine');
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
  click(btn('Cancel'));
  expect(screen.calls('architecture.act').at(-1)).toEqual({ op: 'cancel' });
});

test('a failed AI review reads in plain words and offers the Lead model setting', async () => {
  const screen = renderPage(false);
  const failed = sampleView({ checking: { active: false, total: 0, done: 0, files: [], startedAt: null, error: '429 usage limit reached {"request_id":"req_9"}' } });
  await screen.answer('architecture.get', failed);
  const alert = () => document.body.querySelector('[role="alert"]');
  expect(alert()?.textContent).toContain('The AI model has hit its usage limit.');
  expect(alert()?.textContent).toContain("You're seeing the last good map.");
  expect(body('[data-role-node]')).toHaveLength(7);
  expect(text()).not.toContain('req_9');

  click(btn('Retry'));
  await screen.answer('architecture.act', sampleView());
  expect(alert()).toBeNull();
  await screen.fail('architecture.act', 'Architecture review returned invalid JSON.');
  await screen.answer('architecture.get', sampleView());
  expect(alert()?.textContent).toContain('The AI sent back an incomplete answer.');

  click(btn('Retry'));
  await screen.answer('architecture.act', failed);
  await screen.answer('architecture.act', failed);
  click(btn('Use another model'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?settings=general.lead');
});

test('a capped map that leaves out the finding just kept still offers its Undo', async () => {
  const screen = renderPage(false, '?tab=issues');
  const first = { ...finding('a', 'trouble', 'runner.ts'), note: 'Later' };
  const second = finding('b', 'watch', 'hub.ts');
  await screen.answer('architecture.get', sampleView({ truncated: true, findings: [first] }));
  click(btn('Keep as-is'));
  await screen.answer('architecture.act', sampleView({ truncated: true, findings: [second] }));
  expect(body('[data-finding-key]').map((el) => el.dataset.findingKey)).toEqual(['b']);

  click(body('button').find((el) => el.textContent?.includes('1 item marked "Keep as-is"')));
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
  expect(text()).toContain('1 item marked "Keep as-is"');
  click(btn('Update'));
  await screen.answer('architecture.act', sampleView({ truncated: true, findings: [], scannedAt: NOW }));
  expect(text()).not.toContain('marked "Keep as-is"');
});

test('quality findings read in plain categories, show their quoted code on request, and mark gone code "May be fixed"', async () => {
  const kinds = [
    ['built_twice', 'Built twice'], ['over_complicated', 'More complicated than needed'], ['poor_approach', 'Poor approach'],
    ['competing_approaches', 'Competing approaches'], ['wrong_place', 'In the wrong place'], ['fragile', 'Fragile'],
  ] as const;
  const findings = kinds.map(([kind], idx): ArchView['findings'][number] => ({
    ...finding(kind, 'watch', `${kind}.ts`), kind, source: 'architect', quote: 'child.kill();', quoteLine: 7,
    costToOwner: 'Runs hang.', simplerAlternative: 'Use one runner.', status: idx === 0 ? 'may_be_fixed' : 'open',
  }));
  const screen = renderPage(false, '?tab=issues');
  await screen.answer('architecture.get', sampleView({ findings }));

  // The gone one ranks last, so it never takes a top place.
  expect(body('[data-finding-key]').map((el) => el.dataset.findingKey)).toEqual(['over_complicated', 'poor_approach', 'competing_approaches']);
  click(btn('Show 3 more items'));
  for (const [kind, label] of kinds) expect(document.body.querySelector(`[data-finding-key="${kind}"]`)?.textContent).toContain(label);

  const gone = document.body.querySelector('[data-finding-key="built_twice"]')!;
  expect(gone.textContent).toContain('May be fixed');
  expect(gone.textContent).toContain('Simpler way: Use one runner.');
  expect(gone.querySelector('pre')).toBeNull();
  click(Array.from(gone.querySelectorAll('button')).find((el) => el.textContent === 'Show code'));
  expect(gone.querySelector('pre')?.textContent).toBe('child.kill();');
  expect(gone.querySelector('figcaption')?.textContent).toBe('Code as it was, packages/server/src/built_twice.ts:7');
});

test('a review whose commit is gone never claims the whole project changed', async () => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView({ reviewCommitId: 'deadbee', changedFilesSinceReview: 515 }));
  expect(text()).toContain('Updated 4m ago · 515 files to review');
  expect(text()).not.toMatch(/files? changed/);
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

test('conventions read as Good or Mixed and draft a Lead brief', async () => {
  const screen = renderPage(false, '?tab=patterns');
  await screen.answer('architecture.get', sampleView());

  const section = document.body.querySelector('section#arch-patterns')!;
  expect(section.querySelector('[data-pattern-id="push-views"]')?.textContent).toContain('Good');
  const mixed = section.querySelector('[data-pattern-id="one-job"]')!;
  expect(mixed.textContent).toContain('Mixed in 4 files');
  expect(mixed.textContent).toContain('+1');
  expect(section.textContent).not.toContain('House rules');

  click(Array.from(mixed.querySelectorAll('button')).find((el) => el.textContent?.includes('Review draft with Lead')));
  expect(window.location.hash).toBe('#/p/p-a/lead');
  expect(pendingLeadDraft('p-a')).toContain('One job per orchestrator');
  expect(pendingLeadDraft('p-a')).toContain('previews/manager.ts');
  expect(screen.calls('chat.send')).toEqual([]);
});

test('an approach worth rethinking offers a Lead draft even when nothing drifts from it', async () => {
  const screen = renderPage(false, '?tab=patterns');
  const view = sampleView();
  await screen.answer('architecture.get', { ...view, patterns: [{ ...view.patterns![0]!, status: 'rethink' }] });

  const card = document.body.querySelector('[data-pattern-id="push-views"]')!;
  expect(card.textContent).toContain('Worth rethinking');
  click(Array.from(card.querySelectorAll('button')).find((el) => el.textContent?.includes('Review draft with Lead')));
  expect(pendingLeadDraft('p-a')).toContain('worth rethinking');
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
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Couldn't save that choice.");
  click(btn('Try again'));
  const actions = screen.calls('architecture.act');
  expect(actions).toEqual([actions[0], actions[0]]);
});

test('Issues render semantic AI badges, enriched Fix with Lead briefs, Show N more, and Keep as-is + Undo', async () => {
  const screen = renderPage(false, '?tab=issues');
  const semanticFindings: ArchView['findings'] = [
    {
      key: 'f-drift', kind: 'pattern_drift', label: 'Raw drift', severity: 'trouble', source: 'architect',
      subject: 'adapters.ts', path: 'packages/engine/src/pipeline/adapters.ts', partId: 'engine',
      why: 'Breaks "one job per orchestrator": 40+ helpers in one file.', stats: '1,086 lines · 4 failed builds',
      linkedFiles: [], actionLabel: 'Fix with Lead', keptAsIs: false, note: null,
    },
    {
      key: 'f-dup', kind: 'duplicated_logic', label: 'Raw dup', severity: 'watch', source: 'architect',
      subject: 'tools/ + 3 linked files', path: 'packages/engine/src/tools.ts', partId: 'engine',
      why: 'Each tool shape is restated across router and parity list.', stats: 'edited together 6 of 7 times',
      linkedFiles: ['packages/engine/src/registry.ts'], actionLabel: 'Fix with Lead', keptAsIs: false, note: null,
    },
    {
      key: 'f-leak', kind: 'boundary_leak', label: 'Raw leak', severity: 'watch', source: 'architect',
      subject: 'AppShell.tsx', path: 'packages/web/src/layouts/AppShell.tsx', partId: 'web',
      why: 'Reads socket internals directly instead of the shared live view.', stats: '290 lines · 3 repairs',
      linkedFiles: [], actionLabel: 'Fix with Lead', keptAsIs: false, note: null,
    },
    {
      key: 'kept-one', kind: 'mixed_responsibilities', label: 'Mixed responsibilities', severity: 'watch', source: 'architect',
      subject: 'session.ts', path: 'packages/engine/src/acp/session.ts', partId: 'engine',
      why: 'Starts AI sessions and also tracks usage.', stats: '575 lines · 2 failed builds',
      linkedFiles: [], actionLabel: 'Fix with Lead', keptAsIs: true, note: 'Acceptable for now',
    },
  ];
  const extraFindings: ArchView['findings'] = Array.from({ length: 8 }, (_, idx) => ({
    key: `f-extra-${idx}`, kind: 'too_much_in_one_file', label: 'Too much in one file', severity: 'info',
    subject: `extra-${idx}.ts`, path: `packages/engine/src/extra-${idx}.ts`, partId: 'engine',
    why: 'Large helper file.', stats: '500 lines', linkedFiles: [], actionLabel: 'Fix with Lead', keptAsIs: false, note: null,
  }));
  const findings = [...semanticFindings, ...extraFindings];
  await screen.answer('architecture.get', sampleView({ findings }));

  const section = document.body.querySelector('section[aria-labelledby="arch-worth-fixing-heading"]')!;
  expect(section.querySelector('[data-finding-key="f-drift"]')?.textContent).toContain('Pattern drift');
  expect(section.querySelector('[data-finding-key="f-drift"]')?.textContent).toContain('1,086 lines · 4 failed builds');
  expect(section.querySelector('[data-finding-key="f-dup"]')?.textContent).toContain('Duplicated logic');
  expect(section.querySelector('[data-finding-key="f-leak"]')?.textContent).toContain('Boundary leak');
  expect(section.querySelector('[data-finding-key="kept-one"]')).toBeNull();
  expect(section.textContent).toContain('1 item marked "Keep as-is"');
  expect(section.textContent).toContain('Show 8 more items');
  click(Array.from(section.querySelectorAll<HTMLElement>('button')).find((el) => el.textContent?.includes('Show 8 more items')));
  expect(section.textContent).toContain('Show fewer');

  const keepBtn = Array.from(section.querySelectorAll<HTMLElement>('[data-finding-key="f-dup"] button'))
    .find((el) => el.textContent?.trim() === 'Keep as-is');
  click(keepBtn);
  expect(screen.calls('architecture.act')[0]).toEqual({ op: 'keepAsIs', findingKey: 'f-dup', keptAsIs: true, note: null });
  await screen.answer('architecture.act', sampleView({ findings: findings.map((f) => (f.key === 'f-dup' ? { ...f, keptAsIs: true } : f)) }));
  expect(section.textContent).toContain('2 items marked "Keep as-is"');

  click(Array.from(section.querySelectorAll<HTMLElement>('button')).find((el) => el.textContent?.includes('2 items marked "Keep as-is"')));
  expect(section.querySelector('[data-finding-key="kept-one"]')?.textContent).toContain('Mixed responsibilities');
  const undoBtn = Array.from(section.querySelectorAll<HTMLElement>('[data-finding-key="kept-one"] button')).find((el) => el.textContent?.trim() === 'Undo');
  click(undoBtn);
  expect(screen.calls('architecture.act')[1]).toEqual({ op: 'keepAsIs', findingKey: 'kept-one', keptAsIs: false, note: 'Acceptable for now' });

  const fixLeakBtn = Array.from(section.querySelectorAll<HTMLElement>('[data-finding-key="f-leak"] button'))
    .find((el) => el.textContent?.includes('Review draft with Lead'));
  click(fixLeakBtn);
  expect(window.location.hash).toBe('#/p/p-a/lead');
  expect(pendingLeadDraft('p-a')).toContain('Boundary leak');
  expect(pendingLeadDraft('p-a')).toContain('owning part');
  expect(pendingLeadDraft('p-a')).toContain('290 lines · 3 repairs');
  expect(screen.calls('chat.send')).toEqual([]);
});

test('renders first-run, disabled and load-failure states', async () => {
  const firstRun = renderPage(false);
  await firstRun.answer('architecture.get', emptyView());
  expect(text()).toContain('No map yet');
  click(btn('Map this codebase'));
  expect(firstRun.calls('architecture.act')).toEqual([{ op: 'scan' }]);
  unmountPages();

  const disabled = renderPage(false);
  await disabled.answer('architecture.get', emptyView({ enabled: false }));
  expect(text()).toContain('Architecture map is off');
  expect((btn('Update') as HTMLButtonElement | undefined)?.disabled).toBe(true);
  expect(body('[role="tab"]')).toHaveLength(0);
  click(btn('Open settings'));
  expect(window.location.hash).toBe('#/p/p-a/settings?tab=general');
  window.location.hash = '#/p/p-a/architecture';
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

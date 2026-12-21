// @vitest-environment jsdom
import type { RpcOutput } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { pendingLeadDraft, setPendingLeadDraft } from '../components/architecture/lead-draft-handoff';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { Architecture } from './Architecture';

type ArchView = RpcOutput<'architecture.get'>;

const NOW = Date.now();

const setPhone = (matches: boolean) => {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('767') ? matches : false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
};

const sampleView = (over: Partial<ArchView> = {}): ArchView => ({
  enabled: true,
  hasSnapshot: true,
  commitSha: 'abc1234',
  reviewCommitId: 'abc1234',
  historyUnavailable: false,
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
    { id: 'web', name: 'Web App', path: 'packages/web', fileCount: 210, totalLines: 20_000, troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean', summary: 'Screens, live updates & previews', topFiles: [] },
    { id: 'server', name: 'Host Server', path: 'packages/server', fileCount: 64, totalLines: 9_000, troubleCount: 1, watchCount: 0, tone: 'trouble', statusLabel: '1 trouble spot', summary: 'Sign-in, AI accounts & web sockets', topFiles: [] },
    { id: 'engine', name: 'Project Engine', path: 'packages/engine', fileCount: 142, totalLines: 18_000, troubleCount: 3, watchCount: 1, tone: 'watch', statusLabel: '3 trouble spots', summary: 'Builds slices, runs tests & chats', topFiles: [] },
    { id: 'storage', name: 'Database & Files', path: 'packages/storage', fileCount: 58, totalLines: 7_000, troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean', summary: 'SQLite tables & saved project files', topFiles: [] },
    { id: 'contract', name: 'Shared Types', path: 'packages/contract', fileCount: 41, totalLines: 4_000, troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean', summary: 'Data shapes shared by every part', topFiles: [] },
  ],
  links: [
    { from: 'web', to: 'server', count: 12, busy: false },
    { from: 'server', to: 'engine', count: 24, busy: true },
    { from: 'server', to: 'storage', count: 9, busy: false },
    { from: 'engine', to: 'storage', count: 31, busy: true },
    { from: 'web', to: 'contract', count: 40, busy: false },
  ],
  files: [],
  coChangeGroups: [],
  tiles: [
    { id: 't-runner', kind: 'file', partId: 'engine', label: 'runner.ts', subtitle: '842 lines · 4 failed builds', weight: 842, tone: 'trouble', path: 'packages/engine/src/runner.ts', linkedFiles: [], edits: 14, failedBuilds: 4 },
    { id: 't-tools', kind: 'group', partId: 'engine', label: 'tools.ts + 3 linked files', subtitle: 'Edited together 11 of 12 times', weight: 520, tone: 'watch', path: 'packages/engine/src/tools.ts', linkedFiles: ['packages/engine/src/registry.ts'], edits: 12, failedBuilds: 0 },
    { id: 't-router', kind: 'file', partId: 'engine', label: 'router.ts', subtitle: '480 lines · Stable', weight: 480, tone: 'calm', path: 'packages/engine/src/router.ts', linkedFiles: [], edits: 2, failedBuilds: 0 },
    { id: 't-sub', kind: 'file', partId: 'server', label: 'subscriptions.ts', subtitle: '706 lines · 3 failed builds', weight: 706, tone: 'trouble', path: 'packages/server/src/subscriptions.ts', linkedFiles: [], edits: 9, failedBuilds: 3 },
    { id: 't-work', kind: 'file', partId: 'web', label: 'Work.tsx', subtitle: '620 lines · Stable', weight: 620, tone: 'calm', path: 'packages/web/src/Work.tsx', linkedFiles: [], edits: 3, failedBuilds: 0 },
    { id: 't-migrator', kind: 'file', partId: 'storage', label: 'migrator.ts', subtitle: '930 lines · Stable', weight: 930, tone: 'calm', path: 'packages/storage/src/migrator.ts', linkedFiles: [], edits: 1, failedBuilds: 0 },
    { id: 't-life', kind: 'file', partId: 'contract', label: 'lifecycle.ts', subtitle: 'Stable', weight: 120, tone: 'calm', path: 'packages/contract/src/lifecycle.ts', linkedFiles: [], edits: 1, failedBuilds: 0 },
  ],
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
    { scannedAt: NOW - 20 * 86_400_000, commitSha: '1111111', healthPct: 90, watchPct: 6, troublePct: 4, troubleCount: 6, watchCount: 3, fileCount: 500 },
    { scannedAt: NOW - 10 * 86_400_000, commitSha: '2222222', healthPct: 92, watchPct: 5, troublePct: 3, troubleCount: 5, watchCount: 2, fileCount: 510 },
    { scannedAt: NOW - 4 * 60_000, commitSha: 'abc1234', healthPct: 94, watchPct: 4, troublePct: 2, troubleCount: 4, watchCount: 2, fileCount: 515 },
  ],
  checking: { active: false, total: 0, done: 0, files: [], startedAt: null, error: null },
  ...over,
});

const emptyView = (over: Partial<ArchView> = {}): ArchView => sampleView({
  hasSnapshot: false,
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
  tiles: [],
  findings: [],
  history: [],
  ...over,
});

const body = (selector: string) => Array.from(document.body.querySelectorAll<HTMLElement>(selector));
const click = (node: Element | null | undefined) => act(() => void node?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
const btn = (label: string) => body('button').find((el) => el.textContent?.trim() === label);

const renderPage = (phone = false) => {
  setPhone(phone);
  window.location.hash = '#/p/p-a/architecture';
  return renderOnWire(<Architecture projectId="p-a" />);
};

afterEach(() => {
  unmountPages();
  vi.useRealTimers();
  setPendingLeadDraft('p-a', null);
  window.location.hash = '';
  delete (window as Partial<Window>).matchMedia;
});

test('renders health strip, system flow map, bento regions, and handles window switch + scan/analyze + ?part navigation', async () => {
  const screen = renderPage(false);
  expect(document.body.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(screen.calls('architecture.get')).toEqual([{ windowDays: 30 }]);

  await screen.answer('architecture.get', sampleView());
  const text = document.body.textContent ?? '';
  expect(text).toContain('94%');
  expect(body('span').some((el) => el.textContent === 'Down from 6')).toBe(true);
  expect(text).toContain('docs/v3-storage.md');
  expect(text).toContain('Shared with AI builders');
  expect(text).toContain('930 lines · Stable');
  expect(body('svg[aria-label^="Trouble spots over 30 days"]')).toHaveLength(1);
  expect(body('[data-flow-layout="stage"] button[data-part-node]')).toHaveLength(5);
  expect(body('[data-flow-layout="stack"] button[data-part-node]')).toHaveLength(5);
  expect(body('[data-bento-region]')).toHaveLength(5);

  click(body('[data-flow-layout="stage"] button[data-part-node="engine"]')[0]);
  expect(window.location.hash).toBe('#/p/p-a/architecture?part=engine');

  click(btn('7d'));
  expect(screen.calls('architecture.get')).toEqual([{ windowDays: 30 }, { windowDays: 7 }]);
  await screen.answer('architecture.get', sampleView({ windowDays: 7 }));

  click(btn('Check 3 changes'));
  expect(screen.calls('architecture.act')[0]).toEqual({ op: 'analyze', windowDays: 7 });
  await screen.fail('architecture.act', 'Review unavailable');
  click(btn('Try again'));
  expect(screen.calls('architecture.act')[1]).toEqual({ op: 'analyze', windowDays: 7 });
  await screen.answer('architecture.act', sampleView({ windowDays: 7, changedFilesSinceReview: 0 }));

  click(body('button[aria-label="Refresh"]')[0]);
  expect(screen.calls('architecture.act').at(-1)).toEqual({ op: 'scan', windowDays: 7 });
  await screen.answer('architecture.act', sampleView({ windowDays: 7 }));
});

test('a sixth, low-ranked part still exposes its trouble tile and the base counts only its users', async () => {
  const screen = renderPage();
  const view = sampleView();
  const parts = view.parts.map((part) => ({ ...part, fileCount: Math.max(150, part.fileCount) }));
  await screen.answer('architecture.get', {
    ...view,
    parts: [...parts, { ...parts[1]!, id: 'root', name: 'Repo Tools', path: '.', fileCount: 10 }],
    tiles: [...view.tiles, { ...view.tiles[0]!, id: 't-root', partId: 'root', label: 'build.ts', path: 'build.ts' }],
    links: [...view.links, ...['server', 'engine', 'storage'].map((from) => ({ from, to: 'contract', count: 1, busy: false }))],
  });
  expect(body('[data-bento-region]')).toHaveLength(6);
  click(body('[data-bento-region="root"] button[data-bento-tile="t-root"]')[0]);
  expect(body('[role="dialog"][aria-label="build.ts"]')).toHaveLength(1);
  expect(document.body.textContent).toContain('used by 4 parts above');
});

test('a checking poll cannot hide a failed Keep as-is request or change its retry', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const screen = renderPage();
  const view = sampleView();
  const checking = { ...view.checking, active: true, total: 3, startedAt: NOW };
  await screen.answer('architecture.get', { ...view, checking });
  click(body('button[data-bento-tile="t-sub"]')[0]);
  click(btn('Keep as-is'));
  act(() => { vi.advanceTimersByTime(1_500); });
  expect(screen.calls('architecture.get')).toHaveLength(2);
  await screen.answer('architecture.get', { ...view, checking: { ...checking, done: 1 } });
  await screen.fail('architecture.act', 'Could not save decision');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not save decision');
  click(btn('Try again'));
  const actions = screen.calls('architecture.act');
  expect(actions).toEqual([actions[0], actions[0]]);
  await screen.answer('architecture.act', { ...view, checking: { ...view.checking, error: 'Background review failed' } });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Background review failed');
  click(btn('Try again'));
  expect(screen.calls('architecture.act').at(-1)).toEqual({ op: 'analyze', windowDays: 30 });
  await screen.answer('architecture.act', view);
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

test('bento lens switching updates labels and tile popover triggers Fix with Lead and Keep as-is', async () => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView());

  click(body('button[data-bento-tile="t-sub"]')[0]);
  const dialog = document.body.querySelector('[role="dialog"][aria-label="subscriptions.ts"]');
  expect(dialog?.textContent).toContain('Sign-in, plan limits and billing checks');

  click(body('[role="dialog"] button').find((el) => el.textContent?.includes('Keep as-is')));
  expect(screen.calls('architecture.act')[0]).toEqual({
    op: 'keepAsIs',
    findingKey: 'sub-trouble',
    keptAsIs: true,
    note: null,
    windowDays: 30,
  });
  await screen.answer('architecture.act', sampleView());

  click(body('button[data-bento-tile="t-sub"]')[0]);
  click(body('[role="dialog"] button').find((el) => el.textContent?.includes('Fix with Lead')));
  expect(window.location.hash).toBe('#/p/p-a/lead');
  expect(pendingLeadDraft('p-a')).toContain('subscriptions.ts');
  expect(pendingLeadDraft('p-a')).toContain('packages/server/src/subscriptions.ts');
  expect(screen.calls('chat.send')).toEqual([]);

  click(btn('Most edited'));
  expect(body('button[data-bento-tile="t-runner"]')[0]?.textContent).toContain('14 edits');
  click(btn('Size'));
  expect(body('button[data-bento-tile="t-migrator"]')[0]?.textContent).toContain('930 lines · Stable');
});

test('390px mobile renders inline tile popover and responsive actions cleanly', async () => {
  const screen = renderPage(true);
  const view = sampleView();
  await screen.answer('architecture.get', {
    ...view,
    links: [...view.links, { from: 'engine', to: 'server', count: 50, busy: true }],
  });
  expect(body('[data-flow-layout="stack"] [role="img"]').map((el) => el.getAttribute('aria-label'))).toEqual([
    'web uses server', 'server uses engine · Busy link', 'engine uses storage · Busy link',
  ]);

  expect(btn('Check 3 changes')).toBeDefined();
  click(body('button[data-bento-tile="t-sub"]')[0]);
  const dialog = document.body.querySelector('[role="dialog"][aria-label="subscriptions.ts"]');
  expect(dialog).not.toBeNull();
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
});

test('renders first-run, checking progress, and retryable error states', async () => {
  const firstRun = renderPage(false);
  await firstRun.answer('architecture.get', emptyView());
  expect(document.body.textContent).toContain('See how your project fits together');
  click(btn('Map this project'));
  expect(firstRun.calls('architecture.act')).toEqual([{ op: 'scan', windowDays: 30 }]);
  await firstRun.answer('architecture.act', emptyView({
    checking: {
      active: true,
      total: 3,
      done: 2,
      startedAt: NOW,
      error: null,
      files: [
        { path: 'a.ts', name: 'subscriptions.ts', status: 'done' },
        { path: 'b.ts', name: 'hub.ts', status: 'done' },
        { path: 'c.ts', name: 'runner.ts', status: 'checking' },
      ],
    },
  }));
  expect(document.body.textContent).toContain('Checking 3 changed files…');
  expect(document.body.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('2');
  unmountPages();

  const failed = renderPage(false);
  await failed.fail('architecture.get', 'Engine unavailable');
  expect(document.body.textContent).toContain('Engine unavailable');
  click(btn('Ask Lead'));
  await failed.fail('chat.open', 'Lead unavailable');
  expect(document.body.textContent).toContain('Lead unavailable');
  click(btn('Try again'));
  expect(failed.calls('architecture.get')).toHaveLength(2);
  await failed.answer('architecture.get', sampleView());
  expect(document.body.textContent).toContain('94%');
});

test('Worth fixing hands off Fix/Update with Lead briefs to Lead Chat draft and handles Keep as-is + collapsible Undo', async () => {
  const screen = renderPage(false);
  const findings: ArchView['findings'] = [
    ...sampleView().findings,
    {
      key: 'tools-split',
      kind: 'split_across_files',
      label: 'Split across 4 files',
      severity: 'watch',
      subject: 'tools.ts + 3 linked files',
      path: 'packages/engine/src/tools.ts',
      partId: 'engine',
      why: 'Adding one Lead tool means editing 4 files at once.',
      stats: 'edited together 11 of 12 times',
      linkedFiles: ['packages/engine/src/registry.ts'],
      actionLabel: 'Fix with Lead',
      keptAsIs: false,
      note: null,
    },
    {
      key: 'doc-storage',
      kind: 'outdated_doc',
      label: 'Outdated doc',
      severity: 'info',
      subject: 'docs/v3-storage.md',
      path: 'docs/v3-storage.md',
      partId: null,
      why: 'Lists 31 project tables; the code now has 32.',
      stats: 'updated 12 days ago',
      linkedFiles: [],
      actionLabel: 'Update with Lead',
      keptAsIs: false,
      note: null,
    },
    {
      key: 'kept-one',
      kind: 'mixed_responsibilities',
      label: 'Mixed responsibilities',
      severity: 'watch',
      subject: 'session.ts',
      path: 'packages/engine/src/acp/session.ts',
      partId: 'engine',
      why: 'Starts AI sessions and also tracks usage.',
      stats: '575 lines · 2 failed builds',
      linkedFiles: [],
      actionLabel: 'Fix with Lead',
      keptAsIs: true,
      note: 'Acceptable for now',
    },
  ];
  await screen.answer('architecture.get', sampleView({ findings }));

  const section = document.body.querySelector('section[aria-labelledby="arch-worth-fixing-heading"]')!;
  expect(section.textContent).toContain('Too much in one file');
  expect(section.textContent).toContain('Split across 4 files');
  expect(section.textContent).toContain('Outdated doc');
  expect(section.querySelector('[data-finding-key="kept-one"]')).toBeNull();
  expect(section.textContent).toContain('1 item marked "Keep as-is"');

  click(section.querySelector('[data-finding-key="doc-storage"] button'));
  expect(window.location.hash).toBe('#/p/p-a/lead');
  expect(pendingLeadDraft('p-a')).toContain('refresh docs/v3-storage.md');
  expect(screen.calls('chat.send')).toEqual([]);

  const keepBtn = Array.from(section.querySelectorAll<HTMLElement>('[data-finding-key="tools-split"] button'))
    .find((el) => el.textContent?.trim() === 'Keep as-is');
  click(keepBtn);
  expect(screen.calls('architecture.act')[0]).toEqual({
    op: 'keepAsIs',
    findingKey: 'tools-split',
    keptAsIs: true,
    note: null,
    windowDays: 30,
  });
  await screen.answer('architecture.act', sampleView({
    findings: findings.map((f) => (f.key === 'tools-split' ? { ...f, keptAsIs: true } : f)),
  }));
  expect(section.textContent).toContain('2 items marked "Keep as-is"');

  const toggle = Array.from(section.querySelectorAll<HTMLElement>('button'))
    .find((el) => el.textContent?.includes('2 items marked "Keep as-is"'));
  click(toggle);
  expect(section.querySelector('[data-finding-key="kept-one"]')).not.toBeNull();
  const undoBtn = Array.from(section.querySelectorAll<HTMLElement>('[data-finding-key="kept-one"] button'))
    .find((el) => el.textContent?.trim() === 'Undo');
  click(undoBtn);
  expect(screen.calls('architecture.act')[1]).toEqual({
    op: 'keepAsIs',
    findingKey: 'kept-one',
    keptAsIs: false,
    note: 'Acceptable for now',
    windowDays: 30,
  });
});

test('?part= drill-down renders MasterDetail on desktop and DrillPage push on mobile with Back unwind', async () => {
  const drillView = sampleView({
    parts: sampleView().parts.map((part) => (part.id === 'engine' ? {
      ...part,
      overview: 'Project Engine does the real work for one project.',
      flowSteps: [
        { order: 1, folder: 'pipeline/', name: 'Slice Pipeline', summary: 'Plans, builds and tests slices', tone: 'trouble', statusLabel: 'runner.ts', topFile: 'packages/engine/src/pipeline/runner.ts' },
        { order: 2, folder: 'tools/', name: 'Relay Tools', summary: 'Actions AI builders can take', tone: 'watch', statusLabel: 'tools.ts', topFile: 'packages/engine/src/tools/tools.ts' },
      ],
    } : part)),
    files: [
      { path: 'packages/engine/src/pipeline/runner.ts', name: 'runner.ts', partId: 'engine', folder: 'pipeline/', lines: 842, complexity: 28, edits: 14, failedBuilds: 4, imports: [], importedByCount: 3, tone: 'trouble', subtitle: '842 lines · 4 failed builds' },
      { path: 'packages/engine/src/tools/tools.ts', name: 'tools.ts', partId: 'engine', folder: 'tools/', lines: 520, complexity: 16, edits: 12, failedBuilds: 0, imports: [], importedByCount: 2, tone: 'watch', subtitle: '520 lines' },
      { path: 'packages/engine/src/tools/registry.ts', name: 'registry.ts', partId: 'engine', folder: 'tools/', lines: 220, complexity: 8, edits: 11, failedBuilds: 0, imports: [], importedByCount: 1, tone: 'calm', subtitle: '220 lines' },
    ],
    coChangeGroups: [
      { primaryFile: 'packages/engine/src/tools/tools.ts', files: ['packages/engine/src/tools/tools.ts', 'packages/engine/src/tools/registry.ts'], sharedCommits: 11, totalCommits: 12, affinity: 0.92, label: 'tools.ts + 1 linked file', detail: 'Edited together 11 of 12 times' },
    ],
    findings: [
      ...sampleView().findings,
      {
        key: 'engine-runner',
        kind: 'hard_to_change_safely',
        label: 'Hard to change safely',
        severity: 'trouble',
        subject: 'runner.ts',
        path: 'packages/engine/src/pipeline/runner.ts',
        partId: 'engine',
        why: 'Every slice step passes through this file.',
        stats: '842 lines · 4 failed builds',
        linkedFiles: [],
        actionLabel: 'Fix with Lead',
        keptAsIs: false,
        note: null,
      },
    ],
  });

  setPhone(false);
  window.location.hash = '#/p/p-a/architecture?part=engine';
  const desktop = renderOnWire(<Architecture projectId="p-a" />);
  await desktop.answer('architecture.get', drillView);
  expect(document.body.querySelector('aside[aria-label="Parts"]')).not.toBeNull();
  expect(document.body.querySelector('[data-slot="detail-header"] h2')?.textContent).toContain('Project Engine');
  expect(document.body.textContent).toContain('Project Engine does the real work for one project.');
  expect(body('[data-flow-step]')).toHaveLength(2);
  expect(document.body.querySelector('[data-drill-tile="registry.ts"]')?.getAttribute('data-linked')).toBe('true');
  const drillList = document.body.querySelector('section[aria-label="Worth fixing here"]')!;
  expect(drillList.textContent).toContain('runner.ts');
  expect(drillList.textContent).not.toContain('subscriptions.ts');

  const serverOption = body('[role="option"]').find((el) => el.textContent?.includes('Host Server'));
  click(serverOption);
  expect(window.location.hash).toBe('#/p/p-a/architecture?part=server');

  click(document.body.querySelector('button[aria-label="Back to All parts"]'));
  expect(window.location.hash).toBe('#/p/p-a/architecture');
  unmountPages();

  setPhone(true);
  window.location.hash = '#/p/p-a/architecture?part=engine';
  const mobile = renderOnWire(<Architecture projectId="p-a" />);
  await mobile.answer('architecture.get', drillView);
  expect(document.body.querySelector('aside[aria-label="Parts"]')).toBeNull();
  expect(document.body.querySelector('button[aria-label="Back to All parts"]')).not.toBeNull();
  expect(document.body.textContent).toContain('How work moves through it');
  click(body('section[aria-label="Worth fixing here"] button').find((el) => el.textContent?.trim() === 'Keep as-is'));
  await mobile.fail('architecture.act', 'Keep failed');
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('Keep failed');
  click(btn('Try again'));
  expect(mobile.calls('architecture.act')).toHaveLength(2);
  click(document.body.querySelector('button[aria-label="Back to All parts"]'));
  expect(window.location.hash).toBe('#/p/p-a/architecture');
});

test('Bento orders Trouble spots tiles honestly by size, shows 2 tiles in small slots, and WorthFixingList toggles past 10 items', async () => {
  const screen = renderPage(false);
  const view = sampleView({
    tiles: [
      { id: 'eng-small-red', kind: 'file', partId: 'engine', label: 'tiny.ts', subtitle: '40 lines · 3 failed builds', weight: 40, tone: 'trouble', path: 'packages/engine/src/tiny.ts', linkedFiles: [], edits: 2, failedBuilds: 3 },
      { id: 'eng-big-calm', kind: 'file', partId: 'engine', label: 'big.ts', subtitle: '980 lines · Stable', weight: 980, tone: 'calm', path: 'packages/engine/src/big.ts', linkedFiles: [], edits: 1, failedBuilds: 0 },
      { id: 'eng-mid-watch', kind: 'file', partId: 'engine', label: 'mid.ts', subtitle: '500 lines', weight: 500, tone: 'watch', path: 'packages/engine/src/mid.ts', linkedFiles: [], edits: 3, failedBuilds: 0 },
      { id: 'c-1', kind: 'file', partId: 'contract', label: 'big-contract.ts', subtitle: '400 lines · Stable', weight: 400, tone: 'calm', path: 'packages/contract/src/big-contract.ts', linkedFiles: [], edits: 1, failedBuilds: 0 },
      { id: 'c-2', kind: 'file', partId: 'contract', label: 'small-contract.ts', subtitle: '120 lines · Stable', weight: 120, tone: 'calm', path: 'packages/contract/src/small-contract.ts', linkedFiles: [], edits: 1, failedBuilds: 0 },
    ],
    findings: Array.from({ length: 13 }, (_, i) => ({
      key: `f-${String(i).padStart(2, '0')}`,
      kind: i === 12 ? 'too_much_in_one_file' as const : 'mixed_responsibilities' as const,
      label: i === 12 ? 'Too much in one file' : 'Mixed responsibilities',
      severity: i === 12 ? 'trouble' as const : 'watch' as const,
      subject: `file${i}.ts`,
      path: `packages/engine/src/file${i}.ts`,
      partId: 'engine',
      why: 'Needs attention.',
      stats: `${100 + i * 20} lines`,
      linkedFiles: [],
      actionLabel: 'Fix with Lead' as const,
      keptAsIs: false,
      note: null,
    })),
  });
  await screen.answer('architecture.get', view);

  // Trouble spots lens orders strictly by weight descending (big.ts -> mid.ts -> tiny.ts)
  const engOrder = body('[data-bento-region="engine"] button[data-bento-tile]').map((el) => el.getAttribute('data-bento-tile'));
  expect(engOrder).toEqual(['eng-big-calm', 'eng-mid-watch', 'eng-small-red']);
  // Small slot shows 2 tiles
  expect(body('[data-bento-region="contract"] button[data-bento-tile]')).toHaveLength(2);

  // Worth fixing ranks trouble first, shows 10 rows initially, and toggles Show 3 more items / Show fewer
  const section = document.body.querySelector('section[aria-labelledby="arch-worth-fixing-heading"]')!;
  const initialRows = Array.from(section.querySelectorAll('[data-finding-key]'));
  expect(initialRows).toHaveLength(10);
  expect(initialRows[0]?.getAttribute('data-finding-key')).toBe('f-12');

  const moreBtn = Array.from(section.querySelectorAll<HTMLElement>('button')).find((el) => el.textContent?.trim() === 'Show 3 more items');
  expect(moreBtn).toBeDefined();
  click(moreBtn);
  expect(section.querySelectorAll('[data-finding-key]')).toHaveLength(13);

  const fewerBtn = Array.from(section.querySelectorAll<HTMLElement>('button')).find((el) => el.textContent?.trim() === 'Show fewer');
  expect(fewerBtn).toBeDefined();
  click(fewerBtn);
  expect(section.querySelectorAll('[data-finding-key]')).toHaveLength(10);
});

test('renders the disabled empty state with one-click enable and link to project settings', async () => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', emptyView({ enabled: false }));
  expect(document.body.textContent).toContain('Architecture map is off');
  expect(document.body.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.disabled).toBe(true);

  click(btn('Open settings'));
  expect(window.location.hash).toBe('#/p/p-a/settings?tab=general');

  window.location.hash = '#/p/p-a/architecture';
  click(btn('Enable architecture map'));
  expect(screen.calls('architecture.act')).toEqual([{ op: 'setEnabled', enabled: true, windowDays: 30 }]);
  await screen.answer('architecture.act', sampleView({ enabled: true }));
  expect(document.body.textContent).not.toContain('Architecture map is off');
  expect(document.body.textContent).toContain('94%');
});

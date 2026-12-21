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
    matches: query.includes('767') || query.includes('639') ? matches : false,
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
    { id: 'web->server', fromRoleId: 'web', toRoleId: 'server', label: 'Live Views & RPCs (/ws)', busy: false },
    { id: 'server->docker', fromRoleId: 'server', toRoleId: 'docker', label: 'Docker socket', busy: false, dashed: true },
    { id: 'server->engine', fromRoleId: 'server', toRoleId: 'engine', label: 'Supervised IPC + leases', busy: false },
    { id: 'engine->ai-cli', fromRoleId: 'engine', toRoleId: 'ai-cli', label: 'ACP + stdio MCP', busy: true },
    { id: 'engine->storage', fromRoleId: 'engine', toRoleId: 'storage', label: 'WAL + >2 KB blobs', busy: false },
  ],
  patterns: [
    { id: 'push-views', category: 'Live state', title: 'Push-only typed views', rule: 'Screens subscribe over WebSocket instead of polling.', files: ['views/hub.ts', 'transport/react.tsx'], status: 'consistent', driftCount: 0, driftingFiles: [] },
    { id: 'one-job', category: 'Module structure', title: 'One job per orchestrator (< 600 lines)', rule: 'Core files stay focused instead of mixing unrelated jobs.', files: ['pipeline/runner.ts'], status: 'drifting', driftCount: 4, driftingFiles: ['previews/manager.ts', 'pipeline/adapters.ts', 'ChatFeed.tsx', 'SystemSettings.tsx'] },
  ],
  patternSummary: { consistentCount: 5, totalCount: 6, driftingCount: 1 },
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
  patternSummary: { consistentCount: 0, totalCount: 0, driftingCount: 0 },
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

test('renders v3 header, SectionJumpNav, 3-cell Patterns summary strip, and window/update/refresh actions', async () => {
  const screen = renderPage(false);
  expect(document.body.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(screen.calls('architecture.get')).toEqual([{ windowDays: 30 }]);

  await screen.answer('architecture.get', sampleView());
  const text = document.body.textContent ?? '';
  expect(text).toContain('Mapped at abc1234 · 3 files changed');
  expect(text).toContain('Codebase health');
  expect(text).toContain('94%');
  expect(text).toContain('Patterns & boundaries');
  expect(text).toContain('5 of 6');
  expect(text).toContain('1 pattern drifting');
  expect(text).toContain('0 circular imports');
  expect(text).toContain('Worth fixing');
  expect(body('span').some((el) => el.textContent === 'Down from 6')).toBe(true);
  expect(body('svg[aria-label^="Worth fixing over 30 days"]')).toHaveLength(1);

  const jumpLabels = body('nav[aria-label="Sections"] button').map((el) => el.textContent?.trim());
  expect(jumpLabels).toEqual(['Blueprint', 'Patterns', 'Codebase map', 'Worth fixing']);
  click(btn('Patterns'));
  expect(btn('Patterns')?.getAttribute('aria-current')).toBe('true');

  click(btn('7d'));
  expect(screen.calls('architecture.get')).toEqual([{ windowDays: 30 }, { windowDays: 7 }]);
  await screen.answer('architecture.get', sampleView({ windowDays: 7 }));

  click(btn('Update blueprint (3)'));
  expect(screen.calls('architecture.act')[0]).toEqual({ op: 'analyze', windowDays: 7 });
  await screen.fail('architecture.act', 'Review unavailable');
  click(btn('Try again'));
  expect(screen.calls('architecture.act')[1]).toEqual({ op: 'analyze', windowDays: 7 });
  await screen.answer('architecture.act', sampleView({ windowDays: 7, changedFilesSinceReview: 0 }));

  click(body('button[aria-label="Refresh vital signs"]')[0]);
  expect(screen.calls('architecture.act').at(-1)).toEqual({ op: 'scan', windowDays: 7 });
  await screen.answer('architecture.act', sampleView({ windowDays: 7 }));
});

test('SystemBlueprint renders tiered bands, solid/dashed role cards, labeled flow pills, and ?role= navigation', async () => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView());

  expect(body('[data-blueprint-layout="stage"] [data-blueprint-tier]')).toHaveLength(4);
  expect(body('[data-blueprint-layout="stage"] button[data-role-node]')).toHaveLength(7);
  expect(body('[data-blueprint-layout="stack"] button[data-role-node]')).toHaveLength(7);
  expect(body('[data-blueprint-layout="stage"] button[data-role-node="docker"]')[0]?.className).toContain('border-dashed');
  expect(body('[data-blueprint-layout="stage"] button[data-role-node="ai-cli"]')[0]?.className).toContain('border-dashed');
  expect(body('[data-blueprint-layout="stage"] [data-flow-pill="web->server"]')[0]?.textContent).toBe('Live Views & RPCs (/ws)');
  expect(body('[data-blueprint-layout="stage"] [data-flow-pill="engine->ai-cli"]')[0]?.textContent).toBe('ACP + stdio MCP');
  expect(body('[data-blueprint-layout="stack"] [data-flow-pill]').length).toBeGreaterThanOrEqual(3);
  expect(document.body.textContent).toContain('Shared with AI builders');

  click(body('[data-blueprint-layout="stage"] button[data-role-node="engine"]')[0]);
  expect(window.location.hash).toBe('#/p/p-a/architecture?role=engine');
});

test('PatternsGrid renders drift cues, file chips with overflow, and Fix with Lead draft handoff', async () => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView());

  const section = document.body.querySelector('section#arch-patterns')!;
  expect(section.querySelector('[data-pattern-id="push-views"]')?.textContent).toContain('Consistent');
  const drifting = section.querySelector('[data-pattern-id="one-job"]')!;
  expect(drifting.textContent).toContain('Drifting in 4 files');
  expect(drifting.textContent).toContain('previews/manager.ts');
  expect(drifting.textContent).toContain('+1');

  click(Array.from(drifting.querySelectorAll('button')).find((el) => el.textContent?.includes('Fix with Lead')));
  expect(window.location.hash).toBe('#/p/p-a/lead');
  expect(pendingLeadDraft('p-a')).toContain('One job per orchestrator');
  expect(pendingLeadDraft('p-a')).toContain('previews/manager.ts');
  expect(screen.calls('chat.send')).toEqual([]);
});

test('renders multi-step mapping checklist with Cancel and retryable blueprint error alongside live vital signs', async () => {
  const mapping = renderPage(false);
  await mapping.answer('architecture.get', emptyView({
    checking: {
      active: true,
      total: 3,
      done: 2,
      startedAt: NOW,
      error: null,
      progressPct: 58,
      files: [],
      steps: [
        { id: 'count', label: 'Counted 551 files', status: 'done', detail: 'vital signs' },
        { id: 'read', label: 'Reading engine/pipeline…', status: 'running', detail: '58%' },
        { id: 'write', label: 'Write blueprint & patterns', status: 'pending' },
      ],
    },
  }));
  expect(document.body.textContent).toContain('Mapping roles, patterns & trouble spots…');
  expect(document.body.textContent).toContain('Counted 551 files');
  expect(document.body.textContent).toContain('Reading engine/pipeline…');
  expect(document.body.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('58');
  click(btn('Cancel'));
  expect(mapping.calls('architecture.act')).toEqual([{ op: 'cancel', windowDays: 30 }]);
  await mapping.answer('architecture.act', emptyView());
  unmountPages();

  const errored = renderPage(false);
  await errored.answer('architecture.get', sampleView({
    checking: { active: false, total: 0, done: 0, files: [], startedAt: null, error: 'The Architect model hit its usage limit at 41%.' },
  }));
  expect(document.body.textContent).toContain("Couldn't finish the blueprint");
  expect(document.body.textContent).toContain('Vital signs · still current');
  expect(document.body.textContent).toContain('runner.ts');
  expect(document.body.textContent).toContain('abc1234');
  click(btn('Retry'));
  expect(errored.calls('architecture.act')).toEqual([{ op: 'analyze', windowDays: 30 }]);
  await errored.answer('architecture.act', sampleView());
  expect(document.body.textContent).not.toContain("Couldn't finish the blueprint");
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
  click(btn('Retry'));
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
  expect(screen.calls('chat.send')).toEqual([]);

  click(btn('Most edited'));
  expect(body('button[data-bento-tile="t-runner"]')[0]?.textContent).toContain('14 edits');
  click(btn('Size'));
  expect(body('button[data-bento-tile="t-migrator"]')[0]?.textContent).toContain('930 lines · Stable');
});

test('390px mobile renders compact jump labels, stacked blueprint, inline tile popover, and actions cleanly', async () => {
  const screen = renderPage(true);
  await screen.answer('architecture.get', sampleView());

  const jumpLabels = body('nav[aria-label="Sections"] button').map((el) => el.textContent?.trim());
  expect(jumpLabels).toEqual(['Blueprint', 'Patterns', 'Map', 'Fixes']);
  expect(body('[data-blueprint-layout="stack"] [data-blueprint-tier]')).toHaveLength(4);
  expect(btn('Update blueprint (3)')).toBeDefined();

  click(body('button[data-bento-tile="t-sub"]')[0]);
  expect(document.body.querySelector('[role="dialog"][aria-label="subscriptions.ts"]')).not.toBeNull();
  act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
});

test('Worth fixing renders semantic AI badges, enriched Fix with Lead briefs, Show N more, and Keep as-is + Undo', async () => {
  const screen = renderPage(false);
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
  expect(section.textContent).toContain('Show 1 more item');
  click(Array.from(section.querySelectorAll<HTMLElement>('button')).find((el) => el.textContent?.includes('Show 1 more item')));
  expect(section.textContent).toContain('Show fewer');

  const fixLeakBtn = Array.from(section.querySelectorAll<HTMLElement>('[data-finding-key="f-leak"] button'))
    .find((el) => el.textContent?.includes('Fix with Lead'));
  click(fixLeakBtn);
  expect(window.location.hash).toBe('#/p/p-a/lead');
  expect(pendingLeadDraft('p-a')).toContain('Boundary leak');
  expect(pendingLeadDraft('p-a')).toContain('owning role boundary');
  expect(pendingLeadDraft('p-a')).toContain('290 lines · 3 repairs');
  expect(screen.calls('chat.send')).toEqual([]);

  const keepBtn = Array.from(section.querySelectorAll<HTMLElement>('[data-finding-key="f-dup"] button'))
    .find((el) => el.textContent?.trim() === 'Keep as-is');
  click(keepBtn);
  expect(screen.calls('architecture.act')[0]).toEqual({ op: 'keepAsIs', findingKey: 'f-dup', keptAsIs: true, note: null, windowDays: 30 });
  await screen.answer('architecture.act', sampleView({ findings: findings.map((f) => (f.key === 'f-dup' ? { ...f, keptAsIs: true } : f)) }));
  expect(section.textContent).toContain('2 items marked "Keep as-is"');

  click(Array.from(section.querySelectorAll<HTMLElement>('button')).find((el) => el.textContent?.includes('2 items marked "Keep as-is"')));
  expect(section.querySelector('[data-finding-key="kept-one"]')?.textContent).toContain('Mixed responsibilities');
  const undoBtn = Array.from(section.querySelectorAll<HTMLElement>('[data-finding-key="kept-one"] button')).find((el) => el.textContent?.trim() === 'Undo');
  click(undoBtn);
  expect(screen.calls('architecture.act')[1]).toEqual({ op: 'keepAsIs', findingKey: 'kept-one', keptAsIs: false, note: 'Acceptable for now', windowDays: 30 });
});

test('?role= and legacy ?part= drill-down render ROLES rail, Owns vs Stays out of, steps, patterns, folders & Back unwind', async () => {
  const drillView = sampleView({
    roles: sampleView().roles!.map((role) => (role.id === 'engine' ? {
      ...role,
      overview: 'One worker per project that does the real building.',
      owns: [{ label: 'The project database & saved blobs', detail: 'only writer' }, { label: 'Worktrees & merge queue' }],
      staysOutOf: [{ label: 'Sign-in & access tokens', detail: 'Host Server' }, { label: 'The Docker socket', detail: 'Sidecar' }],
      flowSteps: [
        { order: 1, title: 'Wake & lease', summary: 'Host grants a slot', file: 'packages/engine/src/main.ts' },
        { order: 2, title: 'Run each step', summary: 'Hands work to an AI CLI', file: 'packages/engine/src/pipeline/adapters.ts', tone: 'trouble' },
      ],
      patternIds: ['push-views', 'one-job'],
    } : role)),
    findings: [
      ...sampleView().findings,
      {
        key: 'eng-drift', kind: 'pattern_drift', label: 'Pattern drift', severity: 'trouble', source: 'architect',
        subject: 'pipeline/adapters.ts', path: 'packages/engine/src/pipeline/adapters.ts', partId: 'engine',
        why: '40+ helpers for three runner dialects in one file.', stats: '1,086 lines · 4 failed builds',
        linkedFiles: [], actionLabel: 'Fix with Lead', keptAsIs: false, note: null,
      },
    ],
    files: [{ path: 'packages/engine/src/pipeline/runner.ts', name: 'runner.ts', partId: 'engine', folder: 'pipeline/', lines: 842, complexity: 28, edits: 14, failedBuilds: 4, imports: [], importedByCount: 3, tone: 'trouble', subtitle: '842 lines · 4 failed builds' }],
  });

  setPhone(false);
  window.location.hash = '#/p/p-a/architecture';
  window.history.pushState(null, '', '#/p/p-a/architecture?role=engine');
  const desktop = renderOnWire(<Architecture projectId="p-a" />);
  await desktop.answer('architecture.get', drillView);
  const rail = document.body.querySelector('aside[aria-label="Roles"]')!;
  expect(rail.textContent).toContain('Optional');
  expect(rail.textContent).toContain('External');
  expect(document.body.querySelector('[data-slot="detail-header"] h2')?.textContent).toContain('Project Engine');
  expect(document.body.querySelector('[data-boundary-col="owns"]')?.textContent).toContain('only writer');
  expect(document.body.querySelector('[data-boundary-col="stays-out"]')?.textContent).toContain('Host Server');
  expect(document.body.querySelector('[data-flow-step="2"]')?.textContent).toContain('pipeline/adapters.ts');
  expect(document.body.querySelector('[data-role-pattern="one-job"]')?.textContent).toContain('4 files drifting');
  expect(document.body.querySelector('[data-drill-folder="pipeline/"]')).not.toBeNull();
  expect(document.body.querySelector('[data-finding-key="eng-drift"]')?.textContent).toContain('Pattern drift');

  // External role with partId: null opens cleanly in the ROLES rail
  click(Array.from(rail.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => el.textContent?.includes('Docker Sidecar')));
  expect(window.location.hash).toBe('#/p/p-a/architecture?role=docker');
  expect(document.body.querySelector('[data-slot="detail-header"] h2')?.textContent).toContain('Docker Sidecar');
  expect(document.body.querySelector('[data-drill-folder]')).toBeNull();
  click(document.body.querySelector('button[aria-label="Back to Architecture"]'));
  expect(window.location.hash).toBe('#/p/p-a/architecture');
  unmountPages();

  // Legacy ?part= alias on 390px mobile pushes DrillPage with Back to Architecture
  setPhone(true);
  window.location.hash = '#/p/p-a/architecture?part=engine';
  const mobile = renderOnWire(<Architecture projectId="p-a" />);
  await mobile.answer('architecture.get', drillView);
  expect(document.body.querySelector('aside[aria-label="Roles"]')).toBeNull();
  expect(document.body.querySelector('button[aria-label="Back to Architecture"]')).not.toBeNull();
  expect(document.body.querySelector('[data-boundary-col="owns"]')?.textContent).toContain('The project database & saved blobs');
  expect(document.body.querySelector('[data-boundary-col="stays-out"]')?.textContent).toContain('The Docker socket');
});

test('?role=root shows only findings and patterns belonging to Repo Tools', async () => {
  setPhone(false);
  window.location.hash = '#/p/p-a/architecture?role=root';
  const screen = renderOnWire(<Architecture projectId="p-a" />);
  const view = sampleView();
  const path = 'scripts/release.ts';
  await screen.answer('architecture.get', {
    ...view,
    parts: [...view.parts, { ...view.parts[1]!, id: 'root', name: 'Repo Tools', path: '.' }],
    files: [{ path, name: 'release.ts', partId: 'root', folder: 'scripts/', lines: 706, complexity: 12, edits: 5, failedBuilds: 3, imports: [], importedByCount: 0, tone: 'trouble', subtitle: '706 lines' }],
    findings: [...view.findings, { ...view.findings[0]!, key: 'release', subject: 'release.ts', path, partId: 'root' }],
    patterns: [
      { ...view.patterns![0]!, id: 'release-checks', files: [path] },
      { ...view.patterns![1]!, files: ['packages/engine/src/runner.ts'], driftingFiles: ['packages/server/src/subscriptions.ts'] },
    ],
  });

  expect(body('[data-finding-key]').map((el) => el.dataset.findingKey)).toEqual(['release']);
  expect(body('[data-role-pattern]').map((el) => el.dataset.rolePattern)).toEqual(['release-checks']);
});

test('renders first-run and disabled empty states with one-click enable and settings link', async () => {
  const firstRun = renderPage(false);
  await firstRun.answer('architecture.get', emptyView());
  expect(document.body.textContent).toContain('See how your project fits together');
  click(btn('Map this project'));
  expect(firstRun.calls('architecture.act')).toEqual([{ op: 'scan', windowDays: 30 }]);
  unmountPages();

  const disabled = renderPage(false);
  await disabled.answer('architecture.get', emptyView({ enabled: false }));
  expect(document.body.textContent).toContain('Architecture map is off');
  expect(document.body.querySelector<HTMLButtonElement>('button[aria-label="Refresh vital signs"]')?.disabled).toBe(true);
  click(btn('Open settings'));
  expect(window.location.hash).toBe('#/p/p-a/settings?tab=general');
  window.location.hash = '#/p/p-a/architecture';
  click(btn('Enable architecture map'));
  expect(disabled.calls('architecture.act')).toEqual([{ op: 'setEnabled', enabled: true, windowDays: 30 }]);
  await disabled.answer('architecture.act', sampleView({ enabled: true }));
  expect(document.body.textContent).toContain('94%');
});

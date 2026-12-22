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

const finding = (key: string, severity: ArchView['findings'][number]['severity'], subject: string): ArchView['findings'][number] => ({
  ...sampleView().findings[0]!, key, severity, subject, path: `packages/server/src/${subject}`,
});
const fiveFindings = [finding('a', 'watch', 'tools.ts'), finding('b', 'trouble', 'runner.ts'), finding('c', 'watch', 'hub.ts'), finding('d', 'info', 'notes.md'), finding('e', 'trouble', 'manager.ts')];
const text = () => document.body.textContent ?? '';

test('leads with the verdict and top 3 fixes, then the parts, then the conventions, with plain freshness', async () => {
  const screen = renderPage(false);
  expect(document.body.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(screen.calls('architecture.get')).toEqual([{}]);
  await screen.answer('architecture.get', sampleView({ findings: fiveFindings }));

  expect(text()).toContain('Updated 4m ago · 3 files to review');
  expect(document.body.querySelector('[data-coverage]')?.textContent).toContain('515files scannedAI quality check 4m ago');
  expect(text()).not.toContain('% clean');
  expect(text()).not.toContain('abc1234');
  expect(btn('7d')).toBeUndefined();
  expect(body('[data-verdict]')[0]?.textContent).toBe('2 trouble spots need attention, starting with runner.ts.');
  expect(body('[data-finding-key]').map((el) => el.dataset.findingKey)).toEqual(['b', 'e', 'a']);
  expect(body('button').filter((el) => el.textContent?.trim() === 'Review draft with Lead').length).toBeGreaterThanOrEqual(3);
  click(btn('Show 2 more items'));
  expect(body('[data-finding-key]')).toHaveLength(5);

  const headings = body('h2').map((el) => el.textContent?.trim());
  expect(headings).toEqual(['Recommended fixes', 'How the parts fit together', 'Conventions spotted in code']);
  expect(body('nav[aria-label="Sections"] button').map((el) => el.textContent?.trim())).toEqual(['Fixes', 'Parts', 'Conventions']);
  expect(text()).toContain('1 of 2');
  expect(document.body.querySelector('[role="note"]')).toBeNull();
});

test('Worth fixing trend compares finding counts of distinct commits only', async () => {
  const [first, second] = sampleView().history;
  const rescan = renderPage(false);
  await rescan.answer('architecture.get', sampleView({ history: [{ ...first!, findingCount: 14 }, { ...second!, commitSha: first!.commitSha, findingCount: 9 }] }));
  expect(body('svg[aria-label^="Worth fixing"]')).toHaveLength(0);
  unmountPages();

  const changed = renderPage(false);
  await changed.answer('architecture.get', sampleView());
  expect(text()).toContain('2 fewer than 20d ago');
  expect(body('svg[aria-label="Worth fixing over recent changes: 3, 2, 1"]')).toHaveLength(1);
});

test('Worth fixing counts kept and unlisted items in both its number and its trend, and says what is open', async () => {
  const [first, , last] = sampleView().history;
  const cell = () => document.body.querySelector('[data-worth-fixing]')?.textContent;
  const items = [finding('a', 'trouble', 'runner.ts'), finding('b', 'watch', 'hub.ts'), finding('c', 'watch', 'tools.ts')];
  const history = [{ ...first!, findingCount: 2 }, { ...last!, findingCount: 3 }];
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView({ findings: items.map((item) => ({ ...item, keptAsIs: item.key === 'c' })), history }));
  expect(cell()).toContain('3items found2 open · 1 kept as-is1 more than 20d ago');

  click(body('[data-finding-key="b"] button').find((el) => el.textContent?.trim() === 'Keep as-is'));
  await screen.answer('architecture.act', sampleView({ findings: items.map((item) => ({ ...item, keptAsIs: item.key !== 'a' })), history }));
  expect(cell()).toContain('3items found1 open · 2 kept as-is1 more than 20d ago');
  unmountPages();

  const trimmed = renderPage(false);
  await trimmed.answer('architecture.get', sampleView({ truncated: true, findings: items, history: [{ ...first!, findingCount: 50 }, { ...last!, findingCount: 42 }] }));
  expect(cell()).toContain('42items found3 open · 39 not listed8 fewer than 20d ago');
  expect(body('[data-verdict]')[0]?.textContent).toBe('At least 1 trouble spot needs attention, starting with runner.ts.');

  click(btn('Keep as-is'));
  await trimmed.answer('architecture.act', sampleView({
    truncated: true, findings: items.map((item) => ({ ...item, keptAsIs: true })), history: [{ ...last!, findingCount: 42 }],
  }));
  expect(cell()).toContain('No open items shown · 3 kept as-is · 39 not listed');
  expect(body('[data-verdict]')[0]?.textContent).toContain('Unlisted items may still need attention');
  expect(text()).toContain('All listed items are marked "Keep as-is".');
});

test('a capped map that leaves out the finding just kept still offers its Undo', async () => {
  const screen = renderPage(false);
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

test('with nothing open it calls the code fine only after an AI quality check, and a new result forgets what was kept', async () => {
  const unchecked = renderPage(false);
  await unchecked.answer('architecture.get', sampleView({ review: null, findings: [], history: [] }));
  expect(body('[data-verdict]')[0]?.textContent).toBe('Code quality has not been checked yet: no AI quality review has run.');
  unmountPages();

  const screen = renderPage(false);
  const only = finding('a', 'trouble', 'runner.ts');
  await screen.answer('architecture.get', sampleView({ truncated: true, findings: [only] }));
  click(btn('Keep as-is'));
  await screen.answer('architecture.act', sampleView({ truncated: true, findings: [] }));
  expect(text()).toContain('1 item marked "Keep as-is"');
  click(btn('Update map'));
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
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView({ findings }));

  // The gone one ranks last, so it never takes a top place.
  expect(body('[data-finding-key]').map((el) => el.dataset.findingKey)).toEqual(['over_complicated', 'poor_approach', 'competing_approaches']);
  expect(document.body.querySelector('[data-worth-fixing]')?.textContent).toContain('5 open · 1 may be fixed');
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

test('a slow progress read is never doubled up, and its finished answer brings back Update map', async () => {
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
  expect(btn('Update map')).toBeDefined();
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(screen.calls('architecture.get')).toHaveLength(2);
});

test('after a dropped local analysis, retry resumes progress reads without starting a second update', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView());
  click(btn('Update map'));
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
  expect(btn('Update map')).toBeDefined();
});

test('a review whose reply drops before any progress read stays pending until a status read settles it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView());
  click(btn('Update map'));
  await screen.answer('architecture.act', sampleView());
  await screen.fail('architecture.act', 'The connection to Relay was lost');
  await screen.fail('architecture.get', 'The connection to Relay was lost');
  expect(btn('Cancel')).toBeDefined();
  expect(btn('Update map')).toBeUndefined();
  expect(document.body.querySelector('[role="alert"]')).toBeNull();

  act(() => { vi.advanceTimersByTime(1_500); });
  await screen.answer('architecture.get', sampleView({ checking: { ...sampleView().checking, active: true, total: 3, startedAt: NOW } }));
  expect(btn('Cancel')).toBeDefined();
  act(() => { vi.advanceTimersByTime(1_500); });
  await screen.answer('architecture.get', sampleView());
  expect(screen.calls('architecture.act')).toEqual([{ op: 'scan' }, { op: 'analyze' }]);
  expect(btn('Update map')).toBeDefined();
  expect(document.body.querySelector('[role="alert"]')).toBeNull();
});

test('says what the map could not cover, never claims slowed builds without history, and hides unfound conventions', async () => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView({
    truncated: true, historyUnavailable: true, hasBuildHistory: false,
    reviewCommitId: null, review: null, patterns: [], patternSummary: { goodCount: 0, rethinkCount: 0, mixedCount: 0, totalCount: 0 },
  }));
  const note = document.body.querySelector('[role="note"]')?.textContent;
  expect(note).toContain('too large to show in full');
  expect(note).toContain("Change history couldn't be read");
  expect(note).toContain('no build history here yet');
  expect(document.body.innerHTML).not.toMatch(/slowing builds/i);
  expect(text()).toContain('Run Update map for an AI quality review');
  expect(text()).not.toContain('to review');
  expect(text()).not.toContain('Conventions');
});

test('Update map scans, then runs the AI review, with one Cancel while it runs', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView());

  click(btn('Update map'));
  expect(screen.calls('architecture.act')).toEqual([{ op: 'scan' }]);
  expect(btn('Update map')).toBeUndefined();
  await screen.answer('architecture.act', sampleView());
  expect(screen.calls('architecture.act')).toEqual([{ op: 'scan' }, { op: 'analyze' }]);

  act(() => { vi.advanceTimersByTime(1_500); });
  await screen.answer('architecture.get', sampleView({ checking: { active: true, total: 3, done: 0, files: [], startedAt: NOW, error: null } }));
  expect(document.body.querySelector('[role="progressbar"]')).not.toBeNull();
  expect(body('button').filter((el) => el.textContent?.trim() === 'Cancel')).toHaveLength(1);
  click(btn('Cancel'));
  expect(screen.calls('architecture.act').at(-1)).toEqual({ op: 'cancel' });
});

test('a failed AI review reads in plain words and offers the Lead model setting', async () => {
  const screen = renderPage(false);
  const failed = sampleView({ checking: { active: false, total: 0, done: 0, files: [], startedAt: null, error: '429 usage limit reached {"request_id":"req_9"}' } });
  await screen.answer('architecture.get', failed);
  const alert = () => document.body.querySelector('[role="alert"]');
  expect(alert()?.textContent).toContain('The AI model has hit its usage limit.');
  expect(text()).not.toContain('req_9');

  click(btn('Retry'));
  await screen.answer('architecture.act', sampleView());
  expect(alert()).toBeNull();
  await screen.fail('architecture.act', 'Architecture review returned invalid JSON.');
  await screen.answer('architecture.get', sampleView());
  expect(alert()?.textContent).toContain('The AI sent back an incomplete answer.');

  click(btn('Try again'));
  await screen.answer('architecture.act', failed);
  await screen.answer('architecture.act', failed);
  click(btn('Use another model'));
  expect(window.location.hash).toBe('#/p/p-a/architecture?settings=general.lead');
});

test('the parts diagram keeps every AI flow label, including ones that skip a band, and marks those no import confirms', async () => {
  const screen = renderPage(false);
  const view = sampleView();
  const flows = [
    ...view.flows!.map((flow) => (flow.id === 'server->docker' ? { ...flow, busy: true } : flow)),
    { id: 'web->contract', fromRoleId: 'web', toRoleId: 'contract', label: 'Typed messages', busy: false, verified: true },
  ];
  await screen.answer('architecture.get', { ...view, flows });

  expect(body('[data-blueprint-layout="stage"] [data-blueprint-tier]')).toHaveLength(4);
  expect(body('[data-blueprint-layout="stage"] button[data-role-node]')).toHaveLength(7);
  const pills = (layout: string) => body(`[data-blueprint-layout="${layout}"] [data-flow-pill]`);
  const labels = (layout: string) => pills(layout).map((el) => el.textContent).sort();
  expect(labels('stage')).toEqual(['ACP + stdio MCP? (unconfirmed)', 'Docker socket? (unconfirmed)', 'Live Views & RPCs (/ws)', 'Supervised IPC + leases? (unconfirmed)', 'WAL + >2 KB blobs']);
  expect(body('[data-blueprint-unplaced] li').map((el) => el.textContent)).toEqual(['Web App & PWAShared ContractTyped messages']);
  expect(labels('stack')).toEqual(['ACP + stdio MCP (unconfirmed)', 'Docker socket (unconfirmed)', 'Live Views & RPCs (/ws)', 'Supervised IPC + leases (unconfirmed)', 'Typed messages', 'WAL + >2 KB blobs']);
  expect(document.body.querySelector('[data-unconfirmed-note]')?.textContent).toContain('found no import between those parts');
  expect(text()).not.toContain('Shared with AI builders');

  click(body('[data-blueprint-layout="stage"] button[data-role-node="engine"]')[0]);
  expect(window.location.hash).toBe('#/p/p-a/architecture?part=engine');
});

test('the stacked diagram joins only neighbouring cards, in the direction each connection runs, and names both ends of the rest', async () => {
  const screen = renderPage(true);
  const view = sampleView();
  await screen.answer('architecture.get', { ...view, flows: view.flows!.map((flow) => (flow.id === 'web->server' ? { ...flow, fromRoleId: 'server', toRoleId: 'web' } : flow)) });
  expect(body('[data-inline-flow]').map((el) => el.querySelector('.sr-only')?.textContent)).toEqual([
    'Host Server & Auth to Web App & PWA: ', 'Host Server & Auth to Docker Sidecar: ', 'Project Engine to AI CLI Runners: ',
  ]);
  const listed = document.body.querySelector('[data-blueprint-layout="stack"] [data-blueprint-connections]')?.textContent;
  expect(listed).toContain('Host Server & AuthProject EngineSupervised IPC + leases (unconfirmed)');
  expect(listed).toContain('Project EngineSQLite & Blob StoreWAL + >2 KB blobs');
});

test('static connections read as Imports and name both endpoints when a card blocks the route', async () => {
  const screen = renderPage(false);
  await screen.answer('architecture.get', sampleView({ review: null, reviewCommitId: null, tiers: [], roles: [], flows: [], patterns: [] }));
  const pills = body('[data-blueprint-layout="stage"] [data-flow-pill]');
  expect(pills).toHaveLength(3);
  expect(new Set(pills.map((el) => el.textContent))).toEqual(new Set(['Imports']));
  expect(body('[data-blueprint-unplaced] li').map((el) => el.textContent)).toEqual(['Host ServerDatabase & FilesImports', 'Web AppShared TypesImports']);
});

test('conventions read as Good or Mixed and draft a Lead brief', async () => {
  const screen = renderPage(false);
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
  const screen = renderPage(false);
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
  const screen = renderPage();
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

test('390px mobile stacks the same verdict, fixes, parts and conventions with one Update map', async () => {
  const screen = renderPage(true);
  await screen.answer('architecture.get', sampleView());

  expect(body('nav[aria-label="Sections"] button').map((el) => el.textContent?.trim())).toEqual(['Fixes', 'Parts', 'Conventions']);
  expect(body('[data-verdict]')).toHaveLength(1);
  expect(body('[data-blueprint-layout="stack"] [data-blueprint-tier]')).toHaveLength(4);
  expect(body('button').filter((el) => el.textContent?.trim() === 'Update map')).toHaveLength(1);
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
  expect(section.textContent).toContain('Show 8 more items');
  click(Array.from(section.querySelectorAll<HTMLElement>('button')).find((el) => el.textContent?.includes('Show 8 more items')));
  expect(section.textContent).toContain('Show fewer');

  const fixLeakBtn = Array.from(section.querySelectorAll<HTMLElement>('[data-finding-key="f-leak"] button'))
    .find((el) => el.textContent?.includes('Review draft with Lead'));
  click(fixLeakBtn);
  expect(window.location.hash).toBe('#/p/p-a/lead');
  expect(pendingLeadDraft('p-a')).toContain('Boundary leak');
  expect(pendingLeadDraft('p-a')).toContain('owning part');
  expect(pendingLeadDraft('p-a')).toContain('290 lines · 3 repairs');
  expect(screen.calls('chat.send')).toEqual([]);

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
});

test('?part= (and the old ?role=) drill-down: Parts rail, Owns vs Stays out of, AI steps only, key files, and only this part\'s conventions and fixes', async () => {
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
    patterns: [
      { ...sampleView().patterns![0]!, files: ['packages/web/src/Work.tsx'] },
      { ...sampleView().patterns![1]!, files: ['packages/engine/src/runner.ts'] },
    ],
    findings: [
      ...sampleView().findings,
      {
        key: 'eng-drift', kind: 'pattern_drift', label: 'Pattern drift', severity: 'trouble', source: 'architect',
        subject: 'pipeline/adapters.ts', path: 'packages/engine/src/pipeline/adapters.ts', partId: 'engine',
        why: '40+ helpers for three runner dialects in one file.', stats: '1,086 lines · 4 failed builds',
        linkedFiles: [], actionLabel: 'Fix with Lead', keptAsIs: false, note: null,
      },
    ],
  });

  setPhone(false);
  window.location.hash = '#/p/p-a/architecture';
  window.history.pushState(null, '', '#/p/p-a/architecture?role=engine');
  const desktop = renderOnWire(<Architecture projectId="p-a" />);
  await desktop.answer('architecture.get', drillView);
  const rail = document.body.querySelector('aside[aria-label="Parts"]')!;
  expect(rail.textContent).toContain('Optional');
  expect(rail.textContent).toContain('External');
  expect(document.body.querySelector('[data-slot="detail-header"] h2')?.textContent).toContain('Project Engine');
  expect(document.body.querySelector('[data-boundary-col="owns"]')?.textContent).toContain('only writer');
  expect(document.body.querySelector('[data-boundary-col="stays-out"]')?.textContent).toContain('Host Server');
  expect(document.body.querySelector('[data-flow-step="2"]')?.textContent).toContain('pipeline/adapters.ts');
  expect(body('[data-role-pattern]').map((el) => el.dataset.rolePattern)).toEqual(['one-job']);
  expect(body('[data-key-file]').map((el) => el.textContent)).toEqual([
    'src/runner.ts842 lines · 14 edits · 4 repairs', 'src/tools.ts520 lines · 12 edits', 'src/router.ts480 lines · 2 edits',
  ]);
  expect(body('[data-finding-key]').map((el) => el.dataset.findingKey)).toEqual(['eng-drift']);

  // External part with partId: null opens cleanly in the Parts rail
  click(Array.from(rail.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => el.textContent?.includes('Docker Sidecar')));
  expect(window.location.hash).toBe('#/p/p-a/architecture?part=docker');
  expect(document.body.querySelector('[data-slot="detail-header"] h2')?.textContent).toContain('Docker Sidecar');
  expect(document.body.querySelector('[data-key-file]')).toBeNull();
  // No AI-written steps means no process section at all, never one guessed from folders.
  expect(text()).not.toContain('How work moves through it');
  click(document.body.querySelector('button[aria-label="Back to Architecture"]'));
  expect(window.location.hash).toBe('#/p/p-a/architecture');
  unmountPages();

  // 390px mobile pushes DrillPage with Back to Architecture
  setPhone(true);
  window.location.hash = '#/p/p-a/architecture?part=engine';
  const mobile = renderOnWire(<Architecture projectId="p-a" />);
  await mobile.answer('architecture.get', drillView);
  expect(document.body.querySelector('aside[aria-label="Parts"]')).toBeNull();
  expect(document.body.querySelector('button[aria-label="Back to Architecture"]')).not.toBeNull();
  expect(document.body.querySelector('[data-boundary-col="owns"]')?.textContent).toContain('The project database & saved blobs');
  expect(document.body.querySelector('[data-boundary-col="stays-out"]')?.textContent).toContain('The Docker socket');
});

test('two parts sharing one folder list only their own files and fixes', async () => {
  setPhone(false);
  window.location.hash = '#/p/p-a/architecture?part=engine-tools';
  const screen = renderOnWire(<Architecture projectId="p-a" />);
  const view = sampleView();
  const engine = view.roles!.find((role) => role.id === 'engine')!;
  await screen.answer('architecture.get', {
    ...view,
    roles: [...view.roles!, { ...engine, id: 'engine-tools', name: 'Tools', paths: ['packages/engine/src/tools.ts'] }],
    findings: [{ ...view.findings[0]!, key: 'elsewhere', path: 'packages/engine/src/runner.ts', partId: 'engine' }],
  });

  expect(body('[data-key-file]').map((el) => el.dataset.keyFile)).toEqual(['packages/engine/src/tools.ts']);
  expect(body('[data-finding-key]')).toHaveLength(0);
});

test('?part=root shows only findings and patterns belonging to Repo Tools', async () => {
  setPhone(false);
  window.location.hash = '#/p/p-a/architecture?part=root';
  const screen = renderOnWire(<Architecture projectId="p-a" />);
  const view = sampleView();
  const path = 'scripts/release.ts';
  await screen.answer('architecture.get', {
    ...view,
    parts: [...view.parts, { ...view.parts[1]!, id: 'root', name: 'Repo Tools', path: '.', topFiles: [fileMetric(path, 'release.ts', 'root', 'scripts/', 706, 5, 3, 'trouble', '706 lines')] }],
    findings: [...view.findings, { ...view.findings[0]!, key: 'release', subject: 'release.ts', path, partId: 'root' }],
    patterns: [
      { ...view.patterns![0]!, id: 'release-checks', files: [path] },
      { ...view.patterns![1]!, files: ['packages/engine/src/runner.ts'], driftingFiles: ['packages/server/src/subscriptions.ts'] },
    ],
  });

  expect(body('[data-finding-key]').map((el) => el.dataset.findingKey)).toEqual(['release']);
  expect(body('[data-role-pattern]').map((el) => el.dataset.rolePattern)).toEqual(['release-checks']);
});

test('a part with another part nested inside it lists only its own files, conventions and fixes', async () => {
  const view = sampleView();
  const [main, big] = ['src/index.ts', 'src/ui/big.ts'];
  const base = view.parts[0]!;
  const nested: ArchView = {
    ...view,
    roles: [],
    parts: [
      { ...base, id: 'src', name: 'Source', path: 'src', topFiles: [fileMetric(main, 'index.ts', 'src', '', 20, 1, 0, 'calm', '20 lines')] },
      { ...base, id: 'src/ui', name: 'UI', path: 'src/ui', topFiles: [fileMetric(big, 'big.ts', 'src/ui', '', 900, 5, 3, 'trouble', '900 lines')] },
    ],
    patterns: [{ ...view.patterns![0]!, id: 'entry', files: [main] }, { ...view.patterns![0]!, id: 'views', files: [big] }],
    findings: [
      { ...view.findings[0]!, key: 'big', path: big, partId: 'src/ui' },
      { ...view.findings[0]!, key: 'index-doc', path: 'src/README.md', partId: null },
      { ...view.findings[0]!, key: 'ui-doc', path: 'src/ui/README.md', partId: null },
    ],
  };
  const shown = () => ({
    files: body('[data-key-file]').map((el) => el.dataset.keyFile),
    conventions: body('[data-role-pattern]').map((el) => el.dataset.rolePattern),
    fixes: body('[data-finding-key]').map((el) => el.dataset.findingKey),
  });
  setPhone(false);
  window.location.hash = '#/p/p-a/architecture?part=src';
  const screen = renderOnWire(<Architecture projectId="p-a" />);
  await screen.answer('architecture.get', nested);
  expect(shown()).toEqual({ files: [main], conventions: ['entry'], fixes: ['index-doc'] });

  click(body('aside[aria-label="Parts"] [role="option"]').find((el) => el.textContent?.includes('UI')));
  expect(shown()).toEqual({ files: [big], conventions: ['views'], fixes: ['big', 'ui-doc'] });
});

test('renders first-run, disabled and load-failure states', async () => {
  const firstRun = renderPage(false);
  await firstRun.answer('architecture.get', emptyView());
  expect(text()).toContain('See how your project fits together');
  click(btn('Map this project'));
  expect(firstRun.calls('architecture.act')).toEqual([{ op: 'scan' }]);
  unmountPages();

  const disabled = renderPage(false);
  await disabled.answer('architecture.get', emptyView({ enabled: false }));
  expect(text()).toContain('Architecture map is off');
  expect((btn('Update map') as HTMLButtonElement | undefined)?.disabled).toBe(true);
  click(btn('Open settings'));
  expect(window.location.hash).toBe('#/p/p-a/settings?tab=general');
  window.location.hash = '#/p/p-a/architecture';
  click(btn('Enable architecture map'));
  expect(disabled.calls('architecture.act')).toEqual([{ op: 'setEnabled', enabled: true }]);
  await disabled.answer('architecture.act', sampleView({ enabled: true }));
  expect(text()).toContain('515files scanned');
  unmountPages();

  const broken = renderPage(false);
  await broken.fail('architecture.get', 'ENOENT /home/secret');
  expect(text()).toContain("Couldn't read the code");
  expect(text()).not.toContain('ENOENT');
});

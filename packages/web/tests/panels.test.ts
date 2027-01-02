import { type AbTestCard, type GlobalInbox, inboxDestination, type InboxItem, type QuotaWindow, type RunId, type TriggerId } from '@relay-v3/contract';
import { PARITY_DECISIONS, PARITY_HOST, PARITY_LIVE } from '@relay-v3/contract/testing';
import { describe, expect, test } from 'vitest';
import { controlSummary } from '../src/components/abtest-scorecard';
import { defaultChoices, setupOf, startsOnboarding } from '../src/components/AddProjectStepReview';
import { type Anchor, type Draft, extend, formatDrafts, lineAnchor, lineLabel } from '../src/components/diff/diff-state';
import { highlight, highlightDiff, languageFor } from '../src/components/diff/highlight';
import { modelVisualOf, niceAxisMax } from '../src/components/efficiency/EditorialBarRow';
import { clockSpan, compactHours, costText, dollars, percent, routeOf, span } from '../src/components/efficiency/format';
import { buildFrontier, buildRoutesTable, computeFrontierDomain, type RankingRow, stepRoleCounts } from '../src/components/efficiency/frontier';
import { groupAndRankSuggestions, type Suggestion } from '../src/components/efficiency/recommendations-rank';
import { filterProjectFiles, formatBytes, groupFilesByType, groupFilesByWork, kindCounts, listRecent, type ProjectFile } from '../src/components/files-grouping';
import type { RepositoryInspection } from '../src/components/FolderInspectionCallout';
import { formatAccountParts, formatQuotaWindow, resetNote } from '../src/components/format-tokens';
import { highBadge, homeInbox, type HomeScope, projectPanel } from '../src/components/home/global-inbox-model';
import { isPublicHostname, isWebhookWaiting, nextRecheckDelay, publicUrlCheck, splitAttention, suggestPublicUrl } from '../src/components/host-webhooks';
import { refreshedAlert } from '../src/components/inbox-actions';
import { inboxHref, inboxType, tomorrow9am } from '../src/components/inbox-model';
import { dirtySections, draftOf, problemsOf, savePayload, type SetupDraft } from '../src/components/settings/project-setup-draft';
import { unwatchedSourcesWarning } from '../src/components/unwatched-sources-warning';

describe('AddProjectStepReview', () => {
  const found: RepositoryInspection = {
    path: '/repo', name: 'repo', branch: 'main', branches: ['main'], envFiles: ['.env'], legacyRelay: null,
  };

  test('a new project starts Lead onboarding by default and submits neither checks nor repository instructions', () => {
    const choices = defaultChoices(found);
    expect(startsOnboarding(found, choices)).toBe(true);
    const setup = setupOf(found, choices);
    expect(setup).not.toHaveProperty('checks');
    expect(setup).not.toHaveProperty('importAiDoc');
    expect(setup).toMatchObject({ targetBranch: 'main', copyEnvFiles: true, startOnboarding: true });
  });
});

describe('abtest-scorecard', () => {
  const arm = (more: Record<string, unknown>) => ({ route: null, passed: true, durationMs: 0, costUsd: 0, costSource: null, ...more });
  const run = (trials: readonly unknown[], summary: Record<string, unknown>) => ({ trials, summary }) as unknown as AbTestCard;

  test('with no completed trial, the Control totals every recorded arm as a baseline', () => {
    const trials = [
      { status: 'running', control: arm({ durationMs: 1000, costUsd: 0.5, costSource: 'reported', repairCount: 1 }) },
      { status: 'pending', control: arm({ passed: false, durationMs: 2001, costUsd: 1, costSource: 'estimated', repairCount: 2 }) },
      { status: 'pending', control: null },
    ];
    expect(controlSummary(run(trials, { completedTrials: 0 }))).toEqual({
      baselineOnly: true, controls: 2, passed: 1, avgMs: 1501, avgRepairs: 1.5, avgFindings: null, totalCostUsd: 1.5, costSource: 'mixed',
    });
  });

  test('once a trial completes, the Control is the matched totals over completed trials only', () => {
    const trials = [{ status: 'completed', control: arm({}) }, { status: 'running', control: arm({}) }];
    const summary = { completedTrials: 1, controlPassed: 1, controlAvgMs: 900, controlAvgRepairs: 0, controlAvgFindings: null, controlTotalCostUsd: 0.2, controlCostSource: 'reported' };
    expect(controlSummary(run(trials, summary))).toEqual({
      baselineOnly: false, controls: 1, passed: 1, avgMs: 900, avgRepairs: 0, avgFindings: null, totalCostUsd: 0.2, costSource: 'reported',
    });
  });
});

describe('format', () => {
  test('dollars keeps a tenth of a cent under $1 and whole cents above', () => {
    expect([0, 0.0123, 0.9996, 1, 12.345].map(dollars)).toEqual(['$0.000', '$0.012', '$1.000', '$1.00', '$12.35']);
  });

  test('costText prices a known figure and reads No price, never $0.00, for an unpriced one', () => {
    expect([costText(0.25, 'estimated'), costText(0, 'unknown'), costText(null, 'estimated')]).toEqual(['$0.250', 'No price', 'No price']);
  });

  test('span picks ms, s or min, and a dash when unknown', () => {
    expect([null, 850, 12_345, 270_000].map(span)).toEqual(['—', '850 ms', '12.3 s', '4.5 min']);
  });

  test('percent rounds a rate to a whole percent, and a dash when unknown', () => {
    expect([null, 0, 0.666, 1].map(percent)).toEqual(['—', '0%', '67%', '100%']);
  });

  test('routeOf adds effort and speed only when set', () => {
    expect(routeOf({ runner: 'claude', model: 'opus', effort: null, speed: null })).toBe('claude/opus');
    expect(routeOf({ runner: 'codex', model: 'gpt', effort: 'high', speed: 'fast' })).toBe('codex/gpt@high:fast');
  });

  test('clockSpan and compactHours render editorial durations', () => {
    expect([null, 45_000, 220_000, 2_280_000, 8_040_000].map(clockSpan)).toEqual(['—', '45s', '3m 40s', '38m', '2h 14m']);
    expect([null, 45_000, 2_280_000, 33_840_000].map(compactHours)).toEqual(['—', '45s', '38m', '9.4h']);
  });
});

describe('frontier', () => {
  const row = (over: Partial<RankingRow> = {}): RankingRow => ({
    workflowSlug: 'feature',
    workflowKind: 'delivery',
    stepType: 'agent',
    stepName: 'build',
    runner: 'claude',
    model: 'claude-opus-4-6',
    effort: 'high',
    speed: null,
    dispatches: 10,
    firstAttemptCount: 10, firstAttemptCostUsd: 10, firstAttemptActiveMs: 600_000, firstAttemptTokens: 10_000, reworkTokens: 2_500,
    firstPassCount: 8,
    firstPassRate: 0.8,
    finalPassRate: 0.95,
    repairCount: 2,
    repairRate: 0.2,
    totalCostUsd: 10,
    reportedCostUsd: 10,
    estimatedCostUsd: 0,
    costSource: 'reported',
    avgCostUsd: 1,
    effectiveCostUsd: 1.25,
    reworkCostUsd: 2.5,
    reworkActiveMs: 120_000,
    totalActiveMs: 600_000,
    avgActiveMs: 60_000,
    inputTokens: 1_000,
    outputTokens: 500,
    cacheReadTokens: 8_000,
    cacheWriteTokens: 500,
    cacheHitRate: 0.84,
    ...over,
  });

  test('modelVisualOf assigns canonical shape glyphs and series tokens per family', () => {
    expect(modelVisualOf('codex', 'gpt-5')).toEqual({ shape: 'square', color: 'var(--series-3)' });
    expect(modelVisualOf('agy', 'gemini-4-neon')).toEqual({ shape: 'circle', color: 'var(--series-4)' });
    expect(modelVisualOf('claude', 'claude-opus-4-6')).toEqual({ shape: 'triangle', color: 'var(--series-1)' });
    expect(modelVisualOf('claude', 'claude-sonnet-4-6')).toEqual({ shape: 'diamond', color: 'var(--series-5)' });
    expect(modelVisualOf('claude', 'fable-5-2')).toEqual({ shape: 'diamond', color: 'var(--series-2)' });
  });

  test('niceAxisMax rounds positive maxima up cleanly for 4 intervals', () => {
    expect([0, 0.9, 1.1, 47, 54].map(niceAxisMax)).toEqual([1, 1, 2, 60, 60]);
  });

  test('buildFrontier plots priced routes with first-pass rates and computes delivery mean', () => {
    const rows = [
      row({ runner: 'codex', model: 'gpt-5-astra', effort: 'high', dispatches: 24, firstAttemptCount: 20, firstAttemptCostUsd: 10, avgCostUsd: 0.65, effectiveCostUsd: 0.9, firstPassRate: 0.55, finalPassRate: 0.95 }),
      row({ runner: 'claude', model: 'fable-5-2', effort: null, dispatches: 20, firstAttemptCount: 20, firstAttemptCostUsd: 12, avgCostUsd: 0.6, effectiveCostUsd: 0.75, firstPassRate: 0.8, finalPassRate: 0.97 }),
      row({ runner: 'codex', model: 'unmetered', costSource: 'unknown', avgCostUsd: 0, effectiveCostUsd: null }),
      row({ workflowKind: 'thinking', stepName: 'answer', model: 'claude-opus-4-6' }),
    ];
    expect(stepRoleCounts(rows)).toEqual({ all: 3, build: 3, review: 0, repair: 0, thinking: 1 });
    const frontier = buildFrontier(rows, 'build');
    expect(frontier.points.map((p) => [p.shortLabel, p.reworkDeltaUsd])).toEqual([
      ['Fable', expect.closeTo(0.15, 9)],
      ['Astra', expect.closeTo(0.4, 9)],
    ]);
    expect(frontier.mean).toMatchObject({
      firstPassCostUsd: expect.closeTo(0.55, 9),
      effectiveCostUsd: expect.closeTo(0.825, 9),
      firstPassRate: expect.closeTo(0.675, 9),
      finalPassRate: expect.closeTo(0.96, 9),
    });
    const domain = computeFrontierDomain(frontier.points);
    expect(domain.xTicks).toHaveLength(5);
    expect(domain.yTicks[0]).toBeLessThanOrEqual(0.55);
    expect(domain.yTicks.at(-1)).toBe(1);
  });

  test('buildRoutesTable splits rework segments across cost/time/tokens and folds low-sample routes', () => {
    const rows = [
      // One retry is already included in the route's raw totals, alongside ten first attempts.
      row({ dispatches: 11, totalCostUsd: 11, totalActiveMs: 640_000, inputTokens: 2_500 }),
      row({ stepName: 'fix', stepType: 'repair', firstAttemptCostUsd: 2, totalCostUsd: 2, reworkCostUsd: 0 }),
      row({ model: 'claude-sonnet-4-6', dispatches: 2, firstAttemptCount: 2, firstAttemptCostUsd: 1, totalCostUsd: 1, reworkCostUsd: 0.5 }),
    ];
    const withRework = buildRoutesTable(rows, 'all', 'with_rework', 'cost');
    expect(withRework.primary).toHaveLength(1);
    expect(withRework.lowSample).toHaveLength(1);
    expect(withRework.totalCostUsd).toBe(14);
    expect(buildRoutesTable(rows, 'repair', 'with_rework', 'cost').totalCostUsd).toBe(2);
    expect(withRework.primary[0]).toMatchObject({ solidValue: 10, reworkValue: 2.5, totalValue: 12.5 });

    const firstPassOnly = buildRoutesTable(rows, 'all', 'first_pass', 'cost');
    expect(firstPassOnly.totalCostUsd).toBe(11);
    expect(firstPassOnly.primary[0]).toMatchObject({ solidValue: 10, reworkValue: 0, totalValue: 10, totalActiveMs: 600_000, totalTokens: 10_000 });

    const byTime = buildRoutesTable(rows, 'all', 'with_rework', 'time');
    expect(byTime.primary[0]).toMatchObject({ solidValue: 600_000, reworkValue: 120_000 });

    const byTokens = buildRoutesTable(rows, 'all', 'with_rework', 'tokens');
    expect(byTokens.primary[0]).toMatchObject({ solidValue: 10_000, reworkValue: 2_500, totalCostUsd: 12.5, totalActiveMs: 720_000 });
  });

  test('advisor ranks window savings, then time, without treating prices, active time or percentages as savings', () => {
    const step = { workflowSlug: 'feature', stepName: 'build', route: 'claude/opus', instead: 'claude/sonnet' };
    const check = { workflowSlug: null, stepName: null, route: null, instead: null, command: 'npm test' };
    const suggestions: Suggestion[] = [
      { ...step, kind: 'false_economy', detail: 'Cheaper a dispatch ($1.00 against $3.00) but dearer a first-pass success ($4.00 against $3.00): its retries cost more than they save' },
      { ...step, kind: 'over_provisioned', savingUsd: 3, detail: 'claude/sonnet passes first time as often for $0.10 a dispatch against $0.40: about $3.00 saved over this window' },
      { ...check, kind: 'check_contention', impactMs: 450_000, detail: '' },
      { ...check, kind: 'check_slow', impactMs: 4_000_000, detail: '' },
      { ...step, route: null, instead: null, kind: 'bottleneck', impactMs: 30_000, detail: '90% of all step time (active 900s, waiting 30s, held 0s)' },
    ];
    expect(groupAndRankSuggestions(suggestions).items.map((item) => [item.suggestion.kind, item.impactLabel, item.impactSub])).toEqual([
      ['over_provisioned', '$3.00', 'est. saving'],
      ['check_slow', '1.1h', 'total runtime'],
      ['check_contention', '7m 30s', 'est. slot wait'],
      ['bottleneck', '30s', 'waiting & held'],
      ['false_economy', null, null],
    ]);
  });
});

describe('recommendations-rank', () => {
  test('headlines are plain English while models are named in words; only a command stays exact', () => {
    const none = { workflowSlug: null, stepName: null, route: null, instead: null, detail: '' };
    const step = { ...none, workflowSlug: 'feature', stepName: 'build' };
    const { items } = groupAndRankSuggestions([
      { ...step, kind: 'over_provisioned', route: 'claude/opus', instead: 'claude/sonnet', savingUsd: 3 },
      { ...step, kind: 'cache_bleed', route: 'claude/opus' },
      { ...none, kind: 'check_contention', command: 'npm run e2e' },
      { ...none, kind: 'runner_abort_rate', route: 'agy/gemini' },
      { ...step, kind: 'bottleneck' },
    ] satisfies Suggestion[]);
    expect(items.map(({ headline, subject, insteadLabel }) => [headline, subject, insteadLabel])).toEqual([
      ['Use Sonnet instead of Opus for the Build step', 'Opus (Claude)', 'Sonnet (Claude)'],
      ['Opus pays to re-read context for the Build step', 'Opus (Claude)', null],
      ['Checks wait for a free slot', 'npm run e2e', null],
      ['Gemini often stops early', 'Gemini', null],
      ['The Build step takes much of the time', 'Feature · Build', null],
    ]);
  });
});

describe('files-grouping', () => {
  type Attachment = ProjectFile['attachments'][number];

  const uuid = (n: number) => `${n}1111111-2222-4333-8444-555555555555`;
  const trigger = (n: number) => uuid(n) as TriggerId;
  const run = (n: number) => uuid(n) as RunId;

  const attach = (milestoneId: string, position: number, over: Partial<Attachment> = {}): Attachment => ({
    target: 'milestone', id: milestoneId, code: `M${position}`, title: `Milestone ${position}`, milestoneId, milestoneCode: `M${position}`, milestoneTitle: `Milestone ${position}`,
    milestoneStatus: 'active', milestoneArchived: false, milestonePosition: position, note: '', ...over,
  });
  const file = (path: string, over: Partial<ProjectFile> = {}): ProjectFile => {
    const name = path.slice(path.indexOf('/') + 1);
    const kind = ({ docs: 'doc', reports: 'report', designs: 'design', qa: 'screenshot', uploads: 'upload' } as const)[path.slice(0, path.indexOf('/')) as 'docs'];
    return { path, kind, name, title: name, summary: null, alwaysInclude: false, bytes: 100, mtimeMs: 1000, attachments: [], origin: null, ...over };
  };
  const paths = (groups: readonly { readonly files: readonly { readonly file: ProjectFile }[] }[]) => groups.map((group) => group.files.map(({ file: each }) => each.path));

  test('Work: docs, then active milestones newest first, trigger output, archived (collapsed), then unlinked; empty groups are left out', () => {
    const files = [
      file('docs/b.md'), file('docs/a.md'),
      file('reports/old-m.md', { attachments: [attach('m1', 1)], mtimeMs: 5 }),
      file('reports/new-m.md', { attachments: [attach('m2', 2)], mtimeMs: 6 }),
      file('reports/smoke.md', { origin: { kind: 'trigger', triggerId: trigger(1), triggerName: 'Smoke', schedule: 'daily', runId: run(1) }, mtimeMs: 7 }),
      file('reports/play.md', { origin: { kind: 'playbook', runId: run(2), workflowTitle: 'Audit' }, mtimeMs: 8 }),
      file('designs/old.html', { attachments: [attach('m0', 0, { milestoneArchived: true, milestoneStatus: 'shipped' })] }),
      file('qa/shot.png', { origin: { kind: 'visual_qa' }, mtimeMs: 9 }),
      file('uploads/x.txt', { mtimeMs: 10 }),
    ];
    const groups = groupFilesByWork(files);
    expect(groups.map((group) => [group.source, group.title, group.collapsed])).toEqual([
      ['docs', 'Living Docs', false],
      ['milestone', 'M2 · Milestone 2', false],
      ['milestone', 'M1 · Milestone 1', false],
      ['origin', 'Audit', false], // the newest file's group first
      ['origin', 'Smoke', false],
      ['archived', 'M0 · Milestone 0', true],
      ['unlinked', 'Unlinked / Scratch', false],
    ]);
    expect(paths(groups)).toEqual([['docs/a.md', 'docs/b.md'], ['reports/new-m.md'], ['reports/old-m.md'], ['reports/play.md'], ['reports/smoke.md'], ['designs/old.html'], ['uploads/x.txt', 'qa/shot.png']]);
    expect(groups[1]?.milestone).toEqual({ id: 'm2', status: 'active' });
    expect(groups.at(-1)?.page).toBe(10);
    expect(groupFilesByWork([])).toEqual([]);
  });

  test('Work: a file on several active milestones sits once under the newest, with the others counted; archived ones never count', () => {
    const many = file('reports/spec.md', { attachments: [attach('m1', 1), attach('m3', 3), attach('m3', 3, { target: 'slice', id: 's1' }), attach('m2', 2), attach('m0', 0, { milestoneArchived: true })] });
    const groups = groupFilesByWork([many]);
    expect(groups.map((group) => group.key)).toEqual(['milestone:m3']);
    expect(groups[0]?.files).toEqual([{ file: many, extra: 2 }]);
    // attached to archived milestones alone, a file sits under the newest of those
    const archived = file('reports/gone.md', { attachments: [attach('a1', 1, { milestoneArchived: true }), attach('a2', 2, { milestoneArchived: true })] });
    expect(groupFilesByWork([archived]).map((group) => [group.key, group.files[0]?.extra])).toEqual([['archived:a2', 1]]);
  });

  test('Work: standalone quick tasks\' files sit under Quick tasks, unless an active milestone holds them too', () => {
    const quick = attach('none', 0, { target: 'slice', id: 'q', code: null, title: 'Fix it', milestoneId: null, milestoneCode: null, milestoneTitle: null, milestoneStatus: null, milestonePosition: null });
    const groups = groupFilesByWork([
      file('uploads/only.txt', { attachments: [quick] }),
      file('uploads/old-too.txt', { attachments: [attach('m0', 0, { milestoneArchived: true }), quick], mtimeMs: 2000 }),
      file('uploads/both.txt', { attachments: [attach('m1', 1), quick] }),
    ]);
    expect(groups.map((group) => group.title)).toEqual(['M1 · Milestone 1', 'Quick tasks']);
    expect(paths(groups)).toEqual([['uploads/both.txt'], ['uploads/old-too.txt', 'uploads/only.txt']]);
  });

  test('Type groups in a fixed order and Recent is flat, newest first', () => {
    const files = [file('uploads/u.txt', { mtimeMs: 1 }), file('reports/r2.md', { mtimeMs: 4 }), file('docs/d.md', { mtimeMs: 2 }), file('reports/r1.md', { mtimeMs: 4 })];
    expect(groupFilesByType(files).map((group) => group.title)).toEqual(['Docs', 'Reports', 'Uploads']);
    expect(paths(groupFilesByType(files))).toEqual([['docs/d.md'], ['reports/r1.md', 'reports/r2.md'], ['uploads/u.txt']]);
    expect(listRecent(files).map(({ file: each }) => each.path)).toEqual(['reports/r1.md', 'reports/r2.md', 'docs/d.md', 'uploads/u.txt']);
  });

  test('search reads names, titles, summaries, milestones, notes and triggers; counts follow the search, not the kind', () => {
    const files = [
      file('docs/arch.md', { title: 'Architecture', summary: 'Locked runtime roles' }),
      file('reports/spec.md', { attachments: [attach('m1', 1, { note: 'Concept 3C' })] }),
      file('reports/smoke.md', { origin: { kind: 'trigger', triggerId: trigger(1), triggerName: 'Nightly Smoke', schedule: null, runId: run(1) } }),
      file('uploads/Notes.PDF'),
    ];
    const found = (query: string, kind: 'all' | 'report' = 'all') => filterProjectFiles(files, query, kind).map((each) => each.name);
    expect(found('NOTES')).toEqual(['Notes.PDF']);
    expect(found('runtime')).toEqual(['arch.md']);
    expect(found('concept 3c')).toEqual(['spec.md']);
    expect(found('milestone 1')).toEqual(['spec.md']);
    expect(found('nightly')).toEqual(['smoke.md']);
    expect(found('', 'report')).toEqual(['spec.md', 'smoke.md']);
    expect(kindCounts(files, 'md')).toEqual({ all: 3, doc: 1, report: 2, design: 0, screenshot: 0, upload: 0 });
  });

  test('bytes read as B, KB and MB', () => {
    expect([0, 1023, 1536, 212 * 1024, 1.4 * 1024 * 1024, 20 * 1024 ** 3].map(formatBytes)).toEqual(['0 B', '1023 B', '1.5 KB', '212 KB', '1.4 MB', '20 GB']);
  });
});

describe('format-tokens', () => {
  const NOW = 1_000_000;
  const credits: QuotaWindow = { id: 'w', label: 'AI Credits', scope: null, usedPercent: 0, resetsAt: NOW + 60_000, status: null, polledAt: 0, unit: 'credits', usedValue: 62_056, limitValue: null };

  test('only an unlimited window is a bare counter; a spent organization pool (no limit, not unlimited) draws its full meter', () => {
    expect(formatQuotaWindow({ ...credits, unlimited: true }, 0, NOW)).toMatchObject({ text: '62,056 AI credits used', percent: null });
    expect(formatQuotaWindow({ ...credits, usedPercent: 100, unlimited: false, status: 'exhausted' }, 100, NOW)).toMatchObject({ text: '62,056 AI credits used · 100%', percent: 100 });
  });

  test('a window whose reset has passed counts nothing used, and no longer repeats its stale status', () => {
    const stale: QuotaWindow = { ...credits, usedPercent: 100, unlimited: false, status: 'exhausted', resetsAt: NOW - 1 };
    expect(formatQuotaWindow(stale, 0, NOW)).toMatchObject({ text: '0 AI credits used · 0%', percent: 0 });
    expect(resetNote(stale, NOW)).toBeNull();
    expect(resetNote({ ...stale, resetsAt: NOW + 1 }, NOW)).toMatch(/^resets /);
    expect(resetNote({ ...stale, resetsAt: null }, NOW)).toBe('exhausted');
  });

  test('formatAccountParts shows a raw plan slug as its tier, drops unknown slugs and boilerplate org/email labels, and respects includePlan', () => {
    expect(formatAccountParts({ label: null, email: null, plan: 'custom_beta_slug' })).toEqual([]);
    expect(formatAccountParts({ label: 'Personal', email: 'me@example.test', plan: 'Max' })).toEqual(['Personal', 'Max']);
    expect(formatAccountParts({ label: 'Personal', email: 'me@example.test', plan: 'prolite' }, true)).toEqual(['Personal', 'me@example.test', 'Pro']);
    expect(formatAccountParts({ label: 'Pro', email: null, plan: 'pro' })).toEqual(['Pro']);
    expect(formatAccountParts({ label: "me@example.test's Organization", email: 'me@example.test', plan: 'default_claude_max_20x' }, true, false)).toEqual(['me@example.test']);
    expect(formatAccountParts({ label: "me@example.test’s Organization", email: 'me@example.test', plan: 'Max 20x' }, false, false)).toEqual([]);
    expect(formatAccountParts({ label: 'me@example.test', email: 'me@example.test', plan: 'Ultra' }, true, false)).toEqual(['me@example.test']);
    expect(formatAccountParts({ label: 'Pro', email: null, plan: 'Pro' }, false, false)).toEqual([]);
  });
});

describe('global-inbox-model', () => {
  const item = (entityId: string, occurredAt: number, over: Partial<InboxItem> = {}): InboxItem => ({
    kind: 'completion', entityId, occurrence: '1', title: entityId, subtitle: 'Inbox', occurredAt, readAt: null,
    priority: 'low', badge: 'Quick task', canDismiss: true, canSnooze: true, actions: [{ verb: 'open', label: 'Open work' }], alertKey: 'highFailedRun', ...over,
  });
  const project = (projectId: string) => ({
    projectId, engine: 'cold' as const, summary: { title: projectId.toUpperCase(), active: 0, queued: 0, releaseReady: 0, updatedAt: 1 },
  });
  const head = (projectId: string, items: InboxItem[], over: Partial<GlobalInbox['projects'][number]> = {}): GlobalInbox['projects'][number] => ({
    projectId, syncedAt: 1, stale: false, counts: { high: items.filter((each) => each.priority === 'high').length }, items, ...over,
  });

  test('a full head says how many it leaves out, and what is missing or stale is said', () => {
    const questions = Array.from({ length: 50 }, (_, n) => item(`q${n}`, n, { priority: 'high' }));
    const inbox: GlobalInbox = {
      projects: [
        head('a', questions, { counts: { high: 55 } }),
        head('b', [], { stale: true }),
        head('gone', [item('ghost', 10, { priority: 'high' })]),
      ],
    };
    const model = homeInbox(inbox, [project('a'), project('b'), project('c')]);
    expect(model.rows).toHaveLength(50);
    expect(model.more).toEqual([{ projectId: 'a', project: 'A', count: 5 }]);
    expect(model.stale).toEqual(['B']);
    expect(model.unreported).toBe(1);
  });

  test('each pill narrows rows and counts alike, and a host alert counts once, under the project it names or the Host, in Home and in that project\'s own Inbox', () => {
    const high = (entityId: string, at = 1) => item(entityId, at, { priority: 'high' });
    // a GitHub alert of sleeping project `b`, which the server reads without waking it
    const pr = item('b#7', 4, { kind: 'github_ci', priority: 'high', canSnooze: false, alertKey: 'highGithubCi' });
    const inbox: GlobalInbox = {
      host: { items: [{ item: high('sign-in', 9) }, { projectId: 'a', item: high('preview', 8) }, { projectId: 'gone', item: high('ghost') }, { projectId: 'b', item: pr }], snoozed: [] },
      projects: [
        // the head carries fewer High items than the engine counted
        head('a', [high('ask'), item('reply', 2, { priority: 'normal' })], { counts: { high: 5 } }),
        head('b', [high('held'), item('shipped', 3, { priority: 'low' })]),
      ],
    };
    const projects = [project('a'), project('b')];
    const shown = (scope?: HomeScope) => {
      const { rows, high } = homeInbox(inbox, projects, scope);
      return [rows.map((row) => `${row.project}:${row.item.entityId}${row.host ? '*' : ''}`).sort(), high];
    };
    expect(shown()).toEqual([['A:ask', 'A:preview*', 'A:reply', 'B:b#7*', 'B:held', 'B:shipped', 'Host:sign-in*'], 8]);
    expect(shown({ projectId: 'a' })).toEqual([['A:ask', 'A:preview*', 'A:reply', 'Host:sign-in*'], 6]);
    expect(shown('host')).toEqual([['Host:sign-in*'], 1]);
    expect(shown({ projectId: 'b' })).toEqual([['B:b#7*', 'B:held', 'B:shipped', 'Host:sign-in*'], 3]);
    expect(projects.map(({ projectId }) => highBadge(inbox, projects, { projectId }))).toEqual([5, 2]);
    // the preview is listed, so it is not among what is left out
    expect(homeInbox(inbox, projects).more).toEqual([{ projectId: 'a', project: 'A', count: 3 }]);

    const global = { projects: [head('p1', [high('stale')], { stale: true, counts: { high: 99 } })], host: PARITY_HOST };
    const panel = projectPanel('p1', null, global);
    expect(panel.high).toBe(4);
    const items = panel.rows.map((row) => {
      if (!('host' in row)) throw new Error('Unexpected cached project row');
      const { item, projectId, host, ...pull } = row;
      expect(host).toBe(true);
      return { ...item, projectId: projectId ?? undefined, ...pull };
    });
    const snoozed = panel.snoozed.map(({ item, projectId, until }) => ({ item: { ...item, projectId: projectId ?? undefined }, until }));
    const cleared = projectPanel('p1', { items: [], snoozed: [], more: [], counts: { high: 0, normal: 0, low: 0 } }, global);
    expect(cleared).toEqual(panel);
    const live = projectPanel('p1', PARITY_LIVE, global);
    expect(live).toEqual({
      high: 6, uncarried: 1,
      rows: [{ projectId: 'p1', item: PARITY_LIVE.items[0] }, ...panel.rows],
      snoozed: [{ projectId: 'p1', ...PARITY_LIVE.snoozed[0] }, ...panel.snoozed],
    });
    const destinations = [...items, ...snoozed.map(({ item }) => item)].map(inboxDestination);
    expect(JSON.parse(JSON.stringify({ items, snoozed, destinations }))).toEqual(PARITY_DECISIONS);
  });
});

describe('inbox-model', () => {
  const NOW = new Date(2026, 11, 31, 23, 30).getTime();
  const item = (entityId: string, over: Partial<InboxItem> = {}): InboxItem => ({
    kind: 'completion', entityId, occurrence: '1', title: entityId, subtitle: 'Inbox', occurredAt: NOW - 1000, readAt: null,
    priority: 'low', badge: 'Quick task', canDismiss: true, canSnooze: true, actions: [{ verb: 'open', label: 'Open work' }], alertKey: 'highFailedRun', ...over,
  });

  test('tomorrow 9:00 AM is the next local calendar day, across a month and year end and just after midnight', () => {
    expect(tomorrow9am(NOW)).toBe(new Date(2027, 0, 1, 9).getTime());
    expect(tomorrow9am(new Date(2026, 2, 3, 0, 5).getTime())).toBe(new Date(2026, 2, 4, 9).getTime());
  });

  test('each item opens where it is dealt with', () => {
    const href = (over: Partial<InboxItem>) => inboxHref('p1', item('x', over));
    expect(href({ kind: 'baseline', entityId: 'main', alertKey: 'highBaselineFailed' })).toBe('#/p/p1/work?panel=checks');
    expect(href({ kind: 'question', sessionId: 'c1' as never, sliceId: 's1' as never })).toBe('#/p/p1/lead?chat=c1');
    expect(href({ kind: 'question', sessionId: 'c1' as never, ordinal: 42 })).toBe('#/p/p1/lead?chat=c1&at=42');
    expect(href({ kind: 'chat', sessionId: 'c1' as never, occurrence: '23' })).toBe('#/p/p1/lead?chat=c1&at=23');
    expect(href({ sliceId: 's1' as never })).toBe('#/p/p1/work?slice=s1');
    expect(href({ kind: 'chat', sessionId: 'c1' as never, paired: true, occurrence: '23' })).toBe('#/p/p1/prototypes?prototype=c1&at=23');
    expect(href({ kind: 'question', sessionId: 'c1' as never, paired: true })).toBe('#/p/p1/prototypes?prototype=c1');
    expect(href({ kind: 'release', releaseId: 'r1' })).toBe('#/p/p1/releases?release=r1');
    expect(href({ kind: 'release' })).toBe('#/p/p1/releases');
    expect(href({ kind: 'playbook', runId: 'run1' as never })).toBe('#/p/p1/lead?run=run1');
  });

  test('each item falls under one type filter, pull-request alerts under PRs whatever their alert group', () => {
    const types = [
      item('remind', { alertKey: 'highReminder' }),
      item('ask', { alertKey: 'highApproval' }),
      item('held', { alertKey: 'highHeldBuild' }),
      item('ship', { alertKey: 'highRelease' }),
    ].map(inboxType);
    expect(types).toEqual(['System', 'Approvals', 'Blocked', 'Releases']);

    const panel = projectPanel('p-b', PARITY_LIVE, { projects: [], host: PARITY_HOST });
    expect(panel.rows.map(({ item }) => [item.kind, inboxType(item)]).sort()).toEqual([
      ['github_ci', 'PRs'], ['github_conflict', 'PRs'], ['github_review', 'PRs'], ['preview_down', 'System'], ['question', 'Approvals'], ['worker_join', 'Approvals'],
    ]);
    expect(panel.snoozed.map(({ item }) => item.kind)).toEqual(['slice', 'sign_in']);
  });
});

describe('inbox-actions', () => {
  test('stale-alert-refresh distinguishes a replacement from another project or alert on the same PR', () => {
    const { item } = PARITY_HOST.items.find(entry => entry.projectId === 'p1' && entry.item.kind === 'github_ci')!;
    const target = { projectId: 'p1', item };
    const inbox = { projects: [], host: PARITY_HOST };
    expect(refreshedAlert(inbox, { ...target, item: { ...item, occurrence: 'previous' } })).toBe('updated');
    expect(refreshedAlert({ projects: [] }, target)).toBe('failed');
    const remaining = PARITY_HOST.items.filter(entry => entry.item !== item);
    expect(refreshedAlert({ ...inbox, host: { ...PARITY_HOST, items: remaining } }, target)).toBe('gone');
  });
});

describe('host-webhooks', () => {
  const at = (href: string) => { const url = new URL(href); return { protocol: url.protocol, hostname: url.hostname, origin: url.origin }; };

  test('suggests only an https origin on a public host', () => {
    expect(suggestPublicUrl(at('https://relay.acme.dev/projects'))).toBe('https://relay.acme.dev');
    for (const href of ['http://relay.acme.dev', 'https://localhost:4170', 'https://192.168.1.4', 'https://box.ts.net']) expect(suggestPublicUrl(at(href))).toBeNull();
    expect(isPublicHostname('relay.')).toBe(false);
  });

  test('validates the Public URL like the server: blank clears, a bare https origin passes, anything else says why', () => {
    expect(publicUrlCheck('  ')).toEqual({ value: null, problem: null });
    expect(publicUrlCheck(' https://relay.acme.dev/ ')).toEqual({ value: 'https://relay.acme.dev', problem: null });
    expect(publicUrlCheck('http://relay.acme.dev').problem).toContain('https://');
    expect(publicUrlCheck('https://relay.acme.dev/app').problem).toContain('path');
  });

  test('re-checks every 2 s and stops after 30 s', () => {
    expect(nextRecheckDelay(0)).toBe(2_000);
    expect(nextRecheckDelay(14)).toBe(2_000);
    expect(nextRecheckDelay(15)).toBeNull();
  });

  test('repositories still connecting are waiting, not failing, exactly as the server summary lists them', () => {
    const connecting = { repo: 'acme/web', state: 'pending', problem: null };
    const failed = { repo: 'acme/api', state: 'registered', problem: 'delivery_failed' };
    const noAdmin = { repo: 'acme/pay', state: 'blocked', problem: 'no_admin' };
    expect(splitAttention([connecting, failed, noAdmin])).toEqual({ waiting: [connecting], problems: [failed, noAdmin] });
    const url = 'https://relay.acme.dev/api/webhooks/github';
    expect(isWebhookWaiting({ url, state: 'pending', attention: [connecting, failed] })).toBe(true);
    expect(isWebhookWaiting({ url, state: 'pending', attention: [failed] })).toBe(false);
    expect(isWebhookWaiting({ url, state: 'blocked', attention: [noAdmin] })).toBe(false);
    expect(isWebhookWaiting({ url: null, state: 'pending', attention: [connecting] })).toBe(false);
  });
});

describe('project-setup-draft', () => {
  const saved = draftOf({ machine: null, workspaceCommand: 'npm ci', localFiles: ['.env'] }, [{ cwd: '.', command: 'npm test' }]);
  const edit = (patch: Partial<SetupDraft>): SetupDraft => ({ ...saved, ...patch });

  test('only the sections that differ are dirty, and blank spacing or a blank folder is not a change', () => {
    expect(dirtySections(saved, saved)).toEqual([]);
    expect(dirtySections(saved, edit({ workspaceCommand: ' npm ci ', checks: [{ cwd: ' ', command: ' npm test ' }] }))).toEqual([]);
    expect(dirtySections(draftOf({ machine: null, workspaceCommand: 'npm ci', localFiles: ['.env'] }, [{ cwd: 'web', command: 'npm test' }]), edit({ checks: [{ cwd: './web/', command: 'npm test' }] }))).toEqual([]);
    expect(dirtySections(saved, edit({ workspaceCommand: 'make', localFiles: ['.env', 'a'], machine: { command: 'x', path: [], os: [] }, checks: [] })))
      .toEqual(['Workspace setup', 'Checks', 'Local files', 'Machine setup']);
  });

  test('a save sends only the changed fields; clearing a field sends null, and nothing changed sends nothing', () => {
    expect(savePayload(saved, saved)).toEqual({ setup: null, checks: null });
    expect(savePayload(saved, edit({ workspaceCommand: '  ' }))).toEqual({ setup: { op: 'set', workspaceCommand: null }, checks: null });
    expect(savePayload(saved, edit({ checks: [{ cwd: '', command: 'make' }], machine: { command: ' bash i.sh ', path: ['bin'], os: ['linux'] } }))).toEqual({
      setup: { op: 'set', machine: { command: 'bash i.sh', path: ['bin'], os: ['linux'] } },
      checks: [{ cwd: '.', command: 'make' }],
    });
    const withMachine = edit({ machine: { command: 'x', path: [], os: [] } });
    expect(savePayload(withMachine, edit({}))).toEqual({ setup: { op: 'set', machine: null }, checks: null });
  });

  test('invalid drafts name the section: empty check command, machine folders without a command, duplicate or unsafe paths', () => {
    expect(problemsOf(saved)).toEqual({});
    expect(problemsOf(edit({ checks: [{ cwd: '', command: ' ' }] })).Checks).toBeDefined();
    expect(problemsOf(edit({ machine: { command: '', path: ['bin'], os: [] } }))['Machine setup']).toMatch(/needs a command/);
    expect(problemsOf(edit({ localFiles: ['a', 'a'] }))['Local files']).toBeDefined();
    expect(problemsOf(edit({ localFiles: ['../secret'] }))['Local files']).toBeDefined();
    expect(problemsOf(edit({ checks: [{ cwd: '.', command: 'npm test' }, { cwd: ' ', command: 'npm test ' }] })).Checks).toMatch(/listed twice/);
    for (const cwd of ['../x', '/abs', 'a\\b', 'a//b']) expect(problemsOf(edit({ checks: [{ cwd, command: 'make' }] })).Checks).toBeDefined();
  });

  test('a check name is saved trimmed and lowercased, a blank one is none, and a bad one is refused', () => {
    const named = draftOf({ machine: null, workspaceCommand: null, localFiles: [] }, [{ cwd: '.', command: 'npm test', name: 'unit' }]);
    expect(dirtySections(named, { ...named, checks: [{ cwd: '.', command: 'npm test', name: ' Unit ' }] })).toEqual([]);
    expect(savePayload(named, { ...named, checks: [{ cwd: '.', command: 'npm test', name: ' ' }] }).checks).toEqual([{ cwd: '.', command: 'npm test' }]);
    expect(savePayload(saved, edit({ checks: [{ cwd: '', command: 'npm test', name: 'Static' }] })).checks).toEqual([{ cwd: '.', command: 'npm test', name: 'static' }]);
    expect(problemsOf(edit({ checks: [{ cwd: '.', command: 'make', name: 'two words' }] })).Checks).toMatch(/check name/);
  });
});

describe('unwatched-sources-warning', () => {
  test('names the image and copied paths, counting only those beyond the first three', () => {
    expect(unwatchedSourcesWarning('Updater', ['backend/app/db/readiness.py'])).toBe(
      "Updater copies backend/app/db/readiness.py, which isn't in its rebuild paths, so a change to it won't rebuild this image.",
    );
    expect(unwatchedSourcesWarning('Worker', ['app.py', 'db.py', 'jobs.py', 'queue.py', 'tasks.py'])).not.toContain('Worker copies app.py, db.py, jobs.py, queue.py');
    expect(unwatchedSourcesWarning('Worker', ['app.py', 'db.py', 'jobs.py', 'queue.py', 'tasks.py'])).toBe(
      "Worker copies app.py, db.py, jobs.py and 2 more, which aren't in its rebuild paths, so a change to any of them won't rebuild this image.",
    );
  });
});

describe('diff-state', () => {
  const anchor: Anchor = { path: 'src/a.ts', side: 'new', from: 84, to: 84 };
  const draft = (over: Partial<Draft>): Draft => ({ ...anchor, id: 'd', text: 'Fix it', ...over });

  test('a row anchors to the numbering it has: removed lines to the old side, the rest to the new', () => {
    expect(lineAnchor({ kind: 'del', oldLine: 7, newLine: null, text: '' })).toEqual({ side: 'old', n: 7 });
    expect(lineAnchor({ kind: 'context', oldLine: 7, newLine: 9, text: '' })).toEqual({ side: 'new', n: 9 });
    expect(lineAnchor({ kind: 'add', oldLine: null, newLine: null, text: '' })).toBeNull();
  });

  test('a range widens on the same file and side only, and is labelled L84–85', () => {
    const widened = extend(anchor, 'src/a.ts', 'new', 85);
    expect(lineLabel(widened)).toBe('L84–85');
    expect(extend(widened, 'src/a.ts', 'new', 80)).toMatchObject({ from: 80, to: 85 });
    expect(extend(anchor, 'src/b.ts', 'new', 90)).toBe(anchor);
    expect(extend(anchor, 'src/a.ts', 'old', 90)).toBe(anchor);
    expect(lineLabel({ ...anchor, side: 'old' })).toBe('L84 (removed)');
  });

  test('the drafts become one note grouped by file', () => {
    expect(formatDrafts([draft({ id: '1' }), draft({ id: '2', path: 'src/b.ts', text: ' Rename ', from: 3, to: 5 }), draft({ id: '3', from: 90, to: 90, text: 'Again' })])).toBe(
      ['Review comments on the diff:', '', 'src/a.ts', '- L84: Fix it', '- L90: Again', '', 'src/b.ts', '- L3–5: Rename'].join('\n'),
    );
  });
});

describe('highlight', () => {
  test('resolves aliases, special filenames and unknown extensions', () => {
    expect(['src/app.MTS', 'Dockerfile.dev', 'ci.yml', 'a.sh', 'a.txt'].map(languageFor))
      .toEqual(['typescript', 'docker', 'yaml', 'shellscript', undefined]);
  });

  test('skips excess lines and UTF-8 bytes before scheduling work', () => {
    expect(highlight('a.ts', Array<string>(2501).fill(''))).toBeUndefined();
    expect(highlight('a.ts', ['é'.repeat(102401)])).toBeUndefined();
  });

  test('the byte budget applies before separating old and new lines', async () => {
    const text = 'é'.repeat(51200);
    expect(await highlightDiff('a.ts', [
      { kind: 'del', oldLine: 1, newLine: null, text },
      { kind: 'add', oldLine: null, newLine: 1, text },
    ])).toBeUndefined();
  });

  test('shares work by language and content and preserves multiline scope across batches', async () => {
    const lines = [...Array<string>(79).fill(''), '/* comment', 'end */ const x = 1'];
    const pending = highlight('a.ts', lines);
    expect(highlight('b.ts', [...lines])).toBe(pending);
    const tokens = await pending;
    expect(tokens?.[80]?.map(t => t.content).join('')).toBe(lines[80]);
    expect(tokens?.[80]?.[0]?.color).toBe(tokens?.[79]?.[0]?.color);
    expect(new Set(tokens?.[80]?.map(t => t.color)).size).toBeGreaterThan(2);
    expect(highlight('a.ts', lines)).toBe(pending);
    for (let i = 0; i < 8; i++) await highlight('a.ts', [String(i)]);
    const reopened = highlight('a.ts', lines);
    expect(reopened).not.toBe(pending);
    await reopened;
  });
});
